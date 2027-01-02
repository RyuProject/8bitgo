import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Button } from '@/components/ui/Button'
import { EmulatorPlayer } from '@/emulator/PlayerChunk'
import { platformMap } from '@/data/platforms'
import { lockBodyScroll } from '@/lib/scrollLock'
import { api } from '@/services/api'
import { forgetScoreBoardConfigured } from '@/services/scoreBoard'
import { usePlatformBiosUrl } from '@/services/platformBios'
import type { RuntimeHandle } from '@/emulator/types'
import type { Game } from '@/types'
import { candidateProfileInput, type ScanCandidate, type ScanIssue, type ScanResult, type ScanWrite } from '@/emulator/scoreScan'
import { probeScore, scoreWrites } from '@/emulator/scoreProbe'
import type { ScoreWrites } from '@/emulator/scoreMemory'
import type { ScoreScanLabelInfo, ScoreScanRequest, ScoreScanResponse } from '@/emulator/scoreScanWorker'
import {
  decodeScore,
  normalizeScoreProfile,
  serializeScoreProfile,
  type DecodedScore,
  type ScorePlatform,
  type ScoreProfile,
  type ScoreProfileInput,
  type ScoreRegion,
} from '../../shared/score-profile.js'
import { describeScoreEncoding, formatScoreAddress, SCORE_PLATFORM_LABEL } from './scoreProfileFormat'

/**
 * 分数智能识别工作台。
 *
 * 旧流程是「每次分数变了手动输入 → 读一份 RAM → 至少三个不同分数 → 下载 JSON → 拖进助手 →
 * 复制代码进仓库 → 发版」。现在：
 *   - 开局后每 0.3 秒自动取一份内存快照，交给 Worker 持续分析；
 *   - 不输入分数时按「像不像分数」（只增不减、变化稀少、步长整齐）自动猜，候选旁边实时显示当前值；
 *   - 管理员看到某个候选的值和画面一致，点它下面的确认按钮即可，不用打字（按钮上写着读数，防止点错）；
 *     也可以在输入框里敲一次画面分数（输入时游戏自动暂停，画面和内存对得上）；
 *   - 一个分数标记 + 分数变过一次通常就能定位；遇到「当前分和最高分一直相等」会提示重开一局；
 *   - 候选读数分叉时直接列出来二选一；也可以点「试写验证」往候选地址写一个多位数，看画面跟不跟着变，
 *     一次就能分清最高分和字节顺序，不用等 Game Over 或打到一万分；
 *   - 「保存并启用」直接写进数据库，玩家下次打开分数榜就生效。
 */

const SAMPLE_INTERVAL_MS = 300
const ANALYZE_INTERVAL_MS = 1500
/** Worker 里所有快照合计的内存上限：GBA 一帧 288KB，48MB 约 170 帧后开始均匀抽稀早期帧。 */
const SCAN_MAX_BYTES = 48 * 1024 * 1024

export interface ScoreRomChoice {
  key: string
  label: string
  url: string
}

export interface AdminScoreView {
  game: { slug: string; platform: ScorePlatform }
  profiles: Array<{
    romSha256: string | null
    valid: boolean
    profile: ScoreProfileInput | null
    updatedBy: string | null
    updatedAt: string | null
  }>
  builtin: ScoreProfileInput[]
  entryCounts: Array<{ romSha256: string; count: number }>
}

const ISSUE_TEXT: Record<ScanIssue, string> = {
  'need-frames': '正在采集内存，开始玩就行。',
  'need-label': '在下面输入一次画面上的分数，或在读数和画面一致的候选上点确认。',
  'need-score-change': '还需要分数变化一次：继续玩到分数变了，再确认一次新分数。',
  'ambiguous-encoding': '分数的存法还有两种可能（每字节一位数 / 压缩 BCD）。等分数里出现相邻的两个非零数字（比如 1250）再确认一次，或点「试写验证」，就能分清。',
  'ambiguous-order': '确认过的分数还太小，分不清高位和低位的字节顺序，现在保存以后可能读错。等分数多进一位（比如从几千涨到一万以上）再确认一次；不想等就点「试写验证」。',
  twins: '有字段和它一直同步（通常是当前分和最高分）。Game Over 后重开一局，分数归零时两者就分开了；不想等就点「试写验证」。',
  'many-candidates': '还有多个候选对得上，继续玩，等分数变了再确认一次。',
  'no-match': '没有地址能对上你输入的分数。核对一下：画面末尾固定的 0 也要照写，开头的 0 写不写都行。',
  'label-conflict': '有一次确认对不上，下面是最接近的候选，仅供对照。敲错了就点那个数字旁边的 × 删掉再确认。',
  'weak-trend': '这只是按变化规律猜的，把握不大，确认一次画面分数会准得多。',
}

