import type { SaveArchiveDetails } from './saveEnvelope'

export type ArcadeSaveCompatibility = 'same' | 'core' | 'rom' | 'unknown' | 'build'

/** 档位名相同也可能缺少或带有旧版核心信息，恢复前仍需核对。 */
export function arcadeSaveCompatibility(
  current: SaveArchiveDetails | undefined,
  saved: SaveArchiveDetails | undefined,
): ArcadeSaveCompatibility {
  if (saved?.core && current?.core && saved.core !== current.core) return 'core'
  if (saved?.romFingerprint && current?.romFingerprint && saved.romFingerprint !== current.romFingerprint) return 'rom'
  if (!saved?.core || !current?.core || !saved.romFingerprint || !current.romFingerprint || !saved.build || !current.build) return 'unknown'
  return saved.build === current.build ? 'same' : 'build'
}
