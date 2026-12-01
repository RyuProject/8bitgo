/**
 * 8BG 正式 JAR 由服务端解包（2026-11-10）：
 * 以前浏览器要下载 → 解密 → 再 POST 回本站，大陆实测光上传就 23 秒。现在 /j2me/jar/X.8bg.jar
 * 由 j2me.js 从 R2 取 roms/java/X.jar.8bg、解密、校验，并在内存里给 CheerpJ 的几次 Range 复用。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { PassThrough } from 'node:stream'
import { finished } from 'node:stream/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { register } from 'node:module'

const root = fileURLToPath(new URL('../..', import.meta.url))
const directory = await mkdtemp(path.join(os.tmpdir(), '8bitgo-j2me-packed-'))
const SECRET = 'test-secret-for-j2me-packed-jar-0123456789abcdef'
process.env.J2ME_TMP_DIR = directory
process.env.ROM_PACK_SECRET = SECRET
process.env.J2ME_PROXY_CONCURRENCY = '1'
delete process.env.ROM_PACK_KEY_ID

register('data:text/javascript,' + encodeURIComponent(`
  export async function resolve(specifier, context, next) {
    if (specifier.endsWith('site-urls.js')) {
      return { url: 'data:text/javascript,' + encodeURIComponent("export const assetBaseUrl = () => 'https://assets.invalid'"), shortCircuit: true };
    }
    return next(specifier, context);
  }
`))

const fixture = await readFile(new URL('./fixtures/minimal.jar', import.meta.url))
const source = path.join(directory, 'minimal.jar')
const packedPath = path.join(directory, 'minimal.jar.8bg')
await writeFile(source, fixture)
execFileSync(process.execPath, [path.join(root, 'scripts/pack-rom.mjs'), source, packedPath], {
  cwd: directory,
  env: { ...process.env, ROM_PACK_SECRET: SECRET },
  stdio: 'ignore',
})
const packed = await readFile(packedPath)

let fetches = 0
let etag = '"v1"'
function integrityResponse(url) {
  const key = url.searchParams.get('key')
  return Response.json({ v: 1, alg: 'sha256', key, etag, size: packed.length,
    blockBytes: 2 * 1024 * 1024, blocks: [createHash('sha256').update(packed).digest('hex')] })
}
globalThis.fetch = async (url, init = {}) => {
  const target = new URL(String(url))
  if (target.pathname === '/integrity') return integrityResponse(target)
  fetches++
  assert.equal(String(url), 'https://assets.invalid/roms/java/minimal.jar.8bg', '只去 R2 的 roms/java/<名>.jar.8bg 取')
  assert.equal(init.headers?.['X-8BG-Verify-Full'], 'sha256-v1', '8BG JAR 必须要求 Worker 检查 ETag 清单')
  assert.equal(init.headers?.['accept-encoding'], 'identity', '避免 Node 解压后与压缩前 Content-Length 误判不完整')
  if (init.headers?.['if-none-match'] === etag) return new Response(null, { status: 304, headers: { etag } })
  return new Response(packed, { status: 200, headers: {
    etag, 'content-length': String(packed.length), 'x-8bitgo-integrity-required': 'sha256-v1',
  } })
}

const { j2meJarProxy, packedJarKeyName } = await import(pathToFileURL(path.join(root, 'server/src/j2me.js')).href)

async function request(name, { range, method = 'GET', ifNoneMatch, onResponse } = {}) {
  const res = new PassThrough()
  const chunks = []
  const headers = new Map()
  let statusCode = 200
  res.on('data', (chunk) => chunks.push(chunk))
  res.status = (code) => { statusCode = code; return res }
  res.setHeader = (key, value) => { headers.set(key.toLowerCase(), String(value)); return res }
  res.removeHeader = (key) => { headers.delete(key.toLowerCase()); return res }
  res.send = (body) => { if (body != null) res.write(body); res.end(); return res }
  const reqHeaders = {}
  if (range) reqHeaders.range = range
  if (ifNoneMatch) reqHeaders['if-none-match'] = ifNoneMatch
  onResponse?.(res)
  await j2meJarProxy({ params: { name }, headers: reqHeaders, method }, res)
  await finished(res)
  return { statusCode, headers, body: Buffer.concat(chunks) }
}

try {
  assert.equal(packedJarKeyName('silent-hill-2.zh-Hans.8bg.jar'), 'silent-hill-2.zh-Hans.jar.8bg')
  assert.equal(packedJarKeyName('plain.jar'), '', '明文 JAR 不走解包')

  const head = await request('minimal.8bg.jar', { method: 'HEAD' })
  assert.equal(head.statusCode, 200)
  assert.equal(head.headers.get('content-length'), String(fixture.length))
  assert.equal(head.headers.get('accept-ranges'), 'bytes')

  const whole = await request('minimal.8bg.jar')
  assert.ok(whole.body.equals(fixture), '解包后与原 JAR 逐字节一致')

  const part = await request('minimal.8bg.jar', { range: 'bytes=10-29' })
  assert.equal(part.statusCode, 206)
  assert.equal(part.headers.get('content-range'), `bytes 10-29/${fixture.length}`)
  assert.ok(part.body.equals(fixture.subarray(10, 30)))
  assert.equal(fetches, 1, 'CheerpJ 的多次 Range 复用同一份解包结果，不重复回源')

  const notModified = await request('minimal.8bg.jar', { ifNoneMatch: head.headers.get('etag') })
  assert.equal(notModified.statusCode, 304)

  // 过期后 Worker 只返回 304 和 ETag；必须安全复用此前整份 SHA-256 已通过的内存缓存。
  const realNow = Date.now
  Date.now = () => realNow() + 61_000
  try {
    const revalidated = await request('minimal.8bg.jar')
    assert.equal(revalidated.statusCode, 200)
    assert.ok(revalidated.body.equals(fixture), '304 分支复用的仍是已校验 JAR')
    assert.equal(fetches, 2, '缓存过期时发一次带 If-None-Match 的验证请求')
  } finally { Date.now = realNow }

  // 过期缓存仍要回源校验；拥挤时进有界队列，不借陈旧字节绕过闸，也不让单条 Range 瞬间 503。
  let releaseBlockedFetch
  let markBlockedFetchStarted
  const blockedFetchStarted = new Promise((resolve) => { markBlockedFetchStarted = resolve })
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).endsWith('/blocked.jar.8bg')) {
      markBlockedFetchStarted()
      return await new Promise((resolve) => { releaseBlockedFetch = resolve })
    }
    return originalFetch(url, init)
  }
  let blockedRequest
  let queuedRequests = []
  let queuedSettled = 0
  const enqueueStaleRange = () => request('minimal.8bg.jar', { range: 'bytes=0-9' }).then((result) => {
    queuedSettled++
    return result
  })
  Date.now = () => realNow()
  try {
    blockedRequest = request('blocked.8bg.jar')
    await blockedFetchStarted
    const freshCached = await request('minimal.8bg.jar', { range: 'bytes=0-9' })
    assert.equal(freshCached.statusCode, 206, '代理已满时，新鲜缓存仍可直接服务')
    Date.now = () => realNow() + 122_000
    for (let index = 0; index < 7; index++) {
      queuedRequests.push(enqueueStaleRange())
    }
    let canceledResponse
    const canceledRequest = request('minimal.8bg.jar', {
      range: 'bytes=0-9',
      onResponse: (res) => { canceledResponse = res },
    })
    await new Promise((resolve) => setImmediate(resolve))
    canceledResponse.emit('close')
    const canceled = await canceledRequest
    assert.equal(canceled.statusCode, 502, '模拟客户端断开后等待者立即退出队列')
    queuedRequests.push(enqueueStaleRange())
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(queuedSettled, 0, '过期缓存满载时等待回源名额，不使用陈旧字节')
    const overflow = await request('minimal.8bg.jar', { range: 'bytes=0-9' })
    assert.equal(overflow.statusCode, 503, '等待队列满后有界拒绝，避免无限堆积')
    releaseBlockedFetch?.(new Response(packed, { status: 200, headers: {
      etag, 'content-length': String(packed.length), 'x-8bitgo-integrity-required': 'sha256-v1',
      'x-8bg-verified-content-length': String(packed.length),
    } }))
    const queuedResults = await Promise.all(queuedRequests)
    assert.ok(queuedResults.every((result) => result.statusCode === 206), '释放回源名额后，排队中的 Range 全部完成')
    assert.equal(queuedSettled, 8, '等待队列被完整排空')
  } finally {
    releaseBlockedFetch?.(new Response(packed, { status: 200, headers: {
      etag, 'content-length': String(packed.length), 'x-8bitgo-integrity-required': 'sha256-v1',
      'x-8bg-verified-content-length': String(packed.length),
    } }))
    if (blockedRequest) {
      const blocked = await blockedRequest
      assert.equal(blocked.statusCode, 200, '释放并发槽后，正常的 8BG 请求仍可完成')
    }
    if (queuedRequests.length) await Promise.all(queuedRequests)
    Date.now = realNow
    globalThis.fetch = originalFetch
  }

  // 有些边缘层仍会压缩响应。Node fetch 可能把正文解压，但保留线上压缩长度；这不能误杀完整 JAR。
  etag = '"encoded-v1"'
  globalThis.fetch = async (url) => {
    const target = new URL(String(url))
    if (target.pathname === '/integrity') return integrityResponse(target)
    return new Response(packed, { status: 200, headers: {
    etag: '"encoded-v1"', 'content-length': String(packed.length + 17),
    'content-encoding': 'br', 'x-8bitgo-integrity-required': 'sha256-v1',
    'x-8bg-verified-content-length': String(packed.length),
    } })
  }
  const encoded = await request('encoded.8bg.jar')
  assert.equal(encoded.statusCode, 200, '透明解压后的字节不能与压缩长度比较')
  assert.ok(encoded.body.equals(fixture), '编码响应解压后仍交付完整 JAR')

  etag = '"no-length-v1"'
  globalThis.fetch = async (url) => {
    const target = new URL(String(url))
    if (target.pathname === '/integrity') return integrityResponse(target)
    return new Response(packed, { status: 200, headers: {
    etag: '"no-length-v1"', 'x-8bitgo-integrity-required': 'sha256-v1',
    } })
  }
  const noVerifiedLength = await request('no-verified-length.8bg.jar')
  assert.equal(noVerifiedLength.statusCode, 502, '缺少 Worker 已校验长度时必须失败关闭')
  // 包坏了：不能把垃圾交给 JVM
  etag = '"v2"'
  const broken = Buffer.from(packed)
  broken[broken.length - 5] ^= 0xff
  globalThis.fetch = async (url) => {
    const target = new URL(String(url))
    if (target.pathname === '/integrity') return integrityResponse(target)
    return new Response(broken, { status: 200, headers: {
      etag, 'content-length': String(broken.length), 'x-8bitgo-integrity-required': 'sha256-v1',
      'x-8bg-verified-content-length': String(broken.length),
    } })
  }
  const bad = await request('other.8bg.jar')
  assert.equal(bad.statusCode, 502, '解密 / 校验失败回 502')

  globalThis.fetch = async (url) => {
    const target = new URL(String(url))
    if (target.pathname === '/integrity') return integrityResponse(target)
    return new Response(packed, { status: 200, headers: {
      etag, 'content-length': String(packed.length),
    } })
  }
  const unverified = await request('unverified.8bg.jar')
  assert.equal(unverified.statusCode, 502, '缺少 Worker 全量校验结果时不解包、不交给模拟器')

  globalThis.fetch = async () => new Response('nope', { status: 404 })
  const missing = await request('missing.8bg.jar')
  assert.equal(missing.statusCode, 404)

  console.log('✔ J2ME 8BG 服务端解包：SHA-256 / HEAD / 整包 / Range / 304 / 有界并发队列 / 坏包 / 缺失')
} finally {
  await rm(directory, { recursive: true, force: true })
}
