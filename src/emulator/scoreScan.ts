/**
 * 分数地址扫描器：从一段连续的内存快照里找出「当前分数」存在哪里、按什么编码存。
 *
 * 两种线索一起用：
 *   1. 玩家照画面输入的分数（标记）。按每种编码把分数直接变成字节模式在快照里搜索，
 *      再用其它标记逐个核对 —— 一个大一点的分数就足以把 2KB～288KB 的内存缩到几个位置。
 *   2. 不输入时的「像不像分数」：分数很少变、只往上涨、涨的步长是整十 / 整百，
 *      新开一局才归零；帧计数器、计时器、坐标、金币数各自至少违反其中一条。
 *
 * 结论按「字段」汇报：同一段字节的不同读法（多读一个前导 0、倍率 ×10 还是 ×100）合并成一项；
 * 值始终一模一样、字节却不相交的两处叫「孪生」（典型是当前分和最高分）。没见过新开一局
 * （分数归零）之前，孪生一律判为没确认 —— 超级马力欧兄弟 $07D8–$07DD 读到最高分就是这么来的。
 *
 * 纯函数、不碰 DOM，Node 测试和 Web Worker 共用。
 */
import {
  formatScoreDisplay,
  type ScoreEncoding,
  type ScorePlatform,
  type ScoreRegion,
} from '../../shared/score-profile.js'

export type ScanRegions = Partial<Record<ScoreRegion, Uint8Array>>

export interface ScanLabel {
  /** 玩家输入的画面写法，保留前导 0。 */
  display: string
  value: number
}

export interface ScanCandidate {
  key: string
  region: ScoreRegion
  regionSize: number
  byteOffsets: number[]
  encoding: ScoreEncoding
  scoreMultiplier: number
  /** 推断出的画面位数；按编码自然位数已经能对上时为 null。 */
  displayDigits: number | null
  /** 最新一帧解出的值；字节当下不合法时为 null。 */
  latest: { value: string; display: string } | null
  labelsMatched: number
  labelsTotal: number
  /** 所有标记都和画面写法（含前导 0）逐字一致。 */
  displayExact: boolean
  increases: number
  /** 分数明显变小（新开一局、扣分）的次数；孪生字段要靠它分开。 */
  resets: number
  distinctValues: number
  /** 0–100 的「像分数」程度，只用于排序和提示，不是统计置信度。 */
  likeness: number
  /** 与它数值完全同步、但字节不相交的其它字段数量。 */
  twins: number
  /** 被合并进来的同字段其它读法数量。 */
  variants: number
  /**
   * 同一个字段同时能按「每字节一位数」和「压缩 BCD」读通（比如分数只出现过 200、300 这种
   * 只有一个非零数字的值）。两种读法以后会分叉，确认一个含相邻非零数字的分数才能分清。
   */
  encodingAmbiguous: boolean
}

export type ScanIssue =
  | 'need-frames'
  | 'need-label'
  | 'need-score-change'
  | 'ambiguous-encoding'
  | 'twins'
  | 'many-candidates'
  | 'no-match'
  | 'weak-trend'

export interface ScanResult {
  frames: number
  labels: number
  distinctLabels: number
  mode: 'unsupervised' | 'supervised'
  candidates: ScanCandidate[]
  best: ScanCandidate | null
  confidence: 'high' | 'medium' | 'low' | 'none'
  issues: ScanIssue[]
  /** 某个标记太小（比如 5）导致模式出现次数过多被截断。 */
  truncated: boolean
}

interface Frame {
  atMs: number
  label: ScanLabel | null
  regions: ScanRegions
}

interface RegionTrack {
  size: number
  /** 从第一帧起至少变过一次。 */
  changed: Uint8Array
  /** 相邻两帧不同的次数（饱和到 65535）。 */
  changes: Uint16Array
}

// ── 编码表 ──────────────────────────────────────────────────────────────────

const ENC = {
  DIG_BE: 0,
  DIG_LE: 1,
  BCD_BE_HI: 2,
  BCD_LE_HI: 3,
  BCD_BE_LO: 4,
  BCD_LE_LO: 5,
  BIN_LE: 6,
  BIN_BE: 7,
  ASCII: 8,
} as const

const ENCODINGS: readonly ScoreEncoding[] = [
  { kind: 'decimal-digits', byteOrder: 'big' },
  { kind: 'decimal-digits', byteOrder: 'little' },
  { kind: 'packed-bcd', byteOrder: 'big', nibbleOrder: 'high-first' },
  { kind: 'packed-bcd', byteOrder: 'little', nibbleOrder: 'high-first' },
  { kind: 'packed-bcd', byteOrder: 'big', nibbleOrder: 'low-first' },
  { kind: 'packed-bcd', byteOrder: 'little', nibbleOrder: 'low-first' },
  { kind: 'binary', byteOrder: 'little' },
  { kind: 'binary', byteOrder: 'big' },
  { kind: 'ascii-decimal' },
]

const MAX_WIDTH = [8, 8, 5, 5, 5, 5, 4, 4, 8]
/** 高位一侧补位用的字节（“前导 0” 在内存里长什么样）。 */
const PAD_BYTE = [0, 0, 0, 0, 0, 0, 0, 0, 0x30]
/** 高位在窗口起点（大端 / ASCII）还是终点（小端）。 */
const HIGH_AT_START = [true, false, true, false, true, false, false, true, true]
const MULTIPLIERS = [1, 10, 100, 1000]

function isDecimalEncoding(enc: number): boolean {
  return enc !== ENC.BIN_LE && enc !== ENC.BIN_BE
}

