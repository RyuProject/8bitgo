import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import {
  installRuffleCompatibilityBootstrap, shouldRetryRuffleWithCompatibility,
  prefersRuffleCompatibility, rememberRuffleCompatibility, forgetRuffleCompatibility,
} from '../src/emulator/ruffleCompatibility.ts'
import { applyRuffleScriptIntegrity, installRuffleRuntimeIntegrity, ruffleAssetFallbackUrl, verifyRuffleWasmResponse } from '../src/emulator/ruffleIntegrity.ts'

const root = 'https://edge.example/ruffle/v0.7.1-8bitgo.1/'
const mainRoot = 'https://8bitgo.com/ruffle/v0.7.1-8bitgo.1/'
const base = 'https://8bitgo.com/flash-frames/game/frame.html'
const cnBase = 'https://cn.8bitgo.com/flash-frames/game/frame.html'
const relativeRuffleRoot = '/ruffle/v0.7.1-8bitgo.1/'
const modernWasm = 'fc897fa050f6083d84aa.wasm'
const wasmBytes = new Uint8Array(await readFile(new URL(`../public/ruffle/v0.7.1-8bitgo.1/${modernWasm}`, import.meta.url)))

assert.equal(
  ruffleAssetFallbackUrl(`${root}${modernWasm}?v=2`, modernWasm, root, mainRoot, base),
  `${mainRoot}${modernWasm}?v=2`,
  '加速线路失败要保留文件名与版本查询串，回到规范主站的同版资源',
)
assert.equal(ruffleAssetFallbackUrl(`${root}ruffle.js`, 'ruffle.js', root, mainRoot, base), null,
  '只对锁定清单中的核心 JS / WASM做即时回退')
assert.equal(
  ruffleAssetFallbackUrl(`${relativeRuffleRoot}${modernWasm}?v=2`, modernWasm, relativeRuffleRoot, mainRoot, cnBase),
  `${mainRoot}${modernWasm}?v=2`,
  'cn 子域下的相对 Ruffle 路径也必须回退到规范主站同版文件',
)

const script = { integrity: '', crossOrigin: '', _src: '', setAttribute(name, value) { this[name] = value } }
applyRuffleScriptIntegrity(script, `${root}ruffle.js`, root, base)
assert.equal(script.integrity, 'sha256-hBisUL0l99zouBuEwC/bq53jo1X37nMP4LGePwRV2NI=')
assert.equal(script.crossOrigin, 'anonymous')

class FakeScript {}
FakeScript.prototype._listeners = null
FakeScript.prototype.addEventListener = function(type, listener, options) {
  this._listeners ??= new Map()
  const rows = this._listeners.get(type) ?? []
  rows.push({ listener, options })
  this._listeners.set(type, rows)
}
FakeScript.prototype.dispatch = function(type) {
  for (const item of this._listeners?.get(type) ?? []) item.listener({ stopImmediatePropagation() { this.stopped = true } })
}
Object.defineProperty(FakeScript.prototype, 'src', {
  configurable: true,
  get() { return this._src },
  set(value) { this._src = value },
})
FakeScript.prototype.setAttribute = function(name, value) { this[name] = value }
const originalAttribute = FakeScript.prototype.setAttribute
const requested = []
class FrameResponse extends Response {}
let respond = () => new FrameResponse(wasmBytes.slice(), { headers: { 'content-type': 'application/wasm', 'content-length': String(wasmBytes.byteLength) } })
const win = {
  Response: FrameResponse,
  HTMLScriptElement: FakeScript,
  fetch: async (input) => {
    requested.push(String(input))
    return respond()
  },
}
const doc = { baseURI: base }
const restore = installRuffleRuntimeIntegrity(win, doc, () => root)

