#!/usr/bin/env node
/** NES 分数配置：手动 RAM 选择、可选 ROM 指纹和字节解码。 */
import assert from 'node:assert/strict'
import { createHash, webcrypto } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import {
  analyzeNesRamTraceFile,
  buildNesScoreProfileSnippet,
  markNesRamTraceLastSample,
  nesScoreTraceUnavailableReason,
  parseNesRamTraceFile,
} from '../src/admin/nesScoreTraceEntry.ts'
import { createNesScoreReader, decodeNesScore, findNesScoreProfile, hashNesRomInFs } from '../src/emulator/nesScore.ts'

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
const manualProfile = profile({ kind: 'binary', byteOrder: 'little' }, { romSha256: null, version: '手动 RAM' })
assert.equal(findNesScoreProfile([manualProfile], 'sample-game', null)?.version, '手动 RAM', '手动 RAM 不要求 ROM 指纹')
assert.equal(findNesScoreProfile([manualProfile], 'sample-game', 'b'.repeat(64))?.version, '手动 RAM', '手动 RAM 按游戏 slug 直接生效')

const deployedProfiles = JSON.parse(readFileSync(new URL('../shared/nes-score-profiles.json', import.meta.url), 'utf8'))
const smbProfile = findNesScoreProfile(deployedProfiles, 'super-mario-bros', null)
assert.deepEqual(smbProfile?.byteOffsets, [0x7d8, 0x7d9, 0x7da, 0x7db, 0x7dc, 0x7dd])
assert.deepEqual(smbProfile?.encoding, { kind: 'decimal-digits', byteOrder: 'big' })
assert.equal(smbProfile?.romSha256, null, '用户给出的 SMB RAM 配置不要求 ROM 指纹')
assert.equal(findNesScoreProfile(deployedProfiles, 'super-mario-bros', '0285563ade3d4cab03231497eb05bb966e9f85ac857e1266fcdde51bb2b020d9')?.version, smbProfile?.version)
assert.equal(findNesScoreProfile(deployedProfiles, 'super-mario-bros', 'e6604042003d8c60ee74d776dec475c8b823898edbd95e42db476bebeda04857')?.version, smbProfile?.version,
  '手动选择的 SMB 分数 RAM 不要求版本指纹')
assert.equal(findNesScoreProfile(deployedProfiles, 'super-mario-bros', 'e0d5f4a13fbcf73c71a9d027121a3c3d93016929a10f6b499ffe4f553f44e7dc')?.version, smbProfile?.version,
  '手动选择的 SMB 分数 RAM 不要求版本指纹')

const ram = new Uint8Array(0x800)
ram[0x10] = 0x34
ram[0x11] = 0x12
assert.equal(decodeNesScore(ram, profile({ kind: 'binary', byteOrder: 'little' })), '4660')
assert.equal(decodeNesScore(ram, profile({ kind: 'binary', byteOrder: 'big' })), '13330')
assert.equal(decodeNesScore(ram, profile({ kind: 'packed-bcd', byteOrder: 'little', nibbleOrder: 'high-first' })), '1234')
assert.equal(decodeNesScore(ram, profile({ kind: 'packed-bcd', byteOrder: 'little', nibbleOrder: 'low-first' })), '2143')
assert.equal(decodeNesScore(ram, profile({ kind: 'decimal-digits', byteOrder: 'big' })), null, '十进制数字字节只接受 0–9')
assert.equal(decodeNesScore(ram, profile({ kind: 'ascii-decimal' })), null, 'ASCII 编码只接受数字字符')

