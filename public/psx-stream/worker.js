// 核心同步读盘时，本线程仍可接收网络数据并写入共享缓冲区。
const BLOCK = 2 * 1024 * 1024
const SLOTS = 4
let session
const jobs = new Map()

async function load(slot, token, index) {
  const { url, version, size, control, memory } = session
  const start = index * BLOCK
  const end = Math.min(size - 1, start + BLOCK - 1)
  const target = new Uint8Array(memory, (slot - 1) * BLOCK, end - start + 1)
  const controller = new AbortController()
  const job = { token, controller, index, promote: false }
  jobs.set(slot, job)
  let received = Atomics.load(control, SLOTS + slot)
  try {
    // 断流保留已收到的字节，从断点重试，避免每次重下整块。
    if (received === target.length) { Atomics.compareExchange(control, slot, token + 4, token + 1); return }
    for (let attempt = 0; attempt < 3; attempt++) {
      const attemptController = new AbortController()
      const abortAttempt = () => attemptController.abort()
      controller.signal.addEventListener('abort', abortAttempt, { once: true })
      if (controller.signal.aborted) abortAttempt()
      let timer
      let reader
      const idle = () => {
        clearTimeout(timer)
        timer = setTimeout(abortAttempt, 20000)
      }
      try {
        idle()
        const from = start + received
        const response = await fetch(url, { headers: { Range: 'bytes=' + from + '-' + end }, signal: attemptController.signal,
          priority: session.background ? 'low' : 'auto' })
        const range = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(response.headers.get('Content-Range') || '')
        const encoding = response.headers.get('Content-Encoding')
        // 固定版本 URL 允许浏览器缓存命中；断点续传的每段仍核对强 ETag。
        if (response.status !== 206 || !range || +range[1] !== from || +range[2] !== end ||
            +range[3] !== size || response.headers.get('ETag') !== '"' + version + '"' ||
            (encoding && encoding.toLowerCase() !== 'identity') || !response.body) throw new Error('分片版本或范围不符')
        const length = response.headers.get('Content-Length')
        if (length !== null && +length !== end - from + 1) throw new Error('分片长度不符')
        reader = response.body.getReader()
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (received + value.byteLength > target.length) throw new Error('分片超长')
          // 写入期间锁住槽位，防止寻道复用槽位后旧流覆盖新数据。
          if (Atomics.compareExchange(control, slot, token + 4, token + 3) !== token + 4) return
          target.set(value, received)
          received += value.byteLength
          Atomics.store(control, SLOTS + slot, received)
          Atomics.store(control, slot, token + 4)
          idle()
        }
        if (received !== target.length) throw new TypeError('分片提前结束')
        Atomics.compareExchange(control, slot, token + 4, token + 1)
        return
      } catch (error) {
        if (reader) await reader.cancel().catch(() => {})
        if (controller.signal.aborted || (!(error instanceof TypeError) && !attemptController.signal.aborted) ||
            attempt === 2 || received === target.length) throw error
      } finally {
        clearTimeout(timer)
        controller.signal.removeEventListener('abort', abortAttempt)
        if (reader) reader.releaseLock()
      }
    }
  } catch {
    // 待命盘被选中时重新以正常优先级请求，保留已写入的前缀。
    if (job.promote && !session.background && Atomics.compareExchange(control, slot, token + 4, token) === token + 4) {
      Atomics.add(control, 0, 1)
      Atomics.notify(control, 0)
      return
    }
    // 校验失败时立即关闭响应，避免服务器忽略 Range 后继续传整张光盘。
    controller.abort()
    Atomics.compareExchange(control, slot, token + 4, token + 2)
  } finally {
    if (jobs.get(slot) === job) jobs.delete(slot)
  }
}

function pump() {
  const { control, size } = session
  for (let slot = 1; slot <= SLOTS; slot++) {
    const value = Atomics.load(control, slot)
    const token = value & ~7
    const old = jobs.get(slot)
    if (old && old.token !== token) { old.controller.abort(); jobs.delete(slot) }
    const index = Atomics.load(control, SLOTS * 2 + slot) - 1
    if ((value & 7) !== 0 || token < 8 || index < 0 || index * BLOCK >= size) continue
    if (Atomics.compareExchange(control, slot, token, token + 4) === token) void load(slot, token, index)
  }
}

async function run() {
  const { control } = session
  for (;;) {
    const wake = Atomics.load(control, 0)
    pump()
    // 等待共享唤醒时仍允许网络回调执行；老浏览器用短定时器兜底。
    if (typeof Atomics.waitAsync === 'function') await Atomics.waitAsync(control, 0, wake, 1000).value
    else await new Promise(resolve => setTimeout(resolve, 16))
  }
}

self.onmessage = ({ data }) => {
  if (data.type === 'seek' && session) {
    // 寻道后旧方向的预读不再有用，立即取消以释放连接。
    const latest = Atomics.load(session.control, SLOTS * 3 + 1) - 1
    for (const job of jobs.values()) if (job.index < latest || job.index > latest + 3) {
      job.promote = false
      job.controller.abort()
    }
    return
  }
  if (data.type === 'activate' && session) {
    session.background = false
    for (const job of jobs.values()) { job.promote = true; job.controller.abort() }
    return
  }
  if (data.type === 'standby' && session) {
    session.background = true
    // 旧盘只保留当前位置附近的请求，远端预读不再抢新盘带宽。
    for (const job of jobs.values()) {
      job.promote = false
      if (job.index > data.index + 1) job.controller.abort()
    }
    return
  }
  if (data.type !== 'init' || session) return
  session = { ...data, control: new Int32Array(data.control) }
  self.postMessage({ type: 'ready', protocol: 6 })
  void run()
}
