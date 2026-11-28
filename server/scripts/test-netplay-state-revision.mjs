import assert from 'node:assert/strict'
import { isStaleNetplayStateRevision, parseNetplayStateRevision } from '../src/netplay-state-revision.js'

assert.deepEqual(parseNetplayStateRevision(undefined), { valid: true, provided: false, revision: 0 }, '旧客户端仍能首次上传')
assert.deepEqual(parseNetplayStateRevision('1'), { valid: true, provided: true, revision: 1 }, '最小版本有效')
assert.deepEqual(parseNetplayStateRevision(String(Number.MAX_SAFE_INTEGER)), { valid: true, provided: true, revision: Number.MAX_SAFE_INTEGER }, '最大安全整数有效')
for (const value of ['0', '01', '-1', '1.5', '9007199254740992', '12345678901234567', ' 2']) {
  assert.equal(parseNetplayStateRevision(value).valid, false, `拒绝非规范版本 ${JSON.stringify(value)}`)
}

const room = { stateWriterDigest: 'host-a', stateRevision: 4 }
assert.equal(isStaleNetplayStateRevision(room, 'host-a', parseNetplayStateRevision('3')), true, '旧版本必须被拒绝')
assert.equal(isStaleNetplayStateRevision(room, 'host-a', parseNetplayStateRevision('4')), true, '重复版本必须幂等拒绝')
assert.equal(isStaleNetplayStateRevision(room, 'host-a', parseNetplayStateRevision('5')), false, '递增版本可以写入')
assert.equal(isStaleNetplayStateRevision(room, 'host-a', parseNetplayStateRevision(undefined)), true, '版本化后不能再被旧客户端无版本覆盖')
assert.equal(isStaleNetplayStateRevision(room, 'host-b', parseNetplayStateRevision('1')), false, '新房主令牌有独立序号空间')
assert.equal(isStaleNetplayStateRevision(room, 'host-b', parseNetplayStateRevision(undefined)), false, '新旧客户端接管时仍兼容首个旧版存档')
console.log('联机存档单调版本、乱序拒绝与旧客户端兼容回归通过')
