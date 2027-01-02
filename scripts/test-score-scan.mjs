/**
 * 分数地址扫描器回归：用合成内存复现真实游戏里的几种布局与陷阱。
 * 用法：node --experimental-strip-types --import ./scripts/helpers/ts-register.mjs scripts/test-score-scan.mjs
 */
import assert from 'node:assert/strict'
import { ScoreScanner, makeScanLabel, candidateProfileInput } from '../src/emulator/scoreScan.ts'
import { encodeScore, probeScore, scoreWrites } from '../src/emulator/scoreProbe.ts'
import { decodeScore, normalizeScoreProfile } from '../shared/score-profile.js'

let seed = 12345
const rand = () => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff
  return seed / 0x7fffffff
}

/**
 * 仿超级马力欧兄弟：$07D7–$07DC 最高分、$07DD–$07E2 当前分，都是每字节一位、末尾固定 0 不存。
 * 本站实测：RAM 0,1,2,3,4,5 时画面显示 123450（百万位不显示）。最高分在超过时实时跟着当前分走。
 */
function smbRam(state) {
  const ram = new Uint8Array(0x800)
  for (let i = 0x100; i < 0x200; i += 1) ram[i] = Math.floor(rand() * 256) // 栈、临时变量
  ram[0x09] = state.frame & 0xff // 帧计数器
  ram[0x86] = state.x & 0xff // 坐标：慢慢变大
  ram[0x6d] = (state.x >> 8) & 0xff
  const digits = (value) => String(Math.floor(value / 10)).padStart(6, '0').split('').map(Number)
  digits(state.top).forEach((digit, index) => { ram[0x7d7 + index] = digit })
  digits(state.score).forEach((digit, index) => { ram[0x7dd + index] = digit })
  String(state.coins).padStart(2, '0').split('').map(Number).forEach((digit, index) => { ram[0x7ed + index] = digit })
  String(state.timer).padStart(3, '0').split('').map(Number).forEach((digit, index) => { ram[0x7f8 + index] = digit })
  ram[0x75a] = state.lives
  return ram
}

function smbDisplay(score) {
  return String(score).padStart(6, '0')
}

function playSmb(scanner, state, steps, { labelEvery = 0, labels = [] } = {}) {
  for (let i = 0; i < steps; i += 1) {
    state.frame += 15
    state.atMs += 250
    state.x += 3
    if (i % 4 === 0) state.timer = Math.max(0, state.timer - 1)
    if (rand() < 0.18) {
      const points = [100, 100, 200, 1000][Math.floor(rand() * 4)]
      state.score += points
      if (points === 200) state.coins = (state.coins + 1) % 100
    }
    if (state.score > state.top) state.top = state.score
    const label = labelEvery && i % labelEvery === labelEvery - 1 ? makeScanLabel(smbDisplay(state.score)) : null
    if (label) labels.push(label.display)
    assert.equal(scanner.addFrame({ ram: smbRam(state) }, state.atMs, label), true)
  }
}

