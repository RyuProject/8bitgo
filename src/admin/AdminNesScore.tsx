import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { RefObject } from 'react'
import { useDocumentTitle } from '@/lib/useDocumentTitle'
import { lockBodyScroll } from '@/lib/scrollLock'
import { Button } from '@/components/ui/Button'
import { EmulatorPlayer } from '@/emulator/PlayerChunk'
import { platformMap } from '@/data/platforms'
import { analyzeNesRamTrace, selectNesRamTraceLabels } from '@/emulator/nesRamTraceAnalysis'
import type { RuntimeHandle } from '@/emulator/types'
import { formatNesRamTraceAddress, type NesRamTraceLabel, type NesRamTraceSample } from './nesScoreTraceEntry'

const MAX_SCORE_SAMPLES = 512
const MAX_ANALYSIS_LABELS = 64

interface ScoreCapture {
  sample: NesRamTraceSample
  label: NesRamTraceLabel
}

export interface NesScoreRomChoice {
  key: string
  label: string
  url: string
}

interface WorkbenchProps {
  embedded?: boolean
  initialGameName?: string
  initialGameSlug?: string
  romUrl?: string
  romLabel?: string
  onCaptureCountChange?: (count: number) => void
}

interface NesScoreWorkbenchModalProps {
  gameName: string
  gameSlug: string
  romChoices: readonly NesScoreRomChoice[]
  onClose: () => void
  returnFocusRef?: RefObject<HTMLButtonElement | null>
}

