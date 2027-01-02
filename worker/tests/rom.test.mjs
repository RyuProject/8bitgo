import test from 'node:test'
import assert from 'node:assert/strict'
import worker, { cachePolicy, edgeCacheEligible } from '../src/index.js'
import { r2BodyResponseInit } from '../src/http.js'
import { Bucket, environment, req, count, streamChunks } from './fixtures.mjs'

const objectGetCount = (env, key) => env.ROMS.calls.filter(call => call.method === 'get' && call.args.key === key).length

for (const method of ['PUT','POST','DELETE']) test(`${method}: unauthorized writes are rejected`, async () => {
  const e = environment(); const r = await worker.fetch(req('/game.zip', method), e); assert.equal(r.status,401); assert.equal(e.ROMS.calls.length,0)
})
test('machine-only JSON is noindex while public objects remain eligible for image search', async () => {
  const root = await worker.fetch(req('/'), environment())
  assert.equal(root.status, 200)
  assert.equal(root.headers.get('X-Robots-Tag'), 'noindex, nofollow')

  const e = environment(); e.ROMS.seed('covers/game.webp', 'image')
  const image = await worker.fetch(req('/covers/game.webp'), e)
  assert.equal(image.status, 200)
  assert.equal(image.headers.get('X-Robots-Tag'), null)
})
test('invalid URL percent encoding returns CORS JSON 400, not uncaught URIError', async () => {
  const r = await worker.fetch(req('/%E0%A4%A'), environment()); assert.equal(r.status,400); assert.equal(r.headers.get('Access-Control-Allow-Origin'),'*')
})
test('unknown R2 failures return sanitized 503 with CORS and no-store', async () => {
  const e=environment(); e.ROMS.fail.get=Error('internal secret backend URL'); const r=await worker.fetch(req('/a'),e)
  assert.equal(r.status,503); assert.equal((await r.text()).includes('secret'),false); assert.equal(r.headers.get('Cache-Control'),'no-store')
})
test('key length uses UTF-8 byte length, not JS characters', async () => {
  const e=environment(); const r=await worker.fetch(req('/'+encodeURIComponent('中'.repeat(342)), 'PUT','x',{},true),e)
  assert.equal(r.status,404); assert.equal(count(e.ROMS,'put'),0)
})
test('internal upload markers cannot be read as objects', async () => {
  const e=environment(); e.ROMS.seed('_uploads/a.marker'); assert.equal((await worker.fetch(req('/_uploads/a.marker'),e)).status,404)
})
test('plain GET streams in one R2 call and uses the short unversioned policy', async () => {
  const e=environment(); e.ROMS.seed('a.zip','abcdef'); const r=await worker.fetch(req('/a.zip'),e)
  assert.equal(await r.text(),'abcdef'); assert.equal(count(e.ROMS,'get'),1); assert.equal(count(e.ROMS,'head'),0)
  assert.equal(r.headers.get('Content-Length'),'6'); assert.equal(r.headers.get('Cache-Control'),'public, max-age=300, s-maxage=600, must-revalidate'); assert.equal(r.headers.get('Cross-Origin-Resource-Policy'),'cross-origin')
})
test('precompressed R2 bodies are marked manual so Workers never encode them twice', () => {
  const headers = new Headers({ 'Content-Encoding': 'br' })
  const init = r2BodyResponseInit(headers, 206)
  assert.equal(init.encodeBody, 'manual')
  assert.equal(init.status, 206)
  assert.equal(init.headers, headers)
})
test('CORS exposes Content-Encoding so browsers do not compare compressed length with decoded limits', async () => {
  const e = environment()
  e.ROMS.seed('sockdrives/game-v1/50.raw', 'compressed', {
    httpMetadata: { contentEncoding: 'br' },
  })
  const r = await worker.fetch(req('/sockdrives/game-v1/50.raw'), e)
  const exposed = r.headers.get('Access-Control-Expose-Headers') || ''
  assert.match(exposed, /(?:^|,\s*)Content-Encoding(?:,|$)/i)
  assert.match(exposed, /(?:^|,\s*)EO-Cache-Status(?:,|$)/i)
})
test('public objects send Timing-Allow-Origin so diagnostics can see transfer sizes', async () => {
  const e = environment()
  e.ROMS.seed('roms/nds/game.nds.8bg', 'x')
  const r = await worker.fetch(req('/roms/nds/game.nds.8bg'), e)
  assert.equal(r.headers.get('Timing-Allow-Origin'), '*')
  assert.match(r.headers.get('Server-Timing') || '', /^worker;dur=\d+(?:\.\d+)?$/)
  assert.match(r.headers.get('Access-Control-Expose-Headers') || '', /(?:^|,\s*)Server-Timing(?:,|$)/i)
})
test('Sockdrive source copy stays inside R2, locks the source ETag, and is idempotent', async () => {
  const e = environment()
  const sourceBytes = new Uint8Array(32 * 1024).fill(0x5a)
  const source = e.ROMS.seed('roms/dos/game.zip', sourceBytes)
  const destination = 'sockdrive-staging/12345678-1234-1234-1234-123456789abc.zip'
  const body = { sourceKey: source.key, sourceSize: source.size, sourceEtag: source.httpEtag }
  const first = await worker.fetch(req(`/${destination}`, 'POST', body, {}, true), e)
  assert.equal(first.status, 200)
  assert.deepEqual(await first.json(), {
    ok: true, key: destination, size: source.size,
    etag: e.ROMS.objects.get(destination).httpEtag, reused: false,
  })
  assert.equal(count(e.ROMS, 'get'), 1)
  assert.equal(count(e.ROMS, 'put'), 1)
  assert.deepEqual(e.ROMS.objects.get(destination).data, sourceBytes)

  const retry = await worker.fetch(req(`/${destination}`, 'POST', body, {}, true), e)
  assert.equal(retry.status, 200)
  assert.equal((await retry.json()).reused, true)
  assert.equal(count(e.ROMS, 'get'), 1)
  assert.equal(count(e.ROMS, 'put'), 1)
  assert.equal((await worker.fetch(req(`/${destination}`), e)).status, 401)
})
test('Sockdrive source copy rejects stale ETags and non-ROM source keys', async () => {
  const e = environment()
  const source = e.ROMS.seed('roms/dos/game.zip', new Uint8Array(32 * 1024).fill(0x5a))
  const destination = 'sockdrive-staging/12345678-1234-1234-1234-123456789abc.zip'
  const stale = await worker.fetch(req(`/${destination}`, 'POST', {
    sourceKey: source.key, sourceSize: source.size, sourceEtag: '"stale"',
  }, {}, true), e)
  assert.equal(stale.status, 412)
  assert.equal(count(e.ROMS, 'put'), 0)

  const privateSource = await worker.fetch(req(`/${destination}`, 'POST', {
    sourceKey: 'sockdrive-staging/another-source.zip', sourceSize: source.size, sourceEtag: source.httpEtag,
  }, {}, true), e)
  assert.equal(privateSource.status, 400)
  assert.equal(count(e.ROMS, 'put'), 0)
})
test('Sockdrive source copy uses the known-length streaming path available in Workerd', async () => {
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
    const e = environment()
    const sourceBytes = new Uint8Array(32 * 1024).fill(0x31)
    const source = e.ROMS.seed('roms/dos/stream.zip', sourceBytes)
    const destination = 'sockdrive-staging/abcdefab-cdef-abcd-efab-cdefabcdefab.zip'
    const response = await worker.fetch(req(`/${destination}`, 'POST', {
      sourceKey: source.key, sourceSize: source.size, sourceEtag: source.httpEtag,
    }, {}, true), e)
    assert.equal(response.status, 200)
    assert.equal(e.ROMS.stats.streamWrites, 1)
    assert.deepEqual(e.ROMS.objects.get(destination).data, sourceBytes)
  } finally {
    if (previous === undefined) delete globalThis.FixedLengthStream
    else globalThis.FixedLengthStream = previous
  }
})
test('CS1.5 and CS1.6 assets prefer WEBGAMES and fall back to the legacy ROMS bucket', async () => {
  const e=environment(); e.WEBGAMES=new Bucket('webgames')
  e.ROMS.seed('web/cs15/packs/index.json','legacy-cs15')
  e.WEBGAMES.seed('web/cs15/packs/index.json','webgames-cs15')
  e.WEBGAMES.seed('web/cs16/zstd-v1/catalog.json','webgames-cs16')
  e.ROMS.seed('web/cs16/zstd-v1/fallback.json','legacy-cs16')

  assert.equal(await (await worker.fetch(req('/web/cs15/packs/index.json'),e)).text(),'webgames-cs15')
  assert.equal(await (await worker.fetch(req('/web/cs16/zstd-v1/catalog.json'),e)).text(),'webgames-cs16')
  assert.equal(await (await worker.fetch(req('/web/cs16/zstd-v1/fallback.json'),e)).text(),'legacy-cs16')
  assert.equal(count(e.WEBGAMES,'get'),3)
  assert.equal(count(e.ROMS,'get'),1)
})
test('Terraria framework assets prefer WEBGAMES and fall back to the legacy ROMS bucket', async () => {
  const e=environment(); e.WEBGAMES=new Bucket('webgames')
  e.ROMS.seed('web/terraria/_framework/dotnet.js','legacy-dotnet')
  e.WEBGAMES.seed('web/terraria/_framework/dotnet.js','webgames-dotnet')
  e.WEBGAMES.seed('web/terraria/_framework/dotnet.native.example.wasm.br','webgames-brotli')

  assert.equal(await (await worker.fetch(req('/web/terraria/_framework/dotnet.js'),e)).text(),'webgames-dotnet')
  assert.equal(await (await worker.fetch(req('/web/terraria/_framework/dotnet.native.example.wasm.br'),e)).text(),'webgames-brotli')
  assert.equal(count(e.WEBGAMES,'get'),2)
  assert.equal(count(e.ROMS,'get'),0)
})
test('Pokemon Twilight chunks use WEBGAMES through the preferred download host with CORS and Range', async () => {
  const e=environment(); e.WEBGAMES=new Bucket('webgames')
  const key='web/pokemon-twilight/83abd7ee35b4cbfa5af29356ca2a29eb942c803a9f80a2a1070ddd82013e2424/gzip-16m/part-00.bin.gz'
  e.ROMS.seed(key,'wrong-bucket')
  e.WEBGAMES.seed(key,'abcdef')
  const objectUrl=new URL(`https://download.8bitgo.com/${key}`)
  assert.equal(cachePolicy(e,objectUrl),'public, max-age=31536000, s-maxage=31536000, immutable')
  assert.equal(edgeCacheEligible(req(`/${key}`,'GET',undefined,{Origin:'https://8bitgo-pokemon-twilight.pages.dev'}),objectUrl,{'Access-Control-Allow-Origin':'*'}),true)
  const rawKey='web/pokemon-twilight/83abd7ee35b4cbfa5af29356ca2a29eb942c803a9f80a2a1070ddd82013e2424/chunks/part-00.bin'
  const rawUrl=new URL(`https://download.8bitgo.com/${rawKey}`)
  assert.equal(cachePolicy(e,rawUrl),'public, max-age=31536000, s-maxage=31536000, immutable')
  assert.equal(edgeCacheEligible(req(`/${rawKey}`,'GET',undefined,{Origin:'https://8bitgo-pokemon-twilight.pages.dev'}),rawUrl,{'Access-Control-Allow-Origin':'*'}),true)

  const response=await worker.fetch(req(`/${key}`,'GET',undefined,{
    Origin:'https://8bitgo-pokemon-twilight.pages.dev',
    Range:'bytes=1-3',
  }),e)
  assert.equal(response.status,206)
  assert.equal(await response.text(),'bcd')
  assert.equal(response.headers.get('Content-Range'),'bytes 1-3/6')
  assert.equal(response.headers.get('Access-Control-Allow-Origin'),'*')
  assert.equal(response.headers.get('Cache-Control'),'public, max-age=31536000, s-maxage=31536000, immutable')
  assert.equal(count(e.WEBGAMES,'get'),1)
  assert.equal(count(e.ROMS,'get'),0)
})
test('a Worker deployment without WEBGAMES keeps serving legacy CS assets', async () => {
  const e=environment(); e.ROMS.seed('web/cs16/zstd-v1/catalog.json','legacy')
  assert.equal(await (await worker.fetch(req('/web/cs16/zstd-v1/catalog.json'),e)).text(),'legacy')
  assert.equal(count(e.ROMS,'get'),1)
})
/*
  缓存分两档的判据是 **URL 有没有版本戳**，不是 key —— 见 src/index.js 顶部那段。
    ROM：播放地址由 probeRomUrl 拼上 ?romv=<etag>，内容换了 URL 就换 → 敢给长 TTL
    封面/视频/logo：没有版本戳，后台替换时又故意复用同一个 key → 只能短缓存，
      否则「换了封面，玩家半个月看到的还是旧图」
*/
test('versioned URL gets the long-lived policy, unversioned does not', async () => {
  const e=environment(); const o=e.ROMS.seed('a.zip','abcdef')
  const versioned=await worker.fetch(req(`/a.zip?romv=${o.etag}`),e)
  assert.equal(versioned.headers.get('Cache-Control'),'public, max-age=86400, s-maxage=2592000, stale-while-revalidate=86400')
  const covers=environment(); covers.ROMS.seed('covers/g.webp','x')
  const plain=await worker.fetch(req('/covers/g.webp'),covers)
  assert.equal(plain.headers.get('Cache-Control'),'public, max-age=300, s-maxage=600, must-revalidate')
})
test('versioned public GET is stored in edge cache without blocking the response path', async () => {
  const previous = globalThis.caches
  let stored
  let matches = 0
  let puts = 0
  const waits = []
  globalThis.caches = { default: {
    async match() { matches += 1; return stored?.clone() },
    async put(_request, response) { puts += 1; stored = response.clone(); await response.arrayBuffer() },
  } }
  const context = { waitUntil(promise) { waits.push(promise) } }
  try {
    const e = environment(); const o = e.ROMS.seed('a.zip', 'abcdef')
    const first = await worker.fetch(req(`/a.zip?romv=${o.etag}`), e, context)
    assert.equal(first.headers.get('X-8BitGo-Edge-Cache'), 'MISS')
    assert.match(first.headers.get('Server-Timing') || '', /worker;dur=\d+(?:\.\d+)?/)
    assert.match(first.headers.get('Server-Timing') || '', /edge;desc="MISS"/)
    assert.equal(await first.text(), 'abcdef')
    await Promise.all(waits)
    assert.equal(puts, 1)
    assert.equal(count(e.ROMS, 'get'), 1)

    const second = await worker.fetch(req(`/a.zip?romv=${o.etag}`), e, context)
    assert.equal(second.headers.get('X-8BitGo-Edge-Cache'), 'HIT')
    assert.match(second.headers.get('Server-Timing') || '', /edge;desc="HIT"/)
    assert.equal(await second.text(), 'abcdef')
    assert.equal(count(e.ROMS, 'get'), 1)
    assert.equal(matches, 2)
  } finally {
    if (previous === undefined) delete globalThis.caches
    else globalThis.caches = previous
  }
})
test('mir2 aligned blocks are cached briefly at the edge without changing client caching', async () => {
  const previous = globalThis.caches
  const store = new Map()
  const waits = []
  globalThis.caches = { default: {
    async match(request) { return store.get(request.url)?.clone() },
    async put(request, response) {
      const body = await response.arrayBuffer()
      store.set(request.url, new Response(body, { status: response.status, headers: response.headers }))
    },
  } }
  const context = { waitUntil(promise) { waits.push(promise) } }
  const MiB = 1024 * 1024
  const get = (e, path, range, headers = {}) => worker.fetch(req(path, 'GET', undefined, { Range: range, ...headers }), e, context)
  try {
    for (const [path, block] of [['/mir2/Map/0.map', MiB], ['/mir2/Data/Tiles.wil', 256 * 1024]]) {
      store.clear()
      const e = environment(); e.ROMS.seed(path.slice(1), new Uint8Array(3 * MiB).fill(7))
      const range = `bytes=${block}-${block * 2 - 1}`
      const first = await get(e, path, range)
      assert.equal(first.status, 206)
      assert.equal((await first.arrayBuffer()).byteLength, block)
      await Promise.all(waits)
      assert.equal(store.size, 1)
      // 素材可能被原地替换：边缘只留 60 秒，不能当成不可变 ROM。
      assert.equal([...store.values()][0].headers.get('Cache-Control'), 'public, max-age=60')

      const reads = count(e.ROMS, 'get')
      const second = await get(e, path, range)
      assert.equal(second.status, 206)
      assert.equal(second.headers.get('Content-Range'), first.headers.get('Content-Range'))
      assert.equal(second.headers.get('Cache-Control'), first.headers.get('Cache-Control'))
      assert.equal(second.headers.get('X-8BitGo-Client-Cache-Control'), null)
      assert.equal((await second.arrayBuffer()).byteLength, block)
      assert.equal(count(e.ROMS, 'get'), reads)
    }
    // 不对齐、带查询串、带条件头或其它目录都直达 R2，不产生缓存键。
    store.clear()
    const e = environment()
    for (const key of ['mir2/Map/0.map', 'mir2/Wav/a.wav']) e.ROMS.seed(key, new Uint8Array(3 * MiB))
    for (const [path, range, headers] of [
      ['/mir2/Map/0.map', 'bytes=1-10', {}],
      ['/mir2/Map/0.map', `bytes=0-${256 * 1024 - 1}`, {}],
      ['/mir2/Map/0.map?x=1', `bytes=0-${MiB - 1}`, {}],
      ['/mir2/Map/0.map', `bytes=0-${MiB - 1}`, { 'Cache-Control': 'no-cache' }],
      ['/mir2/Wav/a.wav', `bytes=0-${MiB - 1}`, {}],
    ]) assert.equal((await get(e, path, range, headers)).status, 206)
    await Promise.all(waits)
    assert.equal(store.size, 0)
  } finally {
    if (previous === undefined) delete globalThis.caches
    else globalThis.caches = previous
  }
})
test('unversioned objects and reflected CORS responses bypass edge cache', async () => {
  const previous = globalThis.caches
  let calls = 0
  globalThis.caches = { default: {
    async match() { calls += 1 },
    async put() { calls += 1 },
  } }
  const context = { waitUntil() { throw new Error('unversioned request must not schedule cache writes') } }
  try {
    const plain = environment(); plain.ROMS.seed('a.zip', 'plain')
    assert.equal(await (await worker.fetch(req('/a.zip'), plain, context)).text(), 'plain')
    const restricted = environment(); restricted.ALLOWED_ORIGINS = 'https://site.test'; restricted.ROMS.seed('a.zip', 'private-cors')
    const request = req('/a.zip?romv=1', 'GET', undefined, { Origin: 'https://site.test' })
    assert.equal(await (await worker.fetch(request, restricted, context)).text(), 'private-cors')
    assert.equal(calls, 0)
  } finally {
    if (previous === undefined) delete globalThis.caches
    else globalThis.caches = previous
  }
})
test('unversioned cover images use the edge cache under their short s-maxage', async () => {
  const previous = globalThis.caches
  let stored
  const waits = []
  globalThis.caches = { default: {
    async match() { return stored?.clone() },
    async put(_request, response) { stored = response.clone(); await response.arrayBuffer() },
  } }
  const context = { waitUntil(promise) { waits.push(promise) } }
  try {
    const e = environment(); e.COVERS.seed('covers/g.webp', 'cover')
    const first = await worker.fetch(req('/covers/g.webp'), e, context)
    assert.equal(first.headers.get('X-8BitGo-Edge-Cache'), 'MISS')
    // 缓存寿命完全由这条短策略决定；如果哪天它变长，这里的「10 分钟内生效」承诺就破了。
    assert.equal(first.headers.get('Cache-Control'), 'public, max-age=300, s-maxage=600, must-revalidate')
    assert.equal(await first.text(), 'cover')
    await Promise.all(waits)
    const second = await worker.fetch(req('/covers/g.webp'), e, context)
    assert.equal(second.headers.get('X-8BitGo-Edge-Cache'), 'HIT')
    assert.equal(await second.text(), 'cover')
    assert.equal(count(e.COVERS, 'get'), 1)
  } finally {
    if (previous === undefined) delete globalThis.caches
    else globalThis.caches = previous
  }
})
test('content-encoded cover images bypass Cache API writes', async () => {
  const previous = globalThis.caches
  let puts = 0
  globalThis.caches = { default: {
    async match() {},
    async put() { puts += 1 },
  } }
  const context = { waitUntil(promise) { return promise } }
  try {
    const e = environment(); e.COVERS.seed('covers/br.webp', 'compressed', { httpMetadata: { contentEncoding: 'br' } })
    const r = await worker.fetch(req('/covers/br.webp'), e, context)
    assert.equal(r.headers.get('Content-Encoding'), 'br')
    assert.equal(r.headers.get('X-8BitGo-Edge-Cache'), null)
    assert.equal(puts, 0)
  } finally {
    if (previous === undefined) delete globalThis.caches
    else globalThis.caches = previous
  }
})
test('edge cache failure falls back to R2 instead of taking ROM downloads down', async () => {
  const previous = globalThis.caches
  globalThis.caches = { default: {
    async match() { throw new Error('temporary cache outage') },
    async put() { throw new Error('must not store after a failed lookup') },
  } }
  try {
    const e = environment(); e.ROMS.seed('a.zip', 'from-r2')
    const r = await worker.fetch(req('/a.zip?romv=1'), e, { waitUntil() {} })
    assert.equal(r.status, 200)
    assert.equal(await r.text(), 'from-r2')
    assert.equal(count(e.ROMS, 'get'), 1)
  } finally {
    if (previous === undefined) delete globalThis.caches
    else globalThis.caches = previous
  }
})
test('content-addressed CS16 Zstd shards are immutable and use the Zstd MIME type', async () => {
  const e=environment(); const hash='a'.repeat(64); const key=`web/cs16/zstd-v1/chunks/${hash}.zst`; e.ROMS.seed(key,'frame')
  const r=await worker.fetch(req(`/${key}?v=${hash}`),e)
  assert.equal(r.headers.get('Cache-Control'),'public, max-age=31536000, s-maxage=31536000, immutable')
  assert.equal(r.headers.get('Content-Type'),'application/zstd')
})
test('versioned Sockdrive keeps immutable browser caching but bypasses Cache API that strips Content-Encoding', async () => {
  const previous = globalThis.caches
  let cacheCalls = 0
  globalThis.caches = { default: {
    async match() { cacheCalls += 1; throw new Error('Sockdrive must bypass Cache API') },
    async put() { cacheCalls += 1; throw new Error('Sockdrive must bypass Cache API') },
  } }
  const context = { waitUntil() { throw new Error('Sockdrive must not schedule Cache API writes') } }
  try {
    const e = environment(); e.ROMS.seed('sockdrives/starcraft-v3/0.raw', 'sector', {
      httpMetadata: { contentEncoding: 'br' },
    })
    const first = await worker.fetch(req('/sockdrives/starcraft-v3/0.raw'), e, context)
    assert.equal(first.headers.get('Cache-Control'), 'public, max-age=31536000, s-maxage=31536000, immutable')
    assert.equal(first.headers.get('Content-Encoding'), 'br')
    assert.equal(first.headers.get('X-8BitGo-Edge-Cache'), null)
    assert.equal(await first.text(), 'sector')
    const second = await worker.fetch(req('/sockdrives/starcraft-v3/0.raw'), e, context)
    assert.equal(second.headers.get('Content-Encoding'), 'br')
    assert.equal(second.headers.get('X-8BitGo-Edge-Cache'), null)
    assert.equal(await second.text(), 'sector')
    assert.equal(count(e.ROMS, 'get'), 2)
    assert.equal(cacheCalls, 0)

    const mutable = environment(); mutable.ROMS.seed('sockdrives/starcraft/0.raw', 'mutable')
    const plain = await worker.fetch(req('/sockdrives/starcraft/0.raw'), mutable, context)
    assert.equal(plain.headers.get('Cache-Control'), 'public, max-age=300, s-maxage=600, must-revalidate')
    assert.equal(plain.headers.get('X-8BitGo-Edge-Cache'), null)
  } finally {
    if (previous === undefined) delete globalThis.caches
    else globalThis.caches = previous
  }
})
test('cache policy is overridable per class without a code change', async () => {
  const e=environment(); const o=e.ROMS.seed('a.zip','abcdef')
  e.OBJECT_CACHE_CONTROL='public, max-age=60'; e.VERSIONED_CACHE_CONTROL='public, max-age=600'
  assert.equal((await worker.fetch(req('/a.zip'),e)).headers.get('Cache-Control'),'public, max-age=60')
  assert.equal((await worker.fetch(req(`/a.zip?romv=${o.etag}`),e)).headers.get('Cache-Control'),'public, max-age=600')
})
test('uploads record the revalidating policy in object metadata', async () => {
  const e=environment(); await worker.fetch(req('/a.zip','PUT','abcdef',{'Content-Encoding':'gzip'},true),e)
  assert.equal(e.ROMS.objects.get('a.zip').httpMetadata.cacheControl,'public, max-age=300, s-maxage=600, must-revalidate')
  assert.equal(e.ROMS.objects.get('a.zip').httpMetadata.contentEncoding,'gzip')
})
test('conversion staging objects require authorization for reads', async () => {
  const e=environment(); e.ROMS.seed('sockdrive-staging/source.zip','secret')
  assert.equal((await worker.fetch(req('/sockdrive-staging/source.zip'),e)).status,401)
  assert.equal((await worker.fetch(req('/sockdrive-staging/source.zip','HEAD'),e)).status,401)
  assert.equal((await worker.fetch(req('/sockdrive-staging/source.zip','GET',undefined,{},true),e)).status,200)
})
test('a newline in the cache configuration is rejected, never echoed into a header', async () => {
  const e=environment(); e.ROMS.seed('a.zip','abcdef'); e.OBJECT_CACHE_CONTROL='public, max-age=60\r\nX-Injected: 1'
  const r=await worker.fetch(req('/a.zip'),e)
  assert.equal(r.status,500); assert.equal(r.headers.get('X-Injected'),null)
})
test('legacy cover fallback and thumbnail fallback remain', async () => {
  const e=environment(); e.ROMS.seed('covers/game.webp','old'); const r=await worker.fetch(req('/covers/game-96.webp'),e)
  assert.equal(await r.text(),'old'); assert.equal(r.headers.get('Content-Type'),'image/webp')
})
test('COVERS copy has read priority', async () => {
  const e=environment(); e.ROMS.seed('covers/g.webp','old'); e.COVERS.seed('covers/g.webp','new'); assert.equal(await (await worker.fetch(req('/covers/g.webp'),e)).text(),'new')
})
test('HEAD never returns a body and ignores Range', async () => {
  const e=environment(); e.ROMS.seed('a','abcdef'); const r=await worker.fetch(req('/a','HEAD',undefined,{Range:'bytes=2-3'}),e)
  assert.equal(r.status,200); assert.equal(r.body,null); assert.equal(r.headers.get('Content-Length'),'6'); assert.equal(count(e.ROMS,'get'),0)
})
test('HEAD errors and ping have no body', async () => {
  const e=environment(); for(const path of ['/missing','/ping','/%GG']) assert.equal((await worker.fetch(req(path,'HEAD'),e)).body,null)
})
test('ping advertises the Sockdrive source-copy capability', async () => {
  const response = await worker.fetch(req('/ping'), environment())
  const data = await response.json()
  assert.equal(data.features.sockdriveSourceCopy, true)
})
for(const [range,status,body,cr] of [
  ['bytes=1-3',206,'bcd','bytes 1-3/6'],['bytes=-2',206,'ef','bytes 4-5/6'],
  ['bytes=4-',206,'ef','bytes 4-5/6'],['bytes=4-99',206,'ef','bytes 4-5/6'],
  ['bytes=-99',206,'abcdef','bytes 0-5/6'],['bytes=6-',416,'','bytes */6'],
  ['bytes=-0',416,'','bytes */6'],['bytes=4-2',416,'','bytes */6'],
  ['bytes=0-1,3-4',200,'abcdef',null],['bytes=garbage',200,'abcdef',null],
]) test(`Range ${range}: ${status} and correct byte count`,async()=>{
  const e=environment();e.ROMS.seed('a','abcdef');const r=await worker.fetch(req('/a','GET',undefined,{Range:range}),e)
  assert.equal(r.status,status);assert.equal(await r.text(),body);assert.equal(r.headers.get('Content-Range'),cr)
  if(status===206)assert.equal(r.headers.get('Content-Length'),String(body.length))
})
test('If-Range mismatch returns complete NEW object, never partial mixed download',async()=>{
  const e=environment();e.ROMS.seed('a','new-content');const r=await worker.fetch(req('/a','GET',undefined,{Range:'bytes=4-','If-Range':'"old-etag"'}),e)
  assert.equal(r.status,200);assert.equal(await r.text(),'new-content')
})
test('If-Range strong ETag retains ranges; weak/date validators use full object',async()=>{
  const e=environment();const o=e.ROMS.seed('a','abcdef')
  assert.equal((await worker.fetch(req('/a','GET',undefined,{Range:'bytes=1-2','If-Range':o.httpEtag}),e)).status,206)
  assert.equal((await worker.fetch(req('/a','GET',undefined,{Range:'bytes=1-2','If-Range':o.uploaded.toUTCString()}),e)).status,200)
  assert.equal((await worker.fetch(req('/a','GET',undefined,{Range:'bytes=1-2','If-Range':'W/'+o.httpEtag}),e)).status,200)
})
test('If-Match mismatch is 412, not 304',async()=>{
  const e=environment();e.ROMS.seed('a');const r=await worker.fetch(req('/a','GET',undefined,{'If-Match':'"wrong"'}),e);assert.equal(r.status,412);assert.equal(count(e.ROMS,'get'),0)
})
test('Range romv pins the R2 object generation even for clients without If-Match',async()=>{
  const e=environment();const o=e.ROMS.seed('disc.chd','abcdef')
  const good=await worker.fetch(req(`/disc.chd?romv=${o.etag}`,'GET',undefined,{Range:'bytes=0-1'}),e)
  assert.equal(good.status,206);assert.equal(await good.text(),'ab')
  assert.equal(count(e.ROMS,'head'),0);assert.equal(count(e.ROMS,'get'),1)
  e.ROMS.seed('disc.chd','new-content')
  const stale=await worker.fetch(req(`/disc.chd?romv=${o.etag}`,'GET',undefined,{Range:'bytes=0-1'}),e)
  assert.equal(stale.status,412);assert.equal(stale.body,null)
})
test('Range romv keeps matching If-Match on the one-call R2 path',async()=>{
  const e=environment();const o=e.ROMS.seed('disc.chd','abcdef')
  const good=await worker.fetch(req(`/disc.chd?romv=${o.etag}`,'GET',undefined,{Range:'bytes=2-3','If-Match':o.httpEtag}),e)
  assert.equal(good.status,206);assert.equal(await good.text(),'cd')
  assert.equal(count(e.ROMS,'head'),0);assert.equal(count(e.ROMS,'get'),1)
  const stale=await worker.fetch(req(`/disc.chd?romv=${o.etag}`,'GET',undefined,{Range:'bytes=2-3','If-Match':'"other"'}),e)
  assert.equal(stale.status,412);assert.equal(count(e.ROMS,'get'),1)
})
test('Range requests bypass full-object edge cache and always reach version validation',async()=>{
  const previous=globalThis.caches;let calls=0
  globalThis.caches={default:{async match(){calls++;return new Response('wrong-full-object')},async put(){calls++}}}
  try{
    const e=environment();const o=e.ROMS.seed('disc.chd','abcdef')
    const r=await worker.fetch(req(`/disc.chd?romv=${o.etag}`,'GET',undefined,{Range:'bytes=2-3'}),e,{waitUntil(){}})
    assert.equal(r.status,206);assert.equal(await r.text(),'cd');assert.equal(calls,0)
  }finally{if(previous===undefined)delete globalThis.caches;else globalThis.caches=previous}
})
test('version-pinned arcade chunks reuse an independent 8 MiB edge-cache entry', async () => {
  const previous = globalThis.caches
  const stored = new Map(); const waits = []; let puts = 0
  globalThis.caches = { default: {
    async match(request) { return stored.get(request.url)?.clone() },
    async put(request, response) { puts += 1; stored.set(request.url, response.clone()); await response.arrayBuffer() },
  } }
  const context = { waitUntil(promise) { waits.push(promise) } }
  try {
    const e = environment(); const original = e.ROMS.seed('roms/arcade/mslug4.zip.8bg', 'first-ROM-bytes')
    const path = `/roms/arcade/mslug4.zip.8bg?romv=${original.etag}`
    const range = { Range: 'bytes=0-8388607' }
    const first = await worker.fetch(req(path, 'GET', undefined, range), e, context)
    assert.equal(first.status, 206)
    assert.equal(first.headers.get('X-8BitGo-Edge-Cache'), 'MISS')
    assert.equal(first.headers.get('Content-Range'), 'bytes 0-14/15')
    assert.equal(await first.text(), 'first-ROM-bytes')
    await Promise.all(waits)
    assert.equal(puts, 1)
    assert.equal(objectGetCount(e, 'roms/arcade/mslug4.zip.8bg'), 1)

    const second = await worker.fetch(req(path, 'GET', undefined, range), e, context)
    assert.equal(second.status, 206)
    assert.equal(second.headers.get('X-8BitGo-Edge-Cache'), 'HIT')
    assert.equal(second.headers.get('Content-Range'), 'bytes 0-14/15')
    assert.equal(second.headers.get('X-8BitGo-Stored-Range'), null)
    assert.equal(await second.text(), 'first-ROM-bytes')
    assert.equal(objectGetCount(e, 'roms/arcade/mslug4.zip.8bg'), 1)

    const updated = e.ROMS.seed('roms/arcade/mslug4.zip.8bg', 'new-ROM-bytes')
    const newer = await worker.fetch(req(`/roms/arcade/mslug4.zip.8bg?romv=${updated.etag}`, 'GET', undefined, range), e, context)
    assert.equal(newer.headers.get('X-8BitGo-Edge-Cache'), 'MISS')
    assert.equal(await newer.text(), 'new-ROM-bytes')
    assert.equal(objectGetCount(e, 'roms/arcade/mslug4.zip.8bg'), 2)
  } finally {
    if (previous === undefined) delete globalThis.caches
    else globalThis.caches = previous
  }
})
test('version-pinned NDS 8 MiB and PS1 CHD 2 MiB ranges each reuse edge cache', async () => {
  const previous = globalThis.caches
  const stored = new Map(); const waits = []
  globalThis.caches = { default: {
    async match(request) { return stored.get(request.url)?.clone() },
    async put(request, response) { stored.set(request.url, response.clone()); await response.arrayBuffer() },
  } }
  const context = { waitUntil(promise) { waits.push(promise) } }
  try {
    const e = environment()
    for (const [key, blockBytes] of [['roms/nds/rhythm.nds', 8 * 1024 * 1024], ['roms/psx/chrono.chd', 2 * 1024 * 1024]]) {
      const original = e.ROMS.seed(key, `bytes:${key}`)
      const path = `/${key}?romv=${original.etag}`
      const range = { Range: `bytes=0-${blockBytes - 1}` }
      const first = await worker.fetch(req(path, 'GET', undefined, range), e, context)
      assert.equal(first.headers.get('X-8BitGo-Edge-Cache'), 'MISS')
      await first.arrayBuffer()
      await Promise.all(waits.splice(0))
      const second = await worker.fetch(req(path, 'GET', undefined, range), e, context)
      assert.equal(second.headers.get('X-8BitGo-Edge-Cache'), 'HIT')
      assert.equal(await second.text(), `bytes:${key}`)
    }
    assert.equal(objectGetCount(e, 'roms/nds/rhythm.nds') + objectGetCount(e, 'roms/psx/chrono.chd'), 2,
      '两种平台的第二次读取都不应再次穿透 ROM 对象；首次请求允许额外查一次 sidecar')
  } finally {
    if (previous === undefined) delete globalThis.caches
    else globalThis.caches = previous
  }
})
test('content-addressed MAME CHD ranges reuse edge cache and get immutable caching without romv', async () => {
  const previous = globalThis.caches
  const stored = new Map(); const waits = []
  globalThis.caches = { default: {
    async match(request) { return stored.get(request.url)?.clone() },
    async put(request, response) { stored.set(request.url, response.clone()); await response.arrayBuffer() },
  } }
  const context = { waitUntil(promise) { waits.push(promise) } }
  try {
    const e = environment()
    const key = 'roms/arcade-media/mame/cede127f3d87f894ccaa1d77c8b279f209f6a8e4/nm-002.chd'
    e.ROMS.seed(key, 'MComprHD-bytes')
    const range = { Range: `bytes=0-${8 * 1024 * 1024 - 1}` }
    const first = await worker.fetch(req(`/${key}`, 'GET', undefined, range), e, context)
    assert.equal(first.status, 206)
    assert.equal(first.headers.get('X-8BitGo-Edge-Cache'), 'MISS')
    assert.match(first.headers.get('Cache-Control') || '', /immutable/)
    await first.arrayBuffer()
    await Promise.all(waits.splice(0))
    const second = await worker.fetch(req(`/${key}`, 'GET', undefined, range), e, context)
    assert.equal(second.headers.get('X-8BitGo-Edge-Cache'), 'HIT')
    assert.equal(await second.text(), 'MComprHD-bytes')
    assert.equal(objectGetCount(e, key), 1, '第二位玩家不应再穿透 ROM 对象')
    // 路径不像内容寻址（大写 / 短哈希）就仍走旧规则：不缓存
    e.ROMS.seed('roms/arcade-media/mame/ABC/nm-002.chd', 'x')
    const plain = await worker.fetch(req('/roms/arcade-media/mame/ABC/nm-002.chd', 'GET', undefined, range), e, context)
    assert.notEqual(plain.headers.get('X-8BitGo-Edge-Cache'), 'HIT')
    assert.doesNotMatch(plain.headers.get('Cache-Control') || '', /immutable/)
  } finally {
    if (previous === undefined) delete globalThis.caches
    else globalThis.caches = previous
  }
})
test('version-pinned PSP chunks reuse an independent 2 MiB edge-cache entry with matching If-Match', async () => {
  const previous = globalThis.caches
  const stored = new Map(); const waits = []
  globalThis.caches = { default: {
    async match(request) { return stored.get(request.url)?.clone() },
    async put(request, response) { stored.set(request.url, response.clone()); await response.arrayBuffer() },
  } }
  const context = { waitUntil(promise) { waits.push(promise) } }
  try {
    const e = environment()
    const data = new Uint8Array(2 * 1024 * 1024 + 3)
    data.set([7, 8, 9], 2 * 1024 * 1024)
    const original = e.ROMS.seed('roms/psp/djmax.en.chd', data)
    const path = `/roms/psp/djmax.en.chd?romv=${original.etag}`
    const range = { Range: 'bytes=0-2097151', 'If-Match': original.httpEtag }
    const first = await worker.fetch(req(path, 'GET', undefined, range), e, context)
    assert.equal(first.status, 206)
    assert.equal(first.headers.get('X-8BitGo-Edge-Cache'), 'MISS')
    assert.equal((await first.arrayBuffer()).byteLength, 2 * 1024 * 1024)
    await Promise.all(waits)
    assert.equal(objectGetCount(e, 'roms/psp/djmax.en.chd'), 1)

    const second = await worker.fetch(req(path, 'GET', undefined, range), e, context)
    assert.equal(second.status, 206)
    assert.equal(second.headers.get('X-8BitGo-Edge-Cache'), 'HIT')
    assert.equal((await second.arrayBuffer()).byteLength, 2 * 1024 * 1024)
    assert.equal(objectGetCount(e, 'roms/psp/djmax.en.chd'), 1)

    const probe = await worker.fetch(req(path, 'GET', undefined, { Range: 'bytes=0-0', 'If-Match': original.httpEtag }), e, context)
    assert.equal(probe.headers.get('X-8BitGo-Edge-Cache'), null, '1 字节探测不能制造 PSP 边缘分片')
    const stale = await worker.fetch(req(path, 'GET', undefined, { ...range, 'If-Match': '"wrong"' }), e, context)
    assert.equal(stale.status, 412)
    assert.equal(stale.headers.get('X-8BitGo-Edge-Cache'), null)
  } finally {
    if (previous === undefined) delete globalThis.caches
    else globalThis.caches = previous
  }
})
test('PS2 and Dolphin discs reuse aligned 2 MiB edge blocks', async () => {
  const previous = globalThis.caches
  const stored = new Map(); const waits = []
  globalThis.caches = { default: {
    async match(request) { return stored.get(request.url)?.clone() },
    async put(request, response) { stored.set(request.url, response.clone()); await response.arrayBuffer() },
  } }
  const context = { waitUntil(promise) { waits.push(promise) } }
  try {
    const e = environment()
    for (const key of ['roms/ps2/ico.iso', 'roms/gamecube/wind-waker.rvz']) {
      const data = new Uint8Array(2 * 1024 * 1024 + 1)
      const original = e.ROMS.seed(key, data)
      const path = `/${key}?romv=${original.etag}`
      const range = { Range: 'bytes=0-2097151' }
      const first = await worker.fetch(req(path, 'GET', undefined, range), e, context)
      assert.equal(first.headers.get('X-8BitGo-Edge-Cache'), 'MISS')
      await first.arrayBuffer()
      await Promise.all(waits.splice(0))
      const second = await worker.fetch(req(path, 'GET', undefined, range), e, context)
      assert.equal(second.headers.get('X-8BitGo-Edge-Cache'), 'HIT')
      assert.equal((await second.arrayBuffer()).byteLength, 2 * 1024 * 1024)
    }
    assert.equal(objectGetCount(e, 'roms/ps2/ico.iso') + objectGetCount(e, 'roms/gamecube/wind-waker.rvz'), 2,
      '两张流式光盘的第二次读取都应命中边缘块')
  } finally {
    if (previous === undefined) delete globalThis.caches
    else globalThis.caches = previous
  }
})
test('arcade range cache rejects poisoned entries and keeps conditional or unversioned requests on R2', async () => {
  const previous = globalThis.caches
  let matches = 0; let puts = 0
  globalThis.caches = { default: {
    async match() { matches += 1; return new Response('wrong-full-object') },
    async put() { puts += 1 },
  } }
  try {
    const e = environment(); const o = e.ROMS.seed('roms/arcade/mslug4.zip.8bg', 'abcdef')
    const path = `/roms/arcade/mslug4.zip.8bg?romv=${o.etag}`
    const range = { Range: 'bytes=0-8388607' }
    const poisoned = await worker.fetch(req(path, 'GET', undefined, range), e, { waitUntil() {} })
    assert.equal(poisoned.status, 206)
    assert.equal(await poisoned.text(), 'abcdef')
    assert.equal(matches, 1)
    assert.equal(puts, 1)

    const arbitraryShort = await worker.fetch(req(path, 'GET', undefined, { Range: 'bytes=0-2' }), e, { waitUntil() {} })
    assert.equal(arbitraryShort.status, 206)
    assert.equal(arbitraryShort.headers.get('X-8BitGo-Edge-Cache'), null)
    assert.equal(puts, 1)

    const bypasses = [
      req('/roms/arcade/mslug4.zip.8bg', 'GET', undefined, range),
      req(path, 'GET', undefined, { Range: 'bytes=1-3' }),
      req(path, 'GET', undefined, { ...range, 'If-Match': '"wrong"' }),
      req(`${path}&__8bg_edge_range=0-8388607`),
    ]
    const before = matches
    const results = await Promise.all(bypasses.map(request => worker.fetch(request, e, { waitUntil() {} })))
    assert.deepEqual(results.map(result => result.status), [206, 206, 412, 200])
    assert.equal(matches, before)
  } finally {
    if (previous === undefined) delete globalThis.caches
    else globalThis.caches = previous
  }
})
test('arcade cache keeps the final short chunk separate from the first chunk', async () => {
  const previous = globalThis.caches
  const stored = new Map(); const waits = []
  globalThis.caches = { default: {
    async match(request) { return stored.get(request.url)?.clone() },
    async put(request, response) { stored.set(request.url, response.clone()); await response.arrayBuffer() },
  } }
  const context = { waitUntil(promise) { waits.push(promise) } }
  try {
    const e = environment()
    const data = new Uint8Array(8 * 1024 * 1024 + 3)
    data.set([7, 8, 9], 8 * 1024 * 1024)
    const o = e.ROMS.seed('roms/arcade/mslug4.zip.8bg', data)
    const path = `/roms/arcade/mslug4.zip.8bg?romv=${o.etag}`
    const finalRange = { Range: 'bytes=8388608-16777215' }
    const first = await worker.fetch(req(path, 'GET', undefined, finalRange), e, context)
    assert.equal(first.headers.get('Content-Range'), 'bytes 8388608-8388610/8388611')
    assert.equal(first.headers.get('Content-Length'), '3')
    assert.deepEqual(new Uint8Array(await first.arrayBuffer()), new Uint8Array([7, 8, 9]))
    await Promise.all(waits)
    const again = await worker.fetch(req(path, 'GET', undefined, finalRange), e, context)
    assert.equal(again.headers.get('X-8BitGo-Edge-Cache'), 'HIT')
    assert.deepEqual(new Uint8Array(await again.arrayBuffer()), new Uint8Array([7, 8, 9]))
    assert.equal(objectGetCount(e, 'roms/arcade/mslug4.zip.8bg'), 1)
    const firstChunk = await worker.fetch(req(path, 'GET', undefined, { Range: 'bytes=0-8388607' }), e, context)
    assert.equal(firstChunk.headers.get('X-8BitGo-Edge-Cache'), 'MISS')
    assert.equal(objectGetCount(e, 'roms/arcade/mslug4.zip.8bg'), 2)
    await firstChunk.body?.cancel()
    await Promise.all(waits)
    assert.equal(stored.size, 2)
  } finally {
    if (previous === undefined) delete globalThis.caches
    else globalThis.caches = previous
  }
})
test('conditional HEAD supports 304',async()=>{
  const e=environment();const o=e.ROMS.seed('a');const r=await worker.fetch(req('/a','HEAD',undefined,{'If-None-Match':o.httpEtag}),e);assert.equal(r.status,304);assert.equal(r.body,null)
})
test('If-None-Match supports weak and multiple validators',async()=>{
  const e=environment();const o=e.ROMS.seed('a');const r=await worker.fetch(req('/a','GET',undefined,{'If-None-Match':`"other", W/${o.httpEtag}`}),e);assert.equal(r.status,304)
})
test('HTTP precondition precedence: If-Match > IUS; INM > IMS',async()=>{
  const e=environment();const o=e.ROMS.seed('a');const r=await worker.fetch(req('/a','GET',undefined,{'If-Match':o.httpEtag,'If-Unmodified-Since':'Tue, 01 Jan 2000 00:00:00 GMT','If-None-Match':'"other"','If-Modified-Since':'Wed, 01 Jan 2031 00:00:00 GMT'}),e);assert.equal(r.status,200)
})
test('nonexistent If-Match is 412; zero-byte Range is 416',async()=>{
  const e=environment();assert.equal((await worker.fetch(req('/missing','GET',undefined,{'If-Match':'*'}),e)).status,412)
  e.ROMS.seed('empty','');assert.equal((await worker.fetch(req('/empty','GET',undefined,{Range:'bytes=0-'}),e)).status,416)
})
test('head/get concurrent overwrite retries rather than mixing metadata with bytes',async()=>{
  const e=environment();e.ROMS.seed('a','old');let changed=false
  e.ROMS.beforeGet=()=>{if(!changed){changed=true;e.ROMS.seed('a','0123456789')}}
  const r=await worker.fetch(req('/a','GET',undefined,{Range:'bytes=1-2'}),e);assert.equal(r.status,206);assert.equal(await r.text(),'12');assert.equal(r.headers.get('Content-Range'),'bytes 1-2/10')
})
test('list cursor separately advances BOTH buckets with short metadata pages',async()=>{
  const e=environment(true,3);for(let i=0;i<11;i++){e.ROMS.seed('r'+i.toString().padStart(2,'0'));e.COVERS.seed('covers/c'+i.toString().padStart(2,'0'))}
  let cursor,iterations=0;const seen=new Set()
  do{const r=await worker.fetch(req('/list'+(cursor?'?cursor='+encodeURIComponent(cursor):''),'GET',undefined,{},true),e);assert.equal(r.status,200);const j=await r.json();for(const o of j.objects){const k=o.bucket+':'+o.key;assert(!seen.has(k));seen.add(k)}cursor=j.cursor;assert(++iterations<20)}while(cursor)
  assert.equal(seen.size,22);assert.equal(iterations,4)
})
test('once a list bucket is finished it is NOT refetched',async()=>{
  const e=environment(true,2);e.ROMS.seed('a');for(let i=0;i<5;i++)e.COVERS.seed('covers/'+i)
  let cursor;do{const j=await(await worker.fetch(req('/list'+(cursor?'?cursor='+encodeURIComponent(cursor):''),'GET',undefined,{},true),e)).json();cursor=j.cursor}while(cursor)
  assert.equal(count(e.ROMS,'list'),1);assert.equal(count(e.COVERS,'list'),3)
})
test('list with only hidden markers can return empty page WITH continuation',async()=>{
  const e=environment(false,2);for(let i=0;i<3;i++)e.ROMS.seed('_uploads/'+i);e.ROMS.seed('a')
  const j=await(await worker.fetch(req('/list','GET',undefined,{},true),e)).json();assert.equal(j.objects.length,0);assert.equal(j.truncated,true);assert(j.cursor)
})
test('old/malformed/cross-prefix list cursor is rejected, not silently reused',async()=>{
  const e=environment(false,1);e.ROMS.seed('a1');e.ROMS.seed('a2')
  const j=await(await worker.fetch(req('/list?prefix=a','GET',undefined,{},true),e)).json()
  for(const path of ['/list?cursor=roms:1','/list?prefix=b&cursor='+encodeURIComponent(j.cursor)])assert.equal((await worker.fetch(req(path,'GET',undefined,{},true),e)).status,400)
})
test('1000-key bulk delete uses one batched call, not 1000 awaits',async()=>{
  const e=environment();const keys=Array.from({length:1000},(_,i)=>'roms/'+i);keys.forEach(k=>e.ROMS.seed(k))
  const r=await worker.fetch(req('/bulk','POST',{keys},{},true),e);assert.equal(r.status,200);assert.equal((await r.json()).deleted.length,1000);assert.equal(count(e.ROMS,'delete'),1)
})
test('cover delete removes both copies; legacy file cannot resurrect',async()=>{
  const e=environment();for(const b of [e.ROMS,e.COVERS])b.seed('covers/a.png')
  assert.equal((await worker.fetch(req('/covers/a.png','DELETE',undefined,{},true),e)).status,200)
  assert.equal((await worker.fetch(req('/covers/a.png'),e)).status,404)
})
test('partial cross-bucket failure returns failed keys, never false all-success',async()=>{
  const e=environment();e.COVERS.fail.delete=Error('temporary');const r=await worker.fetch(req('/bulk','POST',{keys:['roms/a','covers/a']},{},true),e)
  assert.equal(r.status,503);const j=await r.json();assert.deepEqual(j.deleted,['roms/a']);assert.deepEqual(j.failed,['covers/a'])
})
test('bulk validates every key before deleting any object',async()=>{
  const e=environment();const r=await worker.fetch(req('/bulk','POST',{keys:['roms/a','../bad']},{},true),e);assert.equal(r.status,400);assert.equal(count(e.ROMS,'delete'),0)
})
test('single PUT unknown-length oversize stream is bounded before R2 commit',async()=>{
  const e=environment();e.MAX_UPLOAD_MB='1';const stats={};const body=streamChunks([new Uint8Array(700000),new Uint8Array(700000),new Uint8Array(700000)],stats)
  const r=await worker.fetch(req('/a','PUT',body,{},true),e);assert.equal(r.status,413);assert.equal(count(e.ROMS,'put'),0);assert(stats.cancelled);assert.equal(stats.pulls,2)
})
test('known-length PUT preserves streaming input',async()=>{
  const e=environment();const r=await worker.fetch(req('/a','PUT','abc',{'Content-Length':'3'},true),e);assert.equal(r.status,200);assert.equal(e.ROMS.stats.streamWrites,1)
})
test('oversized declared PUT is rejected before consuming body',async()=>{
  const e=environment();e.MAX_UPLOAD_MB='1';const r=await worker.fetch(req('/a','PUT','a',{'Content-Length':'2000000'},true),e);assert.equal(r.status,413);assert.equal(count(e.ROMS,'put'),0)
})
test('CORS reflects only allowed origins and includes conditional request headers',async()=>{
  const e=environment();e.ALLOWED_ORIGINS='https://site.test'
  const denied=await worker.fetch(req('/ping','OPTIONS',undefined,{Origin:'https://wrong.test'}),e);assert.equal(denied.status,403);assert.equal(denied.headers.get('Access-Control-Allow-Origin'),null)
  const good=await worker.fetch(req('/ping','OPTIONS',undefined,{Origin:'https://site.test'}),e);assert.equal(good.status,204);assert(good.headers.get('Access-Control-Allow-Headers').includes('If-Match'))
})
test('empty uploadId cannot accidentally fall through to delete final object',async()=>{
  const e=environment();e.ROMS.seed('a');const r=await worker.fetch(req('/a?uploadId=','DELETE',undefined,{},true),e);assert.equal(r.status,400);assert(e.ROMS.objects.has('a'))
})
for(const [path,method] of [['/a?partNumber=1','PUT'],['/a?uploads','DELETE'],['/a?marker=_uploads/m','DELETE'],['/a?uploadId=x&uploadId=y','DELETE']])test('malformed multipart parameters cannot overwrite/delete final object: '+path,async()=>{
  const e=environment();e.ROMS.seed('a','original-complete-file')
  const r=await worker.fetch(req(path,method,method==='PUT'?'one-part':undefined,{},true),e)
  assert.equal(r.status,400);assert.equal(new TextDecoder().decode(e.ROMS.objects.get('a').data),'original-complete-file')
})
test('multipart create request IDs recover one session under retries and concurrent tabs', async () => {
  const e = environment()
  const key = 'roms/idempotent.bin'
  const requestId = 'a'.repeat(32)
  const body = { contentType: 'application/octet-stream', size: 3, name: 'game.bin', requestId }
  const create = () => worker.fetch(req(`/${key}?uploads`, 'POST', body, {}, true), e)
  const responses = await Promise.all([create(), create()])
  assert.deepEqual(responses.map(response => response.status), [200, 200])
  const sessions = await Promise.all(responses.map(response => response.json()))
  assert.equal(new Set(sessions.map(session => session.uploadId)).size, 1)
  assert(sessions.some(session => session.reused))
  assert(sessions.every(session => session.partNumberInHeader === true), '原会话恢复和并发获胜者都声明同一分片协议')
  assert.equal(e.ROMS.uploads.size, 1, ' losing multipart sessions must be aborted')

  const conflict = await worker.fetch(req(`/${key}?uploads`, 'POST', { ...body, size: 4 }, {}, true), e)
  assert.equal(conflict.status, 409)
  assert.equal((await conflict.json()).code, 'multipart_idempotency_conflict')
  assert.equal(e.ROMS.uploads.size, 1, 'a conflicting create must not open another session')
})
test('multipart completion recovers a lost response but rejects a replaced final object', async () => {
  const e = environment()
  const key = 'roms/idempotent-complete.bin'
  const makeUpload = async requestId => {
    const body = { contentType: 'application/octet-stream', size: 3, name: 'game.bin', requestId }
    const created = await worker.fetch(req(`/${key}?uploads`, 'POST', body, {}, true), e)
    assert.equal(created.status, 200)
    const session = await created.json()
    const partResponse = await worker.fetch(req(
      `/${key}?uploadId=${encodeURIComponent(session.uploadId)}&partNumber=1`,
      'PUT', new Uint8Array([1, 2, 3]), { 'Content-Length': '3' }, true,
    ), e)
    assert.equal(partResponse.status, 200)
    const part = await partResponse.json()
    const completeBody = {
      parts: [{ partNumber: part.partNumber, etag: part.etag }], marker: session.marker,
      requestId, requestSignature: session.requestSignature, size: 3,
    }
    const complete = () => worker.fetch(req(
      `/${key}?uploadId=${encodeURIComponent(session.uploadId)}`, 'POST', completeBody, {}, true,
    ), e)
    return { complete, session }
  }

  const original = await makeUpload('b'.repeat(32))
  const recovered = await Promise.all([original.complete(), original.complete()])
  assert.deepEqual(recovered.map(response => response.status), [200, 200])
  const results = await Promise.all(recovered.map(response => response.json()))
  assert(results.some(result => result.reused), 'a duplicate completion must confirm the already-published object')
  assert.equal(e.ROMS.objects.get(key).customMetadata['8bitgo-request-id'], 'b'.repeat(32))

  const replacement = await makeUpload('c'.repeat(32))
  assert.equal((await replacement.complete()).status, 200)
  const staleRetry = await original.complete()
  assert(staleRetry.status >= 400, 'a later same-sized object must not be mistaken for the original upload')
  assert.notEqual((await staleRetry.json()).reused, true)
})
test('preview video Range requests fill the edge cache once and are then sliced from it', async () => {
  const previous = globalThis.caches
  const store = new Map()
  const waits = []
  globalThis.caches = { default: {
    async match(request) { return store.get(request.url)?.clone() },
    async put(request, response) { assert.equal(request.headers.has('Range'), false); store.set(request.url, new Response(await response.arrayBuffer(), { status: response.status, headers: response.headers })) },
  } }
  const context = { waitUntil(promise) { waits.push(promise) } }
  try {
    const e = environment(); e.ROMS.seed('videos/arcade/kof.mp4', '0123456789')
    const first = await worker.fetch(req('/videos/arcade/kof.mp4', 'GET', undefined, { Range: 'bytes=0-3' }), e, context)
    assert.equal(first.status, 206)
    assert.equal(await first.text(), '0123')
    await Promise.all(waits)
    assert.equal(store.size, 1)
    const gets = count(e.ROMS, 'get')

    const second = await worker.fetch(req('/videos/arcade/kof.mp4', 'GET', undefined, { Range: 'bytes=4-' }), e, context)
    assert.equal(second.status, 206)
    assert.equal(second.headers.get('X-8BitGo-Edge-Cache'), 'HIT')
    assert.equal(second.headers.get('Content-Range'), 'bytes 4-9/10')
    assert.equal(second.headers.get('Content-Length'), '6')
    assert.equal(await second.text(), '456789')

    const tail = await worker.fetch(req('/videos/arcade/kof.mp4', 'GET', undefined, { Range: 'bytes=-2' }), e, context)
    assert.equal(await tail.text(), '89')
    const beyond = await worker.fetch(req('/videos/arcade/kof.mp4', 'GET', undefined, { Range: 'bytes=20-' }), e, context)
    assert.equal(beyond.status, 416)
    assert.equal(beyond.headers.get('Content-Range'), 'bytes */10')

    const full = await worker.fetch(req('/videos/arcade/kof.mp4'), e, context)
    assert.equal(full.headers.get('X-8BitGo-Edge-Cache'), 'HIT')
    assert.equal(await full.text(), '0123456789')
    assert.equal(count(e.ROMS, 'get'), gets)
  } finally {
    if (previous === undefined) delete globalThis.caches
    else globalThis.caches = previous
  }
})
test('truncated preview cache resumes the missing range from the same R2 ETag', async () => {
  const previous = globalThis.caches
  const store = new Map()
  const waits = []
  globalThis.caches = { default: {
    async match(request) { return store.get(request.url)?.clone() },
    async put(request, response) { store.set(request.url, new Response(await response.arrayBuffer(), { status: response.status, headers: response.headers })) },
  } }
  const context = { waitUntil(promise) { waits.push(promise) } }
  try {
    const e = environment()
    const source = e.ROMS.seed('videos/truncated-cache.mp4', '0123456789')
    const first = await worker.fetch(req('/videos/truncated-cache.mp4', 'GET', undefined, { Range: 'bytes=0-3' }), e, context)
    assert.equal(await first.text(), '0123')
    await Promise.all(waits)
    const cacheKey = [...store.keys()][0]
    store.set(cacheKey, new Response('0123456', {
      status: 200,
      headers: { 'Content-Length': '10', 'Content-Type': 'video/mp4', ETag: source.httpEtag },
    }))

    const resumed = await worker.fetch(req('/videos/truncated-cache.mp4', 'GET', undefined, { Range: 'bytes=4-' }), e, context)
    assert.equal(resumed.status, 206)
    assert.equal(resumed.headers.get('X-8BitGo-Edge-Cache'), 'HIT')
    assert.equal(resumed.headers.get('Content-Range'), 'bytes 4-9/10')
    assert.equal(await resumed.text(), '456789')

    e.ROMS.seed('videos/truncated-cache.mp4', 'abcdefghij')
    const staleResume = await worker.fetch(req('/videos/truncated-cache.mp4', 'GET', undefined, { Range: 'bytes=4-' }), e, context)
    await assert.rejects(staleResume.text(), /R2 preview video range did not match cached object/)
  } finally {
    if (previous === undefined) delete globalThis.caches
    else globalThis.caches = previous
  }
})
test('preview cache without a strong ETag is bypassed instead of serving an unrepairable truncated range', async () => {
  const previous = globalThis.caches
  const store = new Map()
  const waits = []
  globalThis.caches = { default: {
    async match(request) { return store.get(request.url)?.clone() },
    async put(request, response) { store.set(request.url, new Response(await response.arrayBuffer(), { status: response.status, headers: response.headers })) },
  } }
  const context = { waitUntil(promise) { waits.push(promise) } }
  try {
    const e = environment()
    const source = e.ROMS.seed('videos/no-etag-cache.mp4', '0123456789')
    const first = await worker.fetch(req('/videos/no-etag-cache.mp4', 'GET', undefined, { Range: 'bytes=0-3' }), e, context)
    assert.equal(await first.text(), '0123')
    await Promise.all(waits)
    const cacheKey = [...store.keys()][0]
    store.set(cacheKey, new Response('0123456', {
      status: 200,
      headers: { 'Content-Length': '10', 'Content-Type': 'video/mp4' },
    }))

    const repaired = await worker.fetch(req('/videos/no-etag-cache.mp4', 'GET', undefined, { Range: 'bytes=4-' }), e, context)
    assert.equal(repaired.status, 206)
    assert.notEqual(repaired.headers.get('X-8BitGo-Edge-Cache'), 'HIT')
    assert.equal(repaired.headers.get('Content-Range'), 'bytes 4-9/10')
    assert.equal(await repaired.text(), '456789')

    store.set(cacheKey, new Response('0123456', {
      status: 200,
      headers: { 'Content-Length': '10', 'Content-Type': 'video/mp4', ETag: `W/${source.httpEtag}` },
    }))
    const weakEtag = await worker.fetch(req('/videos/no-etag-cache.mp4', 'GET', undefined, { Range: 'bytes=4-' }), e, context)
    assert.equal(weakEtag.status, 206)
    assert.notEqual(weakEtag.headers.get('X-8BitGo-Edge-Cache'), 'HIT')
    assert.equal(await weakEtag.text(), '456789')
  } finally {
    if (previous === undefined) delete globalThis.caches
    else globalThis.caches = previous
  }
})
test('oversized preview video Range requests stay streaming and never start a doomed full-object cache fill', async () => {
  const previous = globalThis.caches
  const store = new Map()
  const waits = []
  globalThis.caches = { default: {
    async match(request) { return store.get(request.url)?.clone() },
    async put(request, response) { store.set(request.url, response) },
  } }
  const context = { waitUntil(promise) { waits.push(promise) } }
  try {
    const e = environment()
    e.ROMS.seed('videos/long.mp4', new Uint8Array(32 * 1024 * 1024 + 1))
    const first = await worker.fetch(req('/videos/long.mp4', 'GET', undefined, { Range: 'bytes=0-3' }), e, context)
    assert.equal(first.status, 206)
    assert.equal(first.headers.get('Content-Range'), `bytes 0-3/${32 * 1024 * 1024 + 1}`)
    assert.equal((await first.arrayBuffer()).byteLength, 4)
    assert.equal(count(e.ROMS, 'get'), 1, 'only the requested range should be read from R2')
    assert.equal(waits.length, 0, 'oversized objects should not schedule a full download')
    assert.equal(store.size, 0)
  } finally {
    if (previous === undefined) delete globalThis.caches
    else globalThis.caches = previous
  }
})
test('preview video cache fill is ETag-pinned and skips a replacement before reading its body', async () => {
  const previous = globalThis.caches
  const store = new Map()
  const waits = []
  globalThis.caches = { default: {
    async match(request) { return store.get(request.url)?.clone() },
    async put(request, response) { store.set(request.url, response) },
  } }
  const context = { waitUntil(promise) { waits.push(promise) } }
  try {
    const e = environment()
    e.ROMS.seed('videos/replaced.mp4', '0123456789')
    const originalHead = e.ROMS.head.bind(e.ROMS)
    let headCalls = 0
    e.ROMS.head = async (key) => {
      headCalls++
      if (headCalls === 2) e.ROMS.seed(key, new Uint8Array(32 * 1024 * 1024 + 1))
      return originalHead(key)
    }

    const first = await worker.fetch(req('/videos/replaced.mp4', 'GET', undefined, { Range: 'bytes=0-3' }), e, context)
    assert.equal(first.status, 206)
    assert.equal(await first.text(), '0123')
    await Promise.all(waits)
    assert.equal(headCalls, 2, 'the second metadata check belongs to the guarded cache fill')
    assert.equal(count(e.ROMS, 'get'), 1, 'If-Match must reject the replacement before a full-object GET')
    assert.equal(store.size, 0)
  } finally {
    if (previous === undefined) delete globalThis.caches
    else globalThis.caches = previous
  }
})
test('preview video requests with conditional headers bypass the slicing cache', async () => {
  const previous = globalThis.caches
  let calls = 0
  globalThis.caches = { default: { async match() { calls += 1 }, async put() { calls += 1 } } }
  const context = { waitUntil() { throw new Error('conditional range must not schedule a cache fill') } }
  try {
    const e = environment(); e.ROMS.seed('videos/kof.mp4', '0123456789')
    const r = await worker.fetch(req('/videos/kof.mp4', 'GET', undefined, { Range: 'bytes=0-3', 'If-Range': '"x"' }), e, context)
    assert.ok([200, 206].includes(r.status))
    await r.arrayBuffer()
    assert.equal(calls, 0)
  } finally {
    if (previous === undefined) delete globalThis.caches
    else globalThis.caches = previous
  }
})

