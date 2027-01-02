/**
 * PPSSPP 浏览器运行时。
 *
 * 这里不能接 EmulatorJS 的 PPSSPP 核心：那条路会先把整份 ISO 下载成 Blob，再复制进
 * Emscripten 内存。PSP 镜像常见 1~1.8GB，手机还没进游戏就会被内存峰值杀掉。
 *
 * 本适配器只传 URL、文件名和已验证的总大小。真正的随机读取发生在自建 PPSSPP 核心的
 * WasmRangeFileLoader 中：2MB 固定块、96MB LRU、每次响应必须是 206。这样浏览器不会
 * 持有整张盘，断线重试也只重取当前块。
 */
import type { Capability, CaptureSources, MountOptions, RuntimeHandle } from '../types'
import { focusFrame, frameGamepads } from '../frameFocus'
import { captureCanvasScreenshot } from '../recorder'
import { PPSSPP_VERSION, ppssppFrameUrl } from '../paths'
import { probeRange, type ProbeResult } from '../remoteDisc'
import { selectPspRangeRoute } from '../pspRangeProbe'
import { isRomContentFailure, isRomNetworkFailure, markRomContentFailure, markRomNetworkFailure } from '../loadProgress'
import { downloadPspDisc, PspDiscStorageError } from '../pspFullDownload'
import { alternateRomUrls, rememberRomHostForUrl } from '@/services/romHosts'
import { rankRomRoutes, recordRomRouteFailure, recordRomRouteTransfer } from '@/services/romRouteHealth'
import { fmt, getT } from '@/services/i18n'
import { diagLog, registerDiagnosticSnapshot, watchFramePerformance } from '@/services/startupDiagnostics'
import { isBrokenPspFrame } from '../pspFrame'
import { pspSystemLanguage } from '../pspLanguage'
import { pspHotBlocksFor, type PspHotBlocks } from '@/data/pspHotBlocks'
import { createVisibilityTimeout, type VisibilityTimeout } from '../visibilityTimeout'

const BRIDGE_SOURCE = '8bitgo-ppsspp-bridge'
const BRIDGE_VERSION = 1
const HOST_TIMEOUT_MS = 120_000
// 大型 CHD 的冷启动实测可超过两分钟；启动完成由核心的 Booted 信号判定，五分钟只负责兜住
// 真正卡死的会话，不能再让一个与镜像大小无关的短计时器误杀仍在正常 Range 读盘的游戏。
const MOUNT_TIMEOUT_MS = 300_000
/** 等 mount 期间给播放器启动看门狗报活的间隔，必须远小于它的 120 秒 */
const MOUNT_HEARTBEAT_MS = 15_000
const RANGE_PROBE_TIMEOUT_MS = 20_000
/** 桥（host.js）写进 #status 的两句文案。改桥文案时 check-ppsspp 会提醒同步这里 */
const CORE_PROGRESS_TEXT = /正在下载 PSP 核心资源…\s*(\d{1,3})%/
const STREAM_READ_TEXT = /正在流式读取游戏/

interface BridgeMessage {
  source?: string
  version?: number
  type?: string
  requestId?: number
  ok?: boolean
  payload?: unknown
  error?: string
  diagnostics?: string
  loaded?: number
  total?: number
}

interface RemoteDiscDescriptor {
  url: string
  name: string
  size: number
  alternateUrls?: string[]
  /** 录制好的开局读盘顺序；没录过或镜像换过代次就没有 */
  hot?: PspHotBlocks
}

interface PPSSPPFrameWindow extends Window {
  __8bitgoPspShutdown?: () => Promise<boolean>
  Module?: {
    __ppssppAudio?: {
      context?: AudioContext
      /** 核心建的总输出 GainNode（source → output → destination），音量直接调它的 gain */
      node?: AudioNode
    }
    __ppssppBridgePopupOpen?: () => boolean
  }
}

function discNameOf(game: File | string, fallback: string): string {
  if (game instanceof File) return game.name
  try {
    const pathname = new URL(game, location.href).pathname
    const name = pathname.slice(pathname.lastIndexOf('/') + 1)
    if (name) return decodeURIComponent(name)
  } catch {
    /* URL 不合法时仍保留一个带后缀的名字，PPSSPP 会再给出真正的读取错误。 */
  }
  return /\.(?:iso|cso|chd|pbp|elf|prx)$/i.test(fallback) ? fallback : `${fallback}.iso`
}

