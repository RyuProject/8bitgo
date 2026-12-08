const SHA256_RE = /^[a-f0-9]{64}$/
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const SCORE_RE = /^\d{1,39}$/

function validProfile(profile) {
  if (!(
    profile && typeof profile === 'object' &&
    typeof profile.gameSlug === 'string' && SLUG_RE.test(profile.gameSlug) &&
    typeof profile.romSha256 === 'string' && SHA256_RE.test(profile.romSha256) &&
    typeof profile.version === 'string' && profile.version.trim().length > 0 &&
    (profile.scoreMultiplier === undefined || (Number.isSafeInteger(profile.scoreMultiplier) && profile.scoreMultiplier >= 1 && profile.scoreMultiplier <= 1_000_000_000)) &&
    Array.isArray(profile.byteOffsets) && profile.byteOffsets.length > 0 && profile.byteOffsets.length <= 16 &&
    profile.byteOffsets.every((offset, index, values) => Number.isSafeInteger(offset) && offset >= 0 && (index === 0 || offset > values[index - 1])) &&
    profile.encoding && typeof profile.encoding === 'object'
  )) return false
  const encoding = profile.encoding
  switch (encoding.kind) {
    case 'binary':
      return profile.byteOffsets.length <= 8 && (encoding.byteOrder === 'little' || encoding.byteOrder === 'big')
    case 'packed-bcd':
      return (encoding.byteOrder === 'little' || encoding.byteOrder === 'big') &&
        (encoding.nibbleOrder === 'high-first' || encoding.nibbleOrder === 'low-first')
    case 'decimal-digits':
      return encoding.byteOrder === 'little' || encoding.byteOrder === 'big'
    case 'ascii-decimal':
      return true
    default:
      return false
  }
}

/** 只有唯一、结构有效的 slug + 裸 ROM SHA-256 配置才能开放榜单。 */
export function approvedNesScoreProfile(profiles, gameSlug, romSha256) {
  const slug = typeof gameSlug === 'string' ? gameSlug.trim() : ''
  const digest = typeof romSha256 === 'string' ? romSha256.trim().toLowerCase() : ''
  if (!SLUG_RE.test(slug) || !SHA256_RE.test(digest) || !Array.isArray(profiles)) return null
  const matches = profiles.filter((profile) => validProfile(profile) && profile.gameSlug === slug && profile.romSha256 === digest)
  return matches.length === 1 ? matches[0] : null
}

/** 分数用十进制字符串传输，避免 JS Number 把大分数舍入后污染榜单顺序。 */
export function parseNesScore(value) {
  if (typeof value !== 'string' || !SCORE_RE.test(value)) return null
  try {
    return { value: BigInt(value).toString(10), display: value }
  } catch {
    return null
  }
}
