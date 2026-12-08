import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { createIpxAlias, jsdosIceEndpoint, parseIpxAddress } from '../src/emulator/ipxAddress.ts'
import { IpxOperationTimeout, registerIpxAliasWithTimeout, withIpxTimeout } from '../src/emulator/ipxRuntime.ts'

assert.deepEqual(parseIpxAddress('123456'), { kind: 'peer', peerId: 123456 })
assert.deepEqual(parseIpxAddress('4294967295'), { kind: 'peer', peerId: 0xffff_ffff })
assert.equal(parseIpxAddress('4294967296'), null)
assert.equal(parseIpxAddress('0'), null)
assert.deepEqual(parseIpxAddress('IPX=8bg-ab12cd34ef56'), { kind: 'alias', alias: '8bg-ab12cd34ef56' })
assert.equal(parseIpxAddress('https://evil.example/ipx/room'), null)
assert.equal(parseIpxAddress('peer id'), null)
assert.equal(createIpxAlias(Uint8Array.from([0, 1, 2, 3, 4, 5, 254, 255])), '8bg-000102030405feff')
assert.equal(jsdosIceEndpoint('same-origin', 120_000), '/api/netplay/ice?t=2')
assert.equal(jsdosIceEndpoint(undefined, 120_000), '/api/netplay/ice?t=2')
assert.equal(jsdosIceEndpoint('https://api.example/', 120_000), 'https://api.example/api/netplay/ice?t=2')
assert.equal(jsdosIceEndpoint('same-origin', 179_999), '/api/netplay/ice?t=2', '同一分钟共用缓存键，避免每位玩家各自回源')
assert.equal(jsdosIceEndpoint('same-origin', 180_000), '/api/netplay/ice?t=3', '跨分钟轮换缓存键，封顶旧 TURN 凭证的缓存时间')

