#!/usr/bin/env node
/**
 * 分数读取（NES / SNES / GBA / 街机）：即时存档解析、布局解码、ROM 指纹，以及播放器 / 后台接线。
 * 即时存档格式取自 2026-12 本地实测：snes9x 823432 字节、mGBA 405592 字节、FBNeo 约 275KB，
 * 外层都是 RetroArch 的 RASTATE 容器。
 */
import assert from 'node:assert/strict'
import { createHash, webcrypto } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  coreStateOf,
  hashBytes,
  hashRomInFs,
  memoizedRomHash,
  mgbaRegions,
  regionsFromState, patchStateRegion, writeBytes,
  snes9xWram,
  stateScoreCoreSupported,
} from '../src/emulator/scoreMemory.ts'
import {
  decodeScore,
  formatScoreDisplay,
  normalizeScoreProfile,
  parseSubmittedScore,
  selectScoreProfile,
} from '../shared/score-profile.js'

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const text = (value) => new TextEncoder().encode(value)
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let offset = 0
  for (const part of parts) { out.set(part, offset); offset += part.length }
  return out
}
const u32 = (value) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, value, true); return b }
const pad8 = (bytes) => concat(bytes, new Uint8Array((8 - (bytes.length % 8)) % 8))
function rastate(core) {
  return concat(text('RASTATE'), new Uint8Array([1]), text('MEM '), u32(core.length), pad8(core), text('END '), u32(0))
}

// ── RASTATE 外壳 ──
const core = Uint8Array.from({ length: 21 }, (_, i) => i + 1)
assert.deepEqual([...coreStateOf(rastate(core))], [...core], 'MEM 块原样取出')
const legacy = new Uint8Array(64).fill(7)
assert.equal(coreStateOf(legacy), legacy, '没有 RASTATE 外壳的旧引擎：整份就是核心数据')
assert.equal(coreStateOf(concat(text('RASTATE'), new Uint8Array([1]), text('MEM '), u32(9999), new Uint8Array(8))), null, '长度越界的块拒绝')

// ── snes9x ──
const wram = new Uint8Array(0x20000)
wram[0x1234] = 0x56
const s9x = concat(
  text('#!s9xsnp:0012\n'),
  text('NAM:000008:'), text('Removed\0'),
  text(`RAM:${String(0x20000).padStart(6, '0')}:`), wram,
  text('VRA:000004:'), new Uint8Array(4),
)
assert.equal(snes9xWram(s9x)?.[0x1234], 0x56)
const snes = regionsFromState('snes', rastate(s9x))
assert.equal(snes?.wram?.length, 0x20000)
assert.equal(snes.wram[0x1234], 0x56)
assert.equal(snes.wram.buffer.byteLength, 0x20000, '区域是独立复制品，可以直接 transfer 给 Worker')
assert.equal(snes9xWram(text('#!s9xsnp:0012\nRAM:000004:abcd')), null, 'WRAM 大小不对的快照拒绝')

// ── mGBA ──
const mgba = new Uint8Array(0x61000)
new DataView(mgba.buffer).setUint32(0, 0x01000007, true)
mgba[0x19000 + 0x10] = 0xaa
mgba[0x21000 + 0x20] = 0xbb
assert.equal(mgbaRegions(mgba)?.iwram[0x10], 0xaa)
const gba = regionsFromState('gba', rastate(mgba))
assert.equal(gba?.iwram?.length, 0x8000)
assert.equal(gba?.ewram?.length, 0x40000)
assert.equal(gba.ewram[0x20], 0xbb)
const wrongVersion = mgba.slice(); wrongVersion[3] = 0x02
assert.equal(mgbaRegions(wrongVersion), null, '认不出的 mGBA 存档版本不读')

// ── 街机：整份核心存档 ──
const arcadeCore = Uint8Array.from({ length: 1000 }, (_, i) => i & 0xff)
const arcade = regionsFromState('arcade', rastate(arcadeCore))
assert.equal(arcade?.state?.length, 1000)
assert.equal(regionsFromState('nes', rastate(arcadeCore)), null, 'NES 不走即时存档')

assert.equal(stateScoreCoreSupported('snes', 'snes9x'), true)
assert.equal(stateScoreCoreSupported('snes', 'bsnes'), false, '没核对过格式的核心不开放')
assert.equal(stateScoreCoreSupported('gba', 'mgba'), true)
assert.equal(stateScoreCoreSupported('arcade', 'fbneo-lowmem'), true)
assert.equal(stateScoreCoreSupported('arcade', 'mame2003_plus'), true)
assert.equal(stateScoreCoreSupported('nes', 'fceumm'), false)

