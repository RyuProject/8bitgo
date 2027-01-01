/**
 * 玩家已经把指针移到“开始”上时，先让浏览器并行拉运行时的小入口和已知核心。
 * 这里绝不碰 ROM：成人内容门、语言选择和备用源都还没有作出最终决定，提前拉游戏文件
 * 既浪费流量也可能绕过访问时机。fetch 只填 HTTP 缓存，引擎稍后照常走自己的初始化。
 */
import type { MameArcadeDiskSource, RuntimeId } from './types'
import type { PlatformId } from '@/types'
import { webAssemblyAvailable } from './browserSupport'
import { canUseFbneoJs, FBNEO_JS_ASSET } from './fbneoJs'
import {
  J2ME_PATH,
  JSDOS_PATH,
  jsdosBase,
  jsdosEdgePrefix,
  PPSSPP_RUNTIME_PATH,
  PPSSPP_CORE_ASSET_PATH,
  ppssppAsset,
  ppssppFrameUrl,
  ruffleBase,
  AWAYFL_HOST_PATH,
  AWAYFL_PATH,
  ejsCoreAsset,
  ejsRuntimeAsset,
  emulatorJsCoreDataFile,
  emulatorJsCoreFileFor,
} from './paths'
import { CHEERPJ_ORIGIN, j2meWarmTargets } from './j2meUrl'
import { preconnectOrigin, warmHttpCache } from './httpWarm'
import { allowsPspCorePreload, allowsSpeculativePlayerPreload, type NetworkHint } from './preloadPolicy'
import { warmEmulatorJsStart, type EjsCoreWarmEvent } from './ejsStartWarm'
import { supportsRuffleWasmExtensions } from './rufflePerformance'
import { jspiEnabled } from './jspiFlag'
import { PSX_CHD_ARCHIVE, PSX_CHD_CORE } from './psxChd'
import { prewarmMameChdMedia } from './mameChdWarm'
import { EKA2L1_RUNTIME_DIR, EKA2L1_UPSTREAM_BUILD_ID } from './eka2l1Runtime'
import { watchEjsEdge, watchRuntimeEdge } from './runtimeEdgeWatch'

/**
 * 这台设备上「指针停在按钮上」和「点击」之间是否真的有提前量。
 *
 * 桌面端鼠标移过去到点下去通常有几百毫秒到几秒；触摸设备上没有 hover 这回事，
 * 按钮的 focus 是在**点击那一刻**才触发的，这个判断用来区分这两种情况。
 */
function hasHoverIntent(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(hover: hover) and (pointer: fine)').matches
}

/**
 * J2ME 的冷启动是串行的：libmidi.wasm（3.4 MB）和 freej2me-web.jar（952 KB）
 * 各自独占一段关键路径，中间 CheerpJ 起 JVM 的那几十秒连接还闲着。
 * 预热清单与逐条理由见 j2meUrl.ts 的 j2meWarmTargets。
 *
 * 顺带把 CheerpJ 的 CDN 连接建起来 —— run.html 里那条 loader.js 是跨源脚本，
 * DNS + TCP + TLS 都算在冷启动里，而从国内连那个 CDN 并不快。这一条**任何设备都做**：
 * 它只是建连接，不发请求，也不占带宽。
 *
 * ⚠️ 预拉那三个文件**只在有 hover 提前量的设备上做**。触摸设备上这个函数是被
 * onFocus 叫起来的，也就是点击的同一下，而 iframe 自己一两秒后就会去拉同一份文件 ——
 * 两个在途请求撞在一起，浏览器不一定会合并它们，最坏情况是同一份 3.4 MB 下两遍，
 * 比不预热更糟。等真开玩时的那份下载，交给 adapters/j2me.ts 里那处（那里提前量是几十秒）。
 */
