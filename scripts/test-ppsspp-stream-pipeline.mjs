/** 验证读盘代理的续读、缓存、优先级和错误路径，使用可控的分段响应。 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../vendor/ppsspp/range-prefetch-worker.js', import.meta.url), 'utf8')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const wait = async predicate => {
  for (let i = 0; i < 1000; i++) { if (predicate()) return; await sleep(2) }
  throw new Error('读盘测试等待超时')
}
function setup(fetch) {
  const context = { Map, Set, Number, String, Uint8Array, Int32Array, SharedArrayBuffer, Atomics,
    TextEncoder, AbortController, setTimeout, clearTimeout, fetch, postMessage() {} }
  context.self = context
  vm.runInNewContext(source, context)
  const port = { messages: [], postMessage(message) { this.messages.push(message) } }
  context.onmessage({ data: { cmd: 'connect', port } })
  let id = 0
  return {
    port,
    request(start, priority = 'demand', extra = {}) {
      const job = { type: 'fetch', id: 'test:' + ++id, key: 'disc:' + start,
        url: 'https://assets.test/disc.iso?romv=123', start, end: start + 7, total: 1000,
        ifMatch: '"v1"', sendValidators: false, priority,
        bytes: new SharedArrayBuffer(8), state: new SharedArrayBuffer(1024), ...extra }
      port.onmessage({ data: job })
      return job
    },
    send(data) { port.onmessage({ data }) },
  }
}
const status = job => Atomics.load(new Int32Array(job.state), 0)
const bytes = job => [...new Uint8Array(job.bytes)]
function reply(start, { etag = '"v1"', modified = '', failAfter = -1, short = false, hold } = {}) {
  let n = 0
  return { status: 206, headers: { get: name => name === 'content-range' ? `bytes ${start}-${Math.floor(start / 8) * 8 + 7}/1000`
    : name === 'etag' ? etag : name === 'last-modified' ? modified : null }, body: { getReader() { return {
      async read() {
        if (hold) await hold
        if (n === failAfter) throw new Error('连接中断')
        if (n++ === 0) return { done: false, value: Uint8Array.from({ length: short ? 2 : Math.min(4, 8 - start % 8) }, (_, i) => start + i) }
        if (n === 2 && !short && start % 8 === 0) return { done: false, value: Uint8Array.from({ length: 4 }, (_, i) => start + 4 + i) }
        return { done: true }
      }, async cancel() {},
    } }, async cancel() {} } }
}
{
  const calls = []
  const broker = setup(async (_, init) => {
    const start = Number(/bytes=(\d+)-/.exec(init.headers.Range)[1])
    calls.push(start)
    if (calls.length === 2) throw new Error('续读连接失败')
    return reply(start, { etag: 'W/"weak"', modified: start ? 'new-date' : 'old-date', failAfter: start ? -1 : 1 })
  })
  const job = broker.request(0, 'demand', { ifMatch: '', sendValidators: true })
  await wait(() => status(job) > 0)
  assert.equal(status(job), 2, '弱 ETag 下 Last-Modified 变化也必须拒绝拼接')
  assert.deepEqual(calls, [0, 4, 4], '续读连接失败只重试剩余范围')
}
{
  let calls = 0
  const broker = setup(async (_, init) => {
    calls++
    const start = Number(/bytes=(\d+)-/.exec(init.headers.Range)[1])
    return reply(start, { etag: '', modified: '' })
  })
  const first = broker.request(0, 'demand', { ifMatch: '', sendValidators: false })
  await wait(() => status(first) > 0)
  const second = broker.request(0, 'demand', { ifMatch: '', sendValidators: false })
  await wait(() => status(second) > 0)
  assert.equal(calls, 2, '缺少版本校验的响应不得跨请求缓存')
}
{
  const calls = []
  const broker = setup(async (_, init) => {
    const start = Number(/bytes=(\d+)-/.exec(init.headers.Range)[1])
    calls.push(start)
    return reply(start)
  })
  const hot = broker.request(0)
  await wait(() => status(hot) === 1)
  for (let i = 1; i <= 64; i++) {
    const cold = broker.request(i * 8, 'prefetch')
    await wait(() => status(cold) === 1)
  }
  const reread = broker.request(0)
  assert.equal(status(reread), 1, '顺序预读不能挤掉近期正式读取的热块')
  assert.equal(calls.length, 65, '回读热块应直接复用缓存')
}
{
  let calls = 0
  const broker = setup(async (_, init) => {
    calls++
    const start = Number(/bytes=(\d+)-/.exec(init.headers.Range)[1])
    return reply(start)
  })
  for (let i = 0; i < 65; i++) {
    const job = broker.request(i * 8)
    await wait(() => status(job) > 0)
    assert.equal(status(job), 1)
  }
  const recent = broker.request(64 * 8)
  assert.equal(status(recent), 1, '最近访问的块应保留')
  assert.equal(calls, 65)
  const evicted = broker.request(0)
  await wait(() => status(evicted) > 0)
  assert.equal(calls, 66, '超过块数上限时应淘汰最旧的块')
}
{
  const calls = []
  const broker = setup(async (_, init) => {
    const start = Number(/bytes=(\d+)-/.exec(init.headers.Range)[1])
    calls.push(start)
    return reply(start, { failAfter: start === 0 ? 1 : -1 })
  })
  const first = broker.request(0)
  await wait(() => status(first) > 0)
  assert.equal(status(first), 1)
  assert.deepEqual(calls, [0, 4], '断流只请求未收到的后半块')
  assert.deepEqual(bytes(first), [0,1,2,3,4,5,6,7])
  const hit = broker.request(0)
  assert.equal(status(hit), 1)
  assert.equal(Atomics.load(new Int32Array(hit.state), 1), -1)
  assert.deepEqual(bytes(hit), bytes(first))
  assert.equal(calls.length, 2, '完成块跨线程复用不再访问网络')
}
{
  const broker = setup(async (_, init) => {
    const start = Number(/bytes=(\d+)-/.exec(init.headers.Range)[1])
    return reply(start, { failAfter: start === 0 ? 1 : -1, etag: start ? '"v2"' : '"v1"' })
  })
  const job = broker.request(0)
  await wait(() => status(job) > 0)
  assert.equal(status(job), 2, '续读版本变化必须拒绝半块')
}
{
  let release
  const hold = new Promise(resolve => { release = resolve })
  const calls = []
  const broker = setup(async (_, init) => {
    const start = Number(/bytes=(\d+)-/.exec(init.headers.Range)[1])
    calls.push(start)
    return reply(start, { hold })
  })
  const jobs = [0,8,16,24,32].map(start => broker.request(start, 'prefetch'))
  const demand = broker.request(40)
  await wait(() => calls.length === 4)
  assert.deepEqual(calls, [0,8,16,40], '预读留一个槽位给正式读盘')
  broker.send({ type: 'promote', id: jobs[3].id })
  assert.equal(status(jobs[0]), 2, '第二个正式请求应抢占一个尚未完成的预读')
  release()
  await wait(() => [...jobs.slice(1), demand].every(job => status(job) === 1))
}
{
  const calls = []
  const broker = setup(async (_, init) => {
    const start = Number(/bytes=(\d+)-/.exec(init.headers.Range)[1])
    calls.push(start)
    return reply(start, { etag: 'W/"weak"', short: true })
  })
  const job = broker.request(0, 'demand', { ifMatch: '', sendValidators: true })
  await wait(() => status(job) > 0)
  assert.equal(status(job), 2)
  assert.deepEqual(calls, [0], '没有可用版本的短响应不能续读')
}
// 以下是多线路：同一份钉了 romv 的镜像，坏线路换掉、慢线路对冲、外链不混用。
function multi(fetch, { urls = ['https://a.test/disc.iso?romv=1', 'https://b.test/disc.iso?romv=1'], idleFill = false } = {}) {
  const context = { Map, Set, Number, String, Uint8Array, Int32Array, SharedArrayBuffer, Atomics, URL,
    TextEncoder, AbortController, setTimeout, clearTimeout, fetch, postMessage() {} }
  context.self = context
  vm.runInNewContext(source, context)
  context.onmessage({ data: { cmd: 'configure', urls, idleFill } })
  const port = { messages: [], postMessage(message) { this.messages.push(message) } }
  context.onmessage({ data: { cmd: 'connect', port } })
  let id = 0
  return {
    request(start, extra = {}) {
      const job = { type: 'fetch', id: 'multi:' + ++id, key: 'disc:' + start, url: urls[0], start, end: start + 7, total: 1000,
        ifMatch: '"v1"', sendValidators: false, priority: 'demand',
        bytes: new SharedArrayBuffer(8), state: new SharedArrayBuffer(1024), ...extra }
      port.onmessage({ data: job })
      return job
    },
    stats() { port.onmessage({ data: { type: 'stats' } }); return port.messages.at(-1).stats },
  }
}
const startOf = init => Number(/bytes=(\d+)-/.exec(init.headers.Range)[1])
const whole = (start) => Array.from({ length: 8 }, (_, i) => start + i)
{
  const calls = []
  const broker = multi(async (url, init) => {
    calls.push(new URL(url).host)
    return url.includes('a.test') ? { status: 409, headers: { get: () => null }, body: null } : reply(startOf(init))
  })
  const first = broker.request(0)
  await wait(() => status(first) > 0)
  assert.equal(status(first), 1, '主线路回 409 时必须换备用线路，不能交回核心卡住')
  assert.deepEqual(bytes(first), whole(0))
  const second = broker.request(8)
  await wait(() => status(second) > 0)
  assert.deepEqual(calls, ['a.test', 'b.test', 'b.test'], '坏线路熔断后，后面的块不再先撞它')
}
{
  const calls = []
  const broker = multi((url, init) => {
    calls.push(new URL(url).host + ':' + startOf(init))
    if (url.includes('b.test')) return Promise.resolve(reply(startOf(init)))
    // 主线路给出前 4 字节后卡死，直到被中止
    let n = 0
    const response = reply(startOf(init))
    response.body.getReader = () => ({ read: () => n++ ? new Promise((_, reject) =>
      init.signal.addEventListener('abort', () => reject(new Error('aborted')))) : Promise.resolve({ done: false, value: Uint8Array.from([0, 1, 2, 3]) }),
      async cancel() {} })
    return Promise.resolve(response)
  })
  const job = broker.request(0)
  await wait(() => status(job) > 0)
  assert.equal(status(job), 1, '正文卡住的正式读盘必须由另一条线路救回')
  assert.deepEqual(calls, ['a.test:0', 'b.test:4'], '对冲只取还没收到的字节')
  assert.deepEqual(bytes(job), whole(0))
  assert.equal(broker.stats().hedgeWins, 1)
}
{
  const broker = multi(async (url, init) => url.includes('a.test')
    ? reply(startOf(init), { failAfter: 1 }) : reply(startOf(init), { etag: '"v2"' }))
  const job = broker.request(0)
  await wait(() => status(job) > 0)
  assert.equal(status(job), 2, '备用线路的镜像版本不同时不得拼接')
}
{
  for (const urls of [['https://a.test/disc.iso', 'https://b.test/disc.iso'], ['https://a.test/disc.iso?romv=1', 'https://b.test/other.iso?romv=1']]) {
    const calls = []
    const broker = multi(async (url) => { calls.push(new URL(url).host); return { status: 500, headers: { get: () => null }, body: null } }, { urls })
    const job = broker.request(0)
    await wait(() => status(job) > 0)
    assert.equal(status(job), 2)
    assert.deepEqual(calls, ['a.test'], '没有 romv 或路径不同的地址不算同一份镜像，不能换过去')
  }
}
{
  const calls = []
  const broker = multi(async (_, init) => { calls.push(startOf(init)); return reply(startOf(init)) }, { idleFill: true })
  const job = broker.request(80)
  await wait(() => status(job) > 0)
  await sleep(300)
  assert.deepEqual(calls, [80], '刚读完盘时不能立刻占用带宽')
  await wait(() => calls.length > 1)
  assert.equal(calls[1], 88, '空闲后先取紧邻的下一块')
  const hit = broker.request(88)
  await wait(() => status(hit) > 0)
  assert.deepEqual(bytes(hit), whole(88))
  assert.equal(calls.filter(start => start === 88).length, 1, '空闲预取的块要能直接交付')
}
{
  // 两条线路都不给响应头时必须试到第三条；下一块直接走它，不再从慢线路开始。
  const calls = []
  const broker = multi((url, init) => {
    calls.push(new URL(url).host)
    return url.includes('c.test') ? Promise.resolve(reply(startOf(init)))
      : new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))))
  }, { urls: ['a', 'b', 'c'].map(name => `https://${name}.test/disc.iso?romv=1`) })
  const first = broker.request(0)
  for (let i = 0; i < 5 && status(first) < 1; i++) await sleep(1000)
  assert.equal(status(first), 1, '前两条线路都卡住时必须试第三条')
  const second = broker.request(8)
  await wait(() => status(second) > 0)
  assert.deepEqual(calls, ['a.test', 'b.test', 'c.test', 'c.test'], '输掉的慢线路要记住，后面的块不再先等它')
}
console.log('✓ PSP 多线路：坏线路熔断、慢块对冲续取、版本隔离、外链不混用和空闲预取通过')
console.log('✓ PSP 读盘续传、版本变化、完成块复用和正式读取优先级通过')
