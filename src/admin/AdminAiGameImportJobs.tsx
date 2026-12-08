import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/Button'
import {
  fetchAiGameImportJob,
  fetchAiGameImportJobs,
  type AiGameImportAsset,
  type AiGameImportJob,
  type AiGameImportJobSummary,
  type AiGameImportStatus,
  type AiGameImportValidationReport,
} from '@/services/aiGameImportJobs'

const FILTERS: Array<[AiGameImportStatus | '', string]> = [
  ['needs_review', '需修正'], ['uploading', '上传中'], ['imported', '已入库'],
  ['published', '已上架'], ['', '全部状态'],
]
const PAGE_SIZE = 50
const STATUS_LABEL: Record<AiGameImportStatus, string> = {
  draft: '草稿', uploading: '上传中', validating: '核验中', needs_review: '需修正',
  ready: '待处理', publishing: '写入正式存储', imported: '已入库（下架）',
  published: '已上架', rejected: '已拒绝', failed: '失败', expired: '已过期',
}
const ASSET_STATUS: Record<AiGameImportAsset['status'], string> = {
  planned: '未上传', uploading: '正在上传', uploaded: '已传到私有暂存区',
  verified: '文件校验通过，尚未公开', failed: '文件处理失败', promoted: '已写入正式 R2',
}

function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '大小未知'
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(2)} MB`
  return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`
}

function formatDate(value: string | null | undefined): string {
  if (!value) return '时间未知'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '时间未知' : date.toLocaleString()
}

function jobGuidance(status: AiGameImportStatus): string {
  if (status === 'needs_review') return '文件没有通过校验，因此尚未创建游戏记录，也没有写入正式 R2。修正 ROM 后重新上传并校验；通过后游戏会自动进入「游戏管理」并保持下架。'
  if (status === 'uploading' || status === 'draft') return '上传尚未完成。任务完成校验并写入正式 R2 前，不会出现在「游戏管理」或 Play 页面。'
  if (status === 'validating' || status === 'publishing' || status === 'ready') return '任务正在处理。只有文件核验通过并成功写入正式 R2 后，才会进入「游戏管理」。'
  if (status === 'imported') return '游戏和文件已写入正式 R2，并已进入「游戏管理」；它目前保持下架，玩家暂时看不到。请在「游戏管理」检查实际开局，确认后手动上架。'
  if (status === 'published') return '游戏已经由管理员上架。请从游戏页面实际开局并确认操作正常。'
  return '此任务不会出现在玩家页面。可根据下方报告检查原因。'
}

function errorsForAsset(report: AiGameImportValidationReport | null | undefined, assetId: string) {
  return (report?.errors || []).filter((error) => error.assetId === assetId).map((error) => error.message)
}

function AssetCard({ asset, report }: { asset: AiGameImportAsset; report?: AiGameImportValidationReport | null }) {
  const errors = errorsForAsset(report, asset.id)
  const label = asset.role === 'cover' ? '封面' : `ROM${asset.language && asset.language !== '*' ? ` · ${asset.language}` : ' · 通用'}`
  return (
    <article className="min-w-0 rounded-xl border border-line bg-bg p-3 sm:p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-xs font-semibold text-muted">{label}</p>
          <h4 className="mt-1 break-all text-sm font-semibold">{asset.name}</h4>
        </div>
        <span className={`rounded-full px-2.5 py-1 text-[11px] font-semibold ${asset.status === 'promoted' ? 'bg-brand/15 text-brand-hover' : errors.length || asset.status === 'failed' ? 'bg-live/10 text-live' : 'bg-surface-2 text-muted'}`}>
          {ASSET_STATUS[asset.status]}
        </span>
      </div>
      <p className="mt-2 text-xs text-muted">{formatBytes(asset.size)} · {asset.extension.toUpperCase()}{asset.width && asset.height ? ` · ${asset.width}×${asset.height}` : ''}</p>
      <p className="mt-1 break-all text-[11px] text-dim">正式 R2 路径：<code>{asset.finalKey}</code></p>
      {errors.length > 0 && <ul className="mt-3 space-y-1 rounded-lg border border-live/25 bg-live/5 p-3 text-xs leading-relaxed text-live" aria-label={`${label}校验错误`}>
        {errors.map((error, index) => <li key={`${asset.id}-${index}`}>{error}</li>)}
      </ul>}
      {asset.errorCode && <p className="mt-2 text-[11px] text-dim">处理标记：{asset.errorCode}</p>}
    </article>
  )
}

