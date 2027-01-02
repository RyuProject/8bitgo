/*
 * 页面读盘代理合并各 pthread 的请求，并保留已完成的小窗口。
 * 正式读盘优先于排队的预读；相同范围的等待者共用一次网络传输。
 */
const jobsByKey = new Map()
const jobsById = new Map()
const completed = new Map()
const demandQueue = new Set()
const prefetchQueue = new Set()
const MIN_TIMEOUT_MS = 20_000
const MAX_TIMEOUT_MS = 180_000
const MAX_ACTIVE = 4
const MAX_PREFETCH_ACTIVE = 3
const DEFAULT_COMPLETED_BYTES = 32 * 1024 * 1024
const MAX_CONFIGURED_COMPLETED_BYTES = 96 * 1024 * 1024
let MAX_COMPLETED_BYTES = DEFAULT_COMPLETED_BYTES
const MAX_COMPLETED_BLOCKS = 64
/** 正式读盘等了这么久还没有响应头或新字节，就在另一条线路上同时取 */
const HEDGE_HEADERS_MS = 1_200
/** 收了这么久的正文才判断快慢，避免拿首包抖动当吞吐 */
const HEDGE_SAMPLE_MS = 1_000
const MAX_HEDGES = 2
const MIN_RATE_SAMPLE_BYTES = 64 * 1024
/** 急用的那一段离块首多远、预计要多等多久，才值得先从那里开始下（不对齐的请求用不上边缘分片缓存） */
const PIVOT_MIN_BYTES = 512 * 1024
const PIVOT_MIN_WAIT_MS = 250
const MAX_PARKED_BLOCKS = 16
/** 本地缓存里半块的键后缀；太碎的不值得存 */
const PARTIAL = '.part'
const PARTIAL_MIN_BYTES = 128 * 1024
/** 游戏这么久没有正式读盘，才用空闲带宽预取附近的块 */
const IDLE_FILL_DELAY_MS = 1_500
const IDLE_FILL_MAX_BLOCKS = 64
/** 同一份镜像的全部线路，由页面按记分板顺序给出；romv 钉死了代次，可以跨线路拼同一块 */
let routes = []
const routeStats = new Map()
let idleFill = false
let idleTimer = null
let idleFilled = 0
/** 最近一次正式读盘开始或完成的时刻；慢线路上一块要几秒，只看开始会误判成空闲 */
let lastDemandAt = 0
const recentDemands = []
let completedBytes = 0
let active = 0
let activePrefetch = 0
let preempting = 0
const stats = { requests: 0, cacheHits: 0, joins: 0, resumes: 0, bytes: 0, failures: 0, cancelled: 0, peakActive: 0, preemptions: 0,
  hedges: 0, hedgeWins: 0, routeSwitches: 0, idleFills: 0, idleHits: 0,
  early: 0, pivots: 0, parkedDropped: 0, aheads: 0, hotFetched: 0, hotHits: 0, hotPauses: 0, localHits: 0, localPartials: 0, localWrites: 0, localBytes: 0 }

/*
  热点清单：同一份镜像开局读的盘块每次都一样，录下来后边下核心边按顺序取，不等游戏来要。
  它永远让着正式读盘：正式请求要走网络时暂停（已收的字节留着，之后续传），不取消重来。
*/
const HOT_OVERLAP = 0.6
/** 连续这么多次正式读盘都不在清单里，说明玩家走了别的路线（读档、跳过片头），剩下的不再下 */
const HOT_MAX_MISSES = 6
const hotPending = []
const hotBlocks = new Set()
let hotReady = false
let hotMisses = 0
let hotLast = -1
let demandSeen = false

/*
  本地盘块缓存（Cache API，每份镜像一个缓存，名字带 romv）：换线路、隔天再玩都不用重下。
  每块存 SHA-256，读回不符就删掉重下；任何一步出错或超时都只是退回网络，不影响开局。
*/
const LOCAL_PREFIX = '8bitgo-psp-blocks-v1:'
const LOCAL_INDEX = '8bitgo-psp-blocks-index-v1'
const LOCAL_ORIGIN = 'https://psp-blocks.invalid/'
const LOCAL_TIMEOUT_MS = 1_500
const LOCAL_BLOCK_BYTES = 2 * 1024 * 1024
const local = { ready: null, cache: null, have: new Set(), partial: new Set(), writing: new Map(), left: 0 }

const deadline = (promise, ms) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('本地缓存超时')), ms)
  promise.then(value => { clearTimeout(timer); resolve(value) }, error => { clearTimeout(timer); reject(error) })
})
const localId = job => `${job.start}-${job.end}-${job.total}`
const sha256 = async bytes => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('')

async function openLocal(path, budget) {
  const pathname = path.split('?')[0]
  const index = await caches.open(LOCAL_INDEX)
  const discs = []
  for (const name of await caches.keys()) {
    if (!name.startsWith(LOCAL_PREFIX)) continue
    const disc = name.slice(LOCAL_PREFIX.length)
    const entry = LOCAL_ORIGIN + encodeURIComponent(disc)
    // 同一路径换了 romv，旧的一份再也用不上。
    if (disc !== path && disc.split('?')[0] === pathname) {
      await caches.delete(name)
      await index.delete(entry)
      continue
    }
    const keys = await (await caches.open(name)).keys()
    const used = Number(await (await index.match(entry))?.text()) || 0
    discs.push({ name, disc, entry, used, bytes: keys.length * LOCAL_BLOCK_BYTES, keys })
  }
  let total = discs.reduce((sum, item) => sum + item.bytes, 0)
  const estimate = await navigator.storage?.estimate?.().catch(() => null)
  // 最多占剩余配额的一半，给 ROM 缓存和存档留地方。
  if (estimate?.quota) budget = Math.min(budget, total + Math.max(0, estimate.quota - (estimate.usage || 0)) / 2)
  const own = discs.find(item => item.disc === path)
  // 先淘汰最久没玩的镜像，给这一局腾出半份预算；自己的块从不淘汰，装不下就不再写（最早写进去的正是开局要用的）。
  for (const item of discs.filter(item => item !== own).sort((a, b) => a.used - b.used)) {
    if (total + Math.max(0, budget / 2 - (own?.bytes || 0)) <= budget) break
    await caches.delete(item.name)
    await index.delete(item.entry)
    total -= item.bytes
  }
  const cache = await caches.open(LOCAL_PREFIX + path)
  await index.put(LOCAL_ORIGIN + encodeURIComponent(path), new Response(String(Date.now())))
  return { cache, left: budget - total, have: (own?.keys || []).map(request => request.url.slice(LOCAL_ORIGIN.length)) }
}

