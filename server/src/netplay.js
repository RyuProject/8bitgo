import express from 'express'
import { createHash, randomBytes } from 'node:crypto'
import { isStaleNetplayStateRevision, parseNetplayStateRevision } from './netplay-state-revision.js'
import { gunzip } from 'node:zlib'
import { Server } from 'socket.io'
import { watchPresence, clientIpFrom, UNKNOWN_PRESENCE } from './presence.js'
import { admitSse, sseWrite, SSE_HEARTBEAT_FRAME, SSE_HEARTBEAT_MS } from './sseGuard.js'
import { resolveGameRoomPolicy } from './netplay-game-policy.js'
import { NETPLAY_MAX_PLAYERS, normalizeGamePlayers } from '../../shared/netplay-players.js'
import { guardSocketArgs } from './socket-guard.js'
import { createSocketIoAdmission } from './socketIoAdmission.js'
import { optionalUser, tokenVersionOf, verifyToken } from './auth.js'
import { queryOne } from './db.js'
import { envNumber, envNumberOrZero } from './resource-limits.js'
// ⚠️ live.js 也 import 本文件（循环依赖）。这里只在请求时调用这两个函数声明，模块求值阶段不碰，所以安全。
import { adultLiveAccessError, canAccessAdultLive } from './live.js'

/**
 * P2P 联机信令服务器（EmulatorJS netplay）+ 房主迁移。
 *
 * 这是「默认联机方案」的服务端全部内容 —— 只转发几个 SDP / ICE 包，
 * **画面和声音完全不经过这里**：房主的浏览器跑游戏，用 WebRTC 直推给其他玩家。
 *
 *   浏览器(房主) ──WebRTC 音视频──► 浏览器(访客)
 *          └──── 只有握手信息经过这里 ────┘
 *
 * 协议不是我们定的，是照着 EmulatorJS 的 data/src/netplay.js 实现的，事件名和字段必须一致：
 *
 *   socket.io 命名空间 /netplay
 *     open-room    {extra, maxPlayers, password} + ack(err)
 *     join-room    {extra, password}             + ack(err, users)
 *     leave-room
 *     users-updated  ← 服务端推送 { [userid]: {...extra, socketId} }
 *     webrtc-signal  双向，{target: socketId, offer|answer|candidate|requestRenegotiate}
 *                    转发时加上 sender: <发送方 socketId>
 *     data-message   双向，房间内广播（聊天、暂停、重开等）
 *
 *   GET /netplay/list?domain=&game_id=   → { [roomId]: {room_name, current, max, hasPassword} }
 *        这个路径和返回结构也是 netplay.js 里写死的（getOpenRooms）
 *
 * ── 房主迁移 ──────────────────────────────────────────────
 * 游戏跑在房主的浏览器里，房主一走这局本来就没了。为了不让大家白玩：
 *
 *   1. 房主每隔一段时间把压缩过的存档 POST 上来（只存最新一份，不向访客广播）
 *   2. 房主掉线时房间不立刻解散，而是进入「等待新房主」状态，保留 60 秒，
 *      并按加入顺序选出最早的那位访客当新房主
 *   3. 被选中的人先调 /claim「认领」（凭自己的成员令牌）。认领之后轮询暂停，
 *      而且**他的 socket 断了房间也不散** —— 接手要重新挂载引擎，旧连接必然会断，
 *      不认领的话双人房在这一刻就被当成「没人了」解散掉，老邀请链接跟着死
 *   4. 新房主加载存档、重新开房，然后凭认领令牌 + 新房间的成员令牌调 /migrate 把新旧接上；
 *      旧房间 id 变成别名，**原来的邀请链接继续有效**
 *   5. 60 秒内没人接手（或者认领了却没在窗口内接完）就真的解散
 *
 * 存档只在内存里，跟着房间一起消失。多实例部署时改成 Redis + 对象存储。
 */

const MAX_PLAYERS = NETPLAY_MAX_PLAYERS
/**
 * 观众上限。观众不占手柄位，但每人仍是房主那边的一条 WebRTC 上行流 ——
 * 家宽上行大约撑到十来路，所以这里给的是个保守值。
 * 真要做几十上百人的直播，得在中间加 SFU（房主只推一路，服务器转发 N 路）。
 */
const MAX_SPECTATORS = envNumberOrZero('NETPLAY_MAX_SPECTATORS', 12, { max: 100 })
/**
 * 观众申请上场（2P）的应答窗口。房主那边弹一张不挡操作的卡片，到点没点就当拒绝。
 * 前端 src/services/netplay.ts 的 SEAT_REQUEST_TTL_MS 必须是同一个数。
 */
const SEAT_REQUEST_MS = envNumber('NETPLAY_SEAT_REQUEST_MS', 15_000, { max: 120_000 })
/** 被拒绝 / 超时后多久才能再申请一次：不卡的话一个观众能把房主的屏幕刷满 */
const SEAT_REQUEST_COOLDOWN_MS = envNumberOrZero('NETPLAY_SEAT_REQUEST_COOLDOWN_MS', 5_000, { max: 120_000 })
/** 房主掉线后保留房间、等人接手的时间（测试里会调短） */
const HOST_GRACE_MS = envNumber('NETPLAY_HOST_GRACE_MS', 30_000, { max: 10 * 60_000 })
/**
 * 选中的接班人有多久时间接手，超时就换下一个。
 *
 * 以前只选一个人然后干等到宽限期结束 —— 那个人要是也断网了、切后台被浏览器冻结了、
 * 或者干脆关了页面，房间就白白等死，哪怕屋里还有别人能接。现在轮着问，问到有人接为止。
 */
const CLAIM_MS = envNumber('NETPLAY_CLAIM_MS', 8_000, { max: 120_000 })
/**
 * 认领之后给新房主多长时间开好新房、调 /migrate。要下载存档、重新挂载引擎、加载核心和 ROM，
 * 街机核心几十 MB，慢的网络半分钟都不一定够 —— 但也不能无限等，否则认领的人关了页面房间就永远挂着。
 */
const CLAIM_WINDOW_MS = envNumber('NETPLAY_CLAIM_WINDOW_MS', 60_000, { max: 10 * 60_000 })
/** 单个 IP 同时能开的房间数。MAX_ROOMS 只防内存，防不了一个人开一堆连接把整站占满 */
const MAX_ROOMS_PER_IP = envNumberOrZero('NETPLAY_MAX_ROOMS_PER_IP', 4, { max: 5_000 })
/** 单份存档上限。NES 约 100KB，N64 / PS1 可能到几 MB */
const MAX_STATE_BYTES = 12 * 1024 * 1024
/** gzip 存档也限制展开尺寸，几 KB 的请求不能让接管方分配数 GB 内存。 */
const gunzipState = (body) => new Promise((resolve, reject) => {
  gunzip(body, { maxOutputLength: MAX_STATE_BYTES }, (error, result) => {
    if (error) reject(error)
    else resolve(result)
  })
})
/** 同时存在的房间上限。信令是公开接口，不设上限的话开房就能把内存刷爆 */
const MAX_ROOMS = envNumber('NETPLAY_MAX_ROOMS', 500, { max: 5_000 })
/**
 * /netplay 与 /live 共用 Socket.IO 引擎。房间上限不覆盖未入房的长连接；
 * 默认 12,000 高于两类房间配置允许的约 10,600 个成员，并保留切网重连余量。
 */
const SOCKET_IO_MAX_CONNECTIONS = envNumber('SOCKET_IO_MAX_CONNECTIONS', 12_000, { max: 20_000 })
/** 单 IP 64 是额外的抗滥用闸门，严格于房间配置的理论容量；共享出口可能因此受限，调高前需权衡资源风险。 */
const SOCKET_IO_MAX_CONNECTIONS_PER_IP = envNumber('SOCKET_IO_MAX_CONNECTIONS_PER_IP', 64, { max: 1_024 })
/** 单个连接每秒最多广播几条 data-message（聊天 / 暂停之类），防刷屏 */
const MSG_PER_SEC = 20
/** 正常按键 / 聊天消息远小于此值；限制扩展字段，避免房间广播放大大包流量。 */
export const MAX_DATA_MESSAGE_BYTES = 16 * 1024
/**
 * 服务端保留的控制消息 key。
 * data-message 是房间内广播，原样转发的话任何一个访客都能自己发一条
 * { 'host-migrated': { roomId: '我的房间' } } 把整屋子人骗走，
 * 或者发 { 'host-left': true } 直接把这局搞崩。这几个 key 只能由服务器发出。
 */
const RESERVED_KEYS = new Set(['host-migrating', 'host-migrated', 'host-left'])
/**
 * 只有房主能发的控制消息。EmulatorJS 的 dataMessage 收到 {restart:true} 就直接
 * gameManager.restart()，收到 {pause:true} 就暂停 —— 而 data-message 是房间内广播，
 * 以前任何一个访客甚至观众发一条 {restart:true}，房主那局就被重开了。
 */
const HOST_ONLY_KEYS = new Set(['pause', 'play', 'restart'])
/**
 * 单条 data-message 里最多允许几条 sync-control。
 *
 * 引擎收到 sync-control 会 `this.inputsData[frame].push(...)`，而这张表只在对应帧真的到来时清理。
 * 客户端帧号不能直接当对象键：EmulatorJS 补丁将房主队列钳在当前帧至未来 120 帧，
 * 每帧至多 32 条；访客不缓存自己不会消费的控制记录。服务端仍需按消息限量，
 * 防止一个大包在到达核心前造成 CPU / 内存突发。
 *
 * 正常一帧的按键事件是个位数（一次按下 / 抬起就是一条），32 已经很宽裕。
 */
