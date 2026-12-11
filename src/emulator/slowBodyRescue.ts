/**
 * 引擎直取的 ROM / BIOS 正文「爬」得太慢时，从另一条线路接着下剩下的字节。
 *
 * 2026-11-30 诊断 #4475《拳皇 2003》：大包已经走完，引擎自己去取的 neogeo.zip 落在 download.8bitgo.com 上，
 * 那条线路对这位访客只有约 23KB/s（同一时刻 cn-assets 一片 8MB 只要 3～18 秒）。引擎下载器只在 20 秒没有任何
 * 新字节时才放弃，持续滴流永远不触发；必校验的 BIOS 又要整份读完才交给引擎，120 秒看门狗先报了超时。
 *
 * 做法：首字节后观察一段时间，预计还要很久、速度又明显慢时，用 Range 从另一条线路请求「已收到的字节之后」的部分，
 * 校验通过（206、起点、总长、ETag 一致、未压缩）就停掉原请求、改从新响应继续往下流。消费方看到的始终是一条连续的流，
 * 原响应的状态与响应头不变；SHA-256 校验仍在下游对完整字节做。每个响应最多换一次线路，不会两条同时下完整份。
 */

export interface SlowBodyRescueOptions {
  /** 原响应的总字节数（未压缩的 Content-Length）；没有时可由必校验清单补足。 */
  total: number
  /** 原响应的 ETag；有就要求备用线路一致 */
  etag?: string | null
  /** 某些边缘响应不暴露 Content-Length；只在需要救援时读取已并行请求的可信清单。 */
  expected?: () => Promise<{ total: number; etag?: string | null } | undefined>
  /**
   * 在另一条线路上请求 [offset, total) 的字节；total 未知时只允许 offset=0 的整份 GET。
   * 返回 null = 没有可用线路。
   * 调用方负责只尝试同一对象的地址（路径、romv 相同）。
   */
  openAlternate: (offset: number, signal: AbortSignal, expected?: { total: number; etag?: string | null }) => Promise<Response | null>
  /** 换线成功后回调（诊断用） */
  onSwitch?: (offset: number, elapsedMs: number) => void
  /** 判定线路偏慢时回调，可把样本记进线路记分板 */
  onSlow?: (loaded: number, elapsedMs: number) => void
  /** 首字节后至少观察这么久 */
  minElapsedMs?: number
  /** 预计剩余时间超过这么久才救 */
  minRemainingMs?: number
  /** 速度低于这个值（字节 / 毫秒）才救；默认 1 Mbps */
  maxRate?: number
  pollMs?: number
  now?: () => number
  /** iframe realm 的 ReadableStream；默认用当前 realm */
  ReadableStreamCtor?: typeof ReadableStream
}

const DEFAULT_MIN_ELAPSED_MS = 8_000
const DEFAULT_MIN_REMAINING_MS = 20_000
const DEFAULT_MAX_RATE = 125
const DEFAULT_POLL_MS = 1_000

/** 备用线路响应是否正好是 [offset, total) 的同一版本字节 */
export function isMatchingContinuation(res: Response, offset: number, total: number, etag?: string | null): boolean {
  if (res.status !== 206 || !res.body) return false
  if (res.headers.get('content-encoding')) return false
  const range = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(res.headers.get('content-range') ?? '')
  if (!range) return false
  if (Number(range[1]) !== offset || Number(range[2]) !== total - 1 || Number(range[3]) !== total) return false
  const altTag = res.headers.get('etag')
  if (etag && altTag && altTag !== etag) return false
  // 原响应有 ETag 而备用线路没给：无法确认是同一版本，宁可不接
  if (etag && !altTag) return false
  return true
}

/** 未收下任何原始字节时，可用同一对象的完整响应替换挂住的响应。 */
export function isMatchingFullReplacement(res: Response, etag?: string | null): boolean {
  if (res.status !== 200 || !res.body || res.headers.get('content-encoding')) return false
  const replacementTag = res.headers.get('etag')
  if (etag && replacementTag !== etag) return false
  return true
}

/** 让中止信号一直绑定到备用响应正文读完或被取消，避免只取消了请求头阶段。 */
export function keepAbortLinkedUntilBodySettles(
  response: Response,
  onSettled: () => void,
  ReadableStreamCtor: typeof ReadableStream = ReadableStream,
  ResponseCtor: typeof Response = Response,
): Response {
  if (!response.body) {
    onSettled()
    return response
  }
  const reader = response.body.getReader()
  let settled = false
  const settle = () => {
    if (settled) return
    settled = true
    try { onSettled() } catch { /* 清理回调不能改变正文结果 */ }
  }
  try {
    const body = new ReadableStreamCtor<Uint8Array>({
      async pull(controller) {
        try {
          const result = await reader.read()
          if (result.done) {
            settle()
            controller.close()
          } else if (result.value) {
            controller.enqueue(result.value)
          }
        } catch (error) {
          settle()
          controller.error(error)
        }
      },
      async cancel(reason) {
        settle()
        await reader.cancel(reason)
      },
    })
    return new ResponseCtor(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    })
  } catch (error) {
    settle()
    throw error
  }
}

