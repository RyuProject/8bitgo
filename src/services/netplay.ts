/**
 * P2P 联机（EmulatorJS netplay）—— 默认的联机方案。
 *
 * 房主的浏览器正常跑游戏，用 captureStream 把画面 / 声音经 WebRTC 直推给其他玩家；
 * 访客的按键走 DataChannel 回到房主，注入到对应手柄位。
 * **画面不经过我们的服务器**，服务端只有一个 socket.io 信令（server/src/netplay.js）。
 *
 * 和 cloud-game 的区别：
 *   P2P        零服务器成本，但房主关页面这局就结束，画质取决于房主的上行带宽
 *   cloud-game 游戏跑在服务器上，房主离开也不影响，但每个房间占一个 CPU 核
 *
 * 没配置 VITE_NETPLAY_URL 时整块功能自动隐藏。
 */
import { useSyncExternalStore } from 'react'
import { fallbackAfterErrors } from './sseFallback'
import { getCurrentUser } from './authSession'
import { getToken, TOKEN_CHANGED_EVENT } from './api'
import { createRequestTimeout } from './requestTimeout'
import { decodeNetplayStateBytes, MAX_NETPLAY_STATE_BYTES, prepareNetplayStateUploadBody, readStreamWithLimit } from '@/emulator/netplayStateCompression'
import type { Presence } from './presence'
import { netplayGameId } from '../../shared/netplay-game-id.js'
import { NETPLAY_URL, netplayEnabled } from './roomFlags'

/**
 * 信令地址与 `netplayEnabled()` 的定义在 ./roomFlags —— 那个文件零依赖，
 * 好让 paths.ts / runtimeMeta.ts（它们只要一个布尔值）不必把本文件拖进主包。
 * 上面 import 进来给本文件用，这里再转出去，只是为了不打断
 * `import { NETPLAY_URL } from '@/services/netplay'` 这些既有调用方（适配器、后台表单）。
 */
export { NETPLAY_URL, netplayEnabled }

/**
 * ICE 服务器。P2P 直连要穿 NAT，光靠 STUN 大约有一到两成的组合连不通
 * （对称型 NAT、部分企业网 / 移动网），这时必须有 TURN 中继兜底 —— 只有这部分流量会过服务器。
 *
 * .env 里给 JSON 数组，例如：
 *   VITE_NETPLAY_ICE=[{"urls":"stun:stun.l.google.com:19302"},{"urls":"turn:1.2.3.4:3478","username":"8bitgo","credential":"xxx"}]
 */
export const ICE_SERVERS: RTCIceServer[] = (() => {
  const raw = import.meta.env.VITE_NETPLAY_ICE
  if (!raw) return [{ urls: 'stun:stun.l.google.com:19302' }]
  try {
    const parsed = JSON.parse(raw) as RTCIceServer[]
    return Array.isArray(parsed) && parsed.length ? parsed : [{ urls: 'stun:stun.l.google.com:19302' }]
  } catch {
    return [{ urls: 'stun:stun.l.google.com:19302' }]
  }
})()

export interface IceConfig {
  iceServers: RTCIceServer[]
  /** 有没有 TURN 兜底。没有的话大约一到两成的玩家组合会连不通 */
  hasTurn: boolean
  /** 实际下发的中继来源；直播只在明确拿到 cloudflare 时才切入付费兜底 */
  turnSources?: string[]
  /** 凭证过期时间（unix 秒），0 = 没有 TURN */
  expiry: number
  /** 只有「接口没打通、用的是退路」那份才有：到这个时刻（unix 秒）就该再问一次服务端 */
  retryAt?: number
}

type IceCacheState = { promise: Promise<IceConfig> | null; cached: IceConfig | null }
const iceStates = new Map<string, IceCacheState>()
/**
 * 接口打不通时，退路配置只缓存这么久（秒）就再去问一次。
 *
 * ⚠️ 以前失败那一路写的是 `expiry: 0`，而 0 在下面的判断里意味着「永不过期」——
 * 后端一次 502 抖动（网关偶发，见 /api/health 那条记忆），这个页面**直到刷新为止**
 * 建的每一条 PeerConnection 都拿不到 TURN：主播播到一半新进来的观众、观众重连的那一轮，
 * 需要中继的全部连不上，而控制台一行报错都没有。真没配 TURN 的站点多问一次也只是一个小请求。
 */
const ICE_RETRY_S = 60
/** ICE 配置在开局关键路径上，但反代卡住时也不能让直播永久停在“连接中”。 */
const ICE_FETCH_TIMEOUT_MS = 6_000
/**
 * 请求 ICE 时挂一个「分钟桶」参数。
 *
 * ⚠️ 这不是洁癖，是 2026-09-07 实测出来的线上事故：`/api/netplay/ice` 明明发了
 * `Cache-Control: no-store`，却被前面那层 CDN 缓存了 **13.7 小时**
 * （Cloudflare 的 Cache Rule 开了 "Cache Everything" 就会盖掉 no-store，
 * 源站的响应头拦不住它）。后果是**发给所有人的 TURN 凭证是十几个小时前签的**：
 *
 *   · 自建 coturn 走 use-auth-secret，username 就是 `<过期时间戳>:label` ——
 *     时间戳过期它直接 401 拒绝分配，这一路对所有人都是废的；
 *   · Cloudflare 那路 TTL 24 小时，所以还能撑一阵，**于是故障被掩盖成
 *     「偶尔有人连不上」**，而 hasTurn 一直如实报 true，查不出问题在哪。
 *
 * 带上 query 就是另一个 cache key，必然回源（这一条是对着线上验过的：
 * 裸 URL 拿到 13.7 小时前那份，带 query 的当场就是 now+3600）。
 * 用**分钟**而不是随机数：既把陈旧上限钉死在 60 秒（凭证 TTL 一小时，60 秒无所谓），
 * 又让同一分钟内涌进来的一批观众还能共用一个缓存对象，不至于每人回源一次。
 */
