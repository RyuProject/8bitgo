import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import worker from '../src/index.js'
import { environment, req, streamChunks } from './fixtures.mjs'

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const key = 'roms/nes/integrity-test.nes'
const bytes = new TextEncoder().encode('verified ROM bytes')
const blockBytes = 2 * 1024 * 1024
const payload = () => ({ v: 1, alg: 'sha256', key, size: bytes.length, blockBytes, blocks: [hash(bytes)] })
const endpoint = `/integrity?key=${encodeURIComponent(key)}`
const objectGetCount = (bucket, objectKey) => bucket.calls.filter(call => call.method === 'get' && call.args.key === objectKey).length

test('new ROM objects stay unavailable until an ETag-bound SHA-256 manifest is published', async () => {
  const env = environment()
  const object = env.ROMS.seed(key, bytes, { customMetadata: { '8bitgo-integrity-required': 'sha256-v1' } })
  const blocked = await worker.fetch(req(`/${key}?romv=${object.etag}`), env)
  assert.equal(blocked.status, 503)
  assert.equal((await blocked.json()).code, 'integrity_manifest_missing')

  const body = { key, size: bytes.length, etag: object.httpEtag, manifest: payload() }
  const published = await worker.fetch(req(endpoint, 'POST', body, {}, true), env)
  assert.equal(published.status, 200)
  assert.deepEqual(await published.json(), { ok: true, key, size: bytes.length, etag: object.httpEtag })

  const manifest = await worker.fetch(req(`${endpoint}&romv=${object.etag}`), env)
  assert.equal(manifest.status, 200)
  const record = await manifest.json()
  assert.equal(record.blocks[0], hash(bytes))
  assert.equal(record.etag, object.httpEtag)
  const unversionedManifest = await worker.fetch(req(endpoint), env)
  assert.equal(unversionedManifest.status, 200)
  assert.equal(unversionedManifest.headers.get('Cache-Control'), 'no-store', '可变 key 的摘要不能在对象覆盖后继续命中边缘缓存')

  const loaded = await worker.fetch(req(`/${key}?romv=${object.etag}`), env)
  assert.equal(loaded.status, 200)
  assert.equal(loaded.headers.get('X-8BitGo-Integrity-Required'), 'sha256-v1')
  assert.deepEqual(new Uint8Array(await loaded.arrayBuffer()), bytes)
})

test('versioned integrity manifests reuse the edge cache without rereading the R2 sidecar', async () => {
  const previous = globalThis.caches
  const entries = new Map()
  const waits = []
  globalThis.caches = { default: {
    async match(request) { return entries.get(String(request))?.clone() },
    async put(request, response) { entries.set(String(request), response.clone()); await response.arrayBuffer() },
  } }
  const context = { waitUntil(promise) { waits.push(promise) } }
  try {
    const env = environment()
    const object = env.ROMS.seed(key, bytes)
    const body = { key, size: bytes.length, etag: object.httpEtag, manifest: payload() }
    assert.equal((await worker.fetch(req(endpoint, 'POST', body, {}, true), env)).status, 200)
    const sidecarKey = `_integrity/${hash(new TextEncoder().encode(`${key}\n${object.httpEtag}`))}.json`
    const path = `${endpoint}&romv=${object.etag}`

    const first = await worker.fetch(req(path), env, context)
    assert.equal(first.headers.get('X-8BitGo-Edge-Cache'), 'MISS')
    assert.equal(first.headers.get('X-8BitGo-Integrity-Object-Version'), object.etag)
    const firstText = await first.text()
    await Promise.all(waits)
    assert.equal(objectGetCount(env.ROMS, sidecarKey), 1)

    const second = await worker.fetch(req(path), env, context)
    assert.equal(second.headers.get('X-8BitGo-Edge-Cache'), 'HIT')
    assert.equal(await second.text(), firstText)
    assert.equal(objectGetCount(env.ROMS, sidecarKey), 1, '不可变版本命中后不再从 R2 读取清单')
  } finally {
    if (previous === undefined) delete globalThis.caches
    else globalThis.caches = previous
  }
})

