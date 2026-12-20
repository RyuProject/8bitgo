/**
 * 第一方启动漏斗。
 *
 * 这里只保存一次启动各阶段的时间点，不保存 IP、UA、ROM 地址或错误堆栈。地区由服务端
 * 按请求来源归到国家级；错误原因也只收一段经过截断的分类文本。这样能回答“哪款游戏、
 * 哪个运行时、哪个地区启动慢”，又不会把一套新的访客追踪系统偷偷塞进站点。
 */
import { query } from './db.js'

export const STARTUP_SLOW_MS = 60_000
const RETENTION_DAYS = 90
const EVENTS = new Set([
  'detail_view',
  'start_click',
  'download_complete',
  'rom_load_start',
  'rom_load_complete',
  'rom_cache_hit',
  'rom_network_start',
  'rom_network_first_byte',
  'rom_network_complete',
  'rom_unpack_start',
  'rom_unpack_complete',
  'core_warm_start',
  'core_warm_first_byte',
  'core_warm_complete',
  'core_cache_hit',
  'core_load_start',
  'core_load_first_byte',
  'core_load_complete',
  'fallback_started',
  'fallback_first_frame',
  'fallback_interaction',
  'fallback_playable',
  // 旧版把首帧记成成功；继续接收，让回滚中的旧前端仍可上报。
  'fallback_succeeded',
  'fallback_failed',
  'runtime_ready',
  'iframe_loaded',
  'first_frame',
  'game_playable',
  'first_interaction',
  'slow_start',
  'startup_interrupted',
  'readiness_unobservable',
  'failed',
  'timeout',
  // 已经可玩后发生的故障不计入启动失败。
  'runtime_failed',
  // 详情页崩溃后自动刷新、刷新后好了（src/services/pageRecovery.ts）：单独一种事件，不算进 failures
  'recovered',
])
/** 页面阶段可合批，异常现场事件仍走单独接口以保留原有限流与诊断处理。 */
const BATCHABLE_EVENTS = new Set([
  'download_complete', 'rom_load_start', 'rom_load_complete', 'rom_cache_hit',
  'rom_network_start', 'rom_network_first_byte', 'rom_network_complete', 'rom_unpack_start', 'rom_unpack_complete',
  'core_warm_start', 'core_warm_first_byte', 'core_warm_complete',
  'core_load_start', 'core_load_first_byte', 'core_load_complete',
  'core_cache_hit', 'runtime_ready', 'first_frame', 'fallback_first_frame', 'fallback_playable', 'game_playable',
  // 页面卸载时与未发出的阶段合批，减少 keepalive 请求被取消后漏记中断的概率。
  'startup_interrupted',
])
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/
const NAME_RE = /^[A-Za-z0-9_-]{0,32}$/
const IPV4_RE = /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![\d.])/g
const IPV6_RE = /(?<![\da-f:])(?:[\da-f]{0,4}:){2,7}[\da-f]{0,4}(?![\da-f:])/gi

