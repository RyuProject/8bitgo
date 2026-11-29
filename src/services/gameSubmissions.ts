import { api } from './api'

export type GameSubmissionStatus = 'uploading' | 'pending' | 'approved' | 'rejected' | 'imported' | 'cancelled' | 'expired'
export interface GameSubmissionFile { id: string; name: string; size: number; position: number; extension?: string }
export interface GameSubmission {
  id: string
  title: string
  platform: string
  year: number | null
  description: string
  sourceUrl: string
  status: GameSubmissionStatus
  reviewNote: string
  createdAt: string
  submittedAt: string | null
  reviewedAt: string | null
  expiresAt: string
  importedGameSlug?: string
  submitter?: { nickname: string; email: string; emailVerified: boolean }
  files: GameSubmissionFile[]
}
export interface SubmissionUploadFile {
  fileId: string
  key: string
  originalName: string
  size: number
  position: number
  token: string
  expiresAt: number
  uploaded: boolean
  sizeMismatch: boolean
}

export function fetchMyGameSubmissions() {
  return api.get<{ items: GameSubmission[] }>('/api/game-submissions/mine')
}
export function createGameSubmission(input: {
  requestId: string
  title: string
  platform: string
  year: string
  description: string
  sourceUrl: string
  rightsConfirmed: boolean
  files: Array<{ name: string; size: number }>
}) {
  return api.post<{ id: string; status: GameSubmissionStatus }>('/api/game-submissions', input)
}
export function getSubmissionUploadCredentials(id: string) {
  return api.post<{ workerUrl: string; files: SubmissionUploadFile[] }>(`/api/game-submissions/${encodeURIComponent(id)}/upload-credentials`)
}
export function completeGameSubmission(id: string) {
  return api.post<{ id: string; status: GameSubmissionStatus }>(`/api/game-submissions/${encodeURIComponent(id)}/complete`)
}
export function cancelGameSubmission(id: string) {
  return api.del<{ ok: boolean }>(`/api/game-submissions/${encodeURIComponent(id)}`)
}

export function fetchGameSubmissionQueue(status = 'pending', cursor = '', limit = 50) {
  const query = new URLSearchParams({ status, limit: String(limit), ...(cursor ? { cursor } : {}) })
  return api.get<{ items: GameSubmission[]; nextCursor: string }>(`/api/admin/game-submissions?${query}`, true)
}
export function reviewGameSubmission(id: string, action: 'approve' | 'reject', note: string) {
  return api.post<{ id: string; status: GameSubmissionStatus }>(`/api/admin/game-submissions/${encodeURIComponent(id)}/review`, { action, note }, true)
}
export function markGameSubmissionImported(id: string, gameSlug: string) {
  return api.post<{ id: string; status: GameSubmissionStatus; gameSlug: string }>(`/api/admin/game-submissions/${encodeURIComponent(id)}/imported`, { gameSlug }, true)
}
export async function getGameSubmissionDownloadUrl(id: string, fileId: string) {
  return api.post<{ url: string }>(`/api/admin/game-submissions/${encodeURIComponent(id)}/files/${encodeURIComponent(fileId)}/download-ticket`, undefined, true)
}