test('wildcard CORS does not send Vary: Origin (one browser cache entry per URL); allow-lists still do', async () => {
  const e = environment(); e.ROMS.seed('covers/a.webp', 'img')
  const open = await worker.fetch(req('/covers/a.webp'), e)
  assert.equal(open.headers.get('Vary'), null)
  const listed = await worker.fetch(new Request('https://assets.example/covers/a.webp', { headers: { Origin: 'https://8bitgo.com' } }), { ...e, ALLOWED_ORIGINS: 'https://8bitgo.com' })
  assert.equal(listed.headers.get('Vary'), 'Origin')
  assert.equal(listed.headers.get('Access-Control-Allow-Origin'), 'https://8bitgo.com')
})

test('full-object edge puts are skipped above the size cap so a slow client cannot pin the whole file in memory', async () => {
  const previous = globalThis.caches
  let puts = 0
  globalThis.caches = { default: { async match() {}, async put(_r, response) { puts += 1; await response.arrayBuffer() } } }
  const waits = []
  const context = { waitUntil(p) { waits.push(p) } }
  try {
    const e = environment(); const so = e.ROMS.seed('roms/nes/small.nes', 'abc')
    const small = await worker.fetch(req(`/roms/nes/small.nes?romv=${so.etag}`), e, context)
    await small.arrayBuffer(); await Promise.all(waits)
    assert.equal(puts, 1)
    // 真的放一个刚超过上限的对象（只是零字节填充的 Uint8Array，测试结束即释放）
    const bo = e.ROMS.seed('roms/dos/big.zip', new Uint8Array(64 * 1024 * 1024 + 1))
    const big = await worker.fetch(req(`/roms/dos/big.zip?romv=${bo.etag}`), e, context)
    assert.equal(big.status, 200)
    assert.equal(big.headers.get('X-8BitGo-Edge-Cache'), null)
    await big.arrayBuffer(); await Promise.all(waits)
    assert.equal(puts, 1, '超过上限的整份对象不应写边缘缓存')
  } finally {
    if (previous === undefined) delete globalThis.caches
    else globalThis.caches = previous
  }
})

