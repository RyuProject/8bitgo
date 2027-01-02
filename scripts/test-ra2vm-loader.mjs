// 红警 2 分块加载器：合成一个小包，用真实的 loader.js 跑下载、按页等待、换线、校验和失败路径。
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { loadRa2, createRoutes, concurrency, ACCEPTED_VERSIONS } from '../deploy/cloudflare-pages/ra2vm/loader.js'

const PAGE = 1024, CHUNK = 4 * PAGE
const sha = (b) => createHash('sha256').update(b).digest('hex')
const big = randomBytes(10 * PAGE + 300), small = Buffer.from('MZ small exe'), tail = randomBytes(5 * PAGE)
const parts = []; let at = 0
const put = (b) => { const start = at; parts.push(b); at += b.length; const pad = (PAGE - at % PAGE) % PAGE; parts.push(Buffer.alloc(pad)); at += pad; return start }
const seal = () => { const pad = (CHUNK - at % CHUNK) % CHUNK; parts.push(Buffer.alloc(pad)); at += pad; return at / CHUNK }
const files = [['game.exe', put(small), small.length], ['movies01.mix', 0, 0]]
const runs = []
const run = (first, count) => { const start = at; for (let i = first; i < first + count; i++) put(big.subarray(i * PAGE, (i + 1) * PAGE)); runs.push(['ra2.mix', first, count, start]) }
run(0, 1); run(9, 2) // 最后一页是不满的
const startup = seal()
files.push(['ra2.mix', put(big), big.length], ['theme.mix', put(tail), tail.length]); seal()
const body = Buffer.concat(parts)
const chunks = []; for (let i = 0; i < body.length; i += CHUNK) chunks.push([sha(body.subarray(i, i + CHUNK)), CHUNK, 1000])
const manifest = { chunk: CHUNK, page: PAGE, startup, files, runs, chunks }
const indexOf = (url) => chunks.findIndex(([d]) => url.includes(d.slice(0, 24)))

/** 和页面里的 ProgressiveFiles 同形。 */
class Provider {
  files = new Map(); waits = new Map()
  constructor(label, inventory, cancel, prioritize) { Object.assign(this, { label, inventory, cancel, prioritize }); this.completion = new Promise((a, b) => { this.ok = a; this.bad = b }); this.completion.catch(() => {}) }
  accept(name, bytes) { this.files.set(name, bytes); this.waits.get(name)?.forEach((f) => f()) }
  finish(error) { this.done = true; error ? this.bad(error) : this.ok() }
  async read(name) { if (!this.files.has(name)) { this.prioritize(name); await new Promise((f) => this.waits.set(name, [...(this.waits.get(name) ?? []), f])) } return this.files.get(name).slice() }
  async readPrefix(name, n) { const b = await this.read(name); return { bytes: b.slice(0, n), totalSize: b.length } }
  async readRange(name, o, n) { return (await this.read(name)).slice(o, o + n) }
}
const realFetch = globalThis.fetch
const serve = (handler) => { const log = []; globalThis.fetch = async (url, init) => { const i = indexOf(String(url)); log.push([i, new URL(url).host]); return handler(i, String(url), init, log) ?? new Response(body.subarray(i * CHUNK, (i + 1) * CHUNK)) }; return log }
const same = (a, b) => assert.ok(Buffer.from(a).equals(Buffer.from(b)))
const options = (extra) => ({ manifest, normalize: (p) => p.toLowerCase(), routes: createRoutes(undefined, true), parallel: 1, ...extra })