const MAX_SYNC_ENTRIES = 32
/** 聊天正文和昵称的长度上限，和前端输入框对齐 */
const MAX_CHAT_LEN = 500
/** 昵称上限。成员表里的 player_name 也按它截，不然一个 100KB 的昵称会随房间列表推给全站 */
const MAX_NAME_LEN = 32
/**
 * 房间 id 与 userid 的合法形状。
 *
 * 两者都由 EmulatorJS 现生成（GUID：十六进制 + 短横线），但终究是**客户端自填**的，
 * 任何字符都可能出现。它们后面要当 Map 键、socket.io 房间名、URL 路径段 ——
 * 收窄成「字母数字下划线短横线，最长 64」，下游就不用再逐处操心。
 */
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/
/** 协议里的成员表和房间列表都是普通对象；这些键会覆盖原型入口或内建属性。 */
const UNSAFE_OBJECT_IDS = new Set(['__proto__', 'constructor', 'prototype'])
/**
 * 「长得像数组下标」的字符串（"0"、"7"、"123"）当对象键时会被 JS **排到最前面**，不管插入顺序。
 *
 * users-updated 是个以 userid 为键的对象，而 EmulatorJS 的 getUserIndex() 就是
 * `Object.keys(players).indexOf(myId)` —— 一个访客把 userid 填成 "7"，屋里每个人的
 * 手柄号都整体后移：房主从 0 变 1（自己的按键跑到 2P），正常访客算出来的下标和服务端
 * playerIndexOf（按 Map 插入顺序）对不上，按键全被 sync-control 过滤丢掉。
 * 引擎生成的 GUID 带短横线，永远不会长这样，直接拒。
 */
const isIndexLike = (s) => /^(0|[1-9]\d*)$/.test(s) && Number(s) < 2 ** 32 - 1
/**
 * socket.io 的房间名必须加前缀。
 *
 * socket.io 里每条连接一接入就自动加入一个以它自己 socket.id 命名的房间，
 * `nsp.to(socketId)` 就是靠这个做点对点投递的。而我们的房间 id 是客户端给的 ——
 * 谁把 sessionid 填成别人的 socket.id（users-updated 会把全屋的 socketId 广播给每个成员，
 * 观众也拿得到），就等于把自己塞进了那个人的私有房间：接下来他「自己房间」里的
 * users-updated / data-message 全部会投到受害者那条连接上 —— 实测能远程 restart 别人的游戏、
 * 往别人的手柄里灌 sync-control、把别人的成员表整个换掉。加个前缀，两套名字空间就分开了。
 */
const roomKey = (roomId) => `r:${roomId}`
/** 单个连接每秒最多转发几条 webrtc-signal。访客只和房主握手，一次协商十几条 ICE 候选顶天 */
const SIGNALS_PER_SEC_GUEST = 40
/** 房主要和每个成员各握一次手，接手换房主时十几个人同时重连，放宽 */
const SIGNALS_PER_SEC_HOST = 300
/** 信令不只限条数：每条允许 128 KiB 时，40 条/秒仍可把房主推到约 5 MiB/s 入站。 */
const SIGNAL_BYTES_PER_SEC_GUEST = 64 * 1024
const SIGNAL_BYTES_BURST_GUEST = 128 * 1024
/** 房主需在多人同时加入时一次发多份 SDP，保留更大的首轮协商突发额度。 */
const SIGNAL_BYTES_PER_SEC_HOST = 512 * 1024
const SIGNAL_BYTES_BURST_HOST = 1024 * 1024
/** requestRenegotiate 会让房主关掉并重建那条 PeerConnection（重新采集、重新协商），引擎自己最快 2.5 秒一次 */
const RENEGOTIATE_PER_10S = 5

/** 单调时钟令牌桶：固定窗口在秒边界能瞬间放行两倍消息，弱网突发也需要一个明确上限。 */
function takeNetplayBudget(bucket, cost, ratePerSecond, burst, now) {
  if (!bucket.initialized) {
    bucket.tokens = burst
    bucket.updatedAt = now
    bucket.initialized = true
  } else {
    const elapsed = Math.max(0, now - bucket.updatedAt) / 1000
    bucket.tokens = Math.min(burst, bucket.tokens + elapsed * ratePerSecond)
    bucket.updatedAt = now
  }
  if (cost > bucket.tokens) return false
  bucket.tokens -= cost
  return true
}
/**
 * 存档托管的内存预算。单份最大 12MB × 500 个房间 = 6GB，够把一台小机器打挂。
 * 全局一个总量，每个 IP 一个小额度（一个人正常只开一间房）。超了回 507，前端静默跳过这一轮。
 */
const STATE_BUDGET_BYTES = envNumber('NETPLAY_STATE_BUDGET_BYTES', 256 * 1024 * 1024, { max: 1024 * 1024 * 1024 })
const STATE_PER_IP_BYTES = envNumber('NETPLAY_STATE_PER_IP_BYTES', 32 * 1024 * 1024, { max: 256 * 1024 * 1024 })
/**
 * 同一 IP 在同一个房间里最多几个成员。
 * 观众位一共 12 个，每个都是房主那边的一路 WebRTC 上行 —— 一个人开 12 条连接进来当观众，
 * 既把位子占光，又把房主的家宽上行打满，正在玩的人全部卡死。0 = 不限。
 * 每次调用现读 env：测试里所有连接都来自 127.0.0.1，需要能在运行中开关。
 */
let maxMembersRaw = Symbol('unset')
let maxMembersValue = 4
const maxMembersPerIp = () => {
  const raw = process.env.NETPLAY_MAX_MEMBERS_PER_IP
  // 测试会在同一进程里切换此项；按原始值缓存，避免错误配置在每次 join 时刷日志。
  if (raw !== maxMembersRaw) {
    maxMembersRaw = raw
    maxMembersValue = envNumberOrZero('NETPLAY_MAX_MEMBERS_PER_IP', 4, { max: 64 })
  }
  return maxMembersValue
}

/** roomId(sessionid) -> room */
const rooms = new Map()
/** socket.id -> roomId */
const socketRoom = new Map()
/** 旧 roomId -> 新 roomId（房主迁移后，让老邀请链接继续有效） */
const aliases = new Map()
/** /migrate 成功后短期保留回执：响应丢失时同一组令牌重试仍应返回成功。 */
const completedMigrations = new Map()
const tokenDigest = (token) => createHash('sha256').update(token).digest('hex')
/** SSE 订阅者：{ res, watch }。房间有任何变化就推给他们，取代前端的轮询 */
const watchers = new Set()
/** /netplay 命名空间。destroyRoom 要靠它把残留的连接请出 socket.io 房间 */
let nspRef = null

/**
 * 房间有变化时推给所有 SSE 订阅者。
 * 前端原来是「房间列表每 6 秒轮询 + 在房间里时每 2.5 秒查自己的房间」——
 * 侧边栏在每个页面都挂着，等于每个在线访客持续打请求。改成推送后平时零请求，
 * 换房主、满员这些变化也立刻可见。同一轮的多次变化会合并成一次推送。
 */
let notifyTimer = null
function notifyRooms() {
  if (notifyTimer || watchers.size === 0) return
  notifyTimer = setTimeout(() => {
    notifyTimer = null
    // SSE 是匿名的（EventSource 带不了 Authorization，§2.23），成人房一律不进这条流；
    // 通过年龄门的登录用户由前端改走带 JWT 的 /api/netplay/rooms 轮询拿到它们。
    const list = netplayRooms()
    const payload = `event: rooms\ndata: ${JSON.stringify(list)}\n\n`
    for (const w of watchers) {
      try {
        if (!sseWrite(w.res, payload)) {
          watchers.delete(w)
          continue
        }
        if (w.watch && !sseWrite(w.res, roomEvent(w.watch))) watchers.delete(w)
      } catch {
        watchers.delete(w)
      }
    }
  }, 120)
  notifyTimer.unref?.()
}

/** 单个房间的 SSE 事件：顺着别名解析，房间没了就发 gone */
function roomEvent(askedId) {
  const room = getRoom(askedId)
  if (!room) return `event: room-gone\ndata: ${JSON.stringify({ roomId: askedId })}\n\n`
  /*
    成人房的详情（成员昵称、地区）不能发给匿名的 SSE 订阅者；但也绝不能回 room-gone ——
    房间里的玩家自己也在订阅它，收到 gone 会以为房主走了。改发一个不带内容的 room-restricted，
    新前端据此换成带 JWT 的轮询（services/netplay.ts 的 watchNetplayRoom）；老前端不认识这个事件，
    只是收不到更新。
  */
  if (room.adult) return `event: room-restricted\ndata: ${JSON.stringify({ roomId: askedId })}\n\n`
  const out = detailedRoom(room)
  if (room.id !== askedId) out.migratedTo = room.id
  return `event: room\ndata: ${JSON.stringify(out)}\n\n`
}

const str = (v, max = 120) => (typeof v === 'string' ? v.trim().slice(0, max) : '')

/** 顺着别名链找到房间当前真正的 id */
export function resolveRoomId(roomId, depth = 0) {
  const next = aliases.get(roomId)
  if (!next || depth > 8) return roomId
  return resolveRoomId(next, depth + 1)
}

function getRoom(roomId) {
  return rooms.get(resolveRoomId(roomId))
}

function publicRoom(room) {
  return {
    // 这是 EmulatorJS 自带菜单读的结构，current 必须是「占手柄位的人数」，
    // 否则观众一多它就以为房间满了、不让人加入
    room_name: room.roomName,
    current: playerCount(room),
    max: room.maxPlayers,
    hasPassword: Boolean(room.password),
  }
}

/** 侧边栏 / 房间页用的结构（和 cloud-game 的 /api/rooms 对齐，方便合并展示） */
/** 取某个成员当前的名片快照；老连接或者异常情况下退回全未知，不能让列表 500 */
function presenceOf(u) {
  try {
    return typeof u?.presence === 'function' ? u.presence() : UNKNOWN_PRESENCE
  } catch {
    return UNKNOWN_PRESENCE
  }
}

