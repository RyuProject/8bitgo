/**
 * ROM 主、备用源的轻量测速。
 *
 * 这里只在两个地址代表同一语言槽时选路，绝不跨语言比较，更不会把两个来源的 Range 分片混用。
 * 测速读取每个来源开头的一小段并立即取消响应；默认只有大文件才测，调用方可用 minBytes 放开（见 roms.ts）。
 */

import { hotfixFlags, hotfixesSettled } from './hotfixFlags'
import { isRomRouteOpen, romRouteRate } from './romRouteHealth'

// 128 KiB 已足够把 DNS/TLS/TTFB 和明显带宽差拉开；旧值 256 KiB 会让“检查版本”
// 在移动网下额外等更久、还为两个源各付一份流量。真正下载开始后仍会用 8 MiB 实测自适应并发。
export const ROM_ROUTE_SAMPLE_BYTES = 128 * 1024
export const ROM_ROUTE_RACE_MIN_BYTES = 16 * 1024 * 1024
const ROUTE_SPEED_TTL_MS = 5 * 60 * 1000
const FASTER_MARGIN = 1.15

export interface RomRouteSource {
  url: string
  size?: number
}

export interface RomRouteHints {
  saveData?: boolean
  effectiveType?: string
}

interface RouteSpeed {
  bytesPerMs: number
  expiresAt: number
}

export interface RouteRaceOptions {
  fetchImpl?: typeof fetch
  now?: () => number
  timeoutMs?: number
  sampleBytes?: number
  hints?: RomRouteHints
  signal?: AbortSignal
  /** 测试注入的 fetch 不应污染真实浏览器会话的域名测速缓存。 */
  cacheResults?: boolean
  /**
   * 文件至少多大才测速，默认 ROM_ROUTE_RACE_MIN_BYTES。传 0 = 不论大小都测：
   * 小 ROM（NES 几十 KB）样本就是整份文件，测出来主要是首字节延迟，正是小文件开局时真正的瓶颈；
   * 测速结果按域名缓存 5 分钟，同一会话后续开局不再重测。
   */
  minBytes?: number
}

const routeSpeeds = new Map<string, RouteSpeed>()
/** 外站 ROM 可能带来任意多源站；长驻 SPA 只保留最近使用的 128 条线路测速。 */
const ROUTE_SPEED_CACHE_MAX_ENTRIES = 128

function cachedRouteSpeed(id: string): number | undefined {
  const cached = routeSpeeds.get(id)
  if (!cached) return undefined
  if (cached.expiresAt <= Date.now()) {
    routeSpeeds.delete(id)
    return undefined
  }
  // 命中时刷新 LRU 顺序，避免热门线路被偶尔浏览的外站挤掉、反复触发双源测速。
  routeSpeeds.delete(id)
  routeSpeeds.set(id, cached)
  return cached.bytesPerMs
}

function rememberRouteSpeed(id: string, bytesPerMs: number): void {
  const now = Date.now()
  // 过期项只会在同一 origin 再查询时被发现；顺手清掉其它过期项，限制长期会话占用。
  for (const [origin, cached] of routeSpeeds) {
    if (cached.expiresAt <= now) routeSpeeds.delete(origin)
  }
  routeSpeeds.delete(id)
  routeSpeeds.set(id, { bytesPerMs, expiresAt: now + ROUTE_SPEED_TTL_MS })
  while (routeSpeeds.size > ROUTE_SPEED_CACHE_MAX_ENTRIES) {
    const oldest = routeSpeeds.keys().next().value
    if (oldest === undefined) break
    routeSpeeds.delete(oldest)
  }
}

const routeId = (url: string): string => {
  try {
    return new URL(url, typeof location === 'undefined' ? 'https://8bitgo.invalid' : location.href).origin
  } catch {
    return ''
  }
}

const runtimeHints = (): RomRouteHints => {
  if (typeof navigator === 'undefined') return {}
  const connection = (navigator as Navigator & {
    connection?: { saveData?: boolean; effectiveType?: string }
  }).connection
  return { saveData: connection?.saveData, effectiveType: connection?.effectiveType }
}

