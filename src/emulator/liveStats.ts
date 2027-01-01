/** WebRTC 统计的兼容读取：不同浏览器对同一字段的命名并不完全一致。 */
export interface LiveRtcStat extends Record<string, unknown> {
  id?: string
  type?: string
  kind?: string
  mediaType?: string
}

/** Chrome 仍主要给 kind；Firefox 等实现可能只给 mediaType。 */
export function isVideoRtpStat(value: unknown, direction: 'inbound-rtp' | 'outbound-rtp' | 'remote-inbound-rtp'): value is LiveRtcStat {
  if (!value || typeof value !== 'object') return false
  const stat = value as LiveRtcStat
  return stat.type === direction && (stat.kind === 'video' || stat.mediaType === 'video')
}

/** Safari / Firefox 等实现可能只提供 mediaType，因此音轨也按双字段兼容读取。 */
export function isAudioRtpStat(value: unknown, direction: 'inbound-rtp' | 'outbound-rtp'): value is LiveRtcStat {
  if (!value || typeof value !== 'object') return false
  const stat = value as LiveRtcStat
  return stat.type === direction && (stat.kind === 'audio' || stat.mediaType === 'audio')
}

/**
 * 汇总入站音视频 RTP 的累计字节数。
 * 静止画面可以合法地没有视频包，但带音轨的 SRS 拉流仍应持续收到 Opus 包；
 * 因此断流检测必须看音视频总字节，同时确认浏览器确实报告了音频 RTP 统计。
 */
export function inboundRtpByteCounts(stats: readonly unknown[]): { totalBytes: number; videoBytes: number; hasAudioStats: boolean } {
  let totalBytes = 0
  let videoBytes = 0
  let hasAudioStats = false
  for (const value of stats) {
    if (isAudioRtpStat(value, 'inbound-rtp')) hasAudioStats = true
    else if (!isVideoRtpStat(value, 'inbound-rtp')) continue

    const bytesReceived = Number((value as LiveRtcStat).bytesReceived)
    if (!Number.isFinite(bytesReceived) || bytesReceived <= 0) continue
    totalBytes += bytesReceived
    if (isVideoRtpStat(value, 'inbound-rtp')) videoBytes += bytesReceived
  }
  return { totalBytes, videoBytes, hasAudioStats }
}

/**
 * 读当前真正选中的 ICE 路径 RTT。
 *
 * 一条 PeerConnection 可能同时留着多条 succeeded candidate pair（旧路径、备用路径、TURN 路径）。
 * 按 report 遍历顺序拿“最后一个 succeeded”会随机切 RTT，误触发观众画质降档；优先用
 * transport.selectedCandidatePairId，老实现才回退到 nominated / succeeded。
 */
export function selectedCandidatePairInfo(stats: readonly unknown[]): { id?: string; rttMs: number } {
  const values = stats.filter((value): value is LiveRtcStat => Boolean(value) && typeof value === 'object')
  const byId = new Map(values.filter((stat) => typeof stat.id === 'string').map((stat) => [stat.id as string, stat]))
  const transports = values.filter((stat) => stat.type === 'transport')
  for (const transport of transports) {
    const id = transport.selectedCandidatePairId
    if (typeof id !== 'string' || !id) continue
    const pair = byId.get(id)
    // selectedCandidatePairId 是当前路径的事实。如果新路径还没有 RTT 或统计表没有它，
    // 不能退回到另一个已连接候选，否则切网时会把旧 RTT 套到新路径上。
    if (!pair) return { id, rttMs: 0 }
    const rtt = Number(pair?.currentRoundTripTime)
    return { id, rttMs: Number.isFinite(rtt) && rtt >= 0 ? Math.round(rtt * 1000) : 0 }
  }

  const pairs = values.filter((stat) => stat.type === 'candidate-pair' && stat.state === 'succeeded')
  const selected = pairs.find((stat) => stat.selected === true) ?? pairs.find((stat) => stat.nominated === true) ?? pairs[0]
  const rtt = Number(selected?.currentRoundTripTime)
  return {
    ...(typeof selected?.id === 'string' ? { id: selected.id } : {}),
    rttMs: Number.isFinite(rtt) && rtt >= 0 ? Math.round(rtt * 1000) : 0,
  }
}

/** 只返回浏览器本地的统计 ID，不暴露候选地址；用于识别 ICE 是否已经换到另一条路径。 */
export function selectedCandidatePairId(stats: readonly unknown[]): string | undefined {
  const id = selectedCandidatePairInfo(stats).id
  return typeof id === 'string' && id.length > 0 ? id : undefined
}

export function selectedCandidateRttMs(stats: readonly unknown[]): number {
  return selectedCandidatePairInfo(stats).rttMs
}

/**
 * 跟踪本地 ICE 路径代次；统计 ID 只在单条 PeerConnection 内有意义，重建连接时不能只比较 ID。
 * routeChanged 在反馈成功送入 DataChannel 前保持待发，弱网重连期间不会丢失基线重置提示。
 */
export class LiveCandidateRouteTracker {
  private connection: object | null = null
  private pairId: string | undefined
  private pending = false

  observe(connection: object, pairId: string | undefined, rttMs: number): boolean {
    if (this.connection && this.connection !== connection) this.pending = true
    this.connection = connection

    if (pairId) {
      if (this.pairId && this.pairId !== pairId) this.pending = true
      this.pairId = pairId
    }

    return this.pending && Number.isFinite(rttMs) && rttMs > 0
  }

  acknowledge(sent: boolean): void {
    if (sent) this.pending = false
  }
}

/** SRS 观看端的 ICE 路径只用于本地抖动缓冲，不会回报给主播的点对点画质控制。 */
export function observeLiveCandidateRoute(
  transport: 'p2p' | 'srs',
  tracker: LiveCandidateRouteTracker,
  connection: object,
  pairId: string | undefined,
  rttMs: number,
): boolean {
  if (transport === 'srs') return false
  return tracker.observe(connection, pairId, rttMs)
}