function prewarmJ2me(aggressive: boolean, signal?: AbortSignal) {
  if (!J2ME_PATH) return
  preconnectOrigin(CHEERPJ_ORIGIN)
  // focus 可能只是键盘经过；大文件只跟随真实指针悬停，避免无撤销信号的焦点预热。
  if (!aggressive || !hasHoverIntent()) return
  for (const url of j2meWarmTargets(J2ME_PATH)) warmHttpCache(url, signal)
}

interface RuffleBootstrapManifest {
  bootstrap?: {
    modern?: string[]
    fallback?: string[]
  }
}

/** 弱网、较高 RTT 或省流量模式不为一次悬停预拉大核心；真正点击后仍正常下载。 */
function allowsLargePlayerPreload(): boolean {
  const connection = (navigator as Navigator & {
    connection?: NetworkHint
  }).connection
  return allowsSpeculativePlayerPreload(connection)
}

export interface RuffleCoreWarm {
  /** 本局预热的核心 wasm 文件名；清单取不到时为 null */
  wasm: string | null
  /** 核心 JS + wasm 是否都完整进入 HTTP 缓存；false 时 Ruffle 正式请求仍会照常尝试 */
  done: Promise<boolean>
}

let ruffleBootstrapWarm: { base: string; warm: Promise<string[] | null> } | null = null
const RUFFLE_BOOTSTRAP_TIMEOUT_MS = 8_000

/** 只合并小型清单读取；核心下载按每个实际意图单独领用可撤销的 HTTP 预热租约。 */
function ruffleCoreFiles(base: string): Promise<string[] | null> {
  if (ruffleBootstrapWarm?.base === base) return ruffleBootstrapWarm.warm
  const entry = { base, warm: Promise.resolve<string[] | null>(null) }
  entry.warm = (async () => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), RUFFLE_BOOTSTRAP_TIMEOUT_MS)
    try {
      const response = await fetch(`${base}bootstrap.json`, {
        cache: 'force-cache',
        credentials: 'same-origin',
        signal: controller.signal,
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const manifest = await response.json() as RuffleBootstrapManifest
      const variant = supportsRuffleWasmExtensions() ? manifest.bootstrap?.modern : manifest.bootstrap?.fallback
      // 清单来自构建产物，但仍限制路径字符，避免异常配置把预热带出运行时目录。
      if (!Array.isArray(variant) || variant.length !== 2 || !variant.every((name) => /^[\w.-]+$/.test(name))) {
        throw new Error('bootstrap.json 格式不对')
      }
      return variant
    } catch {
      return null
    } finally {
      clearTimeout(timer)
      if (ruffleBootstrapWarm === entry) ruffleBootstrapWarm = null
    }
  })()
  ruffleBootstrapWarm = entry
  return entry.warm
}

interface RuffleWarmTask {
  base: string
  controller: AbortController
  promise: Promise<RuffleCoreWarm>
  leases: number
  permanent: boolean
}

const ruffleCoreWarm = new Map<string, RuffleWarmTask>()

/**
 * 把 Ruffle 这台浏览器真会选的那一套核心（core JS + 约 3.4MB br 的 wasm）送进 HTTP 缓存。
 *
 * ⚠️ 适配器在玩家**已经点了开始**时直接调用它（不看悬停 / 省流量，反正马上就要下）：
 * Ruffle 只在 `player.load()` 里才去取核心，而 load() 必须等 SWF 下完、解密完。
 * 不提前拉的话核心整段排在 SWF 之后串行下载（2026-11-11 大陆《森林冰火人》《Dad 'n Me》
 * 慢启动），弱网高 RTT 线路上 SWF 和核心本来可以各走一条连接并行。`warmHttpCache` 自带去重，
 * 悬停已拉过就不再发；正式请求与在途预热撞上时浏览器 HTTP 缓存会让后者等前者写完。
 */
