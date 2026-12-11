/**
 * 侧栏只显示一个房间总数，不需要把所有数据转换成完整的 RoomView。
 * 单独订阅原始房间快照，既避免加载房卡组件，也避免人数 / 在线状态变化时重复渲染侧栏。
 */
import { useSyncExternalStore } from 'react'
import { games } from '@/data/games'
import { getNetplayRoomListState, slugForGameId, subscribeNetplayRoomList, type NetplayRoom } from './netplay'
import { getRoomListState, subscribeRoomList, type Room } from './rooms'
import { getLiveRoomListState, subscribeLiveRoomList, type LiveRoomInfo } from './live'
import { liveEnabled, netplayEnabled, roomsEnabled } from './roomFlags'

export interface RoomCountSnapshot {
  count: number
  /** 至少一个已启用的来源有可用快照；其它来源尚未响应时也先显示已有数字。 */
  hasSnapshot: boolean
  /** 仍有来源在等首个成功快照；与数字一起显示小型同步提示。 */
  loading: boolean
}

const GAME_SLUGS = games.map((game) => game.slug)
const SERVER_SNAPSHOT: RoomCountSnapshot = { count: 0, hasSnapshot: false, loading: false }

/** 与大厅过滤 / 去重规则一致，但只遍历房间标识，不构造有成员、地区等详情的 RoomView。 */
export function countRoomEntries(p2pRooms: NetplayRoom[], cloudRooms: Room[], liveRooms: LiveRoomInfo[]): number {
  const p2pIds = new Set<string>()
  let count = cloudRooms.length

  for (const room of p2pRooms) {
    if (!slugForGameId(room.gameId, GAME_SLUGS)) continue
    p2pIds.add(room.roomId)
    count++
  }

  for (const room of liveRooms) {
    if (!room.gameSlug) continue
    if (room.netplayRoomId && p2pIds.has(room.netplayRoomId)) continue
    count++
  }

  return count
}

function readSnapshot(): RoomCountSnapshot {
  const p2p = getNetplayRoomListState()
  const cloud = getRoomListState()
  const live = getLiveRoomListState()
  const sources = [
    { enabled: netplayEnabled(), available: p2p.available, loading: p2p.loading },
    { enabled: roomsEnabled(), available: cloud.available, loading: cloud.loading },
    { enabled: liveEnabled(), available: live.available, loading: live.loading },
  ].filter((source) => source.enabled)

  return {
    count: countRoomEntries(
      netplayEnabled() ? p2p.rooms : [],
      roomsEnabled() ? cloud.rooms : [],
      liveEnabled() ? live.rooms : [],
    ),
    hasSnapshot: sources.some((source) => source.available),
    loading: sources.some((source) => source.loading),
  }
}

const store = (() => {
  let snapshot = readSnapshot()
  const listeners = new Set<() => void>()
  let stopSources: (() => void)[] = []

  const update = () => {
    const next = readSnapshot()
    // 在线人数、观众数或成员资料变化不影响徽标；只在显示值或加载状态变化时唤醒 React。
    if (
      next.count === snapshot.count &&
      next.hasSnapshot === snapshot.hasSnapshot &&
      next.loading === snapshot.loading
    ) return
    snapshot = next
    listeners.forEach((listener) => listener())
  }

  return {
    get: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      if (listeners.size === 1) {
        stopSources = [
          subscribeNetplayRoomList(update),
          subscribeRoomList(update),
          subscribeLiveRoomList(update),
        ]
        update()
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) {
          for (const stop of stopSources) stop()
          stopSources = []
        }
      }
    },
  }
})()

export function useRoomCountSnapshot(): RoomCountSnapshot {
  return useSyncExternalStore(store.subscribe, store.get, () => SERVER_SNAPSHOT)
}
