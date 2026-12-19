/**
 * Flash SharedObject 的存储隔离与路径固定。
 *
 * Ruffle 把 SharedObject 存进同源 localStorage，键是 `<影片 hostname>/<localPath>/<名字>`。
 * 真 Flash 时代每款游戏各有自己的域名，在本站则**所有 Flash 共用一个源**，于是有两个坑：
 *
 * 1. `SharedObject.getLocal("save", "/")` 是当年极常见的写法（让存档不随 SWF 路径变）。
 *    它的键落在 `8bitgo.com//save`，不在任何一款游戏的 `/flash-frames/<slug>/…` 下面：
 *      · 两款都叫 "save" 的游戏会**互相覆盖进度**；
 *      · 播放器的「存档 / 云存档」只导出本局路径下的槽，这类存档**一份都导不出来**，
 *        玩家看到「没有可保存的存档」，换设备后进度全丢。
 * 2. 默认 localPath 带 SWF 文件名。后台把单 SWF 重新上传成 8BG（文件名换成管理员本地的
 *    原始名）、改成多 SWF 包（`root.swf`），存档路径就跟着变，老玩家的进度**无声消失**。
 *
 * 做法：在 ruffle.js 加载之前，把 iframe realm 里的 `window.localStorage` 换成一个 Proxy。
 * Ruffle 读写的每个键都被翻译到本局的**规范前缀**下：
 *   · 主影片的槽 → `<规范前缀><槽>`，子影片保留各自路径
 *   · 其余在本站域名下的键（祖先 localPath）→ `<规范前缀>~shared/<原路径>`
 * 可确定归属的旧键可以迁入本局；没有游戏标识的根路径旧档由玩家手动恢复。删除时若旧键还在，写一个空串
 * 墓碑，避免下一次回退把删掉的档读回来。和 audioTap / DPR 钳制一样，只改这个 iframe 自己的
 * realm；装不上就返回 false，调用方退回旧路径，最坏也只是今天的行为。
 */
import { FLASH_REPLACED_MARKER, isSolBase64, readFlashEntries, readLegacyFlashEntries, restoreFlashEntries } from './ruffleSaves'

/** 删除墓碑。Ruffle 存的是 base64 SOL，永远不会是空串；导出也会跳过它。 */
export const FLASH_SAVE_TOMBSTONE = ''
/** 祖先 localPath（如 "/"）的存档在规范前缀下的槽名前缀 */
export const FLASH_SHARED_SLOT_PREFIX = '~shared/'

export interface FlashStorageScope {
  /** `8bitgo.com/`：Ruffle 用影片 URL 的 hostname（不含端口）拼键 */
  hostPrefix: string
  /** `flash-frames/<slug>/`：播放壳所在目录，不带前导斜杠 */
  gameDir: string
  /** 规范存档前缀，例如 `8bitgo.com/flash-frames/<slug>/<slug>.swf/` */
  savePrefix: string
  /** 主影片实际可能使用的路径；子影片的同名槽需要独立保留。 */
  moviePrefixes?: readonly string[]
  /** 配额不足时仍从 Ruffle 原本读取的旧路径取值，直到该槽成功写回。 */
  unmigratedPrefixes?: readonly string[]
}

/** 每局保留自己的槽快照，冲突导出时不能混入另一标签页的其它槽。 */
export interface FlashStorageSession {
  scope: FlashStorageScope | null
  values: Map<string, string | null>
}

export function refreshFlashStorageSession(real: Storage, scope: FlashStorageScope | null, session: FlashStorageSession): void {
  if (session.scope === scope) return
  session.scope = scope
  session.values.clear()
  if (!scope) return
  for (let i = 0; i < real.length; i++) {
    const key = real.key(i)
    if (key?.startsWith(scope.savePrefix)) session.values.set(key, real.getItem(key))
  }
}

/** 只导出本局看到的值，另一个标签页的后续写入不能混进这份备份。 */
export function readFlashSessionEntries(session: FlashStorageSession, prefix: string): Record<string, string> {
  const entries: Record<string, string> = Object.create(null)
  for (const [key, value] of session.values) {
    if (key.startsWith(prefix) && value && isSolBase64(value)) entries[key.slice(prefix.length)] = value
  }
  return entries
}