const CONFIDENCE_TEXT: Record<ScanResult['confidence'], { label: string; tone: string }> = {
  high: { label: '已确定', tone: 'bg-brand-soft text-brand-hover' },
  medium: { label: '基本确定', tone: 'bg-brand-soft text-brand-hover' },
  low: { label: '还在猜', tone: 'bg-coin-soft text-fg' },
  none: { label: '没有结果', tone: 'bg-surface-2 text-muted' },
}

function useScanWorker(platform: ScorePlatform) {
  const workerRef = useRef<Worker | null>(null)
  const [frames, setFrames] = useState(0)
  const [labels, setLabels] = useState<ScoreScanLabelInfo[]>([])
  const [result, setResult] = useState<ScanResult | null>(null)
  const [analysisMs, setAnalysisMs] = useState(0)
  const [layoutChanged, setLayoutChanged] = useState(0)
  const [error, setError] = useState('')
  const busyRef = useRef(false)
  const dirtyRef = useRef(false)
  const nextIdRef = useRef(1)

  const post = useCallback((message: ScoreScanRequest, transfer: Transferable[] = []) => {
    workerRef.current?.postMessage(message, transfer)
  }, [])

  const reset = useCallback(() => {
    post({ type: 'reset' })
    setFrames(0)
    setLabels([])
    setResult(null)
    dirtyRef.current = false
  }, [post])

  useEffect(() => {
    const worker = new Worker(new URL('../emulator/scoreScanWorker.ts', import.meta.url), { type: 'module' })
    workerRef.current = worker
    worker.onmessage = (event: MessageEvent<ScoreScanResponse>) => {
      const message = event.data
      if (message.type === 'frame') {
        if (!message.ok) {
          // 内存布局变了（换了 ROM、核心或街机存档大小）：旧帧不能和新帧比，整组重来。
          worker.postMessage({ type: 'reset' } satisfies ScoreScanRequest)
          setResult(null)
          setLabels([])
          setFrames(0)
          setLayoutChanged((count) => count + 1)
          return
        }
        setFrames(message.frames)
        dirtyRef.current = true
      } else if (message.type === 'labels') {
        setLabels(message.labels)
        dirtyRef.current = true
      } else if (message.type === 'result') {
        busyRef.current = false
        setResult(message.result)
        setLabels(message.labels)
        setAnalysisMs(message.ms)
      } else if (message.type === 'error') {
        busyRef.current = false
        setError(message.message)
      }
    }
    worker.onerror = (event) => {
      busyRef.current = false
      setError(event.message || '分析线程出错')
    }
    worker.postMessage({ type: 'init', platform, maxBytes: SCAN_MAX_BYTES } satisfies ScoreScanRequest)
    const timer = window.setInterval(() => {
      if (busyRef.current || !dirtyRef.current) return
      busyRef.current = true
      dirtyRef.current = false
      worker.postMessage({ type: 'analyze', id: nextIdRef.current++ } satisfies ScoreScanRequest)
    }, ANALYZE_INTERVAL_MS)
    return () => {
      window.clearInterval(timer)
      worker.terminate()
      workerRef.current = null
    }
  }, [platform])

  return { post, reset, frames, labels, result, analysisMs, layoutChanged, error }
}

/** 一次进行中的试写。 */
interface Probe {
  profile: ScoreProfile
  value: number
  before: number
  /** 写之前那几个字节的原值，还原用。 */
  original: ScoreWrites
  /** check：等管理员看画面；done：已经确认过，只剩还原。 */
  phase: 'writing' | 'check' | 'done'
}

/** 读档异步生效，给核心这么久；超时说明没接受，或者游戏马上把它改回去了。 */
const PROBE_SETTLE_MS = 2500

function profileForCandidate(candidate: ScanCandidate, platform: ScorePlatform, gameSlug: string) {
  return normalizeScoreProfile(candidateProfileInput(candidate, { gameSlug, platform, romSha256: null, version: 'preview' }))
}

function shortHash(hash: string | null | undefined) {
  return hash ? `${hash.slice(0, 12)}…` : '所有 ROM 版本'
}

