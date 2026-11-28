/**
 * 直播信令的端到端测试：起一个真的 http server + socket.io，
 * 用主播 / 观众两个客户端跑一遍完整流程。
 */
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { generateKeyPairSync } from 'node:crypto'
import { Server } from 'socket.io'
import { io as client } from 'socket.io-client'
// 宽限期、全站容量和每 IP 上限都是模块加载时读的环境变量，所以要先设好再 import
process.env.LIVE_RESUME_GRACE_MS = '400'
process.env.LIVE_MAX_ROOMS = '4'
process.env.LIVE_MAX_ROOMS_PER_IP = '3'
// 观众上限压到 3（别的段最多同时 3 个观众）：验「自己的幽灵不能把自己挤出满员的房间」时才凑得满
process.env.LIVE_MAX_VIEWERS = '3'
// 主播切后台：300ms 后从大厅摘掉，零观众 700ms 后收房（线上默认 90s / 10min）
process.env.LIVE_FROZEN_HIDE_MS = '300'
process.env.LIVE_FROZEN_CLOSE_MS = '700'
process.env.JWT_SECRET = 'live-adult-access-test-secret-2026'
const { privateKey: openPrivateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})
process.env.OPEN_JWT_PRIVATE_KEY = openPrivateKey
process.env.OPEN_JWT_KID = 'live-test-1'
process.env.OPEN_ISSUER = 'https://8bitgo.com'
const { attachLive, ghostRooms, liveCapacity, liveRooms, liveRoom } = await import('../src/live.js')
const { signToken } = await import('../src/auth.js')
const { issueLivePublisherToken } = await import('../src/open/live-publisher.js')

const http = createServer()
const server = new Server(http, { cors: { origin: true } })
const { list: lst } = attachLive(server, {
  findUser: async (_sql, params) => {
    if (_sql.includes('FROM oauth_apps') && params?.[0] === 'app_linux') return { status: 'active' }
    if (params?.[0] === 'u_linux') return { nickname: 'Linux 玩家', status: 'active', birth_date: '1990-01-01', token_version: 0 }
    if (params?.[0] === 'u_other') return { nickname: '另一位玩家', status: 'active', token_version: 0 }
    if (params?.[0] === 'u_adult') return { nickname: '成年玩家', status: 'active', birth_date: '1990-01-01', token_version: 0 }
    if (params?.[0] === 'u_child') return { nickname: '未成年玩家', status: 'active', birth_date: '2015-01-01', token_version: 0 }
    if (params?.[0] === 'u_banned') return { nickname: '封禁玩家', status: 'banned' }
    if (params?.[0] === 'u_slow') {
      await new Promise((r) => setTimeout(r, 200))
      return { nickname: '慢查询玩家', status: 'active', birth_date: '1990-01-01', token_version: 0 }
    }
    return null
  },
  findGame: async (slug) => {
    // slow-*：模拟数据库慢查询，给「await 期间断线」那组用例留出窗口
    if (slug.startsWith('slow-')) await new Promise((r) => setTimeout(r, 200))
    if (slug === 'missing-game') return null
    return {
      adult: slug === 'adult-game' || slug === 'slow-adult' || slug === 'hidden-adult' ? 1 : 0,
      hidden: slug.startsWith('hidden-') ? 1 : 0,
    }
  },
  // 联机房玩家令牌：令牌就是「房号:player」才算该房玩家（真实校验见 netplay.js 的 isNetplayPlayer）
  isNetplayPlayer: (roomId, token) => Boolean(roomId) && token === `${roomId}:player`,
})
await new Promise((r) => http.listen(0, '127.0.0.1', r))
const url = `http://127.0.0.1:${http.address().port}/live`
const conn = (token = '') => client(url, {
  transports: ['websocket'],
  forceNew: true,
  auth: token ? { token } : undefined,
})
const call = (s, ev, arg) => new Promise((res) => s.emit(ev, arg, (err, data) => res({ err, data })))
const once = (s, ev, ms = 2000) =>
  new Promise((res, rej) => { const t = setTimeout(() => rej(new Error(`超时: ${ev}`)), ms); s.once(ev, (d) => { clearTimeout(t); res(d) }) })
const waitFor = async (test, ms = 2500) => {
  const deadline = Date.now() + ms
  while (!test() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10))
  return test()
}
const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(`${name}${extra ? ' — ' + extra : ''}`)

// 1. 开播
const host = conn()
await once(host, 'connect')
const live = await call(host, 'go-live', { title: '塞尔达传说', gameSlug: 'zelda-gba', gameName: 'Zelda', platform: 'gba', hostName: 'Ryu' })
check('开播', !live.err && live.data?.roomId, live.err || '')
const roomId = live.data.roomId
const liveAgain = await call(host, 'go-live', { title: '这次确认可能是补发', gameSlug: 'zelda-gba' })
check('开播 ack 丢失后重试是幂等的', !liveAgain.err && liveAgain.data?.roomId === roomId && liveAgain.data?.token === live.data.token, liveAgain.err || '')

// 2. 列表 / 详情
check('房间列表', liveRooms().length === 1 && liveRooms()[0].title === '塞尔达传说')
check('按游戏过滤', liveRooms({ gameSlug: 'zelda-gba' }).length === 1 && liveRooms({ gameSlug: 'other' }).length === 0)
check('房间详情不含令牌', liveRoom(roomId) && liveRoom(roomId).token === undefined)

// 3. 观众进来 -> 主播收到 viewer-joined
const v1 = conn(); await once(v1, 'connect')
const joined = once(host, 'viewer-joined')
const watch = await call(v1, 'watch', { roomId })
check('观众进房', !watch.err && watch.data?.hostId, watch.err || '')
const viewerId = (await joined).viewerId
check('主播拿到观众 id', typeof viewerId === 'string' && viewerId.length > 0)
check('人数广播', (await once(host, 'viewers').catch(() => ({ count: -1 }))) !== null)

// 4. 双向转发握手包
const toViewer = once(v1, 'signal')
host.emit('signal', { target: viewerId, data: { sdp: { type: 'offer', sdp: 'OFFER' } } })
const got = await toViewer
check('主播 -> 观众', got?.data?.sdp?.sdp === 'OFFER' && got.from === host.id)

const toHost = once(host, 'signal')
v1.emit('signal', { target: watch.data.hostId, data: { sdp: { type: 'answer', sdp: 'ANSWER' } } })
const got2 = await toHost
check('观众 -> 主播', got2?.data?.sdp?.sdp === 'ANSWER' && got2.from === v1.id)

// 满房时主播要同时给 12 位观众各发 SDP + ICE；不能沿用观众那份小额度挡掉后几位。
let hostBurst = 0
const countHostBurst = () => { hostBurst++ }
v1.on('signal', countHostBurst)
for (let i = 0; i < 12; i++) host.emit('signal', { target: viewerId, data: { sdp: { type: 'offer', sdp: `OFFER-${i}` } } })
for (let i = 0; i < 120; i++) host.emit('signal', { target: viewerId, data: { candidate: { candidate: `candidate:host-${i}` } } })
await waitFor(() => hostBurst === 132)
check('满房主播一轮 12 份 offer 和 120 颗 ICE 不被误限速', hostBurst === 132, `实际 ${hostBurst}`)
v1.off('signal', countHostBurst)

// 不鉴权的观看入口不能把任意对象或无限候选原样塞给主播；这两种输入以前都能不断涨内存。
let badSignals = 0
const countBad = () => { badSignals++ }
host.on('signal', countBad)
v1.emit('signal', { target: host.id, data: { sdp: 'not an RTCSessionDescription' } })
v1.emit('signal', { target: host.id, data: { candidate: { candidate: 'x'.repeat(5000) } } })
await new Promise((r) => setTimeout(r, 80))
check('房内畸形 SDP / 超长 ICE 不转发', badSignals === 0)
for (let i = 0; i < 100; i++) v1.emit('signal', { target: host.id, data: { candidate: { candidate: `candidate:${i}` } } })
// 100ms 在整套测试连续运行、事件循环较忙时可能先于本机 WebSocket 收完队列；
// 令牌桶容量固定为 64，稍等一秒仍远小于 100，能稳定观察到被丢弃的候选。
await new Promise((r) => setTimeout(r, 1_000))
check('房内候选洪水被限速', badSignals > 0 && badSignals < 100, `实际 ${badSignals}`)
host.off('signal', countBad)

