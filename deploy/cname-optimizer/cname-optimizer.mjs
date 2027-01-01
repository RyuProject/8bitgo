#!/usr/bin/env node
// 8BitGo 优选 CNAME 自动维护：download.8bitgo.com / rom.8bitgo.com 是 DNS-only CNAME 到第三方
// Cloudflare 优选域名（BestCF 汇总的那批）。这些域名是别人的，随时可能失效、改指向或不再指向 Cloudflare。
// 这个脚本定时体检当前目标，连续失败才换成另一个健康的优选域名，然后改 DNS 记录（2026-12-12 起权威 DNS 在 DNSPod，
// 可按电信 / 联通 / 移动分线，各线路独立选目标；也兼容 Cloudflare）。
//
// 为什么这样判：
// - 解析走 AliDNS DoH 并带大陆三网的 ECS 子网：优选域名是按运营商分线解析的，源站（香港）直接解析
//   拿到的是海外答案，体检就测错了对象。DoH 失败按「本轮未知」处理，不拿海外答案冒充三网结果。
// - 每个 IP 都要在 Cloudflare 段里，并且用「连这个 IP + SNI/Host=我们的域名」真取一次 64KB 探针，
//   ETag 与 assets.8bitgo.com 一致才算通。只看 DNS 解析得出来不够：有些 CF 客户的专属 IP 不服务别的区域。
// - 只看「能不能用」，不按源站测到的快慢换线路：源站在香港，测出的速度代表不了大陆玩家。
//   当前目标健康就一直不动；连续 FAIL_THRESHOLD 次不健康才换，避免抖动。
// - 本站自己的基线（assets.8bitgo.com 直取探针）先测；基线都失败说明是我们或源站网络的问题，本轮不动 DNS。
// - 换线时尽量让各个托管域名指向不同的优选域名，一个坏了不会两个一起坏。
// - 默认线路固定指向 SaaS 区域（cname.8bitgo.top），只体检、不换线：NS 迁出 Cloudflare 后这两个域名是 8bitgo.top 上的
//   custom hostname，Cloudflare 从境外查 DNS 核对，默认线路不指回 SaaS 区域就会 moved → 7 天后 deleted，全部 IP 回
//   409 / error code: 1001（2026-12-24 事故）。优选域名只放在电信 / 联通 / 移动线路上。
// - 浏览器端本来就有 download → assets 的回退，DNS 换线只是让失效时间变短，不是唯一保障。
//
// 用法：node cname-optimizer.mjs [--dry-run] [--status] [--survey]
//   --status  只体检并打印，不写状态、不改 DNS
//   --survey  不管当前是否健康，都把全部候选体检一遍并打印排名（只读）
//   --dry-run 照常判断，但不调用 Cloudflare 改记录
// 配置走环境变量（systemd 用 EnvironmentFile=/etc/8bitgo/cname-optimizer.env），见 .env.example。

import crypto from 'node:crypto'
import https from 'node:https'
import dgram from 'node:dgram'
import dns from 'node:dns/promises'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEFAULTS = {
  hosts: ['download.8bitgo.com', 'rom.8bitgo.com'],
  probePath: '/roms/_route-probe/v1.bin?v=1',
  probeBytes: 65536,
  baselineHost: 'assets.8bitgo.com',
  candidateListUrl: 'https://raw.githubusercontent.com/DustinWin/BestCF/bestcf/bestcf-domain.txt',
  // 列表拉不到时的保底候选（同样要过体检）。
  seedCandidates: [
    'youxuan.cf.090227.xyz',
    'cf.0sm.com',
    'cfip.cfcdn.vip',
    'bestcf.top',
    'cdn.2020111.xyz',
    'cf-cname.xingpingcn.top',
    'bestcf.030101.xyz',
    'bestcf.cloudflare.182682.xyz',
    'cf.blogluo.eu.org',
  ],
  // 明显是别家公司业务域名、只是恰好挂在 Cloudflare 上的：对方一改架构就失效，也不该拿别人的业务域名当线路。
  blocklist: ['53.fs1.hubspotusercontent-na1.net', 'login.rockwellautomation.com'],
  // 大陆三网的代表子网（广东电信 / 联通 / 移动的 DNS 所在段），用作 DoH 的 edns_client_subnet。
  ecsSubnets: { ct: '202.96.134.0/24', cu: '210.21.196.0/24', cm: '211.136.192.0/24' },
  // 依次尝试的 DoH（JSON API，必须支持 edns_client_subnet）。2026-12-13 起香港生产机连 AliDNS DoH 一律 TLS 重置
  // （dns.alidns.com 与 223.5.5.5 都是），三网解析全部「未知」、体检永远 0 个健康；Google DoH 在香港可用且会把 ECS
  // 转给权威（实测 cf.0sm.com 对电信 / 联通 / 移动子网各回不同答案），作为第二个解析器。只有网络 / HTTP / 非 0/3
  // 的 Status 才换下一个；明确的 NXDOMAIN 是答案，不再问别家。
  // 第三个是 DNSPod 公共 DNS 的普通 UDP 查询（自己拼 EDNS Client Subnet）：2026-12-13 实测香港可达，三网子网的答案与 Google DoH
  // 一致；阿里的 UDP 223.5.5.5 / 223.6.6.6 虽然也收 ECS，但不同子网会拿到彼此缓存的答案，不用。
  dohUrls: ['https://dns.alidns.com/resolve', 'https://dns.google/resolve', 'udp://119.29.29.29'],
  ipsPerIsp: 2,
  probeTimeoutMs: 12000,
  failThreshold: 3,
  // 和 systemd 单元里的 CNAME_OPT_STATE_FILE 一致：手动跑和定时器跑看的是同一份状态
  stateFile: '/var/lib/8bitgo-cname-optimizer/state.json',
  // 大陆玩家的真实回报（server/src/route-report.js，只允许本机读）。留空则只看源站体检。
  reportUrl: 'http://127.0.0.1:8788/api/internal/route-health',
  // 至少这么多不同访客有数据才下结论；全失败访客占比 ≥ badShare 判坏，有成功访客占比 ≥ goodShare 判好。
  reportMinVisitors: 5,
  reportBadShare: 0.6,
  reportGoodShare: 0.8,
  reportQualityMinVisitors: 5,
  reportQualityTtlMs: 6 * 60 * 60 * 1000,
  // 换线后这段时间内的回报不算新目标的：DNS TTL 300 秒 + 运营商缓存，玩家还在连旧目标。
  reportGraceMs: 10 * 60 * 1000,
  // 因玩家回报换掉的目标，这么久内不再选回来（源站体检看它多半还是「健康」）。
  userBadTtlMs: 6 * 60 * 60 * 1000,
  // 同时体检几个候选域名（每个域名内部最多 3 运营商 × 2 IP 并行）
  probeConcurrency: 4,
  // 除了要换的域名数，再多找几个健康候选，留给 pickReplacement 挑快的 / 不重复的
  spareCandidates: 2,
  // 找过一次一个健康候选都没有，这么久之内不再全量体检（期间当前目标照常每轮体检）
  noCandidateBackoffMs: 30 * 60 * 1000,
  // 每轮提前体检少量备用线路；故障时先复核最近通过的候选，避免临时扫描整份清单。
  candidateWarmTtlMs: 15 * 60 * 1000,
  candidateWarmPoolSize: 3,
  candidateWarmBatchSize: 1,
  // 避免候选源过长且大面积超时时顶满 systemd 的 5 分钟任务时限；轮换预热会继续覆盖后续候选。
  maxDueCandidatesPerHost: 8,
  // 按运营商分线（只对支持线路的 DNS 服务商生效）：各运营商线路各自体检、各自换线，默认线路兜底境外和其它运营商。
  ispLineNames: { ct: '电信', cu: '联通', cm: '移动' },
  ispLines: true,
  // 默认线路的固定目标（Cloudflare for SaaS 的 CNAME 目标）；权威 DNS 还在 Cloudflare 时不适用。
  defaultTarget: 'cname.8bitgo.top',
  // custom hostname 所在的 SaaS 区域 8bitgo.top；配了只读令牌才查状态。
  saasZoneId: '513afef951fc4989dfcff6f741d96fc9',
  // 当前目标健康但大陆实测吞吐被另一个有足够样本的候选甩开这么多倍，连续这么多轮才换；换过后冷却一段时间。
  qualitySwitchRatio: 1.5,
  qualitySwitchRounds: 3,
  qualitySwitchCooldownMs: 6 * 60 * 60 * 1000,
  // 两个托管域名同一线路共用一个目标时，有健康备选就把后一个换开（一个坏了不会两个一起坏）。
  diversifyCooldownMs: 60 * 60 * 1000,
}

export const DEFAULT_LINE = '默认'
/** 外部候选列表只需几十 KB；不可先完整读入再截断，避免坏源响应耗尽定时任务内存。 */
export const MAX_CANDIDATE_LIST_BYTES = 256 * 1024

// https://www.cloudflare.com/ips-v4 （2026-11-16）
export const CLOUDFLARE_V4 = [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18',
  '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17',
  '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
]

const ipToInt = (ip) => ip.split('.').reduce((n, p) => (n << 8) + Number(p), 0) >>> 0

export function isIPv4(s) {
  const parts = String(s).split('.')
  return parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)
}

export function inCloudflare(ip, ranges = CLOUDFLARE_V4) {
  if (!isIPv4(ip)) return false
  const n = ipToInt(ip)
  return ranges.some((cidr) => {
    const [base, bits] = cidr.split('/')
    const mask = Number(bits) === 0 ? 0 : (~0 << (32 - Number(bits))) >>> 0
    return (n & mask) === (ipToInt(base) & mask)
  })
}

