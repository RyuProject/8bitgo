/**
 * 启动诊断包（后台「错误诊断」页的数据源）。
 *
 * 启动漏斗（startup-metrics.js）每局只留阶段时间点和一句 160 字的摘要；这里在一局
 * **失败 / 超时 / 慢启动**时多存一份结构化的现场：浏览器与系统（从请求头归成「Safari 26 / macOS」
 * 这一级，不存完整 UA）、设备与网络、这一局的阶段时间线、引擎最后几十行日志、慢 / 失败的网络请求。
 * 前端见 src/services/startupDiagnostics.ts。
 *
 * 隐私边界（隐私政策第 4 / 10 节，`npm run test:legal` 对账）：不存 IP、完整 User-Agent、账号、
 * ROM 地址；所有文本入库前再脱敏一遍（前端已经洗过，但不能信客户端）；保留 30 天。
 */
import { createHash } from 'node:crypto'
import { query } from './db.js'
import { maybeAlertSignature } from './diag-alert.js'
import { notifyLarkFailure } from './diag-lark.js'
import { classifyUserAgent } from '../../shared/user-agent.js'
import { isCrawlerUa } from './sseGuard.js'

/**
 * recovered：详情页崩溃后自动刷新、刷新后的页面把同一个 chunk 加载上了（src/services/pageRecovery.ts）。
 * 漏斗不算失败；诊断页单独一组，不发飞书、不触发聚集报警与 AI 分诊。
 */
export const DIAGNOSTIC_EVENTS = new Set(['failed', 'timeout', 'slow_start', 'recovered', 'runtime_failed'])
export const DIAGNOSTICS_RETENTION_DAYS = 30
const PAYLOAD_MAX_BYTES = 32_000
// 引擎会用浏览器语言返回同一种网络失败；共用精确词表，避免 BIOS、J2ME 与普通启动错误各自漏一种写法。
const NETWORK_FAILURE_RE = /failed to fetch|networkerror|network[\s_-]*error|net::err_|connection reset|connection refused|dns_probe|request failed|error(?: del? emulador)?\s*[:：]?\s*(?:de\s+(?:la\s+)?red|red)|errore di rete|erreur (?:de réseau|réseau)|netzwerkfehler|erro de rede|netwerkfout|lỗi mạng|네트워크 오류|ネットワーク.{0,4}エラー|(?:网络|網絡|網路)(?:请求)?(?:错误|錯誤|失败|失敗)|连接(?:超时|失败)/i

const IPV4_RE = /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![\d.])/g
// 完整 8 段，或带 :: 的压缩写法；不会误伤 18:15:39 这种时间
const IPV6_RE = /(?<![\w:])(?:(?:[\da-f]{1,4}:){7}[\da-f]{1,4}|(?:[\da-f]{1,4}:){1,6}:(?:[\da-f]{1,4}(?::[\da-f]{1,4}){0,5})?|::[\da-f]{1,4}(?::[\da-f]{1,4}){0,6})(?![\w:])/gi

