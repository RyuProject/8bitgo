import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { createNetplayStateUploadQueue, netplayStateFingerprint } from '../src/emulator/netplayStateUpload.ts'
import { decodeNetplayStateBytes, prepareNetplayStateUploadBody, readStreamWithLimit, selectNetplayStateUploadBody, streamNetplayStateBytes } from '../src/emulator/netplayStateCompression.ts'
import { restoreNetplayState } from '../src/emulator/netplayStateRestore.ts'
import { createRequestTimeout, RequestTimeoutError, withRequestTimeout } from '../src/services/requestTimeout.ts'

const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (condition) => {
  for (let i = 0; i < 30 && !condition(); i++) await wait(0)
  assert.ok(condition(), '异步上传队列应在有限时间内推进')
}

// EmulatorJS 的底层数字返回值不可靠；仅校验请求可提交，空状态、缺少方法或同步异常仍须拦截。
{
  const state = new Uint8Array([1, 2, 3])
  let received = null
  assert.equal(restoreNetplayState({ loadState: (value) => { received = value; return true } }, state), null)
  assert.equal(received, state, '接管必须把服务端还原的原始状态交给核心')
  assert.equal(restoreNetplayState({ loadState: () => false }, state), null, '底层 0 不代表异步状态恢复失败')
  assert.equal(restoreNetplayState({ loadState: () => undefined }, state), null, '旧版公开接口无返回值时仍应提交接管')
  assert.match(restoreNetplayState({ loadState: () => { throw new Error('bad state') } }, state), /bad state/)
  assert.match(restoreNetplayState({ loadState: () => true }, new Uint8Array()), /存档为空/)
  assert.match(restoreNetplayState({}, state), /加载器不可用/)
}

// 一份上传未结束时只允许一个请求在途，多个新快照折叠成最新的一份。
const calls = []
const completions = []
const queue = createNetplayStateUploadQueue((state, keepalive) => {
  calls.push({ value: state[0], keepalive })
  return new Promise((resolve) => completions.push(resolve))
})
queue.submit('a', new Uint8Array([1]))
await until(() => calls.length === 1)
queue.submit('b', new Uint8Array([2]))
queue.submit('c', new Uint8Array([3]))
assert.equal(calls.length, 1, '在途请求不能并发覆盖房间存档')
completions.shift()(true)
await until(() => calls.length === 2)
assert.deepEqual(calls.map((c) => c.value), [1, 3], '中间态折叠，只发送最新快照')
completions.shift()(false)
await wait()
queue.submit('c', new Uint8Array([3]))
await until(() => calls.length === 3)
assert.equal(calls[2].value, 3, '失败的存档必须允许下一轮重试')
completions.shift()(true)
await wait()
queue.submit('c', new Uint8Array([3]))
await wait()
assert.equal(calls.length, 3, '成功上传的相同快照无需重复发送')

// 离页快照必须越过仍在等待弱网响应的普通上传，并以更高版本号发送。
const unloadCalls = []
let finishOldUpload
const unloadQueue = createNetplayStateUploadQueue((state, keepalive, revision) => {
  unloadCalls.push({ value: state[0], keepalive, revision })
  if (!keepalive) return new Promise((resolve) => { finishOldUpload = resolve })
  return Promise.resolve(true)
})
unloadQueue.submit('old', Uint8Array.of(1))
assert.equal(unloadCalls.length, 1, '普通上传同步进入在途状态')
unloadQueue.submit('new', Uint8Array.of(2), true)
assert.deepEqual(unloadCalls, [
  { value: 1, keepalive: false, revision: 1 },
  { value: 2, keepalive: true, revision: 2 },
], 'pagehide 不等待旧请求，并给快照更高版本')
await wait()
finishOldUpload(true)
await wait()
unloadQueue.submit('new', Uint8Array.of(2))
await wait()
assert.equal(unloadCalls.length, 2, '较旧请求晚完成不能覆盖最新上传指纹')