export function isValidHostname(s) {
  const h = String(s).trim().replace(/\.$/, '')
  return h.length > 0 && h.length <= 253 && /^(?=.*[a-z])[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(h) &&
    h.split('.').every((l) => l.length > 0 && l.length <= 63 && !l.startsWith('-') && !l.endsWith('-'))
}

/** 更新 DNS 前确认记录仍是本轮读到的那个 DNS-only CNAME。 */
export function dnsRecordMatches(record, { id, host, target }) {
  const normalize = (value) => String(value || '').toLowerCase().replace(/\.$/, '')
  return Boolean(record && record.id === id && record.type === 'CNAME' &&
    normalize(record.name) === normalize(host) && record.proxied === false &&
    normalize(record.content) === normalize(target))
}

// 候选 = 列表 + 保底 + 额外 + 当前目标，去重（不区分大小写）、去掉屏蔽项和自己区域里的域名。
export function buildCandidates({ listText = '', seeds = [], extra = [], current = [], blocklist = [], ownZone = '8bitgo.com' }) {
  const blocked = new Set(blocklist.map((s) => s.toLowerCase()))
  const out = []
  const seen = new Set()
  const fromList = listText.split(/\r?\n/).map((l) => l.replace(/#.*/, '').trim())
  for (const raw of [...current, ...fromList, ...seeds, ...extra]) {
    const h = String(raw).trim().replace(/\.$/, '').toLowerCase()
    if (!h || seen.has(h) || blocked.has(h) || !isValidHostname(h)) continue
    if (h === ownZone || h.endsWith(`.${ownZone}`)) continue
    seen.add(h)
    out.push(h)
  }
  return out
}

/** 有界读取外部文本。超限时整份拒绝，避免把截断的域名误当完整候选；同时立即取消上游正文。 */
export async function readLimitedText(response, maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new RangeError('文本读取上限无效')
  const declared = Number(response.headers?.get?.('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {})
    throw new RangeError(`文本响应超过 ${maxBytes} 字节上限`)
  }
  if (!response.body) throw new Error('文本响应没有可读正文')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  let text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      if (bytes + value.byteLength > maxBytes) throw new RangeError(`文本响应超过 ${maxBytes} 字节上限`)
      bytes += value.byteLength
      text += decoder.decode(value, { stream: true })
    }
    return text + decoder.decode()
  } catch (error) {
    await reader.cancel(error).catch(() => {})
    throw error
  } finally {
    try { reader.releaseLock() } catch { /* 已释放时无需处理 */ }
  }
}

// 体检结果 → 是否健康：所有配置运营商都必须完成 ECS 解析，每个至少有一个 IP 可用。
export function judgeCandidate(result, expectedIsps = Object.keys(result.isps || {})) {
  const isps = expectedIsps.map((isp) => [isp, result.isps?.[isp] || { probes: [], nonCloudflare: [], resolutionStatus: 'error' }])
  if (isps.length === 0) return { healthy: false, hardFailure: true, reason: '没有配置运营商 DNS 探测' }
  const all = isps.flatMap(([, r]) => r.probes || [])
  const nonCf = isps.flatMap(([, r]) => r.nonCloudflare || [])
  if (nonCf.length) return { healthy: false, hardFailure: true, reason: `解析到非 Cloudflare IP：${nonCf.slice(0, 3).join(', ')}` }
  const emptyIsp = isps.find(([, r]) => r.resolutionStatus === 'empty')
  if (emptyIsp) return { healthy: false, hardFailure: true, reason: `${emptyIsp[0]} 没有 IPv4 答案` }
  const unknownIsps = isps.filter(([, r]) => r.resolutionStatus === 'error')
  if (unknownIsps.length) {
    return { healthy: false, indeterminate: true, reason: `运营商 DNS 探测不完整：${unknownIsps.map(([isp]) => isp).join(', ')}` }
  }
  if (all.length === 0) return { healthy: false, hardFailure: true, reason: '解析不到 IPv4' }
  const deadIsp = isps.find(([, r]) => (r.probes || []).length > 0 && !(r.probes || []).some((p) => p.ok))
  if (deadIsp) return { healthy: false, reason: `${deadIsp[0]} 线路的 IP 全部不通` }
  const ok = all.filter((p) => p.ok)
  if (ok.length * 2 < all.length) return { healthy: false, reason: `只有 ${ok.length}/${all.length} 个 IP 能用` }
  const times = ok.map((p) => p.ms).sort((a, b) => a - b)
  return { healthy: true, hardFailure: false, reason: `${ok.length}/${all.length} 个 IP 正常`, medianMs: times[Math.floor(times.length / 2)] }
}

// 换线选谁：健康的、不是要换掉的那个；优先没被别的托管域名占用的；再按源站测到的中位耗时（仅作平局裁决）。
export function freshRouteQuality(routeQuality, name, nowMs, qualityTtlMs, minQualityVisitors) {
  const quality = routeQuality?.[String(name).toLowerCase()]
  const at = Date.parse(quality?.observedAt || '')
  if (Number(quality?.visitors) < minQualityVisitors || !Number.isFinite(quality?.medianBytesPerMs) || quality.medianBytesPerMs <= 0 ||
    !Number.isFinite(at) || nowMs - at < 0 || nowMs - at >= qualityTtlMs) return undefined
  return quality
}

export function pickReplacement(judged, { exclude = [], inUseElsewhere = [], routeQuality = {}, nowMs = Date.now(), qualityTtlMs = 6 * 60 * 60 * 1000, minQualityVisitors = 5 } = {}) {
  const ex = new Set(exclude.map((s) => s.toLowerCase()))
  const busy = new Set(inUseElsewhere.map((s) => s.toLowerCase()))
  const pool = judged.filter((c) => c.verdict.healthy && !ex.has(c.name))
  pool.sort((a, b) => {
    const spare = busy.has(a.name) - busy.has(b.name)
    if (spare) return spare
    const ar = freshRouteQuality(routeQuality, a.name, nowMs, qualityTtlMs, minQualityVisitors)?.medianBytesPerMs
    const br = freshRouteQuality(routeQuality, b.name, nowMs, qualityTtlMs, minQualityVisitors)?.medianBytesPerMs
    if (ar && br && Math.abs(ar - br) / Math.max(ar, br) >= 0.15) return br - ar
    return a.verdict.medianMs - b.verdict.medianMs
  })
  return pool[0] || null
}

/** 跨轮候选池只保留近期验证成功的少量域名；真正切换前仍会重新体检。 */
export function freshWarmCandidates(entries, nowMs, ttlMs, limit) {
  if (!Array.isArray(entries)) return []
  const seen = new Set()
  return entries.filter((entry) => {
    const name = String(entry?.name || '').toLowerCase()
    const checkedAt = Number(entry?.checkedAt)
    if (!isValidHostname(name) || seen.has(name) || !Number.isFinite(checkedAt) ||
      checkedAt > nowMs || nowMs - checkedAt >= ttlMs) return false
    seen.add(name)
    return true
  }).sort((a, b) => Number(b.checkedAt) - Number(a.checkedAt))
    .slice(0, Math.max(0, limit))
}

/** 按清单游标轮换预热；先找未缓存项，清单耗尽后再刷新最旧项。 */
export function selectWarmBatch(names, cursor, excluded = [], cached = [], count = 1) {
  if (!names.length || count <= 0) return { names: [], cursor }
  const deny = new Set(excluded.map((name) => String(name).toLowerCase()))
  const cachedNames = new Set(cached.map((entry) => String(entry?.name || '').toLowerCase()))
  const start = (names.indexOf(cursor) + 1) % names.length
  const ordered = Array.from({ length: names.length }, (_, i) => names[(start + i) % names.length])
  const selected = []
  for (const preferNew of [true, false]) {
    for (const name of ordered) {
      if (selected.length >= count) break
      if (deny.has(name) || selected.includes(name) || cachedNames.has(name) !== !preferNew) continue
      selected.push(name)
    }
  }
  return { names: selected, cursor: selected.at(-1) || cursor }
}

/** 更新近期验证池；未知结果不抹掉旧证据，明确失败则移除。 */
export function updateWarmCandidates(entries, judged, nowMs, ttlMs, limit) {
  const pool = new Map(freshWarmCandidates(entries, nowMs, ttlMs, limit).map((entry) => [entry.name, entry]))
  for (const candidate of judged) {
    if (candidate.verdict.healthy) {
      pool.set(candidate.name, { name: candidate.name, checkedAt: nowMs, medianMs: candidate.verdict.medianMs })
    } else if (!candidate.verdict.indeterminate) {
      pool.delete(candidate.name)
    }
  }
  return [...pool.values()].sort((a, b) => Number(b.checkedAt) - Number(a.checkedAt)).slice(0, limit)
}

export function canClearNoCandidateBackoff(searchBlocked, warmedHealthy) {
  return !searchBlocked || warmedHealthy
}

export function canSwitchWithCandidate(searchBlocked, judged) {
  return !searchBlocked || judged.some((candidate) => candidate.verdict.healthy)
}

// 大陆玩家的真实回报 → good / bad / unknown。一人一票：只有失败、没有一次成功的访客才算「对他不通」。
export function judgeUserReports(stats, { minVisitors = 5, badShare = 0.6, goodShare = 0.8 } = {}) {
  const visitors = Number(stats?.visitors) || 0
  if (visitors < minVisitors) return { verdict: 'unknown', reason: `大陆回报 ${visitors} 人，不足 ${minVisitors} 人` }
  const failOnly = Number(stats.failOnlyVisitors) || 0
  const ok = Number(stats.okVisitors) || 0
  const desc = `大陆回报 ${visitors} 人：${ok} 人连上、${failOnly} 人全失败`
  const rateVisitors = Number(stats.rateVisitors) || 0
  const rate = Number(stats.medianBytesPerMs)
  const quality = rateVisitors >= minVisitors && Number.isFinite(rate) && rate > 0
    ? { medianBytesPerMs: rate, visitors: rateVisitors }
    : undefined
  if (failOnly >= visitors * badShare) return { verdict: 'bad', reason: desc, quality }
  if (ok >= visitors * goodShare) return { verdict: 'good', reason: desc, quality }
  return { verdict: 'unknown', reason: desc, quality }
}

// 源站体检 + 玩家回报 → 这一轮算不算健康。
// - 玩家说坏：不健康（这正是源站看不到的「香港通、大陆不通」）。
// - 源站说坏、玩家说好：解析到非 CF IP 这种硬伤照判不健康；其余（香港到这批 IP 的连通问题）听玩家的。
export function combineVerdicts(probeVerdict, user) {
  if (user?.verdict === 'bad') return { healthy: false, reason: `${user.reason}（源站体检：${probeVerdict.reason}）`, byUsers: true }
  if (!probeVerdict.healthy && user?.verdict === 'good' && !probeVerdict.hardFailure) {
    return { healthy: true, reason: `${user.reason}，忽略源站体检（${probeVerdict.reason}）`, byUsers: true }
  }
  return { healthy: probeVerdict.healthy, indeterminate: Boolean(probeVerdict.indeterminate), reason: probeVerdict.reason, byUsers: false }
}

// 回报从什么时候算起：目标换过（或第一次看到）就从那之后 + 宽限期，免得把旧目标的失败算到新目标头上。
export function reportSince(hostState, currentTarget, nowMs, graceMs) {
  const switchedAt = hostState?.target === currentTarget ? Date.parse(hostState?.switchedAt || '') : NaN
  return Number.isFinite(switchedAt) ? switchedAt + graceMs : nowMs + graceMs
}

// 按顺序体检候选，限并发，凑够 want 个健康的就不再开新的。以前一次把全部候选（几十个域名 × 3 运营商 × 2 IP，
// 每个 64KB）同时打出去：几百个并发 TLS 连接、二十多 MB 流量，香港小机器上整轮能占满几十秒。
export async function findHealthy(names, examine, { concurrency = 4, want = 3, stopOnIndeterminate = Infinity } = {}) {
  const judged = []
  let healthy = 0
  let indeterminate = 0
  let stopped = false
  let next = 0
  const worker = async () => {
    while (!stopped && next < names.length && healthy < want) {
      const c = await examine(names[next++])
      judged.push(c)
      if (c.verdict.healthy) healthy++
      if (c.verdict.indeterminate && ++indeterminate >= stopOnIndeterminate) stopped = true
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, names.length)) }, worker))
  return judged
}

// 同一个 CNAME 目标下只要有一个域名被玩家判坏，整个目标都算坏；否则各用各的结论。
export function targetUserVerdicts(entries) {
  const badByTarget = new Map()
  for (const e of entries) if (e.user?.verdict === 'bad' && !badByTarget.has(e.target)) badByTarget.set(e.target, e)
  const out = {}
  for (const e of entries) {
    const bad = badByTarget.get(e.target)
    out[e.host] = bad && bad.host !== e.host ? { verdict: 'bad', reason: `同一目标的 ${bad.host}：${bad.user.reason}` } : e.user
  }
  return out
}

// 失败计数：健康清零；不健康 +1；到阈值才该换。
export function nextFailureCount(prev, healthy, indeterminate = false) {
  return healthy ? 0 : indeterminate ? (Number(prev) || 0) : (Number(prev) || 0) + 1
}

// 人工改过 CNAME 时，旧目标的失败次数不能直接套到新目标上。
export function nextTargetFailureCount(hostState, target, healthy, indeterminate = false) {
  const prev = hostState?.target === target ? hostState.failures : 0
  return nextFailureCount(prev, healthy, indeterminate)
}

/** 托管槽位：每个域名一个默认线路槽；DNS 服务商支持线路时再加电信 / 联通 / 移动各一个，只看对应运营商的体检。 */
export function buildSlots(cfg, supportsLines) {
  const allIsps = Object.keys(cfg.ecsSubnets)
  const slots = []
  for (const host of cfg.hosts) {
    slots.push({ key: host, host, line: DEFAULT_LINE, isps: allIsps, label: host })
    if (!supportsLines || !cfg.ispLines) continue
    for (const isp of allIsps) {
      const line = cfg.ispLineNames?.[isp]
      if (line) slots.push({ key: `${host}#${isp}`, host, line, isps: [isp], label: `${host}（${line}）` })
    }
  }
  return slots
}

/** 默认线路固定指向 SaaS 区域：只体检和告警，任何理由（故障 / 更慢 / 分散）都不换。 */
export function isPinnedSlot(cfg, slot) {
  return Boolean(cfg.defaultTarget) && slot.line === DEFAULT_LINE
}