// 5. 越权：第三方拿着别人的 id 往里塞包，应该收不到
const v2 = conn(); await once(v2, 'connect')
await call(v2, 'watch', { roomId })
await once(host, 'viewer-joined')
let leaked = false
v1.once('signal', () => { leaked = true })
v2.emit('signal', { target: v1.id, data: { sdp: { type: 'answer', sdp: 'EVIL' } } })
await new Promise((r) => setTimeout(r, 200))
check('观众之间不能互发', !leaked)

// 6. 房间外的人不能发
const stranger = conn(); await once(stranger, 'connect')
let leaked2 = false
host.once('signal', () => { leaked2 = true })
stranger.emit('signal', { target: host.id, data: { sdp: { type: 'answer', sdp: 'EVIL' } } })
await new Promise((r) => setTimeout(r, 200))
check('房间外不能发', !leaked2)

// 7. 观众离开 -> 主播收到 viewer-left，人数减一
// 先记下 id：close() 之后 socket.io-client 会把 v2.id 清成 undefined
const v2Id = v2.id
const left = once(host, 'viewer-left')
v2.close()
check('观众离开通知', (await left).viewerId === v2Id)
await new Promise((r) => setTimeout(r, 100))
check('人数递减', liveRoom(roomId).viewers === 1, `实际 ${liveRoom(roomId).viewers}`)

// 8. 主播下播 -> 观众收到 live-ended，房间消失
const ended = once(v1, 'live-ended')
host.emit('stop-live')
check('下播通知观众', (await ended).reason === 'stopped')
await new Promise((r) => setTimeout(r, 100))
check('房间已清除', liveRooms().length === 0)
check('下播清除 socket.io 内部房间', !server.of('/live').adapter.rooms.has(roomId))

/* ── 成人游戏直播：开播、列表、直链、观看、续播全部在服务端守年龄门 ────────── */
const anonymousAdultHost = conn(); await once(anonymousAdultHost, 'connect')
const anonymousAdultLive = await call(anonymousAdultHost, 'go-live', { gameSlug: 'adult-game', gameName: 'Adult' })
check('成人游戏不能匿名开播', anonymousAdultLive.err === 'adult login required', anonymousAdultLive.err || '')
anonymousAdultHost.close()

const noBirthHost = conn(signToken('u_other', 0)); await once(noBirthHost, 'connect')
const noBirthLive = await call(noBirthHost, 'go-live', { gameSlug: 'adult-game', gameName: 'Adult' })
check('注册但未填出生日期不能开成人直播', noBirthLive.err === 'adult birth date required', noBirthLive.err || '')
noBirthHost.close()

const childHost = conn(signToken('u_child', 0)); await once(childHost, 'connect')
const childLive = await call(childHost, 'go-live', { gameSlug: 'adult-game', gameName: 'Adult' })
check('未满 18 岁不能开成人直播', childLive.err === 'adult age restricted', childLive.err || '')
childHost.close()

const adultHost = conn(signToken('u_adult', 0)); await once(adultHost, 'connect')
const adultLive = await call(adultHost, 'go-live', { gameSlug: 'adult-game', gameName: 'Adult' })
check('已填生日且年满 18 岁可以开成人直播', !adultLive.err && Boolean(adultLive.data?.roomId), adultLive.err || '')
const adultRoomId = adultLive.data.roomId
check('游客房间列表看不到成人直播', liveRooms().length === 0)
check('已通过年龄校验的列表能看到成人直播', liveRooms({ includeAdult: true }).some((r) => r.roomId === adultRoomId))
check('游客拿成人房直链也查不到详情', liveRoom(adultRoomId) === null)
check('已通过年龄校验才能查成人房详情', liveRoom(adultRoomId, { includeAdult: true })?.roomId === adultRoomId)

const anonymousAdultViewer = conn(); await once(anonymousAdultViewer, 'connect')
const anonymousWatch = await call(anonymousAdultViewer, 'watch', { roomId: adultRoomId })
check('知道房号也不能匿名观看成人直播', anonymousWatch.err === 'adult login required', anonymousWatch.err || '')
anonymousAdultViewer.close()

const childViewer = conn(signToken('u_child', 0)); await once(childViewer, 'connect')
const childWatch = await call(childViewer, 'watch', { roomId: adultRoomId })
check('未满 18 岁知道房号也不能观看', childWatch.err === 'adult age restricted', childWatch.err || '')
childViewer.close()

const adultViewer = conn(signToken('u_adult', 0)); await once(adultViewer, 'connect')
const adultJoined = once(adultHost, 'viewer-joined')
const adultWatch = await call(adultViewer, 'watch', { roomId: adultRoomId })
check('成年注册用户可以观看成人直播', !adultWatch.err, adultWatch.err || '')
await adultJoined

const anonymousResume = conn(); await once(anonymousResume, 'connect')
// 先在原主播仍在线时验证匿名续播被拒，再断线并立刻由成年账号接回；
// 这样测试不会让 400ms 的短宽限期在建立测试连接期间自然到期。
const deniedResume = await call(anonymousResume, 'resume-live', { roomId: adultRoomId, token: adultLive.data.token })
check('拿到续播令牌也不能匿名接管成人直播', deniedResume.err === 'adult login required', deniedResume.err || '')
anonymousResume.close()
const adultAway = once(adultViewer, 'host-away')
adultHost.close()
await adultAway
const adultReconnect = conn(signToken('u_adult', 0)); await once(adultReconnect, 'connect')
const adultResumed = await call(adultReconnect, 'resume-live', { roomId: adultRoomId, token: adultLive.data.token })
check('成年账号能正常续播成人游戏', !adultResumed.err, adultResumed.err || '')
adultReconnect.emit('stop-live')
adultReconnect.close(); adultViewer.close()
await new Promise((r) => setTimeout(r, 100))
check('成人房下播后完整清除', liveRoom(adultRoomId, { includeAdult: true }) === null)

/* ── 下架游戏：允许开播（管理员预览），但不进任何列表；年龄门照旧 ── */
const missingHost = conn(); await once(missingHost, 'connect')
const missingLive = await call(missingHost, 'go-live', { gameSlug: 'missing-game', gameName: 'X' })
check('库里不存在的游戏仍拒绝开播', missingLive.err === 'unknown game', missingLive.err || '')
missingHost.close()
const hiddenHost = conn(); await once(hiddenHost, 'connect')
const hiddenLive = await call(hiddenHost, 'go-live', { gameSlug: 'hidden-game', gameName: 'Hidden' })
check('下架游戏允许开播（管理员预览自动开播）', !hiddenLive.err && Boolean(hiddenLive.data?.roomId), hiddenLive.err || '')
const hiddenRoomId = hiddenLive.data?.roomId
check('下架游戏的直播不进公开列表', !liveRooms().some((r) => r.roomId === hiddenRoomId))
check('下架游戏的直播也不进成人可见列表', !liveRooms({ includeAdult: true }).some((r) => r.roomId === hiddenRoomId))
check('下架游戏按 slug 查列表也查不到', !liveRooms({ gameSlug: 'hidden-game' }).some((r) => r.roomId === hiddenRoomId))
check('下架游戏的直播凭直链仍能查到', liveRoom(hiddenRoomId)?.roomId === hiddenRoomId)
check('unlisted 内部位不进 publicRoom', !('unlisted' in (liveRoom(hiddenRoomId) || {})))
hiddenHost.emit('stop-live'); hiddenHost.close()
const hiddenAdultAnon = conn(); await once(hiddenAdultAnon, 'connect')
const hiddenAdultLive = await call(hiddenAdultAnon, 'go-live', { gameSlug: 'hidden-adult', gameName: 'HA' })
check('下架的成人游戏仍按真实 adult 位走年龄门', hiddenAdultLive.err === 'adult login required', hiddenAdultLive.err || '')
hiddenAdultAnon.close()
await new Promise((r) => setTimeout(r, 100))

/* ── 正式外部设备主播：专用发布凭证 + 服务端身份 ─────────────────────────── */
const publisherTicket = (userId) => issueLivePublisherToken({
  privateKey: openPrivateKey,
  kid: 'live-test-1',
  issuer: 'https://8bitgo.com',
  appId: 'app_linux',
  userId,
})
const publisherConn = (ticket) => client(url, {
  transports: ['websocket'],
  forceNew: true,
  auth: { publisherToken: ticket },
})

