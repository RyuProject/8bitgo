/**
 * 「此刻有没有一局正在开局加载」—— 给外壳里的装饰性请求让路用。
 *
 * 侧栏计数以前按网址（/games/…）整页不加载，结果玩家只是打开详情页、还没点开始，
 * 「一起玩」的房间数就不见了（2027-01-02）。要给 ROM / 核心让带宽的只有开局那一段，
 * 所以由播放器报状态，不再猜网址。零依赖：侧栏在首屏包里，不能把播放器带进来。
 */
import { useSyncExternalStore } from 'react'

const active = new Set<symbol>()
const listeners = new Set<() => void>()

/** 标记一局开始加载；返回的函数在加载结束（成功、失败、卸载）时调用，可重复调用。 */
export function markGameStarting(): () => void {
  const token = Symbol('game-starting')
  active.add(token)
  if (active.size === 1) listeners.forEach((listener) => listener())
  return () => {
    if (active.delete(token) && active.size === 0) listeners.forEach((listener) => listener())
  }
}

export function gameStarting(): boolean {
  return active.size > 0
}

export function subscribeGameStarting(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function useGameStarting(): boolean {
  return useSyncExternalStore(subscribeGameStarting, gameStarting, () => false)
}
