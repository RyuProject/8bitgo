/** 用户 ROM 投稿：文件先进入不可公开读取的 R2 暂存区，审核通过后仍需管理员导入游戏库。 */
import { Router } from 'express'
import { createHash, randomUUID } from 'node:crypto'
import { requireUser } from '../auth.js'
import { query, queryOne, withTransaction } from '../db.js'
import { issueGameSubmissionCredential } from '../game-submission-credential.js'
import { normalizeGameSubmission } from '../game-submissions-policy.js'
import { romUploadSigningSecret } from '../rom-upload-credential.js'

export const gameSubmissionsRouter = Router()
gameSubmissionsRouter.use(requireUser)
gameSubmissionsRouter.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store')
  res.set('CDN-Cache-Control', 'no-store')
  next()
})

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const ACTIVE = ['uploading', 'pending', 'approved']
function bad(res, status, error, code) { return res.status(status).json({ error, ...(code ? { code } : {}) }) }
function workerConfig() {
  return {
    url: String(process.env.PSP_CONVERT_WORKER_URL || '').trim().replace(/\/+$/, ''),
    token: String(process.env.PSP_CONVERT_WORKER_TOKEN || process.env.ADMIN_TOKEN || '').trim(),
  }
}
function workerObjectUrl(base, key) {
  return `${base}/${key.split('/').map(encodeURIComponent).join('/')}`
}
async function workerHead(key) {
  const { url, token } = workerConfig()
  if (!url || !token) throw Object.assign(new Error('ROM Worker 服务端地址或凭据未配置'), { status: 503 })
  const response = await fetch(workerObjectUrl(url, key), {
    method: 'HEAD', headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', signal: AbortSignal.timeout(12_000),
  })
  if (response.status === 404) return null
  if (!response.ok) throw Object.assign(new Error(`ROM Worker 检查暂存文件失败（${response.status}）`), { status: 503 })
  const size = Number(response.headers.get('Content-Length'))
  if (!Number.isSafeInteger(size) || size <= 0) throw Object.assign(new Error('暂存文件缺少有效长度'), { status: 503 })
  return { size }
}
function credentialsFor(userId, submissionId, files, secret) {
  const { url } = workerConfig()
  if (!url) throw Object.assign(new Error('ROM Worker 服务端地址未配置'), { status: 503 })
  return files.map((file) => ({
    fileId: file.id,
    key: file.object_key,
    originalName: file.original_name,
    size: Number(file.size_bytes),
    position: Number(file.position),
    ...issueGameSubmissionCredential({ secret, userId, submissionId, fileId: file.id, key: file.object_key, size: Number(file.size_bytes) }),
  }))
}

