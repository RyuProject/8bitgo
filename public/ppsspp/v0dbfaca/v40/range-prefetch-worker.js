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
  hedges: 0, hedgeWins: 0, routeSwitches: 0, idleFills: 0, idleHits: 0 }

function validRange(value, start, end, total) {
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(String(value || '').trim())
  return Boolean(match && Number(match[1]) === start && Number(match[2]) === end && Number(match[3]) === total)
}

function sharedKey(job) {
  return [job.url, job.start, job.end, job.total, job.ifMatch || '', job.ifUnmodifiedSince || '',
    job.sendValidators === false ? 'pinned' : 'validated'].join('\n')
}

function notifyClient(task, client, succeeded) {
  if (succeeded && client.bytes.buffer !== task.bytes.buffer) client.bytes.set(task.bytes)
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
  if (task.bytes.byteLength > MAX_COMPLETED_BYTES) return
  removeCompleted(task.sharedKey)
  completed.set(task.sharedKey, { bytes: task.bytes, rawHeaders: task.rawHeaders, demanded: task.demanded, fill: task.fill && !task.demanded })
  completedBytes += task.bytes.byteLength
  if (task.demanded) protectDemand(task.sharedKey)
  while (completedBytes > MAX_COMPLETED_BYTES || completed.size > MAX_COMPLETED_BLOCKS) {
    const cold = [...completed].find(([, entry]) => !entry.demanded)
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
  if (succeeded && (task.clients.size || task.fill)) remember(task)
  for (const client of task.clients.values()) {
    jobsById.delete(client.id)
    notifyClient(task, client, succeeded)
  }
  task.clients.clear()
}

function heartbeat(task) {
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

/** 从 offset 开始把这一块剩下的字节读进共享缓冲；同一块的几条线路写的是同一份字节。 */
async function readLeg(task, leg) {
  const job = task.job
  const start = job.start + leg.offset
  const headers = { Range: `bytes=${start}-${job.end}`, Accept: 'application/octet-stream' }
  if (job.sendValidators !== false) {
    if (job.ifMatch) headers['If-Match'] = job.ifMatch
    if (job.ifUnmodifiedSince) headers['If-Unmodified-Since'] = job.ifUnmodifiedSince
  }
  // 续读必须固定第一次响应的版本，避免把两代光盘拼在一起。
  if (leg.offset > 0 && job.sendValidators !== false) {
    if (strongEtag(task.etag)) headers['If-Match'] = task.etag
    else if (task.modified) headers['If-Unmodified-Since'] = task.modified
  }
  stats.requests++
  if (leg.offset > 0) stats.resumes++
  const response = await fetch(leg.url, { headers, signal: leg.controller.signal, mode: 'cors' })
  const etag = response.headers.get('etag') || ''
  const modified = response.headers.get('last-modified') || ''
  const invalid = response.status === 412 ? 'version' : response.status !== 206 ? 'status' :
    !validRange(response.headers.get('content-range'), start, job.end, job.total) ? 'range' :
    ((job.ifMatch && etag !== job.ifMatch) || (job.ifUnmodifiedSince && modified !== job.ifUnmodifiedSince) ||
      (task.observed && ((task.etag && etag !== task.etag) ||
        (!strongEtag(task.etag) && modified !== task.modified)))) ? 'version' :
      !response.body ? 'body' : ''
  if (invalid) {
    await response.body?.cancel?.().catch(() => {})
    throw new RangeMismatch(invalid)
  }
  leg.headersAt = leg.lastAt = Date.now()
  if (!task.observed) {
    task.observed = true
    task.etag = etag
    task.modified = modified
    task.rawHeaders = `content-range: bytes ${job.start}-${job.end}/${job.total}\r\n` +
      (etag ? `etag: ${etag}\r\n` : '') + (modified ? `last-modified: ${modified}\r\n` : '')
  }
  const reader = response.body.getReader()
  let offset = leg.offset
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (offset + value.byteLength > task.bytes.byteLength) throw new RangeError('Range 响应超出请求范围')
      task.bytes.set(value, offset)
      offset += value.byteLength
      leg.got += value.byteLength
      leg.lastAt = Date.now()
      stats.bytes += value.byteLength
      if (offset <= task.received) continue
      task.received = offset
      // 等待线程用进度判断代理是否失联，避免 Worker 异常退出后同步等待到长时限。
      for (const client of task.clients.values()) {
        if (client.progress) Atomics.store(client.progress, 0, offset)
      }
    }
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  }
  if (offset !== task.bytes.byteLength) throw new Error('Range 响应长度不足')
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
      if (!task.demanded || !legs.size || hedges >= MAX_HEDGES) return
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
    await transfer(task)
    settle(task, true)
  } catch (error) {
    // 半块永远不交付；由核心的原生读取和重试接管。
    if (task.controller.signal.aborted) stats.cancelled++
    else {
      stats.failures++
      stats.lastFailure = error?.kind ? error.message : '网络或响应正文中断'
    }
    settle(task, false)
  } finally {
    active--
    if (task.prefetchSlot) activePrefetch--
    if (task.preempted) preempting--
    if (task.demanded) lastDemandAt = Date.now()
    pump()
    scheduleIdleFill()
  }
}

