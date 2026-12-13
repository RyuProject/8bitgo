import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { ApiError } from '@/services/api'
import { openAuthModal } from '@/services/authModal'
import { useCurrentUser } from '@/services/auth'
import { useT } from '@/services/i18n'
import {
  createGameGuide,
  deleteGameGuide,
  fetchGameGuides,
  fetchMyGameGuides,
  updateGameGuide,
  type GameGuide,
} from '@/services/gameGuides'

function clipCodePoints(value: string, max: number) {
  return Array.from(value).slice(0, max).join('')
}

function newRequestId() {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID()
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (char) => {
    const value = Math.floor(Math.random() * 16)
    return (char === 'x' ? value : (value & 0x3) | 0x8).toString(16)
  })
}

function errorMessage(error: unknown, emailVerification: string): string {
  if (error instanceof ApiError) {
    const body = error.data as { code?: string } | null
    if (body?.code === 'email_verification_required') return emailVerification
    return error.message
  }
  return error instanceof Error ? error.message : String(error)
}

function statusLabel(status: GameGuide['status'], copy: ReturnType<typeof useT>['game']) {
  if (status === 'published') return copy.guidesStatusPublished
  if (status === 'rejected') return copy.guidesStatusRejected
  if (status === 'hidden') return copy.guidesStatusHidden
  return copy.guidesStatusPending
}

