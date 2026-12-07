#!/usr/bin/env node
/** jsnes 信令服务：来源限制、真实加入、房内信令与清理。 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import express from 'express'
import { WebSocket } from 'ws'
import { attachJsnesNetplay, MAX_JSNES_BUFFERED_BYTES, sendJsnesMessage } from '../src/jsnes-netplay.js'

const backpressurePeer = {
  OPEN: WebSocket.OPEN,
  readyState: WebSocket.OPEN,
  bufferedAmount: 0,
  sent: [],
  closed: null,
  send(data) { this.sent.push(data) },
  close(code, reason) { this.closed = { code, reason } },
}
const signalFrame = { type: 'pong', id: 'backpressure-check' }
const signalBytes = Buffer.byteLength(JSON.stringify(signalFrame))
backpressurePeer.bufferedAmount = MAX_JSNES_BUFFERED_BYTES - signalBytes
assert.equal(sendJsnesMessage(backpressurePeer, signalFrame), true, '队列恰好达到上限时仍发送最后一条完整信令')
assert.equal(backpressurePeer.sent.length, 1)
backpressurePeer.bufferedAmount = MAX_JSNES_BUFFERED_BYTES
assert.equal(sendJsnesMessage(backpressurePeer, signalFrame), false, '慢接收端不得把待发送信令队列推过上限')
assert.equal(backpressurePeer.closed?.code, 1013, '队列积压只关闭慢接收端')
const closedPeer = { ...backpressurePeer, readyState: WebSocket.CLOSED, closed: null }
assert.equal(sendJsnesMessage(closedPeer, signalFrame), false, '关闭的连接不再序列化或发送消息')

const nginxConfig = await readFile(new URL('../../deploy/nginx/cs16-websocket-locations.conf', import.meta.url), 'utf8')
const jsnesUpgradeLocation = nginxConfig.split('location = /jsnes-netplay {')[1]?.split('\n}')[0] ?? ''
assert.ok(jsnesUpgradeLocation, '生产 nginx 必须显式接管 GBA/jsnes 信令 WebSocket 路径')
for (const directive of [
  'proxy_pass http://127.0.0.1:8788;',
  'proxy_http_version 1.1;',
  'proxy_set_header Upgrade $http_upgrade;',
  'proxy_set_header Connection $conn_upgrade;',
  'proxy_read_timeout 3600s;',
  'proxy_send_timeout 3600s;',
  'proxy_buffering off;',
]) {
  assert.ok(jsnesUpgradeLocation.includes(directive), `生产 nginx 信令路由缺少 ${directive}`)
}

const app = express()
const server = createServer(app)
const wss = attachJsnesNetplay(server, ['https://8bitgo.com'], { heartbeatMs: 80 })
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const base = `ws://127.0.0.1:${port}/jsnes-netplay`

const connectAt = (url, origin = 'https://8bitgo.com', options = {}) => new Promise((resolve, reject) => {
  const ws = new WebSocket(url, { origin, ...options })
  ws.once('open', () => resolve(ws))
  ws.once('error', reject)
})
const connect = (origin = 'https://8bitgo.com', options = {}) => connectAt(base, origin, options)
const next = (ws) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('message timeout')), 2000)
  ws.once('message', (raw) => {
    clearTimeout(timer)
    resolve(JSON.parse(raw.toString()))
  })
})
const send = (ws, value) => ws.send(JSON.stringify(value))

await assert.rejects(connect('https://evil.example'), /403/)

const host = await connect()
const heartbeat = next(host)
send(host, { type: 'ping', id: 'test-ping-1' })
assert.deepEqual(await heartbeat, { type: 'pong', id: 'test-ping-1' }, '信令服务应对客户端心跳及时回应')
send(host, { type: 'host' })
const opened = await next(host)
assert.equal(opened.type, 'room')
assert.match(opened.roomId, /^[a-f0-9]{16}$/)

const guest = await connect()
send(guest, { type: 'join', roomId: opened.roomId.slice(0, 8) })
assert.equal((await next(guest)).reason, 'room not found', '旧短码 / 猜码不能占用 P2P 座位')
const hostNotice = next(host)
const joinedNotice = next(guest)
send(guest, { type: 'join', roomId: opened.roomId.toUpperCase() })
const [peerJoined, joined] = await Promise.all([hostNotice, joinedNotice])
assert.equal(peerJoined.type, 'peer-joined')
assert.equal(joined.type, 'joined')
assert.equal(joined.roomId, opened.roomId)

const relayed = next(guest)
const validOffer = 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n'
send(host, { type: 'signal', to: joined.you, data: { sdp: { type: 'offer', sdp: validOffer } } })
assert.deepEqual(await relayed, {
  type: 'signal',
  from: opened.you,
  data: { sdp: { type: 'offer', sdp: validOffer } },
})

// 房主只能发 offer、访客只能答 answer；拒绝畸形 / 多余字段，不能把任意对象交给 RTCPeerConnection。
const invalidRole = next(host)
let invalidSignalRelayed = false
guest.once('message', () => { invalidSignalRelayed = true })
send(host, { type: 'signal', to: joined.you, data: { sdp: { type: 'answer', sdp: validOffer } } })
assert.equal((await invalidRole).reason, 'invalid WebRTC signal')
await new Promise((resolve) => setTimeout(resolve, 30))
assert.equal(invalidSignalRelayed, false, '房主不能将 answer 直接转给访客')

const candidateRelayed = next(guest)
send(host, {
  type: 'signal',
  to: joined.you,
  data: { candidate: { candidate: 'candidate:1 1 UDP 1 192.0.2.1 1234 typ host', sdpMid: '0', sdpMLineIndex: 0, usernameFragment: 'test' } },
})
assert.equal((await candidateRelayed).type, 'signal', '合法 ICE candidate 仍可转发')
const invalidCandidateNotice = next(host)
send(host, {
  type: 'signal',
  to: joined.you,
  data: { candidate: { candidate: 'candidate:2', unexpected: 'unbounded-field' } },
})
assert.equal((await invalidCandidateNotice).reason, 'invalid WebRTC signal')

// 切网恢复只允许访客请求房主发起一次 ICE restart；服务端仍按房间和座位限制信令。
const restartRequest = next(host)
send(guest, { type: 'signal', to: opened.you, data: { requestIceRestart: true } })
assert.deepEqual(await restartRequest, {
  type: 'signal',
  from: joined.you,
  data: { requestIceRestart: true },
})
const invalidRestartRequest = next(host)
send(host, { type: 'signal', to: joined.you, data: { requestIceRestart: true } })
assert.equal((await invalidRestartRequest).reason, 'invalid WebRTC signal', '房主不能用重启请求制造额外协商')

const outsider = await connect()
send(outsider, { type: 'host' })
await next(outsider)
let injected = false
guest.once('message', () => { injected = true })
send(outsider, { type: 'signal', to: joined.you, data: { candidate: { candidate: 'cross-room' } } })
await new Promise((resolve) => setTimeout(resolve, 80))
assert.equal(injected, false)

const roomListResponse = await fetch(`http://127.0.0.1:${port}/api/jsnes-netplay/rooms`)
assert.equal(roomListResponse.status, 404, '匿名接口不能枚举可直接加入的房间码')
const roomProbeResponse = await fetch(`http://127.0.0.1:${port}/api/jsnes-netplay/rooms/${opened.roomId}`)
assert.equal(roomProbeResponse.status, 404, '匿名接口不能探测邀请房间是否存在')

let peerLeftCount = 0
guest.on('message', (raw) => {
  if (JSON.parse(raw.toString()).type === 'peer-left') peerLeftCount++
})
host.close()
await new Promise((resolve) => host.once('close', resolve))
await new Promise((resolve) => setTimeout(resolve, 80))
assert.equal(peerLeftCount, 1, '房主退出只能通知访客一次')
guest.close()
outsider.close()
await Promise.all([
  new Promise((resolve) => guest.once('close', resolve)),
  new Promise((resolve) => outsider.once('close', resolve)),
])
await new Promise((resolve) => setTimeout(resolve, 30))
assert.equal((await fetch(`http://127.0.0.1:${port}/api/jsnes-netplay/rooms`)).status, 404)

// 标签页挂起时客户端 JS 心跳会停；服务端 ping 必须能回收不再回应控制帧的半开访客。
const heartbeatHost = await connect()
send(heartbeatHost, { type: 'host' })
const heartbeatRoom = await next(heartbeatHost)
const staleGuest = await connect('https://8bitgo.com', { autoPong: false })
send(staleGuest, { type: 'join', roomId: heartbeatRoom.roomId })
assert.equal((await next(staleGuest)).type, 'joined')
const leftAfterHeartbeat = next(heartbeatHost)
await new Promise((resolve) => staleGuest.once('close', resolve))
assert.equal((await leftAfterHeartbeat).type, 'peer-left', '半开访客被 ping 判死后通知房主释放座位')
assert.equal(wss.clients.size, 1, '半开访客被终止后会从全站连接配额中回收')
const replacement = await connect()
send(replacement, { type: 'join', roomId: heartbeatRoom.roomId })
assert.equal((await next(replacement)).type, 'joined', '回收半开访客后原房间座位可再次使用')
heartbeatHost.close()
replacement.close()
await Promise.all([
  new Promise((resolve) => heartbeatHost.once('close', resolve)),
  new Promise((resolve) => replacement.once('close', resolve)),
])

await new Promise((resolve) => server.close(resolve))

// 多个房间和单个大消息都受字节令牌桶约束；超额时丢帧，不把同一 IP / 全站其它玩家踢掉。
const limitedApp = express()
const limitedServer = createServer(limitedApp)
const limitedWss = attachJsnesNetplay(limitedServer, ['https://8bitgo.com'], {
  heartbeatMs: 80,
  messageLimits: {
    perSocketBytesPerSecond: 2_000,
    perSocketBytesBurst: 4_000,
    perSocketMessagesPerSecond: 100,
    perSocketMessagesBurst: 200,
    globalBytesPerSecond: 1_000,
    globalBytesBurst: 1_500,
    globalMessagesPerSecond: 1_000,
    globalMessagesBurst: 2_000,
  },
})
await new Promise((resolve) => limitedServer.listen(0, '127.0.0.1', resolve))
const limitedBase = `ws://127.0.0.1:${limitedServer.address().port}/jsnes-netplay`
const hostA = await connectAt(limitedBase)
send(hostA, { type: 'host' })
const roomA = await next(hostA)
const guestA = await connectAt(limitedBase)
send(guestA, { type: 'join', roomId: roomA.roomId })
await next(hostA)
const joinedA = await next(guestA)

const hostB = await connectAt(limitedBase)
send(hostB, { type: 'host' })
const roomB = await next(hostB)
const guestB = await connectAt(limitedBase)
send(guestB, { type: 'join', roomId: roomB.roomId })
await next(hostB)
const joinedB = await next(guestB)

const largeOffer = `v=0\r\n${'x'.repeat(1_000)}\r\n`
let limitedRelays = 0
guestA.on('message', (raw) => {
  if (JSON.parse(raw.toString()).type === 'signal') limitedRelays++
})
guestB.on('message', (raw) => {
  if (JSON.parse(raw.toString()).type === 'signal') limitedRelays++
})
send(hostA, { type: 'signal', to: joinedA.you, data: { sdp: { type: 'offer', sdp: largeOffer } } })
send(hostB, { type: 'signal', to: joinedB.you, data: { sdp: { type: 'offer', sdp: largeOffer } } })
await new Promise((resolve) => setTimeout(resolve, 80))
assert.equal(limitedRelays, 1, '跨房间共享的全站字节预算能挡住聚合信令洪泛')
assert.equal(hostA.readyState, WebSocket.OPEN)
assert.equal(hostB.readyState, WebSocket.OPEN, '全站过额只丢当前信令，不误踢发送方')
await new Promise((resolve) => setTimeout(resolve, 1_100))
send(hostB, { type: 'signal', to: joinedB.you, data: { sdp: { type: 'offer', sdp: largeOffer } } })
await new Promise((resolve) => setTimeout(resolve, 80))
assert.equal(limitedRelays, 2, '全站预算补充后恢复信令转发')

for (const ws of [hostA, guestA, hostB, guestB]) ws.close()
await Promise.all([hostA, guestA, hostB, guestB].map((ws) => new Promise((resolve) => ws.once('close', resolve))))
await new Promise((resolve) => limitedWss.close(resolve))
await new Promise((resolve) => limitedServer.close(resolve))

// 单连接字节桶独立于全站桶；短时突发受限后随时间补充，不能永久卡死联机。
const perSocketApp = express()
const perSocketServer = createServer(perSocketApp)
const perSocketWss = attachJsnesNetplay(perSocketServer, ['https://8bitgo.com'], {
  heartbeatMs: 80,
  messageLimits: {
    perSocketBytesPerSecond: 1_000,
    perSocketBytesBurst: 1_500,
    perSocketMessagesPerSecond: 100,
    perSocketMessagesBurst: 200,
    globalBytesPerSecond: 10_000,
    globalBytesBurst: 20_000,
    globalMessagesPerSecond: 2_000,
    globalMessagesBurst: 4_000,
  },
})
await new Promise((resolve) => perSocketServer.listen(0, '127.0.0.1', resolve))
const perSocketBase = `ws://127.0.0.1:${perSocketServer.address().port}/jsnes-netplay`
const perSocketHost = await connectAt(perSocketBase)
send(perSocketHost, { type: 'host' })
const perSocketRoom = await next(perSocketHost)
const perSocketGuest = await connectAt(perSocketBase)
send(perSocketGuest, { type: 'join', roomId: perSocketRoom.roomId })
await next(perSocketHost)
const perSocketJoined = await next(perSocketGuest)
let perSocketRelays = 0
perSocketGuest.on('message', (raw) => {
  if (JSON.parse(raw.toString()).type === 'signal') perSocketRelays++
})
const mediumOffer = `v=0\r\n${'x'.repeat(1_000)}\r\n`
const relayMediumOffer = () => send(perSocketHost, {
  type: 'signal',
  to: perSocketJoined.you,
  data: { sdp: { type: 'offer', sdp: mediumOffer } },
})
relayMediumOffer()
relayMediumOffer()
await new Promise((resolve) => setTimeout(resolve, 80))
assert.equal(perSocketRelays, 1, '单连接字节突发预算挡住连续大信令')
assert.equal(perSocketHost.readyState, WebSocket.OPEN, '单连接短时超额只丢帧，不误断线')
await new Promise((resolve) => setTimeout(resolve, 1_100))
relayMediumOffer()
await new Promise((resolve) => setTimeout(resolve, 80))
assert.equal(perSocketRelays, 2, '单连接令牌桶恢复后可继续建联')
perSocketHost.close()
perSocketGuest.close()
await Promise.all([perSocketHost, perSocketGuest].map((ws) => new Promise((resolve) => ws.once('close', resolve))))
await new Promise((resolve) => perSocketWss.close(resolve))
await new Promise((resolve) => perSocketServer.close(resolve))

// 房主离开后恶意或挂起的访客可能忽略 peer-left；必须重新进入空闲握手时限，释放连接名额。
const orphanApp = express()
const orphanServer = createServer(orphanApp)
const orphanWss = attachJsnesNetplay(orphanServer, ['https://8bitgo.com'], {
  heartbeatMs: 1_000,
  joinTimeoutMs: 120,
})
await new Promise((resolve) => orphanServer.listen(0, '127.0.0.1', resolve))
const orphanBase = `ws://127.0.0.1:${orphanServer.address().port}/jsnes-netplay`
const departingHost = await connectAt(orphanBase)
send(departingHost, { type: 'host' })
const orphanRoom = await next(departingHost)
const idleGuest = await connectAt(orphanBase)
send(idleGuest, { type: 'join', roomId: orphanRoom.roomId })
assert.equal((await next(idleGuest)).type, 'joined')
const hostDeparture = next(idleGuest)
departingHost.close()
await new Promise((resolve) => departingHost.once('close', resolve))
assert.equal((await hostDeparture).type, 'peer-left')
assert.equal(idleGuest.readyState, WebSocket.OPEN, '服务端通知离房后仍留一段短暂客户端清理时间')
const orphanClose = await new Promise((resolve) => idleGuest.once('close', (code, reason) => resolve({ code, reason: reason.toString() })))
assert.equal(orphanClose.code, 1008, '房主离开后未退出的访客最终按空闲握手超时回收')
for (let attempt = 0; attempt < 50 && orphanWss.clients.size > 0; attempt++) {
  await new Promise((resolve) => setTimeout(resolve, 2))
}
assert.equal(orphanWss.clients.size, 0, '孤儿访客被回收后释放全站连接配额')
await new Promise((resolve) => orphanWss.close(resolve))
await new Promise((resolve) => orphanServer.close(resolve))

console.log('jsnes 信令自测通过：来源限制、协议校验、同房转发、聚合速率、跨房拦截、半开回收与清理')