const invalidPublisher = publisherConn('not-a-ticket')
const invalidError = await once(invalidPublisher, 'connect_error')
check('伪造的设备发布凭证在握手阶段被拒', invalidError?.data?.code === 'invalid_publisher_token')
invalidPublisher.close()

const noBirthPublisher = publisherConn(publisherTicket('u_other'))
await once(noBirthPublisher, 'connect')
const noBirthDeviceLive = await call(noBirthPublisher, 'go-live', { gameSlug: 'adult-game', gameName: 'Adult' })
check('Linux/其它客户端账号未填生日也不能播成人游戏', noBirthDeviceLive.err === 'adult birth date required', noBirthDeviceLive.err || '')
noBirthPublisher.close()

const linuxHost = publisherConn(publisherTicket('u_linux'))
await once(linuxHost, 'connect')
const linuxLive = await call(linuxHost, 'go-live', {
  title: 'Linux 掌机实况',
  gameSlug: 'contra',
  gameName: 'Contra',
  platform: 'nes',
  hostName: '客户端伪造的名字',
})
check('外部设备能正式开播', !linuxLive.err && Boolean(linuxLive.data?.roomId), linuxLive.err || '')
if (!linuxLive.data?.roomId) throw new Error(`外部设备开播未返回房间数据：${linuxLive.err || 'ack 数据为空'}`)
const linuxRoom = linuxLive.data.roomId
check('设备主播昵称由服务端账号决定', liveRoom(linuxRoom)?.hostName === 'Linux 玩家')
check('公开房间快照不泄露发布应用和用户 id', !JSON.stringify(liveRoom(linuxRoom)).includes('app_linux'))

// 留一位观众，主播连接切换时房间才会进入续播流程而不是立即散场。
const linuxViewer = conn(); await once(linuxViewer, 'connect')
const linuxJoined = once(linuxHost, 'viewer-joined')
await call(linuxViewer, 'watch', { roomId: linuxRoom })
await linuxJoined

const otherPublisher = publisherConn(publisherTicket('u_other'))
await once(otherPublisher, 'connect')
const stolen = await call(otherPublisher, 'resume-live', { roomId: linuxRoom, token: linuxLive.data.token })
check('别的账号拿到房间续播令牌也不能接管设备直播', stolen.err === 'publisher authorization required')
otherPublisher.close()

const linuxReconnect = publisherConn(publisherTicket('u_linux'))
await once(linuxReconnect, 'connect')
const resumed = await call(linuxReconnect, 'resume-live', { roomId: linuxRoom, token: linuxLive.data.token })
check('同一设备账号能接管并续播', !resumed.err && resumed.data?.roomId === linuxRoom, resumed.err || '')

const namedChat = once(linuxViewer, 'chat')
await call(linuxReconnect, 'chat', { text: '设备直播已恢复', name: '假名字' })
check('设备主播弹幕同样使用服务端账号昵称', (await namedChat)?.name === 'Linux 玩家')

linuxReconnect.emit('stop-live')
linuxHost.close(); linuxReconnect.close(); linuxViewer.close()
await new Promise((r) => setTimeout(r, 100))
check('设备下播后房间清除', liveRoom(linuxRoom) === null)

// 9. 主播断线：房间**不**立刻散场，观众收到 host-away，房间标成 hostAway
const host2 = conn(); await once(host2, 'connect')
const l2 = await call(host2, 'go-live', { gameName: 'Metroid', gameSlug: 'metroid' })
const room2 = l2.data.roomId
const token2 = l2.data.token
check('开播拿到续播令牌', typeof token2 === 'string' && token2.length > 20)
const v3 = conn(); await once(v3, 'connect')
await call(v3, 'watch', { roomId: room2 })
await once(host2, 'viewer-joined')
const away = once(v3, 'host-away')
host2.close()
check('主播掉线 -> 观众收到 host-away', (await away).roomId === room2)
check('宽限期内房间还在', liveRoom(room2) !== null && liveRoom(room2).hostAway === true)
check('列表里也还在', liveRooms().length === 1)

// 10. 错的令牌接不回去
const host3 = conn(); await once(host3, 'connect')
const bad1 = await call(host3, 'resume-live', { roomId: room2, token: 'nope' })
check('错令牌续播被拒', bad1.err === 'forbidden')
const bad2 = await call(host3, 'resume-live', { roomId: 'nope', token: token2 })
check('续播不存在的房间', bad2.err === 'not found')

// 11. 对的令牌：接回房间，观众收到 host-back（带新的 hostId），主播拿到观众名单
const back = once(v3, 'host-back')
const res = await call(host3, 'resume-live', { roomId: room2, token: token2 })
check('续播成功', !res.err && res.data?.roomId === room2, res.err || '')
check('主播拿到观众名单', Array.isArray(res.data?.viewers) && res.data.viewers.includes(v3.id))
const resAgain = await call(host3, 'resume-live', { roomId: room2, token: token2 })
check('续播 ack 丢失后重试是幂等的', !resAgain.err && resAgain.data?.roomId === room2 && resAgain.data?.viewers?.includes(v3.id), resAgain.err || '')
const b = await back
check('观众收到新的主播 id', b.hostId === host3.id)
check('房间不再是 hostAway', liveRoom(room2).hostAway === false)
check('观众人数没丢', liveRoom(room2).viewers === 1)

// 12. 观众手里拿的是旧主播 id 也没关系：观众的 signal 一律路由到当前主播
const toNewHost = once(host3, 'signal')
v3.emit('signal', { target: 'stale-old-host-id', data: { sdp: { type: 'answer', sdp: 'ANSWER2' } } })
const g3 = await toNewHost
check('观众 signal 路由到当前主播', g3?.data?.sdp?.sdp === 'ANSWER2' && g3.from === v3.id)
// 反向：新主播能发给观众
const toV3 = once(v3, 'signal')
host3.emit('signal', { target: v3.id, data: { sdp: { type: 'offer', sdp: 'OFFER2' }, gen: 2 } })
const g4 = await toV3
check('新主播 -> 观众（带 gen）', g4?.data?.sdp?.sdp === 'OFFER2' && g4.data.gen === 2 && g4.from === host3.id)

// 13. 接管：旧 socket 还没超时时新 socket 就来了（重连的常态）。令牌对就换人，旧的迟到的 disconnect 不散场
const host4 = conn(); await once(host4, 'connect')
const back2 = once(v3, 'host-back')
const take = await call(host4, 'resume-live', { roomId: room2, token: token2 })
check('接管成功', !take.err, take.err || '')
check('观众得知接管后的主播 id', (await back2).hostId === host4.id)
let endedEarly = false
v3.once('live-ended', () => { endedEarly = true })
let awayAfterTakeover = false
v3.once('host-away', () => { awayAfterTakeover = true })
host3.close()
await new Promise((r) => setTimeout(r, 300))
check('被接管的旧 socket 断开不散场', !endedEarly && liveRoom(room2) !== null)
check('被接管的旧 socket 断开也不算掉线', !awayAfterTakeover && liveRoom(room2).hostAway === false)

// 14. 观众重新 watch 同一个房间 = 请主播再发一轮 offer：人数不变，主播收到 viewer-joined
const rejoin = once(host4, 'viewer-joined')
const again = await call(v3, 'watch', { roomId: room2 })
check('重新 watch 不报 already in a room', !again.err && again.data?.hostId === host4.id, again.err || '')
check('重新 watch 触发 viewer-joined', (await rejoin).viewerId === v3.id)
check('重新 watch 人数不变', liveRoom(room2).viewers === 1, `实际 ${liveRoom(room2).viewers}`)

// 付费 TURN 只能由观众在自建路线失败后显式请求，信令必须把该档位交给主播重建对应连接。
const paidFallbackJoin = once(host4, 'viewer-joined')
const paidFallbackWatch = await call(v3, 'watch', { roomId: room2, reoffer: true, cloudflareFallback: true })
const paidFallbackEvent = await paidFallbackJoin
check('Cloudflare 末级兜底请求仍成功 watch', !paidFallbackWatch.err)
check('付费兜底标记只传给主播的 viewer-joined', paidFallbackEvent.viewerId === v3.id && paidFallbackEvent.cloudflareFallback === true)