/** 创建幂等投稿。用户锁把「每日 / 活跃额度」检查与插入串行化，避免并发双击绕过配额。 */
gameSubmissionsRouter.post('/', async (req, res, next) => {
  try {
    if (!req.user.email_verified_at) return bad(res, 403, '请先验证邮箱后再提交 ROM', 'email_verification_required')
    const secret = romUploadSigningSecret()
    if (!secret) return bad(res, 503, 'ROM 上传服务尚未配置安全签名密钥', 'upload_unavailable')
    const { error, value } = normalizeGameSubmission(req.body)
    if (error) return bad(res, 400, error, 'invalid_submission')
    const requestId = String(req.body?.requestId || '')
    if (!UUID.test(requestId)) return bad(res, 400, '提交请求编号无效，请刷新后重试', 'invalid_request_id')
    const requestHash = createHash('sha256').update(JSON.stringify({
      title: value.title, platform: value.platform, year: value.year, description: value.description,
      sourceUrl: value.sourceUrl, files: value.files.map(({ originalName, size }) => [originalName, size]),
    })).digest('hex')
    const submissionId = randomUUID()
    const created = await withTransaction(async (run) => {
      await run('SELECT id FROM users WHERE id = ? FOR UPDATE', [req.user.id])
      const duplicate = (await run('SELECT id, request_hash, status FROM game_rom_submissions WHERE user_id = ? AND request_id = ? LIMIT 1', [req.user.id, requestId]))[0]
      if (duplicate) {
        if (duplicate.request_hash !== requestHash) return { conflict: true }
        return { id: duplicate.id, duplicate: true, status: duplicate.status }
      }
      const [daily] = await run('SELECT COUNT(*) AS n FROM game_rom_submissions WHERE user_id = ? AND created_at >= NOW() - INTERVAL 1 DAY', [req.user.id])
      if (Number(daily?.n || 0) >= 5) return { quota: 'daily' }
      const [active] = await run(`SELECT COUNT(*) AS n FROM game_rom_submissions WHERE user_id = ? AND status IN (${ACTIVE.map(() => '?').join(',')})`, [req.user.id, ...ACTIVE])
      if (Number(active?.n || 0) >= 2) return { quota: 'active' }
      await run(`INSERT INTO game_rom_submissions
        (id, user_id, request_id, request_hash, title, platform, release_year, description, source_url,
         rights_confirmed, status, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'uploading', DATE_ADD(NOW(), INTERVAL 24 HOUR))`,
      [submissionId, req.user.id, requestId, requestHash, value.title, value.platform, value.year,
        value.description || null, value.sourceUrl || null])
      for (const file of value.files) {
        const fileId = randomUUID()
        const key = `user-submissions/${submissionId}/${fileId}.${file.ext}`
        await run(`INSERT INTO game_rom_submission_files (id, submission_id, position, original_name, extension, size_bytes, object_key)
          VALUES (?, ?, ?, ?, ?, ?, ?)`, [fileId, submissionId, file.position, file.originalName, file.ext, file.size, key])
      }
      return { id: submissionId, duplicate: false, status: 'uploading' }
    })
    if (created.conflict) return bad(res, 409, '此提交编号已用于不同内容，请重新提交', 'idempotency_conflict')
    if (created.quota === 'daily') return bad(res, 429, '今天的 ROM 提交次数已用完，请稍后再试', 'submission_daily_limit')
    if (created.quota === 'active') return bad(res, 429, '你有 2 个尚未处理的投稿，请完成或取消后再提交', 'submission_active_limit')
    // 弱网重试若命中已处理记录，仍返回同一条记录；客户端据 status 停止重传，避免重复建单。
    res.status(created.duplicate ? 200 : 201).json({ id: created.id, status: created.status })
  } catch (error) { next(error) }
})

/** 只列出当前账号自己的记录；对象 key 和上传凭据都不会出现在普通列表响应里。 */
gameSubmissionsRouter.get('/mine', async (req, res, next) => {
  try {
    const rows = await query(`SELECT s.id, s.title, s.platform, s.release_year, s.description, s.source_url,
        s.status, s.review_note, s.created_at, s.submitted_at, s.reviewed_at, s.expires_at,
        f.id AS file_id, f.original_name, f.size_bytes, f.position
      FROM game_rom_submissions s LEFT JOIN game_rom_submission_files f ON f.submission_id = s.id
      WHERE s.user_id = ? ORDER BY s.created_at DESC, f.position ASC LIMIT 400`, [req.user.id])
    const byId = new Map()
    for (const row of rows) {
      if (!byId.has(row.id)) byId.set(row.id, {
        id: row.id, title: row.title, platform: row.platform, year: row.release_year,
        description: row.description || '', sourceUrl: row.source_url || '', status: row.status,
        reviewNote: row.review_note || '', createdAt: row.created_at, submittedAt: row.submitted_at,
        reviewedAt: row.reviewed_at, expiresAt: row.expires_at, files: [],
      })
      if (row.file_id) byId.get(row.id).files.push({ id: row.file_id, name: row.original_name, size: Number(row.size_bytes), position: row.position })
    }
    res.json({ items: [...byId.values()] })
  } catch (error) { next(error) }
})