const iceBucket = () => Math.floor(Date.now() / 60_000)

/**
 * 取 ICE 配置。
 *
 * 优先问服务端要（GET /api/netplay/ice，见 server/src/routes/ice.js）——
 * 那边按请求现算一份短期 TURN 凭证。两个好处：
 *   1. TURN 的账号密码不再打进前端包。走 VITE_NETPLAY_ICE 的话密码明晃晃写在 JS 里，
 *      谁都能抄走当免费流量中转。
 *   2. 换 TURN 服务器 / 轮换密钥不用重新构建前端。
 *
 * 服务端没配 TURN 或接口不可用时，退回 VITE_NETPLAY_ICE / 公共 STUN，
 * 功能照常，只是连通率低一些。凭证快过期时自动重取。
 */
export async function fetchIceConfig(): Promise<IceConfig> {
  return fetchIceProfile('default', `t=${iceBucket()}`, ICE_SERVERS)
}

/**
 * 直播专用 ICE 配置。
 *
 * 首轮请求明确标成 purpose=live，服务端只签发直连/STUN 和自建中继；只有观众连接失败
 * 后显式请求 cloudflareFallback，才会返回 Cloudflare 的短期 TURN 凭证。它与游戏联机
 * 的通用 ICE 缓存分开，避免一次付费兜底请求污染后续直播首连或 EmulatorJS 联机配置。
 */
export async function fetchLiveIceConfig({ cloudflareFallback = false }: { cloudflareFallback?: boolean } = {}): Promise<IceConfig> {
  const mode = cloudflareFallback ? 'cloudflare-fallback' : 'primary'
  const query = `purpose=live${cloudflareFallback ? '&fallback=cloudflare' : ''}&t=${iceBucket()}`
  // 接口故障时，直播只退到静态 STUN；未知域名可能是付费 TURN 的别名，不能靠字符串猜测后放行。
  const noPaidFallback = ICE_SERVERS.flatMap((server) => {
    const urls = Array.isArray(server.urls) ? server.urls : [server.urls]
    const stunUrls = urls.filter((url) => /^stun:/i.test(String(url)))
    return stunUrls.length ? [{ urls: stunUrls.length === 1 ? stunUrls[0] : stunUrls }] : []
  })
  return fetchIceProfile(`live:${mode}`, query, noPaidFallback.length ? noPaidFallback : [{ urls: 'stun:stun.l.google.com:19302' }])
}

async function fetchIceProfile(profile: string, query: string, fallbackServers: RTCIceServer[]): Promise<IceConfig> {
  let state = iceStates.get(profile)
  if (!state) {
    state = { promise: null, cached: null }
    iceStates.set(profile, state)
  }
  const now = Math.floor(Date.now() / 1000)
  // 提前 5 分钟续，别让一局玩到一半凭证过期
  if (state.cached && (state.cached.expiry === 0 || state.cached.expiry - now > 300) && !(state.cached.retryAt && state.cached.retryAt <= now)) return state.cached
  if (state.promise) return state.promise

  state.promise = (async () => {
    let timeout: ReturnType<typeof globalThis.setTimeout> | undefined
    try {
      const base = NETPLAY_URL.replace(/\/netplay$/, '')
      const controller = new AbortController()
      // Fetch 只 resolve headers；计时器必须覆盖 res.json()，否则半开响应体会让播放器无限等。
      timeout = globalThis.setTimeout(() => controller.abort(), ICE_FETCH_TIMEOUT_MS)
      const res = await fetch(`${base}/api/netplay/ice?${query}`, { cache: 'no-store', signal: controller.signal })
      if (!res.ok) throw new Error(String(res.status))
      const data = (await res.json()) as Partial<IceConfig>
      if (!Array.isArray(data.iceServers) || !data.iceServers.length) throw new Error('empty')
      const expiry = Number(data.expiry) || 0

      /**
       * 拿到手的凭证**已经过期了**（或者马上就过期）：这份响应是从哪级缓存里翻出来的陈货，
       * 里面的 TURN 账号密码是死的 —— 自建 coturn 会 401，别再拿 hasTurn 去骗自己和观众。
       *
       * 不整个丢掉：STUN 那几条不带凭证、永远有效，留着仍然能让多数人直连成功；
       * 只是把 hasTurn 拉回 false（观众端「连不上」的提示据此才说得对），
       * 并且很快再问一次 —— 缓存刷新之后就自愈了。
       * expiry === 0 是「没有会过期的凭证」（纯 STUN 或固定账号密码），不适用这条。
       */
      if (expiry > 0 && expiry - now <= 60) {
        console.warn(
          `[ice] 服务端发来的 TURN 凭证已经过期 ${Math.round((now - expiry) / 60)} 分钟 —— ` +
            '这份响应几乎肯定是被 CDN / 反代缓存住了（源站发的是 no-store，但 Cloudflare 的 ' +
            '"Cache Everything" 规则会盖掉它）。自建 coturn 的凭证是带时间戳的，过期即 401，' +
            '这一路现在对所有人都不可用。去把 /api/ 那条路径排除出缓存规则。',
        )
        state!.cached = {
          iceServers: data.iceServers,
          hasTurn: false,
          turnSources: data.turnSources,
          expiry: 0,
          retryAt: now + ICE_RETRY_S,
        }
        return state!.cached
      }

      state!.cached = {
        iceServers: data.iceServers,
        hasTurn: Boolean(data.hasTurn),
        turnSources: Array.isArray(data.turnSources) ? data.turnSources : undefined,
        expiry,
        retryAt: Number(data.retryAt) || undefined,
      }
      return state!.cached
    } catch {
      // 退路：过 ICE_RETRY_S 秒再问一次，别把「这一刻接口挂了」记成「这个站没有 TURN」
      state!.cached = { iceServers: fallbackServers, hasTurn: false, expiry: 0, retryAt: now + ICE_RETRY_S }
      return state!.cached
    } finally {
      if (timeout !== undefined) globalThis.clearTimeout(timeout)
      state!.promise = null
    }
  })()
  return state.promise
}

