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
const MAX_COMPLETED_BYTES = 32 * 1024 * 1024
const MAX_COMPLETED_BLOCKS = 64
let completedBytes = 0
let active = 0
let activePrefetch = 0
let preempting = 0
const stats = { requests: 0, cacheHits: 0, joins: 0, resumes: 0, bytes: 0, failures: 0, cancelled: 0, peakActive: 0, preemptions: 0 }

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
  completed.set(task.sharedKey, { bytes: task.bytes, rawHeaders: task.rawHeaders, demanded: task.demanded })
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
  if (succeeded && task.clients.size) remember(task)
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

async function run(task) {
  const job = task.job
  let offset = 0
  let observedEtag = ''
  let observedModified = ''
  try {
    for (let attempt = 0; ; attempt++) {
      const start = job.start + offset
      const headers = { Range: `bytes=${start}-${job.end}`, Accept: 'application/octet-stream' }
      if (job.sendValidators !== false) {
        if (job.ifMatch) headers['If-Match'] = job.ifMatch
        if (job.ifUnmodifiedSince) headers['If-Unmodified-Since'] = job.ifUnmodifiedSince
      }
      // 续读必须固定第一次响应的版本，避免把两代光盘拼在一起。
      if (offset > 0 && job.sendValidators !== false) {
        if (observedEtag && !/^W\//i.test(observedEtag)) headers['If-Match'] = observedEtag
        else if (observedModified) headers['If-Unmodified-Since'] = observedModified
      }
      let response
      try {
        stats.requests++
        if (offset > 0) stats.resumes++
        response = await fetch(job.url, { headers, signal: task.controller.signal, mode: 'cors' })
      } catch (error) {
        // 已收到的正文仍保留；续读连接建立失败时只重试剩余范围。
        if (!offset || attempt >= 2 || task.controller.signal.aborted) throw error
        await new Promise(resolve => setTimeout(resolve, 150 * (attempt + 1)))
        continue
      }
      const range = response.headers.get('content-range')
      const etag = response.headers.get('etag') || ''
      const lastModified = response.headers.get('last-modified') || ''
      const invalid = response.status !== 206 ? 'status' :
        !validRange(range, start, job.end, job.total) ? 'range' :
        ((job.ifMatch && etag !== job.ifMatch) || (job.ifUnmodifiedSince && lastModified !== job.ifUnmodifiedSince) ||
          (offset > 0 && ((observedEtag && etag !== observedEtag) ||
            ((!observedEtag || /^W\//i.test(observedEtag)) && lastModified !== observedModified)))) ? 'version' :
          !response.body ? 'body' : ''
      if (invalid) {
        await response.body?.cancel?.().catch(() => {})
        throw new Error('Range 响应不匹配 ' + invalid)
      }
      if (!offset) {
        observedEtag = etag
        observedModified = lastModified
        task.rawHeaders = `content-range: bytes ${job.start}-${job.end}/${job.total}\r\n` +
          (etag ? `etag: ${etag}\r\n` : '') + (lastModified ? `last-modified: ${lastModified}\r\n` : '')
      }
      const reader = response.body.getReader()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (offset + value.byteLength > task.bytes.byteLength) {
            await reader.cancel().catch(() => {})
            throw new RangeError('Range 响应超出请求范围')
          }
          task.bytes.set(value, offset)
          offset += value.byteLength
          task.received = offset
          stats.bytes += value.byteLength
          // 等待线程用进度判断代理是否失联，避免 Worker 异常退出后同步等待到长时限。
          for (const client of task.clients.values()) {
            if (client.progress) Atomics.store(client.progress, 0, offset)
          }
        }
        if (offset !== task.bytes.byteLength) throw new Error('Range 响应长度不足')
        break
      } catch (error) {
        const canResume = offset > 0 && offset < task.bytes.byteLength &&
          ((observedEtag && !/^W\//i.test(observedEtag)) || observedModified)
        if (error instanceof RangeError || !canResume || attempt >= 2 || task.controller.signal.aborted) throw error
        await reader.cancel().catch(() => {})
      }
    }
    settle(task, true)
  } catch (error) {
    // 半块永远不交付；由核心的原生读取和重试接管。
    if (task.controller.signal.aborted) stats.cancelled++
    else {
      stats.failures++
      stats.lastFailure = /^Range 响应不匹配 (status|range|version|body)$/.test(error?.message || '')
        ? error.message : '网络或响应正文中断'
    }
    settle(task, false)
  } finally {
    active--
    if (task.prefetchSlot) activePrefetch--
    if (task.preempted) preempting--
    pump()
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
    if (task.settled || !task.clients.size) continue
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
    port.postMessage({ type: 'stats', stats: { ...stats, active, cachedBytes: completedBytes, cachedBlocks: completed.size } })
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
  const hit = completed.get(key)
  if (hit) {
    // 最近使用的块移到末尾，供后续 pthread 直接复制。
    completed.delete(key)
    completed.set(key, hit)
    if (message.priority !== 'prefetch') protectDemand(key)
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
    settled: false, started: false, demanded: message.priority !== 'prefetch' }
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
    handle(data, self)
  }
  postMessage({ type: 'ready' })
}
