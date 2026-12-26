import type { AudioTap } from './audioTap'

/** 部分核心不公开音频上下文，复用录像旁路让串流也能取得声音。 */
export function installEjsStreamAudio(
  netplay: { _captureHostAudio?: () => MediaStream | null },
  tap: AudioTap,
): () => void {
  const original = netplay._captureHostAudio
  let destination: MediaStreamAudioDestinationNode | null = null
  const disconnect = () => {
    if (!destination) return
    try { tap.node?.disconnect(destination) } catch { /* 音频图可能已随核心关闭 */ }
    destination.stream.getTracks().forEach(track => track.stop())
    destination = null
  }
  const capture = () => {
    if (!tap.ctx || !tap.node) return original?.call(netplay) ?? null
    disconnect()
    try {
      destination = tap.ctx.createMediaStreamDestination()
      tap.node.connect(destination)
      return destination.stream
    } catch {
      disconnect()
      return original?.call(netplay) ?? null
    }
  }
  netplay._captureHostAudio = capture
  return () => {
    disconnect()
    if (netplay._captureHostAudio === capture) netplay._captureHostAudio = original
  }
}
