// 石器时代素材线路：各种镜像故障下，交给游戏的字节必须完整、不重复、不拼错。
import assert from 'node:assert/strict'
import { createHash, randomBytes, webcrypto } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'

const base = new URL('../deploy/cloudflare-pages/stone-age/', import.meta.url)
const source = readFileSync(new URL('asset_mirror.js', base), 'utf8')
const release = JSON.parse(readFileSync(new URL('release.json', base), 'utf8'))
const mod = { exports: {} }
new Function('module', 'window', source)(mod, undefined)
const install = mod.exports
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')

const pack = randomBytes(600_000)
const packName = `packs/core-${sha(pack).slice(0, 12)}.pck`
const wasm = randomBytes(300_000)
const manifest = { ...release, files: {
  'index.wasm': { bytes: wasm.length, sha256: sha(wasm), type: 'application/wasm', gzipFallback: true },
} }
const CN = 'cn-assets.8bitgo.com', MAIN = 'assets.8bitgo.com', PAGES = new URL(release.fallback).host

const body = (bytes, { stopAt = Infinity, hang = false, delay = 0, step = 50_000 } = {}) => {
  let at = 0
  return new ReadableStream({ async pull(controller) {
    if (at >= Math.min(stopAt, bytes.length)) { if (hang) return new Promise(() => {}); controller.close(); return }
    if (delay) await new Promise((done) => setTimeout(done, delay))
    const end = Math.min(at + step, stopAt, bytes.length)
    controller.enqueue(new Uint8Array(bytes.subarray(at, end))); at = end
  } }, { highWaterMark: 0 })
}
// 正常镜像：支持 Range。
const good = (bytes, how = {}) => (init) => {
  const from = Number(/bytes=(\d+)-/.exec(init.headers?.Range ?? '')?.[1] ?? 0)
  return new Response(body(bytes.subarray(from), how), { status: from ? 206 : 200, headers: {
    'Content-Length': String(bytes.length - from), ...(from ? { 'Content-Range': `bytes ${from}-${bytes.length - 1}/${bytes.length}` } : {}),
  } })
}
const noRange = (bytes) => () => new Response(body(bytes), { headers: { 'Content-Length': String(bytes.length) } })
const status = (code, text = '{}', type = 'application/json') => () => new Response(text, { status: code, headers: { 'Content-Type': type } })
const never = () => new Promise(() => {})

