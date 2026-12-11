#!/usr/bin/env node
/**
 * 回归：EmulatorJS iframe 里替换过的下载响应必须保留原地址。
 *
 * 引擎下载器在流读取失败 / 20 秒失速后用 XHR 按 response.url 重取。我们的进度计数、首字节观测和
 * SHA-256 校验都会 `new Response(stream)`，默认 url 是空串；XHR 打开空串取到的是当前游戏页 HTML，
 * 核心 / ROM / BIOS 全部报「XHR fallback incomplete response … text/html」（2026-11-26～12-02 诊断包）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { transformSync } from 'esbuild'
import { preserveResponseUrl } from '../src/services/romIntegrity.ts'
import { fetchRomRouteAttempt, formatRomRouteDiagnostics, isRetryableRomFetchFailure } from '../src/emulator/romFetchRetry.ts'

const plain = new Response('x')
assert.equal(plain.url, '', '前提：重建的 Response 默认没有地址')
const kept = preserveResponseUrl(new Response('x'), 'https://8bitgo.com/emulatorjs/cores/fbneo-legacy-wasm.data?v=1')
assert.equal(kept.url, 'https://8bitgo.com/emulatorjs/cores/fbneo-legacy-wasm.data?v=1')
assert.equal(await kept.text(), 'x', '保留地址不能影响正文')
assert.equal(preserveResponseUrl(new Response('y'), '').url, '', '没有地址时不编造')

const adapter = readFileSync(new URL('../src/emulator/adapters/emulatorjs.ts', import.meta.url), 'utf8')
const start = adapter.indexOf('win.fetch = async function')
const end = adapter.indexOf('/* ---------------- XHR', start)
assert.ok(start > 0 && end > start, '找不到 EJS fetch 拦截器')
const body = adapter.slice(start, end)
const rebuilt = [...body.matchAll(/new W\.Response!\((?!'')/g)].length
const wrapped = [...body.matchAll(/preserveResponseUrl\(new W\.Response!\(/g)].length
assert.ok(rebuilt >= 2, '拦截器结构变了，更新本测试')
assert.equal(wrapped, rebuilt, '拦截器里每个重建的响应都必须经 preserveResponseUrl 带回原地址')
assert.match(body, /res = await verifyRomResponse\(url, res, undefined, requiredIntegrityTask\)\s*res = preserveResponseUrl\(res, responseUrl\)/, 'SHA-256 校验后的响应也要保留地址')
assert.match(body, /new URL\(url, win\.document\.baseURI\)\.href/, '相对地址要按 iframe 文档解析成绝对地址')

const integrity = readFileSync(new URL('../src/services/romIntegrity.ts', import.meta.url), 'utf8')
const verifyStart = integrity.indexOf('export async function verifyRomResponse')
const verifyEnd = integrity.indexOf('export async function verifyMarkedRomResponse')
const verify = integrity.slice(verifyStart, verifyEnd)
assert.equal([...verify.matchAll(/return new Response\(/g)].length, 0, 'verifyRomResponse 不能返回没有地址的新 Response')
// 引擎直取的小卡带 / BIOS：网络错误或 HTTP 5xx / 429 换同一对象的另一条线路。
const hookStart = adapter.indexOf('const romFailoverUrls')
const hook = adapter.slice(hookStart, adapter.indexOf('win.fetch = async function', hookStart))
assert.ok(hookStart > 0, '缺少引擎直取 ROM 的换线逻辑')
assert.match(hook, /isRetryableRomFetchFailure\(failure/, '状态码、跨 realm 网络错误与引擎超时都走统一恢复判断')
assert.match(hook, /fetchRomRouteAttempt\(/, '备用线路等待响应头必须有独立的超时与取消控制')
assert.doesNotMatch(hook.replace(/\/\/.*$/gm, ''), /instanceof Error/, 'iframe 抛的 TypeError 跨 realm，不能用 instanceof Error 判断')
assert.match(hook, /signalAborted: Boolean\(init\?\.signal\?\.aborted\)/, '是否为引擎超时要结合原请求 signal')
assert.match(hook, /method,\s*hasBody: Boolean\(init\?\.body\)/, '只换没有请求体的 GET')
assert.match(hook, /critical: critical\(url\),\s*http: isHttpRequest\(url\)/, '只给站内 ROM / BIOS 这类开局必需文件换线')
assert.match(hook, /recoveringEngineTimeout[\s\S]*?recoveredAfterEngineTimeout\.add\(res\)/, '超时后的备用响应要把恢复状态传给正文救援')
assert.match(hook, /if \(init\?\.signal\?\.aborted && !recoveringEngineTimeout\) break/, '普通故障后调用方取消时不继续尝试下一条线路')
assert.match(adapter, /withSlowBodyRescue\(url, res, init, recoveredAfterEngineTimeout\.has\(res\), integrityTask\)/, '主线路超时后的备用正文仍可按 Range 续接')
assert.match(hook, /alternateRomUrls\(absolute\)/, '候选必须是同一对象的另一条线路')
assert.match(hook, /res\.status >= 400[\s\S]*continue/, '备用线路返回 HTTP 错误时继续试下一条')
assert.match(hook, /res\.status === 408 \|\| res\.status === 425 \|\| res\.status === 429 \|\| res\.status >= 500/, '备用线路超时、限流和服务端错误要计入健康分')
assert.match(hook, /isRetryableRomFetchFailure\(res,/, '只有瞬时状态换线，404 等对象错误不重试')
assert.match(hook, /formatRomRouteDiagnostics\(attempts\)/, '耗尽备用线路时保留逐线路状态')
assert.match(hook, /failedRouteResponseDetails\.set\(res, detail\)/, 'HTTP 换线耗尽时把逐线路诊断交给下游统一报错')
assert.match(adapter, /failedRouteResponseDetails\.get\(res\) \|\| formatRomRouteDiagnostics/, '下游只报一次失败并保留逐线路状态')
assert.match(hook, /ctx\.live\(\) && !coreDataKey \? romFailoverUrls/, '核心文件不走 ROM 线路换线')

// 运行实际换线 helpers：生产 #4836 的 GBA 请求收到 rom.8bitgo.com HTTP 502，备用线路随后也失败。
// 5xx / 429 应切换同对象，404、取消、POST、核心下载不能切；备用全失败时保留原响应供既有诊断使用。
const helperStart = adapter.indexOf('  const romFailoverUrls')
const helperEnd = adapter.indexOf('  const W = win', helperStart)
assert.ok(helperStart > 0 && helperEnd > helperStart, '找不到可执行的 ROM 换线 helpers')
const helperJs = transformSync(adapter.slice(helperStart, helperEnd), { loader: 'ts', target: 'es2022' }).code
const runScenario = async ({ original, alternate, init, coreDataKey = '' }) => {
  const calls = []
  const routeFailures = []
  const messages = []
  const responses = new Map(alternate)
  const win = { document: { baseURI: 'https://cn.8bitgo.com/games/test' } }
  const context = {
    URL,
    Response,
    fetchRomRouteAttempt,
    formatRomRouteDiagnostics,
    isRetryableRomFetchFailure,
    recoveredAfterEngineTimeout: new WeakSet(),
    failedRouteResponseDetails: new WeakMap(),
    win,
    ctx: { live: () => true, onFailed: (...args) => messages.push(['failed', ...args]) },
    critical: (url) => String(url).includes('/roms/'),
    phaseOf: () => 'rom',
    isHttpRequest: (url) => /^https?:/i.test(String(url)),
    recordRomRouteFailure: (url, kind) => routeFailures.push([String(url), kind]),
    alternateRomUrls: () => ['https://download.8bitgo.com/roms/test.gba', 'https://cn-assets.8bitgo.com/roms/test.gba'],
    rankRomRoutes: (urls) => urls,
    safeHost: (url) => new URL(url).host,
    safeStr: (error) => String(error?.message ?? error),
    diagLog: (...args) => messages.push(args),
    origFetch: {
      async call(_win, input, requestInit) {
        const url = typeof input === 'string' ? input : String(input)
        calls.push(url)
        if (url === 'https://rom.8bitgo.com/roms/test.gba') {
          if (original instanceof Error) throw original
          return original
        }
        const response = responses.get(url)
        if (response instanceof Error) throw response
        if (!response) throw new Error(`unexpected request: ${url}`)
        if (url === 'https://download.8bitgo.com/roms/test.gba' && init?.signal?.aborted) {
          assert.notEqual(requestInit.signal, init.signal, '超时后的备用请求必须替换已取消的 signal')
          assert.equal(requestInit.signal.aborted, false)
        }
        return response
      },
    },
  }
  runInNewContext(`${helperJs}\nglobalThis.request = fetchRomWithFailover`, context)
  const response = await context.request('https://rom.8bitgo.com/roms/test.gba', 'https://rom.8bitgo.com/roms/test.gba', init, coreDataKey)
  return { response, calls, routeFailures, messages }
}

const http502Recovery = await runScenario({
  original: new Response('gateway error', { status: 502 }),
  alternate: [
    ['https://download.8bitgo.com/roms/test.gba', new Response('also down', { status: 503 })],
    ['https://cn-assets.8bitgo.com/roms/test.gba', new Response('valid ROM bytes', { status: 200 })],
  ],
})
assert.equal(http502Recovery.response.status, 200, '初始 HTTP 502 后应在后续线路恢复')
assert.equal(await http502Recovery.response.text(), 'valid ROM bytes')
assert.equal(http502Recovery.calls.length, 3, '应按顺序检查同对象的候选线路')
assert.deepEqual(http502Recovery.routeFailures.map(([, kind]) => kind), ['server', 'server'])
assert.match(String(http502Recovery.messages), /HTTP 502.*改走/)

const notFound = await runScenario({ original: new Response('missing', { status: 404 }), alternate: [] })
assert.equal(notFound.response.status, 404)
assert.equal(notFound.calls.length, 1, '404 是对象缺失，不应白打备用域')
assert.equal(notFound.routeFailures.length, 0)

const networkRecovery = await runScenario({
  original: new TypeError('Failed to fetch'),
  alternate: [['https://download.8bitgo.com/roms/test.gba', new Response('network fallback', { status: 200 })]],
})
assert.equal(networkRecovery.response.status, 200, '保留原有网络 TypeError 换线能力')
assert.deepEqual(networkRecovery.routeFailures.map(([, kind]) => kind), ['network'])

const timedOutPrimary = new AbortController()
timedOutPrimary.abort()
const timeoutRecovery = await runScenario({
  original: Object.assign(new Error('signal is aborted without reason'), { name: 'AbortError' }),
  init: { method: 'GET', signal: timedOutPrimary.signal },
  alternate: [['https://download.8bitgo.com/roms/test.gba', new Response('timeout fallback', { status: 200 })]],
})
assert.equal(timeoutRecovery.response.status, 200, '引擎无响应头超时应尝试另一条线路')
assert.equal(await timeoutRecovery.response.text(), 'timeout fallback')
assert.deepEqual(timeoutRecovery.routeFailures.map(([, kind]) => kind), ['timeout'])
assert.match(String(timeoutRecovery.messages), /等待响应头超时.*改走/)

const rateLimit = await runScenario({
  original: new Response('rate limited', { status: 429 }),
  alternate: [['https://download.8bitgo.com/roms/test.gba', new Response('ok', { status: 200 })]],
})
assert.equal(rateLimit.response.status, 200, '429 也应触发同对象线路切换')
assert.deepEqual(rateLimit.routeFailures.map(([, kind]) => kind), ['server'])

for (const status of [408, 425]) {
  const retryableStatus = await runScenario({
    original: new Response('temporary error', { status }),
    alternate: [['https://download.8bitgo.com/roms/test.gba', new Response('ok', { status: 200 })]],
  })
  assert.equal(retryableStatus.response.status, 200, `HTTP ${status} 应切换到备用线路`)
  assert.deepEqual(retryableStatus.routeFailures.map(([, kind]) => kind), ['server'])
}

const noRetry = await runScenario({
  original: new Response('gateway error', { status: 502 }),
  alternate: [['https://download.8bitgo.com/roms/test.gba', new Response('should not fetch', { status: 200 })]],
  coreDataKey: 'fbneo-wasm.data',
})
assert.equal(noRetry.response.status, 502)
assert.equal(noRetry.calls.length, 1, '核心下载不可走 ROM 换线')

const noPostRetry = await runScenario({
  original: new Response('gateway error', { status: 502 }),
  alternate: [['https://download.8bitgo.com/roms/test.gba', new Response('should not fetch', { status: 200 })]],
  init: { method: 'POST' },
})
assert.equal(noPostRetry.calls.length, 1, '非 GET 请求不可走 ROM 换线')

const noAbortRetry = await runScenario({
  original: new Response('gateway error', { status: 502 }),
  alternate: [['https://download.8bitgo.com/roms/test.gba', new Response('should not fetch', { status: 200 })]],
  init: { method: 'GET', signal: { aborted: true } },
})
assert.equal(noAbortRetry.calls.length, 1, '调用方已经取消时不应创建额外网络请求')

const preservedFailure = await runScenario({
  original: new Response('original 502 body', { status: 502 }),
  alternate: [['https://download.8bitgo.com/roms/test.gba', new Response('alternate 503', { status: 503 })]],
})
assert.equal(preservedFailure.response.status, 502)
assert.equal(await preservedFailure.response.text(), 'original 502 body', '换线全失败时保留原错误响应供诊断')
assert.match(String(preservedFailure.messages), /rom\.8bitgo\.com：HTTP 502.*download\.8bitgo\.com：HTTP 503/)
console.log('test-ejs-response-url: ok')
