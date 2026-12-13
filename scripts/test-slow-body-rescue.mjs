// 引擎直取的 ROM / BIOS 正文滴流时换线接着下（src/emulator/slowBodyRescue.ts）。
// 2026-11-30 诊断 #4475《拳皇 2003》：neogeo.zip 在 download.8bitgo.com 上 23KB/s，120 秒看门狗先报超时。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { rescueSlowBody, isMatchingContinuation, isMatchingFullReplacement, keepAbortLinkedUntilBodySettles } from '../src/emulator/slowBodyRescue.ts'
import { ROM_RANGE_MAX_BYTES, streamRomRangeContinuation } from '../src/emulator/romRangeContinuation.ts'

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

await check('原响应提前结束且没有可接续线路：报截断错误，不把半份文件交给引擎', async () => {
  const short = new ReadableStream({
    start(controller) { controller.enqueue(bytes.slice(0, 100)); controller.close() },
  })
  await assert.rejects(readAll(rescueSlowBody(short, { ...fast, total: TOTAL, openAlternate: async () => null })), /截断/)
})

await check('HTTP 200 正文提前结束后，用同版本 Range 线路接续完整 ROM', async () => {
  const short = new ReadableStream({
    start(controller) { controller.enqueue(bytes.slice(0, 100)); controller.close() },
  })
  let sourceFailure
  let switchReason
  const out = rescueSlowBody(short, {
    ...fast, total: TOTAL, etag: '"v1"',
    onReadFailure: (error, loaded) => { sourceFailure = { error, loaded } },
    onSwitch: (_offset, _elapsed, reason) => { switchReason = reason },
    openAlternate: async (offset) => continuation(offset),
  })
  assert.deepEqual(await readAll(out), bytes)
  assert.equal(sourceFailure.loaded, 100)
  assert.match(sourceFailure.error.message, /截断/)
  assert.equal(switchReason, 'truncated')
})

await check('Worker 的 8 MiB Range 上限内分段接续大 ROM，不重复请求或缓冲整份对象', async () => {
  const worker = readFileSync(new URL('../worker/src/index.js', import.meta.url), 'utf8')
  assert.equal(ROM_RANGE_MAX_BYTES, 8 * 1024 * 1024)
  assert.match(worker, /end - start \+ 1 > 8 \* 1024 \* 1024/, 'Worker 完整性校验与客户端续传上限必须一致')
  const total = ROM_RANGE_MAX_BYTES + 257
  const offset = 19
  const version = '"gba-rom-v1"'
  const rom = Uint8Array.from({ length: total }, (_, i) => (i * 13 + 5) & 255)
  const ranges = []
  const fetchRange = async (start, end) => {
    ranges.push([start, end])
    const length = end - start + 1
    // 对应 Worker verifyIntegrityRangeResponse 的真实限制：超上限会以 502 拒绝。
    if (length > ROM_RANGE_MAX_BYTES) return new Response('ROM Range 超出 SHA-256 校验支持范围', { status: 502 })
    return new Response(rom.slice(start, end + 1), {
      status: 206,
      headers: {
        'content-range': `bytes ${start}-${end}/${total}`,
        'content-length': String(length),
        etag: version,
      },
    })
  }
  assert.equal((await fetchRange(offset, offset + ROM_RANGE_MAX_BYTES)).status, 502, '回归模型必须保留生产 Worker 的超限 502 行为')
  ranges.length = 0
  const firstEnd = Math.min(total - 1, offset + ROM_RANGE_MAX_BYTES - 1)
  const first = await fetchRange(offset, firstEnd)
  const stitched = streamRomRangeContinuation(first, offset, total, version, fetchRange)
  assert.equal(isMatchingContinuation(stitched, offset, total, version), true, '合成响应仍满足既有续传校验')
  assert.deepEqual(await readAll(stitched.body), rom.slice(offset), '合并后的字节必须与原 ROM 后缀完全相同')
  assert.deepEqual(ranges, [[offset, ROM_RANGE_MAX_BYTES + offset - 1], [ROM_RANGE_MAX_BYTES + offset, total - 1]])
  assert.ok(ranges.every(([start, end]) => end - start + 1 <= ROM_RANGE_MAX_BYTES))
})

