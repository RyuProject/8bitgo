import type { SeatEvent } from './adapters/emulatorjs'

/** 把服务端的 seat-* 三条消息翻成 SeatEvent。消息来自服务端，但形状照样核一遍 */
export function hookSeatEvents(sock: { on?: (ev: string, cb: (d: unknown) => void) => void } | undefined, emit: (e: SeatEvent) => void) {
  if (typeof sock?.on !== 'function') return
  // 诞生钩子和兜底轮询可能挂到同一条 socket 上：只挂一次，否则房主一条申请弹两张卡
  const marked = sock as { __8bgSeatHooked?: boolean }
  if (marked.__8bgSeatHooked) return
  marked.__8bgSeatHooked = true
  const obj = (d: unknown) => (d && typeof d === 'object' ? (d as Record<string, unknown>) : {})
  sock.on('seat-request', (d) => {
    const m = obj(d)
    if (typeof m.userid !== 'string' || !m.userid) return
    emit({
      type: 'request',
      userid: m.userid,
      name: typeof m.name === 'string' ? m.name.slice(0, 40) : '',
      expiresIn: typeof m.expiresIn === 'number' && m.expiresIn > 0 ? Math.min(m.expiresIn, 60_000) : 15_000,
    })
  })
  sock.on('seat-request-cancel', (d) => {
    const m = obj(d)
    if (typeof m.userid === 'string' && m.userid) emit({ type: 'cancel', userid: m.userid })
  })
  sock.on('seat-decision', (d) => {
    const m = obj(d)
    emit({ type: 'decision', approved: m.approved === true, ...(typeof m.reason === 'string' ? { reason: m.reason } : {}) })
  })
}