/** 热路径解码：非法字节返回 -1。分数宽度有限，Number 足够（最大约 1e13）。 */
function decodeAt(buf: Uint8Array, start: number, width: number, enc: number): number {
  let value = 0
  switch (enc) {
    case ENC.DIG_BE:
      for (let i = 0; i < width; i += 1) {
        const b = buf[start + i]
        if (b > 9) return -1
        value = value * 10 + b
      }
      return value
    case ENC.DIG_LE:
      for (let i = width - 1; i >= 0; i -= 1) {
        const b = buf[start + i]
        if (b > 9) return -1
        value = value * 10 + b
      }
      return value
    case ENC.BCD_BE_HI:
    case ENC.BCD_LE_HI:
    case ENC.BCD_BE_LO:
    case ENC.BCD_LE_LO: {
      const littleEndian = enc === ENC.BCD_LE_HI || enc === ENC.BCD_LE_LO
      const highFirst = enc === ENC.BCD_BE_HI || enc === ENC.BCD_LE_HI
      for (let k = 0; k < width; k += 1) {
        const b = buf[start + (littleEndian ? width - 1 - k : k)]
        const hi = b >>> 4
        const lo = b & 15
        if (hi > 9 || lo > 9) return -1
        value = value * 100 + (highFirst ? hi * 10 + lo : lo * 10 + hi)
      }
      return value
    }
    case ENC.BIN_LE:
      for (let i = width - 1; i >= 0; i -= 1) value = value * 256 + buf[start + i]
      return value
    case ENC.BIN_BE:
      for (let i = 0; i < width; i += 1) value = value * 256 + buf[start + i]
      return value
    case ENC.ASCII:
      for (let i = 0; i < width; i += 1) {
        const d = buf[start + i] - 0x30
        if (d < 0 || d > 9) return -1
        value = value * 10 + d
      }
      return value
    default:
      return -1
  }
}

/** 一个数在某编码下不带前导填充的最短字节模式（按内存地址顺序）。 */
function minimalPattern(stored: number, enc: number): number[] | null {
  if (!Number.isSafeInteger(stored) || stored < 0) return null
  const digits = String(stored)
  let bytes: number[]
  switch (enc) {
    case ENC.DIG_BE:
    case ENC.DIG_LE:
      bytes = [...digits].map(Number)
      break
    case ENC.ASCII:
      bytes = [...digits].map((d) => 0x30 + Number(d))
      break
    case ENC.BCD_BE_HI:
    case ENC.BCD_LE_HI:
    case ENC.BCD_BE_LO:
    case ENC.BCD_LE_LO: {
      const even = digits.length % 2 ? `0${digits}` : digits
      const highFirst = enc === ENC.BCD_BE_HI || enc === ENC.BCD_LE_HI
      bytes = []
      for (let i = 0; i < even.length; i += 2) {
        const a = Number(even[i])
        const b = Number(even[i + 1])
        bytes.push(highFirst ? (a << 4) | b : (b << 4) | a)
      }
      break
    }
    case ENC.BIN_LE:
    case ENC.BIN_BE: {
      bytes = []
      let rest = stored
      do {
        bytes.unshift(rest % 256)
        rest = Math.floor(rest / 256)
      } while (rest > 0)
      break
    }
    default:
      return null
  }
  if (bytes.length > MAX_WIDTH[enc]) return null
  // 上面都按“高位在前”排；小端编码在内存里正好反过来。
  return HIGH_AT_START[enc] ? bytes : bytes.reverse()
}

function gcd(a: number, b: number): number {
  let x = Math.abs(a)
  let y = Math.abs(b)
  while (y) [x, y] = [y, x % y]
  return x
}

function parseLabelValue(display: string): number | null {
  const digits = display.trim().replace(/[\s,._]/g, '')
  if (!/^\d{1,15}$/.test(digits)) return null
  const value = Number(digits)
  return Number.isSafeInteger(value) ? value : null
}

/** 输入框里的分数整理成标记；非法时返回 null。 */
export function makeScanLabel(display: string): ScanLabel | null {
  const clean = display.trim().replace(/[\s,._]/g, '')
  const value = parseLabelValue(clean)
  return value === null ? null : { display: clean, value }
}

// ── 候选内部表示 ────────────────────────────────────────────────────────────

interface RawCandidate {
  region: ScoreRegion
  start: number
  width: number
  enc: number
  m: number
}

function rawKey(c: RawCandidate): string {
  return `${c.region}:${c.start}:${c.width}:${c.enc}:${c.m}`
}

interface SeriesStats {
  values: number[]
  increases: number
  resets: number
  badDecreases: number
  distinct: number
  stepGcd: number
  changeRatio: number
  max: number
  likeness: number
  signature: string
}

const LABEL_TOLERANCE_MS = 2500
const MAX_SERIES_FRAMES = 96
const MAX_PATTERN_HITS = 20_000
const MAX_RAW_CANDIDATES = 200_000
const MAX_REPORTED = 12
/** 一帧里超过这个比例的工作内存同时变了，当成开机 / 清内存（即时存档区域不适用：里面本来就有大片显存）。 */
const WIPE_RATIO = 0.5
/** 两条序列在这么多帧上数值相同，就当成同一个分数的两份拷贝（当前分 / 最高分）。 */
const NEAR_TWIN_RATIO = 0.85

export interface ScoreScannerOptions {
  platform: ScorePlatform
  /** 所有快照合计的内存上限；超过后均匀丢掉较早的未标记帧。 */
  maxBytes?: number
}

export class ScoreScanner {
  readonly platform: ScorePlatform
  private readonly maxBytes: number
  private frames: Frame[] = []
  private tracks = new Map<ScoreRegion, RegionTrack>()
  private totalBytes = 0

  constructor(options: ScoreScannerOptions) {
    this.platform = options.platform
    this.maxBytes = Math.max(256 * 1024, options.maxBytes ?? 48 * 1024 * 1024)
  }

  get frameCount(): number {
    return this.frames.length
  }

  get labelCount(): number {
    return this.frames.filter((frame) => frame.label).length
  }

