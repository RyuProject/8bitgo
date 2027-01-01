// 优选 CNAME 自动维护的纯函数回归（不联网）。
import assert from 'node:assert/strict'
import {
  DEFAULTS, inCloudflare, isValidHostname, dnsRecordMatches, buildCandidates, judgeCandidate, pickReplacement, nextFailureCount, nextTargetFailureCount,
  judgeUserReports, combineVerdicts, reportSince, findHealthy, targetUserVerdicts,
  loadConfig, resolveIsps, createRunContext, readLimitedText, MAX_CANDIDATE_LIST_BYTES,
  freshWarmCandidates, selectWarmBatch, updateWarmCandidates, canClearNoCandidateBackoff, canSwitchWithCandidate, freshRouteQuality,
  resolveViaDoh, checkedRecord, dnspodRecordToCommon, dnspodSubdomain, dnsProviderFor,
  DEFAULT_LINE, buildSlots, withSlotVerdict, fasterCandidate, shouldDiversify, assignRecordsToSlots,
  chooseCandidateListText, planAlerts, tc3Authorization,
  buildEcsQuery, parseDnsAnswer, slotReportStats,
  isPinnedSlot, hostnameFailure, readSaasHostnames, saasIssues, unresolvedAlert, main, sendWithRetry,
} from '../deploy/cname-optimizer/cname-optimizer.mjs'

assert.equal(inCloudflare('104.18.35.15'), true)
assert.equal(inCloudflare('172.64.153.208'), true)
assert.equal(inCloudflare('162.159.36.5'), true)
assert.equal(inCloudflare('47.76.127.217'), false)
assert.equal(inCloudflare('34.41.139.193'), false)

// 候选源只允许有界流式读取；超限时拒绝整份列表并尽早取消正文。
{
  const encoder = new TextEncoder()
  const bytes = encoder.encode('候选.example')
  const split = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.subarray(0, 2))
      controller.enqueue(bytes.subarray(2))
      controller.close()
    },
  })
  assert.equal(await readLimitedText(new Response(split), bytes.byteLength), '候选.example')
  assert.equal(MAX_CANDIDATE_LIST_BYTES, 256 * 1024)

  let cancelled = false
  const oversized = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(5))
      controller.enqueue(new Uint8Array(5))
    },
    cancel() { cancelled = true },
  })
  await assert.rejects(readLimitedText(new Response(oversized), 8), RangeError)
  assert.equal(cancelled, true, '超限时应取消外部正文流')

  let headerCancelled = false
  const oversizedHeader = new Response(new ReadableStream({ cancel() { headerCancelled = true } }), {
    headers: { 'content-length': '9' },
  })
  await assert.rejects(readLimitedText(oversizedHeader, 8), RangeError)
  assert.equal(headerCancelled, true, 'Content-Length 已超限时不应读正文')
}
assert.equal(inCloudflare('not-an-ip'), false)

assert.equal(isValidHostname('youxuan.cf.090227.xyz'), true)
assert.equal(isValidHostname('ChinaTelecom.youxuan.zmxf.cc.cd'), true)
assert.equal(isValidHostname('localhost'), false)
assert.equal(isValidHostname('1.2.3.4'), false)
assert.equal(isValidHostname('bad_host.example.com'), false)
assert.equal(dnsRecordMatches({ id: 'id1', type: 'CNAME', name: 'download.8bitgo.com', content: 'old.example.net', proxied: false }, { id: 'id1', host: 'download.8bitgo.com', target: 'old.example.net' }), true)
assert.equal(dnsRecordMatches({ id: 'id1', type: 'CNAME', name: 'download.8bitgo.com', content: 'new.example.net', proxied: false }, { id: 'id1', host: 'download.8bitgo.com', target: 'old.example.net' }), false, '人工改目标后不得覆盖')
assert.equal(dnsRecordMatches({ id: 'id1', type: 'CNAME', name: 'download.8bitgo.com', content: 'old.example.net', proxied: true }, { id: 'id1', host: 'download.8bitgo.com', target: 'old.example.net' }), false, '切到橙云后不得覆盖')
assert.equal(dnsRecordMatches({ id: 'id1', type: 'CNAME', name: 'download.8bitgo.com', content: 'old.example.net' }, { id: 'id1', host: 'download.8bitgo.com', target: 'old.example.net' }), false, 'Cloudflare 未明确返回 DNS-only 状态时失败关闭')

// 候选池只用近期成功样本；轮换预热避免每轮重测同一组，最终切换仍由主流程复核。
{
  const now = 100_000
  const pool = [
    { name: 'fresh.example.net', checkedAt: now - 1_000, medianMs: 20 },
    { name: 'stale.example.net', checkedAt: now - DEFAULTS.candidateWarmTtlMs, medianMs: 5 },
    { name: 'future.example.net', checkedAt: now + 1, medianMs: 1 },
    { name: 'fresh.example.net', checkedAt: now - 2_000, medianMs: 30 },
  ]
  assert.deepEqual(freshWarmCandidates(pool, now, DEFAULTS.candidateWarmTtlMs, 3).map((entry) => entry.name), ['fresh.example.net'])
  assert.deepEqual(selectWarmBatch(['a.example.net', 'b.example.net', 'c.example.net'], 'a.example.net', [], [{ name: 'b.example.net' }], 1), {
    names: ['c.example.net'], cursor: 'c.example.net',
  }, '优先轮到未预热候选')
  assert.deepEqual(selectWarmBatch(['a.example.net', 'b.example.net'], 'b.example.net', [], [{ name: 'a.example.net' }, { name: 'b.example.net' }], 1).names, ['a.example.net'], '清单耗尽后刷新缓存项')
  assert.equal(selectWarmBatch(Array.from({ length: 20 }, (_, i) => `c${i}.example.net`), '', [], [], DEFAULTS.maxDueCandidatesPerHost).names.length, 8, '单轮全量扫描有明确上限')
  const updated = updateWarmCandidates(pool, [
    { name: 'fresh.example.net', verdict: { healthy: false, indeterminate: false } },
    { name: 'uncertain.example.net', verdict: { healthy: false, indeterminate: true } },
    { name: 'good.example.net', verdict: { healthy: true, medianMs: 40 } },
  ], now, DEFAULTS.candidateWarmTtlMs, 3)
  assert.deepEqual(updated.map((entry) => entry.name), ['good.example.net'])
  assert.equal(canClearNoCandidateBackoff(true, false), false, '仍在无候选冷却期且没有新健康目标时保留冷却')
  assert.equal(canClearNoCandidateBackoff(true, true), true, '新预热目标健康时解除冷却')
  assert.equal(canClearNoCandidateBackoff(false, false), true, '冷却已过期时清除状态')
  assert.equal(canSwitchWithCandidate(true, [{ verdict: { healthy: false } }]), false, '冷却期不允许未验证或失败的候选触发切换')
  assert.equal(canSwitchWithCandidate(true, [{ verdict: { healthy: true } }]), true, '冷却期允许本轮已复测健康的预热候选切换')
}

