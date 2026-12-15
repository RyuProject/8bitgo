/** 验证真实 gbajs2-fix mount 的双核心握手、按帧输入、卡带存档同步与重连。 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const root = process.cwd()
const adapterSource = await readFile(`${root}/src/emulator/adapters/gbajs2.ts`, 'utf8')
assert.match(adapterSource, /const resetRemoteWaitOnWindowFocusChange = \(\) => \{[\s\S]{0,180}netplayRemoteWaitStartedAt = null/,
  '窗口失焦或恢复时必须重置对端输入等待时间，不能把系统暂停计成网络超时')
assert.match(adapterSource, /window\.addEventListener\('blur', resetRemoteWaitOnWindowFocusChange\)/)
assert.match(adapterSource, /window\.addEventListener\('focus', resetRemoteWaitOnWindowFocusChange\)/)
assert.match(adapterSource, /window\.removeEventListener\('blur', resetRemoteWaitOnWindowFocusChange\)/)
assert.match(adapterSource, /window\.removeEventListener\('focus', resetRemoteWaitOnWindowFocusChange\)/)
const pendingPeers = []
const stubs = new Map([
  ['../ejsSaveFs', 'export function batterySaveGameName() { return null }'],
  ['../recorder', 'export async function canvasToBlob() { return new Blob() }'],
  ['../romLoader', `export async function loadGameBytes() { return { data: globalThis.__gbaTestRom.slice().buffer } }`],
  ['../gamepadInput', 'export function startGamepadInput() { return { stop() {} } }'],
  ['../padKeyboard', 'export function installPadKeyboard() { return () => {} }'],
  ['@/lib/unzip', 'export function isZip() { return false } export async function extractRomFromZip() { throw new Error("unused") }'],
  ['@/services/startupDiagnostics', 'export function diagLog() {}'],
  ['../coreAssetIntegrity', 'export function applyPinnedScriptIntegrity() {}'],
  ['../jsnesNetplay', `export class JsnesNetplay {
    constructor(options) {
      this.options = options
      this.seat = options.seat
      this.bufferFrames = options.bufferFrames ?? 0
      this.remote = new Map()
      this.closed = false
    }
    connect() {
      return new Promise((resolve, reject) => {
        globalThis.__gbaPendingPeers.push({ peer: this, resolve, reject })
        if (globalThis.__gbaPendingPeers.length !== 2) return
        const [{ peer: host, resolve: resolveHost }, { peer: guest, resolve: resolveGuest }] = globalThis.__gbaPendingPeers.splice(0, 2)
        host.remotePeer = guest
        guest.remotePeer = host
        const hostState = host.options.captureOwnState()
        const guestState = guest.options.captureOwnState()
        host.options.applyPeerState(guestState)
        guest.options.applyPeerState(hostState)
        host.options.onReady()
        guest.options.onReady()
        resolveHost()
        resolveGuest()
      })
    }
    sendLocal(frame, bits) {
      if (this.closed || !this.remotePeer) return false
      this.remotePeer.remote.set(frame, bits)
      return true
    }
    remoteBitsFor(frame) { return this.remote.get(frame) }
    pruneRemote(before) {
      for (const frame of this.remote.keys()) if (frame < before) this.remote.delete(frame)
    }
    close() {
      this.closed = true
      const index = globalThis.__gbaPendingPeers.findIndex(({ peer }) => peer === this)
      if (index >= 0) {
        const [{ reject }] = globalThis.__gbaPendingPeers.splice(index, 1)
        reject(new Error('联机已经关闭'))
      }
    }
  }`],
])

const bundle = await build({
  entryPoints: [`${root}/src/emulator/adapters/gbajs2.ts`],
  bundle: true,
  write: false,
  platform: 'node',
  format: 'esm',
  logLevel: 'silent',
  plugins: [{
    name: 'gbajs2-adapter-test-stubs',
    setup(api) {
      api.onResolve({ filter: /.*/ }, (args) => stubs.has(args.path)
        ? { path: args.path, namespace: 'gba-test' }
        : undefined)
      api.onLoad({ filter: /.*/, namespace: 'gba-test' }, (args) => ({ contents: stubs.get(args.path), loader: 'js' }))
    },
  }],
})

let now = 0
let nextId = 1
const rafs = new Map()
const intervals = new Map()
const timers = new Map()
const storage = new Map()
const context2d = {
  createImageData: (width, height) => ({ data: new Uint8ClampedArray(width * height * 4) }),
  putImageData() {},
}