// ── 试写：改的是存档内部那几个字节，原件不动；越界一个都不写 ──
const patched = patchStateRegion('gba', rastate(mgba), 'ewram', [[0x21, 0x5a], [0x22, 0xa5]])
assert.deepEqual([...regionsFromState('gba', patched).ewram.slice(0x20, 0x23)], [0xbb, 0x5a, 0xa5])
assert.equal(patched.length, rastate(mgba).length)
const original = rastate(arcadeCore)
assert.equal(regionsFromState('arcade', patchStateRegion('arcade', original, 'state', [[7, 0xee]])).state[7], 0xee)
assert.deepEqual(original, rastate(arcadeCore), '不能改到核心还在用的那份')
assert.equal(patchStateRegion('arcade', original, 'state', [[1000, 1]]), null)
assert.equal(patchStateRegion('arcade', original, 'ram', [[1, 1]]), null)
const plainRam = new Uint8Array(4)
assert.equal(writeBytes(plainRam, [[1, 9], [4, 9]]), false)
assert.deepEqual([...plainRam], [0, 0, 0, 0], '有一个越界就整组不写')

// ── 解码 ──
const profile = (raw) => normalizeScoreProfile({ gameSlug: 'g', version: 'v', ...raw })
const bcd = profile({ platform: 'arcade', region: 'state', regionSize: 1000, byteOffsets: [100, 101, 102], encoding: { kind: 'packed-bcd', byteOrder: 'big', nibbleOrder: 'high-first' }, scoreMultiplier: 10 })
const stateBytes = new Uint8Array(1000); stateBytes.set([0x01, 0x23, 0x45], 100)
assert.deepEqual(decodeScore(stateBytes, bcd), { value: '123450', display: '0123450' }, '没给画面位数时按 6 位 BCD + 1 位固定 0 显示')
assert.equal(decodeScore(new Uint8Array(999), bcd), null, '街机存档大小变了（换了核心）就不读，免得读到别处')
const binLe = profile({ platform: 'gba', region: 'iwram', byteOffsets: [0x10, 0x11, 0x12, 0x13], encoding: { kind: 'binary', byteOrder: 'little' } })
const iw = new Uint8Array(0x8000); iw.set([0x39, 0x30, 0, 0], 0x10)
assert.equal(decodeScore(iw, binLe)?.value, '12345')
const badBcd = new Uint8Array(1000); badBcd.set([0x0a, 0, 0], 100)
assert.equal(decodeScore(badBcd, bcd), null, 'BCD 半字节超过 9 的不是合法分数')
assert.equal(profile({ platform: 'nes', region: 'iwram', byteOffsets: [1], encoding: { kind: 'binary', byteOrder: 'little' } }), null, '区域必须属于平台')
assert.equal(profile({ platform: 'arcade', region: 'state', byteOffsets: [1], encoding: { kind: 'binary', byteOrder: 'little' } }), null, '街机布局必须记下存档大小')
const swapped = { platform: 'arcade', region: 'state', regionSize: 8, encoding: { kind: 'packed-bcd', byteOrder: 'big', nibbleOrder: 'high-first' } }
assert.equal(decodeScore(new Uint8Array([0, 0, 3, 0, 0, 0x36, 0, 0]), profile({ ...swapped, byteOffsets: [3, 2, 5, 4] }))?.value, '33600')
assert.equal(decodeScore(new Uint8Array([0, 0, 3, 0, 0, 0x36, 0, 0]), profile({ ...swapped, byteOffsets: [3, 2, 5, 4] }))?.display, '00033600')
assert.equal(profile({ ...swapped, byteOffsets: [3, 2, 3] }), null, '偏移不能重复')
assert.equal(profile({ ...swapped, byteOffsets: [8, 2] }), null, '非递增时也要按最大偏移查越界')
assert.equal(formatScoreDisplay('0', profile({ platform: 'nes', region: 'ram', byteOffsets: [1, 2, 3], encoding: { kind: 'decimal-digits', byteOrder: 'big' }, scoreMultiplier: 10, displayDigits: 6 })), '000000')