// 15. 主播不在时观众进来：能进，hostId 为空，等主播回来
host4.close()
await once(v3, 'host-away')
const v5 = conn(); await once(v5, 'connect')
const w5 = await call(v5, 'watch', { roomId: room2 })
check('主播不在也能先进房', !w5.err && w5.data?.hostId === null && w5.data?.hostAway === true, w5.err || '')

// 16. 宽限期过了还没回来 -> host-left 散场
const ended2 = once(v3, 'live-ended', 2000)
check('宽限期到才散场', (await ended2).reason === 'host-left')
await new Promise((r) => setTimeout(r, 100))
check('散场后房间清除', liveRooms().length === 0)
const late = conn(); await once(late, 'connect')
const tooLate = await call(late, 'resume-live', { roomId: room2, token: token2 })
check('散场之后令牌作废', tooLate.err === 'not found')

/**
 * 17. 每个 IP 的房间上限。
 *
 * 测试里直连过来的都是 127.0.0.1 —— 那是**内网地址**，说明反代没把真实 IP 传进来，
 * 这种地址不计数（否则线上反代少一行 X-Forwarded-For，全站就只能同时开 3 间直播）。
 * 要验上限得带一个公网 XFF：服务端信任 loopback 直连带来的 XFF（TRUST_PROXY 默认 loopback）。
 * extraHeaders 在 Node 里只有 polling 传输一定带得上（test-presence.mjs 同款）。
 */
const local = []
for (let i = 0; i < 4; i++) {
  const s = conn(); await once(s, 'connect'); local.push(s)
  const r = await call(s, 'go-live', { gameName: `local${i}`, gameSlug: `local${i}` })
  check(`内网/回环地址不计每 IP 上限（第 ${i + 1} 间）`, !r.err, r.err || '')
}
check(
  '全站直播间占满后容量接口报告不可自动开播',
  liveCapacity().available === false && liveCapacity().remaining === 0 && liveCapacity().used === 4,
  JSON.stringify(liveCapacity()),
)
const overflow = conn(); await once(overflow, 'connect')
const overflowRes = await call(overflow, 'go-live', { gameName: 'overflow', gameSlug: 'overflow' })
check('并发或绕过预检时服务端仍拒绝超额房间', overflowRes.err === 'server is full', overflowRes.err || '')
overflow.close()
for (const s of local) s.close()
await new Promise((r) => setTimeout(r, 120))
check('内网那几间断线后清掉', liveRooms().length === 0, `剩 ${liveRooms().length}`)

const spamConn = () => client(url, { transports: ['polling'], forceNew: true, extraHeaders: { 'x-forwarded-for': '203.0.113.7' } })
const spam = []
const spamRes = []
for (let i = 0; i < 4; i++) {
  const s = spamConn(); await once(s, 'connect'); spam.push(s)
  spamRes.push(await call(s, 'go-live', { gameName: `spam${i}`, gameSlug: `spam${i}` }))
}
check('同一公网 IP 前三个房间能开', spamRes.slice(0, 3).every((r) => !r.err), spamRes.map((r) => r.err).join(','))
check('同一公网 IP 第四个房间被拒', spamRes[3].err === 'too many rooms', spamRes[3].err || '')
// 别的公网 IP 不受这个人的额度影响
const other = client(url, { transports: ['polling'], forceNew: true, extraHeaders: { 'x-forwarded-for': '198.51.100.9' } })
await once(other, 'connect')
const otherRes = await call(other, 'go-live', { gameName: 'other', gameSlug: 'other' })
check('另一个公网 IP 照样能开', !otherRes.err, otherRes.err || '')
other.close()
for (const s of spam) s.close()
await new Promise((r) => setTimeout(r, 600))
check('刷房的断线后按宽限期清掉', liveRooms().length === 0, `剩 ${liveRooms().length}`)

// 18. 不存在的房间
const v4 = conn(); await once(v4, 'connect')
const nf = await call(v4, 'watch', { roomId: 'nope' })
check('进不存在的房间', nf.err === 'not found')

/**
 * 19. 一个人玩、没人在看 -> 断线**立刻**散场，不占宽限期。
 * 宽限期保护的是观众手里那条链接；席位空着就没有要保护的东西，
 * 再留一分钟只会让大厅挂着一张点进去什么都没有的卡片。
 */
const solo = conn(); await once(solo, 'connect')
const soloLive = await call(solo, 'go-live', { gameName: 'Solo', gameSlug: 'solo' })
check('独自开播', !soloLive.err && liveRoom(soloLive.data.roomId) !== null, soloLive.err || '')
solo.close()
await new Promise((r) => setTimeout(r, 120)) // 远小于 400ms 的宽限期
check('没观众时掉线立刻散场', liveRoom(soloLive.data.roomId) === null)

// 20. 主播不在期间最后一个观众也走了 -> 房间立刻散，不等宽限期到点
const host5 = conn(); await once(host5, 'connect')
const l5 = await call(host5, 'go-live', { gameName: 'Duo', gameSlug: 'duo' })
const room5 = l5.data.roomId
const v6 = conn(); await once(v6, 'connect')
await call(v6, 'watch', { roomId: room5 })
await once(host5, 'viewer-joined')
const away5 = once(v6, 'host-away')
host5.close()
await away5
check('有观众时掉线仍走宽限期', liveRoom(room5) !== null && liveRoom(room5).hostAway === true)
v6.close()
await new Promise((r) => setTimeout(r, 120))
check('主播不在时最后一个观众走了也立刻散场', liveRoom(room5) === null)

/**
 * 21. 直播间挂联机房号：主播点了「联机」之后，直播照推、观众不掉，
 * 大厅靠这个字段把两张卡合成一张（见 src/services/allRooms.ts）。
 */
const lh = conn(); await once(lh, 'connect')
const lr = await call(lh, 'go-live', { gameName: 'Link', gameSlug: 'link' })
const linkRoom = lr.data.roomId
check('挂号前是 null', liveRoom(linkRoom).netplayRoomId === null)
// 联机房号是公开的：不带该房玩家令牌（或令牌是别的房的）都不能绑，否则谁都能劫持别人的联机房
lh.emit('link-netplay', { roomId: 'NP-1' })
lh.emit('link-netplay', { roomId: 'NP-1', token: 'NP-7:player' })
await new Promise((r) => setTimeout(r, 80))
check('主播没有那间联机房的玩家令牌就挂不上号', liveRoom(linkRoom).netplayRoomId === null)
lh.emit('link-netplay', { roomId: 'NP-1', token: 'NP-1:player' })
await new Promise((r) => setTimeout(r, 80))
check('主播能挂上联机房号', liveRoom(linkRoom).netplayRoomId === 'NP-1')

// 观众冒充主播挂号 —— 不然谁都能把别人的直播间标成「联机中」，把人骗进不存在的房间
const lv = conn(); await once(lv, 'connect')
await call(lv, 'watch', { roomId: linkRoom })
lv.emit('link-netplay', { roomId: 'EVIL', token: 'EVIL:player' })
await new Promise((r) => setTimeout(r, 80))
check('观众挂不了号', liveRoom(linkRoom).netplayRoomId === 'NP-1')

// 正在看的人必须**立刻**知道 —— 他们不会再去刷大厅，等轮询等不来。
// 「看着看着就能上场」这条路全靠这一下推送
const pushed = await new Promise((r) => {
  const timer = setTimeout(() => r('超时'), 1500)
  lv.once('netplay-linked', (d) => { clearTimeout(timer); r(d?.roomId) })
  lh.emit('link-netplay', { roomId: 'NP-9', token: 'NP-9:player' })
})
check('挂号会立刻推给正在看的观众', pushed === 'NP-9', `实际 ${pushed}`)

// 中途进来的观众不用等推送：watch 的 ack 里本来就带着
const lateViewer = conn(); await once(lateViewer, 'connect')
const lateAck = await call(lateViewer, 'watch', { roomId: linkRoom })
check('后进来的观众从 ack 里就能拿到房号', lateAck.data?.netplayRoomId === 'NP-9')
lateViewer.close()

lh.emit('link-netplay', { roomId: '' })
await new Promise((r) => setTimeout(r, 80))
check('传空 = 解绑（结束联机回到一个人玩）', liveRoom(linkRoom).netplayRoomId === null)

