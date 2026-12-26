import assert from 'node:assert/strict'
import { canStreamPsxChd, preparePsxRangeDisc, PSX_RANGE_BYTES } from '../src/emulator/psxRangeDisc.ts'
import { psxReadAheadDepth } from '../src/emulator/psxStreamBroker.ts'
import { isInlineIsolatedPlatform } from '../shared/inline-isolated-platforms.js'
import { staticCacheHeaders } from '../server/src/cache.js'

assert(isInlineIsolatedPlatform('psx'), 'PS1 详情页必须启用跨源隔离')
assert.equal(psxReadAheadDepth(-1, 0, 3), 3)
assert.equal(psxReadAheadDepth(0, 100, 3), 1)
assert.equal(psxReadAheadDepth(100, 8, 1), 0)
assert.equal(psxReadAheadDepth(8, 9, 0), 1)
assert.equal(psxReadAheadDepth(9, 10, 1), 2)
assert.equal(psxReadAheadDepth(10, 11, 2), 3)
const workerHeaders = new Map()
staticCacheHeaders({ setHeader: (name, value) => workerHeaders.set(name, value) }, '/psx-stream/worker.js')
assert.equal(workerHeaders.get('Cross-Origin-Embedder-Policy'), 'require-corp')
assert.equal(workerHeaders.get('Cross-Origin-Resource-Policy'), 'same-origin')

const version = '1234567890abcdef1234567890abcdef'
const url = `https://assets.8bitgo.com/roms/psx/test.chd?romv=${version}`
const disc = new Uint8Array(PSX_RANGE_BYTES * 5 + 113)
for (let i = 0; i < disc.length; i++) disc[i] = i % 251
disc.set(new TextEncoder().encode('MComprHD'), 0)
new DataView(disc.buffer).setUint32(12, 5)
const requests = []

function fakeResponse(start, end, status = 206, etag = `"${version}"`) {
  const bytes = disc.subarray(start, end + 1)
  return new Response(bytes, {
    status,
    headers: {
      'Content-Range': `bytes ${start}-${end}/${disc.length}`,
      ETag: etag,
    },
  })
}
const fetcher = async (_url, init) => {
  assert.equal(init.headers['If-Match'], undefined, '固定版本请求无需跨域条件头')
  const match = /^bytes=(\d+)-(\d+)$/.exec(init.headers.Range)
  assert(match)
  const start = Number(match[1]); const end = Number(match[2])
  requests.push([start, end])
  return fakeResponse(start, end)
}

assert(canStreamPsxChd('psx', url))
assert(!canStreamPsxChd('psx', 'https://assets.8bitgo.com/roms/psx/test.chd'))
assert(!canStreamPsxChd('psx', url.replace('.chd', '.chd.8bg')))
assert(!canStreamPsxChd('psp', url))

const controller = new AbortController()
const range = await preparePsxRangeDisc(url, 'test.chd', controller.signal, fetcher)
assert.equal(range.size, disc.length)
assert.equal(range.startupBytes, PSX_RANGE_BYTES + 113)
assert.deepEqual(requests[0], [0, PSX_RANGE_BYTES - 1])
assert.deepEqual(requests[1], [PSX_RANGE_BYTES * 5, disc.length - 1])