function startLocal(path, budget) {
  if (!path || !(budget > 0) || typeof caches === 'undefined' || !globalThis.crypto?.subtle) return
  local.ready = deadline(openLocal(path, budget), LOCAL_TIMEOUT_MS).then(opened => {
    local.cache = opened.cache
    local.left = opened.left
    for (const id of opened.have) {
      if (id.endsWith(PARTIAL)) local.partial.add(id.slice(0, -PARTIAL.length))
      else local.have.add(id)
    }
  }).catch(() => {}).finally(() => { local.ready = null })
}

/** 命中返回 true，并把字节和响应头放进 task；否则返回 false 走网络。 */
async function readLocal(task) {
  if (local.ready) await local.ready
  const id = localId(task.job)
  const writing = local.writing.get(id)
  if (writing) {
    task.bytes.set(writing.bytes)
    task.rawHeaders = writing.rawHeaders
  } else {
    if (!local.cache || !local.have.has(id) || task.received > 0) return false
    try {
      const response = await deadline(local.cache.match(LOCAL_ORIGIN + id), LOCAL_TIMEOUT_MS)
      if (!response) throw new Error('缓存已被清理')
      const bytes = new Uint8Array(await deadline(response.arrayBuffer(), LOCAL_TIMEOUT_MS))
      if (bytes.byteLength !== task.bytes.byteLength || await sha256(bytes) !== response.headers.get('x-sha256')) throw new Error('缓存内容损坏')
      // 等缓存的这段时间任务可能已被取消，缓冲区归核心线程所有，不能再写。
      if (task.settled || task.controller.signal.aborted) return false
      task.bytes.set(bytes)
      task.rawHeaders = decodeURIComponent(response.headers.get('x-raw-headers') || '')
    } catch (error) {
      local.have.delete(id)
      if (error?.message === '本地缓存超时') local.cache = null
      else void local.cache?.delete(LOCAL_ORIGIN + id).catch(() => {})
      return false
    }
  }
  cover(task, 0, task.bytes.byteLength)
  task.fromLocal = true
  stats.localHits++
  return true
}

let localWrites = Promise.resolve()
/** 半块也存：慢线路上很多块只来得及下急用的部分，下次打开从这里接着补。 */
function writePartial(task) {
  const id = localId(task.job)
  if (!local.cache || !task.pinned || !task.observed || task.settled || local.have.has(id) || local.writing.has(id) ||
    task.received < PARTIAL_MIN_BYTES || task.received <= (task.saved || 0) || !responseHasValidator(task.rawHeaders)) return
  const have = task.have.map(range => [...range])
  const bytes = new Uint8Array(task.received)
  // 覆盖写：只多占新增的那些字节。
  const grown = bytes.byteLength - (task.saved || 0)
  if (local.left < grown) return
  local.left -= grown
  task.saved = bytes.byteLength
  let at = 0
  for (const [from, to] of have) { bytes.set(task.bytes.subarray(from, to), at); at += to - from }
  const { rawHeaders } = task
  localWrites = localWrites.then(async () => {
    // 排队期间整块可能已经写好了。
    if (!local.cache || local.have.has(id)) return
    await local.cache.put(LOCAL_ORIGIN + id + PARTIAL, new Response(bytes, { headers: { 'x-sha256': await sha256(bytes),
      'x-raw-headers': encodeURIComponent(rawHeaders), 'x-have': JSON.stringify(have), 'content-length': String(bytes.byteLength) } }))
    local.partial.add(id)
  }).catch(() => { local.left = 0 })
}

/** 把上次存的半块放回来；只补缺的部分。读不出或对不上就当没有。 */
async function readPartial(task) {
  const id = localId(task.job)
  if (!local.cache || !local.partial.has(id) || task.received > 0) return
  local.partial.delete(id)
  try {
    const response = await deadline(local.cache.match(LOCAL_ORIGIN + id + PARTIAL), LOCAL_TIMEOUT_MS)
    if (!response) return
    const bytes = new Uint8Array(await deadline(response.arrayBuffer(), LOCAL_TIMEOUT_MS))
    const have = JSON.parse(response.headers.get('x-have') || '[]')
    const rawHeaders = decodeURIComponent(response.headers.get('x-raw-headers') || '')
    let size = 0
    for (const [from, to] of have) {
      if (!(from >= 0 && to > from && to <= task.bytes.byteLength)) throw new Error('区间不对')
      size += to - from
    }
    if (size !== bytes.byteLength || !responseHasValidator(rawHeaders) || await sha256(bytes) !== response.headers.get('x-sha256')) throw new Error('缓存内容损坏')
    if (task.settled || task.controller.signal.aborted || task.received > 0) return
    let at = 0
    for (const [from, to] of have) { task.bytes.set(bytes.subarray(at, at + to - from), from); cover(task, from, to); at += to - from }
    const value = name => new RegExp('^' + name + ':\\s*(.*)$', 'im').exec(rawHeaders)?.[1]?.trim() || ''
    task.rawHeaders = rawHeaders
    task.etag = value('etag')
    task.modified = value('last-modified')
    task.observed = true
    task.saved = size
    stats.localPartials++
    serveEarly(task)
  } catch (error) {
    if (error?.message === '本地缓存超时') local.cache = null
    else void local.cache?.delete(LOCAL_ORIGIN + id + PARTIAL).catch(() => {})
  }
}

function writeLocal(task) {
  const id = localId(task.job)
  if (!local.cache || task.fromLocal || !task.pinned || local.have.has(id) || local.writing.has(id) || !responseHasValidator(task.rawHeaders)) return
  const size = task.bytes.byteLength
  if (local.left < size) return
  local.left -= size
  // Response 和 digest 不收共享内存；同时也和核心线程正在用的缓冲区脱钩。
  const entry = { bytes: new Uint8Array(task.bytes), rawHeaders: task.rawHeaders }
  local.writing.set(id, entry)
  localWrites = localWrites.then(async () => {
    if (!local.cache) return
    const headers = { 'x-sha256': await sha256(entry.bytes), 'x-raw-headers': encodeURIComponent(entry.rawHeaders), 'content-length': String(size) }
    await local.cache.put(LOCAL_ORIGIN + id, new Response(entry.bytes, { headers }))
    local.have.add(id)
    if (local.partial.delete(id) || task.saved) await local.cache.delete(LOCAL_ORIGIN + id + PARTIAL)
    stats.localWrites++
    stats.localBytes += size
  }).catch(() => { local.left = 0 }).finally(() => { local.writing.delete(id) })
}

function validRange(value, start, end, total) {
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(String(value || '').trim())
  return Boolean(match && Number(match[1]) === start && Number(match[2]) === end && Number(match[3]) === total)
}

