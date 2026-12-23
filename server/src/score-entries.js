import { isScoreSha256, parseSubmittedScore } from '../../shared/score-profile.js'

/** 评论分数以字符串传输，避免大整数被舍入。 */
export function parseCommentScore(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const romSha256 = typeof raw.romSha256 === 'string' ? raw.romSha256.trim().toLowerCase() : ''
  const score = parseSubmittedScore(raw.value)
  return isScoreSha256(romSha256) && score ? { romSha256, score } : null
}

/** 评论快照与已登录用户的榜单在同一事务里写入。 */
export async function saveCommentScore(run, { commentId, gameId, userId, romSha256, score }) {
  await run('UPDATE game_comments SET game_score = ?, score_rom_sha256 = ? WHERE id = ?',
    [score.value, romSha256, commentId])
  if (userId) await upsertScoreEntry(run, { gameId, userId, romSha256, score })
}

/**
 * 评论和独立分数提交共用个人最高分更新规则。
 * 分版本保留最高分，较低的后续成绩不能覆盖榜上的纪录。
 */
export async function upsertScoreEntry(run, { gameId, romSha256, userId, score }) {
  if (!userId) return
  await run(
    `INSERT INTO nes_score_entries (game_id, rom_sha256, user_id, score, score_display)
     VALUES (?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       score_display = IF(VALUES(score) > score, VALUES(score_display), score_display),
       updated_at = IF(VALUES(score) > score, CURRENT_TIMESTAMP, updated_at),
       score = GREATEST(score, VALUES(score))`,
    [gameId, romSha256, userId, score.value, score.display],
  )
}
