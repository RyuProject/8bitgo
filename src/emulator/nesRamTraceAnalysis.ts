import type { NesScoreEncoding } from './nesScore'

export interface NesRamTraceAnalysisLabel {
  score: string
  sampleIndex: number
}

export interface NesRamTraceAnalysisSample {
  ramHex: string
}

export interface NesRamTraceCandidate {
  byteOffsets: number[]
  encoding: NesScoreEncoding
  scoreMultiplier?: number
  matchedLabels: number
  totalLabels: number
  matchMode: 'display-exact' | 'numeric-equivalent' | 'partial'
  decodedScores: Array<string | null>
  rawBytesByLabel: string[]
  multiplierAmbiguous?: boolean
  /** RAM 随时间变化的佐证分，只用于排序，绝不是统计置信度。 */
  trend?: {
    score: number
    frames: number
    increases: number
    decreases: number
    stableRatio: number
    /** 内部快速指纹；合并前仍逐项核对整条序列，避免哈希碰撞误合并。 */
    seriesHash?: string
  }
  equivalentLayouts?: number
}

export interface NesRamTraceAnalysis {
  status: 'scanned' | 'insufficient-labels' | 'invalid-labels'
  distinctScores: number
  labelsUsed: number
  exactCandidateCount: number
  exactCandidatesTruncated: boolean
  provisional?: boolean
  observationFrames?: number
  candidates: NesRamTraceCandidate[]
}

/** 采样页与编辑助手共用候选键，所选地址和倍率才能随样本文件往返。 */
export function nesRamTraceCandidateKey(candidate: NesRamTraceCandidate): string {
  return JSON.stringify([candidate.byteOffsets, candidate.encoding, candidate.scoreMultiplier ?? 1])
}

const MAX_REPORTED_CANDIDATES = 24
// 手动采样没有时长限制；每次只分析最多 64 个代表性快照，避免样本累积后拖慢低性能设备。
const MAX_TRACE_LABELS = 64
const MAX_ANALYZED_RAM_BYTES = 8 * 1024

function parseRamHex(value: string): Uint8Array | null {
  if (value.length % 2 !== 0 || value.length > MAX_ANALYZED_RAM_BYTES * 2 || !/^[\da-f]*$/i.test(value)) return null
  const bytes = new Uint8Array(value.length / 2)
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16)
  return bytes
}

function numericScore(value: string): string | null {
  const digits = value.trim().replace(/[\s,._]/g, '')
  if (!/^\d+$/.test(digits)) return null
  try {
    return BigInt(digits).toString(10)
  } catch {
    return null
  }
}

/** 优先保留不同分数的最近一次，再从整段记录均匀补样，避免后期重复分数挤掉早期变化。 */
export function selectNesRamTraceLabels<T extends NesRamTraceAnalysisLabel>(
  labels: readonly T[],
  limit = MAX_TRACE_LABELS,
): T[] {
  if (!Number.isSafeInteger(limit) || limit < 1) return []
  if (labels.length <= limit) return [...labels]

  const latestByScore = new Map<string, { index: number; label: T }>()
  labels.forEach((label, index) => {
    const score = numericScore(label.score)
    if (score !== null) latestByScore.set(score, { index, label })
  })

  const selected = new Map<number, T>()
  const distinct = [...latestByScore.values()].sort((a, b) => a.index - b.index)
  for (const item of distinct.slice(-limit)) selected.set(item.index, item.label)

  // 抽样点覆盖完整时间轴；上面的分数覆盖优先级更高，重复分数仍能提供状态变化信息。
  for (let slot = 0; slot < limit && selected.size < limit; slot += 1) {
    const index = Math.round(slot * (labels.length - 1) / Math.max(1, limit - 1))
    selected.set(index, labels[index])
  }
  if (selected.size < limit) {
    for (let index = labels.length - 1; index >= 0 && selected.size < limit; index -= 1) {
      selected.set(index, labels[index])
    }
  }
  return [...selected.entries()].sort(([a], [b]) => a - b).map(([, label]) => label)
}

function rawBytesFor(ram: Uint8Array, offsets: readonly number[]): string {
  return offsets.map((offset) => ram[offset].toString(16).padStart(2, '0')).join(' ')
}

