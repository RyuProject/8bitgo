import { WebSocketServer } from 'ws'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { envNumber } from './resource-limits.js'
import { clientIpFrom, isPrivateIp } from './presence.js'

/**
 * jsnes 的 P2P 联机信令（与 EmulatorJS netplay **完全独立**的一条路）。
 *
 * 为什么另起一套：
 *   EmulatorJS 的联机是引擎自己在 iframe 里跑 WebRTC，服务端只转发它那套
 *   `open-room` / `join-room` / `webrtc-signal` 协议（见 netplay.js）。jsnes 是纯 JS、
 *   跑在主文档里，没有内置 netplay，得由我们自己建 RTCPeerConnection、交换输入。
 *   两条路共用同一个 httpServer，但走**不同的 path / 命名空间**，互不干扰 ——
 *   EmulatorJS 的协议、房主迁移、观众逻辑一概不动，这里只管「把两个 jsnes 浏览器连起来」。
 *
 * 协议（浏览器原生 WebSocket，路径 /jsnes-netplay）：
 *   客户端 → 服务端：
 *     {type:'host'}                         开房，服务端回房间号
 *     {type:'join', roomId}                 进房（房主必须已在）
 *     {type:'signal', to, data}             转发 WebRTC 握手（SDP / ICE）给 to 指定的连接
 *     {type:'leave'}                        离开
 *   服务端 → 客户端：
 *     {type:'room', roomId, you, seat}      房主拿到房间号（seat=0）
 *     {type:'joined', you, roomId, host, seat}  访客进房成功（seat=1）
 *     {type:'peer-joined', guest}           房主得知有访客，开始发 offer
 *     {type:'signal', from, data}           转发握手
 *     {type:'peer-left'}                    对端走了
 *     {type:'error', reason}                开/进房失败
 *
 * 人数：固定两人（NES 双人）。房主 seat=0（1P），访客 seat=1（2P）。
 * 信令里不传任何游戏内容 —— 输入走 WebRTC 数据通道，画面更不会过服务器。
 */

/* 填成 NaN 时 `rooms.size >= NaN` 永远是假，会把公开信令的内存上限整个关掉。 */
const MAX_ROOMS = envNumber('JSNES_NETPLAY_MAX_ROOMS', 500, { max: 5000 })
/** 房间上限挡不住“只连 WebSocket、什么也不发”的连接，长连接必须另有总量与单 IP 上限。 */
const MAX_CONNECTIONS = envNumber('JSNES_NETPLAY_MAX_CONNECTIONS', 1000, { max: 10_000 })
const MAX_PER_IP = envNumber('JSNES_NETPLAY_MAX_PER_IP', 12, { max: 100 })
const JOIN_TIMEOUT_MS = 15_000
/** 手机切网 / 标签页挂起留下的半开信令连接必须有界释放房间与 IP 名额。 */
const HEARTBEAT_INTERVAL_MS = 30_000
/** 单个连接每秒最多转发几条 signal，防刷 */
const SIGNALS_PER_SEC = 60
/** jsnes 只有一个数据通道；正常 offer / answer 远小于该值，保留余量处理多网卡候选。 */
const MAX_SIGNAL_SDP_CHARS = 24 * 1024
const MAX_SIGNAL_CANDIDATE_CHARS = 4 * 1024
/** 除 signal 外也限制空消息 / ping 洪泛，避免只用信令条数上限绕过事件循环预算。 */
const MESSAGE_BYTES_PER_SEC = 512 * 1024
const MESSAGE_BYTES_BURST = 1024 * 1024
const MESSAGES_PER_SEC = 120
const MESSAGES_BURST = 240
const GLOBAL_MESSAGE_BYTES_PER_SEC = 16 * 1024 * 1024
const GLOBAL_MESSAGE_BYTES_BURST = 32 * 1024 * 1024
const GLOBAL_MESSAGES_PER_SEC = 30_000
const GLOBAL_MESSAGES_BURST = 60_000
/** SDP / ICE 只需短时排队；不让掉线或极慢的浏览器把信令内存无限堆高。 */
export const MAX_JSNES_BUFFERED_BYTES = 512 * 1024
const roomRegistries = new Set()

