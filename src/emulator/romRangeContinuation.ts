/**
 * 续传已校验的远端 ROM 时，Worker 只接受不超过 8 MiB 的单次 Range；把余下部分按段拼成一条流，
 * 否则大于 8 MiB 的 GBA ROM 每次续传都会被完整性门禁以 502 拒绝。
 */
export const ROM_RANGE_MAX_BYTES = 8 * 1024 * 1024

type RangeFetcher = (start: number, end: number, etag?: string | null) => Promise<Response>

function expectedRangeEnd(start: number, total: number): number {
  return Math.min(total - 1, start + ROM_RANGE_MAX_BYTES - 1)
}

function validateRangeResponse(
  response: Response,
  start: number,
  total: number,
  etag?: string | null,
): number {
  if (response.status !== 206 || !response.body) {
    throw new TypeError(`ROM Range ${start} 未返回可读的 HTTP 206`)
  }
  if (response.headers.get('content-encoding')) {
    throw new TypeError('ROM Range 返回了压缩正文，无法与字节偏移对应')
  }

  const end = expectedRangeEnd(start, total)
  const range = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(response.headers.get('content-range') ?? '')
  if (!range || Number(range[1]) !== start || Number(range[2]) !== end || Number(range[3]) !== total) {
    throw new TypeError(`ROM Range ${start}-${end} 的 Content-Range 不匹配`)
  }
  const length = end - start + 1
  const contentLength = response.headers.get('content-length')
  if (contentLength !== null && Number(contentLength) !== length) {
    throw new TypeError(`ROM Range ${start}-${end} 的 Content-Length 不匹配`)
  }
  const responseEtag = response.headers.get('etag')
  if (etag && responseEtag !== etag) {
    throw new TypeError(`ROM Range ${start}-${end} 的 ETag 不匹配`)
  }
  return length
}

/** 将一段有限 Range 与后续分段流式拼接；不会把整份 ROM 放进内存。 */
export function streamRomRangeContinuation(
  first: Response,
  offset: number,
  total: number,
  etag: string | null | undefined,
  fetchRange: RangeFetcher,
  ReadableStreamCtor: typeof ReadableStream = ReadableStream,
  ResponseCtor: typeof Response = Response,
): Response {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(total) || offset < 0 || total <= offset) {
    throw new TypeError('ROM Range 的续传偏移或总长无效')
  }

  let segmentStart = offset
  let segmentEnd = expectedRangeEnd(segmentStart, total)
  const firstEtag = first.headers.get('etag')
  const identityEtag = etag ?? firstEtag
  if (total - offset > ROM_RANGE_MAX_BYTES && !identityEtag) {
    void first.body?.cancel().catch(() => {})
    throw new TypeError('大 ROM 分段续传缺少 ETag，无法确认各段属于同一版本')
  }
  let segmentLength: number
  try {
    segmentLength = validateRangeResponse(first, segmentStart, total, etag)
  } catch (error) {
    void first.body?.cancel().catch(() => {})
    throw error
  }

  let reader = first.body!.getReader()
  let segmentRead = 0
  let cancelled = false
  const body = new ReadableStreamCtor<Uint8Array>({
    async pull(controller) {
      try {
        for (;;) {
          if (cancelled) return
          const part = await reader.read()
          if (part.done) {
            if (segmentRead !== segmentLength) {
              throw new TypeError(`ROM Range ${segmentStart}-${segmentEnd} 被截断：收到 ${segmentRead} / ${segmentLength} 字节`)
            }
            if (segmentEnd === total - 1) {
              controller.close()
              return
            }

            segmentStart = segmentEnd + 1
            segmentEnd = expectedRangeEnd(segmentStart, total)
            const next = await fetchRange(segmentStart, segmentEnd, identityEtag)
            try {
              segmentLength = validateRangeResponse(next, segmentStart, total, identityEtag)
            } catch (error) {
              void next.body?.cancel().catch(() => {})
              throw error
            }
            reader = next.body!.getReader()
            segmentRead = 0
            continue
          }

          const value = part.value
          if (!value || !Number.isSafeInteger(value.byteLength) || value.byteLength <= 0) {
            throw new TypeError('ROM Range 返回了无效的数据块')
          }
          segmentRead += value.byteLength
          if (segmentRead > segmentLength) {
            throw new TypeError(`ROM Range ${segmentStart}-${segmentEnd} 超出声明长度`)
          }
          controller.enqueue(value)
          return
        }
      } catch (error) {
        try { await reader.cancel(error) } catch { /* 已关闭的线路无需再次取消 */ }
        controller.error(error)
      }
    },
    async cancel(reason) {
      cancelled = true
      await reader.cancel(reason)
    },
  })

  const headers = new Headers(first.headers)
  headers.set('Content-Range', `bytes ${offset}-${total - 1}/${total}`)
  headers.set('Content-Length', String(total - offset))
  headers.delete('Content-Encoding')
  if (identityEtag) headers.set('ETag', identityEtag)
  return new ResponseCtor(body, { status: 206, statusText: first.statusText, headers })
}