// ── 0. 实机复现（2026-12-14，jsnes 实玩）：顶问号块 200、踩板栗仔 300。
//      只有一个非零数字的分数，「每字节一位数 ×10」和「压缩 BCD」两种读法都对得上；
//      最高分又实时跟着当前分走。必须报两种歧义，且代表读法选每字节一位数。
{
  const scanner = new ScoreScanner({ platform: 'nes' })
  const state = { frame: 0, atMs: 0, x: 40, timer: 400, score: 0, top: 0, coins: 0, lives: 2 }
  let pendingTop = 0
  const step = (label) => {
    state.frame += 15
    state.atMs += 300
    state.x += 2
    // 实机：最高分比当前分晚一帧才跟上，两条序列不是逐帧相同。
    state.top = Math.max(state.top, pendingTop)
    pendingTop = state.score
    assert.equal(scanner.addFrame({ ram: smbRam(state) }, state.atMs, label ? makeScanLabel(label) : null), true)
  }
  // 开机：jsnes 先把内存填成 0xFF，游戏再清零。不能因此把永远是 0 的字节当成「变化过」。
  assert.equal(scanner.addFrame({ ram: new Uint8Array(0x800).fill(0xff) }, 0, null), true)
  for (let i = 0; i < 20; i += 1) step()
  state.score = 200
  for (let i = 0; i < 10; i += 1) step()
  step('000200')
  for (let i = 0; i < 10; i += 1) step()
  state.score = 300
  for (let i = 0; i < 10; i += 1) step()
  step('000300')
  const result = scanner.analyze()
  assert.ok(result.best)
  assert.deepEqual(result.best.encoding, { kind: 'decimal-digits', byteOrder: 'big' }, '字节一直是 0–9 时选每字节一位数')
  assert.equal(result.best.encodingAmbiguous, true)
  assert.ok(result.issues.includes('ambiguous-encoding'), JSON.stringify(result.issues))
  assert.ok(result.issues.includes('twins'), JSON.stringify(result.issues))
  assert.equal(result.confidence, 'low')
  assert.ok(!result.issues.includes('many-candidates'), `近似孪生不应报成「继续确认」：${result.issues}`)
  const bothFields = result.candidates.filter((candidate) => candidate.byteOffsets.includes(0x7e1) || candidate.byteOffsets.includes(0x7db))
  assert.ok(bothFields.some((candidate) => candidate.byteOffsets.includes(0x7e1)), '当前分字段不能被去重掉')
  assert.ok(result.best.byteOffsets.includes(0x7e1), `最高分晚一帧才跟上：先变的那个是当前分，应排第一（${result.best.byteOffsets}）`)

  // 再确认一个含相邻非零数字的分数：BCD 读法被淘汰，歧义消失（孪生仍在，要等新开一局）。
  state.score = 1250
  for (let i = 0; i < 10; i += 1) step()
  step('001250')
  const after = scanner.analyze()
  assert.equal(after.best.encodingAmbiguous, false)
  assert.ok(!after.issues.includes('ambiguous-encoding'), JSON.stringify(after.issues))
  assert.deepEqual(after.best.encoding, { kind: 'decimal-digits', byteOrder: 'big' })
  assert.equal(after.best.scoreMultiplier, 10)
}

// ── 1. SMB：第一局当前分与最高分完全同步，必须报“孪生”而不是选中最高分 ──
{
  const scanner = new ScoreScanner({ platform: 'nes' })
  const state = { frame: 0, atMs: 0, x: 40, timer: 400, score: 0, top: 0, coins: 0, lives: 2 }
  playSmb(scanner, state, 120, { labelEvery: 40 })
  const result = scanner.analyze()
  assert.equal(result.mode, 'supervised')
  assert.ok(result.best, '有标记时应找到候选')
  assert.ok(result.issues.includes('twins'), `第一局应提示孪生字段：${JSON.stringify(result.issues)}`)
  assert.notEqual(result.confidence, 'high', '孪生未分开前不能给高置信')
  assert.notEqual(result.confidence, 'medium', '孪生未分开前不能给中置信')

  // Game Over 后新开一局：当前分归零，最高分保持 → 孪生自动分开。
  state.score = 0
  state.lives = 2
  playSmb(scanner, state, 80, { labelEvery: 30 })
  const after = scanner.analyze()
  assert.equal(after.confidence, 'high', `新开一局后应确认：${JSON.stringify(after.issues)} ${after.best?.byteOffsets}`)
  assert.deepEqual(after.best.byteOffsets, [0x7de, 0x7df, 0x7e0, 0x7e1, 0x7e2], '应选当前分字段，且按画面 6 位读')
  assert.equal(after.best.region, 'ram')
  assert.deepEqual(after.best.encoding, { kind: 'decimal-digits', byteOrder: 'big' })
  assert.equal(after.best.scoreMultiplier, 10, '末尾固定的 0 应推断为倍率 ×10')
  assert.equal(after.best.twins, 0)
  assert.equal(after.best.displayExact, true)
  assert.equal(after.best.latest.display, smbDisplay(state.score))

  const profile = normalizeScoreProfile(candidateProfileInput(after.best, {
    gameSlug: 'super-mario-bros', platform: 'nes', romSha256: null, version: 'test',
  }))
  assert.ok(profile)
  const decoded = decodeScore(smbRam({ ...state, score: 123450, top: 999990 }), profile)
  assert.deepEqual(decoded, { value: '123450', display: '123450' })
}