/** 直播只能绑定房主持有的短期令牌；房号本身是公开邀请凭据。 */
export function isJsnesNetplayHost(roomId, token) {
  const id = typeof roomId === 'string' ? roomId.trim().toLowerCase() : ''
  const rawToken = typeof token === 'string' ? token : ''
  if (!/^[a-f0-9]{16}$/.test(id) || !rawToken || rawToken.length > 64) return false
  const supplied = createHash('sha256').update(rawToken).digest()
  for (const rooms of roomRegistries) {
    const expected = rooms.get(id)?.hostLinkTokenDigest
    if (expected && expected.length === supplied.length && timingSafeEqual(expected, supplied)) return true
  }
  return false
}

function positiveLimit(value, fallback) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

function messageBudget(bytesPerSecond, bytesBurst, messagesPerSecond, messagesBurst) {
  const now = performance.now()
  return {
    byteRate: bytesPerSecond,
    byteCapacity: bytesBurst,
    messageRate: messagesPerSecond,
    messageCapacity: messagesBurst,
    bytes: bytesBurst,
    messages: messagesBurst,
    updatedAt: now,
  }
}

function takeMessageBudget(bucket, bytes, now = performance.now()) {
  const seconds = Math.max(0, now - bucket.updatedAt) / 1000
  bucket.bytes = Math.min(bucket.byteCapacity, bucket.bytes + seconds * bucket.byteRate)
  bucket.messages = Math.min(bucket.messageCapacity, bucket.messages + seconds * bucket.messageRate)
  bucket.updatedAt = now
  if (bytes > bucket.bytes || bucket.messages < 1) return false
  bucket.bytes -= bytes
  bucket.messages -= 1
  return true
}

function refundMessageBudget(bucket, bytes) {
  bucket.bytes = Math.min(bucket.byteCapacity, bucket.bytes + bytes)
  bucket.messages = Math.min(bucket.messageCapacity, bucket.messages + 1)
}

function messageSize(raw) {
  if (Number.isSafeInteger(raw?.length) && raw.length >= 0) return raw.length
  return Buffer.byteLength(String(raw ?? ''), 'utf8')
}

function validSignalData(data, senderSeat) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false
  const fields = Object.keys(data)
  if (fields.length !== 1) return false

  if (fields[0] === 'sdp') {
    const sdp = data.sdp
    if (!sdp || typeof sdp !== 'object' || Array.isArray(sdp)) return false
    if (Object.keys(sdp).some((key) => key !== 'type' && key !== 'sdp')) return false
    const expectedType = senderSeat === 0 ? 'offer' : 'answer'
    return sdp.type === expectedType
      && typeof sdp.sdp === 'string'
      && sdp.sdp.length <= MAX_SIGNAL_SDP_CHARS
      && /^v=0(?:\r?\n)/.test(sdp.sdp)
  }

  if (fields[0] === 'candidate') {
    const candidate = data.candidate
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return false
    if (Object.keys(candidate).some((key) => !['candidate', 'sdpMid', 'sdpMLineIndex', 'usernameFragment'].includes(key))) return false
    if (typeof candidate.candidate !== 'string' || candidate.candidate.length > MAX_SIGNAL_CANDIDATE_CHARS) return false
    if (candidate.sdpMid != null && (typeof candidate.sdpMid !== 'string' || candidate.sdpMid.length > 256)) return false
    if (candidate.sdpMLineIndex != null && (!Number.isSafeInteger(candidate.sdpMLineIndex) || candidate.sdpMLineIndex < 0 || candidate.sdpMLineIndex > 255)) return false
    if (candidate.usernameFragment != null && (typeof candidate.usernameFragment !== 'string' || candidate.usernameFragment.length > 256)) return false
    return true
  }

  // 访客只能请求房主重启 ICE；固定 offerer 避免两端切网时同时生成 SDP。
  if (fields[0] === 'requestIceRestart') return senderSeat === 1 && data.requestIceRestart === true

  return false
}

function sameOrigin(req, origin) {
  try {
    const source = new URL(origin)
    const target = new URL(`http://${String(req.headers.host || '')}`)
    if (source.host === target.host) return true
    // 开发反代会改 Host 端口；只有可信本机 / 私网代理才能走“同 hostname”这条放宽。
    return isPrivateIp(req.socket?.remoteAddress) && source.hostname === target.hostname
  } catch {
    return false
  }
}

function originAllowed(req, origins) {
  const origin = String(req.headers.origin || '').replace(/\/$/, '')
  return !origin || origins.includes('*') || sameOrigin(req, origin) || origins.includes(origin)
}

