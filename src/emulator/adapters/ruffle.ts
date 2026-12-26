/**
 * Ruffle 运行时：Flash（.swf）。
 *
 * Ruffle 是用 Rust 编写、编译为 WebAssembly 的开源 Flash 播放器（MIT / Apache-2.0）。
 * 同样放进独立 iframe 里运行，便于销毁与隔离。
 *
 * 资源路径：默认 /ruffle/v<version>/（由 scripts/copy-ruffle.mjs 从 npm 包复制并校验），
 * 也可设置 VITE_RUFFLE_PATH 指向 CDN，例如 https://unpkg.com/@ruffle-rs/ruffle/
 */
import type { CaptureSources, Capability, MountOptions, PadButton, RuntimeHandle } from '../types'
import { flashKeysFor, keyDesc, type KeyDesc } from '../flashKeys'
import { loadGameBytes } from '../romLoader'
import { isRomNetworkFailure } from '../loadProgress'
import { classifyRuffleFailure, describeRuffleFailure } from '../ruffleFailure'
import { assertSwf, assertSwfBlob, MAX_SWF_BYTES } from '@/lib/romValidation'
import { captureCanvasScreenshot } from '../recorder'
import { usableVideoSize } from '../videoTuning'
import { focusFrame } from '../frameFocus'
import { isTyping } from '../hotkeyBridge'
import { installAudioTap, type AudioTap } from '../audioTap'
import {
  FLASH_SAVE_FORMAT, LEGACY_FLASH_PREFIX, flashLegacySavePrefixes, flashMovieUrl, flashSavePrefix, flashSaveSwfName,
  FLASH_REPLACED_MARKER,
  matchesFlashStorageSnapshot, readFlashEntries, restoreFlashEntries, restoreFlashStorageSnapshot,
  snapshotFlashStorage, validFlashEntries,
} from '../ruffleSaves'
import {
  hasFlashRecoveryEntries, installFlashStorageScope, moveFlashEntries, readFlashRecoveryEntries,
  matchesFlashStorageSession, readFlashSessionEntries, refreshFlashStorageSession, retryFlashStorageWrites,
  type FlashStorageScope, type FlashStorageSession,
} from '../ruffleStorageScope'
import { getT, fmt } from '@/services/i18n'
import {
  FLASH_SAVE_LOGIN_CALLBACK,
  FLASH_SAVE_SESSION_CALLBACK,
  flashOnlineSaveRuffleConfig,
  prepareFlashOnlineSave,
} from '@/services/flashOnlineSave'
import { prepareSfsRuffleConfig } from '@/services/sfs'
import { getToken, TOKEN_CHANGED_EVENT } from '@/services/api'
import { settleFlashBridgeLogin, updateFlashBridgeSession } from '../flashBridgeSession.js'
import { subscribeAuthModal } from '@/services/authModal'
import {
  createRuffleAdaptiveController,
  installRuffleFrameTelemetry,
  installRufflePixelRatioController,
  selectRufflePerformanceProfile,
  type RuffleAdaptiveController,
  type RuffleFrameTelemetry,
  type RufflePerformanceProfile,
  type RufflePixelRatioController,
} from '../rufflePerformance'
import { ruffleStageRenderPlan, ruffleStageSize } from '../ruffleStageFit'
import { isRuffleFrameReady, writeInlineRuffleFrame } from '../ruffleFrame'
import { flashCompatibilityIssue } from '../flashCompatibility'
import { ruffleRendererPreference, type RuffleRendererPreference } from '../flashStage3D'
import { flashLegacyBundleRules, type FlashUrlRewriteRule } from '../flashLegacyBundle'
import { installFlashLegacyLoginRedirect } from '../flashLegacyLogin'
import { installRuffleCrashGuard } from '../ruffleCrash'
import { installRuffleWordShortcutGuard } from '../ruffleWordShortcutGuard'
import { warmRuffleCore } from '../ruffleWarm'
import { subscribeHttpWarmActivity } from '../httpWarm'
import { diagLog, registerDiagnosticSnapshot, watchFramePerformance } from '@/services/startupDiagnostics'
import { flashLocalSaveIdentity } from '../flashSaveIdentity'
import { FlashMemoryStorage } from '../flashMemoryStorage'
import { FLASH_SAVE_MAX_BYTES, flashSaveBlob, matchesFlashEntriesChecksumAsync } from '../flashSaveIntegrity'
import { RequestTimeoutError, withRequestTimeout } from '@/services/requestTimeout'


/**
 * Ruffle 的 GPU 后端（wgpu）在部分设备上建不出纹理或报显存不足，Rust panic 后整局死掉
 * （2026-11-29 大陆 iPad Safari 26《疯狂小人》3 / 4、《小小 9 号》诊断包 #4450～#4452：
 * 「wgpu-hal gles … Unable to create texture object」「wgpu error: Out of Memory」）。
 * 记下来，7 天内这个浏览器里的非 Stage3D 内容改走 canvas 后端（画质相同、只是 CPU 渲染）。
 */
export const RUFFLE_GPU_FAILED_KEY = '8bitgo.ruffle.gpuFailed.v1'
const RUFFLE_GPU_FAILED_TTL_MS = 7 * 24 * 3600_000
export function isRuffleGpuFailure(detail: string): boolean {
  return /wgpu|Unable to create texture object|webgl.*context lost/i.test(detail)
}
function markRuffleGpuFailed(): void {
  try { localStorage.setItem(RUFFLE_GPU_FAILED_KEY, String(Date.now())) } catch { /* 存不下就只救不了下一局 */ }
}
export function ruffleGpuFailedRecently(now = Date.now()): boolean {
  try {
    const at = Number(localStorage.getItem(RUFFLE_GPU_FAILED_KEY))
    return Number.isFinite(at) && at > 0 && now - at >= 0 && now - at < RUFFLE_GPU_FAILED_TTL_MS
  } catch { return false }
}

/**
 * 逐款放宽 Ruffle 单段脚本时限（默认 15 秒，超了整个 AVM 被终止，游戏当场死掉）。
 * 《以撒的结合》30 天内 3 次「A script in this movie has taken too long」全部发生在长时间游玩、且标签页
 * 在后台停过 88～1123 秒之后（诊断包 #4566 / #4612 / #4613）。推测是回到前台后游戏按 getTimer 追帧，
 * 一帧里跑完挂起期间的全部逻辑；慢机器 / 省电模式下超过 15 秒。根因未在本地复现，所以只给这一款加到 120 秒，
 * 不改全站默认：真死循环的游戏（如旧 GrindCraft）放宽只会让玩家多等。
 */
const RUFFLE_EXECUTION_LIMIT_SECONDS: Readonly<Record<string, number>> = {
  'the-binding-of-isaac-wrath-of-the-lamb': 120,
}
export function ruffleExecutionLimitFor(slug: string | undefined): { maxExecutionDuration?: number } {
  const base = (slug || '').split('~')[0]
  const seconds = RUFFLE_EXECUTION_LIMIT_SECONDS[base]
  return seconds ? { maxExecutionDuration: seconds } : {}
}

export { RUFFLE_PATH } from '../paths'
import { markRuffleEdgeFailed, RUFFLE_PATH, RUFFLE_VERSION, ruffleBase } from '../paths'
import { installRuffleRuntimeIntegrity } from '../ruffleIntegrity'
import { installRuffleCompatibilityBootstrap } from '../ruffleCompatibility'

function ruffleSourceRoot(pageOrigin: string): string {
  try {
    const canonicalOrigin = import.meta.env.PROD && import.meta.env.VITE_SITE_URL
      ? new URL(import.meta.env.VITE_SITE_URL).origin
      : pageOrigin
    return new URL(RUFFLE_PATH, `${canonicalOrigin}/`).href
  } catch {
    return RUFFLE_PATH
  }
}

/* ---------------- 设备字体（中文不显示的根因）---------------- */

/**
 * Flash 里的文字分两种：**嵌入字体**（字形打包在 SWF 里）和**设备字体**
 * （只写一个字体名，播放时用系统里的字）。当年的中文 Flash 几乎都用设备字体 ——
 * 一套中文字库上万个字形，嵌进去 SWF 会大到没法在拨号网络上传播。
 *
 * Ruffle 的 deviceFontRenderer 默认是 'embedded'，它自己的说明写得很清楚：
 *   "It cannot access device fonts and uses fonts provided in the configuration
 *    and the default Noto Sans font as a fallback."
 * Noto Sans 是纯拉丁字库，**一个汉字都没有** —— 所以中文菜单直接渲染成空白，
 * 而标题那种做成图形/嵌入字体的反而正常。这就是「网页版文字不见了」的全部原因。
 *
 * 换成 'canvas' 之后，Ruffle 用一块离屏画布走浏览器的字体栈来画字，
 * 系统里有的中文字就能出来。官方标它为 experimental（字形按位图渲染，
 * 极端缩放 / 旋转下可能不如矢量锐利），但对「有字」和「没字」来说这个代价很划算。
 *
 * 想退回官方默认：VITE_RUFFLE_FONT_RENDERER=embedded
 */
/** 加速入口上 ruffle.js 的加载时限：正常弱网留足，挂死要早于播放器 120 秒看门狗换到同源。 */
export const RUFFLE_EDGE_SCRIPT_TIMEOUT_MS = 25_000

const FONT_RENDERER: string = import.meta.env.VITE_RUFFLE_FONT_RENDERER || 'canvas'

/**
 * 可选：自带字体，不靠访客机器上有没有中文字库。
 *
 * Ruffle 的 fontSources 只认 **SWF**（官方原话 "Currently only SWFs are supported"），
 * 里面嵌的每个字体都会被当作设备字体。所以要用的话得先把 ttf 打成一个字体 SWF。
 * 代价是体积：一套中文字库动辄几 MB，除非做子集化，否则每个 Flash 游戏都要先下这一坨。
 *
 *   VITE_RUFFLE_FONT_SOURCES=/ruffle/fonts/noto-sans-sc.swf
 *   VITE_RUFFLE_FONT_SANS=Noto Sans SC
 *
 * 配了 FONT_SOURCES 就说明是想要确定性的排版，这时默认切回 'embedded' 渲染器
 * （矢量、跨机器一致），除非显式指定了 VITE_RUFFLE_FONT_RENDERER。
 */
const FONT_SOURCES: string[] = (import.meta.env.VITE_RUFFLE_FONT_SOURCES || '')
  .split(',')
  .map((u: string) => u.trim())
  .filter(Boolean)

const FONT_SANS: string = import.meta.env.VITE_RUFFLE_FONT_SANS || ''

/** 拼出这次加载要用的字体相关配置 */
function fontConfig(): Record<string, unknown> {
  const renderer = import.meta.env.VITE_RUFFLE_FONT_RENDERER || (FONT_SOURCES.length ? 'embedded' : FONT_RENDERER)
  const cfg: Record<string, unknown> = { deviceFontRenderer: renderer }
  if (FONT_SOURCES.length) {
    cfg.fontSources = FONT_SOURCES
    if (FONT_SANS) {
      const names = FONT_SANS.split(',').map((n) => n.trim()).filter(Boolean)
      // _sans / _serif / _等幅 都指向同一套中文字体：中文 Flash 基本只用 _sans，
      // 但偶尔有写 _serif 的，与其让它掉回没有汉字的 Noto Sans，不如都指过去
      cfg.defaultFonts = { sans: names, serif: names, typewriter: names, japaneseGothic: names }
    }
  }
  return cfg
}

/**
 * Ruffle 的播放器接口。
 *
 * 注意这里有两套命名并存：老的门面叫 play() / pause()，
 * 新的 PlayerV1 门面叫 resume() / suspend()（对应的只读属性也从 isPlaying 变成 suspended）。
 * 发行包里两套都可能拿到，所以全部写成可选，调用时挨个试。
 */
interface RufflePlayerApi {
  load: (options: Record<string, unknown>) => Promise<void> | void
  callExternalInterface?: (name: string, ...args: unknown[]) => unknown
  reload?: () => Promise<void>
  play?: () => void
  resume?: () => void
  pause?: () => void
  suspend?: () => void
  isPlaying?: boolean
  suspended?: boolean
  volume?: number
}
/** 新版通过 player.ruffle() 取 API，旧版直接在元素上调用 load() */
interface RufflePlayerElement extends HTMLElement, Partial<RufflePlayerApi> {
  ruffle?: () => RufflePlayerApi
  readyState?: number
  metadata?: unknown
}
interface RuffleSource {
  createPlayer: () => RufflePlayerElement
}
interface RuffleGlobal {
  newest: () => RuffleSource | null
}

/* ---------------- Flash 存档（SharedObject）---------------- */

interface FlashSaveFile {
  format: string
  version: number
  game?: string
  slug?: string
  savedAt?: string
  checksum?: string
  /** v1 是完整 localStorage 键；v2 是当前游戏路径下的槽名。 */
  entries: Record<string, string>
}

/**
 * `api.load()` 把字节交给 WASM 后就可能返回，元数据 / 舞台仍在下一轮任务里创建。
 * 不等 `loadeddata` 就宣布 ready，会偶发先撤加载层、再露出黑框，截图 / 直播能力也会因为
 * 当时还没有 canvas 而整局缺失。超时只放行不报错：老 SWF 的首帧脚本确实可能很慢。
 */
