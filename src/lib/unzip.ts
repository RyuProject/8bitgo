/**
 * 极简 zip 解包：从一个 zip 里取出一个文件的完整内容。
 *
 * 为什么要自己写：站点允许上传 .zip 格式的 ROM，EmulatorJS 内部会自己解压，
 * 但 jsnes 这类轻量引擎只认裸 ROM —— 拿到 zip 就抛「Not a valid NES ROM」。
 * emulator/detect.ts 里那套只解**开头几 KB**用来认文件头，这里要的是完整内容。
 *
 * 解压用浏览器自带的 DecompressionStream('deflate-raw')，不引入任何依赖。
 * 只支持 stored(0) 与 deflate(8) —— 这两种覆盖了实际能见到的所有 ROM 压缩包
 *（zip 的默认就是 deflate；bzip2/lzma/zstd 那几种压缩方式极其罕见，遇到就如实报错）。
 */

export interface ZipFileEntry {
  name: string
  /** 通用标志位；bit 0 表示成员带密码。旧调用方手工拼条目时可以省略。 */
  flags?: number
  /** 压缩方式：0 = 未压缩，8 = deflate */
  method: number
  compressedSize: number
  uncompressedSize: number
  /**
   * 成员内容的 CRC-32（无符号）。
   *
   * 白捡的：zip 的中央目录里本来就存着每个成员的 CRC，**不用解压就能读到**，
   * 27MB 的街机包也是一瞬间的事。街机 ROM 识别（lib/arcadeRomset.ts）整个
   * 就架在这个字段上 —— 拿它去比 FBNeo 的驱动表，是哪个 romset 一目了然。
   */
  crc32: number
  /** 本地文件头在整个 zip 里的偏移 */
  offset: number
}

export interface ZipBlobValidationOptions {
  /** 后续会原样重写同一份 Blob 时保留已核对的本地头，避免拍平 / 重组重复读盘。 */
  cacheLocalHeaders?: boolean
  /** 整体读取时限；普通调用保留原来的 60 秒默认值。 */
  timeoutMs?: number
  /** 播放器离页或切换游戏时停止后续目录读取。 */
  signal?: AbortSignal
  /** 限制 ZIP 解压后总量；仅在调用方要把整个虚拟盘交给模拟器时启用。 */
  maxUnpackedBytes?: number
}

export class ZipExpansionLimitError extends RangeError {
  override name = 'ZipExpansionLimitError'

  constructor(label: string, maxUnpackedBytes: number) {
    super(`${label} 解压后超过此设备的安全载入上限（${Math.ceil(maxUnpackedBytes / 1024 / 1024)} MiB）`)
  }
}

/** ZIP 的中央目录只装文件名与索引；16 MiB 已足以容纳 65K 个常见成员，超出时拒绝整块分配。 */
const ZIP_BLOB_CENTRAL_DIRECTORY_MAX_BYTES = 16 * 1024 * 1024
/** 只为常见大小的上传包缓存 30 字节本地头，避免超大目录额外保留大量 Map 节点。 */
const ZIP_BLOB_LOCAL_HEADER_CACHE_MAX_ENTRIES = 1024

const validatedBlobHeaders = new WeakMap<Blob, { bytes: Uint8Array; entryIndexes: Map<number, number> }>()

/** 仅返回同一 Blob 经完整校验时缓存的本地头；不同文件或普通校验仍由调用方读取验证。 */
export function validatedZipBlobLocalHeader(blob: Blob, offset: number): Uint8Array | undefined {
  const cache = validatedBlobHeaders.get(blob)
  const index = cache?.entryIndexes.get(offset)
  return index === undefined ? undefined : cache!.bytes.subarray(index * 30, index * 30 + 30)
}

/** 上传预检结束或重写完成后释放紧凑头缓存，避免管理员保留文件选择时长期占用内存。 */
export function clearValidatedZipBlobLocalHeaders(blob: Blob): void {
  validatedBlobHeaders.delete(blob)
}

