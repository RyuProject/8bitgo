import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import { Button } from '@/components/ui/Button'
import { formatBytes } from '@/lib/emulator'
import { useT } from '@/services/i18n'
import { platformLabel } from '@/services/i18nData'
import { useLang } from '@/services/lang'
import {
  cancelGameSubmission,
  completeGameSubmission,
  createGameSubmission,
  fetchMyGameSubmissions,
  getSubmissionUploadCredentials,
  type GameSubmission,
  type GameSubmissionStatus,
} from '@/services/gameSubmissions'
import { ALLOWED_GAME_SUBMISSION_EXT } from '../../../shared/game-submission.js'
import { GAME_SUBMISSION_PLATFORM_IDS, orderGameSubmissionFiles, submissionFileNameKey } from '../../../shared/game-submission.js'

const STATES: Record<GameSubmissionStatus, keyof ReturnType<typeof useT>['profile']> = {
  uploading: 'romSubmissionStatusUploading', pending: 'romSubmissionStatusPending',
  approved: 'romSubmissionStatusApproved', rejected: 'romSubmissionStatusRejected',
  imported: 'romSubmissionStatusImported', cancelled: 'romSubmissionStatusCancelled', expired: 'romSubmissionStatusExpired',
}

interface PendingSubmissionDraft {
  signature: string
  requestId: string
}

function draftStorageKey(userId: string): string {
  return `8bitgo.game-submission.request.${userId}`
}

function readDraft(userId: string, signature: string): string | null {
  try {
    const raw = sessionStorage.getItem(draftStorageKey(userId))
    if (!raw) return null
    const draft = JSON.parse(raw) as PendingSubmissionDraft
    return draft.signature === signature && /^[0-9a-f-]{36}$/i.test(draft.requestId) ? draft.requestId : null
  } catch { return null }
}

function saveDraft(userId: string, signature: string, requestId: string): void {
  try { sessionStorage.setItem(draftStorageKey(userId), JSON.stringify({ signature, requestId })) }
  catch { /* 存储被禁用时仍能正常提交，只是刷新后无法复用请求编号。 */ }
}

function clearDraft(userId: string): void {
  try { sessionStorage.removeItem(draftStorageKey(userId)) } catch { /* 不影响投稿状态 */ }
}

/** 只采样文件头、中、尾用于建单重试去重，避免个人中心提前引入模拟器/管理上传共享模块。 */
async function submissionFileFingerprint(file: Blob): Promise<string | null> {
  if (!globalThis.crypto?.subtle) return null
  const sample = 64 * 1024
  const offsets = [0, Math.max(0, Math.floor(file.size / 2) - sample / 2), Math.max(0, file.size - sample)]
  try {
    const chunks = await Promise.all(offsets.map((at) => file.slice(at, at + sample).arrayBuffer()))
    const bytes = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.byteLength, 0))
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(new Uint8Array(chunk), offset)
      offset += chunk.byteLength
    }
    const hash = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes))
    return [...hash].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  } catch {
    return null
  }
}