/** 导入也要核对本局基线，否则旧标签页的手动读档会覆盖其它页刚写的进度。 */
export function matchesFlashStorageSession(real: Storage, session: FlashStorageSession): boolean {
  if (!session.scope) return false
  const prefix = session.scope.savePrefix
  let count = 0
  for (let i = 0; i < real.length; i++) {
    const key = real.key(i)
    if (!key?.startsWith(prefix)) continue
    if (!session.values.has(key) || session.values.get(key) !== real.getItem(key)) return false
    count++
  }
  let expected = 0
  for (const [key, value] of session.values) if (key.startsWith(prefix) && value !== null) expected++
  return count === expected
}

/** 空间恢复后补写本局缓存。其它槽已被改动时保留缓存供导出，避免拼接两局进度。 */
export function retryFlashStorageWrites(
  real: Storage, session: FlashStorageSession, pending: Map<string, string | undefined>,
): void {
  const prefix = session.scope?.savePrefix
  if (!prefix || !pending.size) return
  try {
    if (!matchesFlashStorageSession(real, session)) return
    for (const [key, value] of pending) {
      if (!key.startsWith(prefix)) continue
      // 删除也要留下墓碑，旧版共享键仍可能存在。
      const next = value ?? FLASH_SAVE_TOMBSTONE
      try {
        real.setItem(key, next)
        session.values.set(key, next)
        pending.delete(key)
      } catch {
        // 一个槽写不进去时仍尝试其它槽；下次空间恢复再补写。
      }
    }
  } catch {
    // 浏览器暂时禁止存储时，保留本局内存和原有持久档。
  }
}

/** Ruffle 生成的键 → 实际存储键；不归本站 Flash 管的键返回 null（原样透传）。 */
export function scopedFlashKey(scope: FlashStorageScope, raw: string): string | null {
  if (!raw.startsWith(scope.hostPrefix)) return null
  const rest = raw.slice(scope.hostPrefix.length)
  if (scope.moviePrefixes) {
    const main = scope.moviePrefixes.find((prefix) => raw.startsWith(prefix) && raw.length > prefix.length)
    if (main) return scope.savePrefix + raw.slice(main.length)
    return scope.savePrefix + FLASH_SHARED_SLOT_PREFIX + rest
  }
  if (rest.startsWith(scope.gameDir)) {
    const tail = rest.slice(scope.gameDir.length)
    const cut = tail.indexOf('/')
    // 本局自己的槽：<swf 段>/<槽名>。swf 段不能为空，也不会以 # 开头（那是 Ruffle 给含 / 的名字加的前缀）
    if (cut > 0 && !tail.startsWith('#')) {
      const slot = tail.slice(cut + 1)
      if (slot) return scope.savePrefix + slot
    }
  }
  return scope.savePrefix + FLASH_SHARED_SLOT_PREFIX + rest
}

