import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fetchRomRouteAttempt, formatRomRouteDiagnostics, isRetryableRomFetchFailure, ROM_ROUTE_RESPONSE_TIMEOUT_MS } from '../src/emulator/romFetchRetry.ts'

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
const context = (overrides = {}) => ({
  signalAborted: false,
  live: true,
  method: 'GET',
  hasBody: false,
  critical: true,
  http: true,
  ...overrides,
})

await check('当前 ROM 请求被引擎 abort、页面仍在开局时按线路超时换同一对象', () => {
  assert.equal(ROM_ROUTE_RESPONSE_TIMEOUT_MS, 8_000)
  assert.equal(isRetryableRomFetchFailure(Object.assign(new Error('aborted'), { name: 'AbortError' }), context({ signalAborted: true })), true)
  assert.equal(isRetryableRomFetchFailure(Object.assign(new Error('timeout'), { name: 'TimeoutError' }), context({ signalAborted: true })), true)
  assert.equal(isRetryableRomFetchFailure(Object.assign(new Error('failed'), { name: 'TypeError' }), context()), true)
  assert.equal(isRetryableRomFetchFailure({ status: 502 }, context()), true)
  for (const status of [408, 425, 429, 500, 503]) assert.equal(isRetryableRomFetchFailure({ status }, context()), true, `HTTP ${status} 应换线`)
})

await check('用户取消、非开局、外链、非 GET、带请求体与对象 404 均不换线', () => {
  const aborted = Object.assign(new Error('aborted'), { name: 'AbortError' })
  assert.equal(isRetryableRomFetchFailure(aborted, context({ signalAborted: true, live: false })), false)
  assert.equal(isRetryableRomFetchFailure(aborted, context({ signalAborted: true, live: true })), true)
  assert.equal(isRetryableRomFetchFailure(aborted, context()), false)
  assert.equal(isRetryableRomFetchFailure(new TypeError('network error after caller abort'), context({ signalAborted: true })), false)
  assert.equal(isRetryableRomFetchFailure({ status: 404 }, context()), false)
  assert.equal(isRetryableRomFetchFailure({ status: 401 }, context()), false)
  assert.equal(isRetryableRomFetchFailure(new TypeError('offline'), context({ method: 'POST' })), false)
  assert.equal(isRetryableRomFetchFailure(new TypeError('offline'), context({ hasBody: true })), false)
  assert.equal(isRetryableRomFetchFailure(new TypeError('offline'), context({ critical: false })), false)
  assert.equal(isRetryableRomFetchFailure(new TypeError('offline'), context({ http: false })), false)
})

await check('错误诊断只显示线路主机和 HTTP / 网络状态，不泄露 ROM 路径或签名参数', () => {
  const detail = formatRomRouteDiagnostics([
    { url: 'https://rom.8bitgo.com/private/game.gba?token=secret', status: 503 },
    { url: 'https://mirror.8bitgo.com/private/game.gba?sig=secret', error: new TypeError('fetch failed') },
    { url: 'https://cn-assets.8bitgo.com/file.gba', error: Object.assign(new Error('timed out'), { name: 'TimeoutError' }) },
  ])
  assert.match(detail, /rom\.8bitgo\.com：HTTP 503/)
  assert.match(detail, /mirror\.8bitgo\.com：网络连接失败/)
  assert.match(detail, /cn-assets\.8bitgo\.com：响应超时/)
  assert.doesNotMatch(detail, /private|token|secret|sig=/)
})

await check('超时后的备用请求换新 signal，成功后会清掉等待响应头的计时器', async () => {
  const primary = new AbortController()
  primary.abort()
  let retrySignal
  const response = await fetchRomRouteAttempt(async (_input, init) => {
    retrySignal = init.signal
    assert.notEqual(retrySignal, primary.signal)
    assert.equal(retrySignal.aborted, false)
    return new Response('rom-bytes', { status: 200 })
  }, 'https://mirror.example/roms/test.gba?romv=1', { signal: primary.signal, credentials: 'omit' }, () => true, 25)
  assert.equal(await response.text(), 'rom-bytes')
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(retrySignal.aborted, false, '响应头拿到后不应留下空转超时器')
})

await check('备用线路等不到响应头会在有限时间内结束，并标成超时', async () => {
  await assert.rejects(
    fetchRomRouteAttempt((_input, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
    }), 'https://mirror.example/roms/test.gba', undefined, () => true, 25),
    (error) => error.name === 'TimeoutError',
  )
})

await check('备用线路会跟随真实调用方取消及播放器离页', async () => {
  const parent = new AbortController()
  const parentRequest = fetchRomRouteAttempt((_input, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
  }), 'https://mirror.example/roms/test.gba', { signal: parent.signal }, () => true, 1000)
  parent.abort()
  await assert.rejects(parentRequest, (error) => error.name === 'AbortError')

  let live = true
  const inactiveRequest = fetchRomRouteAttempt((_input, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
  }), 'https://mirror.example/roms/test.gba', undefined, () => live, 1000)
  setTimeout(() => { live = false }, 5)
  await assert.rejects(inactiveRequest, (error) => error.name === 'AbortError')
})

await check('installNetTap 接入超时分类与有界的备用请求', () => {
  const source = readFileSync(new URL('../src/emulator/adapters/emulatorjs.ts', import.meta.url), 'utf8')
  assert.match(source, /isRetryableRomFetchFailure\(failure/)
  assert.match(source, /fetchRomRouteAttempt\(/)
  assert.match(source, /recordRomRouteFailure\(candidate, name === 'TimeoutError' \|\| name === 'AbortError' \? 'timeout' : 'network'\)/)
})

if (failed) {
  console.error(`\n${failed} 项失败`)
  process.exit(1)
}
console.log('\nEmulatorJS ROM 超时换线测试通过 ✅')