export function ScoreWorkbenchModal({
  game,
  gameName,
  romChoices,
  onClose,
  onSaved,
}: {
  game: Game
  gameName: string
  romChoices: readonly ScoreRomChoice[]
  onClose: () => void
  onSaved: (view: AdminScoreView) => void
}) {
  const [romKey, setRomKey] = useState(romChoices[0]?.key ?? '')
  const rom = romChoices.find((choice) => choice.key === romKey) ?? romChoices[0]
  const dialogRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const unlock = lockBodyScroll()
    const focusTimer = window.setTimeout(() => closeRef.current?.focus(), 0)
    const onKeyDown = (event: KeyboardEvent) => {
      // Esc 也是很多游戏的按键；只有焦点不在模拟器里时才当关闭。
      if (event.key === 'Escape' && !(document.activeElement instanceof HTMLIFrameElement)) {
        event.preventDefault()
        onClose()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      unlock()
      window.clearTimeout(focusTimer)
      document.removeEventListener('keydown', onKeyDown)
      if (previous?.isConnected) previous.focus()
    }
  }, [onClose])

  if (!rom || typeof document === 'undefined') return null

  return createPortal(
    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-black/75 p-1.5 backdrop-blur-sm sm:p-3">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="score-workbench-title"
        tabIndex={-1}
        className="flex max-h-[98dvh] w-full max-w-[1740px] flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-2xl"
      >
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3 sm:px-5">
          <div className="min-w-0">
            <h2 id="score-workbench-title" className="truncate text-base font-bold text-fg">
              {gameName} · {SCORE_PLATFORM_LABEL[game.platform as ScorePlatform]} 分数识别
            </h2>
            <p className="mt-0.5 truncate text-xs text-muted">{game.slug} · {rom.label}</p>
          </div>
          <div className="flex min-w-0 items-center gap-2">
            {romChoices.length > 1 && (
              <select
                value={rom.key}
                onChange={(event) => setRomKey(event.target.value)}
                aria-label="选择识别用的 ROM 版本"
                className="h-9 max-w-[min(48vw,18rem)] rounded-lg border border-line bg-bg px-2 text-xs text-fg"
              >
                {romChoices.map((choice) => <option key={choice.key} value={choice.key}>{choice.label}</option>)}
              </select>
            )}
            <button
              ref={closeRef}
              type="button"
              onClick={onClose}
              aria-label="关闭分数识别"
              className="grid h-9 w-9 shrink-0 place-items-center rounded-lg text-muted transition hover:bg-surface-2 hover:text-fg"
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          </div>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <ScoreWorkbench key={rom.key} game={game} gameName={gameName} rom={rom} onSaved={onSaved} />
        </div>
      </div>
    </div>,
    document.body,
  )
}