// ── 2. 完全不输入：只靠变化规律也应把分数排进前几名，并要求输入一次确认 ──
{
  const scanner = new ScoreScanner({ platform: 'nes' })
  const state = { frame: 0, atMs: 0, x: 40, timer: 400, score: 0, top: 50000, coins: 0, lives: 2 }
  playSmb(scanner, state, 160)
  const result = scanner.analyze()
  assert.equal(result.mode, 'unsupervised')
  assert.ok(result.issues.includes('need-label'))
  const top3 = result.candidates.slice(0, 3)
  assert.ok(top3.some((candidate) => candidate.byteOffsets.includes(0x7e0) && candidate.region === 'ram'),
    `无标记时分数字段应在前三：${top3.map((c) => c.byteOffsets.join('-')).join(' | ')}`)
  for (const candidate of result.candidates) {
    assert.ok(!candidate.byteOffsets.includes(0x7f9), '倒计时不能被当成分数')
    assert.ok(!candidate.byteOffsets.includes(0x09), '帧计数器不能被当成分数')
  }
}

// ── 3. 输入慢了：看到分数到按回车之间分数又涨了，2.5 秒内的帧对上也算 ──
{
  const scanner = new ScoreScanner({ platform: 'nes' })
  const state = { frame: 0, atMs: 0, x: 40, timer: 400, score: 0, top: 90000, coins: 0, lives: 2 }
  playSmb(scanner, state, 40)
  const seen = smbDisplay(state.score)
  state.score += 1000
  state.atMs += 1500
  scanner.addFrame({ ram: smbRam(state) }, state.atMs, makeScanLabel(seen))
  playSmb(scanner, state, 40)
  state.score += 100
  state.atMs += 250
  scanner.addFrame({ ram: smbRam(state) }, state.atMs, makeScanLabel(smbDisplay(state.score)))
  const result = scanner.analyze()
  assert.ok(result.best?.byteOffsets.includes(0x7e0), '延迟输入的标记仍应匹配当前分字段')
}

// ── 4. GBA：288KB 内存里的 32 位小端分数，一次输入就足以唯一确定 ──
{
  const scanner = new ScoreScanner({ platform: 'gba' })
  const iwram = new Uint8Array(0x8000)
  const ewram = new Uint8Array(0x40000)
  for (let i = 0; i < ewram.length; i += 1) ewram[i] = Math.floor(rand() * 256)
  const scoreAt = 0x1234
  let score = 0
  let atMs = 0
  const started = performance.now()
  for (let i = 0; i < 90; i += 1) {
    atMs += 300
    if (rand() < 0.3) score += [50, 100, 300, 500][Math.floor(rand() * 4)]
    new DataView(iwram.buffer).setUint32(scoreAt, score, true)
    new DataView(iwram.buffer).setUint32(0x200, i * 37, true) // 均匀增长的计时器
    for (let k = 0; k < 400; k += 1) ewram[Math.floor(rand() * ewram.length)] = Math.floor(rand() * 256)
    const label = i === 89 ? makeScanLabel(String(score)) : null
    scanner.addFrame({ iwram: iwram.slice(), ewram: ewram.slice() }, atMs, label)
  }
  const result = scanner.analyze()
  const elapsed = performance.now() - started
  assert.equal(result.best?.region, 'iwram')
  assert.deepEqual(result.best?.byteOffsets, [scoreAt, scoreAt + 1, scoreAt + 2, scoreAt + 3], 'GBA 二进制分数应按 4 字节读')
  assert.deepEqual(result.best?.encoding, { kind: 'binary', byteOrder: 'little' })
  assert.ok(['medium', 'high'].includes(result.confidence), `一次输入 + 上涨趋势应可保存：${result.confidence} ${result.issues}`)
  assert.ok(elapsed < 8000, `288KB × 90 帧扫描应在数秒内完成，实际 ${Math.round(elapsed)}ms`)
}

