/** EmulatorJS 房主端的断线恢复；访客侧继续由引擎现有的 requestRenegotiate 处理。 */
export const EJS_HOST_DISCONNECT_GRACE_MS = 8_000
export const EJS_HOST_DISCONNECT_RETRY_COOLDOWN_MS = 30_000
export const EJS_HOST_DISCONNECT_MAX_RECOVERIES = 2

interface EjsPeerConnectionLike {
  connectionState: RTCPeerConnectionState
  close?: () => void
}

interface EjsPeerEntryLike {
  pc?: EjsPeerConnectionLike | null
}

interface EjsHostNetplayLike {
  owner: boolean
  emu?: { isNetplay?: boolean }
  peerConnections?: Record<string, EjsPeerEntryLike | undefined>
  createPeerConnection?: (peerId: string) => unknown
}

interface RecoveryAttempt {
  count: number
  lastAttemptAt: number
}

interface Options {
  getNetplay: () => EjsHostNetplayLike | undefined
  schedule?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  cancel?: (timer: ReturnType<typeof setTimeout>) => void
  now?: () => number
  onRecovered?: () => void
  onRecoveryFailed?: (error: unknown) => void
}

/**
 * 包裹器创建 RTCPeerConnection 时还不知道 socketId；状态变化时只扫描最多四个座位，
 * 用当前 peerConnections 的对象身份确认归属，避免房间退出或连接被替换后误拆新连接。
 */
export function createEjsHostDisconnectRecovery({
  getNetplay,
  schedule = (callback, delayMs) => setTimeout(callback, delayMs),
  cancel = (timer) => clearTimeout(timer),
  now = () => Date.now(),
  onRecovered,
  onRecoveryFailed,
}: Options) {
  const timers = new WeakMap<object, ReturnType<typeof setTimeout>>()
  const attempts = new WeakMap<object, Map<string, RecoveryAttempt>>()

  const clearPending = (pc: EjsPeerConnectionLike) => {
    const timer = timers.get(pc)
    if (timer === undefined) return
    cancel(timer)
    timers.delete(pc)
  }

  const findPeerId = (netplay: EjsHostNetplayLike | undefined, pc: EjsPeerConnectionLike) => {
    if (!netplay?.peerConnections) return undefined
    return Object.entries(netplay.peerConnections).find(([, peer]) => peer?.pc === pc)?.[0]
  }

  const activeHostPeer = (peerId: string, pc: EjsPeerConnectionLike) => {
    const netplay = getNetplay()
    if (
      !netplay?.owner ||
      netplay.emu?.isNetplay !== true ||
      netplay.peerConnections?.[peerId]?.pc !== pc ||
      typeof netplay.createPeerConnection !== 'function'
    ) {
      return undefined
    }
    return netplay
  }

  const stateChanged = (pc: EjsPeerConnectionLike, state: RTCPeerConnectionState) => {
    if (state !== 'disconnected') {
      clearPending(pc)
      if (state === 'connected') {
        const netplay = getNetplay()
        const peerId = findPeerId(netplay, pc)
        if (netplay && peerId) attempts.get(netplay)?.delete(peerId)
      }
      return
    }

    if (timers.has(pc)) return
    const initialNetplay = getNetplay()
    const peerId = findPeerId(initialNetplay, pc)
    if (!peerId || !activeHostPeer(peerId, pc)) return

    const scheduleRecovery = (delayMs: number) => {
      const timer = schedule(() => {
        timers.delete(pc)
        if (pc.connectionState !== 'disconnected') return

        const netplay = activeHostPeer(peerId, pc)
        if (!netplay) return

        let byPeer = attempts.get(netplay)
        if (!byPeer) {
          byPeer = new Map()
          attempts.set(netplay, byPeer)
        }
        const attempt = byPeer.get(peerId) ?? { count: 0, lastAttemptAt: 0 }
        if (attempt.count >= EJS_HOST_DISCONNECT_MAX_RECOVERIES) return

        const cooldownLeft = attempt.count
          ? EJS_HOST_DISCONNECT_RETRY_COOLDOWN_MS - (now() - attempt.lastAttemptAt)
          : 0
        if (cooldownLeft > 0) {
          scheduleRecovery(cooldownLeft)
          return
        }

        attempt.count += 1
        attempt.lastAttemptAt = now()
        byPeer.set(peerId, attempt)

        // 先让引擎完整创建并登记新连接，再关旧连接；若浏览器建连同步抛错，旧连接仍有机会自行恢复。
        let createError: unknown
        try {
          netplay.createPeerConnection?.call(netplay, peerId)
        } catch (error) {
          createError = error
        }

        const replacement = netplay.peerConnections?.[peerId]?.pc
        if (replacement && replacement !== pc) {
          try {
            pc.close?.()
          } catch {
            /* 新连接已登记；旧连接关闭失败不应撤销恢复结果 */
          }
          try {
            onRecovered?.()
          } catch {
            /* 日志或 UI 回调不能影响新连接 */
          }
          if (createError !== undefined) {
            try {
              onRecoveryFailed?.(createError)
            } catch {
              /* 错误回调仅用于观测 */
            }
          }
        } else {
          try {
            onRecoveryFailed?.(createError ?? new Error('EmulatorJS 没有登记替代连接'))
          } catch {
            /* 错误回调仅用于观测 */
          }
        }
      }, delayMs)
      timers.set(pc, timer)
    }

    const previous = attempts.get(initialNetplay!)?.get(peerId)
    const cooldownLeft = previous?.count
      ? EJS_HOST_DISCONNECT_RETRY_COOLDOWN_MS - (now() - previous.lastAttemptAt)
      : 0
    scheduleRecovery(Math.max(EJS_HOST_DISCONNECT_GRACE_MS, cooldownLeft))
  }

  return { stateChanged }
}
