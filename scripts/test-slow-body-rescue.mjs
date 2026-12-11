// 引擎直取的 ROM / BIOS 正文滴流时换线接着下（src/emulator/slowBodyRescue.ts）。
// 2026-11-30 诊断 #4475《拳皇 2003》：neogeo.zip 在 download.8bitgo.com 上 23KB/s，120 秒看门狗先报超时。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { rescueSlowBody, isMatchingContinuation, isMatchingFullReplacement, keepAbortLinkedUntilBodySettles } from '../src/emulator/slowBodyRescue.ts'

let failed = 0
const check = async (name, fn) => {
  try {
    await fn()
    console.log(`  ✅ ${name}`)
  } catch (error) {
    failed++
    console.error(`  ❌ ${name}\n     ${error.stack ?? error.message}`)
  }
}
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const TOTAL = 4096
const bytes = Uint8Array.from({ length: TOTAL }, (_, i) => (i * 7 + 3) & 255)

/** 每 pieceDelay 毫秒吐 step 字节，可取消 */
function trickle(from, step, pieceDelay, log = {}) {
  let at = from
  return new ReadableStream({
    async pull(controller) {
      await delay(pieceDelay)
      if (log.cancelled) return
      if (at >= TOTAL) return controller.close()
      controller.enqueue(bytes.slice(at, Math.min(TOTAL, at + step)))
      at += step
    },
    cancel() { log.cancelled = true },
  })
}
const continuation = (offset, { etag = '"v1"', start = offset, encoding } = {}) => new Response(trickle(offset, 1024, 1), {
  status: 206,
  headers: {
    'content-range': `bytes ${start}-${TOTAL - 1}/${TOTAL}`,
    ...(etag ? { etag } : {}),
    ...(encoding ? { 'content-encoding': encoding } : {}),
  },
})
const readAll = async (stream) => new Uint8Array(await new Response(stream).arrayBuffer())
const fast = { minElapsedMs: 30, minRemainingMs: 50, pollMs: 10, maxRate: 1_000_000 }

await check('原线路几乎不动：换到备用线路接着下，字节完整、原请求被取消', async () => {
  const log = {}
  const offsets = []
  const started = Date.now()
  const out = rescueSlowBody(trickle(0, 16, 400, log), {
    ...fast, total: TOTAL, etag: '"v1"',
    openAlternate: async (offset) => { offsets.push(offset); return continuation(offset) },
  })
  const got = await readAll(out)
  assert.deepEqual(got, bytes)
  assert.equal(offsets.length, 1, '只换一次线路')
  assert.equal(log.cancelled, true, '原请求被取消，不会两条线路都下完')
  assert.ok(Date.now() - started < 2000, `不必等原线路的约 100 秒（实际 ${Date.now() - started}ms）`)
})

await check('边缘响应不暴露总长且一个字节都没到：改用备用线路整份取回', async () => {
  let cancelled = false
  let offsets = []
  const stalled = new ReadableStream({ cancel() { cancelled = true } })
  const out = rescueSlowBody(stalled, {
    ...fast,
    total: 0,
    openAlternate: async (offset, _signal, expected) => {
      offsets.push([offset, expected])
      return new Response(bytes.slice(), { status: 200 })
    },
  })
  assert.deepEqual(await readAll(out), bytes)
  assert.deepEqual(offsets, [[0, undefined]], '总长未知时只能从零字节开始整份替换')
  assert.equal(cancelled, true, '替代后应取消一直无数据的原响应')
})

await check('总长等清单补齐后：无 Content-Length 也能安全 Range 续传', async () => {
  const offsets = []
  const out = rescueSlowBody(trickle(0, 16, 400), {
    ...fast,
    total: 0,
    expected: async () => ({ total: TOTAL, etag: '"v1"' }),
    openAlternate: async (offset, _signal, expected) => {
      offsets.push([offset, expected])
      return continuation(offset, { etag: expected?.etag })
    },
  })
  assert.deepEqual(await readAll(out), bytes)
  assert.equal(offsets.length, 1)
  assert.equal(offsets[0][1].total, TOTAL)
})

await check('速度正常：不问备用线路', async () => {
  let asked = 0
  const out = rescueSlowBody(trickle(0, 512, 5), {
    total: TOTAL, minElapsedMs: 20, minRemainingMs: 10_000, pollMs: 5,
    openAlternate: async () => { asked++; return null },
  })
  assert.deepEqual(await readAll(out), bytes)
  assert.equal(asked, 0)
})

