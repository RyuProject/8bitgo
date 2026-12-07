/** 给 AI 入库任务签发仅可写入单个私有文件的 Worker 分片票据。 */
import { createHmac } from 'node:crypto'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const MAX_ASSET_BYTES = 5 * 1024 * 1024 * 1024
const TTL_SECONDS = 2 * 60 * 60

function base64url(value) {
  return Buffer.from(value).toString('base64url')
}

export function issueAiGameImportPartCredential({ secret, jobId, assetId, key, size, now = Date.now() } = {}) {
  const signingSecret = String(secret || '').trim()
  if (signingSecret.length < 32) throw new Error('ROM_UPLOAD_SIGNING_SECRET 未配置或太短')
  if (!UUID.test(String(jobId || '')) || !UUID.test(String(assetId || '')) ||
      key !== `user-submissions/${jobId}/${assetId}.${String(key || '').split('.').pop()}` ||
      !/^user-submissions\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.[a-z0-9]{1,8}$/i.test(String(key || '')) ||
      !Number.isSafeInteger(size) || size <= 0 || size > MAX_ASSET_BYTES) {
    throw new Error('AI 入库分片票据参数无效')
  }
  const expiresAt = Math.floor(now / 1000) + TTL_SECONDS
  const payload = base64url(JSON.stringify({ j: jobId, a: assetId, k: key, z: size }))
  const prefix = `8bg3.${expiresAt}.${payload}`
  const signature = createHmac('sha256', signingSecret).update(prefix).digest('base64url')
  return { token: `${prefix}.${signature}`, expiresAt: expiresAt * 1000 }
}

export const AI_GAME_IMPORT_PART_TTL_SECONDS = TTL_SECONDS
