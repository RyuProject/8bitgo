import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import worker from '../src/index.js'
import { uploadCredentialValid } from '../src/common.js'
import { environment, req, count } from './fixtures.mjs'
// 用服务端真正的签发函数：两边的格式 / 签名算法一旦漂开，这里先红，而不是后台上传 401
import { issueRomUploadCredential } from '../../server/src/rom-upload-credential.js'

const SECRET = 'test-signing-secret-0123456789abcdefghijklmn'
const env = () => ({ ...environment(), ROM_UPLOAD_SIGNING_SECRET: SECRET })
const ctx = { waitUntil() {} }
const listWith = (token) => req('/list', 'GET', undefined, { Authorization: `Bearer ${token}` })

test('a credential issued by the server is accepted for admin operations', async () => {
  const { token, expiresAt } = issueRomUploadCredential({ secret: SECRET })
  assert.ok(expiresAt > Date.now())
  const r = await worker.fetch(listWith(token), env(), ctx)
  assert.equal(r.status, 200)
})

test('ADMIN_TOKEN keeps working (server conversion jobs and manual entry)', async () => {
  const r = await worker.fetch(req('/list', 'GET', undefined, {}, true), env(), ctx)
  assert.equal(r.status, 200)
})

test('expired, tampered, wrong-secret and far-future credentials are rejected', async () => {
  const now = Date.now()
  const expired = issueRomUploadCredential({ secret: SECRET, ttlSec: -10 }).token
  const good = issueRomUploadCredential({ secret: SECRET }).token
  const parts = good.split('.')
  const tamperedExp = [parts[0], String(Number(parts[1]) + 60), parts[2], parts[3]].join('.')
  const otherSecret = issueRomUploadCredential({ secret: 'another-secret-0123456789abcdefghijklmnop' }).token
  // 签名正确但过期时间在 13 小时以外：服务端只发 12 小时的，这种只可能是密钥泄露后伪造的长寿凭据
  const farExp = Math.floor(now / 1000) + 48 * 3600
  const farBody = `8bg1.${farExp}.abc`
  const farFuture = `${farBody}.${createHmac('sha256', SECRET).update(farBody).digest('base64url')}`
  for (const token of [expired, tamperedExp, otherSecret, farFuture, 'ADMIN_TOKEN', '8bg1.x.y.z', '']) {
    const r = await worker.fetch(listWith(token), env(), ctx)
    assert.equal(r.status, 401, `应拒绝：${token.slice(0, 24)}`)
  }
})

test('without a signing secret on the Worker, credentials are ignored (old behaviour)', async () => {
  const { token } = issueRomUploadCredential({ secret: SECRET })
  const e = environment()
  assert.equal((await worker.fetch(listWith(token), e, ctx)).status, 401)
  assert.equal(await uploadCredentialValid(token, { ROM_UPLOAD_SIGNING_SECRET: 'too-short' }), false)
})

test('credentials also authorize writes and private staging reads', async () => {
  const { token } = issueRomUploadCredential({ secret: SECRET })
  const e = env()
  const put = await worker.fetch(req('/roms/nes/test.nes', 'PUT', new Uint8Array([1, 2, 3]), { Authorization: `Bearer ${token}` }), e, ctx)
  assert.ok(put.status === 200 || put.status === 201, `PUT 应成功，实际 ${put.status}`)
  const staging = await worker.fetch(req('/psp-staging/none.iso', 'HEAD', undefined, { Authorization: `Bearer ${token}` }), e, ctx)
  assert.notEqual(staging.status, 401)
})

import { userSubmissionCredential } from '../src/common.js'
import { issueGameSubmissionCredential } from '../../server/src/game-submission-credential.js'

