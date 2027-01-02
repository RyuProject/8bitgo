/** Shared ROM Worker helpers. No Node-only APIs or production dependencies. */
export const encoder = new TextEncoder()
export class HttpError extends Error {
  constructor(status, message, code = 'bad_request') {
    super(message)
    this.status = status
    this.code = code
  }
}
export function json(data, cors = {}, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      // 资源域根地址和管理接口是机器用 JSON，不是搜索结果；真实图片 / ROM 响应不走这里。
      'X-Robots-Tag': 'noindex, nofollow', ...extra },
  })
}
export function positiveInt(value, fallback, maximum = Number.MAX_SAFE_INTEGER) {
  if (value === undefined || value === '') return fallback
  const n = Number(value)
  if (!Number.isSafeInteger(n) || n <= 0 || n > maximum) {
    throw new HttpError(500, 'Worker 数值配置无效', 'invalid_configuration')
  }
  return n
}
export function declaredLength(request, limit) {
  const s = request.headers.get('Content-Length')
  if (s === null) return null
  if (!/^\d+$/.test(s)) throw new HttpError(400, '无效的 Content-Length')
  const n = Number(s)
  if (!Number.isSafeInteger(n)) throw new HttpError(400, '无效的 Content-Length')
  if (n > limit) throw new HttpError(413, '请求体超过大小上限', 'body_too_large')
  return n
}
/** Bounded fallback only: never materialize arbitrary-sized JSON/unknown-length bodies. */
export async function readLimited(request, limit) {
  const declared = declaredLength(request, limit)
  if (!request.body) {
    if (declared > 0) throw new HttpError(400, '请求体长度不匹配')
    return new Uint8Array(0)
  }
  const reader = request.body.getReader()
  let length = 0
  const chunks = []
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > limit) throw new HttpError(413, '请求体超过大小上限', 'body_too_large')
      if (declared !== null && length > declared) throw new HttpError(400, '请求体长度不匹配')
      chunks.push(value)
    }
    if (declared !== null && length !== declared) throw new HttpError(400, '请求体长度不匹配')
    // Worker 中最大的 JSON 往往是分片完成清单；单块正文直接复用，避免再复制整份请求体。
    if (chunks.length === 1) return chunks[0]
    const out = new Uint8Array(length)
    let offset = 0
    for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength }
    return out
  } catch (error) {
    try { await reader.cancel(error) } catch { /* preserve the original error */ }
    throw error
  } finally { reader.releaseLock() }
}
export async function readJson(request, limit, allowEmpty = false) {
  const bytes = await readLimited(request, limit)
  if (!bytes.byteLength && allowEmpty) return {}
  let value
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) }
  catch { throw new HttpError(400, '无效的 JSON 请求体', 'invalid_json') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'JSON 请求体必须是对象', 'invalid_json')
  }
  return value
}
/**
 * Known-length request streams stay streaming. Workerd's FixedLengthStream verifies
 * both too-short and too-long bodies and exposes the known length required by R2.
 * Node fallback is exclusively for the offline fixtures, not the deployed path.
 */