await check('后续 Range 的版本标签变化或短正文会失败关闭', async () => {
  const total = ROM_RANGE_MAX_BYTES + 17
  const rom = new Uint8Array(total)
  const makeRange = (start, end, etag = '"same"', truncate = false) => {
    const data = rom.slice(start, truncate ? end : end + 1)
    return new Response(data, {
      status: 206,
      headers: {
        'content-range': `bytes ${start}-${end}/${total}`,
        ...(etag ? { etag } : {}),
      },
    })
  }
  const firstEnd = ROM_RANGE_MAX_BYTES - 1
  const first = makeRange(0, firstEnd)
  const wrongVersion = streamRomRangeContinuation(first, 0, total, '"same"', async (start, end) => makeRange(start, end, '"other"'))
  await assert.rejects(readAll(wrongVersion.body), /ETag 不匹配/)

  const truncatedFirst = makeRange(0, firstEnd, '"same"', true)
  const truncated = streamRomRangeContinuation(truncatedFirst, 0, total, '"same"', async (start, end) => makeRange(start, end))
  await assert.rejects(readAll(truncated.body), /被截断/)

  const untagged = makeRange(0, firstEnd, null)
  assert.throws(
    () => streamRomRangeContinuation(untagged, 0, total, null, async (start, end) => makeRange(start, end)),
    /缺少 ETag/,
    '必须跨多段时缺少版本标签就不拼接，防止对象更新期间混合两代 ROM',
  )
})

await check('正文读流中途抛错后切到备用线路接续', async () => {
  const broken = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, 333))
      controller.error(new TypeError('connection reset'))
    },
  })
  let switchReason
  const out = rescueSlowBody(broken, {
    ...fast, total: TOTAL, etag: '"v1"',
    onSwitch: (_offset, _elapsed, reason) => { switchReason = reason },
    openAlternate: async (offset) => continuation(offset),
  })
  assert.deepEqual(await readAll(out), bytes)
  assert.equal(switchReason, 'read-error')
})

await check('总长未知时仍包装并报告正文读流失败；没有可用备用线路时错误不丢失', async () => {
  const broken = new ReadableStream({ start(controller) { controller.error(new TypeError('network reset')) } })
  let reported
  let requestedOffset
  const out = rescueSlowBody(broken, {
    total: 0,
    openAlternate: async (offset) => { requestedOffset = offset; return null },
    onUnrecovered: (error, loaded, total) => { reported = { error, loaded, total } },
  })
  await assert.rejects(readAll(out), /network reset/)
  assert.equal(requestedOffset, 0)
  assert.equal(reported.error.message, 'network reset')
  assert.deepEqual([reported.loaded, reported.total], [0, 0])
})

await check('总长未知时读流中断可从备用线路推断总长并接续', async () => {
  let sent = false
  const broken = new ReadableStream({
    pull(controller) {
      if (!sent) {
        sent = true
        controller.enqueue(bytes.slice(0, 257))
      } else {
        controller.error(new TypeError('network reset'))
      }
    },
  })
  let offsetUsed
  let switchReason
  const out = rescueSlowBody(broken, {
    total: 0, etag: '"v1"',
    openAlternate: async (offset) => { offsetUsed = offset; return continuation(offset) },
    onSwitch: (_offset, _elapsed, reason) => { switchReason = reason },
  })
  assert.deepEqual(await readAll(out), bytes)
  assert.equal(offsetUsed, 257)
  assert.equal(switchReason, 'read-error')
})

await check('没有 Content-Length 时用并行完整性清单验证大小，再从另一线路续传', async () => {
  const log = {}
  let requestedOffset = -1
  let expectedCalls = 0
  const out = rescueSlowBody(trickle(0, 16, 400, log), {
    ...fast,
    total: 0,
    expected: async () => { expectedCalls++; return { total: TOTAL, etag: '"v1"' } },
    openAlternate: async (offset, _signal, expected) => {
      requestedOffset = offset
      assert.equal(expected.total, TOTAL)
      return continuation(offset)
    },
  })
  assert.deepEqual(await readAll(out), bytes)
  assert.equal(requestedOffset, 0)
  assert.equal(expectedCalls, 1)
  assert.equal(log.cancelled, true)
})

await check('长度清单不可用且尚未收到字节时，可整份换到备用线路', async () => {
  const log = {}
  let requestedOffset = -1
  const out = rescueSlowBody(trickle(0, 16, 400, log), {
    ...fast,
    total: 0,
    etag: '"v1"',
    expected: async () => undefined,
    openAlternate: async (offset) => {
      requestedOffset = offset
      return new Response(trickle(0, 1024, 1), { status: 200, headers: { etag: '"v1"' } })
    },
  })
  assert.deepEqual(await readAll(out), bytes)
  assert.equal(requestedOffset, 0)
  assert.equal(log.cancelled, true)
})

