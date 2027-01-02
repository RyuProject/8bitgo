#!/usr/bin/env node
/**
 * 真实开局冒烟（2026-11-15 系统优化 #4）：用无头 Chrome 打开几款游戏的详情页，
 * 先关掉默认公开直播，再点「开始游戏」，等播放器确认可玩并收到一次方向键输入才算过。
 *
 *   node scripts/smoke-start.mjs                                   默认测 https://8bitgo.com
 *   node scripts/smoke-start.mjs --base http://127.0.0.1:8788      测本机 / 刚重启的生产进程
 *   SMOKE_GAMES=super-mario-bros,cadillacs-and-dinosaurs node scripts/smoke-start.mjs
 *   SMOKE_DISABLE_WASM=1 SMOKE_GAMES=pokemon-sapphire node scripts/smoke-start.mjs --base https://8bitgo.com
 *   SMOKE_WASM_OOM=2 SMOKE_GAMES=cadillacs-and-dinosaurs node scripts/smoke-start.mjs --base http://127.0.0.1:5173
 *
 * 为什么要有它：/api/health 200 只说明进程活着。2026-09 以来好几次事故都是「站点一切正常、
 * 游戏打不开」—— 引擎补丁没进 dist（§2.5）、核心回落坏地址（§2.4）、Rocket Loader 改写脚本（§2.37.1）。
 * 这些只有真把一局启动到可玩、并验证输入事件进入播放器才看得出来；只看到首帧仍可能是不可操作的黑屏 / 卡死状态。
 *
 * 判据取自播放器自己的启动漏斗：它在真正可玩时 POST /api/games/<slug>/startup {event:'game_playable'}，
 * 首帧只作为进度；失败 / 超时时发 failed / timeout。这里用 Chrome DevTools 协议的 Fetch 域**拦下**这些请求读出事件，
 * 再回一个假的 200 —— 冒烟不会进生产的启动漏斗、诊断包和游玩次数（/play 一并拦下）。
 *
 * 不引入任何依赖：Chrome 自带 DevTools 协议，Node 22 自带 WebSocket。找 Chrome 的顺序：
 * 环境变量 CHROME_PATH → 常见安装位置。找不到就退出码 2（redeploy 据此只记一行「跳过」）。
 *
 * 退出码：0 全部进入可玩态并收到按键；1 有游戏失败；2 环境不满足（没有 Chrome 等）。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { sanitizeStartupDetail } from '../server/src/startup-metrics.js'

const args = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}
const BASE = argOf('--base', process.env.SMOKE_BASE_URL || 'https://8bitgo.com').replace(/\/+$/, '')
// GBA 样例专门守 mGBA 的 HLE BIOS 路径；第三款游戏能拦住“ROM 可读、可选 BIOS 外链却阻断开局”这类回归。
export const DEFAULT_SMOKE_GAMES = 'super-mario-bros,cadillacs-and-dinosaurs,pokemon-sapphire'
// NES（jsnes / EmulatorJS）、CPS1（FBNeo + 8BG 解包）和 GBA（mGBA）各覆盖一条不同启动链。
const GAMES = argOf('--games', process.env.SMOKE_GAMES || DEFAULT_SMOKE_GAMES)
  .split(',').map((s) => s.trim()).filter(Boolean)
const TIMEOUT_MS = Number(argOf('--timeout', process.env.SMOKE_TIMEOUT_MS || 150_000))
const TIMEOUT_OVERRIDE_MS = args.includes('--timeout') || process.env.SMOKE_TIMEOUT_MS ? TIMEOUT_MS : null
const DISABLE_WEBGL = process.env.SMOKE_DISABLE_WEBGL === '1'
const DISABLE_WASM = process.env.SMOKE_DISABLE_WASM === '1'
/** 让大核心的前 N 次实例化报内存不足（验证 wasmInstantiateRetry 与换核心），只在本地排查时用 */
const WASM_OOM = Math.max(0, Number(process.env.SMOKE_WASM_OOM) || 0)
const NETWORK_PROFILE_NAME = argOf('--network', process.env.SMOKE_NETWORK_PROFILE || '').trim()
/**
 * 复现现场中的手机弱网：Chromium 用字节 / 秒限速，吞吐与玩家诊断包里的 1.35 Mbps / 250 ms 对齐。
 * 只在显式选择时启用，避免部署冒烟把正常网络模拟成慢网，也顺带覆盖移动 viewport 与触控能力。
 */
