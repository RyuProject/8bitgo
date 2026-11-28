/**
 * DOS 联机用的 IPX 中继服务（DOSBox / DOSBox-X 的 IPX 隧道协议）。
 *
 * 这是 caiiiycuk/dosbox-ipx-server（Go, MIT）的 Node 移植 —— 协议照抄，行为一致，
 * 好处是不用再单独部署一个 Go 服务，跟现有的 Express / ws 跑在一个进程里。
 *
 * 工作方式：每个 js-dos 实例用 WebSocket 连到 ws://<host>:1900/ipx/<房间名>，
 * 服务器按房间把 IPX 数据包转给同房间的其他人：
 *   - 目标 socket=0x2 且 host=0 的是「注册包」，回一个带分配地址的头（DOSBox 据此得到自己的 IPX 地址）
 *   - 目标 host=0xffffffff 是广播，转给房间里其他所有人
 *   - 其余按目标地址精确投递
 *
 * ⚠️ 端口 1900 是 js-dos 写死的（它连的是 `<address>:1900/ipx/<room>`），不能改。
 */
import { WebSocketServer } from 'ws'
import { clientIpFrom, isPrivateIp } from './presence.js'

const IPX_PORT = 1900
const IPX_PATH = '/ipx/'
/** 让手机切网或睡眠留下的半开 WebSocket 有界释放房间与每 IP 名额。 */
const HEARTBEAT_INTERVAL_MS = 30_000
/** IPX 头固定 30 字节：校验和(2) 长度(2) 传输控制(1) 类型(1) + 目标(12) + 源(12) */
const HEADER_SIZE = 30

/** 房间名 -> Map<地址字符串, ws> */
const rooms = new Map()

function parseHeader(buf) {
  if (buf.length < HEADER_SIZE) return null
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const at = (o) => ({
    network: v.getUint32(o, false),
    host: v.getUint32(o + 4, false),
    port: v.getUint16(o + 8, false),
    socket: v.getUint16(o + 10, false),
  })
  return { checkSum: v.getUint16(0, false), length: v.getUint16(2, false), dest: at(6), src: at(18) }
}

/** 「1.2.3.4:5678」-> { host: uint32, port: uint16 }，跟 Go 版的 setAddress 等价 */
function addressToParts(address) {
  const i = address.lastIndexOf(':')
  const host = address.slice(0, i).replace(/^\[|\]$/g, '').replace(/^::ffff:/, '')
  const port = Number(address.slice(i + 1)) || 0
  const octets = host.split('.').map(Number)
  const bytes = octets.length === 4 && octets.every((n) => n >= 0 && n <= 255) ? octets : [127, 0, 0, 1]
  return { host: ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0, port }
}

/** uint32 + port -> 「1.2.3.4:5678」，用于按目标地址找人 */
function partsToAddress(host, port) {
  return `${(host >>> 24) & 0xff}.${(host >>> 16) & 0xff}.${(host >>> 8) & 0xff}.${host & 0xff}:${port}`
}

/**
 * 浏览器交上来的源网络 / 节点地址不能信：同房间任意玩家都能把它填成另一位玩家，
 * 让游戏把伪造包当成对方发来的。中继已经按连接分配了地址，转发前必须盖回真实值；
 * IPX socket（偏移 28）是游戏协议自己选的端口，保留原值。
 */
function authenticatedPacket(buf, address) {
  const packet = Buffer.from(buf)
  const v = new DataView(packet.buffer, packet.byteOffset, packet.byteLength)
  const source = addressToParts(address)
  v.setUint32(18, 1, false)
  v.setUint32(22, source.host, false)
  v.setUint16(26, source.port, false)
  return packet
}

/** 注册包的应答：告诉客户端「你的 IPX 地址是这个」 */
function registrationReply(clientAddress, serverAddress) {
  const buf = Buffer.alloc(HEADER_SIZE)
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const c = addressToParts(clientAddress)
  const s = addressToParts(serverAddress)
  v.setUint16(0, 0xffff, false) // checksum
  v.setUint16(2, HEADER_SIZE, false) // length
  v.setUint8(4, 0) // transport control
  v.setUint8(5, 0) // packet type
  v.setUint32(6, 0, false) // dest.network
  v.setUint32(10, c.host, false)
  v.setUint16(14, c.port, false)
  v.setUint16(16, 0x2, false) // dest.socket
  v.setUint32(18, 1, false) // src.network
  v.setUint32(22, s.host, false)
  v.setUint16(26, s.port, false)
  v.setUint16(28, 0x2, false) // src.socket
  return buf
}

const handleProtocols = (protocols) => (protocols.has('binary') ? 'binary' : false)