function formatElapsed(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

function formatEncoding(encoding: { kind: string; byteOrder?: string; nibbleOrder?: string; scoreMultiplier?: number }): string {
  const order = encoding.byteOrder === 'little' ? '小端' : encoding.byteOrder === 'big' ? '大端' : ''
  const name = encoding.kind === 'binary'
    ? `二进制${order ? `（${order}）` : ''}`
    : encoding.kind === 'packed-bcd'
      ? `压缩 BCD${order ? `（${order}）` : ''} · ${encoding.nibbleOrder === 'low-first' ? '低位优先' : '高位优先'}`
      : encoding.kind === 'decimal-digits'
        ? `十进制数字字节${order ? `（${order}）` : ''}`
        : 'ASCII 数字'
  return encoding.scoreMultiplier && encoding.scoreMultiplier > 1 ? `${name} ×${encoding.scoreMultiplier}` : name
}

function toHex(bytes: Uint8Array): string {
  let hex = ''
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0')
  return hex
}

export function AdminNesScore() {
  useDocumentTitle('NES 分数识别')
  return <NesScoreWorkbench />
}

export function NesScoreWorkbenchModal({ gameName, gameSlug, romChoices, onClose, returnFocusRef }: NesScoreWorkbenchModalProps) {
  const firstRomKey = romChoices[0]?.key ?? ''
  const [selectedRomKey, setSelectedRomKey] = useState(firstRomKey)
  const [captureCount, setCaptureCount] = useState(0)
  const dialogRef = useRef<HTMLDivElement>(null)
  const closeButtonRef = useRef<HTMLButtonElement>(null)
  const requestCloseRef = useRef<() => void>(() => {})
  const selectedRom = romChoices.find((choice) => choice.key === selectedRomKey) ?? romChoices[0]
  const requestClose = useCallback(() => {
    if (captureCount && !window.confirm('当前已有 RAM 样本。关闭工作台会清除这些样本，请先下载 JSON 保存。仍要关闭吗？')) return
    onClose()
  }, [captureCount, onClose])

  useEffect(() => {
    requestCloseRef.current = requestClose
  }, [requestClose])

  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const unlockBody = lockBodyScroll()
    const focusTimer = window.setTimeout(() => closeButtonRef.current?.focus(), 0)
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        requestCloseRef.current()
        return
      }
      if (event.key !== 'Tab') return
      const dialog = dialogRef.current
      const focusable = dialog
        ? Array.from(dialog.querySelectorAll<HTMLElement>(
            'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          )).filter((element) => element.getClientRects().length > 0)
        : []
      if (!dialog || !focusable.length) {
        event.preventDefault()
        dialog?.focus()
        return
      }
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog)) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      unlockBody()
      window.clearTimeout(focusTimer)
      document.removeEventListener('keydown', onKeyDown)
      if (returnFocusRef?.current?.isConnected) returnFocusRef.current.focus()
      else if (previousFocus?.isConnected) previousFocus.focus()
    }
  }, [returnFocusRef])

  const chooseRom = (nextKey: string) => {
    if (nextKey === selectedRomKey) return
    if (captureCount && !window.confirm('切换 ROM 会清除当前 RAM 样本。请先下载 JSON 保存。仍要切换吗？')) return
    setCaptureCount(0)
    setSelectedRomKey(nextKey)
  }

  if (!selectedRom || typeof document === 'undefined') return null

  return createPortal(
    <div
      className="fixed inset-0 z-[90] flex items-center justify-center bg-black/75 p-1.5 backdrop-blur-sm sm:p-3"
      onMouseDown={(event) => { if (event.target === event.currentTarget) requestCloseRef.current() }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="nes-score-workbench-title"
        tabIndex={-1}
        className="flex max-h-[98dvh] w-full max-w-[1740px] flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-2xl"
      >
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3 sm:px-5">
          <div className="min-w-0">
            <h2 id="nes-score-workbench-title" className="truncate text-base font-bold text-fg">{gameName} · NES 分数采样</h2>
            <p className="mt-0.5 truncate text-xs text-muted">{gameSlug} · {selectedRom.label}</p>
          </div>
          <div className="flex min-w-0 items-center gap-2">
            {romChoices.length > 1 && (
              <label className="flex min-w-0 items-center gap-2 text-xs text-muted">
                <span className="hidden sm:inline">ROM 版本</span>
                <select
                  value={selectedRom.key}
                  onChange={(event) => chooseRom(event.target.value)}
                  aria-label="选择采样 ROM 版本"
                  className="h-9 max-w-[min(48vw,18rem)] rounded-lg border border-line bg-bg px-2 text-xs text-fg"
                >
                  {romChoices.map((choice) => <option key={choice.key} value={choice.key}>{choice.label}</option>)}
                </select>
              </label>
            )}
            <button
              ref={closeButtonRef}
              type="button"
              onClick={() => requestCloseRef.current()}
              aria-label="关闭 NES 分数采样工作台"
              className="grid h-9 w-9 shrink-0 place-items-center rounded-lg text-muted transition hover:bg-surface-2 hover:text-fg"
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          </div>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <NesScoreWorkbench
            key={selectedRom.key}
            embedded
            initialGameName={gameName}
            initialGameSlug={gameSlug}
            romUrl={selectedRom.url}
            romLabel={selectedRom.label}
            onCaptureCountChange={setCaptureCount}
          />
        </div>
      </div>
    </div>,
    document.body,
  )
}