/** 钉了 romv 且在本局线路表里的盘块：换线路、带不带校验头都是同一份字节，用同一个键。 */
const isPinned = job => job.sendValidators === false && pinnedUrl(job.url) && routes.includes(job.url)

/** 合并后的请求仍按各自带的校验器验收；不符就当失败，交回核心原生读取。 */
function accepts(client, rawHeaders) {
  const value = name => new RegExp('^' + name + ':\\s*(.*)$', 'im').exec(rawHeaders || '')?.[1]?.trim() || ''
  return (!client.ifMatch || value('etag') === client.ifMatch) &&
    (!client.ifUnmodifiedSince || value('last-modified') === client.ifUnmodifiedSince)
}

function sharedKey(job) {
  if (isPinned(job)) return ['pinned', objectPath(job.url), job.start, job.end, job.total].join('\n')
  return [job.url, job.start, job.end, job.total, job.ifMatch || '', job.ifUnmodifiedSince || '',
    job.sendValidators === false ? 'pinned' : 'validated'].join('\n')
}

function notifyClient(task, client, succeeded) {
  if (succeeded && !accepts(client, task.rawHeaders)) succeeded = false
  if (succeeded && client.bytes.buffer !== task.bytes.buffer) client.bytes.set(client.to ? task.bytes.subarray(client.from, client.to) : task.bytes)
  if (succeeded && client.state.buffer.byteLength > 8) {
    const metadata = new TextEncoder().encode(task.rawHeaders || '')
    const target = new Uint8Array(client.state.buffer, 8)
    if (metadata.byteLength < target.byteLength) {
      target.set(metadata)
      target[metadata.byteLength] = 0
    }
  }
  Atomics.store(client.state, 0, succeeded ? 1 : 2)
  Atomics.notify(client.state, 0)
  try { client.port.postMessage({ type: 'done', id: client.id, key: client.key }) } catch { /* 线程可能已经退出。 */ }
}

function removeCompleted(key) {
  const item = completed.get(key)
  if (!item) return
  completed.delete(key)
  completedBytes -= item.bytes.byteLength
}

function protectDemand(key) {
  const item = completed.get(key)
  if (!item) return
  item.demanded = true
  // 正式读过的块保留一半缓存预算，随机回读时不被顺序预读挤走。
  let protectedBytes = 0
  let protectedBlocks = 0
  for (const entry of completed.values()) if (entry.demanded) {
    protectedBytes += entry.bytes.byteLength
    protectedBlocks++
  }
  for (const entry of completed.values()) {
    if (protectedBytes <= MAX_COMPLETED_BYTES / 2 && protectedBlocks <= MAX_COMPLETED_BLOCKS / 2) break
    if (!entry.demanded) continue
    entry.demanded = false
    protectedBytes -= entry.bytes.byteLength
    protectedBlocks--
  }
}