const adapter = readFileSync(new URL('../src/emulator/adapters/jsdos.ts', import.meta.url), 'utf8')
assert.match(adapter, /hand_ipx_startserver/, '房主必须触发 js-dos 的 IPX 主机事件')
assert.match(adapter, /registerIpxAliasWithTimeout\(net, alias\.alias\)/, '房主别名注册必须处理同步异常与迟到成功')
assert.match(adapter, /networkConnect\(0, String\(peerId\)\)/, '加入时必须把 peer id 交给 js-dos IPX 网络接口')
assert.match(adapter, /jsdosIceEndpoint\(import\.meta\.env\.VITE_API_URL\)/, 'ICE 请求必须正确支持 same-origin')
assert.match(adapter, /await ensureIpxNetwork\(current\)/, '单机 DOS 必须能在玩家点击后原地初始化 IPX')
assert.match(adapter, /withIpxTimeout\(current\.networkConnect/, '弱网下加入对端必须有界结束')
assert.match(adapter, /current\.cancelNetworkConnect\?\.\(\)/, 'IPX 握手超时必须释放 js-dos 的连接锁')

globalThis.window = globalThis
assert.equal(await withIpxTimeout(Promise.resolve('ready'), 'timeout', 20), 'ready')
await assert.rejects(
  withIpxTimeout(new Promise(() => {}), 'IPX request timed out', 5),
  IpxOperationTimeout,
  '挂起的 IPX 信令请求必须超时结束',
)

{
  let unregistered = 0
  const network = {
    registerAlias: async () => {},
    unregisterAlias() { unregistered++ },
  }
  await registerIpxAliasWithTimeout(network, '8bg-register-success')
  assert.equal(unregistered, 0, '别名注册成功时不能提前撤销房间')
}
{
  let unregistered = 0
  const network = {
    registerAlias() { throw new Error('socket is already closed') },
    unregisterAlias() { unregistered++ },
  }
  await assert.rejects(registerIpxAliasWithTimeout(network, '8bg-sync-throw'), /already closed/)
  assert.equal(unregistered, 1, '别名注册同步抛错时也必须撤销别名，调用方才能安全释放新建网络')
}
{
  let resolveRegistration
  let unregistered = 0
  const network = {
    registerAlias() { return new Promise((resolve) => { resolveRegistration = resolve }) },
    unregisterAlias() { unregistered++ },
  }
  await assert.rejects(registerIpxAliasWithTimeout(network, '8bg-late-register', 5), IpxOperationTimeout)
  assert.equal(unregistered, 1, '别名注册超时应立即清理，避免留下无人值守的房间号')
  resolveRegistration()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(unregistered, 2, '超时后迟到成功还要再次撤销，避免房间别名复活')
}

const paths = readFileSync(new URL('../src/emulator/paths.ts', import.meta.url), 'utf8')
const assetVersion = paths.match(/JSDOS_ASSET_VERSION\s*=\s*'([^']+)'/)?.[1]
assert.ok(assetVersion, '必须读取当前 js-dos 资源版本')
const runtimeRoot = new URL(`../public/jsdos/v${assetVersion}/`, import.meta.url)
const main = readFileSync(new URL('js-dos.js', runtimeRoot), 'utf8')
const emulators = readFileSync(new URL('emulators/emulators.js', runtimeRoot), 'utf8')
assert.match(main, /__8bitgoEnsureIpxNetwork/, '运行时必须按玩家操作惰性创建 IPX 网络')
assert.match(main, /IPX network setup timed out/, '网络初始化挂起时必须释放等待状态')
assert.match(main, /__8bitgoReleaseIpxNetwork/, '离开游戏时必须关闭本站创建的网络')
assert.match(main, /WebRTC-NET module HTTP /, 'WebRTC-NET 错误页不能被误读成可执行模块')
assert.match(main, /WebRTC-NET module request timed out/, '请求层超时必须独立结束等待，不能只依赖底层兑现 abort')
assert.match(main, /WebRTC-NET module load timed out/, '动态模块加载必须有自己的有限时')
assert.match(main, /_8bgCleanup=\(\)=>\{clearInterval\(_8bgPoll\);clearTimeout\(_8bgTimer\);URL\.revokeObjectURL\(r\)/, '模块失败和超时都必须清理轮询与 Blob URL')
assert.match(emulators, /setNet\(e\)/, '运行中的 CommandInterface 必须支持安装 Net 并启动收包轮询')
assert.match(emulators, /cancelNetworkConnect\(\)/, 'IPX 连接超时后必须清除连接状态')
assert.match(emulators, /cancelNetworkDisconnect\(\)/, 'IPX 断开超时后必须清除断开状态')
for (const core of ['wdosbox.js', 'wdosbox-x.js', 'wdosbox-x-jspi.js']) {
  const worker = readFileSync(new URL(`emulators/${core}`, runtimeRoot), 'utf8')
  assert.match(worker, /wc-net-peer-id/, `${core} 必须接受运行时更新的 WebRTC peer id`)
}

// 从真正发布的 js-dos 产物中运行 WebRTC-NET 初始化闭包，验证资源请求与动态模块的失败都会清掉资源。
const moduleLoaderStart = main.indexOf('async function Al(')
const moduleLoaderEnd = main.indexOf('function Dl(', moduleLoaderStart)
assert.ok(moduleLoaderStart >= 0 && moduleLoaderEnd > moduleLoaderStart, '必须定位真实的 WebRTC-NET 初始化闭包')
const moduleLoader = main.slice(moduleLoaderStart, moduleLoaderEnd)
const runModuleLoader = async ({ fetchImpl, appendScript } = {}) => {
  const timeouts = new Set()
  const intervals = new Set()
  const revoked = []
  const appended = []
  const schedule = (callback, ms, repeating) => {
    let timer
    const run = () => {
      if (!repeating) timeouts.delete(timer)
      callback()
    }
    timer = repeating
      ? globalThis.setInterval(run, Math.max(1, ms / 1000))
      : globalThis.setTimeout(run, Math.max(1, ms / 1000))
    ;(repeating ? intervals : timeouts).add(timer)
    return timer
  }
  const context = {
    AbortController,
    Blob: class TestBlob {},
    URL: {
      createObjectURL: () => 'blob:webrtcnet-test',
      revokeObjectURL: (url) => revoked.push(url),
    },
    document: {
      createElement: () => ({ remove() { this.removed = true } }),
      body: {
        appendChild(script) {
          appended.push(script)
          appendScript?.(script)
        },
      },
    },
    fetch: fetchImpl,
    window: {},
    setTimeout: (fn, ms) => schedule(fn, ms, false),
    clearTimeout(timer) { timeouts.delete(timer); globalThis.clearTimeout(timer) },
    setInterval: (fn, ms) => schedule(fn, ms, true),
    clearInterval(timer) { intervals.delete(timer); globalThis.clearInterval(timer) },
  }
  vm.runInNewContext(moduleLoader, context, { timeout: 5_000 })
  const options = { options: { pathPrefix: '/jsdos/', pathSuffix: '', net: {}, sharedNet: null } }
  const outcome = await context.Al(() => {}, () => {}, options).then(
    () => ({ error: null }),
    (error) => ({ error }),
  )
  return { ...outcome, timeouts, intervals, revoked, appended }
}
{
  const controllerSignals = []
  const result = await runModuleLoader({
    fetchImpl: (_url, options) => new Promise((_resolve, reject) => {
      controllerSignals.push(options.signal)
      options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    }),
  })
  assert.match(result.error?.message ?? '', /WebRTC-NET module request timed out/,
    '挂起的模块请求应以明确的超时原因有界结束')
  assert.equal(controllerSignals.length, 1)
  assert.equal(controllerSignals[0].aborted, true)
  assert.equal(result.timeouts.size, 0, '模块请求失败后不能留下下载超时器')
  assert.equal(result.revoked.length, 0, '模块请求尚未完成时不应创建 Blob URL')
}
{
  const controllerSignals = []
  const result = await runModuleLoader({
    // 故意模拟忽略 AbortSignal 的底层实现；即使网络请求不兑现取消，调用方也必须结束等待。
    fetchImpl: (_url, options) => {
      controllerSignals.push(options.signal)
      return new Promise(() => {})
    },
  })
  assert.match(result.error?.message ?? '', /WebRTC-NET module request timed out/)
  assert.equal(controllerSignals[0]?.aborted, true, '请求超时仍应尽力取消底层传输')
  assert.equal(result.timeouts.size, 0, '请求超时后不能留下计时器')
  assert.equal(result.revoked.length, 0, '未取到模块文本不能创建 Blob URL')
}
{
  const result = await runModuleLoader({
    fetchImpl: async () => ({ ok: false, status: 404, text: async () => '<html>not found</html>' }),
  })
  assert.match(result.error?.message ?? '', /WebRTC-NET module HTTP 404/, 'HTTP 错误页必须按网络资源失败处理')
  assert.equal(result.timeouts.size, 0, 'HTTP 错误必须清理请求超时器')
  assert.equal(result.revoked.length, 0, '错误响应不能生成模块 Blob URL')
}
{
  const result = await runModuleLoader({
    fetchImpl: async () => ({ ok: true, text: async () => 'export default {}' }),
  })
  assert.match(result.error?.message ?? '', /WebRTC-NET module load timed out/)
  assert.equal(result.timeouts.size, 0, '动态模块加载超时后必须清除计时器')
  assert.equal(result.intervals.size, 0, '动态模块加载超时后必须清除轮询器')
  assert.deepEqual(result.revoked, ['blob:webrtcnet-test'], '失败后必须释放临时模块 URL')
  assert.equal(result.appended[0]?.removed, true, '失败后应移除失效的模块脚本节点')
}
{
  const result = await runModuleLoader({
    fetchImpl: async () => ({ ok: true, text: async () => 'export default {}' }),
    appendScript: (script) => globalThis.setTimeout(() => script.onerror?.(new Error('module blocked')), 0),
  })
  assert.match(result.error?.message ?? '', /module blocked/)
  assert.equal(result.timeouts.size, 0, '模块加载报错后必须清除超时器')
  assert.equal(result.intervals.size, 0, '模块加载报错后必须清除轮询器')
  assert.equal(result.revoked.length, 1, '模块加载报错后必须释放临时模块 URL')
}

// 运行从实际 js-dos 主 bundle 抽出的闭包：普通单机不开 peer、并发点击只建一份网络，且迟到结果会关闭。
const apiStart = main.indexOf('e.__8bitgoEnsureIpxNetwork=')
const apiEnd = main.indexOf(';_?e.sendBackendEvent', apiStart)
assert.ok(apiStart >= 0 && apiEnd > apiStart, '必须从 js-dos 实际产物中定位按需 IPX API')
const lazyApi = main.slice(apiStart, apiEnd)
const makeLazyIpxHarness = ({ sharedNet = false, createNet, timeoutScale = 1 } = {}) => {
  let attached = null
  const e = {
    exited: false,
    net: () => attached,
    setNet(net) { attached = net; return net },
  }
  const f = { ci: e, options: { sharedNet }, net: undefined }
  const context = {
    e,
    f,
    Al: createNet,
    console: { log() {}, error() {} },
    Promise,
    setTimeout(callback, ms) { return setTimeout(callback, Math.max(1, ms * timeoutScale)) },
    clearTimeout,
  }
  vm.runInNewContext(lazyApi, context, { timeout: 5_000 })
  return { e, f, get attached() { return attached } }
}
{
  let createCount = 0
  let resolveNetwork
  const networkReady = new Promise((resolve) => { resolveNetwork = resolve })
  const harness = makeLazyIpxHarness({ createNet: async () => { createCount++; return networkReady } })
  assert.equal(createCount, 0, '单机 DOS 初始化本身不能建立 WebRTC peer')
  const first = harness.e.__8bitgoEnsureIpxNetwork()
  const second = harness.e.__8bitgoEnsureIpxNetwork()
  assert.equal(createCount, 1, '快速重复点击只能建立一个 WebRTC peer')
  const network = { peerId: 22, shutdownCount: 0, shutdown() { this.shutdownCount++ } }
  resolveNetwork(network)
  assert.strictEqual(await first, network)
  assert.strictEqual(await second, network)
  assert.strictEqual(harness.attached, network, '网络应挂到当前会话而不是重启 DOS')
  assert.strictEqual(await harness.e.__8bitgoEnsureIpxNetwork(), network, '已初始化的网络应复用')
  harness.e.__8bitgoReleaseIpxNetwork()
  assert.equal(harness.attached, null, '关闭 IPX 应从 CI 摘掉网络')
  assert.equal(network.shutdownCount, 1, '本站创建的网络应关闭')
}
{
  let resolveNetwork
  const networkReady = new Promise((resolve) => { resolveNetwork = resolve })
  const harness = makeLazyIpxHarness({ createNet: async () => networkReady })
  const pending = harness.e.__8bitgoEnsureIpxNetwork()
  harness.e.__8bitgoReleaseIpxNetwork()
  const late = { peerId: 23, shutdownCount: 0, shutdown() { this.shutdownCount++ } }
  resolveNetwork(late)
  await assert.rejects(pending, /cancelled/)
  assert.equal(harness.attached, null, '离页后的迟到结果不能挂回已经销毁的游戏')
  assert.equal(late.shutdownCount, 1, '离页后的迟到网络必须关闭')
}
{
  let resolveNetwork
  const networkReady = new Promise((resolve) => { resolveNetwork = resolve })
  const harness = makeLazyIpxHarness({ createNet: async () => networkReady, timeoutScale: 0.0001 })
  const pending = harness.e.__8bitgoEnsureIpxNetwork()
  await assert.rejects(pending, /timed out/)
  const late = { peerId: 24, shutdownCount: 0, shutdown() { this.shutdownCount++ } }
  resolveNetwork(late)
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(harness.attached, null, '初始化超时后的迟到结果不能挂到会话')
  assert.equal(late.shutdownCount, 1, '初始化超时后的迟到 peer 必须关闭')
}
{
  const shared = { peerId: 25, shutdownCount: 0, shutdown() { this.shutdownCount++ } }
  const harness = makeLazyIpxHarness({ sharedNet: shared, createNet: async () => shared })
  assert.strictEqual(await harness.e.__8bitgoEnsureIpxNetwork(), shared)
  harness.e.__8bitgoReleaseIpxNetwork()
  assert.strictEqual(harness.attached, shared, '共享 Net 必须由共享持有方管理')
  assert.equal(shared.shutdownCount, 0, '不能关闭其它会话持有的共享 Net')
}

// 在真正的发布版 emulators.js 上验证动态 attach、收包轮询、detach 和连接超时，不只检查补丁字符串。
const runtimeContext = {
  console,
  Promise,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  Uint8Array,
  ArrayBuffer,
  TextEncoder,
  TextDecoder,
  URL,
  Blob,
  WebAssembly,
  Map,
  Set,
  WeakMap,
  WeakSet,
  Symbol,
  Number,
  Math,
  Object,
  Array,
  Error,
  Reflect,
  Date,
  RegExp,
  JSON,
}
runtimeContext.global = runtimeContext
runtimeContext.window = runtimeContext
runtimeContext.self = runtimeContext
runtimeContext.globalThis = runtimeContext
runtimeContext.navigator = {}
runtimeContext.document = { createElement() { return {} }, querySelector() { return null } }
vm.runInNewContext(emulators, runtimeContext, { timeout: 5_000 })
let messageHandler
const messages = []
const transport = {
  sessionId: 'ipx-test',
  net: null,
  initMessageHandler(handler) { messageHandler = handler },
  sendMessageToServer(name, props) { messages.push({ name, props }) },
}
const ciPromise = runtimeContext.emulators.backend([], transport, () => {}, {})
messageHandler('ws-server-ready', { sessionId: 'ipx-test' })
const ci = await ciPromise
let incoming = true
let polled = 0
const net = {
  peerId: 123,
  connected: new Set(),
  wait() { polled++ },
  recvBinary() {
    if (!incoming) return null
    incoming = false
    return { peerId: 456, data: Uint8Array.from([1, 2, 3]) }
  },
  registerAlias: async () => {},
  unregisterAlias() {},
  queryAliases: async () => [],
}
ci.setNet(net)
await new Promise((resolve) => setTimeout(resolve, 30))
assert.equal(ci.net(), net, '运行中的 CI 应能读到按需挂载的 Net')
assert.ok(polled > 0, '按需挂载后必须启动网络轮询')
assert.ok(messages.some((item) => item.name === 'wc-net-peer-id' && item.props.peerId === 123), 'worker 必须收到新 peer id')
assert.ok(messages.some((item) => item.name === 'wc-net-received' && item.props.peerId === 456), '网络收包必须继续转发到 worker')
const pendingConnect = ci.networkConnect(0, '456')
assert.equal(ci.cancelNetworkConnect(), true, '握手超时应能清除正在等待的连接')
await assert.rejects(pendingConnect, /timed out/)
assert.ok(messages.some((item) => item.name === 'wc-disconnect'), '取消握手必须通知 DOSBox 停止连接')
const pendingDisconnect = ci.networkDisconnect(0)
assert.equal(ci.cancelNetworkDisconnect(), true, '断开回执超时应能清除底层状态锁')
await pendingDisconnect
ci.setNet(null)
assert.equal(ci.net(), null, '离开 IPX 房间后应能停止轮询并摘除网络')
const exit = ci.exit()
messageHandler('ws-exit', { sessionId: 'ipx-test' })
await exit

console.log('js-dos IPX 地址、按需初始化、弱网超时与运行时挂载回归通过')
