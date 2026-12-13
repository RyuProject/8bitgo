import { api } from './api'

export type GameGuideStatus = 'pending' | 'published' | 'rejected' | 'hidden'
export type GameGuideReviewAction = 'publish' | 'reject' | 'hide' | 'restore'

export interface GameGuide {
  id: string
  gameSlug?: string
  gameTitle?: string
  title: string
  content: string
  status: GameGuideStatus
  createdAt: string
  updatedAt: string
  author: { nickname: string; avatar: string }
  reviewNote?: string
  deletedAt?: string | null
  submitter?: { nickname: string; email: string }
}

export interface GameGuidePage {
  items: GameGuide[]
  nextCursor: string
}

export function fetchGameGuides(gameSlug: string, cursor = '', signal?: AbortSignal) {
  const query = new URLSearchParams({ gameSlug, ...(cursor ? { cursor } : {}) })
  return api.get<GameGuidePage>(`/api/game-guides?${query}`, false, signal)
}

export function fetchMyGameGuides(gameSlug: string, cursor = '') {
  const query = new URLSearchParams({ gameSlug, ...(cursor ? { cursor } : {}) })
  return api.get<GameGuidePage>(`/api/game-guides/mine?${query}`)
}

export function createGameGuide(input: { requestId: string; gameSlug: string; title: string; content: string }) {
  return api.post<{ id: string; status: GameGuideStatus; duplicate?: boolean }>('/api/game-guides', input)
}

export function updateGameGuide(id: string, input: { title: string; content: string }) {
  return api.put<{ id: string; status: GameGuideStatus }>(`/api/game-guides/${encodeURIComponent(id)}`, input)
}

export function deleteGameGuide(id: string) {
  return api.del<{ ok: boolean }>(`/api/game-guides/${encodeURIComponent(id)}`)
}

export function fetchAdminGameGuides(status = 'pending', page = 1, pageSize = 40) {
  const query = new URLSearchParams({ status, page: String(page), pageSize: String(pageSize) })
  return api.get<{ items: GameGuide[]; total: number; page: number; pageSize: number }>(`/api/admin/game-guides?${query}`, true)
}

export function reviewGameGuide(id: string, action: GameGuideReviewAction, note: string) {
  return api.post<{ id: string; status: GameGuideStatus }>(`/api/admin/game-guides/${encodeURIComponent(id)}/review`, { action, note }, true)
}