export function warmRuffleCore(base = ruffleBase(), signal?: AbortSignal): Promise<RuffleCoreWarm> {
  if (signal?.aborted) return Promise.resolve({ wasm: null, done: Promise.resolve(false) })
  let task = ruffleCoreWarm.get(base)
  if (!task) {
    const created: RuffleWarmTask = {
      base,
      controller: new AbortController(),
      promise: Promise.resolve({ wasm: null, done: Promise.resolve(false) }),
      leases: 0,
      permanent: !signal,
    }
    created.promise = (async () => {
      const variant = await ruffleCoreFiles(base)
      if (!variant || created.controller.signal.aborted) return { wasm: null, done: Promise.resolve(false) }
      const done = Promise.all(variant.map((name) => warmHttpCache(`${base}${name}`, created.controller.signal)))
        .then((results) => results.every(Boolean))
      return { wasm: variant.find((name) => name.endsWith('.wasm')) ?? null, done }
    })()
    ruffleCoreWarm.set(base, created)
    task = created
    void created.promise.then(({ done }) => {
      void done.finally(() => {
        if (ruffleCoreWarm.get(base) === created) ruffleCoreWarm.delete(base)
      })
    }, () => {
      if (ruffleCoreWarm.get(base) === created) ruffleCoreWarm.delete(base)
    })
  }
  if (!signal) {
    // 正式启动复用悬停请求时提升为必需任务，离开按钮不再中止它。
    task.permanent = true
    return task.promise
  }
  return leaseRuffleWarm(task, signal)
}

function leaseRuffleWarm(task: RuffleWarmTask, signal: AbortSignal): Promise<RuffleCoreWarm> {
  task.leases++
  let released = false
  let delivered = false
  let onAbort = () => {}
  const release = () => {
    if (released) return
    released = true
    signal.removeEventListener('abort', onAbort)
    task.leases = Math.max(0, task.leases - 1)
    if (!task.permanent && task.leases === 0 && ruffleCoreWarm.get(task.base) === task) {
      ruffleCoreWarm.delete(task.base)
      task.controller.abort()
    }
  }
  return new Promise((resolve) => {
    const fallback = (): RuffleCoreWarm => ({ wasm: null, done: Promise.resolve(false) })
    const onSignalAbort = () => {
      if (!delivered) resolve(fallback())
      release()
    }
    onAbort = onSignalAbort
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) {
      onSignalAbort()
      return
    }
    task.promise.then((value) => {
      if (signal.aborted) {
        onSignalAbort()
        return
      }
      delivered = true
      resolve(value)
      void value.done.then(release, release)
    }, () => {
      if (!delivered) resolve(fallback())
      release()
    })
  })
}

function prewarmRuffleCore(signal?: AbortSignal) {
  if (!allowsLargePlayerPreload()) return
  void warmRuffleCore(ruffleBase(), signal)
}

/**
 * js-dos 的入口只有 430 KB，真正拉长 Win95 冷启动的是后面才发现要取的 DOSBox-X：
 * glue + wasm 约 7.7 MB。玩家把鼠标停到“开始游戏”上时把正确的那一套送进 HTTP 缓存，
 * 点击后便能和系统盘 / Sockdrive 并行初始化，而不是再从零建立这条下载关键路径。
 *
 * `core` 在 js-dos 这里表示后端（dos / dosboxX），由播放器按逐游戏配置传进来。
 * JSPI 版与 Asyncify 版只能预热一套，判断必须和 loadJsDos() 最终写入的开关共用
 * jspiEnabled；两边分叉会让玩家白下另一份 7.5 MB 核心。
 */
/**
 * js-dos 走大陆加速入口时盯住预热吞吐：失速或极慢就整页改走同源并记 2 小时（runtimeEdgeWatch.ts）。
 * 2026-11-21 #2756 / #2758：这条线对那位访客只有约 6KB/s，js-dos.js 41 秒、DOSBox-X 30 秒零字节。
 */
export function watchJsdosEdge(): void {
  watchRuntimeEdge({ kind: 'jsdos', edgePrefix: jsdosEdgePrefix(), originPath: JSDOS_PATH, currentBase: jsdosBase() })
}