export async function writeBody(request, limit, writer, unknownLimit = limit) {
  const length = declaredLength(request, limit)
  if (length === null) return writer(await readLimited(request, unknownLimit))
  if (!request.body) {
    if (length !== 0) throw new HttpError(400, '请求体长度不匹配')
    return writer(new Uint8Array(0))
  }
  if (typeof FixedLengthStream === 'undefined') {
    // Only used by Node tests. Request length is normally enforced by HTTP framing.
    return writer(request.body)
  }
  const stream = new FixedLengthStream(length)
  const cancel = new AbortController()
  let pumpingError
  const pumping = request.body.pipeTo(stream.writable, { signal: cancel.signal })
    .catch((error) => { pumpingError = error })
  try {
    const result = await writer(stream.readable)
    await pumping
    if (pumpingError) throw new HttpError(400, '请求体传输不完整或长度不匹配', 'body_incomplete')
    return result
  } catch (error) {
    cancel.abort(error)
    // Abort alone can wait for an in-flight write whose reader never started.
    // Cancel an unlocked readable too, releasing backpressure before awaiting pipeTo.
    if (!stream.readable.locked) {
      try { await stream.readable.cancel(error) } catch { /* preserve storage failure */ }
    }
    await pumping
    throw error
  }
}
export function corsHeaders(request, env) {
  const rawAllowed = String(env.ALLOWED_ORIGINS || '*').trim()
  // 生产默认是 *；常见路径不必为每个请求拆分、映射并分配一组来源数组。
  const allowAny = rawAllowed === '*'
  const allowed = allowAny ? null : rawAllowed.split(',').map(s => s.trim()).filter(Boolean)
  const origin = request.headers.get('Origin') || ''
  const headers = {
    'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Range, Authorization, Content-Type, If-None-Match, If-Range, If-Modified-Since, If-Match, If-Unmodified-Since, X-8BG-Part-Number, X-8BG-Part-Ticket, X-8BG-Integrity-Required, X-8BG-Integrity-Manifest',
    // Sockdrive 的 .raw / .metaj 是预压缩对象。浏览器会自动解码正文，但跨域脚本只有看见
    // Content-Encoding 才知道 Content-Length 仍是压缩字节数，不能拿它和解码后上限比较。
    // EdgeOne 回源后会追加 EO-Cache-Status；不暴露它时，游戏页无法区分镜像缓存命中与回源。
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, Content-Encoding, ETag, Last-Modified, Retry-After, Server-Timing, CF-Cache-Status, X-8BitGo-Edge-Cache, EO-Cache-Status, X-8BitGo-Integrity-Required',
    'Access-Control-Max-Age': '86400',
  }
  /*
   * ALLOWED_ORIGINS=* 时响应与 Origin 无关，不能再发 Vary: Origin：浏览器会按「带不带 Origin」
   * 把同一个 URL 存成两份 —— fetch() 预热（带 Origin）和 <img> / <script> / 引擎 XHR（可能不带）
   * 互相命中不了，同一份 ROM / 封面白下两遍。只有按来源反射 ACAO 时，响应才真的随 Origin 变。
   */
  if (!allowAny && !allowed.includes('*')) headers.Vary = 'Origin'
  // 启动诊断包读 Resource Timing：跨源对象不带这个头时传输量 / 内容量恒为 0，看不出 ROM 下了多少、
  // 是否命中缓存（2026-11-10《心灵之金》现场）。只放给同样被 CORS 放行的来源。
  if (allowAny || allowed.includes('*')) headers['Timing-Allow-Origin'] = '*'
  else if (allowed.includes(origin)) headers['Timing-Allow-Origin'] = origin
  if (allowAny || allowed.includes('*')) headers['Access-Control-Allow-Origin'] = '*'
  else if (allowed.includes(origin)) headers['Access-Control-Allow-Origin'] = origin
  return headers
}
export function authorized(request, env) {
  if (typeof env.ADMIN_TOKEN !== 'string' || !env.ADMIN_TOKEN) return false
  const match = /^Bearer\s+(.+)$/i.exec(request.headers.get('Authorization') || '')
  if (!match) return false
  const a = match[1].trim(), b = env.ADMIN_TOKEN
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

/*
 * 后台上传的短期凭据（server/src/rom-upload-credential.js 签发）：`8bg1.<过期秒>.<随机>.<HMAC>`。
 * 管理员登录后台后由服务端自动发，长期主口令 ADMIN_TOKEN 不再进浏览器。签名密钥是 Worker 的
 * ROM_UPLOAD_SIGNING_SECRET，与服务端同名变量一致；没配就只认 ADMIN_TOKEN（老行为）。
 * 过期时间离现在超过 13 小时一律拒（服务端只发 12 小时的），防止密钥泄露期间被签出长寿凭据。
 */
const UPLOAD_CREDENTIAL_MAX_AHEAD_MS = 13 * 3600 * 1000
const UPLOAD_PART_TICKET_TTL_SECONDS = 30 * 24 * 3600
const signingKeys = new Map()
function base64UrlBytes(value) {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null
  const b64 = value.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((value.length + 3) % 4)
  try {
    const raw = atob(b64)
    const out = new Uint8Array(raw.length)
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
    return out
  } catch { return null }
}
async function signingKey(secret) {
  let key = signingKeys.get(secret)
  if (!key) {
    key = crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
    signingKeys.clear()
    signingKeys.set(secret, key)
  }
  return key
}
function uploadPartTicketSecret(env) {
  const configured = typeof env.ROM_UPLOAD_SIGNING_SECRET === 'string' ? env.ROM_UPLOAD_SIGNING_SECRET.trim() : ''
  if (configured.length >= 32) return configured
  const adminToken = typeof env.ADMIN_TOKEN === 'string' ? env.ADMIN_TOKEN : ''
  return adminToken.length >= 16 ? adminToken : ''
}
function base64UrlEncode(bytes) {
  let raw = ''
  for (const byte of bytes) raw += String.fromCharCode(byte)
  return btoa(raw).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}
/** 给已鉴权的分片请求签短期校验凭据，省掉每片一次 R2 HEAD；凭据本身不授予上传权限。 */
export async function createUploadPartTicket(env, claims, now = Date.now()) {
  const secret = uploadPartTicketSecret(env)
  if (!secret || !claims || typeof claims.key !== 'string' || typeof claims.uploadId !== 'string' ||
      typeof claims.marker !== 'string' || !Number.isSafeInteger(claims.size) || claims.size <= 0 ||
      !Number.isSafeInteger(claims.partSize) || claims.partSize <= 0 || claims.partSize > 32 * 1024 * 1024) return ''
  const exp = Math.floor(now / 1000) + UPLOAD_PART_TICKET_TTL_SECONDS
  const prefix = `8bgpart1.${exp}.${base64UrlEncode(encoder.encode(JSON.stringify(claims)))}`
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', await signingKey(secret), encoder.encode(prefix)))
  return `${prefix}.${base64UrlEncode(signature)}`
}
/** 仅在签名和整组会话字段都匹配时返回计划长度；任何问题都交给原 marker HEAD 路径处理。 */
export async function verifyUploadPartTicket(token, env, expected, partNumber, now = Date.now()) {
  const secret = uploadPartTicketSecret(env)
  if (!secret || typeof token !== 'string' || token.length > 4096 || !expected || !Number.isInteger(partNumber)) return null
  const parts = token.split('.')
  if (parts.length !== 4 || parts[0] !== '8bgpart1' || !/^\d{9,11}$/.test(parts[1])) return null
  const expiresAt = Number(parts[1]) * 1000
  if (!(expiresAt > now) || expiresAt - now > UPLOAD_PART_TICKET_TTL_SECONDS * 1000) return null
  const signature = base64UrlBytes(parts[3])
  const payloadBytes = base64UrlBytes(parts[2])
  if (!signature || signature.length !== 32 || !payloadBytes || payloadBytes.length > 2048) return null
  let claims
  try { claims = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payloadBytes)) }
  catch { return null }
  if (!claims || claims.key !== expected.key || claims.uploadId !== expected.uploadId || claims.marker !== expected.marker ||
      !Number.isSafeInteger(claims.size) || claims.size <= 0 || !Number.isSafeInteger(claims.partSize) ||
      claims.partSize <= 0 || claims.partSize > 32 * 1024 * 1024) return null
  const partCount = Math.ceil(claims.size / claims.partSize)
  if (partNumber < 1 || partNumber > partCount || partCount > 10000) return null
  try {
    const valid = await crypto.subtle.verify('HMAC', await signingKey(secret), signature, encoder.encode(parts.slice(0, 3).join('.')))
    if (!valid) return null
  } catch { return null }
  return { size: claims.size, expectedLength: Math.min(claims.partSize, claims.size - (partNumber - 1) * claims.partSize) }
}
/** 校验只可写入单个私有提交对象的短期凭据（服务端签发，最长两小时）。 */
export async function userSubmissionCredential(token, env, now = Date.now()) {
  const secret = typeof env.ROM_UPLOAD_SIGNING_SECRET === 'string' ? env.ROM_UPLOAD_SIGNING_SECRET.trim() : ''
  if (secret.length < 32 || typeof token !== 'string') return null
  const parts = token.split('.')
  if (parts.length !== 4 || parts[0] !== '8bg2' || !/^\d{9,11}$/.test(parts[1])) return null
  const expMs = Number(parts[1]) * 1000
  if (!(expMs > now) || expMs - now > 2 * 3600 * 1000) return null
  const signature = base64UrlBytes(parts[3])
  const payloadBytes = base64UrlBytes(parts[2])
  if (!signature || signature.length !== 32 || !payloadBytes || payloadBytes.length > 2048) return null
  let payload
  try { payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payloadBytes)) }
  catch { return null }
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
  if (!payload || typeof payload.u !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(payload.u) ||
      !uuid.test(payload.s || '') || !uuid.test(payload.f || '') ||
      typeof payload.k !== 'string' || payload.k !== `user-submissions/${payload.s}/${payload.f}.${String(payload.k).split('.').pop()}` ||
      !/^user-submissions\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.[a-z0-9]{1,6}$/i.test(payload.k) ||
      !Number.isSafeInteger(payload.z) || payload.z <= 0 || payload.z > 256 * 1024 * 1024) return null
  try {
    const valid = await crypto.subtle.verify('HMAC', await signingKey(secret), signature,
      encoder.encode(parts.slice(0, 3).join('.')))
    return valid ? { userId: payload.u, submissionId: payload.s, fileId: payload.f, key: payload.k, size: payload.z } : null
  } catch { return null }
}