  labels(): Array<{ index: number; atMs: number; label: ScanLabel }> {
    return this.frames.flatMap((frame, index) => frame.label ? [{ index, atMs: frame.atMs, label: frame.label }] : [])
  }

  reset(): void {
    this.frames = []
    this.tracks.clear()
    this.totalBytes = 0
  }

  /**
   * 追加一帧。区域大小和第一帧不同（换了 ROM / 核心）时返回 false，调用方应 reset 后重来，
   * 不能把两份不同的内存布局混在一起比较。
   */
  addFrame(regions: ScanRegions, atMs: number, label: ScanLabel | null = null): boolean {
    const entries = Object.entries(regions) as Array<[ScoreRegion, Uint8Array]>
    if (!entries.length) return false
    if (this.tracks.size) {
      if (entries.length !== this.tracks.size) return false
      for (const [region, bytes] of entries) {
        if (this.tracks.get(region)?.size !== bytes.length) return false
      }
    }
    const previous = this.frames[this.frames.length - 1]
    for (const [region, bytes] of entries) {
      let track = this.tracks.get(region)
      if (!track) {
        track = { size: bytes.length, changed: new Uint8Array(bytes.length), changes: new Uint16Array(bytes.length) }
        this.tracks.set(region, track)
      }
      const before = previous?.regions[region]
      if (before) {
        const { changed, changes } = track
        let differing = 0
        for (let i = 0; i < bytes.length; i += 1) {
          if (bytes[i] !== before[i]) differing += 1
        }
        if (region !== 'state' && differing > bytes.length * WIPE_RATIO) {
          // 开机 / 软复位：模拟器先把内存填成 0xFF（jsnes）或垃圾，游戏再整片清零。这一步之前的
          // 「变化过」全是假象 —— 2026-12 实测超级马里奥：$07DD（当前分的百万位，永远是 0）因此被当成
          // 活跃字节，最高分和当前分的读法看起来重叠，真正的当前分被去重掉了。从这一帧重新记。
          changed.fill(0)
          changes.fill(0)
        } else {
          for (let i = 0; i < bytes.length; i += 1) {
            if (bytes[i] !== before[i]) {
              changed[i] = 1
              if (changes[i] < 65535) changes[i] += 1
            }
          }
        }
      }
      this.totalBytes += bytes.length
    }
    this.frames.push({ atMs, label, regions })
    this.thin()
    return true
  }

  /** 给已有帧补 / 改标记；传 null 清除。 */
  setLabel(index: number, label: ScanLabel | null): void {
    const frame = this.frames[index]
    if (frame) frame.label = label
  }

  removeLastLabel(): boolean {
    for (let i = this.frames.length - 1; i >= 0; i -= 1) {
      if (this.frames[i].label) {
        this.frames[i].label = null
        return true
      }
    }
    return false
  }

  /** 超出内存预算时，从较早的一半里隔一个丢一个未标记帧；首帧、末尾 24 帧和标记帧永远保留。 */
  private thin(): void {
    while (this.totalBytes > this.maxBytes && this.frames.length > 32) {
      const protectedTail = this.frames.length - 24
      const keep: Frame[] = []
      let removed = 0
      let toggle = false
      for (let i = 0; i < this.frames.length; i += 1) {
        const frame = this.frames[i]
        const removable = i > 0 && i < protectedTail && !frame.label && i < Math.ceil(this.frames.length * 0.75)
        if (removable) {
          toggle = !toggle
          if (toggle) {
            removed += 1
            for (const bytes of Object.values(frame.regions)) this.totalBytes -= bytes?.length ?? 0
            continue
          }
        }
        keep.push(frame)
      }
      this.frames = keep
      if (!removed) break
    }
  }

  /** 最新一帧某候选的读数。 */
  latest(candidate: Pick<ScanCandidate, 'region' | 'byteOffsets' | 'encoding' | 'scoreMultiplier' | 'displayDigits'>): { value: string; display: string } | null {
    const frame = this.frames[this.frames.length - 1]
    const buf = frame?.regions[candidate.region]
    if (!buf) return null
    const enc = ENCODINGS.findIndex((item) => JSON.stringify(item) === JSON.stringify(candidate.encoding))
    if (enc < 0) return null
    const raw = decodeAt(buf, candidate.byteOffsets[0], candidate.byteOffsets.length, enc)
    if (raw < 0) return null
    const value = String(raw * candidate.scoreMultiplier)
    return {
      value,
      display: formatScoreDisplay(value, {
        encoding: candidate.encoding,
        byteOffsets: candidate.byteOffsets,
        scoreMultiplier: candidate.scoreMultiplier,
        displayDigits: candidate.displayDigits,
      }),
    }
  }