test('integrity publication requires admin auth, valid ROM keys, exact ETag and size', async () => {
  const env = environment()
  const object = env.ROMS.seed(key, bytes)
  const body = { key, size: bytes.length, etag: object.httpEtag, manifest: payload() }
  assert.equal((await worker.fetch(req(endpoint, 'POST', body), env)).status, 401)
  assert.equal((await worker.fetch(req(`/integrity?key=${encodeURIComponent('roms/covers/x.webp')}`, 'POST', body, {}, true), env)).status, 400)
  assert.equal((await worker.fetch(req(endpoint, 'POST', { ...body, etag: '"stale"' }, {}, true), env)).status, 412)
  assert.equal((await worker.fetch(req(endpoint, 'POST', { ...body, size: bytes.length + 1 }, {}, true), env)).status, 400)
  assert.equal(env.ROMS.objects.has('_integrity/'), false)
})

test('legacy ROM backfill transfers one ETag-bound R2 range per authorized request', async () => {
  const env = environment()
  const backfillKey = 'roms/psx/integrity-backfill-test.chd'
  const data = Uint8Array.from({ length: blockBytes + 13 }, (_, index) => (index * 29) & 0xff)
  const object = env.ROMS.seed(backfillKey, data)
  const body = (startIndex, etag = object.httpEtag) => ({
    action: 'read-block', key: backfillKey, size: data.byteLength, etag, startIndex,
  })
  const path = `/integrity?key=${encodeURIComponent(backfillKey)}`

  assert.equal((await worker.fetch(req(path, 'POST', body(0), {}, false), env)).status, 401)
  const first = await worker.fetch(req(path, 'POST', body(0), {}, true), env)
  assert.equal(first.status, 206)
  assert.equal(first.headers.get('ETag'), object.httpEtag)
  assert.equal(first.headers.get('Content-Range'), `bytes 0-${blockBytes - 1}/${data.byteLength}`)
  assert.equal(first.headers.get('Content-Length'), String(blockBytes))
  assert.deepEqual(new Uint8Array(await first.arrayBuffer()), data.subarray(0, blockBytes))

  const last = await worker.fetch(req(path, 'POST', body(1), {}, true), env)
  assert.equal(last.status, 206)
  assert.equal(last.headers.get('Content-Range'), `bytes ${blockBytes}-${data.byteLength - 1}/${data.byteLength}`)
  assert.deepEqual(new Uint8Array(await last.arrayBuffer()), data.subarray(blockBytes))
  assert.equal(env.ROMS.objects.has('_integrity/'), false, '哈希阶段只读 R2，不提前发布清单')

  assert.equal((await worker.fetch(req(path, 'POST', body(0, '"stale"'), {}, true), env)).status, 412)
  assert.equal((await worker.fetch(req(path, 'POST', body(2), {}, true), env)).status, 400)
})

test('required marker uploads are restricted to ROM keys and sidecars stay private', async () => {
  const env = environment()
  const bad = await worker.fetch(req('/games/not-a-rom.bin', 'PUT', bytes, { 'X-8BG-Integrity-Required': 'sha256-v1' }, true), env)
  assert.equal(bad.status, 400)
  const put = await worker.fetch(req(`/${key}`, 'PUT', bytes, { 'X-8BG-Integrity-Required': 'sha256-v1' }, true), env)
  assert.equal(put.status, 200)
  assert.equal((await worker.fetch(req('/_integrity/anything.json'), env)).status, 404)
})

test('single PUT publishes its ETag-bound manifest in the same Worker request', async () => {
  const env = environment()
  const atomicKey = 'roms/nes/integrity-atomic-put.nes'
  const manifest = { ...payload(), key: atomicKey }
  const header = Buffer.from(JSON.stringify(manifest)).toString('base64url')
  const put = await worker.fetch(req(`/${atomicKey}`, 'PUT', bytes, {
    'X-8BG-Integrity-Required': 'sha256-v1',
    'X-8BG-Integrity-Manifest': header,
  }, true), env)
  assert.equal(put.status, 200)
  assert.equal((await put.json()).integrityPublished, true)
  const object = await env.ROMS.head(atomicKey)
  const loaded = await worker.fetch(req(`/integrity?key=${encodeURIComponent(atomicKey)}&romv=${object.etag}`), env)
  assert.equal(loaded.status, 200)
  assert.equal((await loaded.json()).blocks[0], hash(bytes))
  const sidecar = `_integrity/${hash(new TextEncoder().encode(`${atomicKey}\n${object.httpEtag}`))}.json`
  assert.equal(env.ROMS.objects.has(sidecar), true)
  assert.equal((await worker.fetch(req(`/${sidecar}`), env)).status, 404, '内部 sidecar 不能通过公开对象路由读取')
})

