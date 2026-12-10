/**
 * EKA2L1 的游戏目录存档在主线程以归档字节读写。
 *
 * localStorage 是快速持久副本，但空间或权限不足时不能丢掉当前局的内存副本：云端读档
 * 仍需先写入模拟器，云端推送也仍应有机会成功。冲突备份则必须单独落盘；若做不到，
 * 就让 batterySync 停止本局同步，避免把“已备份”误报成成功后再覆盖云端版本。
 */
import type { BatteryFs } from './batterySync'
import { idbDelete, idbGet, idbKeys, idbPut } from '../lib/idb'

export const EKA2L1_MAX_LOCAL_SAVE_CHARS = 2_100_000
// 64 MiB 留给较大的游戏目录存档；更大的导入在读取整个正文前就被界面拒绝。
export const EKA2L1_MAX_SAVE_BYTES = 64 * 1024 * 1024
const MAX_CONFLICT_BACKUPS = 3
const VOLATILE_TTL_MS = 10 * 60_000
const MAX_VOLATILE_GAMES = 4

const volatileStores = new Map<string, { values: Map<string, Uint8Array>; touchedAt: number }>()
const idbWriteQueues = new Map<string, Promise<boolean>>()

function queuedIdbPut(key: string, bytes: Uint8Array): Promise<boolean> {
  const previous = idbWriteQueues.get(key) ?? Promise.resolve(true)
  const next = previous.catch(() => false).then(() => idbPut(key, bytes)).catch(() => false)
  idbWriteQueues.set(key, next)
  void next.finally(() => {
    if (idbWriteQueues.get(key) === next) idbWriteQueues.delete(key)
  })
  return next
}

interface SaveStorage {
  readonly length?: number
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem?(key: string): void
  key?(index: number): string | null
}