  analyze(): ScanResult {
    const frames = this.frames
    const labeled = frames.flatMap((frame, index) => frame.label ? [{ index, frame, label: frame.label }] : [])
    const distinctLabels = new Set(labeled.map((item) => item.label.value)).size
    const empty = (issues: ScanIssue[], mode: ScanResult['mode']): ScanResult => ({
      frames: frames.length,
      labels: labeled.length,
      distinctLabels,
      mode,
      candidates: [],
      best: null,
      confidence: 'none',
      issues,
      truncated: false,
    })
    if (frames.length < 2) return empty(['need-frames'], labeled.length ? 'supervised' : 'unsupervised')

    const seriesFrames = this.seriesFrameIndexes(labeled.map((item) => item.index))
    const anchor = labeled.reduce<typeof labeled[number] | null>((best, item) => (
      item.label.value > 0 && (!best || item.label.value > best.label.value) ? item : best
    ), null)

    let raw: RawCandidate[]
    let truncated = false
    const mode: ScanResult['mode'] = anchor ? 'supervised' : 'unsupervised'
    if (anchor) {
      const found = this.searchLabel(this.toleranceFrames(anchor.index), anchor.label.value)
      raw = found.candidates
      truncated = found.truncated
      // 其余标记逐个核对；输入有延迟时，前 2.5 秒内任意一帧对上也算。
      raw = raw.filter((candidate) => labeled.every((item) => this.matchesLabel(candidate, item.index, item.label.value)))
    } else {
      raw = this.unsupervisedCandidates(seriesFrames)
      if (labeled.length) {
        // 只标了 0：只能用来排除“此刻不是 0”的位置。
        raw = raw.filter((candidate) => labeled.every((item) => this.matchesLabel(candidate, item.index, item.label.value)))
      }
    }

    const displayDigits = inferDisplayDigits(labeled.map((item) => item.label))
    const scored: Scored[] = []
    for (const candidate of raw) {
      const stats = this.seriesStats(candidate, seriesFrames)
      if (!stats) continue
      if (mode === 'unsupervised' && stats.likeness < 55) continue
      const exact = labeled.length > 0 && labeled.every((item) => this.renderAt(candidate, item.index, null) === item.label.display)
      const digitsForProfile = exact ? null : capacityFits(candidate, displayDigits) ? displayDigits : null
      if (labeled.length && displayDigits !== null && !capacityFits(candidate, displayDigits)) continue
      scored.push({
        raw: candidate,
        stats,
        displayExact: exact,
        displayDigits: digitsForProfile,
        lowInactive: this.lowInactive(candidate),
        lowExtra: Math.max(0, this.lowInactive(candidate) - 1),
      })
    }
    if (!scored.length) return { ...empty([labeled.length ? 'no-match' : 'need-score-change'], mode), truncated }

    // 同一条时间序列分组；组内按“活跃字节是否相交”拆成字段。
    const bySignature = new Map<string, typeof scored>()
    for (const item of scored) {
      const list = bySignature.get(item.stats.signature) ?? []
      list.push(item)
      bySignature.set(item.stats.signature, list)
    }

    const fields: Array<{ rep: typeof scored[number]; variants: number; twins: number; ambiguous: boolean }> = []
    for (const group of bySignature.values()) {
      const groupFields = this.splitFields(group)
      const reps = groupFields.map((members) => ({
        rep: pickRepresentative(members, displayDigits, this.platform),
        variants: members.length - 1,
        ambiguous: members.some((member) => isDigitPerByte(member.raw.enc)) && members.some((member) => isPackedBcd(member.raw.enc)),
      }))
      // 孪生字段：同一组里第二个、第三个字段都和第一个一模一样，只留最好的那个并记下数量。
      reps.sort((a, b) => compareCandidates(a.rep, b.rep))
      fields.push({ rep: reps[0].rep, variants: reps[0].variants, twins: reps.length - 1, ambiguous: reps[0].ambiguous })
    }

    const ranked = fields
      .map(({ rep, variants, twins, ambiguous }) => this.toCandidate(rep, labeled.length, variants, twins, ambiguous))
      .sort((a, b) => (
        b.labelsMatched - a.labelsMatched ||
        Number(b.displayExact) - Number(a.displayExact) ||
        b.likeness - a.likeness ||
        // 像分数程度到顶（100）时，变化次数多的更像分数：吃一个金币也要加分，分数变得至少和金币一样勤。
        b.increases - a.increases ||
        a.twins - b.twins ||
        a.scoreMultiplier - b.scoreMultiplier ||
        a.byteOffsets.length - b.byteOffsets.length ||
        a.byteOffsets[0] - b.byteOffsets[0]
      ))
    const candidates = this.dedupeByActiveBytes(ranked)

    let best = candidates[0] ?? null
    const issues: ScanIssue[] = []
    let confidence: ScanResult['confidence'] = 'low'
    if (mode === 'unsupervised') {
      issues.push('need-label')
      if (best && best.increases < 2) issues.push('need-score-change')
    } else if (best) {
      // 一直没变过的位置碰巧等于标记分数很常见；只有在本局里真的涨过的才算“另一个可能的分数”。
      // 大块内存（GBA EWRAM、街机存档）里被随机写中一次的字节也常碰巧对上：最佳候选已经涨过好几次时，
      // 只变过一次的不算竞争者。
      const minIncreases = Math.min(2, Math.max(1, best.increases))
      const fullMatches = candidates.filter((candidate) => (
        candidate.labelsMatched === candidate.labelsTotal && (best.increases < 1 || (candidate.increases >= minIncreases && candidate.likeness >= 30))
      ))
      // 「近似孪生」：最高分常常比当前分晚一帧才更新（超级马里奥实测如此），两条序列不完全相同，
      // 但再确认多少次都分不开，只有 Game Over 后新开一局（当前分归零、最高分不动）才行。
      const seriesOf = new Map(fields.map(({ rep }) => [rawKey(rep.raw), rep.stats.values]))
      const nearTwin = (other: ScanCandidate) => {
        if (other.resets !== best.resets) return false
        const a = seriesOf.get(best.key)
        const b = seriesOf.get(other.key)
        if (!a || !b) return false
        let both = 0
        let equal = 0
        for (let i = 0; i < a.length; i += 1) {
          if (a[i] < 0 || b[i] < 0) continue
          both += 1
          if (a[i] === b[i]) equal += 1
        }
        return both >= 4 && equal / both >= NEAR_TWIN_RATIO
      }
      let competitors = fullMatches.filter((candidate) => candidate !== best)
      let nearTwins = competitors.filter(nearTwin)
      // 近似孪生里先变的那个才是当前分：最高分是跟着当前分走的。能分出先后就换成领先的那个。
      const leads = (x: ScanCandidate, y: ScanCandidate) => {
        const a = seriesOf.get(x.key)
        const b = seriesOf.get(y.key)
        if (!a || !b) return false
        for (let i = 0; i < a.length; i += 1) {
          if (a[i] >= 0 && b[i] >= 0 && a[i] !== b[i]) return a[i] > b[i]
        }
        return false
      }
      const leader = nearTwins.find((candidate) => leads(candidate, best!))
      if (leader) {
        candidates.splice(candidates.indexOf(leader), 1)
        candidates.unshift(leader)
        best = leader
        competitors = fullMatches.filter((candidate) => candidate !== best)
        nearTwins = competitors.filter(nearTwin)
      }
      const twinRisk = (best.twins > 0 || nearTwins.length > 0) && best.resets === 0
      if (twinRisk) issues.push('twins')
      if (competitors.length > nearTwins.length) issues.push('many-candidates')
      if (best.increases < 1) issues.push('need-score-change')
      if (best.likeness < 50) issues.push('weak-trend')
      if (best.encodingAmbiguous) issues.push('ambiguous-encoding')
      const unique = competitors.length === nearTwins.length && !twinRisk && !best.encodingAmbiguous && best.increases >= 1
      if (unique && distinctLabels >= 2) confidence = 'high'
      else if (unique && best.likeness >= 60 && best.increases >= 2) confidence = 'medium'
    }
    return {
      frames: frames.length,
      labels: labeled.length,
      distinctLabels,
      mode,
      candidates: candidates.slice(0, MAX_REPORTED),
      best,
      confidence: best ? confidence : 'none',
      issues,
      truncated,
    }
  }

