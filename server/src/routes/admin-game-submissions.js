/** ROM 投稿审核。投稿文件始终处于私有前缀，批准不会自动把未经导入验证的文件发布到公开 ROM 路径。 */
import { recordSubmitter } from '../games-repo.js'
import { Router } from 'express'
import { randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { query, queryOne, withTransaction } from '../db.js'
import { requireAbility } from '../auth.js'
import { decodeGameSubmissionCursor, encodeGameSubmissionCursor } from '../game-submission-cursor.js'

export const adminGameSubmissionsRouter = Router()
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const ALLOWED_STATES = new Set(['uploading', 'pending', 'approved', 'rejected', 'imported', 'cancelled', 'expired'])
const downloads = new Map()
const NO_STORE = 'private, no-store'
function bad(res, status, error, code) { return res.status(status).json({ error, ...(code ? { code } : {}) }) }
function reviewGuard(req, res, next) {
  res.set('Cache-Control', NO_STORE)
  res.set('CDN-Cache-Control', 'no-store')
  return requireAbility('games:review')(req, res, next)
}
function workerConfig() {
  return {
    url: String(process.env.PSP_CONVERT_WORKER_URL || '').trim().replace(/\/+$/, ''),
    token: String(process.env.PSP_CONVERT_WORKER_TOKEN || process.env.ADMIN_TOKEN || '').trim(),
  }
}
function workerObjectUrl(base, key) {
  return `${base}/${key.split('/').map(encodeURIComponent).join('/')}`
}
function reviewerId(req) { return req.user?.id ?? null }

adminGameSubmissionsRouter.get('/', reviewGuard, async (req, res, next) => {
  try {
    const state = String(req.query.status || 'pending')
    if (state !== 'all' && !ALLOWED_STATES.has(state)) return bad(res, 400, '筛选状态无效')
    const limit = Math.min(100, Math.max(1, Number.parseInt(String(req.query.limit || '50'), 10) || 50))
    const cursorToken = String(req.query.cursor || '')
    const cursor = decodeGameSubmissionCursor(cursorToken)
    if (cursorToken && !cursor) return bad(res, 400, '分页游标无效')
    const conditions = []
    const params = []
    if (state !== 'all') { conditions.push('s.status = ?'); params.push(state) }
    if (cursor) {
      conditions.push('(s.created_at > ? OR (s.created_at = ? AND s.id > ?))')
      params.push(cursor.createdAt, cursor.createdAt, cursor.id)
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    params.push(limit + 1)
    // 审核会改变状态并让队列变短；按固定创建顺序继续游标，避免 offset 把后续投稿跳过去。
    const rows = await query(`SELECT s.id, s.user_id, s.title, s.platform, s.release_year, s.description, s.source_url,
        s.status, s.review_note, s.created_at, s.submitted_at, s.reviewed_at, s.expires_at,
        DATE_FORMAT(s.created_at, '%Y-%m-%d %H:%i:%s') AS cursor_created_at,
        u.nickname AS submitter_nickname, u.email AS submitter_email, u.email_verified_at,
        s.imported_game_slug
      FROM game_rom_submissions s LEFT JOIN users u ON u.id = s.user_id ${where}
      ORDER BY s.created_at ASC, s.id ASC LIMIT ?`, params)
    const hasMore = rows.length > limit
    const pageRows = hasMore ? rows.slice(0, limit) : rows
    const ids = pageRows.map((row) => row.id)
    const files = ids.length ? await query(`SELECT id, submission_id, original_name, extension, size_bytes, position
      FROM game_rom_submission_files WHERE submission_id IN (${ids.map(() => '?').join(',')}) ORDER BY position`, ids) : []
    const grouped = new Map(ids.map((id) => [id, []]))
    for (const file of files) grouped.get(file.submission_id)?.push({
      id: file.id, name: file.original_name, extension: file.extension, size: Number(file.size_bytes), position: file.position,
    })
    const items = pageRows.map((row) => ({
      id: row.id, userId: row.user_id, title: row.title, platform: row.platform, year: row.release_year,
      description: row.description || '', sourceUrl: row.source_url || '', status: row.status,
      reviewNote: row.review_note || '', createdAt: row.created_at, submittedAt: row.submitted_at,
      reviewedAt: row.reviewed_at, expiresAt: row.expires_at, importedGameSlug: row.imported_game_slug || '',
      submitter: { nickname: row.submitter_nickname || '已注销账号', email: row.submitter_email || '', emailVerified: Boolean(row.email_verified_at) },
      files: grouped.get(row.id) || [],
    }))
    const last = pageRows.at(-1)
    res.json({ items, nextCursor: hasMore && last ? encodeGameSubmissionCursor(last.cursor_created_at, last.id) : '' })
  } catch (error) { next(error) }
})

adminGameSubmissionsRouter.post('/:id/review', reviewGuard, async (req, res, next) => {
  try {
    const id = String(req.params.id || '')
    const action = String(req.body?.action || '')
    const note = String(req.body?.note || '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, 2000)
    if (!UUID.test(id)) return bad(res, 404, '投稿不存在')
    if (!['approve', 'reject'].includes(action)) return bad(res, 400, '审核操作无效')
    if (action === 'reject' && note.length < 3) return bad(res, 400, '拒绝时请填写至少 3 个字符的原因')
    const outcome = await withTransaction(async (run) => {
      const rows = await run('SELECT id, status FROM game_rom_submissions WHERE id = ? FOR UPDATE', [id])
      if (!rows.length) return 'missing'
      if (rows[0].status !== 'pending') return 'state'
      const status = action === 'approve' ? 'approved' : 'rejected'
      const retention = action === 'approve' ? 90 : 7
      await run(`UPDATE game_rom_submissions SET status = ?, review_note = ?, reviewer_id = ?, reviewed_at = NOW(),
        expires_at = DATE_ADD(NOW(), INTERVAL ${retention} DAY) WHERE id = ?`,
      [status, note || null, reviewerId(req), id])
      await run(`INSERT INTO game_rom_submission_reviews (submission_id, reviewer_id, action, note)
        VALUES (?, ?, ?, ?)`, [id, reviewerId(req), status, note || null])
      return status
    })
    if (outcome === 'missing') return bad(res, 404, '投稿不存在')
    if (outcome === 'state') return bad(res, 409, '只有待审核的投稿可以作出审核决定', 'submission_not_pending')
    res.json({ id, status: outcome })
  } catch (error) { next(error) }
})

/** 管理员完成现有游戏编辑器的校验与正式 ROM 导入后，记录关联并启动短期暂存清理。 */
adminGameSubmissionsRouter.post('/:id/imported', reviewGuard, async (req, res, next) => {
  try {
    const id = String(req.params.id || '')
    const slug = String(req.body?.gameSlug || '').trim().toLowerCase()
    if (!UUID.test(id)) return bad(res, 404, '投稿不存在')
    if (!/^[a-z0-9][a-z0-9-]{0,119}$/.test(slug)) return bad(res, 400, '游戏 slug 格式无效')
    const game = await queryOne('SELECT slug FROM games WHERE slug = ? LIMIT 1', [slug])
    if (!game) return bad(res, 404, '正式游戏库中找不到这款游戏')
    const result = await withTransaction(async (run) => {
      const rows = await run('SELECT status, user_id FROM game_rom_submissions WHERE id = ? FOR UPDATE', [id])
      if (!rows.length) return 'missing'
      if (rows[0].status !== 'approved') return 'state'
      // 详情页「贡献者」的发布人记成投稿玩家（游戏已有发布人时不覆盖）
      if (rows[0].user_id) {
        const [target] = await run('SELECT id FROM games WHERE slug = ?', [slug])
        if (target) await recordSubmitter(run, target.id, rows[0].user_id)
      }
      await run(`UPDATE game_rom_submissions SET status = 'imported', imported_game_slug = ?,
        expires_at = DATE_ADD(NOW(), INTERVAL 7 DAY) WHERE id = ?`, [slug, id])
      await run(`INSERT INTO game_rom_submission_reviews (submission_id, reviewer_id, action, note)
        VALUES (?, ?, 'imported', ?)`, [id, reviewerId(req), slug])
      return 'imported'
    })
    if (result === 'missing') return bad(res, 404, '投稿不存在')
    if (result === 'state') return bad(res, 409, '只有已批准的投稿可以标记导入', 'submission_not_approved')
    res.json({ id, status: result, gameSlug: slug })
  } catch (error) { next(error) }
})

adminGameSubmissionsRouter.post('/:id/files/:fileId/download-ticket', reviewGuard, async (req, res, next) => {
  try {
    const { id, fileId } = req.params
    if (!UUID.test(id) || !UUID.test(fileId)) return bad(res, 404, '文件不存在')
    const file = await queryOne('SELECT id FROM game_rom_submission_files WHERE id = ? AND submission_id = ?', [fileId, id])
    if (!file) return bad(res, 404, '文件不存在')
    const now = Date.now()
    if (downloads.size > 5000) for (const [ticket, value] of downloads) if (value.expiresAt <= now) downloads.delete(ticket)
    const ticket = randomBytes(24).toString('base64url')
    downloads.set(ticket, { submissionId: id, fileId, expiresAt: now + 2 * 60_000 })
    res.json({ url: `/api/admin/game-submissions/${id}/files/${fileId}/download/${ticket}` })
  } catch (error) { next(error) }
})

/** 一次性短效票据让浏览器直接下载流，避免把最大 256 MB 的 ROM 整份读入前端内存。 */
adminGameSubmissionsRouter.get('/:id/files/:fileId/download/:ticket', async (req, res) => {
  // 下载票据虽是一次性高熵随机值，也不能让代理缓存错误响应或把 ROM 内容写入边缘缓存。
  res.set('Cache-Control', NO_STORE)
  res.set('CDN-Cache-Control', 'no-store')
  res.set('X-Content-Type-Options', 'nosniff')
  res.set('X-Robots-Tag', 'noindex, nofollow')
  const { id, fileId, ticket } = req.params
  const grant = downloads.get(ticket)
  if (!grant || grant.expiresAt <= Date.now() || grant.submissionId !== id || grant.fileId !== fileId) {
    downloads.delete(ticket)
    return bad(res, 404, '下载链接已失效，请从审核页面重新打开')
  }
  downloads.delete(ticket)
  const file = await queryOne(`SELECT original_name, size_bytes, object_key FROM game_rom_submission_files
    WHERE id = ? AND submission_id = ?`, [fileId, id])
  if (!file) return bad(res, 404, '文件不存在')
  const { url, token } = workerConfig()
  if (!url || !token) return bad(res, 503, 'ROM Worker 服务端凭据未配置')
  const controller = new AbortController()
  res.once('close', () => controller.abort())
  try {
    const upstream = await fetch(workerObjectUrl(url, file.object_key), {
      headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', signal: controller.signal,
    })
    if (!upstream.ok || !upstream.body) return bad(res, 502, '私有 ROM 暂存文件暂时不可读取')
    const contentLength = Number(upstream.headers.get('Content-Length'))
    if (Number.isSafeInteger(contentLength) && contentLength !== Number(file.size_bytes)) {
      controller.abort()
      return bad(res, 502, '私有 ROM 暂存文件长度与投稿记录不一致')
    }
    const name = String(file.original_name).replace(/[\r\n\\/"]/g, '_').slice(0, 180) || 'rom.bin'
    const fallback = name.replace(/[^\x20-\x7e]/g, '_')
    res.status(200)
    res.set({
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(Number(file.size_bytes)),
      'Content-Disposition': `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      'Cache-Control': NO_STORE,
      'CDN-Cache-Control': 'no-store',
    })
    await pipeline(Readable.fromWeb(upstream.body), res)
  } catch (error) {
    if (!res.headersSent && !controller.signal.aborted) bad(res, 502, '私有 ROM 暂存文件传输失败')
  }
})