// ── 5. 街机：大端压缩 BCD，整份即时存档作为区域，必须记录区域大小 ──
{
  const scanner = new ScoreScanner({ platform: 'arcade' })
  const size = 275763
  const state = new Uint8Array(size)
  for (let i = 0; i < size; i += 1) state[i] = Math.floor(rand() * 256)
  const at = 0x8a12
  let score = 0
  let atMs = 0
  const bcd = (value) => {
    const digits = String(value).padStart(8, '0')
    return [0, 2, 4, 6].map((i) => (Number(digits[i]) << 4) | Number(digits[i + 1]))
  }
  for (let i = 0; i < 60; i += 1) {
    atMs += 300
    if (rand() < 0.35) score += [100, 200, 500, 1000][Math.floor(rand() * 4)]
    bcd(score).forEach((byte, index) => { state[at + index] = byte })
    for (let k = 0; k < 2000; k += 1) state[Math.floor(rand() * size)] = Math.floor(rand() * 256)
    const label = i === 30 || i === 59 ? makeScanLabel(String(score)) : null
    scanner.addFrame({ state: state.slice() }, atMs, label)
  }
  const result = scanner.analyze()
  assert.equal(result.best?.region, 'state')
  assert.equal(result.best?.regionSize, size)
  assert.equal(result.best?.byteOffsets[0], at, 'BCD 分数从最高字节开始读')
  // 最低字节一直是 00（分数以 100 为单位）：读 4 字节 ×1 和读 3 字节 ×100 永远等价；
  // 选后者更安全 —— 万一那个字节其实是隔壁变量，读数也不会被它搅乱。
  assert.ok([at + 2, at + 3].includes(result.best?.byteOffsets.at(-1)), `${result.best?.byteOffsets}`)
  assert.deepEqual(result.best?.encoding, { kind: 'packed-bcd', byteOrder: 'big', nibbleOrder: 'high-first' })
  const profile = normalizeScoreProfile(candidateProfileInput(result.best, {
    gameSlug: 'cadillacs-and-dinosaurs', platform: 'arcade', romSha256: null, version: 'test',
  }))
  assert.ok(profile, '街机 profile 应带区域大小通过校验')
  const future = state.slice()
  bcd(12345600).forEach((byte, index) => { future[at + index] = byte })
  assert.equal(decodeScore(future, profile)?.value, '12345600', '以后的分数也要读对')
  assert.equal(decodeScore(new Uint8Array(size + 1), profile), null, '即时存档大小变了必须拒绝解码')
}

// ── 5a. NES 单字节分数：只动过一个字节时，16 位大端 / 小端都对得上，必须提醒；过 255 再确认就分清 ──
{
  const scanner = new ScoreScanner({ platform: 'nes' })
  let atMs = 0
  const hold = (score) => {
    const ram = new Uint8Array(0x800)
    ram[0x7e2] = (score / 100) & 0xff
    ram[0x7e3] = (score / 100) >> 8
    for (let i = 0; i < 6; i += 1) scanner.addFrame({ ram: ram.slice() }, atMs += 300 + i * 40, i === 5 ? makeScanLabel(String(score)) : null)
  }
  for (const score of [0, 500, 1700, 12300]) hold(score)
  assert.ok(scanner.analyze().issues.includes('ambiguous-order'))
  assert.equal(scanner.analyze().confidence, 'low')
  hold(40300)
  const wide = scanner.analyze()
  assert.equal(wide.best.orderAmbiguous, false, JSON.stringify(wide.issues))
  assert.deepEqual(wide.best.encoding, { kind: 'binary', byteOrder: 'little' })
  assert.equal(wide.confidence, 'high')
}