export const SMOKE_NETWORK_PROFILES = Object.freeze({
  'mobile-3g': Object.freeze({
    network: Object.freeze({ offline: false, latency: 250, downloadThroughput: 168_750, uploadThroughput: 64_000, connectionType: 'cellular3g' }),
    device: Object.freeze({ width: 390, height: 844, deviceScaleFactor: 3, mobile: true }),
    touch: Object.freeze({ enabled: true, maxTouchPoints: 5 }),
  }),
})
export function smokeNetworkProfile(name) {
  return SMOKE_NETWORK_PROFILES[name] ?? null
}
/** 只在新文档脚本运行前覆盖能力探针，真实走站点的纯 JS 退路选择。 */
/** 引擎 iframe 里的 7z 解包等小模块不受影响：只拦已编译好的大核心（带 EJS 胶水的内存导出）。次数按页面累计。 */
export const wasmOomScript = (times) => `(() => {
  const native = WebAssembly.instantiate.bind(WebAssembly), top = window.top
  WebAssembly.instantiate = async (source, imports) => {
    if (source instanceof WebAssembly.Module && WebAssembly.Module.exports(source).length > 50 && (top.__smokeOom = (top.__smokeOom || 0) + 1) <= ${times}) {
      console.warn('[smoke] 模拟内存不足 ' + top.__smokeOom)
      throw new RangeError('WebAssembly.instantiate(): Out of memory: Cannot allocate Wasm memory for new instance')
    }
    return native(source, imports)
  }
})()`
export const DISABLE_WASM_SCRIPT = 'Object.defineProperty(globalThis, "WebAssembly", { configurable: true, value: undefined })'
/** 仅移动弱网手动冒烟收集长任务耗时；不采集调用栈、脚本内容或页面数据。 */
export const LONG_TASK_PROBE_SCRIPT = String.raw`(() => {
  const tasks = []
  Object.defineProperty(window, '__8bgSmokeLongTasks', { configurable: false, value: tasks })
  if (typeof PerformanceObserver !== 'function') return
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        tasks.push({ startTime: entry.startTime, duration: entry.duration })
        if (tasks.length > 40) tasks.splice(0, tasks.length - 40)
      }
    }).observe({ type: 'longtask', buffered: true })
  } catch { /* 浏览器不支持长任务 API 时只省略这组本机信息 */ }
})()`
/** 带大 CHD 的 MAME 柜台不能沿用普通 ROM 的 150 秒预算。 */
export const MAME_CHD_TIMEOUT_MS = 420_000
/** NDS 大卡带先整份落 Blob；弱网下下载本身可能超过普通游戏预算。 */
export const NDS_TIMEOUT_MS = 420_000
/** DevTools 自己没回应时，不能把测试机问题写成游戏启动失败。 */
export const CDP_COMMAND_TIMEOUT_MS = 15_000
// Page.navigate 的回包要等服务端先交出主文档；公网 SSR 在高峰可超过普通 CDP 指令预算。
const PAGE_NAVIGATION_COMMAND_TIMEOUT_MS = 60_000
/** 页面必须先确认「不公开」再开局；控件文案没认出来就停测，不能冒险公开推流。 */
export const PRIVATE_START_TIMEOUT_MS = 90_000
/** 可玩后留给输入监听器收取一次方向键的时间；不把只显示画面误判为可操作。 */
export const INPUT_CONFIRM_TIMEOUT_MS = 3_000
export const INPUT_PROBE_BINDING = '__8bgSmokeKeyProbe'
/** 主文档只认舞台内事件；舞台的同源 iframe 也逐层安装监听。 */
export const INPUT_PROBE_EXPRESSION = String.raw`(() => {
  const stage = document.querySelector('[data-testid="emulator-stage"]')
  if (!stage) return { error: 'player-stage-missing' }
  const rect = stage.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return { error: 'player-stage-hidden' }
  const probe = window.${INPUT_PROBE_BINDING}
  if (typeof probe !== 'function') return { error: 'cdp-binding-missing' }
  const docs = new Set()
  const listen = (doc, insideStage) => {
    if (!doc || docs.has(doc)) return
    docs.add(doc)
    let playerPointerSeen = false
    doc.addEventListener('pointerdown', (event) => {
      if (insideStage || stage.contains(event.target)) playerPointerSeen = true
    }, true)
    doc.addEventListener('keydown', (event) => {
      if (event.code !== 'KeyD') return
      const stageTarget = insideStage || stage.contains(event.target)
      // 纯 JS 运行时把键盘监听装在主文档；不可聚焦的 canvas 被点击后，Chrome 会把按键目标留在 body。
      // 只在已经观察到玩家点过舞台时接受这条路径，避免把工具栏 / 页面空白处的方向键算作游戏输入。
      const focusedCanvasTarget = !insideStage && playerPointerSeen &&
        (event.target === doc.body || event.target === doc.documentElement)
      if (!stageTarget && !focusedCanvasTarget) return
      try { doc.defaultView?.${INPUT_PROBE_BINDING}(event.code) } catch { /* 只用于冒烟观察，不干预游戏输入 */ }
    }, true)
    for (const frame of doc.querySelectorAll('iframe')) {
      try { listen(frame.contentDocument, true) } catch { /* 跨源框架不属于本站游戏画面 */ }
    }
  }
  listen(document, false)
  for (const frame of stage.querySelectorAll('iframe')) {
    try { listen(frame.contentDocument, true) } catch { /* 仅观察可访问的游戏文档 */ }
  }
  return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2), documents: docs.size }
})()`
const TARGET_CLOSE_TIMEOUT_MS = 5_000

/**
 * 在页面内安全开局：新标签默认会自动公开直播，必须先点成不公开并确认状态已翻转。
 * 文案覆盖本站支持的七种界面语言；遇到未识别的启用中开关时失败关闭，避免误公开。
 */
export const PRIVATE_START_EXPRESSION = String.raw`(() => {
  const normalize = value => String(value || '').toLowerCase().replace(/\s+/g, ' ').trim()
  const startLabels = ['开始游戏', 'Start game', 'ゲームを開始', 'Lancer le jeu', 'Empezar a jugar', 'Spiel starten', 'Avvia il gioco']
  const buttons = Array.from(document.querySelectorAll('button'))
  const startButton = buttons.find(button => !button.disabled && startLabels.some(label => normalize(button.innerText).includes(normalize(label))))
  if (!startButton) return { state: 'waiting' }

  const toggles = buttons.filter(button => button.hasAttribute('aria-pressed'))
  const livePattern = /live|stream|broadcast|直播|配信|ライブ|transmi|diffus|directo|diretta|übertrag/i
  const liveButton = toggles.find(button => livePattern.test([button.title, button.getAttribute('aria-label'), button.innerText].join(' ')))
  const enabledUnknownToggle = toggles.some(button => button.getAttribute('aria-pressed') === 'true' && button !== liveButton)
  if (enabledUnknownToggle) return { state: 'unsafe-toggle' }

  if (liveButton && liveButton.getAttribute('aria-pressed') === 'true') {
    if (!window.__8bgSmokePrivateRequested) {
      window.__8bgSmokePrivateRequested = true
      liveButton.click()
    }
    return { state: 'waiting-private' }
  }

  if (liveButton && liveButton.getAttribute('aria-pressed') !== 'false') return { state: 'waiting-private' }
  // HTMLElement.click() 不会产生真实指针事件；若不补这一步，冒烟会绕过玩家靠近按钮时的运行时 / 核心预热，
  // 在慢网里人为制造点击后十几秒才请求 ROM 的空档，测到的是测试脚本而不是站点的正常触屏路径。
  const Pointer = document.defaultView?.PointerEvent
  if (!window.__8bgSmokePrewarmRequested && typeof Pointer === 'function') {
    const pointerType = Number(window.navigator?.maxTouchPoints) > 0 ? 'touch' : 'mouse'
    startButton.dispatchEvent(new Pointer('pointerover', { bubbles: true, pointerId: 1, pointerType, isPrimary: true }))
    window.__8bgSmokePrewarmRequested = true
  }
  startButton.click()
  return { state: 'started-private' }
})()`