/** socket.io 客户端脚本地址：模拟器 iframe 里需要全局的 io()，由信令服务器自带 */
export function socketIoScriptUrl(): string {
  if (!NETPLAY_URL) return ''
  // NETPLAY_URL 形如 https://host/netplay，socket.io 的客户端脚本在同源根下
  return `${NETPLAY_URL.replace(/\/netplay$/, '')}/socket.io/socket.io.js`
}

/**
 * 交给模拟器 iframe 用的信令地址 —— **必须是绝对地址**。
 *
 * 模拟器跑在 srcdoc iframe 里，那个文档的 location 是 about:srcdoc：protocol 是 "about:"、
 * host 是空串。fetch / XHR / <script src> 走的是文档的 base URL（继承父页面），所以相对路径
 * 都好用；但 socket.io 客户端算地址**不看 base URL**，只拼 location.protocol + location.host ——
 * `io('/netplay')` 在 iframe 里算出来的是 `http://about:80/socket.io/…`（socket.io-client 4.8 实测），
 * HTTPS 页面上被当 Mixed Content 直接拦掉。表现：控制台一串「insecure XMLHttpRequest endpoint」
 * （每次重连一条）、信令永远连不上、open-room 卡在发送缓冲区里、大厅看不到房间、
 * 房主拿不到 room-token（「没有房间令牌，房主进度托管未启动」）。
 *
 * 所以在父页面这边先按当前页面解析成绝对地址（/netplay → https://8bitgo.com/netplay）再写进
 * EJS_netplayUrl。NETPLAY_URL 本来就是绝对地址时原样返回。本模块其它地方是父页面里的 fetch，
 * 继续用相对地址没问题。
 */
export function netplayUrlForFrame(): string {
  if (!NETPLAY_URL) return ''
  if (typeof window === 'undefined') return NETPLAY_URL
  try {
    return new URL(NETPLAY_URL, window.location.href).href.replace(/\/+$/, '')
  } catch {
    return NETPLAY_URL
  }
}

/**
 * EmulatorJS 要求 gameId 是数字（否则联机按钮不显示），而我们的游戏用 slug。
 * 用 FNV-1a 32 位散列把 slug 映射成稳定的数字，两边都能算，不需要额外存储。
 */
export const gameIdFor = netplayGameId

/**
 * gameId → slug 的反查表。
 *
 * 以前是「只构建一次」，但游戏列表可能是后到的（连了数据库时要等接口回来）——
 * 第一次调用时列表还是空的，就把一张空表永久缓存了下来，之后所有房间都认不出游戏，
 * 侧边栏和 /rooms 页永远是空的。改成按列表长度判断要不要重建。
 */
let slugByGameId: Map<number, string> | null = null
let slugCacheSize = -1
export function slugForGameId(gameId: number, allSlugs: string[]): string | undefined {
  if (!slugByGameId || slugCacheSize !== allSlugs.length) {
    slugByGameId = new Map()
    for (const s of allSlugs) slugByGameId.set(gameIdFor(s), s)
    slugCacheSize = allSlugs.length
  }
  return slugByGameId.get(gameId)
}

export type RoomRole = 'player' | 'spectator'

export interface NetplayRoom {
  roomId: string
  gameId: number
  roomName: string
  createdAt: number
  host: { nickname: string } | null
  players: number
  max: number
  /** 只看不玩的人数（直播观众） */
  spectators?: number
  maxSpectators?: number
  hasPassword: boolean
  members: Array<{ nickname: string; host: boolean; role?: RoomRole; presence?: Presence }>
  /** 房主的设备 / 地区 / 网络。见 services/presence.ts */
  presence?: Presence
  kind: 'p2p'
  /** 房主掉线了，正在等人接手（60 秒内） */
  awaitingHost?: boolean
  /** 被选中接手的人（netplay 内部的 playerID） */
  nextHostUserId?: string | null
  /** 服务器上有没有存档可以接着玩 */
  hasState?: boolean
  /** 已经换过房主了，房间搬到了这个新 id（老邀请链接会带上它） */
  migratedTo?: string | null
  /** 被选中的人已经认领、正在重开房间 */
  claimed?: boolean
}

/** 服务端根路径（NETPLAY_URL 形如 https://host/netplay） */
const apiBase = () => NETPLAY_URL.replace(/\/netplay$/, '')

/**
 * 房主定期把存档传上去，掉线时交给新房主。
 * gzip 之后 NES 大约 20KB、GBA 几十 KB，10 秒一次可以忽略不计。
 *
 * 鉴权只认房间令牌（服务端 room-token 事件发下来的那个）。
 * ⚠️ 以前这里把令牌塞进了 `x-netplay-user` —— 服务端拿它当 userid 比对，永远 403，
 * 房主的进度托管其实一直没在工作；而没拿到令牌时退回 userid 的那条路又是任何访客都能伪造的。
 */
/**
 * keepalive 请求体的上限（Chrome / Firefox 都是 64KB，超了 fetch 直接抛 TypeError）。
 * 留点余量给头部。
 */