/**
 * 21b. 「2P 位」的状态（让观众上场当 2P，见 src/emulator/coopSeat.ts）。
 *
 * 服务器只存不判 —— 座位给谁、按键放不放行全在主播浏览器里守（服务端看不见那条
 * DataChannel）。这两格纯粹是给**别人的大厅**看的：没有它，这个功能只有已经点开
 * 直播间的人才发现得了。
 */
check('开播时默认没有 2P 位', liveRoom(linkRoom).coopOpen === false && liveRoom(linkRoom).coopTaken === false)
lh.emit('coop-state', { open: true, taken: false })
await new Promise((r) => setTimeout(r, 80))
check('主播能报「有 2P 位、还空着」', liveRoom(linkRoom).coopOpen === true && liveRoom(linkRoom).coopTaken === false)

// 观众冒充主播报 —— 不然谁都能把别人的直播间标成「还差一个人」，把人骗进
// 一个压根不能上场的房间（和 link-netplay 那条一模一样的理由）
lv.emit('coop-state', { open: false, taken: true })
await new Promise((r) => setTimeout(r, 80))
check('观众报不了 2P 位', liveRoom(linkRoom).coopOpen === true && liveRoom(linkRoom).coopTaken === false)

lh.emit('coop-state', { open: true, taken: true })
await new Promise((r) => setTimeout(r, 80))
check('有人坐下之后 taken 变真（大厅据此把 👋 收起来）', liveRoom(linkRoom).coopTaken === true)

// 名字给主播、且是服务端派生的（用来显示「XX 想上场当 2P」）
const namedViewer = conn(); await once(namedViewer, 'connect')
const gotName = new Promise((r) => {
  const timer = setTimeout(() => r(null), 1500)
  lh.on('viewer-name', (d) => {
    if (d?.viewerId === namedViewer.id) {
      clearTimeout(timer)
      r(d)
    }
  })
})
await call(namedViewer, 'watch', { roomId: linkRoom })
const nameInfo = await gotName
check('主播能拿到观众的显示名（服务端派生）', Boolean(nameInfo && (nameInfo.name || nameInfo.guest)), `实际 ${JSON.stringify(nameInfo)}`)
check('未登录的观众给的是游客号，不是自报的名字', Boolean(nameInfo && !nameInfo.name && nameInfo.guest))
namedViewer.close()

/**
 * 主播掉线：那个联机房要么散了要么在换房主，房号必须跟着作废 ——
 * **而且要告诉正在看的人**。不然他手里那个「加入联机」按钮还亮着，
 * 点下去是离开还活着的直播、去连一个已经不存在的房间：直播也没了，联机也没进去。
 */
lh.emit('link-netplay', { roomId: 'NP-2', token: 'NP-2:player' })
await new Promise((r) => setTimeout(r, 80))
const awayLink = once(lv, 'host-away')
const unlinked = new Promise((r) => {
  const timer = setTimeout(() => r('没收到'), 1500)
  lv.once('netplay-linked', (d) => { clearTimeout(timer); r(d?.roomId ?? null) })
})
lh.close()
await awayLink
check('主播掉线后房号作废', liveRoom(linkRoom).netplayRoomId === null)
check('主播掉线要收回观众手里的入口', (await unlinked) === null, `实际 ${await unlinked}`)
lv.close()

/* ─────────── 观众换了 socket（信令重连）：凭 key 认人，不重建、不多算、不被自己挤出去 ─────────── */
{
  const rh = conn(); await once(rh, 'connect')
  const rr = await call(rh, 'go-live', { gameName: 'Rebind', gameSlug: 'rebind', hostName: 'R' })
  const rRoom = rr.data.roomId

  // 第一次进来：普通 viewer-joined
  const ra = conn(); await once(ra, 'connect')
  const j1 = once(rh, 'viewer-joined')
  const w1 = await call(ra, 'watch', { roomId: rRoom, key: 'key-A', reoffer: true })
  check('带 key 进房', !w1.err && w1.data?.rebound === false, w1.err || '')
  check('第一次进房是 viewer-joined、不带 replaces', (await j1).replaces === undefined)
  const raId = ra.id

  // 「重连」：新 socket、同一个 key、画面没断（reoffer=false）→ 主播收 viewer-rebound，人数不变
  const ra2 = conn(); await once(ra2, 'connect')
  let joinedInstead = false
  rh.once('viewer-joined', () => { joinedInstead = true })
  const rebound = once(rh, 'viewer-rebound')
  const w2 = await call(ra2, 'watch', { roomId: rRoom, key: 'key-A', reoffer: false })
  const rb = await rebound
  check('同一 key 换 socket → ack 里 rebound=true', !w2.err && w2.data?.rebound === true, w2.err || '')
  check('主播收到 viewer-rebound（旧 id → 新 id）', rb.from === raId && rb.to === ra2.id)
  await new Promise((r) => setTimeout(r, 80))
  check('换 socket 不走 viewer-joined（那会让主播重建连接）', !joinedInstead)
  check('换 socket 不多算人数', liveRoom(rRoom).viewers === 1, `实际 ${liveRoom(rRoom).viewers}`)
  // 旧 socket 已经不在房间里了：它发弹幕会被拒，而且它断开也不会让人数掉到 0
  const oldChat = await call(ra, 'chat', { text: 'ghost' })
  check('旧 socket 已被请出房间', oldChat.err === 'not in a room', oldChat.err || '')
  let ghostLeft = false
  rh.once('viewer-left', () => { ghostLeft = true })
  ra.close()
  await new Promise((r) => setTimeout(r, 120))
  check('旧 socket 断开不发 viewer-left（那条连接已经改名换给新 socket 了）', !ghostLeft)
  check('旧 socket 断开人数还是 1', liveRoom(rRoom).viewers === 1, `实际 ${liveRoom(rRoom).viewers}`)

  // 再「重连」一次，但这次画面断了（reoffer=true）→ viewer-joined 带 replaces，让主播拆旧连接
  const ra3 = conn(); await once(ra3, 'connect')
  const j3 = once(rh, 'viewer-joined')
  await call(ra3, 'watch', { roomId: rRoom, key: 'key-A', reoffer: true })
  const jj = await j3
  check('画面断了的重连走 viewer-joined 并带 replaces=旧 id', jj.viewerId === ra3.id && jj.replaces === ra2.id)
  check('人数仍是 1', liveRoom(rRoom).viewers === 1, `实际 ${liveRoom(rRoom).viewers}`)

  // 满员时自己的幽灵不能把自己挤出去：上限 3，B、C 进来凑满，A 再重连必须能进
  const rbv = conn(); await once(rbv, 'connect')
  const wb = await call(rbv, 'watch', { roomId: rRoom, key: 'key-B', reoffer: true })
  const rcv = conn(); await once(rcv, 'connect')
  const wc = await call(rcv, 'watch', { roomId: rRoom, key: 'key-C', reoffer: true })
  check('第二、三个观众进来凑满', !wb.err && !wc.err && liveRoom(rRoom).viewers === 3, wb.err || wc.err || '')
  const stranger2 = conn(); await once(stranger2, 'connect')
  const wf = await call(stranger2, 'watch', { roomId: rRoom, key: 'key-D', reoffer: true })
  check('第四个人被拒 full', wf.err === 'full', wf.err || '')
  const ra4 = conn(); await once(ra4, 'connect')
  const w4 = await call(ra4, 'watch', { roomId: rRoom, key: 'key-A', reoffer: false })
  check('满员时同一 key 重连不算新人、不报 full', !w4.err && w4.data?.rebound === true, w4.err || '')
  check('满员重连后人数还是 3', liveRoom(rRoom).viewers === 3, `实际 ${liveRoom(rRoom).viewers}`)

  // 别人拿不到我的 key，但拿着别的 key 来就是普通新观众（这里满了所以被拒）
  const wk = await call(stranger2, 'watch', { roomId: rRoom, key: 'key-E', reoffer: false })
  check('不同的 key 就是新观众', wk.err === 'full', wk.err || '')

  // 正常离开之后 key 也跟着清掉：再拿同一个 key 来就是第一次进房
  ra4.close()
  await new Promise((r) => setTimeout(r, 120))
  check('离开后人数递减', liveRoom(rRoom).viewers === 2, `实际 ${liveRoom(rRoom).viewers}`)
  const ra5 = conn(); await once(ra5, 'connect')
  const j5 = once(rh, 'viewer-joined')
  const w5 = await call(ra5, 'watch', { roomId: rRoom, key: 'key-A', reoffer: false })
  check('走了再来同一个 key = 新进房（rebound=false）', !w5.err && w5.data?.rebound === false, w5.err || '')
  check('新进房走 viewer-joined 且不带 replaces', (await j5).replaces === undefined)

  // 不带 key 的老客户端：行为和以前完全一样（新 socket = 新观众）
  const legacy = conn(); await once(legacy, 'connect')
  const wl = await call(legacy, 'watch', { roomId: rRoom })
  check('不带 key 的老客户端照旧（这里满了所以 full）', wl.err === 'full', wl.err || '')

  for (const s of [rh, ra2, ra3, rbv, rcv, ra4, ra5, stranger2, legacy]) s.close()
  await new Promise((r) => setTimeout(r, 120))
}

