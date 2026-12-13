import { Router } from 'express'
import { createHash } from 'node:crypto'
import { query, queryOne, withTransaction } from '../db.js'
import { requireUser } from '../auth.js'
import { noStore } from '../cache.js'
import { take, takeAnonymous } from '../rateLimit.js'
import {
  cleanGuideContent,
  cleanGuideTitle,
  guideCursorFrom,
  guideCursorTo,
  guideRow,
  GUIDE_CONTENT_MAX,
  GUIDE_TITLE_MAX,
} from '../guide-utils.js'

export const gameGuidesRouter = Router()
gameGuidesRouter.use(noStore)

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const PUBLIC_PAGE_SIZE = 10
const MINE_PAGE_SIZE = 20
const DAILY_LIMIT = 5
const PENDING_LIMIT = 10

function bad(res, status, error, code) {
  return res.status(status).json({ error, ...(code ? { code } : {}) })
}

function charLength(value) {
  return [...value].length
}

async function resolveVisibleGame(slug) {
  if (!slug || slug.length > 120) return null
  return queryOne('SELECT id, slug, title FROM games WHERE slug = ? AND hidden = 0 LIMIT 1', [slug])
}

function validCursor(res, raw) {
  if (!raw) return null
  const cursor = guideCursorFrom(raw)
  if (!cursor) {
    bad(res, 400, '攻略分页标识无效，请刷新后重试', 'invalid_cursor')
    return undefined
  }
  return cursor
}

const PUBLIC_SELECT = `SELECT g.id, g.title, g.content, g.status, g.created_at, g.updated_at,
  DATE_FORMAT(g.created_at, '%Y-%m-%d %H:%i:%s.%f') AS cursor_time,
  u.nickname AS author_nickname, u.avatar AS author_avatar`

/** 公开列表只查询已发布攻略；不回作者邮箱、审核记录或隐藏状态。 */
gameGuidesRouter.get('/', async (req, res, next) => {
  try {
    const gate = takeAnonymous(req, 'game-guides-list', { perIp: 120, global: 5000 })
    if (!gate.ok) return bad(res, 429, '攻略读取太频繁，请稍后再试', 'rate_limited')
    const gameSlug = typeof req.query.gameSlug === 'string' ? req.query.gameSlug.trim() : ''
    if (!gameSlug || gameSlug.length > 120) return bad(res, 400, '游戏标识无效', 'invalid_game')
    const game = await resolveVisibleGame(gameSlug)
    if (!game) return bad(res, 404, '游戏不存在', 'game_not_found')
    const cursor = validCursor(res, typeof req.query.cursor === 'string' ? req.query.cursor : '')
    if (cursor === undefined) return
    const cursorSql = cursor ? 'AND (g.created_at < ? OR (g.created_at = ? AND g.id < ?))' : ''
    const params = [game.id]
    if (cursor) params.push(cursor.time, cursor.time, cursor.id)
    const rows = await query(
      `${PUBLIC_SELECT}
       FROM game_guides g JOIN users u ON u.id = g.user_id
       WHERE g.game_id = ? AND g.status = 'published' AND g.deleted_at IS NULL ${cursorSql}
       ORDER BY g.created_at DESC, g.id DESC LIMIT ?`,
      [...params, PUBLIC_PAGE_SIZE + 1],
    )
    const hasMore = rows.length > PUBLIC_PAGE_SIZE
    const page = rows.slice(0, PUBLIC_PAGE_SIZE)
    const last = page.at(-1)
    res.json({
      items: page.map((row) => guideRow({ ...row, game_slug: game.slug, game_title: game.title })),
      nextCursor: hasMore && last ? guideCursorTo(last.cursor_time, last.id) : '',
    })
  } catch (error) {
    next(error)
  }
})