function detailedRoom(room) {
  const users = [...room.users.values()]
  const owner = users.find((u) => u.userid === room.ownerUserId) ?? users[0]
  return {
    roomId: room.id,
    gameId: room.gameId,
    roomName: room.roomName,
    createdAt: room.createdAt,
    host: owner ? { nickname: str(owner.player_name, MAX_NAME_LEN) || 'Player' } : null,
    /** 房主的设备 / 地区 / 网络，房间卡片上那三个格子。见 presence.js */
    presence: owner ? presenceOf(owner) : UNKNOWN_PRESENCE,
    players: playerCount(room),
    max: room.maxPlayers,
    // 观众：只看不操作。房间列表 / 直播列表用它显示「N 人在看」
    spectators: spectatorCount(room),
    maxSpectators: MAX_SPECTATORS,
    hasPassword: Boolean(room.password),
    members: users.map((u) => ({
      nickname: str(u.player_name, MAX_NAME_LEN) || 'Player',
      host: u.userid === room.ownerUserId,
      role: u.role === 'spectator' ? 'spectator' : 'player',
      presence: presenceOf(u),
    })),
    kind: 'p2p',
    // 房主迁移相关：客户端靠这几个字段决定「我要不要接手」「该去哪个新房间」
    awaitingHost: Boolean(room.awaitingHost),
    nextHostUserId: room.nextHostUserId ?? null,
    /** 被选中的人已经认领、正在重开房间（这段时间房间可能一个成员都没有，但不能散） */
    claimed: Boolean(room.claim),
    hasState: Boolean(room.state),
    migratedTo: null,
  }
}

/**
 * 公开的 P2P 房间快照。站内 `/api/netplay/rooms` 与开放平台必须读同一份内存表，
 * 否则一边显示房间、另一边查不到，而且进程重启前都不会自愈。
 */
export function netplayRooms({ gameId, includeAdult = false } = {}) {
  /*
    includeAdult 默认 false（同 live.js 的 liveRooms）：开放平台和以后新加的调用方忘了鉴权时，
    成人游戏的联机房也不会漏出去。只有 HTTP 层已经核实年龄的请求才显式传 true。
  */
  return [...rooms.values()]
    .filter((room) => includeAdult || !room.adult)
    .filter((room) => gameId === undefined || String(room.gameId) === String(gameId))
    .map(detailedRoom)
    .sort((a, b) => b.createdAt - a.createdAt)
}

/** 只有成人游戏的房间。调用方必须已经核实年龄（见 /api/netplay/rooms?scope=adult）。 */
export function netplayAdultRooms() {
  return [...rooms.values()]
    .filter((room) => room.adult)
    .map(detailedRoom)
    .sort((a, b) => b.createdAt - a.createdAt)
}

/** 单个公开房间；顺着房主迁移留下的别名查，老邀请链接仍然有效。 */
export function netplayRoom(roomId, { includeAdult = false } = {}) {
  const asked = str(roomId, 64)
  const room = getRoom(asked)
  if (!room || (room.adult && !includeAdult)) return null
  const out = detailedRoom(room)
  if (room.id !== asked) out.migratedTo = room.id
  return out
}

/** 广播给房间成员的用户表。令牌要摘掉——那是各人自己的凭证，不能广播 */
/** 房间里的玩家数（占手柄位的那些）。没标角色的一律算玩家，兼容老客户端 */
function playerCount(room) {
  let n = 0
  for (const [, u] of room.users) if (u.role !== 'spectator') n++
  return n
}

function spectatorCount(room) {
  let n = 0
  for (const [, u] of room.users) if (u.role === 'spectator') n++
  return n
}

/**
 * 广播给房间里每个人的成员表。
 *
 * ⚠️ 顺序有含义：EmulatorJS 的 `getUserIndex()` 就是拿
 * `Object.keys(this.players).indexOf(myId)` 当手柄号用的。
 * 我们放观众进来之后，房间人数会超过 maxPlayers —— 如果按加入顺序排，
 * 「第 3 个进来的人后来上场当玩家」拿到的手柄号就是 2，而双人游戏根本没有 3P，
 * 他的按键会被塞进一个不存在的手柄位。
 *
 * 所以这里**玩家排前面、观众排后面**（各自内部保持加入顺序）：
 * 玩家的下标就永远落在 0..maxPlayers-1 里。
 */
function usersPayload(room) {
  const out = {}
  // presence 也要摘掉：它是个函数（取快照用），塞进 users-updated 只会变成
  // 一个空对象跟着广播给 EmulatorJS，白占带宽；房间列表那边自己会调它
  const strip = (u) => {
    const { token: _t, presence: _p, ip: _ip, ...rest } = u
    return rest
  }
  for (const [userid, u] of room.users) if (u.role !== 'spectator') out[userid] = strip(u)
  for (const [userid, u] of room.users) if (u.role === 'spectator') out[userid] = strip(u)
  return out
}

/**
 * 房间令牌。
 * 以前上传存档、接手房主用 `userid` 判断身份，而 userid 是客户端自己填的，
 * 还随 users-updated 广播给房间里每个人 —— 任何访客都能拿房主的 userid 覆盖存档，
 * 或者冒充「被选中的接班人」把房间接走。改成服务端随机发令牌，单独发给本人。
 */
function issueToken(room, userid, socket) {
  const token = randomBytes(24).toString('base64url')
  const u = room.users.get(userid)
  if (u) u.token = token
  socket.emit('room-token', { roomId: room.id, userid, token })
  return token
}

/** 校验令牌属于该房间的某个成员 */
function memberByToken(room, token) {
  if (!token) return null
  for (const [, u] of room.users) if (u.token && u.token === token) return u
  return null
}

/** 直播弹幕只放真正占手柄位的联机成员进来，观众席仍走原来的观看通道。 */
export function isNetplayPlayer(roomId, token) {
  const room = getRoom(str(roomId, 64))
  const member = room && memberByToken(room, str(token, 64))
  return Boolean(member && member.role !== 'spectator')
}

/**
 * 撤掉一条上场申请：清定时器，必要时通知申请人（结果）和房主（收起卡片）。
 * @param {'rejected' | 'timeout' | 'gone' | null} reason null = 已经批准、调用方自己发结果
 */
function dropSeatRequest(nsp, room, userid, reason) {
  const req = room.seatRequests?.get(userid)
  if (!req) return
  clearTimeout(req.timer)
  room.seatRequests.delete(userid)
  if (reason && reason !== 'gone') {
    room.seatCooldown ??= new Map()
    room.seatCooldown.set(userid, Date.now() + SEAT_REQUEST_COOLDOWN_MS)
  }
  if (!nsp) return
  if (room.ownerSocketId) nsp.to(room.ownerSocketId).emit('seat-request-cancel', { userid })
  if (reason && reason !== 'gone' && req.socketId) nsp.to(req.socketId).emit('seat-decision', { approved: false, reason })
}

/** 房间散了 / 换房主：所有挂着的申请一并作废（新房主没见过那些卡片） */
function dropAllSeatRequests(nsp, room, reason) {
  for (const userid of [...(room.seatRequests?.keys() ?? [])]) dropSeatRequest(nsp, room, userid, reason)
}

function destroyRoom(room) {
  dropAllSeatRequests(null, room, 'gone')
  if (room.graceTimer) clearTimeout(room.graceTimer)
  if (room.claimTimer) clearTimeout(room.claimTimer)
  room.claim = null
  for (const [, u] of room.users) socketRoom.delete(u.socketId)
  rooms.delete(room.id)
  /**
   * 还连着的成员（宽限期到了没人接手时，访客都还在线）必须一并请出 socket.io 房间。
   * 不然他们的连接会一直留在那个名字下：房间 id 是公开出现过的（列表、邀请链接），
   * 谁再用同一个 id 开一间新房，users-updated / data-message 就会照样投给这些老成员 ——
   * 实测能把一个已经散场的访客的成员表换掉、给他发 restart。
   */
  nspRef?.socketsLeave(roomKey(room.id))
  room.state = null
  // 房间彻底没了，指向它的别名也没意义了
  for (const [from, to] of aliases) if (to === room.id || from === room.id) aliases.delete(from)
  notifyRooms()
}

/**
 * 房主掉线：不立刻解散，选出下一位房主并保留 60 秒。
 * 剩下的人靠轮询 /api/netplay/rooms/:id 看到 awaitingHost 与 nextHostUserId。
 */
function beginHostMigration(nsp, room) {
  dropAllSeatRequests(nsp, room, 'timeout')
  if (room.users.size === 0) {
    destroyRoom(room)
    return
  }
  room.awaitingHost = true
  room.ownerSocketId = null
  room.migrationStartedAt = Date.now()
  room.claim = null

  // 候选名单：优先玩家，观众排在最后 —— 观众是主动选择「只看」的，让他接手不合适，
  // 但实在只剩观众了还是要问（总比这局直接散掉强）。同类里按加入顺序（Map 保留插入顺序）。
  const buildCandidates = () => {
    const all = [...room.users.values()]
    return [
      ...all.filter((u) => u.role !== 'spectator'),
      ...all.filter((u) => u.role === 'spectator'),
    ].map((u) => u.userid)
  }
  room.candidates = buildCandidates()

  /**
   * 问下一位接手。
   *
   * 每位有 CLAIM_MS 的时间响应，没动静就顺延给下一位，直到有人接手、名单问完、
   * 或者总时长超过宽限期。这是「游戏不因房主掉线而结束」的关键 ——
   * 只问一个人的话，那个人不在状态整局就没了。
   */
  const offerNext = () => {
    if (rooms.get(room.id) !== room || !room.awaitingHost) return
    // 已经有人认领了：轮询暂停，等他接完（或者认领窗口过期后由 claimTimer 再来叫醒）
    if (room.claim) return

    // 中途离开房间的人要从名单里剔掉
    while (room.candidates.length && !room.users.has(room.candidates[0])) room.candidates.shift()

    if (Date.now() - room.migrationStartedAt >= HOST_GRACE_MS) {
      // 宽限期到了都没人接，这局才真的结束
      nsp.to(roomKey(room.id)).emit('data-message', { 'host-left': true })
      destroyRoom(room)
      return
    }
    if (!room.candidates.length) {
      // 一轮问下来没人接：只要还在宽限期内就重新问一轮。
      // 接手要下载存档、加载核心，慢的人一轮 CLAIM_MS 未必够 ——
      // 问一遍就散掉的话，只有一个访客的房间反而比不轮询时更容易死。
      room.candidates = buildCandidates()
      if (!room.candidates.length) {
        // 屋里真的一个人都不剩了
        destroyRoom(room)
        return
      }
    }

    room.nextHostUserId = room.candidates[0]
    nsp.to(roomKey(room.id)).emit('data-message', {
      'host-migrating': { roomId: room.id, nextHost: room.nextHostUserId },
    })
    nsp.to(roomKey(room.id)).emit('users-updated', usersPayload(room))
    notifyRooms()

    if (room.graceTimer) clearTimeout(room.graceTimer)
    const left = HOST_GRACE_MS - (Date.now() - room.migrationStartedAt)
    room.graceTimer = setTimeout(() => {
      room.candidates.shift() // 这位没接手，换下一位
      offerNext()
      // 下次问的间隔：正常是 CLAIM_MS，但不能超过剩余的宽限期，
      // 否则宽限期设得很短时（测试里会设成几百毫秒）会拖过头。下限 200ms 防止空转。
    }, Math.max(200, Math.min(CLAIM_MS, left)))
    room.graceTimer.unref?.()
  }

  room.offerNext = offerNext
  offerNext()
}

