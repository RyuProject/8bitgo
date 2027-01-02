/**
 * 游戏分数布局（score profile）：前端读分、后台保存、服务端排行榜校验共用这一份规则。
 *
 * 一份 profile 只描述「在哪块内存、哪几个字节、按什么编码解出当前分数」。它不是 ROM 补丁，
 * 也不承担防作弊 —— 排行榜成绩仍是浏览器自报。
 *
 * 内存区域按平台固定命名，偏移都从区域起点算（0-based）：
 *   nes    ram     2 KiB CPU 工作内存 $0000–$07FF（FCEUmm 的 Libretro system RAM，jsnes 的 cpu.mem 前 2 KiB）
 *   snes   wram    128 KiB WRAM（snes9x 即时存档里的 `RAM:` 块）
 *   gba    iwram   32 KiB IWRAM（mGBA 即时存档 0x19000）
 *          ewram   256 KiB EWRAM（mGBA 即时存档 0x21000）
 *   arcade state   整份核心即时存档（FBNeo 等按驱动固定布局；必须记录 regionSize，大小对不上就拒绝解码）
 *
 * ⚠️ SNES / GBA / 街机走即时存档而不是核心导出的 RAM：本站发布的 snes9x / mGBA / FBNeo
 * 核心没有导出 retro_get_memory_data（只有自建的 FCEUmm 有）。即时存档里的 RAM 是原样拷贝，
 * 读一次不到 1ms，不需要重编三套核心。
 */

export const SCORE_PLATFORMS = Object.freeze(['nes', 'snes', 'gba', 'arcade'])

/** 每个平台允许的内存区域；第一项是默认值（旧 NES 配置没写 region 时用它）。 */
export const SCORE_REGIONS = Object.freeze({
  nes: Object.freeze(['ram']),
  snes: Object.freeze(['wram']),
  gba: Object.freeze(['iwram', 'ewram']),
  arcade: Object.freeze(['state']),
})

/** 固定大小的区域；state 随驱动变化，必须由 profile 自己记下大小。 */
export const SCORE_REGION_SIZES = Object.freeze({
  ram: 0x800,
  wram: 0x20000,
  iwram: 0x8000,
  ewram: 0x40000,
})

export const SCORE_ENCODING_KINDS = Object.freeze(['binary', 'packed-bcd', 'decimal-digits', 'ascii-decimal'])

const SHA256_RE = /^[a-f0-9]{64}$/
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const SCORE_RE = /^\d{1,39}$/
const MAX_MULTIPLIER = 1_000_000_000
const MAX_STATE_REGION = 64 * 1024 * 1024

function normalizeEncoding(raw, width) {
  if (!raw || typeof raw !== 'object') return null
  const order = raw.byteOrder === 'little' || raw.byteOrder === 'big' ? raw.byteOrder : null
  switch (raw.kind) {
    case 'binary':
      // 8 字节以上的二进制整数没有游戏会用，宽了只会读进相邻变量。
      return order && width <= 8 ? { kind: 'binary', byteOrder: order } : null
    case 'packed-bcd':
      if (!order || (raw.nibbleOrder !== 'high-first' && raw.nibbleOrder !== 'low-first')) return null
      return { kind: 'packed-bcd', byteOrder: order, nibbleOrder: raw.nibbleOrder }
    case 'decimal-digits':
      return order ? { kind: 'decimal-digits', byteOrder: order } : null
    case 'ascii-decimal':
      return { kind: 'ascii-decimal' }
    default:
      return null
  }
}

/**
 * 校验并规范化一份 profile；不合法返回 null。
 *
 * 旧版 NES 配置没有 platform / region：按 nes / ram 补齐，保证早期只有 NES 的配置（含后台导出的旧 JSON）
 * 和已经发出去的前端仍能读。
 */
