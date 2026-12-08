import { api, apiEnabled } from './api'

export interface NesLeaderboardEntry {
  place: number
  nickname: string
  score: string
  updatedAt: string | null
  mine: boolean
}

export interface NesLeaderboardResult {
  supported: boolean
  reason?: string
  profile: string | null
  entries: NesLeaderboardEntry[]
  mine: { place: number; score: string; updatedAt: string | null } | null
}

export interface NesLeaderboardSubmission extends NesLeaderboardResult {
  success: true
}

export function nesLeaderboardAvailable(): boolean {
  return apiEnabled()
}

export async function fetchNesLeaderboard(gameSlug: string, romSha256: string, signal?: AbortSignal): Promise<NesLeaderboardResult> {
  return api.get<NesLeaderboardResult>(
    `/api/nes-scores/${encodeURIComponent(gameSlug)}?romSha256=${encodeURIComponent(romSha256)}`,
    false,
    signal,
  )
}

export async function submitNesScore(gameSlug: string, romSha256: string, score: string): Promise<NesLeaderboardSubmission> {
  return api.post<NesLeaderboardSubmission>(`/api/nes-scores/${encodeURIComponent(gameSlug)}`, { romSha256, score })
}