function setup(routes, timeZone = 'Asia/Shanghai') {
  const calls = []
  const win = { location: { href: 'https://8bitgo-stone-age.pages.dev/?server=x' }, crypto: webcrypto, performance,
    AbortController, DOMException, ReadableStream, Response, Request, Blob, DecompressionStream,
    fetch: async (input, init = {}) => { const url = new URL(input, win.location.href); calls.push([url.host, url.pathname + url.search, init.headers?.Range ?? '']); return (routes[url.host] ?? status(404))(init) } }
  const api = install(win, manifest, { timeZone, headerMs: 60, stallMs: 80, slowAfterMs: 150, slowBytesPerSecond: 2_000_000 })
  return { win, calls, api, get: async (name) => { const r = await win.fetch(name); return { r, bytes: Buffer.from(await r.arrayBuffer()) } } }
}
const cases = {
  '大陆先走 cn-assets，海外先走 assets': async () => {
    for (const [zone, first] of [['Asia/Shanghai', CN], ['America/New_York', MAIN], ['', MAIN]]) {
      const t = setup({ [CN]: good(pack), [MAIN]: good(pack) }, zone)
      const { r, bytes } = await t.get(packName)
      assert.ok(bytes.equals(pack)); assert.equal(r.headers.get('Content-Length'), String(pack.length))
      assert.deepEqual(t.calls.map((c) => c[0]), [first])
      assert.equal(t.calls[0][1], `/web/stoneage/${packName}?v=${sha(pack).slice(0, 12)}`)
    }
  },
  '镜像还没有这个文件或返回网页时换线': async () => {
    for (const bad of [status(404), status(200, '<html>', 'text/html; charset=utf-8'), never, () => { throw new TypeError('Failed to fetch') }]) {
      const t = setup({ [CN]: bad, [MAIN]: bad, [PAGES]: noRange(pack) })
      assert.ok((await t.get(packName)).bytes.equals(pack)); assert.equal(t.calls.at(-1)[0], PAGES)
    }
  },
  '下到一半卡住或截断，从断点接着下': async () => {
    for (const how of [{ stopAt: 250_000, hang: true }, { stopAt: 250_000 }]) {
      const t = setup({ [CN]: good(pack, how), [MAIN]: good(pack) })
      assert.ok((await t.get(packName)).bytes.equals(pack)); assert.deepEqual(t.calls[1], [MAIN, t.calls[1][1], 'bytes=250000-'])
    }
  },
  '接手的线路不支持 Range 时跳过已收部分': async () => {
    const t = setup({ [CN]: good(pack, { stopAt: 250_000 }), [MAIN]: status(503), [PAGES]: noRange(pack) })
    assert.ok((await t.get(packName)).bytes.equals(pack))
  },
  '很慢但没断，只让给另一条镜像一次': async () => {
    const t = setup({ [CN]: good(pack, { delay: 60 }), [MAIN]: good(pack, { delay: 60 }), [PAGES]: noRange(pack) })
    assert.ok((await t.get(packName)).bytes.equals(pack)); assert.deepEqual(t.calls.map((c) => c[0]), [CN, MAIN])
  },
  '内容被换过必须报错，不能当成功': async () => {
    const bad = Buffer.from(pack); bad[1234] ^= 1
    const t = setup({ [CN]: good(bad) }); await assert.rejects(t.get(packName), /校验失败/)
  },
  '全部线路都坏时明确失败': async () => { await assert.rejects(setup({}).get(packName), /下载失败/) },
  'wasm 镜像给原文，旧部署给 gzip，结果一致且可中途接手': async () => {
    const gz = gzipSync(wasm)
    for (const first of [good(wasm), status(404), good(wasm, { stopAt: 100_000 })]) {
      const t = setup({ [CN]: first, [MAIN]: status(404), [PAGES]: noRange(gz) })
      const { r, bytes } = await t.get('index.wasm')
      assert.ok(bytes.equals(wasm)); assert.equal(r.headers.get('Content-Type'), 'application/wasm')
      assert.ok(t.calls.every((c) => !c[2]), '压缩存放的文件不能用 Range 续传')
    }
  },
  '坏过的线路后面排到最后；其它请求原样放行': async () => {
    const t = setup({ [CN]: status(500), [MAIN]: good(pack), 'api.8bitgo.com': status(200), '8bitgo-stone-age.pages.dev': status(200) })
    await t.get(packName); t.calls.length = 0; await t.get(packName); assert.equal(t.calls[0][0], MAIN)
    t.calls.length = 0
    for (const url of ['https://api.8bitgo.com/health', 'index.js', 'packs/../index.js', 'https://evil.example/index.wasm']) await t.win.fetch(url).catch(() => {})
    await t.win.fetch(packName, { method: 'POST' })
    assert.ok(t.calls.every((c) => !c[1].startsWith('/web/stoneage/')))
  },
  '自定义域名换到能登录的 pages.dev，pages.dev 自己不跳': async () => {
    const redirect = new Function('window', readFileSync(new URL('host_redirect.js', base), 'utf8'))
    const visit = (href) => { let to = null; const url = new URL(href); redirect({ location: { hostname: url.hostname, pathname: url.pathname, search: url.search, hash: url.hash, replace: (next) => { to = next } } }); return to }
    assert.equal(visit('https://stoneage.8bitgo.com/?server=wss%3A%2F%2Fapi.8bitgo.com&a=1#x'), 'https://8bitgo-stone-age.pages.dev/?server=wss%3A%2F%2Fapi.8bitgo.com&a=1#x')
    assert.equal(new URL(visit('https://stoneage.8bitgo.com//evil.example/')).host, '8bitgo-stone-age.pages.dev')
    for (const href of ['https://8bitgo-stone-age.pages.dev/', 'http://192.168.1.2/', 'https://stoneage.8bitgo.com.evil.example/']) assert.equal(visit(href), null)
  },
  '取消后不再继续请求': async () => {
    const t = setup({ [CN]: good(pack, { delay: 30 }), [MAIN]: good(pack) }); const stop = new AbortController()
    const r = await t.win.fetch(packName, { signal: stop.signal }); const reader = r.body.getReader(); await reader.read(); stop.abort()
    await assert.rejects((async () => { while (!(await reader.read()).done); })()); await new Promise((done) => setTimeout(done, 200)); assert.equal(t.calls.length, 1)
  },
}
for (const [name, run] of Object.entries(cases)) { await run(); console.log(`✓ ${name}`) }
process.exit(0)
