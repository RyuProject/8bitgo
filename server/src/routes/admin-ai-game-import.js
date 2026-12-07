/** AI 游戏入库 API：AI 只能建任务和上传，发布权始终属于人工审核角色。 */
import { Router } from 'express'
import { hasAbility, requireAbility } from '../auth.js'
import {
  AiImportError, authenticateImportToken, completeUpload, createImportJob, createUploadSession,
  deleteImportJob, enqueueValidation, getImportJob, listImportJobs, listImportTokens,
  mintImportToken, reviewImportJob, revokeImportToken, updateImportAssetFacts, updateImportMetadata,
  transferImportJob,
} from '../ai-game-import.js'

export const adminAiGameImportRouter = Router()
const TOKEN_ADMIN = requireAbility('site:manage')
const REVIEW = requireAbility('games:review')
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

adminAiGameImportRouter.use((_req, res, next) => {
  res.set('Cache-Control', 'private, no-store')
  res.set('CDN-Cache-Control', 'no-store')
  next()
})

function sendError(error, res, next) {
  if (error instanceof AiImportError || (Number.isInteger(error?.status) && error.status < 500)) {
    return res.status(error.status).json({ error: error.message, code: error.code || 'invalid_request' })
  }
  return next(error)
}
function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch((error) => sendError(error, res, next))
}
function bearer(req) { return /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '')?.[1]?.trim() || '' }
function serviceOnly(handler) {
  return asyncRoute(async (req, res, next) => {
    const principal = await authenticateImportToken(bearer(req))
    if (!principal) return res.status(401).json({ error: 'AI 入库服务凭据无效、已撤销或已过期', code: 'invalid_service_token' })
    req.aiImportPrincipal = principal
    return handler(req, res, next)
  })
}
function jobId(req, res) {
  const id = String(req.params.id || '')
  if (!UUID.test(id)) { res.status(404).json({ error: '入库任务不存在', code: 'job_not_found' }); return '' }
  return id
}

adminAiGameImportRouter.post('/tokens', TOKEN_ADMIN, asyncRoute(async (req, res) => {
  const token = await mintImportToken({ name: req.body?.name, createdBy: req.user?.id,
    createdByLabel: req.user?.id ? String(req.user.id) : '后台口令', expiresInDays: req.body?.expiresInDays })
  res.status(201).json({ token })
}))
adminAiGameImportRouter.get('/tokens', TOKEN_ADMIN, asyncRoute(async (_req, res) => {
  res.json({ items: await listImportTokens() })
}))
adminAiGameImportRouter.delete('/tokens/:id', TOKEN_ADMIN, asyncRoute(async (req, res) => {
  res.json(await revokeImportToken(req.params.id))
}))

adminAiGameImportRouter.post('/jobs', serviceOnly(async (req, res) => {
  const idempotencyKey = String(req.get('Idempotency-Key') || '')
  const job = await createImportJob({ tokenId: req.aiImportPrincipal.id, body: req.body, idempotencyKey })
  res.status(201).json({ job })
}))

adminAiGameImportRouter.get('/jobs', asyncRoute(async (req, res) => {
  const principal = await authenticateImportToken(bearer(req))
  if (principal) {
    const result = await listImportJobs({ actorKey: principal.actorKey, status: String(req.query.status || ''), cursor: String(req.query.cursor || ''), limit: req.query.limit })
    return res.json(result)
  }
  if (!await hasAbility(req, 'games:review')) return res.status(403).json({ error: '需要入库任务审核权限', code: 'forbidden' })
  const result = await listImportJobs({ status: String(req.query.status || ''), cursor: String(req.query.cursor || ''), limit: req.query.limit })
  return res.json(result)
}))

adminAiGameImportRouter.get('/jobs/:id', asyncRoute(async (req, res) => {
  const id = jobId(req, res); if (!id) return
  const principal = await authenticateImportToken(bearer(req))
  if (principal) return res.json({ job: await getImportJob(id, { actorKey: principal.actorKey }) })
  if (!await hasAbility(req, 'games:review')) return res.status(403).json({ error: '需要入库任务审核权限', code: 'forbidden' })
  return res.json({ job: await getImportJob(id, { review: true }) })
}))

adminAiGameImportRouter.put('/jobs/:id/metadata', serviceOnly(async (req, res) => {
  const id = jobId(req, res); if (!id) return
  const job = await updateImportMetadata(id, req.aiImportPrincipal.actorKey, req.body?.metadata, req.body?.evidence, req.body?.revision)
  res.json({ job })
}))

adminAiGameImportRouter.post('/jobs/:id/assets/:assetId/session', serviceOnly(async (req, res) => {
  const id = jobId(req, res); if (!id) return
  if (!UUID.test(String(req.params.assetId || ''))) return res.status(404).json({ error: '任务文件不存在', code: 'asset_not_found' })
  res.json(await createUploadSession(id, req.params.assetId, req.aiImportPrincipal.actorKey))
}))

adminAiGameImportRouter.post('/jobs/:id/assets/:assetId/complete', serviceOnly(async (req, res) => {
  const id = jobId(req, res); if (!id) return
  if (!UUID.test(String(req.params.assetId || ''))) return res.status(404).json({ error: '任务文件不存在', code: 'asset_not_found' })
  res.json(await completeUpload(id, req.params.assetId, req.aiImportPrincipal.actorKey, req.body?.parts))
}))

adminAiGameImportRouter.put('/jobs/:id/assets/:assetId/facts', serviceOnly(async (req, res) => {
  const id = jobId(req, res); if (!id) return
  if (!UUID.test(String(req.params.assetId || ''))) return res.status(404).json({ error: '任务文件不存在', code: 'asset_not_found' })
  const job = await updateImportAssetFacts(id, req.params.assetId, req.aiImportPrincipal.actorKey, req.body)
  res.json({ job })
}))

adminAiGameImportRouter.post('/jobs/:id/validate', serviceOnly(async (req, res) => {
  const id = jobId(req, res); if (!id) return
  res.status(202).json(await enqueueValidation(id, req.aiImportPrincipal.actorKey))
}))

adminAiGameImportRouter.delete('/jobs/:id', serviceOnly(async (req, res) => {
  const id = jobId(req, res); if (!id) return
  res.json(await deleteImportJob(id, req.aiImportPrincipal.actorKey))
}))

adminAiGameImportRouter.post('/jobs/:id/transfer', TOKEN_ADMIN, asyncRoute(async (req, res) => {
  const id = jobId(req, res); if (!id) return
  res.json(await transferImportJob(id, String(req.body?.tokenId || '')))
}))

adminAiGameImportRouter.post('/jobs/:id/review', REVIEW, asyncRoute(async (req, res) => {
  const id = jobId(req, res); if (!id) return
  res.json(await reviewImportJob(id, req.user?.id, req.user?.id ? String(req.user.id) : '后台口令', req.body?.action, req.body?.note))
}))
