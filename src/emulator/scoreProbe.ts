/**
 * 分数识别的「试写验证」：给候选布局挑一个试写的分数，并算出要改哪些字节。
 *
 * 光看内存只能等：字节顺序要等分数进位才分得清，当前分和最高分要等 Game Over 才分得开。
 * 主动写一个每位都不同的数，再看画面跟不跟着变，这两件事一次就能定。纯函数，Node 测试直接跑。
 */
import { decodeScoreDigits, powerOfTen, scoreEncodingDigits, type ScoreProfile } from '../../shared/score-profile.js'
import type { ScoreWrites } from './scoreMemory'

/** 按布局把分数编成字节（与 byteOffsets 一一对应）；装不下或除不尽倍率时返回 null。 */
export function encodeScore(value: number, profile: Pick<ScoreProfile, 'byteOffsets' | 'encoding' | 'scoreMultiplier'>): number[] | null {
  const width = profile.byteOffsets.length
  if (!Number.isSafeInteger(value) || value < 0 || value % profile.scoreMultiplier !== 0) return null
  const stored = value / profile.scoreMultiplier
  const { encoding } = profile
  let bytes: number[] = []
  if (encoding.kind === 'binary') {
    let rest = BigInt(stored)
    for (let i = 0; i < width; i += 1) {
      bytes.unshift(Number(rest & 0xffn))
      rest >>= 8n
    }
  } else {
    const digits = String(stored).padStart(scoreEncodingDigits(encoding, width) ?? 0, '0').split('').map(Number)
    if (encoding.kind === 'packed-bcd') {
      for (let i = 0; i < digits.length; i += 2) {
        bytes.push(encoding.nibbleOrder === 'high-first' ? digits[i] * 16 + digits[i + 1] : digits[i + 1] * 16 + digits[i])
      }
    } else {
      bytes = digits.map((digit) => (encoding.kind === 'ascii-decimal' ? 0x30 + digit : digit))
    }
  }
  if (encoding.kind !== 'ascii-decimal' && encoding.byteOrder === 'little') bytes.reverse()
  if (bytes.length !== width) return null
  // 用玩家端同一个解码器读回来核对，装不下（高位被截掉）的情况也一并挡住。
  const back = decodeScoreDigits(bytes, encoding)
  return back !== null && BigInt(back) === BigInt(stored) ? bytes : null
}

/** 每一位都不同，且相邻字节也不同：排反了、编码认错了都会读出别的数。 */
const PATTERNS = ['123456', '345678', '567891', '789123']

/**
 * 挑试写的分数：比现在大（最高分才会跟着变），最多六位（再大容易碰上游戏的封顶），
 * 末两位沿用现在的 —— 大多数游戏以 10 / 100 分计，凭空多出零头会显示不出来。
 */
export function probeScore(current: number, profile: ScoreProfile): number | null {
  const { encoding, scoreMultiplier: multiplier, byteOffsets } = profile
  const natural = scoreEncodingDigits(encoding, byteOffsets.length)
  const capacity = natural === null ? Infinity : natural + (powerOfTen(multiplier) ?? 0)
  for (let digits = Math.min(6, capacity, profile.displayDigits ?? 6); digits >= 3; digits -= 1) {
    const keep = digits >= 5 ? 100 : 10
    for (const pattern of PATTERNS) {
      const head = Number(pattern.slice(0, digits))
      const wanted = head - head % keep + current % keep
      const value = wanted - wanted % multiplier
      if (value > current && encodeScore(value, profile)) return value
    }
  }
  return null
}

/** 只写真正要变的字节：一直是 0 的高位可能属于隔壁变量，没必要碰。 */
export function scoreWrites(value: number, profile: ScoreProfile, regionBytes: Uint8Array): ScoreWrites | null {
  const bytes = encodeScore(value, profile)
  if (!bytes) return null
  return profile.byteOffsets.flatMap((offset, i) => (regionBytes[offset] === bytes[i] ? [] : [[offset, bytes[i]] as const]))
}