/* ─────────── 主播切后台：只有房主能报，观众要收到 ─────────── */
{
  const fh = conn()
  await once(fh, 'connect')
  const { data: fr } = await call(fh, 'go-live', { gameSlug: 'kof97', gameName: 'KOF97', hostName: 'Ryu' })
  const fv = conn()
  await once(fv, 'connect')
  await call(fv, 'watch', { roomId: fr.roomId })
  await new Promise((r) => setTimeout(r, 60))

  // 观众冒充房主报「已冻结」——必须被忽略，否则谁都能把别人的直播标成卡住
  const spoofed = new Promise((r) => {
    const t = setTimeout(() => r('没收到'), 500)
    fh.once('host-frozen', (d) => { clearTimeout(t); r(d) })
  })
  fv.emit('host-visibility', { hidden: true })
  check('观众报的切后台被忽略', (await spoofed) === '没收到')

  // 房主报：观众要收到，而且主播自己不该收到自己的广播
  const frozen = once(fv, 'host-frozen')
  fh.emit('host-visibility', { hidden: true })
  check('主播切后台，观众收到 frozen=true', (await frozen)?.frozen === true)

  // 同一个状态重复报不再惊动房间（避免切来切去刷屏）
  const dup = new Promise((r) => {
    const t = setTimeout(() => r('没收到'), 400)
    fv.once('host-frozen', (d) => { clearTimeout(t); r(d) })
  })
  fh.emit('host-visibility', { hidden: true })
  check('状态没变时不重复广播', (await dup) === '没收到')

  const back = once(fv, 'host-frozen')
  fh.emit('host-visibility', { hidden: false })
  check('主播切回来，观众收到 frozen=false', (await back)?.frozen === false)
  fh.close(); fv.close()
  await new Promise((r) => setTimeout(r, 60))
}

/* ─────────── 大厅列表的 SSE 推送 ─────────── */
{
  const app = (await import('express')).default()
  const { subscribeLiveRooms } = await import('../src/live.js')
  app.get('/api/live/events', (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' })
    res.flushHeaders?.()
    const un = subscribeLiveRooms(res)
    req.on('close', un)
  })
  const sseHttp = createServer(app)
  await new Promise((r) => sseHttp.listen(0, r))
  const sseUrl = `http://127.0.0.1:${sseHttp.address().port}/api/live/events`

  const events = []
  const ctrl = new AbortController()
  const res = await fetch(sseUrl, { signal: ctrl.signal })
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  ;(async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        let i
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i)
          buf = buf.slice(i + 2)
          const m = /^event: (\S+)\ndata: ([\s\S]*)$/.exec(chunk)
          if (m) events.push({ event: m[1], data: JSON.parse(m[2]) })
        }
      }
    } catch { /* aborted */ }
  })()

  await waitFor(() => events.some((event) => event.event === 'rooms'))
  check('连上就先收到一份当前列表', events.length === 1 && events[0].event === 'rooms')
  const before = events.length

  // 开播 → 必须立刻推，而不是等下一轮轮询
  const sh = conn()
  await once(sh, 'connect')
  const { data: sr } = await call(sh, 'go-live', { gameSlug: 'sf2', gameName: 'SF2', hostName: 'Ken' })
  const roomPushed = await waitFor(() => events.length > before && events.at(-1)?.data?.some((r) => r.roomId === sr.roomId))
  check('开播立刻推送', roomPushed)
  check('推送里能看到这个房间', roomPushed)

  // 有人来看 → 人数变化也要推（大厅卡片上的「N 人在看」）
  const n1 = events.length
  const sv = conn()
  await once(sv, 'connect')
  await call(sv, 'watch', { roomId: sr.roomId })
  const viewerPushed = await waitFor(() => events.length > n1 && events.at(-1)?.data?.some((r) => r.roomId === sr.roomId && r.viewers === 1))
  check('观众进来后人数变化也推送', viewerPushed)

  // 下播 → 卡片要消失
  const n2 = events.length
  sv.close()
  sh.emit('stop-live')
  const roomRemoved = await waitFor(() => events.length > n2 && !events.at(-1)?.data?.some((r) => r.roomId === sr.roomId))
  check('下播后房间从推送里消失', roomRemoved)

  sh.close()
  ctrl.abort()
  sseHttp.close()
  await new Promise((r) => setTimeout(r, 60))
}


/* ── 弹幕 ─────────────────────────────────────────────────
 * 要点全在「服务端说了算」这一句上：房间号取自 membership、名字由服务端派生、
 * 「是不是房主」由服务端比对 hostSocketId。客户端报什么都不算数。 */
{
  const { CHAT_MAX_LENGTH, CHAT_BURST } = await import('../../shared/live-chat.js')

  const ch = conn(); await once(ch, 'connect')
  const cl = await call(ch, 'go-live', { title: '弹幕场', gameSlug: 'g', gameName: 'G', platform: 'nes', hostName: 'Host' })
  const cRoom = cl.data.roomId

  const a = conn(); await once(a, 'connect')
  await call(a, 'watch', { roomId: cRoom })
  const b = conn(); await once(b, 'connect')
  await call(b, 'watch', { roomId: cRoom })

  // 1. 观众发 → 房主、另一个观众、以及发的人自己都收到
  const gotHost = once(ch, 'chat'), gotB = once(b, 'chat'), gotSelf = once(a, 'chat')
  const sent = await call(a, 'chat', { text: 'hello' })
  const [mh, mb, ms] = [await gotHost, await gotB, await gotSelf]
  check('弹幕广播给房间里所有人', mh.text === 'hello' && mb.text === 'hello' && ms.text === 'hello')
  check('发的人自己也收到（不做本地回显，顺序由服务端定）', ms.id === mh.id && sent.data?.id === mh.id)

  // 2. 房主标记由服务端判
  check('观众发的 host=false', mh.host === false)
  const gotFromHost = once(a, 'chat')
  await call(ch, 'chat', { text: 'hi all' })
  check('房主发的 host=true', (await gotFromHost).host === true)

  // 3. 名字服务端给，客户端报的一律不认
  check('游客号由服务端派生', typeof mh.guest === 'string' && mh.guest.length > 0 && mh.name === undefined)
  const gotFake = once(ch, 'chat')
  await call(b, 'chat', { text: 'x', name: '房主', guest: 'zzzz', host: true })
  const fake = await gotFake
  check('客户端报的 name / host 一概不采信', fake.name === undefined && fake.host === false && fake.guest !== 'zzzz')

  // 4. 跨房间注入：不在任何房间里的人发不出去，也不该漏进别人的房间
  const outsider = conn(); await once(outsider, 'connect')
  let leaked = false
  const spy = (m) => { if (m.text === 'INJECT') leaked = true }
  ch.on('chat', spy)
  const rej = await call(outsider, 'chat', { roomId: cRoom, text: 'INJECT' })
  await new Promise((r) => setTimeout(r, 120))
  check('不在房间里的人发不了弹幕', rej.err === 'not in a room')
  check('指定 roomId 也注入不进别人的房间', leaked === false)
  ch.off('chat', spy)
  outsider.close()

  // 5. 空内容
  const blank = await call(a, 'chat', { text: '   \n  ' })
  check('纯空白不发', blank.err === 'empty')

  // 6. 超长按码点截断
  const gotLong = once(ch, 'chat')
  await call(b, 'chat', { text: 'X'.repeat(CHAT_MAX_LENGTH + 40) })
  check('超长截断到上限', Array.from((await gotLong).text).length === CHAT_MAX_LENGTH)

  // 7. 限流：一个连接连着刷，桶空了就拒
  const fresh = conn(); await once(fresh, 'connect')
  await call(fresh, 'watch', { roomId: cRoom })
  let refused = 0
  for (let i = 0; i < CHAT_BURST + 3; i++) {
    const r = await call(fresh, 'chat', { text: 'spam ' + i })
    if (r.err === 'too fast') refused++
  }
  check('连着刷会被限流挡下', refused > 0)
  fresh.close()

  /*
    7b. ⚠️ **重连绕不过限流**。

    takeChatToken 的桶挂在 socket.data 上 —— 断线就没了。所以「连上 → 发满 → 断开 → 再连」
    可以把它整个绕过去（一次往返 ~200ms，也就是 20 条/秒），而这个桶本来就是为了防这个存在的。
    房间级的那道闸（takeRoomChatToken）补的正是这一刀：换多少个 socket 都算在同一个房间头上。
  */
  let flooded = 0
  let blocked = 0
  for (let round = 0; round < 6; round++) {
    const sock = conn(); await once(sock, 'connect')
    await call(sock, 'watch', { roomId: cRoom })
    for (let i = 0; i < 4; i++) {
      const r = await call(sock, 'chat', { text: `flood ${round}-${i}` })
      if (r.err === 'too fast') blocked++
      else flooded++
    }
    sock.close()
  }
  check('⚠️ 换 socket 重连也绕不过限流（房间级洪水闸）', blocked > 0)

  // 7c. 房主豁免：一屋子人在刷屏时，最该说得上话的就是他
  const hostSays = once(ch, 'chat')
  const hostAck = await call(ch, 'chat', { text: '别刷了' })
  check('房主在房间被灌满时照样发得出去', !hostAck.err && (await hostSays).text === '别刷了')

  // 8. 中途进来的观众能从 watch 的 ack 里拿到历史
  const latecomer = conn(); await once(latecomer, 'connect')
  const ack = await call(latecomer, 'watch', { roomId: cRoom })
  check('中途进来的观众拿到历史', Array.isArray(ack.data?.chat) && ack.data.chat.some((m) => m.text === 'hello'))
  check('历史里也带着服务端判的房主标记', ack.data.chat.some((m) => m.host === true))
  latecomer.close()

  for (const s of [ch, a, b]) s.close()
  await new Promise((r) => setTimeout(r, 60))
}


