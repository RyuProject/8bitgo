export interface NetworkHint {
  saveData?: boolean
  effectiveType?: string
  downlink?: number
  rtt?: number
  /** 只有部分浏览器给；手机上据此区分 Wi-Fi 和流量 */
  type?: string
}

/**
 * 播放器本体有数百 KB，只适合在网络明显宽裕时投机预拉。
 *
 * 年龄检查与播放器预拉会在详情页水合后同时开始；弱网下前者只要几十字节，却可能被后者占着连接
 * 一直显示“正在确认”。没有 Network Information API 时维持旧行为，避免 Safari 全部失去预热。
 */
export function allowsSpeculativePlayerPreload(connection?: NetworkHint): boolean {
  if (!connection) return true
  if (connection.saveData) return false
  if (connection.effectiveType && connection.effectiveType !== '4g') return false
  if (Number.isFinite(connection.downlink) && Number(connection.downlink) > 0 && Number(connection.downlink) < 3) return false
  if (Number.isFinite(connection.rtt) && Number(connection.rtt) > 300) return false
  return true
}

/**
 * PSP 详情页空闲时能不能先把核心（约 7.2MB）取进 HTTP 缓存。
 *
 * 慢网反而最需要这段提前量，所以不看网速，只看流量成本：省流量 / 2G 不取，
 * 手机只有明确在 Wi-Fi 上才取（iOS 不给这个信息，按不取处理）。
 */
export function allowsPspCorePreload(connection: NetworkHint | undefined, phone: boolean): boolean {
  if (connection?.saveData || /2g$/.test(connection?.effectiveType ?? '')) return false
  return !phone || connection?.type === 'wifi'
}