function scheduleIdleFill() {
  if (!idleFill || !recentDemands.length || idleFilled >= IDLE_FILL_MAX_BLOCKS) return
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
      timeoutMs: Number(job.timeoutMs) || MIN_TIMEOUT_MS, settled: false, started: false, demanded: false, fill: true, received: 0 }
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
  if (prefetchQueue.delete(task)) demandQueue.add(task)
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
  while (active < MAX_ACTIVE && (demandQueue.size || (prefetchQueue.size && activePrefetch < MAX_PREFETCH_ACTIVE))) {
    const queue = demandQueue.size ? demandQueue : prefetchQueue
    const task = queue.values().next().value
    queue.delete(task)
    if (task.settled || (!task.clients.size && !task.fill)) continue
    task.started = true
    task.prefetchSlot = queue === prefetchQueue
    if (task.prefetchSlot) activePrefetch++
    active++
    stats.peakActive = Math.max(stats.peakActive, active)
    updateTimeout(task, task.timeoutMs)
    void run(task)
  }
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
  if (message?.type !== 'fetch') return
  const state = new Int32Array(message.state)
  const bytes = new Uint8Array(message.bytes)
  const length = message.end - message.start + 1
  if (!message.id || !message.key || !message.url ||
      !Number.isSafeInteger(message.start) || message.start < 0 || !Number.isSafeInteger(message.end) ||
      !Number.isSafeInteger(message.total) || message.end >= message.total ||
      length <= 0 || bytes.byteLength !== length || state.length < 1) {
    Atomics.store(state, 0, 2)
    Atomics.notify(state, 0)
    return
  }
  // 接手确认必须先于排队和缓存命中，等待方才能区分代理未启动与正在下载。
  Atomics.store(state, 0, -1)
  Atomics.notify(state, 0)
  const client = { id: message.id, key: message.key, port, bytes, state, task: null,
    progress: message.progress instanceof SharedArrayBuffer && message.progress.byteLength >= 4
      ? new Int32Array(message.progress, 0, Math.floor(message.progress.byteLength / 4)) : null }
  const key = sharedKey(message)
  if (message.priority !== 'prefetch') {
    noteDemand(message)
    scheduleIdleFill()
  }
  const hit = completed.get(key)
  if (hit) {
    // 最近使用的块移到末尾，供后续 pthread 直接复制。
    completed.delete(key)
    completed.set(key, hit)
    if (message.priority !== 'prefetch') {
      if (hit.fill) { hit.fill = false; stats.idleHits++ }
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
    if (message.priority !== 'prefetch') promote(task)
    return
  }
  task = { sharedKey: key, job: message, bytes, controller: new AbortController(),
    clients: new Map(), timeout: null, timeoutMs: Number(message.timeoutMs) || MIN_TIMEOUT_MS,
    settled: false, started: false, demanded: message.priority !== 'prefetch', received: 0 }
  client.task = task
  task.clients.set(client.id, client)
  jobsById.set(client.id, client)
  jobsByKey.set(key, task)
  heartbeat(task)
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
      return
    }
    handle(data, self)
  }
  postMessage({ type: 'ready' })
}
