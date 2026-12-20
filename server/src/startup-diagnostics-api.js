/**
 * 后台「错误诊断」的只读机器接口。列表用稳定游标分页；返回前继续使用入库时的白名单、
 * 脱敏与历史重分类规则，避免为了方便 AI 分析而重新暴露 IP、完整 UA、令牌或 ROM 地址。
 */
import { createHash } from 'node:crypto'
import { query } from './db.js'
import { DIAGNOSTIC_EVENTS, scrub, shapeSample } from './startup-diagnostics.js'

export const STARTUP_DIAGNOSTICS_API_VERSION = 1
export const STARTUP_DIAGNOSTICS_DEFAULT_DAYS = 7
export const STARTUP_DIAGNOSTICS_MAX_DAYS = 30
export const STARTUP_DIAGNOSTICS_MAX_PAGE_SIZE = 100

const IMPORTANT_EVENTS = ['failed', 'timeout', 'slow_start']
const ALL_EVENTS = [...DIAGNOSTIC_EVENTS]
const CURSOR_AT_RE = /^\d{1,12}$/
const CURSOR_ID_RE = /^\d{1,20}$/

export class StartupDiagnosticsApiError extends Error {
  constructor(code, message, field = '') {
    super(message)
    this.name = 'StartupDiagnosticsApiError'
    this.code = code
    this.field = field
  }
}

function scalar(input, field) {
  if (input === undefined) return undefined
  if (typeof input !== 'string' && typeof input !== 'number') {
    throw new StartupDiagnosticsApiError('invalid_parameter', `${field} 必须是单个字符串值`, field)
  }
  return String(input)
}

function integerParam(raw, field, fallback, min, max) {
  const value = scalar(raw, field)
  if (value === undefined) return fallback
  if (!/^\d+$/.test(value)) {
    throw new StartupDiagnosticsApiError('invalid_parameter', `${field} 必须是整数`, field)
  }
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw new StartupDiagnosticsApiError('invalid_parameter', `${field} 范围应为 ${min}..${max}`, field)
  }
  return number
}

function filterFingerprint(filters) {
  return createHash('sha256').update(JSON.stringify({
    days: filters.days,
    events: filters.events,
    runtime: filters.runtime,
    platform: filters.platform,
    q: filters.q,
    noise: filters.noise,
  })).digest('hex').slice(0, 20)
}

function decodeCursor(raw, field, fingerprint, days, nowSeconds) {
  const value = scalar(raw, field)
  if (value === undefined || value === '') return null
  if (!/^[A-Za-z\d_-]{1,256}$/.test(value)) {
    throw new StartupDiagnosticsApiError('invalid_cursor', `${field} 格式不正确`, field)
  }
  let payload
  try {
    payload = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
  } catch {
    throw new StartupDiagnosticsApiError('invalid_cursor', `${field} 无法解析`, field)
  }
  if (!payload || payload.v !== 1 || !CURSOR_AT_RE.test(String(payload.at ?? ''))
    || !CURSOR_ID_RE.test(String(payload.id ?? '')) || !Number.isSafeInteger(payload.to)
    || payload.to < nowSeconds - STARTUP_DIAGNOSTICS_MAX_DAYS * 86_400
    || payload.to > nowSeconds + 60 || payload.days !== days || payload.filter !== fingerprint) {
    throw new StartupDiagnosticsApiError('invalid_cursor', `${field} 已失效或与当前筛选条件不匹配`, field)
  }
  return { at: Number(payload.at), id: String(payload.id), to: payload.to }
}

function encodeCursor(row, filters) {
  return Buffer.from(JSON.stringify({
    v: 1,
    at: Number(row.cursorAt),
    id: String(row.id),
    to: filters.toSeconds,
    days: filters.days,
    filter: filters.fingerprint,
  })).toString('base64url')
}