/** 只能给 AI 入库任务上传某一个私有暂存对象的短期凭据；它不能读取、完成分片或删除对象。 */
export async function aiGameImportPartCredential(token, env, now = Date.now()) {
  const secret = typeof env.ROM_UPLOAD_SIGNING_SECRET === 'string' ? env.ROM_UPLOAD_SIGNING_SECRET.trim() : ''
  if (secret.length < 32 || typeof token !== 'string' || token.length > 4096) return null
  const parts = token.split('.')
  if (parts.length !== 4 || parts[0] !== '8bg3' || !/^\d{9,11}$/.test(parts[1])) return null
  const expMs = Number(parts[1]) * 1000
  if (!(expMs > now) || expMs - now > 2 * 3600 * 1000) return null
  const signature = base64UrlBytes(parts[3])
  const payloadBytes = base64UrlBytes(parts[2])
  if (!signature || signature.length !== 32 || !payloadBytes || payloadBytes.length > 2048) return null
  let payload
  try { payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payloadBytes)) }
  catch { return null }
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
  if (!payload || !uuid.test(payload.j || '') || !uuid.test(payload.a || '') ||
      typeof payload.k !== 'string' || !/^user-submissions\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.[a-z0-9]{1,8}$/i.test(payload.k) ||
      payload.k !== `user-submissions/${payload.j}/${payload.a}.${payload.k.split('.').pop()}` ||
      !Number.isSafeInteger(payload.z) || payload.z <= 0 || payload.z > 5 * 1024 * 1024 * 1024) return null
  try {
    const valid = await crypto.subtle.verify('HMAC', await signingKey(secret), signature,
      encoder.encode(parts.slice(0, 3).join('.')))
    return valid ? { kind: 'ai-import', jobId: payload.j, assetId: payload.a, key: payload.k, size: payload.z } : null
  } catch { return null }
}