let node
const sharedStreamOps = { read: () => 77, write: () => 88 }
class FakeXhr {
  headers = {}
  status = 0
  open(method, requestUrl, async) {
    assert.equal(method, 'GET')
    assert.equal(requestUrl, url)
    assert.equal(async, false)
  }
  overrideMimeType(value) { assert.match(value, /x-user-defined/) }
  setRequestHeader(name, value) { this.headers[name] = value }
  send() {
    const match = /^bytes=(\d+)-(\d+)$/.exec(this.headers.Range)
    assert(match)
    assert.equal(this.headers['If-Match'], undefined, '固定版本同步回退也可复用已预读的响应')
    this.start = Number(match[1]); this.end = Number(match[2])
    this.status = 206
    this.responseText = Buffer.from(disc.subarray(this.start, this.end + 1)).toString('latin1')
    requests.push([this.start, this.end])
  }
  getResponseHeader(name) {
    if (name === 'Content-Range') return `bytes ${this.start}-${this.end}/${disc.length}`
    if (name === 'ETag') return `"${version}"`
    return null
  }
}
const fs = {
  writeFile(path, bytes) {
    assert.equal(path, '/test.chd')
    assert.equal(bytes.length, 0)
    node = { usedBytes: 0, stream_ops: sharedStreamOps }
  },
  lookupPath(path) { assert.equal(path, '/test.chd'); return { node } },
}
// 同步读盘的 XHR 构造器由播放器外层窗口注入，不能从 sandbox iframe 取。
range.install(fs, FakeXhr)
assert.equal(node.usedBytes, disc.length)
assert.notEqual(node.stream_ops, sharedStreamOps)
assert.equal(sharedStreamOps.read(), 77, 'BIOS 与存档必须保留共享文件读取方法')
assert.equal(node.stream_ops.write(), 88)
const out = new Uint8Array(2048)
assert.equal(node.stream_ops.read({}, out, 0, out.length, PSX_RANGE_BYTES * 4 + 7), out.length)
assert.deepEqual(out, disc.subarray(PSX_RANGE_BYTES * 4 + 7, PSX_RANGE_BYTES * 4 + 7 + out.length))
assert(requests.some(([start]) => start === PSX_RANGE_BYTES * 4))
assert.throws(() => node.stream_ops.read({}, new Uint8Array(1), 0, 17 * 1024 * 1024, 0), /异常大/)
range.dispose()

let transientAttempts = 0
const retriedRange = await preparePsxRangeDisc(url, 'retry.chd', new AbortController().signal,
  async (_url, init) => {
    transientAttempts++
    assert.equal(init.headers.Range, `bytes=0-${PSX_RANGE_BYTES - 1}`)
    if (transientAttempts === 1) throw new TypeError('Failed to fetch')
    return fakeResponse(0, PSX_RANGE_BYTES - 1)
  }, undefined, { includeTail: false, prefetch: false })
assert.equal(transientAttempts, 2, 'CDN HTTP/2 断流重试一次后继续流式开局')
retriedRange.dispose()

const resumeRanges = []
const resumed = await preparePsxRangeDisc(url, 'resume.chd', new AbortController().signal,
  async (_url, init) => {
    const [, from, end] = /^bytes=(\d+)-(\d+)$/.exec(init.headers.Range)
    resumeRanges.push(+from)
    if (resumeRanges.length > 1) return fakeResponse(+from, +end)
    let sent = false
    return new Response(new ReadableStream({
      pull(stream) {
        if (sent) stream.error(new TypeError('connection closed'))
        else { sent = true; stream.enqueue(disc.subarray(0, 65536)) }
      },
    }, { highWaterMark: 0 }), {
      status: 206,
      headers: { 'Content-Range': `bytes 0-${end}/${disc.length}`, ETag: `"${version}"` },
    })
  }, undefined, { includeTail: false, prefetch: false })
assert.deepEqual(resumeRanges, [0, 65536], '断流应从已接收字节继续')
assert.deepEqual(resumed.head, disc.subarray(0, 32))
resumed.dispose()

// CHD 映射表不保证位于最后一个分片，跨块的映射表也应完整预热。
const mappedDisc = new Uint8Array(PSX_RANGE_BYTES * 4)
mappedDisc.set(disc.subarray(0, 32))
const mappedHeader = new DataView(mappedDisc.buffer)
mappedHeader.setBigUint64(40, BigInt(PSX_RANGE_BYTES * 2 - 32))
mappedHeader.setUint32(PSX_RANGE_BYTES * 2 - 32, 128)
mappedHeader.setBigUint64(48, BigInt(PSX_RANGE_BYTES * 3 + 20))
const mapRequests = []
const mapped = await preparePsxRangeDisc(url, 'mapped.chd', new AbortController().signal,
  async (_url, init) => {
    const [, from, end] = /^bytes=(\d+)-(\d+)$/.exec(init.headers.Range)
    mapRequests.push({ from: +from, priority: init.priority })
    return new Response(mappedDisc.subarray(+from, +end + 1), { status: 206,
      headers: { 'Content-Range': `bytes ${from}-${end}/${mappedDisc.length}`, ETag: `"${version}"` } })
  }, undefined, { includeTail: false, prefetch: false })
