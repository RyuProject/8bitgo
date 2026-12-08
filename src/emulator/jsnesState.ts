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

export class JsnesStateRestoreError extends Error {
  readonly reason: 'invalid' | 'restored' | 'rollback-failed'

  constructor(reason: 'invalid' | 'restored' | 'rollback-failed', cause?: unknown) {
    super(reason)
    this.name = 'JsnesStateRestoreError'
    this.reason = reason
    if (cause !== undefined) Object.assign(this, { cause })
  }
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
  if (!backup || typeof backup !== 'object' || Array.isArray(backup) || !isJsnesStateShape(candidate, backup)) {
    throw new JsnesStateRestoreError('invalid')
  }

  try {
    port.fromJSON(candidate)
  } catch (error) {
    try {
      port.fromJSON(backup)
    } catch (rollbackError) {
      throw new JsnesStateRestoreError('rollback-failed', rollbackError)
    }
    throw new JsnesStateRestoreError('restored', error)
  }
}