function worthRacing(
  primary: RomRouteSource,
  backup: RomRouteSource,
  hints: RomRouteHints,
  minBytes = ROM_ROUTE_RACE_MIN_BYTES,
): boolean {
  const effectiveType = String(hints.effectiveType ?? '').toLowerCase()
  if (hints.saveData || effectiveType === 'slow-2g' || effectiveType === '2g') return false
  const primaryRoute = routeId(primary.url)
  const backupRoute = routeId(backup.url)
  if (!primaryRoute || !backupRoute || primaryRoute === backupRoute) return false
  const knownLargest = Math.max(primary.size ?? 0, backup.size ?? 0)
  return knownLargest >= minBytes
}

async function measureRoute(source: RomRouteSource, options: RouteRaceOptions): Promise<number> {
  const id = routeId(source.url)
  if (!id) return 0
  const now = options.now ?? (() => typeof performance !== 'undefined' ? performance.now() : Date.now())
  const cacheResults = options.cacheResults ?? !options.fetchImpl
  const cached = cacheResults ? cachedRouteSpeed(id) : undefined
  if (cached !== undefined) return cached

  const controller = new AbortController()
  const abortFromParent = () => controller.abort()
  if (options.signal?.aborted) controller.abort()
  else options.signal?.addEventListener('abort', abortFromParent, { once: true })
  // 测速只是优化，不能反过来成为开局门槛；3 秒还没取到样本就保守走主源。
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 3000)
  const sampleBytes = options.sampleBytes ?? ROM_ROUTE_SAMPLE_BYTES
  const startedAt = now()
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  try {
    const response = await (options.fetchImpl ?? fetch)(source.url, {
      method: 'GET',
      headers: { Range: `bytes=0-${sampleBytes - 1}` },
      cache: 'no-store',
      signal: controller.signal,
    })
    if (!response.ok || !response.body) return 0
    reader = response.body.getReader()
    let loaded = 0
    while (loaded < sampleBytes) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) loaded += Math.min(value.byteLength, sampleBytes - loaded)
    }
    const elapsedMs = Math.max(1, now() - startedAt)
    const bytesPerMs = loaded > 0 ? loaded / elapsedMs : 0
    if (cacheResults && bytesPerMs > 0) rememberRouteSpeed(id, bytesPerMs)
    return bytesPerMs
  } catch {
    return 0
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', abortFromParent)
    await reader?.cancel().catch(() => {})
  }
}

/** 返回测速后应该采用哪一个完整来源；调用方仍只会从该来源下载全部分片。 */
export async function chooseFasterRomRoute(
  primary: RomRouteSource,
  backup: RomRouteSource,
  options: RouteRaceOptions = {},
): Promise<'primary' | 'backup'> {
  const hints = options.hints ?? runtimeHints()
  if (!worthRacing(primary, backup, hints, options.minBytes)) return 'primary'
  // 玩家下载已把该域的真实正文吞吐与熔断状态写进共享记分板；两边都有近期样本时直接复用，
  // 不要在每次刷新 / 新页面里再从两个 ROM 各下载一份测速块。缺任一结论时仍现场测量。
  const knownRoute = hostFromRouteHealth(primary.url, backup.url, 'primary')
  if (knownRoute) return knownRoute === 'mirror' ? 'backup' : 'primary'
  /*
    先到先得：两边样本一样大，先取完的就是更快的那条路，不必再等另一边跑满 3 秒超时
    （小 ROM 开局总共才几百毫秒，白等 3 秒得不偿失）。
    · 主域先完成：镜像要快 15% 才能赢，此时它已不可能赢，立刻取消；
    · 镜像先完成（用时 t）：主域只要在 t×1.15 内完成就仍算主域，过了这个点就取消、改走镜像。
  */
  const now = options.now ?? (() => typeof performance !== 'undefined' ? performance.now() : Date.now())
  const startedAt = now()
  const primaryCtl = new AbortController()
  const backupCtl = new AbortController()
  const abortBoth = () => {
    primaryCtl.abort()
    backupCtl.abort()
  }
  if (options.signal?.aborted) abortBoth()
  else options.signal?.addEventListener('abort', abortBoth, { once: true })
  let graceTimer: ReturnType<typeof setTimeout> | undefined
  const primaryRun = measureRoute(primary, { ...options, signal: primaryCtl.signal }).then((speed) => {
    if (speed > 0) backupCtl.abort()
    return speed
  })
  const backupRun = measureRoute(backup, { ...options, signal: backupCtl.signal }).then((speed) => {
    if (speed > 0) {
      const grace = Math.max(0, (now() - startedAt) * (FASTER_MARGIN - 1))
      graceTimer = setTimeout(() => primaryCtl.abort(), grace)
    }
    return speed
  })
  try {
    const [primarySpeed, backupSpeed] = await Promise.all([primaryRun, backupRun])
    if (backupSpeed > 0 && primarySpeed === 0) return 'backup'
    return backupSpeed > primarySpeed * FASTER_MARGIN ? 'backup' : 'primary'
  } finally {
    clearTimeout(graceTimer)
    // 每次 ROM 探测速完就摘掉父级取消监听，避免长驻页面反复选路时保留控制器闭包。
    options.signal?.removeEventListener('abort', abortBoth)
  }
}

