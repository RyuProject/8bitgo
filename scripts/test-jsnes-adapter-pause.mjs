/** 真实适配器的暂停回归，模拟等待访客、握手、失败恢复和锁步。 */
import assert from 'node:assert/strict'
import { build } from 'esbuild'

const stubs = new Map([
  ['../recorder', 'export async function canvasToBlob() { return new Blob() }'],
  ['@/services/i18n', 'export function getT() { return { runtime: {} } } export function fmt(s) { return s }'],
  ['../loadProgress', 'export function isRomNetworkFailure() { return false }'],
  ['../nesMapper', 'export function analyzeJsnesCompatibility() { return { compatible: true, mapper: 0 } }'],
  ['../jsnesCompat', `
    export function installJsnesSafeStart() { return false }
    export function installJsnesSafeStop() {}
    export function probeJsnesStartup() { return null }
  `],
  ['../jsnesRom', `
    export class JsnesRomTooLargeError extends Error {}
    export async function readJsnesRom() { return new Uint8Array(32).buffer }
  `],
  ['../gamepadInput', 'export function startGamepadInput() { return { stop() {} } }'],
  ['../padKeyboard', 'export function installPadKeyboard() { return () => {} }'],
  ['../jsnesStreamNetplay', 'export class JsnesStreamNetplay {}'],
  ['../jsnesNetplay', `
    export const NETPLAY_ACTIONS = []
    export function encodeInput() { return 0 }
    export function jsnesRomFingerprint() { return 'test' }
    export function releaseNetplaySeatInputs() {}
    export class JsnesNetplay {
      constructor(options) {
        this.options = options
        this.seat = options.seat
        globalThis.__testPeers.push(this)
      }
      async connect() {}
      close() { this.closed = true }
    }
  `],
  ['../jsnesState', `
    export const MAX_JSNES_STATE_BYTES = 1000
    export class JsnesStateRestoreError extends Error {}
    export function snapshotJsnesState() { return { cpu: 1 } }
    export function restoreJsnesState() {}
  `],
  ['../jsnesBattery', `
    export async function prepareJsnesBattery() {
      const battery = {
        suspended: 0, resumed: 0,
        start() {}, suspend() { this.suspended++ }, resume() { this.resumed++ }, stop() {}
      }
      globalThis.__testBatteries.push(battery)
      return battery
    }
  `],
  ['../scoreMemory', `export async function hashBytes() { return null }
    export function memoizedRomHash() { return async () => null }`],
  ['jsnes', `
    export class NES {}
    export class Browser {
      constructor() {
        this.stops = 0
        this.starts = 0
        globalThis.__testBrowsers.push(this)
      }
      loadROM() {
        this.nes = { cpu: { mem: new Uint8Array(0x800) } }
        this._frameTimer = {
          interval: 1000 / 60, lastFrameTime: false,
          generateFrame() {}, onWriteFrame() {}, requestAnimationFrame() {}, stop() {}, start() {}
        }
      }
      stop() { this.stops++ }
      start() { this.starts++ }
      destroy() {}
    }
  `],
])

const bundle = await build({
  entryPoints: ['src/emulator/adapters/jsnes.ts'],
  bundle: true, write: false, platform: 'node', format: 'esm', logLevel: 'silent',
  plugins: [{
    name: 'jsnes-pause-test-stubs',
    setup(api) {
      api.onResolve({ filter: /.*/ }, (args) => stubs.has(args.path)
        ? { path: args.path, namespace: 'pause-test' } : undefined)
      api.onLoad({ filter: /.*/, namespace: 'pause-test' }, (args) => ({ contents: stubs.get(args.path), loader: 'js' }))
    },
  }],
})

globalThis.window = globalThis
globalThis.document = { createElement: () => ({ style: {}, remove() {} }) }
globalThis.localStorage = { getItem: () => null, removeItem() {} }
globalThis.addEventListener = () => {}
globalThis.removeEventListener = () => {}
globalThis.requestAnimationFrame = () => 1
globalThis.cancelAnimationFrame = () => {}
globalThis.__testPeers = []
globalThis.__testBatteries = []
globalThis.__testBrowsers = []

const { mount } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString('base64')}`)
let ready
const started = new Promise((resolve) => { ready = resolve })
let startupError
const handle = mount({ appendChild() {} }, {
  platform: 'nes', game: 'test.nes', onReady: ready,
  onError: (message) => { startupError = message },
  onUnsupported: (message) => { startupError = message; ready() },
})
try {
  await started
  assert.equal(startupError, undefined)
  const browser = globalThis.__testBrowsers[0]
  const battery = globalThis.__testBatteries[0]
  assert.ok(handle.caps.has('pause'), '单人开局有暂停按钮')

  let connectionError
  assert.equal(handle.openJsnesNetplay({ mode: 'host', onError: (message) => { connectionError = message } }), true)
  const host = globalThis.__testPeers.at(-1)
  host.options.onPeerCount(1)
  assert.ok(handle.caps.has('pause'), '自动开房等待访客时保留暂停')
  assert.equal(battery.suspended, 0, '等待访客期间继续保存本机卡带')
  handle.setPaused(true)
  handle.setPaused(true)
  assert.equal(browser.stops, 1, '等待时可以暂停且重复操作无副作用')
  assert.throws(() => host.options.captureInitialState(), /房主已暂停/, '暂停时拒绝交出状态')

  host.options.onPeerCount(2)
  assert.equal(handle.caps.has('pause'), false, '访客进入后立即禁止单机暂停')
  await Promise.resolve()
  assert.equal(host.closed, true, '暂停时有访客进入应立即结束握手')
  assert.match(connectionError, /房主已暂停/)
  assert.ok(handle.caps.has('pause'), '握手失败后恢复暂停按钮')
  handle.setPaused(false)
  assert.equal(browser.starts, 1, '握手失败不擅自恢复已暂停的游戏')

  assert.equal(handle.openJsnesNetplay({ mode: 'host' }), true)
  const next = globalThis.__testPeers.at(-1)
  next.options.onPeerCount(1)
  next.options.onPeerCount(2)
  handle.setPaused(true)
  assert.equal(browser.stops, 1, '访客已进入时忽略过期暂停操作')
  assert.deepEqual(next.options.captureInitialState(), { cpu: 1 })
  assert.equal(battery.suspended, 1, '交出状态时才暂停本机卡带写入')
  next.options.onReady()
  handle.setPaused(true)
  assert.equal(browser.stops, 1, '锁步运行中不允许单端暂停')
  handle.closeNetplay()
  assert.ok(handle.caps.has('pause'), '退房后恢复暂停按钮')

  handle.setPaused(true)
  assert.equal(handle.openJsnesNetplay({ mode: 'host' }), true, '暂停时仍可创建等待房间')
  handle.closeNetplay()
  assert.equal(handle.openJsnesNetplay({ mode: 'join' }), false, '暂停时不可加入他人的联机')
  handle.setPaused(false)
  assert.equal(handle.openJsnesNetplay({ mode: 'join' }), true)
  assert.equal(handle.caps.has('pause'), false, '加入房间期间不显示单机暂停')
  handle.closeNetplay()
  assert.ok(handle.caps.has('pause'))
  console.log('jsnes 暂停回归通过，等待房间、状态交接及退房均正常')
} finally {
  handle.destroy()
}
