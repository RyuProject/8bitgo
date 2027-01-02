import { lazy, Suspense, useCallback, useEffect, useState } from 'react'
import { Button } from '@/components/ui/Button'
import { api } from '@/services/api'
import { forgetScoreBoardConfigured } from '@/services/scoreBoard'
import { failedLegacyChunkFile, importWithRetry, lazyChunkFile, tagLazyFailure } from '@/services/moduleLinkRecovery'
import type { Game } from '@/types'
import { normalizeScoreProfile, serializeScoreProfile, type ScorePlatform, type ScoreProfileInput } from '../../shared/score-profile.js'
import { describeScoreEncoding, formatScoreAddress, SCORE_PLATFORM_LABEL } from './scoreProfileFormat'
import type { AdminScoreView, ScoreRomChoice } from './ScoreWorkbench'

// 工作台要带上整个模拟器，只在点开时才加载。
const loadWorkbench = () => import('./ScoreWorkbench')
const workbenchChunk = lazyChunkFile(loadWorkbench)
const ScoreWorkbenchModal = lazy(() => importWithRetry(loadWorkbench, workbenchChunk, import.meta.url)
  .catch((error: unknown) => {
    tagLazyFailure(error, workbenchChunk ?? failedLegacyChunkFile(error), 'ScoreWorkbenchModal')
    throw error
  })
  .then((module) => ({ default: module.ScoreWorkbenchModal })))

function ProfileLine({ profile }: { profile: ScoreProfileInput }) {
  const normalized = normalizeScoreProfile(profile)
  if (!normalized) return <span className="text-live">这一份布局已经不合法（可能改过平台），请删掉重新识别。</span>
  return (
    <span>
      <b className="font-mono text-fg">{formatScoreAddress(normalized.region, normalized.byteOffsets)}</b>
      {' · '}{describeScoreEncoding(normalized.encoding, normalized.scoreMultiplier, normalized.byteOffsets)}
      {normalized.displayDigits ? ` · 画面 ${normalized.displayDigits} 位` : ''}
    </span>
  )
}

/**
 * 游戏编辑页里的「分数识别」：看当前生效的布局、打开智能识别、删除；
 * 「手动粘贴 JSON」只是给已有布局（别处导出的、内置的）留的后门，正常流程用不到。
 */