function prewarmJsdos(core: string | null | undefined, aggressive: boolean, signal?: AbortSignal) {
  watchJsdosEdge()
  warmHttpCache(`${jsdosBase()}js-dos.js`, signal)
  warmHttpCache(`${jsdosBase()}js-dos.css`, signal)
  if (!aggressive || !hasHoverIntent() || !allowsLargePlayerPreload()) return
  warmJsdosCore(core, signal)
}

/**
 * 把本局 js-dos 后端真正会用的那一套核心送进 HTTP 缓存。
 *
 * 适配器在玩家**已经点了开始**时也直接调用它（不看悬停 / 省流量）：js-dos 只在 `Dos()`
 * 里才开始取 wasm，而 `Dos()` 要等系统盘和游戏包下完。不提前拉的话，7.7MB 的 DOSBox-X
 * 会排在几十 MB 下载**之后**再串行下载、编译；触屏和键盘开局没有悬停，从来吃不到预热。
 * 这里与那两路下载并行，正式请求时直接命中缓存。`warmHttpCache` 自带去重，悬停已拉过就不再发。
 */
export function warmJsdosCore(core: string | null | undefined, signal?: AbortSignal, forceJspi = false) {
  watchJsdosEdge()
  const emulatorRoot = `${jsdosBase()}emulators/`
  // 两个后端都先经过这层调度和 ZIP 文件系统；合计不足 300 KB，和核心并行拉最划算。
  warmHttpCache(`${emulatorRoot}emulators.js`, signal)
  warmHttpCache(`${emulatorRoot}wlibzip.js`, signal)
  warmHttpCache(`${emulatorRoot}wlibzip.wasm`, signal)

  const stem = core === 'dosboxX'
    ? ((forceJspi || jspiEnabled()) ? 'wdosbox-x-jspi' : 'wdosbox-x')
    : 'wdosbox'
  warmHttpCache(`${emulatorRoot}${stem}.js`, signal)
  warmHttpCache(`${emulatorRoot}${stem}.wasm`, signal)
}

export interface RuntimePrewarmOptions {
  /** 明确点击开始；触屏没有 hover，但此时核心已是本局必需资源。 */
  userInitiated?: boolean
  /** 点击启动时等待核心预热结束，以准确记录同一开局的预热阶段。 */
  waitForCoreWarm?: boolean
  /** 桌面悬停意图离开时撤销投机预热；点击开局后不再中止。 */
  signal?: AbortSignal
  onEjsCoreWarmEvent?: (event: EjsCoreWarmEvent, coreKey: string) => void
}

export interface EjsExplicitStartPlan {
  platform: PlatformId
  runtime?: RuntimeId | null
  platformRuntime?: RuntimeId | null
  core?: string | null
  platformCore?: string | null
  arcadeRomData?: string
  hasWebAssembly: boolean
  modernSyntax: boolean
  hasWebgl: boolean
}

const FBNEO_CORES = new Set(['fbneo', 'fbneo-lowmem', 'fbneo-wofcn', 'fbneo-csilver'])
let modernRuntimeSyntax: boolean | undefined

/** 与玩家运行时相同的能力门槛；SyntaxError 才表示旧语法，CSP 的 EvalError 不误判。 */
function supportsModernRuntimeSyntax(): boolean {
  if (modernRuntimeSyntax !== undefined) return modernRuntimeSyntax
  try {
    new Function('class A{x=1};var o={a:{b:1}};return o.a?.b??new A().x')
    modernRuntimeSyntax = true
  } catch (error) {
    modernRuntimeSyntax = !(error instanceof SyntaxError)
  }
  return modernRuntimeSyntax
}

