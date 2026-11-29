import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/Button'
import {
  fetchGameSubmissionQueue,
  getGameSubmissionDownloadUrl,
  markGameSubmissionImported,
  reviewGameSubmission,
  type GameSubmission,
} from '@/services/gameSubmissions'

const TABS = [
  ['pending', '待审核'], ['approved', '待导入'], ['rejected', '未通过'], ['all', '全部'],
] as const
const PAGE_SIZE = 50

/** 管理页只需显示文件大小，避免依赖包含模拟器键位与核心配置的大型通用模块。 */
function formatSubmissionBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

export function AdminGameSubmissions() {
  const [filter, setFilter] = useState('pending')
  const [cursors, setCursors] = useState([''])
  const [items, setItems] = useState<GameSubmission[]>([])
  const [loading, setLoading] = useState(true)
  const [nextCursor, setNextCursor] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notes, setNotes] = useState<Record<string, string>>({})
  const [slugs, setSlugs] = useState<Record<string, string>>({})
  const loadVersion = useRef(0)
  const cursor = cursors[cursors.length - 1] || ''

  const load = useCallback(async () => {
    const version = ++loadVersion.current
    setError('')
    setItems([])
    setNextCursor('')
    setLoading(true)
    try {
      const result = await fetchGameSubmissionQueue(filter, cursor, PAGE_SIZE)
      if (version !== loadVersion.current) return
      setItems(result.items)
      setNextCursor(result.nextCursor || '')
    } catch (cause) {
      if (version === loadVersion.current) setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (version === loadVersion.current) setLoading(false)
    }
  }, [filter, cursor])
  useEffect(() => {
    void load()
    return () => { loadVersion.current++ }
  }, [load])

  const review = async (item: GameSubmission, action: 'approve' | 'reject') => {
    setBusy(item.id); setError('')
    try { await reviewGameSubmission(item.id, action, notes[item.id] || ''); await load() }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { setBusy('') }
  }
  const imported = async (item: GameSubmission) => {
    setBusy(item.id); setError('')
    try { await markGameSubmissionImported(item.id, slugs[item.id] || ''); await load() }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { setBusy('') }
  }
  const download = async (item: GameSubmission, fileId: string) => {
    setBusy(fileId); setError('')
    try {
      const result = await getGameSubmissionDownloadUrl(item.id, fileId)
      window.location.assign(result.url)
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { setBusy('') }
  }

  return (
    <div className="space-y-5 p-4 sm:p-6">
      <header>
        <h1 className="text-xl font-bold">用户 ROM 投稿审核</h1>
        <p className="mt-1 max-w-3xl text-sm leading-relaxed text-muted">
          用户文件留在私有暂存区。批准只代表可以进入管理员导入流程；请先用现有游戏编辑器核对文件、ROM 完整性和可启动性，导入正式游戏库后再标记完成。
        </p>
      </header>
      <div className="flex gap-2 overflow-x-auto" role="group" aria-label="投稿状态筛选">
        {TABS.map(([value, label]) => <button key={value} type="button" aria-pressed={filter === value} onClick={() => { setFilter(value); setCursors(['']) }} className={`shrink-0 rounded-lg border px-3 py-2 text-sm ${filter === value ? 'border-brand bg-brand-soft font-semibold' : 'border-line bg-surface'}`}>{label}</button>)}
      </div>
      {error && <p role="alert" className="rounded-lg bg-live/10 p-3 text-sm text-live">{error}</p>}
      {loading ? <p className="rounded-xl border border-dashed border-line py-10 text-center text-sm text-muted" aria-live="polite">正在读取投稿…</p> : items.length === 0 ? <p className="rounded-xl border border-dashed border-line py-10 text-center text-sm text-muted">{error ? '暂时无法读取投稿。' : '此筛选下没有投稿。'}</p> : <div className="space-y-3">
        {items.map((item) => <article key={item.id} className="rounded-xl border border-line bg-surface p-4 sm:p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-lg font-bold">{item.title}</h2>
              <p className="mt-1 text-xs text-muted">{item.platform}{item.year ? ` · ${item.year}` : ''} · {item.status} · {new Date(item.createdAt).toLocaleString()}</p>
              <p className="mt-1 text-xs text-muted">提交人：{item.submitter?.nickname || '已注销账号'} {item.submitter?.email ? `· ${item.submitter.email}` : ''} {item.submitter?.emailVerified ? '· 邮箱已验证' : ''}</p>
            </div>
            <span className="rounded-full bg-surface-2 px-3 py-1 text-xs">{item.status}</span>
          </div>
          {item.description && <p className="mt-3 whitespace-pre-wrap text-sm">{item.description}</p>}
          {item.sourceUrl && <a className="mt-2 inline-block break-all text-sm text-brand-hover underline" href={item.sourceUrl} target="_blank" rel="noopener noreferrer">来源链接：{item.sourceUrl}</a>}
          <ul className="mt-3 divide-y divide-line rounded-lg border border-line">
            {item.files.map((file) => <li key={file.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
              <span className="min-w-0 break-all">{file.name} <span className="text-xs text-dim">· {formatSubmissionBytes(file.size)}</span></span>
              <Button size="sm" variant="secondary" disabled={busy === file.id} onClick={() => void download(item, file.id)}>{busy === file.id ? '准备中…' : '下载私有文件'}</Button>
            </li>)}
          </ul>
          {item.reviewNote && <p className="mt-3 rounded-lg bg-surface-2 p-3 text-sm">审核说明：{item.reviewNote}</p>}
          {item.status === 'pending' && <div className="mt-4 space-y-2">
            <textarea maxLength={2000} value={notes[item.id] || ''} onChange={(event) => setNotes((old) => ({ ...old, [item.id]: event.target.value }))} rows={2} placeholder="拒绝时填写原因；通过时可留内部说明" className="w-full rounded-lg border border-line bg-surface-2 px-3 py-2 text-sm" />
            <div className="flex flex-wrap gap-2">
              <Button size="sm" disabled={Boolean(busy)} onClick={() => void review(item, 'approve')}>通过审核</Button>
              <Button size="sm" variant="secondary" disabled={Boolean(busy) || (notes[item.id] || '').trim().length < 3} onClick={() => void review(item, 'reject')}>拒绝并告知原因</Button>
            </div>
          </div>}
          {item.status === 'approved' && <div className="mt-4 flex flex-col gap-2 sm:flex-row">
            <input value={slugs[item.id] ?? item.importedGameSlug ?? ''} onChange={(event) => setSlugs((old) => ({ ...old, [item.id]: event.target.value }))} placeholder="导入正式游戏后的 slug" className="h-10 min-w-0 flex-1 rounded-lg border border-line bg-surface-2 px-3 text-sm" />
            <Button size="sm" disabled={Boolean(busy) || !(slugs[item.id] ?? item.importedGameSlug ?? '').trim()} onClick={() => void imported(item)}>标记已导入</Button>
          </div>}
        </article>)}
      </div>}
      {(cursors.length > 1 || nextCursor) && <nav className="flex items-center justify-between gap-3" aria-label="投稿分页">
        <Button size="sm" variant="secondary" disabled={loading || Boolean(busy) || cursors.length <= 1} onClick={() => setCursors((value) => value.slice(0, -1))}>上一页</Button>
        <span className="text-xs text-muted">第 {cursors.length} 页</span>
        <Button size="sm" variant="secondary" disabled={loading || Boolean(busy) || !nextCursor} onClick={() => setCursors((value) => [...value, nextCursor])}>下一页</Button>
      </nav>}
    </div>
  )
}