await Promise.all([mapped.warmDirectory(), mapped.warmDirectory()])
assert.deepEqual(mapRequests.map(r => r.from), [0, PSX_RANGE_BYTES, PSX_RANGE_BYTES * 2, PSX_RANGE_BYTES * 3])
assert.equal(mapRequests[1].priority, 'low')
mapped.dispose()

const fatalMessages = []
class FaultyXhr extends FakeXhr {
  send() { throw new Error('network offline') }
}
const failedRange = await preparePsxRangeDisc(url, 'test.chd', new AbortController().signal, fetcher,
  (message) => fatalMessages.push(message))
let failedNode
failedRange.install({
  writeFile() { failedNode = { usedBytes: 0, stream_ops: sharedStreamOps } },
  lookupPath() { return { node: failedNode } },
}, FaultyXhr)
assert.throws(() => failedNode.stream_ops.read({}, new Uint8Array(1), 0, 1, PSX_RANGE_BYTES * 4), /读盘失败.*network offline/)
await Promise.resolve()
assert.equal(fatalMessages.length, 1)
assert.match(fatalMessages[0], /network offline/)
assert.throws(() => failedNode.stream_ops.read({}, new Uint8Array(1), 0, 1, 0), /会话已结束/)
failedRange.dispose()

await assert.rejects(
  () => preparePsxRangeDisc(url, 'test.chd', new AbortController().signal,
    async () => fakeResponse(0, PSX_RANGE_BYTES - 1, 200)),
  /Range/,
)
await assert.rejects(
  () => preparePsxRangeDisc(url, 'test.chd', new AbortController().signal,
    async () => fakeResponse(0, PSX_RANGE_BYTES - 1, 206, '"other"')),
  /换版/,
)
await assert.rejects(
  () => preparePsxRangeDisc(url, 'test.chd', new AbortController().signal,
    async () => fakeResponse(0, PSX_RANGE_BYTES - 1, 206, `W/"${version}"`)),
  /换版/,
)
await assert.rejects(
  () => preparePsxRangeDisc(url, 'test.chd', new AbortController().signal,
    async () => new Response(disc.subarray(0, PSX_RANGE_BYTES), {
      status: 206,
      headers: { 'Content-Range': `bytes 0-${PSX_RANGE_BYTES - 1}/${disc.length}` },
    })),
  /换版/,
)
await assert.rejects(
  () => preparePsxRangeDisc(url, 'test.chd', new AbortController().signal,
    async () => new Response(disc.subarray(0, PSX_RANGE_BYTES), {
      status: 206,
      headers: {
        'Content-Range': `bytes 0-${PSX_RANGE_BYTES - 1}/${disc.length}`,
        'Content-Length': String(PSX_RANGE_BYTES + 1),
        ETag: `"${version}"`,
      },
    })),
  /长度不符/,
)
await assert.rejects(
  () => preparePsxRangeDisc(url, 'test.chd', new AbortController().signal,
    async () => new Response(new ReadableStream({
      start(stream) { stream.enqueue(disc.subarray(0, PSX_RANGE_BYTES)); stream.enqueue(new Uint8Array([1])); stream.close() },
    }), {
      status: 206,
      headers: { 'Content-Range': `bytes 0-${PSX_RANGE_BYTES - 1}/${disc.length}`, ETag: `"${version}"` },
    })),
  /超过请求长度/,
)
await assert.rejects(
  () => preparePsxRangeDisc(url, 'test.chd', new AbortController().signal,
    async (_url, init) => {
      const [, from, end] = /^bytes=(\d+)-(\d+)$/.exec(init.headers.Range)
      // 每次都少最后一个字节，续传也无法完成时必须报错。
      return new Response(disc.subarray(+from, +end), {
        status: 206,
        headers: { 'Content-Range': `bytes ${from}-${end}/${disc.length}`, ETag: `"${version}"` },
      })
    }),
  /长度不符/,
)
console.log('✅ PS1 CHD Range 校验、分片读盘、预缓存边界与整包回退条件通过')
