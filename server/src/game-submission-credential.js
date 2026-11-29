/**
 * 用户 ROM 直传凭据。每张凭据只绑定一个提交中的一个对象和固定字节数，
 * Worker 因而不用把后台主口令交给浏览器，也不会给用户开放桶级读写能力。
 */
import { createHmac } from 'node:crypto'

const PREFIX = '8bg2'
const MAX_TTL_SEC = 2 * 60 * 60
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function issueGameSubmissionCredential({ secret, userId, submissionId, fileId, key, size, now = Date.now(), ttlSec = MAX_TTL_SEC } = {}) {
  const signingSecret = String(secret || '').trim()
  if (signingSecret.length < 32) throw new Error('ROM_UPLOAD_SIGNING_SECRET 未配置或太短')
  if (!userId || !UUID.test(submissionId || '') || !UUID.test(fileId || '') ||
      key !== `user-submissions/${submissionId}/${fileId}.${String(key).split('.').pop()}` ||
      !/^user-submissions\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.[a-z0-9]{1,6}$/i.test(key) ||
      !Number.isSafeInteger(size) || size <= 0) throw new Error('用户 ROM 上传凭据参数无效')
  const ttl = Math.min(MAX_TTL_SEC, Math.max(60, Number(ttlSec) || MAX_TTL_SEC))
  const exp = Math.floor(now / 1000) + ttl
  const payload = Buffer.from(JSON.stringify({ u: String(userId), s: submissionId, f: fileId, k: key, z: size })).toString('base64url')
  const body = `${PREFIX}.${exp}.${payload}`
  const signature = createHmac('sha256', signingSecret).update(body).digest('base64url')
  return { token: `${body}.${signature}`, expiresAt: exp * 1000 }
}