export async function uploadCredentialValid(token, env, now = Date.now()) {
  const secret = typeof env.ROM_UPLOAD_SIGNING_SECRET === 'string' ? env.ROM_UPLOAD_SIGNING_SECRET.trim() : ''
  if (secret.length < 32 || typeof token !== 'string') return false
  const parts = token.split('.')
  if (parts.length !== 4 || parts[0] !== '8bg1' || !/^\d{9,11}$/.test(parts[1])) return false
  const expMs = Number(parts[1]) * 1000
  if (!(expMs > now) || expMs - now > UPLOAD_CREDENTIAL_MAX_AHEAD_MS) return false
  const sig = base64UrlBytes(parts[3])
  if (!sig || sig.length !== 32) return false
  try {
    // subtle.verify 内部做定长比较，不会因签名前缀相同而提前返回
    return await crypto.subtle.verify('HMAC', await signingKey(secret), sig, encoder.encode(parts.slice(0, 3).join('.')))
  } catch { return false }
}
/** 管理操作的鉴权：ADMIN_TOKEN（服务端转换任务 / 手填口令）或有效的短期上传凭据 */
export async function authorizedAsync(request, env) {
  if (authorized(request, env)) return true
  const match = /^Bearer\s+(.+)$/i.exec(request.headers.get('Authorization') || '')
  return match ? uploadCredentialValid(match[1].trim(), env) : false
}
export function encodeCursor(data) {
  const bytes = encoder.encode(JSON.stringify(data))
  let raw = ''
  for (const b of bytes) raw += String.fromCharCode(b)
  return 'v2.' + btoa(raw).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}
