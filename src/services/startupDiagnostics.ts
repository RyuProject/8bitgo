/**
 * 启动诊断包：只在一局**失败 / 超时 / 慢启动**时随启动漏斗事件上报，给后台「错误诊断」页用。
 *
 * 为什么要它：启动漏斗（startupFunnel.ts）每局只留一句 160 字的错误摘要。2026-11-11 萨尔瓦多
 * Safari 卡在「下载游戏核心」那次，浏览器是翻 nginx 日志对出来的、卡在哪一步是从「没有百分比」
 * 推断的。诊断包把当时的环境、这一局的阶段时间线、引擎最后几十行日志和慢 / 失败的网络请求
 * 一起带上，后台可以按错误归类、一键复制给 AI 排查。
 *
 * 边界（隐私政策第 4 节写明，`npm run test:legal` 对账）：
 *   - 只在出问题的那一局发；正常开局什么都不多发。
 *   - 不发 IP、完整 User-Agent、账号、ROM 地址：浏览器 / 系统由服务端从请求头归成「Safari 26 / macOS」
 *     这一级再存；网络请求只留「主机 + 文件名」，ROM 文件名换成 [ROM]；日志里的网址、令牌、IP 先在
 *     这里脱敏一遍，服务端入库前再洗一遍。
 *   - 总大小封顶 24KB（keepalive 请求体全局只有 64KB）。
 *
 * 采集本身绝不能影响游戏：所有钩子都 try/catch，原生 console 照常调用。
 */

import { browserBitness } from '@/emulator/browserBitness'
import { activeHotfixIds } from './hotfixFlags'

const LOG_LIMIT = 80
const LOG_LINE_MAX = 300
const BUNDLE_LOG_MAX = 60
const RESOURCE_MAX = 30
const BUNDLE_BYTES_MAX = 24_000
const RESOURCE_BUFFER_INITIAL = 1_000
const RESOURCE_BUFFER_MAX = 10_000

export interface DiagnosticLogLine {
  /** 距本局点击开始的毫秒数（打包时换算） */
  t: number
  /** 来源：page（外层页面）/ ejs（EmulatorJS iframe）/ stage（加载阶段文字）等 */
  s: string
  l: 'error' | 'warn' | 'log' | 'info'
  m: string
}

export interface DiagnosticResource {
  /** 主机 + 文件名，不带查询串；ROM 换成 [ROM] */
  n: string
  /** initiatorType：fetch / xmlhttprequest / script … */
  i: string
  /** 距本局点击开始的毫秒数 */
  at: number
  /** 耗时 ms */
  d: number
  /** 传输字节（0 = 命中浏览器缓存或跨域不可见） */
  tx: number
  /** 解码后字节 */
  sz: number
  /** HTTP 状态（浏览器不给时为 0） */
  st: number
  /** 协议：h2 / h3 / http/1.1 */
  p: string
  /** 同源 ROM Worker 返回到响应头所用毫秒；流式正文不计入 */
  workerMs?: number
  /** ROM Worker 的边缘缓存结论；只保留实际经网络返回的 HIT / MISS */
  edgeCache?: 'HIT' | 'MISS'
}

/** 页面崩溃自动刷新之后的结论（services/pageRecovery.ts）；只有兜底页的报告才有 */
export interface StartupRecovery {
  outcome: 'recovered' | 'unconfirmed' | 'failed_again'
  via: 'reload' | 'origin'
  afterMs: number
  previous?: string
}

export interface StartupDiagnostics {
  v: 1
  /** 入口脚本的内容哈希名，等于「哪一次部署」 */
  build: string
  /** 完整的失败原因（漏斗 detail 只留 160 字） */
  reason: string
  env: {
    mem: number | null
    cores: number | null
    net: { type: string; downlink: number | null; rtt: number | null; saveData: boolean } | null
    screen: string
    touch: number
    lang: string
    coi: boolean
    sab: boolean
    /** 浏览器位数（'32' / '64'），判不出时 null —— 32 位浏览器开大核心会分配不出 WASM 内存 */
    bits: '32' | '64' | null
    online: boolean
    /** 这一局里页面处于后台的累计毫秒数 */
    hiddenMs: number
    visible: boolean
    /**
     * 浏览器自己暴露的自动化特征（2026-11-19：同一个 90 核、页面在后台、3G 的 Linux Chrome 150 反复出现在
     * 「页面懒加载模块导入失败」里）：webdriver = navigator.webdriver 为 true（Selenium / Puppeteer / Playwright 默认）；
     * no-outer = 窗口外框 0×0（旧版无头浏览器）；no-languages = 语言列表为空。只是几个开关，不含任何标识符。
     */
    auto?: string[]
  }
  /** 页面崩溃自动刷新后的结论；见 services/pageRecovery.ts */
  recovery?: StartupRecovery
  attempt: {
    /** 本次访问里的第几次开局（1 起） */
    index: number
    sinceStartMs: number
  }
  /** 这一局生效着的 AI 临时修补 id（services/hotfixFlags.ts）；服务端据此统计效果、自动撤销 */
  hotfixes?: string[]
  timeline: Array<{ t: number; e: string }>
  logs: DiagnosticLogLine[]
  resources: DiagnosticResource[]
}

