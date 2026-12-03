import { clientIpFrom, isPrivateIp, normalizeIp } from './presence.js'

/** 没有可用客户端 IP 时仍受总连接数保护；不把整条反代出口误当作所有玩家共用的单 IP 桶。 */
export function socketIoAdmissionIp(req) {
  const headers = req?.headers || {}
  const directAddress = req?.socket?.remoteAddress || req?.connection?.remoteAddress
  const directIp = normalizeIp(directAddress)
  const ip = clientIpFrom(directAddress, headers)
  if (!ip || isPrivateIp(ip)) return ''

  /*
   * Cloudflare 后面如果误配成 `$proxy_add_x_forwarded_for`，最后一跳会是 CF 边缘节点。
   * 这种情况下不做单 IP 限制，避免一个边缘出口把无关玩家一起挡住；全局总量仍然生效。
   * 只有直连来源确实是受信代理时才允许这个降级；公网直连来源已经是可信 TCP 对端，
   * 若只凭 CF 头不一致就跳过，会让攻击者伪造该头来绕开单 IP 限额。
   */
  const cfIp = normalizeIp(headers['cf-connecting-ip'] || headers['CF-Connecting-IP'])
  if (isPrivateIp(directIp) && cfIp && ip !== cfIp) return ''
  return ip
}

/**
 * 在 Engine.IO 首次握手处为连接占位，避免未加入任何房间的 socket 绕过房间上限。
 * 占位在握手失败、连接关闭或握手异常延迟时都会释放；重连不会因旧连接残留永久占坑。
 */
export function createSocketIoAdmission({
  maxConnections,
  maxPerIp,
  getIp = socketIoAdmissionIp,
  reservationTimeoutMs = 15_000,
}) {
  let total = 0
  const perIp = new Map()
  const byRequest = new WeakMap()

  const release = (ticket) => {
    if (!ticket || ticket.released) return
    ticket.released = true
    if (ticket.timer) clearTimeout(ticket.timer)
    if (ticket.request) byRequest.delete(ticket.request)
    total = Math.max(0, total - 1)
    if (ticket.ip) {
      const left = (perIp.get(ticket.ip) || 1) - 1
      if (left > 0) perIp.set(ticket.ip, left)
      else perIp.delete(ticket.ip)
    }
    ticket.request = null
    ticket.timer = null
  }

  const reserve = (request, ip) => {
    const ticket = { request, ip, timer: null, released: false }
    total++
    if (ip) perIp.set(ip, (perIp.get(ip) || 0) + 1)
    if (request) byRequest.set(request, ticket)
    ticket.timer = setTimeout(() => release(ticket), reservationTimeoutMs)
    ticket.timer.unref?.()
    return ticket
  }

  const atCapacity = (ip) =>
    total >= maxConnections || Boolean(ip && maxPerIp > 0 && (perIp.get(ip) || 0) >= maxPerIp)

  return {
    allowRequest(request, callback) {
      const ip = getIp(request)
      if (atCapacity(ip)) return callback('too many connections', false)
      reserve(request, ip)
      callback(null, true)
    },
    onConnection(socket) {
      const request = socket.request
      let ticket = request ? byRequest.get(request) : null
      if (!ticket) {
        // 过慢的握手可能已经超过占位时限；成功落地时再检查一次，不能把它变成未计数连接。
        const ip = getIp(request)
        if (atCapacity(ip)) return socket.close(true)
        ticket = reserve(request, ip)
      }
      if (ticket.timer) clearTimeout(ticket.timer)
      ticket.timer = null
      socket.once('close', () => release(ticket))
    },
    onConnectionError(error) {
      const request = error?.req
      const ticket = request ? byRequest.get(request) : null
      if (ticket) release(ticket)
    },
    snapshot() {
      return { total, perIp: new Map(perIp) }
    },
  }
}