test('missing covers are negative-cached briefly instead of hitting R2 on every view', async () => {
  const previous = globalThis.caches
  const store = new Map()
  globalThis.caches = { default: {
    async match(request) { return store.get(request.url)?.clone() },
    async put(request, response) { store.set(request.url, new Response(await response.arrayBuffer(), { status: response.status, headers: response.headers })) },
  } }
  const waits = []
  const context = { waitUntil(p) { waits.push(p) } }
  try {
    const e = environment()
    const first = await worker.fetch(req('/covers/missing.webp'), e, context)
    assert.equal(first.status, 404)
    await first.arrayBuffer(); await Promise.all(waits)
    const stored = store.get('https://assets.example/covers/missing.webp') || [...store.values()][0]
    assert.ok(stored, '404 应该写进边缘缓存')
    assert.match(stored.headers.get('Cache-Control'), /s-maxage=60/)
    const gets = count(e.ROMS, 'get')
    const second = await worker.fetch(req('/covers/missing.webp'), e, context)
    assert.equal(second.status, 404)
    assert.equal(second.headers.get('X-8BitGo-Edge-Cache'), 'HIT')
    assert.equal(count(e.ROMS, 'get'), gets)
  } finally {
    if (previous === undefined) delete globalThis.caches
    else globalThis.caches = previous
  }
})

