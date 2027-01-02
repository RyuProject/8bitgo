import { useEffect, useState } from 'react'
import { api, apiEnabled } from './api'

export interface GameTitleAward {
  gameSlug: string
  title: string
  titleZh?: string
  titleI18n?: Record<string, string>
  titleLocalized?: Record<string, string>
  place: 1 | 2 | 3
  /** 玩家在个人中心选中的那一个 */
  selected?: boolean
}

/** 对外只展示一个称号时用哪个：玩家选中的优先，没选或已失去则取名次最高的（接口按名次排序） */
export function displayedTitle(titles: GameTitleAward[]): GameTitleAward | undefined {
  return titles.find((award) => award.selected) ?? titles[0]
}

export async function saveMyGameTitle(gameSlug: string): Promise<void> {
  await api.put('/api/me/title', { gameSlug })
}

export async function fetchMyGameTitles(signal?: AbortSignal): Promise<GameTitleAward[]> {
  if (!apiEnabled()) return []
  const result = await api.get<{ titles: GameTitleAward[] }>('/api/me/titles', false, signal)
  return Array.isArray(result.titles) ? result.titles : []
}

export async function fetchGameTitles(ids: string[], signal?: AbortSignal): Promise<Record<string, GameTitleAward[]>> {
  if (!apiEnabled() || !ids.length) return {}
  const titles: Record<string, GameTitleAward[]> = {}
  // 评论可以翻多页，分批请求以适应接口的每批上限。
  for (let i = 0; i < ids.length; i += 100) {
    const params = new URLSearchParams({ users: ids.slice(i, i + 100).join(',') })
    const result = await api.get<{ titles: Record<string, GameTitleAward[]> }>(`/api/scores/titles/batch?${params}`, false, signal)
    Object.assign(titles, result.titles)
  }
  return titles
}

/** 页面保持打开时也刷新排名。切换账号或评论列表后丢弃旧请求。 */
export function useLiveGameTitles(ids: string[], revision = '') {
  const key = [...new Set(ids.filter(Boolean))].sort().join(',')
  const snapshotKey = key + ':' + revision
  const [snapshot, setSnapshot] = useState<{ key: string; titles: Record<string, GameTitleAward[]> } | null>(null)
  useEffect(() => {
    if (!key) return
    let active = true
    let pending: AbortController | null = null
    const refresh = async () => {
      if (!active || document.visibilityState === 'hidden' || pending) return
      const controller = new AbortController()
      pending = controller
      try {
        const titles = await fetchGameTitles(key.split(','), controller.signal)
        if (active) setSnapshot({ key: snapshotKey, titles })
      } catch {
        // 评论本身仍可阅读，暂时保留上次成功读取的称号。
      } finally {
        if (pending === controller) pending = null
      }
    }
    void refresh()
    const timer = window.setInterval(() => void refresh(), 60_000)
    const onVisible = () => { if (document.visibilityState === 'visible') void refresh() }
    window.addEventListener('focus', onVisible)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      active = false
      pending?.abort()
      window.clearInterval(timer)
      window.removeEventListener('focus', onVisible)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [key, snapshotKey])
  return snapshot?.key === snapshotKey ? snapshot.titles : null
}