const names = buildCandidates({
  listText: 'a.example.com\nB.example.com # 注释\n\nlogin.rockwellautomation.com\nx.8bitgo.com\nbad_host.example\n',
  seeds: ['a.example.com', 'c.example.com'],
  current: ['cur.example.net.'],
  blocklist: ['login.rockwellautomation.com'],
})
assert.deepEqual(names, ['cur.example.net', 'a.example.com', 'b.example.com', 'c.example.com'])

const ok = (ms) => ({ ok: true, ms })
const bad = { ok: false, ms: 0, why: '超时' }
assert.equal(judgeCandidate({ isps: {} }).healthy, false)
assert.equal(judgeCandidate({ isps: { ct: { probes: [], nonCloudflare: ['1.2.3.4'] } } }).healthy, false)
assert.equal(judgeCandidate({ isps: { ct: { probes: [ok(10)] }, cu: { probes: [bad, bad] } } }).healthy, false, '一个运营商全挂就不健康')
assert.equal(judgeCandidate({ isps: { ct: { probes: [ok(10), bad, bad] }, cu: { probes: [bad, ok(20)] }, cm: { probes: [bad, ok(30)] } } }).healthy, false, '成功率不足一半')
const good = judgeCandidate({ isps: { ct: { probes: [ok(10), ok(30)] }, cu: { probes: [ok(20), bad] } } })
assert.equal(good.healthy, true)
assert.equal(good.medianMs, 20)
const incomplete = judgeCandidate({ isps: {
  ct: { probes: [ok(10)], resolutionStatus: 'ok' },
  cu: { probes: [], resolutionStatus: 'error' },
  cm: { probes: [ok(30)], resolutionStatus: 'ok' },
} }, ['ct', 'cu', 'cm'])
assert.equal(incomplete.healthy, false)
assert.equal(incomplete.indeterminate, true, 'DoH 故障是未知，不能把剩余单网当成三网健康')
assert.equal(judgeCandidate({ isps: {
  ct: { probes: [ok(10)], resolutionStatus: 'ok' },
  cu: { probes: [], resolutionStatus: 'empty' },
  cm: { probes: [ok(30)], resolutionStatus: 'ok' },
} }, ['ct', 'cu', 'cm']).hardFailure, true, '明确没有 IPv4 答案属于目标故障')

const c = (name, healthy, medianMs) => ({ name, verdict: { healthy, medianMs, reason: '' } })
const judged = [c('cur', true, 5), c('busy', true, 10), c('slow', true, 50), c('dead', false)]
assert.equal(pickReplacement(judged, { exclude: ['cur'], inUseElsewhere: ['busy'] }).name, 'slow', '优先不和别的域名共用同一个目标')
assert.equal(pickReplacement(judged, { exclude: ['cur'] }).name, 'busy')
assert.equal(pickReplacement([c('dead', false)], {}), null)

assert.equal(nextFailureCount(undefined, false), 1)
assert.equal(nextFailureCount(2, false), 3)
assert.equal(nextFailureCount(5, true), 0)
assert.equal(nextFailureCount(2, false, true), 2, '探测不完整不累加故障次数')
assert.equal(nextTargetFailureCount({ target: 'old', failures: 2 }, 'new', false), 1, '人工改目标后从新目标重新计数')
assert.equal(nextTargetFailureCount({ target: 'same', failures: 2 }, 'same', false, true), 2)

// 大陆玩家回报
assert.equal(judgeUserReports(undefined).verdict, 'unknown')
assert.equal(judgeUserReports({ visitors: 4, failOnlyVisitors: 4 }).verdict, 'unknown', '人数不够不下结论')
assert.equal(judgeUserReports({ visitors: 10, okVisitors: 3, failOnlyVisitors: 7 }).verdict, 'bad')
assert.equal(judgeUserReports({ visitors: 10, okVisitors: 9, failOnlyVisitors: 1 }).verdict, 'good')
assert.equal(judgeUserReports({ visitors: 10, okVisitors: 6, failOnlyVisitors: 4 }).verdict, 'unknown')
assert.deepEqual(judgeUserReports({ visitors: 10, okVisitors: 9, failOnlyVisitors: 1, rateVisitors: 8, medianBytesPerMs: 400 }).quality, {
  medianBytesPerMs: 400, visitors: 8,
}, '只有足够多独立玩家提供的正文样本进入质量排序')
assert.equal(judgeUserReports({ visitors: 10, okVisitors: 9, failOnlyVisitors: 1, rateVisitors: 4, medianBytesPerMs: 400 }).quality, undefined)

const qualityNow = Date.parse('2026-11-26T00:00:00Z')
const sourceFast = c('source-fast.example', true, 5)
const mainlandFast = c('mainland-fast.example', true, 50)
assert.equal(pickReplacement([sourceFast, mainlandFast], {
  nowMs: qualityNow,
  routeQuality: {
    'source-fast.example': { visitors: 8, medianBytesPerMs: 50, observedAt: new Date(qualityNow).toISOString() },
    'mainland-fast.example': { visitors: 7, medianBytesPerMs: 500, observedAt: new Date(qualityNow).toISOString() },
  },
}).name, 'mainland-fast.example', '足够样本的大陆实测速率优先于香港源站延迟')
assert.equal(pickReplacement([sourceFast, mainlandFast], {
  nowMs: qualityNow,
  routeQuality: { 'mainland-fast.example': { visitors: 7, medianBytesPerMs: 500, observedAt: new Date(qualityNow - 7 * 60 * 60 * 1000).toISOString() } },
}).name, 'source-fast.example', '过期的大陆表现不参与排序')
assert.equal(freshRouteQuality({ 'mainland-fast.example': { visitors: 4, medianBytesPerMs: 500, observedAt: new Date(qualityNow).toISOString() } }, 'mainland-fast.example', qualityNow, 3600000, 5), undefined, '独立访客样本不足不参与质量排序')

