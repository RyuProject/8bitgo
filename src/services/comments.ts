/**
 * 评论（游戏 + 博客文章）的前端数据层。
 *
 * 刻意不做全局 store：评论只在游戏详情页 / 文章页这两处用，而且是「随时在变」的数据 ——
 * 缓存起来的收益远小于「用户发完看不到自己那条」的代价。组件自己持有列表状态，
 * 发表 / 编辑 / 删除后就地更新那一条。
 *
 * 宿主用 CommentTarget 表达（游戏或文章）。后端是同一张表、同一套路由，靠
 * `?game=` / `?post=` 区分（见 server/src/routes/comments.js）。编辑 / 删除只按
 * 评论 id，两种宿主共用同一对函数。
 *
 * 没配后端（VITE_API_URL 为空）时全部退化成空列表和「不可用」——
 * 评论必须有服务端，不像稍后玩那样能在浏览器里凑一份。
 */
import type { CommentPage, GameComment, RatingVote } from '@/types'
import type { GameTitleAward } from './gameTitles'
import { api, apiEnabled } from './api'
import { anonId } from './ratings'
import type { CommentGameScore } from './useCommentScore'
import { getLang } from './lang'
import { getT, fmt } from './i18n'

/** 和后端 comments.js 的 MAX_LEN / EDIT_WINDOW_MS 对齐（服务端仍然会再卡一道） */
export const COMMENT_MAX_LENGTH = 2000
export const COMMENT_EDIT_WINDOW_MS = 5 * 60 * 1000
export const COMMENT_PAGE_SIZE = 20

/** 评论挂在哪个宿主下：一款游戏，或一篇文章 */
export type CommentTarget = { kind: 'game' | 'post'; slug: string }

/** 消息抽屉里的最新回复提醒；正文只取公开可见回复。 */
export interface CommentReplyNotice {
  id: string
  content: string
  createdAt: string
  author: { nickname: string; avatar: string; titles?: GameTitleAward[] }
  target:
    | { kind: 'game'; slug: string; title: string; titleZh?: string; titleI18n?: Record<string, string>; titleLocalized?: Record<string, string> }
    | { kind: 'post'; slug: string; title: string; titleI18n?: Record<string, string> }
}

const EMPTY: CommentPage = { total: 0, page: 1, pageSize: COMMENT_PAGE_SIZE, items: [] }

export function commentsAvailable(): boolean {
  return apiEnabled()
}

/** 宿主 -> query 片段。列名由后端 resolveTarget 白名单化，前端只管怎么传 */
function targetQuery(target: CommentTarget): string {
  return target.kind === 'game'
    ? `game=${encodeURIComponent(target.slug)}`
    : `post=${encodeURIComponent(target.slug)}`
}

export async function fetchComments(target: CommentTarget, page = 1): Promise<CommentPage> {
  if (!apiEnabled()) return EMPTY
  const qs = `${targetQuery(target)}&page=${page}&pageSize=${COMMENT_PAGE_SIZE}`
  const r = await api.get<CommentPage>(`/api/comments?${qs}`)
  // 后端理论上一定给全，但前端不该因为少一个字段整块崩掉
  return { ...EMPTY, ...r, items: Array.isArray(r?.items) ? r.items : [] }
}

/** 登录用户收到的最新评论回复，最多 20 条。 */
export async function fetchCommentReplies(): Promise<CommentReplyNotice[]> {
  if (!apiEnabled()) return []
  const response = await api.get<{ items?: CommentReplyNotice[] }>('/api/comments/replies')
  return Array.isArray(response?.items) ? response.items : []
}

/**
 * 发表评论。
 *
 * **不带投票。** 好评/差评只有一个入口 —— 游戏评论框下的投票按钮。
 * 作者的当前选择会 join 到评论响应，但发评论本身不会改动他的投票。
 */
export async function postComment(
  target: CommentTarget,
  content: string,
  parentId?: string,
  clientRequestId?: string,
  tag?: string,
  vote?: RatingVote,
  gameScore?: CommentGameScore | null,
): Promise<GameComment> {
  return api.post<GameComment>('/api/comments', {
    [target.kind === 'game' ? 'gameSlug' : 'postSlug']: target.slug,
    content,
    parentId,
    clientRequestId,
    tag: target.kind === 'game' ? tag : undefined,
    vote: target.kind === 'game' && !parentId ? vote : undefined,
    gameScore: target.kind === 'game' && !parentId ? gameScore ?? undefined : undefined,
    anonId: target.kind === 'game' && !parentId && vote ? anonId() : undefined,
  })
}

export async function editComment(id: string, content: string): Promise<GameComment> {
  return api.patch<GameComment>(`/api/comments/${encodeURIComponent(id)}`, { content })
}

export async function deleteComment(id: string): Promise<void> {
  await api.del(`/api/comments/${encodeURIComponent(id)}`)
}