/** 扫描热路径直接解连续窗口，避免每个 RAM 地址都创建并校验一份临时 profile。 */
function decodeTraceWindow(
  ram: Uint8Array,
  start: number,
  width: number,
  encoding: NesScoreEncoding,
): string | null {
  const byteAt = (index: number) => ram[start + index]
  if (encoding.kind === 'binary') {
    let value = 0n
    for (let index = 0; index < width; index += 1) {
      const source = encoding.byteOrder === 'little' ? width - index - 1 : index
      value = (value << 8n) | BigInt(byteAt(source))
    }
    return value.toString(10)
  }
  if (encoding.kind === 'ascii-decimal') {
    let digits = ''
    for (let index = 0; index < width; index += 1) {
      const byte = byteAt(index)
      if (byte < 0x30 || byte > 0x39) return null
      digits += String.fromCharCode(byte)
    }
    return digits
  }

  let digits = ''
  for (let index = 0; index < width; index += 1) {
    const source = encoding.byteOrder === 'little' ? width - index - 1 : index
    const byte = byteAt(source)
    if (encoding.kind === 'decimal-digits') {
      if (byte > 9) return null
      digits += String(byte)
      continue
    }
    const high = byte >>> 4
    const low = byte & 0x0f
    const first = encoding.nibbleOrder === 'high-first' ? high : low
    const second = encoding.nibbleOrder === 'high-first' ? low : high
    if (first > 9 || second > 9) return null
    digits += String(first) + String(second)
  }
  return digits
}

/** 单个分数只能锚定一个地址；再看自动快照中的稀疏递增和稳定区间来排优先级。 */
function scoreTraceTrend(
  rams: readonly (Uint8Array | null)[],
  start: number,
  width: number,
  encoding: NesScoreEncoding,
  multiplier: number,
): NonNullable<NesRamTraceCandidate['trend']> | null {
  const values: bigint[] = []
  const series: Array<string | null> = []
  for (const ram of rams) {
    const decoded = ram ? decodeTraceWindow(ram, start, width, encoding) : null
    if (decoded === null) {
      series.push(null)
      continue
    }
    const value = BigInt(decoded) * BigInt(multiplier)
    values.push(value)
    series.push(value.toString(10))
  }
  if (values.length < 4 || values.length / Math.max(1, rams.length) < 0.8) return null

  let increases = 0
  let decreases = 0
  let unchanged = 0
  for (let index = 1; index < values.length; index += 1) {
    if (values[index] > values[index - 1]) increases += 1
    else if (values[index] < values[index - 1]) decreases += 1
    else unchanged += 1
  }
  const changes = increases + decreases
  if (increases < 2 || changes === 0) return null
  const stableRatio = unchanged / (values.length - 1)
  const monotonicRatio = increases / changes
  const eventEvidence = Math.min(1, increases / 3)
  const resetPenalty = Math.max(0.25, 1 - (decreases / changes) * 0.75)
  const score = Math.round((monotonicRatio * 0.5 + stableRatio * 0.35 + eventEvidence * 0.15) * resetPenalty * 100)
  if (score < 70) return null
  let fingerprint = 2166136261
  for (const value of series) {
    if (value === null) {
      // 缺帧位置属于时间序列的一部分；不能把不同位置的缺失折叠成同一条压缩序列。
      fingerprint = Math.imul(fingerprint ^ 0, 16777619)
      fingerprint = Math.imul(fingerprint ^ 255, 16777619)
      continue
    }
    for (const character of value.toString()) fingerprint = Math.imul(fingerprint ^ character.charCodeAt(0), 16777619)
    fingerprint = Math.imul(fingerprint ^ 254, 16777619)
  }
  return {
    score,
    frames: values.length,
    increases,
    decreases,
    stableRatio: Math.round(stableRatio * 100) / 100,
    seriesHash: `${values.length}:${(fingerprint >>> 0).toString(16)}`,
  }
}

function candidateSeries(candidate: NesRamTraceCandidate, rams: readonly (Uint8Array | null)[]): Array<string | null> | null {
  if (!candidate.trend) return null
  const values = rams.map((ram) => ram ? decodeTraceWindow(
    ram,
    candidate.byteOffsets[0],
    candidate.byteOffsets.length,
    candidate.encoding,
  ) : null)
  const validCount = values.filter((value) => value !== null).length
  if (validCount < 4 || validCount / Math.max(1, rams.length) < 0.8) return null
  return values.map((value) => value === null
    ? null
    : (BigInt(value) * BigInt(candidate.scoreMultiplier ?? 1)).toString(10))
}