const dynamicScript = new FakeScript()
dynamicScript.src = `${root}core.ruffle.1e8ba0ba354ac1c1caa1.js`
assert.equal(dynamicScript.integrity, 'sha256-QxF2YJQ/vKmFPh+aCqb0L1sw8q2eTAo8fGfVnRzrbLA=')
assert.equal(dynamicScript.crossOrigin, 'anonymous')
const attrScript = new FakeScript()
attrScript.setAttribute('src', `${root}core.ruffle.d9827e036807622b5ae9.js`)
assert.equal(attrScript.integrity, 'sha256-+My0oa+3Vop1GeXKFMGbjj4ranc4gvSdg/r/OrA+7mQ=')

const verified = await win.fetch(`${root}${modernWasm}`)
assert.equal(verified.status, 200)
assert.ok(verified instanceof FrameResponse, '验签后的 WASM 响应必须保持 iframe 的 Response realm，Ruffle 核心依赖 instanceof')
assert.equal(verified.headers.get('content-length'), null)
assert.ok(await WebAssembly.compileStreaming(verified.clone()) instanceof WebAssembly.Module, '重建响应仍保留 application/wasm，可直接流式编译')
assert.deepEqual(new Uint8Array(await verified.arrayBuffer()), wasmBytes)
assert.equal(requested.length, 1, '摘要必须复用真实下载，不应为验签重复请求核心')

const streamingEvents = []
const fallbackWasm = {
  instantiateStreaming: async () => { throw new TypeError('WebAssembly.instantiateStreaming rejected by WebView') },
  instantiate: async (bytes) => {
    assert.equal(bytes.byteLength, wasmBytes.byteLength, '字节回退必须使用同一份已验签 WASM')
    return { instance: {}, module: {} }
  },
}
const originalInstantiateStreaming = fallbackWasm.instantiateStreaming
const streamingWin = {
  Response: FrameResponse,
  WebAssembly: fallbackWasm,
  HTMLScriptElement: FakeScript,
  fetch: async () => new FrameResponse(wasmBytes.slice(), { headers: { 'content-type': 'application/wasm' } }),
}
const restoreStreaming = installRuffleRuntimeIntegrity(
  streamingWin, doc, () => root, undefined, undefined,
  (streamError, byteError) => streamingEvents.push({ streamError, byteError }),
)
const responseForStreaming = await streamingWin.fetch(`${root}${modernWasm}`)
assert.deepEqual(await streamingWin.WebAssembly.instantiateStreaming(responseForStreaming, {}), { instance: {}, module: {} },
  '正确 MIME 的流式编译遇到 WebView TypeError 时必须用同一份字节回退')
assert.equal(streamingEvents.length, 1)
assert.equal(streamingEvents[0].byteError, null, '成功回退需要进入诊断，且不误报二次失败')
restoreStreaming()
assert.equal(fallbackWasm.instantiateStreaming, originalInstantiateStreaming,
  '销毁 Ruffle iframe 时必须恢复原生 instantiateStreaming')

const compileErrorWasm = {
  instantiateStreaming: async () => { throw new WebAssembly.CompileError('unsupported module feature') },
  instantiate: async () => { throw new Error('不应对 WASM 编译错误进行重复编译') },
}
const compileErrorWin = {
  Response: FrameResponse,
  WebAssembly: compileErrorWasm,
  HTMLScriptElement: FakeScript,
  fetch: async () => new FrameResponse(wasmBytes.slice(), { headers: { 'content-type': 'application/wasm' } }),
}
const restoreCompileError = installRuffleRuntimeIntegrity(compileErrorWin, doc, () => root)
const responseForCompileError = await compileErrorWin.fetch(`${root}${modernWasm}`)
await assert.rejects(() => compileErrorWin.WebAssembly.instantiateStreaming(responseForCompileError, {}), WebAssembly.CompileError,
  '真正不兼容的 WASM 不能因普通编译路径掩盖')
restoreCompileError()