  // ── 内部 ─────────────────────────────────────────────────────────────────

  /** 参与时间序列的帧：均匀抽样最多 96 帧，标记帧必须在内。 */
  private seriesFrameIndexes(labeledIndexes: number[]): number[] {
    const count = this.frames.length
    const picked = new Set<number>(labeledIndexes)
    const slots = Math.min(count, MAX_SERIES_FRAMES)
    for (let slot = 0; slot < slots; slot += 1) {
      picked.add(Math.round(slot * (count - 1) / Math.max(1, slots - 1)))
    }
    return [...picked].sort((a, b) => a - b)
  }

  /** 标记帧和它之前 2.5 秒内最多两帧（输入有延迟时分数可能已经又变了）。 */
  private toleranceFrames(index: number): Frame[] {
    const at = this.frames[index].atMs
    const picked = [this.frames[index]]
    for (let i = index - 1; i >= 0 && picked.length < 3 && at - this.frames[i].atMs <= LABEL_TOLERANCE_MS; i -= 1) {
      if (at - this.frames[i].atMs >= (picked.length * LABEL_TOLERANCE_MS) / 3) picked.push(this.frames[i])
    }
    return picked
  }

  private searchLabel(frames: Frame[], value: number): { candidates: RawCandidate[]; truncated: boolean } {
    const out: RawCandidate[] = []
    const seen = new Set<string>()
    let truncated = false
    for (const frame of frames) for (const [region, buf] of Object.entries(frame.regions) as Array<[ScoreRegion, Uint8Array]>) {
      for (let enc = 0; enc < ENCODINGS.length; enc += 1) {
        for (const m of MULTIPLIERS) {
          if (value % m !== 0) continue
          const stored = value / m
          const pattern = minimalPattern(stored, enc)
          if (!pattern) continue
          const hits = findPattern(buf, pattern, MAX_PATTERN_HITS)
          if (hits.truncated) truncated = true
          for (const position of hits.positions) {
            // 往高位一侧吞掉“前导 0”字节，得到同一位置的各种宽度。
            let start = position
            let width = pattern.length
            for (;;) {
              const candidate: RawCandidate = { region, start, width, enc, m }
              const key = rawKey(candidate)
              if (!seen.has(key)) {
                seen.add(key)
                out.push(candidate)
                if (out.length >= MAX_RAW_CANDIDATES) return { candidates: out, truncated: true }
              }
              if (width >= MAX_WIDTH[enc]) break
              if (HIGH_AT_START[enc]) {
                if (start === 0 || buf[start - 1] !== PAD_BYTE[enc]) break
                start -= 1
              } else {
                if (start + width >= buf.length || buf[start + width] !== PAD_BYTE[enc]) break
              }
              width += 1
            }
          }
        }
      }
    }
    return { candidates: out, truncated }
  }

  private matchesLabel(candidate: RawCandidate, index: number, value: number): boolean {
    const frames = this.frames
    const at = frames[index].atMs
    for (let i = index; i >= 0 && at - frames[i].atMs <= LABEL_TOLERANCE_MS; i -= 1) {
      const buf = frames[i].regions[candidate.region]
      if (!buf) continue
      const raw = decodeAt(buf, candidate.start, candidate.width, candidate.enc)
      if (raw >= 0 && raw * candidate.m === value) return true
    }
    return false
  }

  /** 标记帧上按编码自然位数渲染（用于和输入的画面写法逐字比较）。 */
  private renderAt(candidate: RawCandidate, index: number, displayDigits: number | null): string | null {
    const at = this.frames[index].atMs
    const label = this.frames[index].label
    for (let i = index; i >= 0 && at - this.frames[i].atMs <= LABEL_TOLERANCE_MS; i -= 1) {
      const buf = this.frames[i].regions[candidate.region]
      if (!buf) continue
      const raw = decodeAt(buf, candidate.start, candidate.width, candidate.enc)
      if (raw < 0 || (label && raw * candidate.m !== label.value)) continue
      return formatScoreDisplay(String(raw * candidate.m), {
        encoding: ENCODINGS[candidate.enc],
        byteOffsets: Array.from({ length: candidate.width }),
        scoreMultiplier: candidate.m,
        displayDigits,
      })
    }
    return null
  }