export function normalizeScoreProfile(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const gameSlug = typeof raw.gameSlug === 'string' ? raw.gameSlug.trim() : ''
  if (!SLUG_RE.test(gameSlug)) return null
  const platform = raw.platform === undefined ? 'nes' : raw.platform
  if (!SCORE_PLATFORMS.includes(platform)) return null
  const regions = SCORE_REGIONS[platform]
  const region = raw.region === undefined ? regions[0] : raw.region
  if (!regions.includes(region)) return null

  let romSha256 = null
  if (raw.romSha256 !== undefined && raw.romSha256 !== null && raw.romSha256 !== '') {
    if (typeof raw.romSha256 !== 'string') return null
    romSha256 = raw.romSha256.trim().toLowerCase()
    if (!SHA256_RE.test(romSha256)) return null
  }
  const version = typeof raw.version === 'string' ? raw.version.trim().slice(0, 120) : ''
  if (!version) return null

  const offsets = raw.byteOffsets
  if (!Array.isArray(offsets) || offsets.length < 1 || offsets.length > 16) return null
  // 偏移按「读取顺序」排，不要求递增：68000 街机的存档每两个字节互换（见 scoreScan.ts 的 layoutsFor），
  // 客体里连续的 00 03 36 00 在存档里是 03 00 00 36，要按 [1,0,3,2] 的顺序读。只禁止重复。
  const seen = new Set()
  for (const offset of offsets) {
    if (!Number.isSafeInteger(offset) || offset < 0 || seen.has(offset)) return null
    seen.add(offset)
  }

  const fixedSize = SCORE_REGION_SIZES[region]
  let regionSize = null
  if (raw.regionSize !== undefined && raw.regionSize !== null) {
    if (!Number.isSafeInteger(raw.regionSize) || raw.regionSize < 1 || raw.regionSize > MAX_STATE_REGION) return null
    regionSize = raw.regionSize
  }
  if (fixedSize !== undefined) {
    if (regionSize !== null && regionSize !== fixedSize) return null
    regionSize = fixedSize
  } else if (regionSize === null) {
    // 整份即时存档没有固定大小：不记大小就可能在别的驱动 / 核心版本上读到完全无关的字节。
    return null
  }
  if (Math.max(...offsets) >= regionSize) return null

  const encoding = normalizeEncoding(raw.encoding, offsets.length)
  if (!encoding) return null

  let scoreMultiplier = 1
  if (raw.scoreMultiplier !== undefined && raw.scoreMultiplier !== null) {
    if (!Number.isSafeInteger(raw.scoreMultiplier) || raw.scoreMultiplier < 1 || raw.scoreMultiplier > MAX_MULTIPLIER) return null
    scoreMultiplier = raw.scoreMultiplier
  }
  let displayDigits = null
  if (raw.displayDigits !== undefined && raw.displayDigits !== null) {
    if (!Number.isSafeInteger(raw.displayDigits) || raw.displayDigits < 1 || raw.displayDigits > 39) return null
    displayDigits = raw.displayDigits
  }

  return Object.freeze({
    gameSlug,
    platform,
    romSha256,
    version,
    region,
    regionSize,
    byteOffsets: Object.freeze([...offsets]),
    encoding: Object.freeze(encoding),
    scoreMultiplier,
    displayDigits,
  })
}

/** 编码本身能表示几位十进制数字（不含倍率补上的 0）；二进制没有固定位数时返回 null。 */
export function scoreEncodingDigits(encoding, width) {
  switch (encoding.kind) {
    case 'packed-bcd':
      return width * 2
    case 'decimal-digits':
    case 'ascii-decimal':
      return width
    default:
      return null
  }
}

/** 倍率是 10 的整数次幂时返回次幂，否则 null（这种倍率不会在画面末尾补固定的 0）。 */
export function powerOfTen(multiplier) {
  let value = multiplier
  let power = 0
  while (value > 1 && value % 10 === 0) {
    value /= 10
    power += 1
  }
  return value === 1 ? power : null
}

/** 按 profile 的编码把字节解成十进制数字串（未乘倍率、保留前导零）；字节非法返回 null。 */
export function decodeScoreDigits(bytes, encoding) {
  const ordered = encoding.byteOrder === 'little' ? [...bytes].reverse() : [...bytes]
  switch (encoding.kind) {
    case 'binary': {
      let value = 0n
      for (const byte of ordered) value = (value << 8n) | BigInt(byte)
      return value.toString(10)
    }
    case 'packed-bcd': {
      let digits = ''
      for (const byte of ordered) {
        const high = byte >>> 4
        const low = byte & 0x0f
        if (high > 9 || low > 9) return null
        digits += encoding.nibbleOrder === 'high-first' ? `${high}${low}` : `${low}${high}`
      }
      return digits
    }
    case 'decimal-digits': {
      let digits = ''
      for (const byte of ordered) {
        if (byte > 9) return null
        digits += String(byte)
      }
      return digits
    }
    case 'ascii-decimal': {
      let digits = ''
      for (const byte of bytes) {
        if (byte < 0x30 || byte > 0x39) return null
        digits += String.fromCharCode(byte)
      }
      return digits
    }
    default:
      return null
  }
}

