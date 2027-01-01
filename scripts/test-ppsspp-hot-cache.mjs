/** 热点清单与本地盘块缓存：顺序、让路续传、跨局命中、损坏与旧版本清理、降级。 */
import assert from 'node:assert/strict'
import { webcrypto } from 'node:crypto'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../vendor/ppsspp/range-prefetch-worker.js', import.meta.url), 'utf8')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const wait = async (predicate, label = '') => {
  for (let i = 0; i < 1500; i++) { if (predicate()) return; await sleep(2) }
  throw new Error('等待超时 ' + label)
}
function fakeCaches() {
  const stores = new Map()
  const open = name => {
    if (!stores.has(name)) stores.set(name, new Map())
    const map = stores.get(name)
    const url = key => typeof key === 'string' ? key : key.url
    return {
      async match(key) { const hit = map.get(url(key)); return hit && new Response(hit.body.slice(), { headers: hit.headers }) },
      async put(key, response) { map.set(url(key), { body: new Uint8Array(await response.arrayBuffer()), headers: [...response.headers] }) },
      async delete(key) { return map.delete(url(key)) },
      async keys() { return [...map.keys()].map(item => ({ url: item })) },
    }
  }
  return { stores, async open(name) { return open(name) }, async keys() { return [...stores.keys()] }, async delete(name) { return stores.delete(name) } }
}
const DISC = '/disc.iso?romv=1'
const urls = ['https://a.test' + DISC, 'https://b.test' + DISC]
const BLOCK = 8
function setup(fetch, { caches, hot, localBytes = 1 << 30, cacheBytes } = {}) {
  const context = { Map, Set, Number, String, Uint8Array, Int32Array, SharedArrayBuffer, Atomics, URL, Response, TextEncoder, AbortController,
    setTimeout, clearTimeout, fetch, caches, crypto: webcrypto, navigator: {}, postMessage() {} }
  context.self = context
  vm.runInNewContext(source, context)
  const port = { messages: [], postMessage(message) { this.messages.push(message) } }
  context.onmessage({ data: { cmd: 'configure', urls, total: 1000, localBytes, cacheBytes, hot: hot && { blockBytes: BLOCK, ...hot } } })
  context.onmessage({ data: { cmd: 'connect', port } })
  let id = 0
  return {
    demand(block, extra = {}) {
      const start = block * BLOCK
      const job = { type: 'fetch', id: 'd' + ++id, key: 'k' + id, url: urls[0], start, end: start + BLOCK - 1, total: 1000, sendValidators: false,
        priority: 'demand', bytes: new SharedArrayBuffer(BLOCK), state: new SharedArrayBuffer(1024), ...extra }
      port.onmessage({ data: job })
      return job
    },
    stats() { port.onmessage({ data: { type: 'stats' } }); return port.messages.filter(m => m.type === 'stats').at(-1).stats },
  }
}
const status = job => Atomics.load(new Int32Array(job.state), 0)
const startOf = init => Number(/bytes=(\d+)-/.exec(init.headers.Range)[1])
/** gate(start) 返回 Promise 时，第二段正文等它；用来停在半路。 */
function server(log, gate = () => null) {
  return async (url, init) => {
    const start = startOf(init), end = Number(/-(\d+)$/.exec(init.headers.Range)[1])
    log.push(start / BLOCK)
    const headers = { 'content-range': `bytes ${start}-${end}/1000`, etag: '"v1"' }
    let step = 0
    return { status: 206, headers: { get: name => headers[name] ?? null }, body: { getReader: () => ({
      async read() {
        const from = start + step * 2
        if (from > end) return { done: true }
const held = step === 1 && gate(start)
        if (held) await Promise.race([held, new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))))])
        if (init.signal.aborted) throw new Error('aborted')
        step++
        return { done: false, value: Uint8Array.from({ length: Math.min(2, end - from + 1) }, (_, i) => from + i) }
      }, async cancel() {},
    }) } }
  }
}
const expected = block => Array.from({ length: BLOCK }, (_, i) => block * BLOCK + i)
const bytes = job => [...new Uint8Array(job.bytes)]

