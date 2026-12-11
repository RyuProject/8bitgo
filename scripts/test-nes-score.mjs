#!/usr/bin/env node
/** NES 分数配置：ROM 精确匹配、字节解码和安全失败边界。 */
import assert from 'node:assert/strict'
import { createHash, webcrypto } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { nesScoreTraceUnavailableReason } from '../src/admin/nesScoreTraceEntry.ts'
import { decodeNesScore, findNesScoreProfile, hashNesRomInFs } from '../src/emulator/nesScore.ts'
import { NES_SCORE_PROFILES } from '../src/data/nesScoreProfiles.ts'

const hash = 'a'.repeat(64)
const base = { gameSlug: 'sample-game', romSha256: hash, version: 'US Rev 1', byteOffsets: [0x10, 0x11] }
const profile = (encoding, updates = {}) => ({ ...base, encoding, ...updates })

assert.equal(findNesScoreProfile([profile({ kind: 'binary', byteOrder: 'little' })], 'sample-game', hash)?.version, 'US Rev 1')
assert.equal(findNesScoreProfile([
  profile({ kind: 'binary', byteOrder: 'little' }),
  profile({ kind: 'binary', byteOrder: 'big' }, { version: 'duplicate' }),
], 'sample-game', hash), null, '同一 ROM 的重复配置必须拒绝，不能按顺序猜')
assert.equal(findNesScoreProfile([profile({ kind: 'binary', byteOrder: 'little' })], 'other-game', hash), null)
assert.equal(findNesScoreProfile([profile({ kind: 'binary', byteOrder: 'little' })], 'sample-game', 'b'.repeat(64)), null, '同一游戏的其他 ROM 修订版不能复用旧地址')
assert.equal(findNesScoreProfile([profile({ kind: 'binary', byteOrder: 'little' })], 'sample-game', 'not-a-hash'), null)

const smbSha256 = '0285563ade3d4cab03231497eb05bb966e9f85ac857e1266fcdde51bb2b020d9'
const smbProfile = findNesScoreProfile(NES_SCORE_PROFILES, 'super-mario-bros', smbSha256)
assert.deepEqual(smbProfile?.byteOffsets, [0x7dd, 0x7de, 0x7df, 0x7e0, 0x7e1, 0x7e2])
assert.equal(smbProfile?.scoreMultiplier, 10)
assert.equal(findNesScoreProfile(NES_SCORE_PROFILES, 'super-mario-bros', 'e6604042003d8c60ee74d776dec475c8b823898edbd95e42db476bebeda04857'), null,
  '西语 ROM 未独立验证时不能套用英文版布局')
assert.equal(findNesScoreProfile(NES_SCORE_PROFILES, 'super-mario-bros', 'e0d5f4a13fbcf73c71a9d027121a3c3d93016929a10f6b499ffe4f553f44e7dc'), null,
  '简体中文 ROM 未独立验证时不能套用英文版布局')
const smbRam = new Uint8Array(0x800)
smbRam.set([9, 8, 7, 6, 5, 4], 0x7d7)
smbRam.set([0, 1, 2, 3, 4, 5], 0x7dd)
assert.equal(decodeNesScore(smbRam, smbProfile), '123450', 'SMB 画面分数的末尾 0 不在 RAM 中，必须乘以 10')
smbRam.set([0, 0, 0, 1, 0, 0], 0x7dd)
assert.equal(decodeNesScore(smbRam, smbProfile), '1000')
smbRam[0x7df] = 10
assert.equal(decodeNesScore(smbRam, smbProfile), null, '越过十进制数字范围的 RAM 必须拒绝')

const ram = new Uint8Array(0x800)
ram[0x10] = 0x34
ram[0x11] = 0x12
assert.equal(decodeNesScore(ram, profile({ kind: 'binary', byteOrder: 'little' })), '4660')
assert.equal(decodeNesScore(ram, profile({ kind: 'binary', byteOrder: 'big' })), '13330')
assert.equal(decodeNesScore(ram, profile({ kind: 'packed-bcd', byteOrder: 'little', nibbleOrder: 'high-first' })), '1234')
assert.equal(decodeNesScore(ram, profile({ kind: 'packed-bcd', byteOrder: 'little', nibbleOrder: 'low-first' })), '2143')
assert.equal(decodeNesScore(ram, profile({ kind: 'decimal-digits', byteOrder: 'big' })), null, '十进制数字字节只接受 0–9')
assert.equal(decodeNesScore(ram, profile({ kind: 'ascii-decimal' })), null, 'ASCII 编码只接受数字字符')

ram[0x10] = 0x30
ram[0x11] = 0x37
assert.equal(decodeNesScore(ram, profile({ kind: 'ascii-decimal' })), '07', 'ASCII 分数保留前导零')
ram[0x10] = 0x1a
assert.equal(decodeNesScore(ram, profile({ kind: 'packed-bcd', byteOrder: 'little', nibbleOrder: 'high-first' })), null, '非法 BCD 半字节拒绝解码')

