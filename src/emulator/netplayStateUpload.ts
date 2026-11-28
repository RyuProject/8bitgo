type PendingUpload = {
  fingerprint: string
  state: Uint8Array
  keepalive: boolean
  revision: number
}

/**
 * 对完整存档做双路 32 位滚动哈希，避免采样遗漏变化，同时不为去重长期保留一份大快照。
 * 房间状态不是攻击者可控输入；双路独立混合将偶然碰撞概率压到 2^-64 量级。
 */
export function netplayStateFingerprint(state: Uint8Array): string {
  let a = 0x811c9dc5
  let b = 0x9e3779b9 ^ state.byteLength
  for (let i = 0; i < state.byteLength; i++) {
    const value = state[i]
    a = Math.imul(a ^ value, 0x01000193)
    b = Math.imul(b ^ (value + i), 0x5bd1e995)
    b ^= b >>> 15
  }
  b ^= b >>> 13
  return `${state.byteLength}:${a >>> 0}:${b >>> 0}`
}

/**
 * 普通存档串行上传并折叠中间态；离页快照独立立即发出，避免等上一份请求时被页面卸载丢掉。
 *
 * 离页快照可能与普通上传并行，因此每个请求带单调版本号；服务端拒绝过期版本，
 * 防止网络乱序让旧快照覆盖新进度。
 */
export function createNetplayStateUploadQueue(
  upload: (state: Uint8Array, keepalive: boolean, revision: number) => Promise<boolean>,
): { submit: (fingerprint: string, state: Uint8Array, keepalive?: boolean) => void } {
  let inFlight: PendingUpload | null = null
  let latest: PendingUpload | null = null
  let keepaliveInFlight: PendingUpload | null = null
  let latestKeepalive: PendingUpload | null = null
  let revision = 0
  let lastUploadedFingerprint = ''
  let lastSuccessfulRevision = 0

  const dispatch = (current: PendingUpload): Promise<void> => {
    let request: Promise<boolean>
    try {
      // keepalive 路径必须在 pagehide 回调里同步启动 fetch，不能先排一个 microtask。
      request = upload(current.state, current.keepalive, current.revision)
    } catch {
      request = Promise.resolve(false)
    }
    return Promise.resolve(request)
      .then((ok) => {
        // 并行的旧请求可能晚于 pagehide 完成；不能让它改写最新成功指纹。
        if (ok && current.revision > lastSuccessfulRevision) {
          lastSuccessfulRevision = current.revision
          lastUploadedFingerprint = current.fingerprint
        }
      })
      .catch(() => {})
  }

  const pumpKeepalive = () => {
    if (keepaliveInFlight || !latestKeepalive) return
    const current = latestKeepalive
    latestKeepalive = null
    keepaliveInFlight = current
    void dispatch(current).finally(() => {
      if (keepaliveInFlight === current) keepaliveInFlight = null
      pumpKeepalive()
      pump()
    })
  }

  const pump = () => {
    if (inFlight || keepaliveInFlight || !latest) return
    const current = latest
    latest = null
    inFlight = current

    void dispatch(current).finally(() => {
      inFlight = null
      // 期间若游戏又变过，只发最后一份；中间快照没有恢复价值。
      if (latest && latest.fingerprint !== lastUploadedFingerprint) pump()
      else latest = null
    })
  }

  return {
    submit(fingerprint, state, keepalive = false) {
      if (!keepalive && !inFlight && fingerprint === lastUploadedFingerprint) return
      if (!keepalive && inFlight?.fingerprint === fingerprint) {
        // 恢复到当前在途快照时，丢弃期间排队的旧中间态。
        latest = null
        return
      }
      // getState 返回的是快照，但复制后不依赖引擎是否复用底层缓冲区。
      const current = { fingerprint, state: state.slice(), keepalive, revision: ++revision }
      if (keepalive) {
        // pagehide 时普通请求可能仍在等待弱网响应；快照不可排在它后面。
        latest = null
        latestKeepalive = current
        pumpKeepalive()
      } else {
        latest = current
        pump()
      }
    },
  }
}