export function GameGuidesSection({ gameSlug, gameTitle }: { gameSlug: string; gameTitle: string }) {
  const t = useT()
  const copy = t.game
  const user = useCurrentUser()
  const sectionRef = useRef<HTMLElement>(null)
  const requestId = useRef('')
  const loadVersion = useRef(0)
  const [nearViewport, setNearViewport] = useState(false)
  const [reload, setReload] = useState(0)
  const [guides, setGuides] = useState<GameGuide[]>([])
  const [nextCursor, setNextCursor] = useState('')
  const [publicLoading, setPublicLoading] = useState(false)
  const [moreLoading, setMoreLoading] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [mine, setMine] = useState<GameGuide[]>([])
  const [mineCursor, setMineCursor] = useState('')
  const [mineOpen, setMineOpen] = useState(false)
  const [mineLoading, setMineLoading] = useState(false)
  const [mineMoreLoading, setMineMoreLoading] = useState(false)
  const [formOpen, setFormOpen] = useState(false)
  const [editingId, setEditingId] = useState('')
  const [title, setTitle] = useState('')
  const [content, setContent] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  useEffect(() => {
    const node = sectionRef.current
    if (!node) return
    if (typeof IntersectionObserver === 'undefined') {
      setNearViewport(true)
      return
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) {
        setNearViewport(true)
        observer.disconnect()
      }
    }, { rootMargin: '700px 0px' })
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  const loadMine = useCallback(async () => {
    if (!user || !nearViewport) {
      setMine([])
      setMineCursor('')
      return
    }
    setMineLoading(true)
    setMine([])
    setMineCursor('')
    try {
      const result = await fetchMyGameGuides(gameSlug)
      setMine(result.items)
      setMineCursor(result.nextCursor || '')
    } catch {
      // 自己的投稿列表可稍后重试，不应该覆盖已经加载成功的公开攻略。
    } finally {
      setMineLoading(false)
    }
  }, [gameSlug, nearViewport, user?.id])

  useEffect(() => {
    if (!nearViewport) return
    const version = ++loadVersion.current
    const controller = new AbortController()
    setPublicLoading(true)
    setLoadError('')
    void fetchGameGuides(gameSlug, '', controller.signal)
      .then((result) => {
        if (version !== loadVersion.current) return
        setGuides(result.items)
        setNextCursor(result.nextCursor || '')
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted || version !== loadVersion.current) return
        setLoadError(cause instanceof Error ? cause.message : String(cause))
      })
      .finally(() => {
        if (version === loadVersion.current) setPublicLoading(false)
      })
    return () => {
      controller.abort()
      loadVersion.current++
    }
  }, [gameSlug, nearViewport, reload])

  useEffect(() => { void loadMine() }, [loadMine])

  const beginWrite = () => {
    setError('')
    setNotice('')
    if (!user) {
      setNotice(copy.guidesLoginHint)
      openAuthModal()
      return
    }
    setFormOpen((open) => !open)
  }

  const resetForm = () => {
    setFormOpen(false)
    setEditingId('')
    setTitle('')
    setContent('')
    requestId.current = ''
    setError('')
  }

  const loadMore = async () => {
    if (!nextCursor || moreLoading) return
    setMoreLoading(true)
    setLoadError('')
    try {
      const result = await fetchGameGuides(gameSlug, nextCursor)
      setGuides((old) => [...old, ...result.items])
      setNextCursor(result.nextCursor || '')
    } catch (cause) {
      setLoadError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setMoreLoading(false)
    }
  }

  const loadMoreMine = async () => {
    if (!mineCursor || mineMoreLoading) return
    setMineMoreLoading(true)
    try {
      const result = await fetchMyGameGuides(gameSlug, mineCursor)
      setMine((old) => [...old, ...result.items])
      setMineCursor(result.nextCursor || '')
    } catch {
      setError(copy.guidesLoadFailed)
    } finally {
      setMineMoreLoading(false)
    }
  }

  const startEdit = (guide: GameGuide) => {
    setEditingId(guide.id)
    setTitle(guide.title)
    setContent(guide.content)
    requestId.current = ''
    setFormOpen(true)
    setError('')
    document.getElementById(`guide-form-${gameSlug}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }

  const removeGuide = async (guide: GameGuide) => {
    if (!window.confirm(copy.guidesConfirmDelete)) return
    setBusy(true)
    setError('')
    try {
      await deleteGameGuide(guide.id)
      setMine((items) => items.filter((item) => item.id !== guide.id))
      setNotice(copy.guidesDeleted)
    } catch (cause) {
      setError(errorMessage(cause, copy.guidesEmailVerification))
    } finally {
      setBusy(false)
    }
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!user || busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      if (editingId) {
        await updateGameGuide(editingId, { title, content })
        setNotice(copy.guidesUpdated)
      } else {
        requestId.current ||= newRequestId()
        await createGameGuide({ requestId: requestId.current, gameSlug, title, content })
        requestId.current = ''
        setNotice(copy.guidesSubmitSuccess)
      }
      resetForm()
      await loadMine()
    } catch (cause) {
      setError(errorMessage(cause, copy.guidesEmailVerification))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section ref={sectionRef} aria-labelledby="game-guides" className="scroll-mt-24">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <h2 id="game-guides" className="flex items-center gap-2 text-xl font-bold leading-7 tracking-[-0.95px] text-[#263329]">
            <span aria-hidden>💡</span><span>{copy.guidesTitle}</span>
          </h2>
          <p className="pt-1 text-sm leading-5 tracking-[-0.15px] text-[#536354]">{copy.guidesSubtitle}</p>
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          {user && <button type="button" onClick={() => { setMineOpen((open) => !open); void loadMine() }} className="rounded-2xl border-2 border-[#dfe4ea] bg-white px-3 py-1.5 text-xs font-bold text-[#263329] shadow-[0_3px_0_0_#dfe4ea] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand">{copy.guidesMySubmissions}</button>}
          <button type="button" onClick={beginWrite} title={copy.guidesWriteHint} className="rounded-2xl border-2 border-[#dfe4ea] bg-white px-3 py-1.5 text-xs font-bold text-[#263329] shadow-[0_3px_0_0_#dfe4ea] transition hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand">
            <span aria-hidden>✏️ </span>{copy.guidesWrite}
          </button>
        </div>
      </div>

      {notice && <p role="status" className="mt-3 rounded-lg bg-brand/10 px-3 py-2 text-sm text-fg">{notice}</p>}
      {error && <p role="alert" className="mt-3 rounded-lg bg-live/10 px-3 py-2 text-sm text-live">{error}</p>}

      {formOpen && <form id={`guide-form-${gameSlug}`} onSubmit={(event) => void submit(event)} className="mt-4 space-y-3 rounded-xl border border-line bg-surface p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-bold">{editingId ? copy.guidesEdit : copy.guidesWrite} · {gameTitle}</h3>
          <button type="button" onClick={resetForm} className="text-sm text-muted underline underline-offset-2">{copy.guidesCancel}</button>
        </div>
        <label className="block text-sm font-semibold" htmlFor={`guide-title-${gameSlug}`}>
          {copy.guidesTitleLabel}<span className="ml-2 text-xs font-normal text-muted">{Array.from(title).length}/120</span>
        </label>
        <input id={`guide-title-${gameSlug}`} value={title} onChange={(event) => { setTitle(clipCodePoints(event.target.value, 120)); if (!editingId) requestId.current = '' }} required className="w-full rounded-lg border border-line bg-bg px-3 py-2 text-sm" placeholder={copy.guidesTitlePlaceholder} />
        <label className="block text-sm font-semibold" htmlFor={`guide-content-${gameSlug}`}>
          {copy.guidesBodyLabel}<span className="ml-2 text-xs font-normal text-muted">{Array.from(content).length}/12000</span>
        </label>
        <textarea id={`guide-content-${gameSlug}`} value={content} onChange={(event) => { setContent(clipCodePoints(event.target.value, 12_000)); if (!editingId) requestId.current = '' }} rows={8} required className="w-full resize-y rounded-lg border border-line bg-bg px-3 py-2 text-sm leading-relaxed" placeholder={copy.guidesBodyPlaceholder} />
        <p className="text-xs text-muted">{copy.guidesWriteHint}</p>
        <div className="flex flex-wrap items-center gap-2">
          <button type="submit" disabled={busy || !title.trim() || !content.trim()} className="rounded-2xl bg-brand px-4 py-2 text-sm font-bold text-white shadow-[0_3px_0_0_var(--color-brand-hover)] disabled:opacity-50">{busy ? copy.guidesSubmitting : editingId ? copy.guidesSave : copy.guidesSubmit}</button>
          {!editingId && <span className="text-xs text-muted">{copy.guidesPendingNote}</span>}
        </div>
      </form>}

      {mineOpen && user && <div className="mt-4 rounded-xl border border-line bg-surface-2 p-4">
        <h3 className="font-bold">{copy.guidesMySubmissions}</h3>
        {mineLoading ? <p className="mt-3 text-sm text-muted">{copy.guidesLoading}</p> : mine.length === 0 ? <p className="mt-3 text-sm text-muted">{copy.guidesEmptyMine}</p> : <ul className="mt-3 space-y-2">
          {mine.map((guide) => <li key={guide.id} className="rounded-lg border border-line bg-surface p-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0"><h4 className="break-words text-sm font-bold">{guide.title}</h4><span className="mt-1 inline-block rounded-full bg-surface-2 px-2 py-0.5 text-xs">{statusLabel(guide.status, copy)}</span></div>
              {(guide.status === 'pending' || guide.status === 'rejected') && <div className="flex gap-2">
                <button type="button" disabled={busy} onClick={() => startEdit(guide)} className="text-xs font-semibold text-brand-hover underline underline-offset-2">{copy.guidesEdit}</button>
                <button type="button" disabled={busy} onClick={() => void removeGuide(guide)} className="text-xs font-semibold text-live underline underline-offset-2">{copy.guidesDelete}</button>
              </div>}
            </div>
            {guide.reviewNote && <p className="mt-2 rounded-md bg-live/5 p-2 text-sm">{copy.guidesReviewNote}: {guide.reviewNote}</p>}
          </li>)}
        </ul>}
        {mineCursor && <button type="button" disabled={mineMoreLoading} onClick={() => void loadMoreMine()} className="mt-3 w-full rounded-lg border border-line bg-surface py-2 text-sm font-semibold disabled:opacity-60">{mineMoreLoading ? copy.guidesLoading : copy.guidesLoadMore}</button>}
      </div>}

      <div className="mt-4 space-y-3">
        {publicLoading || !nearViewport ? <p className="rounded-xl border border-dashed border-line py-8 text-center text-sm text-muted" aria-live="polite">{copy.guidesLoading}</p>
          : loadError && guides.length === 0 ? <div className="rounded-xl border border-dashed border-line p-5 text-center"><p role="alert" className="text-sm text-live">{copy.guidesLoadFailed}</p><button type="button" onClick={() => setReload((n) => n + 1)} className="mt-2 text-sm font-semibold text-brand-hover underline underline-offset-2">{copy.guidesRetry}</button></div>
            : guides.length === 0 ? <div className="grid min-h-[96px] place-items-center rounded-[14px] border border-dashed border-[#dfe4ea] px-4 text-center text-sm leading-5 tracking-[-0.15px] text-[#536354]">{copy.guidesEmpty}</div>
              : guides.map((guide) => <article key={guide.id} className="rounded-xl border border-line bg-surface p-4 sm:p-5">
                <h3 className="break-words text-base font-bold text-fg">{guide.title}</h3>
                <p className="mt-1 text-xs text-muted">{copy.guidesBy} {guide.author.nickname} · {new Date(guide.createdAt).toLocaleDateString()}</p>
                <div className="mt-3 whitespace-pre-wrap break-words text-sm leading-relaxed text-fg">{guide.content}</div>
              </article>)}
        {loadError && guides.length > 0 && <p role="alert" className="text-sm text-live">{copy.guidesLoadFailed} <button type="button" onClick={loadMore} className="underline">{copy.guidesRetry}</button></p>}
        {nextCursor && <button type="button" disabled={moreLoading} onClick={() => void loadMore()} className="w-full rounded-xl border border-line bg-surface py-2.5 text-sm font-semibold text-fg disabled:opacity-60">{moreLoading ? copy.guidesLoading : copy.guidesLoadMore}</button>}
      </div>
    </section>
  )
}
