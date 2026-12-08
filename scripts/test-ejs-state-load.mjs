import assert from 'node:assert/strict'
import { restoreEjsState } from '../src/emulator/ejsStateRestore.ts'

const bytes = Uint8Array.from([1, 2, 3])
let received
assert.equal(restoreEjsState({ loadState: (state) => { received = state; return true } }, bytes), true)
assert.equal(received, bytes, '原始状态字节必须交给核心')
assert.equal(restoreEjsState({ loadState: () => false }, bytes), false, '核心拒绝时不能报告读档成功')
assert.equal(restoreEjsState({ loadState: () => undefined }, bytes), false, '没有明确成功回报时必须失败关闭')
assert.equal(restoreEjsState({}, bytes), false, '缺少核心读档方法必须反馈失败')
assert.equal(restoreEjsState({ loadState: () => true }, new Uint8Array()), false, '空状态不能报告成功')
assert.throws(() => restoreEjsState({ loadState: () => { throw new Error('core error') } }, bytes), /core error/)

console.log('✔ EmulatorJS state import requires an explicit core success')
