/**
 * 红警 2 资源加载器（随 GameSourcePickerView 一起加载的 ES 模块）。
 *
 * - 资源按 4MB 分块并发下载，每块的 Brotli 由浏览器网络层解开，校验 SHA-256 后直接写进目标文件的缓冲区；
 * - 开局段（约占全部的十分之一）到齐就返回，其余在后台继续下；游戏读到还没到的页会等它并把那一块提前；
 * - 每块单独选线、单独重试。线路变慢或停住只影响一块，不会像旧版那样整包重来。
 */
const MANIFEST = /*__MANIFEST__*/null/*__END__*/
const PREWARM = /*__PREWARM__*/[]/*__END__*/
const PATH = `/web/ra2vm/v2/${MANIFEST?.version}/`
const HOSTS = ['https://cn-assets.8bitgo.com', 'https://assets.8bitgo.com', 'https://download.8bitgo.com']
const FIRST_BYTE_MS = 9000 // 实测大陆首字节约 1 秒，坏线路会一直挂着
const STALL_MS = 7000
const ATTEMPTS = 8

export const VERSION = MANIFEST?.version ?? ''
/** 老访客缓存的是旧整包，里面同样有完整的红警 2，不必让他们重下。 */
export const ACCEPTED_VERSIONS = [VERSION, 'b345b6a545fb']

const mainland = () => {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    return ['Asia/Shanghai', 'Asia/Chongqing', 'Asia/Chungking', 'Asia/Harbin', 'Asia/Urumqi', 'Asia/Kashgar', 'PRC'].includes(zone)
  } catch { return false }
}

/** 线路记分：只看真实下到的字节。没测过的线路只给一块试，坏了就排到最后。 */
export function createRoutes(hosts = HOSTS, cn = mainland()) {
  const order = cn ? hosts : [hosts[1], hosts[0], ...hosts.slice(2)]
  const stats = new Map(order.map((host, rank) => [host, { rank, speed: 0, fails: 0, active: 0 }]))
  return {
    stats,
    pick(avoid = new Set()) {
      const pool = order.filter((host) => !avoid.has(host))
      const list = pool.length ? pool : order
      // 境外先让前两条线路各试一块再比较；大陆直接用镜像，另外两条实测只有几十 KB/s。
      const untested = cn ? [] : list.slice(0, 2).filter((host) => { const s = stats.get(host); return !s.speed && !s.fails && !s.active })
      const host = untested[0] ?? [...list].sort((a, b) => {
        const x = stats.get(a), y = stats.get(b)
        return x.fails - y.fails || (x.speed && y.speed ? y.speed - x.speed : x.rank - y.rank)
      })[0]
      stats.get(host).active++
      return host
    },
    done(host, bytes, ms) {
      const s = stats.get(host), speed = bytes / Math.max(ms, 1)
      s.active--; s.fails = Math.max(0, s.fails - 1); s.speed = s.speed ? s.speed * 0.6 + speed * 0.4 : speed
    },
    failed(host) { const s = stats.get(host); s.active--; s.fails++ },
    cancelled(host) { stats.get(host).active-- },
  }
}

export function concurrency(connection = globalThis.navigator?.connection, memory = globalThis.navigator?.deviceMemory) {
  if (connection?.saveData || /(^|-)2g$/.test(connection?.effectiveType ?? '')) return 3
  return memory && memory <= 2 ? 4 : 8
}

async function fetchChunk(url, size, signal, onBytes) {
  const control = new AbortController()
  const abort = () => control.abort(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  let timer
  const arm = (ms) => { clearTimeout(timer); timer = setTimeout(() => control.abort(new Error('线路停住')), ms) }
  try {
    if (signal.aborted) abort()
    arm(FIRST_BYTE_MS)
    const response = await fetch(url, { signal: control.signal, credentials: 'omit' })
    if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { missing: response.status === 404 || response.status === 410 })
    const bytes = new Uint8Array(size)
    const reader = response.body.getReader()
    let at = 0
    for (;;) {
      arm(STALL_MS)
      const { done, value } = await reader.read()
      if (done) break
      if (at + value.length > size) throw new Error('分块比预期大')
      bytes.set(value, at); at += value.length
      onBytes(value.length)
    }
    if (at !== size) throw new Error(`分块不完整 ${at}/${size}`)
    return bytes
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
    if (!control.signal.aborted) control.abort() // 出错提前返回时，别让剩下的正文继续占带宽
  }
}