const healthyProbe = { healthy: true, reason: '4/4 个 IP 正常' }
const flakyProbe = { healthy: false, reason: 'cu 线路的 IP 全部不通' }
const hardProbe = { healthy: false, hardFailure: true, reason: '解析到非 Cloudflare IP：1.2.3.4' }
assert.equal(combineVerdicts(healthyProbe, { verdict: 'bad', reason: 'x' }).healthy, false, '香港通、大陆不通 → 不健康')
assert.equal(combineVerdicts(healthyProbe, { verdict: 'bad', reason: 'x' }).byUsers, true)
assert.equal(combineVerdicts(flakyProbe, { verdict: 'good', reason: 'x' }).healthy, true, '玩家都连得上就不因源站抖动换线')
assert.equal(combineVerdicts(hardProbe, { verdict: 'good', reason: 'x' }).healthy, false, '非 CF IP 是硬伤')
assert.equal(combineVerdicts(flakyProbe, { verdict: 'unknown', reason: 'x' }).healthy, false)
assert.equal(combineVerdicts(incomplete, { verdict: 'unknown', reason: 'x' }).indeterminate, true)
assert.equal(combineVerdicts({ ...incomplete, hardFailure: true }, { verdict: 'good', reason: 'x' }).healthy, false)
assert.equal(combineVerdicts(healthyProbe, null).healthy, true)

const t0 = Date.parse('2026-11-22T00:00:00Z')
const grace = 600_000
assert.equal(reportSince({ target: 'a', switchedAt: '2026-11-21T00:00:00Z' }, 'a', t0, grace), Date.parse('2026-11-21T00:10:00Z'))
assert.equal(reportSince({ target: 'old', switchedAt: '2026-11-21T00:00:00Z' }, 'a', t0, grace), t0 + grace, '目标被手动改过：从现在重新算')
assert.equal(reportSince({}, 'a', t0, grace), t0 + grace)

// 候选体检：限并发、凑够就停
{
  let inFlight = 0
  let peak = 0
  const examined = []
  const examine = async (name) => {
    inFlight++
    peak = Math.max(peak, inFlight)
    examined.push(name)
    await new Promise((r) => setTimeout(r, 5))
    inFlight--
    return { name, verdict: { healthy: !name.startsWith('dead') } }
  }
  const names = ['dead1', 'dead2', 'ok1', 'ok2', 'ok3', 'ok4', 'ok5', 'ok6', 'ok7', 'ok8']
  const judged = await findHealthy(names, examine, { concurrency: 3, want: 2 })
  assert.ok(peak <= 3, `并发不超过 3（实际 ${peak}）`)
  assert.ok(judged.filter((c) => c.verdict.healthy).length >= 2)
  assert.ok(examined.length < names.length, `凑够就停（只测了 ${examined.length} 个）`)
  assert.equal((await findHealthy(names, examine, { concurrency: 4, want: Infinity })).length, names.length, '全量体检时都测')
  let unknownExamined = 0
  const partial = await findHealthy(['a', 'b', 'c', 'd', 'e', 'f'], async (name) => {
    unknownExamined++
    await new Promise((r) => setTimeout(r, 1))
    return { name, verdict: { healthy: false, indeterminate: true } }
  }, { concurrency: 2, want: 3, stopOnIndeterminate: 3 })
  assert.ok(partial.length >= 3 && partial.length <= 4, `达到未知阈值后只等待在途探测完成（实际 ${partial.length}）`)
  assert.ok(unknownExamined <= 4, 'DoH 故障时只完成少量在途探测，不打满整份候选清单')
  assert.deepEqual(await findHealthy([], examine), [])
}

// DoH 报错、明确无记录必须分别保留；DNS 服务故障不能退回香港答案伪装成三网结果。
{
  const cfg = { ecsSubnets: { ct: 'ct-net', cu: 'cu-net', cm: 'cm-net' } }
  const answers = await resolveIsps(cfg, 'candidate.example', async (_cfg, _name, subnet) => {
    if (subnet === 'ct-net') return ['104.16.1.1']
    if (subnet === 'cu-net') return []
    throw new Error('resolver unavailable')
  })
  assert.deepEqual(answers.ct, { ips: ['104.16.1.1'], status: 'ok' })
  assert.deepEqual(answers.cu, { ips: [], status: 'empty' })
  assert.equal(answers.cm.status, 'error')
}

// 每个候选都要以将被配置的托管域名做 SNI / Host；DNS 查询可跨域名复用，TLS 结果不可复用。
{
  const cfg = { ...DEFAULTS, ecsSubnets: { ct: 'ct', cu: 'cu', cm: 'cm' }, ipsPerIsp: 2 }
  let dnsCalls = 0
  const probedHosts = []
  const run = createRunContext(cfg, 'etag', {
    resolve: async () => {
      dnsCalls++
      return Object.fromEntries(Object.keys(cfg.ecsSubnets).map((isp) => [isp, { ips: ['104.16.1.1'], status: 'ok' }]))
    },
    probe: async (_cfg, ip, host, etag) => {
      assert.equal(ip, '104.16.1.1')
      assert.equal(etag, 'etag')
      probedHosts.push(host)
      return { ip, ok: true, ms: 10, etag }
    },
  })
  const rom = await run.examine('candidate.example', 'rom.8bitgo.com')
  const download = await run.examine('candidate.example', 'download.8bitgo.com')
  assert.equal(rom.verdict.healthy, true)
  assert.equal(download.verdict.healthy, true)
  assert.deepEqual(probedHosts, ['rom.8bitgo.com', 'download.8bitgo.com'])
  assert.equal(dnsCalls, 1, '同一候选 DNS 只查一次')
  assert.equal(run.probeCount(), 2, '同一个 IP 的不同 SNI 必须分别实测')
}

// 守住运行配置边界，避免坏环境变量把探测参数变成无限值或空托管列表。
{
  assert.equal(loadConfig({}).probeConcurrency, DEFAULTS.probeConcurrency)
  assert.throws(() => loadConfig({ CNAME_OPT_HOSTS: '' }), /非空/)
  assert.throws(() => loadConfig({ CNAME_OPT_FAIL_THRESHOLD: '-1' }), /整数/)
  assert.throws(() => loadConfig({ CNAME_OPT_PROBE_CONCURRENCY: 'abc' }), /数字/)
  assert.throws(() => loadConfig({ CNAME_OPT_LIST_URL: 'http://example.com/list.txt' }), /HTTPS/)
}

// 同一目标：一个域名被判坏，另一个跟着坏；不同目标互不影响
{
  const bad = { verdict: 'bad', reason: '大陆回报 9 人' }
  const unk = { verdict: 'unknown', reason: '不足' }
  const out = targetUserVerdicts([
    { host: 'rom', target: 'x', user: bad },
    { host: 'download', target: 'x', user: unk },
    { host: 'other', target: 'y', user: unk },
  ])
  assert.equal(out.rom, bad)
  assert.equal(out.download.verdict, 'bad')
  assert.match(out.download.reason, /rom/)
  assert.equal(out.other, unk)
}