// 旧版每两字节采一个点会漏掉 index 1；新指纹扫描完整存档，但不保留额外的大快照。
const collisionCalls = []
const collisionCompletions = []
const collisionQueue = createNetplayStateUploadQueue((state) => {
  collisionCalls.push(state.slice())
  return new Promise((resolve) => collisionCompletions.push(resolve))
})
const sampled = new Uint8Array(1024)
const sampledFingerprint = netplayStateFingerprint(sampled)
collisionQueue.submit(sampledFingerprint, sampled)
await until(() => collisionCalls.length === 1)
collisionCompletions.shift()(true)
await wait()
const changedBetweenSamples = sampled.slice()
changedBetweenSamples[1] = 1
assert.notEqual(netplayStateFingerprint(changedBetweenSamples), sampledFingerprint, '采样点间的单字节变化必须更新完整指纹')
collisionQueue.submit(netplayStateFingerprint(changedBetweenSamples), changedBetweenSamples)
await until(() => collisionCalls.length === 2)
assert.equal(collisionCalls[1][1], 1, '未采样字节变化不能被指纹碰撞吞掉')
collisionCompletions.shift()(true)
await wait()
collisionQueue.submit(netplayStateFingerprint(changedBetweenSamples), changedBetweenSamples)
await wait()
assert.equal(collisionCalls.length, 2, '逐字节相同的快照仍跳过重复上传')

// 网络响应和 gzip 展开均有大小上限，损坏 gzip 不能伪装成可读存档。
const smallState = Uint8Array.from({ length: 4096 }, (_, i) => i % 251)
const compressedState = new Uint8Array(gzipSync(smallState))
const nativeBlob = globalThis.Blob
try {
  globalThis.Blob = undefined
  assert.deepEqual(await readStreamWithLimit(streamNetplayStateBytes(smallState)), smallState, '字节流包装不依赖 Blob')
  assert.deepEqual(await decodeNetplayStateBytes(compressedState), smallState, '合法 gzip 存档可不经 Blob 直接流式解压')
} finally {
  globalThis.Blob = nativeBlob
}
await assert.rejects(decodeNetplayStateBytes(new Uint8Array()), /empty netplay state/, '空响应不能伪装成有效接管存档')
const selectedCompressedOne = selectNetplayStateUploadBody(smallState, new Blob([compressedState]))
const selectedCompressedTwo = selectNetplayStateUploadBody(smallState, new Blob([compressedState]))
assert.ok(selectedCompressedOne instanceof Blob && selectedCompressedTwo instanceof Blob, '确定性策略都选择压缩包')
assert.deepEqual(new Uint8Array(await selectedCompressedOne.arrayBuffer()), new Uint8Array(await selectedCompressedTwo.arrayBuffer()), '压缩策略对同一份快照内容确定')
assert.ok(selectNetplayStateUploadBody(smallState, new Blob([compressedState])) instanceof Blob, '确实变小的存档继续走 gzip，节省上行流量')
const nativeCompressionStream = globalThis.CompressionStream
try {
  globalThis.CompressionStream = class {
    constructor() { throw new Error('mobile compression allocation failed') }
  }
  assert.equal(await prepareNetplayStateUploadBody(smallState), smallState,
    '浏览器压缩器存在但初始化失败时仍应上传合法原始存档')
  globalThis.CompressionStream = class {
    constructor() {
      // 真实 TransformStream 让 pipeThrough 正常接管，再模拟弱设备压缩期间出错。
      return new TransformStream({ transform() { throw new Error('mobile compression stream failed') } })
    }
  }
  assert.equal(await prepareNetplayStateUploadBody(smallState), smallState,
    '压缩流处理或收集失败时仍应上传合法原始存档')
} finally {
  globalThis.CompressionStream = nativeCompressionStream
}
assert.ok(await prepareNetplayStateUploadBody(smallState) instanceof Blob,
  '正常压缩可用时继续发送更小的 gzip 存档')
