import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/Button'
import { fetchAdminGameGuides, reviewGameGuide, type GameGuide, type GameGuideReviewAction } from '@/services/gameGuides'

const FILTERS = [
  ['pending', '待审核'], ['published', '已发布'], ['rejected', '已驳回'],
  ['hidden', '已隐藏'], ['deleted', '作者已撤回'], ['all', '全部'],
] as const
const PAGE_SIZE = 40

function statusLabel(status: GameGuide['status'], deletedAt?: string | null) {
  if (deletedAt) return '作者已撤回'
  if (status === 'published') return '已发布'
  if (status === 'rejected') return '已驳回'
  if (status === 'hidden') return '已隐藏'
  return '待审核'
}

export function AdminGameGuides() {
  const [filter, setFilter] = useState('pending')
  const [page, setPage] = useState(1)
  const [items, setItems] = useState<GameGuide[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notes, setNotes] = useState<Record<string, string>>({})
  const loadVersion = useRef(0)

  const load = useCallback(async () => {
    const version = ++loadVersion.current
    setLoading(true)
    setError('')
    try {
      const result = await fetchAdminGameGuides(filter, page, PAGE_SIZE)
      if (version !== loadVersion.current) return
      setItems(result.items)
      setTotal(result.total)
      if (result.page !== page) setPage(result.page)
    } catch (cause) {
      if (version === loadVersion.current) setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (version === loadVersion.current) setLoading(false)
    }
  }, [filter, page])

  useEffect(() => {
    void load()
    return () => { loadVersion.current++ }
  }, [load])

  const review = async (guide: GameGuide, action: GameGuideReviewAction) => {
    const note = notes[guide.id] || ''
    if (action === 'reject' && note.trim().length < 3) {
      setError('驳回时请写明至少 3 个字符的原因。')
      return
    }
    setBusy(guide.id)
    setError('')
    try {
      await reviewGameGuide(guide.id, action, note)
      await load()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy('')
    }
  }

  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE))

  return (
    <main className="space-y-5 p-4 sm:p-6">
      <header>
        <h1 className="text-xl font-bold">游戏攻略审核</h1>
        <p className="mt-1 max-w-3xl text-sm leading-relaxed text-muted">玩家投稿默认不可见。发布前核对攻略内容与游戏归属；驳回时填写的原因会显示给投稿人。正文按纯文本显示。</p>
      </header>
      <div className="flex gap-2 overflow-x-auto pb-1" role="group" aria-label="攻略状态筛选">
        {FILTERS.map(([value, label]) => <button key={value} type="button" aria-pressed={filter === value} onClick={() => { setFilter(value); setPage(1) }} className={`shrink-0 rounded-lg border px-3 py-2 text-sm ${filter === value ? 'border-brand bg-brand-soft font-semibold' : 'border-line bg-surface'}`}>{label}</button>)}
      </div>
      {error && <p role="alert" className="rounded-lg bg-live/10 p-3 text-sm text-live">{error}</p>}
      {loading ? <p className="rounded-xl border border-dashed border-line py-10 text-center text-sm text-muted" aria-live="polite">正在读取攻略…</p>
        : items.length === 0 ? <p className="rounded-xl border border-dashed border-line py-10 text-center text-sm text-muted">此筛选下没有攻略。</p>
          : <div className="space-y-3">
            {items.map((guide) => <article key={guide.id} className="rounded-xl border border-line bg-surface p-4 sm:p-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <h2 className="break-words text-lg font-bold">{guide.title}</h2>
                  <p className="mt-1 text-xs text-muted">游戏：<a className="text-brand-hover underline" href={`/games/${encodeURIComponent(guide.gameSlug || '')}`} target="_blank" rel="noreferrer">{guide.gameTitle || guide.gameSlug}</a> · {new Date(guide.createdAt).toLocaleString()}</p>
                  <p className="mt-1 break-all text-xs text-muted">投稿人：{guide.submitter?.nickname || '已注销账号'}{guide.submitter?.email ? ` · ${guide.submitter.email}` : ''}</p>
                </div>
                <span className="shrink-0 rounded-full bg-surface-2 px-3 py-1 text-xs">{statusLabel(guide.status, guide.deletedAt)}</span>
              </div>
              <div className="mt-4 max-h-[32rem] overflow-auto whitespace-pre-wrap break-words rounded-lg bg-surface-2 p-3 text-sm leading-relaxed">{guide.content}</div>
              {guide.reviewNote && <p className="mt-3 rounded-lg border border-line bg-bg p-3 text-sm">最近审核说明：{guide.reviewNote}</p>}
              <div className="mt-4 space-y-2">
                <label className="block text-xs font-semibold" htmlFor={`guide-review-${guide.id}`}>审核说明（驳回必填；其它操作可选）</label>
                <textarea id={`guide-review-${guide.id}`} maxLength={1000} rows={2} value={notes[guide.id] || ''} onChange={(event) => setNotes((old) => ({ ...old, [guide.id]: event.target.value }))} className="w-full rounded-lg border border-line bg-bg px-3 py-2 text-sm" />
                <div className="flex flex-wrap gap-2">
                  {guide.deletedAt ? <Button size="sm" disabled={Boolean(busy)} onClick={() => void review(guide, 'restore')}>恢复为待审核</Button>
                    : guide.status === 'pending' ? <>
                      <Button size="sm" disabled={Boolean(busy)} onClick={() => void review(guide, 'publish')}>发布攻略</Button>
                      <Button size="sm" variant="danger" disabled={Boolean(busy) || (notes[guide.id] || '').trim().length < 3} onClick={() => void review(guide, 'reject')}>驳回投稿</Button>
                    </>
                      : guide.status === 'published' ? <Button size="sm" variant="secondary" disabled={Boolean(busy)} onClick={() => void review(guide, 'hide')}>下架攻略</Button>
                        : <Button size="sm" disabled={Boolean(busy)} onClick={() => void review(guide, 'publish')}>重新发布</Button>}
                  {busy === guide.id && <span className="self-center text-xs text-muted">正在保存…</span>}
                </div>
              </div>
            </article>)}
          </div>}
      {!loading && total > 0 && <div className="flex items-center justify-between gap-3 text-sm">
        <span className="text-muted">共 {total} 篇 · 第 {page}/{pageCount} 页</span>
        <div className="flex gap-2">
          <Button size="sm" variant="secondary" disabled={page <= 1 || Boolean(busy)} onClick={() => setPage((n) => Math.max(1, n - 1))}>上一页</Button>
          <Button size="sm" variant="secondary" disabled={page >= pageCount || Boolean(busy)} onClick={() => setPage((n) => Math.min(pageCount, n + 1))}>下一页</Button>
        </div>
      </div>}
    </main>
  )
}