let activeRoot = root
let fallbackNotice = null
const fallbackRequests = []
const fallbackWin = {
  Response: FrameResponse,
  Request,
  HTMLScriptElement: FakeScript,
  fetch: async (input) => {
    const url = typeof input === 'object' && input !== null && 'url' in input ? input.url : String(input)
    fallbackRequests.push(url)
    if (url.startsWith(root)) throw new TypeError('Failed to fetch')
    return new FrameResponse(wasmBytes.slice(), { headers: { 'content-type': 'application/wasm' } })
  },
}
const restoreFallback = installRuffleRuntimeIntegrity(
  fallbackWin, doc, () => activeRoot, () => mainRoot,
  (name, primaryUrl, fallbackUrl) => {
    fallbackNotice = { name, primaryUrl, fallbackUrl }
    activeRoot = mainRoot
  },
)
const recovered = await fallbackWin.fetch(`${root}${modernWasm}?v=2`)
assert.ok(recovered instanceof FrameResponse, '边缘故障后的主站响应仍属于 iframe 的 Response realm')
assert.deepEqual(fallbackRequests, [`${root}${modernWasm}?v=2`, `${mainRoot}${modernWasm}?v=2`],
  '边缘 WASM 下载网络失败时立即重试同名、同版本主站文件')
assert.deepEqual(fallbackNotice, { name: modernWasm, primaryUrl: `${root}${modernWasm}?v=2`, fallbackUrl: `${mainRoot}${modernWasm}?v=2` })

const abortedRequests = []
const abortedWin = {
  Response: FrameResponse,
  Request,
  HTMLScriptElement: FakeScript,
  fetch: async (input) => {
    abortedRequests.push(String(input.url ?? input))
    throw new DOMException('aborted', 'AbortError')
  },
}
const restoreAborted = installRuffleRuntimeIntegrity(abortedWin, doc, () => root, () => mainRoot)
const abortedController = new AbortController()
abortedController.abort()
await assert.rejects(() => abortedWin.fetch(new Request(`${root}${modernWasm}`, { signal: abortedController.signal })), { name: 'AbortError' })
assert.deepEqual(abortedRequests, [`${root}${modernWasm}`], '通过 Request.signal 取消的 Ruffle 加载不能再额外发起主站请求')
restoreAborted()

const retryRequests = []
const retryWin = {
  Response: FrameResponse,
  HTMLScriptElement: FakeScript,
  fetch: async (input) => {
    const url = new URL(typeof input === 'object' && input !== null && 'url' in input ? input.url : String(input), cnBase).href
    retryRequests.push(url)
    if (url.startsWith('https://cn.8bitgo.com/')) throw new TypeError('same-origin accelerated host failed')
    return new FrameResponse(wasmBytes.slice(), { headers: { 'content-type': 'application/wasm' } })
  },
}
let relativeRootActive = relativeRuffleRoot
const relativeEdgeWasm = `https://cn.8bitgo.com${relativeRuffleRoot}${modernWasm}?v=2`
const restoreRelativeFallback = installRuffleRuntimeIntegrity(
  retryWin, { baseURI: cnBase }, () => relativeRootActive, () => mainRoot,
  (_name, primaryUrl, fallbackUrl) => {
    if (new URL(primaryUrl, cnBase).origin !== new URL(fallbackUrl, cnBase).origin) relativeRootActive = mainRoot
  },
)
const relativeRecovered = await retryWin.fetch(relativeEdgeWasm)
assert.ok(relativeRecovered instanceof FrameResponse, 'cn 子域线路失败后，同源页面也能切主站并保持 Response realm')
assert.equal(relativeRootActive, mainRoot, '相对的 cn 子域入口失败后应把后续 Ruffle 资源路由切到主站')
const subsequentRecovered = await retryWin.fetch(relativeEdgeWasm)
assert.ok(subsequentRecovered instanceof FrameResponse, '主站回退成功后后续请求仍可复用主站线路')
assert.deepEqual(retryRequests, [
  relativeEdgeWasm,
  `${mainRoot}${modernWasm}?v=2`,
  relativeEdgeWasm,
  `${mainRoot}${modernWasm}?v=2`,
], 'cn 页面上的同源线路失败时，后续每次请求仍可回退到主站')
restoreRelativeFallback()