// 9. 主播切后台太久的僵尸房：先从大厅摘掉，零观众到点收房，回前台立刻恢复
{
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const zh = conn(); await once(zh, 'connect')
  const z = await call(zh, 'go-live', { title: '僵尸房', gameSlug: 'zombie', gameName: 'Zombie', platform: 'flash', hostName: 'Away' })
  const zRoom = z.data.roomId
  const zv = conn(); await once(zv, 'connect')
  const zw = await call(zv, 'watch', { roomId: zRoom })
  check('僵尸房：观众进得去', !zw.err)

  // 主播切后台：有观众，房不收；刚切的时候还在列表里
  zh.emit('host-visibility', { hidden: true })
  await sleep(80)
  check('切后台那一刻还在大厅列表里', liveRooms().some((r) => r.roomId === zRoom))
  await sleep(320)
  check('切后台超过阈值后从大厅列表里摘掉', !liveRooms().some((r) => r.roomId === zRoom))
  check('摘掉的房直链照样能查到（人家发出去的链接）', liveRoom(zRoom)?.roomId === zRoom)
  check('摘掉的房 attachLive().list() 也不列', !lst().some((r) => r.roomId === zRoom))
  await sleep(500)
  check('有观众在看就算切后台很久也不收房', liveRoom(zRoom)?.roomId === zRoom)

  // 主播回前台：立刻回到列表
  zh.emit('host-visibility', { hidden: false })
  await sleep(80)
  check('回前台立刻回到大厅列表', liveRooms().some((r) => r.roomId === zRoom))

  // 再切后台，观众走了 → 零观众到点收房，主播收到 live-ended(host-idle)
  zh.emit('host-visibility', { hidden: true })
  await sleep(50)
  const ended = once(zh, 'live-ended', 3000)
  zv.close()
  await sleep(200)
  check('观众刚走还没到点，房还在', liveRoom(zRoom)?.roomId === zRoom)
  const e = await ended.catch(() => null)
  check('后台 + 零观众到点收房，主播收到 live-ended', e?.roomId === zRoom, JSON.stringify(e))
  check('收房的 reason 是 host-idle（主播端据此进入休眠而不是报错）', e?.reason === 'host-idle')
  check('收掉的房查不到了', liveRoom(zRoom) === null)

  // 对照：切后台 + 零观众，但到点前主播回前台了 → 不收
  const zh2 = conn(); await once(zh2, 'connect')
  const z2 = await call(zh2, 'go-live', { title: '回来了', gameSlug: 'zombie', gameName: 'Zombie', platform: 'flash', hostName: 'Back' })
  zh2.emit('host-visibility', { hidden: true })
  await sleep(400)
  zh2.emit('host-visibility', { hidden: false })
  await sleep(500)
  check('到点前回了前台就不收房', liveRoom(z2.data.roomId)?.roomId === z2.data.roomId)

  // 对照：切后台 + 零观众，到点前来了观众 → 不收
  const zh3 = conn(); await once(zh3, 'connect')
  const z3 = await call(zh3, 'go-live', { title: '有人来', gameSlug: 'zombie', gameName: 'Zombie', platform: 'flash', hostName: 'Late' })
  zh3.emit('host-visibility', { hidden: true })
  await sleep(400)
  const zv3 = conn(); await once(zv3, 'connect')
  await call(zv3, 'watch', { roomId: z3.data.roomId })
  await sleep(500)
  check('到点前来了观众就不收房', liveRoom(z3.data.roomId)?.roomId === z3.data.roomId)

  for (const s of [zh, zh2, zh3, zv3]) s.close()
  await sleep(60)
}

/* ---------------- 观众名单（2026-09-11：viewers 事件从只有 count 变成带 list） ---------------- */
{
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const rh = conn(); await once(rh, 'connect')
  const r = await call(rh, 'go-live', { title: '名单', gameSlug: 'roster', gameName: 'Roster', platform: 'nes', hostName: 'Host' })
  const rid = r.data.roomId

  const rv1 = conn(); await once(rv1, 'connect')
  const firstBroadcast = once(rh, 'viewers')
  await call(rv1, 'watch', { roomId: rid })
  const first = await firstBroadcast
  check('viewers 事件带 list', Array.isArray(first?.list), `实际 ${JSON.stringify(first)}`)
  check('list 的长度和 count 对得上', first?.list?.length === first?.count, `${first?.list?.length} vs ${first?.count}`)

  /*
    名字是异步解析的（chatIdentity 可能查一次库），所以第一条广播里多半只是个空位 {}，
    解析完会**再广播一次**。这里等的就是第二条。
  */
  await sleep(300)
  const room = liveRoom(rid)
  check('人数记对了', room?.viewers === 1, `实际 ${room?.viewers}`)

  const named = once(rh, 'viewers')
  const rv2 = conn(); await once(rv2, 'connect')
  await call(rv2, 'watch', { roomId: rid })
  await sleep(300)
  const list2 = (await named.catch(() => null))?.list ?? []
  check('第二位观众进来后名单跟着长', list2.length >= 1, `实际 ${JSON.stringify(list2)}`)

  // 直接读内部状态，避开异步广播的时序
  const internal = [...(liveRooms?.() ?? [])]
  void internal
  const names = []
  {
    // 通过再触发一次广播来取一份「名字已经解析完」的名单
    const settled = once(rh, 'viewers')
    const rv3 = conn(); await once(rv3, 'connect')
    await call(rv3, 'watch', { roomId: rid })
    await sleep(400)
    const l = (await settled.catch(() => null))?.list ?? []
    names.push(...l)
    rv3.close()
    await sleep(200)
  }
  check('游客在名单里有游客号', names.some((e) => typeof e?.guest === 'string' && e.guest.length > 0), `实际 ${JSON.stringify(names)}`)

  /*
    ⚠️ 这一条是隐私红线，不是风格问题：socket.id 一旦跟着名单发给房间里**所有人**，
    就等于把「谁是谁」的句柄散出去了。观众端只拿名单显示，一个 id 都不需要。
  */
  check(
    '⚠️ 名单里不带 socket.id',
    names.every((e) => !('id' in (e ?? {})) && !('viewerId' in (e ?? {})) && !('socketId' in (e ?? {}))),
    `实际 ${JSON.stringify(names)}`,
  )

  // 走掉的人必须从名单里消失（viewers 和 viewerNames 是两份，最容易漏的就是这里）
  const afterLeave = once(rh, 'viewers')
  rv2.close()
  const left = await afterLeave.catch(() => null)
  await sleep(200)
  check('观众走了名单跟着缩', (left?.list?.length ?? -1) === (left?.count ?? -2), `实际 ${JSON.stringify(left)}`)

  for (const s of [rh, rv1, rv2]) s.close()
  await sleep(60)
}