/**
 * 这个域名本身坏了，不是优选目标坏了：至少 4 个不同 IP 全部连得上、却回同一个 HTTP 错误码（基线 assets 走同一个
 * Worker 且已通过）。典型是 custom hostname 被摘除后的 409 / 1001。换目标没用，所以不扫候选、直接报主机名故障。
 * 有一个 IP 成功，或夹着超时 / 重置，都不下这个结论。
 */
export function hostnameFailure(candidates) {
  const byIp = new Map()
  for (const c of candidates) for (const r of Object.values(c?.isps || {})) for (const p of r.probes || []) byIp.set(p.ip, p)
  const probes = [...byIp.values()]
  if (probes.length < 4 || probes.some((p) => p.ok)) return null
  const codes = new Set(probes.map((p) => /^HTTP (\d{3})$/.exec(p.why || '')?.[1]))
  return codes.size === 1 && !codes.has(undefined) ? { status: Number([...codes][0]), ips: probes.length } : null
}

/**
 * 查 custom hostname 状态。moved 之后还有 7 天才删除，只靠探针发现不了这段预警期。
 * 返回 null = 没配令牌；每个域名 { status, errors }，查询失败是 { error }。
 */
export async function readSaasHostnames(cfg, fetchImpl = fetch) {
  if (!cfg.defaultTarget || !cfg.saasToken) return null
  const out = {}
  await Promise.all(cfg.hosts.map(async (host) => {
    try {
      const res = await fetchImpl(`https://api.cloudflare.com/client/v4/zones/${cfg.saasZoneId}/custom_hostnames?hostname=${encodeURIComponent(host)}`, {
        headers: { authorization: `Bearer ${cfg.saasToken}` }, signal: AbortSignal.timeout(15000),
      })
      const j = await res.json().catch(() => ({}))
      if (!res.ok || !j.success) throw new Error(`HTTP ${res.status} ${JSON.stringify(j.errors || [])}`.slice(0, 300))
      const found = (j.result || []).find((h) => h.hostname === host)
      out[host] = { status: found?.status || 'missing', errors: found?.verification_errors || [] }
    } catch (e) { out[host] = { error: e.message } }
  }))
  return out
}

const SAAS_FIX = '处理：确认默认线路 CNAME 指向 SaaS 目标，再在 8bitgo.top 的自定义主机名里刷新（见 deploy/cname-optimizer/README.md）。'

/** 主机名状态 → 告警。查询失败也要报，否则令牌过期后又回到没人知道的状态。 */
export function saasIssues(statuses) {
  return Object.entries(statuses || {}).flatMap(([host, s]) => {
    if (s.error) return [{ key: `saas-check:${host}`, title: `${host} 的主机名状态查不到`, text: s.error }]
    if (s.status.startsWith('active')) return []
    return [{ key: `saas:${host}`, title: `${host} 的 Cloudflare 主机名状态是 ${s.status}`, text: `moved 满 7 天会被删除，之后所有 IP 都回 409 / 1001。\n${[...s.errors, SAAS_FIX].join('\n')}` }]
  })
}

/**
 * 这一轮没报、但也没有证据说明已经好了的告警：不能发「已恢复」。
 * 2026-12 末全量扫描冷却的那几轮不报「没有候选」，于是每 2 小时误发一次「已恢复」。
 */
export function unresolvedAlert(key, { combined, slots, statuses }) {
  const i = key.indexOf(':')
  const kind = key.slice(0, i)
  const name = key.slice(i + 1)
  if (kind === 'stuck' || kind === 'default') return combined[name]?.healthy !== true
  if (kind === 'hostname') return !slots.some((s) => s.host === name && combined[s.key]?.healthy === true)
  if (kind === 'saas') return !(statuses?.[name]?.status || '').startsWith('active')
  return false
}

/**
 * 槽位该看哪份玩家回报：服务端按访客 IP 的 ASN 把回报拆成电信 / 联通 / 移动（route-report.js 的 byIsp）。
 * 运营商槽位优先用自己运营商的数据，够 minVisitors 个访客才用；不够就退回全部大陆回报（以前的口径），
 * 免得流量小的运营商永远凑不够票。默认线路一直看全部。
 */
export function slotReportStats(hostStats, slot, minVisitors) {
  if (slot.line === DEFAULT_LINE || slot.isps.length !== 1) return { stats: hostStats, scope: 'all' }
  const own = hostStats?.byIsp?.[slot.isps[0]]
  if (Number(own?.visitors) >= minVisitors) return { stats: own, scope: 'isp' }
  return { stats: hostStats, scope: 'all' }
}

/** 同一份三网体检结果，按槽位只看它负责的运营商重新判。 */
export function withSlotVerdict(candidate, slot) {
  return { ...candidate, verdict: judgeCandidate(candidate, slot.isps) }
}

/** 有足够大陆实测样本、吞吐至少是当前目标 ratio 倍的候选里最快的那个；当前目标没有实测数据就不比。 */
export function fasterCandidate(target, routeQuality, { exclude = [], ratio = 1.5 } = {}) {
  const cur = routeQuality?.[target]?.medianBytesPerMs
  if (!(cur > 0)) return null
  const deny = new Set([target, ...exclude])
  let best = null
  for (const [name, q] of Object.entries(routeQuality || {})) {
    if (deny.has(name) || !(q?.medianBytesPerMs >= cur * ratio)) continue
    if (!best || q.medianBytesPerMs > routeQuality[best].medianBytesPerMs) best = name
  }
  return best
}

/** 同一线路上另一个（排在前面的）托管域名用的是同一个目标：本槽位该换开。只动排在后面的那个，免得两个一起换。 */
export function shouldDiversify(slot, slots, records, hosts) {
  const mine = records[slot.key]?.target
  return slots.some((o) => o.line === slot.line && o.host !== slot.host && records[o.key]?.target === mine &&
    hosts.indexOf(o.host) < hosts.indexOf(slot.host))
}

// ---------- 以下是有副作用的部分 ----------

