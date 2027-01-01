import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../vendor/ppsspp/core-script-loader.js', import.meta.url), 'utf8')
const load = new Function(`${source}\nreturn loadCoreScript`)()
const host = readFileSync(new URL('../public/ppsspp/v0dbfaca/v41/host.js', import.meta.url), 'utf8')
assert.ok(host.includes(source.trimEnd().replace(/^(?=.)/gm, '  ')), '发布的 host.js 必须带当前这份下载器')

// 核心从 blob: 启动时 new URL(相对地址, location.href) 会抛错；必须等确认没有页面端口才算，否则整局绕开读盘代理。
const readAhead = readFileSync(new URL('../public/ppsspp/v0dbfaca/v41/PPSSPPSDL.js', import.meta.url), 'utf8')
assert.match(readAhead, /const workerUrl = \(\) => new URL\('range-prefetch-worker\.js', location\.href\)/)

const good = new TextEncoder().encode('core')
const digest = async (bytes) => createHash('sha256').update(bytes).digest('hex')
const sha256 = await digest(good)
const aborted = []
const hang = (url, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => { aborted.push(url); reject(new Error('aborted')) }))
const slow = (signal, steps, gap) => new Response(new ReadableStream({
  async start(c) {
    for (let i = 0; i < steps && !signal.aborted; i++) { await new Promise(r => setTimeout(r, gap)); if (!signal.aborted) c.enqueue(good.slice(i, i + 1)) }
    if (!signal.aborted) c.close()
  },
}))
const S = 'https://x.test/a.js', E = 'https://cn.x.test/a.js'
const plan = [{ url: S, cache: 'default' }, { url: E, cache: 'default' }, { url: S, cache: 'reload' }, { url: E, cache: 'reload' }]
const run = async (answer, options = {}) => {
  const calls = []
  aborted.length = 0
  const result = load({ name: 'a.js', sha256, plan, digest, hedgeMs: 40, idleMs: 120, ...options,
    fetchImpl: (url, init) => { calls.push([url, init.cache]); return Promise.resolve(answer(url, init, calls.length)) } })
  return result.then((value) => ({ value, calls }), (error) => ({ error, calls }))
}

let r = await run(() => new Response(good))
assert.equal(r.value.url, S); assert.equal(r.calls.length, 1, '正常时只请求一次')

r = await run((url, { signal }) => url === S ? hang(url, signal) : new Response(good))
assert.equal(r.value.url, E, '同源挂住时换加速入口'); assert.equal(r.calls.length, 2); assert.deepEqual(aborted, [S], '赢家到手后中止挂住的请求')

r = await run((url, { signal }) => url === S ? slow(signal, 4, 60) : hang(url, signal))
assert.equal(r.value.url, S, '慢但一直有数据的线路不能被中止'); assert.equal(r.calls.length, 2)

r = await run((url, { signal, cache }) => cache === 'reload' ? new Response(good) : hang(url, signal), { plan: [plan[0], plan[2]] })
assert.deepEqual(r.calls, [[S, 'default'], [S, 'reload']], '没有备用域名时超时后绕缓存重试同源')

r = await run((url) => url === S ? new Response('<html>') : new Response(good))
assert.equal(r.value.url, E, '内容不对（SHA-256）当线路失败'); 

r = await run((url, { signal }) => hang(url, signal))
assert.match(r.error.message, /没有收到数据/, '全部失败必须有界结束'); assert.equal(r.calls.length, 4)
console.log('✓ PSP 核心脚本：挂住换线、慢速不中止、绕缓存重试、内容校验、有界失败')
