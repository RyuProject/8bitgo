import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import type { ChangeEvent, DragEvent } from 'react'
import { nesRamTraceCandidateKey, selectNesRamTraceLabels } from '@/emulator/nesRamTraceAnalysis'
import { lockBodyScroll } from '@/lib/scrollLock'
import { failedLegacyChunkFile, importWithRetry, lazyChunkFile, tagLazyFailure } from '@/services/moduleLinkRecovery'
import {
  analyzeNesRamTraceFile,
  buildNesScoreProfileSnippet,
  formatNesRamTraceAddress,
  markNesRamTraceLastSample,
  NES_RAM_TRACE_FILE_MAX_BYTES,
  parseNesRamTraceFile,
  type NesRamTraceCandidate,
  type NesRamTraceFile,
} from './nesScoreTraceEntry'

interface Props {
  gameName: string
  gameSlug: string
  romChoices: readonly { key: string; label: string; url: string }[]
  samplingReason: string | null
}

const loadNesScoreWorkbench = () => import('./AdminNesScore')
const nesScoreWorkbenchChunk = lazyChunkFile(loadNesScoreWorkbench)
const NesScoreWorkbenchModal = lazy(() => importWithRetry(loadNesScoreWorkbench, nesScoreWorkbenchChunk, import.meta.url)
  .catch((error: unknown) => {
    tagLazyFailure(error, nesScoreWorkbenchChunk ?? failedLegacyChunkFile(error), 'NesScoreWorkbenchModal')
    throw error
  })
  .then((module) => ({ default: module.NesScoreWorkbenchModal })))

function scoreValue(value: string): string {
  return value.trim().replace(/[\s,._]/g, '')
}

function encodingLabel(candidate: NesRamTraceCandidate): string {
  const { encoding } = candidate
  let label: string
  switch (encoding.kind) {
    case 'binary':
      label = `二进制数（${encoding.byteOrder === 'little' ? '低位在前' : '高位在前'}）`
      break
    case 'packed-bcd':
      label = `BCD（${encoding.byteOrder === 'little' ? '低位在前' : '高位在前'}，${encoding.nibbleOrder === 'high-first' ? '高位数字在前' : '低位数字在前'}）`
      break
    case 'decimal-digits':
      label = encoding.byteOrder === 'big' ? '每个 RAM 字节对应一位数字' : '每个 RAM 字节对应一位数字（倒序）'
      break
    case 'ascii-decimal':
      label = 'ASCII 数字字符'
      break
  }
  return candidate.scoreMultiplier && candidate.scoreMultiplier > 1 ? `${label} ×${candidate.scoreMultiplier}` : label
}

function conciseScore(value: string): string {
  return value.trim() || '未标记'
}