/**
 * 解 zip 里的文件名。
 *
 * zip 只有一个「这条目的名字是 UTF-8」的标志位（通用标志第 11 位）。没打这个标志的包
 * 用的是**本地代码页**：Windows 简体中文下打的包就是 GBK。一律按 UTF-8 解，
 * 中文名会变成一串乱码 —— 而这些名字最后要当对象 key 用，还要和 SWF 里
 * loadMovie('sound/1.swf') 的相对路径对上，错一个字节就 404。
 *
 * 纯 ASCII 的名字两种编码完全一致，直接走 UTF-8；有高位字节又没打 UTF-8 标志的
 * 才试 GBK（fatal 模式，解不动就说明本来就是 UTF-8，退回去）。
 */
export function decodeZipName(bytes: Uint8Array, utf8Flag: boolean): string {
  if (utf8Flag || bytes.every((c) => c < 0x80)) return new TextDecoder().decode(bytes)
  try {
    return new TextDecoder('gbk', { fatal: true }).decode(bytes)
  } catch {
    return new TextDecoder().decode(bytes)
  }
}

/** 前两个字节是不是 zip 的魔数 PK */
export function isZip(buf: ArrayBuffer | Uint8Array): boolean {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf)
  return b.length > 4 && b[0] === 0x50 && b[1] === 0x4b && (b[2] === 0x03 || b[2] === 0x05 || b[2] === 0x07)
}

interface ZipDirectory {
  entries: ZipFileEntry[]
  /** 包含目录项；空 ZIP 与损坏 ZIP 不能都用 entries.length === 0 表示。 */
  totalEntries: number
}

/**
 * 严格读取中央目录。
 *
 * 只检查开头的 PK 魔数识别不了“下载到一半的 ZIP”——本地文件头在开头，中央目录却在
 * 文件末尾。这里同时核对 EOCD、中央目录范围、每个本地头和成员数据范围，任何一步越界
 * 都视为损坏。这样截断包不会再被误当成一个普通二进制文件继续交给模拟器。
 */
function readZipDirectory(buf: ArrayBuffer): ZipDirectory | null {
  const b = new Uint8Array(buf)
  const dv = new DataView(buf)

  if (!isZip(b) || b.length < 22) return null

  // 从尾部往前找「中央目录结束记录」(EOCD)，注释最长 65535 字节
  let eocd = -1
  const from = Math.max(0, b.length - 22 - 65535)
  for (let i = b.length - 22; i >= from; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) return null

  const disk = dv.getUint16(eocd + 4, true)
  const centralDisk = dv.getUint16(eocd + 6, true)
  const diskCount = dv.getUint16(eocd + 8, true)
  const count = dv.getUint16(eocd + 10, true)
  const centralSize = dv.getUint32(eocd + 12, true)
  const centralOffset = dv.getUint32(eocd + 16, true)
  const commentLength = dv.getUint16(eocd + 20, true)
  // 当前轻量实现不支持分卷 ZIP / ZIP64；与其读出半真半假的目录，不如明确拒绝。
  if (disk !== 0 || centralDisk !== 0 || diskCount !== count || count === 0xffff) return null
  if (eocd + 22 + commentLength > b.length) return null
  if (centralOffset + centralSize > eocd || centralOffset + centralSize > b.length) return null

  let p = centralOffset
  const centralEnd = centralOffset + centralSize
  const entries: ZipFileEntry[] = []

  for (let i = 0; i < count; i++) {
    if (p + 46 > centralEnd || dv.getUint32(p, true) !== 0x02014b50) return null
    const flags = dv.getUint16(p + 8, true)
    const method = dv.getUint16(p + 10, true)
    const crc32 = dv.getUint32(p + 16, true)
    const compressedSize = dv.getUint32(p + 20, true)
    const uncompressedSize = dv.getUint32(p + 24, true)
    const offset = dv.getUint32(p + 42, true)
    // ZIP64 用 0xffffffff 表示实际值放在 extra field；轻量解析器不读 ZIP64，不能把哨兵当真长度。
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || offset === 0xffffffff) return null
    const nameLen = dv.getUint16(p + 28, true)
    const extraLen = dv.getUint16(p + 30, true)
    const commentLen = dv.getUint16(p + 32, true)
    const next = p + 46 + nameLen + extraLen + commentLen
    if (next > centralEnd) return null

    // 中央目录声称成员有多少字节还不够；本地头和真正的数据也必须完整存在。
    if (offset + 30 > b.length || dv.getUint32(offset, true) !== 0x04034b50) return null
    const localNameLen = dv.getUint16(offset + 26, true)
    const localExtraLen = dv.getUint16(offset + 28, true)
    const dataStart = offset + 30 + localNameLen + localExtraLen
    if (dataStart > b.length || dataStart + compressedSize > b.length) return null

    // 反斜杠是某些 Windows 打包器的产物，统一成正斜杠，免得当成文件名的一部分
    const name = decodeZipName(b.subarray(p + 46, p + 46 + nameLen), Boolean(flags & 0x800)).replace(/\\/g, '/')
    // 目录项以 / 结尾；macOS 打包时塞的 __MACOSX/ 和 ._ 开头的资源叉一律跳过
    if (!name.endsWith('/') && !name.startsWith('__MACOSX/') && !name.split('/').pop()?.startsWith('._')) {
      entries.push({ name, flags, method, compressedSize, uncompressedSize, crc32, offset })
    }
    p = next
  }
  if (p > centralEnd) return null
  return { entries, totalEntries: count }
}