export interface Eka2l1SaveStore {
  fs: BatteryFs
  /** 兼容升级前存入 IndexedDB 的归档与冲突备份。 */
  load(): Promise<void>
  read(): Uint8Array | null
  /** durable=false 表示只保住了本局内存副本，调用方仍可尝试云端同步。 */
  write(bytes: Uint8Array): Promise<{ durable: boolean }>
  isDurable(path: string): boolean
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

function decodeBase64(text: string): Uint8Array | null {
  // 拒绝异常大的本地值后再解码，避免损坏 / 手工注入的 localStorage 项一次占满移动端内存。
  if (text.length > Math.ceil(EKA2L1_MAX_SAVE_BYTES * 4 / 3) + 8) return null
  try {
    const binary = atob(text)
    const out = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
    return out.length ? out : null
  } catch {
    return null
  }
}

function backupTimestamp(path: string, canonicalPath: string): string | null {
  const prefix = `${canonicalPath}.cloud-`
  if (!path.startsWith(prefix) || !path.endsWith('.bak')) return null
  const stamp = path.slice(prefix.length, -'.bak'.length)
  return /^\d{1,16}$/.test(stamp) ? stamp : null
}

function defaultStorage(): SaveStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

export function createEka2l1SaveStore(
  key: string,
  path: string,
  getStorage: () => SaveStorage | null = defaultStorage,
  maxLocalChars = EKA2L1_MAX_LOCAL_SAVE_CHARS,
): Eka2l1SaveStore {
  const now = Date.now()
  for (const [storedKey, entry] of volatileStores) {
    if (now - entry.touchedAt > VOLATILE_TTL_MS) volatileStores.delete(storedKey)
  }
  let volatileEntry = volatileStores.get(key)
  if (!volatileEntry) {
    while (volatileStores.size >= MAX_VOLATILE_GAMES) {
      let oldestKey = ''
      let oldestTime = Infinity
      for (const [storedKey, entry] of volatileStores) {
        if (entry.touchedAt < oldestTime) { oldestKey = storedKey; oldestTime = entry.touchedAt }
      }
      if (!oldestKey) break
      volatileStores.delete(oldestKey)
    }
    volatileEntry = { values: new Map(), touchedAt: now }
    volatileStores.set(key, volatileEntry)
  }
  const volatile = volatileEntry.values
  const knownDurable = new Map<string, Uint8Array>()
  const touchVolatile = () => {
    volatileEntry!.touchedAt = Date.now()
    // 持久化成功后空缓存会从全局表移除；下一次配额失败时要重新挂回，才能跨播放器重建保住数据。
    volatileStores.delete(key)
    while (volatileStores.size >= MAX_VOLATILE_GAMES) {
      let oldestKey = ''
      let oldestTime = Infinity
      for (const [storedKey, entry] of volatileStores) {
        if (entry.touchedAt < oldestTime) { oldestKey = storedKey; oldestTime = entry.touchedAt }
      }
      if (!oldestKey) break
      volatileStores.delete(oldestKey)
    }
    volatileStores.set(key, volatileEntry!)
  }
  const clearVolatileIfEmpty = () => {
    if (volatile.size === 0) volatileStores.delete(key)
  }
  const backupKey = (filePath: string) => {
    const stamp = backupTimestamp(filePath, path)
    return stamp ? `${key}:cloud-backup:${stamp}` : null
  }
  const storageNow = () => {
    try { return getStorage() } catch { return null }
  }
  const durableBytes = (filePath: string): Uint8Array | null => {
    const storageKey = filePath === path ? key : backupKey(filePath)
    if (!storageKey) return null
    try {
      const encoded = storageNow()?.getItem(storageKey)
      const decoded = encoded ? decodeBase64(encoded) : null
      if (decoded) return decoded
    } catch {
      /* localStorage 读失败时仍可用本次已从 IndexedDB 取出的副本 */
    }
    return knownDurable.get(filePath)?.slice() ?? null
  }
  const readPath = (filePath: string): Uint8Array | null => {
    const cached = volatile.get(filePath)
    if (cached) {
      touchVolatile()
      return cached.slice()
    }
    return durableBytes(filePath)
  }
  const isPathDurable = (filePath: string): boolean => {
    const persisted = durableBytes(filePath)
    if (!persisted) return false
    const latest = volatile.get(filePath)
    if (!latest) return true
    if (latest.length !== persisted.length) return false
    for (let i = 0; i < latest.length; i++) {
      if (latest[i] !== persisted[i]) return false
    }
    return true
  }
  const write = async (bytes: Uint8Array): Promise<{ durable: boolean }> => {
    if (!bytes.length || bytes.length > EKA2L1_MAX_SAVE_BYTES) throw new Error('EKA2L1 存档包为空或超过 64 MiB 安全上限')
    const copy = bytes.slice()
    volatile.set(path, copy)
    touchVolatile()
    let encoded: string
    try { encoded = encodeBase64(copy) } catch { return { durable: false } }
    const withinLocalBudget = encoded.length <= maxLocalChars
    const storage = storageNow()
    if (storage && withinLocalBudget) {
      try {
        storage.setItem(key, encoded)
        knownDurable.set(path, copy)
        // 旧版使用 IndexedDB；保持这份副本最新，防止 localStorage 被清理后回退到旧档。
        void queuedIdbPut(key, copy)
        volatile.delete(path)
        clearVolatileIfEmpty()
        return { durable: true }
      } catch {
        /* 配额不足时再尝试 IndexedDB */
      }
    }
    if (await queuedIdbPut(key, copy)) {
      knownDurable.set(path, copy)
      volatile.delete(path)
      clearVolatileIfEmpty()
      return { durable: true }
    }
    return { durable: false }
  }

  const load = async (): Promise<void> => {
    if (!volatile.has(path) && !durableBytes(path)) {
      const entry = await idbGet(key).catch(() => null)
      if (entry?.data?.length && entry.data.length <= EKA2L1_MAX_SAVE_BYTES) {
        const bytes = entry.data.slice()
        knownDurable.set(path, bytes)
        volatile.set(path, bytes)
        touchVolatile()
        try {
          const encoded = encodeBase64(bytes)
          const storage = storageNow()
          if (storage && encoded.length <= maxLocalChars) {
            storage.setItem(key, encoded)
            volatile.delete(path)
            clearVolatileIfEmpty()
          }
        } catch { /* 配额不足时由 IndexedDB 和本页内存继续兜底 */ }
      }
    }
    const prefix = `${key}:cloud-backup:`
    const keys = await idbKeys().catch(() => [])
    for (const storageKey of keys.filter((candidate) => candidate.startsWith(prefix))) {
      const stamp = storageKey.slice(prefix.length)
      if (!/^\d{1,16}$/.test(stamp)) continue
      const filePath = `${path}.cloud-${stamp}.bak`
      if (readPath(filePath)) continue
      const entry = await idbGet(storageKey).catch(() => null)
      if (entry?.data?.length && entry.data.length <= EKA2L1_MAX_SAVE_BYTES) {
        knownDurable.set(filePath, entry.data.slice())
      }
    }
  }

  const fs: BatteryFs = {
    analyzePath: (filePath) => ({ exists: readPath(filePath) !== null }),
    readFile: (filePath) => {
      const bytes = readPath(filePath)
      if (!bytes) throw new Error('ENOENT')
      return bytes
    },
    writeFile: async (filePath, bytes) => {
      if (filePath === path) {
        // 云端档可大于 localStorage 的 base64 预算；内存副本仍能在本局开机时交给核心。
        await write(bytes)
        return
      }
      const target = backupKey(filePath)
      if (!target) throw new Error('不安全的 EKA2L1 存档路径')
      if (!bytes.length || bytes.length > EKA2L1_MAX_SAVE_BYTES) throw new Error('EKA2L1 冲突备份为空或超过 64 MiB 安全上限')
      const copy = bytes.slice()
      const encoded = encodeBase64(copy)
      if (encoded.length > maxLocalChars) throw new Error('云端冲突备份超过本地存储上限')
      const storage = storageNow()
      let durable = false
      try {
        if (storage) {
          storage.setItem(target, encoded)
          durable = true
        }
      } catch { /* 改试 IndexedDB；未保护的冲突档不能当作已备份 */ }
      if (!durable) durable = await queuedIdbPut(target, copy)
      if (!durable) throw new Error('无法持久保存云端冲突备份')
      knownDurable.set(filePath, copy)
      if (storage) void queuedIdbPut(target, copy)

      // 冲突可能在多次开局反复出现；限制历史备份数量，避免把浏览器空间慢慢占满。
      try {
        const prefix = `${key}:cloud-backup:`
        const entries: Array<{ key: string; stamp: number }> = []
        const storedKeys = new Set(await idbKeys())
        for (let i = 0; i < (storage?.length ?? 0); i++) {
          const storedKey = storage?.key?.(i)
          if (storedKey?.startsWith(prefix)) storedKeys.add(storedKey)
        }
        for (const storedKey of storedKeys) {
          if (!storedKey.startsWith(prefix)) continue
          const stamp = Number(storedKey.slice(prefix.length))
          if (Number.isFinite(stamp)) entries.push({ key: storedKey, stamp })
        }
        entries.sort((a, b) => a.stamp - b.stamp)
        while (entries.length > MAX_CONFLICT_BACKUPS) {
          const expired = entries.shift()!
          try { storage?.removeItem?.(expired.key) } catch { /* IndexedDB 副本仍会删除 */ }
          await idbDelete(expired.key).catch(() => false)
          const expiredPath = `${path}.cloud-${expired.stamp}.bak`
          knownDurable.delete(expiredPath)
          volatile.delete(expiredPath)
        }
        const memoryBackups = [...volatile.keys()]
          .map((filePath) => ({ filePath, stamp: Number(backupTimestamp(filePath, path)) }))
          .filter((entry) => Number.isFinite(entry.stamp))
          .sort((a, b) => a.stamp - b.stamp)
        while (memoryBackups.length > MAX_CONFLICT_BACKUPS) {
          volatile.delete(memoryBackups.shift()!.filePath)
        }
      } catch {
        // 清理旧备份失败不影响刚保存的新备份。
      }
    },
    mkdir: () => {},
  }

  return {
    fs,
    load,
    read: () => readPath(path),
    write,
    isDurable: isPathDurable,
  }
}
