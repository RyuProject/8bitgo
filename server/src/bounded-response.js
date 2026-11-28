/** Read a Fetch response incrementally. Limit applies to delivered (possibly decoded) bytes. */
export function parseResponseContentLength(response) {
  const raw = response?.headers?.get?.('content-length')
  if (raw == null) return null
  if (!/^\d+$/.test(raw)) throw new Error('上游 Content-Length 无效')
  const length = Number(raw)
  if (!Number.isSafeInteger(length)) throw new Error('上游 Content-Length 超出安全范围')
  return length
}

/** Content-Length 可被代理移除；缺头时由流式字节计数兜底，存在但不合法/不符仍失败关闭。 */
export function assertOptionalResponseLength(response, expected, message) {
  const declared = parseResponseContentLength(response)
  if (declared !== null && declared !== expected) throw new Error(message)
  return declared
}

export async function readResponseBuffer(response, maxBytes, signal) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError('Invalid response byte limit')
  const declared = parseResponseContentLength(response)
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {})
    throw Object.assign(new Error('Upstream response exceeds byte limit'), { code: 'UPSTREAM_TOO_LARGE' })
  }
  if (!response.body) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  const onAbort = () => { void reader.cancel(signal.reason).catch(() => {}) }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    signal?.throwIfAborted()
    while (true) {
      const { value, done } = await reader.read()
      signal?.throwIfAborted()
      if (done) break
      size += value.byteLength
      if (size > maxBytes) throw Object.assign(new Error('Upstream response exceeds byte limit'), { code: 'UPSTREAM_TOO_LARGE' })
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
    }
    return Buffer.concat(chunks, size)
  } catch (error) {
    await reader.cancel(error).catch(() => {})
    throw error
  } finally {
    signal?.removeEventListener('abort', onAbort)
    reader.releaseLock()
  }
}
