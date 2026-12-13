/** NES 分数存放在游戏 RAM 中，按配置地址读取后解码。 */
export type NesScoreEncoding =
  | { kind: 'binary'; byteOrder: 'little' | 'big' }
  | { kind: 'packed-bcd'; byteOrder: 'little' | 'big'; nibbleOrder: 'high-first' | 'low-first' }
  | { kind: 'decimal-digits'; byteOrder: 'little' | 'big' }
  | { kind: 'ascii-decimal' }

/** 一份已核实的游戏 / ROM 版本分数布局。byteOffsets 按 RAM 地址顺序填写。 */
export interface NesScoreProfile {
  gameSlug: string
  /** 可选 ROM 指纹；为空时直接按游戏 slug 使用手动选择的 RAM 地址。 */
  romSha256?: string | null
  /** 便于维护者辨认的配置说明，不参与匹配。 */
  version: string
  /** 分数占用的 system RAM 偏移；允许非连续地址。 */
  byteOffsets: readonly number[]
  encoding: NesScoreEncoding
  /** RAM 编码值到游戏实际分数的倍率；游戏把固定末尾 0 放在画面而非 RAM 时使用。 */
  scoreMultiplier?: number
}

export interface NesScoreFileSystem {
  readFile: (path: string) => Uint8Array
}

/** 只记录阶段原因，不带 ROM 路径、内容或指纹，供失败现场排查。 */
export type NesRomHashFailure =
  | 'webcrypto_unavailable'
  | 'rom_fs_unavailable'
  | 'rom_file_name_missing'
  | 'invalid_file_name'
  | 'rom_unreadable'
  | 'rom_invalid_size'
  | 'hash_failed'

export interface NesScoreReaderOptions {
  gameSlug: string
  profiles: readonly NesScoreProfile[]
  readRomSha256: () => Promise<string | null>
  readSystemRam: (offset?: number, length?: number) => Uint8Array | null
}

export interface NesScoreReader {
  /** 共享成功值与进行中的请求；明确重试可绕过失败后的短退避。 */
  readRomSha256: (retry?: boolean) => Promise<string | null>
  readSystemRam: (offset?: number, length?: number) => Uint8Array | null
  /** 第一次调用优先使用手动 RAM 配置；没有时再按 ROM 指纹查找。 */
  prepare: () => Promise<NesScoreProfile | null>
  /** 只读取当前 RAM，不在每帧重新哈希 ROM。 */
  read: () => string | null
}

/** ROM 指纹读取仅对已配置游戏启用，避免给其它 NES 游戏增加拷贝或启动开销。 */
export const MAX_NES_SCORE_ROM_BYTES = 16 * 1024 * 1024

const SHA256_RE = /^[a-f0-9]{64}$/

function validProfile(profile: NesScoreProfile): boolean {
  const digest = profile?.romSha256
  if (!profile || typeof profile !== 'object' || typeof profile.gameSlug !== 'string' ||
      typeof profile.version !== 'string' ||
      !profile.gameSlug.trim() ||
      (digest != null && digest !== '' && (typeof digest !== 'string' || !SHA256_RE.test(digest))) || !profile.version.trim() ||
      (profile.scoreMultiplier !== undefined && (!Number.isSafeInteger(profile.scoreMultiplier) || profile.scoreMultiplier < 1 || profile.scoreMultiplier > 1_000_000_000)) ||
      !profile.encoding || typeof profile.encoding !== 'object') return false
  const offsets = profile.byteOffsets
  if (!Array.isArray(offsets) || offsets.length < 1 || offsets.length > 16) return false
  if (offsets.some((offset, index) => !Number.isSafeInteger(offset) || offset < 0 || (index > 0 && offset <= offsets[index - 1])) ||
      new Set(offsets).size !== offsets.length) return false
  switch (profile.encoding.kind) {
    case 'binary':
      return offsets.length <= 8 && (profile.encoding.byteOrder === 'little' || profile.encoding.byteOrder === 'big')
    case 'packed-bcd':
      return (profile.encoding.byteOrder === 'little' || profile.encoding.byteOrder === 'big') &&
        (profile.encoding.nibbleOrder === 'high-first' || profile.encoding.nibbleOrder === 'low-first')
    case 'decimal-digits':
      return profile.encoding.byteOrder === 'little' || profile.encoding.byteOrder === 'big'
    case 'ascii-decimal':
      return true
    default:
      return false
  }
}

/** 优先取精确 ROM 配置；没有时使用按游戏 slug 手动选择的 RAM 配置。 */
export function findNesScoreProfile(
  profiles: readonly NesScoreProfile[],
  gameSlug: string,
  romSha256: string | null = null,
): NesScoreProfile | null {
  const slug = gameSlug.trim()
  const digest = typeof romSha256 === 'string' ? romSha256.trim().toLowerCase() : ''
  if (!slug) return null
  const matchingSlug = profiles.filter((profile) => validProfile(profile) && profile.gameSlug === slug)
  if (SHA256_RE.test(digest)) {
    const exact = matchingSlug.filter((profile) => profile.romSha256 === digest)
    if (exact.length === 1) return exact[0]
    if (exact.length > 1) return null
  }
  return matchingSlug.find((profile) => !profile.romSha256) ?? null
}