export function clearRomRouteSpeedCache(): void {
  routeSpeeds.clear()
}

/* ───────────────────────── 主域 / 加速镜像的线路选择 ─────────────────────────
 *
 * 2026-11-07 起所有平台都在开局前选一次 assets.<裸域>（Cloudflare）还是 cn-assets.<裸域>（EdgeOne），
 * 不再只给 NES / Flash / 16MB 以上的大文件测。
 *
 * 为什么不再拿 ROM 自己的前 128KB 测：EdgeOne 上一份没人玩过的 ROM 第一次必然 MISS（实测样本
 * 先 MISS 后 HIT），测到的是「EdgeOne 回源」而不是「EdgeOne 线路」，冷门游戏会系统性地偏向主域。
 * 现在两边取同一个 64KB 的固定探针（R2 `roms/_route-probe/v1.bin`，带 `?v=1` 长缓存，两边边缘都常驻），
 * 量的是纯线路：TLS + 首字节 + 一小段吞吐。探针结论按「主域 + 镜像」这一对存 30 分钟（内存 + localStorage）；
 * 若真实下载证明另一域更快，则用 5 分钟的短期结论覆盖探针结果。
 * 同一会话、刷新页面、换游戏都不重测。
 *
 * 线路定了以后 ROM 本身照旧走 fetchBlobWithProgress 的 8MB 对齐 Range（带 romv 的都是），EdgeOne
 * 免费版按片缓存（实测 98MB 的 8BG 冷片 12.6s → 再取 3.1s HIT），不会因为整包太大被拒缓存。
 *
 * 有先验：边缘已经判定是大陆访客（cn 入口，或 Cloudflare 按国家改写过的页面，见 coverCdnHint）时
 * 直接用镜像、不测速（探针只量得出延迟，量不出 Cloudflare 往大陆那可怜的吞吐）；其他访客默认主域，
 * 镜像必须快 15% 才能赢，两边都测不出就用默认。省流量 / 2G 不测，直接用默认。
 */
export const ROM_ROUTE_PROBE_PATH = '/roms/_route-probe/v1.bin?v=1'
const HOST_CHOICE_STORAGE_KEY = '8bitgo.rom-host.v1'
const HOST_CHOICE_STORAGE_VERSION = 2
const HOST_CHOICE_STORAGE_MAX_ENTRIES = 32
const HOST_CHOICE_MEMORY_MAX_ENTRIES = 32
export const HOST_CHOICE_TTL_MS = 30 * 60 * 1000
/*
 * 探针自己的上限放宽到 8 秒：详情页刚打开时探针要和封面、脚本、HEAD 抢连接，2026-11-07 实测两边
 * 都要 2.5 秒以上（单独测只要 210 / 450ms），旧的 2.5 秒上限让两边一起超时、什么结论都没留下。
 * 开局等不了这么久 —— 调用方只多等一小会儿（roms.ts 的 ROM_HOST_WAIT_MS），等不到就先用默认，
 * 测速在后台跑完、写进缓存，下一局直接用上。
 */
const HOST_PROBE_TIMEOUT_MS = 8000

export type RomHost = 'primary' | 'mirror'

interface StoredHostChoice {
  pair: string
  host: RomHost
  at: number
  /** 下载本体的真实吞吐比小探针更有代表性，但只短时沿用，避免把单个冷缓存对象当成永久结论。 */
  source?: 'probe' | 'download'
  ttlMs?: number
}

export interface RomHostOptions {
  /** 测不出结论时用哪边；也决定「谁需要快 15% 才能赢」 */
  prefer?: RomHost
  fetchImpl?: typeof fetch
  now?: () => number
  hints?: RomRouteHints
  timeoutMs?: number
  /** 测试注入：不读写真实 localStorage / 内存缓存 */
  cacheResults?: boolean
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
  /**
   * 调用方的取消信号（切游戏 / 切语言 / 卸载）：中止这一轮两边的探针。
   * 被取消的一轮不写缓存；带 signal 的调用也不和别人共用在途测速，免得一方取消连累另一方。
   */
  signal?: AbortSignal
}

