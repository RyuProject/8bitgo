/** 小块读取：急用的一段先交付、从急用处开始下、剩余部分让路续传、提前量与丢弃。 */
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
const MB = 1024 * 1024, BLOCK = 2 * MB, PIECE = 256 * 1024, TOTAL = 20 * MB + 12345
const url = 'https://a.test/disc.chd?romv=1'
const byteAt = position => (position * 31 + (position >>> 13)) & 255
const slice = (from, to) => Uint8Array.from({ length: to - from + 1 }, (_, i) => byteAt(from + i))

function fakeCaches() {
  const stores = new Map()
  return { stores, async keys() { return [...stores.keys()] }, async delete(name) { return stores.delete(name) }, async open(name) {
    if (!stores.has(name)) stores.set(name, new Map())
    const map = stores.get(name)
    return {
      async match(key) { const hit = map.get(key); return hit && new Response(hit.body.slice(), { headers: hit.headers }) },
      async put(key, response) { map.set(key, { body: new Uint8Array(await response.arrayBuffer()), headers: [...response.headers] }) },
      async delete(key) { return map.delete(key) },
      async keys() { return [...map.keys()].map(item => ({ url: item })) },
    }
  } }
}

/** gate(start, offset) 返回 Promise 时，正文停在那里等它。 */
function setup(gate = () => null, caches, headers = () => null) {
  const log = []
  let httpLock = Promise.resolve()
  const fetch = async (_, init) => {
    const [, start, end] = /bytes=(\d+)-(\d+)/.exec(init.headers.Range).map(Number)
    const entry = { start, end, sent: 0, aborted: false }
    log.push(entry)
    // 照浏览器的规矩来：走 HTTP 缓存的同址请求，要等前一个拿到响应头才能发出。
    if (init.cache !== 'no-store') { const before = httpLock; let release; httpLock = new Promise(f => { release = f }); await before; entry.release = release }
    const held = headers(start)
    if (held) await Promise.race([held, new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))))]).finally(() => entry.release?.())
    entry.release?.()
    init.signal.addEventListener('abort', () => { entry.aborted = true })
    const values = { 'content-range': `bytes ${start}-${end}/${TOTAL}`, etag: '"v1"' }
    return { status: 206, headers: { get: name => values[name] ?? null }, body: { getReader: () => ({
      async read() {
        const at = start + entry.sent
        if (at > end) return { done: true }
        const held = gate(start, entry.sent)
        if (held) await Promise.race([held, new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))))])
        if (init.signal.aborted) throw new Error('aborted')
        const to = Math.min(end, at + 128 * 1024 - 1)
        entry.sent += to - at + 1
        return { done: false, value: slice(at, to) }
      }, async cancel() {},
    }) } }
  }
  const context = { Map, Set, Number, String, Array, Uint8Array, Int32Array, SharedArrayBuffer, Atomics, URL, Response, TextEncoder, AbortController,
    setTimeout, clearTimeout, fetch, caches, crypto: webcrypto, navigator: {}, postMessage() {} }
  context.self = context
  vm.runInNewContext(source, context)
  const port = { messages: [], postMessage(message) { this.messages.push(message) } }
  context.onmessage({ data: { cmd: 'configure', urls: [url], total: TOTAL, localBytes: caches ? 1 << 30 : 0 } })
  context.onmessage({ data: { cmd: 'connect', port } })
  let id = 0
  return {
    log,
    need(position, until) {
      const start = Math.floor(position / BLOCK) * BLOCK
      const needStart = Math.floor(position / PIECE) * PIECE, needEnd = Math.min(TOTAL, needStart + PIECE) - 1
      const job = { type: 'fetch', priority: 'demand', id: 'n' + ++id, key: 'k' + start, url, start, end: Math.min(TOTAL, start + BLOCK) - 1, total: TOTAL,
        needStart, needEnd, until, sendValidators: false, bytes: new SharedArrayBuffer(needEnd - needStart + 1), state: new SharedArrayBuffer(1024), progress: new SharedArrayBuffer(8) }
      port.onmessage({ data: job })
      return job
    },
    ahead(blocks, extent = false) { port.onmessage({ data: { type: 'ahead', url, total: TOTAL, size: BLOCK, blocks: blocks.map(block => block * BLOCK), extent } }) },
    stats() { port.onmessage({ data: { type: 'stats' } }); return port.messages.filter(m => m.type === 'stats').at(-1).stats },
  }
}
const status = job => Atomics.load(new Int32Array(job.state), 0)
const exact = job => assert.deepEqual(Buffer.from(new Uint8Array(job.bytes)), Buffer.from(slice(job.needStart, job.needEnd)))