/** 网址只留「主机 + 最后一段」，ROM 目录下的换成 [ROM]（与前端 shortenUrl 同一规则） */
function shortenUrl(raw) {
  try {
    const url = new URL(raw)
    if (url.protocol === 'blob:') return 'blob:[本地文件]'
    if (url.protocol === 'data:') return 'data:[内联]'
    if (url.protocol === 'file:') return 'file:[本地文件]'
    const segments = url.pathname.split('/').filter(Boolean)
    let last = segments.at(-1) ?? ''
    try { last = decodeURIComponent(last) } catch { /* 保留原文 */ }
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

/** 所有入库文本都过这一层：控制字符、网址、令牌、口令、IP */
export function scrub(value, max = 300) {
  // PPSSPP 输出带终端颜色码（ESC[91m），只留文字
  // eslint-disable-next-line no-control-regex
  return Array.from(String(value ?? '').replace(/\u001b?\[\d{1,3}(?:;\d{1,3})*m/g, ''), (char) => {
    const code = char.codePointAt(0) ?? 0
    return code <= 31 || code === 127 || code === 0x2028 || code === 0x2029 ? ' ' : char
  }).join('')
    .replace(/\b(?:blob|data|file):[^\s"'<>)\]]+/gi, (url) => shortenUrl(url))
    .replace(/(?:https?|wss?):\/\/[^\s"'<>)\]]+/gi, (url) => shortenUrl(url))
    .replace(/\b(bearer)\s+[^\s,;]+/gi, '$1 [已隐藏]')
    .replace(/\b(authorization|cookie|access[_-]?token|refresh[_-]?token|api[_-]?key|password|secret|token|key)\b(\s*[:=]\s*)[^\s,;&]+/gi, '$1$2[已隐藏]')
    .replace(/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}\b/g, '[令牌]')
    /*
      邮箱后面不能紧跟路径或「:行号」。Safari / Firefox 的调用栈写成 `vt@https://cn.8bitgo.com/_cn/assets/x.js:11:4269`，
      网址缩短后是 `vt@cn.8bitgo.com/_cn/…/x.js:11:4269` —— 以前整段被当成邮箱换成 [邮箱]，
      函数名和资源域名一起丢了（2026-11-16 诊断包 #761）。真邮箱后面跟的是空白、标点或行尾。
    */
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+(?![\w-]|\.[\w-]|[/:]\S)/g, '[邮箱]')
    .replace(IPV4_RE, '[IP]')
    .replace(IPV6_RE, '[IP]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
}

const num = (value, min = 0, max = 3_600_000) => {
  const n = Number(value)
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n * 100) / 100)) : null
}
const int = (value, min = -3_600_000, max = 3_600_000) => {
  const n = Number(value)
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : 0
}
const arr = (value, limit) => (Array.isArray(value) ? value.slice(0, limit) : [])
const pick = (value, allowed, fallback) => (allowed.includes(value) ? value : fallback)

/** 浏览器自己报的自动化特征（src/services/startupDiagnostics.ts 的 automationHints） */
const AUTOMATION_HINTS = ['webdriver', 'no-outer', 'no-languages']
const RECOVERY_OUTCOMES = ['recovered', 'unconfirmed', 'failed_again']
/** 服务端判出的访问来源：'' 普通访客；bot 确认是自动化；suspect 疑似（启发式） */
export const COHORTS = ['', 'bot', 'suspect']

/**
 * 判断这份现场是不是自动化客户端发来的。
 *
 * 2026-11-17～19 的「页面懒加载模块导入失败」里，#917 / #1108 / #1285 / #1368 / #1393 是同一个画像：
 * Chrome 150 / Linux / desktop、90 个逻辑核、32GB、1440x900、zh-CN、US，网络报 3G（0.4～1.45Mbps、rtt 300～350），
 * 上报时页面在后台，三天里换着游戏、换着部署反复出现。90 核不是任何桌面 CPU 的线程数（云主机切出来的 CPU 集），
 * 数据中心出口又不可能只有 0.4Mbps —— 这是一台跑在美国机房、开着网络限速的抓取 / 测试机。
 * 它的模块请求被自己中止或拦下（同一时刻 fetch() 全都正常，见 src/services/moduleLinkRecovery.ts 的模块图证据），
 * 不是我们能修的故障，却每次都进了「加载失败」、发了飞书。
 *
 *   - bot（确认）：navigator.webdriver 为 true，或 UA 是爬虫 / 无头浏览器 / Lighthouse（与 SSE 拒绝爬虫是同一张表）；
 *   - suspect（疑似）：桌面设备报 64 个以上逻辑核（服务器 CPU）；窗口外框 0×0；语言列表为空。
 * 不看 IP、地区或语言：那些会误伤真人。疑似只是分组和不报警，现场照样保留，后台一个开关就能看到。
 */
export function classifyAutomation(diagnostics, { userAgent = '', device = '' } = {}) {
  const env = diagnostics?.env ?? {}
  const hints = Array.isArray(env.auto) ? env.auto : []
  const confirmed = []
  const suspected = []
  if (hints.includes('webdriver')) confirmed.push('automation.webdriver')
  if (isCrawlerUa(userAgent)) confirmed.push('automation.crawler_ua')
  if (device === 'desktop' && Number(env.cores) > 64) suspected.push('automation.server_cpu')
  if (hints.includes('no-outer')) suspected.push('automation.no_window')
  if (hints.includes('no-languages')) suspected.push('automation.no_languages')
  if (confirmed.length) return { cohort: 'bot', signals: [...confirmed, ...suspected] }
  if (suspected.length) return { cohort: 'suspect', signals: suspected }
  return { cohort: '', signals: [] }
}

/** 这份现场要不要叫人：自动化客户端、已自动恢复、刷新后结果未确认的都不发飞书、不报警、不让 AI 分诊 */
export function needsAttention(event, diagnostics) {
  // 运行中故障留在诊断页，避免触发启动故障告警和自动修补。
  if (event === 'recovered' || event === 'runtime_failed') return false
  if (diagnostics?.automation?.cohort) return false
  if (diagnostics?.recovery?.outcome === 'unconfirmed') return false
  // 慢启动并不等于故障。ROM / 启动资源近期仍有进度时保留现场供后台分析，
  // 但不把慢网和大包下载聚成故障告警；真正没有新进度的阶段仍会报警。
  const signals = diagnostics?.diagnosis?.signals
  if (event === 'slow_start' && Array.isArray(signals) && signals.some((signal) =>
    signal === 'progress.rom_downloading' || signal === 'progress.rom_dominated' || signal === 'progress.assets_loading')) return false
  return true
}

const DIAGNOSIS_CODES = new Set([
  'offline', 'network_http', 'network_failure', 'react_update_loop', 'page_asset', 'script_conflict', 'engine_asset', 'engine_assets', 'engine_load', 'core_download', 'rom_download', 'rom_integrity',
  'rom_invalid', 'bios_romset', 'bios_config', 'bios_download', 'webgl', 'memory', 'storage', 'input_api', 'wasm_runtime', 'runtime_trap',
  'timeout', 'j2me_upload', 'unsupported', 'unknown',
])
const CAPTURE_LEVELS = ['full', 'summary']
const SUMMARY_NOTES = ['missing', 'limited', 'invalid', 'save_failed', 'backfill']

/**
 * 最后一次加载进度离上报时刻在这个秒数以内，就算「还在动」。播放器每收到一份下载进度都会刷新它，
 * 8 MiB 分片在 3 Mbps 上也是几十毫秒就报一次，3 秒没动静才像停住。
 */
const LIVE_PROGRESS_S = 3

/**
 * 解析 startupProgressTrace（src/emulator/startupProgressTrace.ts）写的 snapshot 行。只取数字和标记，不保留原文。
 * 格式：「加载进度：阶段 rom，ROM 71.6MB/108.9MB，ROM 起于 0.6s，ROM 完成于 19.7s，平均 31.1Mbps，最后进度 19.9s」；
 * 这一行的 t 就是打包（上报）时刻。别的运行时也会往 snapshot 写现场，按前缀挑。
 */
export function readProgressSnapshot(logs) {
  const row = [...(Array.isArray(logs) ? logs : [])].reverse()
    .find((item) => item?.s === 'snapshot' && String(item?.m ?? '').startsWith('加载进度：阶段 '))
  if (!row) return null
  const text = String(row.m)
  const seconds = (label) => {
    const match = new RegExp(`${label} (\\d+(?:\\.\\d+)?)s`).exec(text)
    return match ? Number(match[1]) : null
  }
  const rom = /ROM (\d+(?:\.\d+)?)MB(?:\/(\d+(?:\.\d+)?)MB)?/.exec(text)
  return {
    phase: /^加载进度：阶段 (\w+)/.exec(text)?.[1] ?? '',
    atS: Number(row.t) / 1000,
    loadedMb: rom ? Number(rom[1]) : 0,
    totalMb: rom?.[2] ? Number(rom[2]) : 0,
    cached: text.includes('（缓存）'),
    streaming: text.includes('（流式）'),
    romStartS: seconds('ROM 起于'),
    romDoneS: seconds('ROM 完成于'),
    lastS: seconds('最后进度'),
  }
}

/** ROM 体积分档写进归组：大包（该做流式盘）和小包慢网（线路 / 并发问题）不是一类事 */
function romSizeArtifact(totalMb) {
  if (!(totalMb > 0)) return 'rom-size-unknown'
  if (totalMb < 16) return 'rom-lt16mb'
  if (totalMb < 64) return 'rom-16-64mb'
  if (totalMb < 256) return 'rom-64-256mb'
  return 'rom-ge256mb'
}

/**
 * 慢启动（20 秒还没出画面）只是一个时间点，不等于卡住。按进度快照区分几种情况
 * （2026-11-18 两份现场都被误标成「停滞」）：
 * - ROM 还在下、最后进度就在上报前一刻 → 没停，耗时由体积和带宽决定（诊断包 #1155：《MDK》114MB 普通 DOS 整包，
 *   第 19.9 秒仍以 31 Mbps 在下，却归进了「ROM 下载或流式读取停滞」）；
 * - ROM 刚下完、下载占了大半个 20 秒 → 慢的是 ROM 下载，后面的阶段才刚开始（#1156：《西游释厄传》21MB ROM
 *   单路串行下了 19.4 秒，第 19.7 秒进 assets，0.3 秒后上报，却归进了「模拟器依赖资源加载停滞」）；
 * - 引擎 / 资源阶段最后一次进度在上报前 3 秒内 → 加载仍在推进，不能因为尚未出画面就归成停滞；
 * - 其它（进度几秒没动、流式读盘、下完很久还在后面阶段）→ 维持原来按阶段的「停滞」归类。
 * 只看 slow_start：失败 / 超时的现场有自己的错误原文，不能被「还在动」盖掉。
 */
function diagnoseSlowStartProgress(event, logs, hit, downloadCompleteAtMs = null, elapsedMs = null) {
  if (event !== 'slow_start') return null
  const progress = readProgressSnapshot(logs)
  if (!progress || !Number.isFinite(progress.atS) || progress.atS <= 0) return null
  const { phase, atS, loadedMb, totalMb, romStartS, romDoneS, lastS } = progress
  // elapsedMs 与 ROM 时间都从播放器会话开始计算；snapshot 日志的 t 可能从稍晚创建的诊断尝试开始，不能混着比较。
  const progressAtS = elapsedMs != null && Number.isFinite(Number(elapsedMs)) && Number(elapsedMs) >= 0
    ? Number(elapsedMs) / 1000
    : atS
  const downloadCompleted = downloadCompleteAtMs !== null && downloadCompleteAtMs <= progressAtS * 1000
  const hasRecentProgress = lastS !== null && lastS <= progressAtS && progressAtS - lastS <= LIVE_PROGRESS_S
  if (phase === 'rom') {
    if (progress.cached || progress.streaming) return null
    if (!downloadCompleted && hasRecentProgress && (!totalMb || loadedMb < totalMb)) {
      return { ...hit('rom_download', 'ROM 仍在下载，进度正常（未停滞，耗时取决于体积与带宽）', 'rom_download', 'high', 'progress.rom_downloading'), artifact: romSizeArtifact(totalMb) }
    }
  }
  // 某些适配器的快照阶段仍留在 rom；漏斗已记录下载完成时，以时间线确认刚进入后续启动阶段。
  if ((phase !== 'rom' || downloadCompleted) && romStartS !== null && romDoneS !== null && progressAtS - romDoneS <= LIVE_PROGRESS_S && romDoneS - romStartS >= progressAtS / 2) {
    return { ...hit('rom_download', 'ROM 下载占去大半启动时间，后续阶段刚开始（未停滞）', 'rom_download', 'medium', 'progress.rom_dominated'), artifact: romSizeArtifact(totalMb) }
  }
  if ((phase === 'engine' || phase === 'assets') && hasRecentProgress) {
    // js-dos 的系统盘 / Sockdrive 会在 ROM 进度阶段之外继续推进；只看阶段名会把慢网误报成卡死。
    return { ...hit('engine_assets', '启动资源仍在加载，近期有进度（未停滞）', 'engine_asset', 'high', 'progress.assets_loading'), artifact: 'active-progress' }
  }
  return null
}

/**
 * 从一份已脱敏现场提取最可能的故障类别。只保存规则编号和固定标签，不把额外原文复制进诊断结论，
 * 避免归类字段绕开日志的脱敏边界；顺序按更具体、可行动的错误优先。
 */
export function diagnoseStartupFailure({ event, runtime, platform, detail, elapsedMs, diagnostics }) {
  const logs = Array.isArray(diagnostics?.logs) ? diagnostics.logs : []
  const resources = Array.isArray(diagnostics?.resources) ? diagnostics.resources : []
  const elapsedCandidate = elapsedMs ?? diagnostics?.attempt?.sinceStartMs
  const startedAtMs = elapsedCandidate !== undefined && elapsedCandidate !== null && Number.isFinite(Number(elapsedCandidate))
    ? Number(elapsedCandidate) : null
  // 非 HTML5 的 download_complete 只会在 ROM / 启动所需资源已到手后上报；HTML5 的同名事件仅代表 iframe 文档 load。
  // 慢启动现场里下载前的线路告警和旧 stage 不能盖过「已下载，正在启动」这个新事实。
  const downloadCompleteAtMs = event === 'slow_start' && runtime && runtime !== 'html5' && Array.isArray(diagnostics?.timeline)
    ? [...diagnostics.timeline].reverse().find((row) => row?.e === 'download_complete' &&
      (startedAtMs === null || !Number.isFinite(Number(row?.t)) || Number(row.t) <= startedAtMs))?.t ?? null
    : null
  const relevantLogs = downloadCompleteAtMs === null
    ? logs
    : logs.filter((row) => Number(row?.t) >= downloadCompleteAtMs)
  // 慢启动现场里的“某线路失败，切到备用线路”只说明这一条连接失败；备用线路仍可能成功完成 ROM。
  // #5349 的 ROM 已完整交给核心，随后迟到的 30 秒线路告警却抢在进度判断前把慢启动误标成 ROM 失败。
  // 只在 slow_start 排除明确带恢复动作的 ROM 线路告警；终态 failed / timeout 仍保留全部原始错误。
  const logsForDiagnosis = event === 'slow_start'
    ? relevantLogs.filter((row) => {
        const message = String(row?.m ?? '')
        const recoveredRomRoute = row?.l === 'warn' &&
          (row?.s === 'download' || /^\[download\]/i.test(message)) &&
          /\brom\b/i.test(message) && /(?:切换|改走|改用|备用|救援|重下|retry|fallback)/i.test(message)
        return !recoveredRomRoute
      })
    : relevantLogs
  const stageRow = [...relevantLogs].reverse().find((row) => row?.s === 'stage')
  const stageAtMs = Number.isFinite(Number(stageRow?.t)) ? Number(stageRow.t) : null
  // 失败包会带整局日志；旧的「下载核心」阶段不能代表十几分钟后的崩溃仍在下载。
  // 缺少阶段时间戳的旧包仍按原行为兼容，只有能证明阶段过期时才丢弃它。
  const stageIsFresh = startedAtMs === null || stageAtMs === null ||
    (startedAtMs >= stageAtMs && startedAtMs - stageAtMs <= 30_000)
  const stage = stageIsFresh ? stageRow?.m ?? '' : ''
  const hasPlayableMilestone = event === 'runtime_failed' || (event === 'failed' && Array.isArray(diagnostics?.timeline) &&
    diagnostics.timeline.some((row) =>
      (row?.e === 'game_playable' || row?.e === 'first_frame') &&
      (startedAtMs === null || !Number.isFinite(Number(row?.t)) || Number(row.t) <= startedAtMs)))
  const text = [detail, diagnostics?.reason, ...logsForDiagnosis.filter((row) => row?.s !== 'stage').map((row) => row?.m), stage]
    .filter(Boolean).join('\n').slice(-12_000).toLowerCase()
  const combined = `${text}\n${resources.map((row) => row?.n).filter(Boolean).join('\n')}`
  const has = (pattern) => pattern.test(text)
  const hit = (code, label, phase, confidence, signal) => ({ code, label, phase, confidence, signals: [signal] })

  const firstPartyPageAssetFailure = relevantLogs.some((row) => {
    if (row?.s !== 'resource' || row?.l !== 'error') return false
    const match = /^(?:script|link) 加载失败(?:\s*\|\s*|\s+)(.+)$/i.exec(String(row?.m ?? ''))
    if (!match || !/\.(?:js|css)(?:[?#\s]|$)/i.test(match[1])) return false
    const at = Number(row?.t)
    // start_click 之前的页面资源可能来自上一页，不能冒充本次开局失败；时间戳缺失的旧包仍能判域名。
    if (Number.isFinite(at) && (at < 0 || (startedAtMs !== null && at > startedAtMs + 1000))) return false
    const url = match[1].trim()
    if (/^\/(?:_cn\/)?assets\/[^?#\s]+\.(?:js|css)(?:[?#\s]|$)/i.test(url)) return true
    const host = url.replace(/^https?:\/\//i, '').split(/[\/?#\s]/, 1)[0].toLowerCase().replace(/:\d+$/, '')
    return host === '8bitgo.com' || host.endsWith('.8bitgo.com')
  })

  // React #185 是最大更新深度超限；这是页面失败的直接异常，优先于整页缓冲里的旧资源 / 运行时日志。
  if (has(/minified react error #185|maximum update depth exceeded|too many re-renders/i)) {
    return hit('react_update_loop', 'React 页面更新循环', 'page_render', 'high', 'error.react_update_loop')
  }

  // Ruffle 的 script onload 触发但播放器 API 不存在时，故障在运行时初始化；同局的 ROM URL 只是并行请求，不能把它归成 ROM 故障。
  if (has(/ruffle.{0,80}(?:未正确初始化|未正確初始化|did not initialize correctly|failed to initialize|ne s.{0,16}pas initialisé correctement|no se inicializó correctamente|wurde nicht korrekt initialisiert|non si è inizializzato correttamente|正しく初期化されていません)/i)) {
    return hit('engine_asset', 'Ruffle 运行时初始化失败', 'engine_asset', 'high', 'error.ruffle_init')
  }

  // 内容名只从自托管核心包名提取；不会把任意错误原文写进归组标签。
  const core = combined.match(/\b([a-z][a-z0-9_-]{0,30})-(?:legacy-)?wasm\.data\b/i)?.[1]?.toLowerCase() ?? ''
  const withCore = (result) => core ? { ...result, artifact: core } : result

  if (has(/out of memory|cannot allocate wasm|wasm memory.*(?:alloc|fail)|allocation failed|内存不足|无法分配.*内存/)) {
    return withCore(hit('memory', 'WebAssembly 内存分配失败', 'runtime', 'high', 'error.wasm_memory'))
  }
  if (platform === 'psx' && has(/wasm simd unsupported|webassembly simd (?:is )?(?:unsupported|not supported)|(?:wasm|webassembly )?simd (?:is )?(?:unsupported|not supported)|不支持.{0,40}(?:webassembly )?simd|(?:webassembly )?simd.{0,40}不支持/)) {
    return withCore(hit('unsupported', '浏览器或设备不支持 PS1 核心需要的 WebAssembly SIMD', 'browser', 'high', 'error.wasm_simd_unsupported'))
  }
  // Safari 的 WebGL context 丢失 / 恢复时，getParameter(VIEWPORT) 可返回 null；旧 PSP 胶水索引它会在游戏运行中崩溃。
  if (runtime === 'ppsspp' && has(/null is not an object.{0,120}prevviewport\s*\[\s*0\s*\]/)) {
    return hit('runtime_trap', 'PPSSPP 画布视口状态异常', 'runtime', 'high', 'error.ppsspp_viewport_null')
  }
  // 只有上下文已丢失时 getContextAttributes() 才返回 null（iPhone Safari《土豆兄弟》）；与「建不出 WebGL」分开归组。
  if (has(/getcontextattributes\(\)(?:\.antialias['"]?\)|\s+is null)|of null \(reading 'antialias'\)/)) {
    return hit('webgl', 'WebGL 上下文创建后已丢失', 'graphics', 'high', 'error.webgl_context_lost')
  }
  if (has(/glctx|webglcontextlost|webgl.*(?:unavailable|not supported|failed|error|could not|unable)|(?:failed|error|unable|cannot).*webgl|无法创建.*webgl|不支持.*webgl|webgl.*(?:失败|不可用)/)) {
    return hit('webgl', 'WebGL 初始化失败或不可用', 'graphics', 'high', 'error.webgl')
  }
  if (has(/(?:indexeddb|idbfs).*(?:error|failed|blocked|denied|unavailable|timeout)|(?:error|failed|blocked|denied|unavailable|timeout).*?(?:indexeddb|idbfs)|quotaexceeded|notreadableerror|storageerror|blob.{0,30}(?:read|reading|decode|读取).{0,30}(?:fail|error|失败)|(?:fail|failed|error|unable|cannot).{0,30}(?:read|reading|decode).{0,30}blob|存储.*(?:失败|不可用)/)) {
    return hit('storage', '浏览器存储或 Blob 读写失败', 'browser', 'high', 'error.storage')
  }
  if (has(/getgamepads|gamepad.*(?:securityerror|permission)|third-party iframes are not allowed|权限策略.*手柄/)) {
    return hit('input_api', '手柄接口被浏览器权限限制', 'browser', 'high', 'error.gamepad_permission')
  }
  // 旧版 IodineGBA 诊断仍可能被历史日志重放；新 GBA 路径统一用带 HLE BIOS 的 gbajs2-fix。
  // 保留旧错误分类，避免回看迁移前的故障记录时把平台 BIOS 问题误报成未知错误。
  if (platform === 'gba' && runtime === 'iodinegba' && has(/gba bios.{0,120}(?:16\s*kib|required|require|need|not configured|configure|missing|unrecognized|size|大小|配置|未配置|没有|可识别)/)) {
    return hit('bios_config', 'GBA 平台 BIOS 未配置或格式不符', 'platform_config', 'high', 'error.platform_bios_config')
  }
  // 只有必校验 ROM 被实际拦截才细分；可选清单的普通预警不代表 ROM 被阻断。
  // 先认清单无效，再认 ROM 内容损坏：两者日志都含“ROM 校验失败”，但修复方向完全不同。
  const invalidIntegrityManifest = has(/worker 返回的 sha-?256 清单(?:元数据|分块清单)无效|worker returned (?:invalid|malformed) sha-?256 manifest (?:metadata|blocks?)|清单版本与 rom 地址不一致|integrity manifest (?:metadata|blocks?).{0,24}(?:invalid|malformed)|(?:invalid|malformed).{0,30}(?:sha-?256 )?integrity manifest/)
  const unavailableRequiredIntegrityManifest = has(/本站要求校验此\s*rom\s*\/\s*bios，但\s*sha-?256\s*清单不可用|(?:required|mandatory).{0,80}(?:rom|bios).{0,80}(?:sha-?256|integrity).{0,80}(?:manifest|清单).{0,60}(?:unavailable|missing|不可用|缺失|timeout|超时)/)
  if (invalidIntegrityManifest || unavailableRequiredIntegrityManifest) {
    return hit('rom_integrity', 'ROM / BIOS 完整性清单无效或不可用，下载被安全校验拦截', 'rom_download', 'high',
      invalidIntegrityManifest ? 'error.rom_integrity_manifest_invalid' : 'error.rom_integrity_manifest')
  }
  // 旧版 EmulatorJS 曾从外部地址取 GBA BIOS；必须同时看到 BIOS 文件名和真实请求失败，不能把并行的网络告警误认成根因。
  const gbaBiosRequestFailed = runtime === 'emulatorjs' && platform === 'gba' && /gba_bios\.bin/i.test(combined) && (
    NETWORK_FAILURE_RE.test(text) || has(/failed to load.*bios|bios.*(?:download|fetch).{0,30}(?:failed|error)/) ||
    resources.some((row) => /gba_bios\.bin/i.test(String(row?.n ?? '')) && Number(row?.st) >= 400)
  )
  if (gbaBiosRequestFailed) {
    return hit('bios_download', 'GBA BIOS 文件请求失败', 'network', 'high', 'error.gba_bios_download')
  }
  // DOS ROM 已下载日志会留在整页诊断缓冲里，不能盖过 js-dos 依赖脚本自身的明确初始化错误。
  if (platform === 'dos' && has(/unable to init emulators\.js|unable to add emulators\.js|emulators is not defined/)) {
    return hit('engine_asset', 'js-dos 运行时依赖加载失败', 'engine_asset', 'high', 'error.jsdos_emulators_asset')
  }
  /*
    引擎 iframe 里别的脚本（多为浏览器扩展）先占了全局名，本站经典脚本的顶层声明撞上，整份不执行（2026-11-19 #1331 / #1334 / #1343：
    `Identifier 'debug' has already been declared`，旧 loader.js 的 const debug）。以前落到「启动流程超时」，看不出是环境冲突。
  */
  if (has(/identifier '[^']{1,60}' has already been declared|redeclaration of (?:let|const|var|class|function) |can't create duplicate (?:global )?variable|cannot declare a (?:let|const|class) variable twice/)) {
    return hit('script_conflict', '引擎脚本与页面里其它脚本（多为浏览器扩展）全局名冲突', 'browser', 'high', 'error.global_redeclaration')
  }
  if (has(/\[engine-script\] .{0,80}解析失败/)) {
    return hit('engine_asset', '模拟器引擎脚本解析失败', 'engine_asset', 'high', 'error.engine_script_syntax')
  }
  if (has(/failed to load (?:emulator(?:\.min)?\.js|loader\.js)|(?:emulator(?:\.min)?\.js|loader\.js).{0,40}(?:failed|not found|missing|404)|emulatorjs failed to load|failed to load emulatorjs/)) {
    return hit('engine_asset', '模拟器引擎入口加载失败', 'engine_asset', 'high', 'error.engine_asset')
  }
  if (has(/the emulator failed to load|failed to load the emulator|模拟器没能加载|模拟器加载失败|no se pudo cargar el emulador|émulateur n.{0,12}a pas pu se charger|emulator konnte nicht geladen werden|emulatore non si è caricato|エミュレーターを読み込めませんでした/)) {
    return hit('engine_load', '模拟器整体加载失败（具体环节待定位）', 'engine', 'low', 'error.engine_load')
  }
  if (has(/downloading engine files|download engine files|descargando archivos del motor|téléchargement des fichiers du moteur|engine-dateien werden geladen|download dei file del motore|エンジンのファイルをダウンロード|正在下载引擎资源|正在下載引擎資源/)) {
    return hit('engine_assets', '模拟器依赖资源加载停滞', 'engine_asset', 'medium', 'stage.engine_assets')
  }
  if (has(/loading chunk .{0,80} failed|chunkloaderror|failed to fetch dynamically imported module|importing a module script failed|does not provide an export named|import not found:/)) {
    return hit('page_asset', '页面懒加载模块导入失败', 'page_asset', 'high', 'error.lazy_module')
  }
  if (has(/unable to preload css for\s+\S+\.css(?:\b|\s|\)|$)/i)) {
    return hit('page_asset', '页面懒加载样式资源加载失败', 'page_asset', 'high', 'error.lazy_css')
  }
  if (firstPartyPageAssetFailure) {
    return hit('page_asset', '页面脚本或样式资源加载失败', 'page_asset', 'high', 'error.page_asset')
  }
  if (has(/romset is unknown|missing bios|bios.*(?:missing|缺少)|缺少.*(?:bios|rom)|romdata.*(?:failed|error|missing)|(?:failed|error|missing).*romdata/)
    || (platform === 'arcade' && has(/missing files|缺少文件/))) {
    return hit('bios_romset', '街机 ROM 集、成员或 BIOS 不匹配', 'content_config', 'high', 'error.romset_or_bios')
  }
  if (has(/table index is out of bounds|runtimeerror:.*(?:out of bounds|unreachable)|index out of bounds/)) {
    return withCore(hit('runtime_trap', '模拟器运行时陷阱（ROM / 核心原因待确认）', 'runtime', 'medium', 'error.runtime_trap'))
  }
  // 完整性校验明确读到 0 字节时，已证明本次响应为空，但不能据此说 ROM 本身损坏；保留下载层结论。
  if (has(/(?:rom|bios).{0,100}(?:长度不符|响应长度不符|下载长度不符|length mismatch).{0,120}(?:实际|received|got|actual)\s*[:：]?\s*0(?:\s*(?:字节|bytes?))?/i) &&
      has(/sha-?256|integrity|完整性|校验失败/)) {
    return hit('rom_integrity', 'ROM / BIOS 响应为 0 字节，完整性校验已拦截', 'rom_download', 'high', 'error.rom_integrity_empty')
  }
  if (has(/rom 地址返回了网页|rom 地址返回网页|服务器返回.{0,40}网页.{0,40}rom|伺服器回傳.{0,40}網頁.{0,40}rom|server returned a web page instead of a rom|page web au lieu d.{0,24}rom|webseite statt einer rom|página web en lugar de una rom|pagina web invece di una rom|ウェブページを返しました/i)) {
    return hit('rom_download', 'ROM 响应是网页而不是游戏文件（对象或传输原因待确认）', 'rom_download', 'medium', 'error.rom_html_response')
  }
  if (has(/invalid rom|corrupt rom|rom checksum|unknown mapper|unsupported mapper|rom.*(?:truncated|malformed)|rom.*(?:损坏|校验失败|格式错误)/)) {
    return hit('rom_invalid', 'ROM 内容或映射格式异常', 'content', 'high', 'error.rom_format')
  }
  // 单独的「下载游戏核心」是阶段文字，不是错误；只认明确的失败措辞，避免旧 stage 污染晚发故障。
  if (has(/(?:failed to (?:load|download)|error (?:downloading|loading)) (?:the )?(?:game )?core|failed to load.*核心|(?:core|核心).{0,24}(?:download|load|loading|下载|加载).{0,16}(?:failed|error|失败|错误)|(?:下载游戏核心|核心下载|核心加载).{0,12}(?:失败|错误)/)) {
    return withCore(hit('core_download', '模拟器核心下载或加载失败', 'core_download', 'high', 'error.core_download'))
  }
  if (has(/error loading emulatorjs runtime|runtimeerror|compileerror|ejs_runtime|instantiate(?:streaming)?|wasm.*(?:error|failed|unavailable|memory|instantiate)|(?:error|failed|unavailable).*wasm/)) {
    return withCore(hit('wasm_runtime', '模拟器核心初始化或运行时异常', hasPlayableMilestone ? 'runtime' : 'core_init', 'medium', 'error.wasm_runtime'))
  }
  // PSP 挂盘请求的 5 分钟是无进展时限；只有错误原文和最后快照都确认处于流式读盘时才细分，
  // 避免把核心下载、整包下载或其它 PPSSPP 超时误说成 ROM 故障。
  if (runtime === 'ppsspp' && has(/ppsspp 响应超时/) && /psp 现场：模式 stream/i.test(text) && /正在流式读取游戏/i.test(text)) {
    return hit('rom_download', 'PSP 光盘流式读取无进展超时', 'rom_download', 'medium', 'error.ppsspp_stream_timeout')
  }
  // 进度快照的 t 与漏斗时间线可能有轻微时钟偏移；快照正文自带 ROM / 进度时长，不能因 download_complete 的 t 较大而过滤掉。
  const slowProgress = diagnoseSlowStartProgress(event, logs, hit, downloadCompleteAtMs, startedAtMs)
  if (slowProgress) return slowProgress
  if (has(/加载进度：阶段 rom|loading progress: phase rom/) && downloadCompleteAtMs === null) {
    return hit('rom_download', 'ROM 下载或流式读取停滞', 'rom_download', 'medium', 'stage.rom')
  }
  if (has(/加载进度：阶段 (?:engine|assets)|loading progress: phase (?:engine|assets)/)) {
    return hit('engine_assets', '模拟器依赖资源加载停滞', 'engine_asset', 'medium', 'stage.engine_assets')
  }
  if (has(/加载进度：阶段 starting|loading progress: phase starting/)) {
    if (runtime === 'html5' || platform === 'html5') {
      // HTML5 的 starting 在挂载 iframe 前就会记录；只有 iframe_load / download_complete 能证明入口文档已到。
      // 诊断包 #4154 只有 start_click → timeout，不能误写成“页面已加载”，也不能据此猜是哪条跨域请求卡住。
      const html5DocumentLoaded = Array.isArray(diagnostics?.timeline) && diagnostics.timeline.some((row) =>
        row?.e === 'iframe_loaded' || row?.e === 'download_complete')
      if (!html5DocumentLoaded) {
        return hit('timeout', 'HTML5 游戏入口页面未确认加载', 'startup', 'medium', 'stage.html5_entry_pending')
      }
      return hit('timeout', '网页游戏页面已加载，但尚未确认可玩', 'startup', 'medium', 'stage.html5_starting')
    }
    return withCore(hit('timeout', 'ROM 完成后模拟器启动停滞', 'core_init', 'medium', 'stage.starting'))
  }
  /*
    J2ME 本地游戏要先临时上传，上传失败会走同一条 failed 漏斗；同页并行探测的 `/integrity`
    也可能恰好返回 503。Resource Timing 是整页缓冲，不能让这个旁路请求盖过错误摘要里明确的上传失败。
  */
  const reasonText = [detail, diagnostics?.reason].filter(Boolean).join('\n').toLowerCase()
  const j2meUploadFailed = event === 'failed' && runtime === 'j2me' &&
    /(?:could not upload your java game|no se pudo subir tu juego java|impossibile caricare il tuo gioco java|dein java-spiel konnte nicht hochgeladen werden|impossible d'envoyer ton jeu java|java ゲームのアップロードに失敗|本地 java 游戏上传失败|本機 java 遊戲上傳失敗)/i.test(reasonText) &&
    NETWORK_FAILURE_RE.test(reasonText)
  if (j2meUploadFailed) {
    return hit('j2me_upload', 'Java 本地游戏上传请求失败', 'network', 'high', 'error.j2me_upload')
  }
  // 备用 JVM 的缺类是运行时兼容性问题；同一开局里预热 ROM 的 EdgeOne 502 可能只是失败后改走源站，不能盖过明确的 API 链接错误。
  const j2meMissingApi = event === 'failed' && runtime === 'j2me' &&
    has(/(?:noclassdeffounderror|classnotfoundexception)\s*[:：]?\s*javax\.(?:microedition\.m3g|wireless\.messaging)(?:[.$/]\w+)?/i)
  if (j2meMissingApi) {
    return hit('unsupported', 'Java ME 游戏使用了当前运行时不支持的 API', 'runtime', 'high', 'error.j2me_api_unsupported')
  }
  /*
    Resource Timing 是整页缓冲，不是本次点击专属。错误请求只有发生在开局附近才参与归因；
    否则像 Clarity 数分钟前的 400 会盖过当前真正的 React / 引擎错误。近期第三方请求只能作中把握度线索，
    不能冒充本站 ROM、核心或页面脚本的明确失败。
  */
  const failedResource = [...resources].reverse().find((row) => {
    if (Number(row?.st) < 400 || !/^(?:fetch|xmlhttprequest|script|link|other)$/i.test(String(row?.i ?? ''))) return false
    if (!Number.isFinite(Number(row?.at)) || Number(row.at) < -30_000) return false
    if (downloadCompleteAtMs !== null && Number(row.at) < downloadCompleteAtMs) return false
    return true
  })
  const failedHost = String(failedResource?.n ?? '').split('/')[0].toLowerCase()
  const failedFirstParty = failedHost === '8bitgo.com' || failedHost.endsWith('.8bitgo.com')
  const failedPath = String(failedResource?.n ?? '').replace(/^https?:\/\/[^/]+/i, '').replace(/^[^/]+(?=\/)/, '')
  if (failedResource && failedFirstParty && Number(failedResource.st) === 400 &&
      /^\/j2me\/jar\//i.test(failedPath)) {
    return { ...hit('network_http', 'J2ME 游戏 JAR 请求返回 HTTP 400', 'network', 'medium', 'resource.j2me_jar_http_400'), artifact: 'http-400' }
  }
  if (failedResource && failedFirstParty && /\[ROM\]|\/roms\//i.test(String(failedResource.n ?? ''))) {
    return { ...hit('rom_download', 'ROM 请求返回 HTTP 错误', 'rom_download', 'high', 'resource.rom_http_status'), artifact: `http-${Number(failedResource.st)}` }
  }
  if (failedResource && failedFirstParty && /emulatorjs|wasm\.data/i.test(String(failedResource.n ?? ''))) {
    return withCore(hit('core_download', '模拟器核心请求返回 HTTP 错误', 'core_download', 'high', 'resource.core_http_status'))
  }
  const failedResourceAt = Number(failedResource?.at)
  const pageAssetFailedDuringAttempt = Number.isFinite(failedResourceAt) && failedResourceAt >= 0 &&
    (startedAtMs === null || failedResourceAt <= startedAtMs + 1000)
  if (failedResource && failedFirstParty && pageAssetFailedDuringAttempt &&
    /^(?:script|link)$/i.test(String(failedResource.i ?? '')) && /\.(?:js|css)$/i.test(String(failedResource.n ?? ''))) {
    return hit('page_asset', '页面脚本或样式资源请求返回 HTTP 错误', 'page_asset', 'high', 'resource.page_asset_status')
  }
  if (failedResource) {
    return { ...hit('network_http', '资源请求返回 HTTP 错误（与本次故障的关系待确认）', 'network', 'medium', 'resource.http_status'), artifact: `http-${Number(failedResource.st)}` }
  }
  if (has(/rom download|rom.*(?:下载失败|线路失败|分片.*失败|仍在下载)|仍在下载 rom|正在下载(?: rom|游戏)|正在下載(?: rom|遊戲)|downloading (?:the )?(?:game|rom)|download(?:ing)? (?:del gioco|the game)|descargando (?:el )?(?:juego|la rom)|téléchargement (?:du jeu|de la rom)|spiel wird heruntergeladen|ゲームをダウンロード/)) {
    return hit('rom_download', 'ROM 下载或读取失败', 'rom_download', 'medium', 'error.rom_download')
  }
  if (diagnostics?.env?.online === false) return hit('offline', '浏览器报告设备离线', 'network', 'medium', 'environment.offline')
  if (NETWORK_FAILURE_RE.test(text)) {
    return hit('network_failure', '网络请求失败', 'network', 'medium', 'error.network')
  }

  if (downloadCompleteAtMs !== null) {
    return hit('timeout', 'ROM 已下载，仍在等待游戏可玩状态', 'startup', 'medium', 'event.timeout')
  }

  if (event === 'timeout' && (runtime === 'html5' || platform === 'html5')) {
    // HTML5 现场可能缺少 starting 阶段日志，但 iframe 的 load 漏斗事件仍能说明入口文档是否到达。
    // 只按这个可观测边界归类：没有 iframe_loaded 时不能猜成具体 CDN、脚本或游戏代码故障。
    const html5DocumentLoaded = Array.isArray(diagnostics?.timeline) && diagnostics.timeline.some((row) =>
      row?.e === 'iframe_loaded' || row?.e === 'download_complete')
    if (!html5DocumentLoaded) {
      return hit('timeout', 'HTML5 游戏入口页面未确认加载', 'startup', 'medium', 'stage.html5_entry_pending')
    }
    return hit('timeout', '网页游戏页面已加载，但尚未确认可玩', 'startup', 'medium', 'stage.html5_starting')
  }

  const lastStage = stage.toLowerCase()
  if (/rom/.test(lastStage) && /download|下载|讀取|读取|descarg|télécharg|herunterlad|ダウンロード/.test(lastStage)) {
    return hit('rom_download', 'ROM 下载或读取停滞', 'rom_download', 'medium', 'stage.rom')
  }
  if (/core|核心|núcleo|noyau|kern|コア/.test(lastStage) && /download|下载|decompress|解压|descarg|télécharg|herunterlad|ダウンロード/.test(lastStage)) {
    return withCore(hit('core_download', '模拟器核心下载或解压停滞', 'core_download', 'medium', 'stage.core'))
  }
  if (event === 'timeout' || has(/timeout|timed out|超时|stalled|卡住|没有启动进度|loading got stuck at|carga se ha quedado atascada|chargement est bloqué|das laden hängt|読み込みが.{0,12}止まり|載入在.{0,12}停住|加载在.{0,12}停住/)) {
    return hit('timeout', '启动流程超时或停滞', 'startup', 'medium', 'event.timeout')
  }
  if (has(/unsupported|not supported|不支持|无法运行此格式/)) {
    return hit('unsupported', '当前核心或浏览器不支持该功能', 'configuration', 'low', 'error.unsupported')
  }
  return hit('unknown', '原因未能自动识别', 'unknown', 'low', 'no_specific_signal')
}

/**
 * 按白名单重建整个诊断包：未知字段一律丢弃，字符串逐个脱敏截短，数组限长。
 * 客户端发什么都不能原样进库。
 */
export function normalizeDiagnostics(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const capture = raw.capture && typeof raw.capture === 'object' ? raw.capture : {}
  const captureLevel = pick(capture.level, CAPTURE_LEVELS, 'full')
  const summary = captureLevel === 'summary'
  const env = raw.env && typeof raw.env === 'object' ? raw.env : {}
  const net = env.net && typeof env.net === 'object' ? env.net : null
  const attempt = raw.attempt && typeof raw.attempt === 'object' ? raw.attempt : {}
  const out = {
    v: 1,
    capture: {
      level: captureLevel,
      ...(summary && SUMMARY_NOTES.includes(capture.note) ? { note: capture.note } : {}),
    },
    build: summary ? '' : scrub(raw.build, 40).replace(/[^\w.-]/g, ''),
    reason: scrub(raw.reason, 600),
    env: summary ? null : {
      mem: num(env.mem, 0, 1024),
      cores: num(env.cores, 0, 256),
      net: net ? {
        type: scrub(net.type, 8).replace(/[^\w-]/g, ''),
        downlink: num(net.downlink, 0, 10_000),
        rtt: num(net.rtt, 0, 60_000),
        saveData: Boolean(net.saveData),
      } : null,
      screen: scrub(env.screen, 24).replace(/[^\dx@.]/g, ''),
      touch: int(env.touch, 0, 32),
      lang: scrub(env.lang, 16).replace(/[^\w-]/g, ''),
      coi: Boolean(env.coi),
      sab: Boolean(env.sab),
      bits: pick(env.bits, ['32', '64'], null),
      online: env.online !== false,
      hiddenMs: int(env.hiddenMs, 0),
      visible: env.visible !== false,
      auto: [...new Set(arr(env.auto, 6).filter((hint) => AUTOMATION_HINTS.includes(hint)))],
    },
    attempt: summary ? { index: 0, sinceStartMs: 0 } : {
      index: int(attempt.index, 0, 1000),
      sinceStartMs: int(attempt.sinceStartMs, 0),
    },
    // 这一局生效着的 AI 临时修补 id（shared/hotfix.js）。自动撤销与「修补后还失败多少」靠它统计
    hotfixes: [...new Set(arr(raw.hotfixes, 8).map((id) => String(id ?? '')).filter((id) => /^\d{1,12}$/.test(id)))],
    timeline: arr(raw.timeline, 40).map((row) => ({
      t: int(row?.t),
      e: scrub(row?.e, 24).replace(/[^\w-]/g, ''),
    })).filter((row) => row.e),
    // 日志留最后 60 行：越靠近失败的越有用，运行时现场快照也在最后
    logs: (summary ? [] : (Array.isArray(raw.logs) ? raw.logs.slice(-60) : [])).map((row) => ({
      t: int(row?.t),
      s: scrub(row?.s, 16).replace(/[^\w-]/g, ''),
      l: pick(row?.l, ['error', 'warn', 'log', 'info'], 'log'),
      m: scrub(row?.m, 300),
    })).filter((row) => row.m),
    resources: (summary ? [] : arr(raw.resources, 30)).map((row) => ({
      n: scrub(row?.n, 120),
      i: scrub(row?.i, 16).replace(/[^\w-]/g, ''),
      at: int(row?.at),
      d: int(row?.d, 0),
      tx: int(row?.tx, 0, 4_000_000_000),
      sz: int(row?.sz, 0, 4_000_000_000),
      st: int(row?.st, 0, 999),
      p: scrub(row?.p, 12).replace(/[^\w./-]/g, ''),
      ...(typeof row?.workerMs === 'number' && Number.isFinite(row.workerMs)
        ? { workerMs: num(row.workerMs, 0, 600_000) }
        : {}),
      ...(row?.edgeCache === 'HIT' || row?.edgeCache === 'MISS' ? { edgeCache: row.edgeCache } : {}),
    })).filter((row) => row.n),
  }
  const recovery = raw.recovery && typeof raw.recovery === 'object' ? raw.recovery : null
  if (recovery && RECOVERY_OUTCOMES.includes(recovery.outcome)) {
    out.recovery = {
      outcome: recovery.outcome,
      via: pick(recovery.via, ['reload', 'origin'], 'reload'),
      afterMs: int(recovery.afterMs, 0),
      ...(recovery.previous ? { previous: scrub(recovery.previous, 200) } : {}),
    }
  }
  // 服务端判的来源；入库时 recordStartupDiagnostics 会按现场重算覆盖，这里只是读回历史数据时保留
  const automation = raw.automation && typeof raw.automation === 'object' ? raw.automation : null
  if (automation && COHORTS.includes(automation.cohort)) {
    out.automation = {
      cohort: automation.cohort,
      signals: arr(automation.signals, 6).map((signal) => scrub(signal, 40).replace(/[^\w.-]/g, '')).filter(Boolean),
    }
  }
  const diagnosis = raw.diagnosis && typeof raw.diagnosis === 'object' ? raw.diagnosis : null
  if (diagnosis) {
    out.diagnosis = {
      code: pick(diagnosis.code, [...DIAGNOSIS_CODES], 'unknown'),
      label: scrub(diagnosis.label, 80),
      phase: scrub(diagnosis.phase, 24).replace(/[^\w-]/g, ''),
      confidence: pick(diagnosis.confidence, ['high', 'medium', 'low'], 'low'),
      signals: arr(diagnosis.signals, 6).map((signal) => scrub(signal, 40).replace(/[^\w.-]/g, '')).filter(Boolean),
      ...(typeof diagnosis.artifact === 'string' && /^[a-z0-9_.-]{1,64}$/i.test(diagnosis.artifact)
        ? { artifact: diagnosis.artifact.toLowerCase() }
        : {}),
    }
  }
  while (JSON.stringify(out).length > PAYLOAD_MAX_BYTES && (out.logs.length || out.resources.length)) {
    if (out.logs.length > 10 || !out.resources.length) out.logs.shift()
    else out.resources.pop()
  }
  return out
}

/** 空对象或只有默认值的包不算完整现场；路由应将其明确降级为摘要。 */
export function hasUsefulDiagnostics(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  if (typeof raw.reason === 'string' && raw.reason.trim()) return true
  if (['timeline', 'logs', 'resources'].some((key) => Array.isArray(raw[key]) && raw[key].length > 0)) return true
  const env = raw.env && typeof raw.env === 'object' ? raw.env : {}
  return ['mem', 'cores', 'screen', 'lang', 'bits'].some((key) => env[key] !== null && env[key] !== undefined && env[key] !== '')
    || Boolean(env.net && typeof env.net === 'object' && (env.net.type || env.net.downlink || env.net.rtt))
}

/** 失败现场缺失时只补漏斗事件已有的安全摘要，不伪造浏览器环境、版本或细节日志。 */
async function summaryDiagnosticsFor(event, note) {
  let timeline = []
  try {
    const rows = await query(
      `SELECT event, elapsed_ms
         FROM game_startup_events
        WHERE visit_id = ? AND attempt_id = ?
        ORDER BY elapsed_ms ASC, id ASC
        LIMIT 40`,
      [event.visitId, event.attemptId],
    )
    timeline = rows
      .filter((row) => row.event && row.elapsed_ms !== null && row.elapsed_ms !== undefined)
      .map((row) => ({ t: Number(row.elapsed_ms), e: String(row.event) }))
  } catch (error) {
    // 摘要仍可用漏斗事件本身入库；时间线查询失败不能让整个现场再次丢失。
    console.warn('[startup] 摘要时间线读取失败：', error?.message || error)
  }
  if (!timeline.length && Number.isFinite(Number(event.elapsedMs))) {
    timeline.push({ t: Number(event.elapsedMs), e: event.event })
  }
  return {
    capture: { level: 'summary', note: SUMMARY_NOTES.includes(note) ? note : 'missing' },
    reason: scrub(event.detail || '', 600),
    env: null,
    attempt: { index: 0, sinceStartMs: 0 },
    timeline,
    logs: [],
    resources: [],
  }
}

/**
 * 从 User-Agent 归出「浏览器 + 大版本」「系统」「设备类型」三个粗粒度字段，原始 UA 不落库。
 * 实现挪到 shared/user-agent.js：AI 临时修补（shared/hotfix.js）要在浏览器里按同一套规则判断
 * 「这条修补管不管我」，两边各写一份迟早会分家。这里保留导出，旧的 import 与测试照常用。
 */
export { classifyUserAgent } from '../../shared/user-agent.js'

/**
 * 归类用的「错误特征」：把会变的部分（数字、百分比、引号里的内容、十六进制）抹掉，
 * 同一类故障才能合并成一组。慢启动没有错误原文，用最后停在的加载阶段代替。
 */
const COHORT_TEXT = { bot: '自动化客户端', suspect: '疑似自动化' }
const RECOVERY_TEXT = { unconfirmed: '自动刷新后未确认', failed_again: '自动刷新后再次失败' }

/** 新规则只覆盖证据更具体的旧结论；历史现场证据不够时保留原诊断，避免回填造成降级或误归因。 */
function diagnosisEvidencePriority(diagnosis) {
  const signal = diagnosis?.signals?.[0] ?? ''
  const exact = {
    // 清单元数据异常可直接指向校验服务，优先于旧版把“ROM 校验失败”粗分成内容损坏的结论。
    'error.rom_integrity_manifest_invalid': 120,
    'error.wasm_simd_unsupported': 115,
    'error.rom_integrity_empty': 115,
    'error.rom_integrity_manifest': 110,
    'error.gba_bios_download': 110,
    'error.ppsspp_stream_timeout': 105,
    'error.ppsspp_viewport_null': 95,
    'resource.j2me_jar_http_400': 95,
    'error.j2me_upload': 95,
    'error.j2me_api_unsupported': 100,
    'error.global_redeclaration': 100,
    'error.platform_bios_config': 100,
    'error.romset_or_bios': 100,
    'error.core_download': 85,
    'error.rom_download': 80,
    'error.network': 45,
    'resource.rom_http_status': 90,
    'resource.core_http_status': 90,
    'resource.page_asset_status': 90,
    'resource.http_status': 50,
    'event.timeout': 10,
    no_specific_signal: 0,
  }
  if (Object.hasOwn(exact, signal)) return exact[signal]
  if (signal.startsWith('error.')) return 85
  if (signal.startsWith('resource.')) return 75
  if (signal.startsWith('progress.')) return 55
  if (signal.startsWith('stage.')) return 35
  return 0
}

/** 仅在当前规则给出更强证据时重算旧诊断；归组签名和展示结论必须使用同一份现场。 */
export function reclassifyStartupDiagnostic(row) {
  let payload = row?.payload
  if (typeof payload === 'string') {
    try {
      payload = JSON.parse(payload)
    } catch {
      return null
    }
  }
  const diagnostics = normalizeDiagnostics(payload)
  if (!diagnostics) return null
  const current = diagnoseStartupFailure({
    event: row.event,
    runtime: row.runtime,
    platform: row.platform,
    elapsedMs: row.elapsedMs,
    detail: diagnostics.reason,
    diagnostics,
  })
  if (diagnostics.diagnosis && diagnosisEvidencePriority(current) <= diagnosisEvidencePriority(diagnostics.diagnosis)) return null
  diagnostics.diagnosis = current
  const { signature, text } = errorSignature({
    event: row.event,
    runtime: row.runtime,
    platform: row.platform,
    detail: diagnostics.reason,
    diagnostics,
  })
  return { diagnostics, signature, signatureText: text }
}

/**
 * 归组时把「来源」「刷新后结论」也算进特征：自动化客户端、刷新后未确认、刷新后又坏的现场各成一组，
 * 不和第一次就停在兜底页的真实玩家混在一起（2026-11-19）。普通访客的特征与以前完全一样，历史分组不受影响。
 */
function signatureQualifiers(diagnostics) {
  const cohort = diagnostics?.automation?.cohort ?? ''
  const outcome = diagnostics?.recovery?.outcome ?? ''
  const key = [cohort && `cohort:${cohort}`, RECOVERY_TEXT[outcome] ? `recovery:${outcome}` : ''].filter(Boolean).join('|')
  const text = [COHORT_TEXT[cohort], RECOVERY_TEXT[outcome]].filter(Boolean).join(' · ')
  return { key, text }
}

export function errorSignature({ event, runtime, platform, detail, diagnostics }) {
  const qualifiers = signatureQualifiers(diagnostics)
  const base = baseErrorSignature({ event, runtime, platform, detail, diagnostics })
  if (!qualifiers.key) return base
  return {
    signature: createHash('sha1').update(`${base.signature}|${qualifiers.key}`).digest('hex').slice(0, 16),
    text: `${base.text} · ${qualifiers.text}`.slice(0, 200),
  }
}

function baseErrorSignature({ event, runtime, platform, detail, diagnostics }) {
  const diagnosis = diagnostics?.diagnosis ?? diagnoseStartupFailure({ event, runtime, platform, detail, diagnostics })
  if (diagnosis.code !== 'unknown') {
    const stage = event === 'slow_start'
      ? scrub([...((diagnostics?.logs ?? []))].reverse().find((row) => row?.s === 'stage')?.m ?? '', 120)
        .replace(/\d+(?:[.,]\d+)?/g, '#').replace(/\s+/g, ' ').trim()
      : ''
    const key = [diagnosis.artifact, stage ? `停在：${stage}` : ''].filter(Boolean).join(' · ')
    const text = `${event} · ${runtime || 'unknown'} · ${diagnosis.label}${key ? ` · ${key}` : ''}`
    const signature = createHash('sha1').update(`${event}|${runtime || 'unknown'}|${diagnosis.code}|${diagnosis.artifact ?? ''}|${stage}`).digest('hex').slice(0, 16)
    return { signature, text: text.slice(0, 200) }
  }
  let basis = String(detail ?? '')
  if (event === 'slow_start' || !basis) {
    const stage = [...(diagnostics?.logs ?? [])].reverse().find((row) => row.s === 'stage')?.m
    basis = stage ? `停在：${stage}` : basis || '无错误原文'
  }
  const normalized = scrub(basis, 400)
    .replace(/0x[\da-f]+/gi, '0x#')
    .replace(/\b[\da-f]{8,}\b/gi, '#')
    .replace(/[\d]+(?:[.,]\d+)?/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180)
  const safeNormalized = normalized.replace(/(["'«「“])[^"'»」”]{1,80}(["'»」”])/g, '$1…$2')
  const text = `${event} · ${runtime || 'unknown'} · ${safeNormalized}`
  const signature = createHash('sha1').update(text).digest('hex').slice(0, 16)
  return { signature, text: text.slice(0, 200) }
}

let nextCleanupAt = 0
function scheduleCleanup() {
  const now = Date.now()
  if (now < nextCleanupAt) return
  nextCleanupAt = now + 6 * 60 * 60_000
  void query(`DELETE FROM game_startup_diagnostics WHERE created_at < UTC_TIMESTAMP() - INTERVAL ${DIAGNOSTICS_RETENTION_DAYS} DAY`)
    .catch((error) => console.warn('[startup] 清理过期诊断包失败：', error?.message || error))
}

let missingTableWarned = false
let hotfixColumnMissing = false
let cohortColumnMissing = false

/**
 * 写一份诊断包。调用方已经写好了漏斗事件（同一个 visit/attempt/event 唯一键挡重放）。
 * 任何失败都只记日志：诊断是锦上添花，不能让漏斗接口 500。
 */
export async function recordStartupDiagnostics(slug, event, rawDiagnostics, {
  country = 'XX', userAgent = '', summaryNote = '', suppressSideEffects = false, occurredAt = null,
} = {}) {
  if (!DIAGNOSTIC_EVENTS.has(event?.event)) return false
  const input = rawDiagnostics ?? (summaryNote ? await summaryDiagnosticsFor(event, summaryNote) : null)
  const diagnostics = normalizeDiagnostics(input)
  if (!diagnostics) return false
  // 分类在服务端按白名单现场重算，避免客户端自行声明故障类型导致归组失真。
  diagnostics.diagnosis = diagnoseStartupFailure({ ...event, runtime: event.runtime, diagnostics })
  const { browser, os, device } = classifyUserAgent(userAgent)
  // 来源同样由服务端判：原始 UA 只在这一刻用来认爬虫，不落库
  diagnostics.automation = classifyAutomation(diagnostics, { userAgent, device })
  // 刷新后的结论只认兜底页那一类（runtime page）；别的运行时不会带，带了也不信
  if (event.runtime !== 'page') delete diagnostics.recovery
  while (JSON.stringify(diagnostics).length > PAYLOAD_MAX_BYTES && (diagnostics.logs.length || diagnostics.resources.length)) {
    if (diagnostics.logs.length > 10 || !diagnostics.resources.length) diagnostics.logs.shift()
    else diagnostics.resources.pop()
  }
  const { signature, text } = errorSignature({ ...event, diagnostics })
  const hotfixIds = diagnostics.hotfixes.join(',')
  const cohort = diagnostics.automation.cohort
  const values = [
    event.visitId, event.attemptId, event.event, event.runtime, event.platform,
    /^[A-Z]{2}$/.test(country) ? country : 'XX', event.elapsedMs,
    signature, text, browser.slice(0, 40), os.slice(0, 40), device,
    JSON.stringify(diagnostics),
  ]
  try {
    let result
    if (!cohortColumnMissing && !hotfixColumnMissing) {
      try {
        result = await query(
          `INSERT IGNORE INTO game_startup_diagnostics
             (game_id, visit_id, attempt_id, event, runtime, platform, country, elapsed_ms,
              signature, signature_text, browser, os, device, payload, hotfix_ids, cohort)
           SELECT id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
             FROM games
            WHERE slug = ? AND hidden = 0
            LIMIT 1`,
          [...values, hotfixIds, cohort, slug],
        )
      } catch (error) {
        // 先上代码、后跑迁移：缺 cohort 列时退回上一版写法（来源仍在 payload 里，只是后台默认不能按它过滤）
        if (error?.code !== 'ER_BAD_FIELD_ERROR') throw error
        cohortColumnMissing = true
        console.warn('[startup] game_startup_diagnostics 缺 cohort 列，后台暂时不能默认隐藏自动化客户端 —— cd server && npm run migrate')
      }
    }
    if (!result && !hotfixColumnMissing) {
      try {
        result = await query(
          `INSERT IGNORE INTO game_startup_diagnostics
             (game_id, visit_id, attempt_id, event, runtime, platform, country, elapsed_ms,
              signature, signature_text, browser, os, device, payload, hotfix_ids)
           SELECT id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
             FROM games
            WHERE slug = ? AND hidden = 0
            LIMIT 1`,
          [...values, hotfixIds, slug],
        )
      } catch (error) {
        // 先上代码、后跑迁移：缺 hotfix_ids 列时退回旧写法，诊断包照存（只是统计不到修补效果）
        if (error?.code !== 'ER_BAD_FIELD_ERROR') throw error
        hotfixColumnMissing = true
        console.warn('[startup] game_startup_diagnostics 缺 hotfix_ids 列，AI 修补的效果统计 / 自动撤销暂停 —— cd server && npm run migrate')
      }
    }
    if (!result) {
      result = await query(
        `INSERT IGNORE INTO game_startup_diagnostics
           (game_id, visit_id, attempt_id, event, runtime, platform, country, elapsed_ms,
            signature, signature_text, browser, os, device, payload)
         SELECT id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
           FROM games
          WHERE slug = ? AND hidden = 0
          LIMIT 1`,
        [...values, slug],
      )
    }
    scheduleCleanup()
    const inserted = Number(result?.affectedRows ?? 0) > 0
    /*
      回填（scripts/backfill-startup-diagnostics.mjs）补的是几天前的故障：created_at 必须是漏斗事件当时的时间。
      2026-11-21 第一次回填没传，1150 条旧现场全写成了回填那一刻 —— 后台「最近出现」全挤在同一分钟，
      按时间窗的聚集报警 / AI 分诊 / 30 天清理也都跟着错。只在真插进去时改，且只接受过去 30 天内的时间。
    */
    const occurred = occurredAt instanceof Date ? occurredAt : (occurredAt ? new Date(occurredAt) : null)
    if (inserted && occurred && Number.isFinite(occurred.getTime()) &&
      occurred.getTime() <= Date.now() && Date.now() - occurred.getTime() <= DIAGNOSTICS_RETENTION_DAYS * 86_400_000) {
      await query(
        'UPDATE game_startup_diagnostics SET created_at = ? WHERE visit_id = ? AND attempt_id = ? AND event = ?',
        [occurred, event.visitId, event.attemptId, event.event],
      ).catch((error) => console.warn('[startup] 回填诊断包的发生时间没写上：', error?.message || error))
    }
    // 自动化客户端、已自动恢复、刷新后未确认：照常入库归组，但不叫人（needsAttention）
    const attention = inserted && !suppressSideEffects && needsAttention(event.event, diagnostics)
    // 同一特征短时间内聚集就发邮件（没配 DIAG_ALERT_EMAIL 时立即返回）；不 await，不拖慢接口
    if (attention) void maybeAlertSignature(signature)
    // 新加载失败立即通知 Lark；诊断仍先入库，通知失败或超时不影响玩家接口
    if (attention && (event.event === 'failed' || event.event === 'timeout')) {
      void notifyLarkFailure({
        event: event.event,
        signature,
        signatureText: text,
        slug,
        runtime: event.runtime,
        platform: event.platform,
        country,
        browser,
        os,
        device,
        elapsedMs: event.elapsedMs,
      })
    }
    /*
      AI 临时修补（ai-hotfix.js）：聚集了就让 MiniMax 分诊；带着修补还失败就数一数、够多自动撤销。
      动态 import：ai-hotfix.js 反过来要用这里的 diagnosticSamples / scrub，静态互相 import 会成环。
      都不 await，任何失败只在那边记日志。
    */
    if (attention) {
      void import('./ai-hotfix.js').then((m) => {
        void m.maybeTriageSignature(signature, event.event)
        if (diagnostics.hotfixes.length && event.event !== 'slow_start') void m.noteHotfixFailure(diagnostics.hotfixes)
      }).catch((error) => console.warn('[startup] 加载 AI 修补模块失败：', error?.message || error))
    }
    return inserted
  } catch (error) {
    if (error?.code === 'ER_NO_SUCH_TABLE') {
      if (!missingTableWarned) console.warn('[startup] game_startup_diagnostics 表不存在，诊断包没有保存 —— cd server && npm run migrate')
      missingTableWarned = true
      return false
    }
    console.warn('[startup] 保存诊断包失败：', error?.message || error)
    return false
  }
}

/* ---------- 后台查询 ---------- */

const clampDays = (raw) => Math.max(1, Math.min(DIAGNOSTICS_RETENTION_DAYS, Math.round(Number(raw) || 7)))
const topN = (map, n = 5) => [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([name, count]) => ({ name, count }))
const bump = (map, key) => map.set(key, (map.get(key) ?? 0) + 1)

/**
 * 「噪音」：已自动恢复的现场与自动化客户端的现场。默认不列，只数个数；showNoise 时原样保留。
 * 老数据库没有 cohort 列时 cohort 全是空串，只能按 event 认出已恢复的那部分。
 */
export function partitionNoise(rows, showNoise = false) {
  const hidden = { recovered: 0, automation: 0 }
  const kept = []
  for (const row of rows) {
    const cohort = COHORTS.includes(row.cohort) ? row.cohort : ''
    if (!showNoise && (row.event === 'recovered' || cohort)) {
      if (row.event === 'recovered') hidden.recovered++
      else hidden.automation++
      continue
    }
    kept.push({ ...row, cohort })
  }
  return { kept, hidden }
}

/**
 * 按错误特征归组：次数最多的排前面，每组带涉及的游戏 / 浏览器 / 系统 / 地区分布。
 *
 * 默认不列「噪音」：已自动恢复（event recovered）和自动化客户端（cohort bot / suspect）的现场，
 * 只在 hidden 里给出数量；后台点「显示」（noise=show）或选「已自动恢复」时才列出来（2026-11-19）。
 */
export async function diagnosticGroups(rawDays = 7, rawQuery = '', rawEvent = '', rawNoise = '') {
  const days = clampDays(rawDays)
  const search = scrub(rawQuery, 80)
  const event = DIAGNOSTIC_EVENTS.has(rawEvent) ? rawEvent : ''
  const showNoise = rawNoise === 'show' || event === 'recovered'
  const groupQuery = (cohortColumn) => query(
    `SELECT d.id, d.signature, d.signature_text AS signatureText, d.event, d.runtime, d.platform,
            d.country, d.browser, d.os, d.device, d.elapsed_ms AS elapsedMs, d.visit_id AS visitId,
            ${cohortColumn ? 'd.cohort' : "''"} AS cohort,
            d.created_at AS createdAt, g.slug, COALESCE(NULLIF(g.title_zh, ''), g.title) AS title
       FROM game_startup_diagnostics d
       JOIN games g ON g.id = d.game_id
      WHERE d.created_at >= UTC_TIMESTAMP() - INTERVAL ? DAY
        AND (? = '' OR d.event = ?)
        AND (? = '' OR LOWER(CONCAT_WS(' ', g.slug, g.title, g.title_zh, d.signature_text, d.browser, d.os, d.runtime)) LIKE LOWER(?))
      ORDER BY d.created_at DESC
      LIMIT 20000`,
    [days, event, event, search, `%${search}%`],
  )
  let rows
  try {
    rows = await groupQuery(!cohortColumnMissing)
  } catch (error) {
    if (error?.code !== 'ER_BAD_FIELD_ERROR' || cohortColumnMissing) throw error
    cohortColumnMissing = true
    rows = await groupQuery(false)
  }
  const { kept, hidden } = partitionNoise(rows, showNoise)
  const groups = new Map()
  for (const row of kept) {
    const cohort = row.cohort
    let group = groups.get(row.signature)
    if (!group) {
      group = {
        signature: row.signature,
        text: row.signatureText,
        event: row.event,
        cohort,
        runtime: row.runtime,
        count: 0,
        visits: new Set(),
        games: new Map(),
        gameTitles: new Map(),
        browsers: new Map(),
        os: new Map(),
        countries: new Map(),
        firstSeen: row.createdAt,
        lastSeen: row.createdAt,
        latestId: String(row.id),
      }
      groups.set(row.signature, group)
    }
    group.count++
    group.visits.add(row.visitId)
    bump(group.games, row.slug)
    group.gameTitles.set(row.slug, row.title)
    bump(group.browsers, row.browser || 'Other')
    bump(group.os, row.os || 'Other')
    bump(group.countries, row.country || 'XX')
    group.firstSeen = row.createdAt
  }
  return {
    days,
    total: rows.length,
    hidden,
    noiseShown: showNoise,
    groups: [...groups.values()]
      .sort((a, b) => b.visits.size - a.visits.size || b.count - a.count)
      .slice(0, 200)
      .map((g) => ({
        signature: g.signature,
        text: g.text,
        event: g.event,
        cohort: g.cohort,
        runtime: g.runtime,
        count: g.count,
        visits: g.visits.size,
        games: topN(g.games).map(({ name, count }) => ({ slug: name, title: g.gameTitles.get(name) ?? name, count })),
        browsers: topN(g.browsers),
        os: topN(g.os),
        countries: topN(g.countries),
        firstSeen: g.firstSeen,
        lastSeen: g.lastSeen,
        latestId: g.latestId,
      })),
  }
}

export function shapeSample(row) {
  let payload = null
  try {
    payload = JSON.parse(row.payload)
  } catch {
    payload = null
  }
  const reclassified = reclassifyStartupDiagnostic({ ...row, payload })
  const diagnostics = reclassified?.diagnostics ?? normalizeDiagnostics(payload)
  return {
    id: String(row.id),
    slug: row.slug,
    title: row.title,
    event: row.event,
    runtime: row.runtime,
    platform: row.platform,
    country: row.country,
    browser: row.browser,
    os: row.os,
    device: row.device,
    elapsedMs: row.elapsedMs == null ? null : Number(row.elapsedMs),
    signature: reclassified?.signature ?? row.signature,
    signatureText: reclassified?.signatureText ?? row.signatureText,
    createdAt: row.createdAt,
    // 历史数据也过一遍当前的白名单与脱敏规则
    diagnostics,
  }
}

const SAMPLE_COLUMNS = `d.id, d.event, d.runtime, d.platform, d.country, d.browser, d.os, d.device,
  d.elapsed_ms AS elapsedMs, d.signature, d.signature_text AS signatureText, d.payload,
  d.created_at AS createdAt, g.slug, COALESCE(NULLIF(g.title_zh, ''), g.title) AS title`

/** 一组里最近的若干份完整诊断包 */
export async function diagnosticSamples(signature, rawLimit = 10) {
  if (!/^[\da-f]{16}$/.test(String(signature ?? ''))) return []
  const limit = Math.max(1, Math.min(30, Math.round(Number(rawLimit) || 10)))
  const rows = await query(
    `SELECT ${SAMPLE_COLUMNS}
       FROM game_startup_diagnostics d
       JOIN games g ON g.id = d.game_id
      WHERE d.signature = ?
      ORDER BY d.created_at DESC, d.id DESC
      LIMIT ${limit}`,
    [signature],
  )
  return rows.map(shapeSample)
}

/** 按漏斗事件找对应的诊断包（后台「最近启动故障」表格点进来用） */
export async function diagnosticById(rawId) {
  const id = String(rawId ?? '')
  if (!/^\d{1,20}$/.test(id)) return null
  const rows = await query(
    `SELECT ${SAMPLE_COLUMNS}
       FROM game_startup_diagnostics d
       JOIN games g ON g.id = d.game_id
      WHERE d.id = ?
      LIMIT 1`,
    [id],
  )
  return rows[0] ? shapeSample(rows[0]) : null
}
