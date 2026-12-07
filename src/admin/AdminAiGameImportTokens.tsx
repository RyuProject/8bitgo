import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { Button } from '@/components/ui/Button'
import {
  createAiGameImportToken,
  fetchAiGameImportTokens,
  revokeAiGameImportToken,
} from '@/services/aiGameImportTokens'
import { aiGameImportTokenState, formatAiImportTokenDate, type AiGameImportTokenState } from './aiGameImportTokenModel'
import type { AiGameImportToken, MintedAiGameImportToken } from '@/services/aiGameImportTokenApi'

const STATE_LABEL: Record<AiGameImportTokenState, string> = {
  active: '有效', expired: '已过期', revoked: '已撤销',
}
const STATE_CLASS: Record<AiGameImportTokenState, string> = {
  active: 'bg-brand/15 text-brand-hover',
  expired: 'bg-amber-500/15 text-amber-300',
  revoked: 'bg-live/10 text-live',
}
const SCOPE_LABEL: Record<string, string> = {
  'jobs:write': '创建和维护入库任务',
  'assets:upload': '上传任务文件',
}

export function AdminAiGameImportTokens() {
  const [items, setItems] = useState<AiGameImportToken[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [actionError, setActionError] = useState('')
  const [name, setName] = useState('game-import-agent')
  const [expiresInDays, setExpiresInDays] = useState('30')
  const [creating, setCreating] = useState(false)
  const [revokingId, setRevokingId] = useState('')
  const [issued, setIssued] = useState<MintedAiGameImportToken | null>(null)
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const loadVersion = useRef(0)

  const load = useCallback(async () => {
    const version = ++loadVersion.current
    setLoading(true)
    setLoadError('')
    try {
      const result = await fetchAiGameImportTokens()
      if (version === loadVersion.current) setItems(result)
    } catch (cause) {
      if (version === loadVersion.current) setLoadError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (version === loadVersion.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
    return () => { loadVersion.current++ }
  }, [load])

  const create = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const days = Number(expiresInDays)
    if (!name.trim()) { setActionError('请填写凭据名称。'); return }
    if (!Number.isInteger(days) || days < 1 || days > 90) { setActionError('有效期需为 1 至 90 天。'); return }
    setCreating(true)
    setActionError('')
    setCopyState('idle')
    try {
      const result = await createAiGameImportToken({ name: name.trim(), expiresInDays: days })
      if (!result?.token?.token || !result.token.id) throw new Error('服务器没有返回完整凭据，请刷新列表确认结果后再试。')
      // 完整密钥只保留在本页内存，列表接口与浏览器持久存储都不保存它。
      setIssued(result.token)
      setName('')
      await load()
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setCreating(false)
    }
  }

  const copyIssuedToken = async () => {
    if (!issued) return
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable')
      await navigator.clipboard.writeText(issued.token)
      setCopyState('copied')
    } catch {
      setCopyState('failed')
    }
  }

  const revoke = async (item: AiGameImportToken) => {
    if (!window.confirm(`确定撤销“${item.name}”吗？撤销后，使用该凭据的 AI 将无法再创建或修改入库任务。`)) return
    setRevokingId(item.id)
    setActionError('')
    try {
      await revokeAiGameImportToken(item.id)
      // 即使随后刷新列表遇到网络问题，也不把刚撤销的凭据继续显示成有效。
      setItems((current) => current.map((entry) => entry.id === item.id ? { ...entry, revokedAt: new Date().toISOString() } : entry))
      await load()
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setRevokingId('')
    }
  }

  const hideIssuedToken = () => {
    setIssued(null)
    setCopyState('idle')
  }

  return (
    <div className="space-y-5 p-4 sm:p-6">
      <header>
        <h1 className="text-xl font-bold">AI 入库凭据</h1>
        <p className="mt-1 max-w-3xl text-sm leading-relaxed text-muted">
          为 AI 入库服务创建独立凭据。它只能创建和上传入库任务，不能审核或发布游戏；发布仍需人工审核。
          凭据只在生成时显示一次，撤销后不能恢复。
        </p>
      </header>

      {actionError && <p role="alert" className="rounded-xl border border-live/30 bg-live/10 p-3 text-sm text-live">{actionError}</p>}

      <section className="rounded-2xl border border-line bg-surface p-4 sm:p-5" aria-labelledby="ai-import-token-create-title">
        <h2 id="ai-import-token-create-title" className="text-base font-bold">生成新凭据</h2>
        <p className="mt-1 text-xs leading-relaxed text-muted">
          建议只为正在使用的 AI 服务创建凭据，并把有效期设短一些。最多同时保留 20 个有效凭据。
        </p>
        <form onSubmit={(event) => void create(event)} className="mt-4 grid gap-3 sm:grid-cols-[minmax(0,1fr)_10rem_auto] sm:items-end">
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-muted">凭据名称</span>
            <input
              value={name}
              onChange={(event) => setName(event.target.value)}
              maxLength={100}
              autoComplete="off"
              placeholder="例如：game-catalog-agent"
              className="h-10 w-full rounded-lg border border-line bg-surface-2 px-3 text-sm text-fg placeholder:text-dim focus:border-brand focus:outline-none focus:ring-2 focus:ring-brand/30"
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-muted">有效期（天）</span>
            <input
              type="number"
              min={1}
              max={90}
              step={1}
              value={expiresInDays}
              onChange={(event) => setExpiresInDays(event.target.value)}
              className="h-10 w-full rounded-lg border border-line bg-surface-2 px-3 text-sm text-fg focus:border-brand focus:outline-none focus:ring-2 focus:ring-brand/30"
            />
          </label>
          <Button type="submit" disabled={creating || Boolean(issued) || !name.trim()}>
            {creating ? '正在生成…' : issued ? '先保存当前凭据' : '生成 AI token'}
          </Button>
        </form>
        {issued && (
          <div className="mt-4 rounded-xl border border-amber-400/40 bg-amber-400/10 p-4" role="status" aria-live="polite">
            <h3 className="font-semibold text-amber-200">凭据已生成，请现在保存</h3>
            <p className="mt-1 text-xs leading-relaxed text-muted">
              出于安全考虑，完整 token 不会再次显示。请保存到 AI 工具的密钥设置中，不要发到普通聊天或公开文档里。
            </p>
            <div className="mt-3 flex flex-col gap-2 sm:flex-row">
              <input
                aria-label="新生成的 AI 入库 token"
                readOnly
                value={issued.token}
                onFocus={(event) => event.currentTarget.select()}
                className="h-10 min-w-0 flex-1 rounded-lg border border-line bg-bg px-3 font-mono text-xs text-fg"
              />
              <Button type="button" variant="secondary" onClick={() => void copyIssuedToken()}>
                {copyState === 'copied' ? '已复制' : '复制 token'}
              </Button>
            </div>
            {copyState === 'failed' && <p className="mt-2 text-xs text-amber-200">自动复制不可用；点击 token 输入框后手动复制。</p>}
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-muted">权限：创建和维护任务、上传文件 · 有效期 {issued.expiresInDays} 天</span>
              <Button type="button" size="sm" variant="ghost" onClick={hideIssuedToken}>我已保存，隐藏 token</Button>
            </div>
          </div>
        )}
        <p className="mt-3 text-xs leading-relaxed text-dim">
          如果生成请求遇到超时或断网，请先刷新下面的列表；若出现一条新凭据但没有收到 token，请撤销它后再重新生成。
        </p>
      </section>

      <section className="rounded-2xl border border-line bg-surface" aria-labelledby="ai-import-token-list-title">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3">
          <div>
            <h2 id="ai-import-token-list-title" className="text-base font-bold">凭据状态</h2>
            <p className="mt-0.5 text-xs text-muted">列表不会返回 token 内容；这里只显示凭据状态和最近使用时间。</p>
          </div>
          <Button type="button" size="sm" variant="secondary" disabled={loading} onClick={() => void load()}>
            {loading ? '刷新中…' : '刷新列表'}
          </Button>
        </div>
        {loadError && <p role="alert" className="m-4 rounded-lg bg-live/10 p-3 text-sm text-live">读取凭据失败：{loadError}</p>}
        {loading && items.length === 0 ? (
          <p className="px-4 py-10 text-center text-sm text-muted" aria-live="polite">正在读取凭据…</p>
        ) : items.length === 0 ? (
          <p className="px-4 py-10 text-center text-sm text-muted">{loadError ? '暂时无法读取凭据。' : '还没有 AI 入库凭据。'}</p>
        ) : (
          <ul className="divide-y divide-line">
            {items.map((item) => {
              const state = aiGameImportTokenState(item)
              return (
                <li key={item.id} className="p-4 sm:p-5">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="break-all font-semibold">{item.name}</h3>
                        <span className={`rounded-full px-2.5 py-1 text-xs font-medium ${STATE_CLASS[state]}`}>{STATE_LABEL[state]}</span>
                      </div>
                      <p className="mt-1 text-xs text-muted">创建于 {formatAiImportTokenDate(item.createdAt)} · 到期于 {formatAiImportTokenDate(item.expiresAt)}</p>
                      <p className="mt-1 text-xs text-muted">最近使用：{formatAiImportTokenDate(item.lastUsedAt)} · 创建者：{item.createdBy || '后台管理员'}</p>
                    </div>
                    {state === 'active' && (
                      <Button type="button" size="sm" variant="danger" disabled={Boolean(revokingId)} onClick={() => void revoke(item)}>
                        {revokingId === item.id ? '正在撤销…' : '撤销凭据'}
                      </Button>
                    )}
                  </div>
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {item.scopes.map((scope) => (
                      <span key={scope} className="rounded-md bg-surface-2 px-2 py-1 text-[11px] text-muted">{SCOPE_LABEL[scope] || scope}</span>
                    ))}
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </section>
    </div>
  )
}
