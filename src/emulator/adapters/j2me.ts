/**
 * J2ME 运行时：Java 手机游戏 (.jar)。
 *
 * 用 freej2me-web（FreeJ2ME + CheerpJ）在独立 iframe 里跑。
 * 安装：npm run j2me   （拉取到 public/j2me/，仓库自带预构建 jar，不需要 Docker）
 * 启用：.env 设置 VITE_J2ME_PATH=/j2me/
 *
 * ── 加载契约（读 freej2me-web 的 web/src/main.js 得来，非文档推测）──────
 *
 *   run.html?jar=<文件名>     直接跑 jar，实际取 <J2ME_PATH>jar/<文件名>
 *   run.html?app=<app_id>     跑预打包的存档包，实际取 <J2ME_PATH>apps/<app_id>.zip
 *   run.html?fractionScale=1  只匹配宽高比，不整数倍缩放
 *   run.html?mobile=1         显示虚拟键盘
 *
 * 源码里的关键两行（main.js:328-334）：
 *   if (sp.get('app')) { ... args = ['app', sp.get('app')] }
 *   else { args = ['jar', cheerpjWebRoot + "/jar/" + (sp.get('jar') || "game.jar")] }
 *
 * ⚠️ jar 必须由服务器提供，且位于 <J2ME_PATH>jar/ 下 —— 路径是
 *    cheerpjWebRoot + "/jar/" + 名字 拼出来的，塞完整 URL 或 blob: 都会拼坏。
 *    所以玩家上传的本地 .jar 会先 POST 到后端临时目录，拿到随机文件名后再加载。
 *
 *    临时文件的清理是双保险：
 *      - 切换游戏 / 关闭页面时通知后端删除（pagehide + sendBeacon，尽力而为）
 *      - 后端按 TTL 定时清扫兜底 —— 浏览器崩溃、断网、强杀进程时不会有通知，
 *        只靠前端通知一定会漏，磁盘迟早被占满
 *
 * ⚠️ CheerpJ 从 leaningtech 的 CDN 加载；确认 CDN 不可达时会切到仓库自带的 j2me-web 兼容运行时。
 */
import type { Capability, CaptureSources, MountOptions, RuntimeHandle } from '../types'
import { getT, fmt } from '@/services/i18n'
import { apiBase, apiEnabled } from '@/services/api'
import { canvasToBlob } from '../recorder'
import { GP, hasGamepadApi, startGamepadBridge, type GamepadBridge } from '../gamepad'
import { assertJar } from '@/lib/romValidation'
import { focusFrame, frameGamepads } from '../frameFocus'
import { loadGameBytes } from '../romLoader'
import { jarUsesM3g } from '../j2meM3g'
import { isRomNetworkFailure } from '../loadProgress'
import { isRomPackUrl } from '@/services/romPack'
import { warmHttpCache } from '../httpWarm'
import { diagLog, registerDiagnosticSnapshot, watchFramePerformance } from '@/services/startupDiagnostics'
import { ENV_ROM_BASE, ENV_ROM_MIRROR, ENV_ROM_DOWNLOAD, mirrorRomUrl } from '@/services/romHosts'
import { j2meRuntimeMirrorUrl } from '../../../shared/j2me-runtime-fetch.js'

/* ---------------- 从 freej2me-web 源码里挖出来的接入点 ---------------- */

/**
 * 画面：run.html 里那个 id=display 的 canvas，拿的是 2D 上下文
 * （web/src/main.js：`display = document.getElementById('display'); screenCtx = display.getContext('2d')`）。
 * 是 2D 不是 WebGL，所以截图直接 toBlob 就行，录像 captureStream 也能拿到帧。
 */
const DISPLAY_ID = 'display'
/** 轮询 CheerpJ 是否已经把画面亮出来的间隔 */
const J2ME_POLL_MS = 250
/**
 * 「起不来」的判定：前台连续这么久**没有任何新文件下完**才算卡死。
 *
 * 2026-11-13 大陆 Windows Chrome 149《帝国时代 2 / 3》：以前是从设 src 起按墙钟数 120 秒，后台也数，
 * 文件还在一个个下完也照样判死；一局 240 秒里有 240 秒在后台，CheerpJ 被节流，必败。
 * 现在只数前台时间，并且 iframe 里每完成一个请求（CheerpJ 的运行库、FreeJ2ME、游戏 JAR）就重新计时。
 */
const J2ME_STALL_TIMEOUT_MS = 120_000
/** 前台总预算的硬上限：慢慢在下也不能无限等下去 */
const J2ME_READY_HARD_CAP_MS = 360_000
/**
 * 能换备用运行时（同源、JAR 名已定）时，CheerpJ 这么久没有任何新请求完成就换 j2me-web。
 *
 * 2026-11-14 大陆 Edge 157 / Windows《帝国时代 2》：loader.js 和 c.html 都到了（Rocket Loader 已关），
 * 之后 121 秒 iframe 里一个请求都没再完成，CDN 探测仍是 ok —— 旧逻辑只在探测 down 时才换备用，
 * 于是等满两分钟报「CDN 连不上」。CheerpJ 自己的 cj3.js / cj3.wasm 压缩后才约 150KB / 100KB，
 * Java 类库按需小块取，45 秒一个都没完成就是卡死，不是慢；j2me-web 全在本站，换过去几秒就起来。
 * 换不了时仍按 J2ME_STALL_TIMEOUT_MS 报错。
 */
const J2ME_FALLBACK_STALL_MS = 45_000
/** 备用 JVM 启动预算；它不需要下载 CheerpJ，但大型 JAR 仍要留出解包和 JPEG 预热时间。 */
const J2ME_WEB_READY_TIMEOUT_MS = 120_000
const J2ME_WEB_EMBED_URL = '/j2me-web/embed.html'
/**
 * 手柄：iframe 是同源的，而 main.js 把 keydown / keyup 监听挂在 display 上，
 * 里面按 e.code 查 codeMap、按 e.key 算 symbol，再交给它自己的
 * KeyRepeatManager 处理长按重复。所以我们直接给 display 派发合成的
 * KeyboardEvent 就够了 —— 比去戳 window.evtQueue 稳，长按重复也是它自己管。
 *
 * 键位按诺基亚那套来：方向键 + 摇杆，A 是 Enter（确定 / 开火），
 * L1 / R1 是左右软键（F1 / F2），X / Y / START 给数字键。
 */
