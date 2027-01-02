/** 用生产 gbajs2-fix 核心验证普通串口、Multi-Pak、超时与桥接收尾。 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { transform } from 'esbuild'

const context2d = {
  createImageData: (width, height) => ({ data: new Uint8ClampedArray(width * height * 4) }),
  putImageData() {},
}
const document = {
  createElement: () => ({ width: 240, height: 160, offsetWidth: 240, offsetHeight: 160, style: {}, setAttribute() {}, getContext: () => context2d }),
}
const runtime = { document, console, atob, Blob, Uint8Array, Uint16Array, Uint32Array, Int8Array, Int16Array, Int32Array, Float32Array, ArrayBuffer, SharedArrayBuffer, Atomics, Math, Date, TextEncoder, TextDecoder, setTimeout, clearTimeout }
runtime.window = runtime
runtime.globalThis = runtime
runInNewContext(await readFile(new URL('../public/gbajs2/gbajs2.js', import.meta.url), 'utf8'), runtime)

const bridgeSource = await readFile(new URL('../src/emulator/gbaJs2Cable.ts', import.meta.url), 'utf8')
const bridgeModule = await transform(bridgeSource, { loader: 'ts', format: 'esm', target: 'es2022' })
const { attachGbaJs2Cable } = await import(`data:text/javascript;base64,${Buffer.from(bridgeModule.code).toString('base64')}`)

function createCore() {
  const core = new runtime.GbaJs2Fix()
  const canvas = document.createElement('canvas')
  core.setCanvasDirect(canvas)
  core.setBios(runtime.GbaJs2FixBios, false)
  core.linkIrqs = []
  const raiseIRQ = core.irq.raiseIRQ.bind(core.irq)
  core.irq.raiseIRQ = (type) => { core.linkIrqs.push(type); raiseIRQ(type) }
  core.retrieveSavedata = () => false
  core.storeSavedata = () => {}
  const rom = new Uint8Array(32 * 1024)
  rom[0xb2] = 0x96
  new DataView(rom.buffer).setUint32(0, 0xeafffffe, true)
  assert.equal(core.setRom(rom.buffer), true, '真实核心接受带有效 GBA 标记的测试 ROM')
  core.pause()
  return core
}

function write(core, offset, value) { core.io.store16(offset, value) }
function read(core, offset) { return core.io.registers[offset >> 1] }

function testNormal8() {
  const first = createCore()
  const second = createCore()
  const cable = attachGbaJs2Cable(first, second)
  write(first, first.io.RCNT, 0)
  write(second, second.io.RCNT, 0)
  write(first, first.io.SIOCNT, 0x4000)
  write(second, second.io.SIOCNT, 0x4000)
  write(first, first.io.SIODATA8, 0x00a5)
  write(second, second.io.SIODATA8, 0x003c)
  write(first, first.io.SIOCNT, 0x4081)
  write(second, second.io.SIOCNT, 0x4080)
  assert.equal(first.sio.normal.busy, true)
  assert.equal(second.sio.normal.busy, true)
  assert.equal(cable.settleFrame(), 'transferred', cable.failureReason ?? '8 位串口必须交换')
  assert.equal(read(first, first.io.SIODATA8) & 0xff, 0x3c)
  assert.equal(read(second, second.io.SIODATA8) & 0xff, 0xa5)
  assert.equal(first.sio.normal.busy, false)
  assert.equal(second.sio.normal.busy, false)
  cable.destroy()
  first.pause()
  second.pause()
}

function testNormal32() {
  const first = createCore()
  const second = createCore()
  const cable = attachGbaJs2Cable(first, second)
  write(first, first.io.RCNT, 0)
  write(second, second.io.RCNT, 0)
  for (const core of [first, second]) write(core, core.io.SIOCNT, 0x5000)
  const a = 0x78563412
  const b = 0xf0debc9a
  write(first, first.io.SIODATA32_LO, a & 0xffff)
  write(first, first.io.SIODATA32_HI, a >>> 16)
  write(second, second.io.SIODATA32_LO, b & 0xffff)
  write(second, second.io.SIODATA32_HI, b >>> 16)
  write(first, first.io.SIOCNT, 0x5081)
  write(second, second.io.SIOCNT, 0x5080)
  assert.equal(cable.settleFrame(), 'transferred')
  assert.equal((read(first, first.io.SIODATA32_LO) | (read(first, first.io.SIODATA32_HI) << 16)) >>> 0, b)
  assert.equal((read(second, second.io.SIODATA32_LO) | (read(second, second.io.SIODATA32_HI) << 16)) >>> 0, a)
  cable.destroy()
  first.pause()
  second.pause()
}

function testMultiPak() {
  const first = createCore()
  const second = createCore()
  const cable = attachGbaJs2Cable(first, second)
  write(first, first.io.RCNT, 0)
  write(second, second.io.RCNT, 0)
  write(first, first.io.SIOCNT, 0xe000)
  write(second, second.io.SIOCNT, 0xe000)
  write(first, first.io.SIOMLT_SEND, 0x1234)
  write(second, second.io.SIOMLT_SEND, 0xabcd)
  assert.equal(first.sio.multiplayer.id, 0)
  assert.equal(second.sio.multiplayer.id, 1)
  assert.equal(first.sio.sd, true)
  write(first, first.io.SIOCNT, 0xe080)
  assert.equal(cable.settleFrame(), 'transferred')
  assert.deepEqual(first.sio.multiplayer.states, [0x1234, 0xabcd, 0xffff, 0xffff])
  assert.deepEqual(second.sio.multiplayer.states, [0x1234, 0xabcd, 0xffff, 0xffff])
  assert.equal(first.sio.multiplayer.busy, 0)
  assert.equal(second.sio.multiplayer.busy, 0)
  assert.deepEqual(first.linkIrqs, [first.irq.IRQ_SIO])
  assert.deepEqual(second.linkIrqs, [second.irq.IRQ_SIO])
  cable.destroy()
  first.pause()
  second.pause()
}

function testTimeoutAndCleanup() {
  const first = createCore()
  const second = createCore()
  const oldWrite = first.sio.writeSIOCNT
  const oldStore = first.io.store16
  const cable = attachGbaJs2Cable(first, second)
  write(first, first.io.RCNT, 0)
  write(second, second.io.RCNT, 0)
  write(first, first.io.SIOCNT, 0x4000)
  write(second, second.io.SIOCNT, 0x4000)
  write(first, first.io.SIOCNT, 0x4081)
  assert.equal(cable.settleFrame(), 'waiting')
  for (let frame = 1; frame < 359; frame++) assert.equal(cable.settleFrame(), 'waiting')
  assert.equal(cable.settleFrame(), 'failed')
  assert.match(cable.failureReason, /超时/)
  cable.destroy()
  assert.equal(first.sio.writeSIOCNT, oldWrite)
  assert.equal(first.io.store16, oldStore)
  first.pause()
  second.pause()
}

testNormal8()
testNormal32()
testMultiPak()
testTimeoutAndCleanup()
console.log('GBA 串口桥通过生产 gbajs2-fix 核心：普通 8/32 位、Multi-Pak、IRQ/状态结算、有限超时与销毁恢复')

// 看直播的会话没有 game：切到电缆核心时要用本页游戏的 ROM，不能拿空地址开局（2027-01-02《口袋妖怪：无界》）。
{
  const { readFileSync } = await import('node:fs')
  const player = readFileSync(new URL('../src/emulator/EmulatorPlayer.tsx', import.meta.url), 'utf8')
  if (!/const linkGame = session\.game \|\| romUrl\s+if \(!linkGame\)[\s\S]{0,160}?return[\s\S]{0,220}?begin\(linkGame, session\.platform, linkRuntime\)/.test(player)) {
    throw new Error('GBA 电缆联机切换核心时没有处理观看直播的空地址')
  }
}