/** 读中央目录，列出压缩包里的文件（不含目录项）；损坏时返回空数组以兼容旧调用方。 */
export function listZipEntries(buf: ArrayBuffer): ZipFileEntry[] {
  return readZipDirectory(buf)?.entries ?? []
}

/** 完整性校验通过后返回成员；空包与截断包都会明确报错。 */
export function assertValidZip(buf: ArrayBuffer, label = 'ZIP'): ZipFileEntry[] {
  const directory = readZipDirectory(buf)
  if (!directory || directory.totalEntries === 0 || directory.entries.length === 0) {
    throw new Error(`${label} 压缩包为空、已损坏或下载不完整`)
  }
  return directory.entries
}

/**
 * Blob 版中央目录校验。只读取文件尾、中央目录和每个成员的 30 字节本地头，
 * 不再为了验证一个 200MB 街机包申请同样大的连续 ArrayBuffer。
 */
export async function assertValidZipBlob(
  blob: Blob,
  label = 'ZIP',
  timeoutOrOptions: number | ZipBlobValidationOptions = 60_000,
): Promise<ZipFileEntry[]> {
  const timeoutMs = typeof timeoutOrOptions === 'number' ? timeoutOrOptions : timeoutOrOptions.timeoutMs ?? 60_000
  const cacheLocalHeaders = typeof timeoutOrOptions !== 'number' && timeoutOrOptions.cacheLocalHeaders === true
  const signal = typeof timeoutOrOptions === 'number' ? undefined : timeoutOrOptions.signal
  const maxUnpackedBytes = typeof timeoutOrOptions === 'number' ? undefined : timeoutOrOptions.maxUnpackedBytes
  if (maxUnpackedBytes !== undefined && (!Number.isSafeInteger(maxUnpackedBytes) || maxUnpackedBytes <= 0)) {
    throw new RangeError(`${label} 解压容量上限无效`)
  }
  const throwIfAborted = () => {
    if (signal?.aborted) throw signal.reason ?? new DOMException(`${label} 校验已取消`, 'AbortError')
  }
  throwIfAborted()
  if (blob.size < 22) throw new Error(`${label} 压缩包为空、已损坏或下载不完整`)
  // 把整个校验限制在一个总预算内，避免坏掉的 Blob 后端让每批本地头都重新等一分钟。
  const deadline = Date.now() + timeoutMs
  const read = async (start: number, end: number): Promise<ArrayBuffer> => {
    throwIfAborted()
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new DOMException(`${label} Blob 读取超时`, 'NotReadableError')
    let timer: ReturnType<typeof setTimeout> | undefined
    let abortListener: (() => void) | undefined
    const reads: Promise<ArrayBuffer>[] = [blob.slice(start, end).arrayBuffer()]
    if (signal) {
      reads.push(new Promise<never>((_, reject) => {
        abortListener = () => reject(signal.reason ?? new DOMException(`${label} 校验已取消`, 'AbortError'))
        signal.addEventListener('abort', abortListener, { once: true })
        if (signal.aborted) abortListener()
      }))
    }
    try {
      reads.push(new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new DOMException(`${label} Blob 读取超时`, 'NotReadableError')), remaining)
      }))
      return await Promise.race(reads)
    } finally {
      clearTimeout(timer)
      if (abortListener) signal?.removeEventListener('abort', abortListener)
    }
  }
  const tailStart = Math.max(0, blob.size - 22 - 65535)
  const tailBuffer = await read(tailStart, blob.size)
  throwIfAborted()
  const tail = new Uint8Array(tailBuffer)
  const tailView = new DataView(tailBuffer)
  let eocd = -1
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tailView.getUint32(i, true) === 0x06054b50) {
      eocd = i
      break
    }
  }
  const invalid = () => { throw new Error(`${label} 压缩包为空、已损坏或下载不完整`) }
  if (eocd < 0) return invalid()

  const disk = tailView.getUint16(eocd + 4, true)
  const centralDisk = tailView.getUint16(eocd + 6, true)
  const diskCount = tailView.getUint16(eocd + 8, true)
  const count = tailView.getUint16(eocd + 10, true)
  const centralSize = tailView.getUint32(eocd + 12, true)
  const centralOffset = tailView.getUint32(eocd + 16, true)
  const commentLength = tailView.getUint16(eocd + 20, true)
  const absoluteEocd = tailStart + eocd
  if (
    disk !== 0 || centralDisk !== 0 || diskCount !== count || count === 0 || count === 0xffff ||
    eocd + 22 + commentLength > tail.length || centralOffset + centralSize > absoluteEocd ||
    centralOffset + centralSize > blob.size
  ) return invalid()
  if (centralSize > ZIP_BLOB_CENTRAL_DIRECTORY_MAX_BYTES) {
    throw new Error(`${label} 中央目录超过 16 MiB 安全上限`)
  }

  const centralBuffer = await read(centralOffset, centralOffset + centralSize)
  throwIfAborted()
  const bytes = new Uint8Array(centralBuffer)
  const view = new DataView(centralBuffer)
  const entries: ZipFileEntry[] = []
  const allEntries: ZipFileEntry[] = []
  const cacheHeaders = cacheLocalHeaders && count <= ZIP_BLOB_LOCAL_HEADER_CACHE_MAX_ENTRIES
  const cachedHeaders = cacheHeaders ? new Uint8Array(count * 30) : null
  const cachedEntryIndexes = cacheHeaders ? new Map<number, number>() : null
  let p = 0
  let unpackedBytes = 0
  for (let i = 0; i < count; i++) {
    if (p + 46 > bytes.length || view.getUint32(p, true) !== 0x02014b50) return invalid()
    const flags = view.getUint16(p + 8, true)
    const method = view.getUint16(p + 10, true)
    const crc32 = view.getUint32(p + 16, true)
    const compressedSize = view.getUint32(p + 20, true)
    const uncompressedSize = view.getUint32(p + 24, true)
    const offset = view.getUint32(p + 42, true)
    // 不支持 ZIP64 时遇到哨兵值必须失败关闭，否则桌面 4 GiB 预算会把未知真实大小当作合法值。
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || offset === 0xffffffff) {
      throw new Error(`${label} 含有当前解析器不支持的 ZIP64 条目`)
    }
    if (maxUnpackedBytes !== undefined) {
      unpackedBytes += uncompressedSize
      if (!Number.isSafeInteger(unpackedBytes) || unpackedBytes > maxUnpackedBytes) {
        throw new ZipExpansionLimitError(label, maxUnpackedBytes)
      }
    }
    const nameLen = view.getUint16(p + 28, true)
    const extraLen = view.getUint16(p + 30, true)
    const commentLen = view.getUint16(p + 32, true)
    const next = p + 46 + nameLen + extraLen + commentLen
    if (next > bytes.length || offset + 30 > blob.size) return invalid()
    const name = decodeZipName(bytes.subarray(p + 46, p + 46 + nameLen), Boolean(flags & 0x800)).replace(/\\/g, '/')
    const entry = { name, flags, method, compressedSize, uncompressedSize, crc32, offset }
    allEntries.push(entry)
    if (!name.endsWith('/') && !name.startsWith('__MACOSX/') && !name.split('/').pop()?.startsWith('._')) {
      entries.push(entry)
    }
    p = next
  }
  if (!entries.length) return invalid()

  // 并发按小批次读本地头：成千上万个成员时不能同时制造成千上万个 Blob 请求。
  for (let at = 0; at < allEntries.length; at += 64) {
    throwIfAborted()
    const batch = allEntries.slice(at, at + 64)
    const headers = await Promise.all(batch.map((entry) => read(entry.offset, entry.offset + 30)))
    for (let i = 0; i < batch.length; i++) {
      const header = headers[i]
      if (header.byteLength !== 30) return invalid()
      const local = new DataView(header)
      if (local.getUint32(0, true) !== 0x04034b50) return invalid()
      const dataStart = batch[i].offset + 30 + local.getUint16(26, true) + local.getUint16(28, true)
      if (dataStart > blob.size || dataStart + batch[i].compressedSize > blob.size) return invalid()
      if (cachedHeaders && cachedEntryIndexes) {
        const entryIndex = at + i
        cachedHeaders.set(new Uint8Array(header), entryIndex * 30)
        cachedEntryIndexes.set(batch[i].offset, entryIndex)
      }
    }
  }
  throwIfAborted()
  if (cachedHeaders && cachedEntryIndexes) validatedBlobHeaders.set(blob, { bytes: cachedHeaders, entryIndexes: cachedEntryIndexes })
  return entries
}