class FakeElement {
  constructor() {
    this.style = {}
    this.children = []
    this.width = 240
    this.height = 160
    this.offsetWidth = 240
    this.offsetHeight = 160
  }
  appendChild(child) { this.children.push(child); return child }
  remove() { this.removed = true }
  getContext(kind) { return kind === '2d' ? context2d : null }
  addEventListener() {}
  removeEventListener() {}
  setAttribute() {}
  setPointerCapture() {}
}

const document = {
  visibilityState: 'visible',
  head: new FakeElement(),
  createElement: () => new FakeElement(),
  addEventListener() {},
  removeEventListener() {},
  hasFocus: () => true,
}
const runtimeContext = {
  console,
  Blob,
  URL,
  atob,
  btoa,
  TextEncoder,
  TextDecoder,
  setTimeout: (fn, ms = 0) => { const id = nextId++; timers.set(id, { fn, ms }); return id },
  clearTimeout: (id) => timers.delete(id),
  setInterval: (fn, ms) => { const id = nextId++; intervals.set(id, { fn, ms }); return id },
  clearInterval: (id) => intervals.delete(id),
  performance: { now: () => now },
  document,
  navigator: { getGamepads: () => [] },
  localStorage: {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: (key) => storage.delete(key),
  },
  matchMedia: () => ({ matches: false }),
  requestAnimationFrame: (callback) => { const id = nextId++; rafs.set(id, callback); return id },
  cancelAnimationFrame: (id) => rafs.delete(id),
  addEventListener() {},
  removeEventListener() {},
  Uint8Array,
  Uint8ClampedArray,
  Uint16Array,
  Uint32Array,
  Int8Array,
  Int16Array,
  Int32Array,
  Float32Array,
  ArrayBuffer,
  SharedArrayBuffer,
  Atomics,
  Math,
  Date,
}
runtimeContext.window = runtimeContext
runtimeContext.globalThis = runtimeContext
runInNewContext(await readFile(`${root}/public/gbajs2/gbajs2.js`, 'utf8'), runtimeContext)
const NativeGbaJs2 = runtimeContext.GbaJs2Fix
const cores = []
runtimeContext.GbaJs2Fix = class TestGbaJs2 extends NativeGbaJs2 {
  constructor() {
    super()
    this.testFrames = 0
    this.advanceFrame = () => { this.testFrames++ }
    cores.push(this)
  }
}

const rom = new Uint8Array(32 * 1024)
rom[0xb2] = 0x96
rom.set(new TextEncoder().encode('SRAM_V'), 0xe4)
new DataView(rom.buffer).setUint32(0, 0xeafffffe, true)
runtimeContext.__gbaTestRom = rom
runtimeContext.__gbaPendingPeers = pendingPeers

Object.defineProperty(globalThis, 'window', { configurable: true, value: runtimeContext })
Object.defineProperty(globalThis, 'document', { configurable: true, value: document })
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: runtimeContext.navigator })
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: runtimeContext.localStorage })
Object.defineProperty(globalThis, 'performance', { configurable: true, value: runtimeContext.performance })
Object.defineProperty(globalThis, 'requestAnimationFrame', { configurable: true, value: runtimeContext.requestAnimationFrame })
Object.defineProperty(globalThis, 'cancelAnimationFrame', { configurable: true, value: runtimeContext.cancelAnimationFrame })
globalThis.__gbaTestRom = rom
globalThis.__gbaPendingPeers = pendingPeers

