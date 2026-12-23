export type CommentGameScore = { value: string; romSha256: string }
export type CommentScoreSession = CommentGameScore & { slug: string; memory: object }

/**
 * 游戏重开关卡或结算时分数可能归零。榜单保留本次会话实际观察到的最高分，
 * 换游戏、换模拟器会话时从新读数开始，避免把上一局的成绩带过去。
 */
export function recordCommentScore(
  previous: CommentScoreSession | null,
  next: CommentScoreSession,
): CommentScoreSession {
  if (!/^\d{1,39}$/.test(next.value)) throw new RangeError(`无效的游戏分数`)
  if (previous?.slug !== next.slug || previous.memory !== next.memory || previous.romSha256 !== next.romSha256) return next
  return BigInt(previous.value) >= BigInt(next.value) ? previous : next
}