/** 解出某一项的完整内容 */
export async function extractZipEntry(
  buf: ArrayBuffer,
  entry: ZipFileEntry,
  maxBytes = Infinity,
  verifyCrc = false,
): Promise<Uint8Array> {
  const b = new Uint8Array(buf)
  const dv = new DataView(buf)

  // 本地文件头里的 nameLen / extraLen 可能和中央目录不一致，必须重新读
  if (entry.offset + 30 > b.length || dv.getUint32(entry.offset, true) !== 0x04034b50) {
    throw new Error('zip: 本地文件头损坏')
  }
  const dataStart = entry.offset + 30 + dv.getUint16(entry.offset + 26, true) + dv.getUint16(entry.offset + 28, true)
  // 0 字节是合法成员，不是“中央目录没给长度”。旧写法会从它的 dataStart 一直切到 ZIP 末尾，
  // 后台于是把整个压缩包当成 empty.txt 上传；Flash 的空响应兜底也会变成数 MB 垃圾数据。
  const end = dataStart + entry.compressedSize
  const raw = b.subarray(dataStart, Math.min(end, b.length))
  if (entry.uncompressedSize > maxBytes) throw new Error('zip: 解包后的 ROM 过大')

  const verify = (data: Uint8Array) => {
    if (data.byteLength !== entry.uncompressedSize) throw new Error('zip: 解包后的大小与目录不符')
    if (verifyCrc && crc32(data) !== entry.crc32) throw new Error('zip: ROM 校验失败（CRC-32 不匹配）')
    return data
  }

  if (entry.method === 0) {
    if (raw.byteLength > maxBytes) throw new Error('zip: 解包后的 ROM 过大')
    return verifyCrc ? verify(raw) : raw
  }
  if (entry.method !== 8) throw new Error(`zip: 不支持的压缩方式 ${entry.method}`)
  if (typeof DecompressionStream === 'undefined') throw new Error('zip: 浏览器不支持 DecompressionStream')

  let extracted = 0
  const limiter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      extracted += chunk.byteLength
      // ZIP 的元信息也可能说谎，不能只靠中央目录里声明的大小拦解压炸弹。
      if (extracted > maxBytes) throw new Error('zip: 解包后的 ROM 过大')
      controller.enqueue(chunk)
    },
  })
  const stream = rawDeflateStream(raw, entry.crc32, entry.uncompressedSize).pipeThrough(limiter)
  const data = new Uint8Array(await new Response(stream).arrayBuffer())
  return verify(data)
}