export function GameRomSubmissions({ userId }: { userId: string }) {
  const t = useT()
  const lang = useLang()
  const [items, setItems] = useState<GameSubmission[]>([])
  const [loading, setLoading] = useState(true)
  const [busyId, setBusyId] = useState('')
  const [progress, setProgress] = useState(0)
  const [error, setError] = useState('')
  const [title, setTitle] = useState('')
  const [platform, setPlatform] = useState('nes')
  const [year, setYear] = useState('')
  const [description, setDescription] = useState('')
  const [sourceUrl, setSourceUrl] = useState('')
  const [rightsConfirmed, setRightsConfirmed] = useState(false)
  const [selectedFiles, setSelectedFiles] = useState<File[]>([])
  const operationBusy = useRef(false)
  const accept = useMemo(() => ALLOWED_GAME_SUBMISSION_EXT.map((ext) => `.${ext}`).join(','), [])

  const load = useCallback(async () => {
    try {
      const result = await fetchMyGameSubmissions()
      setItems(result.items)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally { setLoading(false) }
  }, [])
  useEffect(() => { void load() }, [load])

  const uploadFiles = async (submissionId: string, files: File[], operationReserved = false) => {
    if (!operationReserved) {
      if (operationBusy.current) return
      operationBusy.current = true
    }
    setBusyId(submissionId)
    setProgress(0)
    setError('')
    try {
      // 分片上传器只在用户真的开始传 ROM 时下载，避免占用个人中心首屏与模拟器启动图。
      const { uploadRomMultipart } = await import('@/services/romMultipart')
      const credentials = await getSubmissionUploadCredentials(submissionId)
      const expected = [...credentials.files].sort((a, b) => a.position - b.position)
      const workerApi = credentials.workerUrl?.trim()
      if (!workerApi) throw new Error('ROM 暂存服务暂时不可用，请稍后重试。')
      const orderedFiles = orderGameSubmissionFiles(expected, files)
      if (!orderedFiles) {
        throw new Error(t.profile.romSubmissionFileMismatch)
      }
      if (expected.some((entry) => entry.sizeMismatch)) throw new Error('暂存对象长度与投稿记录不符，请撤回后重新提交。')
      const total = expected.reduce((sum, entry) => sum + entry.size, 0)
      let completeBytes = expected.reduce((sum, entry) => sum + (entry.uploaded ? entry.size : 0), 0)
      setProgress(Math.round((completeBytes / total) * 100))
      for (let i = 0; i < expected.length; i++) {
        const entry = expected[i]
        if (entry.uploaded) continue
        const file = orderedFiles[i]
        await uploadRomMultipart(file, entry.key, (pct) => {
          setProgress(Math.min(99, Math.round(((completeBytes + entry.size * pct / 100) / total) * 100)))
        }, undefined, undefined, false, undefined, undefined, { api: workerApi, token: entry.token })
        completeBytes += entry.size
        setProgress(Math.min(99, Math.round((completeBytes / total) * 100)))
      }
      await completeGameSubmission(submissionId)
      setProgress(100)
      await load()
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      await load()
      setError(message)
    } finally {
      if (!operationReserved) {
        operationBusy.current = false
        setBusyId('')
      }
    }
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setError('')
    if (operationBusy.current) return
    if (!rightsConfirmed) { setError(t.profile.romSubmissionRightsRequired); return }
    if (!selectedFiles.length || selectedFiles.length > 8) { setError('请选择 1–8 个 ROM 文件。'); return }
    if (new Set(selectedFiles.map((file) => submissionFileNameKey(file.name))).size !== selectedFiles.length) {
      setError(t.profile.romSubmissionDuplicateFile)
      return
    }
    const total = selectedFiles.reduce((sum, file) => sum + file.size, 0)
    if (selectedFiles.some((file) => file.size <= 0 || file.size > 256 * 1024 * 1024) || total > 512 * 1024 * 1024) {
      setError('单个文件不能超过 256 MB，每次提交总量不能超过 512 MB。')
      return
    }
    operationBusy.current = true
    setBusyId('new')
    try {
      // 建单响应可能在弱网下丢失。把短期幂等编号与轻量头/中/尾文件指纹保存在当前标签页，
      // 刷新后重新选择同一批文件仍会复用原请求；不同内容不会误绑到先前的暂存 key。
      const fingerprints = await Promise.all(selectedFiles.map((file) => submissionFileFingerprint(file)))
      const signature = fingerprints.every(Boolean)
        ? await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([
          userId, title, platform, year, description, sourceUrl, rightsConfirmed,
          selectedFiles.map((file, index) => [file.name, file.size, file.lastModified, fingerprints[index]]),
        ]))).then((digest) => [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join(''))
        : ''
      const requestId = signature ? (readDraft(userId, signature) || crypto.randomUUID()) : crypto.randomUUID()
      if (signature) saveDraft(userId, signature, requestId)
      const created = await createGameSubmission({
        requestId, title, platform, year, description, sourceUrl, rightsConfirmed,
        files: selectedFiles.map((file) => ({ name: file.name, size: file.size })),
      })
      clearDraft(userId)
      await load()
      if (created.status === 'uploading') await uploadFiles(created.id, selectedFiles, true)
      setTitle(''); setYear(''); setDescription(''); setSourceUrl(''); setRightsConfirmed(false); setSelectedFiles([])
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      operationBusy.current = false
      setBusyId('')
    }
  }

  const resume = (item: GameSubmission, event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.currentTarget.files || [])
    event.currentTarget.value = ''
    if (files.length && !operationBusy.current) void uploadFiles(item.id, files)
  }

  const cancel = async (item: GameSubmission) => {
    if (operationBusy.current) return
    if (!window.confirm(t.profile.romSubmissionCancelConfirm)) return
    operationBusy.current = true
    setBusyId(item.id); setError('')
    try { await cancelGameSubmission(item.id); await load() }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { operationBusy.current = false; setBusyId('') }
  }

  return (
    <div className="space-y-6">
      <section className="rounded-xl border border-line bg-surface p-4 sm:p-5">
        <h2 className="text-lg font-bold">{t.profile.romSubmissions}</h2>
        <p className="mt-2 text-sm leading-relaxed text-muted">{t.profile.romSubmissionHint}</p>
        <form className="mt-5 grid gap-4 sm:grid-cols-2" onSubmit={submit}>
          <label className="grid gap-1.5 text-sm font-medium">
            {t.profile.romSubmissionTitle}
            <input required minLength={2} maxLength={120} value={title} onChange={(event) => setTitle(event.target.value)} className="h-10 rounded-lg border border-line bg-surface-2 px-3" />
          </label>
          <label className="grid gap-1.5 text-sm font-medium">
            {t.profile.romSubmissionPlatform}
            <select value={platform} onChange={(event) => setPlatform(event.target.value)} className="h-10 rounded-lg border border-line bg-surface-2 px-3">
              {GAME_SUBMISSION_PLATFORM_IDS.map((id) => <option key={id} value={id}>{platformLabel(t, id, id)}</option>)}
            </select>
          </label>
          <label className="grid gap-1.5 text-sm font-medium">
            {t.profile.romSubmissionYear}
            <input type="number" min={1950} max={2050} value={year} onChange={(event) => setYear(event.target.value)} className="h-10 rounded-lg border border-line bg-surface-2 px-3" />
          </label>
          <label className="grid gap-1.5 text-sm font-medium">
            {t.profile.romSubmissionSource}
            <input type="url" maxLength={500} value={sourceUrl} onChange={(event) => setSourceUrl(event.target.value)} placeholder="https://…" className="h-10 rounded-lg border border-line bg-surface-2 px-3" />
          </label>
          <label className="grid gap-1.5 text-sm font-medium sm:col-span-2">
            {t.profile.romSubmissionDescription}
            <textarea maxLength={2000} rows={3} value={description} onChange={(event) => setDescription(event.target.value)} className="rounded-lg border border-line bg-surface-2 px-3 py-2" />
          </label>
          <div className="grid gap-1.5 text-sm font-medium sm:col-span-2">
            <label htmlFor="game-rom-submission-files">{t.profile.romSubmissionFiles}</label>
            <input id="game-rom-submission-files" type="file" multiple accept={accept} onChange={(event) => setSelectedFiles(Array.from(event.target.files || []))} className="block w-full rounded-lg border border-line bg-surface-2 p-2 text-sm file:mr-3 file:rounded-md file:border-0 file:bg-brand-soft file:px-3 file:py-1.5" />
            {selectedFiles.length > 0 && <div className="text-xs text-dim">
              <p>{selectedFiles.length} · {formatBytes(selectedFiles.reduce((sum, file) => sum + file.size, 0))}</p>
              <ul className="mt-1 space-y-0.5">{selectedFiles.map((file, index) => <li key={`${index}:${file.name}:${file.size}:${file.lastModified}`} className="break-all">{file.name} · {formatBytes(file.size)}</li>)}</ul>
            </div>}
          </div>
          <label className="flex items-start gap-2 text-sm sm:col-span-2">
            <input type="checkbox" checked={rightsConfirmed} onChange={(event) => setRightsConfirmed(event.target.checked)} className="mt-1" />
            <span>{t.profile.romSubmissionRights}</span>
          </label>
          {busyId && <div className="sm:col-span-2" aria-live="polite">
            <div className="flex justify-between text-xs text-muted"><span>{t.profile.romSubmissionProgress}</span><span>{progress}%</span></div>
            <progress value={progress} max={100} className="mt-1 h-2 w-full accent-brand" />
          </div>}
          {error && <p role="alert" className="text-sm text-live sm:col-span-2">{error}</p>}
          <div className="sm:col-span-2">
            <Button type="submit" disabled={Boolean(busyId)}>{busyId ? t.profile.romSubmissionUploading : t.profile.romSubmissionSubmit}</Button>
          </div>
        </form>
      </section>

      <section className="space-y-3">
        <h3 className="font-bold">{t.profile.romSubmissions}</h3>
        {loading ? <p className="text-sm text-muted">…</p> : items.length === 0 ? <p className="rounded-xl border border-dashed border-line py-8 text-center text-sm text-muted">{t.profile.romSubmissionEmpty}</p> : items.map((item) => {
          const stateKey = STATES[item.status]
          const canResume = item.status === 'uploading'
          const canCancel = ['uploading', 'pending', 'approved'].includes(item.status)
          return <article key={item.id} className="rounded-xl border border-line bg-surface p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="font-semibold">{item.title}</h4>
              <span className="rounded-full bg-surface-2 px-3 py-1 text-xs">{t.profile[stateKey]}</span>
            </div>
            <p className="mt-1 text-xs text-muted">{platformLabel(t, item.platform, item.platform)}{item.year ? ` · ${item.year}` : ''} · {new Intl.DateTimeFormat(lang, { dateStyle: 'medium' }).format(new Date(item.createdAt))}</p>
            <ul className="mt-3 space-y-1 text-xs text-dim">{item.files.map((file) => <li key={file.id}>{file.name} · {formatBytes(file.size)}</li>)}</ul>
            {item.reviewNote && <p className="mt-3 rounded-lg bg-surface-2 p-3 text-sm">{t.profile.romSubmissionReviewNote}: {item.reviewNote}</p>}
            {canResume && <div className="mt-3">
              <label className={`inline-flex items-center rounded-lg border border-line px-3 py-2 text-sm font-semibold hover:bg-surface-2 ${busyId ? 'pointer-events-none opacity-50' : 'cursor-pointer'}`}>
                {t.profile.romSubmissionResume}
                <input type="file" multiple accept={accept} disabled={Boolean(busyId)} className="sr-only" onChange={(event) => resume(item, event)} />
              </label>
              <p className="mt-1 text-xs text-dim">{t.profile.romSubmissionUploadHelp}</p>
            </div>}
            {canCancel && <button type="button" disabled={Boolean(busyId)} onClick={() => void cancel(item)} className="mt-3 text-xs font-semibold text-live hover:underline disabled:opacity-50">{t.profile.romSubmissionCancel}</button>}
          </article>
        })}
      </section>
    </div>
  )
}