/* 整份 GET 也按 romv 核对代次：对象替换后 ?romv=旧 不能拿到新字节，更不能被写进旧地址的边缘缓存。 */
test('full GET with a stale ETag-shaped romv is 412 and never edge-cached', async () => {
  const previous = globalThis.caches
  let puts = 0
  globalThis.caches = { default: { async match() {}, async put(_r, response) { puts += 1; await response.arrayBuffer() } } }
  const waits = []
  const context = { waitUntil(p) { waits.push(p) } }
  try {
    const e = environment()
    const old = e.ROMS.seed('roms/nes/a.nes', 'old-bytes')
    e.ROMS.seed('roms/nes/a.nes', 'new-bytes')
    const stale = await worker.fetch(req(`/roms/nes/a.nes?romv=${old.etag}`), e, context)
    assert.equal(stale.status, 412)
    assert.equal(await stale.text(), '')
    const head = await worker.fetch(req(`/roms/nes/a.nes?romv=${old.etag}`, 'HEAD'), e, context)
    assert.equal(head.status, 412)
    await Promise.all(waits)
    assert.equal(puts, 0)
  } finally {
    if (previous === undefined) delete globalThis.caches
    else globalThis.caches = previous
  }
})
test('non-ETag romv is served but gets neither the long policy nor an edge put', async () => {
  const previous = globalThis.caches
  let puts = 0
  globalThis.caches = { default: { async match() {}, async put(_r, response) { puts += 1; await response.arrayBuffer() } } }
  const waits = []
  const context = { waitUntil(p) { waits.push(p) } }
  try {
    const e = environment(); e.ROMS.seed('roms/nes/a.nes', 'bytes')
    const r = await worker.fetch(req('/roms/nes/a.nes?romv=release-7'), e, context)
    assert.equal(r.status, 200)
    assert.equal(await r.text(), 'bytes')
    assert.equal(r.headers.get('Cache-Control'), 'public, max-age=300, s-maxage=600, must-revalidate')
    await Promise.all(waits)
    assert.equal(puts, 0)
  } finally {
    if (previous === undefined) delete globalThis.caches
    else globalThis.caches = previous
  }
})
