/**
 * jsnes 双人联机的协议回归：加入房、握手竞态、ICE 排队、ROM/状态对账。
 * 这里用假的 WebSocket / WebRTC，不开端口，也不依赖浏览器。
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { readFileSync } from 'node:fs'
import { build } from 'esbuild'
import { NES } from 'jsnes'

const built = await build({
  stdin: {
    contents: "export * from './src/emulator/jsnesNetplay.ts'",
    resolveDir: process.cwd(),
    sourcefile: 'jsnes-netplay-test-entry.ts',
    loader: 'ts',
  },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'esm',
  logLevel: 'silent',
  plugins: [{
    name: 'netplay-stub',
    setup(api) {
      api.onResolve({ filter: /^@\/services\/netplay$/ }, () => ({ path: 'netplay', namespace: 'test' }))
      api.onLoad({ filter: /.*/, namespace: 'test' }, () => ({
        contents: `
          export const NETPLAY_URL = 'http://unit.test/netplay'
          export const fetchIceConfig = () => globalThis.__fetchIceConfig()
        `,
        loader: 'js',
      }))
      api.onResolve({ filter: /^@\// }, (args) => ({ path: path.join(process.cwd(), 'src', `${args.path.slice(2)}.ts`) }))
    },
  }],
})

globalThis.window = globalThis
globalThis.location = { protocol: 'http:', href: 'http://app.test/games/demo' }
globalThis.__fetchIceConfig = async () => ({ iceServers: [{ urls: 'stun:test' }], hasTurn: false, expiry: 0 })

class FakeWebSocket {
  static OPEN = 1
  static all = []
  constructor(url) {
    this.url = url
    this.readyState = 0
    this.sent = []
    FakeWebSocket.all.push(this)
  }
  open() {
    this.readyState = FakeWebSocket.OPEN
    this.onopen?.()
  }
  receive(value) {
    this.onmessage?.({ data: JSON.stringify(value) })
  }
  send(value) {
    this.sent.push(JSON.parse(value))
  }
  close() {
    if (this.readyState > FakeWebSocket.OPEN) return
    this.readyState = 3
    this.onclose?.()
  }
}
globalThis.WebSocket = FakeWebSocket

class FakePeerConnection {
  static all = []
  constructor(config) {
    this.config = config
    this.connectionState = 'new'
    this.signalingState = 'stable'
    this.remoteDescription = null
    this.localDescription = null
    this.offerOptions = []
    this.added = []
    FakePeerConnection.all.push(this)
  }
  createDataChannel() {
    return new FakeDataChannel()
  }
  getConfiguration() {
    return this.config
  }
  setConfiguration(config) {
    this.config = config
  }
  async createOffer(options) {
    this.offerOptions.push(options)
    return { type: 'offer', sdp: 'offer' }
  }
  async createAnswer() {
    return { type: 'answer', sdp: 'answer' }
  }
  async setLocalDescription(value) {
    this.localDescription = { ...value, toJSON() { return value } }
    this.signalingState = value.type === 'offer' ? 'have-local-offer' : 'stable'
  }
  async setRemoteDescription(value) {
    await Promise.resolve()
    this.remoteDescription = value
    this.signalingState = value.type === 'answer' ? 'stable' : 'have-remote-offer'
  }
  async addIceCandidate(value) {
    if (!this.remoteDescription) throw new Error('InvalidStateError')
    this.added.push(value)
  }
  close() {
    this.connectionState = 'closed'
  }
}
globalThis.RTCPeerConnection = FakePeerConnection

class FakeDataChannel extends EventTarget {
  constructor() {
    super()
    this.readyState = 'connecting'
    this.bufferedAmount = 0
    this.bufferedAmountLowThreshold = 0
    this.peer = null
  }
  send(value) {
    if (this.readyState !== 'open') throw new Error('channel closed')
    queueMicrotask(() => this.peer?.onmessage?.({ data: value }))
  }
  open() {
    this.readyState = 'open'
    this.onopen?.()
  }
  close() {
    if (this.readyState === 'closed') return
    this.readyState = 'closed'
    this.onclose?.()
  }
}

