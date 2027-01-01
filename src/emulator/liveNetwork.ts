/** 直播按钮上的信号格：主播这一侧的推流网络（纯函数，Node 里能测：scripts/test-live-network.mjs）。 */
export type LiveNetworkLevel = 'good' | 'fair' | 'poor'

export interface LiveNetworkSample {
  /** 浏览器报告编码器正被带宽限制 */
  bandwidthLimited?: boolean
  /** 到 SRS / 观众的往返延迟；浏览器没报就不判断 */
  rttMs?: number
  /** 对端回报的丢包比例，0～1 */
  loss?: number
}

export function classifyLiveNetwork({ bandwidthLimited, rttMs = 0, loss = 0 }: LiveNetworkSample): LiveNetworkLevel {
  if (loss >= 0.1 || rttMs >= 600) return 'poor'
  if (bandwidthLimited || loss >= 0.03 || rttMs >= 300) return 'fair'
  return 'good'
}

export interface LiveNetworkState {
  level: LiveNetworkLevel
  /** 连续几次采样都指向的另一档 */
  next?: LiveNetworkLevel
}

/** 连续两次采样一致才换档：刚建连时带宽估计在爬坡，单次采样会让图标来回跳。 */
export function observeLiveNetwork(state: LiveNetworkState, sample: LiveNetworkSample): LiveNetworkState {
  const level = classifyLiveNetwork(sample)
  if (level === state.level) return state.next ? { level } : state
  return state.next === level ? { level } : { level: state.level, next: level }
}