export function loadConfig(env = process.env) {
  const list = (v, d) => (v === undefined ? d : v.split(/[\s,]+/).map((x) => x.trim().toLowerCase().replace(/\.$/, '')).filter(Boolean))
  const number = (key, raw, fallback) => {
    if (raw === undefined || String(raw).trim() === '') return fallback
    const value = Number(raw)
    if (!Number.isFinite(value)) throw new Error(`${key} 必须是数字`)
    return value
  }
  const cfg = {
    ...DEFAULTS,
    hosts: list(env.CNAME_OPT_HOSTS, DEFAULTS.hosts),
    probePath: env.CNAME_OPT_PROBE_PATH || DEFAULTS.probePath,
    probeBytes: number('CNAME_OPT_PROBE_BYTES', env.CNAME_OPT_PROBE_BYTES, DEFAULTS.probeBytes),
    baselineHost: env.CNAME_OPT_BASELINE_HOST || DEFAULTS.baselineHost,
    candidateListUrl: env.CNAME_OPT_LIST_URL ?? DEFAULTS.candidateListUrl,
    extraCandidates: list(env.CNAME_OPT_EXTRA, []),
    blocklist: [...DEFAULTS.blocklist, ...list(env.CNAME_OPT_BLOCKLIST, [])],
    failThreshold: number('CNAME_OPT_FAIL_THRESHOLD', env.CNAME_OPT_FAIL_THRESHOLD, DEFAULTS.failThreshold),
    reportUrl: env.CNAME_OPT_REPORT_URL ?? DEFAULTS.reportUrl,
    reportMinVisitors: number('CNAME_OPT_REPORT_MIN_VISITORS', env.CNAME_OPT_REPORT_MIN_VISITORS, DEFAULTS.reportMinVisitors),
    probeConcurrency: number('CNAME_OPT_PROBE_CONCURRENCY', env.CNAME_OPT_PROBE_CONCURRENCY, DEFAULTS.probeConcurrency),
    probeTimeoutMs: number('CNAME_OPT_PROBE_TIMEOUT_MS', env.CNAME_OPT_PROBE_TIMEOUT_MS, DEFAULTS.probeTimeoutMs),
    stateFile: env.CNAME_OPT_STATE_FILE || DEFAULTS.stateFile,
    dohUrls: env.CNAME_OPT_DOH_URLS === undefined ? DEFAULTS.dohUrls
      : env.CNAME_OPT_DOH_URLS.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean),
    zoneId: env.CF_ZONE_ID || '',
    token: env.CF_DNS_API_TOKEN || '',
    dnspodToken: String(env.DNSPOD_TOKEN || '').trim(),
    tcSecretId: String(env.TENCENTCLOUD_SECRET_ID || '').trim(),
    tcSecretKey: String(env.TENCENTCLOUD_SECRET_KEY || '').trim(),
    ispLines: !/^(0|false|no|off)$/i.test(String(env.CNAME_OPT_ISP_LINES ?? '1').trim()),
    qualitySwitchRatio: number('CNAME_OPT_QUALITY_RATIO', env.CNAME_OPT_QUALITY_RATIO, DEFAULTS.qualitySwitchRatio),
    saasZoneId: String(env.CNAME_OPT_SAAS_ZONE_ID || DEFAULTS.saasZoneId).trim().toLowerCase(),
    saasToken: String(env.CNAME_OPT_SAAS_TOKEN || '').trim(),
    dnspodDomain: String(env.CNAME_OPT_DNSPOD_DOMAIN || '8bitgo.com').trim().toLowerCase().replace(/\.$/, ''),
  }
  // 权威 DNS 2026-12-12 从 Cloudflare 迁到 DNSPod：配了 DNSPOD_TOKEN 默认写 DNSPod，否则沿用 Cloudflare。
  // 腾讯云子账号密钥优先（可只授权这个域名），其次 DNSPod Token（整个账号的权限），都没有才是 Cloudflare。
  cfg.dnsProvider = String(env.CNAME_OPT_DNS_PROVIDER || (cfg.tcSecretId && cfg.tcSecretKey ? 'tencentcloud' : cfg.dnspodToken ? 'dnspod' : 'cloudflare')).trim().toLowerCase()
  const positiveInt = (key, value, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) => {
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${key} 必须是 ${min}–${max} 的整数`)
  }
  if (!cfg.hosts.length || new Set(cfg.hosts).size !== cfg.hosts.length || cfg.hosts.some((h) => !isValidHostname(h))) {
    throw new Error('CNAME_OPT_HOSTS 必须是非空、无重复的有效域名列表')
  }
  if (!isValidHostname(cfg.baselineHost)) throw new Error('CNAME_OPT_BASELINE_HOST 不是有效域名')
  if (!cfg.probePath.startsWith('/') || cfg.probePath.startsWith('//')) throw new Error('CNAME_OPT_PROBE_PATH 必须是站内绝对路径')
  positiveInt('CNAME_OPT_PROBE_BYTES', cfg.probeBytes, { min: 1024, max: 1024 * 1024 })
  positiveInt('CNAME_OPT_FAIL_THRESHOLD', cfg.failThreshold, { max: 100 })
  positiveInt('CNAME_OPT_REPORT_MIN_VISITORS', cfg.reportMinVisitors, { max: 1_000_000 })
  positiveInt('CNAME_OPT_PROBE_CONCURRENCY', cfg.probeConcurrency, { max: 16 })
  positiveInt('CNAME_OPT_PROBE_TIMEOUT_MS', cfg.probeTimeoutMs, { min: 100, max: 120_000 })
  if (!Object.keys(cfg.ecsSubnets).length || Object.keys(cfg.ecsSubnets).some((isp) => !cfg.ecsSubnets[isp])) throw new Error('必须配置至少一个运营商 ECS 子网')
  if (cfg.candidateListUrl && new URL(cfg.candidateListUrl).protocol !== 'https:') throw new Error('CNAME_OPT_LIST_URL 必须使用 HTTPS')
  if (!cfg.dohUrls.length || cfg.dohUrls.some((u) => !(/^udp:\/\/\d{1,3}(\.\d{1,3}){3}$/.test(u) && isIPv4(u.slice(6))) &&
    (() => { try { return new URL(u).protocol !== 'https:' } catch { return true } })())) {
    throw new Error('CNAME_OPT_DOH_URLS 必须是非空的 HTTPS（DoH JSON）或 udp://IPv4 地址列表')
  }
  if (!['cloudflare', 'dnspod', 'tencentcloud'].includes(cfg.dnsProvider)) throw new Error('CNAME_OPT_DNS_PROVIDER 只能是 cloudflare、dnspod 或 tencentcloud')
  if (!(cfg.qualitySwitchRatio >= 1.1 && cfg.qualitySwitchRatio <= 100)) throw new Error('CNAME_OPT_QUALITY_RATIO 必须在 1.1–100 之间')
  // 固定默认线路只在分线 DNS（NS 已迁出 Cloudflare）时需要；显式设空可关掉
  const pinned = String(env.CNAME_OPT_DEFAULT_TARGET ?? DEFAULTS.defaultTarget).trim().toLowerCase().replace(/\.$/, '')
  cfg.defaultTarget = cfg.dnsProvider === 'cloudflare' ? '' : pinned
  if (cfg.defaultTarget && !isValidHostname(cfg.defaultTarget)) throw new Error('CNAME_OPT_DEFAULT_TARGET 不是有效域名')
  if (!/^[0-9a-f]{32}$/.test(cfg.saasZoneId)) throw new Error('CNAME_OPT_SAAS_ZONE_ID 格式不对')
  if (cfg.dnsProvider !== 'cloudflare') {
    if (cfg.dnspodToken && !/^\d+,[0-9a-f]{32}$/i.test(cfg.dnspodToken)) throw new Error('DNSPOD_TOKEN 格式应为「ID,Token」')
    if (!isValidHostname(cfg.dnspodDomain)) throw new Error('CNAME_OPT_DNSPOD_DOMAIN 不是有效域名')
    const outside = cfg.hosts.find((h) => h !== cfg.dnspodDomain && !h.endsWith(`.${cfg.dnspodDomain}`))
    if (outside) throw new Error(`${outside} 不在 DNSPod 域名 ${cfg.dnspodDomain} 下`)
  }
  return cfg
}

const log = (...a) => console.log(new Date().toISOString(), ...a)

function getJson(url, { timeoutMs = 8000, headers = {} } = {}) {
  return fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) }).then(async (r) => {
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    return r.json()
  })
}

/** 拼一个带 EDNS Client Subnet 的 A 记录查询（RFC 1035 + RFC 7871）。只支持 IPv4 子网。 */
export function buildEcsQuery(name, subnet, id = crypto.randomInt(0, 0x10000)) {
  const [addr, prefixRaw] = String(subnet).split('/')
  const prefix = Math.min(32, Math.max(0, Number(prefixRaw ?? 24) | 0))
  const octets = addr.split('.').map((x) => Number(x) & 255)
  const addrBytes = octets.slice(0, Math.ceil(prefix / 8))
  const labels = String(name).replace(/\.$/, '').split('.').map((l) => Buffer.concat([Buffer.from([l.length]), Buffer.from(l, 'ascii')]))
  const header = Buffer.alloc(12)
  header.writeUInt16BE(id, 0)
  header.writeUInt16BE(0x0100, 2) // RD
  header.writeUInt16BE(1, 4) // QDCOUNT
  header.writeUInt16BE(1, 10) // ARCOUNT（OPT）
  const question = Buffer.concat([...labels, Buffer.from([0, 0, 1, 0, 1])]) // QTYPE A, QCLASS IN
  const ecs = Buffer.concat([Buffer.from([0, 1, prefix, 0]), Buffer.from(addrBytes)]) // FAMILY=1, SOURCE, SCOPE=0
  const option = Buffer.alloc(4)
  option.writeUInt16BE(8, 0) // OPTION-CODE ECS
  option.writeUInt16BE(ecs.length, 2)
  const opt = Buffer.alloc(11)
  opt.writeUInt8(0, 0) // root
  opt.writeUInt16BE(41, 1) // TYPE OPT
  opt.writeUInt16BE(1232, 3) // UDP payload size
  opt.writeUInt32BE(0, 5) // extended RCODE / flags
  opt.writeUInt16BE(option.length + ecs.length, 9)
  return Buffer.concat([header, question, opt, option, ecs])
}

/** 解析应答：返回 { rcode, ips }。处理名字压缩指针；只取 A 记录。 */
export function parseDnsAnswer(buf, expectId) {
  if (buf.length < 12) throw new Error('DNS 应答过短')
  if (expectId !== undefined && buf.readUInt16BE(0) !== expectId) throw new Error('DNS 应答 ID 不匹配')
  const flags = buf.readUInt16BE(2)
  if (!(flags & 0x8000)) throw new Error('不是 DNS 应答')
  if (flags & 0x0200) throw new Error('DNS 应答被截断')
  const rcode = flags & 0x000f
  const qd = buf.readUInt16BE(4)
  const an = buf.readUInt16BE(6)
  let off = 12
  const skipName = () => {
    for (let guard = 0; guard < 128; guard++) {
      if (off >= buf.length) throw new Error('DNS 名字越界')
      const len = buf[off]
      if (len === 0) { off += 1; return }
      if ((len & 0xc0) === 0xc0) { off += 2; return }
      off += 1 + len
    }
    throw new Error('DNS 名字过长')
  }
  for (let i = 0; i < qd; i++) { skipName(); off += 4 }
  const ips = []
  for (let i = 0; i < an; i++) {
    skipName()
    if (off + 10 > buf.length) throw new Error('DNS 记录越界')
    const type = buf.readUInt16BE(off)
    const rdlen = buf.readUInt16BE(off + 8)
    off += 10
    if (off + rdlen > buf.length) throw new Error('DNS 记录越界')
    if (type === 1 && rdlen === 4) ips.push(`${buf[off]}.${buf[off + 1]}.${buf[off + 2]}.${buf[off + 3]}`)
    off += rdlen
  }
  return { rcode, ips }
}

function udpEcsQuery(server, name, subnet, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const query = buildEcsQuery(name, subnet)
    const id = query.readUInt16BE(0)
    const sock = dgram.createSocket('udp4')
    const done = (fn, v) => { clearTimeout(timer); try { sock.close() } catch { /* 已关 */ } fn(v) }
    const timer = setTimeout(() => done(reject, new Error('UDP DNS 超时')), timeoutMs)
    sock.on('error', (e) => done(reject, e))
    sock.on('message', (msg, rinfo) => {
      if (rinfo.address !== server || rinfo.port !== 53) return
      try { done(resolve, parseDnsAnswer(msg, id)) } catch (e) { done(reject, e) }
    })
    sock.send(query, 53, server, (e) => { if (e) done(reject, e) })
  })
}

/** 本轮 DoH 用量：主解析器失败几次、是否靠备用解析器拿到了答案（用于告警「少了一层保险」）。 */
export const dohStats = { primaryFailures: 0, fallbackUsed: false, lastError: '' }

/** 按 cfg.dohUrls 顺序问，第一个给出明确答案（NOERROR / NXDOMAIN）的为准；全都失败才算这个运营商「未知」。 */
export async function resolveViaDoh(cfg, name, subnet, fetchJson = getJson, stats = dohStats, udpQuery = udpEcsQuery) {
  const errors = []
  for (const [index, base] of cfg.dohUrls.entries()) {
    if (index > 0 && errors.length) stats.fallbackUsed = true
    if (base.startsWith('udp://')) {
      const server = base.slice(6)
      try {
        const { rcode, ips } = await udpQuery(server, name, subnet)
        if (rcode === 3) return []
        if (rcode !== 0) throw new Error(`DNS RCODE ${rcode}`)
        return ips.filter(isIPv4)
      } catch (error) {
        if (index === 0) stats.primaryFailures++
        stats.lastError = `${server}: ${error.message}`
        errors.push(stats.lastError)
        continue
      }
    }
    const u = `${base}?name=${encodeURIComponent(name)}&type=1&edns_client_subnet=${encodeURIComponent(subnet)}`
    try {
      const j = await fetchJson(u, { headers: { accept: 'application/dns-json' } })
      if (j.Status === 3) return []
      if (j.Status !== 0) throw new Error(`DoH Status ${j.Status}`)
      return (j.Answer || []).filter((a) => a.type === 1 && isIPv4(a.data)).map((a) => a.data)
    } catch (error) {
      if (index === 0) stats.primaryFailures++
      stats.lastError = `${new URL(base).host}: ${error.message}`
      errors.push(stats.lastError)
    }
  }
  throw new Error(errors.join('；'))
}

export async function resolveIsps(cfg, name, resolve = resolveViaDoh) {
  const out = {}
  await Promise.all(Object.entries(cfg.ecsSubnets).map(async ([isp, subnet]) => {
    try {
      const ips = await resolve(cfg, name, subnet)
      out[isp] = { ips, status: ips.length ? 'ok' : 'empty' }
    } catch (error) {
      out[isp] = { ips: [], status: 'error', error: error.message }
    }
  }))
  return out
}

// 连指定 IP，SNI / Host 用我们的域名，取探针并核对长度与 ETag。
// 两道时限：socket 空闲（每来一个字节重置）+ 整体硬时限 —— 只有前者的话，一条每几秒吐一个字节的慢连接
// 能把整轮拖到 systemd 的 TimeoutStartSec 被杀，状态一次都存不下来。
// expectEtag === null 表示「只取 ETag」（基线用）。
function probeIp(cfg, ip, host, expectEtag) {
  return new Promise((resolve) => {
    const t0 = performance.now()
    let bytes = 0
    let settled = false
    let req = null
    const done = (ok, why, etag) => {
      if (settled) return
      settled = true
      clearTimeout(hard)
      if (req) req.destroy()
      resolve({ ip, ok, ms: Math.round(performance.now() - t0), why, etag })
    }
    const hard = setTimeout(() => done(false, '超时'), cfg.probeTimeoutMs)
    req = https.request({
      host: ip, servername: host, port: 443, method: 'GET', path: cfg.probePath,
      headers: { host, 'user-agent': '8bitgo-cname-optimizer/2' },
      timeout: cfg.probeTimeoutMs,
    }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return done(false, `HTTP ${res.statusCode}`) }
      const etag = res.headers.etag || ''
      res.on('data', (c) => {
        bytes += c.length
        // 超长就别再读了（对方回的不是探针）
        if (bytes > cfg.probeBytes) done(false, `长度 >${cfg.probeBytes}`)
      })
      res.on('end', () => {
        if (bytes !== cfg.probeBytes) return done(false, `长度 ${bytes}`)
        if (expectEtag && etag !== expectEtag) return done(false, `ETag ${etag}`)
        done(true, undefined, etag)
      })
      res.on('error', (e) => done(false, e.code || e.message))
      res.on('aborted', () => done(false, '连接中断'))
    })
    req.on('timeout', () => done(false, '超时'))
    req.on('error', (e) => done(false, e.code || e.message))
    req.end()
  })
}

// 网络层失败（超时 / 重置）重试一次，单次抖动不算这个 IP 坏；HTTP 错误、长度 / ETag 不符不重试。
async function probeWithRetry(cfg, ip, host, expectEtag) {
  const first = await probeIp(cfg, ip, host, expectEtag)
  return first.ok || /^HTTP |^长度|^ETag/.test(first.why) ? first : probeIp(cfg, ip, host, expectEtag)
}

// 一轮里的共享缓存：同一个 IP 常被多个优选域名 / 多个运营商同时解析到（实测 172.64.79.252 出现在两个候选里），
// 每个 IP 一轮只测一次；同一个域名也只解析一次。
export function createRunContext(cfg, expectEtag, { resolve = resolveIsps, probe = probeWithRetry } = {}) {
  const probes = new Map()
  const names = new Map()
  const resolutions = new Map()
  const probeForHost = (ip, host) => {
    const key = `${host}\0${ip}`
    if (!probes.has(key)) probes.set(key, probe(cfg, ip, host, expectEtag))
    return probes.get(key)
  }
  const resolved = (name) => {
    if (!resolutions.has(name)) resolutions.set(name, resolve(cfg, name))
    return resolutions.get(name)
  }
  const examine = (name, host) => {
    if (!host) throw new Error('体检候选时必须指定实际托管域名（TLS SNI / Host）')
    const key = `${host}\0${name}`
    if (!names.has(key)) names.set(key, examineName(cfg, name, host, resolved, probeForHost))
    return names.get(key)
  }
  return { examine, probeCount: () => probes.size }
}

async function examineName(cfg, name, host, resolveName, probe) {
  const resolved = await resolveName(name)
  const isps = {}
  await Promise.all(Object.entries(cfg.ecsSubnets).map(async ([isp]) => {
    const answer = resolved[isp] || { ips: [], status: 'error' }
    const ips = answer.ips || []
    const uniq = [...new Set(ips)]
    const nonCloudflare = uniq.filter((ip) => !inCloudflare(ip))
    // 已经确定不健康（有非 CF IP）就不必再测连通性
    const sample = nonCloudflare.length ? [] : uniq.filter((ip) => inCloudflare(ip)).slice(0, cfg.ipsPerIsp)
    isps[isp] = { probes: await Promise.all(sample.map((ip) => probe(ip, host))), nonCloudflare, resolutionStatus: answer.status }
  }))
  const result = { name, isps }
  return { ...result, host, verdict: judgeCandidate(result, Object.keys(cfg.ecsSubnets)) }
}

// 基线：直连 assets 取探针，拿到 ETag 作为后面所有比对的标准。用同一个带硬时限的探测函数，
// 旧实现响应流出错时没有 error 监听，会直接把进程抛崩。
async function baseline(cfg) {
  const ips = (await dns.resolve4(cfg.baselineHost)).slice(0, 2)
  for (const ip of ips) {
    const r = await probeWithRetry(cfg, ip, cfg.baselineHost, null)
    if (r.ok && r.etag) return r.etag
  }
  throw new Error(`基线 ${cfg.baselineHost} 取不到探针`)
}

async function cfApi(cfg, method, p, body) {
  const r = await fetch(`https://api.cloudflare.com/client/v4${p}`, {
    method,
    headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  })
  const j = await r.json().catch(() => ({}))
  if (!r.ok || !j.success) throw new Error(`Cloudflare API ${method} ${p}: ${r.status} ${JSON.stringify(j.errors || j)}`)
  return j.result
}

