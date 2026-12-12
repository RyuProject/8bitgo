#!/usr/bin/env node
/** 标记 RAM 样本的候选编码预筛：命中只是线索，不代表分数布局已确认。 */
import assert from 'node:assert/strict'
import { analyzeNesRamTrace } from '../src/emulator/nesRamTraceAnalysis.ts'

function hex(bytes) {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

const scores = ['001234', '001235', '001240']
const samples = scores.map((score) => {
  const ram = new Uint8Array(0x800)
  const digits = score
  ram[0x21] = Number.parseInt(digits.slice(4, 6), 16)
  ram[0x22] = Number.parseInt(digits.slice(2, 4), 16)
  ram[0x23] = Number.parseInt(digits.slice(0, 2), 16)
  return { ramHex: hex(ram) }
})
const labels = scores.map((score, sampleIndex) => ({ score, sampleIndex }))
const report = analyzeNesRamTrace(labels, samples)
assert.equal(report.status, 'scanned')
assert.equal(report.distinctScores, 3)
assert.ok(report.exactCandidateCount > 0)
assert.ok(report.candidates.some((candidate) =>
  candidate.byteOffsets.join(',') === '33,34,35' &&
  candidate.encoding.kind === 'packed-bcd' &&
  candidate.encoding.byteOrder === 'little' &&
  candidate.encoding.nibbleOrder === 'high-first' &&
  candidate.matchMode === 'display-exact' &&
  candidate.decodedScores.join(',') === scores.join(','),
), '要列出能精确还原三份分数的 BCD 字段和原始字节')

const repeated = analyzeNesRamTrace(
  [{ score: '100', sampleIndex: 0 }, { score: '100', sampleIndex: 1 }],
  [{ ramHex: hex(new Uint8Array(0x800)) }, { ramHex: hex(new Uint8Array(0x800)) }],
)
assert.equal(repeated.provisional, true, '重复分数只留下一个锚点，避免虚增监督信息')
assert.equal(repeated.candidates.length, 0, '没有时间趋势时不能给出自动候选')

assert.equal(analyzeNesRamTrace([{ score: '10', sampleIndex: 3 }], samples).status, 'invalid-labels')

const timeline = Array.from({ length: 41 }, (_, frame) => {
  const ram = new Uint8Array(0x800)
  const score = frame < 10 ? 100 : frame < 20 ? 200 : frame < 30 ? 300 : 400
  const digits = String(score).padStart(6, '0')
  for (const [index, digit] of [...digits].entries()) ram[0x300 + index] = Number(digit)
  // 每帧递增的计时器会在锚点命中，但缺少分数常见的长时间稳定区间。
  const timer = 100 + frame
  ram[0x100] = timer & 0xff
  ram[0x101] = timer >>> 8
  // 倒数计数器的起始值也恰好等于已知分数，趋势应将它排除。
  const countdown = 100 - frame
  ram[0x110] = countdown & 0xff
  ram[0x111] = countdown >>> 8
  return { ramHex: hex(ram) }
})
const oneAnchor = analyzeNesRamTrace([{ score: '000100', sampleIndex: 0 }], timeline)
assert.equal(oneAnchor.status, 'scanned')
assert.equal(oneAnchor.provisional, true, '一个分数锚点应进入自动趋势预筛')
assert.equal(oneAnchor.distinctScores, 1)
assert.ok(oneAnchor.candidates.some((candidate) =>
  candidate.byteOffsets.every((offset) => offset >= 0x300 && offset < 0x306) &&
  candidate.trend?.increases === 3 && candidate.trend.decreases === 0 &&
  (candidate.equivalentLayouts ?? 0) > 1,
), '单个分数加长时间 RAM 趋势应找出并合并同序列的分数字段')
assert.ok(!oneAnchor.candidates.some((candidate) => candidate.byteOffsets.join(',') === '256,257'), '逐帧递增的计时器不应冒充分数候选')
assert.ok(!oneAnchor.candidates.some((candidate) => candidate.byteOffsets.join(',') === '272,273'), '递减计数器不应冒充分数候选')
assert.ok(oneAnchor.candidates.every((candidate) => !('seriesHash' in candidate.trend)), '用于去重的内部指纹不能泄露到候选结果')
const splitFrameLayouts = Array.from({ length: 6 }, (_, frame) => {
  const left = [0x10, 0x11, 0xfa, 0x11, 0x11, 0x12][frame]
  const right = [0x10, 0x11, 0x11, 0xfa, 0x11, 0x12][frame]
  return { ramHex: hex([left, right]) }
})
const splitFrameAnalysis = analyzeNesRamTrace([{ score: '10', sampleIndex: 0 }], splitFrameLayouts)
assert.ok(splitFrameAnalysis.candidates.some((candidate) => candidate.byteOffsets[0] === 0) &&
  splitFrameAnalysis.candidates.some((candidate) => candidate.byteOffsets[0] === 1),
'不同帧缺失的两个字段即使剩余数值相同，也必须保留为不同地址候选')
const damagedTimeline = timeline.map((sample, index) => index % 3 === 0 && index > 0 ? { ramHex: '00' } : sample)
assert.equal(analyzeNesRamTrace([{ score: '000100', sampleIndex: 0 }], damagedTimeline).candidates.length, 0,
  '超过 20% 快照无法解码时应拒绝依赖时间趋势的建议')
const zeroTimeline = timeline.map((sample, frame) => {
  const ram = Buffer.from(sample.ramHex, 'hex')
  const score = frame < 10 ? 0 : frame < 20 ? 100 : frame < 30 ? 200 : 300
  for (const [index, digit] of [...String(score).padStart(6, '0')].entries()) ram[0x300 + index] = Number(digit)
  return { ramHex: hex(ram) }
})
const zeroAnchor = analyzeNesRamTrace([{ score: '000000', sampleIndex: 0 }], zeroTimeline)
assert.ok(zeroAnchor.candidates.length > 0, '零锚点可给出不推断倍率的候选提示')
assert.equal(zeroAnchor.candidates.every((candidate) => candidate.multiplierAmbiguous && !candidate.scoreMultiplier), true,
  '零分锚点不能伪装成已校准的倍率')
const crossChecked = analyzeNesRamTrace([
  { score: '000100', sampleIndex: 0 },
  { score: '000200', sampleIndex: 10 },
  { score: '000300', sampleIndex: 20 },
], timeline)
const crossCheckedScore = crossChecked.candidates.find((candidate) => candidate.byteOffsets.join(',') === '768,769,770,771,772,773' &&
  candidate.encoding.kind === 'decimal-digits' && candidate.encoding.byteOrder === 'big')
assert.ok(crossCheckedScore?.trend?.increases === 2, '多分数候选仍按已标记区间的 RAM 趋势排序')
assert.ok(crossChecked.candidates.every((candidate) => !('seriesHash' in (candidate.trend ?? {}))), '内部序列指纹不应泄露到多锚点候选')
assert.ok(!crossChecked.candidates.some((candidate) => candidate.byteOffsets.join(',') === '256,257'),
  '多分数趋势排序也应过滤单调计时器')

const fullCaptureSamples = Array.from({ length: 480 }, (_, frame) => {
  const ram = new Uint8Array(0x800)
  ram.fill(0xfa)
  const rawScore = frame < 120 ? 1234 : frame < 240 ? 2345 : frame < 360 ? 3456 : 5678
  for (const [index, digit] of [...String(rawScore).padStart(6, '0')].entries()) ram[0x7d8 + index] = Number(digit)
  ram[0x180] = frame & 0xff
  ram[0x181] = frame >>> 8
  return { ramHex: hex(ram) }
})
const benchmarkStarted = performance.now()
const fullCapture = analyzeNesRamTrace([
  { score: '12340', sampleIndex: 0 },
  { score: '56780', sampleIndex: 479 },
], fullCaptureSamples)
const benchmarkMs = performance.now() - benchmarkStarted
assert.ok(fullCapture.candidates.some((candidate) => candidate.byteOffsets.join(',') === '2008,2009,2010,2011,2012,2013' &&
  candidate.encoding.kind === 'decimal-digits' && candidate.encoding.byteOrder === 'big' && candidate.scoreMultiplier === 10 && candidate.trend?.increases === 3),
'完整 480 帧样本应正确识别 ×10 分数布局')
console.log(`[ok] RAM trace 自动趋势预筛、安全门槛、计时器反例与 480 帧样本通过（${benchmarkMs.toFixed(1)} ms）`)