const text = (value, max) => Array.from(String(value ?? ''), (char) => {
  const code = char.charCodeAt(0)
  return code <= 31 || code === 127 ? ' ' : char
}).join('').replace(/\s+/g, ' ').trim().slice(0, max)
const finiteMs = (value) => {
  if (value === undefined || value === null || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? Math.max(0, Math.min(3_600_000, Math.round(n))) : null
}

/**
 * 错误摘要要能帮助定位启动阶段，但不能把网络诊断里带出的 ROM 地址、凭据或玩家 IP 存进库。
 * 老记录在返回后台时也经过同一层清洗，避免历史数据绕过新规则。
 */
export function sanitizeStartupDetail(value) {
  const normalized = Array.from(String(value ?? ''), (char) => {
    const code = char.codePointAt(0) ?? 0
    return code <= 31 || code === 127 || code === 0x2028 || code === 0x2029 ? ' ' : char
  }).join('')
  const detail = normalized
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[URL]')
    .replace(/\b(bearer)\s+[^\s,;]+/gi, '$1 [已隐藏]')
    .replace(/\b(authorization|proxy-authorization|cookie|set-cookie|access[_-]?token|refresh[_-]?token|api[_-]?key|password|secret|token)\b(\s*[:=]\s*)[^\s,;]+/gi, '$1$2[已隐藏]')
    .replace(/\beyJ[\da-z_-]{8,}\.[\da-z_-]{8,}\.[\da-z_-]{8,}\b/gi, '[令牌]')
    .replace(IPV4_RE, '[IP]')
    .replace(IPV6_RE, '[IP]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160)
  return detail || null
}

const ROM_SIZE_BUCKETS = new Set(['le8MiB', '8to64MiB', 'gt64MiB', 'unknown'])
const ROM_ROUTE_CLASSES = new Set(['download', 'mirror', 'primary', 'same-origin', 'external', 'mixed', 'unknown'])
const ROM_CACHE_STATUS_CLASSES = new Set(['hit', 'miss', 'other', 'unknown', 'mixed', 'partial'])

/** ROM 完成事件只存固定大小档、匿名线路和缓存状态，拒绝把 URL / 域名 / 原始响应头带入统计表。 */
function sanitizeRomNetworkDetail(value) {
  const match = /^rom-size:(le8MiB|8to64MiB|gt64MiB|unknown)(?:\|route:([^|]{1,32}))?(?:\|cf-cache:([^|]{1,16})\|edge-cache:([^|]{1,16})(?:\|eo-cache:([^|]{1,16}))?)?$/.exec(String(value ?? ''))
  if (!match || !ROM_SIZE_BUCKETS.has(match[1])) return null
  if (match[2] && !ROM_ROUTE_CLASSES.has(match[2])) return null
  if ((match[3] || match[4] || match[5]) && (!ROM_CACHE_STATUS_CLASSES.has(match[3]) || !ROM_CACHE_STATUS_CLASSES.has(match[4]) || (match[5] && !ROM_CACHE_STATUS_CLASSES.has(match[5])))) return null
  let detail = `rom-size:${match[1]}`
  if (match[2]) detail += `|route:${match[2]}`
  if (match[3] && match[4]) {
    detail += `|cf-cache:${match[3]}|edge-cache:${match[4]}`
    if (match[5]) detail += `|eo-cache:${match[5]}`
  }
  return detail
}

/** ROM 本机缓存事件只保留粗略大小档，便于区分大文件的本地读取与校验成本。 */
function sanitizeRomCacheDetail(value) {
  const match = /^rom-size:(le8MiB|8to64MiB|gt64MiB|unknown)$/.exec(String(value ?? ''))
  return match && ROM_SIZE_BUCKETS.has(match[1]) ? `rom-size:${match[1]}` : null
}

/**
 * 路由和离线测试共用的入口校验。事件名走白名单，防止拼错一个字符串后数据库里静默长出
 * 一条永远不会出现在报表里的“新阶段”。
 */
export function normalizeStartupEvent(body = {}) {
  const event = text(body.event, 24)
  const visitId = text(body.visitId, 64)
  const attemptId = text(body.attemptId, 64)
  const runtime = text(body.runtime, 32)
  const platform = text(body.platform, 20)
  if (!EVENTS.has(event)) throw new Error('未知的启动漏斗事件')
  if (!ID_RE.test(visitId)) throw new Error('visitId 格式不正确')
  if (event !== 'detail_view' && !ID_RE.test(attemptId)) throw new Error('attemptId 格式不正确')
  if (!NAME_RE.test(runtime) || !NAME_RE.test(platform)) throw new Error('运行时或平台格式不正确')
  return {
    event,
    visitId,
    // 详情页曝光还没有“某一次启动”，空串让唯一键仍可可靠去重。
    attemptId: event === 'detail_view' ? '' : attemptId,
    runtime,
    platform,
    elapsedMs: finiteMs(body.elapsedMs),
    detail: event === 'rom_network_complete'
      ? sanitizeRomNetworkDetail(body.detail)
      : event === 'rom_cache_hit'
        ? sanitizeRomCacheDetail(body.detail)
        : sanitizeStartupDetail(body.detail),
  }
}

/** 一次请求最多写 16 个同一启动 attempt 的普通阶段，拒绝跨局混批和诊断事件。 */
export function normalizeStartupEventBatch(rawEvents) {
  if (!Array.isArray(rawEvents) || rawEvents.length < 2 || rawEvents.length > 16) {
    throw new Error('启动事件批次必须包含 2..16 个事件')
  }
  const events = rawEvents.map(normalizeStartupEvent)
  const first = events[0]
  const seen = new Set()
  for (const event of events) {
    if (!BATCHABLE_EVENTS.has(event.event)) throw new Error('此启动事件不能批量上报')
    if (event.visitId !== first.visitId || event.attemptId !== first.attemptId) {
      throw new Error('批量启动事件必须属于同一次启动')
    }
    if (seen.has(event.event)) throw new Error('批量启动事件不能重复')
    seen.add(event.event)
  }
  return events
}

export function isSlowStartup(event) {
  return event?.event === 'slow_start' && Number(event.elapsedMs) >= STARTUP_SLOW_MS
}

let nextCleanupAt = 0
function scheduleCleanup() {
  const now = Date.now()
  if (now < nextCleanupAt) return
  nextCleanupAt = now + 6 * 60 * 60_000
  // 漏斗用于发现近期故障，不需要无限长大。清理失败只记日志，不能反过来影响玩家开局。
  void query(`DELETE FROM game_startup_events WHERE created_at < UTC_TIMESTAMP() - INTERVAL ${RETENTION_DAYS} DAY`)
    .catch((error) => console.warn('[startup] 清理过期启动事件失败：', error?.message || error))
}

export async function recordStartupEvent(slug, raw, country = 'XX') {
  const event = normalizeStartupEvent(raw)
  const safeCountry = /^[A-Z]{2}$/.test(country) ? country : 'XX'
  // 同一局每多走一跳兜底，路线详情会变长。保留一个启动级计数，但把路由和最终运行时更新到最新进展。
  // elapsed_ms 作为单调版本，防止较早发出的慢请求晚到后覆盖更完整的后续路线。
  // MySQL 按赋值顺序计算重复键更新：runtime / platform 先读旧路线，detail 更新后，elapsed_ms 最后推进。
  // INSERT SELECT 的 incoming 和目标表列同名，目标列必须限定；runtime / platform 落库为 ASCII，参数则是 utf8mb4。
  const fallbackRouteUpdate = event.event === 'fallback_started'
    ? `
     ON DUPLICATE KEY UPDATE
       runtime = IF(
         COALESCE(incoming.elapsed_ms, 0) > COALESCE(game_startup_events.elapsed_ms, 0)
         OR (COALESCE(incoming.elapsed_ms, 0) = COALESCE(game_startup_events.elapsed_ms, 0)
           AND CHAR_LENGTH(COALESCE(incoming.detail, '')) > CHAR_LENGTH(COALESCE(game_startup_events.detail, ''))),
         CONVERT(incoming.runtime USING ascii), game_startup_events.runtime),
       platform = IF(
         COALESCE(incoming.elapsed_ms, 0) > COALESCE(game_startup_events.elapsed_ms, 0)
         OR (COALESCE(incoming.elapsed_ms, 0) = COALESCE(game_startup_events.elapsed_ms, 0)
           AND CHAR_LENGTH(COALESCE(incoming.detail, '')) > CHAR_LENGTH(COALESCE(game_startup_events.detail, ''))),
         CONVERT(incoming.platform USING ascii), game_startup_events.platform),
       detail = IF(
         COALESCE(incoming.elapsed_ms, 0) > COALESCE(game_startup_events.elapsed_ms, 0)
         OR (COALESCE(incoming.elapsed_ms, 0) = COALESCE(game_startup_events.elapsed_ms, 0)
           AND CHAR_LENGTH(COALESCE(incoming.detail, '')) > CHAR_LENGTH(COALESCE(game_startup_events.detail, ''))),
         incoming.detail, game_startup_events.detail),
       elapsed_ms = GREATEST(COALESCE(game_startup_events.elapsed_ms, 0), COALESCE(incoming.elapsed_ms, 0))`
    : ''
  const fallbackRouteSource = event.event === 'fallback_started'
    ? `SELECT incoming.game_id, incoming.visit_id, incoming.attempt_id, incoming.event,
              incoming.runtime, incoming.platform, incoming.country, incoming.elapsed_ms, incoming.detail
         FROM (
           SELECT id AS game_id, ? AS visit_id, ? AS attempt_id, ? AS event,
                  ? AS runtime, ? AS platform, ? AS country, ? AS elapsed_ms, ? AS detail
             FROM games
            WHERE slug = ? AND hidden = 0
            LIMIT 1
         ) AS incoming`
    : `SELECT id, ?, ?, ?, ?, ?, ?, ?, ?
         FROM games
        WHERE slug = ? AND hidden = 0
        LIMIT 1`
  const result = await query(
    `INSERT ${event.event === 'fallback_started' ? '' : 'IGNORE '}INTO game_startup_events
       (game_id, visit_id, attempt_id, event, runtime, platform, country, elapsed_ms, detail)
     ${fallbackRouteSource}${fallbackRouteUpdate}`,
    [
      event.visitId,
      event.attemptId,
      event.event,
      event.runtime,
      event.platform,
      safeCountry,
      event.elapsedMs,
      event.detail,
      slug,
    ],
  )
  const recorded = Number(result?.affectedRows ?? 0) > 0
  /*
   * affectedRows=0 表示游戏不存在，或同一阶段是幂等重放 / 较旧的兜底路线更新。
   * 这些重复都不能误回 404，否则客户端会不断重试；只在零行时补一次存在性查询，正常写入不多付往返。
   */
  const accepted = recorded || (await query(
    'SELECT 1 FROM games WHERE slug = ? AND hidden = 0 LIMIT 1',
    [slug],
  )).length > 0
  scheduleCleanup()
  return { accepted, recorded, event, country: safeCountry }
}

/** 批量阶段使用一条 INSERT 完成整次请求，避免观测数据按阶段逐条占用连接和 SQL 往返。 */
export async function recordStartupEvents(slug, rawEvents, country = 'XX') {
  const events = normalizeStartupEventBatch(rawEvents)
  const safeCountry = /^[A-Z]{2}$/.test(country) ? country : 'XX'
  const rows = events.map(() => `SELECT ? AS visit_id, ? AS attempt_id, ? AS event,
      ? AS runtime, ? AS platform, ? AS country, ? AS elapsed_ms, ? AS detail`).join('\n    UNION ALL\n    ')
  const values = events.flatMap((event) => [
    event.visitId,
    event.attemptId,
    event.event,
    event.runtime,
    event.platform,
    safeCountry,
    event.elapsedMs,
    event.detail,
  ])
  const result = await query(
    `INSERT IGNORE INTO game_startup_events
       (game_id, visit_id, attempt_id, event, runtime, platform, country, elapsed_ms, detail)
     SELECT g.id, e.visit_id, e.attempt_id, e.event, e.runtime, e.platform, e.country, e.elapsed_ms, e.detail
       FROM games g
       CROSS JOIN (${rows}) AS e
      WHERE g.slug = ? AND g.hidden = 0`,
    [...values, slug],
  )
  const recordedCount = Number(result?.affectedRows ?? 0)
  const accepted = recordedCount > 0 || (await query(
    'SELECT 1 FROM games WHERE slug = ? AND hidden = 0 LIMIT 1',
    [slug],
  )).length > 0
  scheduleCleanup()
  return { accepted, recordedCount, events, country: safeCountry }
}

const cutoffFor = (days) => new Date(Date.now() - days * 24 * 60 * 60_000)
const numeric = (row, key) => Number(row?.[key] ?? 0)

function shapeAggregate(row = {}) {
  const starts = numeric(row, 'starts')
  const playable = numeric(row, 'playable')
  return {
    detailViews: numeric(row, 'detail_views'),
    starts,
    downloads: numeric(row, 'downloads'),
    iframeLoads: numeric(row, 'iframe_loads'),
    firstFrames: numeric(row, 'first_frames'),
    playable,
    interactions: numeric(row, 'interactions'),
    failures: numeric(row, 'failures'),
    timeouts: numeric(row, 'timeouts'),
    slowStarts: numeric(row, 'slow_starts'),
    interruptions: numeric(row, 'interruptions'),
    readinessUnobservable: numeric(row, 'readiness_unobservable'),
    fallbackAttempts: numeric(row, 'fallback_attempts'),
    fallbackFirstFrames: numeric(row, 'fallback_first_frames'),
    fallbackInteractions: numeric(row, 'fallback_interactions'),
    fallbackSuccesses: numeric(row, 'fallback_successes'),
    fallbackFailures: numeric(row, 'fallback_failures'),
    avgPlayableMs: row.avg_playable_ms == null ? null : Math.round(Number(row.avg_playable_ms)),
    maxPlayableMs: row.max_playable_ms == null ? null : Math.round(Number(row.max_playable_ms)),
    playableRate: starts ? Math.round((playable / starts) * 10_000) / 100 : 0,
  }
}

/** 启动阶段均值；样本数和均值一起返回，避免小样本被误读为稳定表现。 */
export function shapePhaseTiming(row = {}) {
  const average = (key) => row[key] == null ? null : Math.round(Number(row[key]))
  return {
    avgResourceMs: average('avg_resource_ms'),
    resourceSamples: numeric(row, 'resource_samples'),
    avgResourceToFirstFrameMs: average('avg_resource_to_first_frame_ms'),
    resourceToFirstFrameSamples: numeric(row, 'resource_to_first_frame_samples'),
    avgFirstFrameToPlayableMs: average('avg_first_frame_to_playable_ms'),
    firstFrameToPlayableSamples: numeric(row, 'first_frame_to_playable_samples'),
    avgRomLoadMs: average('avg_rom_load_ms'),
    romLoadSamples: numeric(row, 'rom_load_samples'),
    romLoadP50Ms: average('rom_load_p50_ms'),
    romLoadP90Ms: average('rom_load_p90_ms'),
    romCacheHits: numeric(row, 'rom_cache_hits'),
    avgRomCacheLookupMs: average('avg_rom_cache_lookup_ms'),
    romCacheLookupSamples: numeric(row, 'rom_cache_lookup_samples'),
    avgRomCacheHitMs: average('avg_rom_cache_hit_ms'),
    romCacheHitSamples: numeric(row, 'rom_cache_hit_samples'),
    avgRomNetworkFirstByteMs: average('avg_rom_network_first_byte_ms'),
    romNetworkFirstByteSamples: numeric(row, 'rom_network_first_byte_samples'),
    romNetworkFirstByteP50Ms: average('rom_network_first_byte_p50_ms'),
    romNetworkFirstByteP90Ms: average('rom_network_first_byte_p90_ms'),
    avgRomNetworkBodyMs: average('avg_rom_network_body_ms'),
    romNetworkBodySamples: numeric(row, 'rom_network_body_samples'),
    romNetworkBodyP50Ms: average('rom_network_body_p50_ms'),
    romNetworkBodyP90Ms: average('rom_network_body_p90_ms'),
    avgRomNetworkTransferMs: average('avg_rom_network_transfer_ms'),
    romNetworkTransferSamples: numeric(row, 'rom_network_transfer_samples'),
    romNetworkTransferP50Ms: average('rom_network_transfer_p50_ms'),
    romNetworkTransferP90Ms: average('rom_network_transfer_p90_ms'),
    avgRomUnpackMs: average('avg_rom_unpack_ms'),
    romUnpackSamples: numeric(row, 'rom_unpack_samples'),
    romUnpackP50Ms: average('rom_unpack_p50_ms'),
    romUnpackP90Ms: average('rom_unpack_p90_ms'),
    avgCoreWarmMs: average('avg_core_warm_ms'),
    coreWarmSamples: numeric(row, 'core_warm_samples'),
    coreWarmP50Ms: average('core_warm_p50_ms'),
    coreWarmP90Ms: average('core_warm_p90_ms'),
    avgCoreFirstByteMs: average('avg_core_first_byte_ms'),
    coreFirstByteSamples: numeric(row, 'core_first_byte_samples'),
    coreFirstByteP50Ms: average('core_first_byte_p50_ms'),
    coreFirstByteP90Ms: average('core_first_byte_p90_ms'),
    avgCoreLoadMs: average('avg_core_load_ms'),
    coreLoadSamples: numeric(row, 'core_load_samples'),
    coreLoadP50Ms: average('core_load_p50_ms'),
    coreLoadP90Ms: average('core_load_p90_ms'),
    avgCoreLoadFirstByteMs: average('avg_core_load_first_byte_ms'),
    coreLoadFirstByteSamples: numeric(row, 'core_load_first_byte_samples'),
    coreLoadFirstByteP50Ms: average('core_load_first_byte_p50_ms'),
    coreLoadFirstByteP90Ms: average('core_load_first_byte_p90_ms'),
    coreCacheHits: numeric(row, 'core_cache_hits'),
    coreWarmMatchSamples: numeric(row, 'core_warm_match_samples'),
    coreWarmMismatches: numeric(row, 'core_warm_mismatches'),
    coreWarmReadyAtLoadSamples: numeric(row, 'core_warm_ready_at_load_samples'),
    coreWarmPendingAtLoadSamples: numeric(row, 'core_warm_pending_at_load_samples'),
    coreWarmLateAtLoadSamples: numeric(row, 'core_warm_late_at_load_samples'),
    avgResourceToRuntimeReadyMs: average('avg_resource_to_runtime_ready_ms'),
    resourceToRuntimeReadySamples: numeric(row, 'resource_to_runtime_ready_samples'),
  }
}

/** 后台兜底路线只展示白名单名称与已脱敏的路线摘要。 */
export function shapeFallbackRoute(row = {}) {
  const runtime = text(row.runtime, 32)
  const playable = numeric(row, 'playable')
  const failures = numeric(row, 'failures')
  const attempts = numeric(row, 'attempts')
  return {
    route: sanitizeStartupDetail(row.route) ?? '路线详情不可用',
    runtime: /^[A-Za-z0-9_-]{1,32}$/.test(runtime) ? runtime : 'unknown',
    attempts,
    firstFrames: numeric(row, 'first_frames'),
    playable,
    interactions: numeric(row, 'interactions'),
    failures,
    unresolved: Math.max(0, attempts - playable - failures),
  }
}

/** 核心线路只允许客户端上报的三种类别；旧客户端和未知值不进入线路对照。 */
export function shapeCoreRoute(row = {}) {
  const route = ['edge', 'same-origin', 'remote'].includes(String(row.route)) ? String(row.route) : 'unknown'
  const country = /^[A-Z]{2,3}$/.test(String(row.country ?? '')) ? String(row.country) : 'UNKNOWN'
  return {
    route,
    country,
    coreLoadSamples: numeric(row, 'core_load_samples'),
    avgCoreLoadMs: row.avg_core_load_ms == null ? null : Math.round(Number(row.avg_core_load_ms)),
    coreLoadFirstByteSamples: numeric(row, 'core_load_first_byte_samples'),
    avgCoreLoadFirstByteMs: row.avg_core_load_first_byte_ms == null ? null : Math.round(Number(row.avg_core_load_first_byte_ms)),
  }
}

/** ROM 本机缓存只返回大小档、国家和按启动配对后的耗时，不包含游戏或缓存键。 */
export function shapeRomCacheSize(row = {}) {
  const sizeBucket = ['le8MiB', '8to64MiB', 'gt64MiB', 'unknown'].includes(String(row.size_bucket))
    ? String(row.size_bucket)
    : 'unknown'
  const country = /^[A-Z]{2,3}$/.test(String(row.country ?? '')) ? String(row.country) : 'UNKNOWN'
  const average = (key) => row[key] == null ? null : Math.round(Number(row[key]))
  return {
    sizeBucket,
    country,
    samples: numeric(row, 'samples'),
    avgPrepareMs: average('avg_prepare_ms'),
    prepareP50Ms: average('prepare_p50_ms'),
    prepareP90Ms: average('prepare_p90_ms'),
  }
}

/** ROM 网络样本只返回白名单大小档、匿名线路类别与聚合耗时。 */
export function shapeRomNetworkSize(row = {}) {
  const sizeBucket = ['le8MiB', '8to64MiB', 'gt64MiB'].includes(String(row.size_bucket)) ? String(row.size_bucket) : 'unknown'
  const country = /^[A-Z]{2,3}$/.test(String(row.country ?? '')) ? String(row.country) : 'UNKNOWN'
  const route = ROM_ROUTE_CLASSES.has(String(row.route)) ? String(row.route) : 'unknown'
  const cacheStatus = (value) => ROM_CACHE_STATUS_CLASSES.has(String(value)) ? String(value) : 'unknown'
  const average = (key) => row[key] == null ? null : Math.round(Number(row[key]))
  return {
    sizeBucket,
    route,
    cloudflareCache: cacheStatus(row.cf_cache),
    workerCache: cacheStatus(row.worker_cache),
    edgeOneCache: cacheStatus(row.edgeone_cache),
    country,
    networkSamples: numeric(row, 'network_samples'),
    avgNetworkMs: average('avg_network_ms'),
    networkP50Ms: average('network_p50_ms'),
    networkP90Ms: average('network_p90_ms'),
    firstByteSamples: numeric(row, 'first_byte_samples'),
    avgFirstByteMs: average('avg_first_byte_ms'),
    firstByteP50Ms: average('first_byte_p50_ms'),
    firstByteP90Ms: average('first_byte_p90_ms'),
    afterFirstByteSamples: numeric(row, 'after_first_byte_samples'),
    avgAfterFirstByteMs: average('avg_after_first_byte_ms'),
    afterFirstByteP50Ms: average('after_first_byte_p50_ms'),
    afterFirstByteP90Ms: average('after_first_byte_p90_ms'),
  }
}

/** 按国家与匿名线路类别配对真实核心读取阶段，不返回核心文件名、URL 或主机名。 */
const CORE_ROUTE_TIMING_QUERY = `
  WITH core_route_attempts AS (
    SELECT e.game_id, e.visit_id, e.attempt_id,
           MAX(e.country) AS country,
           MAX(CASE
                 WHEN e.event = 'core_load_start' AND e.detail LIKE '%|edge' THEN 'edge'
                 WHEN e.event = 'core_load_start' AND e.detail LIKE '%|same-origin' THEN 'same-origin'
                 WHEN e.event = 'core_load_start' AND e.detail LIKE '%|remote' THEN 'remote'
               END) AS route,
           MIN(CASE WHEN e.event = 'core_load_start' THEN e.elapsed_ms END) AS core_start_ms,
           MIN(CASE WHEN e.event = 'core_load_first_byte' THEN e.elapsed_ms END) AS core_first_byte_ms,
           MIN(CASE WHEN e.event = 'core_load_complete' THEN e.elapsed_ms END) AS core_complete_ms
      FROM game_startup_events e
     WHERE e.created_at >= ? AND e.attempt_id <> ''
       AND e.event IN ('core_load_start', 'core_load_first_byte', 'core_load_complete')
     GROUP BY e.game_id, e.visit_id, e.attempt_id
  )
  SELECT route, country,
         AVG(CASE WHEN core_complete_ms >= core_start_ms THEN core_complete_ms - core_start_ms END) AS avg_core_load_ms,
         COUNT(CASE WHEN core_complete_ms >= core_start_ms THEN 1 END) AS core_load_samples,
         AVG(CASE WHEN core_first_byte_ms >= core_start_ms THEN core_first_byte_ms - core_start_ms END) AS avg_core_load_first_byte_ms,
         COUNT(CASE WHEN core_first_byte_ms >= core_start_ms THEN 1 END) AS core_load_first_byte_samples
    FROM core_route_attempts
   WHERE route IN ('edge', 'same-origin', 'remote') AND core_start_ms IS NOT NULL
   GROUP BY route, country
   ORDER BY core_load_samples DESC, core_load_first_byte_samples DESC
   LIMIT 30`

const AGGREGATES = `
  COUNT(DISTINCT CASE WHEN e.event = 'detail_view' THEN e.visit_id END) AS detail_views,
  COUNT(DISTINCT CASE WHEN e.event = 'start_click' THEN CONCAT(e.visit_id, ':', e.attempt_id) END) AS starts,
  SUM(e.event = 'download_complete') AS downloads,
  SUM(e.event = 'iframe_loaded') AS iframe_loads,
  SUM(e.event = 'first_frame') AS first_frames,
  SUM(e.event = 'game_playable') AS playable,
  SUM(e.event = 'first_interaction') AS interactions,
  SUM(e.event = 'failed') AS failures,
  SUM(e.event = 'timeout') AS timeouts,
  SUM(e.event = 'slow_start') AS slow_starts,
  SUM(e.event = 'startup_interrupted') AS interruptions,
  SUM(e.event = 'readiness_unobservable') AS readiness_unobservable,
  SUM(e.event = 'fallback_started') AS fallback_attempts,
  SUM(e.event IN ('fallback_first_frame', 'fallback_succeeded')) AS fallback_first_frames,
  /* 新客户端专门记录兜底后的操作；旧客户端用首次操作时间回退兼容，未操作仍是未知。 */
  SUM((e.event = 'fallback_interaction' AND EXISTS (
    SELECT 1
      FROM game_startup_events started
     WHERE started.game_id = e.game_id
       AND started.visit_id = e.visit_id
       AND started.attempt_id = e.attempt_id
       AND started.event = 'fallback_started'
  )) OR (e.event = 'first_interaction' AND NOT EXISTS (
    SELECT 1
      FROM game_startup_events reported
     WHERE reported.game_id = e.game_id
       AND reported.visit_id = e.visit_id
       AND reported.attempt_id = e.attempt_id
       AND reported.event = 'fallback_interaction'
  ) AND EXISTS (
    SELECT 1
      FROM game_startup_events interacted
     WHERE interacted.game_id = e.game_id
       AND interacted.visit_id = e.visit_id
       AND interacted.attempt_id = e.attempt_id
       AND interacted.event = 'fallback_started'
       AND interacted.elapsed_ms <= e.elapsed_ms
  ))) AS fallback_interactions,
  SUM(e.event = 'fallback_playable') AS fallback_successes,
  /* 后续同一启动成功时，早先的重试 / 整页恢复失败不再算成兜底最终失败。 */
  SUM(e.event = 'fallback_failed' AND NOT EXISTS (
    SELECT 1
     FROM game_startup_events recovered
     WHERE recovered.game_id = e.game_id
       AND recovered.visit_id = e.visit_id
       AND recovered.attempt_id = e.attempt_id
       AND recovered.event = 'fallback_playable'
  )) AS fallback_failures,
  AVG(CASE WHEN e.event = 'game_playable' THEN e.elapsed_ms END) AS avg_playable_ms,
  MAX(CASE WHEN e.event = 'game_playable' THEN e.elapsed_ms END) AS max_playable_ms`

/** 先按一次启动合并兜底事件，避免首帧 / 结果阶段被重复算成多条路线尝试。 */
const FALLBACK_ROUTE_QUERY = `
  WITH fallback_attempts AS (
    SELECT e.game_id, e.visit_id, e.attempt_id,
           MAX(CASE WHEN e.event = 'fallback_started' THEN e.detail END) AS route,
           MAX(CASE WHEN e.event = 'fallback_started' THEN e.runtime END) AS runtime,
           MAX(CASE WHEN e.event = 'fallback_started' THEN e.elapsed_ms END) AS last_fallback_ms,
           MAX(e.event IN ('fallback_first_frame', 'fallback_succeeded')) AS first_frames,
           MAX(e.event = 'fallback_interaction') AS fallback_interacted,
           MAX(e.event = 'fallback_playable') AS playable,
           MAX(CASE WHEN e.event = 'first_interaction' THEN e.elapsed_ms END) AS first_interaction_ms,
           (MAX(e.event = 'fallback_failed') = 1 AND MAX(e.event = 'fallback_playable') = 0) AS failures
      FROM game_startup_events e
     WHERE e.created_at >= ?
       AND e.event IN ('fallback_started', 'fallback_first_frame', 'fallback_interaction', 'fallback_succeeded', 'fallback_playable', 'fallback_failed', 'first_interaction')
     GROUP BY e.game_id, e.visit_id, e.attempt_id
    HAVING MAX(e.event = 'fallback_started') = 1
  )
  SELECT COALESCE(NULLIF(route, ''), '路线详情不可用') AS route,
         COALESCE(NULLIF(runtime, ''), 'unknown') AS runtime,
         COUNT(*) AS attempts,
         SUM(first_frames) AS first_frames,
         SUM(playable) AS playable,
         SUM(fallback_interacted OR first_interaction_ms >= last_fallback_ms) AS interactions,
         SUM(failures) AS failures
    FROM fallback_attempts
   GROUP BY route, runtime
   ORDER BY attempts DESC, route ASC
   LIMIT 20`

/**
 * 每次启动先按 visit/attempt 配对，再算事件间隔。不能直接平均所有 event.elapsed_ms：
 * 那会把所有阶段都当成“从点击开始”的累计时间。一个查询同时回全局、游戏、运行时、地区，
 * 避免为了新增阶段统计再开多条全表扫描。
 */
const PHASE_TIMING_QUERY = `
  WITH attempt_events AS (
    SELECT e.game_id, e.visit_id, e.attempt_id,
           MAX(e.country) AS country,
           MIN(CASE WHEN e.event = 'start_click' THEN e.elapsed_ms END) AS started_ms,
           MIN(CASE WHEN e.event = 'download_complete' THEN e.elapsed_ms END) AS resource_ms,
           MIN(CASE WHEN e.event = 'first_frame' THEN e.elapsed_ms END) AS first_frame_ms,
           MIN(CASE WHEN e.event = 'game_playable' THEN e.elapsed_ms END) AS playable_ms,
           MIN(CASE WHEN e.event = 'rom_load_start' THEN e.elapsed_ms END) AS rom_start_ms,
           MIN(CASE WHEN e.event = 'rom_load_complete' THEN e.elapsed_ms END) AS rom_complete_ms,
           MAX(CASE WHEN e.event = 'rom_cache_hit' THEN 1 ELSE 0 END) AS rom_cache_hit,
           MIN(CASE WHEN e.event = 'rom_cache_hit' THEN e.elapsed_ms END) AS rom_cache_hit_ms,
           MIN(CASE WHEN e.event = 'rom_network_start' THEN e.elapsed_ms END) AS rom_network_start_ms,
           MIN(CASE WHEN e.event = 'rom_network_first_byte' THEN e.elapsed_ms END) AS rom_network_first_byte_ms,
           MIN(CASE WHEN e.event = 'rom_network_complete' THEN e.elapsed_ms END) AS rom_network_complete_ms,
           MIN(CASE WHEN e.event = 'rom_unpack_start' THEN e.elapsed_ms END) AS rom_unpack_start_ms,
           MIN(CASE WHEN e.event = 'rom_unpack_complete' THEN e.elapsed_ms END) AS rom_unpack_complete_ms,
           MIN(CASE WHEN e.event = 'core_warm_start' THEN e.elapsed_ms END) AS core_warm_start_ms,
           MIN(CASE WHEN e.event = 'core_warm_first_byte' THEN e.elapsed_ms END) AS core_warm_first_byte_ms,
           MIN(CASE WHEN e.event = 'core_warm_complete' THEN e.elapsed_ms END) AS core_warm_complete_ms,
           MIN(CASE WHEN e.event = 'core_cache_hit' THEN e.elapsed_ms END) AS core_cache_hit_ms,
           MIN(CASE WHEN e.event = 'core_load_start' THEN e.elapsed_ms END) AS core_load_start_ms,
           MIN(CASE WHEN e.event = 'core_load_first_byte' THEN e.elapsed_ms END) AS core_load_first_byte_ms,
           MIN(CASE WHEN e.event = 'core_load_complete' THEN e.elapsed_ms END) AS core_load_complete_ms,
           MIN(CASE WHEN e.event = 'runtime_ready' THEN e.elapsed_ms END) AS runtime_ready_ms,
           MAX(CASE WHEN e.event = 'core_cache_hit' THEN 1 ELSE 0 END) AS core_cache_hit,
           MAX(CASE WHEN e.event = 'core_cache_hit' THEN e.runtime END) AS core_cache_runtime,
           MAX(CASE WHEN e.event = 'start_click' THEN e.runtime END) AS start_runtime,
           MAX(CASE WHEN e.event = 'download_complete' THEN e.runtime END) AS resource_runtime,
           MAX(CASE WHEN e.event = 'first_frame' THEN e.runtime END) AS first_frame_runtime,
           MAX(CASE WHEN e.event = 'game_playable' THEN e.runtime END) AS playable_runtime,
           MAX(CASE WHEN e.event = 'rom_load_start' THEN e.runtime END) AS rom_start_runtime,
           MAX(CASE WHEN e.event = 'rom_load_complete' THEN e.runtime END) AS rom_complete_runtime,
           MAX(CASE WHEN e.event = 'rom_cache_hit' THEN e.runtime END) AS rom_cache_runtime,
           MAX(CASE WHEN e.event = 'rom_network_start' THEN e.runtime END) AS rom_network_start_runtime,
           MAX(CASE WHEN e.event = 'rom_network_first_byte' THEN e.runtime END) AS rom_network_first_byte_runtime,
           MAX(CASE WHEN e.event = 'rom_network_complete' THEN e.runtime END) AS rom_network_complete_runtime,
           MAX(CASE WHEN e.event = 'rom_unpack_start' THEN e.runtime END) AS rom_unpack_start_runtime,
           MAX(CASE WHEN e.event = 'rom_unpack_complete' THEN e.runtime END) AS rom_unpack_complete_runtime,
           MAX(CASE WHEN e.event = 'core_warm_start' THEN e.runtime END) AS core_warm_start_runtime,
           MAX(CASE WHEN e.event = 'core_warm_first_byte' THEN e.runtime END) AS core_warm_first_byte_runtime,
           MAX(CASE WHEN e.event = 'core_warm_complete' THEN e.runtime END) AS core_warm_complete_runtime,
           MAX(CASE WHEN e.event = 'core_load_start' THEN e.runtime END) AS core_load_start_runtime,
           MAX(CASE WHEN e.event = 'core_load_first_byte' THEN e.runtime END) AS core_load_first_byte_runtime,
           MAX(CASE WHEN e.event = 'core_load_complete' THEN e.runtime END) AS core_load_complete_runtime,
           MAX(CASE WHEN e.event = 'runtime_ready' THEN e.runtime END) AS runtime_ready_runtime,
           MAX(CASE WHEN e.event IN ('core_warm_start', 'core_cache_hit') THEN e.detail END) AS core_warm_key,
           MAX(CASE WHEN e.event = 'core_load_start' THEN SUBSTRING_INDEX(e.detail, '|', 1) END) AS core_load_key,
           MAX(CASE WHEN e.event = 'runtime_ready' THEN e.detail END) AS core_resolved_key
      FROM game_startup_events e
     WHERE e.created_at >= ? AND e.attempt_id <> ''
       AND e.event IN ('start_click', 'download_complete', 'first_frame', 'game_playable',
                       'rom_load_start', 'rom_load_complete', 'rom_cache_hit', 'rom_network_start', 'rom_network_first_byte',
                       'rom_network_complete', 'rom_unpack_start', 'rom_unpack_complete', 'core_warm_start',
                       'core_warm_first_byte', 'core_warm_complete', 'core_cache_hit',
                       'core_load_start', 'core_load_first_byte', 'core_load_complete', 'runtime_ready')
     GROUP BY e.game_id, e.visit_id, e.attempt_id
  ), core_warm_pairs AS (
    /* 只比较同一次开局、同一运行时、同一核心；文件名只在此查询内部用于配对。 */
    SELECT game_id, country, core_load_start_runtime AS runtime,
           CASE
             WHEN (core_warm_complete_ms IS NOT NULL AND core_warm_complete_ms <= core_load_start_ms)
               OR (core_cache_hit_ms IS NOT NULL AND core_cache_hit_ms <= core_load_start_ms)
               THEN 'core_warm_ready_at_load'
             WHEN COALESCE(core_warm_start_ms, core_cache_hit_ms) <= core_load_start_ms
               THEN 'core_warm_pending_at_load'
             ELSE 'core_warm_late_at_load'
           END AS stage
      FROM attempt_events
     WHERE started_ms IS NOT NULL AND core_load_start_ms IS NOT NULL
       AND core_warm_key IS NOT NULL AND core_load_key IS NOT NULL
       AND core_warm_key = core_load_key
       AND COALESCE(core_warm_start_runtime, core_cache_runtime) = core_load_start_runtime
  ), phase_samples AS (
    SELECT game_id, country, resource_runtime AS runtime, 'resource' AS stage,
           resource_ms - started_ms AS duration_ms
      FROM attempt_events
     WHERE started_ms IS NOT NULL AND resource_ms >= started_ms AND start_runtime = resource_runtime
    UNION ALL
    SELECT game_id, country, first_frame_runtime AS runtime, 'resource_to_first_frame' AS stage,
           first_frame_ms - resource_ms AS duration_ms
      FROM attempt_events
     WHERE started_ms IS NOT NULL AND resource_ms IS NOT NULL AND first_frame_ms >= resource_ms
       AND resource_runtime = first_frame_runtime
    UNION ALL
    SELECT game_id, country, playable_runtime AS runtime, 'first_frame_to_playable' AS stage,
           playable_ms - first_frame_ms AS duration_ms
      FROM attempt_events
     WHERE started_ms IS NOT NULL AND first_frame_ms IS NOT NULL AND playable_ms >= first_frame_ms
       AND first_frame_runtime = playable_runtime
    UNION ALL
    SELECT game_id, country, rom_complete_runtime AS runtime, 'rom_load' AS stage,
           rom_complete_ms - rom_start_ms AS duration_ms
     FROM attempt_events
     WHERE started_ms IS NOT NULL AND rom_start_ms IS NOT NULL AND rom_complete_ms >= rom_start_ms
       AND rom_start_runtime = rom_complete_runtime
    UNION ALL
    SELECT game_id, country, rom_network_start_runtime AS runtime, 'rom_cache_lookup' AS stage,
           rom_network_start_ms - rom_start_ms AS duration_ms
      FROM attempt_events
     WHERE started_ms IS NOT NULL AND rom_start_ms IS NOT NULL AND rom_network_start_ms >= rom_start_ms
       AND rom_start_runtime = rom_network_start_runtime
    UNION ALL
    SELECT game_id, country, rom_cache_runtime AS runtime, 'rom_cache_hit_prepare' AS stage,
           rom_cache_hit_ms - rom_start_ms AS duration_ms
      FROM attempt_events
     WHERE started_ms IS NOT NULL AND rom_cache_hit = 1 AND rom_start_ms IS NOT NULL
       AND rom_cache_hit_ms >= rom_start_ms AND rom_start_runtime = rom_cache_runtime
    UNION ALL
    SELECT game_id, country, rom_network_first_byte_runtime AS runtime, 'rom_network_first_byte' AS stage,
           rom_network_first_byte_ms - rom_network_start_ms AS duration_ms
      FROM attempt_events
     WHERE started_ms IS NOT NULL AND rom_network_start_ms IS NOT NULL
       AND rom_network_first_byte_ms >= rom_network_start_ms
       AND rom_network_start_runtime = rom_network_first_byte_runtime
    UNION ALL
    SELECT game_id, country, rom_network_complete_runtime AS runtime, 'rom_network_transfer' AS stage,
           rom_network_complete_ms - rom_network_start_ms AS duration_ms
      FROM attempt_events
     WHERE started_ms IS NOT NULL AND rom_network_start_ms IS NOT NULL
       AND rom_network_complete_ms >= rom_network_start_ms
       AND rom_network_start_runtime = rom_network_complete_runtime
    UNION ALL
    SELECT game_id, country, rom_network_complete_runtime AS runtime, 'rom_network_body' AS stage,
           rom_network_complete_ms - rom_network_first_byte_ms AS duration_ms
      FROM attempt_events
     WHERE started_ms IS NOT NULL AND rom_network_start_ms IS NOT NULL
       AND rom_network_first_byte_ms >= rom_network_start_ms
       AND rom_network_complete_ms >= rom_network_first_byte_ms
       AND rom_network_start_runtime = rom_network_first_byte_runtime
       AND rom_network_first_byte_runtime = rom_network_complete_runtime
    UNION ALL
    SELECT game_id, country, rom_unpack_complete_runtime AS runtime, 'rom_unpack' AS stage,
           rom_unpack_complete_ms - rom_unpack_start_ms AS duration_ms
      FROM attempt_events
     WHERE started_ms IS NOT NULL AND rom_unpack_start_ms IS NOT NULL
       AND rom_unpack_complete_ms >= rom_unpack_start_ms
       AND rom_unpack_start_runtime = rom_unpack_complete_runtime
    UNION ALL
    SELECT game_id, country, rom_cache_runtime AS runtime, 'rom_cache_hit' AS stage, NULL AS duration_ms
      FROM attempt_events
     WHERE started_ms IS NOT NULL AND rom_cache_hit = 1
    UNION ALL
    SELECT game_id, country, core_warm_complete_runtime AS runtime, 'core_warm' AS stage,
           core_warm_complete_ms - core_warm_start_ms AS duration_ms
     FROM attempt_events
     WHERE started_ms IS NOT NULL AND core_warm_start_ms IS NOT NULL AND core_warm_complete_ms >= core_warm_start_ms
       AND core_warm_start_runtime = core_warm_complete_runtime
    UNION ALL
    SELECT game_id, country, core_warm_first_byte_runtime AS runtime, 'core_first_byte' AS stage,
           core_warm_first_byte_ms - core_warm_start_ms AS duration_ms
      FROM attempt_events
     WHERE started_ms IS NOT NULL AND core_warm_start_ms IS NOT NULL
       AND core_warm_first_byte_ms >= core_warm_start_ms
       AND core_warm_start_runtime = core_warm_first_byte_runtime
    UNION ALL
    SELECT game_id, country, core_load_complete_runtime AS runtime, 'core_load' AS stage,
           core_load_complete_ms - core_load_start_ms AS duration_ms
      FROM attempt_events
     WHERE started_ms IS NOT NULL AND core_load_start_ms IS NOT NULL
       AND core_load_complete_ms >= core_load_start_ms
       AND core_load_start_runtime = core_load_complete_runtime
    UNION ALL
    SELECT game_id, country, core_load_first_byte_runtime AS runtime, 'core_load_first_byte' AS stage,
           core_load_first_byte_ms - core_load_start_ms AS duration_ms
      FROM attempt_events
     WHERE started_ms IS NOT NULL AND core_load_start_ms IS NOT NULL
       AND core_load_first_byte_ms >= core_load_start_ms
       AND core_load_start_runtime = core_load_first_byte_runtime
    UNION ALL
    SELECT game_id, country, runtime_ready_runtime AS runtime, 'resource_to_runtime_ready' AS stage,
           runtime_ready_ms - resource_ms AS duration_ms
     FROM attempt_events
     WHERE started_ms IS NOT NULL AND resource_ms IS NOT NULL AND runtime_ready_ms >= resource_ms
       AND resource_runtime = runtime_ready_runtime
    UNION ALL
    SELECT game_id, country, core_cache_runtime AS runtime, 'core_cache_hit' AS stage, NULL AS duration_ms
     FROM attempt_events
     WHERE started_ms IS NOT NULL AND core_cache_hit = 1
    UNION ALL
    /* 只比较新客户端附带的核心文件名；旧记录没有身份信息，不把它伪装成匹配样本。 */
    SELECT game_id, country, COALESCE(core_load_start_runtime, runtime_ready_runtime) AS runtime,
           'core_warm_match' AS stage,
           CASE WHEN core_warm_key = COALESCE(core_load_key, core_resolved_key) THEN 0 ELSE 1 END AS duration_ms
     FROM attempt_events
     WHERE started_ms IS NOT NULL
       AND core_warm_key IS NOT NULL AND COALESCE(core_load_key, core_resolved_key) IS NOT NULL
       AND COALESCE(core_warm_start_runtime, core_cache_runtime) =
           COALESCE(core_load_start_runtime, runtime_ready_runtime)
    UNION ALL
    SELECT game_id, country, runtime, stage, NULL AS duration_ms
      FROM core_warm_pairs
  ), phase_quantile_samples AS (
    /* 只对能直接指导 ROM / 核心优化的九段算分位数，避免把所有阶段都送入排序窗口。 */
    SELECT 'summary' AS dimension, '' AS id, stage, duration_ms
      FROM phase_samples
     WHERE duration_ms IS NOT NULL AND stage IN ('rom_load', 'rom_network_first_byte', 'rom_network_body', 'rom_network_transfer', 'rom_unpack', 'core_warm', 'core_first_byte', 'core_load_first_byte', 'core_load')
    UNION ALL
    SELECT 'game', g.slug, p.stage, p.duration_ms
      FROM phase_samples p JOIN games g ON g.id = p.game_id
     WHERE p.duration_ms IS NOT NULL AND p.stage IN ('rom_load', 'rom_network_first_byte', 'rom_network_body', 'rom_network_transfer', 'rom_unpack', 'core_warm', 'core_first_byte', 'core_load_first_byte', 'core_load')
    UNION ALL
    SELECT 'runtime', COALESCE(NULLIF(p.runtime, ''), 'unknown'), p.stage, p.duration_ms
      FROM phase_samples p
     WHERE p.duration_ms IS NOT NULL AND p.stage IN ('rom_load', 'rom_network_first_byte', 'rom_network_body', 'rom_network_transfer', 'rom_unpack', 'core_warm', 'core_first_byte', 'core_load_first_byte', 'core_load')
    UNION ALL
    SELECT 'country', p.country, p.stage, p.duration_ms
      FROM phase_samples p
     WHERE p.duration_ms IS NOT NULL AND p.stage IN ('rom_load', 'rom_network_first_byte', 'rom_network_body', 'rom_network_transfer', 'rom_unpack', 'core_warm', 'core_first_byte', 'core_load_first_byte', 'core_load')
  ), ranked_phase_quantiles AS (
    SELECT dimension, id, stage, duration_ms,
           ROW_NUMBER() OVER (PARTITION BY dimension, id, stage ORDER BY duration_ms) AS sample_rank,
           COUNT(*) OVER (PARTITION BY dimension, id, stage) AS sample_count
      FROM phase_quantile_samples
  ), phase_quantiles AS (
    SELECT dimension, id, stage,
           MAX(CASE WHEN sample_rank = CEIL(sample_count * 0.5) THEN duration_ms END) AS p50_ms,
           MAX(CASE WHEN sample_rank = CEIL(sample_count * 0.9) THEN duration_ms END) AS p90_ms
      FROM ranked_phase_quantiles
     GROUP BY dimension, id, stage
  ), phase_quantile_summary AS (
    SELECT dimension, id,
           MAX(CASE WHEN stage = 'rom_load' THEN p50_ms END) AS rom_load_p50_ms,
           MAX(CASE WHEN stage = 'rom_load' THEN p90_ms END) AS rom_load_p90_ms,
           MAX(CASE WHEN stage = 'rom_network_first_byte' THEN p50_ms END) AS rom_network_first_byte_p50_ms,
           MAX(CASE WHEN stage = 'rom_network_first_byte' THEN p90_ms END) AS rom_network_first_byte_p90_ms,
           MAX(CASE WHEN stage = 'rom_network_transfer' THEN p50_ms END) AS rom_network_transfer_p50_ms,
           MAX(CASE WHEN stage = 'rom_network_transfer' THEN p90_ms END) AS rom_network_transfer_p90_ms,
           MAX(CASE WHEN stage = 'rom_network_body' THEN p50_ms END) AS rom_network_body_p50_ms,
           MAX(CASE WHEN stage = 'rom_network_body' THEN p90_ms END) AS rom_network_body_p90_ms,
           MAX(CASE WHEN stage = 'rom_unpack' THEN p50_ms END) AS rom_unpack_p50_ms,
           MAX(CASE WHEN stage = 'rom_unpack' THEN p90_ms END) AS rom_unpack_p90_ms,
           MAX(CASE WHEN stage = 'core_warm' THEN p50_ms END) AS core_warm_p50_ms,
           MAX(CASE WHEN stage = 'core_warm' THEN p90_ms END) AS core_warm_p90_ms,
           MAX(CASE WHEN stage = 'core_first_byte' THEN p50_ms END) AS core_first_byte_p50_ms,
           MAX(CASE WHEN stage = 'core_first_byte' THEN p90_ms END) AS core_first_byte_p90_ms,
           MAX(CASE WHEN stage = 'core_load_first_byte' THEN p50_ms END) AS core_load_first_byte_p50_ms,
           MAX(CASE WHEN stage = 'core_load_first_byte' THEN p90_ms END) AS core_load_first_byte_p90_ms,
           MAX(CASE WHEN stage = 'core_load' THEN p50_ms END) AS core_load_p50_ms,
           MAX(CASE WHEN stage = 'core_load' THEN p90_ms END) AS core_load_p90_ms
      FROM phase_quantiles
     GROUP BY dimension, id
  ), phase_aggregates AS (
  SELECT 'summary' AS dimension, '' AS id, '' AS label,
         AVG(CASE WHEN p.stage = 'resource' THEN p.duration_ms END) AS avg_resource_ms,
         SUM(p.stage = 'resource') AS resource_samples,
         AVG(CASE WHEN p.stage = 'resource_to_first_frame' THEN p.duration_ms END) AS avg_resource_to_first_frame_ms,
         SUM(p.stage = 'resource_to_first_frame') AS resource_to_first_frame_samples,
         AVG(CASE WHEN p.stage = 'first_frame_to_playable' THEN p.duration_ms END) AS avg_first_frame_to_playable_ms,
         SUM(p.stage = 'first_frame_to_playable') AS first_frame_to_playable_samples,
         AVG(CASE WHEN p.stage = 'rom_load' THEN p.duration_ms END) AS avg_rom_load_ms,
         SUM(p.stage = 'rom_load') AS rom_load_samples,
         SUM(p.stage = 'rom_cache_hit') AS rom_cache_hits,
         AVG(CASE WHEN p.stage = 'core_warm' THEN p.duration_ms END) AS avg_core_warm_ms,
         SUM(p.stage = 'core_warm') AS core_warm_samples,
         AVG(CASE WHEN p.stage = 'core_first_byte' THEN p.duration_ms END) AS avg_core_first_byte_ms,
         SUM(p.stage = 'core_first_byte') AS core_first_byte_samples,
         AVG(CASE WHEN p.stage = 'core_load' THEN p.duration_ms END) AS avg_core_load_ms,
         SUM(p.stage = 'core_load') AS core_load_samples,
         AVG(CASE WHEN p.stage = 'core_load_first_byte' THEN p.duration_ms END) AS avg_core_load_first_byte_ms,
         SUM(p.stage = 'core_load_first_byte') AS core_load_first_byte_samples,
         SUM(p.stage = 'core_cache_hit') AS core_cache_hits,
         SUM(p.stage = 'core_warm_match') AS core_warm_match_samples,
         SUM(p.stage = 'core_warm_match' AND p.duration_ms > 0) AS core_warm_mismatches,
         SUM(p.stage = 'core_warm_ready_at_load') AS core_warm_ready_at_load_samples,
         SUM(p.stage = 'core_warm_pending_at_load') AS core_warm_pending_at_load_samples,
         SUM(p.stage = 'core_warm_late_at_load') AS core_warm_late_at_load_samples,
         AVG(CASE WHEN p.stage = 'resource_to_runtime_ready' THEN p.duration_ms END) AS avg_resource_to_runtime_ready_ms,
         SUM(p.stage = 'resource_to_runtime_ready') AS resource_to_runtime_ready_samples,
         AVG(CASE WHEN p.stage = 'rom_unpack' THEN p.duration_ms END) AS avg_rom_unpack_ms,
         SUM(p.stage = 'rom_unpack') AS rom_unpack_samples,
         AVG(CASE WHEN p.stage = 'rom_cache_lookup' THEN p.duration_ms END) AS avg_rom_cache_lookup_ms,
         SUM(p.stage = 'rom_cache_lookup') AS rom_cache_lookup_samples,
         AVG(CASE WHEN p.stage = 'rom_cache_hit_prepare' THEN p.duration_ms END) AS avg_rom_cache_hit_ms,
         SUM(p.stage = 'rom_cache_hit_prepare') AS rom_cache_hit_samples,
         AVG(CASE WHEN p.stage = 'rom_network_first_byte' THEN p.duration_ms END) AS avg_rom_network_first_byte_ms,
         SUM(p.stage = 'rom_network_first_byte') AS rom_network_first_byte_samples,
         AVG(CASE WHEN p.stage = 'rom_network_body' THEN p.duration_ms END) AS avg_rom_network_body_ms,
         SUM(p.stage = 'rom_network_body') AS rom_network_body_samples,
         AVG(CASE WHEN p.stage = 'rom_network_transfer' THEN p.duration_ms END) AS avg_rom_network_transfer_ms,
         SUM(p.stage = 'rom_network_transfer') AS rom_network_transfer_samples
    FROM phase_samples p
  UNION ALL
  SELECT 'game', g.slug, COALESCE(NULLIF(g.title_zh, ''), g.title),
         AVG(CASE WHEN p.stage = 'resource' THEN p.duration_ms END), SUM(p.stage = 'resource'),
         AVG(CASE WHEN p.stage = 'resource_to_first_frame' THEN p.duration_ms END), SUM(p.stage = 'resource_to_first_frame'),
         AVG(CASE WHEN p.stage = 'first_frame_to_playable' THEN p.duration_ms END), SUM(p.stage = 'first_frame_to_playable'),
         AVG(CASE WHEN p.stage = 'rom_load' THEN p.duration_ms END), SUM(p.stage = 'rom_load'),
         SUM(p.stage = 'rom_cache_hit'),
         AVG(CASE WHEN p.stage = 'core_warm' THEN p.duration_ms END), SUM(p.stage = 'core_warm'),
         AVG(CASE WHEN p.stage = 'core_first_byte' THEN p.duration_ms END), SUM(p.stage = 'core_first_byte'),
         AVG(CASE WHEN p.stage = 'core_load' THEN p.duration_ms END), SUM(p.stage = 'core_load'),
         AVG(CASE WHEN p.stage = 'core_load_first_byte' THEN p.duration_ms END), SUM(p.stage = 'core_load_first_byte'),
         SUM(p.stage = 'core_cache_hit'),
         SUM(p.stage = 'core_warm_match'), SUM(p.stage = 'core_warm_match' AND p.duration_ms > 0),
         SUM(p.stage = 'core_warm_ready_at_load'), SUM(p.stage = 'core_warm_pending_at_load'), SUM(p.stage = 'core_warm_late_at_load'),
         AVG(CASE WHEN p.stage = 'resource_to_runtime_ready' THEN p.duration_ms END), SUM(p.stage = 'resource_to_runtime_ready'),
         AVG(CASE WHEN p.stage = 'rom_unpack' THEN p.duration_ms END), SUM(p.stage = 'rom_unpack'),
         AVG(CASE WHEN p.stage = 'rom_cache_lookup' THEN p.duration_ms END), SUM(p.stage = 'rom_cache_lookup'),
         AVG(CASE WHEN p.stage = 'rom_cache_hit_prepare' THEN p.duration_ms END), SUM(p.stage = 'rom_cache_hit_prepare'),
         AVG(CASE WHEN p.stage = 'rom_network_first_byte' THEN p.duration_ms END), SUM(p.stage = 'rom_network_first_byte'),
         AVG(CASE WHEN p.stage = 'rom_network_body' THEN p.duration_ms END), SUM(p.stage = 'rom_network_body'),
         AVG(CASE WHEN p.stage = 'rom_network_transfer' THEN p.duration_ms END), SUM(p.stage = 'rom_network_transfer')
    FROM phase_samples p JOIN games g ON g.id = p.game_id
   GROUP BY p.game_id, g.slug, g.title_zh, g.title
  UNION ALL
  SELECT 'runtime', COALESCE(NULLIF(p.runtime, ''), 'unknown'), COALESCE(NULLIF(p.runtime, ''), 'unknown'),
         AVG(CASE WHEN p.stage = 'resource' THEN p.duration_ms END), SUM(p.stage = 'resource'),
         AVG(CASE WHEN p.stage = 'resource_to_first_frame' THEN p.duration_ms END), SUM(p.stage = 'resource_to_first_frame'),
         AVG(CASE WHEN p.stage = 'first_frame_to_playable' THEN p.duration_ms END), SUM(p.stage = 'first_frame_to_playable'),
         AVG(CASE WHEN p.stage = 'rom_load' THEN p.duration_ms END), SUM(p.stage = 'rom_load'),
         SUM(p.stage = 'rom_cache_hit'),
         AVG(CASE WHEN p.stage = 'core_warm' THEN p.duration_ms END), SUM(p.stage = 'core_warm'),
         AVG(CASE WHEN p.stage = 'core_first_byte' THEN p.duration_ms END), SUM(p.stage = 'core_first_byte'),
         AVG(CASE WHEN p.stage = 'core_load' THEN p.duration_ms END), SUM(p.stage = 'core_load'),
         AVG(CASE WHEN p.stage = 'core_load_first_byte' THEN p.duration_ms END), SUM(p.stage = 'core_load_first_byte'),
         SUM(p.stage = 'core_cache_hit'),
         SUM(p.stage = 'core_warm_match'), SUM(p.stage = 'core_warm_match' AND p.duration_ms > 0),
         SUM(p.stage = 'core_warm_ready_at_load'), SUM(p.stage = 'core_warm_pending_at_load'), SUM(p.stage = 'core_warm_late_at_load'),
         AVG(CASE WHEN p.stage = 'resource_to_runtime_ready' THEN p.duration_ms END), SUM(p.stage = 'resource_to_runtime_ready'),
         AVG(CASE WHEN p.stage = 'rom_unpack' THEN p.duration_ms END), SUM(p.stage = 'rom_unpack'),
         AVG(CASE WHEN p.stage = 'rom_cache_lookup' THEN p.duration_ms END), SUM(p.stage = 'rom_cache_lookup'),
         AVG(CASE WHEN p.stage = 'rom_cache_hit_prepare' THEN p.duration_ms END), SUM(p.stage = 'rom_cache_hit_prepare'),
         AVG(CASE WHEN p.stage = 'rom_network_first_byte' THEN p.duration_ms END), SUM(p.stage = 'rom_network_first_byte'),
         AVG(CASE WHEN p.stage = 'rom_network_body' THEN p.duration_ms END), SUM(p.stage = 'rom_network_body'),
         AVG(CASE WHEN p.stage = 'rom_network_transfer' THEN p.duration_ms END), SUM(p.stage = 'rom_network_transfer')
    FROM phase_samples p
   GROUP BY COALESCE(NULLIF(p.runtime, ''), 'unknown')
  UNION ALL
  SELECT 'country', p.country, p.country,
         AVG(CASE WHEN p.stage = 'resource' THEN p.duration_ms END), SUM(p.stage = 'resource'),
         AVG(CASE WHEN p.stage = 'resource_to_first_frame' THEN p.duration_ms END), SUM(p.stage = 'resource_to_first_frame'),
         AVG(CASE WHEN p.stage = 'first_frame_to_playable' THEN p.duration_ms END), SUM(p.stage = 'first_frame_to_playable'),
         AVG(CASE WHEN p.stage = 'rom_load' THEN p.duration_ms END), SUM(p.stage = 'rom_load'),
         SUM(p.stage = 'rom_cache_hit'),
         AVG(CASE WHEN p.stage = 'core_warm' THEN p.duration_ms END), SUM(p.stage = 'core_warm'),
         AVG(CASE WHEN p.stage = 'core_first_byte' THEN p.duration_ms END), SUM(p.stage = 'core_first_byte'),
         AVG(CASE WHEN p.stage = 'core_load' THEN p.duration_ms END), SUM(p.stage = 'core_load'),
         AVG(CASE WHEN p.stage = 'core_load_first_byte' THEN p.duration_ms END), SUM(p.stage = 'core_load_first_byte'),
         SUM(p.stage = 'core_cache_hit'),
         SUM(p.stage = 'core_warm_match'), SUM(p.stage = 'core_warm_match' AND p.duration_ms > 0),
         SUM(p.stage = 'core_warm_ready_at_load'), SUM(p.stage = 'core_warm_pending_at_load'), SUM(p.stage = 'core_warm_late_at_load'),
         AVG(CASE WHEN p.stage = 'resource_to_runtime_ready' THEN p.duration_ms END), SUM(p.stage = 'resource_to_runtime_ready'),
         AVG(CASE WHEN p.stage = 'rom_unpack' THEN p.duration_ms END), SUM(p.stage = 'rom_unpack'),
         AVG(CASE WHEN p.stage = 'rom_cache_lookup' THEN p.duration_ms END), SUM(p.stage = 'rom_cache_lookup'),
         AVG(CASE WHEN p.stage = 'rom_cache_hit_prepare' THEN p.duration_ms END), SUM(p.stage = 'rom_cache_hit_prepare'),
         AVG(CASE WHEN p.stage = 'rom_network_first_byte' THEN p.duration_ms END), SUM(p.stage = 'rom_network_first_byte'),
         AVG(CASE WHEN p.stage = 'rom_network_body' THEN p.duration_ms END), SUM(p.stage = 'rom_network_body'),
         AVG(CASE WHEN p.stage = 'rom_network_transfer' THEN p.duration_ms END), SUM(p.stage = 'rom_network_transfer')
    FROM phase_samples p
   GROUP BY p.country
  )
  SELECT a.*, q.rom_load_p50_ms, q.rom_load_p90_ms,
         q.rom_network_first_byte_p50_ms, q.rom_network_first_byte_p90_ms,
         q.rom_network_transfer_p50_ms, q.rom_network_transfer_p90_ms,
         q.rom_network_body_p50_ms, q.rom_network_body_p90_ms,
         q.rom_unpack_p50_ms, q.rom_unpack_p90_ms,
         q.core_warm_p50_ms, q.core_warm_p90_ms, q.core_first_byte_p50_ms, q.core_first_byte_p90_ms,
         q.core_load_first_byte_p50_ms, q.core_load_first_byte_p90_ms,
         q.core_load_p50_ms, q.core_load_p90_ms
    FROM phase_aggregates a
  LEFT JOIN phase_quantile_summary q
      ON q.dimension = a.dimension AND q.id <=> a.id`

/** 按 ROM 大小、匿名线路 / 缓存状态与地区拆分真实网络下载，帮助验证慢尾来源。 */
const ROM_NETWORK_SIZE_QUERY = `
  WITH network_attempts AS (
    SELECT e.game_id, e.visit_id, e.attempt_id,
           MAX(e.country) AS country,
           MAX(CASE WHEN e.event = 'rom_network_complete' THEN e.detail END) AS network_detail,
           MIN(CASE WHEN e.event = 'rom_network_start' THEN e.elapsed_ms END) AS start_ms,
           MIN(CASE WHEN e.event = 'rom_network_first_byte' THEN e.elapsed_ms END) AS first_byte_ms,
           MIN(CASE WHEN e.event = 'rom_network_complete' THEN e.elapsed_ms END) AS complete_ms,
           MAX(CASE WHEN e.event = 'rom_network_start' THEN e.runtime END) AS start_runtime,
           MAX(CASE WHEN e.event = 'rom_network_first_byte' THEN e.runtime END) AS first_byte_runtime,
           MAX(CASE WHEN e.event = 'rom_network_complete' THEN e.runtime END) AS complete_runtime
      FROM game_startup_events e
     WHERE e.created_at >= ? AND e.attempt_id <> ''
       AND e.event IN ('rom_network_start', 'rom_network_first_byte', 'rom_network_complete')
     GROUP BY e.game_id, e.visit_id, e.attempt_id
  ), bucketed_attempts AS (
    SELECT country,
           CASE SUBSTRING_INDEX(network_detail, '|', 1)
             WHEN 'rom-size:le8MiB' THEN 'le8MiB'
             WHEN 'rom-size:8to64MiB' THEN '8to64MiB'
             WHEN 'rom-size:gt64MiB' THEN 'gt64MiB'
             WHEN 'rom-size:unknown' THEN 'unknown'
           END AS size_bucket,
           CASE
             WHEN LOCATE('|route:', network_detail) = 0 THEN 'unknown'
             WHEN SUBSTRING_INDEX(SUBSTRING_INDEX(network_detail, '|route:', -1), '|', 1) IN ('download', 'mirror', 'primary', 'same-origin', 'external', 'mixed', 'unknown')
               THEN SUBSTRING_INDEX(SUBSTRING_INDEX(network_detail, '|route:', -1), '|', 1)
             ELSE 'unknown'
           END AS route,
           CASE
             WHEN LOCATE('|cf-cache:', network_detail) = 0 THEN 'unknown'
             WHEN SUBSTRING_INDEX(SUBSTRING_INDEX(network_detail, '|cf-cache:', -1), '|', 1) IN ('hit', 'miss', 'other', 'unknown', 'mixed', 'partial')
               THEN SUBSTRING_INDEX(SUBSTRING_INDEX(network_detail, '|cf-cache:', -1), '|', 1)
             ELSE 'unknown'
           END AS cf_cache,
           CASE
             WHEN LOCATE('|edge-cache:', network_detail) = 0 THEN 'unknown'
             WHEN SUBSTRING_INDEX(SUBSTRING_INDEX(network_detail, '|edge-cache:', -1), '|', 1) IN ('hit', 'miss', 'other', 'unknown', 'mixed', 'partial')
               THEN SUBSTRING_INDEX(SUBSTRING_INDEX(network_detail, '|edge-cache:', -1), '|', 1)
             ELSE 'unknown'
           END AS worker_cache,
           CASE
             WHEN LOCATE('|eo-cache:', network_detail) = 0 THEN 'unknown'
             WHEN SUBSTRING_INDEX(network_detail, '|eo-cache:', -1) IN ('hit', 'miss', 'other', 'unknown', 'mixed', 'partial')
               THEN SUBSTRING_INDEX(network_detail, '|eo-cache:', -1)
             ELSE 'unknown'
           END AS edgeone_cache,
           start_ms, first_byte_ms, complete_ms,
           start_runtime, first_byte_runtime, complete_runtime
      FROM network_attempts
     WHERE SUBSTRING_INDEX(network_detail, '|', 1) IN ('rom-size:le8MiB', 'rom-size:8to64MiB', 'rom-size:gt64MiB', 'rom-size:unknown')
  ), network_samples AS (
    SELECT country, size_bucket, route, cf_cache, worker_cache, edgeone_cache, 'total' AS stage,
           complete_ms - start_ms AS duration_ms
      FROM bucketed_attempts
     WHERE start_ms IS NOT NULL AND complete_ms >= start_ms
       AND start_runtime = complete_runtime
    UNION ALL
    SELECT country, size_bucket, route, cf_cache, worker_cache, edgeone_cache, 'first_byte' AS stage,
           first_byte_ms - start_ms AS duration_ms
      FROM bucketed_attempts
     WHERE start_ms IS NOT NULL AND first_byte_ms >= start_ms
       AND start_runtime = first_byte_runtime
    UNION ALL
    SELECT country, size_bucket, route, cf_cache, worker_cache, edgeone_cache, 'after_first_byte' AS stage,
           complete_ms - first_byte_ms AS duration_ms
      FROM bucketed_attempts
     WHERE start_ms IS NOT NULL AND first_byte_ms >= start_ms
       AND complete_ms >= first_byte_ms
       AND start_runtime = first_byte_runtime
       AND first_byte_runtime = complete_runtime
  ), ranked_network_samples AS (
    SELECT country, size_bucket, route, cf_cache, worker_cache, edgeone_cache, stage, duration_ms,
           ROW_NUMBER() OVER (PARTITION BY country, size_bucket, route, cf_cache, worker_cache, edgeone_cache, stage ORDER BY duration_ms) AS sample_rank,
           COUNT(*) OVER (PARTITION BY country, size_bucket, route, cf_cache, worker_cache, edgeone_cache, stage) AS sample_count
      FROM network_samples
  )
  SELECT size_bucket, route, cf_cache, worker_cache, edgeone_cache, country,
         AVG(CASE WHEN stage = 'total' THEN duration_ms END) AS avg_network_ms,
         SUM(stage = 'total') AS network_samples,
         MAX(CASE WHEN stage = 'total' AND sample_rank = CEIL(sample_count * 0.5) THEN duration_ms END) AS network_p50_ms,
         MAX(CASE WHEN stage = 'total' AND sample_rank = CEIL(sample_count * 0.9) THEN duration_ms END) AS network_p90_ms,
         AVG(CASE WHEN stage = 'first_byte' THEN duration_ms END) AS avg_first_byte_ms,
         SUM(stage = 'first_byte') AS first_byte_samples,
         MAX(CASE WHEN stage = 'first_byte' AND sample_rank = CEIL(sample_count * 0.5) THEN duration_ms END) AS first_byte_p50_ms,
         MAX(CASE WHEN stage = 'first_byte' AND sample_rank = CEIL(sample_count * 0.9) THEN duration_ms END) AS first_byte_p90_ms,
         AVG(CASE WHEN stage = 'after_first_byte' THEN duration_ms END) AS avg_after_first_byte_ms,
         SUM(stage = 'after_first_byte') AS after_first_byte_samples,
         MAX(CASE WHEN stage = 'after_first_byte' AND sample_rank = CEIL(sample_count * 0.5) THEN duration_ms END) AS after_first_byte_p50_ms,
         MAX(CASE WHEN stage = 'after_first_byte' AND sample_rank = CEIL(sample_count * 0.9) THEN duration_ms END) AS after_first_byte_p90_ms
    FROM ranked_network_samples
   GROUP BY size_bucket, route, cf_cache, worker_cache, edgeone_cache, country
  HAVING SUM(stage = 'total') > 0
   ORDER BY network_samples DESC, size_bucket, country
   LIMIT 30`

/** 本机缓存按 ROM 大小与国家聚合；耗时从 ROM 阶段开始到验证、准备完成并交给运行时。 */
const ROM_CACHE_SIZE_QUERY = `
  WITH cache_attempts AS (
    SELECT e.game_id, e.visit_id, e.attempt_id,
           MAX(e.country) AS country,
           MAX(CASE WHEN e.event = 'rom_cache_hit' THEN e.detail END) AS cache_detail,
           MIN(CASE WHEN e.event = 'rom_load_start' THEN e.elapsed_ms END) AS start_ms,
           MIN(CASE WHEN e.event = 'rom_cache_hit' THEN e.elapsed_ms END) AS hit_ms,
           MAX(CASE WHEN e.event = 'rom_load_start' THEN e.runtime END) AS start_runtime,
           MAX(CASE WHEN e.event = 'rom_cache_hit' THEN e.runtime END) AS hit_runtime
      FROM game_startup_events e
     WHERE e.created_at >= ? AND e.attempt_id <> ''
       AND e.event IN ('rom_load_start', 'rom_cache_hit')
     GROUP BY e.game_id, e.visit_id, e.attempt_id
  ), cache_samples AS (
    SELECT country,
           CASE cache_detail
             WHEN 'rom-size:le8MiB' THEN 'le8MiB'
             WHEN 'rom-size:8to64MiB' THEN '8to64MiB'
             WHEN 'rom-size:gt64MiB' THEN 'gt64MiB'
             WHEN 'rom-size:unknown' THEN 'unknown'
           END AS size_bucket,
           hit_ms - start_ms AS duration_ms
      FROM cache_attempts
     WHERE cache_detail IN ('rom-size:le8MiB', 'rom-size:8to64MiB', 'rom-size:gt64MiB', 'rom-size:unknown')
       AND start_ms IS NOT NULL AND hit_ms >= start_ms
       AND start_runtime = hit_runtime
  ), ranked_cache_samples AS (
    SELECT country, size_bucket, duration_ms,
           ROW_NUMBER() OVER (PARTITION BY country, size_bucket ORDER BY duration_ms) AS sample_rank,
           COUNT(*) OVER (PARTITION BY country, size_bucket) AS sample_count
      FROM cache_samples
  )
  SELECT size_bucket, country,
         COUNT(*) AS samples,
         AVG(duration_ms) AS avg_prepare_ms,
         MAX(CASE WHEN sample_rank = CEIL(sample_count * 0.5) THEN duration_ms END) AS prepare_p50_ms,
         MAX(CASE WHEN sample_rank = CEIL(sample_count * 0.9) THEN duration_ms END) AS prepare_p90_ms
    FROM ranked_cache_samples
   GROUP BY size_bucket, country
   ORDER BY samples DESC, size_bucket, country
   LIMIT 20`

async function grouped(cutoff, dimension) {
  const definitions = {
    game: {
      select: 'g.slug AS id, COALESCE(NULLIF(g.title_zh, \'\'), g.title) AS label',
      join: 'JOIN games g ON g.id = e.game_id',
      group: 'e.game_id, g.slug, g.title_zh, g.title',
    },
    runtime: { select: "COALESCE(NULLIF(e.runtime, ''), 'unknown') AS id, COALESCE(NULLIF(e.runtime, ''), 'unknown') AS label", join: '', group: 'e.runtime' },
    country: { select: 'e.country AS id, e.country AS label', join: '', group: 'e.country' },
  }
  const def = definitions[dimension]
  if (!def) throw new Error('未知的启动统计维度')
  const rows = await query(
    `SELECT ${def.select}, ${AGGREGATES}
       FROM game_startup_events e
       ${def.join}
      WHERE e.created_at >= ?
      GROUP BY ${def.group}
      ORDER BY starts DESC, slow_starts DESC
      LIMIT 50`,
    [cutoff],
  )
  return rows.map((row) => ({ id: String(row.id), label: String(row.label), ...shapeAggregate(row) }))
}

/** 后台概览只拉最近 1～90 天；长周期原始事件仍受上面的 90 天保留期约束。 */
export async function startupStats(rawDays = 7, rawQuery = '') {
  const days = Math.max(1, Math.min(90, Math.round(Number(rawDays) || 7)))
  const cutoff = cutoffFor(days)
  const search = text(rawQuery, 80)
  const [summaryRows, byGame, byRuntime, byCountry, phaseRows, coreRouteRows, romNetworkSizeRows, romCacheSizeRows, fallbackRoutes, recentSlow, recentFailures] = await Promise.all([
    query(`SELECT ${AGGREGATES} FROM game_startup_events e WHERE e.created_at >= ?`, [cutoff]),
    grouped(cutoff, 'game'),
    grouped(cutoff, 'runtime'),
    grouped(cutoff, 'country'),
    query(PHASE_TIMING_QUERY, [cutoff]),
    query(CORE_ROUTE_TIMING_QUERY, [cutoff]),
    query(ROM_NETWORK_SIZE_QUERY, [cutoff]),
    query(ROM_CACHE_SIZE_QUERY, [cutoff]),
    query(FALLBACK_ROUTE_QUERY, [cutoff]),
    query(
      `SELECT g.slug, COALESCE(NULLIF(g.title_zh, ''), g.title) AS title,
              e.runtime, e.country, e.elapsed_ms AS elapsedMs, e.created_at AS createdAt
         FROM game_startup_events e
         JOIN games g ON g.id = e.game_id
        WHERE e.event = 'slow_start' AND e.elapsed_ms >= ? AND e.created_at >= ?
        ORDER BY e.created_at DESC
        LIMIT 20`,
      [STARTUP_SLOW_MS, cutoff],
    ),
    query(
      `SELECT e.id, g.slug, COALESCE(NULLIF(g.title_zh, ''), g.title) AS title,
              e.platform, e.runtime, e.country, e.event, e.elapsed_ms AS elapsedMs,
              e.detail, e.created_at AS createdAt
         FROM game_startup_events e
         JOIN games g ON g.id = e.game_id
        WHERE e.event IN ('failed', 'timeout') AND e.created_at >= ?
          AND (? = '' OR LOWER(CONCAT_WS(' ', g.slug, g.title, g.title_zh)) LIKE LOWER(?))
        ORDER BY e.created_at DESC, e.id DESC
        LIMIT 50`,
      [cutoff, search, `%${search}%`],
    ),
  ])
  const phaseByDimension = { game: new Map(), runtime: new Map(), country: new Map() }
  let summaryPhase = shapePhaseTiming()
  for (const row of phaseRows) {
    const phase = shapePhaseTiming(row)
    if (row.dimension === 'summary') summaryPhase = phase
    else phaseByDimension[row.dimension]?.set(String(row.id), phase)
  }
  const withPhaseTiming = (rows, dimension) => rows.map((row) => ({
    ...row,
    ...(phaseByDimension[dimension].get(row.id) ?? shapePhaseTiming()),
  }))
  return {
    days,
    slowThresholdMs: STARTUP_SLOW_MS,
    summary: { ...shapeAggregate(summaryRows[0]), ...summaryPhase },
    byGame: withPhaseTiming(byGame, 'game'),
    byRuntime: withPhaseTiming(byRuntime, 'runtime'),
    byCountry: withPhaseTiming(byCountry, 'country'),
    coreRoutes: coreRouteRows.map(shapeCoreRoute),
    romNetworkSizes: romNetworkSizeRows.map(shapeRomNetworkSize),
    romCacheSizes: romCacheSizeRows.map(shapeRomCacheSize),
    fallbackRoutes: fallbackRoutes.map(shapeFallbackRoute),
    recentSlow,
    recentFailures: recentFailures.map((row) => ({
      ...row,
      id: String(row.id),
      detail: sanitizeStartupDetail(row.detail),
    })),
  }
}