export const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/snap/bin/chromium',
]

export function findChrome(env = process.env, exists = existsSync) {
  if (env.CHROME_PATH && exists(env.CHROME_PATH)) return env.CHROME_PATH
  return CHROME_CANDIDATES.find((p) => exists(p)) || ''
}

/** 拦下的启动漏斗请求体 → 事件名列表；兼容合并了阶段与首帧的批量请求。 */
export function startupEventsOf(postData) {
  return startupEventRecordsOf(postData).map(({ event }) => event)
}

/** 批量上报在首帧或 15 秒后才送达；保留每个阶段原先记录的 elapsedMs。 */
export function startupEventRecordsOf(postData, fallbackElapsedMs = 0) {
  try {
    const body = JSON.parse(postData || '{}')
    const rows = typeof body.event === 'string' ? [body] : Array.isArray(body.events) ? body.events : []
    const fallback = Number.isFinite(Number(fallbackElapsedMs)) ? Math.max(0, Number(fallbackElapsedMs)) : 0
    return rows.flatMap((row) => {
      if (typeof row?.event !== 'string') return []
      const elapsed = Number(row.elapsedMs)
      return [{
        event: row.event,
        attemptId: typeof row.attemptId === 'string' ? row.attemptId : '',
        elapsedMs: Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : fallback,
      }]
    })
  } catch {
    return []
  }
}

/** 单事件兼容入口，供既有调用方和纯函数测试使用。 */
export function startupEventOf(postData) {
  return startupEventsOf(postData)[0] || ''
}

/** 启动事件里的原因摘要沿用服务端脱敏规则，避免冒烟日志泄露 URL、IP 或访问凭据。 */
export function startupDetailOf(postData) {
  try {
    const body = JSON.parse(postData || '{}')
    return sanitizeStartupDetail(body?.detail) || ''
  } catch {
    return ''
  }
}

/** 慢启动请求里的诊断包只在本机冒烟输出；再次脱敏并去掉 ROM 文件名，绝不写回线上。 */
export function startupDiagnosticsOf(postData) {
  try {
    const raw = JSON.parse(postData || '{}')?.diagnostics
    if (!raw || typeof raw !== 'object') return null
    const number = (value) => Number.isFinite(Number(value)) ? Number(value) : null
    return {
      reason: sanitizeStartupDetail(raw.reason) || '',
      timeline: Array.isArray(raw.timeline) ? raw.timeline.slice(-20).map((item) => ({
        t: number(item?.t),
        event: sanitizeStartupDetail(item?.e) || '',
      })) : [],
      logs: Array.isArray(raw.logs) ? raw.logs.slice(-20).map((item) => ({
        t: number(item?.t),
        source: sanitizeStartupDetail(item?.s) || '',
        level: sanitizeStartupDetail(item?.l) || '',
        message: sanitizeStartupDetail(item?.m) || '',
      })) : [],
      resources: Array.isArray(raw.resources) ? raw.resources.slice(-12).map((item) => ({
        resource: `${String(item?.n ?? '').split('/')[0] || '未知来源'}/[资源]`,
        durationMs: number(item?.d),
        transferredBytes: number(item?.tx),
        status: number(item?.st),
      })) : [],
    }
  } catch {
    return null
  }
}

/** 弱网通过时也要把已捕获的启动阶段输出，否则只能看到慢 ROM、看不到首请求前的空档。 */
export function startupDiagnosticLines(diagnostics) {
  if (!diagnostics || typeof diagnostics !== 'object') return []
  const timeline = Array.isArray(diagnostics.timeline) ? diagnostics.timeline : []
  const logs = Array.isArray(diagnostics.logs) ? diagnostics.logs : []
  return [
    ...timeline.map((item) => `阶段 +${Number(item.t) || 0}ms ${item.event}`),
    ...logs.map((item) => `诊断 ${Number(item.t) || 0}ms ${item.source}/${item.level} ${item.message}`),
  ]
}

/** PerformanceObserver 的本机长任务样本；坏数据直接丢弃，避免冒烟输出无限值。 */
export function longTaskRecordsOf(raw) {
  try {
    const items = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (!Array.isArray(items)) return []
    return items.slice(-40).flatMap((item) => {
      const startTime = Number(item?.startTime)
      const duration = Number(item?.duration)
      return Number.isFinite(startTime) && Number.isFinite(duration) && duration >= 100
        ? [{ startTime: Math.round(startTime), duration: Math.round(duration) }]
        : []
    })
  } catch {
    return []
  }
}

/** 一局的结论：必须由运行时确认可玩；首帧只表示有画面，不足以证明玩家能操作。 */
export function verdictOf(event) {
  if (event === 'game_playable') return 'pass'
  if (event === 'failed' || event === 'timeout') return 'fail'
  return ''
}