export function mount(container: HTMLElement, options: MountOptions): RuntimeHandle {
  const rt = getT().runtime
  const caps = new Set<Capability>()
  let destroyed = false
  let ready = false
  let bootStarted = false
  let requestId = 0
  let hostTimeout: VisibilityTimeout | null = null
  let fatalReported = false
  const probeController = new AbortController()
  let remoteProbe: Promise<{ url: string; result: ProbeResult }> | null = null
  let speculativeProbe = false
  let remoteDiscUrl = ''
  let remoteDiscAlternates: string[] = []
  /** 远程流式：探测到的镜像总字节。核心资源下载完、开始读盘时才把它作为 rom 阶段报出去 */
  let streamDiscSize = 0
  let romPhaseReported = false
  let coreWatch: MutationObserver | null = null
  /** 工具栏音量（0~1，静音时为 0）。核心可能重建 AudioContext，定时把新 GainNode 也拉到这个值 */
  let volume = 1
  let volumeTimer = 0
  const pending = new Map<number, {
    resolve: (value: unknown) => void
    reject: (error: Error) => void
    timeout: VisibilityTimeout | null
    activityTimeoutMs: number
  }>()

  const iframe = document.createElement('iframe')
  iframe.title = `${options.gameName} · PPSSPP`
  iframe.tabIndex = 0
  iframe.style.cssText = 'width:100%;height:100%;border:0;display:block;background:#000'
  iframe.referrerPolicy = 'same-origin'
  iframe.setAttribute('allow', 'autoplay; fullscreen; gamepad; cross-origin-isolated')
  iframe.setAttribute(
    'sandbox',
    'allow-scripts allow-same-origin allow-pointer-lock allow-downloads allow-forms allow-modals',
  )

  const post = (type: string, payload: Record<string, unknown> = {}, transfer: Transferable[] = []) => {
    iframe.contentWindow?.postMessage(
      { source: BRIDGE_SOURCE, version: BRIDGE_VERSION, type, ...payload },
      location.origin,
      transfer,
    )
  }

  const armPendingTimeout = (id: number, entry: NonNullable<ReturnType<typeof pending.get>>) => {
    if (entry.timeout) {
      entry.timeout.reset()
      return
    }
    entry.timeout = createVisibilityTimeout(entry.activityTimeoutMs || MOUNT_TIMEOUT_MS, () => {
      if (pending.get(id) !== entry) return
      pending.delete(id)
      entry.reject(new Error('PPSSPP 响应超时'))
    })
  }

  const refreshPendingActivity = () => {
    for (const [id, entry] of pending) {
      if (entry.activityTimeoutMs) armPendingTimeout(id, entry)
    }
  }

  const request = (
    type: string,
    payload: Record<string, unknown>,
    activityTimeoutMs = 0,
    transfer: Transferable[] = [],
  ): Promise<unknown> => {
    if (destroyed || fatalReported) return Promise.reject(new Error('PPSSPP 会话已经关闭'))
    const id = ++requestId
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, timeout: null, activityTimeoutMs }
      pending.set(id, entry)
      armPendingTimeout(id, entry)
      post(type, { ...payload, requestId: id }, transfer)
    })
  }

  const rejectPending = (message: string) => {
    for (const entry of pending.values()) {
      entry.timeout?.dispose()
      entry.reject(new Error(message))
    }
    pending.clear()
  }

  const failSession = (message: string, pendingMessage = 'PPSSPP 会话启动失败', scope: 'runtime' | 'content' | 'config' | 'network' = 'runtime') => {
    if (destroyed || fatalReported) return
    fatalReported = true
    hostTimeout?.dispose()
    hostTimeout = null
    probeController.abort(new Error(pendingMessage))
    rejectPending(pendingMessage)
    options.onError?.(message, scope)
  }

  const reportFatal = (message: string, scope: 'runtime' | 'content' | 'config' | 'network' = 'runtime') => {
    // 2026-11-02 后台：沙特玩家《初音未来》两次「Out of memory」。PSP 核心是 512MB 起步的共享内存，
    // 再加 96MB 读盘缓存，手机上长不动就 abort；重试同一台机器前要先腾出内存，直说比一串英文管用。
    if (/out of memory|could not allocate memory|cannot allocate wasm memory/i.test(message)) {
      failSession(rt.ejsOutOfMemory, message, scope)
      return
    }
    failSession(fmt(ready ? rt.ppssppRuntimeFailed : rt.ppssppLoadFailed, { msg: message }), message, scope)
  }

  /**
   * 探测失败要记进线路记分板：优选域名失效时 Cloudflare 秒回 409，以前不算故障，每局都先撞一遍。
   * 404 / 410 是对象不在，会话取消或输给更快的线路也不算线路的错。
   */
  async function probeScoredRange(url: string, signal: AbortSignal, timeoutMs: number): Promise<ProbeResult> {
    const result = await probeRange(url, signal, timeoutMs)
    if (!signal.aborted && !result.rangeSupported && !result.missingResource) {
      recordRomRouteFailure(url, result.networkFailure ? 'network' : 'server')
    }
    return result
  }

  /** 读盘代理按线路累计的正文字节与耗时；只把上次采样之后的增量写进记分板，供下一局选线 */
  const scoredRoutes = new Map<string, { bytes: number; ms: number }>()
  function recordStreamRoutes(sample: unknown) {
    const routes = (sample as { broker?: { routes?: unknown } } | null)?.broker?.routes
    if (!Array.isArray(routes)) return
    for (const route of routes as { url?: unknown; bytes?: unknown; ms?: unknown }[]) {
      const url = typeof route?.url === 'string' ? route.url : ''
      const bytes = Number(route?.bytes)
      const ms = Number(route?.ms)
      if (!url || !Number.isFinite(bytes) || !Number.isFinite(ms)) continue
      const last = scoredRoutes.get(url) ?? { bytes: 0, ms: 0 }
      if (bytes <= last.bytes || ms <= last.ms) continue
      recordRomRouteTransfer(url, bytes - last.bytes, ms - last.ms)
      scoredRoutes.set(url, { bytes, ms })
    }
  }

  function startRemoteProbe(game: string): Promise<{ url: string; result: ProbeResult }> {
    if (!remoteProbe) {
      // 按线路记分板排序（services/romRouteHealth.ts）：熔断中 / 明显更慢的线路排到后面，不再每局先撞它
      const candidates = rankRomRoutes([game, ...alternateRomUrls(game)])
      remoteProbe = selectPspRangeRoute(candidates, probeController.signal, probeScoredRange).then(({ url, result }) => {
        if (result.rangeSupported && result.size) {
          remoteDiscUrl = url
          remoteDiscAlternates = candidates.filter((candidate) => candidate !== url)
          if (url !== game) {
            rememberRomHostForUrl(url)
            diagLog('download', 'warn', 'PPSSPP Range 探测切换线路：', game, '→', url)
          }
        }
        return { url, result }
      })
      // 冷启动时探测会早于 iframe 的 host-ready 完成；先接住拒绝，等 boot 消费原始错误。
      void remoteProbe.catch(() => {})
    }
    return remoteProbe
  }

  async function prepareGame(): Promise<File | RemoteDiscDescriptor> {
    if (options.game instanceof File) {
      options.onProgress?.({
        phase: 'rom',
        loaded: options.game.size,
        total: options.game.size,
        ratio: 1,
        cached: true,
      })
      return options.game
    }

    // 流式读盘时 rom 阶段要等核心资源下完才开始（见 watchCoreDownload），这里不能先报 rom
    if (options.pspLoadMode === 'download') options.onProgress?.({ phase: 'rom', loaded: 0 })
    // host-ready 只说明 iframe 的桥已经加载，不能拿它当网络超时。旧实现会在一个永不返回的
    // Range 探测上无限挂住，而且 destroy 后请求仍继续占连接；这里给探测独立的截止时间。
    let probeTimedOut = false
    const probeTimeout = createVisibilityTimeout(RANGE_PROBE_TIMEOUT_MS, () => {
      probeTimedOut = true
      probeController.abort()
    })
    let probe: ProbeResult
    let probeNetworkFailure = false
    let probeMissingResource = false
    try {
      let selected = await startRemoteProbe(options.game)
      probe = selected.result
      probeNetworkFailure = Boolean(probe.networkFailure)
      probeMissingResource = Boolean(probe.missingResource)
      // 提前探测可能刚好撞上短暂断网；iframe 下载的这段时间网络已恢复时，不能把那次
      // 失败永久当成“服务器不支持 Range”。正式挂盘前只补探一次，仍受同一个截止时间约束。
      if (speculativeProbe && !probe.rangeSupported && !probeController.signal.aborted) {
        speculativeProbe = false
        remoteProbe = null
        selected = await startRemoteProbe(options.game)
        probe = selected.result
        probeNetworkFailure ||= Boolean(probe.networkFailure)
        probeMissingResource ||= Boolean(probe.missingResource)
      }
    } finally {
      probeTimeout.dispose()
    }
    if (!probe.rangeSupported || !probe.size) {
      if (probeNetworkFailure || probeTimedOut) throw markRomNetworkFailure(new Error('PPSSPP 光盘 Range 探测网络失败'))
      if (probeMissingResource) throw markRomContentFailure(new Error('PPSSPP 光盘 ROM 返回 HTTP 404/410'))
      throw new Error(rt.ppssppNoRange)
    }
    if (options.pspLoadMode === 'download') {
      try {
        return await downloadPspDisc(
          remoteDiscUrl || options.game,
          discNameOf(options.game, options.gameName),
          probe.size,
          probeController.signal,
          options.onProgress,
          remoteDiscAlternates,
        )
      } catch (error) {
        if (!(error instanceof PspDiscStorageError) || probeController.signal.aborted) throw error
        // WebView 可能只有目录接口，没有可写文件。远端盘已通过 Range 探测，可以直接流式启动。
        diagLog('ppsspp', 'warn', '完整镜像无法写入浏览器存储，改用流式读盘')
      }
    }
    streamDiscSize = probe.size
    return {
      url: remoteDiscUrl || options.game,
      name: discNameOf(options.game, options.gameName),
      size: probe.size,
      alternateUrls: remoteDiscAlternates,
      hot: pspHotBlocksFor(remoteDiscUrl || options.game),
    }
  }

  const frameWindow = () => {
    try {
      return iframe.contentWindow as PPSSPPFrameWindow | null
    } catch {
      return null
    }
  }

  const frameCanvas = (): HTMLCanvasElement | null => {
    try {
      const canvas = iframe.contentDocument?.getElementById('canvas') as HTMLCanvasElement | null
      return canvas && canvas.tagName === 'CANVAS' ? canvas : null
    } catch {
      return null
    }
  }

  /**
   * 音量走核心自己的总输出 GainNode（PPSSPPSDL.js 里 `output=context.createGain()`）。
   * 返回是否真的调到了：Booted 前核心还没建音频，调用方据此决定要不要继续盯。
   */
  const applyVolume = (): boolean => {
    const audio = frameWindow()?.Module?.__ppssppAudio
    const gain = (audio?.node as GainNode | undefined)?.gain
    if (!gain || typeof gain.value !== 'number') return false
    if (Math.abs(gain.value - volume) > 0.001) {
      try {
        // 短斜坡，拖滑块时不出拉链声
        gain.setTargetAtTime(volume, audio?.context?.currentTime ?? 0, 0.015)
      } catch {
        gain.value = volume
      }
    }
    return true
  }

  /** 进入 rom 阶段（只一次）：核心资源下完、PPSSPP 开始读盘。loaded 是本局累计网络字节 */
  const reportRomPhase = (loaded = 0, total = streamDiscSize) => {
    stopCoreWatch()
    romPhaseReported = true
    options.onProgress?.({ phase: 'rom', loaded, total, streaming: true })
  }

  function stopCoreWatch() {
    coreWatch?.disconnect()
    coreWatch = null
  }

  /**
   * 远程流式启动时，mount-remote 之后桥才去下 36MB 核心（JS / WASM / data），这一段以前
   * 完全没有进度：host-ready 一到就报了 rom，进度条 engine 那一半一秒就走完，真正最长的
   * 核心下载却挤在只占 10% 的 rom 段里，条子停在 50% 二十秒，速度栏还显示探测那 2 字节
   * 算出来的「1 B/s」（2026-11-04《GT 赛车》实测）。
   *
   * 桥（不可变的 v20 实体目录）只把核心进度写进自己的 #status，这里同源观察那行字：
   * 「正在下载 PSP 核心资源… NN%」→ engine 阶段的 ratio；换成读盘文案或收到第一条
   * stream-progress 就进 rom 阶段。文案的出处由 check-ppsspp 守着，变了只是退回计时推进。
   */
  const watchCoreDownload = () => {
    let status: HTMLElement | null = null
    try {
      status = iframe.contentDocument?.getElementById('status') ?? null
    } catch {
      status = null
    }
    if (!status || typeof MutationObserver === 'undefined') return
    let lastRatio = -1
    let lastStatusText = ''
    const read = () => {
      if (destroyed || romPhaseReported) return stopCoreWatch()
      const text = status?.textContent ?? ''
      if (text !== lastStatusText) {
        lastStatusText = text
        refreshPendingActivity()
      }
      const core = CORE_PROGRESS_TEXT.exec(text)
      if (core) {
        // 留 5% 给 WASM 编译和解包：data 收完到核心真正起来之间还有几秒
        const ratio = Math.min(0.95, Number(core[1]) / 100 * 0.95)
        if (ratio > lastRatio) {
          lastRatio = ratio
          options.onProgress?.({ phase: 'engine', ratio })
        }
        return
      }
      if (STREAM_READ_TEXT.test(text)) reportRomPhase()
    }
    coreWatch = new MutationObserver(read)
    coreWatch.observe(status, { childList: true, characterData: true, subtree: true })
    read()
  }

  async function boot(): Promise<void> {
    // iframe 恢复缓存或脚本被重复执行时可能再次发 host-ready；第二次 boot 会同时挂两张盘，
    // 而 host 只允许 start 一次，外层就会把真实成功误报成失败。
    if (bootStarted || destroyed || fatalReported) return
    bootStarted = true
    let romPrepared = false
    try {
      if (!globalThis.crossOriginIsolated || typeof SharedArrayBuffer === 'undefined') {
        throw new Error(rt.ppssppNeedsIsolation)
      }
      const game = await prepareGame()
      romPrepared = true
      if (destroyed || fatalReported) return
      // 存档包必须带站内游戏身份，不能只信 PPSSPP 盘内文件名：同一游戏的地区版/汉化版
      // 可能共享标题，读错状态的结果通常不是明确报错，而是几分钟后随机崩溃。
      const stateId = options.gameSlug || `local:${discNameOf(options.game, options.gameName)}`
      const language = pspSystemLanguage(options.romLang, navigator.language)
      /*
        单个 300 秒绝对计时会杀掉仍在下载的弱网会话。只要核心百分比或 ROM Range 字节仍前进，
        就续一段 300 秒空闲窗口；完全没有进展时仍会超时。外层 120 秒看门狗仍通过心跳知道会话活着。
      */
      const mountHeartbeat = window.setInterval(() => {
        if (!destroyed && !fatalReported && !ready && document.visibilityState !== 'hidden') options.onStartupActivity?.()
      }, MOUNT_HEARTBEAT_MS)
      try {
        if (game instanceof File) await request('mount-local', { file: game, stateId, language }, MOUNT_TIMEOUT_MS)
        else {
          const mounted = request('mount-remote', { remote: game, stateId, language }, MOUNT_TIMEOUT_MS)
          if (streamDiscSize) watchCoreDownload()
          await mounted
        }
      } finally {
        window.clearInterval(mountHeartbeat)
      }
      stopCoreWatch()
      if (destroyed || fatalReported) return

      ready = true
      options.onProgress?.({ phase: 'starting', startup: 1 })
      caps.add('gamepad')
      // PPSSPP 自己绘制完整 PSP 触屏按键，不再叠本站只有八键的通用面板。
      caps.add('enginePad')
      caps.add('saveState')
      caps.add('remapKeys')
      /*
        2026-11-04《GT 赛车》：PSP 以前只给存读档和改键，工具栏没有音量、截图、录像。
        画面是 transferControlToOffscreen 之后的占位 canvas：getContext 会抛，但 captureStream
        照常出帧（直播一直靠它），截图也走 captureStream，不碰 toBlob。
      */
      caps.add('volume')
      if (frameCanvas() && typeof HTMLCanvasElement.prototype.captureStream === 'function') {
        caps.add('screenshot')
        if (typeof MediaRecorder !== 'undefined') caps.add('record')
      }
      applyVolume()
      options.onCaps?.(caps)
      options.onReady?.()
      options.onStart?.()
      focusFrame(iframe)
    } catch (error) {
      if (!destroyed) {
        reportFatal(
          error instanceof Error ? error.message : String(error),
          !romPrepared && isRomNetworkFailure(error)
            ? 'network'
            : isRomContentFailure(error)
              ? 'content'
              : error instanceof Error && (error.message === rt.ppssppNeedsIsolation || error.message === rt.ppssppNoRange)
                ? 'config'
                : 'runtime',
        )
      }
    }
  }

  const onMessage = (event: MessageEvent) => {
    if (destroyed || fatalReported || event.source !== iframe.contentWindow || event.origin !== location.origin) return
    const message = event.data as BridgeMessage | null
    if (!message || message.source !== BRIDGE_SOURCE || message.version !== BRIDGE_VERSION) return

    if (message.type === 'host-ready') {
      hostTimeout?.dispose()
      hostTimeout = null
      void boot()
      return
    }
    if (message.type === 'stream-progress' && Number.isFinite(message.loaded) && Number.isFinite(message.total)) {
      refreshPendingActivity()
      const loaded = Math.max(0, Number(message.loaded))
      const total = Math.max(0, Number(message.total))
      lastStream = { loaded, total }
      // loaded 是本局累计网络字节，不是光盘顺序位置；随机寻道会重复取块，甚至可能超过 total。
      // 把它除以镜像容量当完成度，会谎称玩家必须下载完整 1.45GB，也会让进度条忽快忽慢。
      if (!romPhaseReported) reportRomPhase(loaded, total)
      else options.onProgress?.({ phase: 'rom', loaded, total, streaming: true })
      return
    }
    if (message.type === 'performance') {
      lastPerformance = (message as BridgeMessage & { sample?: unknown }).sample ?? null
      recordStreamRoutes(lastPerformance)
      return
    }
    if (message.type === 'save-warning') {
      if (message.error) options.onSaveWarning?.(message.error)
      return
    }
    if (message.type === 'runtime-error') {
      if (message.diagnostics) diagLog('ppsspp', 'error', '运行时 worker 调用栈', message.diagnostics)
      reportFatal(message.error || 'PPSSPP 运行时发生致命错误')
      return
    }
    if (message.type !== 'response' || !Number.isInteger(message.requestId)) return
    const entry = pending.get(message.requestId as number)
    if (!entry) return
    pending.delete(message.requestId as number)
    entry.timeout?.dispose()
    entry.timeout = null
    if (message.ok) entry.resolve(message.payload)
    else {
      if (message.diagnostics) diagLog('ppsspp', 'error', '运行时 worker 调用栈', message.diagnostics)
      entry.reject(new Error(message.error || 'PPSSPP 运行时返回错误'))
    }
  }
  window.addEventListener('message', onMessage)

  iframe.addEventListener('error', () => {
    reportFatal('运行时页面加载失败')
  })

  /*
    启动诊断包（后台「错误诊断」页，2026-11-11）：PSP 以前失败 / 慢启动时只有一句摘要，
    看不出时间花在核心下载、挂盘还是读盘。这里把桥的 #status 阶段文字、核心的错误 / 警告输出、
    iframe 里的核心下载请求，以及打包那一刻的读盘字节数和最近一次帧率 / 预读采样都交给诊断包。
    读盘的 Range 请求跑在 pthread Worker 里，外面看不到单个请求，只能靠这份汇总。
  */
  let stopFramePerf: (() => void) | null = null
  let statusWatch: MutationObserver | null = null
  let lastStream: { loaded: number; total: number } | null = null
  let lastPerformance: unknown = null
  const stopSnapshot = registerDiagnosticSnapshot(() => {
    let status = ''
    try {
      status = iframe.contentDocument?.getElementById('status')?.textContent?.trim() ?? ''
    } catch { /* 跨源或已移除 */ }
    const mb = (n: number) => `${(n / 1048576).toFixed(1)}MB`
    const mode = options.game instanceof File ? 'local' : options.pspLoadMode === 'download' ? 'download' : 'stream'
    const parts = [
      `PSP 现场：模式 ${mode}`,
      `镜像 ${streamDiscSize ? mb(streamDiscSize) : '?'}`,
      `已读 ${lastStream ? mb(lastStream.loaded) : '0'}`,
      `核心${ready ? '已' : '未'}启动`,
      `跨源隔离 ${globalThis.crossOriginIsolated ? '是' : '否'}`,
      status ? `状态「${status}」` : '',
      lastPerformance ? `最近采样 ${JSON.stringify(lastPerformance)}` : '',
    ]
    return parts.filter(Boolean).join('，')
  })
  /**
   * 有的游戏（《青空下的约定》）每隔一两帧就重新登记同一个 VBLANK 回调，核心每次都按错误级别打一行
   * 「duplicate handler」，每秒约 30 行。原登记一直有效，PPSSPP 源码也注明很常见。不拦的话控制台刷屏，
   * 几秒就把只有 80 行的诊断缓冲占满（每行时间戳不同，去重挡不住），真出故障时现场已经被挤掉。
   */
  const NOISY_CORE_LINE = /sceKernelRegisterSubIntrHandler\(.*duplicate handler/
  /** 核心 stdout 里 I[...] 级别的日志很多，只留错误 / 警告和几个关键里程碑 */
  const KEY_CORE_LINE = /(?:^|\s)[EW]\[|Booted|Loading|failed|error|timeout|Range|warn/i
  const tapFrameConsole = (win: Window) => {
    const c = (win as Window & { console?: Console }).console
    if (!c) return
    for (const level of ['error', 'warn', 'log', 'info'] as const) {
      const native = c[level]
      if (typeof native !== 'function') continue
      c[level] = (...args: unknown[]) => {
        try {
          const first = typeof args[0] === 'string' ? args[0] : ''
          const text = args.map((a) => (typeof a === 'string' ? a : '')).join(' ')
          if (NOISY_CORE_LINE.test(text)) return
          // 性能采样每 5 秒一条，交给快照只留最新的，别把日志挤掉
          const isSample = first.includes('性能采样')
          if (!isSample && (level === 'error' || level === 'warn' || KEY_CORE_LINE.test(text))) {
            diagLog('ppsspp', level === 'info' ? 'log' : level, ...args)
          }
        } catch { /* 记日志不能影响核心 */ }
        native.apply(c, args as [])
      }
    }
  }
  iframe.addEventListener('load', () => {
    if (destroyed) return
    if (!ready && !fatalReported && isBrokenPspFrame(iframe)) {
      // 404 / 被拦时不会再有任何桥消息，别让玩家白等两分钟；按网络故障交给播放器重试
      failSession(fmt(rt.ppssppLoadFailed, { msg: 'player frame unavailable' }), 'PPSSPP 播放框架没有加载成功', 'network')
      return
    }
    try {
      const win = iframe.contentWindow
      if (!win) return
      stopFramePerf?.()
      stopFramePerf = watchFramePerformance(win)
      tapFrameConsole(win)
      const status = iframe.contentDocument?.getElementById('status')
      if (status && typeof MutationObserver !== 'undefined') {
        let lastStage = ''
        statusWatch?.disconnect()
        statusWatch = new MutationObserver(() => {
          const text = status.textContent?.trim() ?? ''
          // 下载百分比一秒变好几次，只在阶段名变化时记一行
          const stage = text.replace(/\s*\d{1,3}%\s*$/, '')
          if (stage && stage !== lastStage) {
            lastStage = stage
            diagLog('stage', 'info', text)
          }
        })
        statusWatch.observe(status, { childList: true, characterData: true, subtree: true })
      }
    } catch { /* 诊断不能影响启动 */ }
  })

  options.onCaps?.(caps)
  options.onProgress?.({ phase: 'engine', loaded: 0 })
  // replaceChildren 到 Safari 13.1 才有；播放器容器本来就应该只剩这一项。
  container.textContent = ''
  container.appendChild(iframe)
  // 版本目录是 immutable；这里换的是 index.html 的入口代次，不和核心/桥/data 的缓存数字
  // 强行保持一致。漏掉它时，老访客连新 index.html 都拿不到，更不会看到里面的新桥地址。
  // r=6 虽然保留了主线程 canvas，但 SDL/EGL 只在主线程建出上下文，Worker 的 GLctx 仍为空。
  // r=7 改由 Emscripten WebGL API 建立 Worker 代理上下文，再用 OffscreenFramebuffer 呈现。
  // r=8 把 SDL 原生采样率读取代理回主线程，但 SDL 随后仍会从主线程回调 pthread Wasm。
  // r=9 改成共享环形音频缓冲区，浏览器音频回调不再进入错误的线程局部状态。
  // r=10 给桥初始化加故障边界，避免底层异常丢失具体步骤和调用栈。
  // r=11 临时补齐 PPSSPP 启动阶段追踪，确认崩溃发生在音频之后的哪一步。
  // r=12 移除 pthread 第一帧中非法重设主线程计时器的调用。
  // r=13 给首帧的音频填充、事件轮询与 NativeFrame 加一次性定位点。
  // r=14 证实真正故障是 Emscripten 在代理 WebGL 的整数令牌上执行本地 VBO 预帧维护。
  // v5 保留 v4 实测更快的 2MB CHD Range，并把所有 PSP 游戏收敛到原生分辨率完整缓冲档；
  // 同时裁掉 data 里的远程调试器资源、降低解包前内存峰值。核心文件升级仍必须换实体
  // 目录：Cloudflare 会忽略查询串，不能拿它替换 Wasm/data。入口 HTML 的浏览器缓存换代
  // 则由 ppssppFrameUrl 管，见 paths.ts。
  iframe.src = ppssppFrameUrl()
  hostTimeout = createVisibilityTimeout(HOST_TIMEOUT_MS, () => {
    if (!destroyed && !ready && !fatalReported) {
      failSession(rt.ppssppStartTimeout, 'PPSSPP 运行时页面启动超时')
    }
  })
  // 探测只取 2 字节；与 iframe 入口并行可省掉一次串行跨域往返。进度仍在 host-ready 后
  // 才切到 ROM 阶段，避免“镜像已加载”掩盖 36MB 核心资源还在下载的实际状态。
  if (typeof options.game === 'string' && globalThis.crossOriginIsolated && typeof SharedArrayBuffer !== 'undefined') {
    speculativeProbe = true
    void startRemoteProbe(options.game)
  }

  return {
    caps,
    saveExt: 'ppssppstate',
    saveMetadata: { core: 'ppsspp', build: PPSSPP_VERSION, format: 'ppsspp-state' },
    async saveState() {
      const payload = await request('save-state', {}) as { data?: unknown } | null
      const data = payload?.data
      if (!(data instanceof ArrayBuffer) || data.byteLength === 0) return null
      return new Blob([data], { type: 'application/octet-stream' })
    },
    get volume() {
      return volume
    },
    setVolume(next: number) {
      volume = Math.max(0, Math.min(1, Number.isFinite(next) ? next : 1))
      // 核心读档 / 音频重开时会新建 AudioContext 和 GainNode；不是满音量就盯着，
      // 发现新节点仍是 1 时再压回来。满音量时新节点默认就是 1，不用开计时器。
      window.clearInterval(volumeTimer)
      volumeTimer = 0
      applyVolume()
      if (volume !== 1 && !destroyed) volumeTimer = window.setInterval(applyVolume, 1000)
    },
    async screenshot() {
      const canvas = frameCanvas()
      // directFallback:false —— 占位 canvas 的 toBlob 在 Safari 上是黑图，宁可报失败
      return canvas ? captureCanvasScreenshot(canvas, { directFallback: false }) : null
    },
    async loadState(data: ArrayBuffer) {
      if (!data.byteLength) throw new Error('PSP 存档文件是空的')
      // 状态由本次读档独占；转移给核心 iframe 可免去 postMessage 的整份 structured clone。
      await request('load-state', { data }, 0, [data])
    },
    openControls() {
      post('open-controls')
      focusFrame(iframe)
    },
    popupOpen() {
      try {
        return Boolean((iframe.contentWindow as PPSSPPFrameWindow | null)?.Module?.__ppssppBridgePopupOpen?.())
      } catch {
        return false
      }
    },
    captureSources(): CaptureSources | null {
      try {
        const frame = iframe.contentWindow as PPSSPPFrameWindow | null
        // iframe 有自己的 Window 构造器；拿子文档的 canvas 去做父窗口 instanceof 会得到 false。
        // 按元素类型和 captureStream 能力判断，Safari/Chromium 的同源 frame 都能正确通过。
        const canvas = frameCanvas()
        if (!canvas || typeof canvas.captureStream !== 'function') return null
        const audio = frame?.Module?.__ppssppAudio
        return {
          canvas,
          audioNode: audio?.node ?? null,
          audioContext: audio?.context ?? null,
        }
      } catch {
        return null
      }
    },
    focus() {
      focusFrame(iframe)
    },
    gamepads() {
      return frameGamepads(iframe)
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      probeController.abort()
      hostTimeout?.dispose()
      hostTimeout = null
      window.clearInterval(volumeTimer)
      stopCoreWatch()
      statusWatch?.disconnect()
      stopFramePerf?.()
      stopSnapshot()
      window.removeEventListener('message', onMessage)
      rejectPending('PPSSPP 会话已经关闭')
      // 移除 iframe 会销毁它的 IndexedDB 回调，先给记忆棒一次有限时的冲刷机会。
      // 框架没加载成功时里面是浏览器的跨源错误页，读它的属性会抛 SecurityError；
      // 这里在 React 的卸载阶段执行，抛出去整个页面都会崩（2027-01-03）。
      let shutdown: PPSSPPFrameWindow['__8bitgoPspShutdown']
      try {
        shutdown = (iframe.contentWindow as PPSSPPFrameWindow | null)?.__8bitgoPspShutdown
      } catch { /* 打不开的框架没有存档可冲刷 */ }
      if (!shutdown) {
        iframe.remove()
        return
      }
      iframe.style.display = 'none'
      const deadline = window.setTimeout(() => iframe.remove(), 6000)
      try {
        void Promise.resolve(shutdown()).catch(() => false).finally(() => {
          window.clearTimeout(deadline)
          iframe.remove()
        })
      } catch {
        window.clearTimeout(deadline)
        iframe.remove()
      }
    },
  }
}
