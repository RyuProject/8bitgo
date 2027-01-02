/**
 * 观众侧：只看不玩。
 *
 * 主播把画布和声音经 SRS WebRTC 推过来（旧房间兼容 P2P，见 emulator/broadcast.ts），
 * 这里就是收下来塞进一个 <video>。2P 输入仍使用独立的点对点 DataChannel。没有模拟器在跑，所以既不能暂停也没有存档 ——
 * 但音量、截图、录像都还在（都是对着这条流做的）。
 *
 * 和 cloudgame 的区别：cloudgame 的画面来自服务器上跑的游戏（要花钱），
 * 这里的画面来自另一个玩家的浏览器；SRS 模式下服务器只做 SFU 转发，不运行游戏。
 *
 * ── 断线 ──────────────────────────────────────────────────
 * 三样东西各自会断，处理方式不同：
 *
 *   自己的信令 socket 断了   → socket.io 自动重连，连上后重新 watch **登记回房间**。重连后 socket.id
 *                             是新的，服务器凭我们自带的 key 认出还是同一个人：画面还连着就只是换个名字
 *                             （主播那条 PeerConnection 不重建，一帧不掉）；画面已经断了才要一轮新 offer。
 *                             以前每次重连都当新观众重建整条连接 —— 画面黑一下、人数多算一个、
 *                             满员的房间里还会被自己的幽灵挤出去（watch 回 full）。
 *   到主播的 PeerConnection  → 主播在的话重新 watch 要一轮新 offer；主播不在就等 host-back。
 *   failed
 *   主播的 socket 断了       → 服务器发 host-away、房间先留着（见 server/src/live.js）。
 *                             主播回来发 host-back 并对照名单重新 offer，这里什么都不用做。
 *
 * 只有 live-ended 才算真的结束。以前是 pc 一 failed 就报「连接断了」进错误遮罩，
 * 而主播可能几秒后就回来了；socket 断了则干脆什么都不做，画面冻着直到天荒地老。
 *
 * 一个特殊情形：服务器重启，内存里的房间全没了，重新 watch 会回 not found ——
 * 但如果媒体连接还在流，那就静默继续看，别拿遮罩盖掉一场好好的直播。
 *
 * ── SRS 房的观众不开 socket.io（2026-11-20）──────────────────
 * 进房先走事件流（services/liveStream.ts）：一条 POST 拿到房间快照和播放票就开始 WHEP，
 * 弹幕 / 人数 / 主播状态从同一个响应体里推下来，换票、催主播、发弹幕各一个小 POST。
 * 省掉的是 socket.io 那次 WebSocket 握手 —— 大陆线路上首连 4～8 秒。
 *
 * 只有两种情形才连 socket.io：
 *   · 老的点对点房、老服务端、事件流名额满、浏览器读不了流式响应 —— 整条退回原来的 socket 路径；
 *   · 这一局有 2P 位（welcome.coopOpen 或 coop 事件）—— 协作通道的 SDP / ICE 要服务器转发，
 *     带同一把 key 改连 socket 再 watch 一次，服务端把事件流换成 socket，SRS 拉流不断（switchToSocket）。
 * 事件流断了按退避重连（同一把 key，45 秒内服务端把拉流认领回来），画面照常不受影响。
 */
import { normalizePresence, type Presence } from '@/services/presence'
import type { Capability, CaptureSources, MountOptions, PadButton, RuntimeHandle } from '../types'
import { getT, fmt } from '@/services/i18n'
import { connectLive, exchangeLiveSrsSdp, liveEnabled, liveIceConfig, liveSrsErrorStatus, liveSrsIceServers, preferLiveSrsCodecs, srsOfferSdp, srsPeerConfiguration, tuneLiveSrsJitter, type LiveChatMessage, type LiveSocket, type LiveViewerEntry } from '@/services/live'
import { LiveStreamCallError, LiveStreamRefused, liveStreamChat, liveStreamGrant, liveStreamNudge, openLiveStream, recordLiveStreamHeartbeat, type LiveStreamConnection } from '@/services/liveStream'
import { sendChatWithAck, type ChatSendResult } from '../chatSend'
import { usableVideoSize } from '../videoTuning'
import { COOP_CHANNEL, encode as encodeCoop, parse as parseCoop } from '../coopSeat'
import { isTyping } from '../hotkeyBridge'
import { inboundRtpByteCounts, isVideoRtpStat, LiveCandidateRouteTracker, observeLiveCandidateRoute, selectedCandidatePairInfo } from '../liveStats'

export type LiveViewState = 'connecting' | 'watching' | 'reconnecting' | 'host-away' | 'ended' | 'error'
export type LiveNetplayKind = 'emulatorjs' | 'jsnes'

export interface LiveSession {
  /** 要观看的直播间 */
  roomId: string
  onState?: (state: LiveViewState) => void
  onViewers?: (count: number) => void
  /**
   * 观众名单（2026-09-11 加的，在此之前服务端只广播人数）。
   * 每次 `viewers` 事件都是**全量**，不是增量 —— 名单最多 MAX_VIEWERS 条，全量最省心。
   */
  onRoster?: (list: LiveViewerEntry[]) => void
  onInfo?: (info: { title: string; hostName: string; gameName: string; presence?: Presence }) => void
  /**
   * 主播把这个直播间同时开成了联机房（或者刚关掉，回传 null）。
   *
   * 观众靠它多出一个「加入联机」的入口 —— 「看着看着就能上场」全靠这一条：
   * 已经在看的人不会再去刷大厅，等轮询等不来。
   */
  onNetplay?: (roomId: string | null, kind: LiveNetplayKind | null) => void
  /** 收到一条弹幕。自己发的那条也会从服务端回来，本地不做乐观回显 */
  onChat?: (msg: LiveChatMessage) => void
  /**
   * 主播切到后台了（true）/ 切回来了（false）。
   * 画面这时是**冻结**而不是断开 —— 浏览器不给后台标签页出帧，这是浏览器行为。
   */
  onFrozen?: (frozen: boolean) => void
  /* ---------------- 「上场当 2P」（见 coopSeat.ts） ---------------- */
  /**
   * 房主这一局有没有 2P 位（同屏双打的 Flash 游戏才有）。
   * 通道一开房主就会说一声，观众靠它决定要不要画「上场」那颗按钮 ——
   * **不能靠猜**：猜错就是画一颗按了没反应的按钮。老版本的房主不发 hello，
   * 收不到就当没有，正好是安全的那一边。
   */
  onCoop?: (available: boolean) => void
  /** 我现在是不是 2P（房主同意 / 收回 / 断线都会走这里） */
  onSeat?: (seated: boolean) => void
  /**
   * 观众这一侧的链路质量。
   *
   * 为什么值得单独报：主播侧早就有 getStats，观众侧一个都没有 —— 于是观众卡的时候
   * **分不清是自己网差还是主播那边扛不住**，只能瞎刷新。而这两件事该做的动作完全相反：
   * 前者换个网络有用，后者换网络没用、少看一会儿才有用。
   */
  onLinkQuality?: (q: LinkQuality) => void
}

export interface LinkQuality {
  /**
   * - `ok`      一切正常
   * - `local`   丢包 / 抖动高 → **你这边**的网络问题（换网络、离路由器近点有用）
   * - `host`    收到的帧率明显偏低但几乎不丢包 → **主播那边**发得就少（他降档了或者机器扛不住）
   */
  verdict: 'ok' | 'local' | 'host'
  /** 实际收到的帧率 */
  fps: number
  /** 丢包率（0~1） */
  loss: number
  /** 往返时延（毫秒）；拿不到是 0 */
  rttMs: number
}

type SignalData = { sdp?: RTCSessionDescriptionInit; candidate?: RTCIceCandidateInit; gen?: number; error?: 'no-source' }
/**
 * 一份房间快照：socket 的 watch ack 和事件流的 welcome 都是它（两条路共用 applyRoomInfo，
 * 免得一条补了字段另一条漏掉）。
 */
type RoomSnapshot = {
  hostAway?: boolean
  /** 主播切后台了，画面冻着。中途进来的观众只能从这里知道 —— host-frozen 那条推送早发过了 */
  hostFrozen?: boolean
  title: string
  hostName: string
  gameName: string
  viewers: number
  transport?: 'p2p' | 'srs'
  srsReady?: boolean
  srsGrant?: string
  /** 配对的联机房号。中途进来的观众靠它，不用等 netplay-linked 那一下 */
  netplayRoomId?: string | null
  netplayKind?: LiveNetplayKind | null
  /** 最近几条弹幕。同理：中途进来的人靠它，不然面对一片空白 */
  chat?: LiveChatMessage[]
  /** 观众名单（事件流的 welcome 带；socket 那边随后的 viewers 事件补） */
  list?: LiveViewerEntry[]
  /** 这一局有 2P 位（事件流观众据此改连 socket 去申请上场） */
  coopOpen?: boolean
  /** 主播的设备 / 地区 / 网络 */
  presence?: Presence
}
type WatchAck = RoomSnapshot & { hostId: string | null }

/**
 * 首次等 offer 的时间。
 *
 * 主播收到 viewer-joined 就会发 offer，正常一两秒。等不到通常不是网络慢，而是**那条事件丢了**
 * ——主播正好在重连、或者 offer 发出前 addViewer 抛了。以前首次 watch 之后**根本没上闹钟**
 * （armRewatch 只在 rewatch 和 host-back 之后才上），offer 一丢，观众的 pc 就永远停在 new 状态：
 * 它不会变成 failed，所以那套「failed → rewatch」的恢复逻辑一次都不会触发，干等到总超时报错。
 */
const FIRST_OFFER_MS = 8_000
/** 重新 watch 之后等 offer 的时间；到点还没通就再要一次，要过几次都没用才算断 */
const REWATCH_TIMEOUT_MS = 20_000
/** 带心跳的房主连续这么多轮采样（每轮 LINK_STATS_INTERVAL_MS）零解码帧，就当画面卡死重连 */
const STALL_SAMPLES = 2
const REWATCH_MAX = 3
/**
 * ICE 的 disconnected 是“可能恢复”，不是“必然恢复”。Chromium 在网络切换后有时会永久
 * 停在这个状态、永远不发 failed；给它十秒自愈，仍没回来就主动重新 watch。
 */
const DISCONNECTED_GRACE_MS = 10_000
/**
 * 从进房到画面通的**总**预算。
 *
 * 以前这里是 25 秒，而重试机制是 20 秒 × 3 次 —— 看门狗必然先到，`fail()` 一调直接进错误遮罩，
 * 等于那三次重试在首连场景里是死代码。现在放到「首次 8s + 3 × 20s」之上，留一点余量，
 * 让重试真的有机会跑完；正常连上的话 freshPc 那边一到 connected 就把它清了。
 */
const CONNECT_BUDGET_MS = 75_000
/** offer 迟到时先来的 ICE 只保留有限条，避免恶意房主或坏脚本把观众标签页的内存堆满。 */
const MAX_PENDING_ICE = 64

/* ---------------- SRS 拉流的恢复节奏 ---------------- */

/**
 * SRS 拉流 disconnected 的宽限。SRS 是 ICE-lite、不支持 ICE restart，断了只能重拉；
 * 重拉只要一次 HTTP 往返加 DTLS，比干等 Chromium 那个可能永远不来的 failed 划算。
 */
const SRS_DISCONNECTED_GRACE_MS = 8_000
/** 重拉的退避上限。弱网下断流常常是十几秒的隧道 / 电梯，太快只会一直撞，太慢恢复后又白等 */
const SRS_RETRY_MAX_DELAY_MS = 15_000
/**
 * 已经看到过画面之后，连续多久拉不回来才算这场直播对我断了。
 * 以前是「重试 3 次」—— 1+2+4 秒，一次 10 秒的地铁隧道就让观众吃一个「连接断了」的错误，只能手动刷新。
 */
const SRS_RECOVER_BUDGET_MS = 3 * 60_000
/** 播放票服务端只给 2 分钟；剩不到这么多就先换一张再协商，免得白跑一轮 403 */
const SRS_GRANT_REFRESH_MS = 90_000
/** 一条 SRS 拉流建起来后，最多给它这么久去出第一帧；超过就当这条卡死了重拉 */
const SRS_PENDING_MAX_MS = 15_000
/** SRS 房里点对点协作通道（只用于上场当 2P）连不上时最多重试几次；它失败绝不影响看直播 */
const COOP_RETRY_MAX = 2

/* ---------------- 观众端链路统计 ---------------- */

/** 多久读一轮 inbound-rtp。和主播侧对齐，秒级足够 —— 编码器自己的自适应也是秒级的 */
const LINK_STATS_INTERVAL_MS = 5_000
/**
 * 丢包超过这个比例就判成「你这边网络有问题」。
 * 3% 是经验线：WebRTC 靠 NACK/FEC 能补掉零星丢包，到 3% 以上画面才会开始出块。
 */
const LOSS_BAD = 0.03
/**
 * 收到的帧率低于「主播标称帧率」的这个比例，且**几乎不丢包**，就判成主播那边发得少。
 *
 * ⚠️ 必须带上「不丢包」这个条件。丢包也会让收到的帧率掉下来，
 * 那种情况是本地网络问题，说成「主播扛不住」会让观众白白去等一个不会好的东西。
 */