/** 作者仅能读取自己在当前游戏下的投稿状态和审核说明。 */
gameGuidesRouter.get('/mine', requireUser, async (req, res, next) => {
  try {
    const gameSlug = typeof req.query.gameSlug === 'string' ? req.query.gameSlug.trim() : ''
    if (!gameSlug || gameSlug.length > 120) return bad(res, 400, '游戏标识无效', 'invalid_game')
    const game = await resolveVisibleGame(gameSlug)
    if (!game) return bad(res, 404, '游戏不存在', 'game_not_found')
    const cursor = validCursor(res, typeof req.query.cursor === 'string' ? req.query.cursor : '')
    if (cursor === undefined) return
    const cursorSql = cursor ? 'AND (g.created_at < ? OR (g.created_at = ? AND g.id < ?))' : ''
    const params = [game.id, req.user.id]
    if (cursor) params.push(cursor.time, cursor.time, cursor.id)
    const rows = await query(
      `SELECT g.id, g.title, g.content, g.status, g.review_note, g.deleted_at,
              g.created_at, g.updated_at, DATE_FORMAT(g.created_at, '%Y-%m-%d %H:%i:%s.%f') AS cursor_time,
              u.nickname AS author_nickname, u.avatar AS author_avatar
         FROM game_guides g JOIN users u ON u.id = g.user_id
        WHERE g.game_id = ? AND g.user_id = ? AND g.deleted_at IS NULL ${cursorSql}
        ORDER BY g.created_at DESC, g.id DESC LIMIT ?`,
      [...params, MINE_PAGE_SIZE + 1],
    )
    const hasMore = rows.length > MINE_PAGE_SIZE
    const page = rows.slice(0, MINE_PAGE_SIZE)
    const last = page.at(-1)
    res.json({
      items: page.map((row) => guideRow(row, { mine: true })),
      nextCursor: hasMore && last ? guideCursorTo(last.cursor_time, last.id) : '',
    })
  } catch (error) {
    next(error)
  }
})

