import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Router } from 'express'
import { query, queryOne } from '../db.js'
import { optionalUser, requireUser } from '../auth.js'
import { take, takeAnonymous } from '../rateLimit.js'
import { approvedNesScoreProfile, parseNesScore } from '../nes-scores-contract.js'

const profileFile = fileURLToPath(new URL('../../../shared/nes-score-profiles.json', import.meta.url))
const profiles = JSON.parse(readFileSync(profileFile, 'utf8'))

export const nesScoresRouter = Router()

function safeDate(value) {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

async function gameForRanking(gameSlug) {
  if (!gameSlug) return null
  return (await queryOne(
    'SELECT id, platform FROM games WHERE slug = ? AND hidden = 0 LIMIT 1',
    [gameSlug],
  )) ?? null
}

async function rankingFor(gameId, romSha256, userId = null) {
  const entries = await query(
    `SELECT e.id, e.user_id, e.score, e.score_display, e.updated_at,
            COALESCE(NULLIF(u.nickname, ''), 'Player') AS nickname
       FROM nes_score_entries e
       JOIN users u ON u.id = e.user_id
      WHERE e.game_id = ? AND e.rom_sha256 = ?
      ORDER BY e.score DESC, e.id ASC
      LIMIT 20`,
    [gameId, romSha256],
  )
  let mine = null
  if (userId) {
    const row = await queryOne(
      `SELECT id, score, score_display, updated_at
         FROM nes_score_entries
        WHERE game_id = ? AND rom_sha256 = ? AND user_id = ?
        LIMIT 1`,
      [gameId, romSha256, userId],
    )
    if (row) {
      const place = await queryOne(
        `SELECT COUNT(*) + 1 AS place
           FROM nes_score_entries
          WHERE game_id = ? AND rom_sha256 = ?
            AND (score > ? OR (score = ? AND id < ?))`,
        [gameId, romSha256, row.score, row.score, row.id],
      )
      mine = {
        place: Number(place?.place || 1),
        score: String(row.score_display),
        updatedAt: safeDate(row.updated_at),
      }
    }
  }
  return {
    entries: entries.map((row, index) => ({
      place: index + 1,
      nickname: String(row.nickname),
      score: String(row.score_display),
      updatedAt: safeDate(row.updated_at),
      mine: Boolean(userId && row.user_id === userId),
    })),
    mine,
  }
}

/** 公开榜单只接受登记过的 ROM 版本；未知版本明确返回 unsupported，不猜测地址。 */
nesScoresRouter.get('/:gameSlug', optionalUser, async (req, res, next) => {
  try {
    const gameSlug = String(req.params.gameSlug ?? '').trim()
    const romSha256 = String(req.query.romSha256 ?? '').trim().toLowerCase()
    const profile = approvedNesScoreProfile(profiles, gameSlug, romSha256)
    if (!profile) return res.json({ supported: false, reason: 'unconfigured', profile: null, entries: [], mine: null })
    const gate = takeAnonymous(req, 'nes-score-read', { perIp: 120, global: 3000 })
    if (!gate.ok) return res.status(429).json({ error: '请求太频繁，请稍后再试', retryAfter: gate.retryAfter })
    const game = await gameForRanking(gameSlug)
    if (!game || game.platform !== 'nes') return res.status(404).json({ error: 'NES 游戏不存在' })
    const ranking = await rankingFor(game.id, profile.romSha256, req.user?.id ?? null)
    return res.json({ supported: true, profile: profile.version, ...ranking })
  } catch (error) {
    return next(error)
  }
})

/** 每个登录用户对每个确切 ROM 版本只保留个人最高分。 */
nesScoresRouter.post('/:gameSlug', requireUser, async (req, res, next) => {
  try {
    const userId = req.user.id
    const gameSlug = String(req.params.gameSlug ?? '').trim()
    const romSha256 = String(req.body?.romSha256 ?? '').trim().toLowerCase()
    const profile = approvedNesScoreProfile(profiles, gameSlug, romSha256)
    if (!profile) return res.status(409).json({ error: '当前 NES ROM 版本尚未绑定已验证的分数地址' })
    const score = parseNesScore(req.body?.score)
    if (!score) return res.status(400).json({ error: '分数格式无效' })
    const game = await gameForRanking(gameSlug)
    if (!game || game.platform !== 'nes') return res.status(404).json({ error: 'NES 游戏不存在' })

    const perUser = take(`nes-score:user:${userId}`, 20, 60_000)
    if (!perUser.ok) return res.status(429).json({ error: '提交太频繁，请稍后再试', retryAfter: perUser.retryAfter })
    const perAddress = takeAnonymous(req, 'nes-score', { perIp: 60, global: 6000 })
    if (!perAddress.ok) return res.status(429).json({ error: '提交太频繁，请稍后再试', retryAfter: perAddress.retryAfter })

    await query(
      `INSERT INTO nes_score_entries (game_id, rom_sha256, user_id, score, score_display)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         score_display = IF(VALUES(score) > score, VALUES(score_display), score_display),
         updated_at = IF(VALUES(score) > score, CURRENT_TIMESTAMP, updated_at),
         score = GREATEST(score, VALUES(score))`,
      [game.id, profile.romSha256, userId, score.value, score.display],
    )
    const ranking = await rankingFor(game.id, profile.romSha256, userId)
    return res.json({ success: true, supported: true, profile: profile.version, ...ranking })
  } catch (error) {
    return next(error)
  }
})
