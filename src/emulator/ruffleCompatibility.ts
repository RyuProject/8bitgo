/** iOS 内嵌浏览器的 WASM 能力探针可能通过，实际核心仍可能初始化失败。 */
export function shouldRetryRuffleWithCompatibility(
  message: string,
  userAgent: string,
  platform = '',
  touchPoints = 0,
): boolean {
  const appleMobile = /iPad|iPhone|iPod/i.test(userAgent) || (platform === 'MacIntel' && touchPoints > 1)
  return appleMobile && /AppleWebKit/i.test(userAgent) &&
    /Failed to load Ruffle WASM|Ruffle WASM 流式编译与字节编译均失败/i.test(message)
}

// Ruffle 0.7.1 用这一段 bulk-memory 探针决定是否加载增强版。只匹配这段探针，
// 让独立播放框选择其自带的兼容核心，避免影响游戏自己的 WASM 能力检测。
const RUFFLE_FIRST_FEATURE_PROBE = [
  0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0,
  5, 3, 1, 0, 1, 10, 14, 1, 12, 0, 65, 0, 65, 0, 65, 0, 252, 10, 0, 0, 11,
]

function isRuffleFeatureProbe(bytes: BufferSource): boolean {
  const view = ArrayBuffer.isView(bytes)
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes as ArrayBuffer)
  return view.length === RUFFLE_FIRST_FEATURE_PROBE.length &&
    RUFFLE_FIRST_FEATURE_PROBE.every((byte, index) => view[index] === byte)
}

/** 仅在重试的独立 iframe 内生效，命中探针后立即恢复原方法。 */
export function installRuffleCompatibilityBootstrap(wasm: typeof WebAssembly | undefined): () => void {
  if (!wasm || typeof wasm.validate !== 'function') return () => {}
  const original = wasm.validate
  const restore = () => { if (wasm.validate === validate) wasm.validate = original }
  const validate: typeof original = (bytes, options) => {
    if (isRuffleFeatureProbe(bytes)) {
      restore()
      return false
    }
    return Reflect.apply(original, wasm, options === undefined ? [bytes] : [bytes, options])
  }
  try { wasm.validate = validate } catch { return () => {} }
  return restore
}

/** 只记已成功启动的兼容核心；版本、设备或游戏变化后重新尝试默认核心。 */
export interface RuffleCompatibilityContext {
  slug: string
  version: string
  userAgent: string
  platform: string
  touchPoints: number
}

const PREFERENCE_KEY = '8bitgo:ruffle-compatibility:v1'
const PREFERENCE_AGE = 7 * 24 * 60 * 60 * 1000
const MAX_PREFERENCES = 16
type CompatibilityRecord = { identity: string; at: number }

function preferenceIdentity(context: RuffleCompatibilityContext): string | null {
  const { slug, version, userAgent, platform, touchPoints } = context
  if (!/^[a-z0-9][a-z0-9~.-]{0,119}$/i.test(slug) ||
      !(/iPad|iPhone|iPod/i.test(userAgent) || (platform === 'MacIntel' && touchPoints > 1)) ||
      !/AppleWebKit/i.test(userAgent)) return null
  // 不保存完整 UA，系统或 WebKit 更新后让旧选择自然失效。
  const os = /(?:CPU(?: iPhone)? OS|iPhone OS) ([\d_]+)/i.exec(userAgent)?.[1] ?? 'desktop-ipad'
  const webkit = /AppleWebKit\/([\d.]+)/i.exec(userAgent)?.[1] ?? ''
  return JSON.stringify([slug, version, os, webkit, platform])
}

function preferenceStorage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage } catch { return null }
}

function preferenceRecords(storage: Storage, now: number): CompatibilityRecord[] {
  try {
    const value: unknown = JSON.parse(storage.getItem(PREFERENCE_KEY) || '[]')
    if (!Array.isArray(value)) return []
    return value.filter((row): row is CompatibilityRecord =>
      row && typeof row.identity === 'string' && typeof row.at === 'number' &&
      row.at <= now && now - row.at < PREFERENCE_AGE,
    ).slice(-MAX_PREFERENCES)
  } catch { return [] }
}

export function prefersRuffleCompatibility(
  context: RuffleCompatibilityContext,
  storage: Storage | null = preferenceStorage(),
  now = Date.now(),
): boolean {
  const identity = preferenceIdentity(context)
  return Boolean(identity && storage && preferenceRecords(storage, now).some((row) => row.identity === identity))
}

export function rememberRuffleCompatibility(
  context: RuffleCompatibilityContext,
  storage: Storage | null = preferenceStorage(),
  now = Date.now(),
): void {
  const identity = preferenceIdentity(context)
  if (!identity || !storage) return
  try {
    const records = preferenceRecords(storage, now).filter((row) => row.identity !== identity)
    records.push({ identity, at: now })
    storage.setItem(PREFERENCE_KEY, JSON.stringify(records.slice(-MAX_PREFERENCES)))
  } catch { /* 禁用存储时，本局仍可即时回退。 */ }
}

export function forgetRuffleCompatibility(
  context: RuffleCompatibilityContext,
  storage: Storage | null = preferenceStorage(),
  now = Date.now(),
): void {
  const identity = preferenceIdentity(context)
  if (!identity || !storage) return
  try {
    storage.setItem(PREFERENCE_KEY, JSON.stringify(preferenceRecords(storage, now).filter((row) => row.identity !== identity)))
  } catch { /* 存储不可用时不影响重试。 */ }
}