/** 只在明确点击后探测一次 WebGL，并立即释放上下文。 */
function canCreatePrewarmWebgl(): boolean {
  try {
    const canvas = document.createElement('canvas')
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl')
    if (!gl) return false
    gl.getExtension('WEBGL_lose_context')?.loseContext()
    return true
  } catch {
    return false
  }
}

/** 只为点击后确定会用到的核心预热；不猜 NES mapper、NDS 性能核或 PSX 内存 / 光盘变体。 */
export function ejsCoreForExplicitStart(plan: EjsExplicitStartPlan): string | undefined {
  const { platform, runtime, platformRuntime, hasWebAssembly, modernSyntax, hasWebgl } = plan
  if ((runtime ?? platformRuntime) !== 'emulatorjs' || !plan.platformCore || !hasWebAssembly || !modernSyntax) return undefined
  if (platform === 'nes' || platform === 'nds' || platform === 'psx') return undefined
  if (!hasWebgl && platform !== 'arcade' && platform !== 'gba') return undefined

  const requested = plan.core || plan.platformCore
  const selected = emulatorJsCoreFileFor(requested)
  if (platform === 'arcade') {
    // RomData 若指向非 FBNeo 核心，轻量壳不猜它是游戏级还是 ROM 专属，交给播放器确认后再预热。
    if (plan.arcadeRomData?.trim() && !FBNEO_CORES.has(selected)) return undefined
    if (!hasWebgl && !FBNEO_CORES.has(selected)) return undefined
  }
  if (platform === 'gba' && !hasWebgl && selected !== 'mgba') return undefined
  return selected
}

/** 点击发生在懒加载播放器之前时，先把本局可确定的 EJS 核心放入 HTTP 缓存。 */
export function prewarmEjsCoreAfterExplicitStart(
  plan: Omit<EjsExplicitStartPlan, 'hasWebAssembly' | 'modernSyntax' | 'hasWebgl'>,
  onCoreWarmEvent?: (event: EjsCoreWarmEvent, coreKey: string) => void,
  signal?: AbortSignal,
): void | Promise<void> {
  if (signal?.aborted) return
  if (!webAssemblyAvailable()) {
    const selected = emulatorJsCoreFileFor(plan.core || plan.platformCore || '')
    if ((plan.runtime ?? plan.platformRuntime) !== 'emulatorjs' || !supportsModernRuntimeSyntax() ||
        !canUseFbneoJs(plan.platform, selected)) return
    return prewarmRuntime('emulatorjs', selected, true, {
      userInitiated: true, waitForCoreWarm: true, onEjsCoreWarmEvent: onCoreWarmEvent, signal,
    })
  }
  const basePlan = { ...plan, hasWebAssembly: true, modernSyntax: true, hasWebgl: true }
  if (!ejsCoreForExplicitStart(basePlan)) return
  const selectedCore = ejsCoreForExplicitStart({
    ...plan,
    hasWebAssembly: typeof WebAssembly === 'object' && WebAssembly !== null && typeof WebAssembly.instantiate === 'function',
    modernSyntax: supportsModernRuntimeSyntax(),
    hasWebgl: canCreatePrewarmWebgl(),
  })
  if (!selectedCore) return
  return prewarmRuntime('emulatorjs', selectedCore, true, {
    userInitiated: true,
    waitForCoreWarm: true,
    onEjsCoreWarmEvent: onCoreWarmEvent,
    signal,
  })
}

function pspCorePreloadAllowed(): boolean {
  const connection = (navigator as Navigator & { connection?: NetworkHint }).connection
  const phone = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  return allowsPspCorePreload(connection, phone)
}

/** 字体 / VFPU 表等后台包不在这里取：多数游戏用不上，开机后由桥自己安排。 */
function warmPspCore(signal?: AbortSignal) {
  warmHttpCache(ppssppAsset('PPSSPPSDL.js'), signal)
  warmHttpCache(ppssppAsset('PPSSPPSDL.wasm'), signal)
  warmHttpCache(ppssppAsset('PPSSPPSDL.data'), signal)
  warmHttpCache(`${PPSSPP_CORE_ASSET_PATH}audio-worklet.js`, signal)
  // 读盘代理在独立 Worker 上；先取这几 KB，避免核心就绪后再串行等一次脚本往返。
  warmHttpCache(`${PPSSPP_RUNTIME_PATH}range-prefetch-worker.js`, signal)
}