/** 点击游戏画面后发送默认右移键 D；按下与松开都发送，避免把按键卡住。 */
export async function sendSmokeInput(send, point) {
  const mouse = { x: point.x, y: point.y }
  await send('Input.dispatchMouseEvent', { ...mouse, type: 'mouseMoved' })
  await send('Input.dispatchMouseEvent', { ...mouse, type: 'mousePressed', button: 'left', clickCount: 1 })
  await send('Input.dispatchMouseEvent', { ...mouse, type: 'mouseReleased', button: 'left', clickCount: 1 })
  const key = {
    key: 'd',
    code: 'KeyD',
    windowsVirtualKeyCode: 68,
    nativeVirtualKeyCode: 68,
  }
  await send('Input.dispatchKeyEvent', { ...key, type: 'keyDown' })
  await send('Input.dispatchKeyEvent', { ...key, type: 'keyUp' })
}

/** 等输入监听器确认收到按键，并清除已经不需要的超时器。 */
export function waitForSmokeInput(interaction, timeoutMs = INPUT_CONFIRM_TIMEOUT_MS) {
  let timer = 0
  return Promise.race([
    Promise.resolve(interaction).then(() => true),
    new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs) }),
  ]).finally(() => clearTimeout(timer))
}

/** DevToolsActivePort 的内容 → ws 地址；没写完（空、缺路径、端口不对）返回空串 */
export function devToolsUrlOf(text) {
  const [port, path] = String(text || '').trim().split('\n').map((s) => s.trim())
  if (!/^\d{1,5}$/.test(port || '') || Number(port) < 1 || Number(port) > 65535) return ''
  if (!/^\/devtools\/browser\/\S+$/.test(path || '')) return ''
  return `ws://127.0.0.1:${port}${path}`
}

/**
 * Promise 本身没有取消能力；这里仅收回等待权。超时后的 CDP 命令会随 Chrome 进程组一起结束。
 *
 * 2026-11-25 批量复测曾把 Target.createTarget 的异常记成游戏 load_fail。更糟的是，重载
 * MAME + CHD 时 DevTools 偶尔不回应 Target.closeTarget，原先即使已经等满首帧预算，也会卡在
 * finally 而不打印结论。所有 CDP 命令因此必须有独立上限。
 */
export function waitWithin(promise, timeoutMs, message) {
  let timer = 0
  return new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs)
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

/** 无登录态的冒烟不能越过年龄门；这是可说明的跳过，不是游戏加载失败。 */
export function adultGateReason(access) {
  if (!access || access.adult !== true || access.allowed === true) return ''
  const reason = typeof access.reason === 'string' ? access.reason : ''
  return reason ? `年龄门：${reason}` : '年龄门未放行'
}

/** 大 CHD 与 NDS ROM 都要先完整下载，再能交给核心启动。 */
export function timeoutForGame(game, fallback, override = null) {
  if (Number.isFinite(override) && override > 0) return Math.trunc(override)
  const disks = Array.isArray(game?.arcadeMameDisks) ? game.arcadeMameDisks : []
  const hasLargeMameDisk = disks.some((disk) => Number(disk?.storedBytes) >= 32 * 1024 * 1024)
  const minimum = Math.max(
    fallback,
    game?.platform === 'nds' ? NDS_TIMEOUT_MS : 0,
    hasLargeMameDisk ? MAME_CHD_TIMEOUT_MS : 0,
  )
  return minimum
}

const CACHE_STATUSES = new Set(['HIT', 'MISS', 'BYPASS', 'EXPIRED', 'REVALIDATED', 'STALE', 'UPDATING', 'DYNAMIC', 'NONE'])

/** 失败诊断只认缓存状态枚举，拒绝把任意响应头内容写进生产日志。 */
export function cacheStatusFromHeaders(headers, name) {
  if (!headers || typeof headers !== 'object') return ''
  const key = Object.keys(headers).find((item) => item.toLowerCase() === String(name).toLowerCase())
  const value = String(key ? headers[key] : '').trim().toUpperCase()
  return CACHE_STATUSES.has(value) ? value : ''
}

/** 失败或弱网冒烟只输出慢 / 大 / 异常请求；过滤查询串并约束缓存状态，避免日志泄露凭据。 */
export function summarizeSmokeNetwork(requests, now = Date.now(), minimumDurationMs = 5000) {
  return requests
    .map((request) => {
      let path = request.url
      try {
        const url = new URL(request.url)
        path = `${url.host}${url.pathname}`
      } catch { /* 无效地址只保留原值，正常 CDP URL 都应能解析 */ }
      return {
        path,
        status: request.status || 0,
        bytes: Math.max(0, Math.round(request.bytes || 0)),
        durationMs: Math.max(0, Math.round(request.durationMs ?? (now - request.startedAt))),
        error: request.error || '',
        ...(request.cfCacheStatus ? { cfCacheStatus: request.cfCacheStatus } : {}),
        ...(request.edgeCacheStatus ? { edgeCacheStatus: request.edgeCacheStatus } : {}),
      }
    })
    .filter((request) => request.error || request.durationMs >= minimumDurationMs || request.bytes >= 5 * 1048576)
    .sort((a, b) => Number(Boolean(b.error)) - Number(Boolean(a.error)) || b.durationMs - a.durationMs || b.bytes - a.bytes)
    .slice(0, 12)
}

async function fetchJsonWithin(url, timeoutMs = 10_000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, { signal: controller.signal, headers: { accept: 'application/json' } })
    if (!response.ok) return { status: response.status, value: null }
    return { status: response.status, value: await response.json() }
  } catch {
    // 预检只用于改善归因；接口暂时不可用时仍让真实页面自行验证。
    return null
  } finally {
    clearTimeout(timer)
  }
}