export function decodeCursor(raw, scope, buckets) {
  const fresh = { scope, positions: Object.fromEntries(buckets.map(b => [b.name, ''])) }
  if (!raw) return fresh
  if (raw.length > 12000 || !/^v2\.[\w-]+$/.test(raw)) {
    throw new HttpError(400, '分页游标已失效，请从第一页重新读取', 'invalid_cursor')
  }
  try {
    let s = raw.slice(3).replaceAll('-', '+').replaceAll('_', '/')
    s += '='.repeat((4 - s.length % 4) % 4)
    const state = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(s), c => c.charCodeAt(0))))
    if (state.scope !== scope || !state.positions || typeof state.positions !== 'object' ||
      Object.keys(state.positions).length !== buckets.length) throw new Error('scope')
    for (const { name } of buckets) {
      const p = state.positions[name]
      if (p !== null && (typeof p !== 'string' || p.length > 4096)) throw new Error('position')
    }
    return state
  } catch { throw new HttpError(400, '分页游标无效或与 prefix/桶配置不匹配', 'invalid_cursor') }
}
export async function listAcross(buckets, options, rawCursor, scope) {
  const state = decodeCursor(rawCursor, scope, buckets)
  const pages = await Promise.all(buckets.map(async ({ name, bucket }) => {
    const cursor = state.positions[name]
    if (cursor === null) return []
    const page = await bucket.list({ ...options, ...(cursor ? { cursor } : {}) })
    if (page.truncated && (!page.cursor || page.cursor === cursor)) {
      throw new HttpError(503, '存储分页未前进，请重试', 'pagination_stalled')
    }
    state.positions[name] = page.truncated ? page.cursor : null
    return page.objects.map(object => ({ object, bucket: name }))
  }))
  const truncated = Object.values(state.positions).some(p => p !== null)
  return { entries: pages.flat(), truncated, cursor: truncated ? encodeCursor(state) : undefined }
}
/**
 * R2 异常会在响应里收敛成可重试的通用 503，但服务端仍需保留足够线索定位故障。
 * 日志不带请求 URL、对象 key、授权头或 uploadId，避免把后台上传凭据与文件名写进日志。
 */