/** PSP 详情页加载完、空闲下来后先取核心；首次开局最长的一段就是它。离开页面时中止。 */
export function prewarmPspCoreOnIdle(signal: AbortSignal) {
  if (!pspCorePreloadAllowed()) return
  warmHttpCache(ppssppFrameUrl(), signal)
  warmHttpCache(`${PPSSPP_RUNTIME_PATH}host.js`, signal)
  warmPspCore(signal)
}

export function prewarmRuntime(
  runtime: RuntimeId | undefined,
  core?: string | null,
  aggressive = false,
  options: RuntimePrewarmOptions = {},
): void | Promise<void> {
  if (runtime === 'j2me') {
    prewarmJ2me(aggressive, options.signal)
    return
  }
  if (runtime === 'ruffle') {
    warmHttpCache(`${ruffleBase()}ruffle.js`, options.signal)
    // 只有真实指针悬停才预拉大核心；focus 在触屏上与点击同时发生，抢拉会有重复下载风险。
    if (aggressive && hasHoverIntent()) void prewarmRuffleCore(options.signal)
    return
  }
  if (runtime === 'awayfl') {
    // 宿主页只会在真正走 AwayFL 时加载；悬停时并行预热 JS 引擎和 AVM 字体 / 内置类资源。
    if (aggressive) {
      for (const file of ['host.html', 'host.js']) warmHttpCache(`${AWAYFL_HOST_PATH}${file}`, options.signal)
      for (const file of [
        'runtime.js',
        'assets/fonts.swf',
        'assets/builtins/avmplus.abc',
        'assets/builtins/builtin.abc',
        'assets/builtins/playerglobal.abcs',
        'assets/builtins/playerglobal.json',
      ]) warmHttpCache(`${AWAYFL_PATH}${file}`, options.signal)
    }
    return
  }
  if (runtime === 'ppsspp') {
    // 入口与桥很小，键盘 focus（包括触屏点击同一刻）也可以安全预热。JS/WASM/开机资源包（约 7.2MB）
    // 只在桌面真实悬停且不是省流/2G 时拉：这段提前量能把 PSP 冷启动下载移出点击关键路径，
    // 又不会让只是滚过手机详情页的访客付出大核心流量。
    warmHttpCache(ppssppFrameUrl(), options.signal)
    warmHttpCache(`${PPSSPP_RUNTIME_PATH}host.js`, options.signal)
    if (aggressive && hasHoverIntent() && pspCorePreloadAllowed()) warmPspCore(options.signal)
    return
  }
  if (runtime === 'eka2l1') {
    // 和 PSP 同一套策略：播放页与胶水很小，可以随时预热；11MB wasm + 5MB data 只在桌面真实悬停、
    // 且不是省流 / 2G 时拉。运行目录按内容哈希命名、长期缓存，预热的就是点击后真正要用的那份。
    if (!EKA2L1_RUNTIME_DIR) return
    warmHttpCache(`${EKA2L1_RUNTIME_DIR}play.html`, options.signal)
    warmHttpCache(`${EKA2L1_RUNTIME_DIR}js/boot.js`, options.signal)
    warmHttpCache(`${EKA2L1_RUNTIME_DIR}js/8bitgo-player.js`, options.signal)
    if (aggressive && hasHoverIntent() && allowsLargePlayerPreload()) {
      warmHttpCache(`${EKA2L1_RUNTIME_DIR}eka2l1.js`, options.signal)
      // boot.js 的 locateFile 给 wasm / data 带 ?v=<上游 build_id>，这里必须一字不差
      warmHttpCache(`${EKA2L1_RUNTIME_DIR}eka2l1.wasm?v=${EKA2L1_UPSTREAM_BUILD_ID}`, options.signal)
      warmHttpCache(`${EKA2L1_RUNTIME_DIR}eka2l1.data?v=${EKA2L1_UPSTREAM_BUILD_ID}`, options.signal)
    }
    return
  }
  if (runtime === 'jsdos') {
    prewarmJsdos(core, aggressive, options.signal)
    return
  }
  if (runtime !== 'emulatorjs') return
  watchEjsEdge()
  warmHttpCache(ejsRuntimeAsset('loader.js'), options.signal)
  if (!webAssemblyAvailable()) {
    const selected = core ? emulatorJsCoreFileFor(core) : undefined
    if (selected && canUseFbneoJs('arcade', selected) && allowsLargePlayerPreload() &&
        (options.userInitiated || (aggressive && hasHoverIntent()))) {
      const url = ejsCoreAsset(`cores/${FBNEO_JS_ASSET}`)
      return warmEmulatorJsStart({ always: [], large: [url] }, {
        coreDataUrl: url, coreKey: FBNEO_JS_ASSET, onCoreWarmEvent: options.onEjsCoreWarmEvent,
        waitForCoreWarm: options.waitForCoreWarm, signal: options.signal,
      }).then(() => {}, () => {})
    }
    return
  }
  /*
    EJS_core 可以写平台别名，但公开目录只存在实际核心名；gb 必须预热 gambatte，不能请求 gb-wasm.data。

    核心可以大到几十 MB（mame-current 约 35MB）。触屏 focus 与点击同刻，单纯 focus 不预拉；
    真正点击后，用户已确认要玩，才在 ROM 开始下载时并行预热。正式请求复用同 URL 的在途
    `warmHttpCache`，避免产生第二份核心下载。Save-Data / 2G / 慢网仍跳过提前预热。
  */
  if (core && ((aggressive && hasHoverIntent()) || options.userInitiated) && allowsLargePlayerPreload()) {
    // 与播放器 EJS_paths 使用完全相同的版本化 URL，避免预热旧核心、正式启动又下载新核心。
    // 文件名必须是引擎真会选的那个变体（多数核心是 legacy 版），见 emulatorJsCoreDataFile。
    const file = emulatorJsCoreFileFor(core)
    const url = ejsCoreAsset(`cores/${file === PSX_CHD_CORE ? PSX_CHD_ARCHIVE : encodeURIComponent(emulatorJsCoreDataFile(file))}`)
    /*
      预热现在会把响应体真正读完（httpWarm.ts），不再是「只拉 1~2MB 就停」的假预热；
      回访玩家的核心早就在引擎 IndexedDB 里，意图点重复预热 37MB 是纯浪费 —— 先查库。
    */
    const coreDataUrl = url
    return warmEmulatorJsStart({ always: [], large: [coreDataUrl] }, {
      coreDataUrl,
      coreKey: emulatorJsCoreDataFile(file),
      onCoreWarmEvent: options.onEjsCoreWarmEvent,
      waitForCoreWarm: options.waitForCoreWarm,
      signal: options.signal,
    }).then(() => {}, () => {})
  }
}

/**
 * 街机 CHD 只在真实桌面悬停时预读：触屏的 focus 与点击是同一刻，额外 Range 请求会和
 * 正式下载抢带宽；省流量 / 2G 也不为一次犹豫预取 8~16 MiB。媒体实际由完整下载挂进
 * MAME，所以这里仅填持久化热区，失败不会改变点击后的启动路径。
 */
export function prewarmMameChdMediaOnHover(disks: readonly MameArcadeDiskSource[], signal?: AbortSignal): void {
  if (signal?.aborted) return
  if (!disks.length || !hasHoverIntent() || !allowsLargePlayerPreload()) return
  prewarmMameChdMedia(disks, signal)
}