// ── 选布局 ──
const hash = 'c'.repeat(64)
const nes = (extra) => ({ gameSlug: 'g', version: 'v', byteOffsets: [1], encoding: { kind: 'binary', byteOrder: 'little' }, ...extra })
assert.equal(selectScoreProfile([nes({ romSha256: null, version: 'all' }), nes({ romSha256: hash, version: 'exact' })], { gameSlug: 'g', romSha256: hash })?.version, 'exact')
assert.equal(selectScoreProfile([nes({ romSha256: null, version: 'all' })], { gameSlug: 'g', romSha256: 'd'.repeat(64) })?.version, 'all')
assert.equal(selectScoreProfile([nes({ romSha256: hash }), nes({ romSha256: hash, version: 'dup' })], { gameSlug: 'g', romSha256: hash }), null, '同一 ROM 两份配置：拒绝猜')
assert.equal(selectScoreProfile([nes({})], { gameSlug: 'g', platform: 'snes', romSha256: hash }), null, '平台对不上不用')

for (const value of [1, '', '-1', '1.0', '1e9', '0x10', '1'.repeat(40)]) assert.equal(parseSubmittedScore(value), null)
assert.deepEqual(parseSubmittedScore('00042'), { value: '42', display: '00042' })

// ── ROM 指纹 ──
const rom = Uint8Array.from({ length: 64 }, (_, i) => i)
const expected = createHash('sha256').update(rom).digest('hex')
assert.equal(await hashBytes(rom, webcrypto.subtle), expected)
assert.equal(await hashRomInFs({ readFile: (path) => { assert.equal(path, '/game.nes'); return rom } }, 'game.nes', webcrypto.subtle), expected)
const failures = []
assert.equal(await hashRomInFs({ readFile: () => rom }, '../etc', webcrypto.subtle, (reason) => failures.push(reason)), null)
assert.deepEqual(failures, ['invalid_file_name'])
let calls = 0
const memo = memoizedRomHash(async () => { calls += 1; return calls === 1 ? null : expected })
assert.equal(await memo(), null)
assert.equal(await memo(), null, '失败后几秒内不重算')
assert.equal(calls, 1)
assert.equal(await memo(true), expected, '显式 retry 立即重算')
assert.equal(await memo(), expected)
assert.equal(calls, 2)

// ── 接线 ──
const tools = read('src/emulator/EmulatorTools.tsx')
assert.doesNotMatch(tools, /nesRamTrace|nesLeaderboard|readSystemRam|readNesScore/, '旧的 NES 采样面板和 NES 专用排行榜已删除')
assert.match(tools, /fetchScoreBoardConfigured\(catalogSlug\)/, '没配置分数的游戏不画奖杯')
assert.match(tools, /decodeScore\(regions\?\.\[profile\.region\], profile\)/, '按服务端下发的布局读分')
assert.match(tools, /scoreMemory\.romSha256\(\)/, '打开分数榜时才算 ROM 指纹')
const jsnes = read('src/emulator/adapters/jsnes.ts')
assert.match(jsnes, /scoreMemory:\s*\{\s*platform: 'nes'/, 'jsnes（超级马里奥这类 mapper 0 游戏的默认运行时）也能读分')
assert.match(jsnes, /mem\.slice\(0, 0x800\)/)
const ejs = read('src/emulator/adapters/emulatorjs.ts')
assert.match(ejs, /stateScoreCoreSupported\(/)
assert.match(ejs, /regionsFromState\(/)
const form = read('src/admin/GameForm.tsx')
assert.match(form, /<ScoreRecognitionSection/)
assert.doesNotMatch(form, /NesScoreProfileAssistant/)
const workbench = read('src/admin/ScoreWorkbench.tsx')
assert.match(workbench, /new Worker\(new URL\('\.\.\/emulator\/scoreScanWorker\.ts', import\.meta\.url\)/, '扫描在 Worker 里跑，不卡模拟器')
assert.match(workbench, /\/api\/admin\/scores\//, '保存直接写服务器，不再复制代码进仓库')
const builtin = JSON.parse(read('shared/score-profiles.json'))
const smb = builtin.find((row) => row.gameSlug === 'super-mario-bros')
assert.deepEqual(smb.byteOffsets, [0x7dd, 0x7de, 0x7df, 0x7e0, 0x7e1, 0x7e2], '超级马里奥当前分是 $07DD–$07E2（旧配置错读了最高分 $07D8 起）')
assert.equal(smb.scoreMultiplier, 10)

console.log('[ok] 分数读取：即时存档解析、布局解码、ROM 指纹与接线')