interface RawLog { at: number; s: string; l: DiagnosticLogLine['l']; m: string }
interface RawResource extends Omit<DiagnosticResource, 'at'> { atEpoch: number }

interface AttemptState {
  startedAt: number
  index: number
  timeline: Array<{ at: number; e: string }>
}

const logs: RawLog[] = []
const attempts = new Map<string, AttemptState>()
const visitStarts = new Map<string, number>()
const frameSources = new Set<Performance>()
const frameWatchCounts = new Map<Performance, number>()
const resourceBufferLimits = new WeakMap<Performance, number>()
const frameSnapshots: RawResource[] = []
const observedResources: RawResource[] = []
const frameObservers = new Map<Performance, {
  observer: PerformanceObserver
  rows: RawResource[]
  onBufferFull: EventListener
}>()
let resourceObserver: PerformanceObserver | null = null
const snapshotProviders = new Set<() => string | null | undefined>()
let hiddenSince: number | null = null
const hiddenSpans: Array<[number, number]> = []
let installed = false
let installationCleanups: Array<() => void> = []

function expandResourceTimingBuffer(perf: Performance): number {
  const current = resourceBufferLimits.get(perf) ?? RESOURCE_BUFFER_INITIAL
  const next = Math.min(RESOURCE_BUFFER_MAX, current * 2)
  if (next > current) {
    try {
      if (typeof perf.setResourceTimingBufferSize !== 'function') return current
      perf.setResourceTimingBufferSize(next)
      resourceBufferLimits.set(perf, next)
    } catch { /* 某些浏览器不允许运行时扩容；保留原请求列表 */ }
  }
  return resourceBufferLimits.get(perf) ?? current
}

/* ---------- 脱敏 ---------- */

const IPV4_RE = /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![\d.])/g
// 完整 8 段，或带 :: 的压缩写法；不会误伤 18:15:39 这种时间
const IPV6_RE = /(?<![\w:])(?:(?:[\da-f]{1,4}:){7}[\da-f]{1,4}|(?:[\da-f]{1,4}:){1,6}:(?:[\da-f]{1,4}(?::[\da-f]{1,4}){0,5})?|::[\da-f]{1,4}(?::[\da-f]{1,4}){0,6})(?![\w:])/gi

/** 网址只留「主机 + 最后一段」；ROM 目录下的文件名换成 [ROM].扩展名 */
export function shortenUrl(raw: string): string {
  try {
    const url = new URL(raw, typeof location !== 'undefined' ? location.href : 'https://8bitgo.com/')
    if (url.protocol === 'blob:') return 'blob:[本地文件]'
    if (url.protocol === 'data:') return 'data:[内联]'
    if (url.protocol === 'file:') return 'file:[本地文件]'
    const segments = url.pathname.split('/').filter(Boolean)
    let last = decodeURIComponent(segments.at(-1) ?? '')
    if (segments.includes('roms') || segments.includes('_route-probe')) {
      const ext = last.includes('.') ? last.slice(last.indexOf('.')) : ''
      last = `[ROM]${ext.slice(0, 16)}`
    }
    const dir = segments.length > 1 ? `${segments[0]}/…/` : ''
    return `${url.host}/${dir}${last}`.slice(0, 120)
  } catch {
    return '[URL]'
  }
}

