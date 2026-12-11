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
// 引擎直取的小卡带 / BIOS：网络错误或 HTTP 408 / 425 / 429 / 5xx 换同一对象的另一条线路。
const hookStart = adapter.indexOf('const romFailoverUrls')
const hook = adapter.slice(hookStart, adapter.indexOf('win.fetch = async function', hookStart))
assert.ok(hookStart > 0, '缺少引擎直取 ROM 的换线逻辑')
assert.match(adapter, /const isTransientRomHttpStatus = \(status: number\) =>[\s\S]*?status === 408 \|\| status === 425 \|\| status === 429 \|\| status >= 500/, 'HTTP 408 / 425 / 429 / 5xx 必须视为可切换线路故障')
assert.match(hook, /isTransientRomHttpStatus\(status\)/, '换线条件必须使用统一的瞬时状态策略')
assert.match(hook, /!transientFailure &&[\s\S]*?\?\.name !== 'TypeError'/, '网络错误只认跨 realm TypeError；确定性错误不换线')
const routeFailureCheck = hook.slice(0, hook.indexOf('  const fetchRomFailover'))
assert.doesNotMatch(routeFailureCheck.replace(/\/\/.*$/gm, ''), /instanceof Error/, 'iframe 抛的 TypeError 跨 realm，线路判断不能用 instanceof Error')
assert.match(hook, /init\?\.signal\?\.aborted\) return \[\]/, '外部取消不换线')
assert.match(hook, /method !== 'GET' \|\| init\?\.body/, '只换 GET')
assert.match(hook, /!critical\(url\) \|\| !isHttpRequest\(url\)/, '只给 ROM / BIOS 这类开局必需的文件')
assert.match(hook, /alternateRomUrls\(absolute\)/, '候选必须是同一对象的另一条线路')
assert.match(hook, /res\.status >= 400[\s\S]*continue/, '备用线路返回 HTTP 错误时继续试下一条')
assert.match(hook, /isTransientRomHttpStatus\(res\.status\)/, '备用线路瞬时错误要计入线路健康分')
assert.match(hook, /if \(!isTransientRomHttpStatus\(res\.status\)\) return res/, '4xx（尤其 404）不应被误当成瞬时线路错误')
assert.match(hook, /备用线路均未恢复[\s\S]*?return res/, '全部备用线路失败时保留原始响应与状态')
assert.match(hook, /ctx\.live\(\) && !coreDataKey \? romFailoverUrls/, '核心文件不走 ROM 线路换线')

// 运行实际换线 helpers：生产 #4836 的 GBA 请求收到 rom.8bitgo.com HTTP 502，备用线路随后也失败。
// 408 / 425 / 429 / 5xx 应切换同对象，404、取消、POST、核心下载不能切；备用全失败时保留原响应供既有诊断使用。
const helperStart = adapter.indexOf('  const isTransientRomHttpStatus')
const helperEnd = adapter.indexOf('  const W = win', helperStart)
assert.ok(helperStart > 0 && helperEnd > helperStart, '找不到可执行的 ROM 换线 helpers')
const helperJs = transformSync(adapter.slice(helperStart, helperEnd), { loader: 'ts', target: 'es2022' }).code
const runScenario = async ({ original, alternate, init, coreDataKey = '' }) => {
  const calls = []
  const routeFailures = []
  const messages = []
  const responses = new Map(alternate)
  const win = {
    document: { baseURI: 'https://cn.8bitgo.com/games/test' },
    fetch: async function (input) {
      const url = typeof input === 'string' ? input : String(input)
      calls.push(url)
      if (url === 'https://rom.8bitgo.com/roms/test.gba') {
        if (original instanceof Error) throw original
        return original
      }
      const response = responses.get(url)
      if (response instanceof Error) throw response
      if (!response) throw new Error(`unexpected request: ${url}`)
      return response
    },
  }
  const context = {
    URL,
    Response,
    win,
    ctx: { live: () => true },
    critical: (url) => String(url).includes('/roms/'),
    isHttpRequest: (url) => /^https?:/i.test(String(url)),
    recordRomRouteFailure: (url, kind) => routeFailures.push([String(url), kind]),
    alternateRomUrls: () => ['https://download.8bitgo.com/roms/test.gba', 'https://cn-assets.8bitgo.com/roms/test.gba'],
    rankRomRoutes: (urls) => urls,
    classifyRomRoute: (url) => new URL(url).hostname.split('.')[0],
    safeHost: (url) => new URL(url).host,
    diagLog: (...args) => messages.push(args),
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
assert.match(String(http502Recovery.messages), /ROM 直取线路 .* 失败后改走 .*，备用请求成功/)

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

const rateLimit = await runScenario({
  original: new Response('rate limited', { status: 429 }),
  alternate: [['https://download.8bitgo.com/roms/test.gba', new Response('ok', { status: 200 })]],
})
assert.equal(rateLimit.response.status, 200, '429 也应触发同对象线路切换')
assert.deepEqual(rateLimit.routeFailures.map(([, kind]) => kind), ['server'])

for (const status of [408, 425]) {
  const recovery = await runScenario({
    original: new Response('transient failure', { status }),
    alternate: [['https://download.8bitgo.com/roms/test.gba', new Response('recovered', { status: 200 })]],
  })
  assert.equal(recovery.response.status, 200, `HTTP ${status} 应触发同对象线路切换`)
  assert.deepEqual(recovery.routeFailures.map(([, kind]) => kind), ['server'])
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
console.log('test-ejs-response-url: ok')
