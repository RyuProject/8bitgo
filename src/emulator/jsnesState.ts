/**
 * jsnes 的 JSON 存档来自玩家文件与云端，不能直接交给 fromJSON。
 * 它会先 reset 再逐个写入内部对象；缺字段或数组长度不对可能把正在玩的这一局改坏。
 */
export interface JsnesStatePort {
  toJSON(): unknown
  fromJSON(state: unknown): void
}

const MAX_STATE_DEPTH = 32
const MAX_STATE_NODES = 1_000_000
const MIRROR_TABLE_LENGTH = 0x8000
/** 即时快照包含 CPU、PPU 与最多 64 KiB 的 MMC5 RAM；异常大文件不必先展开 JSON。 */
export const MAX_JSNES_STATE_BYTES = 8 * 1024 * 1024

export class JsnesStateRestoreError extends Error {
  readonly reason: 'invalid' | 'restored' | 'rollback-failed'

  constructor(reason: 'invalid' | 'restored' | 'rollback-failed', cause?: unknown) {
    super(reason)
    this.name = 'JsnesStateRestoreError'
    this.reason = reason
    if (cause !== undefined) Object.assign(this, { cause })
  }
}

/**
 * jsnes 3 的 PPU 直接返回 Uint16Array；JSON 会把它写成数字键对象。
 * 核心的 TypedArray.set 不认识这种对象（没有 length），会静默保留开机时的镜像布局，
 * 令 MMC1 等动态镜像游戏读档后花屏。两种旧写法都还原成真正的数组再交给核心。
 */
function normalizeMirrorTable(state: unknown): unknown {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return state
  const root = state as Record<string, unknown>
  if (!root.ppu || typeof root.ppu !== 'object' || Array.isArray(root.ppu)) return state
  const ppu = root.ppu as Record<string, unknown>
  const table = ppu.vramMirrorTable
  if (table === undefined) return state
  if (table instanceof Uint16Array) {
    if (table.length !== MIRROR_TABLE_LENGTH) throw new JsnesStateRestoreError('invalid')
    return { ...root, ppu: { ...ppu, vramMirrorTable: Array.from(table) } }
  }
  if (Array.isArray(table)) {
    if (table.length !== MIRROR_TABLE_LENGTH ||
        !table.every((value) => Number.isInteger(value) && value >= 0 && value < MIRROR_TABLE_LENGTH)) {
      throw new JsnesStateRestoreError('invalid')
    }
    return state
  }
  if (!table || typeof table !== 'object' || Object.keys(table).length !== MIRROR_TABLE_LENGTH) {
    throw new JsnesStateRestoreError('invalid')
  }
  const legacy = table as Record<string, unknown>
  const values = new Array<number>(MIRROR_TABLE_LENGTH)
  for (let i = 0; i < values.length; i++) {
    const value = legacy[String(i)]
    if (!Object.prototype.hasOwnProperty.call(legacy, String(i)) || !Number.isInteger(value) ||
        Number(value) < 0 || Number(value) >= MIRROR_TABLE_LENGTH) {
      throw new JsnesStateRestoreError('invalid')
    }
    values[i] = Number(value)
  }
  return { ...root, ppu: { ...ppu, vramMirrorTable: values } }
}

/**
 * 直接序列化 TypedArray 会生成带数字键的对象，文件更大，读档还要重建数组。
 * 保存与联机都用普通数组，新旧档均可由 normalizeMirrorTable 恢复。
 */
export function snapshotJsnesState(port: JsnesStatePort): unknown {
  return normalizeMirrorTable(port.toJSON())
}

/** 按当前核心实际状态做严格结构校验，兼容不同 mapper 的动态存档字段。 */
export function isJsnesStateShape(value: unknown, reference: unknown): boolean {
  let nodes = 0

  const matches = (candidate: unknown, expected: unknown, depth: number): boolean => {
    nodes += 1
    if (nodes > MAX_STATE_NODES || depth > MAX_STATE_DEPTH) return false
    if (expected === null) return candidate === null
    if (Array.isArray(expected)) {
      if (!Array.isArray(candidate) || candidate.length !== expected.length) return false
      for (let i = 0; i < expected.length; i += 1) {
        if (!matches(candidate[i], expected[i], depth + 1)) return false
      }
      return true
    }
    if (typeof expected === 'object') {
      if (!expected || typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) return false
      const prototype = Object.getPrototypeOf(candidate)
      if (prototype !== Object.prototype && prototype !== null) return false
      // JSON 会省略对象属性里的 undefined；数组里的 undefined 则会变成 null。
      const expectedKeys = Object.keys(expected).filter((key) => (expected as Record<string, unknown>)[key] !== undefined)
      const candidateKeys = Object.keys(candidate)
      if (candidateKeys.length !== expectedKeys.length) return false
      for (const key of expectedKeys) {
        if (!Object.prototype.hasOwnProperty.call(candidate, key)) return false
        if (!matches((candidate as Record<string, unknown>)[key], (expected as Record<string, unknown>)[key], depth + 1)) {
          return false
        }
      }
      return true
    }
    if (expected === undefined) return candidate === null
    if (typeof expected === 'number') {
      return Number.isFinite(expected) && typeof candidate === 'number' && Number.isFinite(candidate)
    }
    return typeof candidate === typeof expected
  }

  return matches(value, reference, 0)
}

/** 结构先校验；核心应用失败时用读档前快照回滚，避免留下半恢复状态。 */
export function restoreJsnesState(port: JsnesStatePort, candidate: unknown): void {
  const backup = port.toJSON()
  if (!backup || typeof backup !== 'object' || Array.isArray(backup)) {
    throw new JsnesStateRestoreError('invalid')
  }

  // 核心可能返回活数组；读档失败时必须能回到未被修改的完整快照。
  const normalizedBackup = normalizeMirrorTable(backup)
  const normalized = normalizeMirrorTable(candidate)
  if (!isJsnesStateShape(normalized, normalizedBackup)) throw new JsnesStateRestoreError('invalid')
  let rollback: unknown
  try {
    rollback = typeof structuredClone === 'function'
      ? structuredClone(normalizedBackup)
      : JSON.parse(JSON.stringify(normalizedBackup))
  } catch (error) {
    throw new JsnesStateRestoreError('invalid', error)
  }

  try {
    port.fromJSON(normalized)
  } catch (error) {
    try {
      port.fromJSON(rollback)
    } catch (rollbackError) {
      throw new JsnesStateRestoreError('rollback-failed', rollbackError)
    }
    throw new JsnesStateRestoreError('restored', error)
  }
}
