/** jsnes 存档必须在核心改动状态前完成结构校验，并能在应用异常时恢复原进度。 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { NES } from 'jsnes'
import { isJsnesStateShape, JsnesStateRestoreError, restoreJsnesState, snapshotJsnesState } from '../src/emulator/jsnesState.ts'
import { JSNES_MAPPERS } from '../src/emulator/nesMapper.ts'

function makeRom() {
  const out = new Uint8Array(16 + 16384 + 8192)
  out.set([0x4e, 0x45, 0x53, 0x1a, 1, 1])
  out[16] = 0x4c
  out[17] = 0x00
  out[18] = 0xc0
  out[16 + 0x3ffc] = 0x00
  out[16 + 0x3ffd] = 0xc0
  let binary = ''
  for (const byte of out) binary += String.fromCharCode(byte)
  return binary
}

const nes = new NES({ onFrame: () => {}, onAudioSample: () => {} })
nes.loadROM(makeRom())
nes.frame()
const valid = JSON.parse(JSON.stringify(nes.toJSON()))
const compact = snapshotJsnesState(nes)
assert.ok(Array.isArray(compact.ppu.vramMirrorTable), 'new snapshots serialize the mirror table as an array')
assert.ok(JSON.stringify(compact).length < JSON.stringify(valid).length, 'new snapshots omit numeric property names')
restoreJsnesState(nes, JSON.parse(JSON.stringify(compact)))
assert.equal(isJsnesStateShape(valid, valid), true)
assert.equal(isJsnesStateShape({ count: 1 }, { omitted: undefined, count: 1 }), true, 'JSON omits undefined object fields')
assert.equal(isJsnesStateShape([null], [undefined]), true, 'JSON normalizes undefined array entries to null')
assert.equal(isJsnesStateShape([1], [Number.NaN]), false, 'a broken live core is not accepted as a schema')

const truncated = structuredClone(valid)
truncated.cpu.mem.pop()
const beforeReject = JSON.stringify(nes.toJSON())
assert.throws(() => restoreJsnesState(nes, truncated), (error) => error instanceof JsnesStateRestoreError && error.reason === 'invalid')
assert.equal(JSON.stringify(nes.toJSON()), beforeReject, 'bad shape must not mutate the active game')

const extraKey = structuredClone(valid)
extraKey.cpu.unexpected = 1
assert.equal(isJsnesStateShape(extraKey, valid), false, 'unknown keys are rejected')
const wrongType = structuredClone(valid)
wrongType.ppu.line = { value: wrongType.ppu.line }
assert.equal(isJsnesStateShape(wrongType, valid), false, 'wrong primitive types are rejected')
const nonFinite = structuredClone(valid)
nonFinite.cpu.REG_ACC = Number.POSITIVE_INFINITY
assert.equal(isJsnesStateShape(nonFinite, valid), false, 'non-finite numeric state is rejected')

const changed = structuredClone(valid)
changed.cpu.REG_ACC = 123
restoreJsnesState(nes, changed)
assert.equal(nes.toJSON().cpu.REG_ACC, 123, 'a compatible state still loads')

// jsnes 直接返回 PPU 的 Uint16Array，旧文件经 JSON 后会变成数字键对象。
nes.ppu.setMirroring(nes.rom.SINGLESCREEN_MIRRORING2)
const mirrored = JSON.parse(JSON.stringify(nes.toJSON()))
const expectedMirror = Array.from(nes.ppu.vramMirrorTable)
nes.ppu.setMirroring(nes.rom.HORIZONTAL_MIRRORING)
assert.notDeepEqual(Array.from(nes.ppu.vramMirrorTable), expectedMirror)
restoreJsnesState(nes, mirrored)
assert.deepEqual(Array.from(nes.ppu.vramMirrorTable), expectedMirror, 'legacy typed-array JSON restores dynamic mirroring')
const brokenMirror = structuredClone(mirrored)
delete brokenMirror.ppu.vramMirrorTable['17']
assert.throws(() => restoreJsnesState(nes, brokenMirror), (error) => error.reason === 'invalid')
assert.deepEqual(Array.from(nes.ppu.vramMirrorTable), expectedMirror, 'invalid mirror data cannot alter the live core')

const livePort = {
  state: { counter: 7, memory: [3, 4] },
  toJSON() { return { ...this.state } },
  fromJSON(value) {
    if (value.counter === 99) {
      this.state.memory[0] = 42
      throw new Error('partial mutation')
    }
    this.state = value
  },
}
assert.throws(() => restoreJsnesState(livePort, { counter: 99, memory: [8, 9] }), (error) => error.reason === 'restored')
assert.deepEqual(livePort.state, { counter: 7, memory: [3, 4] }, 'rollback owns its nested arrays')

// 不同 mapper 的状态字段不同，逐一跑过核心支持的板型，尤其 MMC5 还有独立的 64 KiB PRG RAM。
for (const mapper of JSNES_MAPPERS) {
  const bytes = new Uint8Array(16 + 4 * 16384 + 8192)
  bytes.set([0x4e, 0x45, 0x53, 0x1a, 4, 1, (mapper & 15) << 4, mapper & 0xf0])
  // 每个 8 KiB 银行都放可循环执行的代码与复位向量，兼容不同的初始映射。
  for (let offset = 16; offset < 16 + 4 * 16384; offset += 8192) {
    bytes.set([0x4c, 0, 0xc0], offset)
    bytes.set([0, 0xc0, 0, 0xc0, 0, 0xc0], offset + 0x1ffa)
  }
  const core = new NES({ onFrame: () => {}, onAudioSample: () => {} })
  core.loadROM(bytes)
  core.frame()
  core.cpu.mem[0x6000] = 42
  if (mapper === 5) core.mmap.prgRam[0xf123] = 73
  const state = JSON.parse(JSON.stringify(snapshotJsnesState(core)))
  for (let i = 0; i < 3; i++) core.frame()
  core.cpu.mem[0x6000] = 0
  if (mapper === 5) core.mmap.prgRam[0xf123] = 0
  restoreJsnesState(core, state)
  assert.equal(core.cpu.mem[0x6000], 42, `mapper ${mapper} restores CPU memory`)
  if (mapper === 5) assert.equal(core.mmap.prgRam[0xf123], 73, 'MMC5 restores every PRG RAM bank')
}

// 同一份实际测试 ROM 在读档后继续运行，应得到完全相同的下一段状态。
const replay = new NES({ onFrame: () => {}, onAudioSample: () => {} })
replay.loadROM(readFileSync(new URL('./fixtures/software-webgl/test.nes', import.meta.url)))
for (let i = 0; i < 10; i++) replay.frame()
const checkpoint = JSON.parse(JSON.stringify(snapshotJsnesState(replay)))
for (let i = 0; i < 10; i++) replay.frame()
const expectedReplay = JSON.stringify(snapshotJsnesState(replay))
restoreJsnesState(replay, checkpoint)
for (let i = 0; i < 10; i++) replay.frame()
assert.equal(JSON.stringify(snapshotJsnesState(replay)), expectedReplay, 'restored frames match uninterrupted execution')

function fakePort({ failRollback = false } = {}) {
  return {
    state: { counter: 7, memory: [3, 4] },
    toJSON() { return structuredClone(this.state) },
    fromJSON(value) {
      this.state = structuredClone(value)
      if (value.counter === 99 || failRollback) throw new Error('simulated core failure')
    },
  }
}

const rollbackPort = fakePort()
assert.throws(
  () => restoreJsnesState(rollbackPort, { counter: 99, memory: [8, 9] }),
  (error) => error instanceof JsnesStateRestoreError && error.reason === 'restored',
)
assert.deepEqual(rollbackPort.state, { counter: 7, memory: [3, 4] }, 'failed restore rolls back the game state')

const failedRollbackPort = fakePort({ failRollback: true })
assert.throws(
  () => restoreJsnesState(failedRollbackPort, { counter: 99, memory: [8, 9] }),
  (error) => error instanceof JsnesStateRestoreError && error.reason === 'rollback-failed',
)

console.log('✅ jsnes state validation, safe load and rollback')
