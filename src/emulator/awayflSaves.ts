import { snapshotFlashStorage, restoreFlashStorageSnapshot } from './ruffleSaves'
import { FLASH_SAVE_MAX_BYTES, FLASH_SAVE_MAX_SLOTS, FLASH_SAVE_MAX_SLOT_NAME, isFlashBase64 } from './flashSaveIntegrity'

/** AwayFL 的 SharedObject 编码与 Ruffle 的 SOL 不同，导出时必须明确区分。 */
export const AWAYFL_SAVE_FORMAT = '8bitgo-awayfl-save'
export const AWAYFL_SAVE_MAX_BYTES = FLASH_SAVE_MAX_BYTES

/** 编码整个游戏标识，避免分隔符或截断让两款游戏共用存档。 */
export function awayflStoragePrefix(id: string): string {
  return `8bitgo.awayfl-v2.${encodeURIComponent(id)}:`
}

export function oldAwayflStoragePrefix(id: string): string {
  return `8bitgo.awayfl.${id.replace(/[^\w~:.-]+/g, '_').slice(0, 120) || 'unknown'}:`
}

export function validAwayflEntries(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const entries = Object.entries(value)
  if (!entries.length || entries.length > FLASH_SAVE_MAX_SLOTS) return false
  let characters = 0
  return entries.every(([key, data]) => {
    if (!key || key.length > FLASH_SAVE_MAX_SLOT_NAME || key.includes('\0') || typeof data !== 'string') return false
    characters += key.length + data.length
    if (characters > FLASH_SAVE_MAX_BYTES) return false
    // AVM2 使用带版本号的 AMF，AVM1 使用 JSON。不能把 Ruffle 的 SOL 当作 AwayFL 进度。
    if (data.startsWith('AWAY')) {
      if (!/^AWAY[123],/.test(data)) return false
      // SharedObject 的根值应是 AMF3 对象或数组。旧文件可能没有校验值，
      // 先核对头部，避免把可解码但根本不是对象的内容交给运行时后静默变成空档。
      const encoded = data.slice(6)
      if (encoded.length < 4 || !isFlashBase64(encoded)) return false
      try {
        const marker = atob(encoded.slice(0, 4)).charCodeAt(0)
        return marker === 0x0a || marker === 0x09
      } catch { return false }
    }
    try {
      const parsed: unknown = JSON.parse(data)
      return Boolean(parsed && typeof parsed === 'object')
    } catch { return false }
  })
}

export interface AwayflSaveFile {
  format: typeof AWAYFL_SAVE_FORMAT
  version: 1
  slug: string
  savedAt: string
  checksum?: string
  entries: Record<string, string>
}

export interface AwayflHostSaves {
  flush(): void
  snapshot(): Record<string, string>
  matches(): boolean
  basedOn(entries: Record<string, string>): boolean
  commit(): boolean
  freeze(): void
  resume(): void
  persistent(): boolean
}

/** 只读指定前缀。旧版前缀可能来自同名文件，只在身份可确定或玩家主动恢复时使用。 */
export function readAwayflEntries(store: Storage, prefix: string): Record<string, string> {
  const entries: Record<string, string> = Object.create(null)
  for (let i = 0; i < store.length; i++) {
    const key = store.key(i)
    if (!key?.startsWith(prefix)) continue
    const value = store.getItem(key)
    if (value !== null) entries[key.slice(prefix.length)] = value
  }
  return entries
}

/** 旧前缀用冒号拼接，较长游戏名也可能命中。含冒号的余段无法判断归属，整组留在原处。 */
export function readOldAwayflEntries(store: Storage, id: string): Record<string, string> {
  const entries = readAwayflEntries(store, oldAwayflStoragePrefix(id))
  if (Object.keys(entries).some((key) => key.includes(':'))) return Object.create(null) as Record<string, string>
  return entries
}

/** 写入失败保留原始槽；运行中的实例须先停止写入，再进行整组替换。 */
export function replaceAwayflEntries(store: Storage, prefix: string, entries: Record<string, string>): void {
  const before = snapshotFlashStorage(store, prefix)
  const next = new Map(Object.entries(entries).map(([key, value]) => [prefix + key, value]))
  try {
    for (const [key, value] of next) if (store.getItem(key) !== value) store.setItem(key, value)
    for (const key of before.keys()) if (!next.has(key)) store.removeItem(key)
  } catch (error) {
    restoreFlashStorageSnapshot(store, prefix, before)
    throw error
  }
}