await check('备用线路版本 / 起点 / 编码对不上：不接，继续原线路下完', async () => {
  for (const bad of [{ etag: '"v2"' }, { etag: null }, { start: 0 }, { encoding: 'gzip' }]) {
    let asked = 0
    const out = rescueSlowBody(trickle(0, 512, 40), {
      ...fast, total: TOTAL, etag: '"v1"',
      openAlternate: async (offset) => { asked++; return continuation(offset, bad) },
    })
    assert.deepEqual(await readAll(out), bytes, JSON.stringify(bad))
    assert.equal(asked, 1, '每个响应最多尝试一次')
  }
})

await check('原响应提前结束：报截断错误，不把半份文件交给引擎', async () => {
  const short = new ReadableStream({
    start(controller) { controller.enqueue(bytes.slice(0, 100)); controller.close() },
  })
  await assert.rejects(readAll(rescueSlowBody(short, { ...fast, total: TOTAL, openAlternate: async () => null })), /截断/)
})

await check('总长未知且已交付前缀时不尝试混接不同线路', async () => {
  let asked = 0
  let released = false
  let at = 512
  const body = new ReadableStream({
    start(controller) { controller.enqueue(bytes.slice(0, at)) },
    async pull(controller) {
      if (released) return
      released = true
      await delay(100)
      controller.enqueue(bytes.slice(at))
      controller.close()
    },
  })
  const out = rescueSlowBody(body, {
    ...fast, total: 0,
    openAlternate: async () => { asked++; return new Response(bytes.slice(), { status: 200 }) },
  })
  assert.deepEqual(await readAll(out), bytes)
  assert.equal(asked, 0, '已经交付一段字节后，没有可信总长就不能整份替换或拼接')
})

await check('isMatchingContinuation：只接正好接得上的同版本 206', () => {
  assert.equal(isMatchingContinuation(continuation(100), 100, TOTAL, '"v1"'), true)
  assert.equal(isMatchingContinuation(continuation(100), 101, TOTAL, '"v1"'), false)
  assert.equal(isMatchingContinuation(new Response('x', { status: 200 }), 0, TOTAL), false)
})

await check('整份替代只接受 200，且原响应有 ETag 时必须同版', () => {
  assert.equal(isMatchingFullReplacement(new Response('x', { status: 200, headers: { etag: '"v1"' } }), '"v1"'), true)
  assert.equal(isMatchingFullReplacement(new Response('x', { status: 200, headers: { etag: '"v2"' } }), '"v1"'), false)
  assert.equal(isMatchingFullReplacement(new Response('x', { status: 206 }), null), false)
})

await check('备用正文读完或被取消后才解除上游取消监听', async () => {
  const controller = new AbortController()
  const response = new Response(new ReadableStream({ start(stream) { stream.enqueue(new Uint8Array([1])) } }))
  const linked = keepAbortLinkedUntilBodySettles(response, () => controller.abort())
  const reader = linked.body.getReader()
  assert.deepEqual((await reader.read()).value, new Uint8Array([1]))
  assert.equal(controller.signal.aborted, false, '正文未结束时仍应保留关联')
  await reader.cancel()
  assert.equal(controller.signal.aborted, true, '玩家取消时应传到备用线路')
})

await check('接线：emulatorjs 适配器在引擎直取的整份 ROM / BIOS 上套救援，校验期间也有心跳', () => {
  const src = readFileSync(new URL('../src/emulator/adapters/emulatorjs.ts', import.meta.url), 'utf8')
  assert.match(src, /res = withSlowBodyRescue\(url, res, init, integrityTask\)/)
  assert.match(src, /if \(requestHeaders\.has\('range'\)\) return res/, '带 Range 的请求不套')
  assert.match(src, /expected\s*\?\s*\{ Range: `bytes=\$\{offset\}-` \}\s*:\s*\{\}/, '有可信清单时续传应带 Range；无总长时必须整份重取')
  assert.match(src, /keepAbortLinkedUntilBodySettles\(alt, cleanup/, '备用正文读取期间必须继续响应玩家取消')
  assert.match(src, /expected: integrityTask[\s\S]*manifest\.size/, '没有 Content-Length 时应使用并行清单的可信总长')
  assert.match(src, /const beating = res\.body\.pipeThrough/, '必校验响应读取期间给看门狗心跳')
  assert.ok(src.indexOf('const beating = res.body.pipeThrough') < src.indexOf('res = await verifyRomResponse(url, res, undefined, requiredIntegrityTask)'))
})

if (failed) {
  console.error(`\n${failed} 项失败`)
  process.exit(1)
}
console.log('\n慢正文救援测试通过 ✅')
