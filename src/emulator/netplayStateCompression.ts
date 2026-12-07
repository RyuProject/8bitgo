/** 房间接管存档的解压后上限；与服务端单份存档限制一致，防止压缩炸弹耗尽玩家内存。 */
export const MAX_NETPLAY_STATE_BYTES = 12 * 1024 * 1024

/** gzip 数据每次只喂 1 KiB，旧浏览器退路才能在展开越界后及时停下。 */
const FFLATE_INPUT_CHUNK_BYTES = 1024
const NATIVE_STREAM_CHUNK_BYTES = 64 * 1024

/** 把已有字节按小块直接交给流处理器，避免 Blob 整份复制并给压缩器留出背压边界。 */
export function streamNetplayStateBytes(bytes: Uint8Array): ReadableStream<Uint8Array> {
  let offset = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close()
        return
      }
      const end = Math.min(offset + NATIVE_STREAM_CHUNK_BYTES, bytes.byteLength)
      controller.enqueue(bytes.subarray(offset, end))
      offset = end
      if (offset >= bytes.byteLength) controller.close()
    },
  })
}

/** 有界读取网络流；超限时立即取消底层流，避免把完整超大响应留在内存。 */
export async function readStreamWithLimit(
  stream: ReadableStream<Uint8Array>,
  maxBytes = MAX_NETPLAY_STATE_BYTES,
): Promise<Uint8Array> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        void reader.cancel().catch(() => {})
        throw new RangeError(`netplay state exceeds ${maxBytes} bytes`)
      }
      chunks.push(value)
    }
  } catch (error) {
    void reader.cancel().catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
  }

  const result = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.byteLength
  }
  return result
}

/** 识别旧版 / 新版存档，并把 gzip 解压限制在与服务端相同的上限内。 */
export async function decodeNetplayStateBytes(
  bytes: Uint8Array,
  maxBytes = MAX_NETPLAY_STATE_BYTES,
): Promise<Uint8Array> {
  if (bytes.byteLength === 0) throw new Error('empty netplay state')
  if (bytes.byteLength > maxBytes) throw new RangeError(`netplay state exceeds ${maxBytes} bytes`)
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes
  if (typeof DecompressionStream !== 'function') {
    // 站点仍支持早于 Compression Streams API 的浏览器；只在这类旧环境按需载入纯 JS 退路。
    // ISIZE 是单成员 gzip 的展开尺寸；先拒绝正常超限包，再用小块流式解压处理伪造的 trailer。
    // gunzipSync 的 out 虽能限制最终分配，却仍会把整颗压缩炸弹解到结尾，弱网手机会卡住主线程。
    if (bytes.byteLength < 18) throw new Error('invalid gzip state')
    const trailer = bytes.byteLength - 4
    const declaredSize = (bytes[trailer] | (bytes[trailer + 1] << 8) |
      (bytes[trailer + 2] << 16) | (bytes[trailer + 3] << 24)) >>> 0
    if (declaredSize > maxBytes) throw new RangeError(`netplay state exceeds ${maxBytes} bytes`)

    const { Gunzip } = await import('fflate')
    const chunks: Uint8Array[] = []
    let total = 0
    let exceeded = false
    const gunzip = new Gunzip((chunk) => {
      if (!chunk.byteLength || exceeded) return
      total += chunk.byteLength
      if (total > maxBytes) {
        exceeded = true
        chunks.length = 0
        return
      }
      // 后续 push 会轮换内部工作缓冲区；复制只保留最终上限内的输出片段。
      chunks.push(chunk.slice())
    })
    for (let offset = 0; offset < bytes.byteLength; offset += FFLATE_INPUT_CHUNK_BYTES) {
      const end = Math.min(offset + FFLATE_INPUT_CHUNK_BYTES, bytes.byteLength)
      gunzip.push(bytes.subarray(offset, end), end === bytes.byteLength)
      if (exceeded) throw new RangeError(`netplay state exceeds ${maxBytes} bytes`)
    }
    const decoded = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      decoded.set(chunk, offset)
      offset += chunk.byteLength
    }
    return decoded
  }

  // Blob 构造会额外保留一份压缩存档；弱网手机接管时原字节和解压结果已可能各占数 MiB，
  // 直接把原 Uint8Array 推入流，避免为解压再复制一份最多 12 MiB 的包体。
  const compressedStream = streamNetplayStateBytes(bytes)
  // DOM 类型把 DecompressionStream.writable 写成 BufferSource（含原始 ArrayBuffer），
  // 但这里实际只推入 Uint8Array；收窄其入口类型以匹配 ReadableStream 的真实数据。
  const decompressor = new DecompressionStream('gzip') as unknown as TransformStream<
    Uint8Array<ArrayBufferLike>,
    Uint8Array<ArrayBuffer>
  >
  const stream = compressedStream.pipeThrough(decompressor)
  return readStreamWithLimit(stream, maxBytes)
}

/** 压缩结果若没有变小或越过接口上限，就直接发原存档，避免合法边界状态被压缩开销挡掉。 */
export function selectNetplayStateUploadBody(raw: Uint8Array, compressed: Blob, maxBytes = MAX_NETPLAY_STATE_BYTES): Blob | Uint8Array {
  return compressed.size > 0 && compressed.size < raw.byteLength && compressed.size <= maxBytes
    ? compressed
    : raw
}

/**
 * 压缩只是节省上行流量的优化，不应成为存档上传的单点故障。
 * 移动浏览器可能有 CompressionStream 但在分配、流关闭或 Blob 收集时失败；
 * 服务端接受上限内的原始快照，所以退回原字节仍能保存，只是多用一些带宽。
 */
export async function prepareNetplayStateUploadBody(
  raw: Uint8Array,
  maxBytes = MAX_NETPLAY_STATE_BYTES,
): Promise<Blob | Uint8Array> {
  if (typeof CompressionStream !== 'function') return raw
  try {
    const compressor = new CompressionStream('gzip') as unknown as TransformStream<
      Uint8Array<ArrayBufferLike>,
      Uint8Array<ArrayBuffer>
    >
    const stream = streamNetplayStateBytes(raw).pipeThrough(compressor)
    const compressed = await new Response(stream).blob()
    return selectNetplayStateUploadBody(raw, compressed, maxBytes)
  } catch {
    return raw
  }
}