let noiseSeed = 0x12345678
const noisyState = new Uint8Array(4096)
for (let i = 0; i < noisyState.length; i++) {
  noiseSeed ^= noiseSeed << 13
  noiseSeed ^= noiseSeed >>> 17
  noiseSeed ^= noiseSeed << 5
  noisyState[i] = noiseSeed & 0xff
}
const noisyGzip = new Blob([gzipSync(noisyState)])
assert.ok(noisyGzip.size >= noisyState.byteLength, '测试夹具覆盖压缩略大于原存档的情况')
assert.equal(selectNetplayStateUploadBody(noisyState, noisyGzip), noisyState, '压缩没有变小时原始合法存档仍上传')
const originalDecompressionStream = Object.getOwnPropertyDescriptor(globalThis, 'DecompressionStream')
Object.defineProperty(globalThis, 'DecompressionStream', { configurable: true, value: undefined })
try {
  assert.deepEqual(await decodeNetplayStateBytes(compressedState), smallState, '旧浏览器使用按需 fflate 退路仍可解压')
  await assert.rejects(
    decodeNetplayStateBytes(new Uint8Array(gzipSync(new Uint8Array(1025))), 1024),
    RangeError,
    '旧浏览器的 gzip 退路也必须限制展开尺寸',
  )
  const forgedSizeBomb = new Uint8Array(gzipSync(new Uint8Array(2 * 1024 * 1024)))
  forgedSizeBomb.fill(0, forgedSizeBomb.length - 4)
  await assert.rejects(
    decodeNetplayStateBytes(forgedSizeBomb, 1024),
    RangeError,
    '伪造较小 ISIZE 的压缩炸弹也必须在小块流式展开时提前拒绝',
  )
} finally {
  if (originalDecompressionStream) Object.defineProperty(globalThis, 'DecompressionStream', originalDecompressionStream)
  else delete globalThis.DecompressionStream
}
await assert.rejects(
  decodeNetplayStateBytes(new Uint8Array(gzipSync(new Uint8Array(1025))), 1024),
  RangeError,
  '超过上限的 gzip 展开必须失败关闭',
)
await assert.rejects(
  decodeNetplayStateBytes(new Uint8Array([0x1f, 0x8b, 0, 0])),
  undefined,
  '损坏 gzip 不能作为存档返回',
)
await assert.rejects(
  readStreamWithLimit(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(8)); controller.enqueue(new Uint8Array(8)); controller.close() } }), 12),
  RangeError,
  '下载的原始响应也必须有大小上限',
)

// 请求 scope 同时支持主动取消与超时，dispose 必须清理计时器。
const timeout = createRequestTimeout(10)
await wait(20)
assert.equal(timeout.signal.aborted, true, '网络半开时请求应按时取消')
timeout.dispose()

const parent = new AbortController()
const child = createRequestTimeout(1000, parent.signal)
parent.abort()
assert.equal(child.signal.aborted, true, 'effect 清理时父信号应取消在途请求')
child.dispose()

const disposable = createRequestTimeout(20)
disposable.dispose()
await wait(30)
assert.equal(disposable.signal.aborted, false, '请求结束后计时器必须清掉，避免误触发')

let requestAborted = false
await assert.rejects(
  withRequestTimeout(10, undefined, (signal) => new Promise(() => {
    signal.addEventListener('abort', () => { requestAborted = true }, { once: true })
  })),
  RequestTimeoutError,
  '即使底层请求没有响应 abort，页面流程也必须在时限内结束',
)
assert.equal(requestAborted, true, '超时需要同时取消底层请求')
const caller = new AbortController()
const callerRequest = withRequestTimeout(1000, caller.signal, (signal) => new Promise((_, reject) => {
  signal.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), { once: true })
}))
caller.abort()
await assert.rejects(callerRequest, { name: 'AbortError' }, '页面离开触发的取消不能伪装成超时')
const alreadyCancelled = new AbortController()
alreadyCancelled.abort()
let cancelledOperationStarted = false
await assert.rejects(
  withRequestTimeout(1000, alreadyCancelled.signal, async () => {
    cancelledOperationStarted = true
    return true
  }),
  { name: 'AbortError' },
  '已取消的页面不能再启动新请求',
)
assert.equal(cancelledOperationStarted, false, '父信号已取消时不启动底层工作')