const KEEPALIVE_MAX_BYTES = 60 * 1024
/** 网络半开时不可无限占住房间存档的上传队列。 */
const STATE_REQUEST_TIMEOUT_MS = 25_000
/** 接管请求必须在服务端认领窗口内结束，超时后才能安全重试。 */
const CLAIM_REQUEST_TIMEOUT_MS = 8_000
const MIGRATE_REQUEST_TIMEOUT_MS = 8_000

export async function uploadState(
  roomId: string,
  token: string,
  state: Uint8Array,
  opts: { keepalive?: boolean; revision?: number; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<boolean> {
  if (!token || state.byteLength === 0 || state.byteLength > MAX_NETPLAY_STATE_BYTES) return false
  const url = `${apiBase()}/api/netplay/rooms/${encodeURIComponent(roomId)}/state`
  const headers: Record<string, string> = { 'content-type': 'application/octet-stream', 'x-netplay-token': token }
  if (typeof opts.revision === 'number' && Number.isSafeInteger(opts.revision) && opts.revision > 0) {
    headers['x-netplay-state-revision'] = String(opts.revision)
  }
  const request = createRequestTimeout(opts.timeoutMs ?? STATE_REQUEST_TIMEOUT_MS, opts.signal)
  try {
    /**
     * 关页面（pagehide）前的补传：普通 fetch 会跟着页面一起被撕掉，等于白发 —— 以前这一步
     * 从来没真正传出去过，接手的人拿到的永远是上一轮定时上传的进度。
     * keepalive 让浏览器在页面卸载后继续把请求发完，但只允许 64KB 以内的请求体，
     * 而且 pagehide 之后的异步续接（压缩）未必来得及跑。所以：
     *   · 原始存档够小 → 不压缩、不 await，直接 keepalive 发出去（NES / GB 之类几十 KB）
     *   · 太大 → 先压，压完能塞进 64KB 就 keepalive，否则只能尽力普通发一次
     */
    if (opts.keepalive && state.byteLength <= KEEPALIVE_MAX_BYTES) {
      const res = await fetch(url, { method: 'POST', headers, body: state as BodyInit, keepalive: true, signal: request.signal })
      return res.ok
    }
    let body: Blob | Uint8Array = state
    body = await prepareNetplayStateUploadBody(state, MAX_NETPLAY_STATE_BYTES)
    const size = body instanceof Blob ? body.size : body.byteLength
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: body as BodyInit,
      keepalive: Boolean(opts.keepalive) && size <= KEEPALIVE_MAX_BYTES,
      signal: request.signal,
    })
    return res.ok
  } catch {
    return false
  } finally {
    request.dispose()
  }
}