function diagnosticValue(value, maxLength = 300) {
  if (value === undefined || value === null) return undefined
  return String(value)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\b(upload[-_ ]?id|authorization|token|secret|password)\b\s*[:=]?\s*[^\s,;]+/gi, '$1=[redacted]')
    .replace(/\b(?:object\s+)?key\b\s*[:=]?\s*[^\s,;]+/gi, 'key=[redacted]')
    .replace(/https?:\/\/\S+/gi, '[url]')
    .replace(/(?:roms|covers|_uploads|psp-staging|sockdrive-staging)\/[^\s,;]+/gi, '[object]')
    .replace(/\b[^\s,;]+\.(?:nes|sfc|smc|gb|gbc|gba|nds|n64|z64|iso|chd|zip|7z|rom)\b/gi, '[file]')
    .slice(0, maxLength)
}

function storageErrorDetails(error, depth = 0) {
  const details = {}
  const name = diagnosticValue(error?.name || (error === null ? 'null' : typeof error), 80)
  const code = diagnosticValue(error?.code, 100)
  const status = Number(error?.status ?? error?.statusCode ?? error?.httpStatus)
  const requestId = diagnosticValue(error?.requestId ?? error?.requestID, 120)
  const message = diagnosticValue(error instanceof Error ? error.message : error, 300)
  if (name) details.name = name
  if (code) details.code = code
  if (Number.isInteger(status) && status > 0) details.status = status
  if (requestId) details.requestId = requestId
  if (message) details.message = message
  if (depth < 1 && error?.cause) details.cause = storageErrorDetails(error.cause, depth + 1)
  return details
}

function logStorageFailure(error, operation) {
  // 结构化字段便于 Wrangler tail 按操作类型检索；只记录异常摘要，不序列化整个 Request/Error。
  console.warn('[r2-storage-failure]', JSON.stringify({ operation, error: storageErrorDetails(error) }))
}

/** Workers R2 有时只在异常消息里带 10024，而不会设置 NoSuchUpload code 属性。 */
export function isMissingMultipartUpload(error) {
  const code = String(error?.code ?? '').toLowerCase()
  const message = error instanceof Error ? error.message : String(error)
  return code === 'nosuchupload' || code === '10024' ||
    /\b(?:NoSuchUpload|10024)\b/i.test(message) ||
    /specified multipart upload does not exist/i.test(message)
}

/**
 * R2 10025：合并清单里有分片编号 / ETag 对不上（常见于断线重试后旧请求又落地，ETag 被换掉）。
 * 原样重试永远失败，必须和临时故障分开，让客户端重传可疑分片。
 */
export function isInvalidMultipartPart(error) {
  const code = String(error?.code ?? '').toLowerCase()
  const message = error instanceof Error ? error.message : String(error)
  return code === 'invalidpart' || code === '10025' || /\b(?:InvalidPart|10025)\b/i.test(message) ||
    /specified parts could not be found/i.test(message)
}

/** Unknown/transient R2 failures MUST NOT invalidate a client's resumable upload. */
export function storageFailure(error, cors, operation = 'storage') {
  if (error instanceof HttpError) return json({ error: error.message, code: error.code }, cors, error.status)
  logStorageFailure(error, operation)
  // 只有明确的 R2 10024 / NoSuchUpload 才作废续传；其它未知故障仍保留上传账本。
  if (isMissingMultipartUpload(error)) return json({ error: '分片会话不存在或已结束', code: 'upload_gone', fatal: true, retryable: false }, cors, 409)
  // fatal: false —— 会话仍在，其余分片有效；不能让客户端把整份上传作废。
  if (isInvalidMultipartPart(error)) return json({ error: '有分片在存储端已失效，需要重传这些分片', code: 'upload_parts_invalid', fatal: false, retryable: false }, cors, 409)
  return json({ error: `${operation} 暂时失败，请保留续传信息后重试`, code: 'storage_unavailable', fatal: false, retryable: true }, cors, 503, { 'Retry-After': '2' })
}