/** 校验筛选项并固定本轮分页的时间上界，翻页时不会漏掉新写入的错误记录。 */
export function normalizeStartupDiagnosticsApiQuery(rawQuery = {}, now = new Date()) {
  const days = integerParam(rawQuery.days, 'days', STARTUP_DIAGNOSTICS_DEFAULT_DAYS, 1, STARTUP_DIAGNOSTICS_MAX_DAYS)
  const limit = integerParam(rawQuery.limit, 'limit', 50, 1, STARTUP_DIAGNOSTICS_MAX_PAGE_SIZE)
  const event = scalar(rawQuery.event, 'event') ?? 'important'
  if (event !== 'important' && event !== 'all' && !DIAGNOSTIC_EVENTS.has(event)) {
    throw new StartupDiagnosticsApiError('invalid_parameter', 'event 必须是 important、all、failed、timeout、slow_start 或 recovered', 'event')
  }
  const events = event === 'important' ? IMPORTANT_EVENTS : event === 'all' ? ALL_EVENTS : [event]
  const runtime = scalar(rawQuery.runtime, 'runtime') ?? ''
  const platform = scalar(rawQuery.platform, 'platform') ?? ''
  if (runtime && !/^[a-z0-9_-]{1,32}$/i.test(runtime)) {
    throw new StartupDiagnosticsApiError('invalid_parameter', 'runtime 只能包含字母、数字、下划线和连字符', 'runtime')
  }
  if (platform && !/^[a-z0-9_-]{1,20}$/i.test(platform)) {
    throw new StartupDiagnosticsApiError('invalid_parameter', 'platform 只能包含字母、数字、下划线和连字符', 'platform')
  }
  const q = scrub(scalar(rawQuery.q, 'q') ?? '', 80)
  const requestedNoise = scalar(rawQuery.noise, 'noise')
  const noise = requestedNoise ?? (event === 'recovered' ? 'show' : 'hide')
  if (noise !== 'show' && noise !== 'hide') {
    throw new StartupDiagnosticsApiError('invalid_parameter', 'noise 必须是 show 或 hide', 'noise')
  }

  const filterOptions = { days, event, events, runtime, platform, q, noise }
  const fingerprint = filterFingerprint(filterOptions)
  const nowSeconds = Math.floor(now.getTime() / 1000)
  const diagnosticsCursor = decodeCursor(rawQuery.cursor, 'cursor', fingerprint, days, nowSeconds)
  const missingCursor = decodeCursor(rawQuery.missingCursor, 'missingCursor', fingerprint, days, nowSeconds)
  if (diagnosticsCursor && missingCursor && diagnosticsCursor.to !== missingCursor.to) {
    throw new StartupDiagnosticsApiError('invalid_cursor', '两个分页游标不属于同一数据快照', 'missingCursor')
  }
  const toSeconds = diagnosticsCursor?.to ?? missingCursor?.to ?? nowSeconds
  return {
    ...filterOptions,
    limit,
    fingerprint,
    diagnosticsCursor,
    missingCursor,
    toSeconds,
    fromSeconds: toSeconds - days * 86_400,
  }
}

function diagnosticWhere(filters, cursor = null) {
  const clauses = [
    'd.created_at >= FROM_UNIXTIME(?)',
    'd.created_at <= FROM_UNIXTIME(?)',
    `d.event IN (${filters.events.map(() => '?').join(', ')})`,
  ]
  const params = [filters.fromSeconds, filters.toSeconds, ...filters.events]
  if (filters.runtime) {
    clauses.push('d.runtime = ?')
    params.push(filters.runtime)
  }
  if (filters.platform) {
    clauses.push('d.platform = ?')
    params.push(filters.platform)
  }
  if (filters.q) {
    clauses.push("CONCAT_WS(' ', g.slug, g.title, g.title_zh, d.signature_text, d.browser, d.os, d.runtime, d.platform, d.payload) LIKE ?")
    params.push(`%${filters.q}%`)
  }
  if (filters.noise === 'hide') {
    clauses.push("d.event <> 'recovered' AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(CASE WHEN JSON_VALID(d.payload) THEN d.payload ELSE '{}' END, '$.automation.cohort')), '') = ''")
  }
  if (cursor) {
    clauses.push('(d.created_at < FROM_UNIXTIME(?) OR (d.created_at = FROM_UNIXTIME(?) AND d.id < CAST(? AS UNSIGNED)))')
    params.push(cursor.at, cursor.at, cursor.id)
  }
  return { sql: clauses.join('\n        AND '), params }
}