const service = readFileSync(new URL('../src/services/netplay.ts', import.meta.url), 'utf8')
for (const method of ['uploadState', 'downloadState', 'claimRoom', 'migrateRoom']) {
  const start = service.indexOf(`export async function ${method}`)
  assert.ok(start >= 0, `${method} 必须导出`)
  const next = service.indexOf('\nexport ', start + 1)
  const body = service.slice(start, next < 0 ? undefined : next)
  assert.match(body, /createRequestTimeout\(/, `${method} 必须有请求时限`)
  assert.match(body, /signal: request\.signal/, `${method} 必须把取消信号交给 fetch`)
  assert.match(body, /request\.dispose\(\)/, `${method} 必须在完成后清理时限`)
}
const downloadStateStart = service.indexOf('export async function downloadState')
const downloadStateEnd = service.indexOf('\nexport ', downloadStateStart + 1)
const downloadStateBody = service.slice(downloadStateStart, downloadStateEnd)
assert.match(downloadStateBody, /readStreamWithLimit\(res\.body/, '接管下载必须在读取响应时限制原始包体')
assert.match(downloadStateBody, /decodeNetplayStateBytes/, '接管下载必须限制 gzip 展开尺寸')
assert.doesNotMatch(downloadStateBody, /res\.arrayBuffer\(\)/, '不能无上限地把网络响应一次性读进内存')
const uploadStateStart = service.indexOf('export async function uploadState')
const uploadStateEnd = service.indexOf('\nexport ', uploadStateStart + 1)
const uploadStateBody = service.slice(uploadStateStart, uploadStateEnd)
assert.match(uploadStateBody, /x-netplay-state-revision/, '存档上传必须携带单调版本以防网络乱序覆盖')
assert.match(uploadStateBody, /prepareNetplayStateUploadBody\(state/, '上传必须通过有原始存档退路的压缩策略')
const compressionSource = readFileSync(new URL('../src/emulator/netplayStateCompression.ts', import.meta.url), 'utf8')
assert.match(compressionSource, /streamNetplayStateBytes\(raw\)/, '大存档压缩必须直接使用原字节流，避免 Blob 整份复制')

const pageData = readFileSync(new URL('../src/services/pageData.ts', import.meta.url), 'utf8')
assert.match(pageData, /PAGE_DATA_TIMEOUT_MS = 20_000/, '页面数据必须有上限，不能让骨架屏永久等待')
assert.match(pageData, /withRequestTimeout\(PAGE_DATA_TIMEOUT_MS/, '首屏与续页请求必须共用有界请求')
const infinite = readFileSync(new URL('../src/services/infinite.ts', import.meta.url), 'utf8')
assert.match(infinite, /activeRequest\.current\?\.abort\(\)/, '切筛选或离开页面必须取消旧续页下载')
assert.match(infinite, /fetchPage\(next, controller\.signal\)/, '续页请求必须接收可取消信号')
assert.match(infinite, /renderedKeyRef\.current !== keyAtStart/, '筛选切换后的 effect 前也不能接入旧响应')

const adapter = readFileSync(new URL('../src/emulator/adapters/emulatorjs.ts', import.meta.url), 'utf8')
assert.match(adapter, /createNetplayStateUploadQueue\(/, '房间存档上传使用有界队列')
assert.match(adapter, /uploadQueue\.submit\(fp, state, force\)/, '只在队列确认成功后记录上传指纹')
assert.match(adapter, /createNetplayStateUploadQueue\(\(state, keepalive, revision\) =>/, '上传适配器必须把队列版本传入服务请求')
assert.doesNotMatch(adapter, /lastFingerprint\s*=\s*fp/, '请求发出前不能把存档误记成已托管')
const takeoverRestoreStart = adapter.indexOf('// 接手别人的房间：先提交房主状态')
const takeoverRestoreEnd = adapter.indexOf('// 观众：', takeoverRestoreStart)
const takeoverRestoreBody = adapter.slice(takeoverRestoreStart, takeoverRestoreEnd)
assert.match(takeoverRestoreBody, /if \(cfg\.initialState\)/, '接手存档存在时必须执行恢复，而不是跳过')
assert.match(takeoverRestoreBody, /restoreNetplayState\(stateManager, cfg\.initialState\)/, '接管必须走验证核心返回值的统一恢复路径')
assert.match(takeoverRestoreBody, /if \(restoreError\)/, '空存档、缺少加载器或核心拒绝都必须停止接管')
assert.match(takeoverRestoreBody, /failNetplay\(rt\.netplayStateRestoreFailed\)/, '存档加载失败必须告知玩家并停止开房')
assert.match(takeoverRestoreBody, /await loadArcadeState\(stateManager, cfg\.initialState\)/, '街机接管须等待核心完成恢复')
assert.match(takeoverRestoreBody, /if \(restoreError\) \{[\s\S]*?failNetplay\(rt\.netplayStateRestoreFailed\)\s*return/, '任何恢复失败都必须在开房前返回')
const ejsEngine = readFileSync(new URL('../public/emulatorjs/emulator.min.js', import.meta.url), 'utf8')
assert.ok(ejsEngine.includes('this.functions.loadState("game.state",0);setTimeout(()=>{try{this.FS.unlink("game.state")}catch(t){}},5e3)}'), 'EmulatorJS loadState 应沿用无返回值接口')
assert.ok(!ejsEngine.includes('return!!e'), '底层 load_state 的数字返回值不能被当作恢复成功位')
const loadStateStart = ejsEngine.indexOf('loadState(t){try{this.FS.unlink("game.state")')
const loadStateEnd = ejsEngine.indexOf('}screenshot()', loadStateStart)
assert.ok(loadStateStart >= 0 && loadStateEnd > loadStateStart, '必须能从实际引擎产物中定位 GameManager.loadState')
const loadStateMethod = ejsEngine.slice(loadStateStart, loadStateEnd + 1)
const engineLoadState = new Function('setTimeout', `return ({${loadStateMethod}}).loadState`)(() => 1)
for (const coreResult of [1, 0, undefined]) {
  const manager = {
    FS: { unlink() {}, writeFile() {} },
    clearEJSResetTimer() {},
    functions: { loadState: () => coreResult },
  }
  assert.equal(engineLoadState.call(manager, new Uint8Array([1])), undefined, `核心读档返回 ${String(coreResult)} 时引擎仍应保持无返回值契约`)
}

// 输入帧只能留在房主当前帧附近；访客不消费 inputsData，收下房主回声只会永久涨内存。
const dataMessageStart = ejsEngine.indexOf('dataMessage(t){')
const dataMessageEnd = ejsEngine.indexOf('sendMessage(t){', dataMessageStart)
assert.ok(dataMessageStart >= 0 && dataMessageEnd > dataMessageStart, '必须能定位实际引擎的 dataMessage')
const engineDataMessage = new Function(`return ({${ejsEngine.slice(dataMessageStart, dataMessageEnd)}}).dataMessage`)()
const sentAcks = []
const guestInputs = []
const guestManager = {
  owner: false,
  currentFrame: 100,
  inputsData: {},
  sendMessage: (message) => sentAcks.push(message),
  emu: { gameManager: { functions: { simulateInput: (...input) => guestInputs.push(input) } } },
}
engineDataMessage.call(guestManager, { 'sync-control': [
  { frame: 120, connected_input: [0, 1, 1] },
  { frame: 1_000_000, connected_input: [0, 1, 0] },
  { frame: 2_147_483_648, connected_input: [0, 1, 1] },
  { frame: '120x', connected_input: [0, 1, 1] },
] })
assert.deepEqual(guestManager.inputsData, {}, '访客不能永久缓存自己不会消费的控制帧')
assert.equal(guestInputs.length, 0, '访客只确认控制消息，不在本地核心重复执行')
assert.deepEqual(sentAcks, [{ frameAck: 120 }, { frameAck: 1_000_000 }], '访客仍确认合法帧，非法整数帧被丢弃')

const hostInputs = []
const host = {
  owner: true,
  currentFrame: 100,
  inputsData: {},
  sendMessage: () => {},
  emu: { gameManager: { functions: { simulateInput: (...input) => hostInputs.push(input) } } },
}
const attack = Array.from({ length: 2_000 }, (_, i) => ({
  frame: i < 500 ? 50 : i < 1_000 ? 150 : i < 1_500 ? 220 : 2_147_483_647,
  connected_input: [0, i % 64, i % 2],
}))
engineDataMessage.call(host, { 'sync-control': attack })
const pendingFrames = Object.keys(host.inputsData).map(Number)
assert.ok(pendingFrames.every((frame) => frame >= 100 && frame <= 220), '过期帧并入当前帧，超前帧不能越过两秒窗口')
assert.ok(pendingFrames.length <= 121, 'pending 帧键始终有硬上限')
assert.ok(Object.values(host.inputsData).every((queue) => queue.length <= 32), '每个待处理帧最多 32 条输入')
assert.equal(hostInputs.length, 96, '伪造帧洪泛被帧窗与每帧上限截住')
const channelQueueLogic = 'const i=this.currentFrame||0,n=this.inputsData[i]||(this.inputsData[i]=[]);if(n.length>=64)return;n.push({frame:i,connected_input:[e.player,e.index,e.value]}),this.emu.gameManager&&this.emu.gameManager.functions&&this.emu.gameManager.functions.simulateInput&&this.emu.gameManager.functions.simulateInput(e.player,e.index,e.value)'
assert.ok(ejsEngine.includes(channelQueueLogic), 'DataChannel 在同一帧的输入积压也必须有上限')
const channelHandler = new Function('e', channelQueueLogic)
const channelInputs = []
const channelTarget = {
  currentFrame: 10,
  inputsData: {},
  emu: { gameManager: { functions: { simulateInput: (...input) => channelInputs.push(input) } } },
}
for (let i = 0; i < 200; i++) channelHandler.call(channelTarget, { player: 1, index: i % 64, value: i % 2 })
assert.equal(channelTarget.inputsData[10].length, 64, 'DataChannel 队列冻结时每帧最多保留 64 条')
assert.equal(channelInputs.length, 64, '超过帧队列上限的数据不再灌进核心')

const player = readFileSync(new URL('../src/emulator/EmulatorPlayer.tsx', import.meta.url), 'utf8')
assert.match(player, /if \(!claim\) \{[\s\S]{0,300}retryClaim\(\)/, '认领失败必须主动重查，不能依赖已消费的 SSE')
assert.match(player, /downloadState\(roomId, claim, \{ signal: request\.signal \}\)/, 'effect 清理必须能取消存档下载')
const missingState = player.indexOf('if (room.hasState && (!state || state.byteLength === 0))')
const takeover = player.indexOf('startP2p(undefined, { from: roomId, state })', missingState)
assert.ok(missingState >= 0 && takeover > missingState, '存档下载失败时不能用空进度启动接管')
const claimFailureBody = player.slice(missingState, takeover)
assert.match(claimFailureBody, /claimTokenRef\.current = ''/, '存档下载失败后必须清掉已过期的本地认领令牌')
assert.match(player, /room\.awaitingHost && !room\.claimed[\s\S]{0,180}room\.nextHostUserId/, '只在服务端认领窗口关闭后才允许再次接手')
const connectionFailedStart = player.indexOf('onConnectionFailed: (message) =>')
const connectionFailedEnd = player.indexOf('onToken: (tk) =>', connectionFailedStart)
const connectionFailedBody = player.slice(connectionFailedStart, connectionFailedEnd)
for (const ref of ['claimTokenRef', 'migrateFromRef', 'migrateToRef']) {
  assert.match(connectionFailedBody, new RegExp(`${ref}\\.current = ''`), `接管失败后必须清理旧的 ${ref}`)
}

console.log('✅ 联机存档上传队列、请求超时与接管生命周期通过')
