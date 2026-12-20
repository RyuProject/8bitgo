import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import {
  normalizeStartupDiagnosticsApiQuery,
  startupDiagnosticsApiData,
  StartupDiagnosticsApiError,
} from '../src/startup-diagnostics-api.js'

const NOW = new Date('2026-12-12T08:00:00.000Z')
const NOW_SECONDS = Math.floor(NOW.getTime() / 1000)
const diagnosticPayload = {
  capture: { level: 'full' },
  build: 'index-test',
  reason: 'Fetch https://assets.example.test/roms/private.8bg?token=secret failed from 192.168.1.25',
  env: {
    mem: 8, cores: 8, net: { type: '3g', downlink: 1.3, rtt: 250, saveData: false },
    screen: '1920x1080@1', touch: 0, lang: 'zh-CN', coi: false, sab: false, bits: '64',
    online: true, hiddenMs: 0, visible: true,
  },
  attempt: { index: 1, sinceStartMs: 1_250 },
  timeline: [{ t: 0, e: 'start_click' }, { t: 1_200, e: 'failed' }],
  logs: [{ t: 1_199, s: 'page', l: 'error', m: 'Failed request for https://assets.example.test/roms/private.8bg?token=secret from 192.168.1.25' }],
  resources: [{ n: 'assets.example.test/roms/…/private.8bg', i: 'fetch', at: 900, d: 200, tx: 0, sz: 0, st: 400, p: 'h2' }],
  diagnosis: { code: 'network_failure', label: '网络请求失败', phase: 'network', confidence: 'high', signals: ['error.network'] },
  automation: { cohort: '', signals: [] },
}

function diagnosticRow(id, createdAtSeconds, visitId = `visit-${id}`) {
  return {
    id: String(id), gameId: '42', slug: 'super-mario-bros', title: '超级玛丽奥兄弟',
    event: 'failed', runtime: 'emulatorjs', platform: 'nes', country: 'CN', browser: 'Edge 157',
    os: 'Windows', device: 'desktop', elapsedMs: 1_200, signature: '0123456789abcdef',
    signatureText: 'failed · emulatorjs · 网络请求失败', payload: JSON.stringify(diagnosticPayload),
    createdAt: new Date(createdAtSeconds * 1000), visitId, attemptId: `attempt-${id}`,
    cursorAt: String(createdAtSeconds),
  }
}

function missingRow(id, visitId = `missing-visit-${id}`) {
  return {
    id: String(id), gameId: '42', slug: 'super-mario-bros', title: '超级玛丽奥兄弟',
    event: 'timeout', runtime: 'emulatorjs', platform: 'nes', country: 'CN', elapsedMs: 120_000,
    detail: '连续 120 秒没有启动进度或可玩信号', createdAt: new Date((NOW_SECONDS - 2) * 1000),
    visitId, attemptId: `missing-attempt-${id}`, cursorAt: String(NOW_SECONDS - 2),
  }
}

