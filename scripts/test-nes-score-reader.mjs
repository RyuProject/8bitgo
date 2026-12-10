#!/usr/bin/env node
/** NES 分数读取只哈希一次、未知 ROM 安全关闭，并按 RAM 最新值同步读取。 */
import assert from 'node:assert/strict'
import { webcrypto } from 'node:crypto'
import { createNesScoreReader } from '../src/emulator/nesScore.ts'

const profile = {
  gameSlug: 'sample-game',
  romSha256: 'a'.repeat(64),
  version: 'US Rev 1',
  byteOffsets: [0x10, 0x11],
  encoding: { kind: 'binary', byteOrder: 'little' },
}
let hashCalls = 0
let ram = new Uint8Array(0x800)
ram[0x10] = 0x34
ram[0x11] = 0x12
const reader = createNesScoreReader({
  gameSlug: 'sample-game',
  profiles: [profile],
  readRomSha256: async () => { hashCalls++; return profile.romSha256 },
  readSystemRam: () => ram,
})
assert.equal(reader.read(), null, '首次分数读取只启动异步匹配，不阻塞模拟器帧循环')
assert.equal(await reader.prepare(), profile)
assert.equal(await reader.readRomSha256(), profile.romSha256)
assert.equal(hashCalls, 1, '工具栏与分数读取共用同一份 ROM SHA-256')
assert.equal(reader.read(), '4660')
ram = new Uint8Array(0x800)
ram[0x10] = 0x09
assert.equal(reader.read(), '9', '匹配后读取最新 RAM，不缓存旧分数')

let unknownHashCalls = 0
const unknown = createNesScoreReader({
  gameSlug: 'sample-game',
  profiles: [profile],
  readRomSha256: async () => { unknownHashCalls++; return 'b'.repeat(64) },
  readSystemRam: () => ram,
})
assert.equal(await unknown.prepare(), null, '未知修订版不继承同名游戏的地址')
assert.equal(unknown.read(), null)
assert.equal(unknownHashCalls, 1, '未知版本不会在每次读取时重试哈希')

const bad = createNesScoreReader({
  gameSlug: 'sample-game',
  profiles: [profile],
  readRomSha256: async () => { throw new Error('hash unavailable') },
  readSystemRam: () => ram,
})
assert.equal(await bad.prepare(), null, '哈希失败安全关闭分数识别')
assert.equal(bad.read(), null)

let retryCalls = 0
const retryable = createNesScoreReader({
  gameSlug: 'sample-game',
  profiles: [profile],
  readRomSha256: async () => { retryCalls++; return retryCalls === 1 ? null : profile.romSha256 },
  readSystemRam: () => ram,
})
assert.equal(await retryable.prepare(), null, '短暂读取失败仍安全关闭分数识别')
assert.equal(await retryable.readRomSha256(), null, '退避窗口内避免每次 RAM 轮询都重新复制 ROM')
assert.equal(retryCalls, 1)
assert.equal(await retryable.readRomSha256(true), profile.romSha256, '显式采样可以立即重试失败的指纹读取')
assert.equal(await retryable.prepare(), profile, '重试成功后分数布局可恢复匹配')
assert.equal(await retryable.readRomSha256(), profile.romSha256)
assert.equal(retryCalls, 2, '成功哈希被复用，不重复读取或复制 ROM')
console.log('[ok] NES 分数读取缓存成功 ROM 哈希、限速重试失败项，持续读最新 RAM，并对未知 ROM 安全关闭')