function JobDetails({ job }: { job: AiGameImportJob }) {
  const report = job.validationReport
  return (
    <section className="mt-5 rounded-2xl border border-line bg-surface p-4 sm:p-5" aria-labelledby="ai-import-job-detail-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id="ai-import-job-detail-title" className="break-all text-lg font-bold">{String(job.metadata?.title || job.slug)}</h2>
          <p className="mt-1 text-xs text-muted">{job.platform} · {job.slug} · 任务编号 {job.id}</p>
        </div>
        <span className="rounded-full bg-surface-2 px-3 py-1 text-xs font-semibold">{STATUS_LABEL[job.status]}</span>
      </div>
      <p className="mt-4 rounded-xl border border-line bg-bg p-3 text-sm leading-relaxed">{jobGuidance(job.status)}</p>
      {report && <div className="mt-4 rounded-xl border border-line bg-bg p-3">
        <h3 className="text-sm font-semibold">文件校验报告</h3>
        <p className="mt-1 text-xs text-muted">检查时间：{formatDate(report.checkedAt)} · 自动开机验证：{report.checks?.emulatorBoot ? '已完成' : '未执行'}</p>
        {report.recommendation && <p className="mt-2 text-sm leading-relaxed">{report.recommendation}</p>}
        {(report.warnings || []).length > 0 && <ul className="mt-2 space-y-1 text-xs leading-relaxed text-amber-700 dark:text-amber-200">
          {report.warnings?.map((warning, index) => <li key={`warning-${index}`}>{warning.message}</li>)}
        </ul>}
      </div>}
      <div className="mt-4 grid gap-3">
        {job.assets.map((asset) => <AssetCard key={asset.id} asset={asset} report={report} />)}
      </div>
      {job.status === 'imported' && <div className="mt-4"><Button to="/admin/games" variant="secondary" size="sm">打开游戏管理核对开局</Button></div>}
    </section>
  )
}