/** 刷新页面后为原对象续签短期凭据，同时告知客户端哪些文件已经完成，避免误覆盖。 */
gameSubmissionsRouter.post('/:id/upload-credentials', async (req, res, next) => {
  try {
    if (!UUID.test(req.params.id)) return bad(res, 404, '投稿不存在')
    const submission = await queryOne('SELECT id, status FROM game_rom_submissions WHERE id = ? AND user_id = ?', [req.params.id, req.user.id])
    if (!submission) return bad(res, 404, '投稿不存在')
    if (submission.status !== 'uploading') return bad(res, 409, '这条投稿当前不能上传', 'submission_not_uploading')
    const secret = romUploadSigningSecret()
    if (!secret) return bad(res, 503, 'ROM 上传服务尚未配置安全签名密钥', 'upload_unavailable')
    const files = await query('SELECT id, original_name, size_bytes, object_key, position FROM game_rom_submission_files WHERE submission_id = ? ORDER BY position', [submission.id])
    if (!files.length) return bad(res, 409, '投稿文件清单为空，请取消后重新提交')
    const issued = credentialsFor(req.user.id, submission.id, files, secret)
    const uploads = await Promise.all(issued.map(async (file) => {
      const object = await workerHead(file.key)
      return { ...file, uploaded: object?.size === file.size, sizeMismatch: Boolean(object && object.size !== file.size) }
    }))
    res.json({ workerUrl: workerConfig().url, files: uploads })
  } catch (error) { next(error) }
})

/** 服务端以 HEAD 核对 R2 最终对象长度后才入审核队列，不信任浏览器的完成回调。 */
gameSubmissionsRouter.post('/:id/complete', async (req, res, next) => {
  try {
    if (!UUID.test(req.params.id)) return bad(res, 404, '投稿不存在')
    const submission = await queryOne('SELECT id, status FROM game_rom_submissions WHERE id = ? AND user_id = ?', [req.params.id, req.user.id])
    if (!submission) return bad(res, 404, '投稿不存在')
    if (submission.status === 'pending') return res.json({ id: submission.id, status: 'pending', reused: true })
    if (submission.status !== 'uploading') return bad(res, 409, '这条投稿当前不能完成上传', 'submission_not_uploading')
    const files = await query('SELECT id, original_name, size_bytes, object_key, position FROM game_rom_submission_files WHERE submission_id = ? ORDER BY position', [submission.id])
    const heads = await Promise.all(files.map(async (file) => ({ file, object: await workerHead(file.object_key) })))
    const missing = heads.filter(({ file, object }) => !object || object.size !== Number(file.size_bytes))
    if (missing.length) return bad(res, 409, `还有 ${missing.length} 个文件未完整上传，请继续上传后重试`, 'submission_files_incomplete')
    const updated = await query(`UPDATE game_rom_submissions SET status = 'pending', submitted_at = NOW(),
      expires_at = DATE_ADD(NOW(), INTERVAL 90 DAY) WHERE id = ? AND user_id = ? AND status = 'uploading'`, [submission.id, req.user.id])
    if (!updated?.affectedRows) {
      const current = await queryOne('SELECT status FROM game_rom_submissions WHERE id = ? AND user_id = ?', [submission.id, req.user.id])
      if (current?.status !== 'pending') return bad(res, 409, '投稿状态已变化，请刷新后查看', 'submission_state_changed')
    }
    res.json({ id: submission.id, status: 'pending' })
  } catch (error) { next(error) }
})

/** 用户可撤回尚未导入的投稿；对象删除失败时保留过期任务供后台重试。 */
gameSubmissionsRouter.delete('/:id', async (req, res, next) => {
  try {
    if (!UUID.test(req.params.id)) return bad(res, 404, '投稿不存在')
    const result = await query(`UPDATE game_rom_submissions SET status = 'cancelled',
      expires_at = DATE_ADD(NOW(), INTERVAL 1 DAY) WHERE id = ? AND user_id = ? AND status IN ('uploading','pending','approved')`, [req.params.id, req.user.id])
    if (!result?.affectedRows) return bad(res, 409, '这条投稿当前不能撤回', 'submission_not_cancellable')
    res.json({ ok: true, cleanup: 'scheduled' })
  } catch (error) { next(error) }
})
