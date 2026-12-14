export type ScorePlatform = 'nes' | 'snes' | 'gba' | 'arcade'
export type ScoreRegion = 'ram' | 'wram' | 'iwram' | 'ewram' | 'state'

export type ScoreEncoding =
  | { kind: 'binary'; byteOrder: 'little' | 'big' }
  | { kind: 'packed-bcd'; byteOrder: 'little' | 'big'; nibbleOrder: 'high-first' | 'low-first' }
  | { kind: 'decimal-digits'; byteOrder: 'little' | 'big' }
  | { kind: 'ascii-decimal' }

/** 校验后的 profile；所有可选字段都已补成确定值。 */
export interface ScoreProfile {
  readonly gameSlug: string
  readonly platform: ScorePlatform
  readonly romSha256: string | null
  readonly version: string
  readonly region: ScoreRegion
  readonly regionSize: number | null
  readonly byteOffsets: readonly number[]
  readonly encoding: ScoreEncoding
  readonly scoreMultiplier: number
  readonly displayDigits: number | null
}

/** 未校验的输入形状（JSON 文件、数据库、后台表单）。 */
export interface ScoreProfileInput {
  gameSlug: string
  platform?: ScorePlatform
  romSha256?: string | null
  version: string
  region?: ScoreRegion
  regionSize?: number | null
  byteOffsets: readonly number[]
  encoding: ScoreEncoding
  scoreMultiplier?: number
  displayDigits?: number | null
}

export interface DecodedScore {
  /** 规范十进制，无前导零，用于排名比较。 */
  value: string
  /** 给人看的写法（按画面位数补前导零）。 */
  display: string
}

export const SCORE_PLATFORMS: readonly ScorePlatform[]
export const SCORE_REGIONS: Readonly<Record<ScorePlatform, readonly ScoreRegion[]>>
export const SCORE_REGION_SIZES: Readonly<Partial<Record<ScoreRegion, number>>>
export const SCORE_ENCODING_KINDS: readonly ScoreEncoding['kind'][]

export function normalizeScoreProfile(raw: unknown): ScoreProfile | null
export function scoreEncodingDigits(encoding: ScoreEncoding, width: number): number | null
export function powerOfTen(multiplier: number): number | null
export function decodeScoreDigits(bytes: ArrayLike<number>, encoding: ScoreEncoding): string | null
export function formatScoreDisplay(value: string, profile: Pick<ScoreProfile, 'encoding' | 'byteOffsets' | 'scoreMultiplier' | 'displayDigits'>): string
export function decodeScore(regionBytes: ArrayLike<number> | null | undefined, profile: ScoreProfile): DecodedScore | null
export function selectScoreProfile(
  profiles: readonly unknown[],
  options: { gameSlug: string; platform?: ScorePlatform; romSha256?: string | null },
): ScoreProfile | null
export function serializeScoreProfile(profile: ScoreProfile): ScoreProfileInput & { platform: ScorePlatform; region: ScoreRegion }
export function parseSubmittedScore(value: unknown): { value: string; display: string } | null
export function isScoreSha256(value: unknown): value is string
