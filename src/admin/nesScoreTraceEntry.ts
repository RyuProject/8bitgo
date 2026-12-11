import type { Game } from '@/types'
import { analyzeNesRamTrace, type NesRamTraceAnalysis } from '@/emulator/nesRamTraceAnalysis'
import type { NesScoreEncoding } from '@/emulator/nesScore'

export interface NesRamTraceSample {
  atMs: number
  ramHex: string
}

export interface NesRamTraceLabel {
  atMs: number
  score: string
  sampleIndex: number
}

export interface NesRamTraceFile {
  schema: '8bitgo.nes-ram-trace.v1'
  gameName: string
  catalogSlug: string | null
  runtime: string
  platform: string
  core: string
  romSha256: string | null
  createdAt: string
  ramBytes: number
  labels: NesRamTraceLabel[]
  samples: NesRamTraceSample[]
}

export interface NesRamTraceCandidate {
  byteOffsets: number[]
  encoding: NesScoreEncoding
  matchedLabels: number
  totalLabels: number
  matchMode: 'display-exact' | 'numeric-equivalent' | 'partial'
  decodedScores: Array<string | null>
  rawBytesByLabel: string[]
}

export const NES_RAM_TRACE_FILE_MAX_BYTES = 24 * 1024 * 1024

/** 校验导入文件的最小结构；坏文件只在本机被拒绝，不把内容发到服务器。 */
export function parseNesRamTraceFile(text: string): NesRamTraceFile {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new Error('文件不是有效的 JSON。请重新从 NES 分数采样面板下载。')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('文件内容格式不正确。请上传 NES 分数采样 JSON。')
  }
  const row = value as Record<string, unknown>
  if (row.schema !== '8bitgo.nes-ram-trace.v1') {
    throw new Error('这不是 8BitGo 的 NES RAM 样本文件。请从分数采样面板下载 JSON。')
  }
  if (row.platform !== 'nes' || row.runtime !== 'emulatorjs') {
    throw new Error('样本不是由 NES 分数采样模式生成的，不能用于正式配置。')
  }
  if (row.core !== 'fceumm') {
    throw new Error('样本使用的不是 FCEUmm 核心；请从 NES 分数采样入口重新采集。')
  }
  if (!Array.isArray(row.samples) || row.samples.length < 2 || row.samples.length > 4096) {
    throw new Error('样本数量不正确。请至少保留两帧 RAM 快照后再导入。')
  }
  const ramBytes = Number(row.ramBytes)
  if (!Number.isSafeInteger(ramBytes) || ramBytes < 1 || ramBytes > 64 * 1024) {
    throw new Error('RAM 快照大小无效，无法扫描。')
  }
  const samples = row.samples.map((sample, index): NesRamTraceSample => {
    if (!sample || typeof sample !== 'object' || Array.isArray(sample)) {
      throw new Error(`第 ${index + 1} 帧 RAM 快照格式不正确。`)
    }
    const item = sample as Record<string, unknown>
    const ramHex = typeof item.ramHex === 'string' ? item.ramHex : ''
    const atMs = Number(item.atMs)
    if (!Number.isFinite(atMs) || atMs < 0 || ramHex.length !== ramBytes * 2 || !/^[\da-f]+$/i.test(ramHex)) {
      throw new Error(`第 ${index + 1} 帧 RAM 数据不完整，文件可能已损坏。`)
    }
    return { atMs, ramHex }
  })
  const labels: NesRamTraceLabel[] = Array.isArray(row.labels)
    ? row.labels.flatMap((label) => {
        if (!label || typeof label !== 'object' || Array.isArray(label)) return []
        const item = label as Record<string, unknown>
        const score = typeof item.score === 'string' ? item.score.trim() : ''
        const sampleIndex = Number(item.sampleIndex)
        const atMs = Number(item.atMs)
        if (!/^\d+$/.test(score.replace(/[\s,._]/g, '')) || !Number.isInteger(sampleIndex) || sampleIndex < 0 || sampleIndex >= samples.length || !Number.isFinite(atMs)) return []
        return [{ score, sampleIndex, atMs }]
      })
    : []
  const digest = typeof row.romSha256 === 'string' && /^[a-f\d]{64}$/i.test(row.romSha256)
    ? row.romSha256.toLowerCase()
    : null
  return {
    schema: '8bitgo.nes-ram-trace.v1',
    gameName: typeof row.gameName === 'string' ? row.gameName : '',
    catalogSlug: typeof row.catalogSlug === 'string' && row.catalogSlug.trim() ? row.catalogSlug.trim() : null,
    runtime: String(row.runtime),
    platform: String(row.platform),
    core: typeof row.core === 'string' ? row.core : '',
    romSha256: digest,
    createdAt: typeof row.createdAt === 'string' ? row.createdAt : '',
    ramBytes,
    labels,
    samples,
  }
}

