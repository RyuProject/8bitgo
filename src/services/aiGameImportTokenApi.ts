/** AI 入库凭据 API 合同，独立出来便于不触碰真实后台密钥地验证请求路径与权限参数。 */
export interface AiGameImportToken {
  id: string
  name: string
  scopes: string[]
  createdBy: string | null
  createdAt: string
  expiresAt: string
  revokedAt: string | null
  lastUsedAt: string | null
}

export interface MintedAiGameImportToken {
  id: string
  name: string
  token: string
  scopes: string[]
  expiresInDays: number
}

export interface AiGameImportTokenAdminApi {
  get<T>(path: string, admin?: boolean): Promise<T>
  post<T>(path: string, body?: unknown, admin?: boolean): Promise<T>
  del<T>(path: string, admin?: boolean, body?: unknown): Promise<T>
}

const ROOT = '/api/admin/ai-game-import/tokens'

/** 列表响应刻意只含凭据元数据，不返回已签发的明文 token。 */
export function createAiGameImportTokenApi(client: AiGameImportTokenAdminApi) {
  return {
    async list(): Promise<AiGameImportToken[]> {
      const result = await client.get<{ items: AiGameImportToken[] }>(ROOT, true)
      if (!Array.isArray(result?.items)) throw new Error('AI 入库凭据列表格式无效')
      return result.items
    },
    create(input: { name: string; expiresInDays: number }): Promise<{ token: MintedAiGameImportToken }> {
      return client.post<{ token: MintedAiGameImportToken }>(ROOT, input, true)
    },
    revoke(id: string): Promise<{ id: string; revoked: true }> {
      return client.del<{ id: string; revoked: true }>(`${ROOT}/${encodeURIComponent(id)}`, true)
    },
  }
}