export function rescueSlowBody(body: ReadableStream<Uint8Array>, opts: SlowBodyRescueOptions): ReadableStream<Uint8Array> {
  const Ctor = opts.ReadableStreamCtor ?? ReadableStream
  let total = Number.isSafeInteger(opts.total) && opts.total > 0 ? opts.total : undefined
  let etag = opts.etag
  let expectedTask: Promise<{ total: number; etag?: string | null } | undefined> | undefined
  const now = opts.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()))
  const minElapsedMs = opts.minElapsedMs ?? DEFAULT_MIN_ELAPSED_MS
  const minRemainingMs = opts.minRemainingMs ?? DEFAULT_MIN_REMAINING_MS
  const maxRate = opts.maxRate ?? DEFAULT_MAX_RATE
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS

  let reader = body.getReader()
  let loaded = 0
  let startedAt = now()
  let tried = false
  const altController = new AbortController()
  type ReadResult = ReadableStreamReadResult<Uint8Array>
  let pending: Promise<ReadResult> | null = null

  const expectedRom = async () => {
    if (total) return { total, etag }
    if (!opts.expected) return undefined
    if (!expectedTask) {
      expectedTask = opts.expected().then((value) => {
        if (!value || !Number.isSafeInteger(value.total) || value.total <= 0) return undefined
        return value
      }, () => undefined)
    }
    try { return await expectedTask } catch { return undefined }
  }

  const shouldRescue = (): boolean => {
    if (tried || (total !== undefined && loaded >= total)) return false
    const elapsed = now() - startedAt
    if (elapsed < minElapsedMs) return false
    const rate = loaded / Math.max(1, elapsed)
    if (rate >= maxRate) return false
    const remainingMs = loaded > 0 && total !== undefined ? (total - loaded) / rate : Infinity
    return remainingMs > minRemainingMs
  }

  /** 尝试换线。成功返回 true，此后 reader 指向新响应 */
  const trySwitch = async (): Promise<boolean> => {
    const expected = await expectedRom()
    if (!expected && loaded > 0) {
      // 没有总长时无法对已经交给引擎的前缀做安全续传；只允许零字节时整份替换。
      tried = true
      return false
    }
    if (expected) {
      total = expected.total
      etag = expected.etag ?? etag
      if (loaded >= total) return false
    }
    tried = true
    const offset = loaded
    const elapsed = now() - startedAt
    try { opts.onSlow?.(offset, elapsed) } catch { /* 观测回调不影响下载 */ }
    let alt: Response | null = null
    try {
      alt = await opts.openAlternate(offset, altController.signal, expected)
    } catch {
      alt = null
    }
    if (!alt) return false
    // 等备用线路时原请求可能又收到了字节：起点对不上就放弃这次换线，继续原线路
    const matches = total !== undefined
      ? isMatchingContinuation(alt, offset, total, etag)
      : offset === 0 && isMatchingFullReplacement(alt, etag)
    if (loaded !== offset || !matches) {
      void alt.body?.cancel().catch(() => {})
      return false
    }
    const old = reader
    reader = alt.body!.getReader()
    if (total === undefined) {
      const alternateTotal = Number(alt.headers.get('content-length') || 0)
      if (Number.isSafeInteger(alternateTotal) && alternateTotal > 0) total = alternateTotal
      etag = alt.headers.get('etag') ?? etag
    }
    pending = null
    void old.cancel().catch(() => {})
    try { opts.onSwitch?.(offset, elapsed) } catch { /* 同上 */ }
    return true
  }

  /** 读和定时器赛跑；读先完成时立刻清掉定时器，正文几百个小块也不会堆出几百个空转定时器 */
  const raceTick = async (read: Promise<ReadResult>): Promise<ReadResult | 'tick'> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = new Promise<'tick'>((resolve) => { timer = setTimeout(() => resolve('tick'), pollMs) })
    try {
      return await Promise.race([read, tick])
    } finally {
      clearTimeout(timer)
    }
  }

  return new Ctor<Uint8Array>({
    async pull(controller) {
      for (;;) {
        if (!pending) pending = reader.read()
        const current = pending
        const winner = tried ? await current : await raceTick(current)
        if (winner === 'tick') {
          // 换线成功后 pending 已清空，下一轮从新响应读；没换成就继续等原来那次读
          if (shouldRescue()) await trySwitch()
          continue
        }
        pending = null
        const { done, value } = winner
        if (done) {
          if (total !== undefined && loaded !== total) {
            controller.error(new TypeError(`下载被截断：收到 ${loaded} / ${total} 字节`))
          } else {
            controller.close()
          }
          altController.abort()
          return
        }
        if (value && value.byteLength) {
          if (total !== undefined && loaded + value.byteLength > total) {
            controller.error(new TypeError('下载长度超过声明大小'))
            void reader.cancel().catch(() => {})
            altController.abort()
            return
          }
          if (loaded === 0) startedAt = now()
          loaded += value.byteLength
          controller.enqueue(value)
          return
        }
      }
    },
    cancel(reason) {
      altController.abort()
      return reader.cancel(reason)
    },
  })
}