/** 取存档（自动解 gzip）。没有就返回 null */
export async function downloadState(
  roomId: string,
  token = '',
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<Uint8Array | null> {
  const request = createRequestTimeout(opts.timeoutMs ?? STATE_REQUEST_TIMEOUT_MS, opts.signal)
  try {
    const res = await fetch(`${apiBase()}/api/netplay/rooms/${encodeURIComponent(roomId)}/state`, {
      // 存档是别人游戏进度的完整快照，服务端强制校验请求方确实是房间成员。
      // 接管时传 claim 令牌，正常成员传 room-token；缺少令牌会得到 403。
      headers: token ? { 'x-netplay-token': token } : {},
      signal: request.signal,
    })
    if (!res.ok) return null
    if (!res.body) return null
    const buf = await readStreamWithLimit(res.body, MAX_NETPLAY_STATE_BYTES)
    return await decodeNetplayStateBytes(buf, MAX_NETPLAY_STATE_BYTES)
  } catch {
    return null
  } finally {
    request.dispose()
  }
}

/**
 * 认领：服务器选中我接手，先告诉它「我来」。
 *
 * 必须在重新挂载引擎**之前**调：重挂引擎会断掉旧连接，不先认领的话，服务器看到
 * 唯一的访客断了就把房间散掉，老邀请链接跟着死；多人房则 8 秒后轮给下一位，两个人抢着接。
 * 认领之后服务器暂停轮询、断线不散场，存档也可以凭这个令牌下载。
 */
export async function claimRoom(
  roomId: string,
  token: string,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<string | null> {
  if (!token) return null
  const request = createRequestTimeout(opts.timeoutMs ?? CLAIM_REQUEST_TIMEOUT_MS, opts.signal)
  try {
    const res = await fetch(`${apiBase()}/api/netplay/rooms/${encodeURIComponent(roomId)}/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-netplay-token': token },
      body: '{}',
      signal: request.signal,
    })
    if (!res.ok) return null
    const data = (await res.json()) as { claimToken?: string }
    return data.claimToken || null
  } catch {
    return null
  } finally {
    request.dispose()
  }
}

/**
 * 新房主开好新房间后，把新旧房间接上（老邀请链接才能继续有效）。
 * 两个令牌：认领令牌证明「我是被选中的人」，新房间的成员令牌证明「新房间是我开的」——
 * 以前只看 body 里的 userId，那是谁都能填的。
 */
export async function migrateRoom(
  oldRoomId: string,
  newRoomId: string,
  claimToken: string,
  newRoomToken: string,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<boolean> {
  if (!claimToken || !newRoomToken) return false
  const request = createRequestTimeout(opts.timeoutMs ?? MIGRATE_REQUEST_TIMEOUT_MS, opts.signal)
  try {
    const res = await fetch(`${apiBase()}/api/netplay/rooms/${encodeURIComponent(oldRoomId)}/migrate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-netplay-token': claimToken },
      body: JSON.stringify({ newRoomId, newRoomToken }),
      signal: request.signal,
    })
    return res.ok
  } catch {
    return false
  } finally {
    request.dispose()
  }
}

const GUEST_KEY = '8bitgo.netplay.name'
/** 房间里显示的名字：登录用户用昵称，游客给个稳定的随机名 */
export function playerName(): string {
  const user = getCurrentUser()
  if (user?.nickname) return user.nickname
  try {
    let g = localStorage.getItem(GUEST_KEY)
    if (!g) {
      g = `Guest-${Math.random().toString(36).slice(2, 6).toUpperCase()}`
      localStorage.setItem(GUEST_KEY, g)
    }
    return g
  } catch {
    return 'Guest'
  }
}

/** 邀请链接：朋友打开即可加入 */
export function inviteLink(gameSlug: string, roomId: string): string {
  const origin = typeof window !== 'undefined' ? window.location.origin : ''
  return `${origin}/games/${gameSlug}?p2p=${encodeURIComponent(roomId)}`
}

/* ---------------- 房间列表（服务端推送，多个组件共享） ---------------- */

/**
 * 以前是每 6 秒轮询一次。侧边栏「联机玩」在每个页面都挂着，等于每个在线访客
 * 一直在给信令服务器打请求 —— 100 个人在线就是每秒十几个请求，而绝大多数时候
 * 房间列表根本没变。
 *
 * 现在用 SSE（EventSource）：服务端有变化才推，平时零流量，而且换房主、满员、
 * 房间消失都是立刻可见，不用等下一轮轮询。
 * EventSource 自带断线重连；浏览器不支持或连不上时退回轮询。
 */
const POLL_MS = 15_000
const POLL_MAX_MS = 120_000
const LIST_REQUEST_TIMEOUT_MS = 8_000
/** 空数组用固定引用：useSyncExternalStore 要求快照引用稳定，否则会无限重渲染 */
const NO_ROOMS: NetplayRoom[] = []
const EMPTY_ROOMS = () => NO_ROOMS
const NO_SUBSCRIBE = (_listener: () => void) => () => {}

/**
 * 成人游戏的联机房只对通过年龄门的登录用户可见（§2.23，与直播同一条规则），服务端按 JWT 过滤。
 * 单个房间的 HTTP 请求带当前登录令牌；大厅列表的成人房走 refreshAdult（只有够格的人才带令牌）。
 */
function netplayAuthHeaders(): Record<string, string> {
  const token = getToken()
  return token ? { Authorization: `Bearer ${token}` } : {}
}

/**
 * 这位登录用户能不能看成人游戏的联机房（§2.23）。
 * 只是「要不要多发一个带 JWT 的请求」的本地判断，权限边界仍在服务端：
 * 用户对象里的 adultVerified 由出生日期按今天现算（shared/age.js），没登录 / 没填生日 / 未满 18 岁
 * 都不带令牌，服务端就不必为每次刷新查一次库。判断错了最多是多 / 少一个请求，不会多看到房间。
 */
function adultRoomsEligible(): boolean {
  return Boolean(getToken()) && getCurrentUser()?.adultVerified === true
}

/** 成人房兜底刷新间隔：房间任何变化都会经 SSE 触发一次，周期刷新只补 SSE 断开的空窗 */
const ADULT_REFRESH_MS = 60_000
/** SSE 一轮变化往往连着几条推送，合并后再查一次成人房 */
const ADULT_DEBOUNCE_MS = 1_500

/** 公开房 + 成人房合并成一份列表；没有成人房时原样返回公开那份，保住快照引用稳定 */
export function mergeNetplayRoomLists(publicRooms: NetplayRoom[], adultRooms: NetplayRoom[]): NetplayRoom[] {
  if (!adultRooms.length) return publicRooms
  const seen = new Set(publicRooms.map((room) => room.roomId))
  const merged = [...publicRooms, ...adultRooms.filter((room) => !seen.has(room.roomId))]
  return merged.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
}

const store = (() => {
  let rooms: NetplayRoom[] = NO_ROOMS
  let hasInitialSnapshot = false
  /** 匿名部分（SSE / 不带令牌的 HTTP）与按年龄门放出的成人房分开存，各自按自己的修订号防倒退 */
  let publicRooms: NetplayRoom[] = NO_ROOMS
  let adultRooms: NetplayRoom[] = NO_ROOMS
  /** 当前连接按哪一张 JWT 建立；登录 / 退出后清掉成人房，否则会沿用旧权限 */
  let connectedToken = ''
  const listeners = new Set<() => void>()
  let es: EventSource | null = null
  let stopFallback: (() => void) | null = null
  let timer = 0
  let generation = 0
  let listRevision = 0
  let adultRevision = 0
  let pollingOn = false
  let polling = false
  let pollRun = 0
  let pollFailures = 0
  let activeRequest: AbortController | null = null
  let adultRequest: AbortController | null = null
  let inFlight: { generation: number; promise: Promise<boolean> } | null = null
  let adultInFlight: { generation: number; promise: Promise<boolean> } | null = null
  let adultTimer = 0
  let adultDebounce = 0
  const emit = () => listeners.forEach((l) => l())
  const publish = () => {
    rooms = mergeNetplayRoomLists(publicRooms, adultRooms)
    emit()
  }
  const clearAdult = () => {
    adultRevision++
    adultRequest?.abort()
    adultRequest = null
    if (adultRooms !== NO_ROOMS) {
      adultRooms = NO_ROOMS
      publish()
    }
  }

  /**
   * 只取成人房（服务端 ?scope=adult）。以前登录用户整条列表都改走 15 秒轮询，SSE 实时性没了，
   * 每次轮询还要服务端 optionalUser 查一次库；现在只有本地判断「年满 18」的人才发这一个请求，
   * 触发时机跟着 SSE 推送走（服务端任何房间变化都会推，含成人房），外加 60 秒兜底。
   */
  const refreshAdult = (): Promise<boolean> => {
    if (!netplayEnabled()) return Promise.resolve(false)
    if (!adultRoomsEligible()) {
      clearAdult()
      return Promise.resolve(true)
    }
    if (adultInFlight?.generation === generation) return adultInFlight.promise
    const mine = generation
    const token = getToken()
    const revision = adultRevision
    const controller = new AbortController()
    adultRequest = controller
    let promise!: Promise<boolean>
    promise = (async () => {
      const timeout = window.setTimeout(() => controller.abort(), LIST_REQUEST_TIMEOUT_MS)
      try {
        const res = await fetch(`${apiBase()}/api/netplay/rooms?scope=adult`, {
          signal: controller.signal,
          headers: { Authorization: `Bearer ${token}` },
        })
        if (!res.ok) return false
        const next: unknown = await res.json()
        if (!Array.isArray(next)) return false
        if (mine !== generation || token !== getToken() || revision !== adultRevision) return true
        adultRooms = next.length ? (next as NetplayRoom[]) : NO_ROOMS
        adultRevision++
        publish()
        return true
      } catch {
        return false
      } finally {
        window.clearTimeout(timeout)
        if (adultRequest === controller) adultRequest = null
        if (adultInFlight?.promise === promise) adultInFlight = null
      }
    })()
    adultInFlight = { generation: mine, promise }
    return promise
  }

  const scheduleAdult = (delay = ADULT_DEBOUNCE_MS) => {
    if (!adultRoomsEligible()) {
      if (adultRooms !== NO_ROOMS) clearAdult()
      return
    }
    if (adultDebounce) return
    adultDebounce = window.setTimeout(() => {
      adultDebounce = 0
      void refreshAdult()
    }, delay)
  }

  /** 60 秒兜底；隐藏标签页跳过网络，用户中途补填生日 / 登录也会在下一跳被发现 */
  const adultTick = () => {
    adultTimer = window.setTimeout(adultTick, ADULT_REFRESH_MS)
    if (document.visibilityState === 'hidden') return
    if (adultRoomsEligible() || adultRooms !== NO_ROOMS) void refreshAdult()
  }

  /** 匿名的公开列表：不带令牌，服务端不查库 */
  const refreshPublic = (): Promise<boolean> => {
    if (!netplayEnabled()) return Promise.resolve(false)
    if (inFlight?.generation === generation) return inFlight.promise

    const mine = generation
    // 请求期间若已经收到较新的 SSE 快照，迟到的 HTTP 响应不能把列表倒退回旧状态。
    const revision = listRevision
    const controller = new AbortController()
    activeRequest = controller
    let promise!: Promise<boolean>
    promise = (async () => {
      const timeout = window.setTimeout(() => controller.abort(), LIST_REQUEST_TIMEOUT_MS)
      try {
        const res = await fetch(`${apiBase()}/api/netplay/rooms`, { signal: controller.signal })
        if (!res.ok) return false
        const next: unknown = await res.json()
        if (!Array.isArray(next)) return false
        if (mine !== generation || revision !== listRevision) return true
        publicRooms = next.length ? (next as NetplayRoom[]) : NO_ROOMS
        hasInitialSnapshot = true
        listRevision++
        publish()
        return true
      } catch {
        /* 信令服务器暂时不可达时保留上次结果 */
        return false
      } finally {
        window.clearTimeout(timeout)
        if (activeRequest === controller) activeRequest = null
        if (inFlight?.promise === promise) inFlight = null
      }
    })()
    inFlight = { generation: mine, promise }
    return promise
  }

  /** 公开列表 + （够格的话）成人房一起刷；成败以公开列表为准 */
  const refresh = async (): Promise<boolean> => {
    const [ok] = await Promise.all([refreshPublic(), refreshAdult()])
    return ok
  }

  /** SSE 不可用时退回单请求轮询；隐藏标签页暂停，故障时逐步退避。 */
  const pollOnce = async () => {
    timer = 0
    if (!pollingOn || document.visibilityState === 'hidden' || polling) return
    const mine = generation
    const run = ++pollRun
    polling = true
    const ok = await refresh()
    if (run === pollRun) polling = false
    if (run !== pollRun || mine !== generation || !pollingOn) return
    pollFailures = ok ? 0 : pollFailures + 1
    const delay = Math.min(POLL_MAX_MS, POLL_MS * 2 ** pollFailures)
    timer = window.setTimeout(() => void pollOnce(), delay)
  }

  const onVisible = () => {
    if (document.visibilityState === 'hidden' || polling || !pollingOn) return
    if (timer) {
      window.clearTimeout(timer)
      timer = 0
    }
    void pollOnce()
  }

  const startPolling = () => {
    if (pollingOn) return
    pollingOn = true
    pollFailures = 0
    document.addEventListener('visibilitychange', onVisible)
    void pollOnce()
  }

  const connect = () => {
    const mine = ++generation
    hasInitialSnapshot = false
    // 重订阅时废弃上一代的手动刷新，避免它白跑完再与新 SSE 快照竞争。
    activeRequest?.abort()
    activeRequest = null
    if (connectedToken !== getToken()) {
      // 换了身份：上一份快照可能含按年龄权限放出来的成人房，先抹掉
      connectedToken = getToken()
      adultRequest?.abort()
      adultRequest = null
      adultRevision++
      adultRooms = NO_ROOMS
      publish()
    }
    /*
      所有人都走 SSE 拿公开房（实时、零轮询）。成人房不进匿名 SSE（EventSource 带不了 Authorization，
      令牌也绝不能塞进 URL），由 refreshAdult 单独带 JWT 取，再合并进同一份列表。
    */
    adultTimer = window.setTimeout(adultTick, ADULT_REFRESH_MS)
    if (adultRoomsEligible()) void refreshAdult()
    if (typeof EventSource !== 'function') {
      startPolling()
      return
    }
    try {
      es = new EventSource(`${apiBase()}/api/netplay/events`)
    } catch {
      startPolling()
      return
    }
    es.addEventListener('rooms', (e) => {
      if (mine !== generation) return
      try {
        const next: unknown = JSON.parse((e as MessageEvent<string>).data)
        if (!Array.isArray(next)) return
        publicRooms = next.length ? (next as NetplayRoom[]) : NO_ROOMS
        hasInitialSnapshot = true
        listRevision++
        publish()
        // 服务端任何房间变化（包括成人房）都会推一条；够格的用户顺势重取成人房
        scheduleAdult()
      } catch {
        /* 坏包忽略，等下一条 */
      }
    })
    // 连续失败就退回轮询。判据为什么不能只看 CLOSED，见 sseFallback.ts
    stopFallback = fallbackAfterErrors(es, () => {
      if (mine === generation) startPolling()
    })
  }

  const disconnect = () => {
    generation++
    stopFallback?.()
    stopFallback = null
    es?.close()
    es = null
    if (timer) {
      window.clearTimeout(timer)
      timer = 0
    }
    if (adultTimer) {
      window.clearTimeout(adultTimer)
      adultTimer = 0
    }
    if (adultDebounce) {
      window.clearTimeout(adultDebounce)
      adultDebounce = 0
    }
    if (pollingOn) document.removeEventListener('visibilitychange', onVisible)
    pollingOn = false
    pollFailures = 0
    pollRun++
    polling = false
    activeRequest?.abort()
    activeRequest = null
    adultRequest?.abort()
    adultRequest = null
  }

  const reconnectForToken = () => {
    if (getToken() === connectedToken) return
    disconnect()
    if (listeners.size > 0 && netplayEnabled()) connect()
  }
  const onStorage = (event: StorageEvent) => {
    if (!event.key || event.key === '8bitgo.token') reconnectForToken()
  }

  return {
    get: () => rooms,
    getLoading: () => netplayEnabled() && !hasInitialSnapshot,
    getAvailable: () => hasInitialSnapshot || rooms.length > 0,
    subscribe(l: () => void) {
      listeners.add(l)
      if (listeners.size === 1 && netplayEnabled()) {
        window.addEventListener(TOKEN_CHANGED_EVENT, reconnectForToken)
        window.addEventListener('storage', onStorage)
        connect()
      }
      return () => {
        listeners.delete(l)
        if (listeners.size === 0) {
          window.removeEventListener(TOKEN_CHANGED_EVENT, reconnectForToken)
          window.removeEventListener('storage', onStorage)
          disconnect()
        }
      }
    },
    refresh,
  }
})()

export function useNetplayRooms(enabled = true): NetplayRoom[] {
  /*
    播放器也会用房间快照判断邀请状态和当前联机人数，但普通单机页无需跟着大厅里
    每个房间人数变化重渲染。房间大厅自己的订阅仍保持常开；播放器只在有邀请、
    正在联机或直播观众准备加入联机时接收快照。
  */
  return useSyncExternalStore(enabled ? store.subscribe : NO_SUBSCRIBE, enabled ? store.get : EMPTY_ROOMS, EMPTY_ROOMS)
}

/** 计数徽标只需要房间列表与首包状态，不应订阅播放器级联机数据。 */
export function subscribeNetplayRoomList(listener: () => void): () => void {
  return store.subscribe(listener)
}

export function getNetplayRoomListState(): { rooms: NetplayRoom[]; loading: boolean; available: boolean } {
  const rooms = store.get()
  return { rooms, loading: store.getLoading(), available: store.getAvailable() }
}

/** 手动刷新（开完房间后立刻让列表出现自己） */
export function refreshNetplayRooms(): void {
  void store.refresh()
}

/**
 * 查单个房间。走的是「顺着别名解析」的接口，所以换过房主之后老邀请链接照样能查到，
 * 并且会在 migratedTo 里告诉你新的房间 id。
 */
/**
 * 订阅某个房间的变化（换房主、有人进出、房间消失）。
 *
 * 播放器以前是在房间里时每 2.5 秒 fetch 一次自己的房间，纯粹为了等「房主掉线了」
 * 这个几乎不会发生的事件。改成 SSE 之后平时零请求，而且房主一掉线立刻就知道，
 * 接手速度快很多（原来最坏要等 2.5 秒才发现）。
 *
 * @returns 取消订阅的函数
 */
export function watchNetplayRoom(
  roomId: string,
  handlers: { onRoom: (room: NetplayRoom) => void; onGone: () => void },
): () => void {
  if (!netplayEnabled() || !roomId) return () => {}

  let stopped = false
  let es: EventSource | null = null
  let stopFallback: (() => void) | null = null
  let timer = 0
  let polling = false

  const poll = async () => {
    if (polling) return
    polling = true
    try {
      const result = await probeNetplayRoom(roomId)
      if (stopped) return
      if (result.kind === 'room') handlers.onRoom(result.room)
      else if (result.kind === 'gone') handlers.onGone()
      // 502 / 断网不表示房间消失，保留上一份快照直到下次能连上服务器。
    } finally {
      polling = false
    }
  }

  if (typeof EventSource === 'function') {
    try {
      es = new EventSource(`${apiBase()}/api/netplay/events?watch=${encodeURIComponent(roomId)}`)
      es.addEventListener('room', (e) => {
        if (stopped) return
        try {
          handlers.onRoom(JSON.parse((e as MessageEvent<string>).data) as NetplayRoom)
        } catch {
          /* 坏包忽略 */
        }
      })
      es.addEventListener('room-gone', () => {
        if (!stopped) handlers.onGone()
      })
      /*
        成人游戏的房间：匿名 SSE 拿不到详情，服务端改发 room-restricted（不是 gone，房间还在）。
        换成带 JWT 的轮询；没通过年龄门的人轮询会拿到 404，本来也进不了这间房。
      */
      es.addEventListener('room-restricted', () => {
        if (stopped || timer) return
        stopFallback?.()
        stopFallback = null
        es?.close()
        void poll()
        timer = window.setInterval(() => void poll(), 3000)
      })
      // 同上：CLOSED 只覆盖「服务端明确拒绝」，传输层断流要靠计次，见 sseFallback.ts
      stopFallback = fallbackAfterErrors(es, () => {
        if (stopped || timer) return
        void poll()
        timer = window.setInterval(() => void poll(), 3000)
      })
    } catch {
      es = null
    }
  }
  if (!es) timer = window.setInterval(() => void poll(), 3000)

  return () => {
    stopped = true
    stopFallback?.()
    es?.close()
    if (timer) window.clearInterval(timer)
  }
}

export type NetplayRoomProbe = { kind: 'room'; room: NetplayRoom } | { kind: 'gone' } | { kind: 'unreachable' }

/** 把明确 404 和网络不可达分开，断网时不能把玩家误判成「房主走了」。 */
export async function probeNetplayRoom(roomId: string): Promise<NetplayRoomProbe> {
  if (!netplayEnabled()) return { kind: 'unreachable' }
  const abort = new AbortController()
  // 网络半断开时 fetch 可能一直挂着；每 3 秒的兜底轮询不能为同一房间堆出许多请求。
  const timeout = setTimeout(() => abort.abort(), 8000)
  try {
    const res = await fetch(`${apiBase()}/api/netplay/rooms/${encodeURIComponent(roomId)}`, {
      signal: abort.signal,
      headers: netplayAuthHeaders(),
    })
    if (res.status === 404) return { kind: 'gone' }
    if (!res.ok) return { kind: 'unreachable' }
    return { kind: 'room', room: (await res.json()) as NetplayRoom }
  } catch {
    return { kind: 'unreachable' }
  } finally {
    clearTimeout(timeout)
  }
}

export async function fetchNetplayRoom(roomId: string): Promise<NetplayRoom | null> {
  const result = await probeNetplayRoom(roomId)
  return result.kind === 'room' ? result.room : null
}

/**
 * 切换自己在房间里的身份：上场当玩家，或退下来只看。
 * 用房间令牌鉴权（和上传存档同一套），改不了别人的。
 */
export async function setRoomRole(roomId: string, token: string, role: RoomRole): Promise<boolean> {
  if (!token) return false
  try {
    const res = await fetch(`${apiBase()}/api/netplay/rooms/${encodeURIComponent(roomId)}/role`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-netplay-token': token },
      body: JSON.stringify({ role }),
    })
    return res.ok
  } catch {
    return false
  }
}

