#!/usr/bin/env node
/**
 * 分数排行榜服务端自检（不连库）：布局挑选顺序、提交分数的粗筛、内置布局本身合法。
 * 用法：cd server && npm run test:scores
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

process.env.JWT_SECRET ||= 'test-secret-for-score-routes-0123456789'
const { pickProfile, scoreFitsProfile } = await import('../src/routes/scores.js')
const { normalizeScoreProfile, decodeScore } = await import('../../shared/score-profile.js')

const builtin = JSON.parse(readFileSync(fileURLToPath(new URL('../../shared/score-profiles.json', import.meta.url)), 'utf8'))
for (const raw of builtin) assert.ok(normalizeScoreProfile(raw), `内置布局必须能通过校验：${raw.gameSlug}`)

// 超级马里奥：$07DD–$07E2 每字节一位，画面末位固定 0。旧版错读了 $07D8–$07DD（最高分 + 一位当前分）。
const smb = { slug: 'super-mario-bros', platform: 'nes' }
const hash = 'a'.repeat(64)
const smbProfile = pickProfile([], smb, hash)
assert.ok(smbProfile, '内置的超级马里奥布局对任何 ROM 指纹都生效（romSha256 为 null）')
const ram = new Uint8Array(0x800)
;[0, 1, 2, 3, 4, 5].forEach((digit, i) => { ram[0x7dd + i] = digit })
;[0, 9, 8, 7, 6, 5].forEach((digit, i) => { ram[0x7d7 + i] = digit })
assert.equal(decodeScore(ram, smbProfile)?.display, '123450', '实机改 RAM 时画面显示 123450')

const row = (romSha256, profile) => ({ rom_sha256: romSha256, profile: JSON.stringify(profile) })
const base = {
  version: 'admin',
  region: 'ram',
  byteOffsets: [0x10, 0x11],
  encoding: { kind: 'binary', byteOrder: 'little' },
}
// 数据库通用行压过内置；确切指纹压过通用行
const general = pickProfile([row('', base)], smb, hash)
assert.deepEqual([...general.byteOffsets], [0x10, 0x11], '后台保存的布局必须压过内置布局')
const exact = pickProfile([row('', base), row(hash, { ...base, byteOffsets: [0x20] })], smb, hash)
assert.deepEqual([...exact.byteOffsets], [0x20], '确切 ROM 指纹优先')
const other = pickProfile([row('b'.repeat(64), { ...base, byteOffsets: [0x20] })], smb, hash)
assert.equal(other.version, smbProfile.version, '别的 ROM 指纹的行不影响这一份，退回内置')
// 行里写错的 slug / 平台以游戏为准，不让一份 JSON 把布局挂到别的平台上
const crossPlatform = pickProfile([row('', { ...base, platform: 'gba', region: 'iwram', gameSlug: 'other' })], smb, hash)
assert.equal(crossPlatform.version, smbProfile.version, 'NES 游戏上的 GBA 区域布局作废，退回内置')
const badRow = pickProfile([{ rom_sha256: '', profile: '{not json' }], smb, hash)
assert.equal(badRow.version, smbProfile.version, '坏 JSON 不影响内置布局')
assert.equal(pickProfile([], { slug: 'unknown', platform: 'snes' }, hash), null)

// 提交粗筛
assert.equal(scoreFitsProfile('123450', smbProfile), true)
assert.equal(scoreFitsProfile('123455', smbProfile), false, '末位固定 0 的游戏不可能出现个位 5')
assert.equal(scoreFitsProfile('99999990', smbProfile), false, '超过 6 位数字 + 1 位固定 0 的分数不可能')
assert.equal(scoreFitsProfile('9999990', smbProfile), true)
const binary16 = normalizeScoreProfile({ gameSlug: 'x', ...base })
assert.equal(scoreFitsProfile('65535', binary16), true)
assert.equal(scoreFitsProfile('65536', binary16), false, '两字节二进制装不下 65536')
const binaryTimes10 = normalizeScoreProfile({ gameSlug: 'x', ...base, scoreMultiplier: 10 })
assert.equal(scoreFitsProfile('655350', binaryTimes10), true)
assert.equal(scoreFitsProfile('655360', binaryTimes10), false)

// 路由接线：旧的 /api/nes-scores 不再挂载；后台接口要管理员权限
const indexSrc = readFileSync(fileURLToPath(new URL('../src/index.js', import.meta.url)), 'utf8')
assert.match(indexSrc, /app\.use\('\/api\/scores', scoresRouter\)/)
assert.match(indexSrc, /app\.use\('\/api\/admin\/scores', adminScoresRouter\)/)
const routeSrc = readFileSync(fileURLToPath(new URL('../src/routes/scores.js', import.meta.url)), 'utf8')
assert.match(routeSrc, /adminScoresRouter\.use\(optionalUser, requireAbility\('content:edit'\)\)/)
assert.match(routeSrc, /LEFT JOIN game_score_profiles/, '公开榜单应从有效识别配置出发，不能要求先有玩家成绩')
assert.match(routeSrc, /const emptyBoards =/, '已配置但还没有成绩的榜单也要保留空位')


// 漏跑迁移：读布局退回内置，后台保存给出可操作的提示
assert.match(routeSrc, /ER_NO_SUCH_TABLE/, '缺表时要退回内置布局')
assert.match(routeSrc, /npm run migrate/, '缺表时后台保存要提示跑迁移')

console.log('[ok] 分数榜：布局挑选顺序、提交粗筛、内置布局与路由接线')