function collapseEquivalentTrendCandidates(
  candidates: readonly NesRamTraceCandidate[],
  rams: readonly (Uint8Array | null)[],
): NesRamTraceCandidate[] {
  const byFingerprint = new Map<string, Array<{ candidate: NesRamTraceCandidate; series: Array<string | null>; layouts: number }>>()
  for (const candidate of candidates) {
    const fingerprint = candidate.trend?.seriesHash
    const series = candidateSeries(candidate, rams)
    if (!fingerprint || !series) continue
    const bucket = byFingerprint.get(fingerprint) ?? []
    const group = bucket.find((item) => item.series.length === series.length && item.series.every((value, index) => value === series[index]))
    if (!group) {
      bucket.push({ candidate, series, layouts: 1 })
      byFingerprint.set(fingerprint, bucket)
      continue
    }
    group.layouts += 1
    const previous = group.candidate
    const preferCandidate = Number(candidate.matchMode === 'display-exact') > Number(previous.matchMode === 'display-exact') ||
      (candidate.matchMode === previous.matchMode && candidate.byteOffsets.length < previous.byteOffsets.length) ||
      (candidate.matchMode === previous.matchMode && candidate.byteOffsets.length === previous.byteOffsets.length &&
        candidate.byteOffsets[0] < previous.byteOffsets[0])
    if (preferCandidate) group.candidate = candidate
  }
  return [...byFingerprint.values()].flatMap((bucket) => bucket.map(({ candidate, layouts }) => ({
    ...candidate,
    trend: candidate.trend ? {
      score: candidate.trend.score,
      frames: candidate.trend.frames,
      increases: candidate.trend.increases,
      decreases: candidate.trend.decreases,
      stableRatio: candidate.trend.stableRatio,
    } : undefined,
    equivalentLayouts: layouts,
  })))
}

/**
 * 多锚点必须逐条精确匹配；单锚点只给趋势建议，不能单独生成配置。
 * RAM 时间趋势用于排序和排除明显计时器，搜索覆盖本站支持的解码方式和十进制倍率。
 */