/** 包一层按 scope 翻译键名的 Storage。scope 未就绪时普通读写透传，清空不会影响站点。 */
export function createScopedFlashStorage(
  real: Storage,
  getScope: () => FlashStorageScope | null,
  onWriteFailure?: (key: string, value?: string, conflict?: boolean) => void,
  onWriteSuccess?: (key: string, clearedScope?: boolean) => void,
  failedWrites: Map<string, string | undefined> = new Map(),
  session: FlashStorageSession = { scope: null, values: new Map() },
  isFrozen: () => boolean = () => false,
): Storage {
  // 旧键删除可能失败；本局成功写入后仍应读取新值。
  const overridden = new Set<string>()
  // 进入本局时记下所有槽的持久值。另一个标签页更新后，旧实例仍可能拿内存旧档写回。
  // 写前重读而不是只依赖 storage 事件，因为后台标签页的事件可能延迟到达。
  const observed = session.values
  let lastScope: FlashStorageScope | null = null
  const syncScope = (scope: FlashStorageScope | null) => {
    if (lastScope !== scope) {
      overridden.clear()
      lastScope = scope
    }
    refreshFlashStorageSession(real, scope, session)
  }
  const checkWrite = (key: string, value: string | null): boolean => {
    const previous = observed.get(key) ?? null
    // 游戏反复刷出同一份 SOL 时无需扫描整站存储，也不必重新写入。
    if (value !== null && value === previous) {
      // 周期性刷出的旧值可能晚于一次失败写入，不能因此丢掉本局尚未落盘的新值。
      return false
    }
    // 游戏可能把一份进度分到多个槽。其它槽变了也要停止写入，避免新旧进度混成一份。
    let matches: boolean
    try {
      matches = previous === real.getItem(key) && matchesFlashStorageSession(real, session)
    } catch (error) {
      // 有些浏览器会在游戏运行中临时禁止读取存储。此时同样要保留最新写入供补存和导出。
      failedWrites.set(key, value ?? undefined)
      onWriteFailure?.(key, value ?? undefined)
      throw error
    }
    if (matches) return true
    // 游戏可能周期性刷出未修改的旧槽，这种情况不需要提示或生成待导出的旧副本。
    if (value === previous) {
      return false
    }
    failedWrites.set(key, value ?? undefined)
    onWriteFailure?.(key, value ?? undefined, true)
    throw new Error('另一标签页已更新此存档，请先导出本局进度')
  }
  const mapped = (raw: string): string | null => {
    const scope = getScope()
    syncScope(scope)
    const key = scope ? scopedFlashKey(scope, raw) : null
    return key
  }
  const legacyKeys = (raw: string, key: string, scope: FlashStorageScope): string[] => {
    const main = scope.moviePrefixes?.find((prefix) => raw.startsWith(prefix) && raw.length > prefix.length)
    const keys = main
      ? (scope.moviePrefixes ?? []).map((prefix) => prefix + raw.slice(main.length))
      : [raw]
    return [...new Set(keys)].filter((candidate) => candidate !== key)
  }
  const read = (raw: string): string | null => {
    const key = mapped(raw)
    if (!key) return real.getItem(raw)
    // 空间不足时游戏仍可能重新取得 SharedObject。优先读本局最后一次失败的写入，
    // 同时保留原持久档供下次开局使用；导出会从同一份缓冲取最新值。
    if (failedWrites.has(key)) return failedWrites.get(key) ?? null
    const scope = getScope()
    const value = observed.get(key) ?? null
    if (value === FLASH_SAVE_TOMBSTONE) return null
    if (scope && (failedWrites.has(scope.savePrefix + FLASH_REPLACED_MARKER) ||
      observed.get(scope.savePrefix + FLASH_REPLACED_MARKER) !== undefined)) {
      return value === FLASH_SAVE_TOMBSTONE ? null : value
    }
    // 迁移只完成一部分时，已有的规范槽也比旧别名优先。
    if (value !== null) return value
    const readLegacy = (): string | null => {
      try { return real.getItem(raw) } catch {
        // 存储在运行中变得不可读时，缺失的旧槽按空槽处理，仍可继续玩和导出本局。
        onWriteFailure?.(key)
        return null
      }
    }
    if (!overridden.has(raw) && scope?.unmigratedPrefixes?.some((prefix) => raw.startsWith(prefix))) {
      const old = readLegacy()
      if (old !== null) return old
    }
    // 本局目录以外的旧槽无法确认归属。自动读取可能串档，交给玩家手动恢复。
    if (raw === key || (scope && !raw.startsWith(scope.hostPrefix + scope.gameDir))) return null
    const legacy = readLegacy()
    if (legacy && !isFrozen()) {
      try {
        if (checkWrite(key, legacy)) {
          real.setItem(key, legacy)
          observed.set(key, legacy)
        }
      } catch {
        // 旧值仍可读，导出时也要包含它，避免空间不足导致备份漏槽。
        failedWrites.set(key, legacy)
        onWriteFailure?.(key, legacy)
      }
    }
    return legacy || null
  }
  const write = (raw: string, value: string) => {
    if (isFrozen()) return
    const key = mapped(raw)
    if (key && !checkWrite(key, value)) return
    const previous = key ? observed.get(key) : null
    try { real.setItem(key ?? raw, value) } catch (error) {
      if (key) {
        failedWrites.set(key, value)
        onWriteFailure?.(key, value)
      }
      throw error
    }
    if (key) {
      observed.set(key, value)
      failedWrites.delete(key)
      overridden.add(raw)
      onWriteSuccess?.(key)
    }
    const scope = getScope()
    if (key && scope && raw.startsWith(scope.hostPrefix + scope.gameDir)) {
      // 同名旧别名可能含另一份进度。只清理与本次或上次内容相同的副本，保留冲突旧档。
      for (const legacy of legacyKeys(raw, key, scope)) {
        try {
          const old = real.getItem(legacy)
          if (old !== null && (old === value || old === previous)) real.removeItem(legacy)
        } catch { /* 保留新写入的进度 */ }
      }
    }
  }
  const remove = (raw: string) => {
    if (isFrozen()) return
    const key = mapped(raw)
    if (!key) return real.removeItem(raw)
    if (!checkWrite(key, null)) return
    const scope = getScope()
    const hasLegacy = scope && legacyKeys(raw, key, scope).some((legacy) => real.getItem(legacy) !== null)
    if (hasLegacy && scope && real.getItem(scope.savePrefix + FLASH_REPLACED_MARKER) === null) {
      // 墓碑写失败时保留原值并向调用方报错，避免删除后下一次又从旧键读回来。
      try { real.setItem(key, FLASH_SAVE_TOMBSTONE) } catch (error) {
        failedWrites.set(key, undefined)
        onWriteFailure?.(key)
        throw error
      }
      overridden.add(raw)
      observed.set(key, FLASH_SAVE_TOMBSTONE)
      failedWrites.delete(key)
      onWriteSuccess?.(key)
      return
    }
    try { real.removeItem(key) } catch (error) {
      failedWrites.set(key, undefined)
      onWriteFailure?.(key)
      throw error
    }
    overridden.add(raw)
    observed.set(key, null)
    failedWrites.delete(key)
    onWriteSuccess?.(key)
  }

  const proto = Object.getPrototypeOf(real) as object
  const methods: Record<string, unknown> = {
    getItem: (key: unknown) => read(String(key)),
    setItem: (key: unknown, value: unknown) => write(String(key), String(value)),
    removeItem: (key: unknown) => remove(String(key)),
    key: (index: number) => real.key(index),
    clear: () => {
      if (isFrozen()) return
      const scope = getScope()
      syncScope(scope)
      // Ruffle 只能清理本局，不能清掉同源的其他游戏和站点数据。
      if (scope) {
        // 整局清理也可能抹掉另一标签页新建的槽，核对删除前的完整快照。
        for (let i = 0; i < real.length; i++) {
          const key = real.key(i)
          if (key?.startsWith(scope.savePrefix) && !observed.has(key)) {
            onWriteFailure?.(key, failedWrites.get(key), true)
            throw new Error('另一标签页已更新此存档，请先导出本局进度')
          }
        }
        for (const [key, value] of observed) {
          if (key.startsWith(scope.savePrefix) && real.getItem(key) !== value) {
            onWriteFailure?.(key, failedWrites.get(key), true)
            throw new Error('另一标签页已更新此存档，请先导出本局进度')
          }
        }
        try { restoreFlashEntries(real, scope.savePrefix, {}, true) } catch (error) {
          // 整局删除也可能因写不下墓碑失败。先在本局记住删除，空间恢复后再补写。
          for (const key of observed.keys()) {
            if (key.startsWith(scope.savePrefix)) failedWrites.set(key, undefined)
          }
          failedWrites.set(scope.savePrefix + FLASH_REPLACED_MARKER, '1')
          onWriteFailure?.(scope.savePrefix)
          throw error
        }
        observed.clear()
        observed.set(scope.savePrefix + FLASH_REPLACED_MARKER, '1')
        for (const key of failedWrites.keys()) if (key.startsWith(scope.savePrefix)) failedWrites.delete(key)
        onWriteSuccess?.(scope.savePrefix, true)
      }
    },
  }
  /*
    Ruffle（web-sys 的 Storage::get / set / delete）走的是**具名属性**：`storage[key]`、
    `storage[key] = v`、`delete storage[key]`，不经过 getItem；所以 get / set / delete 三个
    陷阱都要拦。原型上的成员（length、constructor…）照常转给真正的 Storage。
  */
  return new Proxy(real, {
    get(target, prop) {
      if (typeof prop === 'string' && Object.prototype.hasOwnProperty.call(methods, prop)) return methods[prop]
      if (prop === 'length') return target.length
      if (typeof prop !== 'string' || prop in proto) {
        const value = Reflect.get(target, prop, target) as unknown
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value
      }
      const value = read(prop)
      return value === null ? undefined : value
    },
    set(_target, prop, value) {
      if (typeof prop !== 'string') return false
      write(prop, String(value))
      return true
    },
    deleteProperty(_target, prop) {
      if (typeof prop === 'string') remove(prop)
      return true
    },
    has(target, prop) {
      if (typeof prop !== 'string' || prop in proto) return Reflect.has(target, prop)
      return read(prop) !== null
    },
  })
}