interface J2meKey {
  code: string
  key: string
}
const J2ME_PAD_MAP: Record<number, J2meKey> = {
  [GP.UP]: { code: 'ArrowUp', key: 'ArrowUp' },
  [GP.DOWN]: { code: 'ArrowDown', key: 'ArrowDown' },
  [GP.LEFT]: { code: 'ArrowLeft', key: 'ArrowLeft' },
  [GP.RIGHT]: { code: 'ArrowRight', key: 'ArrowRight' },
  [GP.A]: { code: 'Enter', key: 'Enter' },
  [GP.B]: { code: 'Digit0', key: '0' },
  [GP.X]: { code: 'Digit1', key: '1' },
  [GP.Y]: { code: 'Digit3', key: '3' },
  [GP.L1]: { code: 'F1', key: 'F1' },
  [GP.R1]: { code: 'F2', key: 'F2' },
  [GP.START]: { code: 'Digit5', key: '5' },
}

interface J2meAudio {
  /** 每个 AudioContext 一个总音量节点 */
  masters: Map<AudioContext, GainNode>
  apply: (volume: number) => void
  /** 录像用：挑一个还活着的总音量节点 */
  primary: () => { node: GainNode; context: AudioContext } | null
}

/**
 * 在 iframe 里插一个总音量节点。
 *
 * FreeJ2ME 的声音有好几路：MIDI 音乐（libmidi 的 MIDIPlayer）、
 * 采样音效（libmedia 的 FFPlayer，走 AudioWorklet）、还有 video 元素。
 * 每一路都自带一个 gainNode 直连 ctx.destination，外面既没有总音量也没法录。
 *
 * 做法是劫持这个 iframe 里的 AudioNode.prototype.connect：谁想连到扬声器
 * （dest 是 AudioDestinationNode），就改成连到我们插在中间的总音量节点上，
 * 由它再连扬声器。这样音量能统一调，录像也有地方接。
 *
 * ⚠️ 这是「改道」不是「旁路」，前提是没人会用 disconnect(某个具体节点) 去断开 ——
 * 断的对象对不上会抛 InvalidAccessError。我翻过 libmidi.js 和 libmedia.js，
 * 两边都只写了不带参数的 node.disconnect() / gainNode.disconnect()，所以是安全的。
 * 补一句：各路播放器都是播放时才现建节点，所以 iframe load 之后再打补丁也来得及。
 */
function installJ2meAudio(win: Window, getVolume: () => number): J2meAudio | null {
  const w = win as unknown as {
    AudioNode?: { prototype: AudioNode }
    AudioDestinationNode?: new () => AudioDestinationNode
  }
  const NodeProto = w.AudioNode?.prototype
  const Destination = w.AudioDestinationNode
  if (!NodeProto || typeof Destination !== 'function') return null

  const masters = new Map<AudioContext, GainNode>()

  const origConnect = NodeProto.connect
  NodeProto.connect = function (this: AudioNode, dest: AudioNode | AudioParam, ...rest: unknown[]) {
    try {
      if (dest instanceof Destination) {
        const ctx = dest.context as AudioContext
        // 离线上下文（OfflineAudioContext）不能碰：它是用来「渲染出一段音频数据」的，
        // 在那里乘一次音量，播放时再乘一次，等于音量被平方了。
        // 而且它没有 createMediaStreamDestination，录像也接不上。
        if (typeof ctx.createMediaStreamDestination !== 'function') {
          return (origConnect as (...a: unknown[]) => unknown).call(this, dest, ...rest) as AudioNode
        }
        let master = masters.get(ctx)
        if (!master) {
          master = ctx.createGain()
          master.gain.value = getVolume()
          ;(origConnect as (...a: unknown[]) => unknown).call(master, dest)
          masters.set(ctx, master)
        }
        return (origConnect as (...a: unknown[]) => unknown).call(this, master, ...rest) as AudioNode
      }
    } catch {
      // 插不进去就原样放行，声音照出，只是没有总音量
    }
    return (origConnect as (...a: unknown[]) => unknown).call(this, dest, ...rest) as AudioNode
  } as AudioNode['connect']

  return {
    masters,
    apply: (volume) => {
      for (const master of masters.values()) {
        try {
          master.gain.value = volume
        } catch {
          /* ignore */
        }
      }
      // video / audio 元素那一路不过 WebAudio，单独设
      const doc = win.document
      for (const el of Array.from(doc.querySelectorAll('video, audio'))) {
        ;(el as HTMLMediaElement).volume = volume
      }
    },
    // 不能记住「第一个见到的」：FreeJ2ME 换曲子时会 close 掉旧的 AudioContext
    // （libmidi 里有 closeContext），录像接在关掉的上下文上只会得到一段空文件。
    // 每次现挑一个还活着的，顺手把关掉的清出去。
    primary: () => {
      for (const [ctx, node] of masters) {
        if (ctx.state === 'closed') {
          masters.delete(ctx)
          continue
        }
        return { node, context: ctx }
      }
      return null
    },
  }
}

export { J2ME_PATH } from '../paths'
import { J2ME_PATH, j2meEdgeBase, markJ2meEdgeFailed } from '../paths'
// URL 那几条规则搬到了 ../j2meUrl（纯函数，有单测）—— 尤其是跨源判定那一条，
// 原来靠「读 contentDocument 会不会抛」判，而它跨源时返回 null 不抛，那条退路是死代码
import { CHEERPJ_ORIGIN, buildJ2meUrl, cheerpjLoaderMissing, cheerpjLoaderSrc, probeCheerpjCdn, summarizeCheerpjCdn, type CheerpjProbeResult, isCrossOriginBase, isJ2meMemoryJarUrl, j2meFileName, j2meWarmTargets, packedJarProxyName } from '../j2meUrl'


/* ---------------- 玩家上传的临时 jar ---------------- */

/** 把本地 jar 传到后端临时目录，返回服务器给的随机文件名 */
async function uploadTempJar(data: ArrayBuffer, signal?: AbortSignal): Promise<string> {
  const res = await fetch(`${apiBase()}/api/j2me/upload`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/java-archive' },
    body: data,
    signal,
  })
  const result = (await res.json().catch(() => null)) as { name?: string; error?: string } | null
  if (!res.ok || !result?.name) throw new Error(result?.error || `HTTP ${res.status}`)
  return result.name
}

/** 告诉后端「还在玩」，给临时文件续期 */
function keepaliveTempJar(name: string) {
  void fetch(`${apiBase()}/api/j2me/keepalive`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ name }),
  }).catch(() => {})
}

/**
 * 通知后端删除临时 jar。
 * 优先用 sendBeacon —— 页面正在关闭时普通 fetch 常常发不出去。
 */
function releaseTempJar(name: string) {
  const url = `${apiBase()}/api/j2me/release`
  const body = JSON.stringify({ name })
  try {
    if (navigator.sendBeacon?.(url, new Blob([body], { type: 'text/plain' }))) return
  } catch {
    /* 退回 fetch */
  }
  void fetch(url, { method: 'POST', body, keepalive: true, headers: { 'Content-Type': 'text/plain' } }).catch(() => {})
}