/** 读到的记录统一成 { id, target }；托管记录必须是 DNS-only、目标不指回本站。 */
export function checkedRecord(host, record) {
  const recordName = String(record?.name || '').toLowerCase().replace(/\.$/, '')
  if (record?.type !== 'CNAME' || recordName !== host) throw new Error(`${host} 返回了不匹配的 DNS 记录；为安全起见不改 DNS`)
  if (record.proxied !== false) throw new Error(`${host} 不是明确的 DNS-only 记录，不该由本脚本管理`)
  const target = String(record.content || '').toLowerCase().replace(/\.$/, '')
  if (!record.id || !isValidHostname(target) || target === '8bitgo.com' || target.endsWith('.8bitgo.com')) {
    throw new Error(`${host} 的 CNAME 目标无效或指回本站：${target}`)
  }
  return { id: record.id, target }
}

const cloudflareProvider = {
  name: 'Cloudflare',
  supportsLines: false,
  canWrite: (cfg) => Boolean(cfg.zoneId && cfg.token),
  missing: '缺 CF_ZONE_ID / CF_DNS_API_TOKEN（需要该区域 DNS:Edit 权限）',
  async list(cfg, host) {
    const recs = await cfApi(cfg, 'GET', `/zones/${cfg.zoneId}/dns_records?type=CNAME&name=${encodeURIComponent(host)}`)
    return recs.map((r) => ({ ...r, line: DEFAULT_LINE }))
  },
  async get(cfg, slot, id) { return { ...(await cfApi(cfg, 'GET', `/zones/${cfg.zoneId}/dns_records/${id}`)), line: DEFAULT_LINE } },
  async update(cfg, slot, id, target, comment) {
    const r = await cfApi(cfg, 'PATCH', `/zones/${cfg.zoneId}/dns_records/${id}`, {
      content: target,
      // 免费套餐 DNS 记录备注上限 100 字符，超了整个 PATCH 会被拒
      comment: comment.slice(0, 100),
    })
    return { ...r, line: DEFAULT_LINE }
  },
  async create() { throw new Error('Cloudflare 不支持按运营商分线') },
}

/**
 * DNSPod 记录统一成和 Cloudflare 一样的形状再交给同一套核对：没有代理开关，天然 DNS-only（proxied=false），
 * name 拼回完整域名；停用的记录 proxied 留空，后面的核对会 fail closed。
 * 旧版 API（Record.List 用 name/type/line，Record.Info 用 sub_domain/record_type/record_line）和
 * 腾讯云 API 3.0（Name/Type/Line/Value/Status 或 SubDomain/RecordType/RecordLine/Enabled）都认。
 */
export function dnspodRecordToCommon(cfg, record) {
  const sub = String(record?.name ?? record?.sub_domain ?? record?.Name ?? record?.SubDomain ?? '')
  const enabled = record?.enabled ?? record?.Enabled ?? (record?.Status === undefined ? '1' : record.Status === 'ENABLE' ? '1' : '0')
  return {
    id: String(record?.id ?? record?.RecordId ?? record?.Id ?? ''),
    type: record?.type ?? record?.record_type ?? record?.Type ?? record?.RecordType,
    name: sub === '@' ? cfg.dnspodDomain : `${sub}.${cfg.dnspodDomain}`,
    content: record?.value ?? record?.Value,
    proxied: String(enabled) === '1' ? false : undefined,
    line: record?.line ?? record?.record_line ?? record?.Line ?? record?.RecordLine,
    ttl: Number(record?.ttl ?? record?.TTL) || undefined,
  }
}

export function dnspodSubdomain(cfg, host) {
  return host === cfg.dnspodDomain ? '@' : host.slice(0, -(cfg.dnspodDomain.length + 1))
}

async function dnspodApi(cfg, action, params) {
  const body = new URLSearchParams({ login_token: cfg.dnspodToken, format: 'json', lang: 'cn', error_on_empty: 'no', domain: cfg.dnspodDomain, ...params })
  const r = await fetch(`https://dnsapi.cn/${action}`, {
    method: 'POST',
    // DNSPod 要求带 UA；不带联系人信息，免得把个人邮箱发出去
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': '8bitgo-cname-optimizer/3' },
    body,
    signal: AbortSignal.timeout(15000),
  })
  const j = await r.json().catch(() => ({}))
  if (!r.ok || String(j?.status?.code) !== '1') throw new Error(`DNSPod ${action}: ${r.status} ${j?.status?.code || ''} ${j?.status?.message || ''}`.trim())
  return j
}

const dnspodProvider = {
  name: 'DNSPod',
  supportsLines: true,
  canWrite: (cfg) => Boolean(cfg.dnspodToken),
  missing: '缺 DNSPOD_TOKEN（DNSPod 控制台 → API 密钥 → DNSPod Token，格式「ID,Token」）',
  async list(cfg, host) {
    const j = await dnspodApi(cfg, 'Record.List', { sub_domain: dnspodSubdomain(cfg, host), length: '100' })
    return (j.records || []).map((r) => dnspodRecordToCommon(cfg, r)).filter((r) => r.name === host && r.type === 'CNAME')
  },
  async get(cfg, slot, id) { return dnspodRecordToCommon(cfg, (await dnspodApi(cfg, 'Record.Info', { record_id: id })).record || null) },
  async update(cfg, slot, id, target, comment) {
    const latest = await this.get(cfg, slot, id)
    if (latest.line !== slot.line) throw new Error(`${slot.label} 的 DNSPod 记录线路已变（${latest.line}），不改`)
    await dnspodApi(cfg, 'Record.Modify', {
      record_id: id, sub_domain: dnspodSubdomain(cfg, slot.host), record_type: 'CNAME', record_line: slot.line,
      value: `${target}.`, ttl: String(latest.ttl || 600),
    })
    // 备注失败不影响换线本身（核对看的是记录内容）
    await dnspodApi(cfg, 'Record.Remark', { record_id: id, remark: comment.slice(0, 200) }).catch((e) => log(`[提示] ${slot.label} 写 DNSPod 备注失败：${e.message}`))
    return this.get(cfg, slot, id)
  },
  async create(cfg, slot, target, ttl) {
    const j = await dnspodApi(cfg, 'Record.Create', {
      sub_domain: dnspodSubdomain(cfg, slot.host), record_type: 'CNAME', record_line: slot.line, value: `${target}.`, ttl: String(ttl || 600),
    })
    return this.get(cfg, slot, String(j.record?.id || ''))
  },
}

// ---------- 腾讯云 API 3.0（子账号密钥，可只授权 DNSPod 的这个域名） ----------

const TC_HOST = 'dnspod.tencentcloudapi.com'
const TC_VERSION = '2021-03-23'

const sha256Hex = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex')
const hmac = (key, s) => crypto.createHmac('sha256', key).update(s, 'utf8').digest()

/** TC3-HMAC-SHA256 签名（腾讯云 API 3.0 文档「签名方法 v3」）。纯函数，便于测试。 */
export function tc3Authorization({ secretId, secretKey, payload, timestamp, service = 'dnspod', host = TC_HOST }) {
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10)
  // 与官方 tencentcloud-sdk-nodejs-common 的 sign.js 一致：只签 content-type 与 host（action 由请求头 X-TC-Action 携带）
  const canonicalHeaders = `content-type:application/json; charset=utf-8\nhost:${host}\n`
  const signedHeaders = 'content-type;host'
  const canonicalRequest = ['POST', '/', '', canonicalHeaders, signedHeaders, sha256Hex(payload)].join('\n')
  const scope = `${date}/${service}/tc3_request`
  const stringToSign = ['TC3-HMAC-SHA256', String(timestamp), scope, sha256Hex(canonicalRequest)].join('\n')
  const signingKey = hmac(hmac(hmac(`TC3${secretKey}`, date), service), 'tc3_request')
  const signature = crypto.createHmac('sha256', signingKey).update(stringToSign, 'utf8').digest('hex')
  return `TC3-HMAC-SHA256 Credential=${secretId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
}

async function tcApi(cfg, action, params) {
  const payload = JSON.stringify({ Domain: cfg.dnspodDomain, ...params })
  const timestamp = Math.floor(Date.now() / 1000)
  const r = await fetch(`https://${TC_HOST}/`, {
    method: 'POST',
    headers: {
      authorization: tc3Authorization({ secretId: cfg.tcSecretId, secretKey: cfg.tcSecretKey, payload, timestamp }),
      'content-type': 'application/json; charset=utf-8',
      host: TC_HOST,
      'x-tc-action': action,
      'x-tc-timestamp': String(timestamp),
      'x-tc-version': TC_VERSION,
    },
    body: payload,
    signal: AbortSignal.timeout(15000),
  })
  const j = await r.json().catch(() => ({}))
  const err = j?.Response?.Error
  if (!r.ok || err) throw new Error(`腾讯云 ${action}: ${r.status} ${err?.Code || ''} ${err?.Message || ''}`.trim())
  return j.Response
}

const tencentProvider = {
  name: '腾讯云 DNSPod（API 3.0）',
  supportsLines: true,
  canWrite: (cfg) => Boolean(cfg.tcSecretId && cfg.tcSecretKey),
  missing: '缺 TENCENTCLOUD_SECRET_ID / TENCENTCLOUD_SECRET_KEY',
  async list(cfg, host) {
    const res = await tcApi(cfg, 'DescribeRecordList', { Subdomain: dnspodSubdomain(cfg, host), RecordType: 'CNAME', Limit: 100 })
      .catch((e) => { if (/ResourceNotFound\.NoDataOfRecord/.test(e.message)) return { RecordList: [] }; throw e })
    return (res.RecordList || []).map((r) => dnspodRecordToCommon(cfg, r)).filter((r) => r.name === host && r.type === 'CNAME')
  },
  async get(cfg, slot, id) { return dnspodRecordToCommon(cfg, (await tcApi(cfg, 'DescribeRecord', { RecordId: Number(id) })).RecordInfo || null) },
  async update(cfg, slot, id, target, comment) {
    const latest = await this.get(cfg, slot, id)
    if (latest.line !== slot.line) throw new Error(`${slot.label} 的记录线路已变（${latest.line}），不改`)
    await tcApi(cfg, 'ModifyRecord', {
      RecordId: Number(id), SubDomain: dnspodSubdomain(cfg, slot.host), RecordType: 'CNAME', RecordLine: slot.line,
      Value: `${target}.`, TTL: latest.ttl || 600,
    })
    await tcApi(cfg, 'ModifyRecordRemark', { RecordId: Number(id), Remark: comment.slice(0, 200) }).catch((e) => log(`[提示] ${slot.label} 写备注失败：${e.message}`))
    return this.get(cfg, slot, id)
  },
  async create(cfg, slot, target, ttl) {
    const res = await tcApi(cfg, 'CreateRecord', {
      SubDomain: dnspodSubdomain(cfg, slot.host), RecordType: 'CNAME', RecordLine: slot.line, Value: `${target}.`, TTL: ttl || 600,
    })
    return this.get(cfg, slot, String(res.RecordId || ''))
  },
}