// 状态文件默认路径与 systemd 单元一致（手动 dry-run 和定时器看同一份）
{
  const { readFileSync } = await import('node:fs')
  const unit = readFileSync(new URL('../deploy/cname-optimizer/8bitgo-cname-optimizer.service', import.meta.url), 'utf8')
  const src = readFileSync(new URL('../deploy/cname-optimizer/cname-optimizer.mjs', import.meta.url), 'utf8')
  const unitPath = /CNAME_OPT_STATE_FILE=(\S+)/.exec(unit)[1]
  assert.ok(src.includes(`stateFile: '${unitPath}'`), '默认状态路径要和单元文件一致')
  assert.match(src, /if \(dryRun\) return\n/, 'dry-run 不落状态')
  assert.match(src, /const dryRun = .*argv\.includes\('--survey'\)/, '--survey 只能体检，不能改 DNS 或写状态')
  assert.match(src, /dnsRecordMatches\(latest,/, '写 DNS 前必须重新核对记录，避免覆盖并发人工修改')
  assert.match(src, /dnsRecordMatches\(updated,/, '写 DNS 后必须核对 Cloudflare 返回的新记录')
}

// DoH 依次回退：香港生产机连 AliDNS DoH 被 TLS 重置（2026-12-13），必须换 Google DoH，且 ECS 要原样带上。
{
  const cfg = { dohUrls: ['https://dns.alidns.com/resolve', 'https://dns.google/resolve'] }
  const asked = []
  const ips = await resolveViaDoh(cfg, 'cf.example', '202.96.134.0/24', async (url) => {
    asked.push(url)
    if (url.startsWith('https://dns.alidns.com/')) throw new Error('fetch failed')
    return { Status: 0, Answer: [{ type: 5, data: 'x.cdn.cloudflare.net.' }, { type: 1, data: '104.16.1.1' }, { type: 1, data: 'not-an-ip' }] }
  })
  assert.deepEqual(ips, ['104.16.1.1'], '只取合法 IPv4 A 记录')
  assert.equal(asked.length, 2)
  assert.match(asked[1], /^https:\/\/dns\.google\/resolve\?/)
  assert.match(asked[1], /edns_client_subnet=202\.96\.134\.0%2F24/, '回退解析器也必须带 ECS')
  // NXDOMAIN 是明确答案，不再问下一个
  const nx = []
  assert.deepEqual(await resolveViaDoh(cfg, 'gone.example', 'net', async (url) => { nx.push(url); return { Status: 3 } }), [])
  assert.equal(nx.length, 1)
  // SERVFAIL 换下一个；全部失败才抛错（上层记为「未知」，不累计故障）
  await assert.rejects(resolveViaDoh(cfg, 'x.example', 'net', async (url) => (url.includes('alidns') ? { Status: 2 } : Promise.reject(new Error('HTTP 503')))), /alidns.*Status 2.*dns\.google.*HTTP 503/)
}

// 写入目标：配了 DNSPOD_TOKEN 默认写 DNSPod；格式、域名边界校验
{
  const tok = '659010,' + 'a'.repeat(32)
  assert.equal(loadConfig({}).dnsProvider, 'cloudflare')
  assert.equal(loadConfig({ DNSPOD_TOKEN: tok }).dnsProvider, 'dnspod')
  assert.equal(loadConfig({ DNSPOD_TOKEN: tok, CNAME_OPT_DNS_PROVIDER: 'cloudflare' }).dnsProvider, 'cloudflare')
  assert.equal(dnsProviderFor(loadConfig({ DNSPOD_TOKEN: tok })).name, 'DNSPod')
  assert.throws(() => loadConfig({ DNSPOD_TOKEN: 'bad-token' }), /ID,Token/)
  assert.throws(() => loadConfig({ CNAME_OPT_DNS_PROVIDER: 'route53' }), /cloudflare、dnspod 或 tencentcloud/)
  assert.throws(() => loadConfig({ DNSPOD_TOKEN: tok, CNAME_OPT_HOSTS: 'rom.example.net' }), /不在 DNSPod 域名/)
  assert.throws(() => loadConfig({ CNAME_OPT_DOH_URLS: 'http://dns.google/resolve' }), /HTTPS/)
  assert.deepEqual(loadConfig({}).dohUrls, DEFAULTS.dohUrls)
  assert.ok(DEFAULTS.dohUrls.length >= 2 && DEFAULTS.dohUrls.some((u) => u.includes('dns.google')), '默认必须带香港可用的回退解析器')
}

// DNSPod 记录两种形状（Record.List / Record.Info）统一后走同一套 fail-closed 核对
{
  const cfg = { dnspodDomain: '8bitgo.com' }
  assert.equal(dnspodSubdomain(cfg, 'download.8bitgo.com'), 'download')
  assert.equal(dnspodSubdomain(cfg, '8bitgo.com'), '@')
  const fromList = dnspodRecordToCommon(cfg, { id: '2456497889', name: 'download', type: 'CNAME', line: '默认', value: 'bestcf.030101.xyz.', ttl: '600', enabled: '1' })
  const fromInfo = dnspodRecordToCommon(cfg, { id: '2456497889', sub_domain: 'download', record_type: 'CNAME', record_line: '默认', value: 'bestcf.030101.xyz.', ttl: '600', enabled: '1' })
  assert.deepEqual(fromList, fromInfo)
  assert.deepEqual(checkedRecord('download.8bitgo.com', fromList), { id: '2456497889', target: 'bestcf.030101.xyz' })
  assert.equal(dnsRecordMatches(fromInfo, { id: '2456497889', host: 'download.8bitgo.com', target: 'bestcf.030101.xyz' }), true)
  assert.equal(dnsRecordMatches(fromInfo, { id: '2456497889', host: 'download.8bitgo.com', target: 'cf.0sm.com' }), false, '人工改过目标后不得覆盖')
  const disabled = dnspodRecordToCommon(cfg, { id: '1', name: 'download', type: 'CNAME', line: '默认', value: 'x.example.net.', enabled: '0' })
  assert.throws(() => checkedRecord('download.8bitgo.com', disabled), /DNS-only/, '停用的记录 fail closed')
  assert.throws(() => checkedRecord('download.8bitgo.com', dnspodRecordToCommon(cfg, { id: '1', name: 'download', type: 'CNAME', line: '默认', value: 'cn.8bitgo.com.' })), /指回本站/)
}

// 槽位：DNSPod 支持线路时每个域名 = 默认 + 电信 / 联通 / 移动；Cloudflare 只有默认
{
  const cfg = loadConfig({ DNSPOD_TOKEN: '1,' + 'b'.repeat(32) })
  const slots = buildSlots(cfg, true)
  assert.deepEqual(slots.map((s) => s.key), ['download.8bitgo.com', 'download.8bitgo.com#ct', 'download.8bitgo.com#cu', 'download.8bitgo.com#cm', 'rom.8bitgo.com', 'rom.8bitgo.com#ct', 'rom.8bitgo.com#cu', 'rom.8bitgo.com#cm'])
  assert.deepEqual(slots[1], { key: 'download.8bitgo.com#ct', host: 'download.8bitgo.com', line: '电信', isps: ['ct'], label: 'download.8bitgo.com（电信）' })
  assert.equal(buildSlots(cfg, false).length, 2, 'Cloudflare 不分线')
  assert.equal(buildSlots(loadConfig({ DNSPOD_TOKEN: '1,' + 'b'.repeat(32), CNAME_OPT_ISP_LINES: '0' }), true).length, 2, '可关掉分线')
  // 运营商槽只看自己的运营商：移动全挂不影响电信槽
  const c = { name: 'x.example', isps: {
    ct: { probes: [{ ok: true, ms: 10 }], nonCloudflare: [], resolutionStatus: 'ok' },
    cu: { probes: [{ ok: true, ms: 20 }], nonCloudflare: [], resolutionStatus: 'ok' },
    cm: { probes: [{ ok: false, why: '超时' }], nonCloudflare: [], resolutionStatus: 'ok' },
  } }
  assert.equal(withSlotVerdict(c, slots[0]).verdict.healthy, false, '默认槽要求三网都通')
  assert.equal(withSlotVerdict(c, slots[1]).verdict.healthy, true, '电信槽只看电信')
  assert.equal(withSlotVerdict(c, slots[3]).verdict.healthy, false, '移动槽看移动')
}

// 记录按线路分配：fail closed + 运营商线路缺失标 missing（起步用默认线路目标）
{
  const slots = buildSlots(loadConfig({ DNSPOD_TOKEN: '1,' + 'b'.repeat(32) }), true).filter((s) => s.host === 'download.8bitgo.com')
  const rec = (id, line, value) => ({ id, type: 'CNAME', name: 'download.8bitgo.com', content: value, proxied: false, line, ttl: 600 })
  const out = assignRecordsToSlots('download.8bitgo.com', [rec('1', DEFAULT_LINE, 'a.example.net'), rec('2', '电信', 'b.example.net')], slots)
  assert.deepEqual(out['download.8bitgo.com'], { id: '1', target: 'a.example.net', ttl: 600 })
  assert.deepEqual(out['download.8bitgo.com#ct'], { id: '2', target: 'b.example.net', ttl: 600 })
  assert.deepEqual(out['download.8bitgo.com#cu'], { id: null, target: 'a.example.net', ttl: 600, missing: true })
  assert.throws(() => assignRecordsToSlots('download.8bitgo.com', [rec('1', DEFAULT_LINE, 'a.example.net'), rec('3', '境内', 'c.example.net')], slots), /不管理的「境内」/)
  assert.throws(() => assignRecordsToSlots('download.8bitgo.com', [rec('1', DEFAULT_LINE, 'a.example.net'), rec('2', '电信', 'b.example.net'), rec('4', '电信', 'd.example.net')], slots), /2 条/)
  assert.throws(() => assignRecordsToSlots('download.8bitgo.com', [rec('2', '电信', 'b.example.net')], slots), /默认线路/)
}

// 按玩家实测换得更快：只认有数据、够快的；当前目标没数据不比
{
  const q = { 'cur.example': { medianBytesPerMs: 60 }, 'fast.example': { medianBytesPerMs: 480 }, 'meh.example': { medianBytesPerMs: 80 }, 'busy.example': { medianBytesPerMs: 900 } }
  assert.equal(fasterCandidate('cur.example', q, { ratio: 1.5, exclude: ['busy.example'] }), 'fast.example')
  assert.equal(fasterCandidate('cur.example', q, { ratio: 1.5 }), 'busy.example')
  assert.equal(fasterCandidate('fast.example', q, { ratio: 1.5, exclude: ['busy.example'] }), null, '已经最快就不动')
  assert.equal(fasterCandidate('unknown.example', q, { ratio: 1.5 }), null, '没有实测数据不比')
}

// 分散：同一线路共用目标时只换排在后面的域名
{
  const hosts = ['download.8bitgo.com', 'rom.8bitgo.com']
  const slots = buildSlots(loadConfig({ DNSPOD_TOKEN: '1,' + 'b'.repeat(32) }), true)
  const records = Object.fromEntries(slots.map((s) => [s.key, { target: 'same.example' }]))
  records['download.8bitgo.com#cm'] = { target: 'other.example' }
  const by = (k) => slots.find((s) => s.key === k)
  assert.equal(shouldDiversify(by('rom.8bitgo.com'), slots, records, hosts), true)
  assert.equal(shouldDiversify(by('download.8bitgo.com'), slots, records, hosts), false, '排在前面的不动')
  assert.equal(shouldDiversify(by('rom.8bitgo.com#cm'), slots, records, hosts), false, '移动线路本来就不同')
}

// 候选清单缓存：新清单够用就用并更新缓存；拉不到用 7 天内缓存；坏响应不顶掉好缓存
{
  const good = Array.from({ length: 6 }, (_, i) => `c${i}.example.net`).join('\n')
  const now = Date.parse('2026-12-13T00:00:00Z')
  const fresh = chooseCandidateListText(good, null, now)
  assert.equal(fresh.source, 'fresh')
  assert.equal(chooseCandidateListText('', fresh.cache, now + 3600e3).source, 'cache')
  assert.equal(chooseCandidateListText('<html>rate limited</html>', fresh.cache, now + 3600e3).text, good, '坏响应用缓存')
  assert.equal(chooseCandidateListText('', fresh.cache, now + 8 * 86400e3).source, 'seeds', '缓存过期')
}

// 告警：冷却期内不重发；问题消失补「已恢复」；事件（换线）每次都发且不留状态
{
  const t0 = Date.parse('2026-12-13T00:00:00Z')
  const p1 = planAlerts([{ key: 'doh', title: 'DoH 挂了', text: 'x' }], {}, t0)
  assert.deepEqual(p1.send.map((m) => m.kind), ['alert'])
  const p2 = planAlerts([{ key: 'doh', title: 'DoH 挂了', text: 'x' }], p1.state, t0 + 30 * 60e3)
  assert.equal(p2.send.length, 0, '冷却期内不重发')
  assert.equal(p2.state.doh.since, p1.state.doh.since)
  const p3 = planAlerts([{ key: 'doh', title: 'DoH 挂了', text: 'x' }], p2.state, t0 + 3 * 3600e3)
  assert.equal(p3.send.length, 1, '冷却过后再提醒')
  const p4 = planAlerts([], p3.state, t0 + 4 * 3600e3)
  assert.deepEqual(p4.send.map((m) => m.kind), ['recovered'])
  assert.deepEqual(p4.state, {})
  const p5 = planAlerts([{ key: 'switch:a:1', event: true, title: '已换线', text: 'a→b' }], {}, t0)
  assert.deepEqual([p5.send.map((m) => m.kind), p5.state], [['event'], {}])
}

// DoH 回退要记下来（用于「主解析器不可用」提醒）
{
  const stats = { primaryFailures: 0, fallbackUsed: false, lastError: '' }
  const cfg = { dohUrls: ['https://dns.alidns.com/resolve', 'https://dns.google/resolve'] }
  await resolveViaDoh(cfg, 'a.example', 'net', async (url) => (url.includes('alidns') ? Promise.reject(new Error('reset')) : { Status: 0, Answer: [] }), stats)
  assert.deepEqual([stats.primaryFailures, stats.fallbackUsed], [1, true])
}

// 腾讯云 API 3.0：TC3-HMAC-SHA256 签名结构与可复现性；三种凭据的选择顺序
{
  const args = { secretId: 'AKIDtest', secretKey: 'secret', action: 'DescribeRecordList', payload: '{"Domain":"8bitgo.com"}', timestamp: 1765584000 }
  const a = tc3Authorization(args)
  assert.match(a, /^TC3-HMAC-SHA256 Credential=AKIDtest\/2025-12-13\/dnspod\/tc3_request, SignedHeaders=content-type;host, Signature=[0-9a-f]{64}$/)
  assert.equal(tc3Authorization(args), a, '同样输入同样签名')
  assert.notEqual(tc3Authorization({ ...args, payload: '{}' }), a, '请求体参与签名')
  assert.equal(loadConfig({ TENCENTCLOUD_SECRET_ID: 'x', TENCENTCLOUD_SECRET_KEY: 'y', DNSPOD_TOKEN: '1,' + 'b'.repeat(32) }).dnsProvider, 'tencentcloud', '子账号密钥优先')
  assert.equal(dnsProviderFor(loadConfig({ TENCENTCLOUD_SECRET_ID: 'x', TENCENTCLOUD_SECRET_KEY: 'y' })).supportsLines, true)
  // 腾讯云 3.0 的两种记录形状也走同一套归一
  const cfg = { dnspodDomain: '8bitgo.com' }
  const fromList = dnspodRecordToCommon(cfg, { RecordId: 9, Name: 'rom', Type: 'CNAME', Line: '电信', Value: 'x.example.net.', TTL: 600, Status: 'ENABLE' })
  const fromInfo = dnspodRecordToCommon(cfg, { Id: 9, SubDomain: 'rom', RecordType: 'CNAME', RecordLine: '电信', Value: 'x.example.net.', TTL: 600, Enabled: 1 })
  assert.deepEqual(fromList, fromInfo)
  assert.equal(dnspodRecordToCommon(cfg, { RecordId: 9, Name: 'rom', Type: 'CNAME', Line: '电信', Value: 'x.example.net.', Status: 'DISABLE' }).proxied, undefined)
}

// UDP DNS + ECS：报文结构正确，应答解析处理压缩指针、截断与 ID 校验
{
  const q = buildEcsQuery('cf.0sm.com', '202.96.134.0/24', 0x1234)
  assert.equal(q.readUInt16BE(0), 0x1234)
  assert.equal(q.readUInt16BE(4), 1, 'QDCOUNT')
  assert.equal(q.readUInt16BE(10), 1, 'ARCOUNT=OPT')
  const qname = Buffer.from([3, ...Buffer.from('cf0'), 3, ...Buffer.from('0sm'), 3, ...Buffer.from('com'), 0])
  assert.ok(q.includes(Buffer.from([2, ...Buffer.from('cf'), 3, ...Buffer.from('0sm'), 3, ...Buffer.from('com'), 0, 0, 1, 0, 1])), '问题段是 cf.0sm.com A IN')
  assert.ok(!q.includes(qname))
  assert.ok(q.subarray(-11).equals(Buffer.from([0, 8, 0, 7, 0, 1, 24, 0, 202, 96, 134])), 'ECS 选项：IPv4 /24，只带前 3 字节')
  // 拼一个应答：问题段 + 一条 CNAME（压缩名）+ 两条 A
  const question = q.subarray(12, q.length - 22)
  const head = Buffer.from([0x12, 0x34, 0x81, 0x80, 0, 1, 0, 3, 0, 0, 0, 0])
  const rr = (type, rdata) => Buffer.concat([Buffer.from([0xc0, 0x0c]), Buffer.from([0, type, 0, 1, 0, 0, 0, 60, 0, rdata.length]), rdata])
  const answer = Buffer.concat([head, question, rr(5, Buffer.from([1, 120, 0xc0, 0x0c])), rr(1, Buffer.from([104, 16, 118, 224])), rr(1, Buffer.from([104, 19, 138, 213]))])
  assert.deepEqual(parseDnsAnswer(answer, 0x1234), { rcode: 0, ips: ['104.16.118.224', '104.19.138.213'] })
  assert.throws(() => parseDnsAnswer(answer, 0x9999), /ID/)
  const truncated = Buffer.from(answer); truncated[2] |= 0x02
  assert.throws(() => parseDnsAnswer(truncated, 0x1234), /截断/)
  const nx = Buffer.from(head); nx[3] = 0x83; nx[7] = 0
  assert.equal(parseDnsAnswer(Buffer.concat([nx, question]), 0x1234).rcode, 3)
  assert.throws(() => parseDnsAnswer(answer.subarray(0, answer.length - 3), 0x1234), /越界/)
}

// DoH 都挂了退到 UDP；UDP NXDOMAIN 是明确答案；默认带 DNSPod 的 UDP 解析器
{
  const cfg = { dohUrls: ['https://dns.alidns.com/resolve', 'https://dns.google/resolve', 'udp://119.29.29.29'] }
  const stats = { primaryFailures: 0, fallbackUsed: false, lastError: '' }
  const asked = []
  const ips = await resolveViaDoh(cfg, 'x.example', '210.21.196.0/24', async () => { throw new Error('reset') }, stats,
    async (server, name, subnet) => { asked.push([server, name, subnet]); return { rcode: 0, ips: ['172.67.75.210', 'bad'] } })
  assert.deepEqual(ips, ['172.67.75.210'])
  assert.deepEqual(asked, [['119.29.29.29', 'x.example', '210.21.196.0/24']])
  assert.equal(stats.fallbackUsed, true)
  assert.deepEqual(await resolveViaDoh(cfg, 'gone.example', 'n', async () => { throw new Error('reset') }, stats, async () => ({ rcode: 3, ips: [] })), [])
  await assert.rejects(resolveViaDoh(cfg, 'x.example', 'n', async () => { throw new Error('reset') }, stats, async () => ({ rcode: 2, ips: [] })), /RCODE 2/)
  assert.ok(DEFAULTS.dohUrls.includes('udp://119.29.29.29'))
  assert.throws(() => loadConfig({ CNAME_OPT_DOH_URLS: 'udp://999.1.1.1' }), /udp:\/\/IPv4/)
  assert.throws(() => loadConfig({ CNAME_OPT_DOH_URLS: 'udp://dns.example' }), /udp:\/\/IPv4/)
  assert.deepEqual(loadConfig({ CNAME_OPT_DOH_URLS: 'udp://119.29.29.29,https://dns.google/resolve' }).dohUrls, ['udp://119.29.29.29', 'https://dns.google/resolve'])
}

// 运营商槽位用本运营商回报（够人数），不够退回全部；默认槽一直看全部
{
  const slots = buildSlots(loadConfig({ DNSPOD_TOKEN: '1,' + 'b'.repeat(32) }), true)
  const by = (k) => slots.find((x) => x.key === k)
  const host = { visitors: 12, okVisitors: 8, failOnlyVisitors: 4, byIsp: { ct: { visitors: 6, okVisitors: 6, failOnlyVisitors: 0 }, cu: { visitors: 2, okVisitors: 2, failOnlyVisitors: 0 }, cm: { visitors: 5, okVisitors: 1, failOnlyVisitors: 4 } } }
  assert.deepEqual(slotReportStats(host, by('rom.8bitgo.com'), 5), { stats: host, scope: 'all' })
  assert.deepEqual(slotReportStats(host, by('rom.8bitgo.com#ct'), 5), { stats: host.byIsp.ct, scope: 'isp' })
  assert.deepEqual(slotReportStats(host, by('rom.8bitgo.com#cu'), 5), { stats: host, scope: 'all' }, '联通不够 5 人退回全量')
  const cm = slotReportStats(host, by('rom.8bitgo.com#cm'), 5)
  assert.equal(judgeUserReports(cm.stats, { minVisitors: 5 }).verdict, 'bad', '移动线路由移动玩家判坏')
  assert.equal(judgeUserReports(slotReportStats(host, by('rom.8bitgo.com#ct'), 5).stats, { minVisitors: 5 }).verdict, 'good', '电信线路不受影响')
  assert.deepEqual(slotReportStats({ visitors: 3 }, by('rom.8bitgo.com#ct'), 5), { stats: { visitors: 3 }, scope: 'all' }, '旧服务端没有 byIsp 时退回全量')
}

// 2026-12-24 事故：默认线路指向第三方 → custom hostname 被摘除 → 全部 IP 回 409，体检却一直去找候选、还误发「已恢复」
{
  const cfg = loadConfig({ DNSPOD_TOKEN: '1,' + 'b'.repeat(32), CNAME_OPT_SAAS_TOKEN: 't' })
  const slots = buildSlots(cfg, true)
  assert.deepEqual(slots.filter((s) => isPinnedSlot(cfg, s)).map((s) => s.key), ['download.8bitgo.com', 'rom.8bitgo.com'], '只固定默认线路')
  assert.equal(cfg.defaultTarget, 'cname.8bitgo.top')
  assert.equal(loadConfig({ CF_ZONE_ID: 'z', CF_DNS_API_TOKEN: 't' }).defaultTarget, '', '权威 DNS 在 Cloudflare 时不固定')
  assert.equal(loadConfig({ DNSPOD_TOKEN: '1,' + 'b'.repeat(32), CNAME_OPT_DEFAULT_TARGET: '' }).defaultTarget, '')
  assert.throws(() => loadConfig({ DNSPOD_TOKEN: '1,' + 'b'.repeat(32), CNAME_OPT_DEFAULT_TARGET: 'bad' }), /DEFAULT_TARGET/)

  const cand = (...whys) => ({ isps: { ct: { probes: whys.map(([ip, why]) => ({ ip, ok: !why, why })) } } })
  const e409 = ['1', '2', '3', '4'].map((ip) => [ip, 'HTTP 409'])
  assert.deepEqual(hostnameFailure([cand(...e409.slice(0, 2)), cand(...e409.slice(2))]), { status: 409, ips: 4 })
  assert.equal(hostnameFailure([cand(...e409.slice(0, 2)), cand(...e409.slice(0, 2))]), null, '同一个 IP 不重复计数')
  assert.equal(hostnameFailure([cand(...e409, ['5', undefined])]), null, '有一个 IP 能用就不是主机名故障')
  assert.equal(hostnameFailure([cand(...e409, ['5', '超时'])]), null, '夹着网络故障不下结论')
  assert.equal(hostnameFailure([cand(...e409, ['5', 'HTTP 403'])]), null, '错误码不一致是个别 IP 的问题')
  assert.equal(hostnameFailure([]), null)

  const urls = []
  const statuses = await readSaasHostnames(cfg, async (url, init) => {
    urls.push(url)
    assert.equal(init.headers.authorization, 'Bearer t')
    if (url.endsWith('rom.8bitgo.com')) return new Response('{"success":false,"errors":[{"code":10000}]}', { status: 403 })
    return Response.json({ success: true, result: [{ hostname: 'download.8bitgo.com', status: 'moved', verification_errors: ['no cname'] }] })
  })
  assert.equal(urls.length, 2)
  assert.equal(statuses['download.8bitgo.com'].status, 'moved')
  assert.match(statuses['rom.8bitgo.com'].error, /403/)
  assert.deepEqual(saasIssues(statuses).map((i) => i.key).sort(), ['saas-check:rom.8bitgo.com', 'saas:download.8bitgo.com'], 'moved 与查询失败都要报')
  assert.deepEqual(saasIssues({ a: { status: 'active', errors: [] }, b: { status: 'active_redeploying', errors: [] } }), [])
  assert.equal(await readSaasHostnames({ ...cfg, saasToken: '' }, () => assert.fail('没令牌不该请求')), null)

  const t0 = Date.parse('2027-01-01T16:51:00Z')
  const stuck = [{ key: 'stuck:rom.8bitgo.com#ct', title: '坏了', text: 'x' }]
  const first = planAlerts(stuck, {}, t0)
  const still = { unresolved: (k) => unresolvedAlert(k, { combined: { 'rom.8bitgo.com#ct': { healthy: false } }, slots }) }
  const cooling = planAlerts([], first.state, t0 + 300e3, still)
  assert.deepEqual([cooling.send, cooling.state], [[], first.state], '扫描冷却期没复查，不能报已恢复')
  assert.equal(planAlerts(stuck, cooling.state, t0 + 1800e3, still).send.length, 0, '也不能因此重复告警')
  const healthy = { 'rom.8bitgo.com#ct': { healthy: true } }
  assert.deepEqual(planAlerts([], cooling.state, t0 + 3600e3, { unresolved: (k) => unresolvedAlert(k, { combined: healthy, slots }) }).send.map((m) => m.kind), ['recovered'])
  assert.equal(unresolvedAlert('hostname:rom.8bitgo.com', { combined: healthy, slots }), false)
  assert.equal(unresolvedAlert('hostname:download.8bitgo.com', { combined: healthy, slots }), true)
  assert.equal(unresolvedAlert('saas:rom.8bitgo.com', { combined: {}, slots, statuses: { 'rom.8bitgo.com': { error: 'x' } } }), true, '查不到状态不算恢复')
  assert.equal(unresolvedAlert('doh', { combined: {}, slots }), false)
}

// 整条流程：运营商线路的优选域名坏了 → 连续 3 轮后自动换 → 写 DNS → 发飞书；默认线路永远不写
{
  const cfg = loadConfig({ DNSPOD_TOKEN: '1,' + 'b'.repeat(32) })
  const world = (statusOf) => {
    const dns = new Map()
    let id = 0
    for (const host of cfg.hosts) for (const line of ['默认', '电信', '联通', '移动']) {
      dns.set(String(++id), { id: String(id), type: 'CNAME', name: host, line, proxied: false, ttl: 600,
        content: line === '默认' ? 'cname.8bitgo.top' : host.startsWith('rom') ? 'old-rom.example' : 'old-dl.example' })
    }
    const w = { dns, writes: [], alerts: [], state: {}, searches: 0 }
    const provider = {
      name: 'fake', supportsLines: true, canWrite: () => true,
      list: async (_c, host) => [...dns.values()].filter((x) => x.name === host).map((x) => ({ ...x })),
      get: async (_c, _s, rid) => ({ ...dns.get(rid) }),
      update: async (_c, slot, rid, target) => { w.writes.push([slot.key, target]); dns.get(rid).content = target; return { ...dns.get(rid) } },
      create: async () => assert.fail('不该新建记录'),
    }
    const examine = async (name, host) => {
      const why = statusOf(name, host)
      const isps = Object.fromEntries(Object.keys(cfg.ecsSubnets).map((isp) => [isp, {
        resolutionStatus: 'ok', nonCloudflare: [], probes: [1, 2].map((n) => ({ ip: `${name}/${isp}/${n}`, ok: !why, why, ms: 10 })),
      }]))
      return { name, host, isps, verdict: judgeCandidate({ name, isps }, Object.keys(cfg.ecsSubnets)) }
    }
    w.round = () => main([], {
      cfg, provider, baseline: async () => '"etag"', createRunContext: () => ({ examine, probeCount: () => 0 }),
      createReportReader: () => async () => null, readSaasHostnames: async () => null,
      loadCandidateNames: async () => { w.searches++; return ['old-rom.example', 'old-dl.example', 'cname.8bitgo.top', 'good-a.example', 'good-b.example'] },
      loadState: async () => structuredClone(w.state), saveState: async (_f, st) => { w.state = structuredClone(st) },
      deliverAlerts: async (plan) => { w.alerts.push(...plan.send); return true },
    })
    return w
  }
  const realLog = console.log
  console.log = () => {}
  try {
    for (const why of ['超时', 'HTTP 403']) {
      const w = world((name) => (name.startsWith('old-') ? why : undefined))
      await w.round(); await w.round()
      assert.deepEqual(w.writes, [], '不到 3 轮不换')
      await w.round()
      assert.equal(w.writes.length, 6, `${why}：两个域名的三网线路都要换`)
      assert.ok(w.writes.every(([key, target]) => key.includes('#') && /^good-[ab]\.example$/.test(target)), '不写默认线路，也不换到固定目标')
      assert.equal(w.alerts.filter((a) => a.kind === 'event' && /已换线/.test(a.title)).length, 6, '每次换线都发飞书')
    }

    const down = world((name) => (name === 'cname.8bitgo.top' ? '超时' : undefined))
    for (let i = 0; i < 4; i++) await down.round()
    assert.ok(!down.writes.some(([key]) => !key.includes('#')), '默认线路坏了也不换')
    assert.deepEqual(down.alerts.filter((a) => a.key.startsWith('default:')).map((a) => a.kind), ['alert', 'alert'])

    const gone = world((_name, host) => (host === 'rom.8bitgo.com' ? 'HTTP 409' : undefined))
    for (let i = 0; i < 4; i++) await gone.round()
    assert.ok(!gone.writes.some(([key]) => key.startsWith('rom')), '主机名故障换目标没用，不写 DNS')
    assert.deepEqual(gone.alerts.filter((a) => /rom/.test(a.key)).map((a) => [a.key, a.kind]), [['hostname:rom.8bitgo.com', 'alert']], '只报一条主机名故障，不刷屏也不误报恢复')

    const none = world((name) => (name === 'cname.8bitgo.top' ? undefined : '超时'))
    for (let i = 0; i < 6; i++) await none.round()
    assert.deepEqual(none.writes, [])
    assert.equal(none.alerts.filter((a) => a.key.startsWith('stuck:')).length, 6)
    assert.ok(!none.alerts.some((a) => a.kind === 'recovered'), '扫描冷却期不误报已恢复')
  } finally { console.log = realLog }
}

{
  let n = 0
  assert.equal(await sendWithRetry(async () => { if (++n < 3) throw new Error('reset'); return 'sent' }, {}, { delayMs: 0 }), 'sent')
  n = 0
  await assert.rejects(sendWithRetry(async () => { n++; throw new Error('down') }, {}, { delayMs: 0 }), /down/)
  assert.equal(n, 3, '重试有上限')
}

console.log('cname-optimizer：全部通过')
