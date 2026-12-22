import assert from 'node:assert/strict'
import { zipSync, strToU8 } from 'fflate'
import { detectJ2meScreen, imageScreenSize, parseScreenSize, prepareJ2meScreen,
  screenFromImages, configureJ2meScreen } from '../shared/j2me-screen-size.js'
import { patchJ2meScreen } from './lib/j2me-screen-patch.mjs'

const png = (width, height) => {
  const b = new Uint8Array(24)
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const v = new DataView(b.buffer)
  v.setUint32(16, width); v.setUint32(20, height)
  return b
}
const jpeg = (width, height) => Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0, 8, 8,
  height >> 8, height & 255, width >> 8, width & 255, 1, 0xff, 0xd9])
const gif = (width, height) => Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
  width & 255, width >> 8, height & 255, height >> 8])
const jar = (manifest, images) => zipSync({
  'META-INF/MANIFEST.MF': strToU8(manifest), ...Object.fromEntries(images),
})
const size = (width, height) => ({ width, height })

assert.deepEqual(parseScreenSize('game-360x640.jar'), size(360, 640))
assert.equal(parseScreenSize('game-9999x640.jar'), null)
assert.deepEqual(imageScreenSize(jpeg(360, 640)), size(360, 640))
assert.deepEqual(imageScreenSize(gif(176, 208)), size(176, 208))

// 扩展名为 PNG 的 JPEG 背景是《3D Avatar Messenger》这类包的实际情况。
const avatar = jar('MIDlet-Name: Avatar\r\nNokia-MIDlet-App-Orientation: portrait\r\n\r\n', [
  ['logo.png', png(240, 320)], ['UI/new/Bg0.png', jpeg(360, 640)],
  ['UI/tiger.png', jpeg(360, 640)], ['face.png', png(256, 256)],
])
assert.deepEqual(await detectJ2meScreen(avatar, 'avatar.jar'), size(360, 640))
assert.deepEqual((await prepareJ2meScreen(Promise.resolve(avatar), '', 'avatar.jar'))?.size, size(360, 640))

// 清单优先于文件名及贴图，支持大小写和折行。
const explicit = jar('MIDlet-Name: Test\r\nNokia-MIDlet-Original-Display-Size: 176x\r\n 208\r\n\r\n', [
  ['bg.png', png(360, 640)],
])
assert.deepEqual(await detectJ2meScreen(explicit, 'game-240x320.jar'), size(176, 208))
assert.deepEqual(await detectJ2meScreen(jar('MIDlet-Name: Test\n\n', []), 'game-240x320.jar'), size(240, 320))
assert.deepEqual(await detectJ2meScreen(jar('Glu-Screen-Mode: landscape\n\n', [])), size(320, 240))
assert.equal(screenFromImages(new Map(), [['face.png', png(256, 256)], ['tile.png', png(256, 256)]]), null)
assert.equal(await detectJ2meScreen(Uint8Array.from([1, 2, 3])), null)
assert.equal(await prepareJ2meScreen(Promise.reject(new Error('读取失败')), '', 'game.jar'), null)

// 写入配置发生在 FreeJ2ME.main 之前，失败时保留默认运行方式。
const calls = []
class FakeFile { constructor(path) { this.path = path } }
class FakeHashMap extends Map { put(key, value) { this.set(key, value) } }
const loader = { getAppId: async () => 'test-id' }
const lib = {
  java: { io: { File: FakeFile }, util: { HashMap: FakeHashMap } },
  org: { recompile: { mobile: { MIDletLoader: { getMIDletLoader: async file => {
    calls.push(file.path); return loader
  } } } } },
  pl: { zb3: { freej2me: { launcher: { LauncherUtil: {
    ensureAppId: async () => {}, saveApp: async (id, settings) => calls.push([id, [...settings]]),
  } } } } },
}
assert.equal(await configureJ2meScreen(lib, '/str/game.jar', 'game.jar', size(360, 640)), true)
assert.deepEqual(calls, ['/str/game.jar', ['test-id', [['width', '360'], ['height', '640']]]])
assert.equal(await configureJ2meScreen({}, '/str/game.jar', 'game.jar', size(360, 640)), false)

const source = 'const memoryJar = null;\nasync function init() {\n    FreeJ2ME.main(args).catch(e => {\n});\n}'
const patched = patchJ2meScreen(source)
assert.equal(patchJ2meScreen(patched), patched)
const oldScreenPatch = patched.replace('const screenMemoryJar = memoryJar;', 'const screenMemoryJar = null;')
assert.equal(patchJ2meScreen(oldScreenPatch), patched)
assert.ok(patched.indexOf('await configureJ2meScreen') < patched.indexOf('FreeJ2ME.main(args)'))
assert.throws(() => patchJ2meScreen('async function init() {}'))
console.log('J2ME 画布尺寸回归通过 ✅')