/**
 * 挂到已有的 HTTP 服务器上（推荐）。
 *
 * js-dos 客户端原本把端口写死成 1900，配套的 scripts/copy-jsdos.mjs 会在复制资源时
 * 把那一处去掉，于是 IPX 走的就是主站同一个端口的 /ipx/<房间> —— 不用额外开端口，
 * 也就不用为了 1900 去绕开 Cloudflare。
 *
 * 注意用 noServer 模式手动处理 upgrade：同一个服务器上还挂着 socket.io，
 * 不是我们的路径必须原样放过去，不能 destroy。
 */
/*
  ---------------- 准入限制（2026-09-11 补） ----------------

  这是站上**第三条**长连接端点，而 sseGuard.js 给另外两条补的四道闸（爬虫、每 IP、
  总量、最长存活）这里一道都没有。2026-09-09 源站猝死就是长连接被挂满堆出来的，
  同一个形状不能在这里再来一次。

  ⚠️ ws 的 maxPayload 默认是 **100 MiB**，而这里收到一帧是要**广播给房里所有人**的 ——
  不设上限等于给了一个放大器。真实的 IPX 包最大也就 1500 字节上下，64 KiB 绰绰有余。
*/
const MAX_PAYLOAD = 64 * 1024
const MAX_ROOM_NAME = 64
const MAX_PER_IP = 8
const MAX_TOTAL = 200
// ws.send() 会把尚未写入 TCP 的数据一直留在进程内存；连接数和单帧上限本身挡不住
// 慢客户端被快速广播灌满。每个接收端最多排 512 KiB，超过就单独断开落后的连接。
const MAX_PEER_BUFFERED_BYTES = 512 * 1024

/** 每个 IP 当前挂着几条。close 时减回去 */
const perIp = new Map()

/**
 * 生产环境前面挂着 nginx，直连地址永远是 127.0.0.1 —— 以前直接用 remoteAddress，
 * 「每 IP 8 条」实际变成了「全站 8 条」，谁开 8 条空连接就能把所有人挡在 DOS 联机外面。
 * 统一走 presence.js 的 clientIpFrom（只在直连是内网地址时才信 X-Forwarded-For）。
 */
function ipOf(req) {
  return clientIpFrom(req.socket?.remoteAddress, req.headers || {})
}

function sameOrigin(req, origin) {
  try {
    const source = new URL(origin)
    const target = new URL(`http://${String(req.headers.host || '')}`)
    if (source.host === target.host) return true
    return isPrivateIp(req.socket?.remoteAddress) && source.hostname === target.hostname
  } catch {
    return false
  }
}

function originAllowed(req, allowedOrigins) {
  const origin = String(req.headers.origin || '').replace(/\/$/, '')
  return !origin || allowedOrigins.includes('*') || sameOrigin(req, origin) || allowedOrigins.includes(origin)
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

/** 慢接收端只会拖住自己；不要让待发送队列随广播量无限增长。 */
export function sendIpxFrame(peer, data) {
  if (peer.readyState !== peer.OPEN) return false
  if (peer.bufferedAmount + data.length > MAX_PEER_BUFFERED_BYTES) {
    try { peer.close(1013, 'slow IPX relay consumer') } catch { /* 已关闭 */ }
    return false
  }
  try {
    peer.send(data)
    return true
  } catch {
    try { peer.close() } catch { /* 已关闭 */ }
    return false
  }
}

function totalConnections() {
  let n = 0
  for (const clients of rooms.values()) n += clients.size
  return n
}

export function attachIpxToServer(httpServer, { publicHost = 'ipx', allowedOrigins = ['*'], heartbeatMs = HEARTBEAT_INTERVAL_MS } = {}) {
  const wss = new WebSocketServer({ noServer: true, handleProtocols, maxPayload: MAX_PAYLOAD })
  wss.on('error', (e) => console.warn('[ipx] server error:', e.message))

  httpServer.on('upgrade', (req, socket, head) => {
    if (!(req.url || '').startsWith(IPX_PATH)) return // 交给别的监听者（socket.io）
    if (!originAllowed(req, allowedOrigins)) return rejectUpgrade(socket, '403 Forbidden', 'origin denied')
    // upgrade 监听里抛出的异常没人接，会直接打挂进程
    try {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req))
    } catch (e) {
      console.warn('[ipx] upgrade 失败：', e?.message || e)
      socket.destroy()
    }
  })

  wire(wss, `${publicHost}:${IPX_PORT}`, heartbeatMs)
  console.log(`[ipx] DOS 联机中继已启用（与主站同端口）：/ipx/<房间名>`)
  return wss
}