// ── 5b. 街机 68000（CPS1《恐龙快打》，2027-01-02 现场）：存档里每两个字节互换 ──
//      线上同款 fbneo 核心跑自写 68000 程序核对过：写入 00 03 36 00，存档里是 03 00 00 36，区域大小 275763。
//      以前只试连续字节：0 / 3600 / 9400 只动一个字节都对得上，过万读成 0300003600，确认 33600 后直接「没有结果」。
{
  const size = 275763
  const at = 0x3b3c8
  const wordSwap = (value) => {
    const digits = String(value).padStart(8, '0')
    const guest = [0, 2, 4, 6].map((i) => parseInt(digits.slice(i, i + 2), 16))
    return [guest[1], guest[0], guest[3], guest[2]]
  }
  assert.deepEqual(wordSwap(33600), [0x03, 0x00, 0x00, 0x36])
  const expected = [at + 1, at, at + 3, at + 2]
  /** 当前分在 at，最高分孪生在 at + 0x10；周围是 0，别处有噪声。 */
  const arcade = ({ encode = wordSwap } = {}) => {
    const scanner = new ScoreScanner({ platform: 'arcade' })
    const state = new Uint8Array(size)
    for (let i = 0; i < 0x30000; i += 1) state[i] = Math.floor(rand() * 256)
    let atMs = 0
    let top = 0
    const frame = (score, label = null) => {
      top = Math.max(top, score)
      state.set(encode(score), at)
      state.set(encode(top), at + 0x10)
      for (let k = 0; k < 300; k += 1) state[Math.floor(rand() * 0x30000)] = Math.floor(rand() * 256)
      atMs += 300 + Math.floor(rand() * 200)
      assert.equal(scanner.addFrame({ state: state.slice() }, atMs, label), true)
    }
    const hold = (score, label) => {
      for (let i = 0; i < 8; i += 1) frame(score)
      if (label) frame(score, label)
    }
    return { scanner, hold }
  }
  const profileOf = (candidate) => normalizeScoreProfile(JSON.parse(JSON.stringify(candidateProfileInput(candidate, {
    gameSlug: 'cadillacs-and-dinosaurs', platform: 'arcade', romSha256: null, version: 'test',
  }))))

  const { scanner, hold } = arcade()
  hold(0, makeScanLabel('0'))
  for (const score of [100, 600, 1100, 2100]) hold(score)
  hold(3600, makeScanLabel('3600'))
  for (const score of [4100, 5300, 7400]) hold(score)
  hold(9400, makeScanLabel('9400'))

  // 只确认过小分数：字节顺序还分不清，绝不能当成可靠。
  const small = scanner.analyze()
  assert.equal(small.best?.orderAmbiguous, true)
  assert.ok(small.issues.includes('ambiguous-order'), JSON.stringify(small.issues))
  assert.equal(small.confidence, 'low')
  assert.deepEqual(small.best.byteOffsets, expected, '分不清时先猜 68000 的字内交换')

  // 过万但还没确认：首选读数就应和画面一致，不能再显示 0300003600。
  for (const score of [10400, 21600, 33600]) hold(score)
  const crossed = scanner.analyze()
  assert.equal(crossed.best.latest.value, '33600')
  assert.ok(crossed.issues.includes('ambiguous-order'), '还没确认过万的分数，仍要提醒')

  hold(33600, makeScanLabel('33600'))
  const confirmed = scanner.analyze()
  assert.deepEqual(confirmed.best?.byteOffsets, expected)
  assert.deepEqual(confirmed.best.encoding, { kind: 'packed-bcd', byteOrder: 'big', nibbleOrder: 'high-first' })
  assert.equal(confirmed.best.labelsMatched, 4)
  assert.equal(confirmed.best.orderAmbiguous, false)
  assert.ok(!confirmed.issues.includes('ambiguous-order'), JSON.stringify(confirmed.issues))
  assert.ok(confirmed.issues.includes('twins'), '最高分孪生仍要提示')
  assert.equal(confirmed.confidence, 'low', '孪生没分开前不算确定')

  // 新开一局：当前分归零、最高分不动，孪生分开。
  hold(0)
  hold(1200, makeScanLabel('1200'))
  const fresh = scanner.analyze()
  assert.equal(fresh.confidence, 'high', JSON.stringify(fresh.issues))
  assert.deepEqual(fresh.best.byteOffsets, expected)

  // 保存 → 服务端校验 → 玩家端解码走的是同一份规则，几次进位都要读对。
  const profile = profileOf(fresh.best)
  assert.ok(profile, '非递增的读取顺序必须通过校验')
  for (const score of [0, 9900, 10000, 33600, 99900, 100000, 1234500]) {
    const state = new Uint8Array(size)
    state.set(wordSwap(score), at)
    assert.equal(decodeScore(state, profile)?.value, String(score))
  }

  // 点候选确认只认数值：以前把补出来的前导 0 当成画面位数，位数不同的正确读法会被排除。
  const clicked = arcade()
  for (const score of [0, 300, 900, 2000]) clicked.hold(score)
  clicked.hold(3600, makeScanLabel('00003600', true))
  for (const score of [9400, 12600]) clicked.hold(score)
  clicked.hold(33600, makeScanLabel('0033600', true))
  const afterClicks = clicked.scanner.analyze()
  assert.deepEqual(afterClicks.best?.byteOffsets, expected)
  assert.equal(afterClicks.best.displayDigits, null)

  // 有一次敲错：列出最接近的候选并指出是哪一次，不给结论；撤销后恢复。
  const typo = arcade()
  typo.hold(0)
  for (const score of [1200, 9400, 12600]) typo.hold(score, makeScanLabel(String(score)))
  typo.hold(33600, makeScanLabel('38600'))
  const conflict = typo.scanner.analyze()
  assert.deepEqual(conflict.conflicts, ['38600'])
  assert.deepEqual(conflict.issues, ['label-conflict'])
  assert.equal(conflict.confidence, 'none', '有确认对不上就不能保存')
  assert.deepEqual(conflict.best?.byteOffsets, expected)
  assert.equal(conflict.best.labelsMatched, 3)
  assert.equal(typo.scanner.setLabelAt(typo.scanner.labels().at(-1).atMs, null), true, '只删敲错的那一次')
  assert.deepEqual(typo.scanner.analyze().conflicts, [])

  // 没有交换的街机（Z80 板，连续大端 BCD）不能被新排列带偏。
  const plain = arcade({ encode: (value) => { const [a, b, c, d] = wordSwap(value); return [b, a, d, c] } })
  for (const score of [0, 500, 1200]) plain.hold(score)
  plain.hold(9400, makeScanLabel('9400'))
  plain.hold(12600)
  plain.hold(33600, makeScanLabel('33600'))
  const straight = plain.scanner.analyze()
  assert.equal(straight.best.orderAmbiguous, false)
  const straightProfile = profileOf(straight.best)
  const later = new Uint8Array(size)
  later.set([0x01, 0x23, 0x45, 0x00], at)
  assert.equal(decodeScore(later, straightProfile)?.value, '1234500')

  // CPS3 等 SH-2 板按 32 位字倒序（FBNeo 源码 cps3run.cpp 的地址 ^3）：每字节一位、跨两个字的分数也要认得。
  const longs = arcade({ encode: (value) => {
    const guest = String(value).padStart(8, '0').split('').map(Number)
    return [3, 2, 1, 0, 7, 6, 5, 4].map((i) => guest[i])
  } })
  for (const score of [0, 500, 2300]) longs.hold(score)
  longs.hold(12500, makeScanLabel('12500'))
  longs.hold(33600, makeScanLabel('33600'))
  assert.deepEqual(longs.scanner.analyze().best?.latest?.value, '33600')
  const longProfile = profileOf(longs.scanner.analyze().best)
  const longState = new Uint8Array(size)
  longState.set([4, 3, 2, 1, 0, 0, 6, 5], at) // 客体顺序 1 2 3 4 5 6 0 0
  assert.equal(decodeScore(longState, longProfile)?.value.endsWith('3456' + '00'), true)
}

