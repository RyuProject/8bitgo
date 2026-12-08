/**
 * Play! 的 PS2 记忆卡目录默认落在 Emscripten 的内存文件系统；没有持久化时，刷新页面就会丢游戏进度。
 * 这里把两张卡的文件树压成一个有边界、可校验的二进制快照，放进站点 IndexedDB。
 */
import { idbDelete, idbGet, idbPut } from '@/lib/idb'
import type { BatteryFs } from './batterySync'

export const PLAY_MEMORY_CARD_ROOTS = ['/vfs/mc0', '/vfs/mc1'] as const
export const PLAY_MEMORY_CARD_SAVE_PATH = '/data/saves/ps2/memorycards.8bg'
const MAGIC = new Uint8Array([0x38, 0x42, 0x47, 0x50, 0x53, 0x32, 0x4d, 0x43]) // 8BGPS2MC
const VERSION = 1
const HEADER_BYTES = MAGIC.length + 2 + 4
const CHECKSUM_BYTES = 4
const MAX_FILES = 4096
const MAX_PATH_BYTES = 2048
const MAX_FILE_BYTES = 16 * 1024 * 1024
const MAX_ARCHIVE_BYTES = 40 * 1024 * 1024
const KEY_PREFIX = '8bitgo.play.memory-card.v1:'
const DEFAULT_READ_TIMEOUT_MS = 3_000
const DEFAULT_WRITE_TIMEOUT_MS = 8_000

export interface PlayMemoryCardFile {
  path: string
  data: Uint8Array
}

export interface PlayMemoryCardFs {
  mkdir(path: string): void
  readdir(path: string): string[]
  stat(path: string): { mode: number }
  isDir(mode: number): boolean
  readFile(path: string): Uint8Array
  writeFile(path: string, data: Uint8Array): void
}

export interface PlayMemoryCardStorage {
  get(key: string): Promise<Uint8Array | null>
  put(key: string, data: Uint8Array): Promise<boolean>
  delete(key: string): Promise<boolean>
}

export interface PlayMemoryCardStorageTimeouts {
  readMs: number
  writeMs: number
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<{ value: T; timedOut: boolean }> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  try {
    const value = await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true
          resolve(fallback)
        }, timeoutMs)
      }),
    ])
    return { value, timedOut }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

const defaultStorage: PlayMemoryCardStorage = {
  async get(key) {
    const entry = await idbGet(key).catch(() => null)
    return entry?.data ?? null
  },
  put: (key, data) => idbPut(key, data).catch(() => false),
  delete: (key) => idbDelete(key).catch(() => false),
}

function checksum(bytes: Uint8Array, end = bytes.length): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < end; i++) {
    hash ^= bytes[i]
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

function isSafeRelativePath(path: string): boolean {
  if (!path || path.length > 8192 || path.includes('\\') || path.includes('\0')) return false
  const parts = path.split('/')
  if (parts.length < 2 || (parts[0] !== 'mc0' && parts[0] !== 'mc1')) return false
  return parts.every((part) => Boolean(part) && part !== '.' && part !== '..')
}

export function encodePlayMemoryCards(files: readonly PlayMemoryCardFile[]): Uint8Array {
  if (files.length > MAX_FILES) throw new Error('PS2 记忆卡文件太多')
  const encoder = new TextEncoder()
  const prepared: Array<{ path: string; pathBytes: Uint8Array; data: Uint8Array }> = []
  const seen = new Set<string>()
  let total = HEADER_BYTES + CHECKSUM_BYTES
  for (const file of files) {
    if (!isSafeRelativePath(file.path)) throw new Error('PS2 记忆卡路径无效')
    const canonical = file.path.toLowerCase()
    if (seen.has(canonical)) throw new Error('PS2 记忆卡存在重复路径')
    seen.add(canonical)
    if (!(file.data instanceof Uint8Array) || file.data.byteLength > MAX_FILE_BYTES) throw new Error('PS2 记忆卡文件大小无效')
    const path = encoder.encode(file.path)
    if (!path.byteLength || path.byteLength > MAX_PATH_BYTES) throw new Error('PS2 记忆卡路径过长')
    total += 2 + 4 + path.byteLength + file.data.byteLength
    if (total > MAX_ARCHIVE_BYTES) throw new Error('PS2 记忆卡快照超过安全上限')
    prepared.push({ path: file.path, pathBytes: path, data: file.data })
  }
  prepared.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)

  const archive = new Uint8Array(total)
  archive.set(MAGIC)
  const view = new DataView(archive.buffer)
  view.setUint16(MAGIC.length, VERSION, true)
  view.setUint32(MAGIC.length + 2, prepared.length, true)
  let offset = HEADER_BYTES
  for (const file of prepared) {
    view.setUint16(offset, file.pathBytes.byteLength, true)
    view.setUint32(offset + 2, file.data.byteLength, true)
    offset += 6
    archive.set(file.pathBytes, offset)
    offset += file.pathBytes.byteLength
    archive.set(file.data, offset)
    offset += file.data.byteLength
  }
  view.setUint32(offset, checksum(archive, offset), true)
  return archive
}

