/** HTTP representation / Range handling. Plain GET remains one R2 get(). */
import { HttpError, json } from './common.js'

export function thumbBaseKey(key) {
  const match = /^(.*\/)?([^/]+)-96\.(png|jpe?g|webp|avif)$/i.exec(key || '')
  return match ? `${match[1] || ''}${match[2]}.${match[3]}` : null
}
function etags(value) { return value?.match(/(?:W\/)?"[^"\r\n]*"|\*/g) || [] }
function matches(value, tag, weak) {
  return etags(value).some(v => v === '*' || (weak ? v.replace(/^W\//, '') === tag.replace(/^W\//, '') : !v.startsWith('W/') && v === tag))
}
function etagVersion(tag) {
  return String(tag || '').replace(/^W\//, '').replaceAll('"', '').trim()
}
function secondTime(date) {
  const n = date instanceof Date ? date.getTime() : Date.parse(date)
  return Number.isFinite(n) ? Math.floor(n / 1000) * 1000 : NaN
}
export function conditionStatus(headers, object) {
  const tag = object.httpEtag
  const time = secondTime(object.uploaded)
  const match = headers.get('If-Match')
  const none = headers.get('If-None-Match')
  if (match !== null && !matches(match, tag, false)) return 412
  const unmodified = secondTime(headers.get('If-Unmodified-Since'))
  if (match === null && Number.isFinite(unmodified) && time > unmodified) return 412
  if (none !== null && matches(none, tag, true)) return 304
  const modified = secondTime(headers.get('If-Modified-Since'))
  if (none === null && Number.isFinite(modified) && time <= modified) return 304
  return 200
}
export function ifRangeMatches(value, object) {
  if (!value) return true
  if (value.startsWith('W/')) return false
  if (value.startsWith('"')) return value === object.httpEtag
  // Arbitrary R2 writes may occur twice within a second. We cannot establish that
  // Last-Modified is a strong validator (RFC 9110 13.1.5), so date-only If-Range
  // conservatively gets the complete object. Clients receive a strong ETag.
  return false
}
/** Invalid syntax / multiple ranges are ignored (200); unsatisfiable single ranges get 416. */
export function parseRange(value, size) {
  if (!value || !value.startsWith('bytes=')) return null
  const m = /^bytes=(\d*)-(\d*)$/.exec(value.trim())
  if (!m || (!m[1] && !m[2])) return null
  const a = m[1] ? Number(m[1]) : null
  const b = m[2] ? Number(m[2]) : null
  if ((a !== null && !Number.isSafeInteger(a)) || (b !== null && !Number.isSafeInteger(b))) return { unsatisfiable: true }
  if (size === 0) return { unsatisfiable: true }
  if (a === null) {
    if (b === 0) return { unsatisfiable: true }
    const length = Math.min(b, size)
    return { offset: size - length, length }
  }
  if (a >= size || (b !== null && b < a)) return { unsatisfiable: true }
  const end = b === null ? size - 1 : Math.min(b, size - 1)
  return { offset: a, length: end - a + 1 }
}
function isWebGameKey(key) {
  // PvZ、CS、宝可梦暮光与 Terraria 的网页游戏运行时从公开资源域读取网页游戏桶。
  return key.startsWith('web/cs15/') || key.startsWith('web/cs16/') ||
    key.startsWith('web/pokemon-twilight/') || key.startsWith('web/terraria/') ||
    key.startsWith('PvZ/properties/')
}
function readBuckets(env, key) {
  // CS 的大包已经迁到独立桶。迁移期仍回退旧 ROM 桶，避免漏传一个对象就让线上整局黑屏；
  // 新桶绑定缺失时也保留旧部署行为，便于 Worker 与数据分两步发布。
  if (isWebGameKey(key) && env.WEBGAMES && env.WEBGAMES !== env.ROMS) return [env.WEBGAMES, env.ROMS]
  return key.startsWith('covers/') && env.COVERS && env.COVERS !== env.ROMS
    ? [env.COVERS, env.ROMS] : [env.ROMS]
}
function exactByteRange(value) {
  const match = /^bytes=(\d+)-(\d+)$/.exec(String(value || '').trim())
  if (!match) return null
  const offset = Number(match[1])
  const end = Number(match[2])
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(end) || end < offset) return null
  const length = end - offset + 1
  return Number.isSafeInteger(length) ? { offset, length } : null
}
function alignedByteRange(range, size, blockBytes) {
  if (!range || !Number.isSafeInteger(blockBytes) || blockBytes <= 0) return range
  const offset = Math.floor(range.offset / blockBytes) * blockBytes
  const alignedEnd = Math.ceil((range.offset + range.length) / blockBytes) * blockBytes - 1
  const end = Number.isSafeInteger(size) ? Math.min(size - 1, alignedEnd) : alignedEnd
  return { offset, length: end - offset + 1 }
}
async function locatePinnedRange(env, key, etag, range, thumbFallback = true) {
  const buckets = readBuckets(env, key)
  const base = thumbFallback ? thumbBaseKey(key) : null
  for (const servedKey of base ? [key, base] : [key]) {
    for (const bucket of buckets) {
      const object = await bucket.get(servedKey, { onlyIf: { etagMatches: etag }, range })
      if (object) return { object, servedKey }
    }
  }
  return null
}
async function locate(env, key, method, thumbFallback = true) {
  const buckets = readBuckets(env, key)
  const base = thumbFallback ? thumbBaseKey(key) : null
  for (const servedKey of base ? [key, base] : [key]) {
    for (const bucket of buckets) {
      const object = await bucket[method](servedKey)
      if (object) return { object, servedKey, bucket }
    }
  }
  return null
}
function objectHeaders(object, servedKey, cors, policy, guessType, disposition = true) {
  const headers = new Headers(cors)
  object.writeHttpMetadata(headers)
  headers.set('ETag', object.httpEtag)
  headers.set('Last-Modified', new Date(object.uploaded).toUTCString())
  headers.set('Accept-Ranges', 'bytes')
  if (object.customMetadata?.['8bitgo-integrity-required'] === 'sha256-v1') {
    headers.set('X-8BitGo-Integrity-Required', 'sha256-v1')
  }
  // policy 为空时保留对象自己的 Cache-Control（html5 主机名复刻 R2 自定义域就靠这个）。
  if (policy) headers.set('Cache-Control', policy)
  headers.set('X-Content-Type-Options', 'nosniff')
  // 这些对象本来就是公开读取且 CORS=*；显式允许跨源嵌入后，启用 COEP 的 PSP 详情页
  // 仍能显示 image.8bitgo.com 的封面/视频，而不会被 require-corp 当场拦掉。
  headers.set('Cross-Origin-Resource-Policy', 'cross-origin')
  if (!headers.has('Content-Type')) headers.set('Content-Type', guessType(servedKey))
  // disposition=false 时只保留对象自己的 contentDisposition 元数据（R2 自定义域的行为）。
  if (disposition) {
    const filename = encodeURIComponent(servedKey.split('/').pop() || 'rom')
    headers.set('Content-Disposition', `inline; filename="${filename}"; filename*=UTF-8''${filename}`)
  }
  return headers
}

/**
 * R2 里的 Sockdrive 文件已经由官方 sockify 预压缩，`Content-Encoding` 描述的是现有字节。
 * Workers 的 Response 默认会把 body 当明文再编码一次；不显式写 manual，Brotli 文件会在
 * 出口被压第二层，浏览器只解一层后仍拿到压缩字节，磁盘读取和 JSON 元数据都会损坏。
 */
export function r2BodyResponseInit(headers, status = 200, statusText) {
  return {
    status,
    ...(statusText ? { statusText } : {}),
    headers,
    encodeBody: 'manual',
  }
}

async function cancelBody(object) {
  if (object?.body && !object.body.locked) {
    try { await object.body.cancel() } catch { /* response already closed */ }
  }
}
/**
 * options.thumbFallback：缺 `foo-96.png` 时回退 `foo.png`（封面缩略图用）；html5 主机名要关掉，
 *   R2 自定义域没有这个行为，缺文件就该 404。
 * options.disposition：补 `Content-Disposition: inline; filename=…`；html5 关掉，原样用对象元数据。
 */
export async function serveObject(request, env, key, cors, policy, guessType, expectedVersion = '', options = {}) {
  const thumbFallback = options.thumbFallback !== false
  const disposition = options.disposition !== false
  const headersFor = (object, servedKey, integrityVerified = false) => {
    const headers = objectHeaders(object, servedKey, cors, policy, guessType, disposition)
    if (integrityVerified) headers.set('X-8BitGo-Integrity-Required', 'sha256-v1')
    return headers
  }
  const h = request.headers
  const conditional = ['If-Match', 'If-None-Match', 'If-Modified-Since', 'If-Unmodified-Since'].some(n => h.has(n))
  const needsMetadata = request.method === 'HEAD' || conditional || h.has('Range')
  const checkIntegrity = async (object) => {
    if (typeof options.integrityGate !== 'function') return { response: null, verified: false }
    const result = await options.integrityGate(object)
    return result instanceof Response
      ? { response: result, verified: false }
      : { response: null, verified: result === true }
  }
  if (!needsMetadata) {
    const found = await locate(env, key, 'get', thumbFallback)
    if (!found) return json({ error: 'not found' }, cors, 404)
    const integrity = await checkIntegrity(found.object)
    const headers = headersFor(found.object, found.servedKey, integrity.verified)
    // romv 已把 URL 钉在某一代 ETag 上：对象被替换后整份 GET 同样回 412，不能把新字节
    // 交给旧版本地址（否则浏览器与边缘都会把新内容长期缓存在旧 URL 下）。
    if (expectedVersion && etagVersion(found.object.httpEtag) !== expectedVersion) {
      await cancelBody(found.object)
      return new Response(null, { status: 412, headers })
    }
    if (integrity.response) { await cancelBody(found.object); return integrity.response }
    headers.set('Content-Length', String(found.object.size))
    return new Response(found.object.body, r2BodyResponseInit(headers))
  }

  const pinnedRange = expectedVersion && request.method === 'GET' && !h.has('If-Range') &&
    !h.has('If-None-Match') && !h.has('If-Modified-Since') && !h.has('If-Unmodified-Since')
    ? exactByteRange(h.get('Range')) : null
  if (pinnedRange) {
    // PPSSPP 的播放地址已经把强 ETag 固定进 romv。旧实现仍先 HEAD、再带 onlyIf GET，
    // 每个 2 MiB 分片都串行等待两次 R2 往返；冷对象偶尔因此超过核心的 30 秒上限，
    // 浏览器只能报没有状态码的 HTTP 0。直接把 romv 交给 R2 的原子条件 GET，一次调用
    // 同时完成版本校验和 Range 读取；对象刚好被替换时仍只会得到 412，绝不混读两代光盘。
    const expectedHttpEtag = `"${expectedVersion}"`
    if (h.has('If-Match') && !matches(h.get('If-Match'), expectedHttpEtag, false)) {
      return new Response(null, { status: 412, headers: new Headers(cors) })
    }
    if (options.rangeBlockBytes && pinnedRange.length > 8 * 1024 * 1024) {
      throw new HttpError(413, 'J2ME 校验分块请求超过 8 MiB 上限', 'integrity_range_too_large')
    }
    const readRange = alignedByteRange(pinnedRange, null, options.rangeBlockBytes)
    const found = await locatePinnedRange(env, key, expectedVersion, readRange, thumbFallback)
    if (!found) return json({ error: 'not found' }, cors, 404)
    const { object, servedKey } = found
    const integrity = await checkIntegrity(object)
    const headers = headersFor(object, servedKey, integrity.verified)
    if (integrity.response) { await cancelBody(object); return integrity.response }
    if (!object.body || etagVersion(object.httpEtag) !== expectedVersion) {
      await cancelBody(object)
      return new Response(null, { status: 412, headers })
    }
    if (pinnedRange.offset >= object.size) {
      await cancelBody(object)
      headers.set('Content-Range', `bytes */${object.size}`)
      return new Response(null, { status: 416, headers })
    }
    const offset = Number(object.range?.offset ?? readRange.offset)
    // 请求末片时 R2 返回的 range 元数据可能仍是请求长度；响应范围必须以对象实际末尾为界，
    // 否则浏览器会把正确的短片判成 Content-Length 不符，断点续传永远重试最后一片。
    const length = Math.min(Number(object.range?.length ?? readRange.length), object.size - offset)
    headers.set('Content-Range', `bytes ${offset}-${offset + length - 1}/${object.size}`)
    headers.set('Content-Length', String(length))
    return new Response(object.body, r2BodyResponseInit(headers, 206))
  }

  // Pin head->get to the ETag. If a concurrent overwrite happens, retry metadata,
  // never combine the previous object's size/validator with new object bytes.
  for (let attempt = 0; attempt < 3; attempt++) {
    const found = await locate(env, key, 'head', thumbFallback)
    if (!found) return json({ error: h.has('If-Match') ? 'precondition failed' : 'not found' }, cors, h.has('If-Match') ? 412 : 404)
    const { object: metadata, bucket, servedKey } = found
    const integrity = await checkIntegrity(metadata)
    if (integrity.response) return integrity.response
    const headers = headersFor(metadata, servedKey, integrity.verified)
    // Range v1 的旧 PPSSPP 核心还不会发 If-Match，但播放 URL 已带对象 ETag。
    // Worker 在这里补上代次校验，宁可 412 明确中止，也不能在同一局里混读新旧光盘扇区。
    if (expectedVersion && etagVersion(metadata.httpEtag) !== expectedVersion) {
      return new Response(null, { status: 412, headers })
    }
    const status = conditionStatus(h, metadata)
    if (status !== 200) return new Response(null, { status, headers })
    if (request.method === 'HEAD') {
      // RFC 9110: Range is a GET-only modifier, not a HEAD modifier.
      headers.set('Content-Length', String(metadata.size))
      return new Response(null, { headers })
    }
    let range = ifRangeMatches(h.get('If-Range'), metadata) ? parseRange(h.get('Range'), metadata.size) : null
    if (range?.unsatisfiable) {
      headers.set('Content-Range', `bytes */${metadata.size}`)
      return new Response(null, { status: 416, headers })
    }
    if (range && options.rangeBlockBytes && range.length > 8 * 1024 * 1024) {
      throw new HttpError(413, 'J2ME 校验分块请求超过 8 MiB 上限', 'integrity_range_too_large')
    }
    if (range && Number.isSafeInteger(options.rangeBlockBytes) && options.rangeBlockBytes > 0) {
      range = alignedByteRange(range, metadata.size, options.rangeBlockBytes)
    }
    const object = await bucket.get(servedKey, {
      onlyIf: { etagMatches: metadata.etag }, ...(range ? { range } : {}),
    })
    if (!object || !object.body || object.httpEtag !== metadata.httpEtag) {
      await cancelBody(object)
      continue
    }
    const finalHeaders = headersFor(object, servedKey, integrity.verified)
    if (range) {
      finalHeaders.set('Content-Range', `bytes ${range.offset}-${range.offset + range.length - 1}/${object.size}`)
      finalHeaders.set('Content-Length', String(range.length))
    } else finalHeaders.set('Content-Length', String(object.size))
    return new Response(object.body, r2BodyResponseInit(finalHeaders, range ? 206 : 200))
  }
  throw new HttpError(503, '文件正在被并发更新，请重试', 'object_changed')
}