function waitForRuffleMetadata(player: RufflePlayerElement, signal: AbortSignal, fresh = false): Promise<void> {
  if (signal.aborted) return Promise.reject(new DOMException('已取消', 'AbortError'))
  if (!fresh && (player.readyState ?? 0) >= 2) return Promise.resolve()
  return new Promise((resolve, reject) => {
    let timer = 0
    let frame = 0
    let settleTimer = 0
    const cleanup = () => {
      window.clearTimeout(timer)
      if (settleTimer) window.clearTimeout(settleTimer)
      if (frame) cancelAnimationFrame(frame)
      player.removeEventListener('loadedmetadata', onLoaded)
      player.removeEventListener('loadeddata', onLoaded)
      signal.removeEventListener('abort', onAbort)
    }
    const onLoaded = () => {
      window.clearTimeout(timer)
      player.removeEventListener('loadedmetadata', onLoaded)
      player.removeEventListener('loadeddata', onLoaded)
      // 再让浏览器合成一帧，避免事件到了但 canvas 还没挂进 shadow DOM。
      // 隐藏标签页可能完全停掉 rAF，所以同时放一个短定时兜底，直播后台启动不能卡死。
      let finished = false
      const finish = () => {
        if (finished) return
        finished = true
        cleanup()
        resolve()
      }
      frame = requestAnimationFrame(finish)
      settleTimer = window.setTimeout(finish, 120)
    }
    const onAbort = () => {
      cleanup()
      reject(new DOMException('已取消', 'AbortError'))
    }
    player.addEventListener('loadedmetadata', onLoaded)
    player.addEventListener('loadeddata', onLoaded)
    signal.addEventListener('abort', onAbort, { once: true })
    timer = window.setTimeout(() => {
      cleanup()
      // 开局可兼容不发元数据的旧影片；读档必须等到新实例就绪才能报告成功。
      if (fresh) reject(new Error('Flash 读档后重新加载超时'))
      else resolve()
    }, fresh ? 30_000 : 8000)
  })
}

/**
 * 把 Ruffle 元素摆成「SWF 原始舞台比例、铺满容器」的那块区域。
 *
 * 很多老游戏在 ActionScript 里设置了 noScale，并按固定坐标摆放界面。直接把 Ruffle 元素拉成
 * 16:9 时，它们仍只画左上角的 4:3 舞台，其余区域就变成大片灰色。所以元素只占等比区域，
 * 再配合 load 配置里的 `forceScale + showAll`，让 noScale 游戏也被 Ruffle 自己矢量缩放。
 *
 * ⚠️ 以前这里把元素钉在**原始像素尺寸**、再用 CSS `transform: scale()` 放大。Ruffle 的画布是
 * `clientWidth × devicePixelRatio`（transform 不改 clientWidth），于是 550×400 的游戏在 1080p
 * 全屏里只按 687×500 渲染、再被浏览器放大 2 倍多——所有 Flash 一放大就糊，前面那条 DPR 1.25
 * 的高清策略也白做了。现在元素按显示尺寸布局，Ruffle 直接按显示分辨率画矢量；只有超出
 * `RUFFLE_MAX_RENDER_AREA`（约 1080p）的极大屏才用 transform 补剩下的一点倍数，给 GPU 封顶。
 */
function installRuffleStageFit(
  win: Window & { ResizeObserver?: typeof ResizeObserver },
  host: HTMLElement,
  stage: HTMLElement,
  metadata: unknown,
): () => void {
  const size = ruffleStageSize(metadata)
  if (!size) return () => {}

  stage.dataset.nativeFit = 'true'
  stage.style.position = 'absolute'
  stage.style.transformOrigin = 'center'

  const update = () => {
    const plan = ruffleStageRenderPlan(host.clientWidth, host.clientHeight, size)
    if (!plan) return
    stage.style.width = `${plan.width}px`
    stage.style.height = `${plan.height}px`
    // 围绕中心缩放：舞台比容器大时也不会被网格轨道挤偏
    stage.style.left = `calc(50% - ${plan.width / 2}px)`
    stage.style.top = `calc(50% - ${plan.height / 2}px)`
    stage.style.transform = plan.cssScale === 1 ? '' : `scale(${plan.cssScale})`
  }
  update()

  let observer: ResizeObserver | null = null
  if (typeof win.ResizeObserver === 'function') {
    observer = new win.ResizeObserver(update)
    observer.observe(host)
  } else {
    // 老浏览器没有 ResizeObserver 时，iframe 视口变化仍会触发 resize，至少保证横竖屏切换正确。
    win.addEventListener('resize', update)
  }

  return () => {
    observer?.disconnect()
    win.removeEventListener('resize', update)
  }
}