/**
 * 从 Blob 里的 ZIP 解出一项，结果仍是 Blob（交给 collect 决定落成真 Blob 还是内存块）。
 *
 * 只读本地头和这一项的压缩数据，不把整个压缩包变成 ArrayBuffer。entry 必须来自
 * assertValidZipBlob（它已核对本地头与数据范围都在文件内）。解出的字节数必须与中央目录一致：
 * deflate-raw 不校验 CRC，至少挡住截断和元信息说谎。
 */
export async function extractZipEntryFromBlob(
  blob: Blob,
  entry: ZipFileEntry,
  collect: (stream: ReadableStream<Uint8Array>) => Promise<Blob>,
  maxBytes = Infinity,
): Promise<Blob> {
  if (entry.uncompressedSize > maxBytes) throw new Error('zip: 解包后的 ROM 过大')
  const cachedHeader = validatedZipBlobLocalHeader(blob, entry.offset)
  const header = cachedHeader ?? new Uint8Array(await blob.slice(entry.offset, entry.offset + 30).arrayBuffer())
  const local = new DataView(header.buffer, header.byteOffset, header.byteLength)
  if (header.byteLength !== 30 || local.getUint32(0, true) !== 0x04034b50) throw new Error('zip: 本地文件头损坏')
  const dataStart = entry.offset + 30 + local.getUint16(26, true) + local.getUint16(28, true)
  if (dataStart + entry.compressedSize > blob.size) throw new Error('zip: 压缩数据超出文件范围')
  const raw = blob.slice(dataStart, dataStart + entry.compressedSize)
  let source: ReadableStream<Uint8Array>
  if (entry.method === 0) {
    source = typeof raw.stream === 'function'
      ? raw.stream()
      : new Blob([await raw.arrayBuffer()]).stream()
  } else if (entry.method === 8) {
    if (typeof DecompressionStream === 'undefined') throw new Error('zip: 浏览器不支持 DecompressionStream')
    // 内存 ROM 替身没有 stream()（见 memoryRom.ts），只能先取出这一段压缩数据。
    const input = typeof raw.stream === 'function' ? raw : new Uint8Array(await raw.arrayBuffer())
    source = rawDeflateStream(input, entry.crc32, entry.uncompressedSize)
  } else {
    throw new Error(`zip: 不支持的压缩方式 ${entry.method}`)
  }
  let extracted = 0
  const limiter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      extracted += chunk.byteLength
      if (extracted > maxBytes || extracted > entry.uncompressedSize) throw new Error('zip: 解包后的大小与目录不符')
      controller.enqueue(chunk)
    },
    flush() {
      if (extracted !== entry.uncompressedSize) throw new Error('zip: 解包后的大小与目录不符')
    },
  })
  return collect(source.pipeThrough(limiter))
}

