/**
 * 游戏好评 / 差评投票的前端数据层。
 *
 * 和评论一样不做全局 store：评价只在详情页和评论框这两处用，而且是随时在变的数据，
 * 缓存的收益远小于「刚打完分刷新看不到」的代价。
 *
 * 匿名身份（anonId）
 * ------------------
 * 未登录也能投票，所以要有个东西认出「这还是刚才那个人」，否则同一个人点五次就是五票。
 * 这里用的是浏览器本地生成、长期保存的一串随机数。
 *
 * ⚠️ 它**不是**防刷手段 —— 前端存的东西，清一下就换一个。真正的去重底线在服务端的
 * 「同一 IP 对同一款游戏只留一张匿名票」。anonId 的作用只有一个：让同一个人**改得了自己的票**。
 * 所以这里不需要加密、不需要签名，也不值得为它做任何防篡改。
 *
 * localStorage 不可用时（隐私模式、浏览器禁用站点数据）退化成一个**内存里的**随机串：
 * 这一次会话内还能正常改票，刷新之后就换新的了 —— 比整个功能报错要好。
 */
import type { RatingSummary, RatingVote } from '@/types'
import { api, apiEnabled } from './api'
import { FEATURES } from '@/config/features'

const ANON_KEY = '8bitgo.rating.anon'
/** 和服务端 game_ratings.anon_id 的 CHAR(32) 对齐 */
const ANON_LEN = 32

let memoryAnonId = ''

function randomId(): string {
  const bytes = new Uint8Array(ANON_LEN / 2)
  // crypto 在所有目标浏览器上都有；真没有时退回 Math.random —— 这串只是用来认「同一个人」，
  // 不参与任何安全判断，撞了最多是两个人共用一票
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256)
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

/** 拿（必要时生成）这台浏览器的匿名投票标识 */
export function anonId(): string {
  try {
    const saved = localStorage.getItem(ANON_KEY)
    if (saved && /^[a-f0-9]{32}$/i.test(saved)) return saved
    const fresh = randomId()
    localStorage.setItem(ANON_KEY, fresh)
    return fresh
  } catch {
    // 存不了就至少在这次会话里保持同一个值
    if (!memoryAnonId) memoryAnonId = randomId()
    return memoryAnonId
  }
}

export function ratingsAvailable(): boolean {
  return FEATURES.ratings && apiEnabled()
}

const EMPTY: RatingSummary = {
  average: null,
  count: 0,
  weight: 0,
  positiveCount: 0,
  negativeCount: 0,
  positivePercent: null,
  distribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 },
  tags: [],
  mine: null,
}

const pendingReads = new Map<string, Promise<RatingSummary>>()
const subscribers = new Map<string, Set<(summary: RatingSummary) => void>>()

/** 同页的紧凑好评徽章、摘要卡与投票按钮共用在途读取，并在玩家改票后同步更新。 */
export function subscribeRating(gameSlug: string, listener: (summary: RatingSummary) => void): () => void {
  const listeners = subscribers.get(gameSlug) ?? new Set<(summary: RatingSummary) => void>()
  listeners.add(listener)
  subscribers.set(gameSlug, listeners)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) subscribers.delete(gameSlug)
  }
}

function publishRating(gameSlug: string, summary: RatingSummary): RatingSummary {
  for (const listener of subscribers.get(gameSlug) ?? []) listener(summary)
  return summary
}

/** 后端理论上一定给全，但前端不该因为少一个字段整块崩掉 */
function normalize(r: Partial<RatingSummary> | null | undefined): RatingSummary {
  const distribution = { ...EMPTY.distribution, ...(r?.distribution ?? {}) }
  const legacyPositive = (Number(distribution['4']) || 0) + (Number(distribution['5']) || 0)
  const legacyNegative = (Number(distribution['1']) || 0) + (Number(distribution['2']) || 0) + (Number(distribution['3']) || 0)
  const positiveCount = Number(r?.positiveCount ?? legacyPositive) || 0
  const negativeCount = Number(r?.negativeCount ?? legacyNegative) || 0
  const count = Number(r?.count ?? positiveCount + negativeCount) || 0
  const rawMine = r?.mine
  const mineVote = rawMine?.vote === 'good' || rawMine?.vote === 'bad'
    ? rawMine.vote
    : Number(rawMine?.score) >= 4 ? 'good' : 'bad'
  const mine = rawMine
    ? {
        ...rawMine,
        vote: mineVote,
        score: mineVote === 'good' ? 5 : 1,
      }
    : null
  return {
    ...EMPTY,
    ...r,
    count,
    positiveCount,
    negativeCount,
    positivePercent: r?.positivePercent ?? (count ? Math.round((positiveCount / count) * 100) : null),
    distribution,
    tags: Array.isArray(r?.tags) ? r.tags : [],
    mine,
  }
}

export async function fetchRating(gameSlug: string): Promise<RatingSummary> {
  if (!ratingsAvailable()) return EMPTY
  const pending = pendingReads.get(gameSlug)
  if (pending) return pending
  const qs = `game=${encodeURIComponent(gameSlug)}&anonId=${anonId()}`
  const request = api.get<RatingSummary>(`/api/ratings?${qs}`).then(normalize)
  pendingReads.set(gameSlug, request)
  try {
    return await request
  } finally {
    if (pendingReads.get(gameSlug) === request) pendingReads.delete(gameSlug)
  }
}

/** 投票 / 改票。登录与否由 api 层的 Bearer 决定，这里两种情况都把 anonId 带上 */
export async function submitRating(gameSlug: string, vote: RatingVote): Promise<RatingSummary> {
  return publishRating(gameSlug, normalize(await api.post<RatingSummary>('/api/ratings', { gameSlug, vote, anonId: anonId() })))
}

/** 撤销自己那一票（再次点击当前选择） */
export async function clearRating(gameSlug: string): Promise<RatingSummary> {
  const qs = `game=${encodeURIComponent(gameSlug)}&anonId=${anonId()}`
  return publishRating(gameSlug, normalize(await api.del<RatingSummary>(`/api/ratings?${qs}`)))
}

/** 评论新增、隐藏或删除标签后刷新摘要，让计数与当前可见评论保持一致。 */
export async function refreshRating(gameSlug: string): Promise<RatingSummary> {
  if (!ratingsAvailable()) return EMPTY
  const qs = `game=${encodeURIComponent(gameSlug)}&anonId=${anonId()}`
  return publishRating(gameSlug, normalize(await api.get<RatingSummary>(`/api/ratings?${qs}`)))
}