function rejectUpgrade(socket, status, message) {
  if (socket.destroyed) return
  const body = Buffer.from(message)
  socket.write(
    `HTTP/1.1 ${status}\r\n` +
    'Content-Type: text/plain; charset=utf-8\r\n' +
    `Content-Length: ${body.length}\r\n` +
    'Connection: close\r\n\r\n',
  )
  socket.end(body)
}

function makeRoomId() {
  // 房间号本身就是邀请凭据；16 位十六进制有 64 位熵，避免短码被扫中后抢占 2P 座位。
  return randomBytes(8).toString('hex')
}

export function sendJsnesMessage(ws, obj) {
  if (ws.readyState !== ws.OPEN) return false
  let payload
  try {
    payload = JSON.stringify(obj)
  } catch {
    return false
  }
  if (ws.bufferedAmount + Buffer.byteLength(payload, 'utf8') > MAX_JSNES_BUFFERED_BYTES) {
    try { ws.close(1013, 'jsnes signaling receiver congested') } catch { /* 已关闭 */ }
    return false
  }
  try {
    ws.send(payload)
    return true
  } catch {
    try { ws.close() } catch { /* 已关闭 */ }
    return false
  }
}

export function attachJsnesNetplay(httpServer, origins = ['*'], {
  heartbeatMs = HEARTBEAT_INTERVAL_MS,
  joinTimeoutMs = JOIN_TIMEOUT_MS,
  messageLimits = {},
} = {}) {
  // maxPayload：ws 默认 100 MiB，信令最大也就几 KB 的 SDP，给 64 KB 足够
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 })
  const perSocketByteRate = positiveLimit(messageLimits.perSocketBytesPerSecond, MESSAGE_BYTES_PER_SEC)
  const perSocketByteBurst = positiveLimit(messageLimits.perSocketBytesBurst, MESSAGE_BYTES_BURST)
  const perSocketMessageRate = positiveLimit(messageLimits.perSocketMessagesPerSecond, MESSAGES_PER_SEC)
  const perSocketMessagesBurst = positiveLimit(messageLimits.perSocketMessagesBurst, MESSAGES_BURST)
  const globalByteRate = positiveLimit(messageLimits.globalBytesPerSecond, GLOBAL_MESSAGE_BYTES_PER_SEC)
  const globalByteBurst = positiveLimit(messageLimits.globalBytesBurst, GLOBAL_MESSAGE_BYTES_BURST)
  const globalMessageRate = positiveLimit(messageLimits.globalMessagesPerSecond, GLOBAL_MESSAGES_PER_SEC)
  const globalMessagesBurst = positiveLimit(messageLimits.globalMessagesBurst, GLOBAL_MESSAGES_BURST)
  const globalMessageBudget = messageBudget(globalByteRate, globalByteBurst, globalMessageRate, globalMessagesBurst)

  // 客户端应用层心跳在后台冻结时可能停止；服务端主动 ping，既维持边缘 WebSocket 流量，
  // 也能在两轮内清掉已断网但没有 FIN 的 socket，避免它继续占房间 / 单 IP / 全站连接配额。
  const intervalMs = Number.isSafeInteger(heartbeatMs) && heartbeatMs > 0
    ? Math.min(heartbeatMs, 120_000)
    : HEARTBEAT_INTERVAL_MS
  const idleTimeoutMs = Number.isSafeInteger(joinTimeoutMs) && joinTimeoutMs > 0
    ? Math.min(joinTimeoutMs, 120_000)
    : JOIN_TIMEOUT_MS
  const heartbeat = setInterval(() => {
    for (const peer of wss.clients) {
      if (peer.readyState !== WebSocket.OPEN) continue
      if (peer.__8bgJsnesAlive === false) {
        peer.terminate()
        continue
      }
      peer.__8bgJsnesAlive = false
      try { peer.ping() } catch { peer.terminate() }
    }
  }, intervalMs)
  heartbeat.unref?.()
  const clearHeartbeat = () => clearInterval(heartbeat)
  // noServer 的 WebSocketServer 不会跟着 HTTP server 自动 close；两个关闭入口都要清理，
  // 免得测试宿主或将来的优雅停机留下仍在轮询空连接集合的定时器。
  httpServer.once('close', clearHeartbeat)
  wss.once('close', clearHeartbeat)

  /** roomId -> { hostId, players: Map<connId, {seat}>, createdAt } */
  const rooms = new Map()
  roomRegistries.add(rooms)
  const unregisterRooms = () => roomRegistries.delete(rooms)
  httpServer.once('close', unregisterRooms)
  wss.once('close', unregisterRooms)
  /**
   * connId -> ws。ws 8 的 wss.clients 是 **Set**（元素就是连接本身），不是 Map ——
   * 以前写成 `for (const [id, sock] of wss.clients)`，访客一进房就抛 “is not iterable”，
   * 这个异常发生在 ws 的 message 监听里没人接，直接打挂整个 Node 进程。
   */
  const conns = new Map()
  const perIp = new Map()
  const armJoinTimeout = (ws) => {
    clearTimeout(ws.__8bgJsnesJoinTimer)
    if (ws.readyState !== WebSocket.OPEN) return
    ws.__8bgJsnesJoinTimer = setTimeout(() => {
      ws.__8bgJsnesJoinTimer = null
      // 房主离开后访客已经不在任何房间；不能因为原来的加入计时器已清，就无限占住连接名额。
      if (!ws.roomId && ws.readyState === WebSocket.OPEN) ws.close(1008, 'room handshake timeout')
    }, idleTimeoutMs)
    ws.__8bgJsnesJoinTimer.unref?.()
  }
  const clearJoinTimeout = (ws) => {
    clearTimeout(ws.__8bgJsnesJoinTimer)
    ws.__8bgJsnesJoinTimer = null
  }

  // 只接管 /jsnes-netplay 的 upgrade，其余（socket.io / IPX / SFS）一律放过
  httpServer.on('upgrade', (req, socket, head) => {
    let pathname = '/'
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname
    } catch {
      return
    }
    if (pathname !== '/jsnes-netplay') return
    if (!originAllowed(req, origins)) return rejectUpgrade(socket, '403 Forbidden', 'origin denied')
    const ip = clientIpFrom(req.socket?.remoteAddress, req.headers || {}) || 'unknown'
    if (wss.clients.size >= MAX_CONNECTIONS || (perIp.get(ip) || 0) >= MAX_PER_IP) {
      return rejectUpgrade(socket, '429 Too Many Requests', 'too many connections')
    }
    try {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req))
    } catch (e) {
      console.warn('[jsnes-netplay] upgrade 失败：', e?.message || e)
      socket.destroy()
    }
  })

  const send = sendJsnesMessage

  wss.on('connection', (ws, req) => {
    ws.id = randomBytes(9).toString('hex')
    ws.roomId = null
    ws.sigWindow = 0
    ws.sigCount = 0
    ws.messageBudget = messageBudget(perSocketByteRate, perSocketByteBurst, perSocketMessageRate, perSocketMessagesBurst)
    ws.__8bgJsnesAlive = true
    ws.on('pong', () => { ws.__8bgJsnesAlive = true })
    conns.set(ws.id, ws)
    const ip = clientIpFrom(req.socket?.remoteAddress, req.headers || {}) || 'unknown'
    perIp.set(ip, (perIp.get(ip) || 0) + 1)
    // 开着空连接不发 host / join 以前没有任何回收，会绕过 MAX_ROOMS 一直吃满 fd。
    armJoinTimeout(ws)
    const joined = () => clearJoinTimeout(ws)

    ws.on('message', (raw) => {
      // 任何异常都不能冒出 ws 的监听器：那里没人 catch，会直接变成 uncaughtException
      try {
        const size = messageSize(raw)
        const now = performance.now()
        if (!takeMessageBudget(ws.messageBudget, size, now)) return
        if (!takeMessageBudget(globalMessageBudget, size, now)) {
          // 全站超额时不让某条连接吃掉自己的额度；丢弃本帧，健康会话可在令牌恢复后继续。
          refundMessageBudget(ws.messageBudget, size)
          return
        }
        onMessage(raw)
      } catch (e) {
        console.warn('[jsnes-netplay] 处理消息失败：', e?.message || e)
      }
    })

    function onMessage(raw) {
      let msg
      try {
        msg = JSON.parse(raw.toString())
      } catch {
        return
      }
      if (!msg || typeof msg !== 'object') return

      if (msg.type === 'ping') {
        // 应用层心跳让经 Cloudflare 的空闲信令连接持续有双向流量；只回显短 ID，避免放大任意负载。
        if (typeof msg.id === 'string' && msg.id.length > 0 && msg.id.length <= 64) {
          send(ws, { type: 'pong', id: msg.id })
        }
        return
      }

      if (msg.type === 'host') {
        // 先退出旧房间：否则同一条连接连发 host 就能把 MAX_ROOMS 占满
        if (ws.roomId) leave(ws)
        if (rooms.size >= MAX_ROOMS) return send(ws, { type: 'error', reason: 'server is full' })
        let roomId = makeRoomId()
        while (rooms.has(roomId)) roomId = makeRoomId()
        const linkToken = randomBytes(24).toString('base64url')
        const room = {
          hostId: ws.id,
          hostLinkTokenDigest: createHash('sha256').update(linkToken).digest(),
          players: new Map(),
          createdAt: Date.now(),
        }
        room.players.set(ws.id, { seat: 0 })
        rooms.set(roomId, room)
        ws.roomId = roomId
        joined()
        send(ws, { type: 'room', roomId, you: ws.id, seat: 0, linkToken })
        return
      }

      if (msg.type === 'join') {
        // 房间号既是邀请凭据，也要限制格式；拒绝旧短码和任意长字符串，避免把匿名猜码变成可用接口。
        const roomId = typeof msg.roomId === 'string' && /^[a-f0-9]{16}$/i.test(msg.roomId)
          ? msg.roomId.toLowerCase()
          : ''
        const room = rooms.get(roomId)
        if (!room) return send(ws, { type: 'error', reason: 'room not found' })
        if (!room.hostId) return send(ws, { type: 'error', reason: 'room not found' })
        if (ws.roomId === roomId) return
        if (room.players.size >= 2) return send(ws, { type: 'error', reason: 'room is full' })
        if (ws.roomId) leave(ws)
        room.players.set(ws.id, { seat: 1 })
        ws.roomId = roomId
        joined()
        // 通知房主：有人来了，可以开始协商
        const host = conns.get(room.hostId)
        if (host) send(host, { type: 'peer-joined', guest: ws.id })
        send(ws, { type: 'joined', you: ws.id, roomId, host: room.hostId, seat: 1 })
        return
      }

      if (msg.type === 'signal') {
        if (typeof msg.to !== 'string' || !msg.data || typeof msg.data !== 'object') return
        const now = performance.now()
        if (now - ws.sigWindow >= 1000) {
          ws.sigWindow = now
          ws.sigCount = 0
        }
        if (++ws.sigCount > SIGNALS_PER_SEC) return
        // 只转发给同一房间的对端，不能拿信令去骚扰任意连接
        const peer = conns.get(msg.to)
        const room = ws.roomId ? rooms.get(ws.roomId) : null
        const sender = room?.players.get(ws.id)
        if (peer && sender && peer.roomId === ws.roomId) {
          if (!validSignalData(msg.data, sender.seat)) {
            send(ws, { type: 'error', reason: 'invalid WebRTC signal' })
            return
          }
          send(peer, { type: 'signal', from: ws.id, data: msg.data })
        }
        return
      }

      if (msg.type === 'leave') {
        leave(ws)
        armJoinTimeout(ws)
        return
      }
    }

    let gone = false
    const onGone = () => {
      if (gone) return
      gone = true
      clearJoinTimeout(ws)
      try {
        leave(ws)
      } catch (e) {
        console.warn('[jsnes-netplay] 清理连接失败：', e?.message || e)
      }
      conns.delete(ws.id)
      const left = (perIp.get(ip) || 1) - 1
      if (left > 0) perIp.set(ip, left)
      else perIp.delete(ip)
    }
    ws.on('close', onGone)
    ws.on('error', onGone)
  })

  function leave(ws) {
    const roomId = ws.roomId
    if (!roomId) return
    ws.roomId = null
    const room = rooms.get(roomId)
    if (!room) return
    const wasHost = room.hostId === ws.id
    room.players.delete(ws.id)
    if (room.players.size === 0) {
      rooms.delete(roomId)
      return
    }
    if (wasHost) {
      // 房主走了，房间直接散（jsnes 没有 EmulatorJS 那样的「房主迁移」需求：
      // 输入是逐帧锁步，接手的人状态对不上反而更乱）
      rooms.delete(roomId)
      for (const sock of conns.values()) {
        if (sock.roomId === roomId) {
          sock.roomId = null
          send(sock, { type: 'peer-left' })
          armJoinTimeout(sock)
        }
      }
      return
    }
    // 访客走时只通知仍在房里的房主一次。旧实现先广播一次、房主分支又广播一次，
    // 房主离开会让访客连续收到两条 peer-left，界面清理与错误提示也跟着执行两遍。
    for (const id of room.players.keys()) {
      const sock = conns.get(id)
      if (sock) send(sock, { type: 'peer-left' })
    }
  }

  return wss
}