test('strict single PUT accepts a valid manifest when a known-length body is streamed to R2', async () => {
  class FixedLengthShim extends TransformStream {
    constructor(expected) {
      let total = 0
      super({
        transform(chunk, controller) {
          total += chunk.byteLength
          if (total > expected) throw Error('too many bytes')
          controller.enqueue(chunk)
        },
        flush() { if (total !== expected) throw Error('too few bytes') },
      })
    }
  }
  const previous = globalThis.FixedLengthStream
  globalThis.FixedLengthStream = FixedLengthShim
  try {
    const env = environment()
    env.REQUIRE_ALL_ROM_INTEGRITY = 'true'
    const streamedKey = 'roms/nes/integrity-strict-streamed-put.nes'
    const manifest = { ...payload(), key: streamedKey }
    const header = Buffer.from(JSON.stringify(manifest)).toString('base64url')
    const put = await worker.fetch(req(`/${streamedKey}`, 'PUT', streamChunks([
      bytes.subarray(0, 7), bytes.subarray(7),
    ]), {
      'Content-Length': String(bytes.length),
      'X-8BG-Integrity-Required': 'sha256-v1',
      'X-8BG-Integrity-Manifest': header,
    }, true), env)

    assert.equal(put.status, 200, await put.clone().text())
    assert.equal((await put.json()).integrityPublished, true)
    assert.equal(env.ROMS.stats.streamWrites, 1, '已知长度的正文应保持流式写入')
    assert.deepEqual(env.ROMS.objects.get(streamedKey).data, bytes)
  } finally {
    if (previous === undefined) delete globalThis.FixedLengthStream
    else globalThis.FixedLengthStream = previous
  }
})

test('global strict mode rejects legacy single PUTs before publishing bytes and validates size before R2 write', async () => {
  const env = environment()
  env.REQUIRE_ALL_ROM_INTEGRITY = 'true'
  const strictKey = 'roms/nes/integrity-strict-single-put.nes'
  const path = `/${strictKey}`

  const legacy = await worker.fetch(req(path, 'PUT', bytes, {}, true), env)
  assert.equal(legacy.status, 428)
  assert.equal((await legacy.json()).code, 'integrity_manifest_required')
  assert.equal(await env.ROMS.head(strictKey), null, '旧客户端不能先把无清单 ROM 写进严格模式下的 R2')

  const missingManifest = await worker.fetch(req(path, 'PUT', bytes, {
    'X-8BG-Integrity-Required': 'sha256-v1',
  }, true), env)
  assert.equal(missingManifest.status, 428)
  assert.equal(await env.ROMS.head(strictKey), null)

  const wrongSize = { ...payload(), key: strictKey, size: bytes.length + 1 }
  const wrongSizeHeader = Buffer.from(JSON.stringify(wrongSize)).toString('base64url')
  const rejectedLength = await worker.fetch(req(path, 'PUT', bytes, {
    'X-8BG-Integrity-Required': 'sha256-v1',
    'X-8BG-Integrity-Manifest': wrongSizeHeader,
  }, true), env)
  assert.equal(rejectedLength.status, 400)
  assert.equal(await env.ROMS.head(strictKey), null, '长度检查必须发生在单发 R2 写入之前')

  const validManifest = { ...payload(), key: strictKey }
  const validHeader = Buffer.from(JSON.stringify(validManifest)).toString('base64url')
  const accepted = await worker.fetch(req(path, 'PUT', bytes, {
    'X-8BG-Integrity-Required': 'sha256-v1',
    'X-8BG-Integrity-Manifest': validHeader,
  }, true), env)
  assert.equal(accepted.status, 200)
  assert.equal((await accepted.json()).integrityPublished, true)
  const object = await env.ROMS.head(strictKey)
  const manifest = await worker.fetch(req(`/integrity?key=${encodeURIComponent(strictKey)}`), env)
  assert.equal(manifest.status, 200)
  assert.equal((await manifest.json()).etag, object.httpEtag)
})

test('multipart completion validates and publishes its manifest before acknowledging the commit', async () => {
  const env = environment()
  const atomicKey = 'roms/nes/integrity-atomic-multipart.nes'
  const requestId = 'atomic-multipart-upload-123'
  const create = await worker.fetch(req(`/${atomicKey}?uploads`, 'POST', {
    contentType: 'application/octet-stream', size: bytes.length, requestId, integrityRequired: true,
  }, {}, true), env)
  const session = await create.json()
  const part = await worker.fetch(req(`/${atomicKey}?uploadId=${session.uploadId}`, 'PUT', bytes, {
    'X-8BG-Part-Number': '1',
  }, true), env)
  const partInfo = await part.json()
  const complete = await worker.fetch(req(`/${atomicKey}?uploadId=${session.uploadId}`, 'POST', {
    parts: [{ partNumber: 1, etag: partInfo.etag }], marker: session.marker,
    requestId, requestSignature: session.requestSignature, size: bytes.length,
    integrityRequired: true, integrityManifest: { ...payload(), key: atomicKey },
  }, {}, true), env)
  assert.equal(complete.status, 200)
  assert.equal((await complete.json()).integrityPublished, true)
  assert.equal((await worker.fetch(req(`/${atomicKey}`), env)).status, 200)
})