assert.equal(decodeNesScore(null, profile({ kind: 'binary', byteOrder: 'little' })), null)
assert.equal(decodeNesScore(new Uint8Array(0x20), profile({ kind: 'binary', byteOrder: 'little' }, { byteOffsets: [0x1f, 0x20] })), null, 'RAM 越界安全失败')
assert.equal(decodeNesScore(ram, profile({ kind: 'binary', byteOrder: 'little' }, { byteOffsets: [1, 1] })), null, '重复地址拒绝配置')

const rom = new Uint8Array([0x4e, 0x45, 0x53, 0x1a, ...Array.from({ length: 32 }, (_, i) => i)])
const expected = createHash('sha256').update(rom).digest('hex')
assert.equal(await hashNesRomInFs({ readFile: (path) => {
  assert.equal(path, '/sample.nes')
  return rom
} }, 'sample.nes', webcrypto.subtle), expected)
const iframeRom = runInNewContext('new Uint8Array([78, 69, 83, 26, ...Array.from({ length: 32 }, (_, i) => i)])')
assert.equal(await hashNesRomInFs({ readFile: () => iframeRom }, 'sample.nes', webcrypto.subtle), expected, '跨 iframe TypedArray 不能依赖 instanceof')
assert.equal(await hashNesRomInFs({ readFile: () => { throw new Error('not found') } }, 'missing.nes', webcrypto.subtle), null)
assert.equal(await hashNesRomInFs({ readFile: () => rom }, '../escape.nes', webcrypto.subtle), null, '路径异常不能读取 MEMFS 外的内容')

const adminEditor = readFileSync(new URL('../src/admin/GameForm.tsx', import.meta.url), 'utf8')
const scoreAssistant = readFileSync(new URL('../src/admin/NesScoreProfileAssistant.tsx', import.meta.url), 'utf8')
const detailPage = readFileSync(new URL('../src/pages/GameDetailPage.tsx', import.meta.url), 'utf8')
const entryRules = readFileSync(new URL('../src/admin/nesScoreTraceEntry.ts', import.meta.url), 'utf8')
const scoreAdapter = readFileSync(new URL('../src/emulator/adapters/emulatorjs.ts', import.meta.url), 'utf8')
assert.match(adminEditor, /NesScoreProfileAssistant/, 'NES 编辑器应挂载分数识别助手')
assert.match(adminEditor, /\['game-nes-score', 'NES 分数识别'\]/, 'NES 分数助手应有独立导航入口')
assert.match(scoreAssistant, /NES 分数识别助手/, '识别助手应提供清楚的入口标题')
assert.match(scoreAssistant, /id="game-nes-score"/, '识别助手应占用独立分区锚点')
assert.match(adminEditor, /nesRamTrace=1/, '编辑器入口应直接打开分数采样模式')
assert.match(adminEditor, /nesScoreTraceUnavailableReason/, '编辑器必须使用采样入口安全门禁')
assert.match(entryRules, /ROM 有未保存的改动/, '未保存 ROM 时应阻止采样正式页面的旧 ROM')
assert.match(detailPage, /runtimeOverride: nesRamTraceMode \? 'emulatorjs'/, '采样模式应临时固定 EmulatorJS')
assert.match(detailPage, /core=\{nesRamTraceMode \? 'fceumm'/, '采样模式应固定可读 NES RAM 的 FCEUmm')
const scoreHashReader = scoreAdapter.slice(scoreAdapter.indexOf('const readNesRomSha256 ='), scoreAdapter.indexOf('\n  return {', scoreAdapter.indexOf('const readNesRomSha256 =')))
assert.match(scoreHashReader, /typeof emu\?\.fileName === 'string'/, 'ROM 指纹必须读取 Emulator 实例实际使用的文件名')
assert.doesNotMatch(scoreHashReader, /manager\.fileName/, 'GameManager 不拥有 Emulator 的 ROM 文件名')
assert.match(scoreHashReader, /nesRomRetryAfter/, '文件系统短暂未就绪时 ROM 哈希失败后必须可重试')
const editableNes = { slug: 'sample-game', platform: 'nes', hidden: false, roms: { en: 'sample.nes' } }
assert.equal(nesScoreTraceUnavailableReason({
  savedGame: editableNes, currentGame: editableNes, currentSlug: 'sample-game', personalLibrary: false,
}), null, '已保存且公开的 NES 应显示采样入口')
assert.match(nesScoreTraceUnavailableReason({
  savedGame: editableNes, currentGame: { ...editableNes, roms: { en: 'new.nes' } }, currentSlug: 'sample-game', personalLibrary: false,
}) ?? '', /ROM 有未保存的改动/)
assert.match(nesScoreTraceUnavailableReason({
  savedGame: { ...editableNes, hidden: true }, currentGame: editableNes, currentSlug: 'sample-game', personalLibrary: false,
}) ?? '', /下架/)
assert.match(nesScoreTraceUnavailableReason({
  currentGame: editableNes, currentSlug: 'sample-game', personalLibrary: false,
}) ?? '', /先保存并上线/)

console.log('[ok] NES 分数按游戏与 ROM SHA-256 精确匹配，支持二进制 / BCD / 数字字节 / ASCII 解码并安全拒绝坏配置')