export function scrubDiagnosticText(value: unknown, max = LOG_LINE_MAX): string {
  return String(value ?? '')
    // PPSSPP 输出带终端颜色码（ESC[91m），只留文字
    // oxlint-disable-next-line no-control-regex -- 就是要匹配 ESC
    .replace(/\u001b?\[\d{1,3}(?:;\d{1,3})*m/g, '')
    // oxlint-disable-next-line no-control-regex -- 就是要把控制字符换成空格
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ')
    .replace(/\b(?:blob|data|file):[^\s"'<>)\]]+/gi, (url) => shortenUrl(url))
    .replace(/(?:https?|wss?):\/\/[^\s"'<>)\]]+/gi, (url) => shortenUrl(url))
    .replace(/\b(bearer)\s+[^\s,;]+/gi, '$1 [已隐藏]')
    .replace(/\b(authorization|cookie|access[_-]?token|refresh[_-]?token|api[_-]?key|password|secret|token|key)\b(\s*[:=]\s*)[^\s,;&]+/gi, '$1$2[已隐藏]')
    .replace(/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}\b/g, '[令牌]')
    // Safari / Firefox 栈帧可能写成 `function@host/path/file.js:12:34`；不吞掉后面的路径和行号。
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+(?![\w-]|\.[\w-]|[/:]\S)/g, '[邮箱]')
    .replace(IPV4_RE, '[IP]')
    .replace(IPV6_RE, '[IP]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
}

/* ---------- 采集 ---------- */

const formatArg = (value: unknown): string => {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    const v = value as { name?: unknown; message?: unknown; stack?: unknown }
    if (typeof v.message === 'string') {
      const stack = typeof v.stack === 'string' ? ` | ${v.stack.split('\n').slice(1, 4).map((s) => s.trim()).join(' ')}` : ''
      return `${typeof v.name === 'string' ? v.name : 'Error'}: ${v.message}${stack}`
    }
    try {
      return JSON.stringify(value)
    } catch {
      return String(value)
    }
  }
  return String(value)
}

/** 记一行诊断日志。适配器（iframe 里的引擎日志、加载阶段文字）也走这里。 */
export function diagLog(source: string, level: DiagnosticLogLine['l'], ...args: unknown[]): void {
  try {
    const m = scrubDiagnosticText(args.map(formatArg).join(' '))
    if (!m) return
    const last = logs.at(-1)
    // 引擎有时一秒打几十行同样的东西（音频欠载之类），连着重复的只留一条
    if (last && last.m === m && last.s === source) return
    logs.push({ at: Date.now(), s: source.slice(0, 16), l: level, m })
    if (logs.length > LOG_LIMIT) logs.shift()
  } catch {
    /* 记日志本身不能把游戏搞挂 */
  }
}

function install(): void {
  if (installed || typeof window === 'undefined') return
  installed = true
  try {
    performance.setResourceTimingBufferSize?.(RESOURCE_BUFFER_INITIAL)
    resourceBufferLimits.set(performance, RESOURCE_BUFFER_INITIAL)
  } catch { /* 老浏览器没有 */ }
  try {
    if (typeof PerformanceObserver === 'function') {
      resourceObserver = new PerformanceObserver((list) => {
        const rows = (list.getEntries() as PerformanceResourceTiming[]).map((entry) => resourceRow(performance, entry))
        retainInterestingResources(observedResources, rows, 500)
      })
      const observer = resourceObserver
      installationCleanups.push(() => observer.disconnect())
      try { resourceObserver.observe({ type: 'resource', buffered: true }) }
      catch { resourceObserver.observe({ entryTypes: ['resource'] }) }
    }
  } catch {
    resourceObserver?.disconnect()
    resourceObserver = null
  }
  const onResourceBufferFull = () => {
    // 页面自修复会读取完整的 Resource Timing 列表；扩容而不清空，避免丢掉它需要核对的旧 chunk。
    retainInterestingResources(observedResources, readResources(performance), 500)
    const next = expandResourceTimingBuffer(performance)
    diagLog('page', 'warn', next > RESOURCE_BUFFER_INITIAL
      ? `Resource Timing 缓冲区已扩至 ${next} 条，保留原始请求继续采样`
      : `Resource Timing 缓冲区已达 ${next} 条；浏览器未能扩容，已保留候选请求`)
  }
  try { performance.addEventListener?.('resourcetimingbufferfull', onResourceBufferFull) } catch { /* 少数旧浏览器不支持事件 */ }
  installationCleanups.push(() => performance.removeEventListener?.('resourcetimingbufferfull', onResourceBufferFull))
  for (const level of ['error', 'warn'] as const) {
    const native = console[level]
    if (typeof native !== 'function') continue
    const wrapped = (...args: unknown[]) => {
      diagLog('page', level, ...args)
      native.apply(console, args as [])
    }
    console[level] = wrapped
    installationCleanups.push(() => {
      if (console[level] === wrapped) console[level] = native
    })
  }
  const onWindowError = (event: Event) => {
    // 资源加载错误不会冒泡成普通 ErrorEvent；尤其是入口脚本 404 / 被拦截时，只有 target 能说明是哪份资源没进来。
    const target = event.target as (EventTarget & { tagName?: string; src?: string; href?: string }) | null
    const tag = String(target?.tagName ?? '').toLowerCase()
    if (target && target !== window && ['script', 'link', 'iframe', 'video', 'audio', 'source'].includes(tag)) {
      const url = target.src || target.href || ''
      diagLog('resource', 'error', `${tag} 加载失败`, url)
      return
    }
    const error = event as ErrorEvent
    diagLog('page', 'error', error.message || 'script error', error.error ?? '', error.filename ? `@${shortenUrl(error.filename)}:${error.lineno}` : '')
  }
  window.addEventListener('error', onWindowError, true)
  installationCleanups.push(() => window.removeEventListener?.('error', onWindowError, true))
  const onUnhandledRejection = (event: PromiseRejectionEvent) => diagLog('page', 'error', 'unhandledrejection', event.reason)
  window.addEventListener('unhandledrejection', onUnhandledRejection)
  installationCleanups.push(() => window.removeEventListener?.('unhandledrejection', onUnhandledRejection))
  if (document.visibilityState === 'hidden') hiddenSince = Date.now()
  const onVisibilityChange = () => {
    const now = Date.now()
    if (document.visibilityState === 'hidden') {
      hiddenSince = now
    } else if (hiddenSince != null) {
      hiddenSpans.push([hiddenSince, now])
      if (hiddenSpans.length > 50) hiddenSpans.shift()
      hiddenSince = null
    }
    diagLog('page', 'info', `visibility=${document.visibilityState}`)
  }
  document.addEventListener('visibilitychange', onVisibilityChange)
  installationCleanups.push(() => document.removeEventListener?.('visibilitychange', onVisibilityChange))
}

function resourceRow(perf: Performance, entry: PerformanceResourceTiming): RawResource {
  const transferSize = Math.round(entry.transferSize || 0)
  const workerMs = transferSize > 0
    ? entry.serverTiming?.find((metric) => metric.name === 'worker' && Number.isFinite(metric.duration))?.duration
    : undefined
  const edgeCache = transferSize > 0
    ? entry.serverTiming?.find((metric) => metric.name === 'edge')?.description
    : undefined
  return {
    // Resource Timing 不走日志格式化器；显式脱敏，避免 IP / 邮箱随诊断请求先发到服务端。
    n: scrubDiagnosticText(shortenUrl(entry.name), 120),
    i: String(entry.initiatorType || '').slice(0, 16),
    atEpoch: perf.timeOrigin + entry.startTime,
    d: Math.round(entry.duration),
    tx: transferSize,
    sz: Math.round(entry.decodedBodySize || 0),
    st: Math.round((entry as PerformanceResourceTiming & { responseStatus?: number }).responseStatus || 0),
    p: String(entry.nextHopProtocol || '').slice(0, 12),
    ...(workerMs !== undefined && workerMs >= 0 ? { workerMs: Math.round(workerMs * 10) / 10 } : {}),
    ...(edgeCache === 'HIT' || edgeCache === 'MISS' ? { edgeCache } : {}),
  }
}

function interestingResource(row: RawResource): boolean {
  return row.st >= 400 || row.d >= 800 || row.sz >= 512 * 1024 || (row.tx === 0 && row.sz === 0 && row.d >= 200)
}

function retainInterestingResources(target: RawResource[], rows: RawResource[], limit: number): void {
  target.push(...rows.filter(interestingResource))
  if (target.length > limit) target.splice(0, target.length - limit)
}

function readResources(perf: Performance): RawResource[] {
  try {
    return (perf.getEntriesByType('resource') as PerformanceResourceTiming[]).map((entry) => resourceRow(perf, entry))
  } catch {
    return []
  }
}

/**
 * 运行时 iframe 的网络请求在它自己的 performance 里（EmulatorJS 的核心就是在 iframe 里下的），
 * 外层页面看不到。适配器在 iframe 就绪后登记；返回的函数在销毁时调用：先把当时的记录拍下来，
 * 因为 iframe 被移除后就读不到了。
 */
export function watchFramePerformance(
  win: Window | null | undefined,
): () => void {
  let perf: Performance | null = null
  try {
    perf = win?.performance ?? null
  } catch {
    perf = null
  }
  if (!perf) return () => {}
  const references = frameWatchCounts.get(perf) ?? 0
  frameWatchCounts.set(perf, references + 1)
  let released = false
  const stopWatching = () => {
    if (released) return
    released = true
    releaseFramePerformance(perf!)
  }
  if (references > 0) {
    return stopWatching
  }
  frameSources.add(perf)
  try {
    try { perf.setResourceTimingBufferSize?.(RESOURCE_BUFFER_INITIAL) }
    catch { /* 观察器仍可工作，使用浏览器原有容量 */ }
    resourceBufferLimits.set(perf, RESOURCE_BUFFER_INITIAL)
    const Observer = (win as (Window & { PerformanceObserver?: typeof PerformanceObserver }) | null | undefined)?.PerformanceObserver
    if (Observer) {
      const rows: RawResource[] = []
      const observer = new Observer((list) => {
        const entries = list.getEntries() as PerformanceResourceTiming[]
        try {
          const frame = win as (Window & { __8bitgoResourceCount?: number }) | null | undefined
          frame!.__8bitgoResourceCount = Math.max(0, Number(frame!.__8bitgoResourceCount) || 0) + entries.length
        } catch { /* 只读 iframe 仍可从其 Resource Timing 缓冲区取样 */ }
        retainInterestingResources(rows, entries.map((entry) => resourceRow(perf!, entry)), 500)
      })
      let onBufferFull: EventListener | null = null
      try {
        try { observer.observe({ type: 'resource', buffered: true }) }
        catch { observer.observe({ entryTypes: ['resource'] }) }
        onBufferFull = () => {
          retainInterestingResources(rows, readResources(perf!), 500)
          expandResourceTimingBuffer(perf!)
        }
        frameObservers.set(perf, { observer, rows, onBufferFull })
        perf.addEventListener?.('resourcetimingbufferfull', onBufferFull)
      } catch {
        try { observer.disconnect() } catch { /* 观察器已损坏时仍继续清理登记 */ }
        try {
          if (onBufferFull) perf.removeEventListener?.('resourcetimingbufferfull', onBufferFull)
        } catch { /* 老浏览器的 Performance 事件实现可能不完整 */ }
        frameObservers.delete(perf)
      }
    }
  } catch { /* 旧浏览器继续依赖 iframe 当前的 Resource Timing 缓冲区 */ }
  return stopWatching
}

function releaseFramePerformance(perf: Performance): void {
  const references = frameWatchCounts.get(perf) ?? 0
  if (references > 1) {
    frameWatchCounts.set(perf, references - 1)
    return
  }
  frameWatchCounts.delete(perf)
  if (!frameSources.delete(perf)) return
  const observed = frameObservers.get(perf)
  try { observed?.observer.disconnect() } catch { /* 清理钩子不能中断播放器销毁 */ }
  try {
    if (observed) perf.removeEventListener?.('resourcetimingbufferfull', observed.onBufferFull)
  } catch { /* 老浏览器的 Performance 事件实现可能不完整 */ }
  frameObservers.delete(perf)
  if (observed) frameSnapshots.push(...observed.rows)
  frameSnapshots.push(...readResources(perf))
  if (frameSnapshots.length > 400) frameSnapshots.splice(0, frameSnapshots.length - 400)
}

/**
 * 登记一个「打包那一刻的现场」：运行时自己知道、但不会主动打日志的状态（PSP 的读盘字节数、
 * 预读命中率、最近一次帧率采样……）。打包时调用，结果作为一行 snapshot 日志放在最后。
 * 返回注销函数；运行时销毁时调用。
 */
export function registerDiagnosticSnapshot(provider: () => string | null | undefined): () => void {
  snapshotProviders.add(provider)
  return () => {
    snapshotProviders.delete(provider)
  }
}

function snapshotLines(sinceStart: number): DiagnosticLogLine[] {
  const out: DiagnosticLogLine[] = []
  for (const provider of snapshotProviders) {
    try {
      const m = scrubDiagnosticText(provider() ?? '', LOG_LINE_MAX)
      if (m) out.push({ t: sinceStart, s: 'snapshot', l: 'info', m })
    } catch {
      /* 现场取不到就算了 */
    }
  }
  return out
}

/** 启动漏斗每个事件都过一遍这里：记这一局的时间线，点击开始时起算 */
export function noteStartupEvent(
  visitId: string,
  attemptId: string | undefined,
  event: string,
  elapsedMs?: number,
): void {
  if (typeof window === 'undefined') return
  // 详情页曝光就装好钩子：点击开始前几秒的页面报错也可能就是原因
  install()
  if (!attemptId) return
  const now = Date.now()
  // 阶段事件会合并 15 秒再发。诊断包用发送时间盖章会把 ROM / 核心都记成同一时刻，
  // 误导排查；优先用发出事件时已经记录的 elapsedMs，还原点击开始时刻与真实阶段顺序。
  const reportedElapsed = Number(elapsedMs)
  const validElapsed = Number.isFinite(reportedElapsed) && reportedElapsed >= 0
    ? Math.min(Math.floor(reportedElapsed), 24 * 60 * 60_000)
    : null
  let state = attempts.get(attemptId)
  if (!state) {
    const index = (visitStarts.get(visitId) ?? 0) + 1
    visitStarts.set(visitId, index)
    state = { startedAt: validElapsed === null ? now : now - validElapsed, index, timeline: [] }
    attempts.set(attemptId, state)
    if (attempts.size > 20) attempts.delete(attempts.keys().next().value as string)
  }
  if (state.timeline.length < 40) {
    state.timeline.push({ at: validElapsed === null ? now : state.startedAt + validElapsed, e: event.slice(0, 24) })
  }
}

function hiddenMsSince(start: number, now: number): number {
  let total = 0
  for (const [from, to] of hiddenSpans) total += Math.max(0, Math.min(to, now) - Math.max(from, start))
  if (hiddenSince != null) total += Math.max(0, now - Math.max(hiddenSince, start))
  return total
}

function buildId(): string {
  try {
    const script = document.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/"]')
    return (script?.src.split('/').pop() ?? '').split('?')[0].slice(0, 40)
  } catch {
    return ''
  }
}

function automationHints(): string[] {
  const hints: string[] = []
  try {
    if ((navigator as Navigator & { webdriver?: boolean }).webdriver === true) hints.push('webdriver')
  } catch { /* 读不到就不算 */ }
  try {
    if (window.outerWidth === 0 && window.outerHeight === 0) hints.push('no-outer')
  } catch { /* 读不到就不算 */ }
  try {
    if (Array.isArray(navigator.languages) && navigator.languages.length === 0) hints.push('no-languages')
  } catch { /* 读不到就不算 */ }
  return hints
}

function environment(start: number, now: number): StartupDiagnostics['env'] {
  const nav = navigator as Navigator & {
    deviceMemory?: number
    connection?: { effectiveType?: string; downlink?: number; rtt?: number; saveData?: boolean }
  }
  const c = nav.connection
  return {
    mem: typeof nav.deviceMemory === 'number' ? nav.deviceMemory : null,
    cores: typeof nav.hardwareConcurrency === 'number' ? nav.hardwareConcurrency : null,
    net: c ? {
      type: String(c.effectiveType ?? '').slice(0, 8),
      downlink: typeof c.downlink === 'number' ? c.downlink : null,
      rtt: typeof c.rtt === 'number' ? c.rtt : null,
      saveData: Boolean(c.saveData),
    } : null,
    screen: `${screen.width}x${screen.height}@${Math.round((window.devicePixelRatio || 1) * 100) / 100}`,
    touch: nav.maxTouchPoints || 0,
    lang: String(nav.language || '').slice(0, 16),
    coi: Boolean(window.crossOriginIsolated),
    sab: typeof SharedArrayBuffer === 'function',
    bits: browserBitness(),
    online: nav.onLine !== false,
    hiddenMs: hiddenMsSince(start, now),
    visible: document.visibilityState !== 'hidden',
    auto: automationHints(),
  }
}

/**
 * 挑出这一局里值得看的请求：失败的、慢的、大的。命中缓存的小文件没信息量，挤掉它们给真问题留位置。
 */
function pickResources(start: number, from = start - 2000): DiagnosticResource[] {
  const all = [...readResources(performance), ...observedResources, ...frameSnapshots, ...[...frameSources].flatMap(readResources)]
  const seen = new Set<string>()
  const relevant = all.filter((r) => {
    if (r.atEpoch < from) return false
    if (/\/api\/(?:games\/[^/]+\/startup|rooms|live|netplay)/.test(r.n)) return false
    const key = `${r.n}@${Math.round(r.atEpoch)}`
    if (seen.has(key)) return false
    seen.add(key)
    return r.st >= 400 || r.d >= 800 || r.sz >= 512 * 1024 || (r.tx === 0 && r.sz === 0 && r.d >= 200)
  })
  // 失败请求即使很快也比大而慢的成功请求更能解释故障，先保留 HTTP 错误，再按耗时和体积挑选。
  relevant.sort((a, b) => Number(b.st >= 400) - Number(a.st >= 400) || b.d - a.d || b.sz - a.sz)
  return relevant.slice(0, RESOURCE_MAX)
    .sort((a, b) => a.atEpoch - b.atEpoch)
    .map(({ atEpoch, ...rest }) => ({ ...rest, at: Math.round(atEpoch - start) }))
}

/**
 * 打包。没有这一局的记录（比如页面刚刷新）时返回 null，漏斗事件照常上报。
 *
 * `resourcesSincePageStart`：页面崩溃（runtime 'page'）的「这一局」是上报那一刻才建的，按开局时间筛就一条请求都没有；
 * 它要看的是页面打开以来慢的 / 失败的 chunk（2026-11-16 诊断包 #761 的资源列表就是空的）。
 */
export function collectStartupDiagnostics(
  attemptId: string | undefined,
  reason = '',
  { resourcesSincePageStart = false }: { resourcesSincePageStart?: boolean } = {},
): StartupDiagnostics | null {
  if (typeof window === 'undefined' || !attemptId) return null
  const state = attempts.get(attemptId)
  if (!state) return null
  try {
    const now = Date.now()
    const start = state.startedAt
    const bundle: StartupDiagnostics = {
      v: 1,
      build: buildId(),
      reason: scrubDiagnosticText(reason, 600),
      env: environment(start, now),
      attempt: { index: state.index, sinceStartMs: now - start },
      hotfixes: activeHotfixIds().slice(0, 8),
      timeline: state.timeline
        .map(({ at, e }, order) => ({ t: at - start, e, order }))
        .sort((a, b) => a.t - b.t || a.order - b.order)
        .map(({ t, e }) => ({ t, e })),
      logs: logs.filter((line) => line.at >= start - 5000).slice(-(BUNDLE_LOG_MAX - Math.min(4, snapshotProviders.size)))
        .map(({ at, s, l, m }) => ({ t: at - start, s, l, m }))
        .concat(snapshotLines(now - start)),
      resources: pickResources(start, resourcesSincePageStart ? -Infinity : start - 2000),
    }
    // 超了就先砍最早的日志，再砍请求，保证一定发得出去
    while (JSON.stringify(bundle).length > BUNDLE_BYTES_MAX && (bundle.logs.length || bundle.resources.length)) {
      if (bundle.logs.length > 10 || !bundle.resources.length) bundle.logs.shift()
      else bundle.resources.pop()
    }
    return bundle
  } catch {
    return null
  }
}

/** 只给测试用 */
export function resetStartupDiagnosticsForTest(): void {
  logs.length = 0
  attempts.clear()
  visitStarts.clear()
  frameSources.clear()
  frameWatchCounts.clear()
  frameSnapshots.length = 0
  observedResources.length = 0
  for (const [perf, { observer, onBufferFull }] of frameObservers) {
    try { observer.disconnect() } catch { /* 测试清理继续 */ }
    try { perf.removeEventListener?.('resourcetimingbufferfull', onBufferFull) } catch { /* 测试清理继续 */ }
  }
  frameObservers.clear()
  for (const cleanup of installationCleanups.splice(0)) {
    try { cleanup() } catch { /* 测试清理不能掩盖实际断言 */ }
  }
  resourceObserver?.disconnect()
  resourceObserver = null
  installed = false
  snapshotProviders.clear()
  hiddenSpans.length = 0
  hiddenSince = null
}