/**
 * 解 raw deflate（ZIP 成员的格式）。
 *
 * `DecompressionStream('deflate-raw')` 要 Chrome 103 / Safari 16.4 / Firefox 113；更老但已有
 * DecompressionStream 的浏览器（Chrome 80+、国内不少套壳浏览器）构造时直接抛
 * 「Unsupported compression format」——2026-11-09 后台两次《暴力摩托》DOS 包因此整局起不来。
 * 它们都支持 'gzip'，而 gzip 就是「10 字节头 + 同一份 raw deflate + CRC-32 + 原长」：ZIP 中央目录
 * 正好给了这两个值，所以原样包一层就能解，结尾的校验和还白送一次完整性检查。
 */
export function rawDeflateStream(raw: Uint8Array | Blob, crc32: number, uncompressedSize: number): ReadableStream<Uint8Array> {
  const source = () => (raw instanceof Blob ? raw : new Blob([raw as BlobPart])).stream()
  try {
    return source().pipeThrough(new DecompressionStream('deflate-raw'))
  } catch {
    const header = new Uint8Array([0x1f, 0x8b, 0x08, 0, 0, 0, 0, 0, 0, 0xff])
    const trailer = new Uint8Array(8)
    const view = new DataView(trailer.buffer)
    view.setUint32(0, crc32 >>> 0, true)
    view.setUint32(4, uncompressedSize >>> 0, true)
    return new Blob([header, raw as BlobPart, trailer]).stream().pipeThrough(new DecompressionStream('gzip'))
  }
}