test('global strict mode upgrades new multipart sessions and blocks legacy completion before R2 merge', async () => {
  const env = environment()
  const atomicKey = 'roms/psx/integrity-strict-multipart.chd'
  const requestId = 'strict-multipart-upload-123'
  env.REQUIRE_ALL_ROM_INTEGRITY = 'true'
  const create = await worker.fetch(req(`/${atomicKey}?uploads`, 'POST', {
    contentType: 'application/octet-stream', size: bytes.length, requestId,
  }, {}, true), env)
  assert.equal(create.status, 200)
  const session = await create.json()
  const marker = await env.ROMS.head(session.marker)
  assert.equal(marker.customMetadata.integrityRequired, 'true', '严格模式创建会话时应覆盖旧客户端缺省值')

  const part = await worker.fetch(req(`/${atomicKey}?uploadId=${session.uploadId}`, 'PUT', bytes, {
    'X-8BG-Part-Number': '1',
  }, true), env)
  const partInfo = await part.json()
  const missingManifest = await worker.fetch(req(`/${atomicKey}?uploadId=${session.uploadId}`, 'POST', {
    parts: [{ partNumber: 1, etag: partInfo.etag }], marker: session.marker,
    requestId, requestSignature: session.requestSignature, size: bytes.length,
  }, {}, true), env)
  assert.equal(missingManifest.status, 428)
  assert.equal((await missingManifest.json()).code, 'integrity_manifest_required')
  assert.equal(await env.ROMS.head(atomicKey), null, '缺清单时不能合并出玩家可见对象')
  assert.equal(await env.ROMS.head(session.marker), null, '不可补摘要的旧会话应中止并清除恢复标记')

  const retryId = 'strict-multipart-upload-456'
  const retryCreate = await worker.fetch(req(`/${atomicKey}?uploads`, 'POST', {
    contentType: 'application/octet-stream', size: bytes.length, requestId: retryId,
  }, {}, true), env)
  const retrySession = await retryCreate.json()
  const retryPart = await worker.fetch(req(`/${atomicKey}?uploadId=${retrySession.uploadId}`, 'PUT', bytes, {
    'X-8BG-Part-Number': '1',
  }, true), env)
  const retryPartInfo = await retryPart.json()
  const completed = await worker.fetch(req(`/${atomicKey}?uploadId=${retrySession.uploadId}`, 'POST', {
    parts: [{ partNumber: 1, etag: retryPartInfo.etag }], marker: retrySession.marker,
    requestId: retryId, requestSignature: retrySession.requestSignature, size: bytes.length,
    integrityManifest: { ...payload(), key: atomicKey },
  }, {}, true), env)
  assert.equal(completed.status, 200)
  assert.equal((await completed.json()).integrityPublished, true, '补上摘要后同一会话可以安全完成')

  const oldKey = 'roms/psx/integrity-strict-old-session.chd'
  env.REQUIRE_ALL_ROM_INTEGRITY = 'false'
  const oldCreate = await worker.fetch(req(`/${oldKey}?uploads`, 'POST', {
    contentType: 'application/octet-stream', size: bytes.length, requestId: 'older-multipart-upload-123',
  }, {}, true), env)
  const oldSession = await oldCreate.json()
  const oldPart = await worker.fetch(req(`/${oldKey}?uploadId=${oldSession.uploadId}`, 'PUT', bytes, {
    'X-8BG-Part-Number': '1',
  }, true), env)
  const oldPartInfo = await oldPart.json()
  env.REQUIRE_ALL_ROM_INTEGRITY = 'true'
  const oldStrictCompletion = await worker.fetch(req(`/${oldKey}?uploadId=${oldSession.uploadId}`, 'POST', {
    parts: [{ partNumber: 1, etag: oldPartInfo.etag }], marker: oldSession.marker,
    requestId: 'older-multipart-upload-123', requestSignature: oldSession.requestSignature, size: bytes.length,
  }, {}, true), env)
  assert.equal(oldStrictCompletion.status, 428, '上线前创建的会话也必须在 complete 时服从当前严格门禁')
  assert.equal(await env.ROMS.head(oldKey), null)
})