/**
 * 观众申请上场的应答窗口：房主那边的卡片到点自动收起，观众这边到点退回可再申请。
 * 必须和服务端 server/src/netplay.js 的 SEAT_REQUEST_MS 是同一个数。
 */
export const SEAT_REQUEST_TTL_MS = 15_000

export type SeatRequestResult =
  | { kind: 'pending'; expiresIn: number }
  /** 老服务端不需要房主同意，直接上场了 */
  | { kind: 'granted' }
  | { kind: 'cooldown'; retryAfter: number }
  | { kind: 'full' }
  | { kind: 'failed' }

/**
 * 观众申请上场当玩家。服务端回 202 = 已经把申请递给房主，结果走 socket 的 seat-decision。
 */
export async function requestSeat(roomId: string, token: string): Promise<SeatRequestResult> {
  if (!token) return { kind: 'failed' }
  try {
    const res = await fetch(`${apiBase()}/api/netplay/rooms/${encodeURIComponent(roomId)}/role`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-netplay-token': token },
      body: JSON.stringify({ role: 'player' }),
    })
    const body = (await res.json().catch(() => ({}))) as { pending?: boolean; expiresIn?: number; retryAfter?: number; error?: string }
    if (res.status === 202 || body.pending) return { kind: 'pending', expiresIn: Number(body.expiresIn) || SEAT_REQUEST_TTL_MS }
    if (res.ok) return { kind: 'granted' }
    if (res.status === 429 && body.error === 'seat request cooldown') return { kind: 'cooldown', retryAfter: Number(body.retryAfter) || 5 }
    if (res.status === 409 && body.error === 'no free player slot') return { kind: 'full' }
    return { kind: 'failed' }
  } catch {
    return { kind: 'failed' }
  }
}

/** 房主答复一条上场申请。返回是否真的让对方上场了 */
export async function decideSeat(roomId: string, token: string, userid: string, approve: boolean): Promise<boolean> {
  if (!token || !userid) return false
  try {
    const res = await fetch(`${apiBase()}/api/netplay/rooms/${encodeURIComponent(roomId)}/seat-decision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-netplay-token': token },
      body: JSON.stringify({ userid, approve }),
    })
    const body = (await res.json().catch(() => ({}))) as { approved?: boolean }
    return res.ok && body.approved === true
  } catch {
    return false
  }
}

/** 房间里在看的人数（老服务端没有这个字段时返回 0） */
export function viewersOf(room: NetplayRoom): number {
  return room.spectators ?? 0
}