const hex = (buffer) => Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, '0')).join('')
const wait = (ms, signal) => new Promise((done, fail) => {
  const timer = setTimeout(done, ms)
  signal.addEventListener('abort', () => { clearTimeout(timer); fail(signal.reason) }, { once: true })
})

/**
 * 返回一个已经可以开局的文件提供者；后台部分的完成或失败看 provider.completion。
 * onProgress({ loaded, total, speed }) 只统计开局段，单位是网络字节。
 */
export async function loadRa2(Provider, { signal, onProgress, manifest = MANIFEST, normalize = (path) => path, routes = createRoutes(), parallel = concurrency(), base = null }) {
  const { chunk: CHUNK, page: PAGE, startup, files, runs, chunks } = manifest
  const stop = new AbortController()
  const cancel = () => stop.abort(new DOMException('已取消', 'AbortError'))
  signal?.addEventListener('abort', cancel, { once: true })
  if (signal?.aborted) cancel()
  // 模拟器本体和资源同时下，资源到齐时引擎已经在缓存里。
  for (const url of PREWARM) fetch(url, { priority: 'low' }).then((r) => r.arrayBuffer()).catch(() => {})

  const pending = new Map(files.map(([name, offset, size]) => {
    const first = Math.floor(offset / CHUNK), last = size ? Math.floor((offset + size - 1) / CHUNK) : first - 1
    return [name, { offset, size, first, last, left: last - first + 1, bytes: null, pages: new Uint8Array(Math.ceil(size / PAGE)), early: new Map() }]
  }))
  // early：这一页在前两段里提前送到，不用等全量段里的那一块。
  for (const [name, first, count, offset] of runs) for (let i = 0; i < count; i++) pending.get(name).early.set(first + i, Math.floor((offset + i * PAGE) / CHUNK))

  const queue = chunks.map((_, i) => i)
  const ready = new Set(), waiters = new Map()
  let failure = null, playing = false
  /** 游戏正停在这次读文件上：把这几块挪到队首，等它们到。 */
  const arrived = (wanted) => {
    const missing = new Set(wanted.filter((i) => !ready.has(i)))
    if (!missing.size) return null
    if (failure) throw failure
    const urgent = queue.filter((i) => missing.has(i))
    if (urgent.length) queue.splice(0, queue.length, ...urgent, ...queue.filter((i) => !missing.has(i)))
    return Promise.all([...missing].map((i) => new Promise((done, fail) => waiters.set(i, [...(waiters.get(i) ?? []), { done, fail }]))))
  }

  /** 文件还没下全时，只等这次要读的那几页；已经下全的走原来的实现。 */
  class PagedProvider extends Provider {
    async paged(path, offset, length) {
      const name = normalize(path), file = pending.get(name)
      if (!file || !file.left || this.files.has(name)) return null
      const end = Math.min(file.size, offset + length)
      if (offset >= end) return null
      const wanted = new Set()
      for (let page = Math.floor(offset / PAGE); page * PAGE < end; page++) {
        if (!file.pages[page]) wanted.add(file.early.get(page) ?? Math.floor((file.offset + page * PAGE) / CHUNK))
      }
      await arrived([...wanted])
      return { bytes: (this.files.get(name) ?? file.bytes).slice(offset, end), totalSize: file.size }
    }
    async readPrefix(path, length) { return await this.paged(path, 0, length) ?? super.readPrefix(path, length) }
    async readRange(path, offset, length) { return (await this.paged(path, offset, length))?.bytes ?? super.readRange(path, offset, length) }
  }
  const provider = new PagedProvider('红色警戒 2', new Set(pending.keys()), cancel, (name) => {
    const file = pending.get(name) // 整份读取：父类会等文件到齐，这里只负责提前
    if (file) { try { arrived(Array.from({ length: file.last - file.first + 1 }, (_, i) => file.first + i))?.catch(() => {}) } catch { /* 已失败，父类会报错 */ } }
  })
  for (const [name, file] of pending) if (!file.size) provider.accept(name, new Uint8Array(0))

  const total = chunks.slice(0, startup).reduce((sum, item) => sum + item[2], 0)
  const received = new Array(chunks.length).fill(0)
  const samples = []
  let lastReport = 0
  const report = (force) => {
    const now = performance.now()
    if (!force && now - lastReport < 200) return
    lastReport = now
    let loaded = 0
    for (let i = 0; i < startup; i++) loaded += received[i]
    samples.push([now, loaded])
    while (samples.length > 2 && now - samples[0][0] > 6000) samples.shift()
    const span = now - samples[0][0]
    onProgress?.({ loaded: Math.min(loaded, total), total, speed: span > 800 ? Math.max(0, loaded - samples[0][1]) / span * 1000 : 0 })
  }

  const store = (index, bytes) => {
    const from = index * CHUNK, to = from + bytes.length
    for (const [name, first, count, offset] of runs) {
      const a = Math.max(from, offset), b = Math.min(to, offset + count * PAGE)
      if (a >= b) continue
      const file = pending.get(name)
      if (!file.left) continue
      file.bytes ??= new Uint8Array(file.size)
      const target = first * PAGE + a - offset
      file.bytes.set(bytes.subarray(a - from, Math.min(b - from, a - from + file.size - target)), target)
      file.pages.fill(1, target / PAGE, (target + b - a) / PAGE)
    }
    for (const [name, file] of pending) {
      if (!file.left || index < file.first || index > file.last) continue
      file.bytes ??= new Uint8Array(file.size)
      const a = Math.max(from, file.offset), b = Math.min(to, file.offset + file.size)
      file.bytes.set(bytes.subarray(a - from, b - from), a - file.offset)
      file.pages.fill(1, (a - file.offset) / PAGE, Math.ceil((b - file.offset) / PAGE))
      if (--file.left === 0) { provider.accept(name, file.bytes); file.bytes = null }
    }
    ready.add(index)
    for (const { done } of waiters.get(index) ?? []) done()
    waiters.delete(index)
  }

  const one = async (index) => {
    const [digest, size, packed] = chunks[index]
    const avoid = new Set()
    let last, missing = 0
    // 已经在玩了就不放弃：断网一会儿只是那一次读盘多等一会儿，不该把整局结束掉。
    for (let attempt = 0; attempt < ATTEMPTS || playing; attempt++) {
      const host = base ?? routes.pick(avoid)
      const began = performance.now()
      try {
        received[index] = 0
        // 第一次校验不过多半是某一跳缓存坏了，换个查询串绕开它。
        const url = `${host}${PATH}${digest.slice(0, 24)}.bin?v=${VERSION || 'dev'}${attempt > 2 ? `&retry=${attempt}` : ''}`
        const bytes = await fetchChunk(url, size, stop.signal, (n) => { received[index] += n * packed / size; report() })
        if (hex(await crypto.subtle.digest('SHA-256', bytes)) !== digest) throw new Error('校验不通过')
        if (!base) routes.done(host, packed, performance.now() - began)
        received[index] = packed
        store(index, bytes)
        return
      } catch (error) {
        if (stop.signal.aborted) { if (!base) routes.cancelled(host); throw stop.signal.reason }
        last = error
        received[index] = 0
        // 几条线路都说没有这个文件，再等也不会有。
        if (error.missing && ++missing >= 3) break
        if (!base) { routes.failed(host); avoid.add(host); if (avoid.size >= routes.stats.size) avoid.clear() }
        await wait(Math.min(500 * 2 ** attempt, 6000), stop.signal)
      }
    }
    throw new Error(`资源下载失败：${last?.message ?? last}`)
  }

  return new Promise((resolve, reject) => {
    let startupLeft = startup, settled = false
    const fail = (error) => {
      failure = error
      for (const list of waiters.values()) for (const waiter of list) waiter.fail(error)
      waiters.clear()
      if (!stop.signal.aborted) stop.abort(error)
      provider.finish(error instanceof Error ? error : new Error(String(error)))
      if (!settled) { settled = true; reject(error) }
    }
    const worker = async () => {
      for (let index; (index = queue.shift()) !== undefined;) {
        await one(index)
        if (index < startup && --startupLeft === 0) {
          report(true); settled = playing = true
          // 进游戏以后取消归页面管（换资源、退出会调 provider.cancel），不再跟着加载界面走。
          signal?.removeEventListener('abort', cancel)
          resolve(provider)
        }
      }
    }
    report(true)
    Promise.all(Array.from({ length: Math.min(parallel, chunks.length) }, worker)).then(() => provider.finish(), fail)
  })
}