export function decodePlayMemoryCards(archive: Uint8Array): PlayMemoryCardFile[] {
  if (archive.byteLength < HEADER_BYTES + CHECKSUM_BYTES || archive.byteLength > MAX_ARCHIVE_BYTES) {
    throw new Error('PS2 记忆卡快照长度无效')
  }
  for (let i = 0; i < MAGIC.length; i++) if (archive[i] !== MAGIC[i]) throw new Error('PS2 记忆卡快照格式不支持')
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength)
  if (view.getUint16(MAGIC.length, true) !== VERSION) throw new Error('PS2 记忆卡快照版本不支持')
  const count = view.getUint32(MAGIC.length + 2, true)
  if (count > MAX_FILES) throw new Error('PS2 记忆卡文件数无效')
  const checksumOffset = archive.byteLength - CHECKSUM_BYTES
  if (view.getUint32(checksumOffset, true) !== checksum(archive, checksumOffset)) throw new Error('PS2 记忆卡快照校验失败')

  const decoder = new TextDecoder('utf-8', { fatal: true })
  const files: PlayMemoryCardFile[] = []
  const seen = new Set<string>()
  let offset = HEADER_BYTES
  for (let i = 0; i < count; i++) {
    if (offset + 6 > checksumOffset) throw new Error('PS2 记忆卡快照被截断')
    const pathLength = view.getUint16(offset, true)
    const dataLength = view.getUint32(offset + 2, true)
    offset += 6
    if (!pathLength || pathLength > MAX_PATH_BYTES || dataLength > MAX_FILE_BYTES || offset + pathLength + dataLength > checksumOffset) {
      throw new Error('PS2 记忆卡条目长度无效')
    }
    let path: string
    try {
      path = decoder.decode(archive.subarray(offset, offset + pathLength))
    } catch {
      throw new Error('PS2 记忆卡路径编码无效')
    }
    if (!isSafeRelativePath(path) || seen.has(path.toLowerCase())) throw new Error('PS2 记忆卡路径不安全或重复')
    seen.add(path.toLowerCase())
    offset += pathLength
    files.push({ path, data: archive.subarray(offset, offset + dataLength) })
    offset += dataLength
  }
  if (offset !== checksumOffset) throw new Error('PS2 记忆卡快照包含多余数据')
  return files
}

function ensureDirectory(fs: PlayMemoryCardFs, path: string): void {
  const parts = path.split('/').filter(Boolean)
  let current = ''
  for (const part of parts) {
    current += `/${part}`
    try {
      if (fs.isDir(fs.stat(current).mode)) continue
    } catch {
      // Emscripten MEMFS 不会自动创建父目录。
    }
    fs.mkdir(current)
  }
}

function walkFiles(fs: PlayMemoryCardFs, root: string, rel = ''): PlayMemoryCardFile[] {
  const directory = rel ? `${root}/${rel}` : root
  const files: PlayMemoryCardFile[] = []
  for (const name of fs.readdir(directory)) {
    if (name === '.' || name === '..') continue
    if (!name || name.includes('/') || name.includes('\\') || name.includes('\0')) throw new Error('PS2 记忆卡目录包含无效文件名')
    const childRel = rel ? `${rel}/${name}` : name
    const absolute = `${root}/${childRel}`
    if (fs.isDir(fs.stat(absolute).mode)) {
      files.push(...walkFiles(fs, root, childRel))
    } else {
      const relativeRoot = root.endsWith('/mc0') ? 'mc0' : 'mc1'
      files.push({ path: `${relativeRoot}/${childRel}`, data: fs.readFile(absolute) })
      if (files.length > MAX_FILES) throw new Error('PS2 记忆卡文件太多')
    }
  }
  return files
}

export function capturePlayMemoryCards(fs: PlayMemoryCardFs): Uint8Array {
  const files: PlayMemoryCardFile[] = []
  for (const root of PLAY_MEMORY_CARD_ROOTS) files.push(...walkFiles(fs, root))
  return encodePlayMemoryCards(files)
}

export function restorePlayMemoryCards(fs: PlayMemoryCardFs, archive: Uint8Array): number {
  const files = decodePlayMemoryCards(archive)
  for (const root of PLAY_MEMORY_CARD_ROOTS) ensureDirectory(fs, root)
  for (const file of files) {
    const root = file.path.startsWith('mc0/') ? '/vfs/mc0' : '/vfs/mc1'
    const relativePath = file.path.slice(4)
    const absolute = `${root}/${relativePath}`
    ensureDirectory(fs, absolute.slice(0, absolute.lastIndexOf('/')))
    fs.writeFile(absolute, file.data)
  }
  return files.length
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false
  return true
}