const coreScript = new FakeScript()
coreScript.src = `${root}core.ruffle.1e8ba0ba354ac1c1caa1.js`
coreScript.dispatch('error')
assert.equal(coreScript.src, `${mainRoot}core.ruffle.1e8ba0ba354ac1c1caa1.js`,
  'Ruffle 动态核心 JS 的边缘请求失败时要在原标签上重试主站版本')
assert.equal(coreScript.integrity, 'sha256-QxF2YJQ/vKmFPh+aCqb0L1sw8q2eTAo8fGfVnRzrbLA=',
  '主站核心 JS 仍然保留 SRI')
restoreFallback()

respond = () => new FrameResponse(new Uint8Array([0, 1, 2, 3]))
await assert.rejects(() => win.fetch(`${root}${modernWasm}`), /Ruffle WASM SHA-256 不匹配/)

const passthrough = new Response('font')
respond = () => passthrough
assert.equal(await win.fetch('https://fonts.example/font.swf'), passthrough, '外部字体请求不应被核心规则拦截')

restore()
assert.equal(FakeScript.prototype.setAttribute, originalAttribute)
console.log('✔ Ruffle ruffle.js / 动态核心 JS 使用 SRI；WASM 下载复用原响应验 SHA-256，篡改失败关闭')

// iOS WebView 只在增强核心明确加载失败时换兼容核心，普通浏览器和游戏内容错误不受影响。
const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148'
const wasmFailure = 'Failed to begin SWF load: Error: Failed to load Ruffle WASM'
assert.equal(shouldRetryRuffleWithCompatibility(wasmFailure, iphone), true)
assert.equal(shouldRetryRuffleWithCompatibility(wasmFailure, 'Mozilla/5.0 Macintosh AppleWebKit/605.1.15', 'MacIntel', 5), true)
assert.equal(shouldRetryRuffleWithCompatibility(wasmFailure, 'Mozilla/5.0 Macintosh AppleWebKit/605.1.15', 'MacIntel', 0), false)
assert.equal(shouldRetryRuffleWithCompatibility(wasmFailure, 'Mozilla/5.0 Windows Chrome/157'), false)
assert.equal(shouldRetryRuffleWithCompatibility('Invalid SWF', iphone), false)
assert.equal(shouldRetryRuffleWithCompatibility('Ruffle WASM 流式编译与字节编译均失败', iphone), true)