function funnelWhere(filters, cursor = null) {
  const clauses = [
    'e.created_at >= FROM_UNIXTIME(?)',
    'e.created_at <= FROM_UNIXTIME(?)',
    `e.event IN (${filters.events.map(() => '?').join(', ')})`,
  ]
  const params = [filters.fromSeconds, filters.toSeconds, ...filters.events]
  if (filters.runtime) {
    clauses.push('e.runtime = ?')
    params.push(filters.runtime)
  }
  if (filters.platform) {
    clauses.push('e.platform = ?')
    params.push(filters.platform)
  }
  if (filters.q) {
    clauses.push("CONCAT_WS(' ', g.slug, g.title, g.title_zh, e.event, e.runtime, e.platform, e.detail) LIKE ?")
    params.push(`%${filters.q}%`)
  }
  if (filters.noise === 'hide') clauses.push("e.event <> 'recovered'")
  clauses.push(`NOT EXISTS (
    SELECT 1 FROM game_startup_diagnostics d
     WHERE d.game_id = e.game_id AND d.visit_id = e.visit_id
       AND d.attempt_id = e.attempt_id AND d.event = e.event
  )`)
  if (cursor) {
    clauses.push('(e.created_at < FROM_UNIXTIME(?) OR (e.created_at = FROM_UNIXTIME(?) AND e.id < CAST(? AS UNSIGNED)))')
    params.push(cursor.at, cursor.at, cursor.id)
  }
  return { sql: clauses.join('\n        AND '), params }
}

function cursorSqlSeconds(rows) {
  return rows.map((row) => ({ ...row, cursorAt: Number(row.cursorAt) }))
}

const SAMPLE_COLUMNS = `d.id, d.event, d.runtime, d.platform, d.country, d.os, d.browser, d.device,
  d.elapsed_ms AS elapsedMs, d.signature, d.signature_text AS signatureText, d.payload,
  d.created_at AS createdAt, g.id AS gameId, g.slug, COALESCE(NULLIF(g.title_zh, ''), g.title) AS title`

function countValue(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number : 0
}