/** 本局目录外的旧档没有游戏标识，只在玩家确认恢复时合并到本局的共享槽名下。 */
export function readFlashRecoveryEntries(store: Storage, scope: FlashStorageScope | null): Record<string, string> {
  const entries = readLegacyFlashEntries(store)
  if (scope) {
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i)
      if (!key?.startsWith(scope.hostPrefix)) continue
      const path = key.slice(scope.hostPrefix.length)
      // 先跳过其它游戏的路径，避免逐份解码它们的大存档。
      if (!path || path.startsWith('flash-frames/')) continue
      const value = store.getItem(key)
      if (value && isSolBase64(value)) entries[FLASH_SHARED_SLOT_PREFIX + path] = value
    }
  }
  return entries
}

/** 工具栏会频繁重绘，只需找到一份可恢复旧档，避免反复收集全部大槽。 */
export function hasFlashRecoveryEntries(store: Storage, scope: FlashStorageScope | null): boolean {
  for (let i = 0; i < store.length; i++) {
    const key = store.key(i)
    if (!key) continue
    const legacy = key.startsWith('/srcdoc/') && key.length > '/srcdoc/'.length
    const path = scope && key.startsWith(scope.hostPrefix) ? key.slice(scope.hostPrefix.length) : ''
    if (!legacy && (!path || path.startsWith('flash-frames/'))) continue
    const value = store.getItem(key)
    if (value && isSolBase64(value)) return true
  }
  return false
}