const HOST_SLOW_RATIO = 0.6
/** 主播那边的基准帧率（broadcast.ts 的 DEFAULT_FPS）。观众拿不到真值，按这个比 */
const ASSUMED_HOST_FPS = 30

function deadHandle(): RuntimeHandle {
  return { destroy: () => {}, caps: new Set<Capability>() }
}

export function mount(container: HTMLElement, options: MountOptions): RuntimeHandle {
  const rt = getT().runtime
  const live = options.live

  if (!liveEnabled()) {
    options.onError?.(rt.liveNotConfigured, 'config')
    return deadHandle()
  }
  if (!live?.roomId) {
    options.onError?.(rt.liveNoRoom, 'config')
    return deadHandle()
  }

  let destroyed = false
  let socket: LiveSocket | null = null
  /* ---- 事件流观众（SRS 房默认这条，见文件头） ---- */
  /** 当前用事件流而不是 socket.io 收房间事件 */
  let streamMode = false
  /** 当前那条事件流；断了 / 换掉了就是 null */
  let streamConn: LiveStreamConnection | null = null
  /** welcome 前还拿不到连接对象；单独保留取消器，销毁时也能立即释放服务端观众名额。 */
  let streamOpenController: AbortController | null = null
  /** 事件流的会话令牌（换票 / 催主播 / 发弹幕都要带它） */
  let streamSession = ''
  /** 每开一条流 +1；回调对不上号的是已经作废的旧流，一律忽略 */
  let streamGen = 0
  let streamRetryTimer = 0
  let streamRetryCount = 0
  let streamStableHeartbeats = 0
  let streamConnecting = false
  /** 正在改连 socket.io（上场当 2P / 事件流走不通） */
  let switchingToSocket = false
  let upgradeTimer = 0
  let upgradeAttempts = 0
  let pc: RTCPeerConnection | null = null
  let srsPc: RTCPeerConnection | null = null
  let transport: 'p2p' | 'srs' = 'p2p'
  let srsGrant = ''
  let srsReady = false
  let srsPlayInFlight = false
  let srsPlayGeneration = 0
  let srsRetryCount = 0
  let srsRetryTimer = 0
  let srsTracks = new Set<MediaStreamTrack>()
  /** 这张播放票是什么时候拿到的（服务端只给 2 分钟） */
  let srsGrantAt = 0
  /** 当前这条拉流是什么时候建的；连着却迟迟不出帧时按它判「卡死」 */
  let srsPcStartedAt = 0
  /** 画面从什么时候开始拉不回来（见 SRS_RECOVER_BUDGET_MS）；0 = 现在好好的 */
  let srsLostAt = 0
  /** 直连 SRS 从没连上就 failed 过：这条网络多半封了 8000 端口，之后带自建 TURN（见 services/liveSrsIce.ts） */
  let srsRelay = false
  /** 这一次挂载期间拉到过 SRS 画面没有；ready 再次到来时据此错开重拉 */
  let srsEverWatched = false
  /** 点对点协作通道的重试次数（SRS 房里它只承载 2P 输入） */
  let coopRetryCount = 0
  /** 观众端也有一条「整条流都断了」的判据：带声音的流连续这么多轮一个字节都没有 */
  let srsSilentStreak = 0
  const mediaConnectionState = () => (transport === 'srs' ? srsPc : pc)?.connectionState
  /** 信令（不论是事件流还是 socket.io）此刻连着：换票、催主播、各种恢复动作都要它 */
  const signalingUp = () => (streamMode ? Boolean(streamConn && streamSession) : Boolean(socket?.connected))
  /** 当前这条 pc 对应主播那边的代号；不匹配的 ICE 候选是上一轮的，扔掉 */
  let pcGen: number | undefined
  /** 这条 pc 已经吃过一个 offer 了 —— 再来一个就是新一轮，得换连接 */
  let pcOffered = false
  /** 远端描述到之前收到的候选先攒着，否则 addIceCandidate 会报错 */
  let pendingIce: RTCIceCandidateInit[] = []
  let hostId: string | null = null
  let hostAway = false
  /** 曾经成功进过房（之后的 watch 都是「重新 watch」，失败的意义不一样） */
  let joined = false
  /**
   * 这一次观看的身份钥匙，随每次 watch 发给服务端（见 server/src/live.js 的「观众换了 socket」）。
   * 信令重连后 socket.id 会换，服务端凭它认出还是同一个人：不多算人数、不把我们挤出满员的房间、
   * 画面还连着就不让主播重建连接。随机、只发给服务端，别人拿不到。
   */
  const viewerKey = (() => {
    try {
      return crypto.randomUUID().replace(/-/g, '')
    } catch {
      return Math.random().toString(36).slice(2) + Date.now().toString(36)
    }
  })()
  /**
   * 主播冻着（切后台）的时候来了一次「该重连了」（pc failed / 主播说抓不到画面）—— 当时不能动
   * （冻着期间要多少轮 offer 都等不到帧），记下来，等它一回前台就补上。
   * 不记的话：解冻那一刻只看 `!gotFrame`，而我们早就见过帧了 → 没人再去要 offer，
   * 观众对着一条死掉的连接、状态栏却写着「在看」，永远不会自愈。
   */
  let thawRewatch = false
  /** 服务器已经不认这个房间了，但画面还在流；画面一断就是真的结束 */
  let orphan = false
  let watching = false
  let rewatchTimer = 0
  let disconnectTimer = 0
  let rewatchCount = 0
  /** 最近一次 watch 失败是不是临时故障；调用方据此决定要不要重新上闹钟。 */
  let lastWatchRetryable = false
  /** failed / 计时器 / socket connect 可能同时触发恢复；一次只允许一条 watch 在飞。 */
  let recoveryInFlight = false
  /** 站点配了 TURN 中继没有。没有的话「连不上」十有八九是穿不过 NAT，提示要说得具体些 */
  let hasTurn = false
  /**
   * ⚠️ 可变，而且每次建新连接之前都要刷。
   *
   * TURN 凭证是后端现签的短期凭证（默认一小时）。一场直播看两小时，中途主播信令重连
   * 一次、或者我们自己 rewatch 一次，都会**新建 PeerConnection** —— 用挂载那一刻取的
   * 那份就是拿过期凭证去连中继：需要走中继的观众（对称 NAT、移动网络）ICE 全灭，
   * 三次 rewatch 用完直接报「直播中断」，而且看直播这条路播放器不会自动重试，
   * 观众只能手动刷新页面。老观众（连接没重建过）一切正常，所以线上极难查。
   * 主播那边（broadcast.ts 的 addViewer）早就是每条连接现取的，观众这边一直漏着。
   */
  let iceServers: RTCIceServer[] = []
  /** 付费中继只允许在自建路线明确失败后尝试一次；连接重试不能反复扩大账单。 */
  let cloudflareFallbackAttempted = false
  /** 刷一遍 ICE 配置。按档位独立缓存，未过期时只读内存，不发请求 */
  const refreshIce = async (cloudflareFallback = false): Promise<boolean> => {
    if (destroyed) return false
    try {
      const next = await liveIceConfig({ cloudflareFallback })
      if (destroyed) return false
      // 不能把“拿到 STUN”误认为 Cloudflare 兜底已配置；没有凭证时保留原自建配置。
      if (cloudflareFallback && !next.turnSources?.includes('cloudflare')) return false
      iceServers = next.iceServers
      hasTurn = next.hasTurn
      return true
    } catch {
      /* 取不到就沿用上一次的，总比不连强 */
      return false
    }
  }
  /**
   * **真的有画面了**，而不是「连接建立了」。
   *
   * 这两件事差着一段可见的时间：PeerConnection 报 connected 只说明 ICE + DTLS 通了，
   * 第一个关键帧还在路上（编码、发送、解码都要时间）。以前一 connected 就
   * `onStart()` + 切成 watching，进度条当场消失，于是观众对着一块**黑屏**干等 ——
   * 而且如果对方压根没加视频轨（主播那边 addTrack 抛了之类），这块黑屏会一直黑下去，
   * 没有任何超时、没有任何提示。改成等到第一帧真的画出来为止。
   */
  let gotFrame = false
  /**
   * 帧在解码，但小得没有内容（2×2 那种）。
   *
   * 这是**主播端的源废了**，不是网络问题 —— 报错时必须和「连不上」分开说，
   * 否则观众会去换网络、换热点，折腾一件跟他毫无关系的事。
   */
  let tinyFrame = false
  /** 主播明说了「这一刻抓不到画面」（见 broadcast.ts 的 SignalData.error）。报错时优先于一切网络诊断 */
  let noSource = false
  /** 主播说抓不到画面之后，隔多久再去要一次。画布回来（Ruffle 读档重建大约 700ms）就能接上 */
  const NO_SOURCE_RETRY_MS = 2_500
  /** 第一帧的等待器（换连接时要撤掉，否则旧连接的回调会误报） */
  let frameWaiter: (() => void) | null = null
  /** 主播切到后台了：画面冻着，不是断了 */
  let hostFrozen = false
  /**
   * 本地收集到的候选类型（host / srflx / relay）。
   *
   * 只有 host 意味着**连公网地址都没问出来** —— STUN 不可达（比如默认那几台在墙外的），
   * 这时除非两边在同一个局域网里，否则必然连不上，跟主播在不在没有半点关系。
   * 拿它来把「网络根本没有通路」和「主播下播了」分开，不然报错永远是那句放之四海而皆准的废话。
   */
  const localCandidateTypes = new Set<string>()
  const stream = new MediaStream()

  const host = document.createElement('div')
  host.style.cssText = 'position:relative;width:100%;height:100%;background:#000;display:flex;align-items:center;justify-content:center'
  const video = document.createElement('video')
  video.autoplay = true
  video.playsInline = true
  video.style.cssText = 'width:100%;height:100%;object-fit:contain;background:#000;image-rendering:pixelated'
  video.srcObject = stream
  host.appendChild(video)

  /**
   * 带声音的自动播放多半会被浏览器拦下（没有用户手势）。以前的做法是拦下就拦下，
   * 观众对着黑屏不知道该干什么。现在：被拦就先静音播出画面，挂一个「点一下开声」的角标。
   */
  const unmuteHint = document.createElement('button')
  unmuteHint.type = 'button'
  unmuteHint.textContent = rt.liveUnmute
  unmuteHint.style.cssText =
    'position:absolute;left:50%;bottom:12px;transform:translateX(-50%);display:none;padding:6px 12px;border:0;border-radius:999px;' +
    'background:rgba(0,0,0,.7);color:#fff;font:600 12px/1 system-ui,sans-serif;cursor:pointer;backdrop-filter:blur(4px)'
  host.appendChild(unmuteHint)
  container.appendChild(host)

  const tryPlay = () => {
    void video.play().catch(() => {
      if (destroyed || video.muted) return
      video.muted = true
      unmuteHint.style.display = 'block'
      void video.play().catch(() => {})
    })
  }
  const unmute = () => {
    video.muted = false
    unmuteHint.style.display = 'none'
    void video.play().catch(() => {})
  }
  const onClick = () => (video.muted && unmuteHint.style.display !== 'none' ? unmute() : tryPlay())
  host.addEventListener('click', onClick)

  /**
   * 连不上时到底该说什么。
   *
   * 拿本地收集到的候选类型判断：一个公网候选都没有（只有 host），就是这条网络出不去，
   * 说「可能是对方下播了」纯属误导 —— 用户会一直重试一件永远不可能成功的事。
   */
  const diagnose = (): string => {
    // 主播自己说了抓不到画面：这是最确定的一条，什么网络诊断都不用做
    if (noSource) return rt.liveNoSource
    /**
     * 先看有没有收到过帧。收到了就说明 ICE 早就通了，
     * 再去谈 STUN / TURN 是把观众往错误的方向支 —— 问题在主播推的画面上。
     */
    if (tinyFrame) {
      console.warn(`[live] 主播推过来的画面只有 ${video.videoWidth}×${video.videoHeight}，源废了，与网络无关`)
      return rt.liveBadFrame
    }
    /**
     * 通道通了、轨也在，但一帧都没到（轨一直 muted）：是**主播那边不出帧**，不是网络。
     * 实测（真 Chromium 环回）：画布静止时后进的观众就是这个形状 —— 游戏暂停、Flash 停在静态菜单、
     * 或者主播的浏览器没有 Insertable Streams 补不了帧。说「连不上」会让人去换热点，白折腾。
     */
    const vt = stream.getVideoTracks()[0]
    // 走到 diagnose() 就说明一帧都没画出来（看门狗只在 !watching 时叫它），所以这里不用再看 gotFrame。
    // ⚠️ 别拿 track.muted 当判据：实测源曾经出过帧再静止时，后进观众的轨可能报 muted=false 却一帧没有。
    if (mediaConnectionState() === 'connected' && vt) {
      console.warn(`[live] 已连上主播（轨 muted=${vt.muted}），但对方一帧都没发出来（游戏暂停 / 静止画面 / 主播浏览器不出帧）`)
      return rt.liveHostIdle
    }
    if (transport === 'srs') {
      // SRS 房：主播一直没推上来，和观众这边的网络无关；推上来了却拉不到，就是这条网络到不了媒体服务器
      if (!srsReady) return rt.liveTimeout
      if (srsPc || srsLostAt) return rt.liveNoRoute
      return rt.liveTimeout
    }
    const outward = localCandidateTypes.has('srflx') || localCandidateTypes.has('relay')
    if (!outward) {
      console.warn('[live] 只收集到 host 候选，拿不到公网地址（STUN 不可达？）hasTurn=', hasTurn)
      return rt.liveNoRoute
    }
    if (!hasTurn) console.warn('[live] 有公网候选但配不上对，且站点没有 TURN 中继兜底')
    return rt.liveTimeout
  }

  const watchdog = window.setTimeout(() => {
    if (!destroyed && !watching) {
      live.onState?.('error')
      options.onError?.(diagnose(), 'runtime')
    }
  }, CONNECT_BUDGET_MS)

  const caps = new Set<Capability>(['volume', 'screenshot', 'record'])

  /**
   * 收掉事件流，之后它的回调一律不算数。直播结束 / 报错 / 销毁 / 已经改连 socket 时用：
   * 不收的话服务端随后关流，onEnd 会当成断线去重连，重连回一个 not found，把「直播已结束」盖成「不存在」。
   */
  const stopStream = () => {
    streamGen++
    const opening = streamOpenController
    streamOpenController = null
    opening?.abort()
    window.clearTimeout(streamRetryTimer)
    streamRetryTimer = 0
    window.clearTimeout(upgradeTimer)
    upgradeTimer = 0
    const conn = streamConn
    streamConn = null
    streamSession = ''
    conn?.close()
  }

  const fail = (msg: string) => {
    if (destroyed) return
    window.clearTimeout(watchdog)
    window.clearTimeout(rewatchTimer)
    window.clearTimeout(disconnectTimer)
    disconnectTimer = 0
    stopStream()
    closeSrsPlayer()
    live.onState?.('error')
    options.onError?.(msg, 'runtime')
  }

  /**
   * 等这条 <video> 真的画出第一帧。
   *
   * 首选 `requestVideoFrameCallback` —— 它的语义正是「一帧已经可以拿去显示了」，
   * 比 loadeddata / playing 都准。不支持的浏览器退回事件 + 轮询 videoWidth：
   * 有尺寸就说明解码器已经吃到东西了。
   */
  /**
   * 上报流的分辨率。**只报可用的尺寸**（usableVideoSize）——
   * 一条 2×2 的废流报上去会让上层把舞台限成 6×6 像素，比不报糟得多。
   */
  let reportedSize = ''
  const reportSize = () => {
    if (destroyed) return
    const w = video.videoWidth
    const h = video.videoHeight
    if (!usableVideoSize(w, h)) return
    const key = `${w}x${h}`
    if (key === reportedSize) return
    reportedSize = key
    options.onGeometry?.({ width: w, height: h })
  }

  /*
    主播换游戏 / 换布局时流的分辨率会变（NDS 切上下叠、从 NES 换到 DOS）。
    `resize` 正是「这条轨的尺寸变了」，不挂的话观众端无法跟上游戏布局变大。
    上层会保留本局见过的最大有效尺寸；带宽导致的缩小不再牵着播放器一起缩。
  */
  video.addEventListener('resize', reportSize)

  const waitForFirstFrame = (onFrame: () => void) => {
    frameWaiter?.()
    let done = false
    const fire = () => {
      if (done || destroyed) return
      done = true
      cleanup()
      onFrame()
    }
    const vid = video as HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: () => void) => number
      cancelVideoFrameCallback?: (handle: number) => void
    }
    let rvfc = 0
    let poll = 0
    const onEvent = () => {
      if (video.videoWidth <= 0) return
      /**
       * ⚠️ 有尺寸 ≠ 有画面。
       *
       * 以前这里是 `videoWidth > 0` 就 fire()，于是一条 2×2 的黑屏轨也算「第一帧到了」：
       * markWatching() 把看门狗清掉、进度条撤掉，剩下一块永远黑、永远不报错的屏
       * （2026-09-06 线上就是这么发生的）。「等第一帧」防住了「一帧都没有」，
       * 没防住「帧是废的」—— 这里补上。
       *
       * 不 fire 也不立刻报错：接着等。主播那边把播放器布局好之后画布会重建，
       * 轨会跟着变大（实测会），真的一直不好就由看门狗按 diagnose() 说清楚是谁的问题。
       */
      if (!usableVideoSize(video.videoWidth, video.videoHeight)) {
        tinyFrame = true
        return
      }
      tinyFrame = false
      /*
        把**流的真实分辨率**报上去。以前这一路一次都没报过几何，
        于是观众端的舞台按平台查表（`desktopScreenAspect` 默认 16:9），
        画面在里面再 contain 一次 —— 而真正要紧的是：上层不知道流多大，
        就没法按「原生分辨率的几倍」限画面大小（见 screenAspect.ts 的 liveStageStyle）。
        这是站长报的「大播放器 → 串流画面很糊」的前提条件。
      */
      reportSize()
      fire()
    }
    const cleanup = () => {
      if (rvfc && vid.cancelVideoFrameCallback) vid.cancelVideoFrameCallback(rvfc)
      if (poll) window.clearInterval(poll)
      video.removeEventListener('loadeddata', onEvent)
      video.removeEventListener('playing', onEvent)
      frameWaiter = null
    }
    frameWaiter = () => {
      done = true
      cleanup()
    }
    if (typeof vid.requestVideoFrameCallback === 'function') {
      // 自续：rVFC 只回调一次，而第一帧可能是废的，得盯着后面的帧等它变好
      const onRvfc = () => {
        onEvent()
        if (!done && !destroyed && vid.requestVideoFrameCallback) rvfc = vid.requestVideoFrameCallback(onRvfc)
      }
      rvfc = vid.requestVideoFrameCallback(onRvfc)
    }
    video.addEventListener('loadeddata', onEvent)
    video.addEventListener('playing', onEvent)
    // 兜底：有些浏览器上面几条都不触发（自动播放被拦、轨到得早于监听），轮询最稳
    poll = window.setInterval(onEvent, 250)
    onEvent()
  }

  /* ---- 观众端链路质量采样 ---- */
  let linkTimer = 0
  /** 某些浏览器 getStats 会慢过一个周期；只允许一份采样在途，避免重叠结果互相覆盖基线。 */
  let linkStatsInFlight = false
  /** 第一次读到累计计数只建立基线，不把握手阶段的数据误算成观看期网络质量。 */
  let linkBaselineReady = false
  /** ICE 统计 ID 会跨 PeerConnection 重用；跟踪连接对象与路径代次，且只上报是否换路。 */
  const candidateRouteTracker = new LiveCandidateRouteTracker()
  /** 上一轮的累计值，用来算这一段区间的增量（getStats 给的是从头累计的） */
  let lastPkts = { received: 0, lost: 0, bytes: 0, mediaBytes: 0, decoded: 0, at: 0 }
  /** 房主在输入通道的 hello 里说了「我的视频轨带心跳」（见 coopSeat 的 ka） */
  let hostKeepAlive = false
  /** 连续几轮一帧都没解出来。到 STALL_SAMPLES 就当画面卡死 */
  let stallStreak = 0

  /**
   * 读一轮 inbound-rtp，判断「卡是谁的问题」。
   *
   * 用**区间增量**而不是累计值：累计丢包率会被开局握手那几秒的丢包长期拖住，
   * 网络早就好了，读数还挂在高位 —— 观众看到的就是一句永远不消失的「你的网络不稳」。
   */
  const sampleLink = async () => {
    const activePc = transport === 'srs' ? srsPc : pc
    if (destroyed || !activePc || !gotFrame || linkStatsInFlight) return
    linkStatsInFlight = true
    try {
      const report = await activePc.getStats()
      if (destroyed || (transport === 'srs' ? srsPc !== activePc : pc !== activePc) || !gotFrame) return
      let fps = 0
      let received = 0
      let lost = 0
      let bytes = 0
      let decoded = 0
      const stats: unknown[] = []
      report.forEach((stat) => {
        stats.push(stat)
        if (!isVideoRtpStat(stat, 'inbound-rtp')) return
        // isVideoRtpStat 只承诺跨浏览器都能读到的兼容字段；这里的 stat 实际来自
        // getStats()，标准 RTCStats 字段由浏览器保证，显式过 unknown 才不会把兼容类型误当完整接口。
        const t = stat as unknown as RTCStats & { framesPerSecond?: number; packetsReceived?: number; packetsLost?: number; bytesReceived?: number; framesDecoded?: number }
        if (typeof t.framesPerSecond === 'number') fps = t.framesPerSecond
        if (typeof t.framesDecoded === 'number') decoded += t.framesDecoded
        if (typeof t.packetsReceived === 'number') received += t.packetsReceived
        if (typeof t.bytesReceived === 'number') bytes += t.bytesReceived
        // packetsLost 可以是负数（重排序被算回来），夹到 0
        if (typeof t.packetsLost === 'number') lost += Math.max(0, t.packetsLost)
      })
      const inboundBytes = inboundRtpByteCounts(stats)

      const now = performance.now()
      const candidate = selectedCandidatePairInfo(stats)
      const rttMs = candidate.rttMs
      // 浏览器可能在新 PeerConnection 里复用相同的统计 ID；换路消息在 DataChannel 真正接收前保留待发。
      const routeChanged = observeLiveCandidateRoute(transport, candidateRouteTracker, activePc, candidate.id, rttMs)
      if (!linkBaselineReady) {
        lastPkts = { received, lost, bytes, mediaBytes: inboundBytes.totalBytes, decoded, at: now }
        linkBaselineReady = true
        return
      }
      const dRecv = Math.max(0, received - lastPkts.received)
      const dLost = Math.max(0, lost - lastPkts.lost)
      const elapsed = Math.max(1, now - lastPkts.at)
      const dBytes = Math.max(0, bytes - lastPkts.bytes)
      const dMediaBytes = Math.max(0, inboundBytes.totalBytes - lastPkts.mediaBytes)
      const dDecoded = Math.max(0, decoded - lastPkts.decoded)
      lastPkts = { received, lost, bytes, mediaBytes: inboundBytes.totalBytes, decoded, at: now }
      /*
        ⚠️ 首帧之后画面卡死，以前没有任何一条路能发现。
        ICE 一直 connected、轨也没 ended，只是解码器再也拿不到帧（2026-10-27 线上实测：
        一路解了 5 帧就停住，状态栏照写「在看」，要等观众自己刷新）。下面那条「包太少不下结论」
        的早退恰好把这种情形整个吞掉。带心跳的房主静止画面也每 500ms 补一帧，所以连续两轮
        （10 秒）零帧就是真卡死：当作断线重新要一轮 offer。没有心跳的房主（Safari / Firefox）
        画面一静止就合法地不出帧，不能这么判，否则暂停一下游戏观众就被反复重连到报错。
      */
      /*
        SRS 房另一条「整条流都死了」的判据：主播推的流带声音时，Opus 静音也照发包，
        连续两轮（10 秒）一个字节都收不到就是 SFU 那一路断了（主播换了上行而 SRS 没把它接到我们这条拉流上、
        或者链路静默失效）。不看视频帧：游戏暂停时视频合法地不出帧。
      */
      if (transport === 'srs' && activePc === srsPc && inboundBytes.hasAudioStats && dMediaBytes === 0 && stream.getAudioTracks().length > 0 && !hostFrozen && !hostAway && srsReady) {
        srsSilentStreak += 1
        if (srsSilentStreak >= STALL_SAMPLES) {
          srsSilentStreak = 0
          gotFrame = false
          window.clearInterval(linkTimer)
          linkTimer = 0
          console.warn('[live] SRS 拉流 10 秒没有收到任何数据，重拉')
          scheduleSrsRetry(true)
          return
        }
      } else if (transport === 'srs') srsSilentStreak = 0
      if (dDecoded === 0 && hostKeepAlive && !hostFrozen && !hostAway && signalingUp()) {
        stallStreak += 1
        if (stallStreak >= STALL_SAMPLES) {
          stallStreak = 0
          gotFrame = false
          window.clearInterval(linkTimer)
          linkTimer = 0
          void rewatch()
          return
        }
      } else stallStreak = 0
      // 这一段区间里几乎没收到包就别对丢包下结论；但 ICE 已明确换路时仍要通知主播重建 RTT 基线。
      const hasEnoughPackets = dRecv + dLost >= 50
      if (!hasEnoughPackets && !routeChanged) return
      const loss = hasEnoughPackets ? dLost / (dRecv + dLost) : 0
      const kbps = Math.round((dBytes * 8) / elapsed)
      // SFU 不能单给弱网观众降码率；能做的是让 NACK 重传赶得上播放（见 services/liveSrsIce.ts）
      if (hasEnoughPackets && transport === 'srs' && activePc === srsPc) tuneLiveSrsJitter(activePc, { loss, rttMs })

      // 每位观众只把自己的质量回给主播；主播据此只调这一条 sender。
      // 走已有 DataChannel，不经过信令服务器，也不会让弱网观众拖累全房。
      if (transport !== 'srs') {
        const sent = sendCoop({ t: 'q', loss, rtt: rttMs, fps: Math.round(fps), kbps, ...(routeChanged ? { routeChanged: true } : {}) })
        if (routeChanged) candidateRouteTracker.acknowledge(sent)
      }

      const verdict: LinkQuality['verdict'] =
        loss >= LOSS_BAD ? 'local' : fps > 0 && fps < ASSUMED_HOST_FPS * HOST_SLOW_RATIO ? 'host' : 'ok'
      live.onLinkQuality?.({ verdict, fps: Math.round(fps), loss, rttMs })
    } catch {
      /* 统计接口失败不影响画面；下一轮继续读 */
    } finally {
      linkStatsInFlight = false
    }
  }

  /** 第一帧到了：这才算真的「在看」 */
  const markWatching = () => {
    gotFrame = true
    window.clearTimeout(watchdog)
    window.clearTimeout(rewatchTimer)
    rewatchCount = 0
    srsRetryCount = 0
    srsLostAt = 0
    srsSilentStreak = 0
    if (transport === 'srs') srsEverWatched = true
    if (!watching) {
      watching = true
      options.onStart?.()
    }
    // 有画面了才开始采样：没画面时读出来的全是握手期的噪声
    if (!linkTimer) {
      stallStreak = 0
      lastPkts = { received: 0, lost: 0, bytes: 0, mediaBytes: 0, decoded: 0, at: 0 }
      linkBaselineReady = false
      linkTimer = window.setInterval(() => void sampleLink(), LINK_STATS_INTERVAL_MS)
    }
    // 立即只读一次作为基线；否则首个 5 秒样本会把握手和首帧等待期的累计丢包算进来。
    void sampleLink()
    live.onState?.(hostFrozen ? 'host-away' : 'watching')
  }

  const closeSrsPlayer = () => {
    window.clearTimeout(srsRetryTimer)
    srsRetryTimer = 0
    srsPlayGeneration++
    srsPlayInFlight = false
    srsPcStartedAt = 0
    srsSilentStreak = 0
    const old = srsPc
    srsPc = null
    if (old) {
      old.ontrack = null
      old.onconnectionstatechange = null
      old.oniceconnectionstatechange = null
      try { old.close() } catch { /* ignore */ }
    }
    for (const track of srsTracks) {
      track.onended = null
      stream.removeTrack(track)
    }
    srsTracks.clear()
  }

  /** 这条拉流还值得留着吗：在握手、或者已经通了（卡死的判定另算，见 srsPlayerStuck） */
  const srsPlayerAlive = () => {
    const state = srsPc?.connectionState
    return state === 'new' || state === 'connecting' || state === 'connected'
  }

  /** 建了太久还没出第一帧：协商成功了却一直没通，或者通了却一个关键帧都没等到 */
  const srsPlayerStuck = () => Boolean(srsPc && !gotFrame && srsPcStartedAt && performance.now() - srsPcStartedAt > SRS_PENDING_MAX_MS)

  /**
   * 换一张播放票。走 `srs-play-grant`，不走 watch：watch 会让主播重建我的协作连接（viewer-joined），
   * 而换票只是为了重拉视频。老服务端没有这个事件（ack 超时）时才退回 watch。
   */
  const refreshSrsGrant = async (): Promise<boolean> => {
    if (streamMode) {
      const session = streamSession
      if (destroyed || !session) return false
      try {
        const data = await liveStreamGrant(live.roomId, session)
        // 事件流断开后可能已经用新 session 进房；旧请求晚到时不能覆盖新票。
        if (destroyed || !streamMode || streamSession !== session) return false
        srsGrant = data.srsGrant
        srsGrantAt = Date.now()
        srsReady = data.srsReady
        return true
      } catch (e) {
        if (destroyed || !streamMode) return false
        // 404：会话不认了（流其实已经断了、服务端把我当离房）—— 重新进房，welcome 里会带新票
        if (e instanceof LiveStreamCallError && e.status === 404 && streamSession === session) restartStream()
        return false
      }
    }
    const s = socket
    if (destroyed || !s?.connected) return false
    try {
      const data = await new Promise<{ srsGrant?: string; srsReady?: boolean }>((resolve, reject) => {
        const timer = window.setTimeout(() => reject(new Error('srs-play-grant timeout')), 5_000)
        s.emit('srs-play-grant', {}, (err: string | null, payload: { srsGrant?: string; srsReady?: boolean }) => {
          window.clearTimeout(timer)
          if (err) reject(new Error(err))
          else resolve(payload)
        })
      })
      // socket 换代后旧 ack 不能覆盖新房间状态；弱网下旧连接的回包可能明显晚于重连。
      if (destroyed || socket !== s || !s.connected || streamMode) return false
      if (data?.srsGrant) {
        srsGrant = data.srsGrant
        srsGrantAt = Date.now()
      }
      srsReady = Boolean(data?.srsReady)
      return Boolean(srsGrant)
    } catch (e) {
      if (destroyed) return false
      // 不在名单里了（服务端重启 / 被当成离房）或老服务端：重新 watch 一次，顺带拿新票和 ready 状态
      if (recoveryInFlight) return false
      console.warn('[live] 换 SRS 播放票失败，改为重新进房：', e instanceof Error ? e.message : e)
      recoveryInFlight = true
      try {
        return await watch(false)
      } finally {
        recoveryInFlight = false
      }
    }
  }

  /**
   * 安排一次重拉。退避到 15 秒封顶、不设次数上限：
   *   · 还没看到过画面 —— 由 75 秒的总看门狗决定什么时候放弃，这里只管一直试；
   *   · 看到过画面 —— 连续 SRS_RECOVER_BUDGET_MS 拉不回来才报「断了」。
   * 主播不在 / 切后台 / 信令断着时这里不动，由 host-back、host-frozen、connect 那几条路接着推进。
   */
  const scheduleSrsRetry = (immediate = false) => {
    if (destroyed || transport !== 'srs' || srsRetryTimer) return
    if (!srsLostAt) srsLostAt = Date.now()
    if (srsEverWatched && Date.now() - srsLostAt > SRS_RECOVER_BUDGET_MS) {
      fail(rt.liveLost)
      return
    }
    const baseDelay = immediate ? 0 : Math.min(SRS_RETRY_MAX_DELAY_MS, 1_000 * 2 ** Math.min(srsRetryCount++, 4))
    // 一场直播的观众会同时收到同一个恢复事件；错开 WHEP 重试能压低瞬时握手峰值。
    const delay = Math.round(baseDelay * (0.8 + Math.random() * 0.4)) + (immediate ? Math.round(Math.random() * 400) : 0)
    live.onState?.(gotFrame ? 'reconnecting' : srsEverWatched ? 'reconnecting' : 'connecting')
    srsRetryTimer = window.setTimeout(() => {
      srsRetryTimer = 0
      // 信令断着：等它连回来（socket 的 connect → rejoin / 事件流的 welcome）时会接着拉。
      // 事件流没有自动重连之外的推手，画面也断了就别等退避，马上去进房
      if (!destroyed && streamMode && !streamConn) scheduleStreamReconnect(true)
      if (destroyed || !signalingUp() || hostAway || hostFrozen) return
      void (async () => {
        const fresh = await refreshSrsGrant()
        if (destroyed || transport !== 'srs') return
        // 主播的上行还没回来：等 srs-state ready，那一刻会自己重拉
        if (!srsReady || !fresh) return
        void startSrsPlayer(true)
      })()
    }, delay)
  }

  /**
   * 建一条 SRS 拉流。
   *
   * ⚠️ force=false 时**还活着的拉流一律不动**。以前 watch / srs-state / 各种恢复路径都会调到这里，
   * 而它只认 `connected`：一条正在握手的拉流（弱网下 DTLS 要好几秒）会被下一次 watch 当场拆掉重来，
   * 越弱的网越连不上。只有确认坏了（failed / 断流 / 卡死）的路径才传 force=true。
   */
  const startSrsPlayer = async (force = false) => {
    if (destroyed || transport !== 'srs' || !srsReady || !srsGrant || srsPlayInFlight) return
    if (!force && srsPlayerAlive() && !srsPlayerStuck()) return
    closeSrsPlayer()
    const generation = ++srsPlayGeneration
    srsPlayInFlight = true
    let next: RTCPeerConnection
    try {
      // 票快过期就先换，免得协商白跑一轮 403
      if (Date.now() - srsGrantAt > SRS_GRANT_REFRESH_MS) await refreshSrsGrant()
      const iceServers = await liveSrsIceServers({ relay: srsRelay })
      if (generation !== srsPlayGeneration) return
      if (destroyed || transport !== 'srs' || !srsReady || !srsGrant) {
        srsPlayInFlight = false
        return
      }
      // 默认不配 ICE 服务器、不等候选：SRS 是 ICE-lite，只认我们打过去的 STUN 来源地址
      next = new RTCPeerConnection(srsPeerConfiguration(iceServers))
    } catch (error) {
      if (generation === srsPlayGeneration) {
        srsPlayInFlight = false
        console.warn('[live] 当前浏览器无法创建 SRS 播放连接：', error)
        scheduleSrsRetry()
      }
      return
    }
    srsPc = next
    srsPcStartedAt = performance.now()
    let everConnected = false
    next.ontrack = (event) => {
      if (destroyed || srsPc !== next) return
      const tracks = event.streams[0]?.getTracks() ?? [event.track]
      for (const track of tracks) {
        if (srsTracks.has(track)) continue
        for (const old of srsTracks) {
          if (old.kind !== track.kind) continue
          old.onended = null
          stream.removeTrack(old)
          srsTracks.delete(old)
        }
        srsTracks.add(track)
        stream.addTrack(track)
        if (track.kind === 'video') {
          track.onended = () => {
            if (destroyed || srsPc !== next || !srsTracks.has(track)) return
            gotFrame = false
            frameWaiter?.()
            if (hostFrozen || hostAway) live.onState?.('host-away')
            else scheduleSrsRetry()
          }
          waitForFirstFrame(markWatching)
        }
      }
      // 基线抖动缓冲；有丢包时 sampleLink 再按 RTT 放大（见 services/liveSrsIce.ts）
      tuneLiveSrsJitter(next, { loss: 0 })
      tryPlay()
    }
    let disconnectedTimer = 0
    const stateChanged = () => {
      if (destroyed || srsPc !== next) return
      const state = next.connectionState
      if (state !== 'disconnected' && disconnectedTimer) {
        window.clearTimeout(disconnectedTimer)
        disconnectedTimer = 0
      }
      if (state === 'connected') {
        everConnected = true
        srsRetryCount = 0
        if (gotFrame) live.onState?.(hostFrozen ? 'host-away' : 'watching')
      } else if (state === 'failed' || state === 'closed') {
        // 从没连上就失败：这条网络到不了 SRS 的 8000 端口，之后带自建中继再试
        if (!everConnected && state === 'failed' && !srsRelay) {
          srsRelay = true
          console.warn('[live] 直连 SRS 失败，之后改经自建 TURN 中继拉流')
        }
        gotFrame = false
        scheduleSrsRetry()
      } else if (state === 'disconnected' && !disconnectedTimer) {
        live.onState?.(hostAway ? 'host-away' : 'reconnecting')
        disconnectedTimer = window.setTimeout(() => {
          disconnectedTimer = 0
          if (!destroyed && srsPc === next && next.connectionState === 'disconnected') {
            gotFrame = false
            scheduleSrsRetry(true)
          }
        }, SRS_DISCONNECTED_GRACE_MS)
      }
    }
    next.onconnectionstatechange = stateChanged
    next.oniceconnectionstatechange = stateChanged
    try {
      const audio = next.addTransceiver('audio', { direction: 'recvonly' })
      const video = next.addTransceiver('video', { direction: 'recvonly' })
      preferLiveSrsCodecs(audio, 'audio')
      preferLiveSrsCodecs(video, 'video')
      const offer = await next.createOffer()
      await next.setLocalDescription(offer)
      // offer 落地就提交，不等候选（原因见 services/liveSrsIce.ts）
      const answer = await exchangeLiveSrsSdp('play', live.roomId, srsGrant, srsOfferSdp(next))
      if (destroyed || srsPc !== next) return
      await next.setRemoteDescription(answer)
    } catch (error) {
      if (!destroyed && srsPc === next) {
        const status = liveSrsErrorStatus(error)
        console.warn(`[live] SRS 拉流协商失败（${status || '网络'}），稍后重试：`, error)
        closeSrsPlayer()
        // 403：票过期或我已不在名单上，下一轮先换票；409：主播的上行刚掉，等 srs-state ready
        if (status === 403) srsGrantAt = 0
        if (status === 409) srsReady = false
        else scheduleSrsRetry()
      }
    } finally {
      if (generation === srsPlayGeneration && srsPc === next) srsPlayInFlight = false
    }
  }

  /**
   * SRS 房的「画面没有 / 断了，想办法」。和点对点那套 rewatch 分开：那套是向主播要一轮新 offer，
   * 而 SRS 房的视频根本不经过主播的 offer —— 照搬只会让主播反复重建协作连接，视频一点没好。
   */
  const srsRecover = async () => {
    if (destroyed || !signalingUp() || hostAway) return
    if (hostFrozen) {
      thawRewatch = true
      return
    }
    thawRewatch = false
    window.clearTimeout(rewatchTimer)
    if (!srsReady) {
      // 看过画面之后主播的上行一直没回来：按同一个预算判「断了」（首连由 75 秒看门狗管）
      if (srsEverWatched) {
        if (!srsLostAt) srsLostAt = Date.now()
        if (Date.now() - srsLostAt > SRS_RECOVER_BUDGET_MS) return fail(rt.liveLost)
      }
      /*
        主播的上行还没到 SRS。重新 watch 一次就是在催它：服务端会再发一条 viewer-joined，
        主播那边据此检查上行（它可能刚好错过了人数广播）。催的次数有限，但闹钟一直上着，
        上行一回来 srs-state 就会把画面接上。
        事件流观众没有 watch 可重发，走 nudge：服务端把人数再发给主播一次，效果一样，
        还不会让主播重建任何连接。
      */
      if (!recoveryInFlight && rewatchCount < REWATCH_MAX) {
        rewatchCount += 1
        recoveryInFlight = true
        try {
          if (streamMode) await nudgeHost()
          else await watch(true)
        } finally {
          recoveryInFlight = false
        }
      }
      if (!destroyed && !gotFrame && !hostAway && !srsReady) armRewatch()
      return
    }
    if (gotFrame && srsPc?.connectionState === 'connected') return
    if (srsPlayerAlive() && !srsPlayerStuck()) {
      // 还在握手：再给它一点时间，到点仍没帧再来
      armRewatch(SRS_PENDING_MAX_MS)
      return
    }
    scheduleSrsRetry(true)
    if (!gotFrame) armRewatch()
  }

  /**
   * SRS 房里点对点协作通道（只承载上场当 2P）失败了：有限次重新要一轮 offer，**永远不报错**。
   * 以前它和视频共用 rewatch 的次数：观众在对称 NAT 后、站点又没 TURN 时，这条通道注定连不上，
   * 三次用完直接 fail() —— 一场 SRS 视频好好的直播被一个用不上的 2P 通道判了死刑。
   */
  const coopRecover = async () => {
    if (destroyed || !socket?.connected || recoveryInFlight || hostAway || hostFrozen) return
    if (coopRetryCount >= COOP_RETRY_MAX) return
    coopRetryCount += 1
    recoveryInFlight = true
    try {
      await refreshIce()
      if (!destroyed) await watch(true)
    } finally {
      recoveryInFlight = false
    }
  }

  /* ---------------- 「上场当 2P」：访客这一端 ---------------- */
  /**
   * 房主开的输入通道。**我们不建**（房主在 createOffer 之前建，通道随 SDP 过来），
   * 所以这里只等 ondatachannel。老版本的房主没有这条通道，就一直是 null ——
   * 那种情况下 requestSeat() 是空操作，UI 也不会画按钮（onCoop 没来过）。
   */
  let coopDc: RTCDataChannel | null = null
  /** 我现在有没有座位。所有 sendButton 都要过这一关 */
  let seated = false
  /** 房主说这一局 2P 读哪几颗键。屏幕手柄照它画 */
  let coopButtons: PadButton[] = []
  /** 我这边正按着的键。掉线 / 收座时要报一轮松开，别让房主那边卡住 */
  const coopDown = new Set<PadButton>()

  const sendCoop = (payload: Parameters<typeof encodeCoop>[0]): boolean => {
    if (!coopDc || coopDc.readyState !== 'open') return false
    try {
      coopDc.send(encodeCoop(payload))
      return true
    } catch {
      return false
    }
  }

  /**
   * 把还按着的键报一轮松开。
   *
   * ⚠️ 房主那边其实也会兜（收座时替我们补松开，见 coopSeat.ts），但两边都做才稳：
   * 「我主动下场」这条路上房主是被动的，等他察觉之前那几百毫秒里键还按着。
   */
  const releaseCoopKeys = () => {
    for (const b of coopDown) sendCoop({ t: 'k', b, d: false })
    coopDown.clear()
  }

  /** 座位状态变了：能力表跟着变（有座才画屏幕手柄），并报给上层 */
  const setSeated = (on: boolean, buttons?: PadButton[]) => {
    if (on === seated && (!buttons || buttons.join() === coopButtons.join())) return
    if (!on) releaseCoopKeys()
    seated = on
    coopButtons = on ? (buttons ?? coopButtons) : []
    /*
      有座 = 声明 touchpad 能力。这一句是整个功能里最省事的一步：
      播放器看到 touchpad + padButtons 就会把现成的 TouchPad 画出来，按下走 sendButton ——
      和手机上玩单机是同一条路，观众这边一行界面代码都不用新写。
    */
    if (on) caps.add('touchpad')
    else caps.delete('touchpad')
    options.onCaps?.(caps)
    live?.onSeat?.(on)
  }

  const bindCoopChannel = (dc: RTCDataChannel) => {
    coopDc = dc
    dc.onmessage = (ev) => {
      const msg = parseCoop(ev.data)
      // 房主发来的只有 hello / seat 两种；k / want 是访客往房主发的，收到只能是乱发
      if (!msg) return
      if (msg.t === 'hello') {
        hostKeepAlive = msg.ka === true
        coopButtons = msg.buttons ? [...msg.buttons] : []
        live?.onCoop?.(msg.coop)
      } else if (msg.t === 'seat') {
        setSeated(msg.on, msg.buttons ? [...msg.buttons] : undefined)
      }
    }
    dc.onclose = () => {
      if (coopDc === dc) coopDc = null
      // 通道没了 = 座位一定没了。清掉本地按着的键（发不出去也得清，不然下次上场是脏的）
      coopDown.clear()
      setSeated(false)
      live?.onCoop?.(false)
    }
  }

  /**
   * 访客自己的键盘 → 抽象按钮。
   *
   * 抽象按钮层在这里白赚一笔：访客按自己顺手的键（方向键或 WASD），
   * 房主那边映射成这一局 2P 真正读的键（Ruffle 的 keys.p2，比如火娃冰娃是 A/W/D）——
   * **两边键位不需要一致**，也不用告诉访客「你得按 A/W/D」。
   */
  const COOP_KEYMAP: Record<string, PadButton> = {
    ArrowUp: 'up',
    ArrowDown: 'down',
    ArrowLeft: 'left',
    ArrowRight: 'right',
    KeyW: 'up',
    KeyS: 'down',
    KeyA: 'left',
    KeyD: 'right',
    Space: 'a',
    KeyJ: 'a',
    KeyZ: 'a',
    KeyK: 'b',
    KeyX: 'b',
    Enter: 'start',
    ShiftLeft: 'select',
  }

  /** 按下 / 松开一颗抽象按钮（屏幕手柄和键盘共用这一条） */
  const pressCoop = (button: PadButton, down: boolean) => {
    if (!seated || destroyed) return
    // 这一局 2P 读不到的键不发：房主那边照样会丢，白占限流额度
    if (coopButtons.length && !coopButtons.includes(button)) return
    if (down === coopDown.has(button)) return
    if (down) coopDown.add(button)
    else coopDown.delete(button)
    if (!sendCoop({ t: 'k', b: button, d: down })) coopDown.delete(button)
  }

  const onCoopKey = (e: KeyboardEvent) => {
    // ⚠️ 必须让开输入框：这一页上就有弹幕框，不判的话打字时角色会跟着乱跑
    if (!seated || e.repeat || isTyping(e.target)) return
    const button = COOP_KEYMAP[e.code]
    if (!button) return
    e.preventDefault()
    pressCoop(button, e.type === 'keydown')
  }

  /**
   * 页面一失焦就把键全松开。
   *
   * 切标签页、切窗口时浏览器**不发 keyup** —— 访客切走的那一刻手正按着方向键，
   * 房主那边的角色就一直朝墙里跑，而访客自己什么都看不见（他已经不在这一页了）。
   */
  const onCoopBlur = () => {
    if (coopDown.size) releaseCoopKeys()
  }

  window.addEventListener('keydown', onCoopKey)
  window.addEventListener('keyup', onCoopKey)
  window.addEventListener('blur', onCoopBlur)

  const closePc = () => {
    window.clearTimeout(disconnectTimer)
    disconnectTimer = 0
    if (!pc) return
    const old = pc
    pc = null
    old.onconnectionstatechange = null
    old.ontrack = null
    old.onicecandidate = null
    old.ondatachannel = null
    /*
      换连接 = 座位一定要复位。新一轮 offer 会带一条新通道，房主如果还认我持座，
      他会在 onopen 里再发一次 seat（见 broadcast 的 openInput）。
      不复位的话：旧通道已经关了、按键发不出去，而界面还写着「你是 2P」。
    */
    coopDc = null
    coopDown.clear()
    setSeated(false)
    try {
      old.close()
    } catch {
      /* ignore */
    }
  }

  /** 换一条新连接。主播每轮 offer 都是新建的 PeerConnection，旧的那条接不了 */
  const freshPc = (gen: number | undefined) => {
    closePc()
    pcGen = gen
    pcOffered = false
    pendingIce = []
    // 这是“这一条连接”的诊断证据。若不清，上一轮见过 relay 会掩盖新一轮只有 host 的真实故障。
    localCandidateTypes.clear()
    /*
      SRS 房里这条点对点连接只装 2P 协作通道，画面在 srsPc 上：换它不能动画面的状态。
      以前这里不分房型，于是每次协作通道重来一轮 offer（coopRecover、观众从事件流改连 socket）
      都把 gotFrame 清掉 —— 20 秒后 srsRecover 看见「没帧又建了很久」，把一条好好的 SRS 拉流拆掉重拉，画面黑一下。
    */
    if (transport !== 'srs') {
      // 旧连接的等待器不能留着：它盯的是同一个 <video>，会把上一轮的残帧当成新连接通了
      frameWaiter?.()
      /**
       * ⚠️ 换连接就要重新证明有画面。
       *
       * gotFrame 以前只置位不复位，于是第一帧之后所有「等不到画面」的恢复逻辑全成了死代码：
       * ontrack 不再装等待器、connectionState 一到 connected 就报「在看」、
       * armRewatch 的 `!gotFrame` 永远为假。表现是画面停在上一路连接的最后一帧，
       * 状态却写着「📡 在看」，没有超时、没有提示、永远不会自愈。
       */
      gotFrame = false
      tinyFrame = false
      // 新 PeerConnection 的累计计数从零开始，不能拿上条连接的包数做差。
      lastPkts = { received: 0, lost: 0, bytes: 0, mediaBytes: 0, decoded: 0, at: 0 }
      stallStreak = 0
      linkBaselineReady = false
    }
    const next = new RTCPeerConnection({ iceServers })
    pc = next
    // 房主在他那边建的输入通道，随 SDP 过来（我们不建，见 coopDc 的注释）
    next.ondatachannel = (ev) => {
      if (ev.channel?.label === COOP_CHANNEL) bindCoopChannel(ev.channel)
    }
    next.ontrack = (ev) => {
      // 新一轮的轨替换旧一轮的同类轨：<video> 一直盯着同一个 MediaStream，不用重新赋 srcObject
      for (const track of ev.streams[0]?.getTracks() ?? [ev.track]) {
        if (stream.getTracks().includes(track)) continue
        for (const old of stream.getTracks()) {
          if (old.kind !== track.kind) continue
          old.onended = null
          stream.removeTrack(old)
        }
        stream.addTrack(track)
        if (track.kind === 'video') {
          track.onended = () => {
            // 媒体轨可以在 ICE 仍显示 connected 时单独结束（sender 替换失败、浏览器媒体管线重启）。
            // 只等 connectionState 变 failed 的话，这块最后一帧会永远冒充“正在观看”。
            if (destroyed || pc !== next || !stream.getTracks().includes(track)) return
            gotFrame = false
            frameWaiter?.()
            if (hostFrozen) {
              thawRewatch = true
              live.onState?.('host-away')
            } else if (hostAway) {
              live.onState?.('host-away')
            } else if (!socket?.connected) {
              live.onState?.('reconnecting')
            } else {
              // 远端视频轨已结束不是 ICE 断线证据：先走普通恢复，不能据此触发付费中继。
              void rewatch()
            }
          }
        }
      }
      tryPlay()
      // 轨到了就可以开始等第一帧 —— 比等 connectionState 变 connected 更早
      if (!gotFrame && ev.track.kind === 'video') waitForFirstFrame(markWatching)
    }
    next.onconnectionstatechange = () => {
      if (destroyed || pc !== next) return
      const s = next.connectionState
      if (transport === 'srs') {
        /*
          SRS 房里这条点对点连接只装 2P 协作通道，视频状态一概不看它：画面好坏由 srsPc 说了算。
          它连不上只影响「申请上场」，所以失败了走有限次的 coopRecover，绝不报错、也不碰视频。
        */
        if (s === 'connected') {
          window.clearTimeout(disconnectTimer)
          disconnectTimer = 0
          coopRetryCount = 0
        } else if (s === 'disconnected' && !disconnectTimer) {
          disconnectTimer = window.setTimeout(() => {
            disconnectTimer = 0
            if (!destroyed && pc === next && next.connectionState === 'disconnected' && socket?.connected) void coopRecover()
          }, DISCONNECTED_GRACE_MS)
        } else if (s === 'failed') {
          void coopRecover()
        }
        return
      }
      if (s === 'connected') {
        window.clearTimeout(disconnectTimer)
        disconnectTimer = 0
        /**
         * 通道通了 ≠ 有画面了。第一帧还在路上，这时候把进度条撤掉只会露出一块黑屏。
         * 看门狗**故意不在这里清** —— 连上了却一直没有画面（主播没加轨、编码器起不来）
         * 也必须能超时报错，而不是让人对着黑屏无限等。
         */
        if (gotFrame) live.onState?.('watching')
        else {
          live.onState?.('connecting')
          waitForFirstFrame(markWatching)
        }
      } else if (s === 'disconnected') {
        live.onState?.(hostAway ? 'host-away' : 'reconnecting')
        // 瞬断先留时间给 ICE 自己修；但不能无限等 failed —— 它在部分浏览器上永远不来。
        if (!disconnectTimer) {
          disconnectTimer = window.setTimeout(() => {
            disconnectTimer = 0
            if (destroyed || pc !== next || next.connectionState !== 'disconnected') return
            gotFrame = false
            if (hostFrozen) {
              thawRewatch = true
              live.onState?.('host-away')
            } else if (hostAway) {
              live.onState?.('host-away')
            } else if (!socket?.connected) {
              live.onState?.('reconnecting')
            } else {
              // 自建路线经过断线宽限仍未恢复，才申请一次 Cloudflare 末级兜底。
              void rewatch(!cloudflareFallbackAttempted)
            }
          }, DISCONNECTED_GRACE_MS)
        }
      } else if (s === 'failed') {
        window.clearTimeout(disconnectTimer)
        disconnectTimer = 0
        if (orphan) return fail(rt.liveLost) // 服务器早不认这个房间了，画面也断了：真的结束
        if (hostAway) return live.onState?.('host-away') // 主播回来会重新 offer
        if (!socket?.connected) return live.onState?.('reconnecting') // socket 连上会重新 watch
        // ICE 明确失败才触发付费兜底；普通“没收到首帧”仍只重试免费路线。
        void rewatch(!cloudflareFallbackAttempted)
      }
    }
    next.onicecandidate = (ev) => {
      if (ev.candidate?.type) localCandidateTypes.add(ev.candidate.type)
      // 用 pcGen 而不是参数 gen：首连时这条 pc 是空着等 offer 建的，代号要等 offer 到了才知道
      if (ev.candidate && socket?.connected && hostId && pc === next) {
        socket.emit('signal', { target: hostId, data: { candidate: ev.candidate.toJSON(), gen: pcGen } satisfies SignalData })
      }
    }
    return next
  }

  /**
   * 进房 / 重新进房。返回 false 表示这次没成功（错误已经处理）。
   *
   * `reoffer`：明确告诉服务端「我的画面断了，要一轮新 offer」。不带的话，服务端认出我们只是换了 socket
   * 时会让主播**保留**那条还在流的连接（viewer-rebound），而不是拆了重建。
   */
  const watch = async (reoffer = true, useCloudflareFallback = false): Promise<boolean> => {
    if (destroyed || !socket?.connected) return false
    lastWatchRetryable = false
    const s = socket
    let info: WatchAck
    try {
      info = await new Promise<WatchAck>((resolve, reject) => {
        const timer = window.setTimeout(() => reject(new Error('watch timeout')), 10_000)
        s.emit(
          'watch',
          { roomId: live.roomId, key: viewerKey, reoffer, ...(useCloudflareFallback ? { cloudflareFallback: true } : {}) },
          (err: string | null, data: WatchAck) => {
          window.clearTimeout(timer)
          if (err) reject(new Error(err))
          else resolve(data)
          },
        )
      })
    } catch (e) {
      if (destroyed) return false
      const msg = e instanceof Error ? e.message : String(e)
      const mediaConnected = transport === 'srs' ? srsPc?.connectionState === 'connected' : pc?.connectionState === 'connected'
      if (joined && msg === 'not found' && mediaConnected) {
        // 服务器重启把房间忘了，但画面还在点对点地流：静默继续，别打断一场好好的直播
        orphan = true
        live.onState?.('watching')
        return false
      }
      const transient = msg === 'watch timeout' || msg === 'failed' || msg === 'already watching'
      if (transient || (joined && msg !== 'not found' && msg !== 'full')) {
        /**
         * 首次 watch 的 ack 也可能丢：服务端已经把人放进房、主播甚至已经在发 offer，
         * 浏览器却只看到 timeout。以前 joined=false 会立刻盖错误层；现在保留播放器并继续补试。
         */
        lastWatchRetryable = true
        live.onState?.(gotFrame ? 'watching' : 'reconnecting')
        return false
      }
      fail(msg === 'not found' ? rt.liveGone : msg === 'full' ? rt.liveFull : fmt(rt.liveFailed, { msg }))
      return false
    }
    if (destroyed) return false
    hostId = info.hostId
    applyRoomInfo(info, Boolean(info.hostId))
    return true
  }

  /**
   * 应用一份房间快照（socket 的 watch ack / 事件流的 welcome）。
   * `hostPresent`：主播此刻连着没有 —— socket 那边看 ack 里的 hostId，事件流那边只有 hostAway。
   */
  const applyRoomInfo = (info: RoomSnapshot, hostPresent: boolean) => {
    const nextTransport = info.transport === 'srs' ? 'srs' : 'p2p'
    if (transport !== nextTransport) closeSrsPlayer()
    transport = nextTransport
    srsGrant = info.srsGrant || ''
    if (srsGrant) srsGrantAt = Date.now()
    srsReady = transport === 'srs' && Boolean(info.srsReady)
    // 不带 force：还在握手或已经通了的拉流不能被一次（重新）进房拆掉
    if (transport === 'srs' && srsReady && srsGrant) void startSrsPlayer()
    else if (transport === 'srs' && !srsReady && (srsPc || srsPlayInFlight)) {
      gotFrame = false
      closeSrsPlayer()
    }

    hostAway = !hostPresent || Boolean(info.hostAway)
    // 主播在我进来之前就切后台了：host-frozen 那条推送早发过，只能从 ack 里补
    if (Boolean(info.hostFrozen) !== hostFrozen) {
      hostFrozen = Boolean(info.hostFrozen)
      live.onFrozen?.(hostFrozen)
    }
    if (!joined) {
      joined = true
      live.onInfo?.({ title: info.title, hostName: info.hostName, gameName: info.gameName, presence: normalizePresence(info.presence) })
      /*
        补上进房之前的弹幕（2026-09-11 接回来的，站长拍板要）。

        服务端一直在 watch 的 ack 里送这一批（`info.chat`，30 条环形缓冲），
        09-07 到 09-11 之间客户端收下不用 —— 那时弹幕只有飘幕一个出口，补进来谁也看不见。
        现在观众端右栏有历史面板了，这批消息有地方落，就接回来。

        ⚠️ 每条都打上 `history: true`：**它们不能飞**。三十条一次性到达，全飞的话
        瞬间糊满画面，而且会把真正该飞的新消息从 FLYING_MAX 里挤出去
        （拦在 LiveChatLane，不是拦在这里 —— 这里只负责说清「这批是旧的」）。
      */
      if (Array.isArray(info.chat)) {
        for (const msg of info.chat) {
          if (msg?.text) live.onChat?.({ ...msg, history: true })
        }
      }
      // 中途进来的观众：主播可能早就点过「联机」了，ack 里就带着房号
      live.onNetplay?.(
        info.netplayRoomId ?? null,
        info.netplayRoomId ? (info.netplayKind ?? 'emulatorjs') : null,
      )
      // 主播那边收到 viewer-joined 后会主动发 offer 过来，这里等着就行
      options.onReady?.()
    }
    live.onViewers?.(info.viewers)
    if (Array.isArray(info.list)) live.onRoster?.(info.list)
    // 主播不在：首连的看门狗别叫 —— 等多久由服务器的宽限期决定，到点它会发 live-ended
    if (hostAway) window.clearTimeout(watchdog)
    // WebRTC 显示 connected 只说明 ICE 通了，不代表视频已经有帧；误报 watching 会撤掉加载态，
    // 留给观众一块没有任何恢复动作的黑屏。
    const mediaConnected = transport === 'srs' ? srsPc?.connectionState === 'connected' : pc?.connectionState === 'connected'
    live.onState?.(hostAway ? 'host-away' : mediaConnected && gotFrame ? 'watching' : 'connecting')
  }

  /** 等一轮 offer；到点画面还没通就重新 watch 要一次 */
  const armRewatch = (delay = REWATCH_TIMEOUT_MS) => {
    window.clearTimeout(rewatchTimer)
    rewatchTimer = window.setTimeout(() => {
      // 判据是「有没有画面」，不是「通道通没通」：连上了却一直不出画面
      // （主播那边没加轨、或者编码器起不来）同样要再要一轮 offer
      /*
        ⚠️ hostFrozen 也要放行，和 hostAway 一个待遇。
        主播切到后台时浏览器不给后台页出帧，captureStream 直接停住 —— 这时候等不到画面
        是**必然**的，不是连接有问题。以前守卫里没有它：闹钟照响 → 8/28/48 秒各重新 watch
        一次 → 每一次都让主播那边把整条 PeerConnection 连编码管线重建一遍（砸在一台
        本来就被降频的后台机器上）→ 68 秒后 rewatchCount 撞满，观众拿到一句
        「连接超时 / 你的网络出不去」。主播好好的，只是切了个标签页。
      */
      if (!destroyed && !hostAway && !hostFrozen && !gotFrame) void rewatch()
    }, delay)
  }

  /** 要一轮新 offer；等不到就再要，几次都没用才算断 */
  const rewatch = async (requestCloudflareFallback = false) => {
    // SRS 房的视频不靠主播 offer，恢复走自己那一套（见 srsRecover）
    if (transport === 'srs') return srsRecover()
    if (destroyed || !socket?.connected || recoveryInFlight) return
    // 主播冻着的时候重来多少次都等不到帧，记一笔，等它 host-frozen:false 回来再补（见 thawRewatch）
    if (hostFrozen) {
      thawRewatch = true
      return
    }
    thawRewatch = false
    window.clearTimeout(rewatchTimer)
    if (rewatchCount >= REWATCH_MAX) return fail(joined && watching ? rt.liveLost : diagnose())
    rewatchCount += 1
    live.onState?.('reconnecting')
    recoveryInFlight = true
    try {
      // 先试完本地 / 自建 TURN 才申请付费凭证；它只作用于这一位观众的新 PeerConnection。
      let useCloudflareFallback = false
      if (requestCloudflareFallback && !cloudflareFallbackAttempted) {
        useCloudflareFallback = await refreshIce(true)
        if (!useCloudflareFallback) console.warn('[live] 自建 TURN 连接失败，但 Cloudflare 兜底凭证不可用；继续尝试免费候选')
      }
      if (!useCloudflareFallback) {
        await refreshIce(false)
      }
      if (destroyed) return
      const ok = await watch(true, useCloudflareFallback)
      if (ok && useCloudflareFallback) {
        // 只有信令确认已把这轮 Cloudflare ICE 交给主播后才消耗机会；接口 / 信令瞬断可继续补试。
        cloudflareFallbackAttempted = true
        console.info('[live] 自建 TURN 连接失败，本观众启用一次 Cloudflare 末级兜底')
      }
      if (!ok) {
        // socket 还连着就不会再触发 connect；临时失败必须由自己的计时器继续推进。
        if (lastWatchRetryable && !destroyed && socket?.connected && !hostAway && !hostFrozen) armRewatch(FIRST_OFFER_MS)
        return
      }
      if (destroyed || hostAway) return
      armRewatch()
    } finally {
      recoveryInFlight = false
    }
  }

  /**
   * 自己的信令重连上来了：**重新登记进房间**，这一步和主播冻着没冻着无关。
   *
   * 服务端的 membership 是按 socket.id 记的，重连后 id 换了 —— 不重新 watch 就等于不在房间里：
   * 收不到 host-frozen:false / live-ended / 弹幕 / 联机房号，房间还可能因为「零观众」被收掉。
   * 以前这里走的是 rewatch()，而它一看到 hostFrozen 就早退 → 主播切着后台时观众的网抖一下，
   * 这个观众就永远掉出了房间，主播回前台它也不知道，只能一直黑着。
   *
   * 画面还连着就不要新 offer（服务端会让主播把连接换个名字）；断了才要。
   */
  const rejoin = async () => {
    if (destroyed || !socket?.connected || recoveryInFlight) return
    window.clearTimeout(rewatchTimer)
    rewatchCount = 0
    recoveryInFlight = true
    try {
      await refreshIce()
      if (destroyed) return
      const connected = mediaConnectionState() === 'connected'
      const ok = await watch(!connected)
      if (!ok) {
        if (lastWatchRetryable && !destroyed && socket?.connected && !hostAway && !hostFrozen) armRewatch(FIRST_OFFER_MS)
        return
      }
      if (destroyed || hostAway || hostFrozen) return
      // 闹钟照上：到点有画面它什么都不做，没画面（要的 offer 没来 / 连着却不出帧）就再要一轮
      armRewatch()
    } finally {
      recoveryInFlight = false
    }
  }

  /* ---------------- 房间事件：socket.io 和事件流共用同一组处理 ---------------- */

  /**
   * 主播这一刻抓不到画面。不当场报错 —— 画布可能只是在重建（Ruffle 读档那 700ms）——
   * 隔几秒再要一轮；几轮都这样，rewatch 撞满 REWATCH_MAX 之后 diagnose() 会把这句话原样报出来。
   * socket 观众由主播直接 signal 过来；事件流观众没有点对点信令，由服务端转一句 no-source。
   */
  const onNoSource = () => {
    if (destroyed) return
    noSource = true
    console.warn('[live] 主播报告抓不到画面（画布没了或废了），稍后重试')
    live.onState?.('connecting')
    window.clearTimeout(rewatchTimer)
    rewatchTimer = window.setTimeout(() => {
      if (!destroyed && !gotFrame) void rewatch()
    }, NO_SOURCE_RETRY_MS)
  }

  /**
   * 弹幕。服务端广播给房间里所有人，自己发的那条也会回来 ——
   * 所以这里收到什么就显示什么，本地不做乐观回显：
   * 每个观众看到的顺序都是服务端定的那一个。
   */
  const onChatEvent = (msg: LiveChatMessage) => {
    if (!destroyed && msg?.text) live.onChat?.(msg)
  }

  const onViewersEvent = (p: { count?: number; list?: LiveViewerEntry[] }) => {
    if (destroyed) return
    live.onViewers?.(p?.count ?? 0)
    // list 是 09-11 加的；老服务端没有这个字段，那就报空名单（界面退回只显示人数）
    live.onRoster?.(Array.isArray(p?.list) ? p.list : [])
  }

  const onSrsState = (p: { ready?: boolean }) => {
    if (destroyed || transport !== 'srs') return
    srsReady = Boolean(p?.ready)
    if (srsReady && srsGrant) {
      /*
        还活着的拉流不动（SRS 会把新上行接到已有消费者上）；死了的才重拉。
        上百个观众会在同一瞬间收到这条，看过画面的（也就是重连而不是首连）错开一点再发 WHEP。
      */
      if (srsEverWatched && !srsPlayerAlive()) {
        window.setTimeout(() => { if (!destroyed && srsReady) void startSrsPlayer() }, Math.round(Math.random() * 800))
      } else void startSrsPlayer()
    } else {
      gotFrame = false
      frameWaiter?.()
      closeSrsPlayer()
      live.onState?.(hostAway || hostFrozen ? 'host-away' : 'reconnecting')
      // 上行掉了：开始计时，迟迟不回来就按预算报断（见 srsRecover）
      if (srsEverWatched && !srsLostAt) srsLostAt = Date.now()
      if (!hostAway && !hostFrozen) armRewatch()
    }
  }

  /**
   * 主播刚把这一局开成了联机房（传 null 就是刚关掉）。
   * 已经在看的人就是靠这一下多出「加入联机」按钮的 —— 他们不会再去刷大厅。
   */
  const onNetplayLinked = (p: { roomId?: string | null; kind?: LiveNetplayKind | null }) => {
    if (!destroyed) live.onNetplay?.(p?.roomId || null, p?.roomId ? (p.kind ?? 'emulatorjs') : null)
  }

  /**
   * 主播切到后台了：浏览器不给后台标签页出帧，画面就冻在那儿。
   * 不是断线、不用重连 —— 只要告诉观众一声，别让他以为是自己网的问题。
   */
  const onHostFrozen = (p: { frozen?: boolean }) => {
    if (destroyed) return
    const was = hostFrozen
    hostFrozen = Boolean(p?.frozen)
    live.onFrozen?.(hostFrozen)
    if (watching) live.onState?.(hostFrozen ? 'host-away' : 'watching')
    /*
      主播回来了，而我还没见过一帧（进来的时候他就冻着）—— 现在才是该等画面的时候。
      冻着期间闹钟是被 armRewatch 的守卫挡住的，不在这里重新起一次的话，
      就再也没有人来喊「怎么还没画面」，观众会一直黑着。
    */
    if (was && !hostFrozen) {
      if (thawRewatch) {
        // 冻着期间连接就已经断了（见 thawRewatch）：现在立刻去要，别再等 20 秒
        thawRewatch = false
        rewatchCount = 0
        void rewatch()
      } else if (!gotFrame) {
        armRewatch()
      }
    }
  }

  const onHostAway = () => {
    if (destroyed) return
    hostAway = true
    // 画面还连着就不惊动人（只是主播的信令断了，WebRTC 不经过服务器）；断了才亮「主播不在」
    if (mediaConnectionState() !== 'connected') live.onState?.('host-away')
  }

  const onHostBack = (p: { hostId?: string }) => {
    if (destroyed) return
    hostAway = false
    if (p?.hostId) hostId = p.hostId
    // 主播回来会对照名单重新 offer。它那边要是还以为这条连接活着（两边判断有时差），
    // offer 就不会来。只有「连接还在且真见过帧」才算恢复；其余情况必须主动自愈。
    const connected = mediaConnectionState() === 'connected'
    if (connected && gotFrame) return live.onState?.('watching')
    live.onState?.('connecting')
    rewatchCount = 0
    // 旧连接已经断了就立刻要新 offer；连接还在但没帧，给主播的主动 offer 留一个短窗口。
    if (connected) armRewatch(FIRST_OFFER_MS)
    else void rewatch()
  }

  const onLiveEnded = () => {
    if (destroyed) return
    window.clearTimeout(rewatchTimer)
    // 服务端随后会关掉事件流；先收掉，免得 onEnd 当成断线去重连、把「已结束」盖成「不存在」
    stopStream()
    closeSrsPlayer()
    live.onState?.('ended')
    options.onError?.(rt.liveEnded, 'runtime')
  }

  /* ---------------- socket.io 观众（点对点房 / 退路 / 上场当 2P） ---------------- */

  /**
   * 挂上 socket 的事件。每个处理先认一下「还是不是当前这条 socket」：
   * 改连失败时那条 socket 会被收掉，它之后的 disconnect 之类不能再改观众的状态。
   */
  const bindSocket = (s: LiveSocket) => {
    const current = () => !destroyed && socket === s
    s.on('signal', ((payload: { from?: string; data?: SignalData }) => {
      if (!current() || !payload?.data) return
      // from 必须是当前主播；主播重连后 id 换了，host-back 会更新 hostId
      if (!hostId || payload.from !== hostId) return
      const { sdp, candidate, gen, error } = payload.data
      if (error === 'no-source') return onNoSource()
      if (sdp) {
        noSource = false
        if (sdp.type && sdp.type !== 'offer') return // 主播只发 offer
        // 新一轮：代号变了，或者这条连接已经吃过 offer。主播每轮都是新建的 PeerConnection
        const stale = !pc || pcOffered || (gen !== undefined && pcGen !== undefined && gen !== pcGen)
        const cur: RTCPeerConnection = stale ? freshPc(gen) : (pc as RTCPeerConnection)
        pcGen = gen
        pcOffered = true
        /*
          offer 到了，说明主播那边在建连：首连的 8 秒闹钟是给「offer 丢了」用的，
          不是给 ICE + DTLS + 首个关键帧的。跨洋 TURN（RTT 700ms 级）光 ICE 就要 6 秒，
          以前闹钟照响 → 重新 watch → 主播把快通的连接拆掉重来，首帧被拖到 20 秒以上。
        */
        if (!gotFrame) armRewatch(REWATCH_TIMEOUT_MS)
        void (async () => {
          await cur.setRemoteDescription(new RTCSessionDescription(sdp))
          for (const c of pendingIce.splice(0)) await cur.addIceCandidate(new RTCIceCandidate(c)).catch(() => {})
          const answer = await cur.createAnswer()
          await cur.setLocalDescription(answer)
          if (pc === cur && s.connected && hostId) {
            s.emit('signal', { target: hostId, data: { sdp: cur.localDescription ?? answer, gen } satisfies SignalData })
          }
        })().catch((e) => {
          if (!destroyed && pc === cur) fail(fmt(rt.liveFailed, { msg: e instanceof Error ? e.message : String(e) }))
        })
      } else if (candidate) {
        if (!pc) return
        if (gen !== undefined && pcGen !== undefined && gen !== pcGen) return // 上一轮的候选
        if (pc.remoteDescription) void pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(() => {})
        else if (pendingIce.length < MAX_PENDING_ICE) pendingIce.push(candidate)
      }
    }) as (...args: never[]) => void)

    s.on('chat', ((msg: LiveChatMessage) => { if (current()) onChatEvent(msg) }) as (...args: never[]) => void)
    s.on('viewers', ((p: { count?: number; list?: LiveViewerEntry[] }) => { if (current()) onViewersEvent(p) }) as (...args: never[]) => void)
    s.on('srs-state', ((p: { ready?: boolean }) => { if (current()) onSrsState(p) }) as (...args: never[]) => void)
    s.on('netplay-linked', ((p: { roomId?: string | null; kind?: LiveNetplayKind | null }) => { if (current()) onNetplayLinked(p) }) as (...args: never[]) => void)
    s.on('host-frozen', ((p: { frozen?: boolean }) => { if (current()) onHostFrozen(p) }) as (...args: never[]) => void)
    s.on('host-away', (() => { if (current()) onHostAway() }) as (...args: never[]) => void)
    s.on('host-back', ((p: { hostId?: string }) => { if (current()) onHostBack(p) }) as (...args: never[]) => void)
    s.on('live-ended', (() => { if (current()) onLiveEnded() }) as (...args: never[]) => void)

    s.on('disconnect', (() => {
      if (!current()) return
      // 服务器把我们从房间里踢了、也通知了主播拆连接。socket.io 会自动重连，连上再进一次
      live.onState?.(mediaConnectionState() === 'connected' ? 'watching' : 'reconnecting')
    }) as (...args: never[]) => void)

    // connectLive 已经消费掉首连的 connect，这里只在**重连**时触发。
    // 还在事件流模式说明这条 socket 正在改连途中，由 switchToSocket 自己收尾
    s.on('connect', (() => {
      if (!current() || !joined || streamMode) return
      void rejoin()
    }) as (...args: never[]) => void)
  }

  /** 原来的 socket.io 观看路径：点对点房、老服务端、事件流进不了房时整条走它 */
  const startSocketViewer = async () => {
    try {
      const s = await connectLive()
      if (destroyed) return s.close()
      socket = s
      await refreshIce()
      if (destroyed) return

      // 一条空连接先立着，等主播的第一个 offer；ICE 候选在 offer 之前到的话有地方攒
      freshPc(undefined)
      bindSocket(s)

      const ok = await watch()
      /**
       * 首连也要上闹钟 —— 这一行以前没有。
       * 主播漏收 viewer-joined（它正在重连、或者 offer 发出前抛了）的话，offer 永远不来，
       * 而 pc 停在 new 状态**不会**变 failed，那条「failed → rewatch」的恢复路径压根不触发。
       * 结果就是观众干等到总超时，中间一次重试都没有。
       */
      if (ok && !hostAway) armRewatch(FIRST_OFFER_MS)
      else if (!ok && lastWatchRetryable && s.connected) armRewatch(FIRST_OFFER_MS)
      options.onCaps?.(caps)
    } catch (e) {
      if (destroyed) return
      fail(e instanceof Error ? e.message : String(e))
    }
  }

  /* ---------------- 事件流观众（SRS 房默认走这条，见文件头） ---------------- */

  /** 事件流里的一个事件 → 和 socket 同一组处理 */
  const onStreamEvent = (event: string, data: unknown) => {
    const p = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>
    switch (event) {
      case 'viewers':
        return onViewersEvent(p as { count?: number; list?: LiveViewerEntry[] })
      case 'chat':
        return onChatEvent(p as unknown as LiveChatMessage)
      case 'srs-state':
        return onSrsState(p as { ready?: boolean })
      case 'netplay-linked':
        return onNetplayLinked(p as { roomId?: string | null; kind?: LiveNetplayKind | null })
      case 'host-frozen':
        return onHostFrozen(p as { frozen?: boolean })
      case 'host-away':
        return onHostAway()
      case 'host-back':
        return onHostBack(p as { hostId?: string })
      case 'live-ended':
        return onLiveEnded()
      case 'no-source':
        // 服务端是对全房的事件流观众转的这一句；已经有画面的人不用理它
        if (!gotFrame) onNoSource()
        return
      case 'coop':
        // 2P 位刚出现：改连 socket，才收得到主播的协作通道
        if (p.open) void switchToSocket('coop')
        return
      case 'ping': {
        const state = recordLiveStreamHeartbeat({ retryCount: streamRetryCount, stableHeartbeats: streamStableHeartbeats })
        streamRetryCount = state.retryCount
        streamStableHeartbeats = state.stableHeartbeats
        return
      }
      default:
      // replaced：openLiveStream 记下了，onEnd 里看
    }
  }

  /** 开一条事件流，welcome 里应用房间快照。失败抛 LiveStreamRefused（浏览器缺接口时是普通错误） */
  const connectStream = async () => {
    const gen = ++streamGen
    const controller = new AbortController()
    streamOpenController = controller
    try {
      await openLiveStream(live.roomId, viewerKey, {
        onWelcome: (welcome, conn) => {
          if (destroyed || gen !== streamGen) return conn.close()
          streamConn = conn
          streamSession = welcome.session
          streamMode = true
          // 收到 welcome 只证明一次往返成功；连续心跳到达后才清掉弱网退避。
          streamStableHeartbeats = 0
          rewatchCount = 0
          // 断流重连时服务端凭 key 把 SRS 拉流认领回来（45 秒宽限），还活着的拉流 applyRoomInfo 不会去动
          applyRoomInfo(welcome as unknown as RoomSnapshot, !welcome.hostAway)
          if (!hostAway && !hostFrozen && !gotFrame) armRewatch(FIRST_OFFER_MS)
          // 这一局有 2P 位：协作通道的 SDP / ICE 要服务器转发，改连 socket
          if (welcome.coopOpen) void switchToSocket('coop')
        },
        onEvent: (event, data) => {
          if (!destroyed && gen === streamGen) onStreamEvent(event, data)
        },
        onEnd: (reason, replaced) => {
          if (!destroyed && gen === streamGen) onStreamEnd(reason, replaced)
        },
      }, { signal: controller.signal })
    } finally {
      if (streamOpenController === controller) streamOpenController = null
    }
  }

  /** 事件流自己断了（服务端到寿命收尾 / 网络断 / 静默超时） */
  const onStreamEnd = (reason: 'closed' | 'error' | 'silent', replaced: boolean) => {
    streamConn = null
    streamSession = ''
    // 同一把 key 的新连接接手了（正在改连 socket）：不重连；改连失败时 switchToSocket 会把流接回来
    if (replaced || !streamMode) return
    console.warn(`[live] 观众事件流断了（${reason}），稍后重连`)
    // 画面还在流就不惊动观众：断的只是弹幕 / 人数这条推送
    if (!(mediaConnectionState() === 'connected' && gotFrame) && !hostAway && !hostFrozen) live.onState?.('reconnecting')
    scheduleStreamReconnect()
  }

  const scheduleStreamReconnect = (immediate = false) => {
    if (destroyed || !streamMode || streamRetryTimer || streamConnecting || streamConn) return
    // 0.5 → 1 → 2 → 4 → 8 → 15 秒封顶，加抖动：服务端重启时全房观众同一刻断，别同一刻撞回去
    const base = immediate ? 0 : Math.min(15_000, 500 * 2 ** Math.min(streamRetryCount++, 5))
    const delay = Math.round(base * (0.8 + Math.random() * 0.4)) + (immediate ? Math.round(Math.random() * 300) : 0)
    streamRetryTimer = window.setTimeout(() => {
      streamRetryTimer = 0
      void reconnectStream()
    }, delay)
  }

  const reconnectStream = async () => {
    if (destroyed || !streamMode || streamConn || streamConnecting) return
    streamConnecting = true
    let openedWithoutConnection = false
    try {
      await connectStream()
      // connectStream 在 welcome 已过期时会正常结束并主动关掉旧代次；这也需要再排一轮。
      openedWithoutConnection = !destroyed && streamMode && !streamConn
    } catch (e) {
      if (destroyed || !streamMode) return
      const err = e instanceof LiveStreamRefused ? e : null
      if (err?.code === 'room-not-found') {
        /*
          服务器重启把房间忘了，但画面还在流：静默继续看，别拿遮罩盖掉一场好好的直播。
          画面一断，SRS 的重试会再来这里，那时拿到同一句才算真的结束。
        */
        if (srsPc?.connectionState === 'connected' && gotFrame) {
          orphan = true
          return
        }
        return fail(rt.liveGone)
      }
      if (err?.code === 'full') return fail(rt.liveFull)
      if (err?.code === 'adult') return fail(fmt(rt.liveFailed, { msg: err.message }))
      // welcome 是房间基线；回调失败后连接已主动关闭，不能把它当普通断网无限重试。
      if (err?.code === 'handler') return fail(fmt(rt.liveFailed, { msg: err.message }))
      // 事件流名额满了 / 服务端不认这条路了：改连 socket.io，照样能看
      if (err?.code === 'busy' || err?.code === 'unsupported' || err?.code === 'p2p-room') {
        void switchToSocket('fallback')
        return
      }
      /*
        ⚠️ 先放下 streamConnecting 再排下一轮：scheduleStreamReconnect 看到它为 true 会直接返回，
        以前在这里调用就等于一次失败后永远不再重连（finally 里才清标志，已经晚了）。
      */
      streamConnecting = false
      scheduleStreamReconnect()
    } finally {
      streamConnecting = false
      // restartStream 的闹钟可能恰好在本次 connectStream 结束前触发并因 streamConnecting 被跳过。
      // 只对「请求正常结束却没留下连接」兜底，终态错误仍由上面的 fail() 处理。
      if (openedWithoutConnection && !switchingToSocket && !streamRetryTimer) scheduleStreamReconnect()
    }
  }

  /** 服务端已经不认这条流的会话了（换票 / 催主播回 404）：收掉它，马上重新进房 */
  const restartStream = () => {
    if (destroyed || !streamMode) return
    streamGen++
    const conn = streamConn
    streamConn = null
    streamSession = ''
    conn?.close()
    scheduleStreamReconnect(true)
  }

  /** 催主播检查一下上行（事件流观众版的「重新 watch 一次」） */
  const nudgeHost = async () => {
    const session = streamSession
    if (!session) return
    try {
      const status = await liveStreamNudge(live.roomId, session)
      if (status === 404 && !destroyed && streamSession === session) restartStream()
    } catch {
      /* 催不到就算了：闹钟还上着，srs-state 一到画面自己会接上 */
    }
  }

  /**
   * 从事件流改连 socket.io（见文件头）。
   *   'coop'      这一局有 2P 位：协作通道的 SDP / ICE 要服务器转发；
   *   'fallback'  事件流这条路走不通了（名额满 / 服务端不认）。
   * 同一把 key 再 watch 一次，服务端认出同一个人：事件流收到 replaced 关掉，SRS 拉流记到新 id 名下、不断。
   */
  const switchToSocket = async (reason: 'coop' | 'fallback') => {
    if (destroyed || !streamMode || switchingToSocket) return
    switchingToSocket = true
    window.clearTimeout(upgradeTimer)
    upgradeTimer = 0
    let s: LiveSocket | null = null
    try {
      s = await connectLive()
      if (destroyed || !streamMode) {
        s.close()
        return
      }
      socket = s
      // 协作通道是点对点的，要 ICE 配置；只看画面的退路用不上
      if (reason === 'coop') await refreshIce()
      if (destroyed) return
      freshPc(undefined)
      bindSocket(s)
      // reoffer：让主播为这个新 id 建协作连接（viewer-joined）。只是退路的话主播那边建不建都无所谓
      const ok = await watch(reason === 'coop')
      if (destroyed) return
      if (ok) {
        streamMode = false
        stopStream()
        upgradeAttempts = 0
        console.info(`[live] 观众改连 socket.io（${reason === 'coop' ? '这一局有 2P 位' : '事件流走不通'}）`)
        return
      }
      // watch 报了不可恢复的错（not found / full / 年龄门）：fail 已经处理过了
      if (!lastWatchRetryable) return
      throw new Error('watch did not complete')
    } catch (e) {
      if (destroyed) return
      console.warn('[live] 改连 socket.io 失败，继续用事件流：', e instanceof Error ? e.message : e)
      if (s && socket === s) {
        socket = null
        closePc()
      }
      try {
        s?.close()
      } catch {
        /* ignore */
      }
      if (!streamMode) return
      // 服务端可能已经按这次 watch 把事件流换掉了（ack 丢了）：流没了就重新进房
      if (!streamConn) scheduleStreamReconnect()
      // 2P 位还在等人：过一会儿再试，次数有限。退路改连失败就继续靠事件流重连
      if (reason === 'coop' && upgradeAttempts++ < 2) {
        upgradeTimer = window.setTimeout(() => {
          upgradeTimer = 0
          void switchToSocket('coop')
        }, 15_000)
      }
    } finally {
      switchingToSocket = false
    }
  }

  void (async () => {
    live.onState?.('connecting')
    try {
      await connectStream()
      if (!destroyed) options.onCaps?.(caps)
      return
    } catch (e) {
      if (destroyed) return
      const err = e instanceof LiveStreamRefused ? e : null
      // 房间不存在 / 满员 / 年龄门：换成 socket 结果一样，直接报
      if (err && !err.fallback) {
        fail(err.code === 'room-not-found' ? rt.liveGone : err.code === 'full' ? rt.liveFull : fmt(rt.liveFailed, { msg: err.message }))
        return
      }
      // 点对点房本来就走 socket；其余是事件流这条路不通，照旧用 socket 看
      if (err?.code !== 'p2p-room') console.warn('[live] 事件流进房失败，改用 socket.io：', e instanceof Error ? e.message : e)
    }
    await startSocketViewer()
  })()

  options.onCaps?.(caps)

  return {
    caps,
    volume: 1,
    /**
     * 发一条弹幕。补发没有意义（那一刻早过去了），但**兑现值要说清楚发没发出去** ——
     * 弹幕不做本地回显，被服务端丢掉的那条在界面上和「没人说话」一模一样（见 chatSend.ts）。
     * 房间号不用带：服务端从 membership 认，客户端指定房间号是个跨房间注入的口子。
     */
    liveChat(text: string) {
      if (destroyed) return Promise.resolve('dropped' as ChatSendResult)
      // 事件流观众发弹幕是一个小 POST；流正在重连（没有会话）时照实说没发出去
      if (streamMode) return liveStreamChat(live.roomId, streamSession, text)
      return sendChatWithAck(socket, text)
    },
    /**
     * 「我想上场当 2P」。房主那边弹一条提示，同意了才会回 seat ——
     * 所以这里发出去之后**不要**乐观地把自己标成 2P：座位由房主说了算。
     */
    requestSeat() {
      if (destroyed || seated) return
      sendCoop({ t: 'want' })
    },
    /**
     * 主动下场。**先报松键再报下场**：反过来的话房主已经把我的座位收了，
     * 那几条 up 会被闸当成「不是持座人发的」丢掉，他那边的角色就卡着方向键。
     */
    leaveSeat() {
      if (!seated) return
      releaseCoopKeys()
      sendCoop({ t: 'leave' })
      setSeated(false)
    },
    /** 屏幕手柄 / 键盘都走这里。`player` 参数在观众这一侧没有意义（座位只有一个） */
    sendButton(button, down) {
      pressCoop(button, down)
    },
    /** 有座才有按钮；房主说了这一局 2P 读哪几颗，屏幕手柄就只画那几颗 */
    get padButtons() {
      return seated ? coopButtons : []
    },
    setVolume(next: number) {
      const v = Math.max(0, Math.min(1, next))
      video.volume = v
      video.muted = v === 0
      if (v > 0) unmuteHint.style.display = 'none'
    },
    async screenshot() {
      if (!video.videoWidth) return null
      const canvas = document.createElement('canvas')
      canvas.width = video.videoWidth
      canvas.height = video.videoHeight
      const ctx = canvas.getContext('2d')
      if (!ctx) return null
      ctx.drawImage(video, 0, 0)
      return await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
    },
    captureSources(): CaptureSources | null {
      // 收到的流本来就带音视频，录像直接录它
      return stream.getTracks().length ? { stream } : null
    },
    destroy() {
      // 先把按着的键报一轮松开，再拆连接 —— 顺序反了这几条就发不出去了
      releaseCoopKeys()
      destroyed = true
      window.removeEventListener('keydown', onCoopKey)
      window.removeEventListener('keyup', onCoopKey)
      window.removeEventListener('blur', onCoopBlur)
      frameWaiter?.()
      window.clearInterval(linkTimer)
      window.clearTimeout(watchdog)
      window.clearTimeout(rewatchTimer)
      window.clearTimeout(disconnectTimer)
      disconnectTimer = 0
      host.removeEventListener('click', onClick)
      video.removeEventListener('resize', reportSize)
      stopStream()
      closeSrsPlayer()
      closePc()
      try {
        socket?.close()
      } catch {
        /* ignore */
      }
      socket = null
      for (const t of stream.getTracks()) {
        t.stop()
        stream.removeTrack(t)
      }
      video.srcObject = null
      host.remove()
    },
  }
}