const smbSampleScores = ['000000', '000100', '000300', '000500', '001500', '001700', '001800', '002000', '002200']
for (const score of smbSampleScores) {
  const smbRam = new Uint8Array(0x800)
  smbRam.set([...score].map(Number), 0x7d8)
  assert.equal(decodeNesScore(smbRam, smbProfile), score, `所选 SMB RAM 应直接还原分数 ${score}`)
}
let manualHashCalls = 0
const smbReaderRam = new Uint8Array(0x800)
smbReaderRam.set([0, 0, 2, 2, 0, 0], 0x7d8)
const smbReader = createNesScoreReader({
  gameSlug: 'super-mario-bros',
  profiles: deployedProfiles,
  readRomSha256: async () => { manualHashCalls += 1; return null },
  readSystemRam: () => smbReaderRam,
})
assert.equal(await smbReader.prepare(), smbProfile, '手动选择的 RAM 配置应直接激活')
assert.equal(smbReader.read(), '002200')
assert.equal(manualHashCalls, 0, '手动 RAM 配置不用读取 ROM 指纹')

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
assert.equal(await hashNesRomInFs({ readFile: () => rom }, 'sample.nes'), expected, '未传入 iframe 加密对象时使用宿主页 WebCrypto')
let hashFailure = null
assert.equal(await hashNesRomInFs({ readFile: () => { throw new Error('not found') } }, 'missing.nes', webcrypto.subtle, (reason) => { hashFailure = reason }), null)
assert.equal(hashFailure, 'rom_unreadable', '失败诊断只保留阶段原因，不需要 ROM 内容')
assert.equal(await hashNesRomInFs({ readFile: () => rom }, 'sample.nes', { digest: async () => { throw new Error('subtle failed') } }, (reason) => { hashFailure = reason }), null)
assert.equal(hashFailure, 'hash_failed', 'WebCrypto 异常应保留可区分的阶段原因')
assert.equal(await hashNesRomInFs({ readFile: () => { throw new Error('not found') } }, 'missing.nes', webcrypto.subtle), null)
assert.equal(await hashNesRomInFs({ readFile: () => rom }, '../escape.nes', webcrypto.subtle), null, '路径异常不能读取 MEMFS 外的内容')

