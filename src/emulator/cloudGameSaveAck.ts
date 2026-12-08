/** 云游戏存档必须等服务器回包后才算成功；WebSocket.send() 只代表浏览器接收了消息。 */
export interface CloudGameSavePacket {
  t: number
  p?: unknown
}

export interface CloudGameSaveAck {
  save(): Promise<void>
  accept(packet: CloudGameSavePacket): boolean
  stop(reason?: string): void
}

export function createCloudGameSaveAck(
  send: () => boolean,
  timeoutMs = 15_000,
  setTimer: typeof setTimeout = setTimeout,
  clearTimer: typeof clearTimeout = clearTimeout,
): CloudGameSaveAck {
  let pending: { resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> } | null = null

  const settle = (error?: Error) => {
    const current = pending
    if (!current) return
    pending = null
    clearTimer(current.timer)
    if (error) current.reject(error)
    else current.resolve()
  }

  return {
    save() {
      if (pending) return Promise.reject(new Error('上一份云端存档仍在等待服务器确认'))
      return new Promise<void>((resolve, reject) => {
        const timer = setTimer(() => settle(new Error('等待云端存档确认超时，请检查连接后重试')), timeoutMs)
        pending = { resolve, reject, timer }
        try {
          if (!send()) settle(new Error('云端连接已断开，存档没有发送'))
        } catch (error) {
          settle(new Error(`云端存档发送失败：${error instanceof Error ? error.message : String(error)}`))
        }
      })
    },
    accept(packet) {
      if (packet.t !== 106 || !pending) return false
      if (packet.p === 'ok') settle()
      else settle(new Error('云端服务器没有保存这份进度，请重试'))
      return true
    },
    stop(reason = '云端连接已结束，存档未获得服务器确认') {
      settle(new Error(reason))
    },
  }
}