function removeSocket(socket, nsp) {
  const roomId = socketRoom.get(socket.id)
  if (!roomId) return
  socketRoom.delete(socket.id)
  const room = rooms.get(roomId)
  if (!room) return

  const wasHost = room.ownerSocketId === socket.id
  for (const [userid, u] of room.users) {
    if (u.socketId !== socket.id) continue
    room.users.delete(userid)
    // 申请人走了：房主那张卡片要收起来
    dropSeatRequest(wasHost ? null : nsp, room, userid, 'gone')
  }
  socket.leave(roomKey(roomId))

  if (room.users.size === 0) {
    // 认领人重新挂载引擎时旧连接必断，屋里可能一时一个人都没有 —— 这时不能散，
    // 他马上就要带着新房间来 /migrate。窗口到了没来，claimTimer 会收拾
    if (room.awaitingHost && room.claim) {
      notifyRooms()
      return
    }
    destroyRoom(room)
    return
  }
  if (wasHost) {
    beginHostMigration(nsp, room)
    return
  }
  nsp.to(roomKey(roomId)).emit('users-updated', usersPayload(room))
  notifyRooms()
}

/** 这个连接的真实 IP（经反代时取 XFF 最后一段，见 presence.js） */
function socketIp(socket) {
  try {
    return clientIpFrom(socket?.handshake?.address, socket?.handshake?.headers || {})
  } catch {
    return ''
  }
}

/** 房间的 game_id：引擎给的是数字（EJS_gameID）；别的类型收成短字串，对象之类一律丢 */
function gameIdOf(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  return str(v, 64) || null
}

/**
 * 成员记录里只留引擎会读的几个字段。
 *
 * extra 整个是客户端给的，128KB 以内什么都能塞；以前它原样存进成员表、又随 users-updated
 * 广播给屋里每个人（每次进出、换角色都全量重发）—— 一个成员塞 100KB 垃圾就是对全屋的放大攻击，
 * 放进 game_id 的话还会顺着房间列表推给全站每个开着侧边栏的人。
 * EmulatorJS 从 players[id] 里只读 player_name 和 socketId（见 emulator.min.js 的 users-updated 处理），
 * 我们自己的适配器读 role；其余字段谁都不看。⚠️ 升级引擎后要重新对一遍这张表。
 */
function pickExtra(extra, userid, sessionid) {
  return {
    domain: str(extra.domain, 200),
    game_id: gameIdOf(extra.game_id),
    room_name: str(extra.room_name, 60),
    player_name: str(extra.player_name, MAX_NAME_LEN),
    userid,
    sessionid,
  }
}

/**
 * 一条 sync-control 的形状对不对：connected_input 得是数组，帧号得是 0..2^31 的整数；
 * EmulatorJS 会把输入帧钳进房主当前帧窗口，不能直接把客户端帧号作为对象键。
 */
function validSync(e) {
  if (!Array.isArray(e?.connected_input) || e.connected_input.length !== 3) return false
  const [player, index, value] = e.connected_input
  // 原样喂给核心的三个参数必须是有限数字；仅验帧号的话畸形数组会进入房主的模拟器。
  if (!Number.isInteger(player) || player < 0 || player >= MAX_PLAYERS || !Number.isInteger(index) || index < 0 || index > 63) return false
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 32768) return false
  const f = typeof e.frame === 'number' ? e.frame : typeof e.frame === 'string' && /^\d+$/.test(e.frame) ? Number(e.frame) : NaN
  return Number.isInteger(f) && f >= 0 && f < 2 ** 31
}

/** 发送者在手柄位里的下标：和 usersPayload 的顺序一致（玩家在前、按加入顺序），观众是 -1 */
function playerIndexOf(room, socketId) {
  let i = 0
  for (const [, u] of room.users) {
    if (u.role === 'spectator') continue
    if (u.socketId === socketId) return i
    i++
  }
  return -1
}

/**
 * 这次 HTTP 请求能不能看成人游戏的房间。
 * 走 auth.js 的 optionalUser（含 token_version 校验），封禁 / 未登录 / 没填生日 / 未满 18 岁都算不能。
 * 数据库抖了就当游客：房间列表是内存功能，不能因为查不了账号而 500。
 */
async function adultViewer(req, res) {
  if (!req.get('authorization')) return false
  try {
    await optionalUser(req, res, (e) => {
      if (e) console.error('[netplay] 解析登录态失败，按游客处理：', e)
    })
  } catch (e) {
    console.error('[netplay] 解析登录态失败，按游客处理：', e)
    return false
  }
  return canAccessAdultLive(req.user)
}

/**
 * 进成人房的那条 socket 是不是通过年龄门的登录用户。返回空串表示放行，否则是拒绝原因。
 * 结论按令牌缓存 30 秒（同 live.js 的 liveAccount），反复 join 不会每次都查库。
 */
async function netplayAdultAccessError(socket, extra, findUser) {
  const token = str(socket.handshake?.auth?.token, 512) || str(extra?.auth_token, 512)
  if (!token) return 'adult login required'
  const cached = socket.data?.netplayAdult
  if (cached?.token === token && Date.now() - cached.at < 30_000) return cached.error
  let user = null
  const payload = verifyToken(token)
  if (payload?.uid) {
    const found = await findUser('SELECT id, status, birth_date, token_version FROM users WHERE id = ?', [String(payload.uid)])
    if (found && (Number(payload.tv) || 0) === tokenVersionOf(found)) user = found
  }
  const error = adultLiveAccessError(user)
  if (socket.data) socket.data.netplayAdult = { token, at: Date.now(), error }
  return error
}

/**
 * 挂到已有的 http server 与 express app 上。
 * @param httpServer node http server（app.listen 返回的那个不行，要用 createServer(app)）
 * @param app express app
 * @param origins CORS 白名单，与主服务保持一致
 * @param options.resolveGamePolicy 测试可替换数据库查询；生产默认只认 games.players
 */
