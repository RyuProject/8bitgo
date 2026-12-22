import { compressSaveBytes, decompressSaveBytes, MAX_COMPRESSED_SAVE_BYTES } from './saveArchiveCompression'
import { arcadeSaveByteLimit } from './saveSizePolicy'

/**
 * 8BitGo 通用存档容器。
 *
 * 模拟器真正吃的是 payload；外面的短文件头只负责在读取前回答三件事：
 *   1. 这是哪个运行时、哪款游戏、哪个槽位的存档；
 *   2. 它由哪一代核心生成；
 *   3. 文件有没有被截断或损坏。
 *
 * 旧存档没有 MAGIC 时仍按裸 payload 读取，升级不会把玩家已有文件作废。
 */

const MAGIC = new TextEncoder().encode('8BGSAVE1')
const PREFIX_BYTES = MAGIC.length + 4
const MAX_HEADER_BYTES = 64 * 1024

/** 文件选择器给出的 size 可在读取正文前取得；先按运行时上限挡住误选 ROM 和异常大文件。 */
export function maxSaveArchiveBytes(payloadBytes: number): number {
  if (!Number.isSafeInteger(payloadBytes) || payloadBytes < 0) throw new Error('存档大小上限不合法')
  const total = payloadBytes + PREFIX_BYTES + MAX_HEADER_BYTES
  if (!Number.isSafeInteger(total)) throw new Error('存档大小上限不合法')
  return total
}

export interface SaveArchiveDetails {
  core?: string
  build?: string
  /** 有内容哈希时放哈希；暂时没有时，gameSlug 本身仍会做第一层身份校验。 */
  romFingerprint?: string
  format?: string
}

export interface SaveArchiveCoordinate {
  runtime: string
  gameSlug: string
  slot: number
}

export interface SaveArchiveHeader extends SaveArchiveCoordinate, SaveArchiveDetails {
  schema: 1
  createdAt: number
  payloadBytes: number
  checksum: string
  /** 压缩时长度和校验仍指向解压后的原始载荷。 */
  encoding?: 'gzip'
}

export class SaveArchiveSizeError extends Error {
  constructor() { super('存档文件超过大小上限') }
}

/** 只压缩已知 NDS 核心的即时快照，游戏内电池档保持原格式。 */
export function canCompressNdsSave(bytes: number, details?: SaveArchiveDetails): boolean {
  return bytes >= 1024 * 1024 && bytes <= MAX_COMPRESSED_SAVE_BYTES &&
    details?.format === 'emulatorjs-state' &&
    ['melondsds', 'melonds', 'desmume', 'desmume2015'].includes(details.core ?? '')
}

/** 只有已知街机核心的即时状态才使用较大的展开预算。 */
export function isArcadeSaveDetails(details?: SaveArchiveDetails): boolean {
  return details?.format === 'emulatorjs-state' &&
    ['fbneo', 'fbneo-lowmem', 'fbneo-wofcn', 'fbalpha2012_cps1', 'fbalpha2012_cps2',
      'mame2003', 'mame2003_plus', 'mame-current'].includes(details.core ?? '')
}

/** 街机整机快照常含大量空白内存，限定核心和设备预算后再压缩。 */
export function canCompressArcadeSave(bytes: number, details?: SaveArchiveDetails): boolean {
  return bytes >= 1024 * 1024 && bytes <= arcadeSaveByteLimit() && isArcadeSaveDetails(details)
}

export interface DecodedSaveArchive {
  payload: Uint8Array
  /** null 表示升级前的裸存档；调用方仍应允许读取。 */
  header: SaveArchiveHeader | null
}

/** 本地 IDB 中保存的是原始载荷，核心/格式元数据单独存；读取时用同一规则拒绝串档。 */
export function assertSaveDetailsCompatible(
  expected: Pick<SaveArchiveDetails, 'core' | 'format' | 'romFingerprint'> | undefined,
  actual: Pick<SaveArchiveDetails, 'core' | 'format' | 'romFingerprint'> | undefined,
): void {
  if (expected?.core && actual?.core && expected.core !== actual.core) {
    throw new Error('这份存档来自不同的模拟核心')
  }
  if (expected?.format && actual?.format && expected.format !== actual.format) {
    throw new Error('这份存档格式与当前运行时不兼容')
  }
  if (expected?.romFingerprint && actual?.romFingerprint && expected.romFingerprint !== actual.romFingerprint) {
    throw new Error('这份存档来自不同版本的游戏 ROM')
  }
}

/** 即使没有游戏 slug、无法包通用文件头，也绝不允许把空 Blob 报成保存成功。 */
export function assertNonEmptySaveBlob(blob: Blob | null | undefined): asserts blob is Blob {
  if (!blob || !Number.isSafeInteger(blob.size) || blob.size <= 0) throw new Error('存档是空的')
}

