/** 启动漏斗的输入边界与 60 秒告警阈值；不连数据库。 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { isSlowStartup, normalizeStartupEvent, normalizeStartupEventBatch, sanitizeStartupDetail, shapeCoreRoute, shapeFallbackRoute, shapePhaseTiming, shapeRomCacheSize, shapeRomNetworkSize, STARTUP_SLOW_MS } from '../src/startup-metrics.js'
import { playShell } from '../src/routes/play.js'

const base = {
  visitId: '12345678-abcd-4321-abcd-123456789012',
  attemptId: 'abcdef12-abcd-4321-abcd-123456789012',
  runtime: 'emulatorjs',
  platform: 'nds',
}

const slow = normalizeStartupEvent({ ...base, event: 'slow_start', elapsedMs: 60_001 })
assert.equal(slow.elapsedMs, 60_001)
assert.equal(isSlowStartup(slow), true)
assert.equal(isSlowStartup({ ...slow, elapsedMs: STARTUP_SLOW_MS - 1 }), false, '未满 60 秒不应误报慢启动')
assert.deepEqual(shapeRomNetworkSize({
  size_bucket: 'gt64MiB', route: 'download', cf_cache: 'hit', worker_cache: 'miss', edgeone_cache: 'hit', country: 'CN', network_samples: '24', avg_network_ms: '1234.5',
  network_p50_ms: '1000.4', network_p90_ms: '2000.6', first_byte_samples: '24',
  avg_first_byte_ms: '80.5', first_byte_p50_ms: '70.2', first_byte_p90_ms: '120.6',
  after_first_byte_samples: '24', avg_after_first_byte_ms: '1100.3',
  after_first_byte_p50_ms: '900.2', after_first_byte_p90_ms: '1900.4',
}), {
  sizeBucket: 'gt64MiB', route: 'download', cloudflareCache: 'hit', workerCache: 'miss', edgeOneCache: 'hit', country: 'CN', networkSamples: 24, avgNetworkMs: 1235,
  networkP50Ms: 1000, networkP90Ms: 2001, firstByteSamples: 24, avgFirstByteMs: 81,
  firstByteP50Ms: 70, firstByteP90Ms: 121, afterFirstByteSamples: 24,
  avgAfterFirstByteMs: 1100, afterFirstByteP50Ms: 900, afterFirstByteP90Ms: 1900,
}, '大小分组只返回粗档与聚合耗时，所有阶段保留各自样本数')
assert.equal(shapeRomNetworkSize({ size_bucket: 'https://assets.example/rom.zip', country: 'ip' }).sizeBucket, 'unknown',
  '未通过白名单的大小档和地区值不得返回后台')
assert.equal(shapeRomNetworkSize({ route: 'rom.8bitgo.com' }).route, 'unknown',
  '后台输出不能泄露客户端写入的线路主机名')
assert.deepEqual(shapeRomCacheSize({ size_bucket: 'gt64MiB', country: 'CN', samples: '24', avg_prepare_ms: '1234.5', prepare_p50_ms: '1000.4', prepare_p90_ms: '2000.6' }), {
  sizeBucket: 'gt64MiB', country: 'CN', samples: 24, avgPrepareMs: 1235, prepareP50Ms: 1000, prepareP90Ms: 2001,
}, '缓存准备统计只返回粗档、国家与聚合耗时')
assert.equal(shapeRomCacheSize({ size_bucket: 'https://assets.example/rom.zip', country: 'ip' }).sizeBucket, 'unknown',
  '缓存大小分组不能泄漏客户端传入的任意内容')
assert.equal(normalizeStartupEvent({ ...base, event: 'rom_network_complete', detail: 'rom-size:unknown' }).detail,
  'rom-size:unknown', '未知大小只用固定粗档上报，帮助发现未能采集 Content-Length 的客户端')
assert.equal(normalizeStartupEvent({ ...base, event: 'rom_network_complete', detail: 'rom-size:8to64MiB|route:download' }).detail,
  'rom-size:8to64MiB|route:download', 'ROM 完成事件保留经过白名单验证的匿名线路类别')
assert.equal(normalizeStartupEvent({ ...base, event: 'rom_network_complete', detail: 'rom-size:8to64MiB|route:mirror|cf-cache:miss|edge-cache:hit' }).detail,
  'rom-size:8to64MiB|route:mirror|cf-cache:miss|edge-cache:hit', 'ROM 完成事件只允许固定的 CDN / Worker 缓存状态')
assert.equal(normalizeStartupEvent({ ...base, event: 'rom_network_complete', detail: 'rom-size:8to64MiB|route:mirror|cf-cache:miss|edge-cache:unknown|eo-cache:hit' }).detail,
  'rom-size:8to64MiB|route:mirror|cf-cache:miss|edge-cache:unknown|eo-cache:hit', 'EdgeOne 缓存状态应作为独立固定枚举保留')
assert.equal(normalizeStartupEvent({ ...base, event: 'rom_network_complete', detail: 'rom-size:8to64MiB|route:mirror|cf-cache:hit|edge-cache:miss|eo-cache:hit;private=value' }).detail,
  null, 'EdgeOne 缓存分类拒绝任意原始响应头内容')
assert.equal(normalizeStartupEvent({ ...base, event: 'rom_network_complete', detail: 'rom-size:8to64MiB|route:mirror|cf-cache:hit;host=private.example|edge-cache:hit' }).detail,
  null, '缓存分类不得保存未经白名单归一化的响应头文本')
assert.equal(normalizeStartupEvent({ ...base, event: 'rom_network_complete', detail: 'rom-size:8to64MiB|route:rom.8bitgo.com' }).detail,
  null, 'ROM 完成事件拒绝保存域名或任意客户端详情')
assert.equal(normalizeStartupEvent({ ...base, event: 'rom_cache_hit', detail: 'rom-size:8to64MiB' }).detail,
  'rom-size:8to64MiB', '缓存命中只接收固定大小档，不能写入精确 ROM 信息')
assert.equal(normalizeStartupEvent({ ...base, event: 'rom_cache_hit', detail: 'game.zip' }).detail,
  null, '缓存事件拒绝游戏名、URL 或其它任意详情')
assert.equal(normalizeStartupEvent({ ...base, event: 'fallback_started', detail: 'core:melondsds>melonds-compat:wasm-crash' }).event,
  'fallback_started', '运行时与核心兜底阶段必须进入漏斗白名单')
assert.equal(normalizeStartupEvent({ ...base, event: 'fallback_first_frame' }).event, 'fallback_first_frame', '兜底首帧要和真正可玩分开统计')
assert.equal(normalizeStartupEvent({ ...base, event: 'fallback_interaction' }).event, 'fallback_interaction', '兜底后输入信号必须独立于本局首次操作')
assert.equal(normalizeStartupEvent({ ...base, event: 'fallback_playable' }).event, 'fallback_playable')
assert.equal(normalizeStartupEvent({ ...base, event: 'fallback_succeeded' }).event, 'fallback_succeeded')
assert.equal(normalizeStartupEvent({ ...base, event: 'core_warm_first_byte' }).event, 'core_warm_first_byte')
assert.equal(normalizeStartupEvent({ ...base, event: 'core_load_first_byte' }).event, 'core_load_first_byte')
assert.equal(normalizeStartupEvent({ ...base, event: 'rom_unpack_start' }).event, 'rom_unpack_start')
assert.equal(normalizeStartupEvent({ ...base, event: 'rom_unpack_complete' }).event, 'rom_unpack_complete')
assert.equal(normalizeStartupEvent({ ...base, event: 'rom_cache_hit' }).event, 'rom_cache_hit')
for (const event of ['rom_network_start', 'rom_network_first_byte', 'rom_network_complete']) {
  assert.equal(normalizeStartupEvent({ ...base, event }).event, event, `${event} 应进入匿名 ROM 阶段漏斗`)
}
assert.equal(normalizeStartupEvent({ ...base, event: 'core_warm_start', detail: 'fbneo-legacy-wasm.data' }).detail,
  'fbneo-legacy-wasm.data', '核心身份只保留受控的静态文件名，不应被 URL 脱敏误删')
assert.equal(normalizeStartupEvent({ ...base, event: 'core_load_start', detail: 'fbneo-wasm.data|edge' }).detail,
  'fbneo-wasm.data|edge', '核心线路统计只允许保留受控线路类别，不上传 URL')
assert.equal(normalizeStartupEvent({ ...base, event: 'fallback_failed' }).event, 'fallback_failed')
const runtimeFailure = normalizeStartupEvent({ ...base, event: 'runtime_failed', elapsedMs: 3600000 })
assert.equal(runtimeFailure.event, 'runtime_failed')
assert.equal(isSlowStartup(runtimeFailure), false, '运行中故障不能计作慢启动')
const fallbackBatch = normalizeStartupEventBatch([
  { ...base, event: 'fallback_first_frame' },
  { ...base, event: 'fallback_playable' },
])
assert.deepEqual(fallbackBatch.map((event) => event.event), ['fallback_first_frame', 'fallback_playable'], '兜底结果阶段应能和首帧一起合批')
const unobservable = normalizeStartupEvent({ ...base, event: 'readiness_unobservable', elapsedMs: 120_000 })
assert.equal(unobservable.event, 'readiness_unobservable', '跨域页面的不可观测状态必须可记录，但不能当成失败')
const interrupted = normalizeStartupEvent({ ...base, event: 'startup_interrupted', elapsedMs: 60_000, detail: '仍在下载 ROM：20MB/30MB' })
assert.equal(interrupted.event, 'startup_interrupted', '离开时尚未可玩的启动要与失败、超时分开记录')
const interruptedBatch = normalizeStartupEventBatch([
  { ...base, event: 'rom_load_start', elapsedMs: 30 },
  { ...base, event: 'startup_interrupted', elapsedMs: 60_000, detail: '仍在下载 ROM：20MB/30MB' },
])
assert.deepEqual(interruptedBatch.map((event) => event.event), ['rom_load_start', 'startup_interrupted'],
  '离页时应允许把中断事件与尚未发送的阶段合批写入')

const view = normalizeStartupEvent({ visitId: base.visitId, event: 'detail_view', platform: 'nds' })
assert.equal(view.attemptId, '', '详情页加载发生在点击前，不应伪造 attempt id')
assert.equal(view.elapsedMs, null)

const dirty = normalizeStartupEvent({ ...base, event: 'failed', detail: `  下载\n失败\u0000  ${'x'.repeat(300)}` })
assert.ok(!dirty.detail.includes('\n'))
assert.equal(dirty.detail.length, 160, '错误摘要必须截断，不能把堆栈或响应体塞进库')

const privateDetail = sanitizeStartupDetail('Fetch https://assets.8bitgo.com/roms/game.8bg?token=private failed for 192.168.1.23; Authorization: Bearer eyJhbGci.eyJzdWIi.signature')
assert.ok(!privateDetail.includes('https://'), '错误摘要不保存 ROM / 请求 URL')
assert.ok(!privateDetail.includes('private'), '错误摘要不保存 URL 查询凭据')
assert.ok(!privateDetail.includes('192.168.1.23'), '错误摘要不保存 IP 地址')
assert.ok(!privateDetail.includes('eyJhbGci'), '错误摘要不保存 Bearer / JWT 凭据')
assert.match(privateDetail, /Fetch \[URL\].*\[IP\].*Authorization/i, '脱敏后仍保留可诊断的错误上下文')
assert.equal(sanitizeStartupDetail('   '), null)

const startupBatch = normalizeStartupEventBatch([
  { ...base, event: 'rom_load_start', elapsedMs: 30 },
  { ...base, event: 'rom_unpack_start', elapsedMs: 45 },
  { ...base, event: 'rom_unpack_complete', elapsedMs: 180 },
  { ...base, event: 'rom_cache_hit', elapsedMs: 180 },
  { ...base, event: 'rom_network_start', elapsedMs: 180 },
  { ...base, event: 'rom_network_first_byte', elapsedMs: 260 },
  { ...base, event: 'rom_network_complete', elapsedMs: 900 },
  { ...base, event: 'core_warm_first_byte', elapsedMs: 180 },
  { ...base, event: 'core_warm_complete', elapsedMs: 420 },
  { ...base, event: 'core_load_start', elapsedMs: 440 },
  { ...base, event: 'core_load_first_byte', elapsedMs: 460 },
  { ...base, event: 'core_load_complete', elapsedMs: 520 },
  { ...base, event: 'download_complete', elapsedMs: 600 },
  { ...base, event: 'first_frame', elapsedMs: 800 },
])
assert.equal(startupBatch.length, 14, '同一次开局的 ROM 缓存、网络、解包、核心读取和画面阶段可以合批上报')
assert.throws(() => normalizeStartupEventBatch([
  { ...base, event: 'rom_load_start' },
  { ...base, attemptId: 'another-attempt', event: 'first_frame' },
]), /同一次启动/, '不能把不同 attempt 的耗时拼在一个批次')
assert.throws(() => normalizeStartupEventBatch([
  { ...base, event: 'rom_load_start' },
  { ...base, event: 'failed', detail: '失败' },
]), /不能批量/, '诊断事件保留原有单独保存和限流路径')
assert.throws(() => normalizeStartupEventBatch([
  { ...base, event: 'rom_load_start' },
  { ...base, event: 'rom_load_start' },
]), /不能重复/, '批次内重复阶段必须拒绝')

assert.deepEqual(shapePhaseTiming({
  avg_resource_ms: '1250.4',
  resource_samples: '4',
  avg_resource_to_first_frame_ms: 350,
  resource_to_first_frame_samples: 3,
  rom_load_p50_ms: '420.2',
  rom_load_p90_ms: '950.5',
  avg_first_frame_to_playable_ms: null,
  first_frame_to_playable_samples: 0,
  avg_rom_unpack_ms: '1240.5',
  rom_unpack_samples: '3',
  rom_unpack_p50_ms: '1200.2',
  rom_unpack_p90_ms: '1800.7',
  rom_cache_hits: '2',
  avg_rom_cache_lookup_ms: '14.2',
  rom_cache_lookup_samples: '5',
  avg_rom_cache_hit_ms: '32.6',
  rom_cache_hit_samples: '2',
  avg_rom_network_first_byte_ms: '80.6',
  rom_network_first_byte_samples: '4',
  rom_network_first_byte_p50_ms: '60.2',
  rom_network_first_byte_p90_ms: '120.6',
  avg_rom_network_body_ms: '900.3',
  rom_network_body_samples: '2',
  rom_network_body_p50_ms: '800.2',
  rom_network_body_p90_ms: '1000.4',
  avg_rom_network_transfer_ms: '1240.5',
  rom_network_transfer_samples: '3',
  rom_network_transfer_p50_ms: '810.4',
  rom_network_transfer_p90_ms: '2200.6',
  avg_core_first_byte_ms: '80.6',
  core_first_byte_samples: '2',
  core_first_byte_p50_ms: '70.2',
  core_first_byte_p90_ms: '90.8',
  avg_core_load_ms: '120.7',
  core_load_samples: '3',
  core_load_p50_ms: '110.2',
  core_load_p90_ms: '200.8',
  core_warm_p50_ms: '500.2',
  core_warm_p90_ms: '900.8',
  avg_core_load_first_byte_ms: '20.4',
  core_load_first_byte_samples: '3',
  core_load_first_byte_p50_ms: '15.1',
  core_load_first_byte_p90_ms: '30.7',
  core_warm_match_samples: '2',
  core_warm_mismatches: '1',
  core_warm_ready_at_load_samples: '5',
  core_warm_pending_at_load_samples: '3',
  core_warm_late_at_load_samples: '2',
}), {
  avgResourceMs: 1250,
  resourceSamples: 4,
  avgResourceToFirstFrameMs: 350,
  resourceToFirstFrameSamples: 3,
  avgFirstFrameToPlayableMs: null,
  firstFrameToPlayableSamples: 0,
  avgRomLoadMs: null,
  romLoadSamples: 0,
  romLoadP50Ms: 420,
  romLoadP90Ms: 951,
  avgRomUnpackMs: 1241,
  romUnpackSamples: 3,
  romUnpackP50Ms: 1200,
  romUnpackP90Ms: 1801,
  romCacheHits: 2,
  avgRomCacheLookupMs: 14,
  romCacheLookupSamples: 5,
  avgRomCacheHitMs: 33,
  romCacheHitSamples: 2,
  avgRomNetworkFirstByteMs: 81,
  romNetworkFirstByteSamples: 4,
  romNetworkFirstByteP50Ms: 60,
  romNetworkFirstByteP90Ms: 121,
  avgRomNetworkBodyMs: 900,
  romNetworkBodySamples: 2,
  romNetworkBodyP50Ms: 800,
  romNetworkBodyP90Ms: 1000,
  avgRomNetworkTransferMs: 1241,
  romNetworkTransferSamples: 3,
  romNetworkTransferP50Ms: 810,
  romNetworkTransferP90Ms: 2201,
  avgCoreWarmMs: null,
  coreWarmSamples: 0,
  coreWarmP50Ms: 500,
  coreWarmP90Ms: 901,
  avgCoreFirstByteMs: 81,
  coreFirstByteSamples: 2,
  coreFirstByteP50Ms: 70,
  coreFirstByteP90Ms: 91,
  avgCoreLoadMs: 121,
  coreLoadSamples: 3,
  coreLoadP50Ms: 110,
  coreLoadP90Ms: 201,
  avgCoreLoadFirstByteMs: 20,
  coreLoadFirstByteSamples: 3,
  coreLoadFirstByteP50Ms: 15,
  coreLoadFirstByteP90Ms: 31,
  coreCacheHits: 0,
  coreWarmMatchSamples: 2,
  coreWarmMismatches: 1,
  coreWarmReadyAtLoadSamples: 5,
  coreWarmPendingAtLoadSamples: 3,
  coreWarmLateAtLoadSamples: 2,
  avgResourceToRuntimeReadyMs: null,
  resourceToRuntimeReadySamples: 0,
}, '阶段汇总应取整，并保留每段有效样本量')
assert.deepEqual(shapePhaseTiming(), {
  avgResourceMs: null,
  resourceSamples: 0,
  avgResourceToFirstFrameMs: null,
  resourceToFirstFrameSamples: 0,
  avgFirstFrameToPlayableMs: null,
  firstFrameToPlayableSamples: 0,
  avgRomLoadMs: null,
  romLoadSamples: 0,
  romLoadP50Ms: null,
  romLoadP90Ms: null,
  avgRomUnpackMs: null,
  romUnpackSamples: 0,
  romUnpackP50Ms: null,
  romUnpackP90Ms: null,
  romCacheHits: 0,
  avgRomCacheLookupMs: null,
  romCacheLookupSamples: 0,
  avgRomCacheHitMs: null,
  romCacheHitSamples: 0,
  avgRomNetworkFirstByteMs: null,
  romNetworkFirstByteSamples: 0,
  romNetworkFirstByteP50Ms: null,
  romNetworkFirstByteP90Ms: null,
  avgRomNetworkBodyMs: null,
  romNetworkBodySamples: 0,
  romNetworkBodyP50Ms: null,
  romNetworkBodyP90Ms: null,
  avgRomNetworkTransferMs: null,
  romNetworkTransferSamples: 0,
  romNetworkTransferP50Ms: null,
  romNetworkTransferP90Ms: null,
  avgCoreWarmMs: null,
  coreWarmSamples: 0,
  coreWarmP50Ms: null,
  coreWarmP90Ms: null,
  avgCoreFirstByteMs: null,
  coreFirstByteSamples: 0,
  coreFirstByteP50Ms: null,
  coreFirstByteP90Ms: null,
  avgCoreLoadMs: null,
  coreLoadSamples: 0,
  coreLoadP50Ms: null,
  coreLoadP90Ms: null,
  avgCoreLoadFirstByteMs: null,
  coreLoadFirstByteSamples: 0,
  coreLoadFirstByteP50Ms: null,
  coreLoadFirstByteP90Ms: null,
  coreCacheHits: 0,
  coreWarmMatchSamples: 0,
  coreWarmMismatches: 0,
  coreWarmReadyAtLoadSamples: 0,
  coreWarmPendingAtLoadSamples: 0,
  coreWarmLateAtLoadSamples: 0,
  avgResourceToRuntimeReadyMs: null,
  resourceToRuntimeReadySamples: 0,
}, '没有阶段数据时应返回空值而不是伪造 0ms')
assert.deepEqual(shapeFallbackRoute({
  route: 'core:melondsds>melonds-compat:wasm-crash https://private.example/rom',
  runtime: 'emulatorjs', attempts: '5', first_frames: '4', playable: '3', interactions: '2', failures: '1',
}), {
  route: 'core:melondsds>melonds-compat:wasm-crash [URL]',
  runtime: 'emulatorjs', attempts: 5, firstFrames: 4, playable: 3, interactions: 2, failures: 1, unresolved: 1,
}, '兜底路线展示前必须脱敏，并以尝试总数减去终态计算未确认数')
assert.equal(shapeFallbackRoute({ runtime: '../bad', attempts: 2, playable: 4 }).runtime, 'unknown', '非法目标运行时不能回显进后台')
assert.deepEqual(shapeCoreRoute({ route: 'edge', country: 'CN', core_load_samples: '12', avg_core_load_ms: '1800.5', core_load_first_byte_samples: '13', avg_core_load_first_byte_ms: '240.4' }), {
  route: 'edge', country: 'CN', coreLoadSamples: 12, avgCoreLoadMs: 1801,
  coreLoadFirstByteSamples: 13, avgCoreLoadFirstByteMs: 240,
}, '核心线路结果只返回受控类别、国家和阶段聚合')
assert.equal(shapeCoreRoute({ route: 'https://private.example', country: '???' }).route, 'unknown', '非法核心线路必须隐藏')

assert.throws(() => normalizeStartupEvent({ ...base, event: 'almost_ready' }), /未知/)
assert.throws(() => normalizeStartupEvent({ ...base, event: 'first_frame', attemptId: '' }), /attemptId/)
assert.throws(() => normalizeStartupEvent({ ...base, event: 'first_frame', runtime: 'x/'.repeat(30) }), /运行时/)

const schema = readFileSync(new URL('../schema-v2.sql', import.meta.url), 'utf8')
const migration = readFileSync(new URL('./migrate.mjs', import.meta.url), 'utf8')
const metricsSource = readFileSync(new URL('../src/startup-metrics.js', import.meta.url), 'utf8')
const startupFunnelSource = readFileSync(new URL('../../src/services/startupFunnel.ts', import.meta.url), 'utf8')
const playerSource = readFileSync(new URL('../../src/emulator/EmulatorPlayer.tsx', import.meta.url), 'utf8')
const loadProgressSource = readFileSync(new URL('../../src/emulator/loadProgress.ts', import.meta.url), 'utf8')
const adminOverviewSource = readFileSync(new URL('../../src/admin/AdminOverview.tsx', import.meta.url), 'utf8')
const html5Adapter = readFileSync(new URL('../../src/emulator/adapters/html5.ts', import.meta.url), 'utf8')
const adminRoute = readFileSync(new URL('../src/routes/admin.js', import.meta.url), 'utf8')
const phaseAggregateStart = metricsSource.indexOf('), phase_aggregates AS (') + '), phase_aggregates AS ('.length
const phaseAggregateEnd = metricsSource.indexOf('\n  )\n  SELECT a.*', phaseAggregateStart)
assert.ok(phaseAggregateStart > 0 && phaseAggregateEnd > phaseAggregateStart, '阶段聚合 SQL 结构应可定位')
const phaseAggregateBranches = metricsSource.slice(phaseAggregateStart, phaseAggregateEnd).split(/\n\s*UNION ALL\s*\n/)
const countSqlProjectionColumns = (branch) => {
  const selectAt = branch.indexOf('SELECT') + 'SELECT'.length
  const fromAt = branch.lastIndexOf('\n    FROM ')
  assert.ok(selectAt >= 'SELECT'.length && fromAt > selectAt, '每个阶段汇总分支都必须保留 SELECT / FROM')
  const projection = branch.slice(selectAt, fromAt)
  let depth = 0
  let quote = null
  let columns = 1
  for (let index = 0; index < projection.length; index++) {
    const char = projection[index]
    if (quote) {
      if (char === quote && projection[index - 1] !== '\\') quote = null
      continue
    }
    if (char === "'" || char === '"' || char === '`') quote = char
    else if (char === '(') depth++
    else if (char === ')') depth--
    else if (char === ',' && depth === 0) columns++
  }
  return columns
}
assert.equal(new Set(phaseAggregateBranches.map(countSqlProjectionColumns)).size, 1,
  'summary、游戏、运行时与地区四个 SQL 汇总分支必须返回同样列数')
assert.match(schema, /CREATE TABLE IF NOT EXISTS game_startup_events/)
assert.match(schema, /UNIQUE KEY uniq_startup_event \(visit_id, attempt_id, event\)/)
assert.match(migration, /game_startup_events（第一方启动漏斗与 20 秒性能告警）/)
assert.match(metricsSource, /const accepted = recorded \|\|/, '唯一键拦住的重放必须按幂等成功处理，不能误回 404')
assert.match(metricsSource, /recentFailures/, '统计接口应提供最近启动失败明细')
assert.match(metricsSource, /readiness_unobservable/, '汇总必须单独统计无法观测的页面，不混进失败数')
assert.match(metricsSource, /SUM\(e\.event = 'startup_interrupted'\) AS interruptions/, '离页时尚未可玩的启动必须单独计数，不伪装成失败')
assert.match(metricsSource, /fallback_attempts/, '启动汇总必须分别统计兜底尝试、成功和失败')
assert.match(metricsSource, /fallback_interactions/, '兜底汇总应单独统计出现操作信号的启动，不把未操作样本算作失败')
assert.match(metricsSource, /e\.event = 'fallback_interaction'/, '新客户端的兜底操作应独立落事件，不被此前首次操作占位')
assert.match(metricsSource, /e\.event = 'fallback_interaction' AND EXISTS \([\s\S]*started\.event = 'fallback_started'/,
  '兜底输入不能脱离同一次启动的真实兜底路线单独计数')
assert.match(metricsSource, /interacted\.attempt_id = e\.attempt_id[\s\S]*interacted\.event = 'fallback_started'/,
  '输入信号必须与同一次启动的兜底尝试关联')
assert.match(metricsSource, /interacted\.elapsed_ms <= e\.elapsed_ms/,
  '早于最后一次兜底跳转的操作不能误算为接棒后的输入信号')
assert.match(metricsSource, /first_interaction_ms >= last_fallback_ms/,
  '路线统计只把最后一次兜底跳转后的首次操作作为正向证据')
assert.match(playerSource, /fallbackInteractionSignalRef\.current\?\.\(\)/,
  '本局首次操作之后仍须继续捕捉兜底接棒后的操作')
assert.match(html5Adapter, /options\.onStageInteraction\?\.\(\)[\s\S]*if \(!options\.onStageInteraction\) stopFirstInteractionMonitoring\(\)/,
  'HTML5 只为可信游戏输入保留重复监听，以发现首次输入晚于兜底的情况')
assert.match(metricsSource, /fallback_successes/)
assert.match(metricsSource, /fallback_failures/)
assert.match(metricsSource, /e\.event = 'fallback_failed' AND NOT EXISTS \([\s\S]*recovered\.event = 'fallback_playable'/,
  '同一次开局后续恢复成功时，汇总不能再把早先的重试失败算作最终兜底失败')
assert.match(metricsSource, /MAX\(e\.event = 'fallback_failed'\) = 1 AND MAX\(e\.event = 'fallback_playable'\) = 0/,
  '兜底路线的成功与失败必须互斥，防止单次尝试同时计入两种结局')
assert.match(metricsSource, /event\.event === 'fallback_started'[\s\S]*ON DUPLICATE KEY UPDATE/, '同一启动的后续兜底跳转必须更新原路线记录')
assert.match(metricsSource, /elapsed_ms = GREATEST\(COALESCE\(game_startup_events\.elapsed_ms, 0\), COALESCE\(incoming\.elapsed_ms, 0\)\)/, '迟到的较旧兜底请求不能回滚到较短路线，目标表列必须限定以免和 incoming 歧义')
assert.match(metricsSource, /CHAR_LENGTH\(COALESCE\(incoming\.detail, ''\)\) > CHAR_LENGTH\(COALESCE\(game_startup_events\.detail, ''\)\)/, '相同毫秒内的路线更新只接受更完整的详情，目标列必须限定')
const fallbackUpsert = metricsSource.match(/const fallbackRouteUpdate = event\.event === 'fallback_started'[\s\S]*?ON DUPLICATE KEY UPDATE([\s\S]*?)`\s*:\s*''/)?.[1] ?? ''
const fallbackAssignmentOrder = ['runtime = IF(', 'platform = IF(', 'detail = IF(', 'elapsed_ms = GREATEST('].map((assignment) => fallbackUpsert.indexOf(assignment))
assert.ok(fallbackAssignmentOrder.every((index) => index >= 0), '兜底路线更新必须同步处理 runtime、platform、detail 和 elapsed_ms')
assert.ok(fallbackAssignmentOrder.every((index, position) => position === 0 || fallbackAssignmentOrder[position - 1] < index), '更新较长路线前要先用旧路线长度判定并更新 runtime/platform，最后更新 detail 和 elapsed_ms')
for (const column of ['runtime', 'platform', 'detail', 'elapsed_ms']) {
  assert.match(fallbackUpsert, new RegExp(`game_startup_events\\.${column}`), `目标表 ${column} 必须限定，避免 INSERT SELECT 的 incoming 列同名歧义`)
}
assert.match(fallbackUpsert, /CONVERT\(incoming\.runtime USING ascii\)/, '运行时参数转换为目标列 ASCII 字符集，避免 IF 分支字符集冲突')
assert.match(fallbackUpsert, /CONVERT\(incoming\.platform USING ascii\)/, '平台参数转换为目标列 ASCII 字符集，避免 IF 分支字符集冲突')
assert.match(metricsSource, /FROM \(\s+SELECT id AS game_id[\s\S]*\) AS incoming/, '兜底更新通过派生表访问新值，不新增 VALUES() 弃用调用')
assert.match(metricsSource, /const FALLBACK_ROUTE_QUERY = `/, '后台应按启动 attempt 合并兜底路线和结果')
assert.match(metricsSource, /HAVING MAX\(e\.event = 'fallback_started'\) = 1/, '没有实际兜底开始事件的孤立阶段不能生成路线尝试')
assert.match(metricsSource, /fallbackRoutes: fallbackRoutes\.map\(shapeFallbackRoute\)/, '兜底路线结果应经脱敏整形后返回')
assert.match(metricsSource, /sanitizeStartupDetail\(row\.detail\)/, '历史错误摘要返回后台前也必须脱敏')
assert.match(metricsSource, /WITH attempt_events AS/, '阶段统计必须先按一次启动配对事件')
assert.match(metricsSource, /core_warm_pairs AS[\s\S]*core_warm_key = core_load_key[\s\S]*COALESCE\(core_warm_start_runtime, core_cache_runtime\) = core_load_start_runtime/,
  '预热就绪状态只允许同一次启动、同一核心和同一运行时的配对样本')
assert.match(metricsSource, /core_cache_hit_ms[\s\S]*core_warm_ready_at_load/,
  '预热开始前已命中引擎缓存也应作为加载前就绪状态统计')
assert.match(metricsSource, /core_warm_ready_at_load_samples[\s\S]*core_warm_pending_at_load_samples[\s\S]*core_warm_late_at_load_samples/,
  '后台应区分加载前已就绪、加载时仍预热、预热晚于实际加载')
assert.match(metricsSource, /rom_unpack_start_ms[\s\S]*rom_unpack_complete_ms/, '8BG 解包阶段必须按同一次启动配对起止时间')
assert.match(metricsSource, /'rom_unpack' AS stage[\s\S]*rom_unpack_complete_ms - rom_unpack_start_ms/, '只用成功完成的解包样本计算耗时')
assert.match(metricsSource, /rom_cache_hit[\s\S]*'rom_cache_hit' AS stage/, 'ROM 本机缓存命中必须按启动次数统计')
assert.match(metricsSource, /UNION ALL\s+SELECT game_id, country, first_frame_runtime/, '不同运行时的回退事件不能拼成一个阶段')
assert.match(metricsSource, /resource_ms >= started_ms/, '资源耗时只接受晚于开始事件的配对')
assert.match(metricsSource, /first_frame_ms >= resource_ms/, '首帧阶段不能接受逆序事件')
assert.match(metricsSource, /playable_ms >= first_frame_ms/, '可玩阶段不能接受逆序事件')
assert.match(metricsSource, /start_runtime = resource_runtime/, '跨运行时切换的阶段不能错误归到某个运行时')
assert.match(metricsSource, /query\(PHASE_TIMING_QUERY, \[cutoff\]\)/, '四个维度应共用一条阶段聚合查询')
assert.match(metricsSource, /ROW_NUMBER\(\) OVER \(PARTITION BY dimension, id, stage ORDER BY duration_ms\)/,
  'P50/P90 必须在同一维度、同一阶段内按完整样本排序')
assert.match(metricsSource, /sample_rank = CEIL\(sample_count \* 0\.5\)[\s\S]*sample_rank = CEIL\(sample_count \* 0\.9\)/,
  '阶段分位数使用最近秩定义，且 P50/P90 共用同一排序样本')
assert.match(metricsSource, /LEFT JOIN phase_quantile_summary q[\s\S]*q\.id <=> a\.id/,
  '没有阶段样本的聚合行仍应保留，NULL 地区也必须能正确匹配分位数')
assert.match(metricsSource, /GROUP BY COALESCE\(NULLIF\(p\.runtime, ''\), 'unknown'\)/,
  '运行时空值与空字符串共用 unknown 时，均值和分位数必须归在同一组')
assert.match(metricsSource, /phase_quantile_samples AS \([\s\S]*'rom_network_first_byte'[\s\S]*'rom_network_body'[\s\S]*'rom_network_transfer'[\s\S]*'rom_unpack'[\s\S]*'core_warm'[\s\S]*'core_first_byte'[\s\S]*'core_load_first_byte'[\s\S]*'core_load'/,
  '分位数只覆盖能指导 ROM / 核心性能工作的关键阶段')
assert.match(metricsSource, /rom_load_p50_ms[\s\S]*rom_load_p90_ms[\s\S]*rom_network_transfer_p50_ms[\s\S]*rom_unpack_p50_ms/,
  '分位数必须随 summary、游戏、运行时和地区行一起返回')
assert.match(adminOverviewSource, /const showQuantiles = samples >= 20 && p50Ms != null && p90Ms != null/,
  '启动面板必须等待至少 20 个有效样本才展示分位数')
assert.match(adminOverviewSource, /ROM 网络下载[\s\S]*avgRomNetworkTransferMs/, '后台应单独显示真实 ROM 网络阶段，避免把它和缓存 / 解包混为一谈')
assert.match(adminOverviewSource, /ROM 首字节[\s\S]*romNetworkFirstByteP90Ms/, '后台应将 ROM 首字节分位数与完整下载耗时分开')
assert.match(metricsSource, /'rom_network_body' AS stage[\s\S]*rom_network_complete_ms - rom_network_first_byte_ms[\s\S]*rom_network_first_byte_runtime = rom_network_complete_runtime/,
  'ROM 首字节后耗时必须来自同一次启动、同一运行时的首字节与完整下载配对')
assert.match(adminOverviewSource, /ROM 首字节后[\s\S]*romNetworkBodyP90Ms/, '后台应显示首字节后的配对下载耗时分位数')
assert.match(adminOverviewSource, /加载时预热状态[\s\S]*coreWarmReadyAtLoadSamples[\s\S]*coreWarmPendingAtLoadSamples[\s\S]*coreWarmLateAtLoadSamples/,
  '启动后台应显示预热相对核心实际读取的就绪状态')
assert.match(metricsSource, /core_warm_first_byte/, '核心首字节必须进入阶段配对查询')
assert.match(metricsSource, /core_load_first_byte/, '模拟器实际读取核心的首字节必须进入阶段配对查询')
assert.match(metricsSource, /core_load_complete/, '模拟器实际核心读取结束必须进入阶段配对查询')
assert.match(metricsSource, /rom_network_start_ms[\s\S]*rom_network_first_byte_ms[\s\S]*rom_network_complete_ms/,
  'ROM 网络首字节与完整传输必须按同一次启动配对')
assert.match(metricsSource, /'rom_cache_lookup' AS stage[\s\S]*'rom_cache_hit_prepare' AS stage/,
  'ROM 缓存未命中查询与命中准备时间必须分开统计')
assert.match(metricsSource, /const CORE_ROUTE_TIMING_QUERY = `/, '核心实际读取必须提供按线路分类的独立聚合')
assert.match(metricsSource, /e\.detail LIKE '%\|edge'/, '核心线路聚合只能从经过约束的 EdgeOne 类别标记取值')
assert.match(metricsSource, /coreRoutes: coreRouteRows\.map\(shapeCoreRoute\)/, '后台响应应返回脱敏后的核心线路聚合')
assert.match(metricsSource, /const ROM_NETWORK_SIZE_QUERY = `/, 'ROM 网络阶段必须支持按粗对象大小分桶的独立聚合')
assert.match(metricsSource, /romNetworkSizes: romNetworkSizeRows\.map\(shapeRomNetworkSize\)/, '后台响应返回经过档位白名单过滤的 ROM 大小汇总')
assert.match(metricsSource, /const ROM_CACHE_SIZE_QUERY = `/, 'ROM 本机缓存准备时间应按大小和国家分组')
assert.match(metricsSource, /romCacheSizes: romCacheSizeRows\.map\(shapeRomCacheSize\)/, '后台响应只返回脱敏的 ROM 缓存大小汇总')
assert.match(metricsSource, /rom_network_complete'[\s\S]*e\.detail END\) AS network_detail/, '大小桶和线路类别只从 ROM 下载完整事件读取')
assert.match(metricsSource, /SUBSTRING_INDEX\(network_detail, '\\|', 1\)[\s\S]*'rom-size:unknown'/,
  '无法读取对象长度的新版样本也要进入未知档，区分缺失大小与旧版客户端')
assert.match(metricsSource, /SUBSTRING_INDEX\(network_detail, '\\|route:', -1\)[\s\S]*GROUP BY size_bucket, route, cf_cache, worker_cache, edgeone_cache, country/,
  'ROM 网络分位数按匿名线路与缓存状态拆分，旧客户端仍进入 unknown')
assert.match(metricsSource, /SUBSTRING_INDEX\(SUBSTRING_INDEX\(network_detail, '\\|route:', -1\), '\\|', 1\)/,
  '追加缓存状态后仍只读取线路字段本身，不把后续缓存标签并入线路类别')
assert.match(metricsSource, /SELECT country, size_bucket, route, cf_cache, worker_cache, edgeone_cache, stage, duration_ms/,
  '分位数排序 CTE 必须投影后续聚合需要的缓存维度')
assert.match(metricsSource, /cf_cache, worker_cache, edgeone_cache, stage ORDER BY duration_ms/,
  'ROM 网络分位数必须按 Cloudflare、Worker 与 EdgeOne 缓存状态分开排序')
assert.match(metricsSource, /after_first_byte'[\s\S]*complete_ms - first_byte_ms[\s\S]*first_byte_runtime = complete_runtime/, '大小分组首字节后耗时必须同启动、同运行时配对')
assert.match(metricsSource, /core_warm_key/, '汇总查询必须读取核心预热的身份标记')
assert.match(metricsSource, /core_load_key/, '汇总查询必须读取模拟器实际加载的核心身份标记')
assert.match(metricsSource, /SUBSTRING_INDEX\(e\.detail, '\|', 1\) END\) AS core_load_key/, '线路后缀不能污染核心文件身份配对')
assert.match(metricsSource, /core_resolved_key/, '缓存命中的启动也要用最终就绪核心补全身份配对')
assert.match(metricsSource, /core_warm_mismatches/, '后台必须能统计预热核心与实际核心的错配')
assert.match(metricsSource, /COALESCE\(core_warm_start_runtime, core_cache_runtime\)/,
  '核心缓存命中也必须能与实际加载核心配对')
assert.match(metricsSource, /COALESCE\(core_load_key, core_resolved_key\)/,
  '实际网络核心身份优先，核心缓存命中时回退到最终就绪核心')
assert.equal((playerSource.match(/reportStartup\(result\.metric, coreKey\)/g) ?? []).length, 1,
  '核心预热事件应携带静态核心文件身份')
assert.match(playerSource, /result\.metric === 'core_load_start' && route \? `\$\{coreKey\}\|\$\{route\}` : coreKey/,
  '实际核心开始事件只附加白名单线路类别，阶段配对仍保留文件身份')
assert.match(playerSource, /reportStartup\('runtime_ready', resolvedEjsCore \? emulatorJsCoreDataFile\(resolvedEjsCore\) : undefined\)/,
  '没有实际 fetch 的引擎缓存命中也要上报最终核心身份')
assert.match(metricsSource, /INSERT IGNORE INTO game_startup_events[\s\S]{0,550}CROSS JOIN/, '批量阶段用单条 INSERT 省掉逐事件 SQL 往返')
assert.match(metricsSource, /recordStartupEvents/, '服务端保留批量写入入口')
assert.match(metricsSource, /BATCHABLE_EVENTS/, '批量上报只允许普通启动阶段')
const batchableEvents = (source, name) => {
  const body = source.match(new RegExp(`const ${name} = new Set(?:<StartupEventName>)?\\(\\[([\\s\\S]*?)\\]\\)`))?.[1]
  assert.ok(body, `${name} 必须能从源码中解析`)
  return [...body.matchAll(/'([^']+)'/g)].map((match) => match[1]).sort()
}
assert.deepEqual(batchableEvents(startupFunnelSource, 'BATCHABLE_EVENTS'), batchableEvents(metricsSource, 'BATCHABLE_EVENTS'),
  '前端与后端的批量事件白名单必须一致，避免离页合批请求被服务端拒绝')
assert.match(playerSource, /rom-pack-unpack-start[\s\S]*reportStartup\('rom_unpack_start'\)/, '播放器应把解包开始标记映射到启动漏斗')
assert.match(playerSource, /rom-pack-unpack-complete[\s\S]*reportStartup\('rom_unpack_complete'\)/, '播放器应把成功解包标记映射到启动漏斗')
assert.match(playerSource, /next\.phase === 'rom' && next\.romCacheHit[\s\S]*reportStartup\('rom_cache_hit'/, '播放器只把明确标记的 ROM 本机缓存计为命中')
assert.match(playerSource, /reportStartup\('rom_cache_hit', `rom-size:\$\{startupRomSizeBucket\(romLargestObservedObjectBytes\)\}`\)/,
  'ROM 缓存命中只上报粗粒度大小档')
assert.match(playerSource, /onRomNetworkStage: \(stage, route, cache\) => \{[\s\S]*reportStartup\('rom_network_start'\)[\s\S]*reportStartup\('rom_network_first_byte'\)[\s\S]*cf-cache:\$\{cache\?\.cloudflare \?\? 'unknown'\}[\s\S]*edge-cache:\$\{cache\?\.worker \?\? 'unknown'\}[\s\S]*eo-cache:\$\{cache\?\.edgeOne \?\? 'unknown'\}/,
  '播放器只接收下载器确认的 ROM 网络阶段，并为完整传输附加匿名线路和缓存类别')
assert.match(metricsSource, /AS edgeone_cache[\s\S]*edgeone_cache, 'total' AS stage[\s\S]*edgeone_cache, 'first_byte' AS stage[\s\S]*edgeone_cache, 'after_first_byte' AS stage[\s\S]*PARTITION BY country, size_bucket, route, cf_cache, worker_cache, edgeone_cache, stage/,
  'EdgeOne 状态必须贯穿完整、首字节、首字节后阶段的分组与分位数计算')
assert.match(playerSource, /romLargestObservedObjectBytes = total/, 'ROM 大小只记录本次启动中观察到的最大进度总长')
assert.match(playerSource, /startupRomSizeBucket\(romLargestObservedObjectBytes\)/, 'ROM 网络完成事件只附带粗粒度大小档，不上传精确大小')
assert.match(loadProgressSource, /opts\.onNetworkStage\?\.\('start'\)/, '真实 HTTP 请求开始时应触发 ROM 网络计时')
assert.match(loadProgressSource, /onNetworkByte\?\.\(\)/, '只有响应流实际读到网络字节时才触发首字节')
assert.match(loadProgressSource, /reportedNetworkStages\.has\('start'\)[\s\S]*summarizeRomCacheStatuses\(networkCacheResponses\)/,
  'ROM 完成事件只在本局实际发起网络请求后出现')
assert.match(playerSource, /next\.phase === 'starting' && !isRomPackProgress/, '8BG 分块进度不能提前结束 ROM 获取阶段')
assert.match(readFileSync(new URL('../src/routes/games.js', import.meta.url), 'utf8'), /normalizeStartupEventBatch\(req\.body\.events\)/, '启动路由识别并校验阶段批次')
assert.match(adminRoute, /startupStats\(req\.query\.days, req\.query\.q\)/, '后台故障列表支持按游戏搜索')

const renderShell = (query) => {
  let html = ''
  const res = {
    status() { return this },
    set() { return this },
    end(value) { html = value },
  }
  playShell({ params: { slug: 'terraria' }, query }, res, () => { throw new Error('terraria 应命中隔离外壳') })
  return html
}
const isolated = renderShell({ fv: base.visitId, fa: base.attemptId, fs: Date.now() })
assert.match(isolated, /iframe_loaded/)
assert.match(isolated, /game_playable/)
assert.match(isolated, /slow_start/)
assert.match(isolated, /"slowMs":60000/, '隔离游玩页也必须用 60 秒慢启动阈值')
assert.match(isolated, /readiness_unobservable/)
assert.match(isolated, /readinessObservable/)
assert.match(isolated, /keepalive:true/)
assert.doesNotMatch(renderShell({}), /8bitgo-runtime-bridge/, '直接打开隔离页时没有详情页漏斗，不应伪造一条')

/* ---------- HTML5 慢启动与超时只累计前台时间 ---------- */
{
  const script = [...isolated.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)?.[1]
  assert.ok(script, '隔离页必须包含启动漏斗脚本')
  let now = 0
  let timerId = 0
  const timers = new Map()
  const canceledCallbacks = []
  const listeners = new Map()
  const reports = []
  const frameListeners = new Map()
  const frame = {
    contentDocument: { querySelector: () => null },
    contentWindow: {},
    addEventListener: (type, callback) => frameListeners.set(type, callback),
  }
  const document = {
    visibilityState: 'visible',
    querySelector: () => frame,
    addEventListener(type, callback) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(callback)
    },
    removeEventListener(type, callback) { listeners.get(type)?.delete(callback) },
  }
  const advance = (ms) => {
    const end = now + ms
    while (true) {
      const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0]
      if (!next || next[1].at > end) break
      now = next[1].at
      timers.delete(next[0])
      next[1].callback()
    }
    now = end
  }
  const setVisibility = (visible) => {
    document.visibilityState = visible ? 'visible' : 'hidden'
    for (const callback of listeners.get('visibilitychange') ?? []) callback()
  }
  const window = { addEventListener() {} }
  vm.runInNewContext(script, {
    document,
    window,
    Date: { now: () => now },
    setTimeout(callback, delay) {
      const id = ++timerId
      timers.set(id, { at: now + delay, callback })
      return id
    },
    clearTimeout(id) {
      const timer = timers.get(id)
      if (timer) canceledCallbacks.push(timer.callback)
      timers.delete(id)
    },
    encodeURIComponent,
    fetch: (_url, init) => {
      reports.push(JSON.parse(init.body))
      return Promise.resolve({ ok: true })
    },
  })
  advance(30_000)
  setVisibility(false)
  for (const callback of canceledCallbacks.splice(0)) callback()
  advance(10 * 60_000)
  assert.deepEqual(reports, [], '后台停留不能触发慢启动或超时')
  setVisibility(true)
  advance(29_999)
  assert.deepEqual(reports, [], '恢复前台后须累计完剩余前台时间')
  advance(1)
  assert.equal(reports[0]?.event, 'slow_start')
  assert.match(reports[0]?.detail, /前台累计等待/)
  advance(59_999)
  assert.equal(reports.some((item) => item.event === 'timeout'), false, '120 秒预算未满时不超时')
  advance(1)
  assert.equal(reports.at(-1)?.event, 'timeout')
  assert.match(reports.at(-1)?.detail, /前台累计等待/)
}

console.log('✅ 启动漏斗输入与慢启动阈值测试通过')
