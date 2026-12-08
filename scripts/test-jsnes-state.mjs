/** jsnes 存档必须在核心改动状态前完成结构校验，并能在应用异常时恢复原进度。 */
import assert from 'node:assert/strict'
import { NES } from 'jsnes'
import { isJsnesStateShape, JsnesStateRestoreError, restoreJsnesState } from '../src/emulator/jsnesState.ts'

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