test('aligned and unaligned optical-disc Range responses are checked before reaching the core', async () => {
  const env = environment()
  const discKey = 'roms/psx/integrity-test.chd'
  const data = new TextEncoder().encode('disc block data')
  const blockHash = hash(data)
  const object = env.ROMS.seed(discKey, data, { customMetadata: { '8bitgo-integrity-required': 'sha256-v1' } })
  const manifest = { v: 1, alg: 'sha256', key: discKey, etag: object.httpEtag, size: data.length, blockBytes, blocks: [blockHash] }
  const sidecarKey = `_integrity/${hash(new TextEncoder().encode(`${discKey}\n${object.httpEtag}`))}.json`
  env.ROMS.seed(sidecarKey, JSON.stringify(manifest))

  for (const [start, end] of [[0, data.length - 1], [3, data.length - 4]]) {
    const response = await worker.fetch(req(`/${discKey}?romv=${object.etag}`, 'GET', undefined,
      { Range: `bytes=${start}-${end}` }), env)
    assert.equal(response.status, 206)
    assert.equal(response.headers.get('Content-Range'), `bytes ${start}-${end}/${data.length}`)
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), data.subarray(start, end + 1))
  }
})

test('integrity capability is advertised and legacy objects remain readable during backfill', async () => {
  const env = environment()
  const ping = await worker.fetch(req('/ping'), env)
  const features = (await ping.json()).features
  assert.equal(features.integrityManifest, true)
  assert.equal(features.requireAllRomIntegrity, false, '默认保留旧资源兼容，不能在未盘点时意外锁死游戏')
  const legacyKey = 'roms/nes/integrity-legacy-test.nes'
  const legacyObject = env.ROMS.seed(legacyKey, bytes)
  assert.equal((await worker.fetch(req(`/${legacyKey}`), env)).status, 200)
  const missing = await worker.fetch(req(`/integrity?key=${encodeURIComponent(legacyKey)}`), env)
  assert.equal(missing.status, 404)
  const missingBody = await missing.json()
  assert.equal(missingBody.etag, legacyObject.httpEtag, '回填元数据来自同一次 R2 head')
  assert.equal(missingBody.size, bytes.length, '回填长度来自同一次 R2 head')
})

test('global strict mode fails closed for unbackfilled ROMs and allows verified legacy objects', async () => {
  const env = environment()
  env.REQUIRE_ALL_ROM_INTEGRITY = 'true'
  const ping = await worker.fetch(req('/ping'), env)
  assert.equal((await ping.json()).features.requireAllRomIntegrity, true)
  const strictKey = 'roms/nes/integrity-strict-legacy.nes'
  const object = env.ROMS.seed(strictKey, bytes)
  const path = `/${strictKey}?romv=${object.etag}`

  const blocked = await worker.fetch(req(path), env)
  assert.equal(blocked.status, 503)
  assert.equal((await blocked.json()).code, 'integrity_manifest_missing')
  const manifestBlocked = await worker.fetch(req(`/integrity?key=${encodeURIComponent(strictKey)}`), env)
  assert.equal(manifestBlocked.status, 503)
  const missingMetadata = await manifestBlocked.json()
  assert.equal(missingMetadata.code, 'integrity_manifest_missing')
  assert.equal(missingMetadata.etag, object.httpEtag)
  assert.equal(missingMetadata.size, bytes.length)

  const published = await worker.fetch(req(`/integrity?key=${encodeURIComponent(strictKey)}`, 'POST', {
    key: strictKey, size: bytes.length, etag: object.httpEtag, manifest: { ...payload(), key: strictKey },
  }, {}, true), env)
  assert.equal(published.status, 200)
  const loaded = await worker.fetch(req(path), env)
  assert.equal(loaded.status, 200)
  assert.equal(loaded.headers.get('X-8BitGo-Integrity-Required'), 'sha256-v1')
  assert.deepEqual(new Uint8Array(await loaded.arrayBuffer()), bytes)

  const coversObject = env.ROMS.seed('roms/covers/test.webp', bytes)
  const covers = await worker.fetch(req(`/roms/covers/test.webp?romv=${coversObject.etag}`), env)
  assert.equal(covers.status, 200, '全局模式只强制 ROM / BIOS，不拦封面')
})