/** 还在可编辑窗口里吗（前端先判一次，省得点进编辑态才被服务端拒） */
export function canStillEdit(comment: GameComment): boolean {
  const t = new Date(comment.createdAt).getTime()
  if (!Number.isFinite(t)) return false
  return Date.now() - t < COMMENT_EDIT_WINDOW_MS
}

/* ---------------- 国家 ---------------- */

/**
 * 两位国家码 -> 当前站点语言下的国家名。
 *
 * Intl.DisplayNames 是浏览器内置的，八种语言的国家名不用我们自己维护一份。
 * 老浏览器没有它、或者传进来的不是合法国家码时，退回显示那两个字母本身。
 */
export function countryName(code: string): string {
  const c = String(code || '').toUpperCase()
  if (!/^[A-Z]{2}$/.test(c) || c === 'XX' || c === 'T1') return getT().comments.unknownRegion
  try {
    return new Intl.DisplayNames([getLang()], { type: 'region' }).of(c) || c
  } catch {
    return c
  }
}

/* ---------------- 时间 ---------------- */

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/**
 * 相对时间（「3 分钟前」/「3 minutes ago」）。
 *
 * 用 Intl.RelativeTimeFormat 而不是自己拼字符串：八种语言的复数和词序各不相同，
 * 手写必然出「1 minutes ago」这种。超过 30 天就直接显示日期 ——
 * 「11 个月前」对一条评论来说信息量太低。
 */
export function timeAgo(iso: string): string {
  const then = new Date(iso).getTime()
  if (!Number.isFinite(then)) return ''
  const diff = Date.now() - then
  if (diff < MINUTE) return getT().comments.justNow
  const lang = getLang()
  if (diff > 30 * DAY) {
    try {
      return new Intl.DateTimeFormat(lang, { year: 'numeric', month: 'short', day: 'numeric' }).format(then)
    } catch {
      return iso.slice(0, 10)
    }
  }
  try {
    const rtf = new Intl.RelativeTimeFormat(lang, { numeric: 'always' })
    if (diff < HOUR) return rtf.format(-Math.floor(diff / MINUTE), 'minute')
    if (diff < DAY) return rtf.format(-Math.floor(diff / HOUR), 'hour')
    return rtf.format(-Math.floor(diff / DAY), 'day')
  } catch {
    // Intl.RelativeTimeFormat 不可用时的兜底：不追求语法正确，只求别是空白
    return fmt(getT().comments.daysAgo, { n: Math.max(1, Math.floor(diff / DAY)) })
  }
}

/* ---------------- 后台 ---------------- */

export type CommentStatusFilter = 'all' | 'visible' | 'hidden' | 'deleted' | 'pending'
/** 后台按宿主筛：全部 / 只看游戏评论 / 只看文章评论 */
export type CommentTargetFilter = 'all' | 'game' | 'post'

export interface AdminCommentQuery {
  status?: CommentStatusFilter
  target?: CommentTargetFilter
  q?: string
  game?: string
  post?: string
  page?: number
  pageSize?: number
}

/** 后台列表：含被隐藏和被删除的，带原文、邮箱和所属宿主（游戏或文章） */
export async function fetchAdminComments(query: AdminCommentQuery = {}): Promise<CommentPage> {
  if (!apiEnabled()) return EMPTY
  const p = new URLSearchParams()
  if (query.status && query.status !== 'all') p.set('status', query.status)
  if (query.target && query.target !== 'all') p.set('target', query.target)
  if (query.q?.trim()) p.set('q', query.q.trim())
  if (query.game?.trim()) p.set('game', query.game.trim())
  if (query.post?.trim()) p.set('post', query.post.trim())
  p.set('page', String(query.page ?? 1))
  p.set('pageSize', String(query.pageSize ?? 30))
  const r = await api.get<CommentPage>(`/api/comments/admin/list?${p.toString()}`, true)
  return { ...EMPTY, ...r, items: Array.isArray(r?.items) ? r.items : [] }
}

/** 隐藏 / 恢复。恢复不会把作者自己删掉的评论捞回来（那是另一件事） */
export async function setCommentHidden(id: string, hidden: boolean): Promise<void> {
  await api.patch(`/api/comments/admin/${encodeURIComponent(id)}`, { hidden }, true)
}

/** 通过游客评论后立即公开；待审核位与管理员隐藏位彼此独立。 */
export async function approveComment(id: string): Promise<void> {
  await api.patch(`/api/comments/admin/${encodeURIComponent(id)}`, { pendingReview: false }, true)
}

/** 后台彻底删除：数据库里真删掉，引用它的回复只会失去引用关系，不会被连坐 */
export async function purgeComment(id: string): Promise<void> {
  await api.del(`/api/comments/admin/${encodeURIComponent(id)}`, true)
}
