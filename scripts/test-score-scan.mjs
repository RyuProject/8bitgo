/**
 * 分数地址扫描器回归：用合成内存复现真实游戏里的几种布局与陷阱。
 * 用法：node --experimental-strip-types --import ./scripts/helpers/ts-register.mjs scripts/test-score-scan.mjs
 */
import assert from 'node:assert/strict'
import { ScoreScanner, makeScanLabel, candidateProfileInput } from '../src/emulator/scoreScan.ts'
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