const mod = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].contents).toString('base64')}`)
const { JsnesNetplay, jsnesNetplaySocketUrl, jsnesRomFingerprint, releaseNetplaySeatInputs } = mod
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
const baseOptions = (overrides = {}) => ({
  seat: 0,
  gameId: 'rom-a',
  captureInitialState: () => ({ cpu: [1, 2, 3], ram: 'state' }),
  applyInitialState: () => {},
  ...overrides,
})

// 生产配置是同源相对路径；不能把 `/netplay` 当成 URL 的 origin 传给 URL 构造器。
assert.equal(
  jsnesNetplaySocketUrl('/netplay', 'https://8bitgo.com/games/demo'),
  'wss://8bitgo.com/jsnes-netplay',
)
assert.equal(
  jsnesNetplaySocketUrl('https://relay.example.net/netplay', 'https://8bitgo.com/games/demo'),
  'wss://relay.example.net/jsnes-netplay',
)
// 离房 / 断线时要释放双方最后施加到核心里的按键；链路断在 keydown 与 keyup 之间也不能卡键。
{
  const applied = { 0: (1 << 0) | (1 << 7), 1: (1 << 4) | (1 << 9) }
  const released = []
  releaseNetplaySeatInputs(applied, (seat, action) => released.push([seat, action]))
  assert.deepEqual(released, [[0, 'a'], [0, 'right'], [1, 'up'], [1, 'turboB']])
  assert.deepEqual(applied, { 0: 0, 1: 0 }, '已释放的位图要归零，避免重复松键')

  const untouched = { 0: -1, 1: -1 }
  releaseNetplaySeatInputs(untouched, () => assert.fail('未施加过输入的座位不应发送 keyup'))
  assert.deepEqual(untouched, { 0: 0, 1: 0 })
}

// 输入延迟既来自房间设置，也可能在握手时由对端传入；两种入口都必须夹在安全范围内。
for (const [input, expected] of [[-3, 0], [2.9, 2], [99, 8], [Number.NaN, 2]]) {
  const peer = new JsnesNetplay(baseOptions({ bufferFrames: input }))
  assert.equal(peer.bufferFrames, expected)
  peer.close()
}
{
  const peer = new JsnesNetplay(baseOptions())
  peer.setBuffer(-1)
  assert.equal(peer.bufferFrames, 0)
  peer.setBuffer(100)
  assert.equal(peer.bufferFrames, 8)
  peer.setBuffer(Number.NaN)
  assert.equal(peer.bufferFrames, 2)
  peer.close()
}

// 旧版构造函数没把 opts.roomId 写进实例，访客点“加入”实际发的是 host。
{
  const guest = new JsnesNetplay(baseOptions({ seat: 1, roomId: 'ABC123' }))
  const connected = guest.connect()
  const ws = FakeWebSocket.all.at(-1)
  assert.equal(ws.url, 'ws://unit.test/jsnes-netplay')
  ws.open()
  assert.deepEqual(ws.sent[0], { type: 'join', roomId: 'abc123' })
  ws.receive({ type: 'joined', roomId: 'abc123', host: 'host-1', seat: 1 })
  await connected
  guest.close()
}

// UI 回调异常不能截断房间握手，否则 connect() 会悬挂到超时、服务端房间也会被白占。
{
  const host = new JsnesNetplay(baseOptions({
    onRoom: () => { throw new Error('panel unmounted') },
    onPeerCount: () => { throw new Error('panel unmounted') },
  }))
  const connected = host.connect()
  const ws = FakeWebSocket.all.at(-1)
  ws.open()
  ws.receive({ type: 'room', roomId: 'room-callbacks', seat: 0 })
  await connected
  await tick()
  assert.ok(FakePeerConnection.all.length > 0, 'UI 回调失败后仍要创建 WebRTC 连接')
  host.close()
}

// Cloudflare 会关闭双向静默的 WebSocket；客户端必须保活，并在关闭时清理心跳。
{
  const originalSetInterval = globalThis.setInterval
  const originalClearInterval = globalThis.clearInterval
  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout
  const intervals = new Map()
  const timeouts = new Map()
  let nextTimerId = 1
  globalThis.setInterval = (callback, delay) => {
    const id = nextTimerId++
    intervals.set(id, { callback, delay })
    return id
  }
  globalThis.clearInterval = (id) => intervals.delete(id)
  globalThis.setTimeout = (callback, delay) => {
    const id = nextTimerId++
    timeouts.set(id, { callback, delay })
    return id
  }
  globalThis.clearTimeout = (id) => timeouts.delete(id)
  try {
    const neverOpens = new JsnesNetplay(baseOptions())
    const neverOpensPromise = neverOpens.connect()
    const neverOpensWs = FakeWebSocket.all.at(-1)
    const connectDeadline = [...timeouts.entries()].find(([, timeout]) => timeout.delay === 15_000)
    assert.ok(connectDeadline, '信令连接应有有限的建立期限')
    timeouts.delete(connectDeadline[0])
    connectDeadline[1].callback()
    await assert.rejects(neverOpensPromise, /信令连接超时/)
    assert.equal(neverOpensWs.readyState, 3, '建立超时必须关闭仍在 CONNECTING 的 WebSocket，释放底层连接名额')

    const erroredBeforeOpen = new JsnesNetplay(baseOptions())
    const erroredBeforeOpenPromise = erroredBeforeOpen.connect()
    const erroredBeforeOpenWs = FakeWebSocket.all.at(-1)
    erroredBeforeOpenWs.onerror()
    await assert.rejects(erroredBeforeOpenPromise, /信令连接失败/)
    assert.equal(erroredBeforeOpenWs.readyState, 3, '建连阶段的 error 事件也必须关闭底层 WebSocket')

    const peer = new JsnesNetplay(baseOptions())
    const connected = peer.connect()
    const ws = FakeWebSocket.all.at(-1)
    ws.open()
    ws.receive({ type: 'room', roomId: 'heartbeat-room', seat: 0 })
    await connected
    const heartbeat = [...intervals.values()][0]
    assert.ok(heartbeat, '信令连接打开后应启动心跳')
    assert.ok(heartbeat.delay <= 30_000, '心跳周期应短于常见代理空闲期限')
    heartbeat.callback()
    const ping = ws.sent.find((message) => message.type === 'ping')
    assert.ok(ping?.id, '心跳应带唯一 ID 以匹配 pong')
    assert.ok([...timeouts.values()].some((timeout) => timeout.delay === 10_000), '每次心跳都应有无响应截止时间')
    ws.receive({ type: 'pong', id: 'stale-ping' })
    assert.ok([...timeouts.values()].some((timeout) => timeout.delay === 10_000), '过期 pong 不得延长或清除当前心跳截止时间')
    ws.receive({ type: 'pong', id: ping.id })
    assert.equal([...timeouts.values()].some((timeout) => timeout.delay === 10_000), false, '匹配的 pong 应清除截止时间')
    peer.close()
    assert.equal(intervals.size, 0, '离开房间时必须清理心跳 interval')
    assert.equal(timeouts.size, 0, '离开房间时必须清理所有未完成 timeout')

    let error = ''
    const stalled = new JsnesNetplay(baseOptions({ onError: (message) => { error = message } }))
    const stalledConnect = stalled.connect()
    const stalledWs = FakeWebSocket.all.at(-1)
    stalledWs.open()
    stalledWs.receive({ type: 'room', roomId: 'stalled-heartbeat-room', seat: 0 })
    await stalledConnect
    const stalledHeartbeat = Array.from(intervals.values())[0]
    stalledHeartbeat.callback()
    const deadlineEntry = Array.from(timeouts.entries()).find(([, timeout]) => timeout.delay === 10_000)
    assert.ok(deadlineEntry, '缺少 pong 时应安排失败截止')
    timeouts.delete(deadlineEntry[0])
    deadlineEntry[1].callback()
    assert.equal(error, '信令心跳无响应', '信令服务失联后应结束联机并恢复可控错误')
    assert.equal(intervals.size, 0, '心跳失败后也必须释放 interval')
    assert.equal(timeouts.size, 0, '心跳失败后也必须释放 timeout')
  } finally {
    globalThis.setInterval = originalSetInterval
    globalThis.clearInterval = originalClearInterval
    globalThis.setTimeout = originalSetTimeout
    globalThis.clearTimeout = originalClearTimeout
  }
}

// 房主收到 peer-joined 时 ICE 还没取回：offer 必须等待 PC，而不是静默丢掉。
{
  let releaseIce
  globalThis.__fetchIceConfig = () => new Promise((resolve) => { releaseIce = resolve })
  const host = new JsnesNetplay(baseOptions())
  const connected = host.connect()
  const ws = FakeWebSocket.all.at(-1)
  ws.open()
  ws.receive({ type: 'room', roomId: 'room-1', seat: 0 })
  await connected
  ws.receive({ type: 'peer-joined', guest: 'guest-1' })
  await tick()
  assert.equal(ws.sent.some((m) => m.type === 'signal'), false)
  releaseIce({ iceServers: [{ urls: 'stun:fresh' }], hasTurn: false, expiry: 0 })
  await tick()
  await tick()
  assert.equal(ws.sent.some((m) => m.type === 'signal' && m.data?.sdp?.type === 'offer'), true)
  host.close()
}

// 候选先于 SDP 到达时必须排队；WebRTC 不会替应用层重发丢掉的 ICE。
{
  globalThis.__fetchIceConfig = async () => ({ iceServers: [], hasTurn: false, expiry: 0 })
  const guest = new JsnesNetplay(baseOptions({ seat: 1, roomId: 'room-2' }))
  const connected = guest.connect()
  const ws = FakeWebSocket.all.at(-1)
  ws.open()
  ws.receive({ type: 'joined', roomId: 'room-2', host: 'host-2', seat: 1 })
  await connected
  ws.receive({ type: 'signal', from: 'host-2', data: { candidate: { candidate: 'ice-1' } } })
  ws.receive({ type: 'signal', from: 'host-2', data: { sdp: { type: 'offer', sdp: 'offer' } } })
  await tick()
  await tick()
  assert.deepEqual(FakePeerConnection.all.at(-1).added, [{ candidate: 'ice-1' }])
  guest.close()
}

// 移动网络切换后仅由房主生成 ICE restart offer；访客请求房主恢复，且重启时刷新短期 TURN 配置。
{
  globalThis.__fetchIceConfig = async () => ({ iceServers: [{ urls: 'turn:fresh' }], hasTurn: true, expiry: 0 })
  const host = new JsnesNetplay(baseOptions())
  const connected = host.connect()
  const ws = FakeWebSocket.all.at(-1)
  ws.open()
  ws.receive({ type: 'room', roomId: 'ice-restart-room', seat: 0 })
  await connected
  ws.receive({ type: 'peer-joined', guest: 'guest-restart' })
  await tick()
  await tick()
  const pc = FakePeerConnection.all.at(-1)
  await host.onSignal({ sdp: { type: 'answer', sdp: 'answer' } })
  host.peerSupportsIceRestart = true
  pc.connectionState = 'failed'
  pc.onconnectionstatechange()
  for (let i = 0; i < 4; i++) await tick()
  assert.equal(pc.offerOptions.at(-1)?.iceRestart, true, '房主恢复必须生成带新 ICE 凭证的 offer')
  assert.deepEqual(pc.config.iceServers, [{ urls: 'turn:fresh' }], '重启前应刷新可能过期的 TURN 配置')
  assert.ok(ws.sent.some((message) => message.type === 'signal' && message.data?.sdp?.type === 'offer'))
  host.close()

  const guest = new JsnesNetplay(baseOptions({ seat: 1, roomId: 'ice-restart-room' }))
  const guestConnected = guest.connect()
  const guestWs = FakeWebSocket.all.at(-1)
  guestWs.open()
  guestWs.receive({ type: 'joined', roomId: 'ice-restart-room', host: 'host-restart', seat: 1 })
  await guestConnected
  await tick()
  const guestPc = FakePeerConnection.all.at(-1)
  guest.peerSupportsIceRestart = true
  guestPc.connectionState = 'failed'
  guestPc.onconnectionstatechange()
  guestPc.onconnectionstatechange()
  assert.ok(guestWs.sent.some((message) => message.type === 'signal' && message.data?.requestIceRestart === true),
    '访客必须请求房主重启，不能同时发 offer')
  assert.equal(guestWs.sent.filter((message) => message.data?.requestIceRestart === true).length, 1,
    '恢复超时期间重复的 failed 事件不能反复请求重协商')
  guest.close()
}

// 切网恢复期间若锁步输入先回来，应取消尚未执行的 ICE 重启，避免对健康链路做多余重协商。
{
  globalThis.__fetchIceConfig = async () => ({ iceServers: [], hasTurn: false, expiry: 0 })
  const host = new JsnesNetplay(baseOptions())
  const connected = host.connect()
  const ws = FakeWebSocket.all.at(-1)
  ws.open()
  ws.receive({ type: 'room', roomId: 'ice-cancel-room', seat: 0 })
  await connected
  await tick()
  const pc = FakePeerConnection.all.at(-1)
  host.peerSupportsIceRestart = true
  pc.signalingState = 'have-local-offer'
  pc.connectionState = 'failed'
  pc.onconnectionstatechange()
  assert.ok(host.iceRestartTimer, '初始协商尚未稳定时应短暂排队重启')
  host.markPeerInputReceived()
  assert.equal(host.iceRestartTimer, 0, '有效的远端输入应取消排队的重启')
  await new Promise((resolve) => setTimeout(resolve, 275))
  assert.equal(pc.offerOptions.some((options) => options?.iceRestart), false,
    '已恢复的锁步连接不应再生成 ICE 重启 offer')
  host.close()
}

// 数据通道先校验 ROM，再由房主分块同步当前状态；双方都确认后才允许发输入。
{
  let hostReady = 0
  let guestReady = 0
  let applied = null
  const host = new JsnesNetplay(baseOptions({ bufferFrames: 2, onReady: () => hostReady++ }))
  const guest = new JsnesNetplay(baseOptions({
    seat: 1,
    bufferFrames: 8,
    applyInitialState: (state) => { applied = state },
    onReady: () => guestReady++,
  }))
  const a = new FakeDataChannel()
  const b = new FakeDataChannel()
  const hostMessageKinds = []
  const sendFromHost = a.send.bind(a)
  a.send = (value) => {
    hostMessageKinds.push(JSON.parse(value).kind)
    sendFromHost(value)
  }
  a.peer = b
  b.peer = a
  host.bindDc(a)
  guest.bindDc(b)
  a.open()
  b.open()
  await tick()
  await tick()
  assert.deepEqual(applied, { cpu: [1, 2, 3], ram: 'state' })
  assert.equal(host.bufferFrames, 8, '房主要取两端请求的较大输入缓冲')
  assert.equal(guest.bufferFrames, 8, '访客必须应用房主确认的输入缓冲')
  assert.ok(hostMessageKinds.indexOf('input-buffer') < hostMessageKinds.indexOf('sync-start'),
    '房主必须先协商缓冲，再发送初始状态')
  assert.equal(hostReady, 1)
  assert.equal(guestReady, 1)
  assert.equal(host.sendLocal(0, 3), true)
  await tick()
  assert.equal(guest.remoteBitsFor(0), 3)
  host.close()
  guest.close()
}

// 真实 jsnes NROM 存档经过两层 JSON 后，12 KiB 的原始片会膨胀到 13 KiB 接收门限之外。
{
  const romBytes = new Uint8Array(16 + 0x4000 + 0x2000)
  romBytes.set([0x4e, 0x45, 0x53, 0x1a, 1, 1])
  const nes = new NES()
  nes.loadROM(Buffer.from(romBytes).toString('binary'))
  const sourceState = nes.toJSON()
  const sourceChars = JSON.stringify(sourceState).length
  assert.ok(sourceChars > 500_000, '回归样本应包含真实 jsnes 的大块 PPU/CPU 状态')

  let hostReady = 0
  let guestReady = 0
  let appliedChars = 0
  const sentLengths = []
  const host = new JsnesNetplay(baseOptions({
    captureInitialState: () => sourceState,
    onReady: () => hostReady++,
  }))
  const guest = new JsnesNetplay(baseOptions({
    seat: 1,
    applyInitialState: (state) => { appliedChars = JSON.stringify(state).length },
    onReady: () => guestReady++,
  }))
  const a = new FakeDataChannel()
  const b = new FakeDataChannel()
  a.peer = b
  b.peer = a
  for (const channel of [a, b]) {
    const send = channel.send.bind(channel)
    channel.send = (message) => {
      sentLengths.push(message.length)
      send(message)
    }
  }
  host.bindDc(a)
  guest.bindDc(b)
  a.open()
  b.open()
  for (let i = 0; i < 300 && (!hostReady || !guestReady); i++) await tick()
  assert.equal(hostReady, 1)
  assert.equal(guestReady, 1, '真实 jsnes 初始状态必须成功同步，访客不能因分片体积退出')
  assert.equal(appliedChars, sourceChars, '访客应完整收到房主状态')
  assert.ok(Math.max(...sentLengths) <= 25 * 1024, '双重 JSON 封装后的任一消息都要低于移动端安全上限')
  host.close()
  guest.close()
}

// 适配器启动帧循环失败不能留下“ready 但冻屏”的房间；应通知双方并撤销本地就绪状态。
{
  let hostError = ''
  let guestError = ''
  let hostReady = 0
  const host = new JsnesNetplay(baseOptions({
    onState: (state) => {
      if (state === 'connected') throw new Error('panel callback failed')
    },
    onPeerCount: () => { throw new Error('panel callback failed') },
    onReady: () => {
      hostReady++
      throw new Error('frame loop failed')
    },
    onError: (message) => { hostError = message },
  }))
  const guest = new JsnesNetplay(baseOptions({
    seat: 1,
    onError: (message) => { guestError = message },
  }))
  const a = new FakeDataChannel()
  const b = new FakeDataChannel()
  a.peer = b
  b.peer = a
  host.bindDc(a)
  guest.bindDc(b)
  a.open()
  b.open()
  for (let i = 0; i < 8 && (!hostError || !guestError); i++) await tick()
  assert.equal(hostReady, 1, '启动回调只调用一次')
  assert.match(hostError, /联机模拟器启动失败.*frame loop failed/)
  assert.match(guestError, /联机模拟器启动失败.*frame loop failed/)
  assert.equal(a.readyState, 'closed')
  assert.equal(b.readyState, 'closed')
  assert.equal(host.sendLocal(0, 1), false, '失败关闭后不能继续接受本地输入')
  host.close()
  guest.close()
}

// GBA 电缆联机必须双向交换座位存档；双方确认互收后才由房主发出同步开始信号。
{
  let hostReady = 0
  let guestReady = 0
  let hostPeerState = null
  let guestPeerState = null
  let hostCapturedBuffer = -1
  let guestCapturedBuffer = -1
  const host = new JsnesNetplay(baseOptions({
    bufferFrames: 1,
    onReady: () => hostReady++,
    captureOwnState: () => {
      hostCapturedBuffer = host.bufferFrames
      return { tag: 'gba-save', seat: 0, data: 'host-save' }
    },
    applyPeerState: (state) => { hostPeerState = state },
  }))
  const guest = new JsnesNetplay(baseOptions({
    seat: 1,
    bufferFrames: 6,
    onReady: () => guestReady++,
    captureOwnState: () => {
      guestCapturedBuffer = guest.bufferFrames
      return { tag: 'gba-save', seat: 1, data: 'guest-save' }
    },
    applyPeerState: (state) => { guestPeerState = state },
  }))
  const a = new FakeDataChannel()
  const b = new FakeDataChannel()
  a.peer = b
  b.peer = a
  host.bindDc(a)
  guest.bindDc(b)
  a.open()
  b.open()
  for (let i = 0; i < 8; i++) await tick()
  assert.deepEqual(hostPeerState, { tag: 'gba-save', seat: 1, data: 'guest-save' })
  assert.deepEqual(guestPeerState, { tag: 'gba-save', seat: 0, data: 'host-save' })
  assert.equal(host.bufferFrames, 6, 'GBA 房主按双方最大缓冲同步')
  assert.equal(guest.bufferFrames, 6, 'GBA 访客按房主值同步')
  assert.equal(hostCapturedBuffer, 6, 'GBA 房主不得在协商完成前拍摄存档状态')
  assert.equal(guestCapturedBuffer, 6, 'GBA 访客不得在协商完成前拍摄存档状态')
  assert.equal(hostReady, 1)
  assert.equal(guestReady, 1)
  assert.equal(host.sendLocal(0, 0x201), true)
  assert.equal(guest.sendLocal(0, 0x102), true)
  await tick()
  assert.equal(guest.remoteBitsFor(0), 0x201)
  assert.equal(host.remoteBitsFor(0), 0x102)
  host.close()
  guest.close()
}

// 内容不同必须明确失败，不能让两个已经分叉的模拟器继续显示“已连接”。
{
  let error = ''
  const host = new JsnesNetplay(baseOptions({ onError: (message) => { error = message } }))
  const guest = new JsnesNetplay(baseOptions({ seat: 1, gameId: 'rom-b' }))
  const a = new FakeDataChannel()
  const b = new FakeDataChannel()
  a.peer = b
  b.peer = a
  host.bindDc(a)
  guest.bindDc(b)
  a.open()
  b.open()
  await tick()
  assert.match(error, /ROM 内容不同/)
  guest.close()
}

// 数据通道只传很小的输入或有界状态块；拒绝超过序列化预算的坏包，避免占满移动端主线程。
{
  let error = ''
  const peer = new JsnesNetplay(baseOptions({ onError: (message) => { error = message } }))
  const channel = new FakeDataChannel()
  peer.bindDc(channel)
  channel.open()
  channel.onmessage?.({ data: ' '.repeat(25 * 1024 + 1) })
  assert.match(error, /消息超过安全大小限制/)
  assert.equal(channel.readyState, 'closed')
  peer.close()
}

// 非文本包要给出独立诊断；任何终态错误都应把对端人数还原，避免面板残留“2 人已连接”。
{
  let error = ''
  const players = []
  const peer = new JsnesNetplay(baseOptions({
    onPeerCount: (count) => players.push(count),
    onError: (message) => { error = message },
  }))
  const connected = peer.connect()
  const ws = FakeWebSocket.all.at(-1)
  ws.open()
  ws.receive({ type: 'room', roomId: 'room-invalid-payload', seat: 0 })
  await connected
  ws.receive({ type: 'peer-joined', guest: 'guest-invalid-payload' })

  const channel = new FakeDataChannel()
  peer.bindDc(channel)
  channel.open()
  channel.onmessage?.({ data: new ArrayBuffer(8) })

  assert.equal(error, '对端联机发送了非文本消息')
  assert.deepEqual(players, [1, 2, 1], '终态失败后联机面板不能继续显示对端在线')
  peer.close()
}

// 大卡带存档仍按 12 KiB 分片通过大小门禁，不能为了限流误拒绝合法同步。
{
  const payload = 'save-byte'.repeat(6_000)
  let hostReady = 0
  let guestReady = 0
  let guestState = null
  const host = new JsnesNetplay(baseOptions({
    onReady: () => hostReady++,
    captureOwnState: () => ({ data: payload }),
    applyPeerState: () => {},
  }))
  const guest = new JsnesNetplay(baseOptions({
    seat: 1,
    onReady: () => guestReady++,
    captureOwnState: () => ({ data: payload }),
    applyPeerState: (state) => { guestState = state },
  }))
  const a = new FakeDataChannel()
  const b = new FakeDataChannel()
  a.peer = b
  b.peer = a
  host.bindDc(a)
  guest.bindDc(b)
  a.open()
  b.open()
  for (let i = 0; i < 32 && (!hostReady || !guestReady); i++) await tick()
  assert.equal(hostReady, 1)
  assert.equal(guestReady, 1)
  assert.equal(guestState.data.length, payload.length)
  host.close()
  guest.close()
}

// RTCDataChannel 在弱网切换 / 发送缓冲区满时可以同步抛错；帧循环不能因此漏掉下一拍 rAF。
{
  let error = ''
  const host = new JsnesNetplay(baseOptions({ onError: (message) => { error = message } }))
  const guest = new JsnesNetplay(baseOptions({ seat: 1 }))
  const a = new FakeDataChannel()
  const b = new FakeDataChannel()
  a.peer = b
  b.peer = a
  host.bindDc(a)
  guest.bindDc(b)
  a.open()
  b.open()
  await tick()
  await tick()
  a.send = () => { throw new Error('buffer full') }
  assert.equal(host.sendLocal(0, 1), false)
  assert.match(error, /输入通道发送失败.*buffer full/)
  assert.equal(a.readyState, 'closed')
  host.close()
  guest.close()
}

// 默认可靠有序的数据通道可能持续重传而不及时进入 failed；锁步缺帧必须有前台超时，并暂停本地后台计时。
{
  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const originalPerformance = Object.getOwnPropertyDescriptor(globalThis, 'performance')
  const originalAddEventListener = Object.getOwnPropertyDescriptor(globalThis, 'addEventListener')
  const originalRemoveEventListener = Object.getOwnPropertyDescriptor(globalThis, 'removeEventListener')
  const timers = new Map()
  const windowListeners = new Map()
  const documentListeners = new Map()
  let nextTimerId = 1
  let now = 1_000
  let focused = true
  const testDocument = {
    visibilityState: 'visible',
    hasFocus: () => focused,
    addEventListener: (type, listener) => documentListeners.set(type, listener),
    removeEventListener: (type) => documentListeners.delete(type),
  }
  globalThis.setTimeout = (callback, delay) => {
    const id = nextTimerId++
    timers.set(id, { callback: () => { timers.delete(id); callback() }, delay })
    return id
  }
  globalThis.clearTimeout = (id) => timers.delete(id)
  globalThis.addEventListener = (type, listener) => windowListeners.set(type, listener)
  globalThis.removeEventListener = (type) => windowListeners.delete(type)
  Object.defineProperty(globalThis, 'document', { configurable: true, value: testDocument })
  Object.defineProperty(globalThis, 'performance', { configurable: true, value: { now: () => now } })
  try {
    let error = ''
    const guest = new JsnesNetplay(baseOptions({ seat: 1, onError: (message) => { error = message } }))
    guest.ready = true
    assert.equal(guest.remoteBitsFor(4), undefined)
    const firstTimer = [...timers.values()][0]
    assert.equal(firstTimer.delay, 25_000, '前台锁步等待应有有限截止时间')
    guest.onData({ kind: 'input', frame: 4, bits: 5 })
    firstTimer.callback()
    assert.equal(error, '', '计时器触发竞态时，已经收到的输入不能误报超时')
    assert.equal(guest.remoteBitsFor(4), 5, '对端迟到的帧仍可正常推进锁步')
    assert.equal(windowListeners.size + documentListeners.size, 0, '帧到达后必须移除前后台监听')

    assert.equal(guest.remoteBitsFor(5), undefined)
    assert.equal([...timers.values()][0].delay, 25_000, '前台锁步等待应有有限截止时间')
    now += 3_000
    focused = false
    windowListeners.get('blur')()
    assert.equal(timers.size, 0, '窗口失焦时应暂停看门狗')
    now += 60_000
    focused = true
    windowListeners.get('focus')()
    assert.equal([...timers.values()][0].delay, 22_000, '窗口失焦期间不能累计等待时间')
    now += 2_000
    testDocument.visibilityState = 'hidden'
    documentListeners.get('visibilitychange')()
    assert.equal(timers.size, 0, '标签页隐藏时应暂停看门狗')
    now += 120_000
    testDocument.visibilityState = 'visible'
    documentListeners.get('visibilitychange')()
    const resumed = [...timers.values()][0]
    assert.equal(resumed.delay, 20_000, '标签页后台时间不能累计到对端超时')
    now += 20_000
    resumed.callback()
    assert.match(error, /等待对端游戏输入超时/)
    assert.equal(timers.size, 0, '失败收尾必须清掉锁步看门狗')
    assert.equal(windowListeners.size + documentListeners.size, 0, '失败收尾必须移除前后台监听')
    guest.close()

    const disposed = new JsnesNetplay(baseOptions())
    disposed.remoteBitsFor(9)
    assert.equal(timers.size, 1)
    disposed.close()
    assert.equal(timers.size, 0, '主动离房时必须清除待处理输入超时')
    assert.equal(windowListeners.size + documentListeners.size, 0, '主动离房时必须移除前后台监听')
  } finally {
    globalThis.setTimeout = originalSetTimeout
    globalThis.clearTimeout = originalClearTimeout
    if (originalAddEventListener) Object.defineProperty(globalThis, 'addEventListener', originalAddEventListener)
    else delete globalThis.addEventListener
    if (originalRemoveEventListener) Object.defineProperty(globalThis, 'removeEventListener', originalRemoveEventListener)
    else delete globalThis.removeEventListener
    if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument)
    else delete globalThis.document
    if (originalPerformance) Object.defineProperty(globalThis, 'performance', originalPerformance)
    else delete globalThis.performance
  }
}

// 合法锁步输入允许领先 120 帧的抖动余量；更远的帧要快速结束会卡死当前帧的异常会话。
{
  let error = ''
  const host = new JsnesNetplay(baseOptions())
  const guest = new JsnesNetplay(baseOptions({ seat: 1, onError: (message) => { error = message } }))
  const a = new FakeDataChannel()
  const b = new FakeDataChannel()
  a.peer = b
  b.peer = a
  host.bindDc(a)
  guest.bindDc(b)
  a.open()
  b.open()
  await tick()
  await tick()
  assert.equal(guest.sendLocal(10, 1), true)
  guest.onData({ kind: 'input', frame: 130, bits: 2 })
  assert.equal(guest.remoteBitsFor(130), 2)
  guest.onData({ kind: 'input', frame: 131, bits: 2 })
  assert.match(error, /输入帧超前过多/)
  host.close()
  guest.close()
}

// SDP 前的 ICE 候选只暂存有限数量，阻止异常对端在手机上无限堆积对象。
{
  let error = ''
  const guest = new JsnesNetplay(baseOptions({ seat: 1, onError: (message) => { error = message } }))
  await guest.ensurePc(false)
  for (let i = 0; i < 257; i++) {
    await guest.onSignal({ candidate: { candidate: `candidate:${i}` } })
  }
  assert.match(error, /ICE 候选过多/)
  guest.close()
}

// 输入缓存达到上限后拒绝继续增长；清理旧帧后应能复用已释放的容量。
{
  let error = ''
  const host = new JsnesNetplay(baseOptions())
  const guest = new JsnesNetplay(baseOptions({ seat: 1, onError: (message) => { error = message } }))
  const a = new FakeDataChannel()
  const b = new FakeDataChannel()
  a.peer = b
  b.peer = a
  host.bindDc(a)
  guest.bindDc(b)
  a.open()
  b.open()
  await tick()
  await tick()
  assert.equal(guest.sendLocal(480, 0), true)
  for (let frame = 0; frame < 600; frame++) guest.onData({ kind: 'input', frame, bits: 1 })
  guest.pruneRemote(300)
  assert.equal(guest.remoteByFrame[100], undefined, '已修剪的旧帧不能残留在输入缓存')
  assert.equal(guest.remoteBitsFor(599), 1)
  assert.equal(guest.sendLocal(780, 0), true)
  for (let frame = 600; frame < 900; frame++) guest.onData({ kind: 'input', frame, bits: 1 })
  guest.onData({ kind: 'input', frame: 900, bits: 1 })
  assert.match(error, /输入缓存超限/)
  host.close()
  guest.close()
}

// jsnes 3.0 的状态 ABI 与 2.x 不兼容；旧页面必须在传状态前被协议版本挡住。
{
  let error = ''
  const host = new JsnesNetplay(baseOptions({ onError: (message) => { error = message } }))
  const guest = new JsnesNetplay(baseOptions({ seat: 1 }))
  const a = new FakeDataChannel()
  const b = new FakeDataChannel()
  a.peer = b
  b.peer = a
  const sendFromOldClient = a.send.bind(a)
  a.send = (value) => {
    const message = JSON.parse(value)
    if (message.kind === 'hello') message.version = 2
    sendFromOldClient(JSON.stringify(message))
  }
  host.bindDc(a)
  guest.bindDc(b)
  a.open()
  b.open()
  await tick()
  assert.match(error, /联机协议版本不同/)
  host.close()
  guest.close()
}

assert.equal(jsnesRomFingerprint(new Uint8Array([1, 2, 3])), jsnesRomFingerprint(new Uint8Array([1, 2, 3])))
assert.notEqual(jsnesRomFingerprint(new Uint8Array([1, 2, 3])), jsnesRomFingerprint(new Uint8Array([1, 2, 4])))

const playerSource = readFileSync(new URL('../src/emulator/EmulatorPlayer.tsx', import.meta.url), 'utf8')
const panelSource = readFileSync(new URL('../src/emulator/JsnesNetplayPanel.tsx', import.meta.url), 'utf8')
const gbaPanelSource = readFileSync(new URL('../src/emulator/GbaLinkNetplayPanel.tsx', import.meta.url), 'utf8')
const gbaAdapterSource = readFileSync(new URL('../src/emulator/adapters/gbajs2.ts', import.meta.url), 'utf8')
const runtimeRegistrySource = readFileSync(new URL('../src/emulator/registry.ts', import.meta.url), 'utf8')
const adapterSource = readFileSync(new URL('../src/emulator/adapters/jsnes.ts', import.meta.url), 'utf8')
assert.match(playerSource, /initialRoomId=\{jsnesInviteCode\}/, '邀请房号必须交给可见面板')
assert.match(playerSource, /targetPlatform === 'nes' && jsnesNetplay && runtime\.id !== 'jsnes'[\s\S]*jsnesInviteNotJoined/, '邀请 ROM 落到单人备用运行时后，必须明确告知玩家未加入联机房')
assert.match(panelSource, /joinRoom\(initialRoomId\)/, '可见面板必须自动加入邀请房')
assert.match(playerSource, /autoHost=\{jsnesNetplayAutoHost\}/, '通用开房请求必须把自动开房意图交给 jsnes 面板')
assert.match(panelSource, /if \(!autoHost \|\| initialRoomId \|\| autoHostStarted\.current\) return/, 'jsnes 面板必须自动创建通用按钮请求的房间')
const matchRequestSource = playerSource.slice(playerSource.indexOf('const wantMatchRef'), playerSource.indexOf('/** 结束联机'))
assert.match(matchRequestSource, /openMatchForCurrentRuntime\(\)/, '通用开房必须按当前运行时能力分派，不能只认 EmulatorJS')
assert.doesNotMatch(
  playerSource.slice(playerSource.indexOf('const jsnesInviteCode'), playerSource.indexOf('/** netplay 给我们分配的身份 id')),
  /handle\.openJsnesNetplay\(/,
  '父组件不能在面板外偷偷先占用联机会话',
)
assert.match(playerSource, /get\('gbap2p'\)/, 'GBA 邀请链接必须识别独立的 gbap2p 参数')
assert.match(runtimeRegistrySource, /ctx\.gbaLinkNetplay[\s\S]*getRuntime\('gbajs2'\)/, 'GBA 邀请必须强制选择统一使用的 gbajs2-fix 串口桥')
assert.match(playerSource, /openGbaLinkNetplay/, '播放器必须把 GBA 电缆联机入口挂到当前会话')
const hostLeftStart = gbaPanelSource.indexOf('onHostLeft: () => {')
const hostLeftEnd = gbaPanelSource.indexOf('\n    },', hostLeftStart)
const hostLeftBody = gbaPanelSource.slice(hostLeftStart, hostLeftEnd)
assert.ok(hostLeftBody.includes('setStarted(false)') && hostLeftBody.includes("setRoomId('')") && hostLeftBody.includes('setPlayers(1)'),
  'GBA 房主离开后必须清理旧房号并恢复可重新开房的界面')
const errorCallbackStart = gbaPanelSource.indexOf('onError: (message: string) => {')
const errorCallbackEnd = gbaPanelSource.indexOf('\n    },', errorCallbackStart)
const errorCallbackBody = gbaPanelSource.slice(errorCallbackStart, errorCallbackEnd)
assert.ok(errorCallbackBody.includes('setStarted(false)') && errorCallbackBody.includes("setRoomId('')") && errorCallbackBody.includes('setPlayers(1)'),
  'GBA 信令失败后必须回到可重试界面，避免玩家只能关闭整个面板')
assert.match(
  playerSource,
  /if \(platform\.id === 'gba'\) \{[\s\S]*setGbaLinkNetplayAutoHost\(true\)[\s\S]*setGbaLinkNetplayOpen\(true\)[\s\S]*return true\s*\}\s*if \(handle\?\.openNetplay\)/,
  '详情页通用开房在 GBA 上必须优先走电缆联机，不能落到 EmulatorJS 通用房间',
)
assert.match(gbaAdapterSource, /captureOwnState:[\s\S]*applyPeerState:/, 'GBA 两端必须互相交换独立卡带存档')
assert.match(gbaAdapterSource, /attachGbaJs2Cable/, '运行时必须把两份 gbajs2-fix 核心接到同一条本地 GBA 电缆')
assert.ok(hostLeftBody.includes("setLinkState('closed')"), '对端离开后面板不能继续显示已连接')
assert.match(
  gbaPanelSource,
  /if \(!handle\?\.openGbaLinkNetplay\) \{[\s\S]*autoHostSwitchStarted\.current = true[\s\S]*start\('host'\)[\s\S]*return[\s\S]*autoHostStarted\.current = true[\s\S]*start\('host'\)/,
  '通用 GBA 开房必须在运行时切换到 gbajs2-fix 后自动继续建立房间',
)
assert.match(gbaPanelSource, /playerStatus !== 'running'[\s\S]*autoJoinStarted/, '自动加入必须等 GBA 核心真正进入运行状态')
assert.match(gbaPanelSource, /playerStatus !== 'running'[\s\S]*autoHostStarted/, '自动开房必须等切换后的 GBA 核心真正进入运行状态')
assert.match(
  gbaPanelSource,
  /const reset = \(\) => \{[\s\S]*autoHostStarted\.current = true[\s\S]*autoHostSwitchStarted\.current = true/,
  '玩家在运行时切换期间断开后，切换完成不能又自动开房',
)
const gbaResumeSource = gbaAdapterSource.slice(
  gbaAdapterSource.indexOf('const resumeSoloAfterLink'),
  gbaAdapterSource.indexOf('const startLinkLoop'),
)
assert.ok(
  gbaResumeSource.indexOf('applyLinkInput(netplaySeat, gbaInputBits(localKeys))') < gbaResumeSource.indexOf('netplayActive = false'),
  '切回单机前必须先把联机延迟输入对齐到当前实体按键状态',
)
const gbaMakeLinkSource = gbaAdapterSource.slice(
  gbaAdapterSource.indexOf('const makeLinkCores'),
  gbaAdapterSource.indexOf('const startGbaNetplay'),
)
assert.doesNotMatch(gbaMakeLinkSource, /localKeys\.clear\(\)/, '建联机双核心不能清除仍由输入源路由持有的按键')
assert.match(gbaPanelSource, /同步 GBA 普通 8\/32 位串口和 Multi-Pak；UART、GPIO、JoyBus 与 RFU/, '面板必须准确说明支持的标准串口和不支持的协议')
assert.match(gbaAdapterSource, /GBA_LINK_PROTOCOL_VERSION\}:\$\{GBAJS2_SHA256\}/, '双方核心或电缆协议代次不同时必须拒绝锁步')
assert.match(gbaAdapterSource, /gbaLinkRemoteWaitExpired/, '对端输入停止但信令仍连通时必须有界退出锁步')
assert.match(gbaAdapterSource, /inputSources\.releaseSource\('gamepad'\)[\s\S]*inputSources\.releaseSource\('touchpad'\)/,
  '移动端后台后应释放遗留的手柄和触屏按键')
assert.match(gbaPanelSource, /gbajs2-fix 与内置 HLE BIOS/, '面板说明当前使用的核心和内置 BIOS')
assert.match(
  adapterSource,
  /releaseNetplaySeatInputs\(appliedSeatBits,[\s\S]*?nes\.buttonUp\?\.\(seat === 1 \? 2 : 1, code\)/,
  '离房清理必须把双方仍按下的按键释放到对应 jsnes 手柄，避免断线遗留卡键',
)
assert.match(adapterSource, /模拟器帧时钟不可用，无法开始联机/, 'NES 联机必须在接管帧循环前验证帧时钟，避免空房显示已连接但游戏冻结')

console.log('联机回归通过：jsnes 握手/帧输入、GBA 双向存档同步、邀请路由与运行时接线')