{
  // 块首的一段到齐就交付，不等整块；同一块后面的段接着交付，总共只下一遍。
  let release
  const hold = new Promise(resolve => { release = resolve })
  const broker = setup((start, sent) => sent === PIECE * 2 ? hold : null)
  const first = broker.need(0)
  await wait(() => status(first) === 1, '第一段')
  exact(first)
  const second = broker.need(PIECE)
  await wait(() => status(second) === 1, '第二段')
  exact(second)
  const third = broker.need(PIECE * 2)
  await sleep(20)
  assert.equal(status(third), -1, '还没下到的段不能交付')
  release()
  await wait(() => status(third) === 1)
  exact(third)
  const again = broker.need(BLOCK - 1)
  await wait(() => status(again) === 1)
  exact(again)
  assert.equal(broker.log.length, 1)
}
{
  // 急用处离块首远且没有测过速：从急用处开始下，再补前半块；拼出来的整块逐字节正确。
  const broker = setup()
  const job = broker.need(BLOCK + MB + 5)
  await wait(() => status(job) === 1)
  exact(job)
  assert.equal(broker.log[0].start, BLOCK + MB)
  assert.equal(broker.log[0].end, 2 * BLOCK - 1)
  await wait(() => broker.log.length === 2 && broker.stats().active === 0)
  assert.deepEqual([broker.log[1].start, broker.log[1].end], [BLOCK, BLOCK + MB - 1])
  for (let at = BLOCK; at < 2 * BLOCK; at += PIECE) { const piece = broker.need(at); assert.equal(status(piece), 1); exact(piece) }
  assert.equal(broker.log.length, 2, '整块已在代理里，不再下载')
}
{
  // 已交付后剩下的半块要给新的正式读盘让路，之后从断点续，字节不重下。
  let release
  const hold = new Promise(resolve => { release = resolve })
  const broker = setup((start, sent) => start === 0 && sent === PIECE ? hold : null)
  const first = broker.need(0)
  await wait(() => status(first) === 1)
  const other = broker.need(4 * BLOCK)
  await wait(() => status(other) === 1)
  exact(other)
  assert.equal(broker.log[0].aborted, true, '后台剩余部分没有让路')
  release()
  await wait(() => broker.stats().active === 0 && broker.log.length >= 3)
  assert.equal(broker.log.at(-1).start, PIECE, '没有从断点续')
  const rest = broker.need(BLOCK - PIECE)
  assert.equal(status(rest), 1)
  exact(rest)
}
{
  // 一次连续读取没完之前，交付了第一段也不给别的下载让路。
  let release
  const hold = new Promise(resolve => { release = resolve })
  const broker = setup((start, sent) => start === 0 && sent === PIECE ? hold : null)
  const first = broker.need(0, MB)
  await wait(() => status(first) === 1)
  const other = broker.need(4 * BLOCK)
  await wait(() => status(other) === 1)
  assert.equal(broker.log[0].aborted, false, '连续读取被打断')
  release()
  const next = broker.need(PIECE, MB)
  await wait(() => status(next) === 1)
  exact(next)
  await wait(() => broker.stats().active === 0)
  assert.equal(broker.log.filter(entry => entry.start < BLOCK).length, 1)
}
{
  // 读盘范围已知时后面的块立即开下；猜测的提前量在远处寻道后丢弃；最后一块不足 2 MiB 也正确。
  const broker = setup()
  broker.ahead([1, 2], true)
  await wait(() => broker.log.length === 2)
  const inside = broker.need(2 * BLOCK + PIECE)
  await wait(() => status(inside) === 1)
  exact(inside)
  const last = broker.need(TOTAL - 1)
  await wait(() => status(last) === 1)
  exact(last)
  assert.equal(last.bytes.byteLength, 12345)
  broker.ahead([1, 99, -1, 1.5])
  await wait(() => broker.stats().active === 0)
  assert.equal(broker.stats().failures, 0)
}
{
  // 先读块中间、后半段还在后台下时急要块首：立刻改道，不等后半段；已收的字节不重下。
  let release
  const hold = new Promise(resolve => { release = resolve })
  const broker = setup((start, sent) => start === BLOCK + MB && sent === PIECE + 128 * 1024 && !broker.released ? hold : null)
  const middle = broker.need(BLOCK + MB)
  await wait(() => status(middle) === 1)
  await sleep(10)
  const front = broker.need(BLOCK)
  setTimeout(() => { broker.released = true; release() }, 10)
  await wait(() => status(front) === 1)
  exact(front)
  assert.ok(broker.log[0].sent < MB - 128 * 1024, '没有放弃后半段')
  assert.equal(broker.log[1].start, BLOCK)
  await wait(() => broker.stats().active === 0)
  for (let at = BLOCK; at < 2 * BLOCK; at += PIECE) { const piece = broker.need(at); assert.equal(status(piece), 1); exact(piece) }
  assert.ok(broker.log.reduce((sum, entry) => sum + entry.sent, 0) <= BLOCK + 256 * 1024, '已收的字节重下了')
}
{
  // 没下完的半块存进本地缓存，下一局只补缺的；整块补齐后半块条目删掉。损坏的半块当没有。
  for (const corrupt of [false, true]) {
    const caches = fakeCaches()
    const never = new Promise(() => {})
    const before = setup((start, sent) => start === 0 && sent === PIECE ? never : start === 4 * BLOCK && sent === PIECE ? never : null, caches)
    await sleep(20)
    const first = before.need(0)
    await wait(() => status(first) === 1)
    const other = before.need(4 * BLOCK)
    await wait(() => status(other) === 1)
    const store = () => [...caches.stores].find(([name]) => name.includes('disc.chd?romv'))[1]
    await wait(() => [...store().keys()].some(key => key.endsWith('.part')), '半块没有存')
    const key = [...store().keys()].find(item => item.endsWith('.part'))
    if (corrupt) store().get(key).body[3] ^= 1
    const after = setup(() => null, caches)
    await sleep(20)
    const again = after.need(0)
    await wait(() => status(again) === 1)
    exact(again)
    await wait(() => after.stats().active === 0)
    assert.equal(after.log[0].start, corrupt ? 0 : PIECE)
    await wait(() => store().has(key.slice(0, -5)) && !store().has(key), '整块没有替换半块')
    for (let at = 0; at < BLOCK; at += PIECE) { const piece = after.need(at); assert.equal(status(piece), 1); exact(piece) }
  }
}
{
  // 越界或长度不符的小段请求直接拒绝。
  const broker = setup()
  const job = broker.need(0)
  await wait(() => status(job) === 1)
  assert.equal(broker.stats().early, 1)
}
for (const withLocal of [false, true]) {
  // 《第三次生日》黑屏：后台下载的首包一直不来时，正式读盘必须照样发出去，不能在 HTTP 缓存里排队。
  const broker = setup(() => null, withLocal ? fakeCaches() : undefined, start => start === 6 * BLOCK ? new Promise(() => {}) : null)
  await sleep(20)
  broker.ahead([6])
  await wait(() => broker.log.length === 1)
  const job = broker.need(3 * BLOCK)
  await wait(() => status(job) === 1, '正式读盘被卡住的后台下载堵住')
  exact(job)
}
console.log('✓ PSP 小块读取：先交付急用段、从急用处开始、让路续传、提前量和块尾通过')
// 故意停住的下载还挂着时限定时器。
process.exit(0)