/** 游戏启动后读取 MEMFS 中已经交给核心的 ROM；失败只关闭分数识别，不影响开局。 */
export async function hashNesRomInFs(
  fs: NesScoreFileSystem,
  fileName: string,
  subtle: Pick<SubtleCrypto, 'digest'> | undefined = globalThis.crypto?.subtle,
  onFailure?: (reason: NesRomHashFailure) => void,
): Promise<string | null> {
  const fail = (reason: NesRomHashFailure) => {
    try {
      onFailure?.(reason)
    } catch {
      /* 诊断回调不能影响模拟器 */
    }
    return null
  }
  if (!subtle) return fail('webcrypto_unavailable')
  if (!fileName.trim()) return fail('invalid_file_name')
  const relative = fileName.replace(/^\/+/, '')
  if (!relative || relative.split('/').some((part) => !part || part === '.' || part === '..')) return fail('invalid_file_name')

  let bytes: Uint8Array
  try {
    bytes = fs.readFile(`/${relative}`)
  } catch {
    return fail('rom_unreadable')
  }
  // FS 在 EmulatorJS iframe 里，instanceof 会因跨 realm 失败；按 TypedArray 视图特征判断。
  if (!ArrayBuffer.isView(bytes) || bytes.BYTES_PER_ELEMENT !== 1 || bytes.byteLength < 16 || bytes.byteLength > MAX_NES_SCORE_ROM_BYTES) {
    return fail('rom_invalid_size')
  }
  try {
    // MEMFS 可能返回 WASM heap 的视图；WebCrypto 只收到一份有界副本，不暴露也不改写模拟器内存。
    const owned = Uint8Array.from(bytes)
    const digest = await subtle.digest('SHA-256', owned.buffer)
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  } catch {
    return fail('hash_failed')
  }
}

/**
 * 手动 RAM 配置直接生效；没有手动配置时才计算 ROM 指纹匹配旧版 ROM 专属配置。
 * 分数读取本身保持为同步、低成本 RAM 快照；ROM 指纹失败后仍可重试。
 */
export function createNesScoreReader(options: NesScoreReaderOptions): NesScoreReader {
  let hashPromise: Promise<string | null> | null = null
  let cachedHash: string | null = null
  let retryAfter = 0
  let profilePromise: Promise<NesScoreProfile | null> | null = null
  let selectedProfile: NesScoreProfile | null = null
  const readRomSha256 = (retry = false) => {
    if (cachedHash) return Promise.resolve(cachedHash)
    if (hashPromise) return hashPromise
    if (!retry && Date.now() < retryAfter) return Promise.resolve(null)

    const attempt = Promise.resolve().then(options.readRomSha256).catch(() => null)
    hashPromise = attempt.then((hash) => {
      if (hash) cachedHash = hash
      else retryAfter = Date.now() + 5000
      return hash
    }).finally(() => {
      hashPromise = null
    })
    return hashPromise
  }
  const prepare = () => {
    if (!profilePromise) {
      const manualProfile = findNesScoreProfile(options.profiles, options.gameSlug, null)
      if (manualProfile) {
        selectedProfile = manualProfile
        profilePromise = Promise.resolve(manualProfile)
      } else {
        profilePromise = readRomSha256().then((hash) => {
          if (!hash) {
            // 失败结果只退避几秒，之后可由分数读取或显式采样重新探测。
            profilePromise = null
            selectedProfile = null
            return null
          }
          selectedProfile = findNesScoreProfile(options.profiles, options.gameSlug, hash)
          return selectedProfile
        }).catch(() => {
          profilePromise = null
          selectedProfile = null
          return null
        })
      }
    }
    return profilePromise
  }
  return {
    readRomSha256,
    readSystemRam: options.readSystemRam,
    prepare,
    read() {
      if (!selectedProfile) {
        void prepare()
        return null
      }
      try {
        return decodeNesScore(options.readSystemRam(), selectedProfile)
      } catch {
        return null
      }
    },
  }
}

/** 把 RAM 快照解成十进制字符串，保留 BCD / ASCII 分数的前导零。 */
export function decodeNesScore(ram: Uint8Array | null, profile: NesScoreProfile): string | null {
  if (!ram || !validProfile(profile) || profile.byteOffsets.some((offset) => offset >= ram.length)) return null
  const bytes = profile.byteOffsets.map((offset) => ram[offset])
  const encoding = profile.encoding
  const multiplier = BigInt(profile.scoreMultiplier ?? 1)
  const applyMultiplier = (value: string): string => multiplier === 1n ? value : (BigInt(value) * multiplier).toString(10)

  if (encoding.kind === 'binary') {
    const significanceOrder = encoding.byteOrder === 'little' ? [...bytes].reverse() : bytes
    let value = 0n
    for (const byte of significanceOrder) value = (value << 8n) | BigInt(byte)
    return applyMultiplier(value.toString(10))
  }

  if (encoding.kind === 'packed-bcd') {
    const significanceOrder = encoding.byteOrder === 'little' ? [...bytes].reverse() : bytes
    let digits = ''
    for (const byte of significanceOrder) {
      const pair = encoding.nibbleOrder === 'high-first'
        ? [byte >>> 4, byte & 0x0f]
        : [byte & 0x0f, byte >>> 4]
      if (pair.some((digit) => digit > 9)) return null
      digits += pair.join('')
    }
    return applyMultiplier(digits)
  }

  if (encoding.kind === 'decimal-digits') {
    const digits = encoding.byteOrder === 'little' ? [...bytes].reverse() : bytes
    return digits.every((digit) => digit <= 9) ? applyMultiplier(digits.join('')) : null
  }

  if (encoding.kind === 'ascii-decimal') {
    return bytes.every((byte) => byte >= 0x30 && byte <= 0x39)
      ? applyMultiplier(String.fromCharCode(...bytes))
      : null
  }

  return null
}