// 从实际发布的加载器读取探针，升级 Ruffle 后探针变化必须显式更新测试和实现。
const loader = await readFile(new URL('../public/ruffle/v0.7.1-8bitgo.1/ruffle.js', import.meta.url), 'utf8')
const probeMatch = loader.match(/Xe=async\(\)=>WebAssembly\.validate\(new Uint8Array\((\[[\d,]+\])/)
assert.ok(probeMatch, 'Ruffle 的首个能力探针变更时需要重新核对兼容选择')
const probe = new Uint8Array(JSON.parse(probeMatch[1]))
const validationCalls = []
const fakeWasm = { validate(bytes) { validationCalls.push(bytes); return true } }
const originalValidate = fakeWasm.validate
const restoreProbe = installRuffleCompatibilityBootstrap(fakeWasm)
assert.equal(fakeWasm.validate(new Uint8Array([0, 97, 115, 109])), true, '其它 WASM 检测保持原样')
assert.equal(fakeWasm.validate(probe), false, '只让 Ruffle 选择自带的兼容核心')
assert.equal(fakeWasm.validate, originalValidate, '命中后立即恢复，游戏自己的探针不受影响')
assert.equal(validationCalls.length, 1)
restoreProbe()
const restoreUnusedProbe = installRuffleCompatibilityBootstrap(fakeWasm)
restoreUnusedProbe()
assert.equal(fakeWasm.validate, originalValidate, '启动提前结束时恢复原方法')

const compileEvents = []
let streamCalls = 0
let byteCalls = 0
const byteWasm = {
  async instantiateStreaming() { streamCalls++; throw new Error('不应走流式编译') },
  async instantiate(bytes) { byteCalls++; assert.equal(bytes.byteLength, wasmBytes.byteLength); return { instance: {}, module: {} } },
}
const byteWin = {
  Response: FrameResponse, WebAssembly: byteWasm, HTMLScriptElement: FakeScript,
  fetch: async () => new FrameResponse(wasmBytes.slice(), { headers: { 'content-type': 'application/wasm' } }),
}
const restoreBytes = installRuffleRuntimeIntegrity(byteWin, doc, () => root, undefined, undefined, undefined, {
  preferByteCompilation: true, onWasmFailure: (stage, error) => compileEvents.push([stage, error]),
})
const byteResponse = await byteWin.fetch(root + modernWasm)
assert.deepEqual(await byteWasm.instantiateStreaming(Promise.resolve(byteResponse), {}), { instance: {}, module: {} })
assert.equal(streamCalls, 0)
assert.equal(byteCalls, 1)
assert.equal(compileEvents.length, 0)
byteWasm.instantiate = async () => { throw new WebAssembly.CompileError('unsupported feature') }
await assert.rejects(() => byteWasm.instantiateStreaming(new FrameResponse(wasmBytes.slice()), {}), WebAssembly.CompileError)
assert.equal(compileEvents[0][0], 'compile', '编译失败要保留底层错误')
restoreBytes()

const fetchEvents = []
const failedWin = {
  Response: FrameResponse, HTMLScriptElement: FakeScript,
  fetch: async () => { throw new TypeError('WebView fetch failed') },
}
const restoreFailed = installRuffleRuntimeIntegrity(failedWin, doc, () => root, undefined, undefined, undefined, {
  onWasmFailure: (stage, error) => fetchEvents.push([stage, error]),
})
await assert.rejects(() => failedWin.fetch(root + modernWasm), /WebView fetch failed/)
assert.equal(fetchEvents[0][0], 'fetch', '下载失败要在 Ruffle 包装异常前记录')
restoreFailed()
console.log('✔ iOS Ruffle 兼容核心选择、字节编译、失败根因与清理通过')

// 只有成功的兼容开局才记住，换游戏、运行时版本或系统后不能沿用旧选择。
const preference = { slug: 'doodieman-voodoo', version: 'v1', userAgent: iphone, platform: 'iPhone', touchPoints: 5 }
const values = new Map()
const storage = {
  getItem(key) { return values.get(key) ?? null },
  setItem(key, value) { values.set(key, value) },
}
const now = 1_800_000_000_000
assert.equal(prefersRuffleCompatibility(preference, storage, now), false)
rememberRuffleCompatibility(preference, storage, now)
assert.equal(prefersRuffleCompatibility(preference, storage, now + 1000), true)
for (const changed of [
  { slug: 'another-game' }, { version: 'v2' }, { userAgent: iphone.replace('16_6', '17_0') },
  { userAgent: 'Mozilla/5.0 Windows Chrome/157' },
]) assert.equal(prefersRuffleCompatibility({ ...preference, ...changed }, storage, now), false)
assert.equal(prefersRuffleCompatibility(preference, storage, now + 7 * 86400_000), false, '偏好到期后重新尝试默认核心')
forgetRuffleCompatibility(preference, storage, now)
assert.equal(prefersRuffleCompatibility(preference, storage, now), false, '兼容核心再次失败时撤销偏好')
const unavailableStorage = { getItem() { throw Error('disabled') }, setItem() { throw Error('disabled') } }
assert.equal(prefersRuffleCompatibility(preference, unavailableStorage, now), false)
assert.doesNotThrow(() => rememberRuffleCompatibility(preference, unavailableStorage, now))
assert.doesNotThrow(() => forgetRuffleCompatibility(preference, unavailableStorage, now))