/**
 * 核心接口接收 ArrayBuffer。整段 Uint8Array 可直接交给核心；只有容器载荷是子视图时才复制，
 * 避免 PSP / Dolphin 本地读档先复制一次，适配器为 postMessage 再复制一次。
 */
export function saveLoadArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = bytes.buffer
  if (buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === buffer.byteLength) {
    return buffer
  }
  return bytes.slice().buffer as ArrayBuffer
}

function cleanDetail(value: string | undefined): string | undefined {
  if (!value) return undefined
  const next = value.trim()
  return next ? next.slice(0, 160) : undefined
}

function hex(bytes: Uint8Array): string {
  let out = ''
  for (const value of bytes) out += value.toString(16).padStart(2, '0')
  return out
}

function fnv1a(bytes: Uint8Array, initial = 0x811c9dc5): number {
  let hash = initial
  for (const value of bytes) {
    hash ^= value
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

/** WebView 没有 SubtleCrypto 时仍给一份校验；正常的小存档优先走原生 SHA-256。 */
async function checksum(bytes: Uint8Array, algorithm?: 'sha256' | 'fnv1a32'): Promise<string> {
  if (algorithm !== 'fnv1a32') {
    try {
      const subtle = globalThis.crypto?.subtle
      if (subtle) {
        const digest = await subtle.digest('SHA-256', bytes as unknown as BufferSource)
        return `sha256:${hex(new Uint8Array(digest))}`
      }
    } catch {
      if (algorithm === 'sha256') throw new Error('当前浏览器无法校验这份 SHA-256 存档')
    }
    if (algorithm === 'sha256') throw new Error('当前浏览器无法校验这份 SHA-256 存档')
  }
  let hash = 0x811c9dc5
  const chunkSize = 4 * 1024 * 1024
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    hash = fnv1a(bytes.subarray(offset, offset + chunkSize), hash)
    if (offset + chunkSize < bytes.length) await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }
  return `fnv1a32:${hash.toString(16).padStart(8, '0')}`
}

function hasMagic(bytes: Uint8Array): boolean {
  if (bytes.length < MAGIC.length) return false
  for (let i = 0; i < MAGIC.length; i++) if (bytes[i] !== MAGIC[i]) return false
  return true
}

/** 识别归档签名，避免截断头或未知版本被误当成升级前的裸存档交给核心。 */
function startsWithArchiveSignature(bytes: Uint8Array): boolean {
  const signatureBytes = MAGIC.length - 1
  const matchedBytes = Math.min(bytes.length, signatureBytes)
  if (!matchedBytes) return false
  for (let i = 0; i < matchedBytes; i++) if (bytes[i] !== MAGIC[i]) return false
  return true
}

function archivePrefix(
  coordinate: SaveArchiveCoordinate,
  details: SaveArchiveDetails,
  createdAt: number,
  payloadBytes: number,
  payloadChecksum: string,
  encoding?: 'gzip',
): Uint8Array {
  const header: SaveArchiveHeader = {
    schema: 1,
    runtime: coordinate.runtime,
    gameSlug: coordinate.gameSlug,
    slot: coordinate.slot,
    createdAt,
    payloadBytes,
    checksum: payloadChecksum,
    encoding,
    core: cleanDetail(details.core),
    build: cleanDetail(details.build),
    romFingerprint: cleanDetail(details.romFingerprint),
    format: cleanDetail(details.format),
  }
  const headerBytes = new TextEncoder().encode(JSON.stringify(header))
  if (!headerBytes.length || headerBytes.length > MAX_HEADER_BYTES) throw new Error('存档文件头太大')

  const out = new Uint8Array(PREFIX_BYTES + headerBytes.length)
  out.set(MAGIC, 0)
  new DataView(out.buffer).setUint32(MAGIC.length, headerBytes.length, true)
  out.set(headerBytes, PREFIX_BYTES)
  return out
}

export async function encodeSaveArchive(
  payload: Uint8Array,
  coordinate: SaveArchiveCoordinate,
  details: SaveArchiveDetails = {},
  createdAt = Date.now(),
  options: { compressNds?: boolean; compressArcade?: boolean; maxBytes?: number } = {},
): Promise<Uint8Array> {
  if (!payload.length) throw new Error('存档是空的')
  const shouldCompress = (options.compressNds && canCompressNdsSave(payload.length, details)) ||
    (options.compressArcade && canCompressArcadeSave(payload.length, details))
  // 云端有单份上限时提前停止无收益的压缩，避免为大快照积累整份压缩副本。
  const compressed = shouldCompress
    ? await compressSaveBytes(payload, options.compressArcade && isArcadeSaveDetails(details) ? arcadeSaveByteLimit() : MAX_COMPRESSED_SAVE_BYTES,
      options.maxBytes ?? payload.length)
    : null
  const body = compressed ?? payload
  if (options.maxBytes !== undefined && body.length >= options.maxBytes) throw new SaveArchiveSizeError()
  const encoding = compressed ? 'gzip' as const : undefined
  // 超大街机状态使用分块校验，避免 Web Crypto 为整份输入再分配副本。
  const digest = await checksum(payload, payload.length > 64 * 1024 * 1024 && isArcadeSaveDetails(details) ? 'fnv1a32' : undefined)
  const prefix = archivePrefix(coordinate, details, createdAt, payload.length, digest, encoding)
  if (options.maxBytes !== undefined && prefix.length + body.length > options.maxBytes) throw new SaveArchiveSizeError()
  const out = new Uint8Array(prefix.length + body.length)
  out.set(prefix, 0)
  out.set(body, prefix.length)
  return out
}

/**
 * 大型 Dolphin / PSP 状态直接下载时不能先整体转成 ArrayBuffer：256MB 的 Blob 再复制两遍，
 * 移动端很容易在“保存成功后准备下载”这一步反而 OOM。逐片计算校验并用 Blob 拼接，不复制正文。
 */
export async function encodeSaveArchiveBlob(
  payload: Blob,
  coordinate: SaveArchiveCoordinate,
  details: SaveArchiveDetails = {},
  createdAt = Date.now(),
): Promise<Blob> {
  assertNonEmptySaveBlob(payload)
  let hash = 0x811c9dc5
  const chunkBytes = 1024 * 1024
  for (let offset = 0; offset < payload.size; offset += chunkBytes) {
    const chunk = new Uint8Array(await payload.slice(offset, offset + chunkBytes).arrayBuffer())
    hash = fnv1a(chunk, hash)
  }
  const digest = `fnv1a32:${hash.toString(16).padStart(8, '0')}`
  const prefix = archivePrefix(coordinate, details, createdAt, payload.size, digest)
  return new Blob([prefix as BlobPart, payload], { type: 'application/octet-stream' })
}

function parseArchiveHeader(
  bytes: Uint8Array,
  archiveBytes: number,
  expected?: Partial<SaveArchiveCoordinate>,
  expectedDetails?: Pick<SaveArchiveDetails, 'core' | 'format' | 'romFingerprint'>,
): { header: SaveArchiveHeader; payloadOffset: number } {
  if (archiveBytes < PREFIX_BYTES || bytes.byteLength < PREFIX_BYTES) throw new Error('存档文件头不完整')
  const headerLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    .getUint32(MAGIC.length, true)
  const payloadOffset = PREFIX_BYTES + headerLength
  if (!headerLength || headerLength > MAX_HEADER_BYTES || payloadOffset > archiveBytes || payloadOffset > bytes.byteLength) {
    throw new Error('存档文件头损坏')
  }

  let header: SaveArchiveHeader
  try {
    header = JSON.parse(new TextDecoder().decode(bytes.subarray(PREFIX_BYTES, payloadOffset))) as SaveArchiveHeader
  } catch {
    throw new Error('存档文件头无法解析')
  }
  if (
    header?.schema !== 1 ||
    typeof header.runtime !== 'string' ||
    typeof header.gameSlug !== 'string' ||
    !Number.isInteger(header.slot) ||
    !Number.isInteger(header.payloadBytes) ||
    header.payloadBytes <= 0 ||
    typeof header.checksum !== 'string' ||
    (header.encoding !== undefined && header.encoding !== 'gzip')
  ) {
    throw new Error('存档文件头格式不正确')
  }
  if (expected?.runtime !== undefined && header.runtime !== expected.runtime) throw new Error('这份存档来自另一个模拟器')
  if (expected?.gameSlug !== undefined && header.gameSlug !== expected.gameSlug) throw new Error('这份存档属于另一款游戏')
  if (expected?.slot !== undefined && header.slot !== expected.slot) throw new Error('这份存档属于另一个存档位')
  /**
   * 坐标相同并不等于状态 ABI 相同：后台改了核心、或同一游戏换了不同 ROM 时，
   * 把旧快照直接交给核心的结果通常是花屏/崩溃而不是一条可理解的错误。
   * 旧容器和没有记录该字段的早期容器继续放行，避免本次升级把玩家历史导出档作废；
   * build 则故意不硬拦，真正不兼容的构建已经由各适配器写入 archive key 做物理隔离。
   */
  assertSaveDetailsCompatible(expectedDetails, header)
  const storedBytes = archiveBytes - payloadOffset
  const expandedLimit = isArcadeSaveDetails(header) ? arcadeSaveByteLimit() : MAX_COMPRESSED_SAVE_BYTES
  if (!storedBytes || (!header.encoding && header.payloadBytes !== storedBytes) ||
      (header.encoding && (header.payloadBytes > expandedLimit || storedBytes >= header.payloadBytes))) {
    throw new Error('存档文件不完整')
  }
  return { header, payloadOffset }
}

async function verifyPayload(payload: Uint8Array, header: SaveArchiveHeader): Promise<void> {
  const algorithm = header.checksum.startsWith('fnv1a32:') ? 'fnv1a32' : 'sha256'
  if ((await checksum(payload, algorithm)) !== header.checksum) throw new Error('存档校验失败，文件可能已损坏')
}

export async function decodeSaveArchive(
  bytes: Uint8Array,
  expected?: Partial<SaveArchiveCoordinate>,
  expectedDetails?: Pick<SaveArchiveDetails, 'core' | 'format' | 'romFingerprint'>,
): Promise<DecodedSaveArchive> {
  // 兼容上线前已经存在的云端、本地和手工导出文件。
  if (!bytes.length) throw new Error('存档文件为空')
  if (!hasMagic(bytes)) {
    if (startsWithArchiveSignature(bytes)) throw new Error('存档文件头不完整或版本不受支持')
    return { payload: bytes, header: null }
  }
  const parsed = parseArchiveHeader(bytes, bytes.byteLength, expected, expectedDetails)
  // 返回视图，避免把大型状态正文再复制一份；调用方应把它当作只读输入。
  const stored = bytes.subarray(parsed.payloadOffset)
  const payload = parsed.header.encoding ? await decompressSaveBytes(stored, parsed.header.payloadBytes,
    isArcadeSaveDetails(parsed.header) ? arcadeSaveByteLimit() : MAX_COMPRESSED_SAVE_BYTES) : stored
  await verifyPayload(payload, parsed.header)
  return { payload, header: parsed.header }
}

/**
 * 从玩家选中的大文件读档时先解析小文件头，再只把状态正文读进内存一次。
 * 旧实现先把整份归档读成 ArrayBuffer，再 slice 出同样大的 payload；PSP / Dolphin
 * 的大状态会同时占两份内存，移动设备因此可能在读档前就被浏览器杀掉。
 */
async function readArchiveHeaderBlob(
  archive: Blob,
  expected?: Partial<SaveArchiveCoordinate>,
  expectedDetails?: Pick<SaveArchiveDetails, 'core' | 'format' | 'romFingerprint'>,
): Promise<{ header: SaveArchiveHeader; payloadOffset: number } | null> {
  if (!archive.size) throw new Error('存档是空的')
  if (!Number.isSafeInteger(archive.size)) throw new Error('存档文件大小无效')

  const prefix = new Uint8Array(await archive.slice(0, PREFIX_BYTES).arrayBuffer())
  if (!hasMagic(prefix)) {
    if (startsWithArchiveSignature(prefix)) throw new Error('存档文件头不完整或版本不受支持')
    return null
  }
  if (prefix.byteLength < PREFIX_BYTES) throw new Error('存档文件头不完整')

  const headerLength = new DataView(prefix.buffer, prefix.byteOffset, prefix.byteLength)
    .getUint32(MAGIC.length, true)
  const headerEnd = PREFIX_BYTES + headerLength
  if (!headerLength || headerLength > MAX_HEADER_BYTES || headerEnd > archive.size) throw new Error('存档文件头损坏')

  const headerBytes = new Uint8Array(headerEnd)
  headerBytes.set(prefix)
  headerBytes.set(new Uint8Array(await archive.slice(PREFIX_BYTES, headerEnd).arrayBuffer()), PREFIX_BYTES)
  return parseArchiveHeader(headerBytes, archive.size, expected, expectedDetails)
}

/** 只读文件头以选择恢复方式，正文仍须由解码器校验。 */
export async function inspectSaveArchiveBlob(archive: Blob): Promise<SaveArchiveHeader | null> {
  return (await readArchiveHeaderBlob(archive))?.header ?? null
}

export async function decodeSaveArchiveBlob(
  archive: Blob,
  expected?: Partial<SaveArchiveCoordinate>,
  expectedDetails?: Pick<SaveArchiveDetails, 'core' | 'format' | 'romFingerprint'>,
): Promise<DecodedSaveArchive> {
  const parsed = await readArchiveHeaderBlob(archive, expected, expectedDetails)
  if (!parsed) return { payload: new Uint8Array(await archive.arrayBuffer()), header: null }
  const stored = new Uint8Array(await archive.slice(parsed.payloadOffset).arrayBuffer())
  const payload = parsed.header.encoding ? await decompressSaveBytes(stored, parsed.header.payloadBytes,
    isArcadeSaveDetails(parsed.header) ? arcadeSaveByteLimit() : MAX_COMPRESSED_SAVE_BYTES) : stored
  await verifyPayload(payload, parsed.header)
  return { payload, header: parsed.header }
}
