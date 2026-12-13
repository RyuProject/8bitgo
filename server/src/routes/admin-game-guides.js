import { Router } from 'express'
import { query, queryOne, withTransaction } from '../db.js'
import { requireAbility } from '../auth.js'
import { noStore } from '../cache.js'
import { cleanGuideNote, guideRow, GUIDE_REVIEW_NOTE_MAX } from '../guide-utils.js'

export const adminGameGuidesRouter = Router()
adminGameGuidesRouter.use(requireAbility('guides:review'), noStore)

const PAGE_SIZE = 40
const MAX_OFFSET = 5_000
const STATUSES = new Set(['pending', 'published', 'rejected', 'hidden', 'deleted', 'all'])
const ACTIONS = new Set(['publish', 'reject', 'hide', 'restore'])

function bad(res, status, error, code) {
  return res.status(status).json({ error, ...(code ? { code } : {}) })
}

/** 管理列表只扫当前筛选状态，硬封深翻页，避免后台请求退化成全表大 OFFSET。 */
adminGameGuidesRouter.get('/', async (req, res, next) => {
  try {
    const status = String(req.query.status || 'pending')
    if (!STATUSES.has(status)) return bad(res, 400, '攻略状态筛选值无效', 'invalid_status')
    const size = Math.min(PAGE_SIZE, Math.max(1, Math.trunc(Number(req.query.pageSize)) || PAGE_SIZE))
    let page = Math.min(10_000, Math.max(1, Math.trunc(Number(req.query.page)) || 1))
    if ((page - 1) * size > MAX_OFFSET) page = Math.floor(MAX_OFFSET / size) + 1
    const where = []
    const params = []
    if (status === 'deleted') where.push('g.deleted_at IS NOT NULL')
    else if (status !== 'all') {
      where.push('g.status = ? AND g.deleted_at IS NULL')
      params.push(status)
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : ''
    const joins = `FROM game_guides g JOIN games gm ON gm.id = g.game_id
      LEFT JOIN users u ON u.id = g.user_id`
    const count = await queryOne(`SELECT COUNT(*) AS n ${joins} ${clause}`, params)
    const total = Number(count?.n ?? 0)
    page = Math.min(page, Math.max(1, Math.ceil(total / size)))
    const rows = await query(
      `SELECT g.id, g.title, g.content, g.status, g.review_note, g.deleted_at, g.created_at, g.updated_at,
              gm.slug AS game_slug, gm.title AS game_title,
              u.nickname AS author_nickname, u.avatar AS author_avatar, u.email AS author_email
         ${joins} ${clause}
        ORDER BY g.updated_at DESC, g.id DESC LIMIT ? OFFSET ?`,
      [...params, size, (page - 1) * size],
    )
    res.json({ total, page, pageSize: size, items: rows.map((row) => guideRow(row, { admin: true })) })
  } catch (error) {
    next(error)
  }
})

adminGameGuidesRouter.post('/:id/review', async (req, res, next) => {
  try {
    const id = String(req.params.id)
    if (!/^\d{1,20}$/.test(id)) return bad(res, 400, '攻略编号无效', 'invalid_guide')
    const action = typeof req.body?.action === 'string' ? req.body.action : ''
    if (!ACTIONS.has(action)) return bad(res, 400, '审核操作无效', 'invalid_action')
    const note = cleanGuideNote(req.body?.note)
    if ([...note].length > GUIDE_REVIEW_NOTE_MAX) return bad(res, 400, '审核说明过长', 'invalid_note')
    if (action === 'reject' && [...note].length < 3) return bad(res, 400, '驳回时请写明至少 3 个字符的原因', 'review_note_required')

    const result = await withTransaction(async (run) => {
      const [guide] = await run(
        'SELECT id, status, deleted_at FROM game_guides WHERE id = ? FOR UPDATE',
        [id],
      )
      if (!guide) return { missing: true }
      const isDeleted = guide.deleted_at != null
      if (action === 'restore') {
        if (!isDeleted) return { invalidState: true }
        await run(
          `UPDATE game_guides SET deleted_at = NULL, status = 'pending', review_note = NULL,
              reviewed_by = NULL, reviewed_at = NULL, updated_at = CURRENT_TIMESTAMP(3) WHERE id = ?`,
          [id],
        )
      } else {
        if (isDeleted) return { invalidState: true }
        if (action === 'hide' && guide.status !== 'published') return { invalidState: true }
        const status = action === 'publish' ? 'published' : action === 'reject' ? 'rejected' : 'hidden'
        await run(
          `UPDATE game_guides SET status = ?, review_note = ?, reviewed_by = ?, reviewed_at = CURRENT_TIMESTAMP(3),
              updated_at = CURRENT_TIMESTAMP(3) WHERE id = ?`,
          [status, note || null, req.user?.id ?? null, id],
        )
      }
      await run(
        'INSERT INTO game_guide_reviews (guide_id, reviewer_id, action, note) VALUES (?, ?, ?, ?)',
        [id, req.user?.id ?? null, action, note || null],
      )
      return { id, status: action === 'restore' ? 'pending' : action === 'publish' ? 'published' : action === 'reject' ? 'rejected' : 'hidden' }
    })
    if (result.missing) return bad(res, 404, '攻略不存在', 'guide_not_found')
    if (result.invalidState) return bad(res, 409, '当前状态不支持此审核操作', 'invalid_guide_state')
    res.json(result)
  } catch (error) {
    next(error)
  }
})