export function AdminAiGameImportJobs() {
  const [filter, setFilter] = useState<AiGameImportStatus | ''>('needs_review')
  const [cursors, setCursors] = useState([''])
  const [items, setItems] = useState<AiGameImportJobSummary[]>([])
  const [nextCursor, setNextCursor] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [selectedId, setSelectedId] = useState('')
  const [detail, setDetail] = useState<AiGameImportJob | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState('')
  const loadVersion = useRef(0)
  const detailVersion = useRef(0)
  const cursor = cursors.at(-1) || ''

  const load = useCallback(async () => {
    const version = ++loadVersion.current
    setLoading(true)
    setError('')
    try {
      const result = await fetchAiGameImportJobs({ status: filter, cursor, limit: PAGE_SIZE })
      if (version !== loadVersion.current) return
      setItems(result.items)
      setNextCursor(result.nextCursor)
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

  const open = async (item: AiGameImportJobSummary) => {
    const version = ++detailVersion.current
    setSelectedId(item.id)
    setDetail(null)
    setDetailError('')
    setDetailLoading(true)
    try {
      const job = await fetchAiGameImportJob(item.id)
      if (version === detailVersion.current) setDetail(job)
    } catch (cause) {
      if (version === detailVersion.current) setDetailError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (version === detailVersion.current) setDetailLoading(false)
    }
  }

  return (
    <div className="space-y-5 p-4 sm:p-6">
      <header>
        <h1 className="text-xl font-bold">AI 入库任务</h1>
        <p className="mt-1 max-w-3xl text-sm leading-relaxed text-muted">
          查看每个 AI 提交的实际入库状态、ROM/封面上传状态和校验原因。只有正式 R2 写入成功后才会加入「游戏管理」；导入游戏默认下架，需人工检查开局后再上架。
        </p>
      </header>

      <div className="flex gap-2 overflow-x-auto" role="group" aria-label="AI 入库任务状态筛选">
        {FILTERS.map(([value, label]) => <button key={value || 'all'} type="button" aria-pressed={filter === value} onClick={() => { setFilter(value); setCursors(['']); setSelectedId(''); setDetail(null) }} className={`shrink-0 rounded-lg border px-3 py-2 text-sm ${filter === value ? 'border-brand bg-brand-soft font-semibold' : 'border-line bg-surface'}`}>{label}</button>)}
        <Button type="button" size="sm" variant="secondary" disabled={loading} onClick={() => void load()} className="ml-auto">{loading ? '刷新中…' : '刷新'}</Button>
      </div>

      {error && <p role="alert" className="rounded-lg bg-live/10 p-3 text-sm text-live">{error}</p>}
      {loading ? <p className="rounded-xl border border-dashed border-line py-10 text-center text-sm text-muted" aria-live="polite">正在读取 AI 入库任务…</p>
        : items.length === 0 ? <p className="rounded-xl border border-dashed border-line py-10 text-center text-sm text-muted">{error ? '暂时无法读取任务。' : '此状态下没有入库任务。'}</p>
          : <div className="space-y-3">
            {items.map((item) => <button key={item.id} type="button" aria-pressed={selectedId === item.id} onClick={() => void open(item)} className={`block w-full rounded-xl border bg-surface p-4 text-left transition-colors sm:p-5 ${selectedId === item.id ? 'border-brand ring-2 ring-brand/20' : 'border-line hover:bg-surface-2'}`}>
              <span className="flex flex-wrap items-start justify-between gap-3">
                <span className="min-w-0">
                  <span className="block break-all text-base font-bold">{item.slug}</span>
                  <span className="mt-1 block text-xs text-muted">{item.platform} · 提交 {formatDate(item.created_at)} · 最近更新 {formatDate(item.updated_at)}</span>
                </span>
                <span className="rounded-full bg-surface-2 px-3 py-1 text-xs font-semibold">{STATUS_LABEL[item.status]}</span>
              </span>
              {(item.validationReport?.errors || []).length > 0 && <span className="mt-3 block text-sm text-live">{item.validationReport?.errors?.[0]?.message}{(item.validationReport?.errors?.length || 0) > 1 ? ` 等 ${item.validationReport?.errors?.length} 个问题` : ''}</span>}
            </button>)}
          </div>}

      {(cursors.length > 1 || nextCursor) && <nav className="flex items-center justify-between gap-3" aria-label="AI 入库任务分页">
        <Button size="sm" variant="secondary" disabled={loading || cursors.length <= 1} onClick={() => setCursors((value) => value.slice(0, -1))}>上一页</Button>
        <span className="text-xs text-muted">第 {cursors.length} 页 · 最多 {PAGE_SIZE} 条</span>
        <Button size="sm" variant="secondary" disabled={loading || !nextCursor} onClick={() => setCursors((value) => [...value, nextCursor])}>下一页</Button>
      </nav>}

      {detailLoading && <p className="rounded-xl border border-dashed border-line py-8 text-center text-sm text-muted" aria-live="polite">正在读取文件与校验详情…</p>}
      {detailError && <p role="alert" className="rounded-lg bg-live/10 p-3 text-sm text-live">{detailError}</p>}
      {detail && <JobDetails job={detail} />}
    </div>
  )
}