test('user credentials are bound to one private submission object and cannot read, list or overwrite', async () => {
  const submissionId = '550e8400-e29b-41d4-a716-446655440000'
  const fileId = '550e8400-e29b-41d4-a716-446655440001'
  const key = `user-submissions/${submissionId}/${fileId}.nes`
  const { token } = issueGameSubmissionCredential({ secret: SECRET, userId: 'user-123', submissionId, fileId, key, size: 3 })
  const claims = await userSubmissionCredential(token, env())
  assert.equal(claims.key, key)
  assert.equal(claims.size, 3)
  const e = env()
  const auth = { Authorization: `Bearer ${token}`, 'Content-Length': '3' }
  const put = await worker.fetch(req(`/${key}`, 'PUT', new Uint8Array([1, 2, 3]), auth), e, ctx)
  assert.equal(put.status, 200)
  assert.equal((await worker.fetch(req(`/${key}`, 'PUT', new Uint8Array([4, 5, 6]), auth), e, ctx)).status, 409,
    '已完成的私有对象不可被同一短期凭据覆盖')
  assert.equal((await worker.fetch(req(`/${key}`, 'GET', undefined, { Authorization: `Bearer ${token}` }), e, ctx)).status, 404,
    '上传凭据不能读取已上传 ROM')
  assert.equal((await worker.fetch(req(`/${key}`, 'GET'), e, ctx)).status, 404,
    '投稿前缀对匿名公开读取始终不可见')
  assert.equal((await worker.fetch(req('/list', 'GET', undefined, { Authorization: `Bearer ${token}` }), e, ctx)).status, 403,
    '不能列出 R2 对象')
  assert.equal((await worker.fetch(req('/roms/nes/other.nes', 'PUT', 'abc', { Authorization: `Bearer ${token}` }), e, ctx)).status, 403,
    '不能写到凭据范围外的路径')
  assert.equal((await worker.fetch(req(`/${key}`, 'DELETE', undefined, { Authorization: `Bearer ${token}` }), e, ctx)).status, 403,
    '不能删除已完成对象')
})

test('user multipart credentials enforce exact size, idempotency, private reads and private cache headers', async () => {
  const submissionId = '550e8400-e29b-41d4-a716-446655440010'
  const fileId = '550e8400-e29b-41d4-a716-446655440011'
  const key = `user-submissions/${submissionId}/${fileId}.nes`
  const { token } = issueGameSubmissionCredential({ secret: SECRET, userId: 'user-123', submissionId, fileId, key, size: 3 })
  const auth = { Authorization: `Bearer ${token}` }
  const e = env()
  const mismatch = await worker.fetch(req(`/${key}?uploads`, 'POST', { size: 4, requestId: 'user-submission-request-123' }, auth), e, ctx)
  assert.equal(mismatch.status, 413)
  assert.equal(count(e.ROMS, 'createMultipartUpload'), 0)
  const created = await worker.fetch(req(`/${key}?uploads`, 'POST', {
    size: 3, requestId: 'user-submission-request-123', contentType: 'application/octet-stream', name: 'test.nes',
  }, auth), e, ctx)
  assert.equal(created.status, 200)
  const session = await created.json()
  const part = await worker.fetch(req(`/${key}?uploadId=${session.uploadId}&partNumber=1`, 'PUT', 'abc',
    { ...auth, 'Content-Length': '3' }), e, ctx)
  assert.equal(part.status, 200)
  const partResult = await part.json()
  const complete = await worker.fetch(req(`/${key}?uploadId=${session.uploadId}`, 'POST', {
    parts: [partResult], marker: session.marker, requestId: 'user-submission-request-123',
    requestSignature: session.requestSignature, size: 3,
  }, auth), e, ctx)
  assert.equal(complete.status, 200)
  const publicRead = await worker.fetch(req(`/${key}`, 'HEAD'), e, ctx)
  assert.equal(publicRead.status, 404)
  const privateRead = await worker.fetch(req(`/${key}`, 'HEAD', undefined, {}, true), e, ctx)
  assert.equal(privateRead.status, 200)
  assert.equal(privateRead.headers.get('Cache-Control'), 'private, no-store')
  assert.equal(privateRead.headers.get('CDN-Cache-Control'), 'no-store')
})