function remember(task) {
  // 没有版本或响应校验器的对象可能被原地替换，不能跨请求复用。
  const job = task.job
  const pinned = job.sendValidators === false && /[?&]romv=[^&#]+/.test(job.url) &&
    (responseHasValidator(task.rawHeaders))
  if (!job.ifMatch && !job.ifUnmodifiedSince && !pinned) return
  writeLocal(task)
  if (task.bytes.byteLength > MAX_COMPLETED_BYTES) return
  // 还没用上的热点块最多占一半内存；多出来的已经在写本地缓存，用时再读回来。
  if (task.hot && !task.demanded && local.writing.has(localId(job)) && unclaimedHotBytes() >= MAX_COMPLETED_BYTES / 2) return
  removeCompleted(task.sharedKey)
  completed.set(task.sharedKey, { bytes: task.bytes, rawHeaders: task.rawHeaders, demanded: task.demanded,
    fill: task.fill && !task.demanded, hot: task.hot && !task.demanded })
  completedBytes += task.bytes.byteLength
  if (task.demanded) protectDemand(task.sharedKey)
  while (completedBytes > MAX_COMPLETED_BYTES || completed.size > MAX_COMPLETED_BLOCKS) {
    const cold = [...completed].find(([, entry]) => !entry.demanded && !entry.hot)
    removeCompleted(cold?.[0] ?? completed.keys().next().value)
  }
}

function responseHasValidator(raw) {
  const lines = String(raw || '').split('\r\n')
  const etag = lines.find(line => /^etag:/i.test(line))?.slice(5).trim() || ''
  const modified = lines.find(line => /^last-modified:/i.test(line))?.slice(14).trim() || ''
  return Boolean((etag && !/^W\//i.test(etag)) || modified)
}

function settle(task, succeeded) {
  if (task.settled) return
  task.settled = true
  clearTimeout(task.timeout)
  clearTimeout(task.heartbeat)
  demandQueue.delete(task)
  prefetchQueue.delete(task)
  if (jobsByKey.get(task.sharedKey) === task) jobsByKey.delete(task.sharedKey)
  if (succeeded && (task.clients.size || task.fill || task.hot || task.keep)) remember(task)
  for (const client of task.clients.values()) {
    jobsById.delete(client.id)
    notifyClient(task, client, succeeded)
  }
  task.clients.clear()
}

function heartbeat(task) {
  clearTimeout(task.heartbeat)
  if (task.settled) return
  for (const client of task.clients.values()) {
    if (client.progress && client.progress.length > 1) Atomics.add(client.progress, 1, 1)
  }
  task.heartbeat = setTimeout(() => heartbeat(task), 2_000)
}

function updateTimeout(task, timeoutMs) {
  const next = Math.min(MAX_TIMEOUT_MS, Math.max(task.timeoutMs, MIN_TIMEOUT_MS, Number(timeoutMs) || MIN_TIMEOUT_MS))
  if (next === task.timeoutMs && task.timeout) return
  task.timeoutMs = next
  clearTimeout(task.timeout)
  task.timeout = setTimeout(() => task.controller.abort(), next)
}

const pinnedUrl = url => /[?&]romv=[^&#]+/.test(url)
const objectPath = url => { try { const u = new URL(url); return u.pathname + u.search } catch { return '' } }

/** 只有路径与 romv 完全相同的地址才算同一份镜像；外链或没有 romv 的盘仍只走原地址。 */
function routesFor(job) {
  if (!pinnedUrl(job.url) || !routes.includes(job.url)) return [job.url]
  const path = objectPath(job.url)
  return routes.filter(url => pinnedUrl(url) && objectPath(url) === path)
}

function statFor(url) {
  let stat = routeStats.get(url)
  if (!stat) routeStats.set(url, stat = { rate: 0, ttfb: 0, fails: 0, openUntil: 0, bytes: 0, ms: 0 })
  return stat
}

/** 取完 bytes 预计要多久（毫秒）；没有样本返回 0 */
const estimateMs = (stat, bytes) => stat.rate ? stat.ttfb + bytes / stat.rate : 0

function chooseRoute(urls, excluded, bytes, explore) {
  const now = Date.now()
  const left = urls.filter(url => !excluded.has(url))
  const usable = left.filter(url => statFor(url).openUntil <= now)
  const pool = usable.length ? usable : left
  let best = pool[0]
  for (const url of pool.slice(1)) {
    const current = estimateMs(statFor(best), bytes)
    const other = estimateMs(statFor(url), bytes)
    // 已知线路明显更快才换；测过且够快的优先于没测过的；已选线路偏慢时只让投机请求去试没测过的线路。
    const better = current && other ? other * 1.3 < current
      : other ? other < 2_500
        : explore && current > 2_500
    if (better) best = url
  }
  return best
}

function recordLeg(leg, lost = false) {
  const stat = statFor(leg.url)
  const waited = Date.now() - leg.startedAt
  // 输给对冲的慢线路常常连 64KB 都没收到；不记下来，它就一直是「没测过」，每一块都还从它开始。
  if (lost && waited >= HEDGE_SAMPLE_MS && leg.got < MIN_RATE_SAMPLE_BYTES) {
    stat.ttfb = (leg.headersAt || Date.now()) - leg.startedAt
    stat.rate = Math.max(1, leg.got / waited)
    return
  }
  if (!leg.headersAt) return
  const ttfb = leg.headersAt - leg.startedAt
  stat.ttfb = stat.ttfb ? stat.ttfb * 0.6 + ttfb * 0.4 : ttfb
  const elapsed = Math.max(1, Date.now() - leg.headersAt)
  // 几毫秒就到齐的是浏览器磁盘缓存，不代表线路速度。
  if (leg.got < MIN_RATE_SAMPLE_BYTES || elapsed < 20) return
  const rate = leg.got / elapsed
  // 大幅降速立即跟随，别让旧的高速记录继续误导后面的块。
  stat.rate = stat.rate && rate > stat.rate / 4 ? stat.rate * 0.6 + rate * 0.4 : rate
  stat.bytes += leg.got
  stat.ms += elapsed
}

function recordRouteFailure(url) {
  const stat = statFor(url)
  stat.fails++
  stat.openUntil = Date.now() + Math.min(300_000, 15_000 * 2 ** Math.min(5, stat.fails - 1))
}

class RangeMismatch extends Error {
  constructor(kind) { super('Range 响应不匹配 ' + kind); this.kind = kind }
}

const strongEtag = etag => Boolean(etag && !/^W\//i.test(etag))

/** 已收到的字节区间（互不相交、按位置排序）。急用的位置可能在块中间，所以不能只记一个长度。 */
function cover(task, from, to) {
  const merged = []
  for (const range of task.have) {
    if (range[1] < from || range[0] > to) merged.push(range)
    else { from = Math.min(from, range[0]); to = Math.max(to, range[1]) }
  }
  merged.push([from, to])
  task.have = merged.sort((a, b) => a[0] - b[0])
  task.received = task.have.reduce((sum, range) => sum + range[1] - range[0], 0)
}
const covered = (task, from, to) => task.have.some(range => range[0] <= from && range[1] >= to)

/** position 所在或之后的第一段缺口；已经全到齐返回 null。 */
function gapAt(task, position) {
  let from = position
  for (const range of task.have) if (range[0] <= from && range[1] > from) from = range[1]
  if (from >= task.bytes.byteLength) return null
  const next = task.have.find(range => range[0] > from)
  return [from, next ? next[0] : task.bytes.byteLength]
}

/** 从 from 处重新发请求，是否比等前面 distance 字节下完更快。 */
function worthJump(task, distance) {
  if (!task.pinned || distance < PIVOT_MIN_BYTES) return false
  const rate = Math.max(0, ...routesFor(task.job).map(url => statFor(url).rate))
  return !rate || distance / rate > PIVOT_MIN_WAIT_MS
}

/** 下一段该下哪里：先补有人在等的，再接着刚才的位置往后，最后补前面。 */
function nextGap(task) {
  for (const client of task.clients.values()) {
    if (!client.to || covered(task, client.from, client.to)) continue
    const wanted = gapAt(task, client.from)
    let start = 0
    for (const range of task.have) if (range[1] <= wanted[0]) start = range[1]
    return start < wanted[0] && !worthJump(task, wanted[0] - start) ? [start, wanted[1]] : wanted
  }
  return gapAt(task, task.cursor) || gapAt(task, 0)
}

/** 核心报过这次读盘还要用到哪里：那一段到齐之前不让路。 */
function noteUntil(task, message) {
  if (!Number.isSafeInteger(message.until) || !Number.isSafeInteger(message.needStart)) return
  const to = Math.min(task.bytes.byteLength, message.until - message.start)
  const from = message.needStart - message.start
  if (from >= 0 && to > from) task.hold = [from, to]
}

/** 急用的一段已经到齐就立刻交付；同一块剩下的转成可暂停的后台下载。 */
function serveEarly(task) {
  if (!task.observed) return
  for (const client of [...task.clients.values()]) {
    if (!client.to || !covered(task, client.from, client.to)) continue
    task.clients.delete(client.id)
    jobsById.delete(client.id)
    task.keep = true
    stats.early++
    lastDemandAt = Date.now()
    notifyClient(task, client, true)
  }
  if (task.keep && !task.clients.size && task.demanded && task.pinned && !task.extent && (!task.hold || covered(task, ...task.hold))) {
    task.demanded = false
    task.hot = task.rest = task.hotSlot = true
    updateTimeout(task, MAX_TIMEOUT_MS)
    if (demandQueue.size || hotPending.length) pump()
  }
}

/** 在途的下载离急用的位置还远时，放弃当前这一段、从急用处重新请求；已收的字节都留着。 */
function redirect(task, client) {
  if (!task.started || !client.to || covered(task, client.from, client.to)) return
  const wanted = gapAt(task, client.from)[0]
  if (wanted >= task.cursor && !worthJump(task, wanted - task.cursor)) return
  if (wanted < task.cursor && !worthJump(task, task.bytes.byteLength - task.cursor)) return
  task.turn++
  stats.pivots++
}

async function readLeg(task, leg) {
  while (task.received < task.bytes.byteLength) await readSegment(task, leg, nextGap(task))
}

/** 把一段缺口读进共享缓冲；同一块的几条线路写的是同一份字节。 */
async function readSegment(task, leg, [from, limit]) {
  const job = task.job
  const start = job.start + from
  const last = job.start + limit - 1
  const turn = task.turn
  const resuming = task.received > 0
  task.cursor = from
  const headers = { Range: `bytes=${start}-${last}`, Accept: 'application/octet-stream' }
  if (job.sendValidators !== false) {
    if (job.ifMatch) headers['If-Match'] = job.ifMatch
    if (job.ifUnmodifiedSince) headers['If-Unmodified-Since'] = job.ifUnmodifiedSince
  }
  // 续读必须固定第一次响应的版本，避免把两代光盘拼在一起。
  if (resuming && job.sendValidators !== false) {
    if (strongEtag(task.etag)) headers['If-Match'] = task.etag
    else if (task.modified) headers['If-Unmodified-Since'] = task.modified
  }
  stats.requests++
  if (resuming && !leg.headersAt) stats.resumes++
  // 浏览器的 HTTP 缓存让同一地址的请求排队：前一个没等到响应头，后一个发不出去（最长 20 秒）。
  // 后台下载一旦卡在首包，正式读盘就被它堵住，整局停住。盘块有自己的本地缓存，不需要 HTTP 缓存；
  // 本地缓存不可用时只让唯一在跑的请求用它，后来的仍然绕开。
  const cache = local.cache || active > 1 ? 'no-store' : 'default'
  const response = await fetch(leg.url, { headers, signal: leg.controller.signal, mode: 'cors', cache })
  const etag = response.headers.get('etag') || ''
  const modified = response.headers.get('last-modified') || ''
  const invalid = response.status === 412 ? 'version' : response.status !== 206 ? 'status' :
    !validRange(response.headers.get('content-range'), start, last, job.total) ? 'range' :
    ((job.ifMatch && etag !== job.ifMatch) || (job.ifUnmodifiedSince && modified !== job.ifUnmodifiedSince) ||
      (task.observed && ((task.etag && etag !== task.etag) ||
        (!strongEtag(task.etag) && modified !== task.modified)))) ? 'version' :
      !response.body ? 'body' : ''
  if (invalid) {
    await response.body?.cancel?.().catch(() => {})
    throw new RangeMismatch(invalid)
  }
  leg.lastAt = Date.now()
  leg.headersAt ||= leg.lastAt
  // 等首包的这段时间线路是空的，后台下载照跑；正式读盘的正文到了才让路。
  if (task.demanded) pauseHot(task)
  if (!task.observed) {
    task.observed = true
    task.etag = etag
    task.modified = modified
    task.rawHeaders = `content-range: bytes ${job.start}-${job.end}/${job.total}\r\n` +
      (etag ? `etag: ${etag}\r\n` : '') + (modified ? `last-modified: ${modified}\r\n` : '')
  }
  const reader = response.body.getReader()
  let offset = from
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (offset + value.byteLength > limit) throw new RangeError('Range 响应超出请求范围')
      task.bytes.set(value, offset)
      const known = task.received
      cover(task, offset, offset + value.byteLength)
      offset += value.byteLength
      leg.got += value.byteLength
      leg.lastAt = Date.now()
      stats.bytes += value.byteLength
      if (task.received === known) continue
      task.cursor = offset
      if (hotPending.length && !task.nudged && task.received >= task.bytes.byteLength * HOT_OVERLAP) {
        task.nudged = true
        pump()
      }
      // 等待线程用进度判断代理是否失联，避免 Worker 异常退出后同步等待到长时限。
      for (const client of task.clients.values()) {
        if (client.progress) Atomics.store(client.progress, 0, task.received)
      }
      serveEarly(task)
      if (task.turn !== turn && offset < limit) { await reader.cancel().catch(() => {}); return }
    }
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  }
  if (offset !== limit) throw new Error('Range 响应长度不足')
}

/** 取完一块：坏线路立即换，正式读盘太慢时在另一条线路上从已收字节处接着取，先完成的为准。 */
function transfer(task) {
  const urls = routesFor(task.job)
  const multi = urls.length > 1
  const length = task.bytes.byteLength
  return new Promise((resolve, reject) => {
    const legs = new Set()
    const failed = new Set()
    let attempts = 0
    let hedges = 0
    let finished = false
    let monitor = null
    const finish = (error) => {
      if (finished) return
      finished = true
      clearTimeout(monitor)
      clearTimeout(retryTimer)
      for (const leg of legs) {
        recordLeg(leg, !error)
        leg.controller.abort()
      }
      legs.clear()
      if (error) reject(error)
      else resolve()
    }
    let retryTimer = null
    const start = (url, hedged = false) => {
      const leg = { url, offset: task.received, got: 0, startedAt: Date.now(), headersAt: 0, controller: new AbortController() }
      legs.add(leg)
      attempts++
      readLeg(task, leg).then(() => {
        if (finished) return
        statFor(url).fails = 0
        legs.delete(leg)
        recordLeg(leg)
        if (hedged) {
          stats.hedgeWins++
          // 赢家样本太小时也要留一个估计，否则它仍算「没测过」，下一块又回到慢线路。
          const stat = statFor(url)
          if (!stat.rate) stat.rate = leg.got / Math.max(1, Date.now() - leg.startedAt)
        }
        finish()
      }, (error) => {
        if (finished) return
        legs.delete(leg)
        recordLeg(leg)
        // 404 / 412 是对象的问题，不算线路坏；换线路也不会变好的只有版本变化。
        if (error?.kind === 'version' || error instanceof RangeError) return finish(error)
        failed.add(url)
        if (multi) recordRouteFailure(url)
        if (legs.size) return
        const resumable = task.received > 0 && task.received < length && (strongEtag(task.etag) || task.modified)
        if (task.received > 0 && !resumable) return finish(error)
        const next = multi ? chooseRoute(urls, failed, length - task.received, false) : undefined
        if (next) {
          stats.routeSwitches++
          return start(next)
        }
        if (!resumable || error?.kind || attempts >= Math.max(3, urls.length + 2)) return finish(error)
        // 已收到的正文仍保留；连接建立失败时稍等再续，正文中断则立即续。
        failed.clear()
        const again = multi ? chooseRoute(urls, failed, length - task.received, false) : task.job.url
        if (leg.headersAt) start(again)
        else retryTimer = setTimeout(() => { if (!finished) start(again) }, 150 * (attempts - 1))
      })
    }
    const watch = () => {
      if (finished) return
      monitor = setTimeout(watch, 300)
      if ((!task.demanded && !task.hot) || !legs.size || hedges >= MAX_HEDGES) return
      const remaining = length - task.received
      const alternate = chooseRoute(urls, new Set([...failed, ...[...legs].map(leg => leg.url)]), remaining, false)
      if (!alternate || statFor(alternate).openUntil > Date.now()) return
      const expected = estimateMs(statFor(alternate), remaining)
      const now = Date.now()
      // 在途的每一条都慢才再加一条：前两条可能走的是同一段拥塞线路，第三条才是好的。
      const isSlow = (leg) => {
        if (!leg.headersAt) return now - leg.startedAt > HEDGE_HEADERS_MS
        const elapsed = now - leg.headersAt
        // 平均速率反应不过来的突然停流，按多久没有新字节单独判断。
        return now - leg.lastAt > HEDGE_HEADERS_MS || elapsed > HEDGE_SAMPLE_MS &&
          (length - leg.offset - leg.got) * elapsed / Math.max(1, leg.got) > Math.max(1_500, (expected || 2_000) * 2)
      }
      if (![...legs].every(isSlow)) return
      hedges++
      stats.hedges++
      start(alternate, true)
    }
    task.controller.signal.addEventListener('abort', () => finish(new Error('已取消')), { once: true })
    if (task.controller.signal.aborted) return finish(new Error('已取消'))
    start(chooseRoute(urls, failed, length, !task.demanded))
    if (multi) monitor = setTimeout(watch, 300)
  })
}

async function run(task) {
  try {
    if (!task.pinned || !(local.ready || local.cache) || !await readLocal(task)) {
      if (task.settled) return
      if (task.pinned) await readPartial(task)
      if (task.settled) return
      if (task.received < task.bytes.byteLength) await transfer(task)
    }
    settle(task, true)
  } catch (error) {
    if (task.pausing && !task.settled) {
      // 暂停的热点块保留已收字节和版本，轮到时从断点续；期间被正式读盘要走就直接进正式队列。
      task.controller = new AbortController()
      task.started = false
      if (task.demanded) demandQueue.add(task)
      else {
        if (task.rest) writePartial(task)
        hotPending.unshift(task)
        dropOldRest()
      }
      return
    }
    // 半块永远不交付；由核心的原生读取和重试接管。
    if (task.controller.signal.aborted) stats.cancelled++
    else {
      stats.failures++
      stats.lastFailure = error?.kind ? error.message : '网络或响应正文中断'
    }
    settle(task, false)
  } finally {
    active--
    task.pausing = false
    task.hotSlot = false
    if (task.prefetchSlot) activePrefetch--
    if (task.preempted) preempting--
    if (task.demanded) lastDemandAt = Date.now()
    pump()
    scheduleIdleFill()
  }
}

/** 没下完的半块占着整块内存；慢线路上只留最近用过的几块，最早的放弃。 */
function dropOldRest() {
  const parked = hotPending.filter(task => task.rest)
  for (const task of parked.slice(MAX_PARKED_BLOCKS)) {
    hotPending.splice(hotPending.indexOf(task), 1)
    stats.parkedDropped++
    settle(task, false)
  }
}

function scheduleIdleFill() {
  if (!idleFill || hotPending.length || !recentDemands.length || idleFilled >= IDLE_FILL_MAX_BLOCKS) return
  clearTimeout(idleTimer)
  const wait = Math.max(1, lastDemandAt + IDLE_FILL_DELAY_MS - Date.now())
  idleTimer = setTimeout(startIdleFill, wait)
}

/** 游戏停在对白 / 菜单时，用空闲带宽取最近读过的位置附近的块；一次一块，正式读盘一来就让路。 */
function startIdleFill() {
  // 还有请求在跑时不用管，run() 收尾会重新安排；定时器可能比 Date.now() 早到一两毫秒，直接返回就再也不会预取了。
  if (active || demandQueue.size || prefetchQueue.size) return
  if (Date.now() - lastDemandAt < IDLE_FILL_DELAY_MS) return scheduleIdleFill()
  for (const step of [1, 2, -1, 3, 4]) for (const { job } of recentDemands) {
    const size = job.end - job.start + 1
    const start = job.start + step * size
    if (start < 0 || start >= job.total) continue
    const next = { ...job, start, end: Math.min(job.total, start + size) - 1, priority: 'prefetch' }
    const key = sharedKey(next)
    if (completed.has(key) || jobsByKey.has(key) || idleSeen.has(key)) continue
    idleSeen.add(key)
    idleFilled++
    stats.idleFills++
    const task = { sharedKey: key, job: next, bytes: new Uint8Array(new SharedArrayBuffer(next.end - next.start + 1)),
      controller: new AbortController(), clients: new Map(), timeout: null,
      timeoutMs: Number(job.timeoutMs) || MIN_TIMEOUT_MS, settled: false, started: false, demanded: false, fill: true, pinned: isPinned(next), have: [], cursor: 0, turn: 0, received: 0 }
    jobsByKey.set(key, task)
    prefetchQueue.add(task)
    pump()
    return
  }
}
const idleSeen = new Set()

function noteDemand(job) {
  const index = recentDemands.findIndex(item => item.job.start === job.start && item.job.url === job.url)
  if (index >= 0) recentDemands.splice(index, 1)
  lastDemandAt = Date.now()
  recentDemands.unshift({ job: { url: job.url, start: job.start, end: job.end, total: job.total,
    ifMatch: job.ifMatch, ifUnmodifiedSince: job.ifUnmodifiedSince, sendValidators: job.sendValidators, timeoutMs: job.timeoutMs } })
  if (recentDemands.length > 8) recentDemands.pop()
  // 空闲预取和正式读盘抢带宽就失去意义；除非正式要的就是这一块。
  const wanted = sharedKey(job)
  for (const task of jobsByKey.values()) {
    if (!task.fill || task.demanded || task.sharedKey === wanted || task.clients.size) continue
    idleSeen.delete(task.sharedKey)
    settle(task, false)
    task.controller.abort()
  }
}

function promote(task) {
  // 预读转为正式读取时保留已下载的字节，并立即释放投机配额。
  task.demanded = true
  if (task.prefetchSlot) {
    task.prefetchSlot = false
    activePrefetch--
  }
  const waiting = hotPending.indexOf(task)
  if (waiting >= 0) hotPending.splice(waiting, 1)
  if (waiting >= 0 || prefetchQueue.delete(task)) demandQueue.add(task)
  pump()
}

function unclaimedHotBytes() {
  let bytes = 0
  for (const entry of completed.values()) if (entry.hot) bytes += entry.bytes.byteLength
  return bytes
}

/** 正式读盘要用网络了：除它自己外的热点请求全部暂停。它已经快收完时不必停，正好把下一块的首包等待叠掉。 */
function pauseHot(except) {
  if (except && except.received >= except.bytes.byteLength * HOT_OVERLAP) return
  for (const task of jobsByKey.values()) {
    if (task === except || !task.hotSlot || task.demanded || task.pausing || task.settled) continue
    task.pausing = true
    stats.hotPauses++
    clearTimeout(task.timeout)
    task.timeout = null
    task.controller.abort()
  }
}

/** 记录正式读盘是否还跟着清单走；跑偏太久就放弃剩下的。 */
function noteHotDemand(job, network) {
  demandSeen = true
  if (!hotBlocks.size || job.start === hotLast) return
  hotLast = job.start
  if (hotBlocks.has(job.start)) hotMisses = 0
  else if (network && ++hotMisses >= HOT_MAX_MISSES) {
    for (const task of hotPending.splice(0)) {
      if (task.rest) hotPending.push(task)
      else if (task.sharedKey) settle(task, false)
    }
  }
}

function pumpHot() {
  while (hotPending.length && (hotReady || hotPending[0].rest) && active < MAX_ACTIVE && !demandQueue.size) {
    const next = hotPending[0]
    // 核心还没开始读盘时只取开局必读的几块，别和核心下载抢太多带宽。
    if (!demandSeen && !next.boot && !next.rest) return
    for (const task of jobsByKey.values()) {
      if (task.started && !task.settled && (task.demanded || task.hotSlot) &&
          (task.pausing || task.received < task.bytes.byteLength * HOT_OVERLAP)) return
    }
    const resumed = Boolean(next.sharedKey)
    const key = resumed ? next.sharedKey : sharedKey(next.job)
    if (!resumed && (completed.has(key) || jobsByKey.has(key) || local.have.has(localId(next.job)))) {
      hotPending.shift()
      continue
    }
    if (!next.rest && !local.cache && unclaimedHotBytes() >= MAX_COMPLETED_BYTES / 2) return
    hotPending.shift()
    const task = resumed ? next : { sharedKey: key, job: next.job, boot: next.boot, hot: true, pinned: true,
      bytes: new Uint8Array(new SharedArrayBuffer(next.job.end - next.job.start + 1)), controller: new AbortController(),
      clients: new Map(), timeout: null, timeoutMs: MAX_TIMEOUT_MS, settled: false, started: false, demanded: false, have: [], cursor: 0, turn: 0, received: 0 }
    if (!resumed) stats.hotFetched++
    jobsByKey.set(key, task)
    task.started = task.hotSlot = true
    active++
    stats.peakActive = Math.max(stats.peakActive, active)
    updateTimeout(task, MAX_TIMEOUT_MS)
    void run(task)
  }
}

function configureHot(hot, total) {
  const size = Number(hot?.blockBytes)
  const url = routes.find(pinnedUrl)
  if (!url || !Array.isArray(hot?.blocks) || !(size > 0) || !Number.isSafeInteger(total) || total <= 0) return
  hot.blocks.forEach((block, index) => {
    const start = block * size
    if (!Number.isSafeInteger(start) || start < 0 || start >= total || hotBlocks.has(start)) return
    hotBlocks.add(start)
    hotPending.push({ boot: index < (Number(hot.boot) || 0),
      job: { url, start, end: Math.min(total, start + size) - 1, total, sendValidators: false, priority: 'prefetch' } })
  })
}

/**
 * 核心告诉代理接下来会读到哪里。extent 是这次读盘确定要的块，和正式读盘同级；
 * 其余是按顺序猜的，只排在后面，远处寻道时没开始的直接丢掉。
 */
function aheadBlocks(message) {
  const { url, total, blocks, extent } = message
  const size = Number(message.size)
  if (!Array.isArray(blocks) || !(size > 0) || !Number.isSafeInteger(total) || total <= 0) return
  const wanted = new Set()
  const jobs = blocks.slice(0, 32).filter(start => Number.isSafeInteger(start) && start >= 0 && start < total).map(start => {
    const job = { url, start, end: Math.min(total, start + size) - 1, total, sendValidators: false, priority: 'prefetch', timeoutMs: message.timeoutMs }
    const key = sharedKey(job)
    wanted.add(key)
    return { job, key }
  })
  if (!extent) for (const task of [...prefetchQueue]) if (task.ahead && !task.clients.size && !wanted.has(task.sharedKey)) settle(task, false)
  for (const { job, key } of jobs) {
    if (!isPinned(job) || completed.has(key)) continue
    const running = jobsByKey.get(key)
    if (running) {
      if (extent && !running.demanded) { running.extent = running.keep = true; promote(running) }
      continue
    }
    const task = { sharedKey: key, job, bytes: new Uint8Array(new SharedArrayBuffer(job.end - job.start + 1)),
      controller: new AbortController(), clients: new Map(), timeout: null, timeoutMs: Number(job.timeoutMs) || MIN_TIMEOUT_MS,
      settled: false, started: false, demanded: Boolean(extent), extent: Boolean(extent), ahead: !extent, keep: true, pinned: true, have: [], cursor: 0, turn: 0, received: 0 }
    stats.aheads++
    jobsByKey.set(key, task)
    ;(extent ? demandQueue : prefetchQueue).add(task)
  }
  pump()
}

function pump() {
  // 多个模拟线程同时读盘时，正式请求可能挤在三个预读后面。释放进度最少的投机请求，
  // 让正式读盘先拿到连接。已提升为正式读取的任务不会被中止。
  if (active >= MAX_ACTIVE && demandQueue.size > preempting && !preempting) {
    const candidates = [...jobsByKey.values()].filter(task => task.started && task.prefetchSlot && !task.settled)
    candidates.sort((a, b) => (a.received || 0) - (b.received || 0))
    const victim = candidates[0]
    if (victim) {
      victim.preempted = true
      preempting++
      stats.preemptions++
      // 先移除索引，后来的同范围请求不能加入正在中止的任务。
      settle(victim, false)
      victim.controller.abort()
    }
  }
  // 清单还没取完时，按录下来的顺序取比按「下一块」猜更准；猜测的预读排在它后面。
  const followHot = hotReady && hotPending.length > 0
  while (active < MAX_ACTIVE && (demandQueue.size || (!followHot && prefetchQueue.size && activePrefetch < MAX_PREFETCH_ACTIVE))) {
    const queue = demandQueue.size ? demandQueue : prefetchQueue
    const task = queue.values().next().value
    queue.delete(task)
    if (task.settled || (!task.clients.size && !task.fill && !task.keep)) continue
    task.started = true
    task.prefetchSlot = queue === prefetchQueue
    if (task.prefetchSlot) activePrefetch++
    active++
    stats.peakActive = Math.max(stats.peakActive, active)
    updateTimeout(task, task.timeoutMs)
    void run(task)
  }
  pumpHot()
}

function handle(message, port) {
  if (message?.type === 'stats') {
    port.postMessage({ type: 'stats', stats: { ...stats, active, cachedBytes: completedBytes, cachedBlocks: completed.size,
      routes: [...routeStats].map(([url, stat]) => ({ url, rate: Math.round(stat.rate * 10) / 10, ttfb: Math.round(stat.ttfb),
        fails: stat.fails, bytes: stat.bytes, ms: stat.ms })) } })
    return
  }
  if (message?.type === 'ping') {
    port.postMessage({ type: 'ready', id: message.id })
    return
  }
  if (message?.type === 'promote') {
    const client = jobsById.get(message.id)
    if (!client || client.port !== port) return
    const task = client.task
    promote(task)
    return
  }
  if (message?.type === 'cancel') {
    const client = jobsById.get(message.id)
    if (!client || client.port !== port) return
    jobsById.delete(client.id)
    const task = client.task
    task.clients.delete(client.id)
    if (!task.clients.size) {
      // 先移除索引，避免新请求加入正在取消的旧任务。
      settle(task, false)
      task.controller.abort()
    }
    return
  }
  if (message?.type === 'ahead') { aheadBlocks(message); return }
  if (message?.type !== 'fetch') return
  const state = new Int32Array(message.state)
  const bytes = new Uint8Array(message.bytes)
  const length = message.end - message.start + 1
  // 只急用块里的一段：整块照样下载和缓存，但这一段到齐就交付。
  const partial = Number.isSafeInteger(message.needStart)
  if (!message.id || !message.key || !message.url ||
      !Number.isSafeInteger(message.start) || message.start < 0 || !Number.isSafeInteger(message.end) ||
      !Number.isSafeInteger(message.total) || message.end >= message.total ||
      length <= 0 || bytes.byteLength !== (partial ? message.needEnd - message.needStart + 1 : length) || state.length < 1 ||
      (partial && (!Number.isSafeInteger(message.needEnd) || message.needStart < message.start || message.needEnd > message.end || message.needEnd < message.needStart))) {
    Atomics.store(state, 0, 2)
    Atomics.notify(state, 0)
    return
  }
  // 接手确认必须先于排队和缓存命中，等待方才能区分代理未启动与正在下载。
  Atomics.store(state, 0, -1)
  Atomics.notify(state, 0)
  const client = { id: message.id, key: message.key, port, bytes, state, task: null,
    from: partial ? message.needStart - message.start : 0, to: partial ? message.needEnd - message.start + 1 : 0,
    ifMatch: message.ifMatch, ifUnmodifiedSince: message.ifUnmodifiedSince,
    progress: message.progress instanceof SharedArrayBuffer && message.progress.byteLength >= 4
      ? new Int32Array(message.progress, 0, Math.floor(message.progress.byteLength / 4)) : null }
  const key = sharedKey(message)
  if (message.priority !== 'prefetch') {
    noteDemand(message)
    scheduleIdleFill()
  }
  const demand = message.priority !== 'prefetch'
  const hit = completed.get(key)
  if (hit) {
    if (demand) noteHotDemand(message, false)
    // 最近使用的块移到末尾，供后续 pthread 直接复制。
    completed.delete(key)
    completed.set(key, hit)
    if (message.priority !== 'prefetch') {
      if (hit.fill) { hit.fill = false; stats.idleHits++ }
      if (hit.hot) { hit.hot = false; stats.hotHits++ }
      if (hotPending.length) pump()
      protectDemand(key)
    }
    stats.cacheHits++
    if (state.length > 1) Atomics.store(state, 1, -1)
    notifyClient(hit, client, true)
    return
  }
  let task = jobsByKey.get(key)
  if (task) {
    stats.joins++
    Atomics.add(state, 1, 1)
    client.task = task
    task.clients.set(client.id, client)
    jobsById.set(client.id, client)
    const timeoutMs = Math.max(task.timeoutMs, Number(message.timeoutMs) || MIN_TIMEOUT_MS)
    if (task.started) updateTimeout(task, timeoutMs)
    else task.timeoutMs = timeoutMs
    if (!task.heartbeat) heartbeat(task)
    if (demand) noteUntil(task, message)
    if (partial && demand) redirect(task, client)
    if (partial && task.received) {
      // 这一段可能早就到了，只是整块还没下完；不必打断别的下载。
      const ready = task.clients.size
      serveEarly(task)
      if (task.clients.size < ready && !task.clients.has(client.id)) { noteHotDemand(message, false); return }
    }
    if (demand) {
      if (task.hot && !task.rest && !task.demanded) stats.hotHits++
      noteHotDemand(message, true)
      if (task.observed) pauseHot(task)
      promote(task)
    }
    return
  }
  task = { sharedKey: key, job: message, bytes: partial ? new Uint8Array(new SharedArrayBuffer(length)) : bytes, controller: new AbortController(),
    clients: new Map(), timeout: null, timeoutMs: Number(message.timeoutMs) || MIN_TIMEOUT_MS,
    settled: false, started: false, demanded: demand, pinned: isPinned(message), have: [], cursor: 0, turn: 0, received: 0 }
  client.task = task
  task.clients.set(client.id, client)
  jobsById.set(client.id, client)
  jobsByKey.set(key, task)
  heartbeat(task)
  if (demand) {
    noteUntil(task, message)
    const onDisk = task.pinned && (local.have.has(localId(message)) || local.writing.has(localId(message)))
    noteHotDemand(message, !onDisk)
  }
  ;(message.priority === 'prefetch' ? prefetchQueue : demandQueue).add(task)
  // 同一轮消息中的正式请求有机会先于投机请求进入队列。
  pump()
}

function connect(port) {
  port.onmessage = ({ data }) => handle(data, port)
  port.start?.()
  port.postMessage({ type: 'ready' })
}

if ('onconnect' in self) {
  self.onconnect = ({ ports }) => { for (const port of ports || []) connect(port) }
} else {
  self.onmessage = ({ data }) => {
    if (data?.cmd === 'connect' && data.port) { connect(data.port); return }
    if (data?.cmd === 'configure') {
      routes = Array.isArray(data.urls) ? [...new Set(data.urls.filter(url => typeof url === 'string' && /^https?:\/\//i.test(url)))] : []
      MAX_COMPLETED_BYTES = Math.min(MAX_CONFIGURED_COMPLETED_BYTES, Math.max(DEFAULT_COMPLETED_BYTES, Number(data.cacheBytes) || 0))
      idleFill = data.idleFill === true
      const pinned = routes.find(pinnedUrl)
      if (pinned) startLocal(objectPath(pinned), Number(data.localBytes) || 0)
      configureHot(data.hot, Number(data.total))
      // 先知道本地已有哪些块，再决定清单里还要下哪些。
      if (hotPending.length) void Promise.resolve(local.ready).then(() => { hotReady = true; pump() })
      return
    }
    handle(data, self)
  }
  postMessage({ type: 'ready' })
}