function fakeQuery() {
  const calls = []
  const queryFn = async (sql, params = []) => {
    calls.push({ sql, params })
    if (sql.includes('AS recordCount')) return [{ recordCount: '2', visitCount: '2', failed: '1', timeout: '1', slowStart: '0', recovered: '0' }]
    if (sql.includes('GROUP BY d.signature')) return [{
      signature: '0123456789abcdef', signatureText: 'failed · emulatorjs · 网络请求失败',
      event: 'failed', runtime: 'emulatorjs', records: '1', visits: '1',
      firstSeen: new Date((NOW_SECONDS - 4) * 1000), lastSeen: new Date((NOW_SECONDS - 2) * 1000),
    }]
    if (sql.includes('AS missingCount')) return [{ missingCount: '2' }]
    if (sql.includes("SELECT 'funnel' AS kind")) return [
      { kind: 'funnel', event: 'failed', count: '2' },
      { kind: 'diagnostics', event: 'failed', count: '1' },
      { kind: 'missing', event: 'failed', count: '1' },
      { kind: 'funnel', event: 'timeout', count: '1' },
      { kind: 'diagnostics', event: 'timeout', count: '1' },
    ]
    if (sql.includes('AS cursorAt') && sql.includes('FROM game_startup_diagnostics d')) {
      if (sql.includes('d.created_at < FROM_UNIXTIME(?)')) return [diagnosticRow(100, NOW_SECONDS - 3)]
      return [diagnosticRow(101, NOW_SECONDS - 2), diagnosticRow(100, NOW_SECONDS - 3)]
    }
    if (sql.includes('AS cursorAt') && sql.includes('FROM game_startup_events e JOIN games')) {
      if (sql.includes('e.created_at < FROM_UNIXTIME(?)')) return [missingRow(10)]
      return [missingRow(11), missingRow(10)]
    }
    if (sql.includes('FROM game_startup_events e') && sql.includes('WHERE (e.game_id')) return [
      { gameId: '42', visitId: 'visit-101', attemptId: 'attempt-101', event: 'start_click', runtime: 'emulatorjs', platform: 'nes', country: 'CN', elapsedMs: 0, detail: '', createdAt: new Date((NOW_SECONDS - 2) * 1000) },
      { gameId: '42', visitId: 'missing-visit-11', attemptId: 'missing-attempt-11', event: 'start_click', runtime: 'emulatorjs', platform: 'nes', country: 'CN', elapsedMs: 0, detail: '', createdAt: new Date((NOW_SECONDS - 2) * 1000) },
      { gameId: '42', visitId: 'missing-visit-11', attemptId: 'missing-attempt-11', event: 'timeout', runtime: 'emulatorjs', platform: 'nes', country: 'CN', elapsedMs: 120_000, detail: '连续 120 秒没有启动进度或可玩信号', createdAt: new Date((NOW_SECONDS - 2) * 1000) },
    ]
    throw new Error(`测试遇到未识别的 SQL: ${sql}`)
  }
  return { queryFn, calls }
}

function assertApiError(action, code, field) {
  assert.throws(action, (error) => error instanceof StartupDiagnosticsApiError
    && error.code === code && (field === undefined || error.field === field))
}

const normalized = normalizeStartupDiagnosticsApiQuery({}, NOW)
assert.equal(normalized.days, 7)
assert.deepEqual(normalized.events, ['failed', 'timeout', 'slow_start'])
assert.equal(normalized.noise, 'hide')
assert.deepEqual(normalizeStartupDiagnosticsApiQuery({ event: 'runtime_failed' }, NOW).events, ['runtime_failed'])
assert.ok(normalizeStartupDiagnosticsApiQuery({ event: 'all' }, NOW).events.includes('runtime_failed'))
assert.ok(!normalized.events.includes('runtime_failed'), '默认启动诊断不混入运行中故障')
assert.equal(normalized.fromSeconds, NOW_SECONDS - 7 * 86_400)
assertApiError(() => normalizeStartupDiagnosticsApiQuery({ days: '31' }, NOW), 'invalid_parameter', 'days')
assertApiError(() => normalizeStartupDiagnosticsApiQuery({ limit: '0' }, NOW), 'invalid_parameter', 'limit')
assertApiError(() => normalizeStartupDiagnosticsApiQuery({ event: 'erase_everything' }, NOW), 'invalid_parameter', 'event')
assertApiError(() => normalizeStartupDiagnosticsApiQuery({ days: ['7', '30'] }, NOW), 'invalid_parameter', 'days')
assertApiError(() => normalizeStartupDiagnosticsApiQuery({ cursor: 'not-a-cursor' }, NOW), 'invalid_cursor', 'cursor')