export function dnsProviderFor(cfg) {
  if (cfg.dnsProvider === 'tencentcloud') return tencentProvider
  return cfg.dnsProvider === 'dnspod' ? dnspodProvider : cloudflareProvider
}

/**
 * 把一个域名的全部 CNAME 记录按线路分给槽位。fail closed：出现本脚本不管的线路（境内 / 境外 …）、
 * 同一线路多条、默认线路缺失都直接报错；运营商线路缺失时标成 missing，由调用方决定是否新建（默认线路的目标起步）。
 */
export function assignRecordsToSlots(host, recs, slots) {
  const lines = new Set(slots.map((s) => s.line))
  const foreign = recs.find((r) => !lines.has(r.line))
  if (foreign) throw new Error(`${host} 有本脚本不管理的「${foreign.line}」线路 CNAME；为安全起见不改 DNS`)
  const out = {}
  for (const slot of slots) {
    const mine = recs.filter((r) => r.line === slot.line)
    if (mine.length > 1) throw new Error(`${slot.label} 有 ${mine.length} 条 CNAME 记录；为安全起见不改 DNS`)
    if (mine.length === 1) out[slot.key] = { ...checkedRecord(host, mine[0]), ttl: mine[0].ttl }
    else if (slot.line === DEFAULT_LINE) throw new Error(`${host} 应恰好有一条默认线路 CNAME 记录，实际 0 条；为安全起见不改 DNS`)
  }
  const def = out[slots.find((s) => s.line === DEFAULT_LINE).key]
  for (const slot of slots) {
    if (!out[slot.key]) out[slot.key] = { id: null, target: def.target, ttl: def.ttl, missing: true }
  }
  return out
}

async function readRecords(cfg, provider, slots) {
  const out = {}
  for (const host of cfg.hosts) {
    const mine = slots.filter((s) => s.host === host)
    Object.assign(out, assignRecordsToSlots(host, await provider.list(cfg, host), mine))
  }
  return out
}

async function readCurrentViaDns(cfg, slots) {
  // 没配写入凭据时（--status 场景）退回公网 DNS 读当前 CNAME；运营商线路读不到，按默认线路的目标展示。
  const out = {}
  for (const host of cfg.hosts) {
    const c = await dns.resolveCname(host).catch(() => [])
    for (const slot of slots.filter((s) => s.host === host)) out[slot.key] = { id: null, target: (c[0] || '').toLowerCase() }
  }
  return out
}

async function loadState(file) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')) } catch { return { hosts: {}, history: [] } }
}

async function saveState(file, state) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  await fs.writeFile(tmp, JSON.stringify(state, null, 2))
  await fs.rename(tmp, file)
}

// 读玩家回报：同一个 since 一轮只取一次；第一次就读不到（服务没起来）这一轮不再试，免得每个域名各等一次超时。
function createReportReader(cfg) {
  const cache = new Map()
  let down = !cfg.reportUrl
  return async (since) => {
    if (down) return null
    const key = Math.floor(since)
    if (!cache.has(key)) {
      cache.set(key, getJson(`${cfg.reportUrl}?since=${key}`, { timeoutMs: 5000 }).catch((e) => {
        down = true
        log(`[回报] 读不到玩家回报（${e.message}），本轮只看源站体检`)
        return null
      }))
    }
    return cache.get(key)
  }
}

function describe(c, slot) {
  const parts = Object.entries(c.isps).filter(([isp]) => !slot || slot.isps.includes(isp)).map(([isp, r]) => `${isp}:${r.probes.map((p) => (p.ok ? `${p.ip}✓${p.ms}ms` : `${p.ip}✗${p.why}`)).join(' ') || '无'}`)
  return `${c.name} ${c.verdict.healthy ? '健康' : '不健康'}（${c.verdict.reason}） ${parts.join(' | ')}`
}

/**
 * 候选清单：GitHub raw 拉不到时用上一次成功的副本（最多 CANDIDATE_LIST_CACHE_MS），只剩内置保底时候选太少，
 * 正好在优选域名大面积失效时找不到替换。只缓存解析出足够多域名的清单，坏响应不会顶掉好副本。
 */
export function chooseCandidateListText(fetched, cache, nowMs, { maxAgeMs = 7 * 24 * 60 * 60 * 1000, minNames = 5 } = {}) {
  const count = (text) => buildCandidates({ listText: text || '' }).length
  if (fetched && count(fetched) >= minNames) return { text: fetched, source: 'fresh', cache: { text: fetched, fetchedAt: new Date(nowMs).toISOString() } }
  const at = Date.parse(cache?.fetchedAt || '')
  if (cache?.text && Number.isFinite(at) && nowMs - at >= 0 && nowMs - at < maxAgeMs && count(cache.text) >= minNames) {
    return { text: cache.text, source: 'cache', cache }
  }
  return { text: '', source: 'seeds', cache }
}

async function loadCandidateNames(cfg, records, state, nowMs) {
  let fetched = ''
  if (cfg.candidateListUrl) {
    try {
      const r = await fetch(cfg.candidateListUrl, { signal: AbortSignal.timeout(10000) })
      if (r.ok) fetched = await readLimitedText(r, MAX_CANDIDATE_LIST_BYTES)
      else log(`[候选] 列表 HTTP ${r.status}`)
    } catch (e) { log(`[候选] 列表拉取失败（${e.message}）`) }
  }
  const chosen = chooseCandidateListText(fetched, state.candidateList, nowMs)
  if (chosen.source === 'cache') log(`[候选] 用 ${chosen.cache.fetchedAt} 缓存的候选清单`)
  else if (chosen.source === 'seeds') log('[候选] 没有可用清单，只用保底候选')
  state.candidateList = chosen.cache
  return buildCandidates({
    listText: chosen.text, seeds: cfg.seedCandidates, extra: cfg.extraCandidates,
    current: Object.values(records).map((r) => r.target), blocklist: cfg.blocklist,
  })
}

// ---------- 告警 ----------

/**
 * 每轮把发现的问题交给 planAlerts：同一个 key 冷却期内不重复发，问题消失时补一条「已恢复」。
 * 2026-12-07～13 运营商 DNS 探测坏了 6 天（3146 次「探测不完整」），自动换线全程失效却没人知道 —— 这里就是为它补的。
 */
export function planAlerts(issues, previous, nowMs, { cooldownMs = 2 * 60 * 60 * 1000, unresolved = () => false } = {}) {
  const send = []
  const next = {}
  const seen = new Set()
  for (const issue of issues) {
    if (seen.has(issue.key)) continue
    seen.add(issue.key)
    const prev = previous?.[issue.key]
    const lastSent = Date.parse(prev?.sentAt || '')
    const cooldown = issue.cooldownMs ?? cooldownMs
    const due = !Number.isFinite(lastSent) || nowMs - lastSent >= cooldown
    if (due && !issue.event) send.push({ ...issue, kind: 'alert' })
    if (issue.event) send.push({ ...issue, kind: 'event' })
    if (!issue.event) next[issue.key] = { title: issue.title, since: prev?.since || new Date(nowMs).toISOString(), sentAt: due ? new Date(nowMs).toISOString() : prev?.sentAt }
  }
  for (const [key, prev] of Object.entries(previous || {})) {
    if (seen.has(key)) continue
    if (unresolved(key)) { next[key] = prev; continue }
    if (prev?.sentAt) send.push({ key, kind: 'recovered', title: `已恢复：${prev.title}`, text: `自 ${prev.since} 起的问题已不再出现。` })
  }
  return { send, state: next }
}

async function larkSender() {
  // 只从 server/.env 取告警通道这两项，不把网站的其它机密带进这个进程
  const env = { ALERT_LARK_WEBHOOK: process.env.ALERT_LARK_WEBHOOK, ALERT_LARK_SECRET: process.env.ALERT_LARK_SECRET }
  if (!env.ALERT_LARK_WEBHOOK) {
    try {
      const text = await fs.readFile(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'server', '.env'), 'utf8')
      for (const line of text.split('\n')) {
        const m = line.match(/^\s*(ALERT_LARK_WEBHOOK|ALERT_LARK_SECRET)\s*=\s*(.*)\s*$/)
        if (m) env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2')
      }
    } catch { /* 没有 .env 就当没配置告警 */ }
  }
  const { larkConfig, sendLark } = await import('../../server/src/lark-notify.js')
  const config = larkConfig(env)
  return config.webhook ? (msg) => sendLark(msg, { config }) : null
}

/** 换线通知是一次性事件，发丢了不会补：网络抖动时多试两次。 */
export async function sendWithRetry(send, msg, { attempts = 3, delayMs = 2000 } = {}) {
  for (let i = 1; ; i++) {
    try { return await send(msg) } catch (e) {
      if (i >= attempts) throw e
      await new Promise((r) => setTimeout(r, delayMs))
    }
  }
}

async function deliverAlerts(plan) {
  if (!plan.send.length) return true
  let send = null
  try { send = await larkSender() } catch (e) { log(`[告警] 加载告警通道失败：${e.message}`) }
  if (!send) { log(`[告警] 没配飞书机器人，${plan.send.length} 条告警只记日志`); for (const m of plan.send) log(`[告警] ${m.title}`); return false }
  let ok = true
  for (const m of plan.send) {
    try { await sendWithRetry(send, { title: `优选线路：${m.title}`, text: m.text }); log(`[告警] 已发送：${m.title}`) } catch (e) { ok = false; log(`[告警] 发送失败：${e.message}`) }
  }
  return ok
}

// ---------- 主流程 ----------

