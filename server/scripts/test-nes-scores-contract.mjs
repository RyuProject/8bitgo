#!/usr/bin/env node
import assert from 'node:assert/strict'
import { approvedNesScoreProfile, parseNesScore } from '../src/nes-scores-contract.js'

const profile = {
  gameSlug: 'sample-game',
  romSha256: 'a'.repeat(64),
  version: 'US Rev 1',
  byteOffsets: [0x10, 0x11],
  encoding: { kind: 'binary', byteOrder: 'little' },
}
assert.equal(approvedNesScoreProfile([profile], 'sample-game', 'A'.repeat(64)), profile)
assert.equal(approvedNesScoreProfile([{ ...profile, scoreMultiplier: 10 }], 'sample-game', profile.romSha256)?.scoreMultiplier, 10)
for (const scoreMultiplier of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
  assert.equal(approvedNesScoreProfile([{ ...profile, scoreMultiplier }], 'sample-game', profile.romSha256), null,
    `拒绝无效分数倍率：${scoreMultiplier}`)
}
assert.equal(approvedNesScoreProfile([profile], 'sample-game', 'b'.repeat(64)), null)
assert.equal(approvedNesScoreProfile([profile, { ...profile, version: 'duplicate' }], 'sample-game', profile.romSha256), null,
  '重复地址配置必须关闭榜单，不能按顺序挑一个')
assert.equal(approvedNesScoreProfile([{ ...profile, byteOffsets: [1, 1] }], 'sample-game', profile.romSha256), null)
assert.equal(approvedNesScoreProfile([{ ...profile, encoding: { kind: 'guess' } }], 'sample-game', profile.romSha256), null,
  '服务器和客户端必须对编码配置使用同一白名单')
for (const value of [1, '', '-1', '+1', '1.0', '1e9', '0x10', '1'.repeat(40)]) {
  assert.equal(parseNesScore(value), null, `拒绝不规范或越界分数：${String(value)}`)
}
assert.deepEqual(parseNesScore('00042'), { value: '42', display: '00042' })
assert.deepEqual(parseNesScore('9'.repeat(39)), { value: '9'.repeat(39), display: '9'.repeat(39) })
console.log('[ok] NES 排行榜只接受唯一有效配置和有界十进制分数字符串')