/** 将原始样本、分数标记和候选配置收在一个本地助手中，避免管理员手算 RAM 地址 / 编码。 */
export function NesScoreProfileAssistant({ gameName, gameSlug, romChoices, samplingReason }: Props) {
  const triggerRef = useRef<HTMLButtonElement>(null)
  const workbenchTriggerRef = useRef<HTMLButtonElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const closeButtonRef = useRef<HTMLButtonElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const sampleWorkbenchTriggerRef = useRef<HTMLButtonElement>(null)
  const snippetRef = useRef<HTMLTextAreaElement>(null)
  const workbenchOpenRef = useRef(false)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [workbenchOpen, setWorkbenchOpen] = useState(false)
  const [currentStep, setCurrentStep] = useState<1 | 2 | 3 | 4>(1)
  const [trace, setTrace] = useState<NesRamTraceFile | null>(null)
  const [fileName, setFileName] = useState('')
  const [fileError, setFileError] = useState('')
  const [lastFrameScore, setLastFrameScore] = useState('')
  const [selectedKey, setSelectedKey] = useState('')
  const [version, setVersion] = useState('')
  const [confirmedGameSlug, setConfirmedGameSlug] = useState('')
  const [copyMessage, setCopyMessage] = useState('')
  const [dragging, setDragging] = useState(false)
  const [showAllCandidates, setShowAllCandidates] = useState(false)

  const workbenchUnavailableReason = samplingReason || (!romChoices.length ? '请先为这款游戏绑定一个 NES ROM。' : null)
  const openWorkbench = () => {
    workbenchOpenRef.current = true
    setWorkbenchOpen(true)
  }
  const closeWorkbench = () => {
    workbenchOpenRef.current = false
    setWorkbenchOpen(false)
  }

  useEffect(() => {
    setConfirmedGameSlug('')
  }, [gameSlug])

  // 弹窗内步骤较长；锁定背景滚动、圈住键盘焦点，并在关闭时还原焦点。
  useEffect(() => {
    if (!dialogOpen) return
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const unlockBody = lockBodyScroll()
    const focusTimer = window.setTimeout(() => closeButtonRef.current?.focus(), 0)
    const onKeyDown = (event: KeyboardEvent) => {
      // 采样工作台是更上层的对话框；让它独占 Escape 和 Tab，避免底层助手抢焦点。
      if (workbenchOpenRef.current) return
      if (event.key === 'Escape') {
        event.preventDefault()
        setDialogOpen(false)
        return
      }
      if (event.key !== 'Tab') return

      const dialog = dialogRef.current
      const focusable = dialog
        ? Array.from(dialog.querySelectorAll<HTMLElement>(
            'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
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
      if (previousFocus?.isConnected) previousFocus.focus()
    }
  }, [dialogOpen])

  const analysisLabels = useMemo(() => trace?.labels ?? [], [trace])
  const selectedAnalysisLabels = useMemo(() => selectNesRamTraceLabels(analysisLabels), [analysisLabels])
  const analysis = useMemo(() => trace ? analyzeNesRamTraceFile(trace, selectedAnalysisLabels) : null, [trace, selectedAnalysisLabels])
  const completeCandidates = analysis?.candidates.filter((candidate) => candidate.matchedLabels === candidate.totalLabels) ?? []
  // 只有管理员明确选择过候选，才把它带到配置步骤，避免默认首项被误当成已核对。
  const selectedCandidate = completeCandidates.find((candidate) => nesRamTraceCandidateKey(candidate) === selectedKey)
  const distinctScores = new Set(selectedAnalysisLabels.map((label) => scoreValue(label.score)).filter(Boolean)).size
  const verifiedByDistinctScores = distinctScores >= 2 && !analysis?.provisional
  const slugMatches = Boolean(trace && (!trace.catalogSlug || trace.catalogSlug === gameSlug.trim()))
  const manualConfirmationMissing = Boolean(trace && !trace.catalogSlug && confirmedGameSlug !== gameSlug.trim())
  const readyToGenerate = Boolean(
    trace &&
    selectedCandidate &&
    verifiedByDistinctScores &&
    trace.romSha256 &&
    gameSlug.trim() &&
    slugMatches &&
    !manualConfirmationMissing &&
    !samplingReason,
  )
  const profileSnippet = readyToGenerate && trace && selectedCandidate
    ? buildNesScoreProfileSnippet({
        gameSlug: gameSlug.trim(),
        romSha256: trace.romSha256!,
        version: version.trim() || `ROM ${trace.romSha256!.slice(0, 12)}`,
        candidate: selectedCandidate,
      })
    : ''

  const importFile = async (file?: File) => {
    if (!file) return
    setFileError('')
    setCopyMessage('')
    setTrace(null)
    setFileName('')
    setLastFrameScore('')
    setSelectedKey('')
    setShowAllCandidates(false)
    setConfirmedGameSlug('')
    if (file.size > NES_RAM_TRACE_FILE_MAX_BYTES) {
      setFileError('文件太大。请使用采样面板直接下载的原始 JSON，不要附加 RAM 快照或压缩包。')
      return
    }
    try {
      const parsed = parseNesRamTraceFile(await file.text())
      setTrace(parsed)
      setFileName(file.name)
      setSelectedKey(parsed.selectedCandidateKey ?? '')
      setVersion(parsed.romSha256 ? `ROM ${parsed.romSha256.slice(0, 12)}` : '')
    } catch (error) {
      setFileError(error instanceof Error ? error.message : '无法读取这个样本文件。')
    }
  }

  const onFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    void importFile(event.currentTarget.files?.[0])
    event.currentTarget.value = ''
  }

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    setDragging(false)
    void importFile(event.dataTransfer.files[0])
  }

  const markLastFrame = () => {
    if (!trace) return
    try {
      const next = markNesRamTraceLastSample(trace, lastFrameScore)
      setTrace(next)
      setLastFrameScore('')
      setSelectedKey('')
      setShowAllCandidates(false)
      setFileError('')
      const lastSample = next.samples[next.samples.length - 1]
      setCopyMessage(`已把 ${lastFrameScore.trim()} 标记到 ${((lastSample?.atMs ?? 0) / 1000).toFixed(1)} 秒的最后一帧，并重新扫描。`)
    } catch (error) {
      setFileError(error instanceof Error ? error.message : '无法标记最后一帧。')
    }
  }

  const copyProfile = async () => {
    if (!profileSnippet) return
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable')
      await navigator.clipboard.writeText(profileSnippet)
      setCopyMessage('配置 JSON 已复制。把这个对象加入 shared/nes-score-profiles.json 数组即可。')
    } catch {
      snippetRef.current?.focus()
      snippetRef.current?.select()
      setCopyMessage('自动复制失败，配置 JSON 已选中；按 Ctrl+C 或 ⌘C 复制。')
    }
  }

  const labels = selectedAnalysisLabels
  const candidateList = completeCandidates.length ? completeCandidates : analysis?.candidates ?? []
  const candidateLimit = 8
  const shownCandidates = showAllCandidates ? candidateList : candidateList.slice(0, candidateLimit)
  const activeStep = currentStep
  const stepStatus = [
    Boolean(trace),
    Boolean(trace && verifiedByDistinctScores),
    Boolean(trace && verifiedByDistinctScores && selectedCandidate),
    readyToGenerate,
  ]
  const stepLabels = ['采集 RAM', '导入与标记', '核对候选', '生成配置']
  const canAdvance = activeStep === 1 || (activeStep === 2 && Boolean(trace)) || (activeStep === 3 && Boolean(selectedCandidate))
  const nextStepLabels = ['导入样本', '核对候选', '生成配置']

  return (
    <section id="game-nes-score" className="scroll-mt-14 rounded-xl border border-line bg-surface-2">
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-line p-4">
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold">NES 分数识别助手</h3>
          <p className="mt-1 max-w-3xl text-xs leading-5 text-muted">
            按步骤从游戏 RAM 样本识别分数地址和编码，并生成可加入配置表的 JSON；样本只在本机分析。
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          <button
            ref={workbenchTriggerRef}
            type="button"
            disabled={Boolean(workbenchUnavailableReason)}
            onClick={openWorkbench}
            title={workbenchUnavailableReason ?? undefined}
            className="inline-flex h-9 items-center rounded-lg border border-line bg-surface px-3 text-xs font-semibold text-fg transition hover:border-brand/60 disabled:cursor-not-allowed disabled:opacity-45"
          >
            打开采样工作台
          </button>
          <button
            ref={triggerRef}
            type="button"
            onClick={() => setDialogOpen(true)}
            className="inline-flex h-9 items-center rounded-lg bg-brand px-3 text-xs font-semibold text-[#183500] transition hover:brightness-105"
          >
            {trace ? '继续识别' : '打开识别助手'}
          </button>
        </div>
      </header>

      <div className="p-4">
        <p className="text-xs font-semibold text-fg">识别流程</p>
        <p className="mt-1 text-xs leading-5 text-muted">
          采样并导出 → 导入一次 → 自动筛选候选 → 核对后生成。一个分数可先看趋势建议；生成正式配置前至少需要两个不同分数。
        </p>
        {workbenchUnavailableReason && <p className="mt-2 rounded-lg bg-amber-500/10 px-3 py-2 text-xs leading-5 text-amber-200">{workbenchUnavailableReason}</p>}
      </div>

      {dialogOpen && (
        <div
          className="fixed inset-0 z-[80] flex items-center justify-center overflow-y-auto bg-black/60 p-1.5 backdrop-blur-sm sm:p-4"
          onMouseDown={(event) => { if (event.target === event.currentTarget) setDialogOpen(false) }}
        >
          <div
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            aria-hidden={workbenchOpen || undefined}
            aria-labelledby="nes-score-assistant-title"
            aria-describedby="nes-score-assistant-description"
            tabIndex={-1}
            className="my-auto flex max-h-[calc(100vh-0.75rem)] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-2xl supports-[height:100dvh]:max-h-[calc(100dvh-2rem)]"
          >
            <header className="flex shrink-0 items-start justify-between gap-3 border-b border-line px-4 py-3 sm:px-5">
              <div className="min-w-0">
                <h2 id="nes-score-assistant-title" className="text-base font-bold text-fg">NES 分数识别助手</h2>
                <p id="nes-score-assistant-description" className="mt-1 text-xs leading-5 text-muted">
                  依次采样、导入、核对结果。只有游戏归属和 ROM 指纹匹配时，才允许生成配置。
                </p>
              </div>
              <button
                ref={closeButtonRef}
                type="button"
                onClick={() => setDialogOpen(false)}
                aria-label="关闭 NES 分数识别助手"
                className="grid h-9 w-9 shrink-0 place-items-center rounded-lg text-muted transition hover:bg-surface-2 hover:text-fg"
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
                  <path d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>
            </header>

            <div className="min-h-0 flex-1 overflow-y-auto p-3 sm:p-5">
              <nav aria-label="分数识别进度" className="mb-4 rounded-lg border border-line bg-surface-2 p-3">
                <ol className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  {stepLabels.map((label, index) => {
                    const number = index + 1
                    const complete = stepStatus[index]
                    const current = activeStep === number
                    return (
                      <li
                        key={label}
                        aria-current={current ? 'step' : undefined}
                        className={`flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-[11px] ${current ? 'bg-brand/15 text-fg' : complete ? 'text-emerald-300' : 'text-dim'}`}
                      >
                        <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full border border-current font-semibold">
                          {complete ? '✓' : number}
                        </span>
                        <button
                          type="button"
                          disabled={number > activeStep}
                          onClick={() => setCurrentStep(number as 1 | 2 | 3 | 4)}
                          className="min-w-0 truncate text-left font-medium hover:underline disabled:cursor-default disabled:no-underline"
                        >
                          {label}
                        </button>
                      </li>
                    )
                  })}
                </ol>
                <p className="mt-2 text-[11px] leading-5 text-muted">
                  {activeStep === 1 && '先在工作台采样并下载 JSON，再进入下一步导入。'}
                  {activeStep === 2 && '导入后补记画面分数；两个不同分数可交叉验证 RAM 地址。'}
                  {activeStep === 3 && '逐项核对解码结果，选择与游戏画面一致的地址和编码。'}
                  {activeStep === 4 && (readyToGenerate ? 'ROM 与游戏归属已核验，可以复制配置。' : '配置还未开放；请按下方提示补齐核验信息。')}
                </p>
              </nav>
              {activeStep === 1 && (
              <div className="mb-3 rounded-lg border border-line bg-surface-2 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs font-semibold text-fg">1. 采样游戏 RAM</p>
                  <button
                    ref={sampleWorkbenchTriggerRef}
                    type="button"
                    disabled={Boolean(workbenchUnavailableReason)}
                    onClick={openWorkbench}
                    className="inline-flex h-8 items-center rounded-lg border border-line bg-surface px-3 text-xs font-medium text-fg transition hover:border-brand/60 disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    打开采样工作台
                  </button>
                </div>
                <p className="mt-1 text-xs leading-5 text-muted">
                  工作台会自动加载当前游戏和已绑定 ROM。记录分数变化后下载 JSON，再回到这里导入并分析。
                </p>
                {workbenchUnavailableReason && <p className="mt-2 text-xs leading-5 text-amber-200">{workbenchUnavailableReason}</p>}
              </div>
              )}

              <div className="space-y-3">
                {activeStep === 2 && (
                <div className="space-y-3">
                  <div className="rounded-lg border border-line bg-surface p-3">
                    <p className="text-xs font-semibold text-fg">2. 导入样本并补记分数</p>
                    <p className="mt-1 text-xs leading-5 text-muted">
                      将下载的 JSON 拖到这里或选择文件。样本只在本机分析，不会上传。若游戏停在已知分数，可把最后一帧补记为该分数。
                    </p>
                    <div
                      onDragOver={(event) => { event.preventDefault(); setDragging(true) }}
                      onDragLeave={() => setDragging(false)}
                      onDrop={onDrop}
                      className={`mt-3 rounded-lg border border-dashed p-3 text-center transition ${dragging ? 'border-brand bg-brand/10' : 'border-line-strong bg-surface-2'}`}
                    >
                      <input
                        ref={fileInputRef}
                        type="file"
                        accept=".json,application/json"
                        onChange={onFileChange}
                        className="sr-only"
                        aria-label="导入 NES RAM 样本 JSON"
                      />
                      <p className="break-all text-xs text-muted">{fileName || '把 nes-ram-trace.json 拖到这里'}</p>
                      <button
                        type="button"
                        className="mt-2 rounded-lg bg-brand px-3 py-2 text-xs font-semibold text-[#183500] transition hover:brightness-105"
                        onClick={() => fileInputRef.current?.click()}
                      >
                        选择样本 JSON
                      </button>
                    </div>
                    {fileError && <p role="alert" className="mt-2 rounded-md bg-red-500/10 px-2.5 py-2 text-xs leading-5 text-red-300">{fileError}</p>}
                    {trace && (
                      <div className="mt-3 space-y-2 text-xs">
                        <p className="text-muted">
                          {trace.gameName || 'NES 游戏'} · {trace.samples.length} 帧 · {trace.ramBytes.toLocaleString()} 字节 RAM
                          {trace.romSha256 ? ` · ROM ${trace.romSha256.slice(0, 12)}…` : ''}
                        </p>
                        {trace.catalogSlug && trace.catalogSlug !== gameSlug.trim() && (
                          <p role="alert" className="rounded-md bg-red-500/10 px-2.5 py-2 leading-5 text-red-300">
                            样本属于「{trace.catalogSlug}」，当前游戏是「{gameSlug || '未填写'}」。请回到对应游戏编辑页，避免把地址录到错误游戏。
                          </p>
                        )}
                        {!trace.catalogSlug && (
                          <label className="flex items-start gap-2 rounded-md bg-amber-500/10 p-2.5 leading-5 text-amber-200">
                            <input
                              type="checkbox"
                              checked={confirmedGameSlug === gameSlug.trim() && Boolean(gameSlug.trim())}
                              onChange={(event) => setConfirmedGameSlug(event.target.checked ? gameSlug.trim() : '')}
                              className="mt-1 accent-brand"
                            />
                            <span>样本里没有游戏 slug；我确认这是当前游戏「{gameSlug || '未填写'}」的采样。</span>
                          </label>
                        )}
                        {!trace.romSha256 && <p className="rounded-md bg-amber-500/10 px-2.5 py-2 leading-5 text-amber-200">这份文件没有 ROM 指纹，地址仍可分析，但不能生成正式配置。请重新打开游戏采样；开始采样后确认工具栏显示 ROM 指纹，再下载 JSON。</p>}
                        {!trace.labels.length && <p className="rounded-md bg-amber-500/10 px-2.5 py-2 leading-5 text-amber-200">文件里还没有分数标记。如果游戏暂停在已知分数，可在下方把它补到最后一帧。</p>}
                        {samplingReason && <p className="rounded-md bg-amber-500/10 px-2.5 py-2 leading-5 text-amber-200">{samplingReason} 保存当前游戏后再生成配置。</p>}
                      </div>
                    )}
                  </div>

                  {trace && (
                    <div className="rounded-lg border border-line bg-surface p-3">
                      <p className="text-xs font-semibold text-fg">补记最后一帧的已知分数（可选）</p>
                      <p className="mt-1 text-xs leading-5 text-muted">
                        仅当这份 JSON 的最后一帧对应游戏暂停时的画面，才把分数标到最后一帧。输入画面上完整显示的数字（包括开头的 0）即可。
                      </p>
                      <div className="mt-2 flex flex-wrap gap-2">
                        <input
                          value={lastFrameScore}
                          onChange={(event) => setLastFrameScore(event.target.value)}
                          inputMode="numeric"
                          placeholder="例如 001600"
                          aria-label="暂停画面上显示的分数"
                          className="h-9 min-w-0 flex-1 rounded-lg border border-line bg-surface-2 px-3 text-sm text-fg placeholder:text-dim"
                        />
                        <button
                          type="button"
                          className="h-9 rounded-lg border border-line bg-surface-2 px-3 text-xs font-medium text-fg transition hover:border-brand/60 disabled:cursor-not-allowed disabled:opacity-40"
                          disabled={!lastFrameScore.trim()}
                          onClick={markLastFrame}
                        >
                          标记最后一帧为此分数
                        </button>
                      </div>
                      {labels.length > 0 && (
                        <p className="mt-2 break-words text-[11px] leading-5 text-dim">
                          已标记：{labels.map((label) => `${conciseScore(label.score)}（${(label.atMs / 1000).toFixed(1)}秒）`).join('、')}
                          {' '}· {distinctScores} 个不同分数
                        </p>
                      )}
                    </div>
                  )}
                </div>
                )}

                {activeStep === 3 && (
                <div className="space-y-3">
                  <div className="rounded-lg border border-line bg-surface p-3">
                    <p className="text-xs font-semibold text-fg">3. 查看自动分析结果</p>
                    {!trace ? (
                      <p className="mt-2 rounded-md bg-surface-2 px-3 py-3 text-xs leading-5 text-muted">导入样本后，这里会显示匹配的 RAM 地址；你不需要手动读 JSON。</p>
                    ) : analysis?.status !== 'scanned' ? (
                      <div className="mt-2 rounded-md bg-amber-500/10 px-3 py-3 text-xs leading-5 text-amber-200">
                        {distinctScores < 2
                          ? '还没有可分析的有效分数标记。请在采样页记录当前分数，或补记最后一帧的已知分数。'
                          : '有效的分数标记不足，请重新导入原始采样 JSON。'}
                      </div>
                    ) : completeCandidates.length === 0 ? (
                      <div className="mt-2 rounded-md bg-amber-500/10 px-3 py-3 text-xs leading-5 text-amber-200">
                        目前没有地址能解出所有标记分数。请核对分数是否照画面输入（保留开头的 0），再记录一个不同分数。
                      </div>
                    ) : (
                      <>
                        {analysis.provisional ? (
                          <p className="mt-1 rounded-md bg-amber-500/10 p-2 text-xs leading-5 text-amber-200">
                            目前只有一个不同分数。以下是依据 RAM 时间趋势筛出的临时建议，不能据此生成正式配置；再标记一个不同分数即可交叉核对。趋势分只用于排序，不代表概率。
                          </p>
                        ) : (
                          <p className="mt-1 text-xs leading-5 text-muted">
                            找到 {analysis.exactCandidateCount} 个能匹配全部标记分数的候选。系统按 RAM 时间变化趋势优先排序；再增加一个不同分数通常能进一步排除计时器和临时变量。
                          </p>
                        )}
                        <div className="mt-3 grid gap-2">
                          {shownCandidates.map((candidate) => {
                            const key = nesRamTraceCandidateKey(candidate)
                            const selected = selectedKey === key
                            return (
                              <label key={key} className={`cursor-pointer rounded-lg border p-3 transition ${selected ? 'border-brand bg-brand/10' : 'border-line bg-surface-2 hover:border-line-strong'}`}>
                                <span className="flex items-start gap-2.5">
                                  <input type="radio" name={`nes-score-candidate-${gameSlug}`} checked={selected} onChange={() => setSelectedKey(key)} className="mt-0.5 accent-brand" />
                                  <span className="min-w-0 flex-1">
                                    <span className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                                      <span className="font-mono text-sm font-semibold text-fg">{formatNesRamTraceAddress(candidate.byteOffsets)}</span>
                                      <span className="text-[11px] text-muted">{encodingLabel(candidate)}</span>
                                    </span>
                                    <span className="mt-1 block break-all font-mono text-[11px] leading-5 text-dim">
                                      {candidate.rawBytesByLabel.map((bytes, index) => `${conciseScore(labels[index]?.score ?? '')} ← [${bytes}] → ${candidate.decodedScores[index] ?? '无法解码'}`).join('　·　')}
                                    </span>
                                    {candidate.matchMode === 'display-exact' && (
                                      <span className="mt-1 block text-[11px] text-emerald-300">解码结果与画面分数逐位一致。</span>
                                    )}
                                    {candidate.matchMode === 'numeric-equivalent' && (
                                      <span className="mt-1 block text-[11px] text-amber-200">数值匹配，但分数输入的前导零格式与 RAM 显示不同。</span>
                                    )}
                                    {candidate.trend && (
                                      <span className="mt-1 block text-[11px] text-muted">
                                        RAM 趋势排序 {candidate.trend.score}/100（{candidate.trend.increases} 次递增、{Math.round(candidate.trend.stableRatio * 100)}% 稳定；不是置信概率）
                                        {candidate.equivalentLayouts && candidate.equivalentLayouts > 1 ? ` · 合并 ${candidate.equivalentLayouts} 种等价布局` : ''}
                                      </span>
                                    )}
                                    {candidate.multiplierAmbiguous && (
                                      <span className="mt-1 block text-[11px] text-amber-200">锚点为 0，无法从它推断分数倍率；需补充非零分数后再确认。</span>
                                    )}
                                  </span>
                                </span>
                              </label>
                            )
                          })}
                        </div>
                        {candidateList.length > candidateLimit && (
                          <button type="button" onClick={() => setShowAllCandidates((shown) => !shown)} className="mt-2 text-[11px] text-brand-hover hover:underline">
                            {showAllCandidates ? '收起候选' : `显示全部 ${candidateList.length} 个候选`}
                          </button>
                        )}
                        {analysis.exactCandidatesTruncated && <p className="mt-1 text-[11px] text-dim">地址数量较多，仅显示匹配度最高的候选；再标记一个不同分数可缩小范围。</p>}
                      </>
                    )}
                  </div>
                </div>
                )}

                  {activeStep === 4 && (selectedCandidate ? (
                    <div className="rounded-lg border border-line bg-surface p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <p className="text-xs font-semibold text-fg">4. 生成配置代码</p>
                          <p className="mt-1 text-[11px] leading-5 text-muted">地址与编码已自动填写。版本名只用于日后维护，可按地区或修订版修改。</p>
                        </div>
                        <span className="rounded-full bg-emerald-500/10 px-2 py-1 text-[11px] text-emerald-300">已匹配 {selectedCandidate.matchedLabels}/{selectedCandidate.totalLabels} 个分数</span>
                      </div>
                      <label className="mt-3 grid gap-1 text-[11px] text-dim">
                        <span>ROM 版本备注</span>
                        <input
                          value={version}
                          onChange={(event) => setVersion(event.target.value)}
                          placeholder="例如 USA Rev 1"
                          className="h-8 rounded-md border border-line bg-surface-2 px-2 text-xs text-fg placeholder:text-dim"
                        />
                      </label>
                      {!verifiedByDistinctScores && <p className="mt-2 text-xs leading-5 text-amber-200">当前只有一个不同分数，只能查看趋势建议。再标记一个不同分数，系统交叉验证后才会开放配置生成。</p>}
                      {!trace?.romSha256 && <p className="mt-2 text-xs leading-5 text-amber-200">缺少 ROM 指纹，无法安全生成绑定到确切 ROM 版本的配置。请重新采样并确认工具栏显示 ROM 指纹后再下载。</p>}
                      {trace?.catalogSlug && trace.catalogSlug !== gameSlug.trim() && <p className="mt-2 text-xs leading-5 text-red-300">游戏 slug 不匹配，不能生成配置。</p>}
                      {manualConfirmationMissing && <p className="mt-2 text-xs leading-5 text-amber-200">先确认该样本确实来自当前游戏。</p>}
                      {samplingReason && <p className="mt-2 text-xs leading-5 text-amber-200">{samplingReason} 修复后才能生成配置。</p>}
                      <textarea
                        ref={snippetRef}
                        readOnly
                        rows={7}
                        value={profileSnippet || '补齐 ROM 指纹、游戏归属和分数标记后，这里会自动生成配置 JSON。'}
                        aria-label="自动生成的 NES 分数配置 JSON"
                        className="mt-3 w-full resize-y rounded-lg border border-line bg-surface-2 p-3 font-mono text-[11px] leading-5 text-fg"
                        onFocus={(event) => event.currentTarget.select()}
                      />
                      <button
                        type="button"
                        disabled={!readyToGenerate}
                        onClick={() => void copyProfile()}
                        className="mt-2 h-9 rounded-lg bg-brand px-3 text-xs font-semibold text-[#183500] transition hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        复制配置 JSON
                      </button>
                      <p className="mt-2 text-[11px] leading-5 text-muted">
                        复制只生成配置片段。把它加入 shared/nes-score-profiles.json 并部署后，游戏才会按这份 RAM 布局读取分数。
                      </p>
                      {copyMessage && <p role="status" className="mt-2 text-xs leading-5 text-muted">{copyMessage}</p>}
                    </div>
                  ) : (
                    <div className="rounded-lg border border-line bg-surface p-3 text-xs leading-5 text-muted">
                      当前没有已核对的候选。返回第 3 步选择一个能匹配所有分数的 RAM 地址。
                    </div>
                  ))}
                <div className="mt-4 flex items-center justify-between gap-3 border-t border-line pt-4">
                  <button
                    type="button"
                    disabled={activeStep === 1}
                    onClick={() => setCurrentStep((activeStep - 1) as 1 | 2 | 3 | 4)}
                    className="h-9 rounded-lg border border-line bg-surface px-3 text-xs font-medium text-fg transition hover:border-brand/60 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    上一步
                  </button>
                  {activeStep < 4 && (
                    <button
                      type="button"
                      disabled={!canAdvance}
                      onClick={() => setCurrentStep((activeStep + 1) as 1 | 2 | 3 | 4)}
                      className="h-9 rounded-lg bg-brand px-3 text-xs font-semibold text-[#183500] transition hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      下一步：{nextStepLabels[activeStep - 1]}
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
      {workbenchOpen && (
        <Suspense fallback={(
          <div className="fixed inset-0 z-[90] grid place-items-center bg-black/75 p-4" role="status">
            <p className="rounded-xl border border-line bg-surface px-4 py-3 text-sm text-fg">正在加载 NES 分数采样工作台…</p>
          </div>
        )}>
          <NesScoreWorkbenchModal
            gameName={gameName}
            gameSlug={gameSlug}
            romChoices={romChoices}
            onClose={closeWorkbench}
            returnFocusRef={dialogOpen ? sampleWorkbenchTriggerRef : workbenchTriggerRef}
          />
        </Suspense>
      )}
    </section>
  )
}