const hostChoices = new Map<string, StoredHostChoice>()
const hostInflight = new Map<string, Promise<RomHost>>()

/** 单页应用可能访问很多外站 ROM；内存缓存也必须有界，并按访问顺序淘汰冷线路对。 */
function rememberHostChoice(pair: string, choice: StoredHostChoice): void {
  hostChoices.delete(pair)
  hostChoices.set(pair, choice)
  while (hostChoices.size > HOST_CHOICE_MEMORY_MAX_ENTRIES) {
    const oldest = hostChoices.keys().next().value
    if (oldest === undefined) break
    hostChoices.delete(oldest)
  }
}

const browserStorage = (): Pick<Storage, 'getItem' | 'setItem'> | null => {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

function validHostChoice(value: unknown): value is StoredHostChoice {
  if (!value || typeof value !== 'object') return false
  const choice = value as Partial<StoredHostChoice>
  return typeof choice.pair === 'string' && Boolean(choice.pair) &&
    (choice.host === 'primary' || choice.host === 'mirror') && Number.isFinite(choice.at) &&
    (choice.source === undefined || choice.source === 'probe' || choice.source === 'download') &&
    (choice.ttlMs === undefined || (Number.isFinite(choice.ttlMs) && choice.ttlMs > 0))
}

function freshHostChoice(choice: StoredHostChoice): boolean {
  const ttlMs = Number.isFinite(choice.ttlMs) && (choice.ttlMs ?? 0) > 0
    ? Math.min(choice.ttlMs!, HOST_CHOICE_TTL_MS)
    : HOST_CHOICE_TTL_MS
  const age = Date.now() - choice.at
  return age >= 0 && age < ttlMs
}

/** 旧版只存一对域名；升级后同时保留明文、密文及近期外站路线的结论。 */
function readPersistedHostChoices(storage: Pick<Storage, 'getItem' | 'setItem'> | null): StoredHostChoice[] {
  try {
    const parsed = JSON.parse(storage?.getItem(HOST_CHOICE_STORAGE_KEY) || 'null') as unknown
    if (validHostChoice(parsed)) return [parsed]
    if (!parsed || typeof parsed !== 'object') return []
    const record = parsed as { version?: unknown; choices?: unknown }
    return record.version === HOST_CHOICE_STORAGE_VERSION && Array.isArray(record.choices)
      ? record.choices.filter(validHostChoice).slice(0, HOST_CHOICE_STORAGE_MAX_ENTRIES)
      : []
  } catch {
    /* 存储损坏时重新测速，不让坏 JSON 影响开局 */
    return []
  }
}

function readHostChoiceEntry(pair: string, storage: Pick<Storage, 'getItem' | 'setItem'> | null): StoredHostChoice | null {
  const memory = hostChoices.get(pair)
  if (memory && freshHostChoice(memory)) {
    rememberHostChoice(pair, memory)
    return memory
  }
  if (memory) hostChoices.delete(pair)
  const persisted = readPersistedHostChoices(storage).find((choice) => choice.pair === pair && freshHostChoice(choice))
  if (persisted) {
    rememberHostChoice(pair, persisted)
    return persisted
  }
  return null
}

function readHostChoice(pair: string, storage: Pick<Storage, 'getItem' | 'setItem'> | null): RomHost | null {
  return readHostChoiceEntry(pair, storage)?.host ?? null
}

function writeHostChoice(
  pair: string,
  host: RomHost,
  storage: Pick<Storage, 'getItem' | 'setItem'> | null,
  source: StoredHostChoice['source'] = 'probe',
  ttlMs = HOST_CHOICE_TTL_MS,
) {
  const choice: StoredHostChoice = { pair, host, at: Date.now(), source, ttlMs }
  rememberHostChoice(pair, choice)
  try {
    const choices = readPersistedHostChoices(storage)
      .filter((saved) => saved.pair !== pair && freshHostChoice(saved))
    choices.push(choice)
    choices.sort((a, b) => (b.at - a.at) || (a === choice ? -1 : b === choice ? 1 : 0))
    storage?.setItem(HOST_CHOICE_STORAGE_KEY, JSON.stringify({
      version: HOST_CHOICE_STORAGE_VERSION,
      choices: choices.slice(0, HOST_CHOICE_STORAGE_MAX_ENTRIES),
    }))
  } catch {
    /* 无痕模式写不进去：本页内存里仍有结论 */
  }
}

/** 取完整个探针的耗时（毫秒）；失败 / 超时 / 被取消返回 null */
async function timeProbe(url: string, signal: AbortSignal, options: RomHostOptions): Promise<number | null> {
  const now = options.now ?? (() => typeof performance !== 'undefined' ? performance.now() : Date.now())
  const startedAt = now()
  try {
    // no-store 只绕开浏览器自己的缓存；两边 CDN 仍从边缘回，测的就是线路
    const response = await (options.fetchImpl ?? fetch)(url, { cache: 'no-store', signal })
    if (!response.ok) return null
    const body = await response.arrayBuffer()
    if (!body.byteLength) return null
    return Math.max(1, now() - startedAt)
  } catch {
    return null
  }
}

async function raceHosts(primaryBase: string, mirrorBase: string, prefer: RomHost, options: RomHostOptions): Promise<RomHost | null> {
  const other: RomHost = prefer === 'primary' ? 'mirror' : 'primary'
  const base = (host: RomHost) => (host === 'primary' ? primaryBase : mirrorBase)
  const controllers = { primary: new AbortController(), mirror: new AbortController() }
  const abortBoth = () => {
    controllers.primary.abort()
    controllers.mirror.abort()
  }
  if (options.signal?.aborted) return null
  options.signal?.addEventListener('abort', abortBoth, { once: true })
  const deadline = setTimeout(abortBoth, options.timeoutMs ?? HOST_PROBE_TIMEOUT_MS)
  let graceTimer: ReturnType<typeof setTimeout> | undefined
  const now = options.now ?? (() => typeof performance !== 'undefined' ? performance.now() : Date.now())
  const startedAt = now()
  try {
    const preferredRun = timeProbe(`${base(prefer)}${ROM_ROUTE_PROBE_PATH}`, controllers[prefer].signal, options).then((ms) => {
      // 默认方先到：另一方不可能再快 15%，立刻停掉，省一个连接
      if (ms !== null) controllers[other].abort()
      return ms
    })
    const otherRun = timeProbe(`${base(other)}${ROM_ROUTE_PROBE_PATH}`, controllers[other].signal, options).then((ms) => {
      // 另一方先到（用时 t）：默认方只要在 t×1.15 内到就仍算默认方，过了这个点就不必再等
      if (ms !== null) graceTimer = setTimeout(() => controllers[prefer].abort(), Math.max(0, (now() - startedAt) * (FASTER_MARGIN - 1)))
      return ms
    })
    const [preferredMs, otherMs] = await Promise.all([preferredRun, otherRun])
    if (preferredMs === null && otherMs === null) return null
    if (otherMs !== null && (preferredMs === null || otherMs * FASTER_MARGIN < preferredMs)) return other
    return prefer
  } finally {
    clearTimeout(deadline)
    clearTimeout(graceTimer)
    options.signal?.removeEventListener('abort', abortBoth)
  }
}

/** 记分板能给出结论就返回它：一边熔断走另一边；两边都有新近吞吐，另一边要快 15% 才换。否则 null */
function hostFromRouteHealth(primaryBase: string, mirrorBase: string, prefer: RomHost): RomHost | null {
  const other: RomHost = prefer === 'primary' ? 'mirror' : 'primary'
  const base = (host: RomHost) => (host === 'primary' ? primaryBase : mirrorBase)
  const preferOpen = isRomRouteOpen(base(prefer))
  if (preferOpen !== isRomRouteOpen(base(other))) return preferOpen ? other : prefer
  const preferRate = romRouteRate(base(prefer))
  const otherRate = romRouteRate(base(other))
  if (!preferRate || !otherRate) return null
  return otherRate > preferRate * FASTER_MARGIN ? other : prefer
}

/**
 * 这次开局走主域还是加速镜像。同一对域名同时只测一次，探针结论缓存 30 分钟；
 * 不带 signal 的调用共用同一轮在途测速；带 signal 的调用（播放器）各测各的，取消即停。
 */
export async function chooseRomHost(primaryBase: string, mirrorBase: string, options: RomHostOptions = {}): Promise<RomHost> {
  const prefer = options.prefer ?? 'primary'
  if (!mirrorBase || !primaryBase || routeId(primaryBase) === routeId(mirrorBase)) return 'primary'
  /*
    AI 临时修补 rom_host（shared/hotfix.js）：某条线路正在出事时把这款游戏钉到另一条。
    详情页的修补和 ROM 探测同时开始拉，这里最多等 1.2 秒；不写缓存，修补撤销后下一局照常测速。
    测试注入了 fetchImpl 的调用不看修补（它们测的是测速本身）。
  */
  if (!options.fetchImpl) {
    await hotfixesSettled()
    const forced = hotfixFlags().romHost
    if (forced) return forced
  }
  const cacheResults = options.cacheResults ?? !options.fetchImpl
  const storage = cacheResults ? (options.storage === undefined ? browserStorage() : options.storage) : null
  const pair = `${routeId(primaryBase)}|${routeId(mirrorBase)}`
  /*
    线路记分板（romRouteHealth.ts）里有真实下载的吞吐、或某一边正在熔断时，以它为准，不跑 64KB 小探针：
    探针量的是延迟、量不出吞吐（见下面大陆访客那段），只配当冷启动时的先验。
  */
  if (cacheResults) {
    const observed = hostFromRouteHealth(primaryBase, mirrorBase, prefer)
    if (observed) return observed
  }
  /*
    大陆访客（边缘判定的 prefer=mirror）不跑小探针，默认走镜像（2026-11-14）。
    64KB 探针量的是延迟：Cloudflare 往大陆的首包常常比 EdgeOne 快，探针就判主域赢，可真实吞吐
    只有几百 KB/s —— 大陆 Android Chrome《仙剑奇侠传》3.2MB 的 GBA ROM 从 assets 下了 16.8 秒
    （1.6Mbps，同机网络 9.3Mbps），慢启动。运行时线路早就因同一个原因不再测速（AGENTS.md §2.36）。
    下载器测到镜像慢时会切主域，并将这条真实线路短时缓存；BIOS / 系统盘等经 readCachedRomHost 也会跟随。
  */
  if (prefer === 'mirror') {
    const observed = cacheResults ? readHostChoiceEntry(pair, storage) : null
    if (observed?.source === 'download') return observed.host
    if (cacheResults) writeHostChoice(pair, 'mirror', storage)
    return 'mirror'
  }
  if (cacheResults) {
    const cached = readHostChoice(pair, storage)
    if (cached) return cached
  }
  const hints = options.hints ?? runtimeHints()
  const effectiveType = String(hints.effectiveType ?? '').toLowerCase()
  if (hints.saveData || effectiveType === 'slow-2g' || effectiveType === '2g') return prefer

  const key = `${pair}|${prefer}`
  const shareInflight = cacheResults && !options.signal
  const running = shareInflight ? hostInflight.get(key) : undefined
  if (running) return running
  const run = raceHosts(primaryBase, mirrorBase, prefer, options).then((winner) => {
    // 两边都没测出来、或这一轮被调用方取消：这次用默认，不写缓存，下一局再测
    if (winner && cacheResults && !options.signal?.aborted) writeHostChoice(pair, winner, storage)
    return winner ?? prefer
  })
  if (shareInflight) {
    hostInflight.set(key, run)
    void run.finally(() => hostInflight.delete(key))
  }
  return run
}

export function clearRomHostChoice(): void {
  hostChoices.clear()
  hostInflight.clear()
  try {
    browserStorage()?.setItem(HOST_CHOICE_STORAGE_KEY, JSON.stringify({ version: HOST_CHOICE_STORAGE_VERSION, choices: [] }))
  } catch {
    /* ignore */
  }
}

/** 同步读已测好的线路（BIOS、系统盘、Sockdrive 用）；没测过或已过期返回 null */
export function readCachedRomHost(primaryBase: string, mirrorBase: string): RomHost | null {
  if (!primaryBase || !mirrorBase || routeId(primaryBase) === routeId(mirrorBase)) return null
  return readHostChoice(`${routeId(primaryBase)}|${routeId(mirrorBase)}`, browserStorage())
}

/** 首段真实下载证明另一线路更快时，短时覆盖小探针结论，供接下来的游戏与系统资源复用。 */
export function rememberRomHostFromDownload(primaryBase: string, mirrorBase: string, host: RomHost): void {
  if (!primaryBase || !mirrorBase || routeId(primaryBase) === routeId(mirrorBase)) return
  const pair = `${routeId(primaryBase)}|${routeId(mirrorBase)}`
  writeHostChoice(pair, host, browserStorage(), 'download', 5 * 60 * 1000)
}