  private unsupervisedCandidates(seriesFrames: number[]): RawCandidate[] {
    const out: RawCandidate[] = []
    // 合法性只看最近的抽样帧：开机时还没清零的垃圾字节不该把真正的分数字段永久排除。
    const recent = seriesFrames.slice(-64).map((index) => this.frames[index])
    for (const [region, track] of this.tracks) {
      const { size, changed, changes } = track
      const bufs = recent.map((frame) => frame.regions[region]).filter((buf): buf is Uint8Array => Boolean(buf))
      if (bufs.length < 2) continue
      const digitOk = new Uint8Array(size).fill(1)
      const bcdOk = new Uint8Array(size).fill(1)
      const asciiOk = new Uint8Array(size).fill(1)
      for (const buf of bufs) {
        for (let i = 0; i < size; i += 1) {
          const b = buf[i]
          if (b > 9) digitOk[i] = 0
          if ((b >>> 4) > 9 || (b & 15) > 9) bcdOk[i] = 0
          if (b < 0x30 || b > 0x39) asciiOk[i] = 0
        }
      }
      // 每帧都变的字节（帧计数器、随机数）不可能是分数的最低位。
      const frameLimit = Math.max(3, Math.floor(this.frames.length * 0.9))
      const lively = (i: number) => changed[i] === 1 && changes[i] < frameLimit
      const okFor = (enc: number) => enc === ENC.DIG_BE || enc === ENC.DIG_LE ? digitOk : enc === ENC.ASCII ? asciiOk : bcdOk
      for (let start = 0; start < size; start += 1) {
        for (let enc = 0; enc < ENCODINGS.length; enc += 1) {
          const binary = !isDecimalEncoding(enc)
          const minWidth = binary ? 2 : enc === ENC.DIG_BE || enc === ENC.DIG_LE || enc === ENC.ASCII ? 2 : 1
          const ok = binary ? null : okFor(enc)
          if (ok && !ok[start]) continue
          let hasLively = false
          for (let width = 1; width <= MAX_WIDTH[enc] && start + width <= size; width += 1) {
            const last = start + width - 1
            if (ok && !ok[last]) break
            if (lively(last) || (width === 1 && lively(start))) hasLively = true
            if (width < minWidth || !hasLively) continue
            if (binary) {
              // 二进制分数的最低字节一定在变；只取最低字节活跃的窗口，避免候选爆炸。
              const lowByte = enc === ENC.BIN_LE ? start : last
              if (!lively(lowByte)) continue
            }
            for (const m of [1]) out.push({ region, start, width, enc, m })
            if (out.length >= MAX_RAW_CANDIDATES) return out
          }
        }
      }
    }
    return out
  }

  private seriesStats(candidate: RawCandidate, indexes: number[]): SeriesStats | null {
    const values: number[] = []
    const times: number[] = []
    let started = false
    for (const index of indexes) {
      times.push(this.frames[index].atMs)
      const buf = this.frames[index].regions[candidate.region]
      const raw = buf ? decodeAt(buf, candidate.start, candidate.width, candidate.enc) : -1
      if (raw < 0) {
        // 开机前的垃圾字节允许；一旦合法过又变回非法，说明这几个字节不是一直存分数。
        if (started) return null
        values.push(-1)
        continue
      }
      started = true
      values.push(raw * candidate.m)
    }
    const validTimes = times.filter((_, index) => values[index] >= 0)
    const valid = values.filter((value) => value >= 0)
    if (valid.length < 2) return null
    const changeTimes: number[] = []
    let increases = 0
    let resets = 0
    let badDecreases = 0
    let changes = 0
    let stepGcd = 0
    let max = 0
    const distinct = new Set<number>()
    for (let i = 0; i < valid.length; i += 1) {
      const value = valid[i]
      distinct.add(value)
      if (value > max) max = value
      if (i === 0) continue
      const before = valid[i - 1]
      if (value === before) continue
      changes += 1
      changeTimes.push(validTimes[i])
      if (value > before) {
        increases += 1
        stepGcd = gcd(stepGcd, value - before)
      } else if (value <= Math.floor(before / 4)) {
        resets += 1
      } else {
        badDecreases += 1
      }
    }
    const changeRatio = changes / Math.max(1, valid.length - 1)
    let likeness = 0
    if (increases > 0 && badDecreases <= Math.max(1, Math.floor(increases / 4)) && changeRatio <= 0.92) {
      likeness += isDecimalEncoding(candidate.enc) ? 22 : 6
      likeness += Math.min(increases, 5) * 6
      if (increases >= 2) likeness += stepGcd >= 100 ? 20 : stepGcd >= 10 ? 16 : stepGcd >= 5 ? 9 : 0
      likeness += badDecreases === 0 ? 14 : 4
      likeness += changeRatio <= 0.5 ? 10 : changeRatio <= 0.8 ? 5 : 0
      if (max >= 100) likeness += 4
      // 每次只 +1 的通常是金币、命数、计时器；分数很少按 1 分计。
      if (increases >= 3 && stepGcd === 1) likeness -= 15
      // 分数只在 Game Over / 重开时归零；一段录制里归零好几次的是音效、动画计数这类循环量。
      // 涨过三次以上时容忍一次归零（录制中途真的重开了一局）。
      const extraResets = increases >= 3 ? Math.max(0, resets - 1) : resets
      if (extraResets > 0) likeness -= Math.min(45, extraResets * 15)
      // 间隔几乎完全均匀的变化是时钟，不是得分事件。
      if (changeTimes.length >= 5) {
        const gaps = changeTimes.slice(1).map((time, index) => time - changeTimes[index])
        const mean = gaps.reduce((sum, gap) => sum + gap, 0) / gaps.length
        const spread = Math.sqrt(gaps.reduce((sum, gap) => sum + (gap - mean) ** 2, 0) / gaps.length)
        if (mean > 0 && spread / mean < 0.2) likeness -= 20
      }
      likeness = Math.max(0, Math.min(100, likeness))
    }
    return {
      values,
      increases,
      resets,
      badDecreases,
      distinct: distinct.size,
      stepGcd,
      changeRatio,
      max,
      likeness,
      signature: values.join(','),
    }
  }