/**
 * 从 zip 里挑出最像 ROM 的那一项并解开。
 *
 * @param prefer 优先的扩展名（不带点，小写），按顺序匹配；都没命中就取最大的那个文件
 *               —— ROM 包里常常还塞着 readme.txt 之类的小文件。
 */
export async function extractRomFromZip(
  buf: ArrayBuffer,
  prefer: string[],
  maxBytes = Infinity,
  verifyCrc = false,
): Promise<{ name: string; data: Uint8Array }> {
  const entries = listZipEntries(buf)
  if (!entries.length) throw new Error('zip: 压缩包是空的或已损坏')

  const extOf = (n: string) => (n.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? '')
  let pick: ZipFileEntry | undefined
  for (const ext of prefer) {
    pick = entries.find((e) => extOf(e.name) === ext)
    if (pick) break
  }
  if (!pick) pick = entries.reduce((a, b2) => (b2.uncompressedSize > a.uncompressedSize ? b2 : a))

  return { name: pick.name, data: await extractZipEntry(buf, pick, maxBytes, verifyCrc) }
}

/* ══════════════════════════ 往包里追加成员 ══════════════════════════ */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[i] = c >>> 0
  }
  return t
})()

/** zip 成员用的 CRC-32（无符号）；传入上块结果可逐块校验流，不必整份读入内存。 */
export function crc32(data: Uint8Array, previous = 0): number {
  let c = (previous ^ 0xffffffff) >>> 0
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/**
 * 往一个现成的 zip 末尾追加几个**未压缩**成员，返回新包。
 *
 * 为什么是"追加"而不是"重打包"：改版包动辄 20 多 MB、二十几个成员，
 * 为了追加合成 ROM 把整包解压再压回去纯属浪费。zip 的结构允许直接接：
 * 原有成员的本地头和数据一个字节都不用动（中央目录里记的 localOffset 因此仍然有效），
 * 只要把新成员的本地头 + 数据插在**原中央目录之前**，再把中央目录整段抄过来、
 * 接上新成员的目录项、重写 EOCD 就行。
 *
 * 新成员一律 stored(0) 不压缩 —— 合成 ROM 只在本地递给引擎，省下的那点体积
 * 换不来 deflate 的时间，而且不用引 CompressionStream。
 *
 * 同名成员不会去重：调用方给的名字应该是新名字（见 data/arcadeHacks.ts 的合成产物命名）。
 */
export function appendZipEntries(
  buf: ArrayBuffer,
  additions: readonly { name: string; data: Uint8Array }[],
): Uint8Array {
  const b = new Uint8Array(buf)
  const dv = new DataView(buf)
  if (!additions.length) return b

  let eocd = -1
  const from = Math.max(0, b.length - 22 - 65535)
  for (let i = b.length - 22; i >= from; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('zip: 找不到中央目录结束记录，无法追加')

  const count = dv.getUint16(eocd + 10, true)
  const centralSize = dv.getUint32(eocd + 12, true)
  const centralOffset = dv.getUint32(eocd + 16, true)
  if (centralOffset + centralSize > b.length) throw new Error('zip: 中央目录越界，无法追加')

  const enc = new TextEncoder()
  const rows = additions.map((a) => ({ name: enc.encode(a.name), data: a.data, crc: crc32(a.data) }))

  const localBytes = rows.reduce((n, r) => n + 30 + r.name.length + r.data.length, 0)
  const centralBytes = rows.reduce((n, r) => n + 46 + r.name.length, 0)

  const out = new Uint8Array(centralOffset + localBytes + centralSize + centralBytes + 22)
  const ov = new DataView(out.buffer)
  let p = 0

  // 1) 原包里中央目录之前的全部内容（本地头 + 数据），原样搬过去
  out.set(b.subarray(0, centralOffset), p)
  p += centralOffset

  // 2) 新成员的本地头 + 数据。顺手记下每个的 localOffset，中央目录要用
  const offsets: number[] = []
  for (const r of rows) {
    offsets.push(p)
    ov.setUint32(p, 0x04034b50, true)
    ov.setUint16(p + 4, 20, true) // version needed
    ov.setUint16(p + 6, 0x0800, true) // 名字按 UTF-8（虽然这里都是 ASCII）
    ov.setUint16(p + 8, 0, true) // method = stored
    ov.setUint16(p + 10, 0, true) // time
    ov.setUint16(p + 12, 0x0021, true) // date = 1980-01-01，zip 的最小合法值
    ov.setUint32(p + 14, r.crc, true)
    ov.setUint32(p + 18, r.data.length, true)
    ov.setUint32(p + 22, r.data.length, true)
    ov.setUint16(p + 26, r.name.length, true)
    ov.setUint16(p + 28, 0, true) // extra
    out.set(r.name, p + 30)
    out.set(r.data, p + 30 + r.name.length)
    p += 30 + r.name.length + r.data.length
  }

  // 3) 原中央目录整段照抄 —— 里面记的 localOffset 都还在原位，不用修
  const newCentralOffset = p
  out.set(b.subarray(centralOffset, centralOffset + centralSize), p)
  p += centralSize

  // 4) 新成员的中央目录项
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]
    ov.setUint32(p, 0x02014b50, true)
    ov.setUint16(p + 4, 20, true) // version made by
    ov.setUint16(p + 6, 20, true) // version needed
    ov.setUint16(p + 8, 0x0800, true)
    ov.setUint16(p + 10, 0, true) // method = stored
    ov.setUint16(p + 12, 0, true) // time
    ov.setUint16(p + 14, 0x0021, true) // date
    ov.setUint32(p + 16, r.crc, true)
    ov.setUint32(p + 20, r.data.length, true)
    ov.setUint32(p + 24, r.data.length, true)
    ov.setUint16(p + 28, r.name.length, true)
    ov.setUint16(p + 30, 0, true) // extra
    ov.setUint16(p + 32, 0, true) // comment
    ov.setUint16(p + 34, 0, true) // disk start
    ov.setUint16(p + 36, 0, true) // internal attrs
    ov.setUint32(p + 38, 0, true) // external attrs
    ov.setUint32(p + 42, offsets[i], true)
    out.set(r.name, p + 46)
    p += 46 + r.name.length
  }

  // 5) 新的 EOCD
  ov.setUint32(p, 0x06054b50, true)
  ov.setUint16(p + 4, 0, true) // this disk
  ov.setUint16(p + 6, 0, true) // disk with central dir
  ov.setUint16(p + 8, count + rows.length, true)
  ov.setUint16(p + 10, count + rows.length, true)
  ov.setUint32(p + 12, centralSize + centralBytes, true)
  ov.setUint32(p + 16, newCentralOffset, true)
  ov.setUint16(p + 20, 0, true) // comment length
  return out
}