const reader = await import('../src/emulator/nesRamTraceAnalysis.ts')
const traceSamples = [
  new Uint8Array([0x01, 0x00]),
  new Uint8Array([0x02, 0x00]),
  new Uint8Array([0x03, 0x00]),
].map((bytes) => ({ ramHex: [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('') }))
const oneTraceLabel = reader.analyzeNesRamTrace(
  [{ score: '1', sampleIndex: 0 }], traceSamples,
)
assert.equal(oneTraceLabel.status, 'scanned', '一个分数锚点可进入自动趋势预筛')
assert.equal(oneTraceLabel.provisional, true)
assert.equal(oneTraceLabel.candidates.length, 0, '短而单调的序列不能假装成高置信分数字段')
assert.equal(reader.analyzeNesRamTrace(
  [{ score: '1', sampleIndex: 0 }, { score: '2', sampleIndex: 1 }], traceSamples,
).status, 'scanned', '两个不同分数即可开始筛选候选')
assert.equal(reader.analyzeNesRamTrace(
  [{ score: '1', sampleIndex: 0 }, { score: '1', sampleIndex: 1 }, { score: '1', sampleIndex: 2 }], traceSamples,
).provisional, true, '重复分数不算额外校验，只取一个锚点')
assert.equal(reader.analyzeNesRamTrace(
  [{ score: '1', sampleIndex: 0 }, { score: '2', sampleIndex: 1 }, { score: '3', sampleIndex: 2 }], traceSamples,
).status, 'scanned')

const labelledScores = ['314159', '271828', '161803']
const labelledSamples = labelledScores.map((score, sampleIndex) => {
  const bytes = new Uint8Array(0x800)
  for (const [index, digit] of [...score].entries()) bytes[0x100 + index] = Number(digit)
  return { atMs: sampleIndex * 1000, ramHex: Buffer.from(bytes).toString('hex') }
})
const labelsFor = (scores) => scores.map((score, sampleIndex) => ({ score, sampleIndex }))
const twoScoreScan = reader.analyzeNesRamTrace(labelsFor(labelledScores.slice(0, 2)), labelledSamples.slice(0, 2))
const threeScoreScan = reader.analyzeNesRamTrace(labelsFor(labelledScores), labelledSamples)
const realScoreRam = threeScoreScan.candidates.find((candidate) => (
  candidate.byteOffsets.join(',') === '256,257,258,259,260,261' &&
  candidate.encoding.kind === 'decimal-digits' && candidate.encoding.byteOrder === 'big'
))
assert.ok(realScoreRam, '多次已知分数应保留真正存分数的 RAM 区域')
assert.ok(threeScoreScan.exactCandidateCount <= twoScoreScan.exactCandidateCount,
  '新增不同分数后，完整匹配的候选数只能减少或持平')
const selectedCandidateKey = reader.nesRamTraceCandidateKey(realScoreRam)
const importedTrace = parseNesRamTraceFile(JSON.stringify({
  schema: '8bitgo.nes-ram-trace.v1',
  gameName: 'Sample NES',
  catalogSlug: 'sample-game',
  runtime: 'emulatorjs',
  platform: 'nes',
  core: 'fceumm',
  romSha256: hash,
  createdAt: new Date(0).toISOString(),
  ramBytes: 0x800,
  labels: labelsFor(labelledScores).map((label) => ({ ...label, atMs: labelledSamples[label.sampleIndex].atMs })),
  samples: labelledSamples,
  selectedCandidateKey,
}))
assert.equal(importedTrace.selectedCandidateKey, selectedCandidateKey,
  '样本 JSON 往返后应保留采样页选中的候选')

const scaledScores = ['123450', '678900']
const scaledSamples = scaledScores.map((score, sampleIndex) => {
  const bytes = new Uint8Array(0x800)
  for (const [index, digit] of [...score.slice(0, -1)].entries()) bytes[0x300 + index] = Number(digit)
  return { ramHex: Buffer.from(bytes).toString('hex') }
})
const scaledScan = reader.analyzeNesRamTrace(labelsFor(scaledScores), scaledSamples)
const scaledScoreRam = scaledScan.candidates.find((candidate) => (
  candidate.byteOffsets.join(',') === '768,769,770,771,772' &&
  candidate.encoding.kind === 'decimal-digits' && candidate.encoding.byteOrder === 'big' &&
  candidate.scoreMultiplier === 10
))
assert.ok(scaledScoreRam, '可自动识别 RAM 不存固定末尾零的 ×10 分数')
assert.match(buildNesScoreProfileSnippet({
  gameSlug: 'sample-game', romSha256: hash, version: 'test', candidate: scaledScoreRam,
}), /"scoreMultiplier": 10/, '生成的分数配置应保留自动推断的倍率')
const manualSnippet = JSON.parse(buildNesScoreProfileSnippet({
  gameSlug: 'sample-game', romSha256: null, version: '手动选择 RAM', candidate: realScoreRam,
}))
assert.equal(manualSnippet.romSha256, null, '手动选择 RAM 后生成的配置不需要 ROM 指纹')
assert.deepEqual(manualSnippet.byteOffsets, realScoreRam.byteOffsets, '生成配置使用管理员选中的地址')

const longSamples = []
const longLabels = []
for (let index = 0; index < 70; index += 1) {
  const score = index < 5 ? String((index + 1) * 10) : '50'
  const bytes = new Uint8Array(0x40)
  bytes[0x10] = Number(score)
  bytes[0x20] = index
  longSamples.push({ ramHex: [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('') })
  longLabels.push({ score, sampleIndex: index })
}
const selectedLongLabels = reader.selectNesRamTraceLabels(longLabels)
assert.equal(selectedLongLabels.length, 64, '长时间采样的分析快照数量应有上限')
assert.equal(new Set(selectedLongLabels.map(({ score }) => score)).size, 5, '晚期重复分数不能挤掉早期不同分数')
const longAnalysis = reader.analyzeNesRamTrace(longLabels, longSamples)
assert.equal(longAnalysis.status, 'scanned', '超过 64 条后仍应能分析整段记录里的代表性样本')
assert(longAnalysis.candidates.some((candidate) => candidate.byteOffsets.length === 1 && candidate.byteOffsets[0] === 0x10 &&
  candidate.encoding.kind === 'binary' && candidate.encoding.byteOrder === 'little' && candidate.matchedLabels === 64),
'全程覆盖的分数 RAM 地址应在代表性抽样后保持完整命中')

const multiplierSamples = []
const multiplierLabels = []
for (let index = 1; index <= 5; index += 1) {
  const bytes = new Uint8Array(0x40)
  bytes[0x10] = index * 10
  multiplierSamples.push({ ramHex: [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('') })
  multiplierLabels.push({ score: String(index * 100), sampleIndex: index - 1 })
}
const multiplierAnalysis = reader.analyzeNesRamTrace(multiplierLabels, multiplierSamples)
const multiplierCandidate = multiplierAnalysis.candidates.find((candidate) => candidate.byteOffsets.length === 1 &&
  candidate.byteOffsets[0] === 0x10 && candidate.encoding.kind === 'binary' && candidate.encoding.byteOrder === 'little' && candidate.scoreMultiplier === 10)
assert.deepEqual(multiplierCandidate?.decodedScores, ['100', '200', '300', '400', '500'], '固定末尾零应支持 ×10 还原画面分数')
const multiplierProfile = JSON.parse(buildNesScoreProfileSnippet({
  gameSlug: 'sample-game', romSha256: hash, version: 'scaled score', candidate: multiplierCandidate,
}))
assert.equal(multiplierProfile.scoreMultiplier, 10, '选中的倍率必须写进配置片段')

const popeyeRam = (bytes) => {
  const snapshot = new Uint8Array(0x800)
  snapshot.set(bytes, 0x340)
  return snapshot
}
const toTraceSample = (atMs, bytes) => ({
  atMs,
  ramHex: [...popeyeRam(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join(''),
})
const popeyeTrace = parseNesRamTraceFile(JSON.stringify({
  schema: '8bitgo.nes-ram-trace.v1',
  gameName: 'Popeye',
  catalogSlug: 'popeye-nes-2',
  runtime: 'emulatorjs',
  platform: 'nes',
  core: 'fceumm',
  romSha256: hash,
  createdAt: new Date(0).toISOString(),
  ramBytes: 0x800,
  labels: [
    { atMs: 0, score: '000000', sampleIndex: 0 },
    { atMs: 1000, score: '000300', sampleIndex: 1 },
  ],
  samples: [
    toTraceSample(0, [0, 0, 0, 0, 0, 0]),
    toTraceSample(1000, [0, 0, 0, 3, 0, 0]),
    toTraceSample(2000, [0, 0, 1, 6, 0, 0]),
  ],
}))
const popeyeMarked = markNesRamTraceLastSample(popeyeTrace, '001600')
const popeyeAnalysis = analyzeNesRamTraceFile(popeyeMarked)
assert.equal(popeyeAnalysis.status, 'scanned', '补记暂停分数后应立即重扫候选')
const popeyeCandidate = popeyeAnalysis.candidates.find((candidate) =>
  candidate.byteOffsets.join(',') === [0x340, 0x341, 0x342, 0x343, 0x344, 0x345].join(',') &&
  candidate.encoding.kind === 'decimal-digits' && candidate.encoding.byteOrder === 'big',
)
assert.deepEqual(popeyeCandidate?.decodedScores, ['000000', '000300', '001600'])
const popeyeProfile = JSON.parse(buildNesScoreProfileSnippet({
  gameSlug: 'popeye-nes-2',
  romSha256: hash,
  version: 'test ROM',
  candidate: popeyeCandidate,
}))
assert.deepEqual(popeyeProfile.byteOffsets, [0x340, 0x341, 0x342, 0x343, 0x344, 0x345])
assert.deepEqual(popeyeProfile.encoding, { kind: 'decimal-digits', byteOrder: 'big' })

const adminEditor = readFileSync(new URL('../src/admin/GameForm.tsx', import.meta.url), 'utf8')
const scoreAssistant = readFileSync(new URL('../src/admin/NesScoreProfileAssistant.tsx', import.meta.url), 'utf8')
const detailPage = readFileSync(new URL('../src/pages/GameDetailPage.tsx', import.meta.url), 'utf8')
const entryRules = readFileSync(new URL('../src/admin/nesScoreTraceEntry.ts', import.meta.url), 'utf8')
const emulatorAdapter = readFileSync(new URL('../src/emulator/adapters/emulatorjs.ts', import.meta.url), 'utf8')
const emulatorTools = readFileSync(new URL('../src/emulator/EmulatorTools.tsx', import.meta.url), 'utf8')
const emulatorPlayer = readFileSync(new URL('../src/emulator/EmulatorPlayer.tsx', import.meta.url), 'utf8')
const standalonePage = readFileSync(new URL('../src/admin/AdminNesScore.tsx', import.meta.url), 'utf8')
const appRoutes = readFileSync(new URL('../src/AppRoutes.tsx', import.meta.url), 'utf8')
const adminLayout = readFileSync(new URL('../src/admin/AdminLayout.tsx', import.meta.url), 'utf8')
const playLocalPage = readFileSync(new URL('../src/pages/PlayLocalPage.tsx', import.meta.url), 'utf8')
assert.match(adminEditor, /NesScoreProfileAssistant/, 'NES 编辑器应挂载分数识别助手')
assert.match(adminEditor, /\['game-nes-score', 'NES 分数识别'\]/, 'NES 分数助手应有独立导航入口')
assert.match(scoreAssistant, /NES 分数识别助手/, '识别助手应提供清楚的入口标题')
assert.match(scoreAssistant, /id="game-nes-score"/, '识别助手应有独立分区锚点')
assert.match(scoreAssistant, /role="dialog"[\s\S]*aria-modal="true"/, '编辑页助手应以模态对话框呈现')
assert.match(scoreAssistant, /aria-labelledby="nes-score-assistant-title"/, '分数助手弹窗应有可访问名称')
assert.match(scoreAssistant, /lockBodyScroll\(\)/, '弹窗打开时应锁定背景滚动')
assert.match(scoreAssistant, /event\.key === 'Escape'/, '弹窗应支持 Escape 关闭')
assert.match(scoreAssistant, /document\.activeElement === last/, '键盘焦点应被限制在弹窗内')
assert.match(scoreAssistant, /previousFocus\?\.isConnected[\s\S]*previousFocus\.focus\(\)/, '关闭弹窗后应还原触发按钮焦点')
assert.match(scoreAssistant, /onMouseDown=\{\(event\) => \{ if \(event\.target === event\.currentTarget\)/, '点击遮罩可关闭弹窗，点击内容不应误关')
assert.match(scoreAssistant, /加入 shared\/nes-score-profiles\.json 并部署后/, '弹窗应说明复制配置不等于提交上线')
assert.match(scoreAssistant, /NesScoreWorkbenchModal/, '识别助手应在编辑弹窗中打开采样工作台')
assert.match(scoreAssistant, /const loadNesScoreWorkbench = \(\) => import\('\.\/AdminNesScore'\)/, '采样模拟器应在工作台打开时再加载')
assert.match(scoreAssistant, /lazy\(\(\) => importWithRetry\(loadNesScoreWorkbench, nesScoreWorkbenchChunk/, '采样模拟器懒加载应使用失败重试')
assert.match(scoreAssistant, /romChoices\.length/, '无已绑定 ROM 时应禁用工作台入口')
assert.match(scoreAssistant, /const openWorkbench = \(\) => \{\s*workbenchOpenRef\.current = true\s*setWorkbenchOpen\(true\)\s*\}/, '从助手打开采样工作台时应保留当前识别进度')
assert.match(scoreAssistant, /returnFocusRef=\{dialogOpen \? sampleWorkbenchTriggerRef : workbenchTriggerRef\}/, '关闭采样工作台后应回到识别助手内的采样入口')
assert.match(scoreAssistant, /if \(workbenchOpenRef\.current\) return/, '采样工作台打开时应由上层工作台独占键盘焦点')
assert.match(scoreAssistant, /aria-label="分数识别进度"/, '识别助手应明确显示当前进度')
assert.match(scoreAssistant, /activeStep === 1[\s\S]*activeStep === 2[\s\S]*activeStep === 3[\s\S]*activeStep === 4/, '助手应按采样、标记、候选核对、生成配置顺序给出下一步')
assert.match(scoreAssistant, /const activeStep = currentStep/, '识别弹窗应按管理员当前选择展示单个步骤')
assert.match(scoreAssistant, /activeStep === 2 && \([\s\S]*activeStep === 3 && \([\s\S]*activeStep === 4 && \(/, '识别弹窗应逐步显示导入、候选核对和配置面板')
assert.match(scoreAssistant, /disabled={!canAdvance}/, '只有完成当前步骤的必要输入后才能前进')
assert.match(scoreAssistant, /disabled=\{number > activeStep\}/, '进度导航不能跳过当前步骤')
assert.match(scoreAssistant, /const selectedCandidate = completeCandidates\.find\([\s\S]*selectedKey/, '配置必须使用管理员明确选择的 RAM 候选')
assert.doesNotMatch(scoreAssistant, /selectedCandidate = completeCandidates\.find\([^\n]*\?\? completeCandidates\[0\]/, '不得默认把排序第一的候选当作已核对')
assert.match(scoreAssistant, /const selected = selectedKey === key/, '候选单选项应与已选 RAM 地址保持一致')
const generationGate = scoreAssistant.slice(
  scoreAssistant.indexOf('const readyToGenerate'),
  scoreAssistant.indexOf('const profileSnippet'),
)
assert.match(generationGate, /selectedCandidate/, '选中 RAM 候选后即可生成配置')
assert.doesNotMatch(generationGate, /romSha256|verifiedByDistinctScores|samplingReason|slugMatches|manualConfirmationMissing/,
  '生成配置不能再被 ROM 指纹、样本数或额外确认阻挡')
assert.doesNotMatch(scoreAssistant, /ROM 与游戏归属已核验|缺少 ROM 指纹，无法安全生成/,
  '界面不再把 ROM 指纹当成生成配置的前置要求')
const assistantSteps = [
  '1. 采样游戏 RAM',
  '2. 导入样本并补记分数',
  '3. 查看自动分析结果',
  '4. 生成配置代码',
].map((step) => scoreAssistant.indexOf(step))
assert(assistantSteps.every((position) => position >= 0), '识别流程应包含采样、导入、分析、生成四步')
assert.deepEqual(assistantSteps, [...assistantSteps].sort((a, b) => a - b), '分数助手弹窗应按实际操作顺序组织步骤')
assert.match(scoreAssistant, /临时建议，不能据此生成正式配置/, '助手必须把单锚点候选明确标为临时建议')
assert.doesNotMatch(adminEditor, /nesRamTrace=1/, '编辑器应在当前弹窗中采样，不应另开游戏详情页')
assert.match(adminEditor, /gameName=\{form\.titleZh\?\.trim\(\)/, '采样工作台应使用编辑中的游戏名称')
assert.match(adminEditor, /romChoices=\{nesScoreRomChoices\}/, '采样工作台应使用编辑中的已绑定 ROM 版本')
assert.match(adminEditor, /romUrlForKey\(key\)/, 'ROM 绑定 key 应转换成模拟器可加载的 URL')
assert.match(standalonePage, /romUrl=\{romUrl\}[\s\S]{0,80}autoStart=\{Boolean\(romUrl\)\}/, '编辑弹窗工作台应自动加载已绑定 ROM')
assert.match(adminEditor, /nesScoreTraceUnavailableReason/, '编辑器必须使用采样入口安全门禁')
assert.match(entryRules, /ROM 有未保存的改动/, '未保存 ROM 时应阻止采样正式页面的旧 ROM')
assert.match(entryRules, /selectedCandidateKey/, '采样文件结构应保存所选 RAM 候选')
assert.match(scoreAssistant, /setSelectedKey\(parsed\.selectedCandidateKey \?\? ''\)/, '编辑助手应还原采样页选中的候选')
assert.match(emulatorTools, /refreshNesRamTraceAnalysis\(capture\)/, '每记录一次分数都应即时重新筛选 RAM 候选')
assert.match(emulatorTools, /current\.samples\.length % NES_RAM_TRACE_ANALYSIS_INTERVAL === 0/, '单分数锚点应随着自动采样定期重排候选')
assert.match(emulatorTools, /if \(capture\.labels\.length\) refreshNesRamTraceAnalysis\(capture\)/, '停止采样时应以完整的最终时间序列刷新候选')
assert.match(emulatorTools, /nesRamTraceCandidateHeading/, '采样面板应显示实时 RAM 候选列表')
assert.match(emulatorTools, /selectedCandidateKey/, '下载样本应携带用户选中的 RAM 候选')
assert.match(emulatorPlayer, /nesRamTraceSplitLayout|nes-ram-trace-player/, '采样工具应预留模拟器与 RAM 工作区')
assert.match(detailPage, /runtimeOverride: nesRamTraceMode \? 'emulatorjs'/, '采样模式应临时固定 EmulatorJS')
assert.match(detailPage, /core=\{nesRamTraceMode \? 'fceumm'/, '采样模式应固定可读 NES RAM 的 FCEUmm')
const nesReaderAdapter = emulatorAdapter.slice(
  emulatorAdapter.indexOf('const nesScoreReaders'),
  emulatorAdapter.indexOf('return {', emulatorAdapter.indexOf('const nesScoreReaders')),
)
assert.match(nesReaderAdapter, /const nesScoreReaderFor = \(emu: EjsEmulator\)/, 'NES 指纹必须从 EmulatorJS 实例读取 ROM 文件名')
assert.match(nesReaderAdapter, /hashNesRomInFs\([\s\S]{0,220}romFileName,\s*undefined,/, 'ROM 哈希应使用引擎实例的文件名和宿主页 WebCrypto')
assert.doesNotMatch(nesReaderAdapter, /manager\.fileName/, 'gameManager 只持有 FS，不应从它读取 ROM 文件名')
assert.match(nesReaderAdapter, /rom_file_name_missing/, '缺少 ROM 文件名时应产出明确的诊断原因')
const mameRomSelection = emulatorAdapter.slice(
  emulatorAdapter.indexOf('const relocateMameRom'),
  emulatorAdapter.indexOf('const relocateMameBios', emulatorAdapter.indexOf('const relocateMameRom')),
)
assert.match(mameRomSelection, /const name = emu\.fileName/, 'MAME ROM 重定位应读取实际传给 callMain 的文件名')
assert.match(mameRomSelection, /emu\.fileName = `roms\/\$\{name\}`/, 'MAME ROM 重定位必须更新 EmulatorJS 实例的路径')
const ndsRomSelection = emulatorAdapter.slice(
  emulatorAdapter.indexOf('const selectNdsArchiveRom'),
  emulatorAdapter.indexOf('const selectPsxChd', emulatorAdapter.indexOf('const selectNdsArchiveRom')),
)
assert.match(ndsRomSelection, /emu\.fileName = ndsArchiveEntry/, 'NDS ZIP 选择应修改 EmulatorJS 实例的启动路径')
assert.doesNotMatch(ndsRomSelection, /gameManager\.fileName/, 'NDS 文件名不属于 gameManager')
assert.match(emulatorAdapter, /readNesRomSha256\(retry\?: boolean\)[\s\S]{0,180}readRomSha256\(retry\)/, '适配器必须把显式重试传给失败可恢复的哈希读取器')
assert.doesNotMatch(emulatorAdapter, /manager\.fileName, frameWindow\?\.crypto\?\.subtle/, '不能把 iframe 的 SubtleCrypto 传给宿主页 ArrayBuffer')
assert.match(emulatorTools, /readNesRomSha256\?\.\(true\)/, '采样按钮应明确重试此前失败的 ROM 指纹')
assert.match(standalonePage, /读取当前 RAM 并记录/, '独立工作台应由用户主动记录 RAM 快照')
assert.match(standalonePage, /MAX_SCORE_SAMPLES = 512/, '独立工作台应支持长时间手动采样')
assert.doesNotMatch(standalonePage, /120_000|120000|2 分钟|2分钟/, '独立工作台不能有两分钟自动停止限制')
assert.match(standalonePage, /selectNesRamTraceLabels/, '独立工作台应覆盖不同分数并分布抽取历史样本')
assert.match(appRoutes, /path="nes-score"[\s\S]*AdminNesScore/, 'NES 分数识别页应注册为后台独立路由')
assert.match(appRoutes, /const AdminNesScore = lazyNamed\(\(\) => import\('\@\/pages\/PlayLocalPage'\), 'AdminNesScore'\)/, '独立工具页应复用本地游玩懒加载入口，避免增加各模拟器的 ROM 共享请求')
assert.match(playLocalPage, /export \{ AdminNesScore \} from '\@\/admin\/AdminNesScore'/, '本地游玩懒加载入口应导出独立 NES 工具页面')
assert.match(adminLayout, /\/admin\/nes-score.*NES 分数识别/, '后台导航应提供 NES 分数识别入口')
assert.match(readFileSync(new URL('../src/emulator/EmulatorPlayer.tsx', import.meta.url), 'utf8'), /onRuntimeHandleChange\?\.\(observableHandle\)/, '页面应能拿到运行中的 NES RAM 读取句柄')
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

console.log('[ok] NES 分数可按游戏 slug 手动选择 RAM，并支持可选 ROM 指纹配置')
