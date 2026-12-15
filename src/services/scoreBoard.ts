import { api, apiEnabled } from './api'
import type { ScoreProfileInput } from '../../shared/score-profile.js'

/**
 * 分数排行榜（NES / SNES / GBA / 街机）。分数布局由服务端按「游戏 + ROM 指纹」下发，
 * 后台保存后立即生效，不再打包进前端；排行榜成绩是浏览器自报的社区榜。
 */
export interface ScoreBoardEntry {
  place: number
  nickname: string
  avatar?: string
  score: string
  updatedAt: string | null
  mine: boolean
}

export interface ScoreBoardResult {
  supported: boolean
  reason?: string
  /** profile 的维护说明（旧字段名，兼容已发出的旧前端）。 */
  profile: string | null
  /** 读分用的内存布局；supported 为 false 时为 null。 */
  layout: ScoreProfileInput | null
  entries: ScoreBoardEntry[]
  mine: { place: number; score: string; updatedAt: string | null } | null
}

export interface ScoreBoardSubmission extends ScoreBoardResult {
  success: true
}

export function scoreBoardAvailable(): boolean {
  return apiEnabled()
}

const configuredCache = new Map<string, Promise<boolean>>()

/**
 * 这款游戏有没有任何分数配置。只在有配置时才显示奖杯按钮 —— 不然 SNES / GBA / 街机上
 * 几乎每款游戏都会多一颗点开就说「不支持」的按钮。不带 ROM 指纹，不需要先哈希 ROM。
 */
export function fetchScoreBoardConfigured(gameSlug: string): Promise<boolean> {
  const key = gameSlug.trim()
  if (!key || !apiEnabled()) return Promise.resolve(false)
  let pending = configuredCache.get(key)
  if (!pending) {
    pending = api.get<{ configured?: boolean }>(`/api/scores/${encodeURIComponent(key)}`, false)
      .then((result) => Boolean(result?.configured))
      .catch(() => {
        // 失败不缓存：下一局再问。
        configuredCache.delete(key)
        return false
      })
    configuredCache.set(key, pending)
  }
  return pending
}

/** 后台保存 / 删除配置后清掉缓存，本页下一局马上能看到新状态。 */
export function forgetScoreBoardConfigured(gameSlug?: string): void {
  if (gameSlug) configuredCache.delete(gameSlug.trim())
  else configuredCache.clear()
}

export async function fetchScoreBoard(gameSlug: string, romSha256: string, signal?: AbortSignal): Promise<ScoreBoardResult> {
  return api.get<ScoreBoardResult>(
    `/api/scores/${encodeURIComponent(gameSlug)}?romSha256=${encodeURIComponent(romSha256)}`,
    false,
    signal,
  )
}

export async function submitScore(gameSlug: string, romSha256: string, score: string): Promise<ScoreBoardSubmission> {
  return api.post<ScoreBoardSubmission>(`/api/scores/${encodeURIComponent(gameSlug)}`, { romSha256, score })
}