function NesScoreWorkbench({ embedded = false, initialGameName = '', initialGameSlug = '', romUrl, romLabel, onCaptureCountChange }: WorkbenchProps) {
  const [handle, setHandle] = useState<RuntimeHandle | null>(null)
  const [captures, setCaptures] = useState<ScoreCapture[]>([])
  const [score, setScore] = useState('')
  const [gameName, setGameName] = useState(initialGameName)
  const [gameSlug, setGameSlug] = useState(initialGameSlug)
  const [romSha256, setRomSha256] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const lastHandleRef = useRef<RuntimeHandle | null>(null)
  const startedAtRef = useRef<number | null>(null)
  const createdAtRef = useRef<string | null>(null)

  const onRuntimeHandleChange = useCallback((next: RuntimeHandle | null) => {
    if (next && lastHandleRef.current !== next) {
      // 每个新运行时句柄都代表新开的一局；旧局的 RAM 地址不能混入新 ROM 的样本。
      if (lastHandleRef.current) setCaptures([])
      startedAtRef.current = null
      createdAtRef.current = null
      setRomSha256(null)
      setError(null)
      lastHandleRef.current = next
    }
    setHandle(next)
  }, [])

  useEffect(() => {
    if (!handle?.readNesRomSha256) return
    let active = true
    void handle.readNesRomSha256().then((digest) => {
      if (active) setRomSha256(digest)
    }).catch(() => {
      if (active) setRomSha256(null)
    })
    return () => { active = false }
  }, [handle])

  const samples = useMemo(() => captures.map(({ sample }) => sample), [captures])
  const labels = useMemo(() => captures.map(({ label }) => label), [captures])
  const analysisLabels = useMemo(() => selectNesRamTraceLabels(labels, MAX_ANALYSIS_LABELS), [labels])
  const analysis = useMemo(() => analyzeNesRamTrace(analysisLabels, samples), [analysisLabels, samples])
  const distinctScores = useMemo(() => new Set(analysisLabels.map(({ score: value }) => value)).size, [analysisLabels])
  const canRecord = Boolean(handle?.readSystemRam) && captures.length < MAX_SCORE_SAMPLES

  useEffect(() => {
    onCaptureCountChange?.(captures.length)
  }, [captures.length, onCaptureCountChange])

  const recordScore = useCallback(() => {
    const normalizedScore = score.trim()
    if (!/^\d+$/.test(normalizedScore)) {
      setError('请输入画面上显示的纯数字分数；如果分数有开头的 0，也请保留。')
      return
    }
    const ram = handle?.readSystemRam?.()
    if (!ram?.length) {
      setError('当前模拟器还没有可读取的 NES RAM。请先加载 ROM 并开始游戏，再试一次。')
      return
    }
    if (captures.length >= MAX_SCORE_SAMPLES) {
      setError(`单次记录最多 ${MAX_SCORE_SAMPLES} 个分数样本。请先下载当前记录，清空后继续下一组。`)
      return
    }

    const now = Date.now()
    if (startedAtRef.current === null) {
      startedAtRef.current = now
      createdAtRef.current = new Date(now).toISOString()
    }
    const atMs = Math.max(0, now - startedAtRef.current)
    const sampleIndex = captures.length
    const sample = { atMs, ramHex: toHex(ram) }
    setCaptures((current) => [...current, {
      sample,
      label: { atMs, score: normalizedScore, sampleIndex },
    }])
    setScore('')
    setError(null)
  }, [captures.length, handle, score])

  const undoLast = useCallback(() => {
    setCaptures((current) => current.slice(0, -1))
    setError(null)
  }, [])

  const clearCaptures = useCallback(() => {
    setCaptures([])
    startedAtRef.current = null
    createdAtRef.current = null
    setError(null)
  }, [])

  const downloadTrace = useCallback(() => {
    if (!captures.length) return
    const trace = {
      schema: '8bitgo.nes-ram-trace.v1',
      gameName: gameName.trim() || 'NES 游戏',
      catalogSlug: gameSlug.trim() || null,
      runtime: 'emulatorjs',
      platform: 'nes',
      core: 'fceumm',
      romSha256,
      createdAt: createdAtRef.current ?? new Date().toISOString(),
      ramBytes: captures[0].sample.ramHex.length / 2,
      labels,
      samples,
    }
    const url = URL.createObjectURL(new Blob([JSON.stringify(trace, null, 2)], { type: 'application/json' }))
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `${gameSlug.trim() || 'nes'}-score-ram-trace.json`
    anchor.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }, [captures, gameName, gameSlug, labels, romSha256, samples])

  return (
    <main className="mx-auto max-w-[1680px] space-y-5 p-4 sm:p-6">
      <header className="space-y-2">
        <p className="text-xs font-bold uppercase tracking-[0.18em] text-brand-hover">开发工具 · NES</p>
        <h1 className="text-2xl font-black text-fg sm:text-3xl">NES 分数识别工作台</h1>
        <p className="max-w-3xl text-sm leading-relaxed text-muted">
          一边运行游戏，一边在分数变化后手动记录画面分数和当前 RAM。记录不按时间自动停止；每份 RAM 快照只在你按下按钮时读取。
        </p>
      </header>

      <div className="grid min-w-0 gap-5 xl:grid-cols-[minmax(0,1.25fr)_minmax(370px,0.85fr)]">
        <section className="min-w-0 space-y-3">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-lg font-bold text-fg">模拟器游玩</h2>
            <span className="rounded-full bg-brand-soft px-3 py-1 text-xs font-bold text-brand-hover">NES · EmulatorJS · FCEUmm</span>
          </div>
          <div className="h-[min(72vh,820px)] min-h-[460px] overflow-hidden rounded-2xl border border-line bg-black shadow-sm max-sm:h-[62vh] max-sm:min-h-[360px]">
            <EmulatorPlayer
              platform={platformMap.nes}
              runtime="emulatorjs"
              core="fceumm"
              gameName={gameName.trim() || 'NES ROM'}
              gameSlug={embedded ? gameSlug : undefined}
              romUrl={romUrl}
              autoStart={Boolean(romUrl)}
              icon="🎮"
              fill
              className="h-full w-full"
              onRuntimeHandleChange={onRuntimeHandleChange}
            />
          </div>
          <p className="text-xs leading-relaxed text-muted">
            {embedded
              ? `已自动加载当前绑定的 ${romLabel || 'NES ROM'}。每次分数变化后手动记录；切换 ROM 版本会重新开始一组样本。`
              : '可在模拟器里选择或拖入 NES ROM。开始游戏后，右侧记录按钮会读取这局的 RAM；换 ROM 后旧样本会清空，避免把不同游戏的数据混在一起。'}
          </p>
        </section>

        <div className="min-w-0 space-y-5">
          <section className="overflow-hidden rounded-2xl border border-line bg-surface shadow-sm">
            <div className="border-b border-line px-4 py-4 sm:px-5">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h2 className="text-lg font-bold text-fg">分数采样</h2>
                  <p className="mt-1 text-xs text-muted">每次分数变化后手动记录一份 RAM 快照。</p>
                </div>
                <span className="shrink-0 rounded-full bg-surface-2 px-2.5 py-1 text-xs font-bold text-muted">
                  {captures.length}/{MAX_SCORE_SAMPLES}
                </span>
              </div>

              {!embedded && (
                <div className="mt-4 grid gap-3 sm:grid-cols-2">
                  <label className="space-y-1.5 text-xs font-semibold text-muted">
                    游戏名称
                    <input value={gameName} onChange={(event) => setGameName(event.target.value)} placeholder="例如：超级马力欧兄弟" className="h-10 w-full rounded-xl border border-line bg-bg px-3 text-sm text-fg outline-none focus:border-brand" />
                  </label>
                  <label className="space-y-1.5 text-xs font-semibold text-muted">
                    游戏 slug（可选）
                    <input value={gameSlug} onChange={(event) => setGameSlug(event.target.value)} placeholder="super-mario-bros" className="h-10 w-full rounded-xl border border-line bg-bg px-3 text-sm text-fg outline-none focus:border-brand" />
                  </label>
                </div>
              )}

              <label className="mt-4 block space-y-1.5 text-xs font-semibold text-muted">
                当前画面分数
                <input
                  value={score}
                  onChange={(event) => setScore(event.target.value)}
                  onKeyDown={(event) => { if (event.key === 'Enter') recordScore() }}
                  inputMode="numeric"
                  autoComplete="off"
                  placeholder="输入分数，保留开头的 0"
                  aria-label="当前画面分数"
                  className="h-12 w-full rounded-xl border border-line bg-bg px-3 font-mono text-lg text-fg outline-none focus:border-brand"
                />
              </label>
              <div className="mt-3 flex flex-wrap gap-2">
                <Button onClick={recordScore} disabled={!canRecord || !score.trim()} className="flex-1 sm:flex-none">
                  读取当前 RAM 并记录
                </Button>
                <Button variant="secondary" onClick={undoLast} disabled={!captures.length}>撤销上一条</Button>
              </div>
              {!handle?.readSystemRam && <p className="mt-3 rounded-xl bg-coin-soft px-3 py-2 text-xs leading-relaxed text-fg">先在左侧加载 NES ROM 并开始游戏，运行中的模拟器就绪后即可采样。</p>}
              {captures.length >= MAX_SCORE_SAMPLES && <p className="mt-3 rounded-xl bg-coin-soft px-3 py-2 text-xs leading-relaxed text-fg">这一组已记录 {MAX_SCORE_SAMPLES} 条。下载 JSON 保存记录后，可以清空并继续采集下一组；采样不会按时间停止。</p>}
              {error && <p role="alert" className="mt-3 rounded-xl bg-live/10 px-3 py-2 text-xs leading-relaxed text-live">{error}</p>}

              <div className="mt-4 flex flex-wrap gap-2 border-t border-line pt-3">
                <Button variant="secondary" size="sm" onClick={downloadTrace} disabled={!captures.length}>下载样本 JSON</Button>
                <Button variant="ghost" size="sm" onClick={clearCaptures} disabled={!captures.length}>清空本组</Button>
                <span className="self-center text-[11px] text-muted">ROM SHA-256：{romSha256 ? `${romSha256.slice(0, 12)}…` : '读取中或不可用'}</span>
              </div>
            </div>

            <div className="max-h-64 overflow-y-auto">
              {!captures.length ? (
                <p className="px-5 py-6 text-center text-sm text-muted">记录后会在这里显示分数、时间和 RAM 快照序号。</p>
              ) : (
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 bg-surface-2 text-muted">
                    <tr><th className="px-4 py-2 font-semibold">#</th><th className="px-4 py-2 font-semibold">画面分数</th><th className="px-4 py-2 font-semibold">记录时间</th><th className="px-4 py-2 text-right font-semibold">RAM</th></tr>
                  </thead>
                  <tbody>
                    {[...captures].reverse().map(({ sample, label }, reverseIndex) => {
                      const index = captures.length - reverseIndex
                      return (
                        <tr key={`${label.sampleIndex}-${sample.atMs}`} className="border-t border-line/70">
                          <td className="px-4 py-2 text-muted">{String(index).padStart(2, '0')}</td>
                          <td className="px-4 py-2 font-mono font-bold text-fg">{label.score}</td>
                          <td className="px-4 py-2 font-mono text-muted">{formatElapsed(sample.atMs)}</td>
                          <td className="px-4 py-2 text-right font-mono text-muted">{sample.ramHex.length / 2} B</td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              )}
            </div>
          </section>

          <section className="overflow-hidden rounded-2xl border border-line bg-surface shadow-sm">
            <div className="border-b border-line px-4 py-4 sm:px-5">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h2 className="text-lg font-bold text-fg">识别出的 RAM 候选</h2>
                  <p className="mt-1 text-xs text-muted">分析最多 64 条代表性样本，优先覆盖不同分数，再按时间分散补样；更早样本仍会保留在列表和导出文件中。</p>
                </div>
                <span className="shrink-0 rounded-full bg-brand-soft px-2.5 py-1 text-xs font-bold text-brand-hover">
                  {analysis.status === 'scanned' ? `${analysis.exactCandidateCount} 个完整候选` : `${distinctScores}/3 个不同分数`}
                </span>
              </div>
            </div>
            {analysis.status !== 'scanned' ? (
              <div className="px-5 py-7 text-center">
                <p className="font-semibold text-fg">{analysis.status === 'insufficient-labels' ? '还需要不同的分数值' : '等待有效样本'}</p>
                <p className="mx-auto mt-2 max-w-sm text-xs leading-relaxed text-muted">至少记录三个不同的画面分数，系统才能排除随游戏变化但与分数无关的 RAM 区域。重复分数也能保留作参考。</p>
              </div>
            ) : analysis.candidates.length === 0 ? (
              <div className="px-5 py-7 text-center">
                <p className="font-semibold text-fg">当前没有找到可解码的分数区域</p>
                <p className="mx-auto mt-2 max-w-sm text-xs leading-relaxed text-muted">继续游玩，在分数变化后追加样本；也可以检查画面分数是否输入准确，并确认运行中的 ROM 没有切换。</p>
              </div>
            ) : (
              <>
              <p className="border-b border-coin/30 bg-coin-soft px-4 py-3 text-xs leading-relaxed text-fg sm:px-5">
                这些是样本匹配出的候选地址，并非自动证明。建议至少记录 5 个不同分数；若候选不唯一，继续记录新的分数变化，再检查同一地址是否持续命中。
              </p>
              <ol className="max-h-[620px] divide-y divide-line overflow-y-auto">
                {analysis.candidates.slice(0, 12).map((candidate) => {
                  const exact = candidate.matchedLabels === candidate.totalLabels
                  const key = `${candidate.byteOffsets.join('-')}-${JSON.stringify(candidate.encoding)}-${candidate.scoreMultiplier ?? 1}`
                  const details = candidate.rawBytesByLabel.map((rawBytes, labelIndex) => ({ rawBytes, label: analysisLabels[labelIndex], decoded: candidate.decodedScores[labelIndex] }))
                  return (
                    <li key={key} className="px-4 py-4 sm:px-5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-sm font-black text-fg">{formatNesRamTraceAddress(candidate.byteOffsets)}</span>
                        <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${exact ? 'bg-brand-soft text-brand-hover' : 'bg-coin-soft text-fg'}`}>
                          {exact ? (candidate.matchMode === 'display-exact' ? '参与样本全部精确命中' : '参与样本数值命中') : `相似 ${candidate.matchedLabels}/${candidate.totalLabels}`}
                        </span>
                        <span className="text-[11px] text-muted">{formatEncoding({ ...candidate.encoding, scoreMultiplier: candidate.scoreMultiplier })}</span>
                      </div>
                      <p className="mt-1 text-[11px] text-muted">原始 RAM 字节：{details.slice(-4).map((item) => item.rawBytes).join('　·　')}</p>
                      <details className="mt-2 text-xs">
                        <summary className="cursor-pointer font-semibold text-brand-hover">查看每条样本的 RAM 解码</summary>
                        <div className="mt-2 space-y-1 rounded-xl bg-bg p-3 font-mono">
                          {details.map(({ rawBytes, label, decoded }, index) => (
                            <p key={`${index}-${label.sampleIndex}`} className="flex flex-wrap gap-x-2">
                              <span className="text-muted">#{label.sampleIndex + 1}</span>
                              <span>画面 {label.score}</span>
                              <span className="text-muted">RAM [{rawBytes}]</span>
                              <span className={decoded === label.score ? 'text-brand-hover' : 'text-coin'}>→ {decoded ?? '无法解码'}</span>
                            </p>
                          ))}
                        </div>
                      </details>
                    </li>
                  )
                })}
              </ol>
              </>
            )}
            {analysis.status === 'scanned' && analysis.candidates.length > 12 && (
              <p className="border-t border-line px-5 py-3 text-xs text-muted">结果较多，当前显示排序靠前的 12 项；下载 JSON 可保留全部样本供后续分析。</p>
            )}
          </section>
        </div>
      </div>
    </main>
  )
}
