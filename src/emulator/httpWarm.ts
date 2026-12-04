/**
 * 把资源提前拉进 HTTP 缓存 / 提前建好跨源连接。
 *
 * 只做一件事：让浏览器在玩家真正需要某份资源**之前**就开始下载它。
 * 这里不解析、不使用、不持有结果 —— 唯一的作用是让后面那次真正的请求命中缓存。
 *
 * 两种用途在站内是分开的，别混：
 *   · 引擎资源（prewarm.ts）—— 玩家把指针移到「开始游戏」上时就可以拉，
 *     它跟具体哪一款游戏无关，也不会泄露任何访问意图；
 *   · 游戏文件（ROM）—— **只有过了成人门、播放器真的挂载之后**才能拉，
 *     见 adapters/j2me.ts 里那处调用。在门之前拉等于把成人内容提前取到浏览器，
 *     也绕开了「玩家最后可能选择不玩」这件事。
 *
 * 为什么用 fetch 而不是 <link rel=prefetch>：prefetch 的优先级极低，
 * 浏览器在忙的时候会一直往后排；而我们要的恰恰是「趁启动那几十秒把带宽用起来」。
 */

/** 只合并正在进行的预热；完成后由浏览器 HTTP 缓存决定下次是否需要下载。 */
interface HttpWarmTask {
  promise: Promise<boolean>
  controller: AbortController
  /** 可撤销的悬停意图按使用者计数；任一普通开局调用会把任务提升为不可撤销。 */
  leases: number
  permanent: boolean
}
const warmed = new Map<string, HttpWarmTask>()
const WARM_STALL_MS = 30_000

/**
 * 预热下载每收到一块字节就通知订阅者（只给 URL，不给内容）。
 *
 * 用途是启动看门狗：Ruffle 的核心（约 3.4MB br）由预热和 load() 共用同一条 HTTP 缓存下载，
 * 慢线路上要一两分钟，期间外层看不到任何进度（2026-11-14/18/20 《黄金矿工》《森林冰火人》
 * 《猫里奥》诊断包都卡在这一段被记成 timeout）。订阅者自己按 URL 过滤、自己节流。
 */
type WarmActivityListener = (url: string) => void
const activityListeners = new Set<WarmActivityListener>()
export function subscribeHttpWarmActivity(listener: WarmActivityListener): () => void {
  activityListeners.add(listener)
  return () => { activityListeners.delete(listener) }
}
function notifyWarmActivity(url: string): void {
  for (const listener of activityListeners) {
    try { listener(url) } catch { /* 订阅者出错不能打断预热 */ }
  }
}

/**
 * 预热请求的完整生命周期（开始 / 收到字节 / 结束），给线路监视用（runtimeEdgeRoute.ts）。
 * 只给 URL 和字节数，不给内容。
 */
export type WarmEvent =
  | { type: 'start'; url: string }
  | { type: 'bytes'; url: string; bytes: number }
  | { type: 'end'; url: string; outcome: 'done' | 'failed' | 'stalled' | 'cancelled' }
type WarmEventListener = (event: WarmEvent) => void
const eventListeners = new Set<WarmEventListener>()
export function subscribeHttpWarmEvents(listener: WarmEventListener): () => void {
  eventListeners.add(listener)
  return () => { eventListeners.delete(listener) }
}
function emitWarmEvent(event: WarmEvent): void {
  for (const listener of eventListeners) {
    try { listener(event) } catch { /* 订阅者出错不能打断预热 */ }
  }
}

/** 在途预热的中止开关：线路判坏后，还挂在坏线路上的预热要让出带宽 */
const inflight = new Map<string, AbortController>()

/**
 * 中止 URL 满足条件的在途预热（不影响已经写进缓存的）。返回被中止的 URL。
 * 被中止的条目从去重表里删掉，之后同一 URL 还能再预热。
 */
export function cancelHttpWarms(match: (url: string) => boolean): string[] {
  const cancelled: string[] = []
  for (const [url, controller] of inflight) {
    if (!match(url)) continue
    cancelled.push(url)
    // 让后续开局可以立即重开同一资源；旧任务的 finally 只会删除自己的条目。
    warmed.delete(url)
    try { controller.abort() } catch { /* 已结束 */ }
  }
  return cancelled
}

/**
 * 预热一个同源（或带 CORS 的跨源）资源。
 *
 * `cache: 'force-cache'` 的语义是「有缓存就直接用，没有就正常请求」——
 * 对我们来说两种情况都对：没请求过就下载进缓存，已经新鲜就什么都不做。
 */