export function attachNetplay(
  httpServer,
  app,
  origins = ['*'],
  {
    resolveGamePolicy = resolveGameRoomPolicy,
    findUser = queryOne,
    inflateState = gunzipState,
    socketIoLimits = { maxConnections: SOCKET_IO_MAX_CONNECTIONS, maxPerIp: SOCKET_IO_MAX_CONNECTIONS_PER_IP },
  } = {},
) {
  const socketAdmission = createSocketIoAdmission(socketIoLimits)
  const io = new Server(httpServer, {
    // EmulatorJS 客户端用默认的 /socket.io 路径连接，并把 URL 里的 /netplay 当命名空间
    cors: {
      origin: origins.includes('*') ? true : origins,
      methods: ['GET', 'POST'],
    },
    // 顺带把 socket.io 客户端脚本也发出去：模拟器 iframe 需要全局的 io()
    serveClient: true,
    /**
     * 单条消息的体积上限（默认是 1MB）。
     *
     * data-message 是**房间内广播**：一个成员发 1MB，服务器就要往剩下十几个人身上
     * 各推一份，20 条/秒的限流之下等于一个人就能压出几百 MB/s 的上行 ——
     * 限流管的是条数，管不了体积。存档走的是 HTTP（POST /state），
     * 这条通道上最大的正常包是 SDP，几十 KB 顶天，128KB 已经很宽裕。
     * 在库这一层挡掉，比在每个 handler 里量一遍 JSON 便宜得多。
     */
    maxHttpBufferSize: envNumber('NETPLAY_MAX_MESSAGE_BYTES', 128 * 1024, { min: 1024, max: 1024 * 1024 }),
    /**
     * 默认 25 秒。心跳的往返时间正好是我们量「房主网络好不好」的尺子
     * （见 presence.js 的 trackRtt），25 秒意味着房间刚开出来的头半分钟
     * 网络格子只能显示未知。10 秒一个来回，一条连接每分钟多六个几十字节的包，
     * 换来的是列表里那个格子几乎一开就是准的。
     * 副作用：掉线判定也跟着变快（pingInterval + pingTimeout，45s → 30s），这是好事。
     */
    pingInterval: envNumber('SOCKET_PING_INTERVAL_MS', 10_000, { min: 1_000, max: 60_000 }),
    // 在 Socket.IO /live 也共用的 Engine.IO 首次握手处限额，别等到命名空间回调才分配长期连接。
    allowRequest: socketAdmission.allowRequest,
  })

  io.engine.on('connection', socketAdmission.onConnection)
  io.engine.on('connection_error', socketAdmission.onConnectionError)

  const nsp = io.of('/netplay')
  nspRef = nsp

  nsp.on('connection', (socket) => {
    // 客户端能在 ack 位置塞非函数值，同步 handler 抛错会打挂整个进程，见 socket-guard.js
    guardSocketArgs(socket)
    /**
     * 握手时就把设备和国家定下来，RTT 交给心跳持续更新。
     * 一条连接建一次就够 —— 同一个人开房、进房、换角色都复用这一张名片。
     */
    socket.data.presence = watchPresence(socket)

    socket.on('open-room', async (payload, ack) => {
      const extra = payload?.extra && typeof payload.extra === 'object' ? payload.extra : {}
      const roomId = str(extra.sessionid, 64)
      const userid = str(extra.userid, 64)
      if (!SAFE_ID.test(roomId) || !SAFE_ID.test(userid) || UNSAFE_OBJECT_IDS.has(roomId) || UNSAFE_OBJECT_IDS.has(userid)) return ack?.('bad request')
      if (isIndexLike(userid)) return ack?.('bad userid')
      const requestedGameId = gameIdOf(extra.game_id)
      if (requestedGameId === null) return ack?.('bad request')

      /**
       * 人数只认后台 games.players。maxPlayers 是 EmulatorJS 协议自带字段，旧版服务端直接信它，
       * 在控制台把 2 改成 4 就能绕过后台。game_slug 由我们的适配器补入，再与数字 game_id
       * 交叉核对，不能拿另一款四人游戏的 slug 给当前游戏套额度。
       */
      // 查库之前先挡掉「已在房间 / 正在开房」：否则一条 socket 每秒刷几千次 open-room，
      // 每次都排进 10 连接的 MySQL 池（队列无上限），全站 SSR / API 查询都被堵在后面。
      if (socketRoom.has(socket.id)) return ack?.('already in a room')
      if (socket.data.netplayOpening) return ack?.('room is opening')
      socket.data.netplayOpening = true
      let gamePolicy
      try {
        gamePolicy = await resolveGamePolicy({
          gameSlug: str(extra.game_slug, 160),
          gameId: requestedGameId,
          requestedMax: payload?.maxPlayers,
        })
      } catch (error) {
        console.error('[netplay] 读取游戏最大玩家数失败：', error)
        return ack?.('game lookup failed')
      } finally {
        socket.data.netplayOpening = false
      }
      // 查库期间连接可能已经断了：disconnect 那时 socketRoom 里还没有它，removeSocket 什么也清不掉。
      // 再往下建房就会留下一个房主永远不在、永远不会被回收的幽灵房，占着 MAX_ROOMS / 每 IP 名额。
      if (!socket.connected) return ack?.('disconnected')
      const authoritativeMax = normalizeGamePlayers(gamePolicy?.maxPlayers)
      if (!gamePolicy || authoritativeMax < 2) {
        return ack?.('game does not support multiplayer')
      }
      /*
        成人游戏：开房的人也要通过年龄门（§2.23）。只拦 join-room 不够 —— 未通过的人开出来的房，
        自己就是房主、能邀请任何人看画面。身份同 join-room，取握手 auth.token 或 extra.auth_token。
      */
      if (gamePolicy.adult) {
        socket.data.netplayOpening = true
        let accessError
        try {
          accessError = await netplayAdultAccessError(socket, extra, findUser)
        } catch (error) {
          console.error('[netplay] 成人房年龄校验失败：', error)
          accessError = 'adult check failed'
        } finally {
          socket.data.netplayOpening = false
        }
        if (accessError) return ack?.(accessError)
        if (!socket.connected) return ack?.('disconnected')
      }

      // 数据库查询是异步的；等待期间别的请求可能已经占了房间名或这个 socket。
      // 所有依赖当前内存状态的检查必须放在 await 之后重新做，才能避免并发开出两个同名房。
      // 别名也算占用：getRoom 先顺着别名解析，撞上别名的新房间谁也进不去
      if (rooms.has(roomId) || aliases.has(roomId)) return ack?.('room already exists')
      // 一个连接同时只能待在一个房间里，也就只能开一个房，否则一个脚本就能刷满
      if (socketRoom.has(socket.id)) return ack?.('already in a room')
      if (rooms.size >= MAX_ROOMS) return ack?.('server is full')
      const ip = socketIp(socket)
      if (ip && MAX_ROOMS_PER_IP > 0) {
        let mine = 0
        for (const r of rooms.values()) if (r.hostIp === ip) mine++
        if (mine >= MAX_ROOMS_PER_IP) return ack?.('too many rooms')
      }

      const room = {
        id: roomId,
        gameId: gamePolicy.gameId,
        gameSlug: gamePolicy.gameSlug,
        /** 内部权限位（库里 games.adult），不进任何列表输出；见 netplayRooms / join-room */
        adult: Boolean(gamePolicy.adult),
        domain: str(extra.domain, 200),
        roomName: str(extra.room_name, 60) || 'Room',
        maxPlayers: authoritativeMax,
        password: str(payload?.password, 60),
        ownerUserId: userid,
        ownerSocketId: socket.id,
        hostIp: ip,
        createdAt: Date.now(),
        users: new Map(),
        state: null,
        stateAt: 0,
        stateWriterDigest: '',
        stateRevision: 0,
        awaitingHost: false,
        nextHostUserId: null,
        graceTimer: null,
        /** 换房主时还没问过的候选名单（玩家优先、观众靠后） */
        candidates: [],
        /** 这一轮换房主开始的时间，用来卡总的宽限时长 */
        migrationStartedAt: 0,
        /** 被选中的人认领之后的凭证：{ userid, token, expiresAt }。见文件头「房主迁移」 */
        claim: null,
        claimTimer: null,
      }
      // presence 写在 ...extra 后面：extra 整个是客户端给的，它自己塞一个
      // presence 进来就等于自选国旗，必须由服务端的这一份覆盖掉
      room.users.set(userid, { ...pickExtra(extra, userid, roomId), socketId: socket.id, role: 'player', ip, presence: socket.data.presence })
      rooms.set(roomId, room)
      socketRoom.set(socket.id, roomId)
      socket.join(roomKey(roomId))

      ack?.(null)
      issueToken(room, userid, socket)
      nsp.to(roomKey(roomId)).emit('users-updated', usersPayload(room))
      notifyRooms()
    })

    socket.on('join-room', async (payload, ack) => {
      const extra = payload?.extra && typeof payload.extra === 'object' ? payload.extra : {}
      let room = getRoom(str(extra.sessionid, 64))
      const userid = str(extra.userid, 64)
      if (!room) return ack?.('room not found')
      /*
        成人游戏的房间：玩家和观众都要是通过年龄门的登录用户（§2.23，与直播同一条规则）。
        列表里藏起来不是权限边界 —— 房号在邀请链接里，脚本可以直接 join。
        身份来自 socket 握手的 auth.token，或 join-room 的 extra.auth_token（pickExtra 不会把它
        存进成员表、也不会广播）。查库期间这条连接可能断开、房间可能已经解散，回来后全部重新取。
      */
      if (room.adult) {
        if (socket.data.netplayJoining) return ack?.('room is opening')
        socket.data.netplayJoining = true
        let accessError
        try {
          accessError = await netplayAdultAccessError(socket, extra, findUser)
        } catch (error) {
          console.error('[netplay] 成人房年龄校验失败：', error)
          accessError = 'adult check failed'
        } finally {
          socket.data.netplayJoining = false
        }
        if (accessError) return ack?.(accessError)
        if (!socket.connected) return ack?.('disconnected')
        room = getRoom(str(extra.sessionid, 64))
        if (!room) return ack?.('room not found')
      }
      if (!SAFE_ID.test(userid) || UNSAFE_OBJECT_IDS.has(userid)) return ack?.('bad request')
      if (isIndexLike(userid)) return ack?.('bad userid')
      /**
       * 房间号不是游戏身份。旧实现只凭 roomId 放人：把邀请链接里的 slug 改成另一款游戏，
       * 仍会加入成功，访客却用另一套平台 / 键位解释房主的输入和画面；FNV32 偶遇碰撞时
       * 大厅也可能把两款游戏混在一起。数字 id 必须一致，新客户端还会补稳定 slug 再对一次。
       */
      const joinGameId = gameIdOf(extra.game_id)
      if (joinGameId === null || String(joinGameId) !== String(room.gameId)) return ack?.('room belongs to another game')
      const joinGameSlug = str(extra.game_slug, 160)
      if (joinGameSlug && joinGameSlug !== room.gameSlug) return ack?.('room belongs to another game')
      const joinDomain = str(extra.domain, 200)
      if (joinDomain && room.domain && joinDomain !== room.domain) return ack?.('room belongs to another domain')
      /**
       * ⚠️ userid 是**客户端自己填的**，而且随 users-updated 广播给屋里每个人。
       * 不挡重复的话，任何一个访客都能拿房主的 userid 再 join 一次 ——
       * `room.users.set(userid, …)` 会直接**覆盖**房主那条记录，于是：
       *
       *   · 服务端给他发一张绑着房主 userid 的令牌 → 他能覆盖房主的存档
       *     （POST /state 比对的是 `me.userid !== room.ownerUserId`，他过得去）；
       *   · 真房主的令牌从此 memberByToken 查不到 → 房主自己的进度托管全部 403，
       *     而且是静默失败，房主毫不知情；
       *   · 他再一断线，removeSocket 按 socketId 删掉的正是那条被顶掉的记录 →
       *     房主被"踢"出成员表，users-updated 一广播，别人就把到房主的连接拆了。
       *
       * 也就是整个房间被劫。userid 由 EmulatorJS 每次开房/进房现生成
       * （netplay 的 `this.playerID = t()`），正常撞车的概率可以忽略，直接拒。
       */
      if (room.users.has(userid)) return ack?.('userid taken')
      if (room.password && str(payload?.password, 60) !== room.password) return ack?.('wrong password')
      if (socketRoom.has(socket.id)) return ack?.('already in a room')
      // 正在换房主的房间先别放人进来，不然新来的会连到一个马上要消失的房主
      if (room.awaitingHost) return ack?.('room is changing host')

      // 手柄位满了不再把人拒之门外，改成让他当观众（只看不操作）。
      // 客户端也可以事后调 /role 主动把自己降成观众。
      // 观看链接 / 直播观众点「加入联机」时客户端会说明自己只看：要上场得走申请、房主同意
      const asSpectator = str(extra.role, 16) === 'spectator' || playerCount(room) >= room.maxPlayers
      if (asSpectator && spectatorCount(room) >= MAX_SPECTATORS) return ack?.('room is full')
      // 同一 IP 别把一屋的位子占光（见 maxMembersPerIp）。房主自己也算一个
      const ip = socketIp(socket)
      const cap = maxMembersPerIp()
      if (ip && cap > 0) {
        let same = 0
        for (const [, u] of room.users) if (u.ip === ip) same++
        if (same >= cap) return ack?.('too many players from your network')
      }

      room.users.set(userid, {
        ...pickExtra(extra, userid, room.id),
        socketId: socket.id,
        role: asSpectator ? 'spectator' : 'player',
        ip,
        presence: socket.data.presence, // 同 open-room：不能让 extra 覆盖它
      })
      socketRoom.set(socket.id, room.id)
      socket.join(roomKey(room.id))

      ack?.(null, usersPayload(room))
      issueToken(room, userid, socket)
      nsp.to(roomKey(room.id)).emit('users-updated', usersPayload(room))
      notifyRooms()
    })

    socket.on('leave-room', () => removeSocket(socket, nsp))
    socket.on('disconnect', () => removeSocket(socket, nsp))

    // 纯转发：把握手信息送给指定的那个 socket，并告诉对方是谁发的
    const signalCountBudget = { initialized: false, tokens: 0, updatedAt: 0 }
    const signalBytesBudget = { initialized: false, tokens: 0, updatedAt: 0 }
    const renegotiateBudget = { initialized: false, tokens: 0, updatedAt: 0 }
    socket.on('webrtc-signal', (data) => {
      if (!data || typeof data !== 'object' || Array.isArray(data)) return
      const target = str(data.target, 64)
      if (!target) return
      const roomId = socketRoom.get(socket.id)
      if (!roomId || socketRoom.get(target) !== roomId) return // 不允许跨房间发信令
      const room = rooms.get(roomId)
      if (!room) return
      // 星型拓扑：访客只和房主握手。访客之间互发 offer 没有任何正当用途，
      // 只会在对方那边凭空多出一条 PeerConnection
      const isHost = socket.id === room.ownerSocketId
      if (!isHost && target !== room.ownerSocketId) return
      /**
       * 限流。data-message 有 20 条/秒的闸，信令以前没有 —— 而信令是访客能直接
       * 打到房主浏览器上的通道：一条 offer 最大 128KB，不限的话一个访客就能让服务器
       * 往房主身上灌几十 MB/s；requestRenegotiate 更狠，每一条都让房主关掉重建那条
       * PeerConnection、重新采集画面。
       */
      const now = performance.now()
      const signalRate = isHost ? SIGNALS_PER_SEC_HOST : SIGNALS_PER_SEC_GUEST
      if (!takeNetplayBudget(signalCountBudget, 1, signalRate, signalRate, now)) return
      let signalBytes
      try {
        signalBytes = Buffer.byteLength(JSON.stringify(data), 'utf8')
      } catch {
        return
      }
      const byteRate = isHost ? SIGNAL_BYTES_PER_SEC_HOST : SIGNAL_BYTES_PER_SEC_GUEST
      const byteBurst = isHost ? SIGNAL_BYTES_BURST_HOST : SIGNAL_BYTES_BURST_GUEST
      if (!takeNetplayBudget(signalBytesBudget, signalBytes, byteRate, byteBurst, now)) return
      if (data.requestRenegotiate && !takeNetplayBudget(renegotiateBudget, 1, RENEGOTIATE_PER_10S / 10, RENEGOTIATE_PER_10S, now)) return
      nsp.to(target).emit('webrtc-signal', { ...data, sender: socket.id })
    })

    // 聊天 / 暂停 / 重开等：房间内广播
    let msgWindow = 0
    let msgCount = 0
    socket.on('data-message', (d) => {
      const roomId = socketRoom.get(socket.id)
      if (!roomId) return
      // 引擎的 dataMessage(t) 直接读 t.pause、t["sync-control"].forEach —— 传个 null、字串、
      // 数组过去，屋里每个人的引擎都在事件回调里抛 TypeError。协议里它只有「对象」一种形状
      if (!d || typeof d !== 'object' || Array.isArray(d)) return

      const now = Date.now()
      if (now - msgWindow > 1000) {
        msgWindow = now
        msgCount = 0
      }
      if (++msgCount > MSG_PER_SEC) return

      {
        const room = rooms.get(roomId)
        const isHost = Boolean(room) && socket.id === room.ownerSocketId
        let dirty = false
        for (const k of Object.keys(d)) {
          // 服务端保留的控制 key 一律摘掉，见 RESERVED_KEYS 的说明
          if (RESERVED_KEYS.has(k) || (!isHost && HOST_ONLY_KEYS.has(k))) {
            delete d[k]
            dirty = true
          }
        }
        /**
         * 按键同步：观众一个键都不许发；玩家只能发自己手柄位的键；房主不限手柄位，
         * 但形状同样要对（不是数组、帧号不合法的一律丢 —— 引擎那边 .forEach 会直接炸）。
         * connected_input[0] 是手柄号，房主那边照单全收塞进模拟器 —— 不拦的话
         * 任何访客都能替 1P 按键，观众也能操作游戏（客户端那层「掐断输入」只是自律）。
         * ⚠️ 这只管 socket.io 这条路；访客按键真正的主路是 WebRTC DataChannel，服务器看不见，
         * 由房主浏览器里的适配器守（见 emulatorjs.ts 的 guardInputChannel）。
         */
        if (room && 'sync-control' in d) {
          const raw = d['sync-control']
          const idx = isHost ? -1 : playerIndexOf(room, socket.id)
          const kept =
            !Array.isArray(raw) || (!isHost && idx < 0)
              ? []
              : raw.filter((e) => validSync(e) && (isHost || e.connected_input[0] === idx)).slice(0, MAX_SYNC_ENTRIES)
          if (!Array.isArray(raw) || kept.length !== raw.length) dirty = true
          if (kept.length) d['sync-control'] = kept
          else delete d['sync-control']
        }

        /**
         * 聊天：昵称由**服务端**填，正文限长。
         *
         * player_name 原来是发送方随便填的，而引擎直接把它显示成
         * 「<名字>: <内容>」—— 任何访客都能顶着房主的昵称说话。
         * from 同理（引擎拿它判断「这条是不是我自己发的」，冒充别人的 from
         * 可以让那个人自己看不见这条消息）。两样都换成服务端认得的那个人。
         */
        if (room && d['chat-message'] && typeof d['chat-message'] === 'object') {
          const me = [...room.users.values()].find((u) => u.socketId === socket.id)
          if (!me) {
            delete d['chat-message']
            dirty = true
          } else {
            const c = d['chat-message']
            d['chat-message'] = {
              player_name: str(me.player_name, 32) || 'Player',
              from: me.userid,
              to: str(c.to, 64) || 'all',
              message: str(c.message, MAX_CHAT_LEN),
            }
          }
        }
        if (dirty && Object.keys(d).length === 0) return
      }
      let messageBytes = 0
      try {
        messageBytes = Buffer.byteLength(JSON.stringify(d), 'utf8')
      } catch {
        return
      }
      if (messageBytes > MAX_DATA_MESSAGE_BYTES) return
      socket.to(roomKey(roomId)).emit('data-message', d)
    })
  })

  /** EmulatorJS 的房间列表接口（路径与返回结构由 netplay.js 的 getOpenRooms 决定，不能改） */
  app.get('/netplay/list', (req, res) => {
    const { domain, game_id: gameId } = req.query
    const out = {}
    for (const [id, room] of rooms) {
      if (room.awaitingHost) continue // 正在换房主，先别让人进来
      if (room.adult) continue // 引擎自带的列表请求带不了登录态，成人房一律不列（§2.23）
      if (domain && room.domain && room.domain !== domain) continue
      if (gameId !== undefined && String(room.gameId) !== String(gameId)) continue
      if (playerCount(room) >= room.maxPlayers) continue
      out[id] = publicRoom(room)
    }
    res.json(out)
  })

  /**
   * 房间变化的事件流（SSE）。取代前端的两处轮询。
   *   ?watch=<roomId>  额外订阅某个房间（顺着别名解析，换过房主也跟得上）
   * 用 SSE 不用 WebSocket：单向推送够用，浏览器自带断线重连，也不用再引依赖。
   */
  app.get('/api/netplay/events', (req, res) => {
    // 准入闸：爬虫直接拒、per-IP 与总量上限、最长存活时间。响应头也由它写。
    // 没有这道闸时爬虫会把这条流挂满源站，见 sseGuard.js 顶部那段病史。
    if (!admitSse(req, res)) return

    const watch = str(req.query.watch, 64)
    const w = { res, watch }
    watchers.add(w)

    const list = netplayRooms()
    if (!sseWrite(res, `event: rooms\ndata: ${JSON.stringify(list)}\n\n`)) {
      watchers.delete(w)
      return
    }
    if (watch && !sseWrite(res, roomEvent(watch))) {
      watchers.delete(w)
      return
    }

    const beat = setInterval(() => {
      try {
        // 走 sseWrite 而不是裸 res.write：读不动的客户端积压超限就断开，不能让心跳一直往缓冲里攒
        if (sseWrite(res, SSE_HEARTBEAT_FRAME)) return
      } catch {
        /* 下面统一清理 */
      }
      clearInterval(beat)
      watchers.delete(w)
    }, SSE_HEARTBEAT_MS)
    beat.unref?.()

    // 请求体完成不代表 EventSource 断开；监听响应侧才能保住长连接订阅。
    res.once('close', () => {
      clearInterval(beat)
      watchers.delete(w)
    })
  })

  /** 本站自己的房间列表（不按游戏过滤，侧边栏要显示所有正在玩的房间） */
  app.get('/api/netplay/rooms', async (req, res) => {
    // 带 JWT 且通过年龄门的登录用户才能看到成人游戏的房间；其余人（含 SSE）一律看不到
    res.set('Cache-Control', 'private, no-store')
    /*
      ?scope=adult：只要成人房。大厅里所有人都走匿名 SSE 拿公开房，本地判断「年满 18」的登录用户
      再额外发这一个带 JWT 的请求补上成人房（services/netplay.ts 的 refreshAdult），
      这样普通登录用户不再为了一个看不到的列表每 15 秒让服务端查一次库。没过年龄门的一律回空数组。
    */
    if (req.query.scope === 'adult') {
      if (!(await adultViewer(req, res))) return res.json([])
      return res.json(netplayAdultRooms())
    }
    res.json(netplayRooms({ includeAdult: await adultViewer(req, res) }))
  })

  /**
   * 单个房间。顺着别名走，所以房主迁移之后老邀请链接依然能查到房间；
   * 查到的房间 id 变了就在 migratedTo 里告诉客户端，让它跟过去。
   */
  app.get('/api/netplay/rooms/:roomId', async (req, res) => {
    res.set('Cache-Control', 'private, no-store')
    // 成人房对没通过年龄门的人和「不存在」一样回 404，不暴露房间是否存在
    const room = netplayRoom(req.params.roomId, { includeAdult: await adultViewer(req, res) })
    if (!room) return res.status(404).json({ error: 'room not found' })
    res.json(room)
  })

  /** 房主上传最新存档（只留一份）。房主掉线时交给新房主，让游戏能接着玩 */
  const authorizeNetplayStateUpload = (req, res, next) => {
    // 必须在 express.raw 读取二进制包体前校验令牌；否则匿名请求也能先占用 12 MiB 内存再收到 403。
    const room = getRoom(req.params.roomId)
    if (!room) return res.status(404).json({ error: 'room not found' })
    const token = str(req.get('x-netplay-token'), 64)
    const me = memberByToken(room, token)
    if (!me || me.userid !== room.ownerUserId) return res.status(403).json({ error: 'not the host' })
    const incomingRevision = parseNetplayStateRevision(req.get('x-netplay-state-revision'))
    if (!incomingRevision.valid) return res.status(400).json({ error: 'invalid state revision' })
    const writerDigest = tokenDigest(token)
    if (isStaleNetplayStateRevision(room, writerDigest, incomingRevision)) {
      return res.status(409).json({ error: 'stale state revision' })
    }
    res.locals.netplayStateUpload = { room, token, me, writerDigest, incomingRevision }
    next()
  }

  app.post(
    '/api/netplay/rooms/:roomId/state',
    authorizeNetplayStateUpload,
    express.raw({ type: () => true, limit: MAX_STATE_BYTES }),
    async (req, res) => {
      const { room, token, me, writerDigest, incomingRevision } = res.locals.netplayStateUpload
      const staleRevision = () => isStaleNetplayStateRevision(room, writerDigest, incomingRevision)
      // 包体可能在弱网上传很久；传完后先重验，避免解析期间房间已换主或令牌已撤销。
      if (getRoom(req.params.roomId) !== room) return res.status(409).json({ error: 'room changed' })
      if (memberByToken(room, token) !== me || me.userid !== room.ownerUserId) return res.status(403).json({ error: 'not the host' })
      if (staleRevision()) return res.status(409).json({ error: 'stale state revision' })
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) return res.status(400).json({ error: 'empty state' })
      if (req.body[0] === 0x1f && req.body[1] === 0x8b) {
        try {
          // 异步 zlib 不占住信令 / 房间迁移的事件循环。
          const expanded = await inflateState(req.body)
          if (expanded.length === 0) return res.status(400).json({ error: 'empty state' })
        } catch (error) {
          if (error?.code === 'ERR_BUFFER_TOO_LARGE') return res.status(413).json({ error: 'expanded state too large' })
          return res.status(400).json({ error: 'invalid gzip state' })
        }
      }
      // gzip 校验会 await；期间房间可能已经换主或迁移。必须在写入前重验身份和版本，
      // 否则旧房主的慢请求可能在新房主保存后晚到并覆盖最新进度。
      if (getRoom(req.params.roomId) !== room) return res.status(409).json({ error: 'room changed' })
      if (memberByToken(room, token) !== me || me.userid !== room.ownerUserId) return res.status(403).json({ error: 'not the host' })
      if (staleRevision()) return res.status(409).json({ error: 'stale state revision' })
      // 预算：见 STATE_BUDGET_BYTES。本房间已有的那份是要被替换掉的，不算在内
      let total = 0
      let sameIp = 0
      for (const r of rooms.values()) {
        if (r === room || !r.state) continue
        total += r.state.length
        if (room.hostIp && r.hostIp === room.hostIp) sameIp += r.state.length
      }
      if (total + req.body.length > STATE_BUDGET_BYTES || (room.hostIp && sameIp + req.body.length > STATE_PER_IP_BYTES)) {
        return res.status(507).json({ error: 'state storage full' })
      }
      room.state = req.body
      room.stateAt = Date.now()
      room.stateWriterDigest = writerDigest
      room.stateRevision = incomingRevision.revision
      res.json({ ok: true, bytes: room.state.length })
    },
  )

  /** 新房主取存档 */
  app.get('/api/netplay/rooms/:roomId/state', (req, res) => {
    const room = getRoom(req.params.roomId)
    if (!room?.state) return res.status(404).json({ error: 'no state' })
    /**
     * 存档是别人游戏进度的完整快照，**必须**是房间成员才能取。
     *
     * 这里以前是「没带令牌就放行」（给老前端留的过渡）—— 而房间 id 在
     * /api/netplay/rooms 上是公开列出来的，等于任何路人 curl 一下就能把
     * 别人正在玩的进度整份拖走。前端早就每次都带令牌了
     * （EmulatorPlayer 调 downloadState 时传的是 `claim || roomTokenRef.current`），
     * 过渡期结束，收紧成强制。
     */
    // 只认请求头。以前还收 ?t= 查询串 —— 令牌会进访问日志、Referer 和浏览器历史；
    // 前端（services/netplay.ts 的 downloadState）一直走的是 x-netplay-token 头，查询串已无调用方。
    const token = str(req.get('x-netplay-token'), 64)
    // 认领令牌也行：认领人重新挂载引擎之后已经不是成员了，但存档正是这时候要
    const claimed = Boolean(token) && room.claim?.token === token
    if (!token || (!claimed && !memberByToken(room, token))) return res.status(403).json({ error: 'not a member' })
    res.set('Cache-Control', 'no-store')
    res.set('Content-Type', 'application/octet-stream')
    res.set('X-State-Age', String(Date.now() - room.stateAt))
    res.send(room.state)
  })

  /**
   * 切换自己的角色。observer ↔ player。
   * 用成员令牌鉴权 —— 和上传存档同一套，别人改不了你的角色，你也改不了别人的。
   */
  app.post('/api/netplay/rooms/:roomId/role', express.json(), (req, res) => {
    const room = getRoom(req.params.roomId)
    if (!room) return res.status(404).json({ error: 'room not found' })
    const me = memberByToken(room, str(req.get('x-netplay-token'), 64) || str(req.body?.token, 64))
    if (!me) return res.status(403).json({ error: 'not a member' })

    const want = req.body?.role === 'spectator' ? 'spectator' : 'player'
    if (want === me.role) return res.json({ ok: true, role: want })

    if (want === 'player') {
      // 想上场：得有空手柄位
      if (playerCount(room) >= room.maxPlayers) return res.status(409).json({ error: 'no free player slot' })
      /*
        观众上场要房主点头（2026-11-14）。以前观众点一下就直接占了 2P，房主正在打的局里
        突然多出一个陌生人的按键。现在挂一条申请，房主那边弹 15 秒不挡操作的卡片，
        同意才真的改角色（见 /seat-decision），到点没答复就当拒绝。
      */
      if (me.userid !== room.ownerUserId) {
        if (room.awaitingHost) return res.status(409).json({ error: 'room is changing host' })
        room.seatRequests ??= new Map()
        const pending = room.seatRequests.get(me.userid)
        if (pending) return res.status(202).json({ ok: true, pending: true, expiresIn: Math.max(0, pending.expiresAt - Date.now()) })
        const cooldown = room.seatCooldown?.get(me.userid) ?? 0
        if (cooldown > Date.now()) return res.status(429).json({ error: 'seat request cooldown', retryAfter: Math.ceil((cooldown - Date.now()) / 1000) })
        if (room.seatRequests.size >= MAX_SPECTATORS) return res.status(429).json({ error: 'too many seat requests' })
        const expiresAt = Date.now() + SEAT_REQUEST_MS
        room.seatRequests.set(me.userid, {
          socketId: me.socketId,
          expiresAt,
          timer: setTimeout(() => dropSeatRequest(nsp, room, me.userid, 'timeout'), SEAT_REQUEST_MS),
        })
        if (room.ownerSocketId) {
          nsp.to(room.ownerSocketId).emit('seat-request', { userid: me.userid, name: me.player_name || '', expiresIn: SEAT_REQUEST_MS })
        }
        return res.status(202).json({ ok: true, pending: true, expiresIn: SEAT_REQUEST_MS })
      }
    } else {
      // 想下场看：房主不能把自己变成观众 —— 游戏就跑在他机器上
      if (me.userid === room.ownerUserId) return res.status(409).json({ error: 'the host cannot spectate' })
      if (spectatorCount(room) >= MAX_SPECTATORS) return res.status(409).json({ error: 'too many spectators' })
    }

    // 自己退回观众席时，挂着的申请没意义了
    if (want === 'spectator') dropSeatRequest(nsp, room, me.userid, 'gone')
    me.role = want
    if (want === 'player') {
      /**
       * 上场的人要排到玩家组的**末尾**，不能就地改 role。
       *
       * usersPayload 里玩家按 Map 的插入顺序排，而 EmulatorJS 拿这个顺序当手柄号
       * （`getUserIndex()` = `Object.keys(players).indexOf(myId)`）。一个**先加入**的观众
       * 就地转成玩家，会插到现有玩家前面，把别人的手柄号整体往后挤 ——
       * 正在玩的人按键会突然跑到另一个手柄位上，双人游戏里干脆挤到不存在的 3P，
       * 按键直接没反应。删掉再塞回去就是移到 Map 末尾，现有玩家的下标一个都不动。
       */
      room.users.delete(me.userid)
      room.users.set(me.userid, me)
    }
    nsp.to(roomKey(room.id)).emit('users-updated', usersPayload(room))
    notifyRooms()
    res.json({ ok: true, role: want })
  })

  /**
   * 房主答复一条上场申请。只认房主的令牌；批准时再核一次空位（等待的 15 秒里可能有人直接进房占了）。
   * 上场的人照 /role 的规矩排到玩家组末尾，现有玩家的手柄号不动。
   */
  app.post('/api/netplay/rooms/:roomId/seat-decision', express.json(), (req, res) => {
    const room = getRoom(req.params.roomId)
    if (!room) return res.status(404).json({ error: 'room not found' })
    const me = memberByToken(room, str(req.get('x-netplay-token'), 64) || str(req.body?.token, 64))
    if (!me) return res.status(403).json({ error: 'not a member' })
    if (me.userid !== room.ownerUserId) return res.status(403).json({ error: 'only the host can decide' })
    const userid = str(req.body?.userid, 64)
    const pending = userid ? room.seatRequests?.get(userid) : undefined
    if (!pending) return res.status(404).json({ error: 'no such request' })
    const approve = req.body?.approve === true
    const target = room.users.get(userid)
    if (!approve || !target || target.role !== 'spectator') {
      dropSeatRequest(nsp, room, userid, target ? 'rejected' : 'gone')
      return res.json({ ok: true, approved: false })
    }
    if (playerCount(room) >= room.maxPlayers) {
      dropSeatRequest(nsp, room, userid, 'rejected')
      return res.status(409).json({ error: 'no free player slot' })
    }
    dropSeatRequest(nsp, room, userid, null)
    target.role = 'player'
    room.users.delete(userid)
    room.users.set(userid, target)
    nsp.to(target.socketId).emit('seat-decision', { approved: true })
    nsp.to(roomKey(room.id)).emit('users-updated', usersPayload(room))
    notifyRooms()
    res.json({ ok: true, approved: true })
  })

  /**
   * 认领：被选中的人说「我来接」。
   *
   * 为什么要多这一步：接手必须重新挂载引擎，旧连接在那一刻必断。以前没有这步，
   * 双人房里唯一的访客一断，房间就被当成「没人了」当场解散，/migrate 回 409，
   * 老邀请链接跟着死；多人房里则是 8 秒后轮到下一位，两个人同时在接，开出两个房。
   * 认领之后：轮询暂停、断线不散场、存档可以凭认领令牌下载，直到 /migrate 或窗口过期。
   */
  app.post('/api/netplay/rooms/:roomId/claim', express.json(), (req, res) => {
    const room = getRoom(req.params.roomId)
    if (!room) return res.status(404).json({ error: 'room not found' })
    if (!room.awaitingHost) return res.status(409).json({ error: 'room is not awaiting a host' })
    const me = memberByToken(room, str(req.get('x-netplay-token'), 64) || str(req.body?.token, 64))
    if (!me) return res.status(403).json({ error: 'not a member' })
    if (me.userid !== room.nextHostUserId) return res.status(403).json({ error: 'not the elected host' })
    if (room.claim && room.claim.userid !== me.userid) return res.status(409).json({ error: 'already claimed' })

    // 同一个认领人重试时沿用原令牌和截止时间。否则他每隔几十秒再 POST 一次，
    // 就能反复把 60 秒窗口续满，房间永久停在「等待新房主」且别人永远没机会接手。
    if (room.claim) return res.json({ ok: true, roomId: room.id, claimToken: room.claim.token, expiresIn: Math.max(0, room.claim.expiresAt - Date.now()) })

    if (room.graceTimer) clearTimeout(room.graceTimer)
    if (room.claimTimer) clearTimeout(room.claimTimer)
    room.claim = { userid: me.userid, token: randomBytes(24).toString('base64url'), startedAt: Date.now(), expiresAt: Date.now() + CLAIM_WINDOW_MS }
    room.claimTimer = setTimeout(() => {
      if (rooms.get(room.id) !== room || !room.claim) return
      // 认领了却没接完：作废，屋里没人就散，还有人就接着往下问
      /**
       * ⚠️ 认领占用的时间不能算进宽限期。
       *
       * CLAIM_WINDOW_MS 默认 60s 而 HOST_GRACE_MS 默认 30s —— 等认领窗口过期，
       * `offerNext()` 开头那句 `Date.now() - migrationStartedAt >= HOST_GRACE_MS`
       * **必然**成立，于是不管屋里还坐着几个人，房间当场解散，
       * 名单上的下一位从来没被问过。实测：g1 认领后不接手，房间直接销毁，g2 一次都没轮到。
       *
       * 把起点往后推这一段，宽限期才是「找人接手」用掉的时间，
       * 而不是「等某一个人」用掉的时间。
       */
      room.migrationStartedAt += Date.now() - room.claim.startedAt
      room.claim = null
      if (room.users.size === 0) return destroyRoom(room)
      room.candidates = room.candidates.filter((id) => id !== me.userid)
      if (!room.candidates.length) room.candidates = [...room.users.keys()].filter((id) => id !== me.userid)
      room.offerNext?.()
    }, CLAIM_WINDOW_MS)
    room.claimTimer.unref?.()
    notifyRooms()
    res.json({ ok: true, roomId: room.id, claimToken: room.claim.token, expiresIn: CLAIM_WINDOW_MS })
  })

  /**
   * 接手：新房主已经用新的 roomId 开好房，这里把新旧接上。
   * 旧 id 变成别名（老邀请链接继续有效），存档也一并转移过去。
   *
   * 鉴权全靠令牌：认领令牌证明「我是被选中的那个人」，新房间的成员令牌证明「新房间是我开的」。
   * 以前看的是 body 里的 userId —— 那是客户端自己填的、还随 users-updated 广播给全屋，
   * 任何访客都能用被选中者的 userid 开个房，把整屋子人劫到自己那儿去。
   */
  app.post('/api/netplay/rooms/:roomId/migrate', express.json(), (req, res) => {
    const newRoomId = str(req.body?.newRoomId, 64)
    const claimToken = str(req.get('x-netplay-token'), 64) || str(req.body?.claimToken, 64)
    const newRoomToken = str(req.body?.newRoomToken, 64)
    const receipt = completedMigrations.get(req.params.roomId)
    if (receipt && newRoomId === receipt.newRoomId && claimToken && newRoomToken
      && tokenDigest(claimToken) === receipt.claimDigest && tokenDigest(newRoomToken) === receipt.newTokenDigest) {
      const linked = rooms.get(newRoomId)
      if (linked && aliases.get(req.params.roomId) === newRoomId && memberByToken(linked, newRoomToken)?.userid === linked.ownerUserId) {
        return res.json({ ok: true, roomId: newRoomId, alreadyMigrated: true })
      }
    }
    const oldRoom = rooms.get(resolveRoomId(req.params.roomId))
    const newRoom = rooms.get(newRoomId)

    if (!oldRoom || !oldRoom.awaitingHost) return res.status(409).json({ error: 'room is not awaiting a host' })
    if (!newRoom) return res.status(404).json({ error: 'new room not found' })
    if (newRoom === oldRoom) return res.status(400).json({ error: 'same room' })
    if (!claimToken || !oldRoom.claim || oldRoom.claim.token !== claimToken) return res.status(403).json({ error: 'not the elected host' })
    // 两张令牌都真的对，也不能把另一款游戏的房间嫁接到旧邀请链接上：
    // 访客会拿旧游戏 ROM 进入新房，画面与输入不同步，还会误以为是接管失败。
    if (newRoom.gameId !== oldRoom.gameId || newRoom.domain !== oldRoom.domain) return res.status(409).json({ error: 'different game' })
    const owner = memberByToken(newRoom, newRoomToken)
    if (!owner || owner.userid !== newRoom.ownerUserId) return res.status(403).json({ error: 'not the owner of the new room' })

    // 存档跟着走，方便下一次再迁移
    if (!newRoom.state && oldRoom.state) {
      newRoom.state = oldRoom.state
      newRoom.stateAt = oldRoom.stateAt
      newRoom.stateWriterDigest = oldRoom.stateWriterDigest || ''
      newRoom.stateRevision = Number.isSafeInteger(oldRoom.stateRevision) ? oldRoom.stateRevision : 0
    }
    newRoom.createdAt = oldRoom.createdAt

    if (oldRoom.graceTimer) clearTimeout(oldRoom.graceTimer)
    if (oldRoom.claimTimer) clearTimeout(oldRoom.claimTimer)
    oldRoom.claim = null
    // 告诉还留在旧房间里的人去哪儿
    nsp.to(roomKey(oldRoom.id)).emit('data-message', { 'host-migrated': { roomId: newRoomId } })
    for (const [, u] of oldRoom.users) socketRoom.delete(u.socketId)
    // 他们接下来会自己 join 新房间；旧的 socket.io 房间名不能再挂着他们（见 destroyRoom）
    nsp.socketsLeave(roomKey(oldRoom.id))
    rooms.delete(oldRoom.id)
    aliases.set(oldRoom.id, newRoomId)
    completedMigrations.set(oldRoom.id, { newRoomId, claimDigest: tokenDigest(claimToken), newTokenDigest: tokenDigest(newRoomToken) })
    // 回执只供响应丢失时的短期重试；不能让令牌在内存里无限积压。
    const forget = setTimeout(() => completedMigrations.delete(oldRoom.id), Math.max(CLAIM_WINDOW_MS, 60_000))
    forget.unref?.()
    // 旧的别名也一起指过来，链子不要越接越长
    for (const [from, to] of aliases) if (to === oldRoom.id) aliases.set(from, newRoomId)

    notifyRooms()
    res.json({ ok: true, roomId: newRoomId })
  })

  return io
}