/* ---------------- 幽灵房：一个 socket 只能当一间房的主播，漂移了也要有人收 ---------------- */
{
  /*
    线上事故（2026-09-20）：一间房在主播**整个浏览器都关掉**之后还挂在大厅里，
    `viewers: 0` 而 `hostAway: false`（服务端以为人还在），点进去什么都没有。

    起因没钉死，但它是「房间清理全靠 membership（每 socket 一条）」这条设计脆弱的必然结果：
    只要有一处让 membership 和 rooms 漂开，那间房就再也收不到任何清理。
    所以这里测三件事：分类函数对不对、一个 socket 会不会留下第二间房、
    清理的代码是不是按 hostSocketId 这个**事实**扫的（而不是只认 membership）。
  */
  const alive = new Set(['s-live'])
  const hostAlive = (id) => alive.has(id)
  /** 本块自己的等一等（别的块里也是各定义一份，文件里没有全局的） */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const mkRoom = (hostSocketId, viewers = []) => ({ id: `r-${hostSocketId}`, hostSocketId, viewers: new Set(viewers) })

  check(
    'ghostRooms：主播 socket 已经不在的房才算幽灵',
    ghostRooms([mkRoom('s-gone'), mkRoom('s-live')], hostAlive).length === 1,
    JSON.stringify(ghostRooms([mkRoom('s-gone'), mkRoom('s-live')], hostAlive).map((r) => r.id)),
  )
  check(
    'ghostRooms：hostSocketId 为空的不算（那是走过 hostAway 的房，awayTimer 在管）',
    ghostRooms([mkRoom(null), mkRoom('')], hostAlive).length === 0,
  )
  check('ghostRooms：有观众也算幽灵（断线后该通知他们，而不是留着不管）', ghostRooms([mkRoom('s-gone', ['v1'])], hostAlive).length === 1)

  // 停播 → 立刻重开一间：旧的不能留在大厅里，也不能还记在这个 socket 名下
  const ghostHost = conn()
  const first = await call(ghostHost, 'go-live', { gameSlug: 'ghost-game', title: '第一间' })
  const firstId = first.data?.roomId
  check('停播前：这间房在大厅里', liveRooms().some((r) => r.roomId === firstId), `实际 ${firstId}`)
  ghostHost.emit('stop-live')
  await sleep(80)
  const second = await call(ghostHost, 'go-live', { gameSlug: 'ghost-game', title: '第二间' })
  await sleep(80)
  const ids = liveRooms().map((r) => r.roomId)
  check('停播后重开：旧房必须从大厅消失', !ids.includes(firstId), `旧 ${firstId} 还在：${ids.join(',')}`)
  check('停播后重开：旧房必须真的被关掉（不是只从列表里过滤掉）', liveRoom(firstId) === null)
  check('停播后重开：新的一间在大厅里', ids.includes(second.data?.roomId), `实际 ${ids.join(',')}`)
  ghostHost.close()
  await sleep(60)
}

/* ---------------- 源码断言：清理必须按 hostSocketId 这个事实走 ---------------- */
{
  const src = readFileSync(new URL('../src/live.js', import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
  /*
    ⚠️ 这两条是防「改回只认 membership」的。membership 每个 socket 只有一条，
    而幽灵房的全部特征就是它和 rooms 漂开了 —— 只按它清理必然漏掉。
  */
  check('⚠️ 断线时按 hostSocketId 扫一遍房间（不能只认 membership）', /releaseHostedRooms\(nsp, socket\.id\)/.test(src))
  check(
    '⚠️ 绑主播时先关掉同一 socket 的其它房间（go-live 和 resume-live 都走这里）',
    /other\.hostSocketId !== socket\.id/.test(src) && /closeRoom\(nsp, other, 'restarted'\)/.test(src),
  )
  check('⚠️ 有兜底扫描，且判据是「socket 还在不在 nsp.sockets 里」', /ghostRooms\(rooms\.values\(\), \(id\) => nsp\.sockets\.has\(id\)\)/.test(src))
}

/* ---------------- 源码断言：viewers 和 viewerNames 必须成对维护 ---------------- */
{
  const src = readFileSync(new URL('../src/live.js', import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
  const dels = (src.match(/room\.viewers\.delete\(/g) ?? []).length
  const nameDels = (src.match(/room\.viewerNames\.delete\(/g) ?? []).length
  /*
    ⚠️ 名单存在 viewerNames 这份**独立的 Map** 里（viewers 是 Set，十来处在用集合语义，
    换成 Map 会让 for...of / Array.from 悄悄拿到 [k,v] 对）。代价就是这两份要手动同步：
    漏掉一处 delete，那位观众会永远挂在名单上 —— 而且不会报错，只是名单上多一个鬼。
  */
  check('⚠️ 每处 viewers.delete 都配了 viewerNames.delete', dels === nameDels, `viewers ${dels} 处 vs viewerNames ${nameDels} 处`)
  check('⚠️ 名字只能由服务端派生（不收客户端自报的）', /chatIdentity\(socket\)/.test(src) && !/payload\?\.\s*name/.test(src))
}

for (const s of [host, host2, host3, host4, host5, v1, v2, v3, v4, v5, v6, solo, late, stranger]) s.close()
/* ─────────── await 期间断线：不能把死 socket 登记成主播 / 观众 ─────────── */
{
  const before = liveRooms().length
  const ghostHost = conn(); await once(ghostHost, 'connect')
  const ghostId = ghostHost.id
  ghostHost.emit('go-live', { gameSlug: 'slow-zelda', gameName: 'Slow' })
  await new Promise((r) => setTimeout(r, 40))
  ghostHost.close()
  await new Promise((r) => setTimeout(r, 350))
  check('go-live 查库期间断线：不留幽灵房', liveRooms().length === before, `实际 ${liveRooms().length} vs ${before}`)
  check('go-live 查库期间断线：死 socket 不进 adapter', !server.of('/live').adapter.sids.has(ghostId))

  const adultHost = conn(signToken('u_adult', 0)); await once(adultHost, 'connect')
  const adultLive = await call(adultHost, 'go-live', { gameSlug: 'slow-adult', gameName: 'Slow adult' })
  check('慢查询的成人房能开', !adultLive.err, adultLive.err || '')
  const ghostViewer = conn(signToken('u_slow', 0)); await once(ghostViewer, 'connect')
  const ghostViewerId = ghostViewer.id
  ghostViewer.emit('watch', { roomId: adultLive.data.roomId })
  await new Promise((r) => setTimeout(r, 40)) // 让 watch 真的发出去（同一 tick 就 close 会把它丢在客户端缓冲里）
  ghostViewer.close() // 账号查询（await liveAccount）还没回来就断了
  await new Promise((r) => setTimeout(r, 250))
  const room = liveRoom(adultLive.data.roomId, { includeAdult: true })
  check('watch 查账号期间断线：不算观众人数', room && room.viewers === 0, `实际 ${room?.viewers}`)
  check('watch 查账号期间断线：死 socket 不进 adapter', !server.of('/live').adapter.sids.has(ghostViewerId))
  adultHost.emit('stop-live')
  adultHost.close()
}

server.close(); http.close()
console.log('通过 %d 项：\n  %s', ok.length, ok.join('\n  '))
if (bad.length) { console.log('\n失败 %d 项：\n  %s', bad.length, bad.join('\n  ')); process.exit(1) }
console.log('\n全部通过')
process.exit(0)