export function analyzeNesRamTraceFile(trace: NesRamTraceFile, labels = trace.labels): NesRamTraceAnalysis {
  return analyzeNesRamTrace(labels, trace.samples)
}

/** 旧 JSON 可在本机补上“最后一帧对应的画面分数”，免得回到原始文件手动改索引。 */
export function markNesRamTraceLastSample(trace: NesRamTraceFile, score: string): NesRamTraceFile {
  const normalizedScore = score.trim()
  if (!/^\d+$/.test(normalizedScore.replace(/[\s,._]/g, ''))) {
    throw new Error('只输入画面上的分数数字，并保留开头的 0。')
  }
  const sampleIndex = trace.samples.length - 1
  const sample = trace.samples[sampleIndex]
  const labels = trace.labels.filter((label) => label.sampleIndex !== sampleIndex)
  labels.push({ atMs: sample.atMs, score: normalizedScore, sampleIndex })
  return { ...trace, labels }
}

export function formatNesRamTraceAddress(offsets: readonly number[]): string {
  if (!offsets.length) return '地址未知'
  const first = offsets[0]
  const last = offsets[offsets.length - 1]
  const hex = (offset: number) => `$${offset.toString(16).toUpperCase().padStart(4, '0')}`
  const contiguous = offsets.every((offset, index) => offset === first + index)
  return contiguous && offsets.length > 1 ? `${hex(first)}–${hex(last)}` : offsets.map(hex).join(', ')
}

function encodingSource(encoding: NesScoreEncoding): string {
  switch (encoding.kind) {
    case 'binary':
      return `{ kind: 'binary', byteOrder: '${encoding.byteOrder}' }`
    case 'packed-bcd':
      return `{ kind: 'packed-bcd', byteOrder: '${encoding.byteOrder}', nibbleOrder: '${encoding.nibbleOrder}' }`
    case 'decimal-digits':
      return `{ kind: 'decimal-digits', byteOrder: '${encoding.byteOrder}' }`
    case 'ascii-decimal':
      return `{ kind: 'ascii-decimal' }`
  }
}

/** 把已选候选转成可直接加入 NES_SCORE_PROFILES 的代码行，玩家不必手算十六进制偏移。 */
export function buildNesScoreProfileSnippet({
  gameSlug,
  romSha256,
  version,
  candidate,
}: {
  gameSlug: string
  romSha256: string
  version: string
  candidate: NesRamTraceCandidate
}): string {
  const offsets = candidate.byteOffsets.map((offset) => `0x${offset.toString(16).padStart(3, '0')}`).join(', ')
  return [
    '{',
    `  gameSlug: ${JSON.stringify(gameSlug)},`,
    `  romSha256: ${JSON.stringify(romSha256)},`,
    `  version: ${JSON.stringify(version)},`,
    `  byteOffsets: [${offsets}],`,
    `  encoding: ${encodingSource(candidate.encoding)},`,
    '},',
  ].join('\n')
}

type TraceGame = Pick<Game, 'slug' | 'platform' | 'hidden' | 'roms' | 'rom'>

function sameRomBindings(saved: TraceGame, current: TraceGame): boolean {
  const savedRoms = JSON.stringify(Object.entries(saved.roms ?? {}).sort(([a], [b]) => a.localeCompare(b)))
  const currentRoms = JSON.stringify(Object.entries(current.roms ?? {}).sort(([a], [b]) => a.localeCompare(b)))
  return savedRoms === currentRoms && (saved.rom ?? '') === (current.rom ?? '')
}

/** 采样必须对应公开页实际使用的 ROM；未保存或下架状态下给出原因，避免采错版本。 */
export function nesScoreTraceUnavailableReason({
  savedGame,
  currentGame,
  currentSlug,
  personalLibrary,
}: {
  savedGame?: TraceGame
  currentGame: TraceGame
  currentSlug: string
  personalLibrary: boolean
}): string | null {
  if (!savedGame) return '先保存并上线游戏，采样工具才能读取正式页面使用的 ROM。'
  if (personalLibrary) return '个人库游戏没有公开详情页，无法读取正式 ROM。'
  if (savedGame.platform !== 'nes' || currentGame.platform !== 'nes') return '此入口只适用于 NES 游戏。'
  if (savedGame.hidden || currentGame.hidden) return '游戏下架时无法打开公开详情页；请先保存并上线。'
  if (currentSlug !== savedGame.slug) return '请先保存当前 slug，再为正式游戏页采样。'
  if (!sameRomBindings(savedGame, currentGame)) return 'ROM 有未保存的改动；请先保存，再采样正式 ROM。'
  return null
}