/** 出错早退时的空句柄：没有任何能力，工具栏整排隐藏 */
function deadHandle(): RuntimeHandle {
  return { destroy: () => {}, caps: new Set<Capability>() }
}

/** 装上（或确认已装）/j2me/edge-sw.js，并等它激活。3 秒内没好就当没有，这一局走同源 */
const J2ME_EDGE_SW_WAIT_MS = 3_000
function registerJ2meEdgeWorker(base: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = window.setTimeout(() => resolve(false), J2ME_EDGE_SW_WAIT_MS)
    const done = (ok: boolean) => {
      window.clearTimeout(timer)
      resolve(ok)
    }
    navigator.serviceWorker.register(`${base}edge-sw.js`, { scope: base }).then((reg) => {
      if (reg.active) return done(true)
      const worker = reg.installing || reg.waiting
      if (!worker) return done(false)
      worker.addEventListener('statechange', () => {
        if (worker.state === 'activated') done(true)
        else if (worker.state === 'redundant') done(false)
      })
    }, (error: unknown) => {
      console.warn('[j2me] 加速入口的 Service Worker 注册失败，走同源：', error)
      done(false)
    })
  })
}

export function mount(container: HTMLElement, options: MountOptions): RuntimeHandle {
  const rt = getT().runtime

  if (!J2ME_PATH) {
    console.warn('[j2me] VITE_J2ME_PATH is not configured')
    options.onError?.(rt.j2meNotConfigured, 'config')
    return deadHandle()
  }

  const isFile = typeof options.game !== 'string'
  /** 本站 R2 上的 8BG JAR：由服务端解包（见 j2meUrl.ts 的 packedJarProxyName），不再经玩家浏览器上传 */
  const packedName = typeof options.game === 'string' && isRomPackUrl(options.game)
    ? packedJarProxyName(options.game, [ENV_ROM_BASE, ENV_ROM_MIRROR, ENV_ROM_DOWNLOAD])
    : ''
  let needsTempJar = isFile || (typeof options.game === 'string' && isRomPackUrl(options.game))
  // 本地文件和 8BG 都要先变回普通 JAR 再放进临时目录，这需要后端存在。
  if (needsTempJar && !apiEnabled()) {
    options.onError?.(rt.j2meLocalUnsupported, 'config')
    return deadHandle()
  }

  // 8BG / 本地 JAR 后面还要解包并上传临时盘，这段等待可以与 FreeJ2ME 的大资源下载并行。
  // 先建好可复用的 Promise，悬停预热若已启动同一 URL，这里就等待那一份而不会重复下载。
  /*
    大陆访客：freej2me-web.jar、libmidi.wasm、游戏 JAR 改从 cn.8bitgo.com（EdgeOne）取。
    run.html 仍同源（父页面要读画面、接手柄），CheerpJ 又只认同源，所以由 /j2me/edge-sw.js 拦下这几类
    请求转过去；预热也直接拉加速入口的那份，SW 稍后的请求命中同一条缓存。SW 没装上就整局照旧走同源。
  */
  const edgeBase = !isCrossOriginBase(J2ME_PATH, window.location.origin) && 'serviceWorker' in navigator
    ? j2meEdgeBase(J2ME_PATH)
    : ''
  const warmAbort = new AbortController()
  /** 下载 / 本地解包 / 临时上传都属于本局；玩家离开后立即停掉，避免白读、白传大 JAR。 */
  const loadAbort = new AbortController()
  const warmUrl = (url: string) =>
    j2meRuntimeMirrorUrl(url, window.location.origin) ||
    (edgeBase && !url.endsWith('/worklet.js') ? `${edgeBase}${url.slice(J2ME_PATH.length)}` : url)
  // 预热只负责并行下载，不能挡住 iframe 和 JVM 的启动。
  void Promise.all(j2meWarmTargets(J2ME_PATH).map((url) => warmHttpCache(warmUrl(url), warmAbort.signal)))
  const directName = !needsTempJar && typeof options.game === 'string' ? j2meFileName(options.game) : null
  const memoryMode = !isCrossOriginBase(J2ME_PATH, window.location.origin) && Boolean(directName) &&
    typeof options.game === 'string' && isJ2meMemoryJarUrl(options.game, [ENV_ROM_BASE, ENV_ROM_MIRROR, ENV_ROM_DOWNLOAD])
  // 内存模式直接读取资源，无需等待负责转发 Range 的 Service Worker。
  const edgeReady: Promise<boolean> = edgeBase && !memoryMode ? registerJ2meEdgeWorker(J2ME_PATH) : Promise.resolve(false)
  // CheerpJ 通过 /app/ 读取 JAR 时会发出许多 Range。本站明文包只下载并校验一次，
  // 再交给同源 iframe 的内存文件系统，避免每片都经过服务端代理。
  let memoryPending = Boolean(memoryMode)
  let memoryActivityAt = performance.now()
  let memoryJarBytes: ArrayBuffer | null = null
  const memoryJarTask = memoryMode
    ? loadGameBytes(typeof options.game === 'string' ? mirrorRomUrl(options.game) || options.game : options.game,
      (progress) => {
        memoryActivityAt = performance.now()
        options.onProgress?.(progress)
      }, loadAbort.signal, {
        maxBytes: 64 * 1024 * 1024, maxUnpackedBytes: 64 * 1024 * 1024, validate: assertJar,
      }, options.onRomLoadStart, options.onRomNetworkStage)
      .then(({ data }) => { memoryJarBytes = data; return data }, () => null)
      .finally(() => { memoryPending = false })
    : null
  if (directName && !memoryMode) void warmHttpCache(warmUrl(`${J2ME_PATH}jar/${encodeURIComponent(directName)}`), warmAbort.signal)
  const touchControls = Boolean(
    (navigator.maxTouchPoints ?? 0) > 0 || window.matchMedia?.('(pointer: coarse)').matches,
  )

  // FreeJ2ME 没有暂停和存档：Java 那边是阻塞在 evtQueue.waitForEvent() 上跑的，
  // 没有对外的暂停接口，存档也归 MIDlet 自己（RMS）管，外面碰不到。
  const caps = new Set<Capability>()
  let volume = 1
  let audio: J2meAudio | null = null
  let pad: GamepadBridge | null = null

  const iframe = document.createElement('iframe')
  iframe.title = fmt(rt.emulatorTitle, { name: options.gameName })
  iframe.style.cssText = 'width:100%;height:100%;border:0;display:block;background:#000'
  iframe.setAttribute('allow', 'fullscreen; gamepad; autoplay; midi')
  // 只认「设过 src 之后」的那次 load。
  // iframe 刚 append 时浏览器会为初始的 about:blank 触发一次 load —— 那时候
  // jar 还没开始上传，却已经把状态改成「运行中」，「正在加载 FreeJ2ME…」的提示
  // 瞬间消失，而 CheerpJ 实际还要几十秒才起得来。销毁时把 src 设回 about:blank
  // 同样会再触发一次，也要挡掉。
  const displayOf = (): HTMLCanvasElement | null =>
    (iframe.contentDocument?.getElementById(DISPLAY_ID) as HTMLCanvasElement | null) ?? null

  /**
   * 把键盘焦点交给 Java 游戏画布。
   *
   * 播放器就绪后会再次调用运行时的 focus；只聚焦外层 iframe 会把 FreeJ2ME
   * 已经放在 #display 上的焦点退回 iframe 内的 body，而键盘监听只挂在画布上。
   * 所以同源时聚焦 iframe 后还要聚焦画布；跨源时读不到画布，至少保留 iframe 焦点。
   */
  const focusJ2me = () => {
    focusFrame(iframe)
    try {
      displayOf()?.focus({ preventScroll: true })
    } catch {
      /* 跨源或 iframe 正在拆除：聚焦画布不可用时保留 iframe 焦点 */
    }
  }

  /* ---------------- 就绪判定 ---------------- */

  /**
   * ⚠️ iframe 的 load **不是**「可以玩了」。
   *
   * 它只代表 run.html 解析完了，CheerpJ 还要几十秒才把 JVM 和 FreeJ2ME 跑起来。
   * 以前直接在 load 里调 onReady，播放器立刻撤掉加载遮罩，露出来的是 CheerpJ
   * 自己那个带文字的加载框 —— 既让玩家对着不能玩的画面乱按，也破坏了
   * 「所有模拟器统一只显示一条进度条」。
   *
   * 就绪信号是从 freej2me-web 源码里确认的，不是猜的：
   *   run.html:190    <canvas tabindex="0" id="display" style="display: none;"></canvas>
   *   src/main.js:269 setCanvasSize() 里，MIDlet 第一次报画面尺寸时才执行：
   *                     document.getElementById('loading').hidden = true
   *                     display.style.display = ''
   * 也就是说 #display 从隐藏变可见 == 游戏开始出画面；而且同一时刻 CheerpJ
   * 那个带文字的加载框被藏起来 —— 遮罩接在这一刻撤，正好无缝。
   *
   * 跨源读不到（有人把 VITE_J2ME_PATH 指到别的域名）就退回老行为，
   * 再加超时兜底，免得 CheerpJ 挂了让玩家永远卡在遮罩后面。
   */
  /**
   * 资源是不是跨源。**挂载时算一次**，不靠「读 contentDocument 会不会抛」——
   * 跨源时它返回 null 不抛异常，原来那条 `catch` 永远命中不了，
   * 于是跨源部署一路轮询到 120 秒然后报「起不来」。理由详见 ../j2meUrl 的 isCrossOriginBase。
   */
  const crossOrigin = isCrossOriginBase(J2ME_PATH, window.location.origin)

  let poll: ReturnType<typeof setInterval> | null = null
  let readySent = false
  let fallbackActive = false
  let cheerpjConfirmedDown = false
  let jarName = ''
  /**
   * 这款 JAR 用不用 M3G（3D）：undefined = 还没查，true 时卡死也不换 j2me-web（它没有 M3G，换了必然失败），继续等 CheerpJ。
   * 只在 45 秒卡死、正要换备用运行时那一刻才查；本地上传的 JAR 字节已在手里，直接用。
   */
  let jarM3g: boolean | undefined
  let jarM3gCheck: Promise<void> | null = null
  let jarBytesForScan: ArrayBuffer | null = null
  const checkJarM3g = () => {
    if (jarM3gCheck) return
    jarM3gCheck = (async () => {
      let result: boolean | null = null
      try {
        // 已下载的内存包也能识别 M3G，避免再次走代理且把 3D 游戏误切到不支持它的备用运行时。
        let buf = jarBytesForScan ?? memoryJarBytes
        if (!buf) {
          const controller = new AbortController()
          const timer = window.setTimeout(() => controller.abort(), 10_000)
          try {
            // j2me-web 换过去也要取这份 JAR；预热过的话直接命中 HTTP 缓存
            const res = await fetch(`${J2ME_PATH}jar/${jarName}`, { signal: controller.signal })
            const size = Number(res.headers.get('content-length') || 0)
            if (res.ok && (!size || size <= 32 * 1024 * 1024)) buf = await res.arrayBuffer()
            else void res.body?.cancel().catch(() => {})
          } finally {
            window.clearTimeout(timer)
          }
        }
        if (buf) result = await jarUsesM3g(buf)
      } catch {
        result = null
      }
      jarBytesForScan = null
      // 读不出来按原逻辑换备用运行时，不能当成「用到 M3G」把玩家留在一个卡死的 CheerpJ 上
      jarM3g = result === true
      if (jarM3g) diagLog('j2me', 'warn', `这款游戏用到 M3G（3D），备用运行时 j2me-web 跑不了，继续等 CheerpJ（最多 ${J2ME_STALL_TIMEOUT_MS / 1000} 秒无进展）`)
    })()
  }
  let fallbackTimer = 0
  /** 起不来的兜底计时器，销毁时要收掉 */
  let readyTimer = 0
  /** 切后台会节流定时器；恢复前台时重置基准，避免把整段后台时间算成启动停滞 */
  let onReadyVisibilityChange: (() => void) | null = null
  /** 启动看门狗的计数；loader 抖动后原地重载 iframe 时要从头计 */
  let stalledMs = 0
  let foregroundMs = 0
  let seenResources = -1
  let lastTick = 0
  const resetStartWatch = () => {
    stalledMs = 0
    foregroundMs = 0
    seenResources = -1
    lastTick = performance.now()
  }

  const stopReadyWatch = () => {
    if (readyTimer) {
      window.clearInterval(readyTimer)
      readyTimer = 0
    }
    if (onReadyVisibilityChange) {
      document.removeEventListener('visibilitychange', onReadyVisibilityChange)
      onReadyVisibilityChange = null
    }
  }

  const stopPoll = () => {
    if (poll) {
      clearInterval(poll)
      poll = null
    }
  }
  const sendReady = () => {
    stopPoll()
    stopReadyWatch()
    if (fallbackTimer) {
      window.clearTimeout(fallbackTimer)
      fallbackTimer = 0
    }
    if (readySent || destroyed) return
    readySent = true
    options.onReady?.()
    /*
      onStart 也在这一刻发，和 EmulatorJS 那边（finishStart 里两个一起发）对齐。

      原来它在 `iframe.src = …` 刚设好时就发了 —— 比真就绪早几十秒（CheerpJ 冷启动）。
      今天（2026-09-07）查了一遍：**`onStart` 全站没有任何消费者**，
      所以这个偏差目前不产生后果；但九个适配器各按自己的理解在不同时机调它，
      哪天有人把它接到游玩量或埋点上，J2ME 会安静地多报一大截。趁手一起对齐。
    */
    options.onStart?.()
  }

  /**
   * true=画面已亮起 false=还没 null=读不到（异常）
   *
   * ⚠️ **`null` 不再代表「跨源」** —— 跨源现在在挂载时就判掉了（见 crossOrigin）。
   * 跨源时 `contentDocument` 返回的是 **null 而不是抛异常**，所以这个 catch
   * 从来没有为跨源命中过；留着它只是兜「同源但由于别的原因读不到」的意外情形，
   * 那时候宁可放行（当就绪）也不要一路等到 120 秒判死。
   */
  const displayShown = (): boolean | null => {
    try {
      const doc = iframe.contentDocument
      if (!doc) return false // 文档还没建好，下一轮再看
      const el = doc.getElementById(DISPLAY_ID) as HTMLElement | null
      // 标签一直都在（静态写在 run.html 里），关键看它还是不是 display:none
      return el ? el.style.display !== 'none' : false
    } catch {
      return null
    }
  }

  /** iframe 里已完成的请求数；跨源读不到时返回 -1（那时只按前台时间判）。 */
  const frameResourceCount = (): number => {
    try {
      const win = iframe.contentWindow as (Window & { __8bitgoResourceCount?: number }) | null
      if (!win) return -1
      const buffered = win.performance.getEntriesByType('resource').length
      const observed = Number(win.__8bitgoResourceCount)
      // 诊断观察器可能需要跨缓冲区上限继续计数；取单调计数与浏览器当前缓冲区长度的较大值。
      return Number.isFinite(observed) ? Math.max(buffered, observed) : buffered
    } catch {
      return -1
    }
  }
  let stopFramePerf: (() => void) | null = null
  /**
   * 发往 CheerpJ CDN 的请求归纳成一行（见 summarizeCheerpjCdn）。跨源部署或 iframe 已拆读不到时返回 null。
   * 「起不来」时靠它分清是 CDN 连不上 / 很慢，还是 CDN 没问题、卡在后面的 FreeJ2ME 或游戏 JAR。
   */
  const cheerpjCdnSummary = (): string | null => {
    try {
      // 跨源部署读不到 iframe 内部
      const win = crossOrigin ? null : iframe.contentWindow
      if (!win || !(win.location.pathname ?? '').endsWith('/run.html')) return null
      const entries = win.performance.getEntriesByType('resource') as PerformanceResourceTiming[]
      return summarizeCheerpjCdn(entries, cheerpjLoaderSrc(win.document), win.performance.now())
    } catch {
      return null
    }
  }
  /** 打包诊断时现取一次：只在还没出画面时有意义 */
  const stopCdnSnapshot = registerDiagnosticSnapshot(() => (readySent ? null : cheerpjCdnSummary()))

  /* ---------------- CheerpJ CDN 兜底 ---------------- */
  /*
    CheerpJ 免费版不许自托管 / 镜像；只在网络层确认 CDN 不可达时切换仓库自带的 j2me-web。
    慢或状态不明不切换，避免把暂时拥塞当故障；这一路的 MIDP API 覆盖不完整，失败时明确报告兼容性错误。
  */
  /** 本局已经报过错：之后的探测结果、看门狗、load 回调都不再出声 */
  let failed = false
  const fail = (message: string) => {
    if (failed || readySent || destroyed) return
    failed = true
    stopReadyWatch()
    stopPoll()
    if (fallbackTimer) {
      window.clearTimeout(fallbackTimer)
      fallbackTimer = 0
    }
    if (edgeOn && !fallbackActive) markJ2meEdgeFailed()
    options.onError?.(message, 'runtime')
  }
  const probeAbort = new AbortController()
  const runCdnProbe = (): Promise<CheerpjProbeResult> =>
    crossOrigin
      ? Promise.resolve('unknown' as const)
      : probeCheerpjCdn({ runHtmlUrl: `${J2ME_PATH}run.html`, signal: probeAbort.signal }).catch(() => 'unknown' as const)
  const cdnProbeStarted = performance.now()
  void runCdnProbe().then((result) => {
    if (destroyed) return
    diagLog('j2me', result === 'down' ? 'warn' : 'info', `CheerpJ CDN 探测：${result}（+${Math.round(performance.now() - cdnProbeStarted)}ms）`)
    if (result === 'down') {
      cheerpjConfirmedDown = true
      maybeStartJ2meWebFallback()
    }
  })
  /** loader 缺失后已经原地重载过一次 iframe */
  let cdnReloaded = false

  /** 这一局 run.html 是否带 edge=cn 打开（大文件经 SW 走加速入口）；开局失败时据此让自动重试改回同源 */
  let edgeOn = false
  let srcSet = false
  const setupFrameCapabilities = (win: Window) => {
    audio = installJ2meAudio(win, () => volume)
    if (audio) caps.add('volume')
    // 两个运行时都把 2D 画布放在 #display，截图、录像和控制栏沿用同一条路径。
    caps.add('screenshot')
    caps.add('record')
    if (hasGamepadApi()) {
      caps.add('gamepad')
      pad?.stop()
      pad = startGamepadBridge<J2meKey>(
        J2ME_PAD_MAP,
        (k, pressed) => {
          const display = displayOf()
          if (!display) return
          const win2 = iframe.contentWindow as (Window & { KeyboardEvent?: typeof KeyboardEvent }) | null
          const Ctor = win2?.KeyboardEvent ?? KeyboardEvent
          display.dispatchEvent(new Ctor(pressed ? 'keydown' : 'keyup', { code: k.code, key: k.key, bubbles: true }))
        },
        {
          /**
           * 从拿着焦点的那个文档读手柄。CheerpJ 与备用运行时都在同源 iframe 中，
           * 父页面在焦点交给 iframe 后读到的手柄会是 null。
           */
          getPads: () => {
            try {
              const nav = iframe.contentWindow?.navigator
              const inner = nav?.getGamepads ? Array.from(nav.getGamepads()) : []
              if (inner.some(Boolean)) return inner
            } catch {
              /* 跨源就退回父页面 */
            }
            return navigator.getGamepads ? Array.from(navigator.getGamepads()) : []
          },
        },
      )
    }
    options.onCaps?.(caps)
  }
  const startJ2meWebFallback = (reason = 'CheerpJ CDN 已确认不可达') => {
    if (fallbackActive || readySent || destroyed || failed || !jarName) return
    fallbackActive = true
    srcSet = true
    stopPoll()
    stopReadyWatch()
    stopFramePerf?.()
    stopFramePerf = null
    pad?.stop()
    pad = null
    audio = null
    caps.clear()
    options.onCaps?.(caps)
    options.onProgress?.({ phase: 'engine' })
    diagLog('j2me', 'warn', `${reason}，切换到 j2me-web（JAR：${jarName}）`)
    const embedUrl = new URL(J2ME_WEB_EMBED_URL, window.location.origin)
    iframe.src = embedUrl.href
    fallbackTimer = window.setTimeout(() => {
      fail(fmt(rt.j2meFallbackFailed, { msg: '备用运行时启动超时' }))
    }, J2ME_WEB_READY_TIMEOUT_MS)
  }
  function maybeStartJ2meWebFallback() {
    if (!cheerpjConfirmedDown || !jarName || readySent || destroyed || failed) return
    if (crossOrigin) {
      fail(rt.j2meCheerpjUnreachable)
      return
    }
    startJ2meWebFallback()
  }
  const onJ2meWebMessage = (event: MessageEvent) => {
    if (memoryJarTask && event.source === iframe.contentWindow && event.origin === window.location.origin &&
        event.data?.type === '8bitgo-j2me-jar-ready') {
      void memoryJarTask.then((bytes) => {
        if (destroyed || fallbackActive || failed) return
        iframe.contentWindow?.postMessage(
          { type: '8bitgo-j2me-jar', bytes },
          window.location.origin,
        )
      })
      return
    }
    if (!fallbackActive || event.source !== iframe.contentWindow || event.origin !== window.location.origin) return
    const message = event.data as { source?: unknown; type?: unknown; message?: unknown; level?: unknown }
    if (message?.source !== '8bitgo-j2me-web') return
    if (message.type === 'ready') {
      diagLog('j2me', 'info', `j2me-web 已启动（JAR：${jarName}）`)
      sendReady()
    } else if (message.type === 'error') {
      const detail = typeof message.message === 'string' ? message.message.slice(0, 500) : '未知错误'
      diagLog('j2me', 'error', `j2me-web 启动失败：${detail}`)
      fail(fmt(rt.j2meFallbackFailed, { msg: detail }))
    } else if (message.type === 'log' && typeof message.message === 'string') {
      const level = message.level === 'error' || message.level === 'warn' ? message.level : 'info'
      diagLog('j2me-web', level, message.message)
    }
  }
  window.addEventListener('message', onJ2meWebMessage)
  iframe.addEventListener('load', () => {
    if (!srcSet || destroyed) return
    if (fallbackActive) {
      const win = iframe.contentWindow
      if (!win) return fail(fmt(rt.j2meFallbackFailed, { msg: '无法读取备用运行时页面' }))
      try {
        if (win.location.pathname !== new URL(J2ME_WEB_EMBED_URL, window.location.origin).pathname) return
      } catch {
        return
      }
      if (!stopFramePerf) stopFramePerf = watchFramePerformance(win)
      setupFrameCapabilities(win)
      const jarUrl = new URL(`${J2ME_PATH}jar/${encodeURIComponent(jarName)}`, window.location.href).href
      const storageId = options.gameSlug || (isFile ? `local:${options.gameName}` : jarName)
      win.postMessage({
        source: '8bitgo-j2me',
        type: 'start',
        jarUrl,
        fileName: jarName,
        storageId: `8bitgo:${storageId}`,
      }, window.location.origin)
      return
    }
    // CheerpJ 的运行库都在 iframe 里下，外层 performance 看不到；登记后诊断包才带得上
    if (!crossOrigin && !stopFramePerf) stopFramePerf = watchFramePerformance(iframe.contentWindow)
    // run.html 的 load 在 loader.js 执行（或失败）之后才来，这时 loader.js 那条一定已经有结论
    const cdnAtLoad = cheerpjCdnSummary()
    if (cdnAtLoad) diagLog('j2me', 'info', `run.html 已加载；${cdnAtLoad}`)

    if (crossOrigin) {
      // 跨源：读不到 iframe 内部状态，只能退回「load 即就绪」的老行为。
      // 代价是玩家会看几秒 CheerpJ 自己那个加载框；比一路等到 120 秒判死强得多。
      sendReady()
    } else {
      stopPoll()
      poll = setInterval(() => {
        if (destroyed) return stopPoll()
        const shown = displayShown()
        if (shown === null || shown === true) sendReady()
        else options.onProgress?.({ phase: 'engine' })
      }, J2ME_POLL_MS)
      /*
        「两分钟还没亮画面就算失败」那个计时器不在这儿 —— 它挂在设 iframe.src 的地方，
        因为那个位置两种部署（同源 / 跨源）都会经过。这里的 load 只负责同源时开始轮询。
      */
    }

    const win = iframe.contentWindow
    if (!win) return
    /*
      run.html 的 CheerpJ loader.js 是 leaningtech CDN 上的普通 <script>，load 事件在它执行（或失败）之后才来。
      此时还没有 cheerpjInit，说明 loader 被拦或取不到 —— 不必再等 120 秒前台无进展才判死。
    */
    if (!crossOrigin && !readySent && cheerpjLoaderMissing(win)) {
      stopPoll()
      diagLog('j2me', 'warn', `CheerpJ loader 没加载上（${CHEERPJ_ORIGIN}）${cdnReloaded ? '，重载后仍然没有' : '，再探一次 CDN'}`)
      /*
        loader 在这个页面里执行不起来时，CDN 探测连得上也救不了这一局：
        2026-11-14 大陆 Android Chrome 143《仙剑 2004》两局，探测三次都是 ok，loader 却被页面改写 / 拦截，
        重载一次照旧，最后报「CDN 连不上」。加载两次都没有 cheerpjInit 是「CheerpJ 在这里坏了」，
        不是「慢」，所以不论探测结果都换 j2me-web；探测只记进诊断包。跨源部署读不到 iframe，到不了这里。
      */
      const loaderBroken = (why: string) => {
        if (destroyed || failed || readySent) return
        startJ2meWebFallback(why)
      }
      if (cdnReloaded) {
        void runCdnProbe().then((result) => {
          if (destroyed || failed || readySent) return
          diagLog('j2me', 'warn', `第二次加载失败后的 CheerpJ CDN 探测：${result}`)
          if (result === 'down') cheerpjConfirmedDown = true
          loaderBroken(`CheerpJ loader 两次都没执行起来（CDN 探测：${result}）`)
        })
        return
      }
      cdnReloaded = true
      void runCdnProbe().then((result) => {
        if (destroyed || failed || readySent) return
        if (result !== 'ok') {
          diagLog('j2me', 'warn', `CheerpJ CDN 再探：${result}，不再重载`)
          if (result === 'down') cheerpjConfirmedDown = true
          loaderBroken(`CheerpJ loader 没执行起来，CDN 再探：${result}`)
          return
        }
        // 这回连得上：一时抖动。重载 run.html 一次，看门狗从头计
        diagLog('j2me', 'info', 'CheerpJ CDN 再探连得上，原地重载 run.html 一次')
        resetStartWatch()
        try {
          win.location.reload()
        } catch {
          loaderBroken('CheerpJ loader 没执行起来，run.html 也重载不了')
        }
      })
      return
    }
    setupFrameCapabilities(win)
  })
  iframe.addEventListener('error', () => {
    if (destroyed) return
    /*
      ⚠️ 就绪之后不能再走 onError —— 播放器那边 onReady 之后的 onError 一律等于
      **拆会话**（第一轮体检定下的铁律，见 emulator_audit 记忆）。游戏已经在跑了，
      一个迟到的 iframe error（比如 destroy 里把 src 设回 about:blank 时序上抢跑）
      不该把玩家正在玩的这一局连根拆掉。就绪后只留一行日志。
    */
    if (readySent) {
      console.warn('[j2me] 就绪之后 iframe 报了 error，忽略（不拆会话）')
      return
    }
    stopReadyWatch()
    stopPoll()
    if (failed) return
    failed = true
    if (edgeOn && !fallbackActive) markJ2meEdgeFailed()
    if (fallbackTimer) {
      window.clearTimeout(fallbackTimer)
      fallbackTimer = 0
    }
    options.onError?.(fallbackActive
      ? fmt(rt.j2meFallbackFailed, { msg: '备用运行时页面加载失败' })
      : fmt(rt.j2meLoadFailed, { path: J2ME_PATH }), 'runtime')
  })
  container.appendChild(iframe)

  let destroyed = false
  /** 本次上传的临时文件名，销毁时要通知后端删掉 */
  let tempName: string | null = null
  /** 心跳：玩的时间超过服务端 TTL 时，防止文件被清扫掉 */
  let heartbeat: ReturnType<typeof setInterval> | null = null

  // 页面关闭时也要删：unmount 在这种情况下不会执行。
  // 但 pagehide 也会在页面进 bfcache 时触发（手机上切个 App、点外链再返回），
  // 那种情况页面稍后还会复活、游戏还在跑，删了就变成 404「临时文件已过期」。
  // event.persisted 为 true 就是进 bfcache，不能删。
  const onPageHide = (e: PageTransitionEvent) => {
    if (e.persisted) return
    if (tempName) releaseTempJar(tempName)
  }
  window.addEventListener('pagehide', onPageHide)

  void (async () => {
    let startupPhase: 'rom' | 'runtime' = 'rom'
    try {
      let name = ''
      if (packedName) {
        /*
          先问一声服务端能不能解：没配 ROM_PACK_SECRET、对象不在 R2 或旧服务端没有这条路时，
          退回原来的「浏览器解包 + 上传」，不能让 CheerpJ 拿着一个 404 名字干等两分钟。
          这次 HEAD 同时让服务端把解好的 JAR 放进内存，CheerpJ 随后的 Range 直接命中。
        */
        options.onProgress?.({ phase: 'rom' })
        const probe = new AbortController()
        const abortProbe = () => probe.abort(loadAbort.signal.reason)
        loadAbort.signal.addEventListener('abort', abortProbe, { once: true })
        let probeTimer: ReturnType<typeof setTimeout> | undefined
        const ok = await Promise.race([
          fetch(`${J2ME_PATH}jar/${packedName}`, { method: 'HEAD', signal: probe.signal })
            .then((res) => res.ok)
            .catch(() => false),
          new Promise<false>((resolve) => {
            probeTimer = window.setTimeout(() => {
              probe.abort()
              resolve(false)
            }, 2_000)
          }),
        ]).finally(() => {
          if (probeTimer !== undefined) window.clearTimeout(probeTimer)
          loadAbort.signal.removeEventListener('abort', abortProbe)
        })
        if (destroyed) return
        if (ok) {
          name = packedName
          needsTempJar = false
        } else {
          console.warn(`[j2me] 服务端解包 ${packedName} 不可用，改由浏览器解包上传`)
        }
      }
      if (name) {
        // 服务端解包那条路已经拿到名字
      } else if (needsTempJar) {
        // 本地 jar 要先传到后端才能被 freej2me-web 取到。fetch 拿不到上传进度
        // （只有 XHR 的 upload.onprogress 有），所以这里只报阶段，UI 转不确定态。
        options.onProgress?.({ phase: 'rom' })
        const loaded = await loadGameBytes(options.game, options.onProgress, loadAbort.signal, undefined, options.onRomLoadStart, options.onRomNetworkStage)
        if (destroyed || loadAbort.signal.aborted) return
        const data = loaded.data
        // 后端还会独立再验一次；前端先验是为了不上传明显损坏的包，也能立刻给玩家准确提示。
        assertJar(data)
        jarBytesForScan = data
        // ROM 已经完整读出并通过校验；后面的临时盘上传和 CheerpJ 启动属于站点运行设施。
        startupPhase = 'runtime'
        name = await uploadTempJar(data, loadAbort.signal)
        if (destroyed) {
          // 上传期间已经被卸载了，直接把刚传上去的删掉
          releaseTempJar(name)
          return
        }
        tempName = name
        // 每 2 分钟续一次期。服务端默认 TTL 30 分钟，留足余量。
        heartbeat = setInterval(() => {
          if (tempName) keepaliveTempJar(tempName)
        }, 120_000)
      } else {
        name = directName ?? j2meFileName(options.game as string)
      }
      jarName = name
      startupPhase = 'runtime'
      maybeStartJ2meWebFallback()
      if (destroyed || failed || fallbackActive) return
      // 此时已通过年龄门和语言选择，运行时与本局资源一起启动。
      options.onProgress?.({ phase: 'engine' })
      if (destroyed || failed || fallbackActive) return
      diagLog('j2me', 'info', memoryMode ? '并行启动 CheerpJ 和游戏下载' : '并行启动 CheerpJ 和资源预热')
      srcSet = true
      /*
        启动看门狗挂在这里 —— **不是**在 iframe 的 load 回调里。
        以前它只在「同源」那一支里武装，于是两种故障都能把玩家钉在遮罩后面：
          · load 一直不触发（run.html 被中间设备挂住、请求永不完成）；
          · 跨源部署（VITE_J2ME_PATH 指到别的域名）—— 那条路只等 load 就 sendReady，
            没有任何超时，load 不来就永远没有错误可重试。
        现在两边共用一个从「设 src」就开始计时的预算：CheerpJ 冷启动本来就慢，
        但慢和死是两回事，到点必须报出来（j2meStartTimeout）。
      */
      resetStartWatch()
      onReadyVisibilityChange = () => {
        // 浏览器会暂停或合并后台定时器；恢复时从当前时刻重新计，不能补算隐藏期间的时间。
        lastTick = performance.now()
      }
      document.addEventListener('visibilitychange', onReadyVisibilityChange)
      readyTimer = window.setInterval(() => {
        if (destroyed || readySent) return stopReadyWatch()
        const now = performance.now()
        const elapsed = now - lastTick
        lastTick = now
        // 后台被节流时 CheerpJ 本来就起不动，这段不算
        if (document.visibilityState === 'hidden') return
        // 即使浏览器没有及时发 visibilitychange，也不让单次长间隔吞掉启动预算。
        const step = Math.min(Math.max(elapsed, 0), 2_000)
        foregroundMs += step
        stalledMs += step
        const count = frameResourceCount()
        if (count > seenResources) {
          seenResources = count
          stalledMs = 0
        }
        // 游戏下载与 JVM 并行时，iframe 看不到父页面的网络进度。
        if (memoryPending && now - memoryActivityAt < J2ME_FALLBACK_STALL_MS) stalledMs = 0
        const canFallback = !crossOrigin && Boolean(jarName) && jarM3g !== true
        const stallLimit = canFallback ? J2ME_FALLBACK_STALL_MS : J2ME_STALL_TIMEOUT_MS
        if (stalledMs < stallLimit && foregroundMs < J2ME_READY_HARD_CAP_MS) return
        if (canFallback && jarM3g === undefined && foregroundMs < J2ME_READY_HARD_CAP_MS) {
          // 换之前先确认备用运行时跑得了这款游戏；查的这几秒照常计时，查完下一跳再决定
          checkJarM3g()
          return
        }
        stopReadyWatch()
        stopPoll()
        if (canFallback) {
          const why = `CheerpJ 前台 ${Math.round(foregroundMs / 1000)}s、其中 ${Math.round(stalledMs / 1000)}s 没有新请求完成`
          diagLog('j2me', 'warn', `${why}，iframe 共完成 ${Math.max(seenResources, 0)} 个请求；${cheerpjCdnSummary() ?? 'CheerpJ CDN 读不到'}`)
          // 卡死与 CDN 连不连得上无关（探测常常是 ok），直接换；探测结果只进诊断包
          startJ2meWebFallback(why)
          void runCdnProbe().then((result) => diagLog('j2me', 'info', `换备用运行时时的 CheerpJ CDN 探测：${result}`))
          return
        }
        diagLog('j2me', 'warn', `放弃：前台 ${Math.round(foregroundMs / 1000)}s，其中 ${Math.round(stalledMs / 1000)}s 没有新请求完成，iframe 共完成 ${Math.max(seenResources, 0)} 个请求；${cheerpjCdnSummary() ?? 'CheerpJ CDN 读不到'}`)
        /*
          'runtime'：JVM 没起来是运行时设施的事，换语言 ROM 修不好。不带 scope 时播放器会把它当内容错，
          逐个语言槽各等一轮（2026-11-13《帝国时代 3》en 失败后又去试 zh-Hans，玩家白等 4 分钟）。
          判死前再探一次 CDN：明确 down 才启用兼容性有限的备用运行时，其他结果按启动故障处理。
        */
        void runCdnProbe().then((result) => {
          if (destroyed) return
          diagLog('j2me', 'warn', `判死前 CheerpJ CDN 探测：${result}`)
          if (result === 'down') {
            cheerpjConfirmedDown = true
            maybeStartJ2meWebFallback()
          } else {
            fail(rt.j2meStartTimeout)
          }
        })
      }, 1_000)
      edgeOn = await edgeReady
      if (destroyed || failed || fallbackActive) return
      if (edgeBase && !memoryMode) diagLog('j2me', 'info', edgeOn ? `大文件走加速入口 ${edgeBase}` : '加速入口的 SW 没装上，走同源')
      iframe.src = buildJ2meUrl(J2ME_PATH, name, { fractionScale: true, mobile: touchControls, edge: edgeOn, memory: memoryMode })
    } catch (e) {
      if (destroyed || failed) return
      const msg = e instanceof Error ? e.message : String(e)
      const scope = startupPhase === 'rom'
        ? isRomNetworkFailure(e) ? 'network' : 'content'
        : 'runtime'
      options.onError?.(fmt(rt.j2meUploadFailed, { msg }), scope)
    }
  })()

  const destroy = () => {
    destroyed = true
    warmAbort.abort()
    loadAbort.abort()
    probeAbort.abort()
    stopReadyWatch()
    stopCdnSnapshot()
    stopFramePerf?.()
    stopFramePerf = null
    stopPoll()
    window.removeEventListener('message', onJ2meWebMessage)
    if (fallbackTimer) {
      window.clearTimeout(fallbackTimer)
      fallbackTimer = 0
    }
    pad?.stop()
    pad = null
    audio = null
    window.removeEventListener('pagehide', onPageHide)
    if (heartbeat) clearInterval(heartbeat)
    if (tempName) {
      releaseTempJar(tempName)
      tempName = null
    }
    try {
      iframe.src = 'about:blank'
    } catch {
      /* ignore */
    }
    iframe.remove()
  }

  return {
    caps,
    destroy,
    volume,
    /*
      物理手柄这一路会从拿着焦点的那个文档读（见上面 startGamepadBridge 的 getPads），
      所以交焦点不会把它读没。键盘更是要靠它：
      FreeJ2ME 的按键监听挂在 iframe 内部。
    */
    focus: focusJ2me,
    // 手柄面板要报「检测到哪些手柄」，同样得问 iframe 那个文档
    gamepads: () => frameGamepads(iframe),
    setVolume(next: number) {
      volume = Math.max(0, Math.min(1, next))
      audio?.apply(volume)
    },
    async screenshot() {
      const display = displayOf()
      return display ? await canvasToBlob(display) : null
    },
    captureSources(): CaptureSources | null {
      const display = displayOf()
      if (!display) return null
      const src = audio?.primary()
      return { canvas: display, audioNode: src?.node ?? null, audioContext: src?.context ?? null }
    },
  }
}