{ // 开局段到齐就返回；没下到的页会等，并把那一块提前
  let release; const gate = new Promise((r) => { release = r })
  const log = serve((i) => i >= startup ? gate.then(() => new Response(body.subarray(i * CHUNK, (i + 1) * CHUNK))) : null)
  const progress = []
  const p = await loadRa2(Provider, options({ onProgress: (x) => progress.push(x) }))
  assert.equal(progress.at(-1).loaded, startup * 1000); assert.equal(progress.at(-1).total, startup * 1000)
  same(await p.read('game.exe'), small); assert.equal((await p.readPrefix('movies01.mix', 9)).totalSize, 0)
  const head = await p.readPrefix('RA2.MIX', PAGE); same(head.bytes, big.subarray(0, PAGE)); assert.equal(head.totalSize, big.length)
  same(await p.readRange('ra2.mix', 9 * PAGE + 5, 99999), big.subarray(9 * PAGE + 5))
  let got = false; const late = p.readRange('theme.mix', 4 * PAGE, 10).then((b) => { got = true; return b })
  const mixed = p.readRange('ra2.mix', 0, 3 * PAGE)
  await new Promise((r) => setTimeout(r, 20)); assert.equal(got, false)
  release(); same(await late, tail.subarray(4 * PAGE, 4 * PAGE + 10)); same(await mixed, big.subarray(0, 3 * PAGE))
  await p.completion; same(p.files.get('ra2.mix'), big); same(p.files.get('theme.mix'), tail)
  const order = log.map(([i]) => i)
  assert.equal(order[startup + 1], chunks.length - 1, `被等待的块要提前：${order}`)
  assert.equal(new Set(order).size, chunks.length)
}
{ // 坏字节、HTTP 错误都换线重试，不影响结果
  const log = serve((i, url, init, l) => { const n = l.filter(([x]) => x === i).length; return i === 0 && n === 1 ? new Response(Buffer.alloc(CHUNK)) : i === 1 && n === 1 ? new Response('no', { status: 502 }) : null })
  const p = await loadRa2(Provider, options({ parallel: 3 })); await p.completion
  same(p.files.get('ra2.mix'), big)
  const first = log.filter(([i]) => i === 0).map(([, h]) => h); assert.equal(first.length, 2); assert.notEqual(first[0], first[1])
}
{ // 进游戏后后台失败：等待的读取要报错，不能永远挂着
  serve((i) => i >= startup ? new Response('x', { status: 404 }) : null)
  const real = globalThis.setTimeout; globalThis.setTimeout = (f, ms, ...a) => real(f, Math.min(ms, 5), ...a)
  const p = await loadRa2(Provider, options({}))
  await assert.rejects(p.readRange('theme.mix', 0, 10), /资源下载失败/); await assert.rejects(p.completion, /资源下载失败/)
  await assert.rejects(p.readRange('theme.mix', 0, 10), /资源下载失败/)
  globalThis.setTimeout = real
}
{ // 进游戏后断网：比开局前的重试次数更久也要接着等，恢复后补齐；断网不是「文件不存在」
  const real = globalThis.setTimeout; globalThis.setTimeout = (f, ms, ...a) => real(f, Math.min(ms, 1), ...a)
  serve((i, url, init, l) => { if (i >= startup && l.filter(([x]) => x === i).length <= 20) throw new TypeError('Failed to fetch') })
  const p = await loadRa2(Provider, options({})); await p.completion; same(p.files.get('ra2.mix'), big)
  serve(() => { throw new TypeError('Failed to fetch') }); await assert.rejects(loadRa2(Provider, options({})), /资源下载失败/)
  const log = serve(() => new Response('', { status: 404 })); await assert.rejects(loadRa2(Provider, options({})), /404/); assert.equal(log.length, 3)
  globalThis.setTimeout = real
}
{ // 开局前取消
  serve((i, url, init) => new Promise((_, no) => init.signal.addEventListener('abort', () => no(init.signal.reason)))); const c = new AbortController(); const job = loadRa2(Provider, options({ signal: c.signal })); c.abort(); await assert.rejects(job, { name: 'AbortError' })
}
{ // 选线：大陆先走镜像；境外两条各试一块再用快的；省流量降并发
  assert.match(createRoutes(undefined, true).pick(), /cn-assets/)
  const r = createRoutes(undefined, false), a = r.pick(), b = r.pick(); assert.notEqual(a, b); r.done(a, 1e6, 5000); r.done(b, 1e6, 500); assert.equal(r.pick(), b)
  r.failed(b); assert.equal(r.pick(), a)
  assert.equal(concurrency({ saveData: true }), 3); assert.equal(concurrency({ effectiveType: '3g' }, 8), 8); assert.equal(concurrency(undefined, 2), 4)
}
globalThis.fetch = realFetch
assert.ok(ACCEPTED_VERSIONS.includes('b345b6a545fb'), '老访客缓存的整包仍要认')
{ // 打包清单、按页读取配置两边一致
  const dir = new URL('../deploy/cloudflare-pages/ra2vm/', import.meta.url)
  const hot = JSON.parse(readFileSync(new URL('hot-pages.json', dir))), pack = readFileSync(new URL('pack.mjs', dir), 'utf8'), prepare = readFileSync(new URL('prepare.mjs', dir), 'utf8')
  assert.equal(hot.page, 65536); assert.ok(prepare.includes('const n=65536,o='))
  for (const name of new Set([...hot.menu, ...hot.battle].map(([n]) => n))) { assert.ok(pack.includes(`'${name}'`)); assert.ok(prepare.includes(`"${name}":65536`), name) }
}
console.log('ra2vm loader: ok')