gameGuidesRouter.post('/', requireUser, async (req, res, next) => {
  try {
    if (!req.user.email_verified_at) return bad(res, 403, '请先验证邮箱后再投稿攻略', 'email_verification_required')
    const gameSlug = typeof req.body?.gameSlug === 'string' ? req.body.gameSlug.trim() : ''
    const title = cleanGuideTitle(req.body?.title)
    const content = cleanGuideContent(req.body?.content)
    const requestId = typeof req.body?.requestId === 'string' ? req.body.requestId.trim().toLowerCase() : ''
    if (!gameSlug || gameSlug.length > 120) return bad(res, 400, '游戏标识无效', 'invalid_game')
    if (!title || charLength(title) > GUIDE_TITLE_MAX) return bad(res, 400, `标题需为 1–${GUIDE_TITLE_MAX} 个字符`, 'invalid_title')
    if (!content || charLength(content) > GUIDE_CONTENT_MAX) return bad(res, 400, `正文需为 1–${GUIDE_CONTENT_MAX} 个字符`, 'invalid_content')
    if (!UUID.test(requestId)) return bad(res, 400, '投稿编号无效，请刷新后重试', 'invalid_request_id')
    const perMinute = take(`guide:user:${req.user.id}`, 3, 60_000)
    if (!perMinute.ok) return bad(res, 429, '投稿太频繁，请稍后再试', 'rate_limited')
    const perDay = take(`guide:user:day:${req.user.id}`, 20, 86_400_000)
    if (!perDay.ok) return bad(res, 429, '今天提交次数较多，请明天再试', 'rate_limited')
    const game = await resolveVisibleGame(gameSlug)
    if (!game) return bad(res, 404, '游戏不存在', 'game_not_found')

    const requestHash = createHash('sha256').update(JSON.stringify({ gameId: String(game.id), title, content })).digest('hex')
    const result = await withTransaction(async (run) => {
      await run('SELECT id FROM users WHERE id = ? FOR UPDATE', [req.user.id])
      const [duplicate] = await run(
        'SELECT id, request_hash, status FROM game_guides WHERE user_id = ? AND client_request_id = ? LIMIT 1',
        [req.user.id, requestId],
      )
      if (duplicate) {
        if (duplicate.request_hash !== requestHash) return { conflict: true }
        return { id: String(duplicate.id), status: duplicate.status, duplicate: true }
      }
      const [daily] = await run(
        'SELECT COUNT(*) AS n FROM game_guides WHERE user_id = ? AND created_at >= NOW(3) - INTERVAL 1 DAY',
        [req.user.id],
      )
      if (Number(daily?.n || 0) >= DAILY_LIMIT) return { quota: 'daily' }
      const [active] = await run(
        "SELECT COUNT(*) AS n FROM game_guides WHERE user_id = ? AND status = 'pending' AND deleted_at IS NULL",
        [req.user.id],
      )
      if (Number(active?.n || 0) >= PENDING_LIMIT) return { quota: 'pending' }
      const inserted = await run(
        `INSERT INTO game_guides
          (game_id, user_id, title, content, status, client_request_id, request_hash)
         VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
        [game.id, req.user.id, title, content, requestId, requestHash],
      )
      return { id: String(inserted.insertId), status: 'pending', duplicate: false }
    })
    if (result.conflict) return bad(res, 409, '这次投稿内容已更改，请重新提交', 'request_id_conflict')
    if (result.quota === 'daily') return bad(res, 429, '每天最多提交 5 篇攻略，请明天再试', 'daily_limit')
    if (result.quota === 'pending') return bad(res, 429, '待审核攻略已达到 10 篇，请等待审核结果', 'pending_limit')
    res.status(result.duplicate ? 200 : 201).json(result)
  } catch (error) {
    next(error)
  }
})

gameGuidesRouter.put('/:id', requireUser, async (req, res, next) => {
  try {
    if (!req.user.email_verified_at) return bad(res, 403, '请先验证邮箱后再编辑攻略', 'email_verification_required')
    const id = String(req.params.id)
    if (!/^\d{1,20}$/.test(id)) return bad(res, 400, '攻略编号无效', 'invalid_guide')
    const title = cleanGuideTitle(req.body?.title)
    const content = cleanGuideContent(req.body?.content)
    if (!title || charLength(title) > GUIDE_TITLE_MAX) return bad(res, 400, `标题需为 1–${GUIDE_TITLE_MAX} 个字符`, 'invalid_title')
    if (!content || charLength(content) > GUIDE_CONTENT_MAX) return bad(res, 400, `正文需为 1–${GUIDE_CONTENT_MAX} 个字符`, 'invalid_content')
    const editGate = take(`guide:edit:${req.user.id}`, 8, 60_000)
    if (!editGate.ok) return bad(res, 429, '编辑攻略太频繁，请稍后再试', 'rate_limited')
    const result = await withTransaction(async (run) => {
      const [guide] = await run('SELECT id, status, deleted_at FROM game_guides WHERE id = ? AND user_id = ? FOR UPDATE', [id, req.user.id])
      if (!guide) return { missing: true }
      if (guide.deleted_at || !['pending', 'rejected'].includes(guide.status)) return { unavailable: true }
      await run(
        `UPDATE game_guides
            SET title = ?, content = ?, status = 'pending', review_note = NULL, reviewed_by = NULL, reviewed_at = NULL,
                updated_at = CURRENT_TIMESTAMP(3)
          WHERE id = ? AND user_id = ?`,
        [title, content, id, req.user.id],
      )
      await run("INSERT INTO game_guide_reviews (guide_id, reviewer_id, action, note) VALUES (?, ?, 'author_edit', NULL)", [id, req.user.id])
      return { id, status: 'pending' }
    })
    if (result.missing) return bad(res, 404, '攻略不存在', 'guide_not_found')
    if (result.unavailable) return bad(res, 409, '已发布或已撤回的攻略不能直接编辑', 'guide_not_editable')
    res.json(result)
  } catch (error) {
    next(error)
  }
})

gameGuidesRouter.delete('/:id', requireUser, async (req, res, next) => {
  try {
    const id = String(req.params.id)
    if (!/^\d{1,20}$/.test(id)) return bad(res, 400, '攻略编号无效', 'invalid_guide')
    const result = await withTransaction(async (run) => {
      const [guide] = await run('SELECT id, status, deleted_at FROM game_guides WHERE id = ? AND user_id = ? FOR UPDATE', [id, req.user.id])
      if (!guide) return { missing: true }
      if (guide.deleted_at || !['pending', 'rejected'].includes(guide.status)) return { unavailable: true }
      await run('UPDATE game_guides SET deleted_at = CURRENT_TIMESTAMP(3), updated_at = CURRENT_TIMESTAMP(3) WHERE id = ?', [id])
      await run("INSERT INTO game_guide_reviews (guide_id, reviewer_id, action, note) VALUES (?, ?, 'author_delete', NULL)", [id, req.user.id])
      return { ok: true }
    })
    if (result.missing) return bad(res, 404, '攻略不存在', 'guide_not_found')
    if (result.unavailable) return bad(res, 409, '已发布的攻略不能撤回；如需下架请联系管理员', 'guide_not_deletable')
    res.json(result)
  } catch (error) {
    next(error)
  }
})