export function warmHttpCache(url: string, signal?: AbortSignal): Promise<boolean> {
  if (!url || signal?.aborted) return Promise.resolve(false)
  let task = warmed.get(url)
  if (!task) {
    const controller = new AbortController()
    task = { promise: Promise.resolve(false), controller, leases: 0, permanent: false }
    const created = task
    created.promise = drainIntoHttpCache(url, controller).then(() => true).catch(() => false).finally(() => {
      // 浏览器可能随时淘汰 HTTP 缓存；不能把一次成功结果永久当作仍在缓存。
      if (warmed.get(url) === created) warmed.delete(url)
    })
    warmed.set(url, created)
  }
  if (!signal) {
    // 真正开局时的加载会接手悬停请求；不能因指针随后离开而中止正式资源。
    task.permanent = true
    return task.promise
  }
  return leaseHttpWarm(url, task, signal)
}

function leaseHttpWarm(url: string, task: HttpWarmTask, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  task.leases++
  let settled = false
  let released = false
  let onAbort = () => {}
  const release = () => {
    if (released) return
    released = true
    signal.removeEventListener('abort', onAbort)
    task.leases = Math.max(0, task.leases - 1)
    if (!task.permanent && task.leases === 0 && warmed.get(url) === task) {
      // 最后一位悬停使用者离开后停止读取并释放 URL，让下次意图能重新预热。
      warmed.delete(url)
      task.controller.abort()
    }
  }
  return new Promise((resolve) => {
    const finish = (value: boolean) => {
      if (settled) return
      settled = true
      release()
      resolve(value)
    }
    onAbort = () => finish(false)
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) {
      onAbort()
      return
    }
    task.promise.then(finish, () => finish(false))
  })
}

/**
 * ⚠️ 响应体必须读完，HTTP 缓存才会写成一条完整条目。
 *
 * 以前是 `void fetch(url)` 然后不管：Chromium / Firefox 对没人读的响应体只缓冲 0.5~2MB 就施加背压
 * 暂停下载，Response 被回收时请求直接取消 —— BIOS、css 这些小文件预热得到，8MB 的 FBNeo、37MB 的
 * mame-current、38MB 的 PPSSPP 核心**从来没真正预热过**，正式请求照样从头下载，2026-10-25 拆开的
 * 「ROM 与核心并行」实际上仍是串行。这里逐块读完丢弃，字节只落进浏览器缓存，不占 JS 内存。
 */
async function drainIntoHttpCache(url: string, controller: AbortController): Promise<void> {
  inflight.set(url, controller)
  if (eventListeners.size) emitWarmEvent({ type: 'start', url })
  let outcome: 'done' | 'failed' | 'stalled' | 'cancelled' = 'failed'
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  const touch = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, WARM_STALL_MS)
  }
  try {
    touch()
    const res = await fetch(url, { cache: 'force-cache', credentials: 'same-origin', signal: controller.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    reader = res.body?.getReader()
    if (!reader) throw new Error('预热资源响应没有正文')
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        outcome = 'done'
        return
      }
      if (value?.byteLength) {
        touch()
        if (activityListeners.size) notifyWarmActivity(url)
        if (eventListeners.size) emitWarmEvent({ type: 'bytes', url, bytes: value.byteLength })
      }
    }
  } catch (error) {
    if (timedOut) {
      outcome = 'stalled'
      throw new Error(`预热资源 ${Math.round(WARM_STALL_MS / 1000)} 秒没有收到数据`)
    }
    if (controller.signal.aborted) outcome = 'cancelled'
    throw error
  } finally {
    if (inflight.get(url) === controller) inflight.delete(url)
    if (eventListeners.size) emitWarmEvent({ type: 'end', url, outcome })
    if (timer !== undefined) clearTimeout(timer)
    if (controller.signal.aborted) void reader?.cancel().catch(() => {})
    try { reader?.releaseLock() } catch { /* 流已由浏览器关闭 */ }
  }
}

/**
 * 提前建好到某个源的连接（DNS + TCP + TLS）。
 *
 * ⚠️ **不要给 link.crossOrigin 赋值。** 它的含义是「这条连接要用于 CORS 请求」
 * （字体、fetch 那类），带 crossorigin 预热的连接和普通跨源 `<script src>`
 * （CheerpJ 的 loader.js 就是这种）常常复用不上，等于白预热 ——
 * 而且**不会报任何错**，只是那几百毫秒握手照旧发生。
 * 只有真去拉字体 / CORS 资源时才该加 crossorigin。
 */
export function preconnectOrigin(origin: string): void {
  if (!origin || typeof document === 'undefined') return
  const selector = `link[rel="preconnect"][href="${origin}"]`
  if (document.head.querySelector(selector)) return
  const link = document.createElement('link')
  link.rel = 'preconnect'
  link.href = origin
  document.head.appendChild(link)
}
