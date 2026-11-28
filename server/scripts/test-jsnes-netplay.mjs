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

const connect = (origin = 'https://8bitgo.com', options = {}) => new Promise((resolve, reject) => {
  const ws = new WebSocket(base, { origin, ...options })
  ws.once('open', () => resolve(ws))
  ws.once('error', reject)
})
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
send(host, { type: 'signal', to: joined.you, data: { sdp: { type: 'offer', sdp: 'ok' } } })
assert.deepEqual(await relayed, {
  type: 'signal',
  from: opened.you,
  data: { sdp: { type: 'offer', sdp: 'ok' } },
})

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
console.log('jsnes 信令自测通过：来源限制、加入、同房转发、跨房拦截、半开回收与房间清理')