  /** 同一条时间序列里，活跃字节相交的读法属于同一个字段。 */
  private splitFields<T extends { raw: RawCandidate }>(group: T[]): T[][] {
    const activeSets = group.map(({ raw }) => {
      const track = this.tracks.get(raw.region)
      const active: number[] = []
      for (let i = raw.start; i < raw.start + raw.width; i += 1) if (track?.changed[i]) active.push(i)
      return { region: raw.region, active }
    })
    const parent = group.map((_, index) => index)
    const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])))
    const byByte = new Map<string, number>()
    activeSets.forEach(({ region, active }, index) => {
      // 一个活跃字节都没有的读法（极少见）自成一个字段。
      for (const offset of active) {
        const key = `${region}:${offset}`
        const owner = byByte.get(key)
        if (owner === undefined) byByte.set(key, index)
        else parent[find(index)] = find(owner)
      }
    })
    const buckets = new Map<number, T[]>()
    group.forEach((item, index) => {
      const root = find(index)
      const list = buckets.get(root) ?? []
      list.push(item)
      buckets.set(root, list)
    })
    return [...buckets.values()]
  }

  /**
   * 低位一端连续多少个字节在整段记录里从没变过。分数的个位、十位常年是 0 很正常（多 1 个），
   * 再多就多半是把相邻字段（另一位玩家的分数、最高分）的 0 借来当成了“末尾的 0”。
   */
  /**
   * 同一块内存换个窗口、换种编码读，数值序列就不一样，会被当成好几个「字段」：一个金币计数能占满候选列表。
   * 按排好的顺序，凡是变化过的字节已经被更靠前的候选用过，就是同一个物理字段的另一种读法，去掉。
   * 孪生字段（当前分 / 最高分）的活跃字节互不相交，不受影响。
   */
  private dedupeByActiveBytes(ranked: ScanCandidate[]): ScanCandidate[] {
    const used = new Set<string>()
    const kept: ScanCandidate[] = []
    for (const candidate of ranked) {
      const changed = this.tracks.get(candidate.region)?.changed
      const active = candidate.byteOffsets.filter((offset) => changed?.[offset]).map((offset) => `${candidate.region}:${offset}`)
      if (active.some((key) => used.has(key))) continue
      for (const key of active) used.add(key)
      kept.push(candidate)
    }
    return kept
  }

  private lowInactive(candidate: RawCandidate): number {
    const track = this.tracks.get(candidate.region)
    if (!track) return 0
    let count = 0
    for (let k = 0; k < candidate.width; k += 1) {
      const offset = HIGH_AT_START[candidate.enc] ? candidate.start + candidate.width - 1 - k : candidate.start + k
      if (track.changed[offset]) break
      count += 1
    }
    return count
  }

  private toCandidate(
    item: Scored,
    labelsTotal: number,
    variants: number,
    twins: number,
    encodingAmbiguous = false,
  ): ScanCandidate {
    const { raw, stats } = item
    const regionSize = this.tracks.get(raw.region)?.size ?? 0
    const candidate: ScanCandidate = {
      key: rawKey(raw),
      region: raw.region,
      regionSize,
      byteOffsets: Array.from({ length: raw.width }, (_, index) => raw.start + index),
      encoding: ENCODINGS[raw.enc],
      scoreMultiplier: raw.m,
      displayDigits: item.displayDigits,
      latest: null,
      labelsMatched: labelsTotal,
      labelsTotal,
      displayExact: item.displayExact,
      increases: stats.increases,
      resets: stats.resets,
      distinctValues: stats.distinct,
      likeness: stats.likeness,
      twins,
      variants,
      encodingAmbiguous,
    }
    candidate.latest = this.latest(candidate)
    return candidate
  }
}

/** 输入里带前导 0（比如 001200）时，说明画面固定显示这么多位。 */
function inferDisplayDigits(labels: ScanLabel[]): number | null {
  if (!labels.length) return null
  const lengths = new Set(labels.map((label) => label.display.length))
  const padded = labels.some((label) => label.display.length > 1 && label.display.startsWith('0'))
  if (padded && lengths.size === 1) return labels[0].display.length
  return null
}

/** 读法能不能装下画面那么多位数字；装不下的读法迟早会溢出读错。 */
function capacityFits(candidate: RawCandidate, displayDigits: number | null): boolean {
  if (displayDigits === null) return true
  const zeros = Math.round(Math.log10(candidate.m))
  if (isDecimalEncoding(candidate.enc)) {
    const digits = candidate.enc <= ENC.DIG_LE || candidate.enc === ENC.ASCII ? candidate.width : candidate.width * 2
    return digits + zeros >= displayDigits
  }
  return candidate.width * Math.log10(256) + zeros >= displayDigits - 0.0001
}


/**
 * 二进制分数在画面位数未知时，按平台常见的整数宽度取：32 位机（GBA、68000 街机）多用 4 字节，
 * SNES 常见 24 位，NES 少见二进制、多为 2～3 字节。只在这些高位字节一直是 0 时才会走到这里。
 */
const PREFERRED_BINARY_WIDTH: Record<ScorePlatform, number> = { nes: 3, snes: 3, gba: 4, arcade: 4 }

type Scored = { raw: RawCandidate; stats: SeriesStats; displayExact: boolean; displayDigits: number | null; lowInactive: number; lowExtra: number }

/**
 * 画面末尾的 0 是「固定显示的字形」还是「内存里一直为 0 的字节」，光看数据分不出来，只能按先验取舍：
 *   - 末尾固定显示一个 0 很常见（超级马里奥：内存存 6 位，画面再补一个 0）→ 代价最小；
 *   - 低位一直没变的字节可能是真分数位（十位一直是 0），也可能是隔壁变量（超级马里奥 $07E3 是路易吉的分数，
 *     单人游戏永远是 0，双人模式一动就把读数搅乱）→ 每个数字位代价比第一个固定 0 高；
 *   - 第二、第三个固定 0 越来越少见，代价逐级加大。
 * 实测与回归里的两种陷阱（借隔壁常 0 字节当个位、把一直为 0 的十位当固定字形）都靠这张表取对。
 */