export function analyzeNesRamTrace(
  labels: readonly NesRamTraceAnalysisLabel[],
  samples: readonly NesRamTraceAnalysisSample[],
): NesRamTraceAnalysis {
  let selectedLabels = selectNesRamTraceLabels(labels).sort((a, b) => a.sampleIndex - b.sampleIndex)
  let validLabels = selectedLabels.flatMap((label) => {
    if (!Number.isInteger(label.sampleIndex) || label.sampleIndex < 0 || label.sampleIndex >= samples.length) return []
    const score = numericScore(label.score)
    const ram = parseRamHex(samples[label.sampleIndex].ramHex)
    if (score === null || !ram?.length) return []
    return [{ score, ram, sampleIndex: label.sampleIndex }]
  })
  const distinctScores = new Set(validLabels.map((label) => label.score)).size
  if (validLabels.length !== selectedLabels.length) {
    return { status: 'invalid-labels', distinctScores, labelsUsed: validLabels.length, exactCandidateCount: 0, exactCandidatesTruncated: false, candidates: [] }
  }
  if (!validLabels.length) {
    return { status: 'insufficient-labels', distinctScores, labelsUsed: validLabels.length, exactCandidateCount: 0, exactCandidatesTruncated: false, candidates: [] }
  }
  const provisional = distinctScores === 1
  if (provisional) {
    // 同分重复标记不增加监督信息；用最早锚点能留下最长的自动观察区间。
    const anchor = validLabels.reduce((first, label) => label.sampleIndex < first.sampleIndex ? label : first)
    const sourceLabel = selectedLabels.find((label) => label.sampleIndex === anchor.sampleIndex)
    if (sourceLabel) selectedLabels = [sourceLabel]
    validLabels = [anchor]
  } else if (validLabels.length < 2) {
    return { status: 'insufficient-labels', distinctScores, labelsUsed: validLabels.length, exactCandidateCount: 0, exactCandidatesTruncated: false, candidates: [] }
  }

  const ramLength = validLabels[0].ram.length
  if (ramLength > MAX_ANALYZED_RAM_BYTES || validLabels.some((label) => label.ram.length !== ramLength)) {
    return { status: 'invalid-labels', distinctScores, labelsUsed: validLabels.length, exactCandidateCount: 0, exactCandidatesTruncated: false, candidates: [] }
  }

  const scored: NesRamTraceCandidate[] = []
  const expectedScores = validLabels.map((label) => label.score)
  const expectedValues = expectedScores.map((score) => BigInt(score))
  const scoreMultipliers = [1, 10, 100, 1000].filter((multiplier) => multiplier === 1 ||
    expectedScores.every((score) => BigInt(score) % BigInt(multiplier) === 0n))
  const multiplierAmbiguous = provisional && expectedScores[0] === '0'
  const usableMultipliers = multiplierAmbiguous ? [1] : scoreMultipliers
  const firstLabelSampleIndex = validLabels[0].sampleIndex
  const lastLabelSampleIndex = provisional ? samples.length - 1 : validLabels[validLabels.length - 1].sampleIndex
  const observationCount = Math.min(160, Math.max(0, lastLabelSampleIndex - firstLabelSampleIndex + 1))
  const observationIndexes = Array.from({ length: observationCount }, (_, slot) => firstLabelSampleIndex +
    Math.round(slot * Math.max(0, lastLabelSampleIndex - firstLabelSampleIndex) / Math.max(1, observationCount - 1)))
  const observationRams = observationIndexes.map((index) => {
    const ram = parseRamHex(samples[index].ramHex)
    return ram?.length === validLabels[0].ram.length ? ram : null
  })
  const evaluate = (start: number, width: number, encoding: NesScoreEncoding) => {
    const rawScores: string[] = []
    let activeMultipliers = [...usableMultipliers]
    for (let index = 0; index < validLabels.length; index += 1) {
      const raw = decodeTraceWindow(validLabels[index].ram, start, width, encoding)
      if (raw === null) return
      rawScores.push(raw)
      const stored = BigInt(raw)

      // 首个非零样本可推断倍率；先验证之前的零值，再继续用后续样本交叉核对。
      if (distinctScores > 1 && stored > 0n && !activeMultipliers.some((multiplier) => BigInt(multiplier) * stored === expectedValues[index])) {
        const ratio = expectedValues[index] % stored === 0n ? expectedValues[index] / stored : 0n
        if (ratio >= 1n && ratio <= 1_000_000_000n && !activeMultipliers.includes(Number(ratio)) &&
            rawScores.slice(0, index + 1).every((previous, previousIndex) =>
              BigInt(previous) * ratio === expectedValues[previousIndex])) {
          activeMultipliers.push(Number(ratio))
        }
      }
      activeMultipliers = activeMultipliers.filter((multiplier) => stored * BigInt(multiplier) === expectedValues[index])
      if (!activeMultipliers.length) return
    }

    const byteOffsets = Array.from({ length: width }, (_, index) => start + index)
    for (const scoreMultiplier of activeMultipliers) {
      const trend = observationRams.length >= 4
        ? scoreTraceTrend(observationRams, start, width, encoding, scoreMultiplier)
        : undefined
      if (provisional && !trend) continue
      const decodedScores = rawScores.map((raw) => scoreMultiplier === 1 ? raw : (BigInt(raw) * BigInt(scoreMultiplier)).toString(10))
      const matchMode = decodedScores.every((decoded, index) => decoded === selectedLabels[index].score.trim())
        ? 'display-exact'
        : 'numeric-equivalent'
      scored.push({
        byteOffsets,
        encoding,
        ...(scoreMultiplier > 1 ? { scoreMultiplier } : {}),
        ...(multiplierAmbiguous ? { multiplierAmbiguous: true } : {}),
        matchedLabels: validLabels.length,
        totalLabels: validLabels.length,
        matchMode,
        decodedScores,
        rawBytesByLabel: validLabels.map(({ ram }) => rawBytesFor(ram, byteOffsets)),
        ...(trend ? { trend: provisional ? trend : {
          score: trend.score,
          frames: trend.frames,
          increases: trend.increases,
          decreases: trend.decreases,
          stableRatio: trend.stableRatio,
        } } : {}),
      })
    }
  }

  const maxRamBytes = Math.min(ramLength, 8)
  for (let start = 0; start < ramLength; start += 1) {
    for (let width = 1; width <= maxRamBytes && start + width <= ramLength; width += 1) {
      for (const byteOrder of ['little', 'big'] as const) {
        evaluate(start, width, { kind: 'binary', byteOrder })
        for (const nibbleOrder of ['high-first', 'low-first'] as const) {
          evaluate(start, width, { kind: 'packed-bcd', byteOrder, nibbleOrder })
        }
        evaluate(start, width, { kind: 'decimal-digits', byteOrder })
      }
      evaluate(start, width, { kind: 'ascii-decimal' })
    }
  }

  const rankedCandidates = provisional ? collapseEquivalentTrendCandidates(scored, observationRams) : scored
  rankedCandidates.sort((a, b) => {
    const exactA = a.matchedLabels === a.totalLabels ? 1 : 0
    const exactB = b.matchedLabels === b.totalLabels ? 1 : 0
    const displayExactA = a.matchMode === 'display-exact' ? 1 : 0
    const displayExactB = b.matchMode === 'display-exact' ? 1 : 0
    return exactB - exactA || (b.trend?.score ?? 0) - (a.trend?.score ?? 0) || displayExactB - displayExactA || b.matchedLabels - a.matchedLabels ||
      (a.scoreMultiplier ?? 1) - (b.scoreMultiplier ?? 1) || a.byteOffsets.length - b.byteOffsets.length || a.byteOffsets[0] - b.byteOffsets[0]
  })
  const exactCandidateCount = rankedCandidates.filter((candidate) => candidate.matchedLabels === candidate.totalLabels).length
  return {
    status: 'scanned',
    distinctScores,
    labelsUsed: validLabels.length,
    exactCandidateCount,
    exactCandidatesTruncated: exactCandidateCount > MAX_REPORTED_CANDIDATES,
    ...(provisional ? { provisional: true, observationFrames: observationRams.filter(Boolean).length } : {}),
    candidates: rankedCandidates.slice(0, MAX_REPORTED_CANDIDATES),
  }
}