// deps 只给回归测试用：换掉网络、DNS 写入和飞书，跑的仍是同一条「体检 → 换线 → 通知」流程。
export async function main(argv = process.argv.slice(2), deps = {}) {
  const io = { baseline, createRunContext, createReportReader, loadCandidateNames, readSaasHostnames, loadState, saveState, deliverAlerts, ...deps }
  const statusOnly = argv.includes('--status')
  // 全量 survey 的用途是观察候选排名；即使当前故障计数已到阈值，也不能顺手改生产 DNS。
  const dryRun = argv.includes('--dry-run') || statusOnly || argv.includes('--survey')
  const survey = argv.includes('--survey') || statusOnly
  const cfg = deps.cfg || loadConfig()
  const provider = deps.provider || dnsProviderFor(cfg)
  const canWrite = provider.canWrite(cfg)
  if (!statusOnly && !canWrite) throw new Error(provider.missing)
  const slots = buildSlots(cfg, provider.supportsLines)
  const issues = []
  const nowMs = Date.now()
  const now = new Date(nowMs).toISOString()
  const state = await io.loadState(cfg.stateFile)
  state.hosts ||= {}

  let expectEtag
  try {
    expectEtag = await io.baseline(cfg)
  } catch (e) {
    // 基线失败是我们自己 / 源站网络的问题：不动 DNS，但持续失败要有人知道
    if (!dryRun) {
      const plan = planAlerts([{ key: 'baseline', title: '基线探针取不到', text: `${e.message}\n本轮不动 DNS。` }], { baseline: state.alerts?.baseline }, nowMs)
      await io.deliverAlerts(plan)
      state.alerts = { ...(state.alerts || {}), ...plan.state }
      await io.saveState(cfg.stateFile, state)
    }
    throw e
  }
  const records = canWrite ? await readRecords(cfg, provider, slots) : await readCurrentViaDns(cfg, slots)
  log(`[DNS] 写入目标：${provider.name}${canWrite ? '' : '（只读，未配置写入凭据）'}；托管 ${slots.map((s) => s.label).join('、')}`)

  // 默认线路被改离 SaaS 目标：不自动改回（可能是人在处理），但要在主机名被摘除前报出来
  for (const slot of slots.filter((s) => isPinnedSlot(cfg, s) && records[s.key].target !== cfg.defaultTarget)) {
    log(`[警告] ${slot.label} 默认线路指向 ${records[slot.key].target}，应为 ${cfg.defaultTarget}`)
    issues.push({ key: `pin:${slot.key}`, title: `${slot.label} 默认线路没有指向 ${cfg.defaultTarget}`, text: `当前是 ${records[slot.key].target}。Cloudflare 会因此摘除这个主机名，之后所有线路都回 409 / 1001。` })
  }
  const saasStatuses = await io.readSaasHostnames(cfg)
  if (saasStatuses) {
    for (const [host, s] of Object.entries(saasStatuses)) log(`[主机名] ${host}：${s.error ? `查询失败 ${s.error}` : s.status}`)
    issues.push(...saasIssues(saasStatuses))
  } else if (cfg.defaultTarget) log('[主机名] 没配 CNAME_OPT_SAAS_TOKEN，跳过主机名状态检查（被删除后仍能从探针发现，但没有 7 天预警）')

  // 0. 运营商线路缺记录就新建（起步指向默认线路的同一个目标，对玩家没有变化），之后各自独立换线。
  for (const slot of slots) {
    const rec = records[slot.key]
    if (!rec.missing) continue
    if (dryRun || !canWrite) { log(`[分线] ${slot.label} 还没有记录${dryRun ? '［dry-run，不新建］' : ''}`); continue }
    try {
      const created = await provider.create(cfg, slot, rec.target, rec.ttl)
      Object.assign(rec, checkedRecord(slot.host, created), { missing: false })
      log(`[分线] 新建 ${slot.label} → ${rec.target}`)
    } catch (e) {
      log(`[错误] 新建 ${slot.label} 失败：${e.message}`)
      issues.push({ key: `create:${slot.key}`, title: `新建 ${slot.label} 记录失败`, text: e.message })
      process.exitCode = 1
    }
  }
  const active = slots.filter((s) => !records[s.key].missing || dryRun || !canWrite)

  const run = io.createRunContext(cfg, expectEtag)
  const examineSlot = async (name, slot) => withSlotVerdict(await run.examine(name, slot.host), slot)
  const readReports = io.createReportReader(cfg)

  // 1. 当前目标体检（同一个「目标 + 域名」只测一次，运营商槽位复用结果）+ 玩家回报（按域名收，套到该域名的全部槽位）
  const current = {}
  const users = {}
  for (const slot of active) {
    current[slot.key] = await examineSlot(records[slot.key].target, slot)
    log(`[当前] ${slot.label} → ${describe(current[slot.key], slot)}`)
    const hs = state.hosts[slot.key] || {}
    const since = reportSince(hs, records[slot.key].target, nowMs, cfg.reportGraceMs)
    const reports = since < nowMs ? await readReports(since) : null
    if (reports) {
      const { stats, scope } = slotReportStats(reports.hosts?.[slot.host], slot, cfg.reportMinVisitors)
      const judged = judgeUserReports(stats, { minVisitors: cfg.reportMinVisitors, badShare: cfg.reportBadShare, goodShare: cfg.reportGoodShare })
      users[slot.key] = { ...judged, scope, reason: scope === 'isp' ? `${slot.line}${judged.reason}` : judged.reason }
    } else {
      users[slot.key] = { verdict: 'unknown', scope: 'all', reason: since >= nowMs ? '目标刚生效，等宽限期过了再看大陆回报' : '没有大陆回报' }
    }
  }
  if (active.length && active.every((s) => current[s.key].verdict.indeterminate && /运营商 DNS 探测不完整/.test(current[s.key].verdict.reason))) {
    issues.push({ key: 'doh', title: '三网 DoH 解析全部失败', text: `所有 DoH 解析器都失败，体检无法判断，自动换线暂停。\n解析器：${cfg.dohUrls.join('、')}\n最近错误：${dohStats.lastError || '无'}` })
  } else if (dohStats.fallbackUsed) {
    issues.push({ key: 'doh-fallback', title: '主 DoH 解析器不可用，正在用备用解析器', text: `${cfg.dohUrls[0]} 失败 ${dohStats.primaryFailures} 次，已改用后面的解析器。少了一层保险，请留意。\n最近错误：${dohStats.lastError || '无'}`, cooldownMs: 7 * 24 * 60 * 60 * 1000 })
  }

  const brokenHosts = new Map()
  for (const host of cfg.hosts) {
    const broken = hostnameFailure(active.filter((s) => s.host === host).map((s) => current[s.key]))
    if (!broken) continue
    brokenHosts.set(host, broken)
    log(`[主机名] ${host}：${broken.ips} 个 IP 全部回 HTTP ${broken.status}，是主机名故障，本轮不找候选、不换线`)
    issues.push({ key: `hostname:${host}`, title: `${host} 主机名故障（全部 IP 回 HTTP ${broken.status}）`, text: `同一个 Worker 上的基线 ${cfg.baselineHost} 正常，换优选目标没有用。\n${SAAS_FIX}` })
  }

  const routeQuality = Object.fromEntries(Object.entries(state.routeQuality || {}).filter(([name, quality]) => {
    const at = Date.parse(quality?.observedAt || '')
    return isValidHostname(name) && Number(quality?.visitors) >= cfg.reportQualityMinVisitors &&
      Number.isFinite(quality?.medianBytesPerMs) && quality.medianBytesPerMs > 0 &&
      Number.isFinite(at) && nowMs - at >= 0 && nowMs - at < cfg.reportQualityTtlMs
  }))
  const freshQuality = (map) => Object.fromEntries(Object.entries(map || {}).filter(([name, quality]) => {
    const at = Date.parse(quality?.observedAt || '')
    return isValidHostname(name) && Number(quality?.visitors) >= cfg.reportQualityMinVisitors &&
      Number.isFinite(quality?.medianBytesPerMs) && quality.medianBytesPerMs > 0 &&
      Number.isFinite(at) && nowMs - at >= 0 && nowMs - at < cfg.reportQualityTtlMs
  }))
  const routeQualityIsp = Object.fromEntries(Object.keys(cfg.ecsSubnets).map((isp) => [isp, freshQuality(state.routeQualityIsp?.[isp])]))
  for (const slot of active) {
    // 全部大陆回报只由默认槽记一次（各运营商槽退回全量口径时是同一份数据）；运营商自己的数据记到对应运营商下
    const quality = users[slot.key].quality
    if (!quality) continue
    const map = slot.line === DEFAULT_LINE ? routeQuality : users[slot.key].scope === 'isp' ? routeQualityIsp[slot.isps[0]] : null
    if (!map) continue
    const name = records[slot.key].target
    const previous = map[name]
    if (!previous || quality.visitors >= previous.visitors) map[name] = { ...quality, observedAt: now }
  }
  const newest = (map) => Object.fromEntries(Object.entries(map).sort((a, b) => Date.parse(b[1].observedAt) - Date.parse(a[1].observedAt)).slice(0, 100))
  state.routeQuality = newest(routeQuality)
  state.routeQualityIsp = Object.fromEntries(Object.entries(routeQualityIsp).map(([isp, map]) => [isp, newest(map)]))
  // 运营商槽位优先比较本运营商的实测速度；本运营商没有当前目标的数据时才用全部大陆回报
  const qualityFor = (slot) => {
    const own = slot.line !== DEFAULT_LINE ? routeQualityIsp[slot.isps[0]] : null
    return own && own[records[slot.key].target] ? own : routeQuality
  }
  // 玩家回报是按「我们的域名」收的，坏的却是「CNAME 目标」：指向同一目标的槽位一个被判坏，其余一样坏。
  // 只在同一线路内传播：移动玩家把某个目标判坏，不代表电信线路上的同一个目标也坏。
  const userByTarget = targetUserVerdicts(active.map((s) => ({ host: s.key, target: `${s.line}|${records[s.key].target}`, user: users[s.key] })))
  const combined = {}
  for (const slot of active) {
    combined[slot.key] = combineVerdicts(current[slot.key].verdict, userByTarget[slot.key])
    const quality = freshRouteQuality(qualityFor(slot), records[slot.key].target, nowMs, cfg.reportQualityTtlMs, cfg.reportQualityMinVisitors)
    const rateText = quality ? `；大陆实测中位吞吐约 ${(quality.medianBytesPerMs * 0.008).toFixed(2)} Mbps / ${quality.visitors} 人` : ''
    log(`[回报] ${slot.label} → ${userByTarget[slot.key].reason}${rateText}；本轮判定：${combined[slot.key].healthy ? '健康' : '不健康'}`)
  }

  const userBad = Object.fromEntries(Object.entries(state.userBad || {}).filter(([, until]) => Date.parse(until) > nowMs))
  state.userBad = userBad
  const sameLineElsewhere = (slot) => active.filter((o) => o.line === slot.line && o.host !== slot.host).map((o) => records[o.key].target)

  // 2. 哪些槽位这一轮要换线：故障（连续阈值）、明显更慢（玩家实测）、与另一个托管域名共用目标（分散）。
  const failures = Object.fromEntries(active.map((s) => [s.key, nextTargetFailureCount(
    state.hosts[s.key], records[s.key].target, combined[s.key].healthy, combined[s.key].indeterminate,
  )]))
  const reason = {}
  const slowRounds = {}
  for (const slot of active) {
    const hs = state.hosts[slot.key] || {}
    const target = records[slot.key].target
    if (brokenHosts.has(slot.host)) continue
    if (isPinnedSlot(cfg, slot)) {
      if (failures[slot.key] >= cfg.failThreshold && !combined[slot.key].indeterminate) {
        issues.push({ key: `default:${slot.key}`, title: `${slot.label} 默认线路不可用`, text: `固定目标 ${target}：${combined[slot.key].reason}\n连续 ${failures[slot.key]} 轮不健康。默认线路不自动换线，需要人工处理。` })
      }
      continue
    }
    if (failures[slot.key] >= cfg.failThreshold && !combined[slot.key].indeterminate) { reason[slot.key] = { kind: 'failure' }; continue }
    if (!combined[slot.key].healthy) continue
    const faster = fasterCandidate(target, qualityFor(slot), { exclude: [...Object.keys(userBad), ...sameLineElsewhere(slot)], ratio: cfg.qualitySwitchRatio })
    slowRounds[slot.key] = faster && hs.target === target ? (Number(hs.slowRounds) || 0) + 1 : faster ? 1 : 0
    const perfCooling = Date.parse(hs.perfSwitchedAt || '') > nowMs - cfg.qualitySwitchCooldownMs
    if (faster && slowRounds[slot.key] >= cfg.qualitySwitchRounds && !perfCooling) { reason[slot.key] = { kind: 'slower', prefer: faster }; continue }
    const diversifyCooling = Date.parse(hs.diversifiedAt || '') > nowMs - cfg.diversifyCooldownMs
    if (!diversifyCooling && shouldDiversify(slot, active, records, cfg.hosts)) reason[slot.key] = { kind: 'shared' }
  }
  const due = active.filter((s) => reason[s.key])
  const searchBlocked = !survey && Date.parse(state.noCandidateUntil || '') > nowMs
  const judgedBySlot = {}
  const shouldWarm = !dryRun && !survey
  // 固定目标不算优选候选：源站测它总是最快，混进来会把大陆线路换到非优选 IP 上
  const allNames = (survey || shouldWarm || due.length ? await io.loadCandidateNames(cfg, records, state, nowMs) : []).filter((name) => name !== cfg.defaultTarget)
  let warmedHealthy = false
  if (!survey) state.candidateWarm ||= {}

  // 每轮按域名轮换预热少量候选（默认线路口径：三网都健康），故障时优先复测这批，避免临时扫描整份清单。
  if (shouldWarm && allNames.length) {
    state.candidateWarmCursor ||= {}
    for (const host of cfg.hosts) {
      if (brokenHosts.has(host)) continue
      const def = slots.find((s) => s.host === host && s.line === DEFAULT_LINE)
      const warm = freshWarmCandidates(state.candidateWarm[host], nowMs, cfg.candidateWarmTtlMs, cfg.candidateWarmPoolSize)
      const excluded = [...new Set(active.filter((s) => s.host === host).map((s) => records[s.key].target)), ...Object.keys(userBad)]
      const batch = selectWarmBatch(allNames, state.candidateWarmCursor[host], excluded, warm, cfg.candidateWarmBatchSize)
      state.candidateWarmCursor[host] = batch.cursor
      if (!batch.names.length) continue
      const judged = await findHealthy(batch.names, (name) => examineSlot(name, def), { concurrency: 1, want: Infinity })
      state.candidateWarm[host] = updateWarmCandidates(warm, judged, nowMs, cfg.candidateWarmTtlMs, cfg.candidateWarmPoolSize)
      if (judged.some((c) => c.verdict.healthy)) warmedHealthy = true
      log(`[预热] ${host}：体检 ${judged.length} 个候选，${judged.filter((c) => c.verdict.healthy).length} 个健康`)
    }
  }

  if (survey || due.length) {
    for (const slot of (survey ? active.filter((s) => s.line === DEFAULT_LINE) : due)) {
      const why = reason[slot.key]
      const excluded = new Set([...(survey ? [] : [records[slot.key].target]), ...Object.keys(userBad)])
      const names = allNames.filter((name) => survey || !excluded.has(name))
      if (!survey) {
        const elsewhere = sameLineElsewhere(slot)
        // 换得更快：只认那个有实测数据的更快目标，重新体检通过才换
        if (why.kind === 'slower') {
          judgedBySlot[slot.key] = await findHealthy([why.prefer], (name) => examineSlot(name, slot), { concurrency: 1, want: 1 })
          continue
        }
        const warm = freshWarmCandidates(state.candidateWarm?.[slot.host], nowMs, cfg.candidateWarmTtlMs, cfg.candidateWarmPoolSize)
          .filter((entry) => !excluded.has(entry.name))
          .sort((a, b) => (elsewhere.includes(a.name) - elsewhere.includes(b.name)) || (Number(a.medianMs) - Number(b.medianMs)))
        const warmJudged = await findHealthy(warm.map((entry) => entry.name), (name) => examineSlot(name, slot), {
          concurrency: 1, want: 1, stopOnIndeterminate: 1,
        })
        judgedBySlot[slot.key] = warmJudged
        if (pickReplacement(warmJudged, { exclude: [records[slot.key].target, ...Object.keys(userBad)], inUseElsewhere: elsewhere })) {
          warmedHealthy = true
          log(`[候选] ${slot.label}：最近预热目标复测通过，直接作为本轮替换候选`)
          continue
        }
        // 分散只在已有健康备选时顺手做，不为它扫描清单
        if (why.kind === 'shared') continue
        if (searchBlocked) {
          log(`[候选] ${slot.label}：无近期预热目标可用，保留至 ${state.noCandidateUntil} 的全量扫描冷却`)
          continue
        }
      }
      const alreadyChecked = new Set((judgedBySlot[slot.key] || []).map((c) => c.name))
      let searchNames = survey ? names : names.filter((name) => !alreadyChecked.has(name))
      if (!survey && searchNames.length > cfg.maxDueCandidatesPerHost) {
        const batch = selectWarmBatch(searchNames, state.candidateWarmCursor?.[slot.host], [],
          freshWarmCandidates(state.candidateWarm?.[slot.host], nowMs, cfg.candidateWarmTtlMs, cfg.candidateWarmPoolSize), cfg.maxDueCandidatesPerHost)
        searchNames = batch.names
        state.candidateWarmCursor ||= {}
        state.candidateWarmCursor[slot.host] = batch.cursor
      }
      const judged = await findHealthy(searchNames, (name) => examineSlot(name, slot), {
        concurrency: cfg.probeConcurrency,
        want: survey ? Infinity : 1 + cfg.spareCandidates,
        stopOnIndeterminate: survey ? Infinity : 3,
      })
      judgedBySlot[slot.key] = [...(judgedBySlot[slot.key] || []), ...judged]
      if (!survey && judged.some((c) => c.verdict.healthy)) warmedHealthy = true
      log(`[候选] ${slot.label}：体检了 ${judged.length}/${searchNames.length} 个候选，${judged.filter((c) => c.verdict.healthy).length} 个健康`)
      if (survey) {
        for (const c of [...judged].sort((a, b) => (b.verdict.healthy - a.verdict.healthy) || ((a.verdict.medianMs ?? 1e9) - (b.verdict.medianMs ?? 1e9)))) log(`[候选] ${describe(c)}`)
      }
    }
    log(`[候选] 本轮共探测 ${run.probeCount()} 个「域名 + IP」线路组合`)
  }
  if (statusOnly) return

  // 3. 记账 + 换线。每个槽位单独 try：一个改 DNS 失败不能让别的槽位的计数和整份状态都丢掉。
  let noCandidate = false
  for (const slot of active) {
    const hs = state.hosts[slot.key] || {}
    state.hosts[slot.key] = hs
    const rec = records[slot.key]
    if (hs.target !== rec.target || !hs.switchedAt) hs.switchedAt = now
    hs.target = rec.target
    hs.failures = failures[slot.key]
    hs.slowRounds = slowRounds[slot.key] || 0
    hs.lastCheck = now
    hs.lastVerdict = combined[slot.key].reason
    const why = reason[slot.key]
    if (!why) {
      if (!combined[slot.key].healthy && !isPinnedSlot(cfg, slot) && !brokenHosts.has(slot.host)) log(`[判定] ${slot.label} 第 ${hs.failures}/${cfg.failThreshold} 次不健康，暂不换线`)
      continue
    }
    if (why.kind === 'failure' && !canSwitchWithCandidate(searchBlocked, judgedBySlot[slot.key] || [])) continue
    const pick = pickReplacement(judgedBySlot[slot.key] || [], {
      exclude: [rec.target, ...Object.keys(userBad)], inUseElsewhere: sameLineElsewhere(slot),
      routeQuality: slot.line === DEFAULT_LINE ? state.routeQuality : { ...state.routeQuality, ...state.routeQualityIsp?.[slot.isps[0]] },
      nowMs, qualityTtlMs: cfg.reportQualityTtlMs, minQualityVisitors: cfg.reportQualityMinVisitors,
    })
    if (!pick || (why.kind === 'shared' && sameLineElsewhere(slot).includes(pick.name))) {
      if (why.kind === 'failure') {
        if (!(judgedBySlot[slot.key] || []).some((c) => c.verdict.indeterminate)) noCandidate = true
        log(`[判定] ${slot.label} 连续 ${hs.failures} 次不健康，但没有健康的候选，保持不动`)
        issues.push({ key: `stuck:${slot.key}`, title: `${slot.label} 坏了但没有可换的候选`, text: `当前目标 ${rec.target}：${combined[slot.key].reason}\n连续 ${hs.failures} 轮不健康，候选清单里没找到健康的替换。浏览器会回退到其它线路，但这条线路一直坏着。` })
      }
      continue
    }
    const whyText = why.kind === 'failure' ? combined[slot.key].reason : why.kind === 'slower' ? `大陆实测明显更慢（连续 ${hs.slowRounds} 轮）` : '与另一个托管域名共用同一目标，分散风险'
    const pickedQuality = freshRouteQuality(state.routeQuality, pick.name, nowMs, cfg.reportQualityTtlMs, cfg.reportQualityMinVisitors)
    const pickedRate = pickedQuality ? `，大陆实测 ${(pickedQuality.medianBytesPerMs * 0.008).toFixed(2)} Mbps / ${pickedQuality.visitors} 人` : ''
    log(`[换线] ${slot.label}: ${rec.target} → ${pick.name}（${whyText}；新目标 ${pick.verdict.reason}，源站中位 ${pick.verdict.medianMs}ms${pickedRate}）${dryRun ? '［dry-run，未改 DNS］' : ''}`)
    if (dryRun) continue
    try {
      const latest = await provider.get(cfg, slot, rec.id)
      if (!dnsRecordMatches(latest, { ...rec, host: slot.host }) || latest.line !== slot.line) {
        const latestTarget = String(latest?.content || '').toLowerCase().replace(/\.$/, '')
        log(`[跳过] ${slot.label} 的 DNS 记录在体检期间已变化（当前 ${latestTarget || '记录无效'}），不覆盖人工或其他任务的修改`)
        if (isValidHostname(latestTarget) && latestTarget !== '8bitgo.com' && !latestTarget.endsWith('.8bitgo.com')) {
          rec.target = latestTarget
          hs.target = latestTarget
          hs.switchedAt = now
          hs.failures = 0
        }
        hs.lastVerdict = 'DNS 记录在体检期间已变化，跳过自动换线'
        continue
      }
      const updated = await provider.update(cfg, slot, rec.id, pick.name, `优选CNAME 自动切换 ${now.slice(0, 16)} 原${rec.target}`)
      if (!dnsRecordMatches(updated, { ...rec, host: slot.host, target: pick.name })) {
        throw new Error(`${provider.name} API 未确认目标已更新；下轮会重新读取记录，不信任本地旧状态`)
      }
    } catch (e) {
      log(`[错误] ${slot.label} 改 DNS 失败：${e.message}`)
      issues.push({ key: `write:${slot.key}`, title: `${slot.label} 改 DNS 失败`, text: `${rec.target} → ${pick.name}\n${e.message}` })
      process.exitCode = 1
      continue
    }
    state.history = [...(state.history || []), { at: now, host: slot.key, from: rec.target, to: pick.name, reason: whyText }].slice(-50)
    if (why.kind === 'failure' && combined[slot.key].byUsers) userBad[rec.target] = new Date(nowMs + cfg.userBadTtlMs).toISOString()
    if (why.kind === 'slower') hs.perfSwitchedAt = now
    if (why.kind === 'shared') hs.diversifiedAt = now
    issues.push({ key: `switch:${slot.key}:${nowMs}`, event: true, title: `${slot.label} 已换线`, text: `${rec.target} → ${pick.name}\n原因：${whyText}` })
    rec.target = pick.name
    hs.target = pick.name
    hs.switchedAt = now
    hs.failures = 0
    hs.slowRounds = 0
  }
  // dry-run 不落状态、不发告警：否则手动试跑一次就给定时器的失败计数 +1，可能让它提前换线
  if (dryRun) return
  if (noCandidate) state.noCandidateUntil = new Date(nowMs + cfg.noCandidateBackoffMs).toISOString()
  else if (canClearNoCandidateBackoff(searchBlocked, warmedHealthy)) delete state.noCandidateUntil
  const plan = planAlerts(issues, state.alerts, nowMs, {
    unresolved: (key) => unresolvedAlert(key, { combined, slots: active, statuses: saasStatuses }),
  })
  await io.deliverAlerts(plan)
  state.alerts = plan.state
  await io.saveState(cfg.stateFile, state)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(async (e) => {
    log('[错误]', e.message)
    process.exitCode = 1
    // 进程级失败（配置错、读不到记录、API 拒绝）也要报；用独立的状态键，冷却同样 2 小时
    try {
      const cfg = loadConfig()
      const state = await loadState(cfg.stateFile)
      const plan = planAlerts([{ key: 'crash', title: '优选任务运行失败', text: e.message }], { crash: state.alerts?.crash }, Date.now())
      plan.send = plan.send.filter((m) => m.kind !== 'recovered')
      if (plan.send.length) await deliverAlerts(plan)
      state.alerts = { ...(state.alerts || {}), crash: plan.state.crash }
      await saveState(cfg.stateFile, state)
    } catch { /* 告警自身失败不再追加 */ }
  })
}