const FIXED_ZERO_COST = [0, 1, 3.5, 6]

function trailingCost(item: Scored): number {
  const zeros = Math.round(Math.log10(item.raw.m))
  const digitsPerByte = isPackedBcd(item.raw.enc) ? 2 : 1
  return (FIXED_ZERO_COST[zeros] ?? 9) + 2 * item.lowInactive * digitsPerByte
}

function isDigitPerByte(enc: number): boolean {
  return enc === ENC.DIG_BE || enc === ENC.DIG_LE
}

function isPackedBcd(enc: number): boolean {
  return enc >= ENC.BCD_BE_HI && enc <= ENC.BCD_LE_LO
}

/** 十进制读法最多能表示几位（含倍率补的 0）。 */
function capacityDigits(raw: RawCandidate): number {
  const zeros = Math.round(Math.log10(raw.m))
  if (!isDecimalEncoding(raw.enc)) return raw.width * Math.log10(256) + zeros
  return (raw.enc <= ENC.DIG_LE || raw.enc === ENC.ASCII ? raw.width : raw.width * 2) + zeros
}

/**
 * 同一字段的多种读法里挑一个：
 *   画面写法逐字一致 > 低位没有借来的 0 > 装得下画面位数（未知时按至少 6 位、比已见最大值多 2 位估）>
 *   （二进制）平台常见宽度 > 倍率小（读的真实位数多）> 宽度小（少读相邻变量）> 地址低。
 */
function pickRepresentative(members: Scored[], displayDigits: number | null, platform: ScorePlatform): Scored {
  const fits = members.filter((member) => capacityFits(member.raw, displayDigits))
  const pool = fits.length ? fits : members
  const preferred = PREFERRED_BINARY_WIDTH[platform]
  const observedDigits = String(Math.max(0, ...pool.map((member) => member.stats.max))).length
  const target = Math.min(10, Math.max(6, observedDigits + 2))
  const capacityMiss = (item: Scored) => {
    if (displayDigits !== null) return 0
    if (!isDecimalEncoding(item.raw.enc)) return Math.abs(item.raw.width - preferred)
    const capacity = capacityDigits(item.raw)
    // 装不下目标位数的排后面；装得下的取最贴近目标的那个。
    return capacity >= target ? capacity - target : 100 + target - capacity
  }
  return [...pool].sort((a, b) => (
    Number(b.displayExact) - Number(a.displayExact) ||
    // 没有确认过分数时（displayDigits 为空）先按「装得下几位」挑：丢掉一直为 0 的十位会把 100 分一步
    // 变成 +1 一步，看起来就像金币计数了。有确认时 capacityMiss 恒为 0，由 trailingCost 决定。
    capacityMiss(a) - capacityMiss(b) ||
    trailingCost(a) - trailingCost(b) ||
    // 同一字段两种十进制读法都对得上时，字节一直落在 0–9 更像「每字节一位数」（超级马里奥就是这样），
    // 而不是每个 BCD 字节的高半字节恰好都是 0。真分歧要等下一个分数来裁决（encodingAmbiguous）。
    Number(isDigitPerByte(b.raw.enc)) - Number(isDigitPerByte(a.raw.enc)) ||
    compareCandidates(a, b)
  ))[0]
}

function compareCandidates(a: Scored, b: Scored): number {
  return Number(b.displayExact) - Number(a.displayExact) ||
    a.lowExtra - b.lowExtra ||
    b.stats.resets - a.stats.resets ||
    b.stats.likeness - a.stats.likeness ||
    a.raw.m - b.raw.m ||
    a.raw.width - b.raw.width ||
    Number(isDecimalEncoding(b.raw.enc)) - Number(isDecimalEncoding(a.raw.enc)) ||
    a.raw.start - b.raw.start
}

/** 在一段内存里找所有出现位置；超过上限就截断（说明这个分数太常见，需要更多标记）。 */
function findPattern(buf: Uint8Array, pattern: number[], limit: number): { positions: number[]; truncated: boolean } {
  const positions: number[] = []
  const length = pattern.length
  const end = buf.length - length
  // 先比较模式里的非零字节：内存大部分是 0，从 0 开始比会白白比对几十万次。
  let pivot = 0
  for (let i = 0; i < length; i += 1) if (pattern[i] !== 0) { pivot = i; break }
  const pivotByte = pattern[pivot]
  outer: for (let p = 0; p <= end; p += 1) {
    if (buf[p + pivot] !== pivotByte) continue
    for (let k = 0; k < length; k += 1) if (buf[p + k] !== pattern[k]) continue outer
    positions.push(p)
    if (positions.length >= limit) return { positions, truncated: true }
  }
  return { positions, truncated: false }
}

/** 把扫描结果转成可保存的 profile 输入（地址、编码、倍率、区域大小都由扫描结果给出）。 */
export function candidateProfileInput(
  candidate: ScanCandidate,
  options: { gameSlug: string; platform: ScorePlatform; romSha256: string | null; version: string },
) {
  return {
    gameSlug: options.gameSlug,
    platform: options.platform,
    romSha256: options.romSha256,
    version: options.version,
    region: candidate.region,
    regionSize: candidate.regionSize,
    byteOffsets: candidate.byteOffsets,
    encoding: candidate.encoding,
    ...(candidate.scoreMultiplier > 1 ? { scoreMultiplier: candidate.scoreMultiplier } : {}),
    ...(candidate.displayDigits ? { displayDigits: candidate.displayDigits } : {}),
  }
}