/**
 * 必须在 ruffle.js 加载之前调用。成功返回 true；拿不到 localStorage、属性不可改写等情况
 * 返回 false 且不改任何东西，调用方要按旧路径计算存档前缀。
 */
export function installFlashStorageScope(
  win: Window,
  getScope: () => FlashStorageScope | null,
  onWriteFailure?: (key: string, value?: string, conflict?: boolean) => void,
  onWriteSuccess?: (key: string, clearedScope?: boolean) => void,
  failedWrites?: Map<string, string | undefined>,
  session?: FlashStorageSession,
  backingStorage?: Storage,
  isFrozen?: () => boolean,
): boolean {
  try {
    const real = backingStorage ?? win.localStorage
    if (!real) return false
    const scoped = createScopedFlashStorage(real, getScope, onWriteFailure, onWriteSuccess, failedWrites, session, isFrozen)
    Object.defineProperty(win, 'localStorage', { configurable: true, enumerable: true, get: () => scoped })
    return win.localStorage === scoped
  } catch {
    return false
  }
}

/**
 * 把旧路径（按当时的 SWF 文件名）下的槽搬到规范前缀。规范槽已存在时保留两份，
 * 避免旧别名覆盖较新的进度。全部写成功后才删已迁移的旧键，失败时回滚。
 */
export function moveFlashEntries(store: Storage, from: string, to: string, onFailure?: () => void): number {
  // 玩家已经导入整份进度时，旧路径不能在下次开局覆盖导入结果。
  if (!from || from === to || store.getItem(to + FLASH_REPLACED_MARKER) !== null) return 0
  // 规范槽和删除墓碑都优先保留，避免旧别名覆盖新进度或复活已删除的槽。
  const entries = Object.entries(readFlashEntries(store, from))
    .filter(([slot]) => store.getItem(to + slot) === null)
  const before = new Map(entries.map(([slot]) => [to + slot, store.getItem(to + slot)] as const))
  const written: string[] = []
  const removed: string[] = []
  try {
    // 先写新键再删旧键，浏览器中断时至少保留一份完整的原档。
    for (const [slot, value] of entries) {
      store.setItem(to + slot, value)
      written.push(to + slot)
    }
    for (const [slot] of entries) {
      store.removeItem(from + slot)
      removed.push(slot)
    }
  } catch (error) {
    // 迁移中途失败时还原两侧，避免下次迁移覆盖已经写入的新进度。
    try {
      for (const key of written) store.removeItem(key)
      for (const key of written) {
        const value = before.get(key)
        if (value !== null && value !== undefined) store.setItem(key, value)
      }
      const originals = new Map(entries)
      for (const slot of removed) store.setItem(from + slot, originals.get(slot)!)
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], 'Flash 旧存档迁移失败，回滚未完成')
    }
    onFailure?.()
    return 0
  }
  return entries.length
}