const { mount } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString('base64')}`)
const saveRecord = (fill) => {
  const bytes = new Uint8Array(32 * 1024).fill(fill)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return JSON.stringify({ tag: '8bitgo-gbajs2-fix-battery-v1', data: btoa(binary) })
}
const hostSaveKey = '8bitgo.gbajs2-fix.battery.v1:synthetic-host-game'
const guestSaveKey = '8bitgo.gbajs2-fix.battery.v1:synthetic-guest-game'
storage.set(hostSaveKey, saveRecord(0x11))
const hostContainer = new FakeElement()
let hostReady
let guestReady
let hostError = ''
let guestError = ''
const hostStarted = new Promise((resolve) => { hostReady = resolve })
const guestStarted = new Promise((resolve) => { guestReady = resolve })
const baseOptions = (onReady, onError, gameSlug) => ({
  game: 'gba-rom',
  gameName: 'Synthetic link game',
  gameSlug,
  platform: 'gba',
  onReady,
  onError: (message) => onError(message),
})
const host = mount(hostContainer, baseOptions(hostReady, (message) => { hostError = message }, 'synthetic-host-game'))
storage.set(guestSaveKey, saveRecord(0x22))
const guestContainer = new FakeElement()
const guest = mount(guestContainer, baseOptions(guestReady, (message) => { guestError = message }, 'synthetic-guest-game'))

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
try {
  assert.equal(host.openGbaLinkNetplay({ mode: 'host', bufferFrames: 0 }), false,
    '核心首帧就绪前必须拒绝过早建房')
  assert.equal(guest.openGbaLinkNetplay({ mode: 'join', roomId: 'test-room', bufferFrames: 0 }), false,
    '核心首帧就绪前必须拒绝过早加入')
  for (let index = 0; index < 12 && cores.length < 2; index++) await tick()
  await tick()
  assert.equal(cores.length, 2, '开局先分别挂载一台生产 gbajs2-fix 核心')
  const firstFrame = { data: new Uint8ClampedArray(240 * 160 * 4) }
  cores[0].video.finishDraw(firstFrame)
  cores[1].video.finishDraw(firstFrame)
  await Promise.all([hostStarted, guestStarted])

  assert.equal(host.openGbaLinkNetplay({ mode: 'host', bufferFrames: 0 }), true)
  assert.equal(guest.openGbaLinkNetplay({ mode: 'join', roomId: 'test-room', bufferFrames: 0 }), true)
  await tick()
  assert.equal(cores.length, 6, '握手完成后两端各创建两台 gbajs2-fix 核心')

  const hostSeats = cores.slice(2, 4)
  const guestSeats = cores.slice(4, 6)
  assert.equal(hostSeats[0].rom.memory, hostSeats[1].rom.memory, '同一设备的双座位共享一份只读 ROM 缓冲区')
  assert.equal(guestSeats[0].rom.memory, guestSeats[1].rom.memory, '访客双座位也共享 ROM 缓冲区')
  for (const pair of [hostSeats, guestSeats]) {
    assert.equal(pair[0].getSavedataView().getUint8(0), 0x11, '双方座位 0 都使用房主自己的卡带存档')
    assert.equal(pair[1].getSavedataView().getUint8(0), 0x22, '双方座位 1 都使用访客自己的卡带存档')
  }

  host.sendButton('a', true)
  host.sendButton('l', true)
  guest.sendButton('right', true)
  guest.sendButton('r', true)
  const step = (timestamp) => {
    now = timestamp
    const callbacks = [...rafs.values()]
    rafs.clear()
    for (const callback of callbacks) callback(timestamp)
  }
  for (let frame = 0; frame < 12; frame++) step(frame * 1000 / 60)
  const pressed = (core, mask) => (core.keypad.currentDown & mask) === 0
  for (const pair of [hostSeats, guestSeats]) {
    assert.equal(pressed(pair[0], 1 << 0), true, '座位 0 收到房主 A 键')
    assert.equal(pressed(pair[0], 1 << 4), false, '座位 0 不应收到访客右键')
    assert.equal(pressed(pair[0], 1 << 9), true, '座位 0 收到房主 L 键')
    assert.equal(pressed(pair[1], 1 << 4), true, '座位 1 收到访客右键')
    assert.equal(pressed(pair[1], 1 << 8), true, '座位 1 收到访客 R 键')
    assert.equal(pair[0].testFrames, pair[1].testFrames, '同端两台真实核心由同一帧时钟锁步推进')
  }
  assert.equal(hostError, '')
  assert.equal(guestError, '')

  host.closeNetplay()
  guest.closeNetplay()
  assert.equal(hostSeats[1].running, false, '房主离房后停止并销毁远端座位副本')
  assert.equal(guestSeats[0].running, false, '访客离房后停止并销毁远端座位副本')

  let staleErrors = 0
  let retryErrors = 0
  assert.equal(host.openGbaLinkNetplay({ mode: 'host', onError: () => { staleErrors++ } }), true)
  host.closeNetplay()
  assert.equal(host.openGbaLinkNetplay({ mode: 'host', onError: () => { retryErrors++ } }), true)
  assert.equal(guest.openGbaLinkNetplay({ mode: 'join', roomId: 'retry-room', onError: () => { retryErrors++ } }), true)
  await tick()
  assert.equal(staleErrors, 0, '手动断开后旧握手错误不能污染过期 UI 会话')
  assert.equal(retryErrors, 0, '立即重试不能被上一条连接错误污染')
  assert.equal(cores.length, 10, '取消旧房后仍可以重新创建锁步核心')
  host.closeNetplay()
  guest.closeNetplay()
  console.log('GBA 适配器联机回归通过：生产 gbajs2-fix mount、双端 SRAM 握手、帧输入、锁步和断开重连')
} finally {
  host.destroy()
  guest.destroy()
  rafs.clear()
  intervals.clear()
  timers.clear()
}