/** 独立端口模式：不打补丁、用原版 js-dos 时走这条 */
export function attachIpx({ port = IPX_PORT, host = '127.0.0.1', allowedOrigins = ['*'], heartbeatMs = HEARTBEAT_INTERVAL_MS } = {}) {
  const wss = new WebSocketServer({
    port,
    handleProtocols,
    maxPayload: MAX_PAYLOAD,
    verifyClient: ({ req }, done) => done(originAllowed(req, allowedOrigins), 403, 'origin denied'),
  })
  wss.on('error', (e) => console.warn('[ipx] server error:', e.message))
  wire(wss, `${host}:${port}`, heartbeatMs)
  console.log(`[ipx] DOS 联机中继已启用：ws://…:${port}${IPX_PATH}<房间名>`)
  return wss
}

function wire(wss, serverAddress, heartbeatMs) {
  const heartbeat = setInterval(() => {
    for (const clients of rooms.values()) {
      for (const peer of clients.values()) {
        if (peer.readyState !== peer.OPEN) continue
        if (peer.__8bgAlive === false) {
          // 不回应上一轮 ping 的连接多半已断网；只终止它，房间其余玩家继续通信。
          peer.terminate()
          continue
        }
        peer.__8bgAlive = false
        try { peer.ping() } catch { peer.terminate() }
      }
    }
  }, Math.max(1, Number(heartbeatMs) || HEARTBEAT_INTERVAL_MS))
  heartbeat.unref?.()
  wss.once('close', () => clearInterval(heartbeat))

  wss.on('connection', (ws, req) => {
    const parts = (req.url || '').split('/')
    // 路径必须是 /ipx/<room>
    if (parts[1] !== 'ipx' || !parts[2]) return ws.close()
    // 畸形百分号编码（/ipx/%E0%A4%A）会让 decodeURIComponent 抛 URIError；
    // 这里是 ws 在 upgrade 事件里同步调用的，抛出去就是 uncaughtException → 进程退出
    let room
    try {
      room = decodeURIComponent(parts[2])
    } catch {
      return ws.close()
    }
    // 房间名来自 URL，不限长的话 rooms 的 key 可以被撑到任意大
    if (room.length > MAX_ROOM_NAME) return ws.close()

    const ip = ipOf(req)
    if (totalConnections() >= MAX_TOTAL) return ws.close()
    if (ip && (perIp.get(ip) || 0) >= MAX_PER_IP) return ws.close()

    const address = `${req.socket.remoteAddress}:${req.socket.remotePort}`

    let clients = rooms.get(room)
    if (!clients) rooms.set(room, (clients = new Map()))
    // 同一个地址重连时踢掉旧连接
    clients.get(address)?.close()
    clients.set(address, ws)
    if (ip) perIp.set(ip, (perIp.get(ip) || 0) + 1)
    ws.__8bgAlive = true
    ws.on('pong', () => { ws.__8bgAlive = true })
    ws.on('error', (e) => console.warn('[ipx] socket error:', e.message))

    ws.on('message', (data) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
      const header = parseHeader(buf)
      if (!header) return
      // WebSocket 一帧就是一份 IPX 报文，头部长度必须精确覆盖整帧；截断或尾随字节都会让
      // 两端按不同边界解释同一包，弱网重试时也不能把无效数据继续扇出给整个房间。
      if (header.length < HEADER_SIZE || header.length !== buf.length) return

      // 注册：客户端问「我的地址是多少」
      if (header.dest.socket === 0x2 && header.dest.host === 0) {
        sendIpxFrame(ws, registrationReply(address, serverAddress))
        return
      }

      if (header.dest.host === 0xffffffff) {
        const packet = authenticatedPacket(buf, address)
        for (const [, peer] of clients) if (peer !== ws) sendIpxFrame(peer, packet)
      } else {
        const peer = clients.get(partsToAddress(header.dest.host, header.dest.port))
        if (peer) sendIpxFrame(peer, authenticatedPacket(buf, address))
      }
    })

    ws.on('close', () => {
      if (ip) {
        const left = (perIp.get(ip) || 1) - 1
        if (left > 0) perIp.set(ip, left)
        else perIp.delete(ip)
      }
      /*
        ⚠️ 只有「表里存的还是我」才能删。
        同一个地址重连时上面会先 close 掉旧连接再把新的写进去，而**旧 socket 的 close
        回调是异步到的** —— 它一到就把刚写进去的新连接删掉，还可能顺手把整个 room
        从 rooms 里摘掉。新客户端明明连着，却对谁都不可见（不是内存泄漏，是功能性失联），
        ipxStats() 也跟着少报。
      */
      if (clients.get(address) !== ws) return
      clients.delete(address)
      if (clients.size === 0) rooms.delete(room)
    })
  })

}

/** 给测试和监控用 */
export function ipxStats() {
  return [...rooms.entries()].map(([room, clients]) => ({ room, players: clients.size }))
}