/**
 * 画面上通常怎么显示这个分数：有 displayDigits 时补到这么多位；
 * 否则十进制编码按「RAM 位数 + 倍率补的 0」补齐，二进制不补。
 */
export function formatScoreDisplay(value, profile) {
  const natural = scoreEncodingDigits(profile.encoding, profile.byteOffsets.length)
  const zeros = powerOfTen(profile.scoreMultiplier ?? 1)
  const width = profile.displayDigits ?? (natural !== null && zeros !== null ? natural + zeros : 0)
  return width > value.length ? value.padStart(width, '0') : value
}

/**
 * 从区域字节里解出分数：value 是规范十进制（无前导零，用于排名比较），display 是给人看的写法。
 * 区域大小和 profile 记录的不一致、偏移越界或字节不合编码时返回 null —— 宁可不读，也不读错。
 */
export function decodeScore(regionBytes, profile) {
  if (!regionBytes || typeof regionBytes.length !== 'number') return null
  if (profile.regionSize !== null && regionBytes.length !== profile.regionSize) return null
  const offsets = profile.byteOffsets
  if (Math.max(...offsets) >= regionBytes.length) return null
  const bytes = offsets.map((offset) => regionBytes[offset])
  const digits = decodeScoreDigits(bytes, profile.encoding)
  if (digits === null) return null
  const value = (BigInt(digits) * BigInt(profile.scoreMultiplier ?? 1)).toString(10)
  return { value, display: formatScoreDisplay(value, profile) }
}

/**
 * 在一组 profile 里挑出这局该用的那份：精确 ROM 指纹优先，其次是整款游戏通用（romSha256 为 null）。
 * 同一层出现两份就视为配置冲突，返回 null —— 不在两种地址里随便挑一个。
 */
export function selectScoreProfile(profiles, { gameSlug, platform, romSha256 = null }) {
  const slug = typeof gameSlug === 'string' ? gameSlug.trim() : ''
  if (!slug || !Array.isArray(profiles)) return null
  const digest = typeof romSha256 === 'string' ? romSha256.trim().toLowerCase() : ''
  const matching = []
  for (const raw of profiles) {
    const profile = normalizeScoreProfile(raw)
    if (!profile || profile.gameSlug !== slug) continue
    if (platform && profile.platform !== platform) continue
    matching.push(profile)
  }
  if (SHA256_RE.test(digest)) {
    const exact = matching.filter((profile) => profile.romSha256 === digest)
    if (exact.length === 1) return exact[0]
    if (exact.length > 1) return null
  }
  const general = matching.filter((profile) => profile.romSha256 === null)
  return general.length === 1 ? general[0] : null
}

/** 后台保存与 JSON 导出用的稳定形状（不含默认值以外的噪音）。 */
export function serializeScoreProfile(profile) {
  return {
    gameSlug: profile.gameSlug,
    platform: profile.platform,
    romSha256: profile.romSha256,
    version: profile.version,
    region: profile.region,
    ...(SCORE_REGION_SIZES[profile.region] === undefined ? { regionSize: profile.regionSize } : {}),
    byteOffsets: [...profile.byteOffsets],
    encoding: { ...profile.encoding },
    ...(profile.scoreMultiplier > 1 ? { scoreMultiplier: profile.scoreMultiplier } : {}),
    ...(profile.displayDigits ? { displayDigits: profile.displayDigits } : {}),
  }
}

/** 排行榜提交的分数：十进制字符串，避免 JS Number 把大分数舍入。 */
export function parseSubmittedScore(value) {
  if (typeof value !== 'string' || !SCORE_RE.test(value)) return null
  try {
    return { value: BigInt(value).toString(10), display: value }
  } catch {
    return null
  }
}

export function isScoreSha256(value) {
  return typeof value === 'string' && SHA256_RE.test(value)
}
