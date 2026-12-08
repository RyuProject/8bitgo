/** AI 入库任务只读 API 合同；列表与详情都必须走后台审核权限。 */
export type AiGameImportStatus =
  | 'draft' | 'uploading' | 'validating' | 'needs_review' | 'ready' | 'publishing'
  | 'imported' | 'published' | 'rejected' | 'failed' | 'expired'

export interface AiGameImportValidationReport {
  checkedAt?: string
  recommendation?: string
  checks?: Record<string, boolean>
  errors?: Array<{ assetId: string | null; message: string }>
  warnings?: Array<{ assetId: string | null; message: string }>
}

export interface AiGameImportJobSummary {
  id: string
  slug: string
  platform: string
  status: AiGameImportStatus
  created_at: string
  updated_at: string
  expires_at: string
  validationReport?: AiGameImportValidationReport | null
}

export interface AiGameImportAsset {
  id: string
  role: 'rom' | 'cover'
  language: string | null
  region: string | null
  name: string
  extension: string
  contentType: string
  size: number
  status: 'planned' | 'uploading' | 'uploaded' | 'verified' | 'failed' | 'promoted'
  sha256: string
  etag: string | null
  finalKey: string
  errorCode: string | null
  width: number | null
  height: number | null
}

export interface AiGameImportJob {
  id: string
  slug: string
  platform: string
  status: AiGameImportStatus
  validationReport?: AiGameImportValidationReport | null
  metadata: Record<string, unknown>
  evidence: unknown[]
  revision: number
  reviewNote: string
  publishedAt: string | null
  createdAt: string
  updatedAt: string
  expiresAt: string
  assets: AiGameImportAsset[]
}

export interface AiGameImportJobAdminApi {
  get<T>(path: string, admin?: boolean): Promise<T>
}

const ROOT = '/api/admin/ai-game-import/jobs'

/** 查询后台任务；状态、游标和分页大小都会编码进 URL。 */
export function createAiGameImportJobApi(client: AiGameImportJobAdminApi) {
  return {
    async list({ status = '', cursor = '', limit = 50 }: { status?: AiGameImportStatus | ''; cursor?: string; limit?: number } = {}) {
      const params = new URLSearchParams({ limit: String(Math.max(1, Math.min(100, Math.trunc(limit || 50)))) })
      if (status) params.set('status', status)
      if (cursor) params.set('cursor', cursor)
      const result = await client.get<{ items: AiGameImportJobSummary[]; nextCursor?: string }>(`${ROOT}?${params}`, true)
      if (!Array.isArray(result?.items)) throw new Error('AI 入库任务列表格式无效')
      return { items: result.items, nextCursor: result.nextCursor || '' }
    },
    async get(id: string) {
      if (!id.trim()) throw new Error('AI 入库任务编号不能为空')
      const result = await client.get<{ job: AiGameImportJob }>(`${ROOT}/${encodeURIComponent(id)}`, true)
      if (!result?.job || !Array.isArray(result.job.assets)) throw new Error('AI 入库任务详情格式无效')
      return result.job
    },
  }
}
