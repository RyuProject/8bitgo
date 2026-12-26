// 跨源隔离页用共享缓冲区读盘，核心阻塞时网络线程仍能推进预读。
const BLOCK = 2 * 1024 * 1024
const SLOTS = 4
const MAX_WAIT_MS = 120_000
const IDLE_WAIT_MS = 25_000
const PROTOCOL = 6

/** 随机寻道时缩短预读，连续读取恢复后逐步扩大，避免过期请求挤占当前扇区。 */
export function psxReadAheadDepth(previous: number, index: number, depth: number): number {
  if (previous < 0 || previous === index) return depth
  return index === previous + 1 ? Math.min(3, depth + 1) : Math.max(0, depth - 2)
}

export interface PsxStreamBroker {
  activate(): void
  standby(index: number): void
  prime(index: number, prefix?: Uint8Array): void
  read(index: number, offset: number, target: Uint8Array, targetOffset: number, length: number): void
  completed(index: number, copy?: boolean): Uint8Array | undefined
  snapshot(index: number, minimumBytes?: number): Uint8Array | undefined
  ahead(index: number, pinned?: number): void
  dispose(): void
}

export async function openPsxStreamBroker(url: string, version: string, size: number,
  prefetch: boolean, signal: AbortSignal, background = false): Promise<PsxStreamBroker | undefined> {
  if (typeof window === 'undefined' || !window.crossOriginIsolated || typeof SharedArrayBuffer === 'undefined' ||
      typeof Worker === 'undefined' || signal.aborted) return undefined
  let worker: Worker
  try { worker = new Worker('/psx-stream/worker.js?v=' + PROTOCOL) } catch { return undefined }
  let control: Int32Array
  let memory: SharedArrayBuffer
  try {
    control = new Int32Array(new SharedArrayBuffer((SLOTS * 3 + 2) * 4))
    memory = new SharedArrayBuffer(SLOTS * BLOCK)
  } catch { worker.terminate(); return undefined }
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => finish(false), 3000)
      const abort = () => finish(false)
      const finish = (ok: boolean) => {
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        worker.onmessage = null
        worker.onerror = null
        if (ok) resolve()
        else reject(new Error('PS1 读盘线程未启动'))
      }
      worker.onmessage = event => { if (event.data?.type === 'ready') finish(event.data.protocol === PROTOCOL) }
      worker.onerror = () => finish(false)
      worker.postMessage({ type: 'init', url: new URL(url, window.location.href).href, version, size, control: control.buffer, memory, background })
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) finish(false)
    })
  } catch { worker.terminate(); return undefined }

  let closed = false
  let lastAhead = -1
  let lastRequested = -1
  let readAheadDepth = 3
  let isBackground = background
  let generation = 0
  const wake = () => { Atomics.add(control, 0, 1); Atomics.notify(control, 0) }
  const notePosition = (index: number) => {
    if (index === lastRequested) return
    Atomics.store(control, SLOTS * 3 + 1, index + 1)
    if (lastRequested >= 0 && index !== lastRequested + 1) worker.postMessage({ type: 'seek', index })
    lastRequested = index
  }
  // 槽位写入时短暂上锁，寻道不能让旧下载覆盖新分片。
  const schedule = (index: number, prefix?: Uint8Array) => {
    if (closed || !Number.isSafeInteger(index) || index < 0 || index * BLOCK >= size) throw new Error('PS1 分片越界')
    const slot = index % SLOTS + 1
    const deadline = performance.now() + 1000
    let current = Atomics.load(control, slot)
    while (Atomics.load(control, SLOTS * 2 + slot) !== index + 1 || (current & 7) === 2 || (current & 7) === 3) {
      if (performance.now() > deadline) throw new Error('PS1 读盘线程未响应')
      if ((current & 7) === 3) { current = Atomics.load(control, slot); continue }
      const token = (++generation * 8) & 0x7ffffff8
      const locked = token + 3
      const previous = Atomics.compareExchange(control, slot, current, locked)
      if (previous !== current) { current = previous; continue }
      Atomics.store(control, SLOTS * 2 + slot, index + 1)
      const count = Math.min(prefix?.length ?? 0, BLOCK, size - index * BLOCK)
      if (prefix && count) new Uint8Array(memory, (slot - 1) * BLOCK, count).set(prefix.subarray(0, count))
      Atomics.store(control, SLOTS + slot, count)
      Atomics.store(control, slot, token)
      wake()
      return { slot, token }
    }
    return { slot, token: current & ~7 }
  }
  return {
    activate() {
      if (closed || !isBackground) return
      isBackground = false
      lastAhead = -1
      worker.postMessage({ type: 'activate' })
    },
    standby(index) {
      if (closed || isBackground) return
      isBackground = true
      lastAhead = -1
      worker.postMessage({ type: 'standby', index })
    },
    prime(index, prefix) { schedule(index, prefix) },
    read(index, offset, target, targetOffset, length) {
      if (offset < 0 || length < 0 || offset + length > Math.min(BLOCK, size - index * BLOCK)) throw new Error('PS1 分片范围无效')
      notePosition(index)
      const { slot, token } = schedule(index)
      const until = performance.now() + MAX_WAIT_MS
      let lastProgress = performance.now()
      let progress = Atomics.load(control, SLOTS + slot)
      for (;;) {
        const state = Atomics.load(control, slot)
        const received = Atomics.load(control, SLOTS + slot)
        if ((state & ~7) !== token) throw new Error('PS1 分片已被替换')
        // 已到达的前缀可立即交给核心，剩余数据继续在后台接收。
        if (received >= offset + length) {
          target.set(new Uint8Array(memory, (slot - 1) * BLOCK + offset, length), targetOffset)
          return
        }
        if ((state & 7) === 2 || performance.now() >= until || performance.now() - lastProgress > IDLE_WAIT_MS) {
          throw new Error('PS1 读盘线程读取失败')
        }
        if (received !== progress) { progress = received; lastProgress = performance.now() }
      }
    },
    completed(index, copy = true) {
      if (closed || index < 0 || index * BLOCK >= size) return undefined
      const slot = index % SLOTS + 1
      if (Atomics.load(control, SLOTS * 2 + slot) !== index + 1 ||
          (Atomics.load(control, slot) & 7) !== 1) return undefined
      const bytes = new Uint8Array(memory, (slot - 1) * BLOCK, Math.min(BLOCK, size - index * BLOCK))
      return copy ? bytes.slice() : bytes
    },
    snapshot(index, minimumBytes = 0) {
      if (closed || index < 0 || index * BLOCK >= size) return undefined
      const slot = index % SLOTS + 1
      if (Atomics.load(control, SLOTS * 2 + slot) !== index + 1) return undefined
      const received = Atomics.load(control, SLOTS + slot)
      if (!received || received <= minimumBytes) return undefined
      // 已发布的前缀不会被下载线程改写，切盘时保留它可避免重复读取。
      return new Uint8Array(memory, (slot - 1) * BLOCK, received).slice()
    },
    ahead(index, pinned) {
      if (!prefetch || closed || index === lastAhead) return
      notePosition(index)
      readAheadDepth = psxReadAheadDepth(lastAhead, index, readAheadDepth)
      lastAhead = index
      const depth = isBackground ? Math.min(1, readAheadDepth) : readAheadDepth
      for (let n = index + 1; n <= index + depth && n * BLOCK < size; n++) if (n !== pinned) schedule(n)
    },
    dispose() {
      if (closed) return
      closed = true
      worker.terminate()
    },
  }
}