await check('备用正文读完或取消后才解除中止信号监听', async () => {
  let settled = 0
  const response = new Response(new ReadableStream({ start(controller) { controller.enqueue(bytes.slice(0, 8)); controller.close() } }))
  const linked = keepAbortLinkedUntilBodySettles(response, () => { settled++ })
  assert.equal(settled, 0)
  assert.deepEqual(await readAll(linked.body), bytes.slice(0, 8))
  assert.equal(settled, 1)
})

await check('无完整性清单时，不能在已交出部分正文后切换为整份下载', async () => {
  let requestedOffset = -1
  let sent = false
  const source = new ReadableStream({
    async pull(controller) {
      if (!sent) {
        sent = true
        controller.enqueue(bytes.slice(0, 32))
        return
      }
      await delay(10)
      controller.error(new TypeError('source broke'))
    },
  })
  const out = rescueSlowBody(source, {
    ...fast,
    total: 0,
    expected: async () => undefined,
    openAlternate: async (offset) => {
      requestedOffset = offset
      return new Response(trickle(0, 1024, 1), { status: 200 })
    },
  })
  await assert.rejects(readAll(out), /source broke/)
  assert.equal(requestedOffset, 32, '有前缀时尝试的请求必须从当前偏移开始')
})

await check('isMatchingContinuation：只接正好接得上的同版本 206', () => {
  assert.equal(isMatchingContinuation(continuation(100), 100, TOTAL, '"v1"'), true)
  assert.equal(isMatchingContinuation(continuation(100), 100, 0, '"v1"'), true, '未知长度时从有效 Content-Range 推断总长')
  assert.equal(isMatchingContinuation(continuation(100), 101, TOTAL, '"v1"'), false)
  assert.equal(isMatchingContinuation(new Response('x', { status: 200 }), 0, TOTAL), false)
  assert.equal(isMatchingFullReplacement(new Response('x', { status: 200, headers: { etag: '"v1"' } }), '"v1"'), true)
  assert.equal(isMatchingFullReplacement(new Response('x', { status: 200, headers: { etag: '"v2"' } }), '"v1"'), false)
})

await check('接线：emulatorjs 适配器在引擎直取的整份 ROM / BIOS 上套救援，校验期间也有心跳', () => {
  const src = readFileSync(new URL('../src/emulator/adapters/emulatorjs.ts', import.meta.url), 'utf8')
  assert.match(src, /res = withSlowBodyRescue\(url, res, init, recoveredAfterEngineTimeout\.has\(res\), integrityTask\)/)
  assert.match(src, /if \(requestHeaders\.has\('range'\)\) return res/, '带 Range 的请求不套')
  assert.match(src, /Range: `bytes=\$\{start\}-\$\{end\}`/, '所有续传请求必须显式限制范围终点')
  assert.match(src, /streamRomRangeContinuation\(/, '大 ROM 的续传分段流接入适配器')
  assert.match(src, /ROM_RANGE_MAX_BYTES/, '续传分段大小与 Worker 上限绑定')
  assert.match(src, /isMatchingContinuation\(alt, offset, knownTotal/)
  assert.match(src, /isMatchingFullReplacement\(alt, knownEtag\)/)
  assert.match(src, /keepAbortLinkedUntilBodySettles\(stitched, cleanup/)
  assert.match(src, /const integrityRequired = res\.headers\.get\('X-8BitGo-Integrity-Required'\)/)
  assert.match(src, /onUnrecovered: \(error, loaded, expected\)/)
  assert.match(src, /failureLabel = errorName === 'TimeoutError'[\s\S]*?formatRomRouteDiagnostics\(routeAttempts\)/, '正文错误展示状态摘要，不暴露原始 URL / 签名参数')
  assert.match(src, /const beating = res\.body\.pipeThrough/, '必校验响应读取期间给看门狗心跳')
  assert.ok(src.indexOf('const beating = res.body.pipeThrough') < src.indexOf('res = await verifyRomResponse(url, res, undefined, requiredIntegrityTask)'))
})

if (failed) {
  console.error(`\n${failed} 项失败`)
  process.exit(1)
}
console.log('\n慢正文救援测试通过 ✅')