const fake = fakeQuery()
const firstPage = await startupDiagnosticsApiData({ limit: '1' }, { queryFn: fake.queryFn, now: NOW })
assert.equal(firstPage.apiVersion, 1)
assert.equal(firstPage.schema, '8bitgo.startup-diagnostics')
assert.equal(firstPage.window.to, NOW.toISOString())
assert.equal(firstPage.summary.diagnostics.records, 2)
assert.equal(firstPage.summary.missingDiagnosticPackages, 2)
assert.equal(firstPage.summary.coverage.byEvent.find((row) => row.event === 'failed')?.coveragePercent, 50)
assert.equal(firstPage.diagnostics.items.length, 1)
assert.equal(firstPage.diagnostics.items[0].kind, 'diagnostic')
assert.equal(firstPage.diagnostics.items[0].game.slug, 'super-mario-bros')
assert.equal(firstPage.diagnostics.items[0].error.code, 'network_http')
assert.equal(firstPage.diagnostics.items[0].error.confidence, 'medium')
assert.equal(firstPage.diagnostics.items[0].serverFunnel[0].event, 'start_click')
assert.ok(firstPage.diagnostics.nextCursor)
assert.equal(firstPage.missingDiagnostics.items.length, 1)
assert.equal(firstPage.missingDiagnostics.items[0].kind, 'missing_diagnostic')
assert.equal(firstPage.missingDiagnostics.items[0].diagnosticPackage.missingReasonCode, 'no_associated_diagnostic_record')
assert.equal(firstPage.missingDiagnostics.items[0].diagnosticPackage.causeKnown, false)
assert.equal(firstPage.missingDiagnostics.items[0].browser, null, '缺包记录不能伪造浏览器环境')
assert.equal(firstPage.missingDiagnostics.items[0].automation, null, '缺包记录不能推断自动化来源')
assert.equal(firstPage.missingDiagnostics.items[0].serverFunnel[0].event, 'start_click')
assert.ok(firstPage.missingDiagnostics.nextCursor)
const serialized = JSON.stringify(firstPage)
assert.ok(!serialized.includes('192.168.1.25'), '接口不得重新暴露玩家 IP')
assert.ok(!serialized.includes('token=secret'), '接口不得重新暴露带凭据的 URL')
assert.ok(!serialized.includes('private.8bg?token'), '接口不得返回 ROM 原始地址')
assert.ok(fake.calls.every(({ sql }) => !/\b(?:INSERT|UPDATE|DELETE)\b/i.test(sql)), '接口查询必须只读')
assert.ok(fake.calls.every(({ sql }) => !/\bOFFSET\b/i.test(sql)), '诊断列表不能使用 OFFSET 翻页')
assert.ok(fake.calls.some(({ sql }) => sql.includes("e.event <> 'recovered'")), '隐藏噪音时缺包清单也不能把已恢复的事件混进来')
const staleCursorPayload = JSON.parse(Buffer.from(firstPage.diagnostics.nextCursor, 'base64url').toString('utf8'))
staleCursorPayload.to = NOW_SECONDS - 31 * 86_400
const staleCursor = Buffer.from(JSON.stringify(staleCursorPayload)).toString('base64url')
assertApiError(() => normalizeStartupDiagnosticsApiQuery({ cursor: staleCursor }, NOW), 'invalid_cursor', 'cursor')

const nextPage = await startupDiagnosticsApiData({ limit: '1', cursor: firstPage.diagnostics.nextCursor }, {
  queryFn: fake.queryFn,
  now: new Date(NOW.getTime() + 5_000),
})
assert.equal(nextPage.diagnostics.items[0].id, '100')
assert.equal(nextPage.window.to, firstPage.window.to, '翻页应沿用第一页固定的时间快照')
assert.equal(nextPage.diagnostics.nextCursor, null)
assert.ok(fake.calls.some(({ sql }) => sql.includes('d.created_at < FROM_UNIXTIME(?)')), '诊断列表应使用稳定游标而非 OFFSET')
assertApiError(() => normalizeStartupDiagnosticsApiQuery({ limit: '1', event: 'timeout', cursor: firstPage.diagnostics.nextCursor }, NOW), 'invalid_cursor', 'cursor')

const adminRoute = await readFile(new URL('../src/routes/admin.js', import.meta.url), 'utf8')
assert.match(adminRoute, /get\('\/startup-diagnostics\/export', requireAbility\('content:edit'\)/)
assert.match(adminRoute, /Cache-Control', 'private, no-store'/)
assert.match(adminRoute, /startupDiagnosticsApiData\(req\.query\)/)

console.log('✔ 错误诊断机器 API：权限、筛选、游标、覆盖率、缺包现场与脱敏通过')