async function smokePreflight(slug) {
  const gameUrl = `${BASE}/api/games/${encodeURIComponent(slug)}`
  const [gameResult, accessResult] = await Promise.all([fetchJsonWithin(gameUrl), fetchJsonWithin(`${gameUrl}/access`)])
  const game = gameResult?.value ?? null
  return {
    game,
    gameNotFound: gameResult?.status === 404,
    adultGate: adultGateReason(accessResult?.value),
    timeoutMs: timeoutForGame(game, TIMEOUT_MS, TIMEOUT_OVERRIDE_MS),
  }
}

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url)
    this.nextId = 1
    this.pending = new Map()
    this.listeners = new Set()
    this.ws.addEventListener('message', (e) => {
      const msg = JSON.parse(String(e.data))
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`))
        else resolve(msg.result)
      } else if (msg.method) {
        for (const fn of this.listeners) fn(msg)
      }
    })
  }
  open() {
    return new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true })
      this.ws.addEventListener('error', () => reject(new Error('连不上 Chrome DevTools')), { once: true })
    })
  }
  send(method, params = {}, sessionId) {
    const id = this.nextId++
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }))
  }
  on(fn) {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }
  close() {
    try { this.ws.close() } catch { /* 已断开 */ }
  }
}

function sendWithin(cdp, method, params = {}, sessionId, timeoutMs = CDP_COMMAND_TIMEOUT_MS) {
  return waitWithin(cdp.send(method, params, sessionId), timeoutMs, `Chrome DevTools 在 ${Math.ceil(timeoutMs / 1000)} 秒内没有响应：${method}`)
}

/** 等播放器按钮出现，并在同一页面里先关公开直播，再点开始。 */
export async function startSmokeGamePrivately(cdp, sessionId, timeoutMs = PRIVATE_START_TIMEOUT_MS, hasStarted = () => true) {
  const deadline = Date.now() + timeoutMs
  let clickedStart = false
  while (Date.now() < deadline) {
    if (hasStarted()) return 'started-private'
    const result = await sendWithin(cdp, 'Runtime.evaluate', {
      expression: PRIVATE_START_EXPRESSION,
      returnByValue: true,
    }, sessionId)
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || '无法检查开局隐私状态')
    const state = result.result?.value?.state
    if (state === 'started-private') {
      clickedStart = true
      if (hasStarted()) return state
      // 关闭 WebAssembly 会拖慢首屏 hydration；SSR 按钮可能先出现，第一次 click 还没有 React 监听器。
      // 继续确认开局漏斗请求，未触发时重试点击，避免把空点击当成成功。
    }
    if (state === 'unsafe-toggle') throw new Error('页面有未识别的启用开关，已停止冒烟以避免公开开局')
    await sleep(150)
  }
  throw new Error(clickedStart
    ? '开始按钮已点击，但页面没有触发开局请求'
    : '没有在时限内确认不公开状态并开始游戏')
}

async function launchChrome(chrome) {
  const profile = mkdtempSync(join(tmpdir(), '8bitgo-smoke-'))
  const proc = spawn(chrome, [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--mute-audio',
    '--autoplay-policy=no-user-gesture-required',
    // 默认用软件 WebGL 覆盖服务器没有 GPU 的情况；专门验 Canvas 2D 退路时显式禁用 WebGL。
    ...(DISABLE_WEBGL ? ['--disable-webgl'] : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']),
    '--window-size=1280,800',
    ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []),
    'about:blank',
    // detached：Chrome 自成一个进程组，收尾时整组终止 —— 只杀主进程的话，渲染 / GPU 子进程还会往 profile 里写一会儿，
    // 删目录就撞上 ENOTEMPTY（2026-11-18 生产机实测：两款都到了首帧，却因此被报成「冒烟没能运行」）
  ], { stdio: 'ignore', detached: true })
  const killGroup = (signal) => {
    try { process.kill(-proc.pid, signal) } catch { try { proc.kill(signal) } catch { /* 已退出 */ } }
  }
  const removeProfile = () => {
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    } catch (error) {
      // 收尾失败不能改写冒烟结论（通过 / 失败已经定了）；只留一句，下次巡检前的 /tmp 清理兜底
      console.warn(`⚠️ Chrome 临时目录没删掉：${profile}（${error?.code || error?.message || error}）`)
    }
  }
  const portFile = join(profile, 'DevToolsActivePort')
  /*
    文件「存在」不等于「写完」：Chrome 先建文件再写端口和路径。2026-11-21 生产巡检读到空文件，
    拼出 ws://127.0.0.1:undefined，WebSocket 报「TypeError: Invalid URL」，记成「冒烟没能运行」。
    所以等到内容能解析成端口 + 路径才算启动好。
  */
  let url = ''
  for (let i = 0; i < 100 && !url; i++) {
    url = devToolsUrlOf(existsSync(portFile) ? readFileSync(portFile, 'utf8') : '')
    if (!url) await sleep(100)
  }
  if (!url) {
    killGroup('SIGKILL')
    removeProfile()
    throw new Error('Chrome 没有启动 DevTools（10 秒）')
  }
  return {
    url,
    /*
      必须等 Chrome 真退出、再同步删 profile，然后调用方才能 process.exit。
      以前是 unref 的 1 秒定时器：进程马上 exit，定时器根本不跑，每次在 /tmp 留下几十 MB 的 profile
      （生产机实测 76MB）。定时巡检每 15 分钟一次的话，一天就是好几 GB，系统盘只有 20GB。
    */
    async close() {
      const exited = proc.exitCode !== null || proc.signalCode !== null
        ? Promise.resolve()
        : new Promise((resolve) => proc.once('exit', resolve))
      killGroup('SIGTERM')
      await Promise.race([exited, sleep(3000)])
      killGroup('SIGKILL')
      await Promise.race([exited, sleep(2000)])
      // 主进程退了，组里的子进程可能还要一点时间才真正结束
      await sleep(300)
      removeProfile()
    },
  }
}

async function smokeOne(cdp, slug) {
  const started = Date.now()
  const preflight = await smokePreflight(slug)
  if (preflight.gameNotFound) {
    return { slug, verdict: 'skip', event: '游戏详情接口返回 404', seconds: Math.round((Date.now() - started) / 1000), events: [], errors: [] }
  }
  if (preflight.adultGate) {
    return { slug, verdict: 'skip', event: preflight.adultGate, seconds: Math.round((Date.now() - started) / 1000), events: [], errors: [] }
  }
  let targetId = ''
  let sessionId = ''
  const events = []
  const errors = []
  const warnings = []
  const diagnostics = []
  const networkRequests = new Map()
  const frameKinds = new Map()
  const frameMilestones = []
  const attemptStarts = new Map()
  let startState = ''
  let settle
  let settleInput
  let timer = 0
  const inputReceived = new Promise((resolve) => { settleInput = resolve })
  const done = new Promise((resolve) => { settle = resolve })
  let off = () => {}
  try {
    const target = await sendWithin(cdp, 'Target.createTarget', { url: 'about:blank' })
    targetId = target.targetId
    const attached = await sendWithin(cdp, 'Target.attachToTarget', { targetId, flatten: true })
    sessionId = attached.sessionId
  } catch (error) {
    if (targetId) await sendWithin(cdp, 'Target.closeTarget', { targetId }, undefined, TARGET_CLOSE_TIMEOUT_MS).catch(() => {})
    return {
      slug,
      verdict: 'infrastructure',
      event: `测试标签页不可用：${error instanceof Error ? error.message : String(error)}`,
      seconds: Math.round((Date.now() - started) / 1000),
      events,
      errors,
    }
  }
  off = cdp.on(async (msg) => {
    if (msg.sessionId !== sessionId) return
    if (NETWORK_PROFILE_NAME && msg.method === 'Page.frameNavigated') {
      const frame = msg.params.frame
      const kind = frame.parentId ? 'iframe' : '页面'
      frameKinds.set(frame.id, kind)
      frameMilestones.push({ elapsedMs: Date.now() - started, kind, event: 'navigated', urlKind: String(frame.url).startsWith('about:') ? 'about' : 'remote' })
    } else if (NETWORK_PROFILE_NAME && (msg.method === 'Page.frameStartedLoading' || msg.method === 'Page.frameStoppedLoading')) {
      frameMilestones.push({
        elapsedMs: Date.now() - started,
        kind: frameKinds.get(msg.params.frameId) ?? 'frame',
        event: msg.method === 'Page.frameStartedLoading' ? 'loading' : 'loaded',
        urlKind: 'known',
      })
    } else if (msg.method === 'Runtime.bindingCalled' && msg.params.name === INPUT_PROBE_BINDING && msg.params.payload === 'KeyD') {
      settleInput(true)
    } else if (msg.method === 'Network.requestWillBeSent') {
      const { requestId, request } = msg.params
      networkRequests.set(requestId, { url: request.url, startedAt: Date.now(), status: 0, bytes: 0, error: '' })
    } else if (msg.method === 'Network.responseReceived') {
      const item = networkRequests.get(msg.params.requestId)
      if (item) {
        item.status = Number(msg.params.response?.status) || 0
        const headers = msg.params.response?.headers
        item.cfCacheStatus = cacheStatusFromHeaders(headers, 'cf-cache-status')
        item.edgeCacheStatus = cacheStatusFromHeaders(headers, 'x-8bitgo-edge-cache')
      }
    } else if (msg.method === 'Network.loadingFinished') {
      const item = networkRequests.get(msg.params.requestId)
      if (item) {
        item.bytes = Number(msg.params.encodedDataLength) || 0
        item.durationMs = Date.now() - item.startedAt
      }
    } else if (msg.method === 'Network.loadingFailed') {
      const item = networkRequests.get(msg.params.requestId)
      if (item) {
        item.error = String(msg.params.errorText || 'network error').slice(0, 100)
        item.durationMs = Date.now() - item.startedAt
      }
    } else if (msg.method === 'Fetch.requestPaused') {
      const { requestId, request } = msg.params
      let pathname = ''
      try { pathname = new URL(request.url).pathname } catch { /* 拦到的地址解析不了：当作不是漏斗请求，照样放过 */ }
      if (/\/startup(?:\?|$)/.test(pathname)) {
        let body = request.postData
        if (!body && request.hasPostData) {
          body = (await sendWithin(cdp, 'Fetch.getRequestPostData', { requestId }, sessionId).catch(() => ({}))).postData
        }
        const requestElapsedMs = Date.now() - started
        const eventRows = startupEventRecordsOf(body, requestElapsedMs)
        const detail = startupDetailOf(body)
        const diagnostic = startupDiagnosticsOf(body)
        if (diagnostic) {
          diagnostics.push(diagnostic)
          if (diagnostics.length > 3) diagnostics.shift()
        }
        for (const row of eventRows) {
          if (row.event === 'start_click' && row.attemptId) attemptStarts.set(row.attemptId, requestElapsedMs)
          const eventElapsedMs = row.attemptId && attemptStarts.has(row.attemptId)
            ? attemptStarts.get(row.attemptId) + row.elapsedMs
            : requestElapsedMs
          events.push(`${row.event}${detail ? ` (${detail})` : ''}@${Math.round(eventElapsedMs / 1000)}s`)
          const verdict = verdictOf(row.event)
          if (verdict) settle({ verdict, event: row.event })
        }
      }
      // 回假的 200：不进生产漏斗、诊断包、游玩次数
      await sendWithin(cdp, 'Fetch.fulfillRequest', {
        requestId,
        responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
        body: Buffer.from('{"ok":true}').toString('base64'),
      }, sessionId).catch(() => {})
    } else if (msg.method === 'Runtime.exceptionThrown') {
      errors.push(msg.params.exceptionDetails?.exception?.description?.split('\n')[0] || msg.params.exceptionDetails?.text)
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      errors.push(msg.params.args?.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 200))
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'warning') {
      const warning = sanitizeStartupDetail(msg.params.args?.map((a) => a.value ?? a.description ?? '').join(' '))
      if (warning) {
        warnings.push(warning)
        if (warnings.length > 12) warnings.shift()
      }
    }
  })
  try {
    await sendWithin(cdp, 'Network.enable', {}, sessionId)
    const networkProfile = smokeNetworkProfile(NETWORK_PROFILE_NAME)
    if (networkProfile) {
      await sendWithin(cdp, 'Network.emulateNetworkConditions', networkProfile.network, sessionId)
      await sendWithin(cdp, 'Emulation.setDeviceMetricsOverride', networkProfile.device, sessionId)
      await sendWithin(cdp, 'Emulation.setTouchEmulationEnabled', networkProfile.touch, sessionId)
    }
    await sendWithin(cdp, 'Fetch.enable', {
      patterns: [
        { urlPattern: '*/api/games/*/startup*', requestStage: 'Request' },
        { urlPattern: '*/api/games/*/play*', requestStage: 'Request' },
      ],
    }, sessionId)
    await sendWithin(cdp, 'Page.enable', {}, sessionId)
    if (NETWORK_PROFILE_NAME) await sendWithin(cdp, 'Page.setLifecycleEventsEnabled', { enabled: true }, sessionId)
    if (WASM_OOM) {
      await sendWithin(cdp, 'Page.addScriptToEvaluateOnNewDocument', { source: wasmOomScript(WASM_OOM) }, sessionId)
    }
    if (DISABLE_WASM) {
      await sendWithin(cdp, 'Page.addScriptToEvaluateOnNewDocument', { source: DISABLE_WASM_SCRIPT }, sessionId)
    }
    if (NETWORK_PROFILE_NAME) {
      await sendWithin(cdp, 'Page.addScriptToEvaluateOnNewDocument', { source: LONG_TASK_PROBE_SCRIPT }, sessionId)
    }
    await sendWithin(cdp, 'Runtime.enable', {}, sessionId)
    await sendWithin(cdp, 'Page.navigate', { url: `${BASE}/games/${encodeURIComponent(slug)}` }, sessionId, PAGE_NAVIGATION_COMMAND_TIMEOUT_MS)
    timer = setTimeout(() => settle({ verdict: 'fail', event: `${Math.round(preflight.timeoutMs / 1000)} 秒内没有确认进入可玩状态` }), preflight.timeoutMs)
    startState = await startSmokeGamePrivately(cdp, sessionId, PRIVATE_START_TIMEOUT_MS,
      () => events.some((event) => event.startsWith('start_click')))
    let result = await done
    let inputVerified = false
    if (result.verdict === 'pass') {
      try {
        await sendWithin(cdp, 'Runtime.addBinding', { name: INPUT_PROBE_BINDING }, sessionId)
        const probeResult = await sendWithin(cdp, 'Runtime.evaluate', {
          expression: INPUT_PROBE_EXPRESSION,
          returnByValue: true,
        }, sessionId)
        if (probeResult.exceptionDetails) throw new Error(probeResult.exceptionDetails.text || '无法安装方向键探针')
        const point = probeResult.result?.value
        if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y) || point.error) {
          result = { verdict: 'fail', event: `已显示可玩画面，但输入探针无法定位游戏舞台（${point?.error || '未知布局'}）` }
        } else {
          await sendSmokeInput((method, params) => sendWithin(cdp, method, params, sessionId), point)
          inputVerified = await waitForSmokeInput(inputReceived)
          if (!inputVerified) {
            result = { verdict: 'fail', event: '已显示可玩画面，但方向键事件没有到达游戏文档' }
          }
        }
      } catch (error) {
        return {
          slug,
          verdict: 'infrastructure',
          event: `可玩状态已确认，但测试环境无法发送方向键：${error instanceof Error ? error.message : String(error)}`,
          seconds: Math.round((Date.now() - started) / 1000),
          startState,
          events,
          errors: errors.filter(Boolean).slice(-5),
        }
      }
    }
    let pageState
    if (result.verdict === 'fail') {
      const snapshot = await sendWithin(cdp, 'Runtime.evaluate', {
        expression: `JSON.stringify({ title: document.title, buttons: [...document.querySelectorAll('button')].map(b => ({ label: (b.innerText || b.getAttribute('aria-label') || b.title || '').replace(/\\s+/g, ' ').trim().slice(0, 80), disabled: b.disabled })).filter(b => b.label).slice(0, 12), alerts: [...document.querySelectorAll('[role="alert"],[role="status"]')].map(e => (e.innerText || e.textContent || '').trim().slice(0, 160)).filter(Boolean).slice(0, 8) })`,
        returnByValue: true,
      }, sessionId).catch(() => null)
      try { pageState = JSON.parse(snapshot?.result?.value ?? 'null') } catch { pageState = undefined }
    }
    return {
      slug,
      ...result,
      seconds: Math.round((Date.now() - started) / 1000),
      startState,
      inputVerified,
      pageState,
      events,
      errors: errors.filter(Boolean).slice(-5),
      warnings,
      diagnostics: diagnostics.at(-1) ?? null,
      frameMilestones: NETWORK_PROFILE_NAME ? frameMilestones.slice(-20) : [],
      longTasks: NETWORK_PROFILE_NAME
        ? longTaskRecordsOf((await sendWithin(cdp, 'Runtime.evaluate', {
            expression: 'JSON.stringify(window.__8bgSmokeLongTasks || [])',
            returnByValue: true,
          }, sessionId).catch(() => null))?.result?.value)
        : [],
      network: result.verdict === 'fail' || NETWORK_PROFILE_NAME
        ? summarizeSmokeNetwork([...networkRequests.values()], Date.now(), NETWORK_PROFILE_NAME ? 1000 : 5000)
        : [],
    }
  } catch (error) {
    return {
      slug,
      verdict: 'infrastructure',
      event: `测试环境未能启动页面：${error instanceof Error ? error.message : String(error)}`,
      seconds: Math.round((Date.now() - started) / 1000),
      events,
      errors: errors.filter(Boolean).slice(-5),
    }
  } finally {
    if (timer) clearTimeout(timer)
    off()
    if (targetId) await sendWithin(cdp, 'Target.closeTarget', { targetId }, undefined, TARGET_CLOSE_TIMEOUT_MS).catch(() => {})
  }
}

async function main() {
  if (NETWORK_PROFILE_NAME && !smokeNetworkProfile(NETWORK_PROFILE_NAME)) {
    console.error(`✖ 未知弱网配置「${NETWORK_PROFILE_NAME}」；可选：${Object.keys(SMOKE_NETWORK_PROFILES).join('、')}`)
    process.exit(2)
  }
  const chrome = findChrome()
  if (!chrome) {
    console.error('✖ 找不到 Chrome / Chromium（设 CHROME_PATH 指定）；跳过开局冒烟')
    process.exit(2)
  }
  if (typeof WebSocket !== 'function') {
    console.error('✖ 这个 Node 没有全局 WebSocket（需要 Node 22+）；跳过开局冒烟')
    process.exit(2)
  }
  const timeoutSummary = TIMEOUT_OVERRIDE_MS
    ? `本次手动时限 ${Math.round(TIMEOUT_OVERRIDE_MS / 1000)} 秒`
    : `普通游戏最多 ${Math.round(TIMEOUT_MS / 1000)} 秒；大 CHD / NDS 最多 ${Math.round(Math.max(MAME_CHD_TIMEOUT_MS, NDS_TIMEOUT_MS) / 1000)} 秒`
  console.log(`开局冒烟：${BASE}，${GAMES.join('、')}（${NETWORK_PROFILE_NAME ? `网络模拟 ${NETWORK_PROFILE_NAME}；` : ''}${DISABLE_WEBGL ? '禁用 WebGL；' : ''}${timeoutSummary}）`)
  const browser = await launchChrome(chrome)
  const cdp = new Cdp(browser.url)
  let failed = 0
  let infrastructureFailed = 0
  try {
    await cdp.open()
    // 逐款串行：并行几局会互相抢 CPU（无头 Chrome 是软件 WebGL），慢的那款容易被误判超时
    for (const slug of GAMES) {
      const r = await smokeOne(cdp, slug)
      const mark = r.verdict === 'pass' ? '✔' : r.verdict === 'skip' ? '○' : r.verdict === 'infrastructure' ? '⚠' : '✖'
      const line = `${mark} ${slug}：${r.event}（${r.seconds} 秒；漏斗 ${r.events.join(' → ') || '无'}）`
      if (r.verdict === 'pass') console.log(line)
      else if (r.verdict === 'skip') console.log(line)
      else if (r.verdict === 'infrastructure') {
        infrastructureFailed++
        console.error(line)
        if (r.startState) console.error(`    开局按钮状态：${r.startState}`)
        if (r.pageState) console.error(`    页面状态：${JSON.stringify(r.pageState)}`)
      }
      else {
        failed++
        console.error(line)
        if (r.startState) console.error(`    开局按钮状态：${r.startState}`)
        if (r.pageState) console.error(`    页面状态：${JSON.stringify(r.pageState)}`)
        for (const e of r.errors) console.error(`    ${e}`)
        for (const warning of r.warnings ?? []) console.error(`    浏览器日志：${warning}`)
        if (r.diagnostics) {
          if (r.diagnostics.reason) console.error(`    诊断原因：${r.diagnostics.reason}`)
          for (const item of r.diagnostics.logs) console.error(`    诊断日志：${item.source}/${item.level} ${item.message}`)
          for (const item of r.diagnostics.resources) {
            const details = [item.status ? `HTTP ${item.status}` : '', item.transferredBytes ? `${item.transferredBytes} 字节` : '', item.durationMs ? `${item.durationMs} 毫秒` : ''].filter(Boolean).join('；')
            console.error(`    诊断资源：${item.resource}${details ? `（${details}）` : ''}`)
          }
        }
        for (const request of r.network ?? []) {
          const cache = [request.edgeCacheStatus ? `Edge ${request.edgeCacheStatus}` : '', request.cfCacheStatus ? `CF ${request.cfCacheStatus}` : ''].filter(Boolean).join(' / ')
          const details = [request.status ? `HTTP ${request.status}` : '', request.bytes ? `${(request.bytes / 1048576).toFixed(1)} MiB` : '', `${(request.durationMs / 1000).toFixed(1)} 秒`, cache, request.error].filter(Boolean).join('；')
          console.error(`    请求：${request.path}（${details}）`)
        }
      }
      if (r.verdict === 'pass' && NETWORK_PROFILE_NAME) {
        for (const line of startupDiagnosticLines(r.diagnostics)) console.log(`    ${line}`)
        for (const frame of r.frameMilestones ?? []) {
          console.log(`    frame +${frame.elapsedMs}ms ${frame.kind} ${frame.event} (${frame.urlKind})`)
        }
        for (const task of r.longTasks ?? []) {
          console.log(`    主线程长任务：页面 +${task.startTime}ms 持续 ${task.duration}ms`)
        }
        for (const request of r.network ?? []) {
          const details = [request.status ? `HTTP ${request.status}` : '', request.bytes ? `${(request.bytes / 1048576).toFixed(1)} MiB` : '', `${(request.durationMs / 1000).toFixed(1)} 秒`].filter(Boolean).join('；')
          console.log(`    慢网请求：${request.path}（${details}）`)
        }
      }
    }
  } finally {
    cdp.close()
    await browser.close()
  }
  // 退出码 2 与“没有 Chrome”一致：部署不能因测试机自身失效误回滚，但仍需告警。
  process.exit(failed ? 1 : infrastructureFailed ? 2 : 0)
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch((e) => {
    console.error('✖ 冒烟脚本出错：', e?.message || e)
    process.exit(2)
  })
}