function toIso(value) {
  if (value == null) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function attemptKey(row) {
  return `${row.gameId}\u0000${row.visitId}\u0000${row.attemptId}`
}

async function funnelTimelines(rows, queryFn) {
  const unique = new Map()
  for (const row of rows) unique.set(attemptKey(row), row)
  if (!unique.size) return new Map()
  const pairs = [...unique.values()]
  const pairSql = pairs.map(() => '(e.game_id = ? AND e.visit_id = ? AND e.attempt_id = ?)').join(' OR ')
  const params = pairs.flatMap((row) => [row.gameId, row.visitId, row.attemptId])
  const events = await queryFn(
    `SELECT e.game_id AS gameId, e.visit_id AS visitId, e.attempt_id AS attemptId,
            e.event, e.runtime, e.platform, e.country, e.elapsed_ms AS elapsedMs,
            e.detail, e.created_at AS createdAt
       FROM game_startup_events e
      WHERE ${pairSql}
      ORDER BY e.elapsed_ms ASC, e.id ASC`,
    params,
  )
  const timelines = new Map([...unique.keys()].map((key) => [key, []]))
  for (const row of events) {
    const key = attemptKey(row)
    const timeline = timelines.get(key)
    if (!timeline) continue
    timeline.push({
      event: String(row.event ?? ''),
      runtime: String(row.runtime ?? ''),
      platform: String(row.platform ?? ''),
      country: String(row.country ?? 'XX'),
      elapsedMs: row.elapsedMs == null ? null : countValue(row.elapsedMs),
      detail: scrub(row.detail ?? '', 160),
      createdAt: toIso(row.createdAt),
    })
  }
  return timelines
}

function shapeDiagnostic(row, timelines) {
  const sample = shapeSample(row)
  const diagnosis = sample.diagnostics?.diagnosis ?? null
  const message = scrub(sample.diagnostics?.reason || sample.signatureText || '', 600)
  return {
    kind: 'diagnostic',
    ...sample,
    signatureText: scrub(sample.signatureText, 200),
    game: { id: String(row.gameId), slug: sample.slug, title: sample.title },
    correlation: { visitId: String(row.visitId), attemptId: String(row.attemptId) },
    error: {
      code: diagnosis?.code ?? 'unknown',
      category: diagnosis?.phase ?? 'unknown',
      label: diagnosis?.label ?? '原因未能自动识别',
      confidence: diagnosis?.confidence ?? 'low',
      signals: diagnosis?.signals ?? [],
      message,
      artifact: diagnosis?.artifact ?? null,
    },
    serverFunnel: timelines.get(attemptKey(row)) ?? [],
  }
}

function shapeMissingEvent(row, timelines) {
  return {
    kind: 'missing_diagnostic',
    id: String(row.id),
    game: { id: String(row.gameId), slug: String(row.slug), title: String(row.title ?? row.slug) },
    correlation: { visitId: String(row.visitId), attemptId: String(row.attemptId) },
    event: String(row.event),
    runtime: String(row.runtime ?? ''),
    platform: String(row.platform ?? ''),
    country: String(row.country ?? 'XX'),
    elapsedMs: row.elapsedMs == null ? null : countValue(row.elapsedMs),
    createdAt: toIso(row.createdAt),
    diagnosticPackage: {
      available: false,
      missingReasonCode: 'no_associated_diagnostic_record',
      causeKnown: false,
    },
    browser: null,
    os: null,
    device: null,
    cohort: null,
    automation: null,
    environment: null,
    error: {
      code: 'diagnostic_missing',
      category: 'observability',
      label: '没有关联的详细诊断包',
      confidence: 'high',
      signals: ['diagnostic.package_missing'],
      message: scrub(row.detail ?? '', 160),
    },
    serverFunnel: timelines.get(attemptKey(row)) ?? [],
  }
}

function coverageSummary(rows) {
  const counts = new Map()
  for (const row of rows) {
    const key = `${row.kind}\u0000${row.event}`
    counts.set(key, countValue(row.count))
  }
  const byEvent = ALL_EVENTS.map((event) => {
    const funnelEvents = counts.get(`funnel\u0000${event}`) ?? 0
    const diagnosticRecords = counts.get(`diagnostics\u0000${event}`) ?? 0
    const missingPackages = counts.get(`missing\u0000${event}`) ?? 0
    return {
      event,
      funnelEvents,
      diagnosticRecords,
      missingPackages,
      coveragePercent: funnelEvents ? Math.round((diagnosticRecords / funnelEvents) * 10_000) / 100 : null,
    }
  })
  return {
    funnelEvents: byEvent.reduce((sum, row) => sum + row.funnelEvents, 0),
    diagnosticRecords: byEvent.reduce((sum, row) => sum + row.diagnosticRecords, 0),
    missingPackages: byEvent.reduce((sum, row) => sum + row.missingPackages, 0),
    byEvent,
  }
}

/**
 * 读取完整、安全的诊断记录、后台漏斗中缺少关联诊断包的失败事件，以及覆盖率与归组摘要。
 * queryFn 可由测试替换；线上调用只能使用后端数据库只读查询。
 */
export async function startupDiagnosticsApiData(rawQuery = {}, { queryFn = query, now = new Date() } = {}) {
  const filters = normalizeStartupDiagnosticsApiQuery(rawQuery, now)
  const diagBase = diagnosticWhere(filters)
  const diagPage = diagnosticWhere(filters, filters.diagnosticsCursor)
  const missingBase = funnelWhere(filters)
  const missingPage = funnelWhere(filters, filters.missingCursor)
  const pageSize = filters.limit + 1
  const eventList = ALL_EVENTS.map(() => '?').join(', ')
  const windowParams = [filters.fromSeconds, filters.toSeconds]
  const [matchRows, groupRows, diagnosticRowsRaw, missingCountRows, missingRowsRaw, coverageRows] = await Promise.all([
    queryFn(
      `SELECT COUNT(*) AS recordCount, COUNT(DISTINCT d.visit_id) AS visitCount,
              SUM(d.event = 'failed') AS failed, SUM(d.event = 'timeout') AS timeout,
              SUM(d.event = 'slow_start') AS slowStart, SUM(d.event = 'recovered') AS recovered,
              SUM(d.event = 'runtime_failed') AS runtimeFailed
         FROM game_startup_diagnostics d JOIN games g ON g.id = d.game_id
        WHERE ${diagBase.sql}`,
      diagBase.params,
    ),
    queryFn(
      `SELECT d.signature, d.signature_text AS signatureText, d.event, d.runtime,
              COUNT(*) AS records, COUNT(DISTINCT d.visit_id) AS visits,
              MIN(d.created_at) AS firstSeen, MAX(d.created_at) AS lastSeen
         FROM game_startup_diagnostics d JOIN games g ON g.id = d.game_id
        WHERE ${diagBase.sql}
        GROUP BY d.signature, d.signature_text, d.event, d.runtime
        ORDER BY visits DESC, records DESC, lastSeen DESC
        LIMIT 201`,
      diagBase.params,
    ),
    queryFn(
      `SELECT ${SAMPLE_COLUMNS}, UNIX_TIMESTAMP(d.created_at) AS cursorAt,
              d.visit_id AS visitId, d.attempt_id AS attemptId
         FROM game_startup_diagnostics d JOIN games g ON g.id = d.game_id
        WHERE ${diagPage.sql}
        ORDER BY d.created_at DESC, d.id DESC
        LIMIT ${pageSize}`,
      diagPage.params,
    ),
    queryFn(
      `SELECT COUNT(*) AS missingCount
         FROM game_startup_events e JOIN games g ON g.id = e.game_id
        WHERE ${missingBase.sql}`,
      missingBase.params,
    ),
    queryFn(
      `SELECT e.id, e.game_id AS gameId, e.visit_id AS visitId, e.attempt_id AS attemptId,
              e.event, e.runtime, e.platform, e.country, e.elapsed_ms AS elapsedMs,
              e.detail, e.created_at AS createdAt, g.slug,
              COALESCE(NULLIF(g.title_zh, ''), g.title) AS title,
              UNIX_TIMESTAMP(e.created_at) AS cursorAt
         FROM game_startup_events e JOIN games g ON g.id = e.game_id
        WHERE ${missingPage.sql}
        ORDER BY e.created_at DESC, e.id DESC
        LIMIT ${pageSize}`,
      missingPage.params,
    ),
    queryFn(
      `SELECT 'funnel' AS kind, e.event, COUNT(*) AS count
         FROM game_startup_events e
        WHERE e.created_at >= FROM_UNIXTIME(?) AND e.created_at <= FROM_UNIXTIME(?)
          AND e.event IN (${eventList})
        GROUP BY e.event
       UNION ALL
       SELECT 'diagnostics' AS kind, d.event, COUNT(*) AS count
         FROM game_startup_diagnostics d
        WHERE d.created_at >= FROM_UNIXTIME(?) AND d.created_at <= FROM_UNIXTIME(?)
          AND d.event IN (${eventList})
        GROUP BY d.event
       UNION ALL
       SELECT 'missing' AS kind, e.event, COUNT(*) AS count
         FROM game_startup_events e
        WHERE e.created_at >= FROM_UNIXTIME(?) AND e.created_at <= FROM_UNIXTIME(?)
          AND e.event IN (${eventList})
          AND NOT EXISTS (
            SELECT 1 FROM game_startup_diagnostics d
             WHERE d.game_id = e.game_id AND d.visit_id = e.visit_id
               AND d.attempt_id = e.attempt_id AND d.event = e.event
          )
        GROUP BY e.event`,
      [...windowParams, ...ALL_EVENTS, ...windowParams, ...ALL_EVENTS, ...windowParams, ...ALL_EVENTS],
    ),
  ])

  const diagnosticHasMore = diagnosticRowsRaw.length > filters.limit
  const missingHasMore = missingRowsRaw.length > filters.limit
  const diagnosticRows = cursorSqlSeconds(diagnosticRowsRaw.slice(0, filters.limit))
  const missingRows = cursorSqlSeconds(missingRowsRaw.slice(0, filters.limit))
  const timelines = await funnelTimelines([...diagnosticRows, ...missingRows], queryFn)
  const match = matchRows[0] ?? {}
  const totalGroups = groupRows.length
  const groups = groupRows.slice(0, 200).map((row) => ({
    signature: String(row.signature),
    signatureText: scrub(row.signatureText ?? '', 200),
    event: String(row.event),
    runtime: String(row.runtime ?? ''),
    records: countValue(row.records),
    visits: countValue(row.visits),
    firstSeen: toIso(row.firstSeen),
    lastSeen: toIso(row.lastSeen),
  }))
  const coverage = coverageSummary(coverageRows)
  const diagnosticItems = diagnosticRows.map((row) => shapeDiagnostic(row, timelines))
  const missingItems = missingRows.map((row) => shapeMissingEvent(row, timelines))
  const diagnosticsLast = diagnosticRows.at(-1)
  const missingLast = missingRows.at(-1)

  return {
    apiVersion: STARTUP_DIAGNOSTICS_API_VERSION,
    schema: '8bitgo.startup-diagnostics',
    generatedAt: now.toISOString(),
    window: {
      days: filters.days,
      from: new Date(filters.fromSeconds * 1000).toISOString(),
      to: new Date(filters.toSeconds * 1000).toISOString(),
      retentionDays: STARTUP_DIAGNOSTICS_MAX_DAYS,
    },
    filters: {
      event: filters.event,
      events: filters.events,
      runtime: filters.runtime,
      platform: filters.platform,
      q: filters.q,
      noise: filters.noise,
      limit: filters.limit,
    },
    summary: {
      diagnostics: {
        records: countValue(match.recordCount),
        visits: countValue(match.visitCount),
        byEvent: {
          failed: countValue(match.failed),
          timeout: countValue(match.timeout),
          slow_start: countValue(match.slowStart),
          recovered: countValue(match.recovered),
          runtime_failed: countValue(match.runtimeFailed),
        },
        groupsReturned: groups.length,
        groupsTruncated: totalGroups > 200,
      },
      missingDiagnosticPackages: countValue(missingCountRows[0]?.missingCount),
      coverage,
    },
    groups,
    diagnostics: {
      total: countValue(match.recordCount),
      uniqueVisits: countValue(match.visitCount),
      items: diagnosticItems,
      nextCursor: diagnosticHasMore && diagnosticsLast ? encodeCursor(diagnosticsLast, filters) : null,
    },
    missingDiagnostics: {
      total: countValue(missingCountRows[0]?.missingCount),
      items: missingItems,
      nextCursor: missingHasMore && missingLast ? encodeCursor(missingLast, filters) : null,
    },
  }
}
