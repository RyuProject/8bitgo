/** 大型即时快照使用 gzip，展开时仍限制在对应平台的存档上限内。 */
export const MAX_COMPRESSED_SAVE_BYTES = 64 * 1024 * 1024
const CHUNK = 64 * 1024

function byteStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  let offset = 0
  return new ReadableStream({
    pull(controller) {
      if (offset === bytes.length) { controller.close(); return }
      const end = Math.min(offset + CHUNK, bytes.length)
      controller.enqueue(bytes.subarray(offset, end))
      offset = end
    },
  })
}

async function collect(stream: ReadableStream<Uint8Array>, limit: number): Promise<Uint8Array> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > limit) throw new RangeError('存档解压或压缩结果超过上限')
      chunks.push(value)
    }
  } catch (error) {
    void reader.cancel().catch(() => {})
    throw error
  } finally { reader.releaseLock() }
  const result = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length }
  return result
}

/** 已知展开长度时直接写入目标缓冲区，避免大档同时保留全部分块和整份副本。 */
async function collectExact(stream: ReadableStream<Uint8Array>, expected: number): Promise<Uint8Array> {
  const result = new Uint8Array(expected)
  const reader = stream.getReader()
  let offset = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (value.length > expected - offset) throw new RangeError('存档解压结果超过上限')
      result.set(value, offset)
      offset += value.length
    }
  } catch (error) {
    void reader.cancel().catch(() => {})
    throw error
  } finally { reader.releaseLock() }
  if (offset !== expected) throw new Error('长度不匹配')
  return result
}

async function yieldToBrowser(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

/** 压不小或浏览器无法压缩时保留原始快照。 */
export async function compressSaveBytes(bytes: Uint8Array, maxInput = MAX_COMPRESSED_SAVE_BYTES, maxOutput = bytes.length): Promise<Uint8Array | null> {
  if (!bytes.length || bytes.length > maxInput) return null
  const outputLimit = Math.min(bytes.length - 1, maxOutput - 1)
  if (outputLimit <= 0) return null
  try {
    if (typeof CompressionStream === 'function') {
      try {
        const stream = byteStream(bytes).pipeThrough(new CompressionStream('gzip') as unknown as TransformStream<Uint8Array, Uint8Array>)
        return await collect(stream, outputLimit)
      } catch (error) {
        if (error instanceof RangeError) return null
        // 部分浏览器暴露接口却无法创建 gzip 流，继续使用纯 JS 实现。
      }
    }
    const { Gzip } = await import('fflate')
    const chunks: Uint8Array[] = []
    let size = 0
    const gzip = new Gzip({ level: 1 }, (chunk) => {
      size += chunk.length
      if (size > outputLimit) throw new RangeError('压缩结果超过上限')
      chunks.push(chunk.slice())
    })
    for (let offset = 0; offset < bytes.length; offset += CHUNK) {
      const end = Math.min(offset + CHUNK, bytes.length)
      gzip.push(bytes.subarray(offset, end), end === bytes.length)
      if (end < bytes.length && end % (1024 * 1024) === 0) await yieldToBrowser()
    }
    const result = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length }
    return result
  } catch { return null }
}

/** 按文件头声明的原始长度封顶，损坏的压缩包无法无限占用内存。 */
export async function decompressSaveBytes(bytes: Uint8Array, expected: number, maxExpected = MAX_COMPRESSED_SAVE_BYTES): Promise<Uint8Array> {
  if (!Number.isSafeInteger(expected) || expected <= 0 || expected > maxExpected ||
      bytes.length < 18 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) throw new Error('存档压缩数据无效')
  try {
    let result: Uint8Array
    let native: DecompressionStream | undefined
    if (typeof DecompressionStream === 'function') {
      try { native = new DecompressionStream('gzip') } catch { /* 不支持 gzip 时使用纯 JS */ }
    }
    if (native) {
      const stream = byteStream(bytes).pipeThrough(native as unknown as TransformStream<Uint8Array, Uint8Array>)
      result = await collectExact(stream, expected)
    } else {
      const { Gunzip } = await import('fflate')
      result = new Uint8Array(expected)
      let offset = 0
      const gunzip = new Gunzip((chunk) => {
        if (chunk.length > expected - offset) throw new RangeError('存档解压结果超过上限')
        result.set(chunk, offset)
        offset += chunk.length
      })
      // 小块输入使纯 JS 解压也能及时停在声明长度处。
      for (let start = 0; start < bytes.length; start += 1024) {
        const end = Math.min(start + 1024, bytes.length)
        gunzip.push(bytes.subarray(start, end), end === bytes.length)
        if (end < bytes.length && end % (128 * 1024) === 0) await yieldToBrowser()
      }
      if (offset !== expected) throw new Error('长度不匹配')
    }
    if (result.length !== expected) throw new Error('长度不匹配')
    return result
  } catch { throw new Error('存档压缩数据损坏或长度不匹配') }
}