export function mount(container: HTMLElement, options: MountOptions): RuntimeHandle {
  const rt = getT().runtime
  const mainRuffleRoot = ruffleSourceRoot(window.location.origin)
  /*
    大陆访客从 EdgeOne 取 Ruffle（paths.ts 的 ruffleBase）。开局前任何报错都可能是这条线路造成的，
    记下来让自动重试退回同源；开局后的运行期错误与线路无关，不动它。
  */
  let ruffleRoot = ruffleBase()
  // cn 子域使用相对 /ruffle/ 时字符串看起来与主站相同，实际 origin 仍是 cn.8bitgo.com。
  const isRuffleEdge = () => ruffleRoot !== RUFFLE_PATH && ruffleRoot !== mainRuffleRoot
  if (isRuffleEdge()) {
    const { onError: reportError, onReady: reportReady } = options
    let started = false
    options = {
      ...options,
      onReady: () => {
        started = true
        reportReady?.()
      },
      onError: (...args) => {
        if (!started) markRuffleEdgeFailed()
        reportError?.(...args)
      },
    }
  }
  /*
    启动阶段要进诊断包（startupDiagnostics.ts）。2026-11-11 大陆四局 Flash 慢启动的诊断包里，
    ROM 下完之后整整 20 秒一行日志都没有：Ruffle 的 ruffle.js / 核心 wasm 是在 iframe 里取的，
    外层 performance 看不到，适配器自己也从不报阶段，根本分不清卡在壳、ruffle.js、核心下载、
    load() 还是等元数据。现在每过一个阶段记一行，打包时再给一行「卡在哪一步、已多久」的现场。
  */
  const mountedAt = Date.now()
  let startupStage = '挂载'
  let startupStageAt = mountedAt
  let startupDone = false
  const markStage = (name: string, detail = '') => {
    const now = Date.now()
    startupStage = name
    startupStageAt = now
    diagLog('stage', 'info', `${name}${detail ? ` · ${detail}` : ''} (+${now - mountedAt}ms)`)
    // 外层播放器看不到 iframe 内的核心 / 元数据进度；阶段推进时刷新停滞看门狗。
    options.onStartupActivity?.()
  }
  const kb = (n: number) => `${Math.round(n / 1024)}KB`
  /*
    玩家已经点了开始：Ruffle 核心（core JS + wasm）现在就和 SWF 并行进 HTTP 缓存。
    Ruffle 只在 load() 里才取核心，而 load() 要等 SWF 下完、解完 —— 不预热就是串行（见 warmRuffleCore）。
  */
  let coreWarmFile: string | null = null
  let coreWarmMs = -1
  let coreWarmFailed = false
  /** 本局资源的生命周期把手：销毁或启动失败时一起停掉 SWF 与尚未完成的核心预热。 */
  const aborter = new AbortController()
  /*
    核心还在下载就给启动看门狗报活：只认本局线路下的 Ruffle 文件，2 秒最多一次，可玩或销毁后退订。
    阶段推进（markStage）之外，这是 load() 等核心那段唯一的真实信号。
  */
  let lastCoreActivityAt = 0
  const coreActivityRoots = [ruffleRoot, RUFFLE_PATH, mainRuffleRoot]
  let stopCoreActivity: (() => void) | null = subscribeHttpWarmActivity((url) => {
    if (destroyed || startupDone || !coreActivityRoots.some((root) => url.startsWith(root))) return
    const now = Date.now()
    if (now - lastCoreActivityAt < 2_000) return
    lastCoreActivityAt = now
    options.onStartupActivity?.()
  })
  const releaseCoreActivity = () => {
    stopCoreActivity?.()
    stopCoreActivity = null
  }
  const coreWarmTask = warmRuffleCore(ruffleRoot, aborter.signal, Boolean(options.ruffleCompatibility))
  const coreWarmCompletion = coreWarmTask.then(async (warm) => {
    coreWarmFile = warm.wasm
    const succeeded = await warm.done
    if (succeeded) {
      coreWarmMs = Date.now() - mountedAt
      if (!destroyed && warm.wasm) diagLog('ruffle', 'info', `核心 ${warm.wasm} 预热完成 (+${coreWarmMs}ms)`)
    } else {
      coreWarmFailed = true
      if (!destroyed) diagLog('ruffle', 'warn', 'Ruffle 核心预热未完成；正式加载将重新请求')
    }
    return succeeded
  })
  let swfInfo = ''
  let stopFramePerf: (() => void) | null = null
  const stopSnapshot = registerDiagnosticSnapshot(() => {
    const now = Date.now()
    return [
      `Ruffle 现场：${startupDone ? '已启动' : `卡在「${startupStage}」${Math.round((now - startupStageAt) / 100) / 10}s`}`,
      `挂载后 ${Math.round((now - mountedAt) / 100) / 10}s`,
      `线路 ${isRuffleEdge() ? '加速' : '同源'}`,
      `SWF ${swfInfo || '未到'}`,
      `核心预热 ${coreWarmMs >= 0 ? `${coreWarmMs}ms` : coreWarmFailed ? '失败；正式加载仍会重试' : coreWarmFile ? '进行中' : '未开始/失败'}`,
      `页面${document.hidden ? '在后台' : '在前台'}`,
    ].join('，')
  })
  /** 加载成功后才知道能不能暂停 / 调音量，先空着，等 load() 回来再报 */
  const caps = new Set<Capability>()
  /** 播放器元素与它的 API 门面（两者都可能带 volume / pause） */
  let player: RufflePlayerElement | null = null
  let api: RufflePlayerApi | null = null
  let performanceProfile: RufflePerformanceProfile | null = null
  let performanceTelemetry: RuffleFrameTelemetry | null = null
  let pixelRatioController: RufflePixelRatioController | null = null
  let adaptivePerformance: RuffleAdaptiveController | null = null
  let adaptivePerformanceTimer = 0
  let volume = 1

  /**
   * 这款游戏读哪几个键。Flash 没有统一手柄，只能逐游戏配（见 flashKeys.ts）。
   * null = 表里没有这款 —— 不画屏幕手柄，也不注入任何按键。
   */
  const flashCatalogSlug = options.catalogSlug ?? options.gameSlug
  const keys = flashKeysFor(flashCatalogSlug, options.flashControls)
  const gamepadButtonMapping = (() => {
    if (!keys) return undefined
    const mapping: Record<string, number> = {}
    const bind = (button: string, control: PadButton) => {
      const name = keys.p1[control]
      const desc = name ? keyDesc(name) : null
      if (desc) mapping[button] = desc.keyCode
    }
    bind('dpad-up', 'up')
    bind('dpad-down', 'down')
    bind('dpad-left', 'left')
    bind('dpad-right', 'right')
    bind('south', 'a')
    bind('east', 'b')
    bind('select', 'select')
    bind('start', 'start')
    return Object.keys(mapping).length ? mapping : undefined
  })()
  /**
   * 已经按下、还没松开的键（按 **座位 + code** 记：`1:KeyA`）。
   * 只为去重：Flash 游戏是轮询 Key.isDown 的，补发一次 down 没用，
   * 而漏掉一次 up 就是角色卡着一直往一个方向走。
   * 不用在 destroy 里补松开 —— 屏幕手柄自己卸载时会 releaseAll，剩下的跟着 iframe 一起没。
   *
   * ⚠️ **必须带座位**。以前只按 code 去重，而 1P（本机屏幕手柄）和 2P（直播观众）
   * 共用这一张表 —— 两个玩家撞到同一个键的配置下，2P 按下会被 1P 的按下状态吞掉：
   * 一次都不发，也没有任何日志。现在 `npm run test:flash-keys` 强制两套键位不重叠，
   * 所以线上碰不到；但那是隐含契约，这里不靠它（改配置的人不会知道有条依赖）。
   */
  const downKeys = new Set<string>()
  const seatKey = (seat: number, code: string) => `${seat}:${code}`

  /**
   * 取 Ruffle 的画布。
   *
   * ⚠️ 它在 <ruffle-player> 的 **shadow DOM** 里（Ruffle 内部 attachShadow({mode:'open'})，
   *    画布挂在 shadow 里的 #container 上），所以 iframe.contentDocument.querySelector('canvas')
   *    **永远返回 null** —— 这条路我实测过，走不通。必须从 player.shadowRoot 找。
   *    同源播放框加上 shadow 是 open 模式，所以这里拿得到。
   *
   * 每次现查、不缓存：读档会调 player.reload()，画布会被换掉。
   */
  const stageCanvas = (): HTMLCanvasElement | null => {
    try {
      return player?.shadowRoot?.querySelector('canvas') ?? null
    } catch {
      return null
    }
  }

  /**
   * 舞台画布，而且**画面是有意义的**。
   *
   * Ruffle 的画布尺寸 = `<ruffle-player>` 元素的 CSS 尺寸 × devicePixelRatio（2026-09-06 实测，
   * 元素为 0 时才退回 SWF 舞台尺寸），所以播放器还没被布局出来的那一刻它可能只有 2×2。
   * 那种画布抓出来是**纯黑**，推流和截图都不该用它 —— 线上出过一次：
   * 观众收到 2×2 黑屏，全程零报错（见 videoTuning 的 `MIN_VIDEO_EDGE`）。
   *
   * 不缓存、每次现查：元素长大之后 Ruffle 会重建画布，等得到就会等到。
   */
  const usableStageCanvas = (): HTMLCanvasElement | null => {
    const c = stageCanvas()
    return c && usableVideoSize(c.width, c.height) ? c : null
  }

  /** 存档用的规范影片地址（见 ruffleSaves.flashSaveSwfName），导出 / 导入都认它。 */
  let movieUrl: URL | null = null
  /** iframe 里的 localStorage 已换成按本局前缀翻译键名的 Proxy（见 ruffleStorageScope.ts） */
  let storageScoped = false
  let storageScope: FlashStorageScope | null = null
  const flashStorageSession: FlashStorageSession = { scope: null, values: new Map() }
  let memoryStorage: FlashMemoryStorage | null = null
  let restoreInProgress = false
  let freezeFlashStorage = false
  let rollbackActiveRestore: (() => void) | null = null
  let restoreAborter: AbortController | null = null
  const failedStorageWrites = new Map<string, string | undefined>()
  /** 默认等比居中；少数依赖 Ruffle 原始整框布局的游戏可在后台逐款退回 */
  const fitStage = options.flashControls?.displayMode !== 'ruffle'
  let lastLoadOptions: Record<string, unknown> | null = null
  const legacyLocalSaveId = typeof options.game === 'string'
    ? options.catalogSlug && options.catalogSlug !== options.gameSlug ? options.catalogSlug : undefined
    : options.gameSlug || `local:${options.game.name}`
  let saveId = options.gameSlug || (typeof options.game === 'string' ? options.game : `local:${options.game.name}`)
  const legacyLocalPrefixes = new Set<string>()
  let localFingerprint: string | undefined
  let localIdentityUncertain = false
  const initialFlashAuthToken = getToken()
  // 会话申请与 iframe / Ruffle 初始化同时开始；普通 Flash 游戏会立刻得到 null，不增加请求。
  const flashOnlineSave = prepareFlashOnlineSave(typeof options.game === 'string' ? flashCatalogSlug : undefined)
  // 只有 SAS3 会请求这份旁路配置，普通 Flash 直接得到空对象，见 services/sfs.ts。
  const sfsRuffleConfig = prepareSfsRuffleConfig(typeof options.game === 'string' ? flashCatalogSlug : undefined)
  const storage = (): Storage => {
    try { return memoryStorage ?? localStorage } catch { throw new Error(rt.flashStorageUnavailable) }
  }

  /** 元素和门面上都可能有这些成员，挨个找第一个有的 */
  const canPause = (): boolean =>
    [api, player].some((x) => x && (typeof x.pause === 'function' || typeof x.suspend === 'function'))
  const hasVolume = (): boolean => [api, player].some((x) => x && typeof x.volume === 'number')
  const setEnginePaused = (next: boolean) => {
    for (const target of [api, player]) {
      if (!target) continue
      try {
        const fn = next ? (target.pause ?? target.suspend) : (target.play ?? target.resume)
        if (typeof fn === 'function') {
          fn.call(target)
          return
        }
      } catch {
        /* 换下一个门面 */
      }
    }
  }
  const applyVolume = () => {
    for (const target of [api, player]) {
      if (!target || typeof target.volume !== 'number') continue
      try {
        target.volume = volume
      } catch {
        /* 换下一个门面 */
      }
    }
  }

  /** 音频探针（见 ../audioTap）。ruffle.js 加载前装上，销毁时跟着 iframe 一起没 */
  let audioTap: AudioTap | null = null
  let restoreRuntimeIntegrity: (() => void) | null = null
  let restoreCompatibility: (() => void) | null = null
  let wasmInitFailure: string | null = null

  const iframe = document.createElement('iframe')
  /** Ruffle 在 pagehide 时把内存里的 SharedObject 刷到浏览器存储。导出前也要先刷一次。 */
  const flushFlashObjects = () => {
    try {
      const win = iframe.contentWindow as (Window & typeof globalThis) | null
      if (win) {
        const event = typeof win.PageTransitionEvent === 'function'
          ? new win.PageTransitionEvent('pagehide', { persisted: false })
          : new win.Event('pagehide')
        win.dispatchEvent(event)
      }
    } catch { /* 播放框可能已销毁；调用方仍能读取已经落盘的存档 */ }
    retryPendingFlashWrites()
  }
  const onFlashPageHide = () => {
    if (!restoreInProgress) return flushFlashObjects()
    // 页面关闭或进入往返缓存时也会触发 pagehide；不能把尚未完成的导入当成成功。
    freezeFlashStorage = true
    try {
      restoreAborter?.abort()
      rollbackActiveRestore?.()
    } catch (error) {
      options.onSaveWarning?.(rt.flashSaveStorageFailed)
      console.warn('[ruffle] 离页时回滚读档失败：', error)
    }
    // 取消后的重载会移除新实例并恢复旧实例；在此之前继续冻结写入。
  }
  window.addEventListener('pagehide', onFlashPageHide)
  iframe.title = fmt(rt.flashTitle, { name: options.gameName })
  iframe.style.cssText = 'width:100%;height:100%;border:0;display:block;background:#0b0b0f;contain:strict'
  iframe.setAttribute('allow', 'fullscreen; autoplay; clipboard-write; gamepad')
  // srcdoc 的 location 是 about:srcdoc；Ruffle 会拿它当 SWF 地址，所有游戏的
  // SharedObject 因而落到同一条 /srcdoc/ 路径。用同源静态壳和逐游戏历史地址隔开。
  // 2026-09-13 用自制 SWF 在真实浏览器量到的键：
  // 127.0.0.1/flash-frames/smoke/save-smoke.swf/slot1；旧版则是 /srcdoc/slot1。

  let destroyed = false
  let pendingWriteTimer = 0
  let pendingWriteDelay = 5_000
  // 配额或临时存储错误恢复后自动补写；退避避免永久满额时反复扫描浏览器存储。
  const schedulePendingFlashWrites = () => {
    if (destroyed || !failedStorageWrites.size || pendingWriteTimer) return
    pendingWriteTimer = window.setTimeout(() => {
      pendingWriteTimer = 0
      pendingWriteDelay = Math.min(120_000, pendingWriteDelay * 2)
      retryPendingFlashWrites()
      schedulePendingFlashWrites()
    }, pendingWriteDelay)
  }
  const retryPendingFlashWrites = () => {
    if (destroyed || restoreInProgress || !failedStorageWrites.size) return
    try { retryFlashStorageWrites(storage(), flashStorageSession, failedStorageWrites) } catch { /* 存储暂不可用 */ }
    if (!failedStorageWrites.size) {
      if (pendingWriteTimer) window.clearTimeout(pendingWriteTimer)
      pendingWriteTimer = 0
      pendingWriteDelay = 5_000
    } else schedulePendingFlashWrites()
  }
  window.addEventListener('focus', retryPendingFlashWrites)
  let runtimeFatalReported = false
  let gameBytesFailureScope: 'network' | 'content' | null = null
  let manuallyPaused = false
  let backgroundPlaybackRequired = false
  let visibilityPaused = false
  const syncVisibility = () => {
    if (destroyed) return
    if (document.hidden && !backgroundPlaybackRequired && !manuallyPaused) {
      visibilityPaused = true
      setEnginePaused(true)
    } else if (visibilityPaused && (!document.hidden || backgroundPlaybackRequired) && !manuallyPaused) {
      visibilityPaused = false
      setEnginePaused(false)
    }
  }
  document.addEventListener('visibilitychange', syncVisibility)
  /**
   * 旧实现等 ruffle.js、在线存档和 SFS 全部回来后才开始下载游戏，冷启动被硬生生串行化。
   * 这里在挂载一开始就拉字节，和 iframe、454 KB loader、14 MB WASM 并行；先失败也先挂一个
   * 空 catch，防止脚本尚未 onload 时浏览器把拒绝记成未处理，真正错误仍由后面的 await 上报。
   */
  // 8BG 文件头约占很小一部分；额外预留 16 MiB，避免合法 256 MiB SWF 被容器头/认证标签挤掉。
  const gameBytes = loadGameBytes(options.game, options.onProgress, aborter.signal, {
    maxBytes: MAX_SWF_BYTES + 16 * 1024 * 1024,
    maxUnpackedBytes: MAX_SWF_BYTES,
    // 先验证 SWF，再允许 romLoader 写入缓存；历史坏缓存会被丢弃并从线路重新读取。
    validate: assertSwf,
    validateBlob: assertSwfBlob,
  }, options.onRomLoadStart, options.onRomNetworkStage).then((loaded) => {
    swfInfo = `${kb(loaded.data.byteLength)}${loaded.fromCache ? '（本地缓存）' : ''}`
    diagLog('ruffle', 'info', `SWF 就绪 ${swfInfo} (+${Date.now() - mountedAt}ms)`)
    return loaded
  }, (error) => {
    // 下载器已区分断流 / HTTP 故障与内容校验错误；保留这条归因，避免弱网时误切语言 ROM。
    gameBytesFailureScope = isRomNetworkFailure(error) ? 'network' : 'content'
    throw error
  })
  void gameBytes.catch(() => {})
  /** Ruffle 会在 load() resolve 后继续换内部节点；焦点补刷必须可取消，避免旧会话回头抢焦点。 */
  let focusRaf = 0
  let focusTimer = 0
  let canvasCapsTimer = 0
  let frameInitTimer = 0
  let frameInitialized = false
  let cancelStageFit = () => {}
  let cancelLegacyLoginRedirect = () => {}
  let cancelFlashSaveAuthRefresh = () => {}
  let cancelCrashGuard = () => {}
  let cancelWordShortcutGuard = () => {}

  const cancelFocusRetry = () => {
    if (focusRaf) cancelAnimationFrame(focusRaf)
    if (focusTimer) window.clearTimeout(focusTimer)
    focusRaf = 0
    focusTimer = 0
  }

  /**
   * 部分 SWF 会在元数据事件之后才创建真正的舞台 canvas。能力只查一次会让本局的截图、录屏和
   * 直播入口永久消失，所以在启动后的短窗口内继续探测；找到即停，销毁也必须取消定时器。
   */
  const scheduleCanvasCapabilities = (deadline = Date.now() + 8000) => {
    if (destroyed || caps.has('record')) return
    if (stageCanvas()) {
      caps.add('record')
      caps.add('screenshot')
      options.onCaps?.(caps)
      return
    }
    if (Date.now() >= deadline) return
    canvasCapsTimer = window.setTimeout(() => {
      canvasCapsTimer = 0
      scheduleCanvasCapabilities(deadline)
    }, 100)
  }

  /**
   * 把焦点交给播放器元素本身。
   *
   * ⚠️ 光 focusFrame(iframe) **不够**。Ruffle 只处理「它自己那个元素有焦点」时的键盘事件，
   * 用 Playwright 在「外层页面 + 同源 iframe」这套真实结构上量过（2026-09-04）：
   *
   *   焦点在外层按钮上                → 事件根本不进 iframe
   *   只 iframe.focus()（内部焦点在 body）→ 事件到了 iframe 的 window，但 defaultPrevented 是
   *                                      false —— Ruffle 看都不看，**真键盘也一样**
   *   再 player.focus()                → defaultPrevented 变 true，Ruffle 吃下了
   *
   * 也就是说别的运行时「把焦点还给 iframe」就够了，Flash 得多走一步。
   * preventScroll 两处都要给：手机上没有它会把页面猛地滚到播放器（见 frameFocus.ts）。
   *
   * 8BG 让这条竞态更容易复现：解密完成后才调 Ruffle.load()，等 load() resolve 时，
   * Ruffle 仍可能在随后一两帧重建 shadow DOM / 自动播放浮层。只抢一次焦点会被它马上
   * 覆盖，玩家看到的就是「画面正常，但键盘要先点一下才认」。所以即时交一次，再在
   * 下一帧和短延时各确认一次；如果玩家已经点到评论框等外层控件，补刷必须立刻停，
   * 不能为了游戏把正在输入的光标抢走。
   */
  const focusPlayerNow = () => {
    focusFrame(iframe)
    try {
      if (!player) return
      // 自定义元素没有 tabindex 时 HTMLElement.focus() 在部分浏览器里是空操作。
      // 只在 Ruffle 自己没声明时补，避免覆盖它未来版本选择的 tab 顺序。
      if (!player.hasAttribute('tabindex')) player.tabIndex = 0
      player.focus({ preventScroll: true })
    } catch {
      /* 元素已经拆了就算了 */
    }
  }

  const focusPlayer = (force = false) => {
    // 8BG 解密可能持续几秒；玩家等候期间已经点进评论框时，游戏就绪不能把输入光标抢走。
    // 读档完成是例外：文件选择器 / 工具栏仍持有焦点，必须明确交还给刚重载的游戏。
    if (destroyed || (!force && isTyping(document.activeElement))) return
    cancelFocusRetry()
    focusPlayerNow()

    const retry = () => {
      if (destroyed) return
      const active = document.activeElement
      // 第一次 focus 成功后，外层 activeElement 应该是 iframe。body / html / null 是浏览器
      // 尚未落定焦点的过渡态，也可以补；其它元素说明玩家已经主动去操作页面，不能再抢。
      if (active && active !== iframe && active !== document.body && active !== document.documentElement) return
      focusPlayerNow()
    }
    focusRaf = requestAnimationFrame(() => {
      focusRaf = 0
      retry()
    })
    focusTimer = window.setTimeout(() => {
      focusTimer = 0
      retry()
    }, 180)
  }

  /**
   * 把一次按键打进 Ruffle。
   *
   * 和 js-dos 那边的做法正好相反：那边**不能**合成事件（它的键盘处理挂在页面上，
   * 合成事件会撞上别的监听，keyCode 各浏览器也对不齐），所以走引擎自己的 sendKeyEvent。
   * Ruffle 没有对应的公开接口，但合成事件在它这儿成立，有三个依据：
   *   1. 它自己就这么干 —— 虚拟键盘（发行包 ruffle.js 的 virtualKeyboardInput）
   *      正是往 this.element 上 dispatch 一个 new KeyboardEvent(..., { key, bubbles: true })
   *   2. 发行包里 isTrusted 出现 0 次，它不区分真按键和合成事件
   *   3. Ruffle 跑在自己的同源 iframe 文档里，撞不到外层页面的监听
   *
   * 派发目标是 <ruffle-player> 元素本身：画布在它的 shadow 里，往下派发不到；
   * 而 Ruffle 0.5.0 的监听实测挂在 iframe 的 **window** 上，所以必须 bubbles:true 让它冒上去。
   *
   * ⚠️ 但事件到得了不等于它会理 —— 见 focusPlayer 那段，注入前必须先把焦点要回来。
   */
  const dispatchKey = (desc: KeyDesc, down: boolean) => {
    const win = iframe.contentWindow as (Window & typeof globalThis) | null
    const target: EventTarget | null = player ?? iframe.contentDocument
    if (!win || !target) return
    try {
      // 用 iframe 自己的构造函数，事件和目标同一个 realm
      target.dispatchEvent(
        new win.KeyboardEvent(down ? 'keydown' : 'keyup', {
          key: desc.key,
          code: desc.code,
          // 废弃字段，但老代码还看它；浏览器的 event.which 也跟着它走
          keyCode: desc.keyCode,
          bubbles: true,
          cancelable: true,
          // shadow DOM 边界：Ruffle 的监听可能在 shadow 外面
          composed: true,
          view: win,
        }),
      )
    } catch {
      /* 实例已经拆了就忽略 */
    }
  }

  /** 壳页面就绪后的一次性初始化；load 事件和超时兜底都走这里，frameInitialized 保证只跑一次。 */
  const initFrame = () => {
    if (destroyed || frameInitialized) return
    const win = iframe.contentWindow as (Window & typeof globalThis & { RufflePlayer?: RuffleGlobal }) | null
    const doc = iframe.contentDocument
    /*
      ⚠️ 不能把每一次 load 都当成 `/flash-frame.html` 已经回来。

      Chrome 153 / 部分 WebView 会在 iframe 插入 DOM 时先为初始 about:blank 派发 load，
      再请求上面设置的 src。about:blank 也有 contentWindow / contentDocument，旧代码因此立刻
      对它调用 replaceState，抛 SecurityError 后把整个播放器拆掉；线上抓到的证据是报错时
      `/flash-frame.html` 的资源请求次数仍为 0。只有静态壳的专用标记和舞台都在才继续，
      真正的壳加载失败则由下面的定时器统一报错，不能在这次假事件里抢跑。
    */
    if (!win || !doc || !isRuffleFrameReady(doc)) return
    frameInitialized = true
    if (frameInitTimer) window.clearTimeout(frameInitTimer)
    frameInitTimer = 0
    // ruffle.js、core JS、核心 wasm 都在这个 iframe 里下，诊断包要看得到它们的耗时
    stopFramePerf?.()
    stopFramePerf = watchFramePerformance(win)
    markStage('播放壳就绪')
    try {
      win.history.replaceState(null, '', `/flash-frames/${encodeURIComponent(saveId)}/frame.html`)
    } catch (error) {
      aborter.abort()
      console.warn('[ruffle] 无法建立逐游戏播放地址，Flash 存档隔离未能初始化：', error)
      options.onError?.(rt.flashInitFailed, 'runtime')
      return
    }

    /*
      音频探针要赶在 ruffle.js 之前装：它一加载就会自己 new AudioContext，晚一步就接不着了。
      装的是**这个 iframe 自己的 realm**，不碰父页面，销毁时跟着 iframe 一起没。
      拿不到就是拿不到 —— captureSources 那边照旧只给画面，和以前一样是静音，不会更糟。
    */
    const device = win.navigator as Navigator & { deviceMemory?: number }
    performanceProfile = selectRufflePerformanceProfile({
      deviceMemory: device.deviceMemory,
      hardwareConcurrency: device.hardwareConcurrency,
      devicePixelRatio: win.devicePixelRatio,
      maxTouchPoints: device.maxTouchPoints,
    })
    pixelRatioController = installRufflePixelRatioController(win, performanceProfile.maxPixelRatio)
    performanceTelemetry = installRuffleFrameTelemetry(win)
    console.debug(`[ruffle] ${performanceProfile.tier} performance profile`, {
      maxPixelRatio: performanceProfile.maxPixelRatio,
      frameTelemetry: Boolean(performanceTelemetry),
    })
    audioTap = installAudioTap(win as unknown as Window & Record<string, unknown>)
    // 同样要赶在 ruffle.js 之前：Ruffle 建实例时取一次 window.localStorage。scope 在拿到 SWF 后才填。
    let lastStorageWarning = 0
    let lastConflictWarning = 0
    const installStorageScope = (backing: Storage) => installFlashStorageScope(win, () => storageScope, (_key, _value, conflict) => {
      schedulePendingFlashWrites()
      // Ruffle 的存储写入失败可能只记在游戏控制台，玩家会误以为进度已保存。
      const now = Date.now()
      if (conflict && now - lastConflictWarning > 30_000) {
        lastConflictWarning = now
        options.onSaveWarning?.(rt.flashSaveConflict)
      } else if (!conflict && now - lastStorageWarning > 30_000) {
        lastStorageWarning = now
        options.onSaveWarning?.(rt.flashSaveStorageFailed)
      }
    }, (key, clearedScope) => {
      if (clearedScope) {
        for (const pending of failedStorageWrites.keys()) if (pending.startsWith(key)) failedStorageWrites.delete(pending)
      } else failedStorageWrites.delete(key)
    }, failedStorageWrites, flashStorageSession, backing, () => freezeFlashStorage)
    const initialStorage = (() => {
      try {
        const store = localStorage
        store.getItem('8bitgo.flash.storage-check')
        return store
      } catch {
        memoryStorage = new FlashMemoryStorage()
        return memoryStorage
      }
    })()
    storageScoped = installStorageScope(initialStorage)
    if (memoryStorage) options.onSaveWarning?.(rt.flashSaveStorageFailed)
    if (!storageScoped) options.onSaveWarning?.(rt.flashSaveStorageFailed)
    // Ruffle 的 build 清单只在构建机核对不够：浏览器还要对动态核心 JS 用 SRI、对 WASM 验 SHA-256。
    // 根目录可在 EdgeOne 故障时切换；两条线路都必须返回同一份经清单锁定的字节。
    restoreRuntimeIntegrity?.()
    // 增强核心初始化失败后的新播放框只改变 Ruffle 的首次能力选择，成功后立即恢复探针。
    restoreCompatibility?.()
    restoreCompatibility = options.ruffleCompatibility ? installRuffleCompatibilityBootstrap(win.WebAssembly) : null
    if (options.ruffleCompatibility) diagLog('ruffle', 'info', 'iOS WASM 初始化失败，本局使用兼容核心和字节编译')
    restoreRuntimeIntegrity = installRuffleRuntimeIntegrity(
      win,
      doc,
      () => ruffleRoot,
      () => mainRuffleRoot,
      (name, primaryUrl, fallbackUrl) => {
        // cn 子域上的相对路径也是加速线路，失败时须转到规范主站恢复。
        let crossesOrigin = false
        try { crossesOrigin = new URL(primaryUrl, doc.baseURI).origin !== new URL(fallbackUrl, doc.baseURI).origin } catch { /* 地址无效时不改变线路状态 */ }
        if (!crossesOrigin) return
        console.warn(`[ruffle] ${name} 当前资源线路失败，改走主站 ${fallbackUrl}`)
        diagLog('ruffle', 'warn', `核心 ${name} 加速线路失败，切到主站重试一次`)
        markRuffleEdgeFailed()
        ruffleRoot = mainRuffleRoot
        markStage('等待 Ruffle 核心', '加速线路失败，改走主站')
      },
      (streamError, byteError) => {
        if (!byteError) diagLog('ruffle', 'warn', 'WASM 流式编译失败，字节编译已恢复：' + streamError)
      },
      {
        preferByteCompilation: Boolean(options.ruffleCompatibility),
        onWasmFailure: (stage, error) => {
          wasmInitFailure = `WASM ${stage}: ${describeRuffleFailure(error, 240)}`
          diagLog('ruffle', 'warn', wasmInitFailure)
        },
      },
    )
    /*
      load() 成功只代表启动链走完，不代表后面的 WASM 时间轴永远不会崩。
      森林冰火人这类游戏会在菜单之后才进入大量脚本逻辑；若那时 Ruffle panic，旧行为仍保留
      「运行中」并露出永久黑帧。守卫只认 WASM RuntimeError / Rust panic，不会把普通 AS 异常误杀。
    */
    cancelCrashGuard()
    cancelCrashGuard = installRuffleCrashGuard(win, (detail) => {
      if (destroyed) return
      runtimeFatalReported = true
      console.warn('[ruffle] 运行时发生致命异常：', detail)
      if (isRuffleGpuFailure(detail)) markRuffleGpuFailed()
      setEnginePaused(true)
      options.onError?.(fmt(rt.flashLoadFailed, { msg: detail }), 'runtime')
    })
    cancelWordShortcutGuard()
    cancelWordShortcutGuard = installRuffleWordShortcutGuard(win, doc)

    const script = doc.createElement('script')
    let activeRuffleScript: HTMLScriptElement = script
    script.src = `${ruffleRoot}ruffle.js`
    markStage('取 ruffle.js', isRuffleEdge() ? '加速线路' : '同源')
    /*
      加速入口上的 ruffle.js 可能一直挂着既不 load 也不 error（js-dos 的 emulators.js 在 EdgeOne 上出过同样现场，#1518）。
      没有时限时整局停在「取 ruffle.js」直到外层 120 秒看门狗；只给加速线路设时限，到点按失败换同源。
    */
    let edgeScriptTimer = isRuffleEdge()
      ? window.setTimeout(() => {
          edgeScriptTimer = 0
          if (destroyed || !isRuffleEdge()) return
          console.warn(`[ruffle] ${ruffleRoot}ruffle.js ${RUFFLE_EDGE_SCRIPT_TIMEOUT_MS / 1000} 秒没有加载完成，按失败处理`)
          script.onerror?.(new Event('error'))
        }, RUFFLE_EDGE_SCRIPT_TIMEOUT_MS)
      : 0
    const clearEdgeScriptTimer = () => {
      if (edgeScriptTimer) window.clearTimeout(edgeScriptTimer)
      edgeScriptTimer = 0
    }
    // 超时换线后，挂住的那份加速线路脚本仍可能迟到执行；onload 只处理第一次，别建两个播放器。
    let ruffleScriptHandled = false
    script.onerror = (event?: Event | string) => {
      clearEdgeScriptTimer()
      if (ruffleScriptHandled) return
      // 已换到同源后，迟到的加速线路脚本报错不算数，只认同源那一份的结果
      if (typeof event === 'object' && event?.target && event.target !== activeRuffleScript) return
      // 加速入口取不到 ruffle.js：这一局当场换同源再试一次，不让玩家等自动重试
      if (isRuffleEdge() && !destroyed) {
        console.warn(`[ruffle] ${ruffleRoot}ruffle.js 加载失败，改走主站 ${mainRuffleRoot}`)
        markRuffleEdgeFailed()
        ruffleRoot = mainRuffleRoot
        markStage('取 ruffle.js', '加速线路失败，改走主站')
        const retry = doc.createElement('script')
        activeRuffleScript = retry
        retry.src = new URL('ruffle.js', ruffleRoot).href
        retry.onerror = script.onerror
        retry.onload = script.onload
        doc.head.appendChild(retry)
        return
      }
      aborter.abort()
      // 给运维看的细节（路径 / 该配哪个 env）进控制台；红字只说玩家能理解的那句
      console.warn(`[ruffle] failed to load ${ruffleRoot}ruffle.js — run \`npm run ruffle\` or set VITE_RUFFLE_PATH`)
      if (!destroyed) options.onError?.(fmt(rt.ruffleLoadFailed, { path: ruffleRoot }), 'runtime')
    }
    script.onload = async () => {
      clearEdgeScriptTimer()
      if (destroyed || ruffleScriptHandled) return
      ruffleScriptHandled = true
      try {
        markStage('ruffle.js 已加载')
        const source = win.RufflePlayer?.newest()
        if (!source) throw new Error(rt.ruffleNotInit)
        player = source.createPlayer()
        const host = doc.getElementById('host')
        const stage = doc.getElementById('stage') ?? host
        stage?.appendChild(player)
        // ruffle.js 只是加载器，核心与自定义元素是按需异步注册的，需等元素升级完成
        await win.customElements.whenDefined(player.tagName.toLowerCase())
        // 极少数情况下（例如浏览器 locale 异常导致构造函数抛错）元素不会被升级，重建一次
        if (typeof player.ruffle !== 'function' && typeof player.load !== 'function') {
          player.remove()
          player = source.createPlayer()
          stage?.appendChild(player)
        }

        markStage('等 SWF 与存档会话')
        const [loaded, initialOnlineSave, sfsConfig] = await Promise.all([gameBytes, flashOnlineSave, sfsRuffleConfig])
        if (typeof options.game !== 'string') {
          // 同名本地 SWF 可能是完全不同的游戏。按解包后的内容固定档位，改名后仍能读回原档。
          // 旧的文件名档无法确认归属，只在玩家确认后恢复。
          legacyLocalPrefixes.add(flashSavePrefix(flashMovieUrl(win.location.href, loaded.name)))
          const identity = await flashLocalSaveIdentity(loaded.data, globalThis.crypto?.subtle, aborter.signal)
          if (destroyed) return
          saveId = identity.id
          localFingerprint = identity.fingerprint
          localIdentityUncertain = identity.uncertain
          win.history.replaceState(null, '', `/flash-frames/${encodeURIComponent(saveId)}/frame.html`)
        }
        markStage('检查 SWF')
        let onlineSave = initialOnlineSave
        /*
          这类站点锁不会抛异常：Armor Games 片头播完后只打一行 LOCATION IS VALID: false，
          随即故意停在黑帧。必须在交给 Ruffle 前按取证过的摘要拦住，播放器才能把这次启动
          当成确定性坏 ROM，立即走同款游戏的其它语言版本，而不是宣布 ready 后永久黑屏。
        */
        const compatibilityIssue = await flashCompatibilityIssue(loaded.data)
        if (compatibilityIssue) {
          if (!destroyed) options.onError?.(compatibilityIssue.message, 'deterministic')
          return
        }
        const bundleBaseUrl = typeof options.game === 'string'
          ? new URL('.', new URL(options.game, location.href)).href
          : null
        /*
          Stage3D（Starling 等）游戏要 Ruffle 的 WebGPU 后端：wgpu-webgl 下《传染恐慌：幸存者》
          菜单每帧 24ms 只有 40 FPS，WebGPU 同场景 0.2～3ms；webgl / canvas 后端更是没有 Context3D
          直接黑屏。扫描（CWS 要边解边找）和旧 SDK 规则并行算，不多占启动时间。见 flashStage3D.ts。
        */
        const [legacyRuleSpecs, renderer] = await Promise.all([
          flashLegacyBundleRules(
            loaded.data,
            flashCatalogSlug,
            bundleBaseUrl,
          ),
          ruffleRendererPreference(loaded.data, win.navigator, ruffleGpuFailedRecently()).catch((): RuffleRendererPreference => ({ stage3D: false })),
        ])
        if (renderer.preferredRenderer === 'canvas') console.info('[ruffle] 本浏览器最近 GPU 后端崩溃过，改用 canvas 渲染')
        else if (renderer.preferredRenderer) console.info(`[ruffle] Stage3D content: prefer ${renderer.preferredRenderer} renderer`)
        /*
          Ruffle 的配置代码跑在 iframe realm，内部用 `instanceof RegExp` 判断规则类型。
          父页面创建的 RegExp 跨 realm 后会判断成 false，随后被当字符串调用 replace，整局直接
          启动失败。因此必须用 iframe 自己的构造函数克隆一遍；和上面的 KeyboardEvent 同理。
        */
        const frameGlobal = win as Window & typeof globalThis
        const legacyBundleRules: FlashUrlRewriteRule[] = legacyRuleSpecs.map(([from, to]) => [
          typeof from === 'string' ? from : new frameGlobal.RegExp(from.source, from.flags),
          to,
        ])
        // 每次挂载都报一次（游客态报 0）：播放器据此在会话临期前提示玩家重新进这一局
        options.onFlashSaveSession?.(onlineSave?.expiresAt ?? 0, onlineSave?.mode)
        /*
          兼容桥跑在这个同源 iframe 里，ExternalInterface.call() 也只会在这里找函数。
          只给真正的 guest 装回调：「unavailable」是已登录但会话服务故障，
          这时弹登录框会让用户白登一遍，还把真故障藏起来。
        */
        const frameGlobals = win as unknown as Record<string, unknown>
        if (onlineSave) {
          // 旧桥可能从未加入舞台，读不到主影片参数。让它在 init 时取当前会话，
          // 避免把令牌放进子影片地址，也避免登录早于桥加载时丢失更新。
          frameGlobals[FLASH_SAVE_SESSION_CALLBACK] = () => {
            const params = onlineSave?.parameters || {}
            return {
              eightbitgo_save_token: params.eightbitgo_save_token || '',
              eightbitgo_username: params.eightbitgo_username || '',
              eightbitgo_avatar_url: params.eightbitgo_avatar_url || '',
              eightbitgo_save_mode: params.eightbitgo_save_mode || 'guest',
            }
          }
        }
        const configureFlashLogin = (enabled: boolean) => {
          if (enabled) {
            frameGlobals[FLASH_SAVE_LOGIN_CALLBACK] = () => {
              if (!destroyed) options.onFlashSaveLoginRequired?.()
            }
            cancelLegacyLoginRedirect()
            cancelLegacyLoginRedirect = installFlashLegacyLoginRedirect(win, onlineSave?.loginUrls || [], () => {
              if (!destroyed) options.onFlashSaveLoginRequired?.()
            })
          } else {
            delete frameGlobals[FLASH_SAVE_LOGIN_CALLBACK]
            cancelLegacyLoginRedirect()
            cancelLegacyLoginRedirect = () => {}
          }
        }
        configureFlashLogin(onlineSave?.mode === 'guest')
        const onlineSaveConfig = flashOnlineSaveRuffleConfig(onlineSave)
        /*
          ⚠️ 旧 SDK 资源、SFS 和在线存档都要往 Ruffle 配置里放 `urlRewriteRules`，而对象展开
          是**覆盖**不是合并：多个功能同时命中时，后展开的会把前面整张表丢掉，症状是静默失效——
          SAS3 联机连不上，或者在线存档的请求打到 agi.armorgames.com。
          所以这里显式合并（同一条来源地址以先出现的为准），再在 base 里最后写进去。
        */
        const rewriteRules: FlashUrlRewriteRule[] = []
        const seenRewrite = new Set<string>()
        const isRegExp = (value: unknown): value is RegExp => Object.prototype.toString.call(value) === '[object RegExp]'
        for (const source of [legacyBundleRules, sfsConfig.urlRewriteRules, onlineSaveConfig.urlRewriteRules]) {
          if (!Array.isArray(source)) continue
          for (const rule of source) {
            if (!Array.isArray(rule) || rule.length !== 2) continue
            const [from, to] = rule
            if (!(typeof from === 'string' || isRegExp(from)) || typeof to !== 'string') continue
            const key = typeof from === 'string' ? `text:${from}` : `regexp:${from.source}/${from.flags}`
            if (seenRewrite.has(key)) continue
            seenRewrite.add(key)
            rewriteRules.push([from, to])
          }
        }
        const base = {
          autoplay: 'on',
          unmuteOverlay: 'visible',
          letterbox: 'on',
          /*
            等比模式下元素已经是 SWF 原始比例，再禁止 SWF 把缩放改成 noScale：否则这类游戏只按
            1:1 画在左上角，其余是灰底（见 installRuffleStageFit）。showAll 在同比例元素里与
            exactFit / noBorder 画面一致。逐款退回 'ruffle' 布局时不强制，保持 Ruffle 原生行为。
          */
          ...(fitStage ? { scale: 'showAll', forceScale: true } : {}),
          // ExternalInterface 只对经过共用接入表审核的游戏开放；普通 SWF 仍保持关闭。
          allowScriptAccess: Boolean(onlineSave),
          // Ruffle 自己的 none 模式无法在“开播后”动态恢复后台执行，所以由上面的
          // visibilitychange 精确控制：无人观看时暂停，有直播观众时继续出帧。
          backgroundExecutionMode: 'mainThread',
          // Flash Stage.quality 在 Ruffle 中目前只保存数值、不改变渲染；性能档由 iframe 像素比控制。
          // 不修改游戏逻辑帧率、播放器后端或正在运行的游戏状态。
          /**
           * ⚠️ 千万别在这里填颜色。
           *
           * Ruffle 的 backgroundColor **不是**「没有背景色时的兜底」，而是**强行覆盖**
           * SWF 自己的舞台背景色（官方文档原话：specify a color … it will override the
           * SWF file's native background color；默认 null 才是用 SWF 自己的）。
           * 以前这里填了 #0b0b0f，于是每一个 Flash 游戏的舞台底色都被涂成近黑 ——
           * 当年大量 Flash 游戏是「白底 + 黑线稿」或者靠舞台底色当背景画的，
           * 一涂就变成整片黑屏，看起来像模拟器没跑起来。
           *
           * 播放器周围留白的深色由 iframe 和 #host 的 CSS 负责，和这里无关。
           */
          backgroundColor: null,
          splashScreen: false,
          warnOnUnsupportedContent: false,
          publicPath: ruffleRoot,
          ...(gamepadButtonMapping ? { gamepadButtonMapping } : {}),
          // SAS3.swf 写死 sas3server.ninjakiwi.com:444；Ruffle 用这张表把它改送同源 WSS 桥。
          ...sfsConfig,
          ...onlineSaveConfig,
          // 合并后的改写表放最后：上面两个来源的任何一份都不能原样留下（见上面的注释）
          ...(rewriteRules.length ? { urlRewriteRules: rewriteRules } : {}),
          // 中文 / 日文这类设备字体文本要靠它才画得出来，见文件顶部的说明
          ...fontConfig(),
          // 只对 Stage3D 内容改；建 WebGPU 失败时 Ruffle 自己退回 wgpu-webgl
          ...(renderer.preferredRenderer ? { preferredRenderer: renderer.preferredRenderer } : {}),
          ...ruffleExecutionLimitFor(flashCatalogSlug),
        }
        /*
          存档路径：Proxy 装上时按 ROM 地址推稳定名，并把旧文件名路径下的槽搬过来；
          装不上就维持 Ruffle 原生的「按本次文件名」路径，导出 / 导入也跟着它走。
        */
        const previousSwfName = typeof options.game === 'string' ? flashSaveSwfName(options.game, loaded.name) : loaded.name
        // 官方游戏的下载地址和文件名也会变化，主影片存档路径只跟游戏标识走。
        // 旧地址推导出的名字仍作为迁移候选，升级时不丢已有进度。
        const saveSwfName = storageScoped
          ? typeof options.game !== 'string' ? 'main.swf' : options.gameSlug ? `${saveId}.swf` : previousSwfName
          : loaded.name
        movieUrl = flashMovieUrl(win.location.href, saveSwfName)
        if (storageScoped) {
          if (typeof options.game === 'string' && legacyLocalSaveId) {
            // 旧版语言共用一个档位。保留旧档供玩家确认恢复，无法自动判定属于哪种语言。
            const oldFrame = new URL(`/flash-frames/${encodeURIComponent(legacyLocalSaveId)}/frame.html`, win.location.href)
            for (const name of [`${legacyLocalSaveId}.swf`, flashSaveSwfName(options.game, loaded.name), loaded.name]) {
              legacyLocalPrefixes.add(flashSavePrefix(flashMovieUrl(oldFrame.href, name)))
            }
          }
          const savePrefix = flashSavePrefix(movieUrl)
          const unmigratedPrefixes: string[] = []
          const moviePrefixes = [...new Set([
            savePrefix,
            ...flashLegacySavePrefixes(win.location.href, saveSwfName),
            ...flashLegacySavePrefixes(win.location.href, previousSwfName),
            ...flashLegacySavePrefixes(win.location.href, loaded.name),
          ])]
          try {
            const store = storage()
            for (const legacy of moviePrefixes) {
              if (legacy !== savePrefix) moveFlashEntries(store, legacy, savePrefix, () => unmigratedPrefixes.push(legacy))
            }
          } catch (error) {
            console.warn('[ruffle] 旧路径存档迁移失败，本局仍可读到旧键：', error)
          }
          storageScope = {
            hostPrefix: `${movieUrl.hostname}/`,
            gameDir: new URL('.', win.location.href).pathname.replace(/^\//, ''),
            savePrefix,
            // 子 SWF 的默认 localPath 可能与主影片同目录。保留其完整路径，避免同名槽互相覆盖。
            moviePrefixes,
            unmigratedPrefixes,
          }
          // 从启动时固定各槽版本，避免另一标签页在游戏首次读取前写入后被误认为本局原档。
          try {
            refreshFlashStorageSession(storage(), storageScope, flashStorageSession)
          } catch {
            // 存储对象可访问时，实际枚举或读取仍可能失败。保留原档并让本局使用内存。
            memoryStorage ??= new FlashMemoryStorage()
            storageScope.unmigratedPrefixes = []
            storageScoped = installStorageScope(memoryStorage)
            if (!storageScoped) throw new Error(rt.flashStorageUnavailable)
            flashStorageSession.scope = null
            flashStorageSession.values.clear()
            refreshFlashStorageSession(memoryStorage, storageScope, flashStorageSession)
            options.onSaveWarning?.(rt.flashSaveStorageFailed)
          }
        }
        const isFile = typeof options.game !== 'string'
        let loadOptions: Record<string, unknown>
        if (isFile) {
          loadOptions = { ...base, data: loaded.data, swfFileName: loaded.name }
        } else {
          /**
           * 远程 SWF 自己下，而不是把 url 丢给 Ruffle —— 这样才拿得到真实的下载字节数。
           *
           * 代价是 Ruffle 不再知道这个 SWF 是从哪来的，而当年不少 Flash 游戏会用
           * loadMovie / XML 之类去取同目录的外部素材，相对路径会从「SWF 所在目录」
           * 变成「当前页面」，素材全 404。所以必须显式把 base 设回 SWF 的目录 ——
           * base 是 Ruffle 的正式配置项（DEFAULT_CONFIG 里 base:null），给了 url 时
           * 它本来也是这么推的，这里只是把同一件事写明白。
          */
          const url = options.game as string
          loadOptions = {
            ...base,
            data: loaded.data,
            swfFileName: loaded.name,
            base: new URL('.', new URL(url, location.href)).href,
          }
        }

        api = typeof player.ruffle === 'function' ? player.ruffle() : typeof player.load === 'function' ? (player as RufflePlayerApi) : null
        if (!api) throw new Error(rt.ruffleNoApi)
        let syncInitialFlashSession = () => {}
        if (onlineSave) {
          /*
            站内登录会在同一标签页触发 TOKEN_CHANGED_EVENT。在线存档桥首次只在初始化时读取 FlashVars，
            过去会把当时的游客态永久留在当前局里；现在直接更新子 SWF 暴露的窄回调，既保留当前波次，
            也不必把完整站点 JWT 交给游戏。短期会话申请失败时照常禁用云槽，但不阻断游玩。
          */
          let refreshGeneration = 0
          let activeAuthToken = initialFlashAuthToken
          const deliverWhenBridgeReady = async (parameters: Record<string, string>, generation: number) => {
            let wait = 250
            for (let attempt = 0; attempt < 8; attempt++) {
              if (destroyed || generation !== refreshGeneration) return false
              if (updateFlashBridgeSession(api, parameters)) return true
              // 已初始化的桥短暂重试；更晚加载的桥会在 init 时主动取当前会话。
              await new Promise((resolve) => window.setTimeout(resolve, wait))
              wait = Math.min(wait * 2, 2000)
            }
            return false
          }
          syncInitialFlashSession = () => {
            if (onlineSave?.mode !== 'authenticated') return
            const generation = refreshGeneration
            void deliverWhenBridgeReady(onlineSave.parameters, generation).then((applied) => {
              if (!applied && !destroyed && generation === refreshGeneration) {
                console.warn('[flash-save] 存档桥没有收到已登录会话；主影片 FlashVars 仍保留兼容读取路径')
              }
            })
          }
          const onTokenChanged = () => {
            const generation = ++refreshGeneration
            const currentToken = getToken()
            const sameAccount = currentToken === activeAuthToken
            if (!currentToken) {
              const parameters = {
                ...onlineSave?.parameters,
                eightbitgo_save_token: '',
                eightbitgo_username: '',
                eightbitgo_avatar_url: '',
                eightbitgo_save_mode: 'guest',
              }
              onlineSave = { ...onlineSave!, mode: 'guest', expiresAt: 0, parameters }
              activeAuthToken = ''
              configureFlashLogin(true)
              options.onFlashSaveSession?.(0, 'guest', true)
              void deliverWhenBridgeReady(parameters, generation)
              return
            }
            if (!sameAccount) {
              // 切换账号时先撤掉旧账号的短期凭证；新会话签发失败也不能继续向旧账号写档。
              const guestParameters = {
                ...onlineSave?.parameters,
                eightbitgo_save_token: '',
                eightbitgo_username: '',
                eightbitgo_avatar_url: '',
                eightbitgo_save_mode: 'unavailable',
              }
              onlineSave = { ...onlineSave!, mode: 'unavailable', expiresAt: 0, parameters: guestParameters }
              activeAuthToken = currentToken
              configureFlashLogin(false)
              updateFlashBridgeSession(api, guestParameters)
            }
            void prepareFlashOnlineSave(flashCatalogSlug).then(async (refreshed) => {
              if (!refreshed || destroyed || generation !== refreshGeneration || getToken() !== currentToken) return
              const oldSessionStillValid = sameAccount && onlineSave?.mode === 'authenticated' && onlineSave.expiresAt > Date.now() + 30_000
              if (refreshed.mode === 'unavailable' && oldSessionStillValid) {
                // 同账号仍有未过期会话时，服务短暂故障不能提前中断当前存档。
                return
              }
              // 桥可能还没加载；先更新播放器持有的会话，供桥初始化时读取。
              onlineSave = refreshed
              activeAuthToken = currentToken
              configureFlashLogin(refreshed.mode === 'guest')
              const applied = await deliverWhenBridgeReady(refreshed.parameters, generation)
              if (!applied || destroyed || generation !== refreshGeneration || getToken() !== currentToken) {
                if (oldSessionStillValid) return
                console.warn('[flash-save] 当前局未能刷新存档会话；请重新进入本局后再使用在线存档')
                settleFlashBridgeLogin(api)
                options.onFlashSaveSession?.(refreshed.expiresAt, refreshed.mode, false)
                return
              }
              options.onFlashSaveSession?.(refreshed.expiresAt, refreshed.mode, true)
            }).catch((error) => {
              if (!destroyed && generation === refreshGeneration) {
                console.warn('[flash-save] 刷新在线存档会话失败：', error)
                settleFlashBridgeLogin(api)
                if (!(sameAccount && onlineSave?.mode === 'authenticated' && onlineSave.expiresAt > Date.now() + 30_000)) {
                  options.onFlashSaveSession?.(0, 'unavailable', true)
                }
              }
            })
          }
          window.addEventListener(TOKEN_CHANGED_EVENT, onTokenChanged)
          // 其它标签页登出 / 换号只触发 storage 事件，也必须立即撤掉当前桥的旧会话。
          const onAuthStorage = (event: StorageEvent) => {
            if (!event.key || event.key === '8bitgo.token') onTokenChanged()
          }
          window.addEventListener('storage', onAuthStorage)
          /*
            游戏调 showLogin 后桥会挂起回调，等登录有结论再回（真 Armor Games 的语义）。
            登录成功由上面的 TOKEN_CHANGED 推会话；玩家没登录就把登录框关掉时这里补一个结论，
            否则挂起的回调要等桥自己的 10 分钟兜底。登录流程都是先写 token 再关框，所以关框时
            仍无 token 才算「放弃登录」。
          */
          const stopAuthModalWatch = subscribeAuthModal((open) => {
            if (open || destroyed || getToken()) return
            settleFlashBridgeLogin(api)
          })
          cancelFlashSaveAuthRefresh = () => {
            refreshGeneration++
            delete frameGlobals[FLASH_SAVE_SESSION_CALLBACK]
            stopAuthModalWatch()
            window.removeEventListener(TOKEN_CHANGED_EVENT, onTokenChanged)
            window.removeEventListener('storage', onAuthStorage)
            cancelFlashSaveAuthRefresh = () => {}
          }
          // 登录 / 登出可能发生在会话申请与 Ruffle 初始化并行期间；补查一次，避免沿用旧账号会话。
          if (getToken() !== activeAuthToken || (getToken() && onlineSave.mode !== 'authenticated')) onTokenChanged()
        }
        // 上面一连串 await（等自定义元素注册、读文件）之间玩家可能已经换了 ROM，
        // 这里要重新确认一次，别把旧会话的结果算到新会话头上
        if (destroyed) return
        options.onProgress?.({ phase: 'starting', ratio: 1 })
        lastLoadOptions = loadOptions
        /*
         * 先把元数据监听挂好，再在微任务里调用 load，避免极快 SWF 抢先发事件。
         * 两条 Promise 必须由同一个 Promise.all 持有：若 load 同步失败后玩家马上离开，独立的
         * metadataReady 会在 abort 时形成无人接收的 rejection，污染全局错误上报。
        */
        markStage('等待 Ruffle 核心')
        await coreWarmCompletion.catch(() => false)
        if (destroyed) return
        markStage('Ruffle load()', `核心预热${coreWarmMs >= 0 ? '已完成' : '未完成'}`)
        await Promise.all([
          Promise.resolve().then(() => api!.load(loadOptions)).then(() => {
            // load() 回来 = 核心已下载编译、SWF 已交给 WASM；之后的等待是 SWF 自己的首帧
            if (!destroyed) markStage('等元数据')
          }),
          waitForRuffleMetadata(player, aborter.signal),
        ])
        if (destroyed) return
        // 根影片参数负责首轮连接；这里再经 Ruffle API 推一次短期会话，兜住子桥加载先于 FlashVars 的时序差。
        syncInitialFlashSession()
        if (performanceTelemetry && pixelRatioController?.supported && performanceProfile) {
          // 加载动画、SWF 解码和首屏建纹理不代表稳定游玩负载；从可交互时刻重新开采样窗。
          performanceTelemetry.discard()
          adaptivePerformance = createRuffleAdaptiveController({
            telemetry: performanceTelemetry,
            pixelRatio: pixelRatioController,
            initialTier: performanceProfile.tier,
            frameRate: Number((player.metadata as { frameRate?: unknown } | null)?.frameRate),
            onChange: ({ tier, pixelRatio, reason }) => {
              console.info(`[ruffle] automatic render scale ${tier} (${pixelRatio.toFixed(2)}×; ${reason})`)
            },
          })
          // 用播放器所在的主 window 创建定时器，销毁时由同一个全局清理，避免跨 iframe 清理失败。
          adaptivePerformanceTimer = window.setInterval(() => {
            if (destroyed) return
            if (document.hidden || manuallyPaused || visibilityPaused || api?.isPlaying === false || api?.suspended === true) {
              if (adaptivePerformance) adaptivePerformance.discard()
              else performanceTelemetry?.discard()
              return
            }
            adaptivePerformance?.sample()
          }, 3000)
        }
        // 默认修复固定舞台 SWF 的左上角缩放；少数依赖 Ruffle 原始整框布局的游戏可在后台逐款退回。
        if (host && stage && fitStage) {
          cancelStageFit()
          cancelStageFit = installRuffleStageFit(win, host, stage, player.metadata)
        }
        // Ruffle 元数据给的是 SWF 逻辑舞台尺寸，不是随窗口和 DPR 放大的 canvas 尺寸。
        // 直播编码按这个尺寸缩回有效画面，避免把插值像素当成细节白白塞满码率。
        const stageSize = ruffleStageSize(player.metadata)
        if (stageSize) options.onGeometry?.(stageSize)
        syncVisibility()
        // onReady 必须在 load 完成之后 —— 以前放在 load 之前，播放器会在 SWF 还没解析完
        // 就把加载遮罩撤掉，玩家对着空白舞台点半天
        startupDone = true
        releaseCoreActivity()
        markStage('可以玩了')
        options.onReady?.()
        // 不只依赖外层播放器下一次 React effect：解密后的异步启动链较长，Ruffle 自己还会
        // 在 load resolve 后换内部节点。这里从适配器内部钉住真正接键盘的元素。
        focusPlayer()

        // 能力要等实例真的建起来才作数：SWF 加载之前 volume 的 setter 是空转的
        if (canPause()) caps.add('pause')
        // 存档能力恒定有：导出时再看有没有内容
        caps.add('saveState')
        // 屏幕手柄由播放器画（TouchPad.tsx），按下走下面的 sendButton。
        // 两个条件：
        //   1. 放在 load 之后而不是挂载时 —— sendButton 要有 player 元素才发得出去，
        //      早一步把手柄画出来，玩家按了没反应
        //   2. **只有键位表里认得这款游戏才画**。Flash 里一大半是纯鼠标游戏，
        //      给它们画一套没反应的十字键（外加一句「手柄在下面」的开局提示）比不画糟得多
        if (keys) caps.add('touchpad')
        if (keys && typeof navigator.getGamepads === 'function') caps.add('gamepad')
        // 大多数游戏此刻已有画布；少数游戏会晚一拍，下面的短轮询会在出现后补报能力。
        if (stageCanvas()) {
          caps.add('record')
          caps.add('screenshot')
        } else scheduleCanvasCapabilities()
        if (hasVolume()) {
          caps.add('volume')
          applyVolume()
        }
        options.onCaps?.(caps)
        restoreCompatibility?.()
        restoreCompatibility = null
        options.onStart?.()
      } catch (err) {
        // 销毁之后的报错不再上报：否则玩家刚拖进来的新游戏会被上一个的错误顶掉，
        // 画面消失、只剩一条红色提示，而新的模拟器其实还在后台出声
        if (destroyed) return
        // WASM fatal guard 和 load() 可能同时观察到同一次崩溃；前者已经通知播放器时不能
        // 再把同一故障当作 ROM 损坏上报，否则会触发重复重试 / 备用 ROM 切换。
        if (runtimeFatalReported) return
        const errorScope = classifyRuffleFailure(err, gameBytesFailureScope)
        const reported = describeRuffleFailure(err)
        const detail = wasmInitFailure && /WASM/i.test(reported) ? `${reported} · ${wasmInitFailure}` : reported
        restoreCompatibility?.()
        restoreCompatibility = null
        diagLog('ruffle', 'error', `load() 失败（${errorScope}）：${detail}`)
        options.onError?.(fmt(rt.flashLoadFailed, { msg: detail }), errorScope)
      }
    }
    doc.head.appendChild(script)
  }
  iframe.addEventListener('load', initFrame)

  /** 失败时记录 iframe 里到底是什么：about:blank、错误页、Cloudflare 质询页还是跨源。 */
  const describeFrame = () => {
    try {
      const frameDoc = iframe.contentDocument
      return {
        href: iframe.contentWindow?.location.href ?? '',
        readyState: frameDoc?.readyState ?? '',
        title: frameDoc?.title?.slice(0, 80) ?? '',
        marker: frameDoc?.documentElement?.getAttribute('data-8bitgo-ruffle-frame') ?? null,
        online: navigator.onLine,
        hidden: document.hidden,
      }
    } catch (error) {
      return { crossOrigin: true, error: error instanceof Error ? error.message : String(error), online: navigator.onLine }
    }
  }
  /*
    静态壳只有几百字节；超时说明请求被拦、反代回错页面或同源访问失效。
    必须有兜底，否则忽略初始 about:blank 后会永远停在「正在准备模拟器」。

    ⚠️ 但 10 秒一到就判死刑太狠（2026-11-07《以撒的结合》「无法初始化 Flash 播放器容器」）：
    挂载时 SWF 已经和壳并行下载，慢网 / 丢包时这个 600 字节的导航可能排在大文件后面，
    十几秒才回来；load 事件也可能和定时器排在同一轮任务里、比定时器晚一步。旧代码在这两种
    情况下都直接 abort 掉已经下了一半的游戏。现在：先直接查一遍壳是否其实已经到了；没到就重新
    导航一次再等 20 秒；还不行才报错，并把 iframe 里的实际内容打进控制台方便定位。
  */
  let frameNavigationRetried = false
  const onFrameInitTimeout = () => {
    frameInitTimer = 0
    if (destroyed || frameInitialized) return
    if (isRuffleFrameReady(iframe.contentDocument)) {
      initFrame()
      if (frameInitialized || destroyed) return
    }
    if (!frameNavigationRetried) {
      frameNavigationRetried = true
      console.warn('[ruffle] /flash-frame.html 10 秒内未就绪，重新加载一次', describeFrame())
      iframe.src = '/flash-frame.html'
      frameInitTimer = window.setTimeout(onFrameInitTimeout, 20_000)
      return
    }
    aborter.abort()
    console.warn('[ruffle] /flash-frame.html 30 秒内未完成同源初始化', describeFrame())
    options.onError?.(rt.flashInitFailed, 'runtime')
  }
  frameInitTimer = window.setTimeout(onFrameInitTimeout, 10_000)
  container.appendChild(iframe)
  /*
    先挂进 DOM 再设 src。Chrome 153 的 detached iframe 若预先设置 src，插入时会先派发
    about:blank 的 load；在慢机 / WebView 中后续真实导航还可能被这次初始提交吞掉，表现为
    壳页面的网络请求始终为 0。挂载后显式导航既消除这条差异，上一段的标记检查又能安全忽略
    appendChild 同步或异步产生的 about:blank 事件。

    优先就地写出播放壳（ruffleFrame.ts 的 writeInlineRuffleFrame），省掉一次只能走 8bitgo.com 的
    网络往返；放进微任务是为了等 mount 的同步部分跑完，initFrame 引用的变量都已初始化。
    写不出来（极老的浏览器、异常的 WebView）才导航到静态壳，超时重试那一套仍照旧兜底。
  */
  queueMicrotask(() => {
    if (destroyed || frameInitialized) return
    if (writeInlineRuffleFrame(iframe)) initFrame()
    else iframe.src = '/flash-frame.html'
  })
  options.onCaps?.(caps)

  /** 新实例就绪前保留旧画面；销毁旧实例时冻结存档，避免它把旧进度写回。 */
  const restoreGame = async (entries: Record<string, string>, replace: boolean): Promise<void> => {
    if (!player || !api || !movieUrl || !lastLoadOptions || destroyed || restoreInProgress) throw new Error(rt.flashReloadFailed)
    const currentPlayer = player
    const parent = currentPlayer.parentElement
    if (!parent) throw new Error(rt.flashReloadFailed)
    const store = storage()
    const prefix = flashSavePrefix(movieUrl)
    const previousScope = storageScope
    const previousApi = api
    const wasPaused = manuallyPaused || visibilityPaused
    const reload = async () => {
      const win = iframe.contentWindow as (Window & { RufflePlayer?: RuffleGlobal }) | null
      const source = win?.RufflePlayer?.newest()
      if (!win || !source || destroyed) throw new Error(rt.flashReloadFailed)
      // 移除再接回旧元素时，Ruffle 会自行重建实例，旧元数据事件可能先到。
      // 用全新元素重载，确保就绪事件只属于刚导入的影片。
      const next = source.createPlayer()
      player = next
      api = null
      parent.appendChild(next)
      const controller = new AbortController()
      const onAbort = () => controller.abort()
      aborter.signal.addEventListener('abort', onAbort, { once: true })
      restoreAborter?.signal.addEventListener('abort', onAbort, { once: true })
      if (aborter.signal.aborted || restoreAborter?.signal.aborted) controller.abort()
      try {
        // 元数据可能已经到达而 load() 永远不返回，整段加载也必须有上限。
        await withRequestTimeout(30_000, restoreAborter?.signal ?? aborter.signal, async (signal) => {
          const cancel = () => controller.abort()
          signal.addEventListener('abort', cancel, { once: true })
          if (signal.aborted) cancel()
          try {
            // 自定义元素升级也可能卡住；它和 load() 共用时限，离页后不能继续启动。
            await Promise.race([
              win.customElements.whenDefined(next.tagName.toLowerCase()),
              new Promise<never>((_, reject) => {
                if (controller.signal.aborted) return reject(new DOMException('已取消', 'AbortError'))
                controller.signal.addEventListener('abort', () => reject(new DOMException('已取消', 'AbortError')), { once: true })
              }),
            ])
            if (destroyed || controller.signal.aborted) throw new Error(rt.flashReloadFailed)
            const nextApi = typeof next.ruffle === 'function' ? next.ruffle() : next as RufflePlayerApi
            api = nextApi
            await Promise.all([
              waitForRuffleMetadata(next, controller.signal, true),
              Promise.resolve().then(() => nextApi.load(lastLoadOptions!)),
            ])
          } finally { signal.removeEventListener('abort', cancel) }
        })
        // 元数据事件早于 ActionScript 的首帧。至少留两个影片帧给共享对象恢复，
        // 否则读档刚提示成功时，旧游戏的按钮回调还不存在。
        const fps = Number((next.metadata as { frameRate?: unknown } | null)?.frameRate)
        const firstFrames = Math.min(2_000, Math.max(80, Number.isFinite(fps) && fps > 0 ? 2_000 / fps : 100))
        await new Promise<void>((resolve, reject) => {
          if (controller.signal.aborted) return reject(new DOMException('已取消', 'AbortError'))
          const onAbort = () => {
            window.clearTimeout(timer)
            reject(new DOMException('已取消', 'AbortError'))
          }
          const timer = window.setTimeout(() => {
            controller.signal.removeEventListener('abort', onAbort)
            resolve()
          }, firstFrames)
          controller.signal.addEventListener('abort', onAbort, { once: true })
        })
      } catch (error) {
        if (error instanceof RequestTimeoutError) throw new Error(rt.flashReloadFailed)
        throw error
      } finally {
        controller.abort()
        aborter.signal.removeEventListener('abort', onAbort)
        restoreAborter?.signal.removeEventListener('abort', onAbort)
      }
    }
    // 冲突时保留正在运行的影片，玩家仍能导出当前这一局。
    flushFlashObjects()
    if (storageScoped && storageScope && !matchesFlashStorageSession(store, flashStorageSession)) {
      throw new Error(rt.flashSaveConflict)
    }
    restoreInProgress = true
    restoreAborter = new AbortController()
    let before: Map<string, string> | null = null
    let imported: Map<string, string> | null = null
    let removedEarly = false
    const previousFailures = new Map(failedStorageWrites)
    const previousValues = new Map(flashStorageSession.values)
    const rollback = () => {
      if (!before || !imported) return
      const ownWrites = storageScope !== previousScope && matchesFlashStorageSession(store, flashStorageSession)
      if (ownWrites || matchesFlashStorageSnapshot(store, prefix, imported)) restoreFlashStorageSnapshot(store, prefix, before)
    }
    rollbackActiveRestore = () => {
      rollback()
      // 原实例可能还有配额失败后的较新进度。离开前空间若已恢复，尽量把它补回原档。
      const previousSession = { scope: previousScope, values: previousValues }
      retryFlashStorageWrites(store, previousSession, previousFailures)
    }
    try {
      if (storageScoped && storageScope && !matchesFlashStorageSession(store, flashStorageSession)) {
        throw new Error(rt.flashSaveConflict)
      }
      before = snapshotFlashStorage(store, prefix)
      setEnginePaused(true)
      if (storageScoped) currentPlayer.style.display = 'none'
      else {
        // 旧浏览器无法冻结映射存储时，旧实例卸载会再写盘。先卸载再导入，保住新档。
        currentPlayer.remove()
        removedEarly = true
      }
      // 预先计算本次应写入的整组内容。写完后再拍快照可能把其它标签页的改动也算成本次导入，
      // 回滚时就会误删它；读取临时失败时也需要知道本次预期写入了什么。
      imported = replace ? new Map() : new Map(before)
      for (const [slot, value] of Object.entries(entries)) imported.set(prefix + slot, value)
      if (replace) imported.set(prefix + FLASH_REPLACED_MARKER, '1')
      restoreFlashEntries(store, prefix, entries, replace)
      for (const key of failedStorageWrites.keys()) {
        if (key.startsWith(prefix) && (replace || Object.hasOwn(entries, key.slice(prefix.length)))) failedStorageWrites.delete(key)
      }
      // 新影片从导入结果建立写入基线；旧实例的基线不能用于新实例。
      if (storageScope) {
        storageScope = { ...storageScope }
        // 影片可能在下一帧才访问 SharedObject；导出和跨页检查也必须立即看到导入后的基线。
        refreshFlashStorageSession(store, storageScope, flashStorageSession)
      }
      await reload()
      freezeFlashStorage = true
      try { if (!removedEarly) currentPlayer.remove() } finally { freezeFlashStorage = false }
      if (wasPaused) setEnginePaused(true)
      downKeys.clear()
      applyVolume()
      // 读档由外层工具栏发起，焦点此时在按钮上；状态仍是 running，不会再触发通用聚焦 effect。
      focusPlayer(true)
    } catch (error) {
      // 新实例可能在启动时写过槽。先冻结它，再核对持久值，避免回滚其它标签页的进度。
      freezeFlashStorage = true
      try { if (player !== currentPlayer) player?.remove() } finally { freezeFlashStorage = false }
      if (destroyed) throw error
      try {
        rollback()
      } catch (rollbackError) {
        options.onSaveWarning?.(rt.flashSaveStorageFailed)
        console.warn('[ruffle] 读档回滚失败，原播放器仍可导出：', rollbackError)
      } finally {
        storageScope = previousScope
        flashStorageSession.scope = previousScope
        flashStorageSession.values.clear()
        for (const [key, value] of previousValues) flashStorageSession.values.set(key, value)
        for (const key of failedStorageWrites.keys()) if (key.startsWith(prefix)) failedStorageWrites.delete(key)
        for (const [key, value] of previousFailures) if (key.startsWith(prefix)) failedStorageWrites.set(key, value)
        if (removedEarly) {
          // 无映射的兼容模式无法保留旧实例，只能从已回滚的存档重新启动。
          try { await reload() } catch { /* 保留原始读档错误 */ }
        } else {
          player = currentPlayer
          api = previousApi
          currentPlayer.style.display = ''
          if (!wasPaused) setEnginePaused(false)
        }
        applyVolume()
        focusPlayer(true)
      }
      throw error
    } finally {
      rollbackActiveRestore = null
      restoreAborter = null
      restoreInProgress = false
    }
  }

  return {
    caps,
    volume,
    preserveVideoResolution: true,
    nativeVideoSize() {
      return ruffleStageSize(player?.metadata)
    },
    get saveMetadata() {
      return { core: 'ruffle', build: RUFFLE_VERSION, format: 'ruffle-shared-object', romFingerprint: localFingerprint }
    },
    get saveArchiveKey() { return saveId },
    get legacySaveArchiveKey() { return legacyLocalSaveId },
    get saveIdentityUncertain() { return localIdentityUncertain },
    // Flash 游戏也在 iframe 里，键盘操作的那些（横版过关、打字游戏）不交焦点就是死的。
    // 注意是 focusPlayer 不是 focusFrame —— 只把焦点给到 iframe，Ruffle 照样不收键盘
    focus: focusPlayer,
    setPaused(next: boolean) {
      manuallyPaused = next
      visibilityPaused = false
      setEnginePaused(next)
      if (!next) syncVisibility()
    },
    setBackgroundPlaybackRequired(required: boolean) {
      backgroundPlaybackRequired = required
      syncVisibility()
    },
    setVolume(next: number) {
      volume = Math.max(0, Math.min(1, next))
      applyVolume()
    },
    /** 屏幕手柄只画这款游戏真的读的那几颗键；表里没有这款就一颗都不画 */
    padButtons: keys ? (Object.keys(keys.p1) as PadButton[]) : [],
    /**
     * 2P 位读哪几颗键。有这一项直播那边才会把「让观众上场」开出来（见 coopSeat.ts）——
     * 同屏双打的游戏才在 flashKeys 里配了 p2；手机本机也靠它显示 1P / 2P 切换。
     */
    coopButtons: keys?.p2 ? (Object.keys(keys.p2) as PadButton[]) : [],
    gamepads: () => {
      try { return Array.from(navigator.getGamepads?.() ?? []).filter(Boolean).map((pad) => pad!.id) } catch { return [] }
    },
    /**
     * 屏幕手柄按下 / 松开。player 是座位号：0 = 1P，1 = 2P。
     * 2P 既可来自手机本机切换，也可来自「把观众提成 2P」，最终都走同一份键位隔离。
     */
    sendButton(button, down, seat = 0) {
      if (!keys) return
      // 参数叫 seat 不叫 player：外面那个 player 是 <ruffle-player> 元素，别遮住它
      const pad = seat === 1 ? keys.p2 : keys.p1
      const name = pad?.[button]
      // 这款游戏用不上这颗键（屏幕上本来也不该画出来）
      if (!name) return
      const desc = keyDesc(name)
      if (!desc) {
        console.warn('[ruffle] 键位表里有个认不出来的键名：', name)
        return
      }
      const key = seatKey(seat, desc.code)
      if (down === downKeys.has(key)) return
      // 按下时顺手把焦点要回来（松开不要 —— 松手去抢焦点没道理）。
      // 玩家可能刚点过页面上别的东西，那时候注入进去 Ruffle 是不理的
      if (down) focusPlayer()
      if (down) downKeys.add(key)
      else downKeys.delete(key)
      dispatchKey(desc, down)
    },
    captureSources(): CaptureSources | null {
      const canvas = usableStageCanvas()
      if (!canvas) return null
      /**
       * 画面 + 声音。
       *
       * Ruffle 的音频跑在它自己 new 出来的 AudioContext 里，没有任何公开接口把 AudioNode
       * 交出来 —— 所以在装上探针之前，Flash 的录像和直播一律是**静音**的。
       *
       * 现在走 `../audioTap`：在 ruffle.js 加载之前换掉这个 iframe realm 里的
       * AudioContext 构造函数和 AudioNode.prototype.connect，把接到扬声器的那一路
       * 旁路一份到我们自己的 GainNode 上。EmulatorJS 那条路早就是这么干的，
       * 这次只是把同一份实现抽出来共用。
       *
       * ⚠️ 原来这里的注释担心「patch 一旦有闪失就是全站 Flash 没声音」。那个顾虑
       * 建立在「改的是公共音频通路」上，而实际落点是**每一局自己那个 iframe**：
       * 换游戏就是新 realm，销毁时整个 realm 跟着没，patch 不会外溢到父页面或别的运行时。
       * 加上探针内部每一步都兜住了失败，最坏的结果就是回到今天 —— 没声音。
       *
       * ⚠️ AudioContext 是**懒建**的（Ruffle 要等第一声才建，而且受自动播放策略约束）。
       * 所以这个函数第一次被调时 tap 很可能还是空的 —— 调用方要重试，
       * 见 LiveControls 里等声音的那几轮。
       */
      return { canvas, audioNode: audioTap?.node ?? null, audioContext: audioTap?.ctx ?? null }
    },
    async screenshot() {
      // 同样要过尺寸这一关：2×2 的画布截出来是一张 2×2 的图，
      // 当封面用会一路存进对象存储，比截图失败糟得多
      const canvas = usableStageCanvas()
      if (!canvas || typeof canvas.captureStream !== 'function') return null
      /**
       * 为什么不直接 canvas.toBlob()：
       * Ruffle 用 WebGL 渲染且没开 preserveDrawingBuffer，绘制之外的时刻读回来是
       * **全透明**的 —— 实测 toDataURL / drawImage 拿到的中心像素是 rgba(0,0,0,0)，
       * 放在 requestAnimationFrame 里读也一样。
       * 绕一圈走 captureStream：合成器交出来的帧是有内容的（实测像素与 SWF 舞台底色一致），
       * 落到一个隐藏 <video> 上再画一次就拿到真画面。代价是多等一帧。
       */
      // Ruffle 的 WebGL 后备缓冲已清空时，直接 toBlob 只会产出透明图，所以不做直接读取兜底。
      return captureCanvasScreenshot(canvas, { directFallback: false })
    },
    saveExt: 'flashsave.json',
    async saveState() {
      if (!movieUrl) throw new Error(rt.flashNoSave)
      flushFlashObjects()
      // 写入失败的最新内容仍在 Ruffle 内存里，导出时保留它，避免只备份到旧进度。
      const prefix = flashSavePrefix(movieUrl)
      // 另一标签页可能已经改写持久槽，导出须使用本局实际读取和写入的快照。
      const entries = storageScoped ? readFlashSessionEntries(flashStorageSession, prefix) : Object.create(null) as Record<string, string>
      try {
        const store = storage()
        if (!storageScoped) Object.assign(entries, readFlashEntries(store, prefix))
        // 迁移因空间不足失败时，Ruffle 仍读旧键；导出也要包含那份实际在用的进度。
        if (store.getItem(prefix + FLASH_REPLACED_MARKER) === null) {
          for (const legacy of storageScope?.unmigratedPrefixes ?? []) {
            for (const [slot, value] of Object.entries(readFlashEntries(store, legacy))) {
              // 保留规范槽及其删除墓碑，旧别名只补尚未迁移的槽。
              if (!flashStorageSession.values.has(prefix + slot)) entries[slot] = value
            }
          }
        }
      } catch (error) {
        // 游戏运行中存储可能突然不可读。本局快照和失败写入仍可导出，不能让备份一起失败。
        if (!storageScoped) throw error
      }
      // 写入失败的值比浏览器里残留的旧档更新，应最后覆盖。
      for (const [key, value] of failedStorageWrites) {
        if (!key.startsWith(prefix)) continue
        const slot = key.slice(prefix.length)
        if (value === undefined) { delete entries[slot]; continue }
        if (validFlashEntries({ [slot]: value })) entries[slot] = value
      }
      if (!Object.keys(entries).length) throw new Error(rt.flashNoSave)
      // 只存当前游戏路径下的槽名；完整键含站点域名，跨设备/测试站恢复时会失效。
      const file: FlashSaveFile = {
        format: FLASH_SAVE_FORMAT,
        version: 2,
        game: options.gameName,
        slug: saveId,
        savedAt: new Date().toISOString(),
        entries,
      }
      // 存档可能含多个较大的 SOL，省去缩进减少编码和上传的开销。
      return flashSaveBlob(file, fmt(rt.flashSaveTooLarge, { max: '64' }))
    },
    async loadState(data: ArrayBuffer) {
      if (!data.byteLength || data.byteLength > FLASH_SAVE_MAX_BYTES) throw new Error(rt.flashSaveBad)
      let file: FlashSaveFile
      try {
        file = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)) as FlashSaveFile
      } catch {
        throw new Error(rt.flashSaveBad)
      }
      if (file?.format !== FLASH_SAVE_FORMAT || !validFlashEntries(file.entries) ||
        !movieUrl || !await matchesFlashEntriesChecksumAsync(file.entries, file.checksum)) throw new Error(rt.flashSaveBad)
      let entries: Record<string, string>
      if (file.version === 2) {
        // 旧本地文件只按文件名归档。外层读档界面会先确认未知版本，允许玩家取回原档。
        if (file.slug !== saveId && (!legacyLocalSaveId || file.slug !== legacyLocalSaveId)) throw new Error(rt.flashSaveForeign)
        entries = file.entries
      } else if (file.version === 1) {
        // 旧版文件只有显示名称而没有 slug，先核对名称，再把旧完整键映射到独立路径。
        // 混入其它游戏的键一律整份拒绝，不能只导入其中一部分却提示成功。
        if (file.game !== options.gameName) throw new Error(rt.flashSaveForeign)
        const prefix = flashSavePrefix(movieUrl)
        entries = Object.create(null)
        for (const [key, value] of Object.entries(file.entries)) {
          const source = key.startsWith(prefix) ? prefix : key.startsWith(LEGACY_FLASH_PREFIX) ? LEGACY_FLASH_PREFIX : null
          if (!source || key.length === source.length) throw new Error(rt.flashSaveForeign)
          entries[key.slice(source.length)] = value
        }
      } else throw new Error(rt.flashSaveBad)
      if (!Object.keys(entries).length) throw new Error(rt.flashSaveBad)
      await restoreGame(entries, file.version === 2)
      return rt.flashSaveImported
    },
    hasLegacyFlashSave() {
      try {
        const store = storage()
        return [...legacyLocalPrefixes].some((prefix) => Object.keys(readFlashEntries(store, prefix)).length > 0) ||
          hasFlashRecoveryEntries(store, storageScope)
      } catch { return false }
    },
    async recoverLegacyFlashSave() {
      const store = storage()
      const named: Record<string, string> = Object.create(null)
      for (const prefix of legacyLocalPrefixes) {
        for (const [slot, value] of Object.entries(readFlashEntries(store, prefix))) {
          if (!Object.hasOwn(named, slot)) named[slot] = value
        }
      }
      // 本地旧文件名能定位时只恢复该路径，避免混入其它游戏的共享旧槽。
      const entries = Object.keys(named).length ? named : readFlashRecoveryEntries(store, storageScope)
      if (!Object.keys(entries).length) throw new Error(rt.flashNoSave)
      await restoreGame(entries, true)
      return rt.flashSaveImported
    },
    destroy() {
      // 离开前再刷一次和补写一次，避免空间刚恢复时丢掉本局缓存。
      if (restoreInProgress) {
        // 读档中途离开时不能让旧实例的卸载刷盘覆盖新档；能确认归属时撤销未完成的导入。
        freezeFlashStorage = true
        try {
          restoreAborter?.abort()
          player?.remove()
          rollbackActiveRestore?.()
        } catch (error) {
          options.onSaveWarning?.(rt.flashSaveStorageFailed)
          console.warn('[ruffle] 离开时回滚读档失败：', error)
        }
      } else flushFlashObjects()
      destroyed = true
      window.removeEventListener('focus', retryPendingFlashWrites)
      if (pendingWriteTimer) window.clearTimeout(pendingWriteTimer)
      pendingWriteTimer = 0
      window.removeEventListener('pagehide', onFlashPageHide)
      // 先让 Ruffle 释放并刷出仍在内存的档，再销毁 iframe。
      player?.remove()
      releaseCoreActivity()
      // 先拍下 iframe 里的网络记录，iframe 一移除就读不到了
      stopFramePerf?.()
      stopFramePerf = null
      stopSnapshot()
      document.removeEventListener('visibilitychange', syncVisibility)
      cancelStageFit()
      cancelLegacyLoginRedirect()
      cancelFlashSaveAuthRefresh()
      cancelCrashGuard()
      cancelWordShortcutGuard()
      cancelFocusRetry()
      restoreCompatibility?.()
      restoreCompatibility = null
      restoreRuntimeIntegrity?.()
      restoreRuntimeIntegrity = null
      if (canvasCapsTimer) window.clearTimeout(canvasCapsTimer)
      canvasCapsTimer = 0
      if (adaptivePerformanceTimer) window.clearInterval(adaptivePerformanceTimer)
      adaptivePerformanceTimer = 0
      adaptivePerformance?.stop()
      performanceTelemetry?.stop()
      adaptivePerformance = null
      performanceTelemetry = null
      pixelRatioController = null
      if (frameInitTimer) window.clearTimeout(frameInitTimer)
      frameInitTimer = 0
      aborter.abort()
      const audioContext = audioTap?.ctx
      player = null
      api = null
      try {
        iframe.src = 'about:blank'
      } catch {
        /* ignore */
      }
      iframe.remove()
      // Ruffle 正常会在 disconnectedCallback 里销毁音频；再兜一层，避免异常启动留下音频线程。
      if (audioContext && audioContext.state !== 'closed') void audioContext.close().catch(() => {})
      // realm 跟着 iframe 一起没，不用还原 patch；只是别留着指向死 realm 的节点
      audioTap = null
    },
  }
}