// ── 5c. 试写验证：只确认过小分数、没重开过，写一次就能同时分清最高分和字节顺序 ──
{
  const size = 275763
  const at = 0x3b3c8
  const swap = (value) => {
    const digits = String(value).padStart(8, '0')
    const guest = [0, 2, 4, 6].map((i) => parseInt(digits.slice(i, i + 2), 16))
    return [guest[1], guest[0], guest[3], guest[2]]
  }
  const unswap = (bytes) => Number([1, 0, 3, 2].map((i) => bytes[i].toString(16).padStart(2, '0')).join(''))
  /** 仿街机：游戏按自己的规则加分，最高分只在超过时跟上；内存里的字节可以被外面改。 */
  const machine = (encode, decode) => {
    const scanner = new ScoreScanner({ platform: 'arcade' })
    const state = new Uint8Array(size)
    for (let i = 0; i < 0x30000; i += 1) state[i] = Math.floor(rand() * 256)
    let atMs = 0
    const read = (offset) => decode(state.subarray(offset, offset + 4))
    const game = {
      scanner,
      state,
      score: () => read(at),
      frames(count, label = null, write = null) {
        for (let i = 0; i < count; i += 1) {
          for (let k = 0; k < 300; k += 1) state[Math.floor(rand() * 0x30000)] = Math.floor(rand() * 256)
          atMs += 300 + Math.floor(rand() * 200)
          const last = i === count - 1
          assert.equal(scanner.addFrame({ state: state.slice() }, atMs, last ? label : null, last ? write : null), true)
        }
      },
      gain(points) {
        const next = read(at) + points
        state.set(encode(next), at)
        if (next > read(at + 0x10)) state.set(encode(next), at + 0x10)
        game.frames(6)
      },
      /** 与工作台同一套步骤：按候选布局挑数、编码、只写变了的字节。 */
      probe(candidate) {
        const profile = normalizeScoreProfile(candidateProfileInput(candidate, { gameSlug: 'g', platform: 'arcade', romSha256: null, version: 't' }))
        const before = Number(decodeScore(state, profile).value)
        const value = probeScore(before, profile)
        const writes = scoreWrites(value, profile, state)
        assert.ok(writes.length)
        for (const [offset, byte] of writes) state[offset] = byte
        assert.equal(decodeScore(state, profile).value, String(value))
        game.frames(1, null, { region: 'state', byteOffsets: writes.map(([offset]) => offset), value, before })
        return { value, before, offsets: writes.map(([offset]) => offset) }
      },
    }
    return game
  }
  const expected = [at + 1, at, at + 3, at + 2]

  const game = machine(swap, unswap)
  game.frames(5)
  for (const points of [100, 500, 600, 2400]) game.gain(points)
  game.frames(1, makeScanLabel('3600', true))
  const before = game.scanner.analyze()
  assert.equal(before.confidence, 'low')
  assert.ok(before.issues.includes('ambiguous-order') && before.issues.includes('twins'), JSON.stringify(before.issues))

  const wrote = game.probe(before.best)
  const pending = game.scanner.analyze()
  assert.notEqual(pending.confidence, 'high', '写完但还没看过画面，不能算确定')
  assert.equal(pending.best.proven, false)
  game.gain(100)
  const shown = game.score()
  game.frames(1, makeScanLabel(String(shown), true))
  const proven = game.scanner.analyze()
  assert.equal(proven.best.proven, true)
  assert.equal(proven.confidence, 'high', JSON.stringify(proven.issues))
  assert.deepEqual(proven.issues, [])
  assert.deepEqual(proven.best.byteOffsets, expected, '选的是当前分，不是跟着变的最高分')
  assert.ok(wrote.value > 100_000)

  // 候选选成了最高分：写进去画面的当前分不动，排除后剩下的就是当前分。
  const wrong = machine(swap, unswap)
  wrong.frames(5)
  for (const points of [100, 500, 600, 2400]) wrong.gain(points)
  wrong.frames(1, makeScanLabel('3600'))
  const first = wrong.scanner.analyze().best
  const top = { ...first, byteOffsets: first.byteOffsets.map((offset) => offset + 0x10) }
  const onTop = wrong.probe(top)
  wrong.gain(100)
  assert.equal(wrong.score(), 3700)
  wrong.frames(1, makeScanLabel('3700'))
  const excluded = wrong.scanner.analyze()
  assert.ok(excluded.best.byteOffsets.every((offset) => offset < at + 4), '照画面敲当前分，写过的最高分就被淘汰')
  assert.ok(!excluded.issues.includes('twins'))
  assert.equal(excluded.best.proven, false)
  // 点「画面没跟着变」也一样，而且可以反悔。
  wrong.scanner.setLabelAt(wrong.scanner.labels().at(-1).atMs, null)
  wrong.scanner.reject('state', onTop.offsets)
  const rejected = wrong.scanner.analyze()
  assert.equal(rejected.rejected, 1)
  assert.ok(rejected.candidates.every((item) => !item.byteOffsets.some((offset) => onTop.offsets.includes(offset))))
  wrong.scanner.clearRejected()
  assert.equal(wrong.scanner.analyze().rejected, 0)

  // 先猜的字节顺序是错的（Z80 板没有交换）：画面会显示别的数，照敲就改选正确的读法。
  const straight = (value) => { const [a, b, c, d] = swap(value); return [b, a, d, c] }
  const z80 = machine(straight, (bytes) => unswap([bytes[1], bytes[0], bytes[3], bytes[2]]))
  z80.frames(5)
  for (const points of [100, 500, 600, 2400]) z80.gain(points)
  z80.frames(1, makeScanLabel('3600'))
  const guess = z80.scanner.analyze().best
  z80.probe(guess)
  z80.gain(100)
  z80.frames(1, makeScanLabel(String(z80.score())))
  const fixed = z80.scanner.analyze()
  assert.equal(fixed.best?.latest.value, String(z80.score()))
  assert.equal(fixed.best.orderAmbiguous, false, JSON.stringify(fixed.issues))
  // 到这里只见过四位数，读法只留了六位宽；用纠正后的读法再写一次，六位数会把宽度撑到八位。
  z80.probe(fixed.best)
  z80.gain(100)
  z80.frames(1, makeScanLabel(String(z80.score()), true))
  const wide = z80.scanner.analyze()
  assert.equal(wide.best.proven, true)
  assert.equal(wide.confidence, 'high', JSON.stringify(wide.issues))
  const z80Profile = normalizeScoreProfile(candidateProfileInput(wide.best, { gameSlug: 'g', platform: 'arcade', romSha256: null, version: 't' }))
  const later = new Uint8Array(size)
  later.set([0x01, 0x23, 0x45, 0x00], at)
  assert.equal(decodeScore(later, z80Profile)?.value, '1234500')

  // 读数刚分叉时列出来二选一；选中哪个，就按那一帧淘汰其余读法。
  const fork = machine(swap, unswap)
  fork.frames(5)
  for (const points of [100, 500, 3000]) fork.gain(points)
  fork.frames(1, makeScanLabel('3600'))
  assert.deepEqual(fork.scanner.analyze().choices, [], '还没分叉时不问')
  for (const points of [5800, 24200]) fork.gain(points)
  const forked = fork.scanner.analyze()
  assert.equal(forked.choices[0], '33600')
  assert.ok(forked.choices.length >= 2 && forked.choices.length <= 4, JSON.stringify(forked.choices))
  assert.equal(fork.scanner.setLabelAt(forked.choicesAtMs, makeScanLabel(forked.choices[0], true)), true)
  const chosen = fork.scanner.analyze()
  assert.deepEqual(chosen.best.byteOffsets, expected)
  assert.equal(chosen.best.orderAmbiguous, false)
  assert.deepEqual(chosen.choices, [])
}

