import { decodeNesScore, type NesScoreEncoding, type NesScoreProfile } from './nesScore'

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
}

export interface NesRamTraceAnalysis {
  status: 'scanned' | 'insufficient-labels' | 'invalid-labels'
  distinctScores: number
  labelsUsed: number
  exactCandidateCount: number
  exactCandidatesTruncated: boolean
  candidates: NesRamTraceCandidate[]
}

/** 采样页与编辑助手共用候选键，所选地址和倍率才能随样本文件往返。 */
export function nesRamTraceCandidateKey(candidate: NesRamTraceCandidate): string {
  return JSON.stringify([candidate.byteOffsets, candidate.encoding, candidate.scoreMultiplier ?? 1])
}

const TRACE_SHA256 = '0'.repeat(64)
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

function makeProfile(byteOffsets: number[], encoding: NesScoreEncoding): NesScoreProfile {
  return {
    gameSlug: 'trace-analysis',
    romSha256: TRACE_SHA256,
    version: 'temporary trace candidate',
    byteOffsets,
    encoding,
  }
}

/**
 * 只用玩家明确标记的分数做候选预筛；原始 RAM 时间序列仍须由分析者检查，不能把命中当成证明。
 * 搜索连续字节窗口，覆盖本站支持的解码方式和十进制倍率，并按完整命中优先输出最多 24 项。
 */
export function analyzeNesRamTrace(
  labels: readonly NesRamTraceAnalysisLabel[],
  samples: readonly NesRamTraceAnalysisSample[],
): NesRamTraceAnalysis {
  const selectedLabels = selectNesRamTraceLabels(labels)
  const validLabels = selectedLabels.flatMap((label) => {
    if (!Number.isInteger(label.sampleIndex) || label.sampleIndex < 0 || label.sampleIndex >= samples.length) return []
    const score = numericScore(label.score)
    const ram = parseRamHex(samples[label.sampleIndex].ramHex)
    if (score === null || !ram?.length) return []
    return [{ score, ram }]
  })
  const distinctScores = new Set(validLabels.map((label) => label.score)).size
  if (validLabels.length !== selectedLabels.length) {
    return { status: 'invalid-labels', distinctScores, labelsUsed: validLabels.length, exactCandidateCount: 0, exactCandidatesTruncated: false, candidates: [] }
  }
  if (validLabels.length < 2 || distinctScores < 2) {
    return { status: 'insufficient-labels', distinctScores, labelsUsed: validLabels.length, exactCandidateCount: 0, exactCandidatesTruncated: false, candidates: [] }
  }

  const ramLength = validLabels[0].ram.length
  if (ramLength > MAX_ANALYZED_RAM_BYTES || validLabels.some((label) => label.ram.length !== ramLength)) {
    return { status: 'invalid-labels', distinctScores, labelsUsed: validLabels.length, exactCandidateCount: 0, exactCandidatesTruncated: false, candidates: [] }
  }

  const scored: NesRamTraceCandidate[] = []
  const expectedScores = validLabels.map((label) => label.score)
  const scoreMultipliers = [1, 10, 100, 1000].filter((multiplier) => multiplier === 1 ||
    expectedScores.every((score) => BigInt(score) % BigInt(multiplier) === 0n))
  const evaluate = (byteOffsets: number[], encoding: NesScoreEncoding) => {
    const profile = makeProfile(byteOffsets, encoding)
    const rawScores = validLabels.map(({ ram }) => decodeNesScore(ram, profile))
    const candidateMultipliers = new Set(scoreMultipliers)
    // 一个非零观测用于推断整数倍率；之后仍要求全部标记吻合，防止把偶然比例当成分数。
    for (let index = 0; index < rawScores.length; index += 1) {
      const stored = numericScore(rawScores[index] ?? '')
      if (!stored || stored === '0') continue
      const displayed = BigInt(validLabels[index].score)
      const storedValue = BigInt(stored)
      if (displayed % storedValue !== 0n) continue
      const ratio = displayed / storedValue
      if (ratio >= 1n && ratio <= 1_000_000_000n) candidateMultipliers.add(Number(ratio))
      break
    }
    for (const scoreMultiplier of [...candidateMultipliers].sort((a, b) => a - b)) {
      const decodedScores = rawScores.map((decoded) => decoded === null || scoreMultiplier === 1
        ? decoded
        : (BigInt(decoded) * BigInt(scoreMultiplier)).toString(10))
      const matchModes = decodedScores.map((decoded, index) => {
        if (decoded === null) return 'partial'
        const expected = selectedLabels[index].score.trim()
        if (decoded === expected) return 'display-exact'
        return numericScore(decoded) === validLabels[index].score ? 'numeric-equivalent' : 'partial'
      })
      const matchedLabels = matchModes.filter((mode) => mode !== 'partial').length
      if (!matchedLabels) continue
      const hasPartial = matchModes.some((mode) => mode === 'partial')
      const matchMode = hasPartial
        ? 'partial'
        : matchModes.every((mode) => mode === 'display-exact')
          ? 'display-exact'
          : 'numeric-equivalent'
      scored.push({
        byteOffsets,
        encoding,
        ...(scoreMultiplier > 1 ? { scoreMultiplier } : {}),
        matchedLabels,
        totalLabels: validLabels.length,
        matchMode,
        decodedScores,
        rawBytesByLabel: validLabels.map(({ ram }) => rawBytesFor(ram, byteOffsets)),
      })
    }
  }

  const maxRamBytes = Math.min(ramLength, 8)
  for (let start = 0; start < ramLength; start += 1) {
    for (let width = 1; width <= maxRamBytes && start + width <= ramLength; width += 1) {
      const byteOffsets = Array.from({ length: width }, (_, index) => start + index)
      for (const byteOrder of ['little', 'big'] as const) {
        evaluate(byteOffsets, { kind: 'binary', byteOrder })
        for (const nibbleOrder of ['high-first', 'low-first'] as const) {
          evaluate(byteOffsets, { kind: 'packed-bcd', byteOrder, nibbleOrder })
        }
        evaluate(byteOffsets, { kind: 'decimal-digits', byteOrder })
      }
      evaluate(byteOffsets, { kind: 'ascii-decimal' })
    }
  }

  scored.sort((a, b) => {
    const exactA = a.matchedLabels === a.totalLabels ? 1 : 0
    const exactB = b.matchedLabels === b.totalLabels ? 1 : 0
    const displayExactA = a.matchMode === 'display-exact' ? 1 : 0
    const displayExactB = b.matchMode === 'display-exact' ? 1 : 0
    return exactB - exactA || displayExactB - displayExactA || b.matchedLabels - a.matchedLabels ||
      (a.scoreMultiplier ?? 1) - (b.scoreMultiplier ?? 1) || a.byteOffsets.length - b.byteOffsets.length || a.byteOffsets[0] - b.byteOffsets[0]
  })
  const exactCandidateCount = scored.filter((candidate) => candidate.matchedLabels === candidate.totalLabels).length
  return {
    status: 'scanned',
    distinctScores,
    labelsUsed: validLabels.length,
    exactCandidateCount,
    exactCandidatesTruncated: exactCandidateCount > MAX_REPORTED_CANDIDATES,
    candidates: scored.slice(0, MAX_REPORTED_CANDIDATES),
  }
}