/** 把自动存储限制在单局 PS2 游戏自己的 key；没有 slug 时不可能安全区分本地光盘。 */
export function createPlayMemoryCardPersistence(
  gameSlug: string | undefined,
  fs: PlayMemoryCardFs,
  storage: PlayMemoryCardStorage = defaultStorage,
  timeouts: PlayMemoryCardStorageTimeouts = { readMs: DEFAULT_READ_TIMEOUT_MS, writeMs: DEFAULT_WRITE_TIMEOUT_MS },
) {
  const key = gameSlug && gameSlug.length <= 512 ? `${KEY_PREFIX}${encodeURIComponent(gameSlug)}` : ''
  let lastSnapshot: Uint8Array | null = null
  let queue: Promise<'saved' | 'unchanged' | 'cleared' | 'failed'> = Promise.resolve('unchanged')

  const restore = async (): Promise<'restored' | 'empty' | 'disabled' | 'corrupt' | 'unavailable'> => {
    for (const root of PLAY_MEMORY_CARD_ROOTS) ensureDirectory(fs, root)
    if (!key) return 'disabled'
    const result = await withTimeout(storage.get(key).catch(() => null), timeouts.readMs, null)
    if (result.timedOut) return 'unavailable'
    const stored = result.value
    if (!stored) return 'empty'
    try {
      const snapshot = stored.slice()
      restorePlayMemoryCards(fs, snapshot)
      lastSnapshot = snapshot
      return 'restored'
    } catch {
      return 'corrupt'
    }
  }

  const snapshot = (): Uint8Array => capturePlayMemoryCards(fs)
  const hasFiles = (): boolean => decodePlayMemoryCards(snapshot()).length > 0
  const applySnapshot = (archive: Uint8Array): void => {
    restorePlayMemoryCards(fs, archive)
    // 云端回来的数据还没写入本机 IndexedDB；下一次 flush 必须先落本地。
    lastSnapshot = null
  }
  const saveCloudConflict = async (path: string, data: Uint8Array): Promise<boolean> => {
    if (!key || !path.startsWith(`${PLAY_MEMORY_CARD_SAVE_PATH}.cloud-`) || !path.endsWith('.bak')) return false
    const result = await withTimeout(
      storage.put(`${key}:conflict:${encodeURIComponent(path.slice(PLAY_MEMORY_CARD_SAVE_PATH.length + 1))}`, data).catch(() => false),
      timeouts.writeMs,
      false,
    )
    return result.value && !result.timedOut
  }

  const flush = (): Promise<'saved' | 'unchanged' | 'cleared' | 'failed'> => {
    if (!key) return Promise.resolve('unchanged')
    let snapshot: Uint8Array
    try {
      snapshot = capturePlayMemoryCards(fs)
    } catch {
      return Promise.resolve('failed')
    }
    const emptySnapshot = decodePlayMemoryCards(snapshot).length === 0
    const operation = queue.then(async () => {
      if (emptySnapshot) {
        if (!lastSnapshot) return 'unchanged' as const
        const result = await withTimeout(storage.delete(key).catch(() => false), timeouts.writeMs, false)
        if (!result.value || result.timedOut) return 'failed' as const
        lastSnapshot = null
        return 'cleared' as const
      }
      if (lastSnapshot && equalBytes(lastSnapshot, snapshot)) return 'unchanged' as const
      const result = await withTimeout(storage.put(key, snapshot).catch(() => false), timeouts.writeMs, false)
      if (!result.value || result.timedOut) return 'failed' as const
      lastSnapshot = snapshot
      return 'saved' as const
    }).catch(() => 'failed' as const)
    queue = operation
    return operation
  }

  return { key, restore, flush, snapshot, hasFiles, applySnapshot, saveCloudConflict }
}

/** batterySync 用独立 play runtime + slot 9 保存 PS2 记忆卡快照，避免和 EmulatorJS SRAM / 即时状态混用。 */
export function createPlayMemoryCardBatteryFs(
  persistence: ReturnType<typeof createPlayMemoryCardPersistence>,
): BatteryFs {
  return {
    analyzePath: (path) => ({ exists: path === PLAY_MEMORY_CARD_SAVE_PATH && persistence.hasFiles() }),
    readFile: (path) => {
      if (path !== PLAY_MEMORY_CARD_SAVE_PATH || !persistence.hasFiles()) throw new Error('ENOENT')
      return persistence.snapshot()
    },
    writeFile: async (path, data) => {
      if (path === PLAY_MEMORY_CARD_SAVE_PATH) {
        persistence.applySnapshot(data)
        return
      }
      if (!await persistence.saveCloudConflict(path, data)) throw new Error('PS2 云端记忆卡冲突副本写入本机失败')
    },
    mkdir: () => {},
  }
}