// ── 5d. 试写的编码：每种存法都能写回去读出同一个数；装不下就不写 ──
{
  const make = (platform, region, byteOffsets, encoding, extra = {}) => normalizeScoreProfile({ gameSlug: 'g', version: 't', platform, region, byteOffsets, encoding, ...extra })
  const profiles = [
    make('nes', 'ram', [1, 2, 3, 4, 5, 6], { kind: 'decimal-digits', byteOrder: 'big' }, { scoreMultiplier: 10 }),
    make('nes', 'ram', [1, 2, 3, 4, 5], { kind: 'decimal-digits', byteOrder: 'little' }, { scoreMultiplier: 100 }),
    make('nes', 'ram', [1, 2], { kind: 'binary', byteOrder: 'little' }, { scoreMultiplier: 100 }),
    make('nes', 'ram', [1, 2], { kind: 'binary', byteOrder: 'big' }),
    make('snes', 'wram', [1, 2, 3], { kind: 'packed-bcd', byteOrder: 'little', nibbleOrder: 'high-first' }),
    make('snes', 'wram', [1, 2, 3], { kind: 'packed-bcd', byteOrder: 'big', nibbleOrder: 'low-first' }),
    make('snes', 'wram', [1, 2, 3, 4, 5, 6], { kind: 'ascii-decimal' }),
    make('gba', 'iwram', [1, 2, 3, 4], { kind: 'binary', byteOrder: 'little' }),
    make('arcade', 'state', [2, 1, 4, 3], { kind: 'packed-bcd', byteOrder: 'big', nibbleOrder: 'high-first' }, { regionSize: 64 }),
  ]
  for (const profile of profiles) {
    assert.ok(profile)
    for (const current of [0, 3600, 12300]) {
      const value = probeScore(current, profile)
      assert.ok(value > current, `${JSON.stringify(profile.encoding)} ${current}`)
      const bytes = new Uint8Array(profile.regionSize ?? { ram: 0x800, wram: 0x20000, iwram: 0x8000 }[profile.region])
      for (const [offset, byte] of scoreWrites(value, profile, bytes)) bytes[offset] = byte
      assert.equal(decodeScore(bytes, profile)?.value, String(value))
    }
  }
  assert.equal(encodeScore(70000, profiles[3]), null, '16 位装不下就不写，不能截断')
  assert.equal(encodeScore(125, profiles[0]), null, '除不尽倍率')
}

// ── 6. 内存预算：超出后自动抽稀旧帧，但标记帧不能丢 ──
{
  const scanner = new ScoreScanner({ platform: 'nes', maxBytes: 256 * 1024 })
  const state = { frame: 0, atMs: 0, x: 40, timer: 400, score: 0, top: 0, coins: 0, lives: 2 }
  const labels = []
  playSmb(scanner, state, 600, { labelEvery: 150, labels })
  assert.ok(scanner.frameCount * 0x800 <= 256 * 1024 + 0x800 * 24, `帧数应被抽稀：${scanner.frameCount}`)
  assert.equal(scanner.labelCount, labels.length, '抽稀不能丢掉标记帧')
}

// ── 7. 换 ROM（区域大小变化）必须拒绝混帧 ──
{
  const scanner = new ScoreScanner({ platform: 'arcade' })
  assert.equal(scanner.addFrame({ state: new Uint8Array(100) }, 0), true)
  assert.equal(scanner.addFrame({ state: new Uint8Array(101) }, 250), false)
}

console.log('score scan: all passed')