{
  const log = []
  const broker = setup(server(log), { hot: { boot: 2, blocks: [0, 50, 7, 9] } })
  await wait(() => log.length === 2)
  await sleep(30)
  assert.deepEqual(log, [0, 50], '核心开始读盘前只取开局必读的块')
  const first = broker.demand(0)
  assert.equal(status(first), 1, '清单里的块已在内存，立即交付')
  assert.deepEqual(bytes(first), expected(0))
  await wait(() => log.length === 4)
  assert.deepEqual(log, [0, 50, 7, 9], '开始读盘后按录制顺序取完')
  await wait(() => broker.stats().cachedBlocks === 4)
  // 首次请求不带 If-Match，之后核心会带上；两种请求必须命中同一份。
  assert.equal(status(broker.demand(7, { ifMatch: '"v1"' })), 1)
  assert.equal(status(broker.demand(9, { ifMatch: '"v2"' })), 2, '版本不符不能交付缓存里的字节')
}
{
  // 热点下到一半，游戏要了清单外的块：热点暂停让路，之后从断点续传。
  const log = []
  let open
  const gate = new Promise(resolve => { open = resolve })
  let blocked = true
  const broker = setup(server(log, start => start === 16 && blocked ? gate : null), { hot: { boot: 1, blocks: [2] } })
  await wait(() => log.length === 1)
  await sleep(10)
  const demand = broker.demand(30)
  blocked = false
  await wait(() => status(demand) === 1)
  await wait(() => log.length === 3)
  assert.deepEqual(log, [2, 30, 2.25], '让路后只补没收到的字节')
  open()
  await wait(() => broker.stats().cachedBlocks === 2)
  assert.equal(broker.stats().hotPauses, 1)
  assert.deepEqual(bytes(broker.demand(2)), expected(2), '续传拼出来的块必须完整')
}
{
  // 游戏要的正是下到一半的热点块：接着收，不重下。
  const log = []
  let open
  const gate = new Promise(resolve => { open = resolve })
  const broker = setup(server(log, () => gate), { hot: { boot: 1, blocks: [4] } })
  await wait(() => log.length === 1)
  const demand = broker.demand(4)
  open()
  await wait(() => status(demand) === 1)
  assert.deepEqual(log, [4])
  assert.deepEqual(bytes(demand), expected(4))
}
{
  const log = []
  const broker = setup(server(log), { hot: { boot: 0, blocks: Array.from({ length: 40 }, (_, i) => 60 + i) } })
  for (let block = 1; block <= 6; block++) { const job = broker.demand(block); await wait(() => status(job) === 1) }
  const count = log.length
  await sleep(40)
  assert.ok(log.length <= count + 1, '玩家没走录制的路线时放弃剩余清单')
}
const caches = fakeCaches()
{
  const log = []
  const broker = setup(server(log), { caches, hot: { boot: 1, blocks: [3] } })
  await wait(() => broker.stats().localWrites === 1)
  const job = broker.demand(11)
  await wait(() => status(job) === 1)
  await wait(() => broker.stats().localWrites === 2)
}
{
  const log = []
  const broker = setup(server(log), { caches, hot: { boot: 2, blocks: [3, 5] } })
  const a = broker.demand(3), b = broker.demand(11, { ifMatch: '"v1"', url: urls[1] })
  await wait(() => status(a) === 1 && status(b) === 1)
  assert.deepEqual([bytes(a), bytes(b)], [expected(3), expected(11)], '第二局从本地读，换线路也命中')
  await wait(() => log.length === 1)
  assert.deepEqual(log, [5], '本地已有的块不再下载')
}
{
  const store = caches.stores.get('8bitgo-psp-blocks-v1:' + DISC)
  const key = [...store.keys()].find(url => url.endsWith('/24-31-1000'))
  store.get(key).body[0] ^= 1
  const log = []
  const broker = setup(server(log), { caches })
  const job = broker.demand(3)
  await wait(() => status(job) === 1)
  assert.deepEqual(log, [3], '损坏的块必须重下')
  assert.deepEqual(bytes(job), expected(3))
}
{
  const old = '8bitgo-psp-blocks-v1:/disc.iso?romv=0'
  await (await caches.open(old)).put('https://psp-blocks.invalid/0-7-1000', new Response('x'))
  const broker = setup(server([]), { caches })
  await wait(() => status(broker.demand(3)) === 1)
  assert.ok(!caches.stores.has(old), '同一镜像换了 romv，旧块要清掉')
}
{
  // 预算装不下时淘汰别的镜像；自己的块不淘汰。
  const other = '8bitgo-psp-blocks-v1:/other.iso?romv=1'
  await (await caches.open(other)).put('https://psp-blocks.invalid/0-7-1000', new Response('x'))
  const broker = setup(server([]), { caches, localBytes: 6 * 1024 * 1024 })
  const job = broker.demand(3)
  await wait(() => status(job) === 1)
  assert.ok(!caches.stores.has(other), '腾地方先清最久没玩的镜像')
  assert.equal(broker.stats().localHits, 1)
}
for (const broken of [{ open: () => new Promise(() => {}), keys: () => new Promise(() => {}) }, { open: () => Promise.reject(new Error('SecurityError')) }]) {
  const log = []
  const broker = setup(server(log), { caches: broken, hot: { boot: 1, blocks: [1] } })
  const job = broker.demand(8)
  await wait(() => status(job) === 1, '缓存不可用')
  assert.deepEqual(bytes(job), expected(8), '浏览器缓存挂住或被禁用时照常从网络读')
}
console.log('✓ PSP 热点清单与本地盘块缓存：顺序、让路续传、跑偏放弃、跨局命中、损坏重下、旧版清理、预算与降级通过')
