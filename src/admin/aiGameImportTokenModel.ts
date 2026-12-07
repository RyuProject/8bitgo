import type { AiGameImportToken } from '@/services/aiGameImportTokenApi'

export type AiGameImportTokenState = 'active' | 'expired' | 'revoked'

/** 撤销优先于到期；无效日期按失效处理，不能误显示为可用凭据。 */
export function aiGameImportTokenState(token: Pick<AiGameImportToken, 'expiresAt' | 'revokedAt'>, now = Date.now()): AiGameImportTokenState {
  if (token.revokedAt) return 'revoked'
  const expiry = Date.parse(token.expiresAt)
  return Number.isFinite(expiry) && expiry > now ? 'active' : 'expired'
}

export function formatAiImportTokenDate(value: string | null): string {
  if (!value) return '从未使用'
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return '时间未知'
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).format(date)
}