function ScoreWorkbench({
  game,
  gameName,
  rom,
  onSaved,
}: {
  game: Game
  gameName: string
  rom: ScoreRomChoice
  onSaved: (view: AdminScoreView) => void
}) {
  const platform = game.platform as ScorePlatform
  const biosUrl = usePlatformBiosUrl(platform)
  const scan = useScanWorker(platform)
  const { post, reset } = scan
  const [handle, setHandle] = useState<RuntimeHandle | null>(null)
  const lastHandleRef = useRef<RuntimeHandle | null>(null)
  const startedAtRef = useRef(0)
  const pausedRef = useRef(false)
  const [romSha256, setRomSha256] = useState<string | null>(null)
  const [scoreInput, setScoreInput] = useState('')
  const [inputError, setInputError] = useState('')
  const [selectedKey, setSelectedKey] = useState('')
  const [live, setLive] = useState<DecodedScore | null>(null)
  const [scope, setScope] = useState<'all' | 'rom'>('all')
  const [clearEntries, setClearEntries] = useState(false)
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveMessage, setSaveMessage] = useState('')
  const [saveError, setSaveError] = useState('')
  const scoreMemory = handle?.scoreMemory ?? null
  const [probe, setProbe] = useState<Probe | null>(null)
  const [probeLive, setProbeLive] = useState<string | null>(null)
  const [probeMessage, setProbeMessage] = useState('')
  const probeRef = useRef<Probe | null>(null)
  const pokingRef = useRef(false)
  const updateProbe = useCallback((next: Probe | null) => {
    probeRef.current = next
    setProbe(next)
    setProbeLive(next ? String(next.value) : null)
  }, [])

  const onRuntimeHandleChange = useCallback((next: RuntimeHandle | null) => {
    if (next && lastHandleRef.current !== next) {
      // 新句柄 = 新开的一局（换语言、重开、读档重启）：旧局的内存不能和新局混着比。
      if (lastHandleRef.current) reset()
      lastHandleRef.current = next
      startedAtRef.current = performance.now()
      setRomSha256(null)
      updateProbe(null)
      setProbeMessage('')
    }
    setHandle(next)
  }, [reset, updateProbe])

  useEffect(() => {
    if (!scoreMemory) return
    let active = true
    let timer = 0
    let tries = 0
    // 句柄可能早于 ROM 读完就交出来（jsnes 在拿到 ROM 字节前就建好了），首次算不出时隔几秒再试。
    const attempt = () => {
      tries += 1
      void scoreMemory.romSha256(true).catch(() => null).then((hash) => {
        if (!active) return
        if (hash) setRomSha256(hash)
        else if (tries < 10) timer = window.setTimeout(attempt, 2000)
      })
    }
    attempt()
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [scoreMemory])

  const results = scan.result
  const candidates = useMemo(() => results?.candidates ?? [], [results])
  const selected = candidates.find((candidate) => candidate.key === selectedKey) ?? results?.best ?? null
  const selectedProfile = useMemo(
    () => (selected ? profileForCandidate(selected, platform, game.slug) : null),
    [selected, platform, game.slug],
  )
  const selectedProfileRef = useRef(selectedProfile)
  useEffect(() => {
    selectedProfileRef.current = selectedProfile
  }, [selectedProfile])

  /** 取一份快照送进 Worker；label 不为空时这一帧就是管理员确认过的画面分数。 */
  const sendFrame = useCallback((label?: string, labelValueOnly = false, written?: { regions: NonNullable<ReturnType<NonNullable<typeof scoreMemory>['snapshot']>>; write: ScanWrite }): boolean => {
    const regions = written?.regions ?? scoreMemory?.snapshot()
    if (!regions) return false
    const buffers: Partial<Record<ScoreRegion, ArrayBuffer>> = {}
    const transfer: Transferable[] = []
    for (const [region, bytes] of Object.entries(regions) as Array<[ScoreRegion, Uint8Array]>) {
      const buffer = bytes.buffer.byteLength === bytes.byteLength ? bytes.buffer : bytes.slice().buffer
      buffers[region] = buffer as ArrayBuffer
      transfer.push(buffer as ArrayBuffer)
    }
    const profile = selectedProfileRef.current
    if (profile) setLive(decodeScore(regions[profile.region], profile))
    const probing = probeRef.current
    if (probing) setProbeLive(decodeScore(regions[probing.profile.region], probing.profile)?.value ?? null)
    post({ type: 'frame', atMs: Math.round(performance.now() - startedAtRef.current), regions: buffers, label, labelValueOnly, write: written?.write }, transfer)
    return true
  }, [post, scoreMemory])

  useEffect(() => {
    if (!scoreMemory) return
    const timer = window.setInterval(() => {
      // 暂停时（管理员在输入分数）画面不动，重复帧只占内存。
      // 试写途中也不采：没标记的帧里突然跳出一个大数，会被当成真的得分。
      if (pausedRef.current || pokingRef.current || document.hidden) return
      sendFrame()
    }, SAMPLE_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [scoreMemory, sendFrame])

  const pauseGame = () => {
    if (pausedRef.current) return
    pausedRef.current = true
    handle?.setPaused?.(true)
  }
  const resumeGame = () => {
    if (!pausedRef.current) return
    pausedRef.current = false
    handle?.setPaused?.(false)
  }

  const labelWith = (display: string, valueOnly = false) => {
    const clean = display.trim().replace(/[\s,._]/g, '')
    if (!/^\d{1,15}$/.test(clean)) {
      setInputError('只填画面上的数字。')
      return false
    }
    const probing = probeRef.current
    if (probing?.phase === 'writing') return false
    if (probing?.phase === 'check' && Number(clean) === probing.before) {
      setInputError(`画面还停在试写前的 ${clean}，多半没刷新。先在游戏里再拿一次分，再看画面。`)
      return false
    }
    if (!sendFrame(clean, valueOnly)) {
      setInputError('还读不到游戏内存，等游戏开始后再试。')
      return false
    }
    setInputError('')
    if (probing?.phase === 'check') updateProbe({ ...probing, phase: 'done' })
    return true
  }

  const submitInput = () => {
    if (labelWith(scoreInput)) {
      setScoreInput('')
      resumeGame()
      handle?.focus?.()
    }
  }

  const confirmCandidate = (candidate: ScanCandidate) => {
    // 用刚取的这一帧现解，而不是上一轮分析里可能已经过时的值。
    const profile = profileForCandidate(candidate, platform, game.slug)
    const regions = scoreMemory?.snapshot()
    const decoded = profile && regions ? decodeScore(regions[profile.region], profile) : null
    if (!decoded) {
      setInputError('这个候选当前读不出数字，换一个或等画面上出现分数再点。')
      return
    }
    setSelectedKey(candidate.key)
    // 只认数值：display 里的前导 0 是按这个候选的宽度补的，当成画面写法会把宽度不同的正确读法排除掉。
    labelWith(decoded.value, true)
  }

  /** 写几个字节并等它在内存里生效；无论成没成，都把这一刻标成「试写」，免得跳变被当成得分。 */
  const pokeAndMark = async (profile: ScoreProfile, writes: ScoreWrites, value: number, before: number): Promise<boolean> => {
    if (!scoreMemory?.poke) return false
    pokingRef.current = true
    try {
      if (!(await scoreMemory.poke(profile.region, writes))) return false
      const deadline = performance.now() + PROBE_SETTLE_MS
      for (;;) {
        const regions = scoreMemory.snapshot()
        const settled = Boolean(regions) && decodeScore(regions![profile.region], profile)?.value === String(value)
        if (regions && (settled || performance.now() > deadline)) {
          sendFrame(undefined, false, { regions, write: { region: profile.region, byteOffsets: writes.map(([offset]) => offset), value, before } })
        }
        if (settled || performance.now() > deadline) return settled
        await new Promise((resolve) => window.setTimeout(resolve, 30))
      }
    } finally {
      pokingRef.current = false
    }
  }

  const startProbe = async () => {
    const profile = selectedProfile
    const regions = scoreMemory?.snapshot()
    const bytes = profile ? regions?.[profile.region] : null
    const now = profile ? decodeScore(bytes, profile) : null
    if (!profile || !bytes || !now) {
      setProbeMessage('这个候选现在读不出数字，没法试写。')
      return
    }
    const before = Number(now.value)
    const value = probeScore(before, profile)
    const writes = value === null ? null : scoreWrites(value, profile, bytes)
    if (value === null || !writes?.length) {
      setProbeMessage('这个候选装不下更大的分数，没法试写；换一个候选，或照常玩着确认。')
      return
    }
    const next: Probe = { profile, value, before, original: writes.map(([offset]) => [offset, bytes[offset]] as const), phase: 'writing' }
    updateProbe(next)
    setProbeMessage('')
    setInputError('')
    const settled = await pokeAndMark(profile, writes, value, before)
    // 等待期间换了游戏 / 重开：旧的试写作废。
    if (probeRef.current !== next) return
    if (settled) {
      updateProbe({ ...next, phase: 'check' })
      handle?.focus?.()
    } else {
      updateProbe(null)
      setProbeMessage('没写进去：核心没接受，或者游戏马上又改了回去（这一处可能只是画面用的副本）。换一个候选试，或照常玩着确认。')
    }
  }

  const restoreProbe = async (rejected = false) => {
    const current = probeRef.current
    if (!current || current.phase === 'writing') return
    if (rejected) post({ type: 'reject', region: current.profile.region, byteOffsets: current.original.map(([offset]) => offset) })
    updateProbe({ ...current, phase: 'writing' })
    const restored = await pokeAndMark(current.profile, current.original, current.before, Number(probeLive ?? current.value))
    updateProbe(null)
    setProbeMessage(rejected
      ? `已排除这个位置${restored ? '并还原' : ''}，看看剩下的候选。`
      : restored ? '已还原成试写前的分数。' : '没能还原，不影响识别；介意的话重开一局。')
  }

  const save = async () => {
    if (!selected) return
    if (scope === 'rom' && !romSha256) {
      setSaveError('还没读到 ROM 指纹，稍等一下或改成「所有 ROM 版本」。')
      return
    }
    if (results && results.confidence === 'low') {
      const open = results.issues.map((issue) => `• ${ISSUE_TEXT[issue]}`).join('\n')
      if (!window.confirm(`识别还没确定：\n${open || '• 只是按变化规律猜的。'}\n\n仍要保存吗？`)) return
    }
    if (clearEntries && !window.confirm('会删除这份布局下所有玩家已有的成绩，不能恢复。确定吗？')) return
    const version = note.trim() || [
      `智能识别 ${new Date().toLocaleDateString('sv-SE')}`,
      `${scan.labels.length} 次确认`,
      results ? CONFIDENCE_TEXT[results.confidence].label : '',
    ].filter(Boolean).join(' · ')
    const input = candidateProfileInput(selected, {
      gameSlug: game.slug,
      platform,
      romSha256: scope === 'rom' ? romSha256 : null,
      version: version.slice(0, 120),
    })
    const profile = normalizeScoreProfile(input)
    if (!profile) {
      setSaveError('这个候选生成的布局不合法。')
      return
    }
    setSaving(true)
    setSaveError('')
    setSaveMessage('')
    try {
      const view = await api.put<AdminScoreView>(
        `/api/admin/scores/${encodeURIComponent(game.slug)}`,
        { profile: serializeScoreProfile(profile), clearEntries },
        true,
      )
      forgetScoreBoardConfigured(game.slug)
      onSaved(view)
      setSaveMessage('已保存并启用：玩家下次打开分数榜就按这个地址读分。')
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  const copyJson = async () => {
    if (!selected) return
    const profile = normalizeScoreProfile(candidateProfileInput(selected, {
      gameSlug: game.slug,
      platform,
      romSha256: scope === 'rom' ? romSha256 : null,
      version: note.trim() || '内置：智能识别',
    }))
    if (!profile) return
    try {
      await navigator.clipboard.writeText(JSON.stringify(serializeScoreProfile(profile), null, 2))
      setSaveMessage('已复制 JSON（要做成内置布局时放进 shared/score-profiles.json）。')
    } catch {
      setSaveError('复制失败，浏览器不允许访问剪贴板。')
    }
  }

  const confidence = results ? CONFIDENCE_TEXT[results.confidence] : null
  const runtimeReady = Boolean(scoreMemory)
  const unsupportedRuntime = Boolean(handle && !scoreMemory)

  return (
    <main className="mx-auto max-w-[1680px] space-y-4 p-3 sm:p-5">
      <div className="grid min-w-0 gap-5 xl:grid-cols-[minmax(0,1.2fr)_minmax(380px,0.9fr)]">
        <section className="min-w-0 space-y-2">
          <div className="h-[min(70vh,780px)] min-h-[420px] overflow-hidden rounded-2xl border border-line bg-black max-sm:h-[56vh] max-sm:min-h-[320px]">
            <EmulatorPlayer
              platform={platformMap[platform]}
              runtime={game.runtime ?? undefined}
              core={game.core}
              gameName={gameName}
              romUrl={rom.url}
              biosUrl={biosUrl || undefined}
              arcadeRomData={game.arcadeRomData}
              arcadeMameDisks={game.arcadeMameDisks}
              arcadeBios={game.arcadeBios}
              arcadeNoBios={game.arcadeNoBios}
              arcadeDip={game.arcadeDip}
              arcadeButtons={game.arcadeButtons}
              autoStart
              icon={game.icon || '🎮'}
              fill
              className="h-full w-full"
              onRuntimeHandleChange={onRuntimeHandleChange}
            />
          </div>
          <ol className="grid gap-1 text-xs leading-relaxed text-muted sm:grid-cols-3">
            <li><b className="text-fg">① 正常玩</b>：内存每 0.3 秒自动采集，候选会自己冒出来。</li>
            <li><b className="text-fg">② 确认一次</b>：候选的读数和画面一致才点它；不一致就在右边敲一次画面分数。</li>
            <li><b className="text-fg">③ 再变一次</b>：分数变了再确认一次，或点「试写验证」，显示「已确定」后保存。</li>
          </ol>
        </section>

        <div className="min-w-0 space-y-4">
          <section className="rounded-2xl border border-line bg-surface p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-base font-bold text-fg">识别状态</h3>
              {confidence && <span className={`rounded-full px-2.5 py-1 text-xs font-bold ${confidence.tone}`}>{confidence.label}</span>}
            </div>
            <p className="mt-1 text-xs text-muted">
              {runtimeReady ? `已采集 ${scan.frames} 帧 · 确认 ${scan.labels.length} 次` : unsupportedRuntime ? '' : '等待游戏开始…'}
              {scan.analysisMs > 0 && ` · 分析耗时 ${scan.analysisMs} ms`}
              {' · ROM '}{romSha256 ? `${romSha256.slice(0, 12)}…` : '指纹读取中'}
            </p>
            {unsupportedRuntime && (
              <p className="mt-2 rounded-xl bg-live/10 px-3 py-2 text-xs text-live">
                当前核心读不到游戏内存（SNES 要 snes9x、GBA 要 mGBA、街机要 FBNeo / MAME，NES 两种运行时都行）。
                换成支持的核心再识别。
              </p>
            )}
            {scan.layoutChanged > 0 && (
              <p className="mt-2 rounded-xl bg-coin-soft px-3 py-2 text-xs text-fg">内存布局变了（换了 ROM 或核心），已重新开始采集。</p>
            )}
            {scan.error && <p role="alert" className="mt-2 text-xs text-live">分析出错：{scan.error}</p>}
            {results && results.issues.length > 0 && (
              <ul className="mt-2 space-y-1 text-xs leading-relaxed text-fg">
                {results.issues.map((issue) => (
                  <li key={issue}>• {ISSUE_TEXT[issue]}{issue === 'label-conflict' && `（对不上的是 ${results.conflicts.join('、')}）`}</li>
                ))}
              </ul>
            )}

            {results && results.choices.length > 1 && !probe && (
              <div className="mt-3 rounded-xl bg-coin-soft px-3 py-2 text-xs text-fg">
                <p className="font-semibold">几种读法现在对不上了，画面上的分数是哪一个？点一下就能分清。</p>
                <div className="mt-2 flex flex-wrap gap-2">
                  {results.choices.map((value) => (
                    <button
                      key={value}
                      type="button"
                      className="rounded-lg border border-line bg-surface px-2.5 py-1 font-mono text-sm font-bold text-fg transition hover:bg-surface-2"
                      onClick={() => post({ type: 'label-at', atMs: results.choicesAtMs, value })}
                    >
                      {value}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <label className="mt-3 block text-xs font-semibold text-muted">
              画面上的分数（输入时游戏自动暂停）
              <div className="mt-1 flex gap-2">
                <input
                  value={scoreInput}
                  onChange={(event) => setScoreInput(event.target.value)}
                  onFocus={pauseGame}
                  onBlur={resumeGame}
                  onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); submitInput() } }}
                  inputMode="numeric"
                  autoComplete="off"
                  placeholder="例如 001230"
                  disabled={!runtimeReady}
                  className="h-11 min-w-0 flex-1 rounded-xl border border-line bg-bg px-3 font-mono text-lg text-fg outline-none focus:border-brand"
                />
                <Button onMouseDown={(event) => event.preventDefault()} onClick={submitInput} disabled={!runtimeReady || !scoreInput.trim()}>确认</Button>
              </div>
            </label>
            {inputError && <p role="alert" className="mt-1 text-xs text-live">{inputError}</p>}
            {scoreMemory?.poke && (probe ? (
              <div className="mt-3 rounded-xl border border-line bg-bg px-3 py-2 text-xs leading-relaxed text-fg" role="status">
                {probe.phase === 'writing' && <p>正在写入…</p>}
                {probe.phase === 'check' && (
                  <>
                    <p>
                      已把 {formatScoreAddress(probe.profile.region, probe.profile.byteOffsets)} 从 {probe.before} 改成 <b className="font-mono">{probe.value}</b>。
                      回到游戏<b>再拿一次分</b>让画面刷新，然后看<b>当前分数</b>（不是最高分 HI / TOP）：
                    </p>
                    <div className="mt-2 flex flex-wrap gap-2">
                      <Button onClick={() => { if (probeLive) labelWith(probeLive, true) }} disabled={!probeLive}>画面上正好是 {probeLive ?? '—'}</Button>
                      <Button variant="secondary" onClick={() => void restoreProbe(true)}>拿过分了，画面没跟着变</Button>
                    </div>
                    <p className="mt-2 text-muted">画面变成了别的数，就把它敲进上面的输入框。</p>
                  </>
                )}
                {probe.phase === 'done' && (
                  <button type="button" className="text-muted underline hover:text-fg" onClick={() => void restoreProbe()}>试写完成，还原成原来的分数</button>
                )}
              </div>
            ) : selected && (
              <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted">
                <Button variant="secondary" onClick={() => void startProbe()} disabled={!runtimeReady || !selected.latest}>试写验证</Button>
                <span className="min-w-0 flex-1">往选中的候选里写一个大分数，看画面跟不跟着变；一次就能分清最高分和字节顺序，还能看出位数够不够。只改这一局，但游戏自己存的最高分可能留下这个数。</span>
              </div>
            ))}
            {probeMessage && <p role="status" className="mt-2 text-xs text-fg">{probeMessage}</p>}
            {results && results.rejected > 0 && (
              <p className="mt-2 text-xs text-muted">
                试写排除过 {results.rejected} 处
                <button type="button" className="ml-1.5 underline hover:text-fg" onClick={() => post({ type: 'clear-rejected' })}>恢复</button>
              </p>
            )}
            {scan.labels.length > 0 && (
              <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs">
                <span className="text-muted">已确认：</span>
                {scan.labels.slice(-8).map((label) => (
                  <span key={`${label.atMs}-${label.display}`} className={`inline-flex items-center rounded pl-1.5 font-mono text-fg ${results?.conflicts.includes(label.display) ? 'bg-live/15' : 'bg-surface-2'}`}>
                    {label.display}
                    <button type="button" aria-label={`删除确认 ${label.display}`} className="px-1.5 py-0.5 text-muted hover:text-live" onClick={() => post({ type: 'unlabel', atMs: label.atMs })}>×</button>
                  </span>
                ))}
                <button type="button" className="text-muted underline hover:text-fg" onClick={() => { reset(); updateProbe(null); setProbeMessage('') }}>全部重来</button>
              </div>
            )}
          </section>

          <section className="overflow-hidden rounded-2xl border border-line bg-surface">
            <div className="flex items-center justify-between gap-2 border-b border-line px-4 py-3">
              <h3 className="text-base font-bold text-fg">候选</h3>
              <span className="text-xs text-muted">
                {results?.mode === 'supervised' ? '按你确认的分数筛选' : '按变化规律自动猜'}
              </span>
            </div>
            {!candidates.length ? (
              <p className="px-4 py-6 text-center text-sm text-muted">{runtimeReady ? '玩一会儿，让分数变化几次。' : '游戏开始后这里会出现候选。'}</p>
            ) : (
              <ol className="max-h-[420px] divide-y divide-line overflow-y-auto">
                {candidates.map((candidate, index) => {
                  const isSelected = selected?.key === candidate.key
                  return (
                    <li key={candidate.key} className={`px-4 py-3 ${isSelected ? 'bg-brand-soft/40' : ''}`}>
                      <div className="flex flex-wrap items-center gap-2">
                        <input
                          type="radio"
                          name="score-candidate"
                          checked={isSelected}
                          onChange={() => setSelectedKey(candidate.key)}
                          aria-label={`选择候选 ${index + 1}`}
                        />
                        <span className="font-mono text-sm font-bold text-fg">{formatScoreAddress(candidate.region, candidate.byteOffsets)}</span>
                        <span className="ml-auto font-mono text-lg font-black tabular-nums text-fg">{candidate.latest?.value ?? '—'}</span>
                      </div>
                      <p className="mt-1 text-[11px] text-muted">
                        {describeScoreEncoding(candidate.encoding, candidate.scoreMultiplier, candidate.byteOffsets)}
                        {candidate.labelsTotal > 0 && ` · 对上 ${candidate.labelsMatched}/${candidate.labelsTotal} 次确认`}
                        {` · 增加 ${candidate.increases} 次`}
                        {candidate.resets > 0 && ` · 归零 ${candidate.resets} 次`}
                        {` · 变化规律像分数 ${candidate.likeness}/100`}
                        {candidate.proven && ' · 试写验证通过'}
                        {candidate.twins > 0 && !candidate.proven && ` · ${candidate.twins} 个同步字段（可能是最高分）`}
                      </p>
                      <button
                        type="button"
                        className="mt-2 rounded-lg border border-line bg-surface px-2.5 py-1 text-xs font-semibold text-fg transition hover:bg-surface-2 disabled:text-muted"
                        disabled={!runtimeReady || !candidate.latest}
                        onClick={() => confirmCandidate(candidate)}
                      >
                        {candidate.latest ? `画面上正好是 ${candidate.latest.value}？点这里确认` : '现在读不出数字'}
                      </button>
                    </li>
                  )
                })}
              </ol>
            )}
          </section>

          <section className="rounded-2xl border border-line bg-surface p-4">
            <h3 className="text-base font-bold text-fg">保存</h3>
            {selected ? (
              <>
                <p className="mt-1 text-xs text-muted">
                  {formatScoreAddress(selected.region, selected.byteOffsets)} · {describeScoreEncoding(selected.encoding, selected.scoreMultiplier, selected.byteOffsets)}
                  {selected.displayDigits ? ` · 画面 ${selected.displayDigits} 位` : ''}
                </p>
                <p className="mt-1 text-xs text-muted">实时读数：<b className="font-mono text-fg">{live?.value ?? selected.latest?.value ?? '—'}</b>（和画面不一致就别保存，在上面输入画面分数重新筛选）</p>
                <div className="mt-3 grid gap-2 text-xs text-fg">
                  <label className="flex items-center gap-2">
                    <input type="radio" checked={scope === 'all'} onChange={() => setScope('all')} />
                    所有 ROM 版本通用（推荐：多语言版本的分数地址通常一样）
                  </label>
                  <label className="flex items-center gap-2">
                    <input type="radio" checked={scope === 'rom'} onChange={() => setScope('rom')} disabled={!romSha256} />
                    只用于当前 ROM（{shortHash(romSha256)}）
                  </label>
                  <label className="flex items-center gap-2">
                    <input type="checkbox" checked={clearEntries} onChange={(event) => setClearEntries(event.target.checked)} />
                    清空这份布局下已有的成绩（之前地址配错过时勾上）
                  </label>
                  <input
                    value={note}
                    onChange={(event) => setNote(event.target.value)}
                    maxLength={120}
                    placeholder="备注（可选，默认写识别日期和确认次数）"
                    className="h-9 rounded-lg border border-line bg-bg px-2 text-xs text-fg"
                  />
                </div>
                <div className="mt-3 flex flex-wrap gap-2">
                  <Button onClick={() => void save()} disabled={saving || !results || results.confidence === 'none'}>
                    {saving ? '保存中…' : '保存并启用'}
                  </Button>
                  <Button variant="secondary" onClick={() => void copyJson()}>复制 JSON</Button>
                </div>
              </>
            ) : (
              <p className="mt-1 text-xs text-muted">有候选后在这里保存。</p>
            )}
            {saveMessage && <p role="status" className="mt-2 text-xs text-brand-hover">{saveMessage}</p>}
            {saveError && <p role="alert" className="mt-2 text-xs text-live">{saveError}</p>}
          </section>
        </div>
      </div>
    </main>
  )
}
