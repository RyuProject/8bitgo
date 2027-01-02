import { useEffect, useState } from 'react'
import { isInlineIsolatedPlatform } from '../../shared/inline-isolated-platforms.js'

/**
 * 离开跨源隔离文档。
 *
 * PSP / PS1 / 塞班的详情页带 COOP / COEP。站内跳转不换文档，隔离状态会一直跟到下一款游戏；
 * require-corp 的页面只肯装同样声明了 COEP 的子框架，于是网页游戏的 iframe（石器时代、PvZ、CS 1.6……）
 * 和 J2ME 的 run.html 都被浏览器拦下，玩家看到「xxx 拒绝了我们的连接请求」，刷新一下却又正常。
 * 所以这类文档里打开别的平台时，先整页载入一次，拿到不带隔离头的页面再挂播放器。
 */
export function shouldLeaveIsolatedDocument(platform: string | undefined, isolated: boolean): boolean {
  return Boolean(platform) && isolated && !isInlineIsolatedPlatform(platform)
}

const reloadKey = (path: string) => `8bitgo:leave-isolation:${path}`

/**
 * 这个地址还能不能再刷一次。服务端或代理若错给整站发隔离头，刷新也换不掉，不拦就是无限刷新；
 * 存储不可用时退而看导航类型：已经是刷新进来的就不再刷。
 */
export function claimLeaveReload(path: string, storage: () => Storage, navigationType: () => string | undefined): boolean {
  try {
    const store = storage()
    if (store.getItem(reloadKey(path)) === '1') return false
    store.setItem(reloadKey(path), '1')
    return true
  } catch {
    return navigationType() !== 'reload'
  }
}

/** 返回 true 表示正要整页载入，先别挂播放器。刷过仍是隔离的就返回 false，照常启动（同文档的模拟器不受影响）。 */
export function useLeaveIsolatedDocument(platform: string | undefined): boolean {
  const [gaveUp, setGaveUp] = useState(false)
  const leave = typeof window !== 'undefined' && shouldLeaveIsolatedDocument(platform, window.crossOriginIsolated === true)
  const path = typeof window === 'undefined' ? '' : window.location.pathname
  useEffect(() => {
    if (!platform) return
    if (!leave) {
      // 已经换到正常文档：清掉标记，下次再从隔离页点进来还能刷
      if (!window.crossOriginIsolated) {
        try { window.sessionStorage.removeItem(reloadKey(path)) } catch { /* 存储不可用时本来就没有标记 */ }
      }
      setGaveUp(false)
      return
    }
    const navigationType = () =>
      (window.performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined)?.type
    if (claimLeaveReload(path, () => window.sessionStorage, navigationType)) window.location.reload()
    else setGaveUp(true)
  }, [leave, path, platform])
  return leave && !gaveUp
}
