import assert from 'node:assert/strict'
import {
  applyPc98HdiChanges,
  encodePc98HdiChanges,
  pc98HdiFingerprint,
  pc98HdiSaveKey,
  PC98_HDI_SAVE_HEADER_BYTES,
} from '../src/emulator/pc98HdiSave.ts'

// 覆盖跨块与末尾不足一块的镜像，确保存档只回放到同一版本的原盘。
const base = new Uint8Array(2 * 65536 + 19)
const hash = await pc98HdiFingerprint(base.buffer)
const disk = Uint8Array.from(base)
disk[3] = 42
disk[65536 + 7] = 9
disk[disk.length - 1] = 17
const changes = encodePc98HdiChanges(base, disk, hash)
assert.deepEqual(applyPc98HdiChanges(base, changes, hash), disk)
assert.ok(base.every((byte) => byte === 0), '不能改动原始镜像')
assert.equal(encodePc98HdiChanges(base, base, hash).length, PC98_HDI_SAVE_HEADER_BYTES)
assert.equal(pc98HdiSaveKey('游戏', hash), pc98HdiSaveKey('游戏', hash))
assert.notEqual(pc98HdiSaveKey('游戏', hash), pc98HdiSaveKey('另一游戏', hash))
assert.notEqual(pc98HdiSaveKey('游戏', hash), pc98HdiSaveKey('游戏', 'f'.repeat(64)))
assert.throws(() => applyPc98HdiChanges(base, changes, 'f'.repeat(64)), /版本不匹配/)
assert.throws(() => applyPc98HdiChanges(base, changes.subarray(0, -1), hash), /损坏/)
const invalid = Uint8Array.from(changes)
new DataView(invalid.buffer).setUint32(PC98_HDI_SAVE_HEADER_BYTES, 0xffffffff, true)
assert.throws(() => applyPc98HdiChanges(base, invalid, hash), /损坏/)
assert.throws(() => encodePc98HdiChanges(base, disk.subarray(1), hash), /不匹配/)
console.log('✅ PC-98 HDI 差异存档回放、版本与边界检查通过')