export function ScoreRecognitionSection({
  game,
  gameName,
  romChoices,
  unavailableReason,
}: {
  game: Game | undefined
  gameName: string
  romChoices: readonly ScoreRomChoice[]
  unavailableReason: string | null
}) {
  const [view, setView] = useState<AdminScoreView | null>(null)
  const [loadError, setLoadError] = useState('')
  const [open, setOpen] = useState(false)
  const [manual, setManual] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const slug = !unavailableReason && game ? game.slug : ''
  const reason = unavailableReason || (!romChoices.length ? '先给这款游戏绑定 ROM。' : null)

  useEffect(() => {
    if (!slug) return
    let active = true
    setLoadError('')
    api.get<AdminScoreView>(`/api/admin/scores/${encodeURIComponent(slug)}`, true)
      .then((next) => { if (active) setView(next) })
      .catch((error: unknown) => { if (active) setLoadError(error instanceof Error ? error.message : '读取失败') })
    return () => { active = false }
  }, [slug])

  const onSaved = useCallback((next: AdminScoreView) => setView(next), [])
  const close = useCallback(() => setOpen(false), [])

  const remove = async (romSha256: string | null) => {
    if (!slug || !window.confirm('删除这份分数布局？玩家的分数榜会退回内置布局或关闭（已有成绩保留）。')) return
    setBusy(true)
    try {
      const query = romSha256 ? `?romSha256=${encodeURIComponent(romSha256)}` : ''
      setView(await api.del<AdminScoreView>(`/api/admin/scores/${encodeURIComponent(slug)}${query}`, true))
      forgetScoreBoardConfigured(slug)
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '删除失败')
    } finally {
      setBusy(false)
    }
  }

  const saveManual = async () => {
    if (!slug || !game) return
    let raw: unknown
    try {
      raw = JSON.parse(manual)
    } catch {
      setMessage('不是合法的 JSON。')
      return
    }
    const profile = normalizeScoreProfile({ ...(raw as object), gameSlug: slug, platform: game.platform })
    if (!profile) {
      setMessage('布局不合法：检查 region、byteOffsets、encoding。')
      return
    }
    setBusy(true)
    try {
      setView(await api.put<AdminScoreView>(`/api/admin/scores/${encodeURIComponent(slug)}`, { profile: serializeScoreProfile(profile) }, true))
      forgetScoreBoardConfigured(slug)
      setManual('')
      setMessage('已保存。')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '保存失败')
    } finally {
      setBusy(false)
    }
  }

  const platformLabel = game && SCORE_PLATFORM_LABEL[game.platform as ScorePlatform]
  const entryCount = view?.entryCounts.reduce((sum, row) => sum + row.count, 0) ?? 0

  return (
    <section id="game-score" className="scroll-mt-14 space-y-3 rounded-xl border border-line p-4">
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold">分数识别{platformLabel ? ` · ${platformLabel}` : ''}</h3>
          <p className="mt-1 text-xs text-muted">
            从游戏内存读当前分数，玩家就能在播放器里上分数榜。开着游戏玩一会儿、确认一两次画面分数就能识别出来，保存即生效。
          </p>
        </div>
        <Button size="sm" onClick={() => setOpen(true)} disabled={Boolean(reason)} title={reason ?? undefined}>智能识别分数</Button>
      </header>
      {reason && <p className="rounded-lg bg-surface-2 px-3 py-2 text-xs text-muted">{reason}</p>}
      {loadError && <p className="text-xs text-live">读取分数配置失败：{loadError}</p>}

      {view && (
        <div className="space-y-2 text-xs text-muted">
          {view.profiles.length === 0 && view.builtin.length === 0 && <p>还没有配置，玩家看不到分数榜。</p>}
          {view.profiles.map((row) => (
            <div key={row.romSha256 ?? 'all'} className="flex flex-wrap items-center gap-2 rounded-lg bg-surface-2 px-3 py-2">
              <span className="rounded bg-brand-soft px-1.5 py-0.5 text-[10px] font-bold text-brand-hover">已启用</span>
              {row.profile ? <ProfileLine profile={row.profile} /> : <span className="text-live">布局损坏</span>}
              <span>· {row.romSha256 ? `ROM ${row.romSha256.slice(0, 12)}…` : '所有 ROM 版本'}</span>
              {row.updatedAt && <span>· {row.updatedAt.slice(0, 10)}</span>}
              <button type="button" className="ml-auto text-live hover:underline" disabled={busy} onClick={() => void remove(row.romSha256)}>删除</button>
            </div>
          ))}
          {view.builtin.map((profile) => (
            <div key={`builtin-${profile.romSha256 ?? 'all'}`} className="flex flex-wrap items-center gap-2 rounded-lg border border-dashed border-line px-3 py-2">
              <span className="rounded bg-surface-2 px-1.5 py-0.5 text-[10px] font-bold">内置</span>
              <ProfileLine profile={profile} />
              <span>· {view.profiles.length ? '被上面的后台配置覆盖' : '生效中'}</span>
            </div>
          ))}
          {entryCount > 0 && <p>已有 {entryCount} 条玩家成绩。</p>}
        </div>
      )}

      {slug && (
        <details className="text-xs text-muted">
          <summary className="cursor-pointer">手动粘贴布局 JSON（高级）</summary>
          <textarea
            value={manual}
            onChange={(event) => setManual(event.target.value)}
            rows={5}
            placeholder='{"region":"ram","byteOffsets":[2013,2014],"encoding":{"kind":"decimal-digits","byteOrder":"big"},"version":"…"}'
            className="mt-2 w-full rounded-lg border border-line bg-bg p-2 font-mono text-[11px] text-fg"
          />
          <Button size="sm" variant="secondary" className="mt-1" disabled={busy || !manual.trim()} onClick={() => void saveManual()}>保存</Button>
        </details>
      )}
      {message && <p role="status" className="text-xs text-fg">{message}</p>}

      {open && game && (
        <Suspense fallback={null}>
          <ScoreWorkbenchModal game={game} gameName={gameName} romChoices={romChoices} onClose={close} onSaved={onSaved} />
        </Suspense>
      )}
    </section>
  )
}
