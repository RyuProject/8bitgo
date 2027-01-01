/**
 * 「玩就是播」：本机游玩会话自动开播，加上一个联机匹配的入口。
 *
 * 为什么是自动的：以前这里是一个「开播」按钮，等玩家自己想起来点。结果是几乎没人点 ——
 * 大厅永远空着，观众看不到任何人在玩，主播也不知道有人想看。推流本来就是画面的副本
 * （和录像用的是同一份 CaptureSources），不影响本机这一局，那就没有理由让玩家先做决定。
 * 想安静玩的人点一下「不公开」即可；这个选择只对当前这局生效，下一局重新默认开播。
 *
 * 为什么单独一个组件而不是塞进 EmulatorTools：那边是「操作正在跑的模拟器」，
 * 这边是「把画面推出去 / 把别人放进来」，生命周期和失败模式都不一样，混在一起不好收拾。
 *
 * 失败是静默的：玩家没要求开播，推不出去也不该拿一行红字打断他打游戏，
 * 具体原因写进 console。但静默不等于**看不出状态**：这个按钮以前只在「直播中」和
 * 「不公开」两种情况下有文字，其余时候界面上只剩一个 📡 —— 玩家分不清自己是正在连、
 * 已经在播、还是压根没推出去。现在五种状态各有一个圆点加一句话（见下面的 Phase）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { RuntimeHandle } from './types'
import type { ChatBarQualityControl, ChatBarToggle } from './LiveChat'
import { canBroadcast, startBroadcast, type Broadcast, type BroadcastOptions, type QualityInfo } from './broadcast'
import type { LiveQualityPreference } from './liveAdaptiveQuality'
import { SEAT_TTL_MS } from './coopSeat'
import { observeLiveNetwork, type LiveNetworkLevel, type LiveNetworkState } from './liveNetwork'
import { AUTO_LIVE_RETRY_DELAYS_MS, autoLiveRetryable } from './autoLiveRetry'
import { canAutoStartLive, liveEnabled, liveLink, refreshLiveRooms, type LiveChatMessage } from '@/services/live'
import { playerName } from '@/services/netplay'
import { getT, useT, fmt } from '@/services/i18n'
import { cx } from '@/lib/format'
import { copyText } from '@/lib/clipboard'

interface Props {
  handle: RuntimeHandle | null
  gameName: string
  /** 观看链接按 slug 生成，没有就没法开播 */
  gameSlug?: string
  platform?: string
  /**
   * 这一局该不该自动开播。
   *
   * 传 false 的只有一种情况：**我是别人房里的客人**（session.netplay / session.cloud）——
   * 画面本来就是房主推过来的，我再转推一路毫无意义。
   *
   * ⚠️ 自己开了联机房**不算**。以前这里传的是 `!inRoom`，把「我开的房」也算进去了，
   * 于是主播一点「联机」直播就停、正在看的人当场断流。现在直播照推，
   * 只是把联机房号报上去（netplayRoomId），大厅那边合成一张卡。
   */
  active?: boolean
  /**
   * 我这一局同时开着的联机房号（没开就传 null）。
   * 只是报给服务器让大厅能把两张卡认成一回事，不影响推流本身。
   */
  netplayRoomId?: string | null
  /** 我在那间联机房里的玩家令牌。服务端凭它确认房号是我的，没有就绑不上 */
  netplayToken?: string
  netplayKind?: 'emulatorjs' | 'jsnes'
  /**
   * 玩家点「开播」走标签页分享时，把画面裁到这个元素（播放器那一块），不带旁边的站点 UI。
   * Region Capture 目前只有 Chrome 系有；没有就整个标签页一起推，能用。
   */
  captureRef?: RefObject<HTMLElement | null>
  /**
   * 这款游戏的**原生**画面尺寸（核心的 av_info 几何，播放器那边的 `geometry`）。
   *
   * ⚠️ 和「抓屏抓到的画布尺寸」是两回事，而且差得很远：EmulatorJS 的 <canvas> 是按
   * 屏幕上容器的大小 × dpr 建的 —— 主播把播放器拉多大，推出去的画面就有多大。
   * 2026-09-11 实测 384×224 的 CPS1 推出去是 2079×1098，26 倍像素全是插值出来的，
   * 白烧主播的 CPU 和上行。推流前按这个尺寸缩回去，见 videoTuning 的 encodeScaleFor。
   *
   * 拿不到（核心还没起来 / 不认这个回调的引擎）就是 null —— 那就不缩，照旧。
   */
  nativeGeometry?: { width: number; height: number } | null
  /**
   * 不画自己那颗按钮，只干推流的活。
   *
   * 2026-09-08 起开关挪到了弹幕输入框旁边（那儿才是主播的手停留的地方，
   * 而工具栏那一排图标已经挤到 360pt 上要折行了）。但**这个组件不能不挂**——
   * 推流、重连、观众数、弹幕收发全在它里面。所以是「藏起来」而不是「不渲染」。
   */
  chromeless?: boolean
  /**
   * 开局前玩家在详情页弹幕栏里就选了「不公开」（见 EmulatorPlayer 的 liveOptOut）。
   *
   * ⚠️ 只能作为 useState 的**初值**读：`on` 依赖 `!hidden`，初值是 true 时组件从第一帧起就不连信令、
   * 不抓画面，一帧都不会推出去。若改成挂载后再 setHidden，第一轮 effect 已经开始连了 ——
   * 那就是「选了不公开却先在大厅露了一下」的隐私事故（AGENTS.md §2.23.1 同一条理由）。
   * 只影响这一局；新开一款游戏播放器整个重挂，自然回到默认开播。
   */
  initialHidden?: boolean
  /**
   * 把开关和当前状态交出去，让别处（弹幕框）画那颗按钮。
   * 传 null = 现在没得可控（组件因为不满足开播条件而没挂）。
   */
  onControls?: (c: LiveControlsHandle | null) => void
  /** 收到一条弹幕。主播和观众看到的是同一份消息流，只是入口不同（观众那边走 liveview） */
  onChat?: (msg: LiveChatMessage) => void
  /**
   * 推流会话本身。播放器拿它是为了**发**弹幕（`sendChat`）——
   * 收在上面那个回调里，发得有个句柄。null = 现在没在播。
   */
  onSession?: (live: Broadcast | null) => void
  className?: string
}

/** 🔗 那类附属按钮 */
const BTN =
  'inline-flex h-7 min-w-7 items-center justify-center gap-1 rounded-md border border-line px-1.5 text-muted transition-colors hover:border-brand hover:text-fg disabled:opacity-40'

/**
 * 按钮上的五种状态。
 *
 *   starting      自动开播还在尝试（等第一帧画面，或者推流正在握手）
 *   live          真的在播，带在看人数
 *   reconnecting  信令断了，画面多半还在流（WebRTC 是点对点的），所以不撤标记
 *   off           试过了没成 —— 失败是静默的，界面上只有这一处能看出来
 *   manual        抓不到画面（跨源的 HTML5 游戏、没有 canvas 的页面），但浏览器支持
 *                 getDisplayMedia：点一下弹选择器、选本标签页，画面带声音一起推出去。
 *                 这是这类游戏唯一能播的路 —— iframe 里的东西浏览器不让读，不是我们能绕的
 *   hidden        玩家自己关掉了公开
 *
 * off 和 starting 必须分开：它们以前长得一模一样（都是一个光板 📡），
 * 而对玩家来说「再等等」和「这局没人看得到」是两件完全不同的事。
 */
type Phase = 'starting' | 'live' | 'reconnecting' | 'off' | 'manual' | 'hidden'

/** 交给别处画按钮用的一小把东西。文案在这边算好，调用方不用再认 Phase */
export interface LiveControlsHandle {
  phase: Phase
  /** 正在播（含重连中） */
  on: boolean
  viewers: number
  /** 推流网络，按钮上的信号格 */
  network: LiveNetworkLevel
  /** 按钮文字 */
  label: string
  /** 按钮说明（title） */
  hint: string
  toggle: () => void
  /** 主播可在自动、清晰、流畅三档间选择，不重连、不影响本机游戏 */
  quality: ChatBarQualityControl
  /**
   * 「让观众上场当 2P」（见 coopSeat.ts）。null = 这一局给不了：
   * 要么运行时没有 2P 键位（`handle.coopButtons` 空 —— 绝大多数游戏），要么现在没在播。
   *
   * 文案在这里算好再交上去，和 live 那颗一个路数（LiveChatBar 不认业务状态）。
   *
   * 除了弹幕框那颗按钮，还多带三格给**画面内的浮层**用：
   * 那颗按钮所在的那一行在全屏和沉浸式游玩时是不画的（`!fullscreen && !playMode`），
   * 而这两种恰恰是玩同屏双打游戏最常见的姿势 —— 只有按钮的话，观众的请求会
   * **一声不响地掉在地上**：房主既看不见也点不到，观众那边只显示「等房主同意…」。
   */
  coop?: (ChatBarToggle & {
    /** 有人在等答复 */
    pending: boolean
    /**
     * 等着的那位叫什么（服务端派生，拿不到就是 undefined，界面退回「有人想上场」）。
     * ⚠️ 只用来显示：身份判据永远是「消息从哪条通道来的」（见 coopSeat.ts）。
     */
    who?: string
    /** 让等着的那位上场 */
    accept: () => void
    /** 忽略这次请求（他可以再点，`want` 那条限流是 1 次/秒） */
    dismiss: () => void
    /**
     * 主播在没人申请时空点了一下「让人上场」。画面浮层借这一格说清楚
     * 「座位只能观众申请」—— 不然一次静默的空点击看起来就像按钮坏了。
     */
    nudge?: boolean
  }) | null
}

/**
 * 状态按钮的底样式。颜色一概不写在这里 —— 每种状态的边框色/文字色由 TONE 给，
 * 一个元素上只留一个同族类名（cx 只是拼字符串，同族类名谁生效取决于 CSS 里的先后，
 * 不是 class 属性里的先后，写两个就是碰运气）。
 */
const STATE_BTN = 'inline-flex h-7 min-w-7 items-center justify-center gap-1.5 rounded-md border px-1.5 transition-colors'

const TONE: Record<Phase, string> = {
  live: 'border-live bg-live/15 text-live hover:bg-live/25',
  reconnecting: 'border-live/40 bg-live/5 text-muted hover:bg-live/15',
  starting: 'border-line text-muted hover:border-brand hover:text-fg',
  off: 'border-line text-dim hover:border-brand hover:text-fg',
  manual: 'border-brand/50 text-fg hover:border-brand hover:bg-brand/10',
  hidden: 'border-line text-dim hover:border-brand hover:text-fg',
}

/** 圆点跟大厅卡片上的 LIVE 标记用同一套语言（见 RoomCard）：红色跳动 = 真的在播 */
const DOT: Record<Phase, string> = {
  live: 'animate-pulse bg-live',
  reconnecting: 'animate-pulse bg-coin',
  starting: 'animate-pulse bg-coin',
  off: 'bg-dim',
  manual: 'bg-brand',
  hidden: 'bg-dim',
}

/**
 * 分享标签页的码率：按实际分辨率给。默认那 1.5 Mbps 是给 240×160 画布的，
 * 裁到播放器之后一般是 800×600 上下，整页则到 1080p —— 每像素每帧约 0.1 bit，
 * 下限还是 1.5 Mbps，上限 6 Mbps（再高家宽上行扛不住多个观众）。
 */
function tabBitrate(stream: MediaStream): number {
  const { width = 1280, height = 720 } = stream.getVideoTracks()[0]?.getSettings() ?? {}
  return Math.round(Math.max(1_500_000, Math.min(6_000_000, width * height * 30 * 0.1)))
}

/** 浏览器有没有「分享标签页」这条路（Safari iOS 没有；非 https 也没有） */
function canShareTab(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getDisplayMedia === 'function'
}

/**
 * 让玩家选本标签页，拿到画面 + 声音。
 * preferCurrentTab / selfBrowserSurface 是 Chrome 的扩展：选择器直接把本页顶到最前，
 * 少点一次。Region Capture（cropTo）再把画面裁到播放器，观众看不到旁边的站点 UI。
 * 这几个 API 都不在 TS 的 lib 里，所以下面一堆 as。
 */
async function shareTab(cropTo: HTMLElement | null): Promise<MediaStream> {
  const constraints = {
    video: { displaySurface: 'browser' },
    audio: true,
    preferCurrentTab: true,
    selfBrowserSurface: 'include',
    surfaceSwitching: 'exclude',
    systemAudio: 'exclude',
  } as unknown as DisplayMediaStreamOptions
  const stream = await navigator.mediaDevices.getDisplayMedia(constraints)
  const track = stream.getVideoTracks()[0] as (MediaStreamTrack & { cropTo?: (t: unknown) => Promise<void> }) | undefined
  const CropTarget = (window as unknown as { CropTarget?: { fromElement: (el: Element) => Promise<unknown> } }).CropTarget
  if (track?.cropTo && CropTarget && cropTo) {
    try {
      await track.cropTo(await CropTarget.fromElement(cropTo))
    } catch {
      /* 裁不了就整页推，能用 */
    }
  }
  return stream
}

/** 画布要等引擎把第一帧挂上来才有，开局那一下取不到是正常的 */
const RETRY_MS = 600
const RETRY_MAX = 15
// 跨源网页游戏要等自己的 SDK 找到真实画布后才能给父页采集。PvZ 的自动下载阶段
// 可能超过普通引擎的九秒重试窗；与运行桥的两分钟启动预算对齐，避免游戏刚可玩就退回手动分享。
const REMOTE_SDK_RETRY_MAX = 200
/**
 * 画布有了但声音还没有：再等几轮。
 * 推流是一次性拼好的（broadcast.ts 的 buildStream），开播之后声音节点再出现也接不进去。
 * 有的引擎（js-dos）画布一挂载就在，AudioContext 要等模拟器报出采样率才建 —— 差着一两秒。
 * 不等的话 DOS 直播永远是哑的。等不到（引擎本来就没有声音节点）就哑着播，别耽误太久。
 */
const AUDIO_WAIT_MAX = 8

/** 「有人想上场」这条请求挂多久就算过期（房主没看见 / 那人已经走了） */
const SEAT_WANT_TTL_MS = SEAT_TTL_MS

export function LiveControls({ handle, gameName, gameSlug, platform, active = true, netplayRoomId = null, netplayToken = '', netplayKind = 'emulatorjs', captureRef, className,
  nativeGeometry = null,
  chromeless = false,
  initialHidden = false,
  onControls,
  onChat,
  onSession,
}: Props) {
  const t = useT()
  const tt = t.player.tools
  const [live, setLive] = useState<Broadcast | null>(null)

  /** 房间号单独存：重连后接不回原房间时会换（见 broadcast.ts 文件头），Broadcast 对象本身不变 */
  const [roomId, setRoomId] = useState('')
  /* ---------------- 「让观众上场当 2P」（见 coopSeat.ts） ---------------- */
  /** 正在请求上场的那个观众（先到先得；座位定了就清掉）。name 是服务端派生的显示名 */
  const [seatWant, setSeatWant] = useState<{ id: string; name?: string } | null>(null)
  /** 现在谁持着 2P 位 */
  const [seatOf, setSeatOf] = useState<string | null>(null)
  /**
   * 主播在**没人申请**的时候点了「让人上场」——点一下给条反馈，几秒后自己消失。
   * 这颗按钮天生是个应答器（座位只能观众申请、主播批准），空闲时点了本来什么都不发生，
   * 但「什么都不发生」就是用户报的 bug：得说清楚「要等观众先点『上场当 2P』」。
   */
  const [coopNudge, setCoopNudge] = useState(false)
  /** 信令断了、正在重连。画面多半还在流（WebRTC 是点对点的），所以只是标记变灰，不撤掉 */
  const [reconnecting, setReconnecting] = useState(false)
  /**
   * 推流受限的原因（来自 WebRTC 的 qualityLimitationReason）。
   * 以前这条链路上一个 getStats 都没有 —— 画质被压下去了主播也不知道为什么，
   * 只能等观众来说「好卡」。cpu 那一档尤其要让人看见：**每多一个观众就多一路编码**，
   * 而游戏主循环和它们抢的是同一颗 CPU。
   */
  const [quality, setQuality] = useState<'none' | 'cpu' | 'bandwidth' | 'other'>('none')
  const [qualityInfo, setQualityInfo] = useState<QualityInfo | null>(null)
  const [network, setNetwork] = useState<LiveNetworkState>({ level: 'good' })
  const [qualityPreference, setQualityPreference] = useState<LiveQualityPreference>('auto')
  const qualityPreferenceRef = useRef(qualityPreference)
  qualityPreferenceRef.current = qualityPreference
  const [viewers, setViewersRaw] = useState(0)
  /**
   * 人数归零时把「受限」的标记一起清掉。getStats 没有观众就不采样（broadcast.ts 的 statsTick 早退），
   * 所以最后一次采到的 cpu / bandwidth 会一直挂在按钮说明里 —— 明明一个人都没在看，
   * 主播 hover 上去还写着「编码跟不上」。
   */
  const setViewers = useCallback((n: number) => {
    setViewersRaw(n)
    if (n === 0) {
      setQuality('none')
      setQualityInfo(null)
      setNetwork({ level: 'good' })
    }
  }, [])
  useEffect(() => {
    // Ruffle 等运行时在无人观看且页面隐藏时会自动暂停；真正有观众后必须继续出帧。
    // 把人数变化从直播层明确传下去，避免运行时反向依赖直播模块或用轮询猜。
    handle?.setBackgroundPlaybackRequired?.(active && viewers > 0)
    return () => handle?.setBackgroundPlaybackRequired?.(false)
  }, [handle, active, viewers])
  // 不公开只暂停当前这局；新开游戏必须重新默认开播，不能沿用旧浏览器里的隐私标记。
  // initialHidden 是本局开局前在详情页选的那一下（同一局内的选择），不是持久化的标记。
  const [hidden, setHidden] = useState(initialHidden)
  /**
   * 自动开播还在尝试。落定后无论成没成都置 false —— 界面靠它把「连接中…」和
   * 「未开播」分开。初值是 true：组件挂上来的那一刻尝试就已经开始了，
   * 从 false 起步会先闪一下「未开播」。
   */
  const [connecting, setConnecting] = useState(true)
  const [copied, setCopied] = useState(false)
  /** 剪贴板被拦时把链接摊在界面上让人自己复制，而不是弹一个模态框 */
  const [manualLink, setManualLink] = useState('')
  /** 自动开播抓不到画面（跨源 HTML5 之类）：这局只能靠玩家点一下分享标签页 */
  const [needsManual, setNeedsManual] = useState(false)
  /** 分享标签页真的推流失败过（玩家自己取消选择器不算），按钮显示「重试直播」 */
  const [manualFailed, setManualFailed] = useState(false)
  /** 「重试直播」点一下加一，让自动开播那个 effect 从头再来 */
  const [retryNonce, setRetryNonce] = useState(0)
  /** 正在弹选择器 / 握手，别让人连点 */
  const [manualBusy, setManualBusy] = useState(false)
  const liveRef = useRef<Broadcast | null>(null)
  /**
   * 弹幕回调走 ref。
   *
   * 开播那个 effect 的依赖列表已经很长了，把一个每次渲染都换新的函数加进去，
   * 结果是父组件一重渲染就重新开播一次 —— 抓屏权限弹窗会再弹一遍。
   */
  const onChatRef = useRef(onChat)
  onChatRef.current = onChat

  /**
   * 运行时句柄也走 ref，理由同上 —— 而且更要紧：推流会话是**一次性**建的，
   * 里面那几个 coop 回调会活到下播为止，闭包里捕获创建那一刻的 handle 就等于
   * 换了游戏之后还往上一局的运行时里灌按键。
   */
  const handleRef = useRef(handle)
  handleRef.current = handle
  /**
   * 原生几何。**存 ref 不进依赖**：它比开播晚到（核心起来才有），换游戏还会变，
   * 而 startBroadcast 只在开播那一刻调一次 —— 直接闭包捕获的话捕到的是开播瞬间的 null，
   * 之后永远不更新，缩放就一直是 1。broadcast 每次 tuneSender 都会重新问一次（传的是函数）。
   */
  const nativeRef = useRef(nativeGeometry)
  nativeRef.current = nativeGeometry

  // 把推流会话交给播放器（它要用 sendChat 发弹幕）。没在播时传 null，输入框会自己禁用
  const onSessionRef = useRef(onSession)
  onSessionRef.current = onSession
  useEffect(() => {
    onSessionRef.current?.(live)
  }, [live])

  /**
   * 把联机房号报给直播间。房号变了报一次，开播晚于点联机时也要补报 ——
   * 玩家完全可能先点「联机」（那会儿还没开播成功）再等自动开播接上。
   * broadcast 内部记着最后一次报的值，重连 / 重开房之后会自己再报（见 relink）。
   */
  useEffect(() => {
    liveRef.current?.linkNetplay(netplayRoomId, netplayToken, netplayKind)
  }, [netplayRoomId, netplayToken, netplayKind, live])
  /** 分享标签页拿到的流：停播时要把轨停掉，否则浏览器角上那条「正在分享」一直亮着 */
  const tabStreamRef = useRef<MediaStream | null>(null)
  /**
   * 手动分享流程的代次。
   *
   * `getDisplayMedia()` 会停在浏览器自己的选择器里，玩家完全可能在那段时间关播、换游戏或离开页面。
   * Promise 不会因为 React 卸载而取消；若不另设代次，用户已经离开后那次选择仍会继续
   * `startBroadcast()`，留下一个界面上看不见、也再没有 cleanup 能收掉的推流和屏幕共享轨。
   * `stop()` 递增代次，两个 await 后都核一次；迟到的结果只负责把自己刚拿到的资源关干净。
   */
  const manualAttemptRef = useRef(0)

  const on = Boolean(handle) && Boolean(gameSlug) && liveEnabled() && active && !hidden

  const stop = useCallback(() => {
    // 先作废还停在浏览器选择器 / 开播握手里的手动分享，再清已经落地的会话。
    manualAttemptRef.current += 1
    if (tabStreamRef.current) {
      for (const tr of tabStreamRef.current.getTracks()) tr.stop()
      tabStreamRef.current = null
    }
    /*
      ⚠️ 别在这里早退。
      手动分享那条路的 onState('ended') 以前是先把 liveRef 置空再调 stop()，于是这道
      早退闸在**界面复位之前**就返回了：红点继续跳、还显示着断线前的在看人数、
      🔗 复制出去的是一个已经不存在的房间链接。broadcast.stop() 自己有 stopped 守卫，
      重复调是安全的，所以这里改成「有就停，然后无论如何都把界面收干净」。
    */
    liveRef.current?.stop()
    liveRef.current = null
    void handleRef.current?.stopRemoteLiveCapture?.()
    setLive(null)
    setRoomId('')
    setReconnecting(false)
    setViewers(0)
    setManualBusy(false)
    // 下播了就让大厅立刻把卡片撤掉，不用等下一轮轮询
    refreshLiveRooms()
  }, [setViewers])

  /**
   * 两条开播路径（**自动开播** / **分享标签页**）必须一字不差的那一组选项。
   *
   * 以前这里是两份手抄的，于是分享标签页那一路漏掉过 `onChat`：走那条路开播的主播
   * **看不到任何一条弹幕**（连自己发的也看不到 —— 服务端不做本地回显），
   * 而观众那边一切正常，主播只会以为「没人说话」。那种漏改不会报错、也测不到，
   * 而且两条路只在「抓不到画布的游戏」上分岔，正是最不容易被自己碰到的一批。
   *
   * 只有三样东西**故意不在这里**，因为它们本来就是两条路各自的差别：
   *   · `sources` / `maxBitrate` / `native` —— 一个是画布+音频节点，一个是整个标签页的流
   *   · `onState` —— 自动那路是「重连失败才收摊」，手动那路是「结束就停」
   */
  const sharedLiveOptions = (): Omit<BroadcastOptions, 'sources' | 'maxBitrate' | 'native' | 'preserveResolution' | 'onState'> => ({
    meta: { gameSlug, gameName, platform: platform ?? '', title: gameName, hostName: playerName() },
    qualityPreference: qualityPreferenceRef.current,
    /* ---------------- 「让观众上场当 2P」（见 coopSeat.ts） ---------------- */
    // 传函数：句柄可能比开播晚到，换游戏时这一项也会变
    coopButtons: () => handleRef.current?.coopButtons ?? [],
    onSeatRequest: (viewerId, name) => {
      setCoopNudge(false)
      setSeatWant({ id: viewerId, name })
    },
    onSeatChange: (viewerId) => {
      setSeatOf(viewerId)
      // 座位定了，那条「有人想上场」的提示就没意义了
      if (viewerId) setSeatWant(null)
      setCoopNudge(false)
    },
    /*
      访客的按键 → 运行时的 2P 位。`1` 就是那个座位号（见 types.ts 的 sendButton）。
      ⚠️ 别在这里过滤 down === false：松开那一条同样要送，而且 broadcast 在收座 /
      断线 / 停播时会**替访客补一轮松开** —— 漏掉的话角色一直朝墙里跑。
    */
    onGuestInput: (button, down) => handleRef.current?.sendButton?.(button, down, 1),
    onViewers: setViewers,
    // 弹幕直接转给播放器：LiveControls 只是工具条，不该拿着消息列表
    onChat: (msg) => onChatRef.current?.(msg),
    onQuality: (q) => {
      setQuality(q.reason)
      setQualityInfo(q)
      setNetwork((current) => observeLiveNetwork(current, q))
    },
    onRoom: setRoomId,
  })

  useEffect(() => {
    if (!on || !handle || !gameSlug) return
    let cancelled = false
    let timer = 0
    /** 开播这一步失败过几次（不含等画布 / 等声音那几轮），见 autoLiveRetry.ts */
    let failures = 0
    const capacityAbort = new AbortController()
    let capacityAvailable: boolean | null = null
    const capacityRejected = () => capacityAvailable === false
    // 容量预检与画面 / 音轨就绪并行。慢引擎本来就要等资源，不能再把最多 4 秒的网络往返叠在前面。
    const capacityPromise = canAutoStartLive(capacityAbort.signal).then((available) => {
      capacityAvailable = available
      if (!available && !cancelled) {
        window.clearTimeout(timer)
        timer = 0
        // 跨域网页游戏的 SDK 采集可能已在等待容量时启动；无直播席位时要把这条帧桥也收掉。
        try {
          const stopping = handleRef.current?.stopRemoteLiveCapture?.()
          if (stopping) void stopping.catch(() => undefined)
        } catch {
          // SDK 清理是尽力而为，不能让清理异常改写服务端的满员结果。
        }
        setConnecting(false)
        console.info('[live] 直播间位置已满，本局跳过自动开播')
      }
      return available
    })
    // 重新开始尝试就回到「连接中」。已经在播的那一路（依赖变化引起的重跑）不动它
    if (!liveRef.current) setConnecting(true)

    /**
     * @param n     等**画布**等了几轮
     * @param audioN 等**声音**等了几轮
     *
     * ⚠️ 两个计数器必须分开。以前共用一个 n：画布出得晚的引擎（冷启动、大 ROM、慢机器）
     * 走到有 sources 的时候 n 已经 ≥ AUDIO_WAIT_MAX 了，于是「等声音」那一档
     * **一轮都不等**就开播 —— 而 buildStream 是一次性拼好的，开播之后声音节点再出现也接不进去，
     * 这一整场直播就是哑的，主播界面显示「直播中」，没有任何提示，观众以为自己静音了。
     * Ruffle 尤其容易踩：它的 AudioContext 是等第一声才建的。
     */
    const attempt = async (n: number, audioN = 0) => {
      if (cancelled || liveRef.current || capacityRejected()) return
      let sources = handle.captureSources?.()
      let remoteLiveState: boolean | null | undefined
      if ((!sources || !canBroadcast(sources)) && handle.startRemoteLiveCapture) {
        try {
          remoteLiveState = await handle.startRemoteLiveCapture()
        } catch {
          remoteLiveState = false
        }
        if (cancelled || liveRef.current || capacityRejected()) return
        sources = handle.captureSources?.()
      }
      if (!sources || !canBroadcast(sources)) {
        // 运行时压根没有抓画面的能力（webretro），或者明说了永远抓不到（跨源 iframe）：
        // 跨源 Pages 游戏的 SDK 可能还在初始化；除此之外别让人对着「连接中…」白等九秒。
        const waitingForRemoteSdk = remoteLiveState === null
        const hopeless = !handle.captureSources || (handle.captureBlocked?.() === true && !waitingForRemoteSdk && remoteLiveState !== true)
        // 还没有画面：普通引擎只等九秒；跨源 SDK 则等完整启动窗口，因为游戏资源下载完后才会有真实画布。
        const retryMax = waitingForRemoteSdk ? REMOTE_SDK_RETRY_MAX : RETRY_MAX
        if (!hopeless && n < retryMax) timer = window.setTimeout(() => void attempt(n + 1, audioN), RETRY_MS)
        else {
          // 等不到就别让按钮永远停在「连接中」上骗人。抓不到画面的游戏（跨源 HTML5、
          // 没有 canvas 的页面）还有一条路：玩家点一下分享标签页
          setConnecting(false)
          setNeedsManual(canShareTab())
        }
        return
      }
      setNeedsManual(false)
      const hasAudio = Boolean(sources.stream?.getAudioTracks().length || (sources.audioNode && sources.audioContext))
      // 跨域 SDK 帧桥没有音轨时也没有可晚到的父页 AudioNode，不要空等九秒。
      if (!hasAudio && remoteLiveState !== true && audioN < AUDIO_WAIT_MAX) {
        timer = window.setTimeout(() => void attempt(n, audioN + 1), RETRY_MS)
        return
      }
      try {
        // 本地采集可以先就绪，但建房仍必须等预检；服务端 go-live 继续做并发容量的最终裁决。
        if (!(await capacityPromise) || cancelled) return
        const b = await startBroadcast({
          // 传函数不传对象：画布被运行时换掉（Ruffle 读档 reload）时 broadcast 会重新来要一次。
          // 传上面那个 sources 死对象的话，直播会永远冻在换画布前那一帧（见 captureFeed.ts）
          sources: () => handle.captureSources?.() ?? null,
          /*
            编码前把分辨率缩回原生（见 videoTuning 的 encodeScaleFor）。
            传函数不传值：几何比开播晚到，换游戏还会变。
            ⚠️ 下面「分享标签页」那一路**故意不传** —— 那条流是整个标签页，
            没有「游戏原生尺寸」可言，按它去缩就是把站点 UI 一起缩成马赛克。
          */
          // 运行时能报核心真实输出尺寸就用它（EmulatorJS 的画布是容器 × dpr，几何≠原生）
          native: () => handleRef.current?.nativeVideoSize?.() ?? nativeRef.current,
          preserveResolution: () => handleRef.current?.preserveVideoResolution === true,
          ...sharedLiveOptions(),
          onState: (state) => {
            if (state === 'reconnecting') setReconnecting(true)
            else if (state === 'live') setReconnecting(false)
            else if (state === 'ended' && liveRef.current) {
              // 断线重连由 broadcast.ts 自己扛（接回原房间或重开）。走到 ended 是它放弃了：
              // 收回界面，同时**必须** stop() 放掉抓屏轨和音频节点 —— 以前这里只丢引用，
              // 轨和 PeerConnection 全泄漏，而且这一局再也不会开播
              const b = liveRef.current
              liveRef.current = null
              b.stop()
              setLive(null)
              setRoomId('')
              setReconnecting(false)
              setViewers(0)
              setConnecting(false)
              refreshLiveRooms()
            }
          },
        })
        // 等推流握手的这几秒里玩家可能已经切走了；这时候要把刚建好的连接收掉
        if (cancelled) {
          b.stop()
          return
        }
        liveRef.current = b
        setLive(b)
        setRoomId(b.roomId)
        setConnecting(false)
        // 顺手刷一次大厅列表，主播自己切过去能立刻看见自己
        refreshLiveRooms()
      } catch (e) {
        // 静默：玩家没要求开播，推不出去就当没这回事，别打断他打游戏；
        // 但按钮要落到「未开播」，不然玩家会一直以为还在连
        setConnecting(false)
        console.warn('[live] 自动开播失败', e)
        /*
          网络类失败（脚本 / 信令超时、SRS 暂时不可用）过一会儿多半就好，有限地补试；
          以前一次失败就整局不再开播，这局游戏从此不出现在大厅里。确定的拒绝不试（autoLiveRetry.ts）。
          玩家在等待期间自己点了开播或关播（两者都会推进 manualAttemptRef），就不再插手。
        */
        const delay = AUTO_LIVE_RETRY_DELAYS_MS[failures]
        if (cancelled || delay === undefined || !autoLiveRetryable(e, getT().runtime.liveNoServer)) return
        failures += 1
        const manualAt = manualAttemptRef.current
        console.info(`[live] ${Math.round(delay / 1000)} 秒后再试一次自动开播（第 ${failures} 次）`)
        timer = window.setTimeout(() => {
          if (cancelled || liveRef.current || manualAttemptRef.current !== manualAt) return
          setConnecting(true)
          // 声音该等的上一轮已经等过了，这次不再等
          void attempt(0, AUDIO_WAIT_MAX)
        }, delay)
      }
    }

    // 容量请求在后台飞行；画面和音轨轮询立刻开始，与它重叠。
    void attempt(0)
    return () => {
      cancelled = true
      capacityAbort.abort()
      window.clearTimeout(timer)
      setNeedsManual(false)
      setManualFailed(false)
      stop()
    }
  }, [on, handle, gameSlug, gameName, platform, stop, setViewers, retryNonce])

  // 画质选择只修改现有 sender 参数，不重连房间；开播握手期间的选择也会在连接落地后补应用。
  useEffect(() => {
    liveRef.current?.setQualityPreference(qualityPreference)
  }, [qualityPreference, live])

  /** 玩家点了「开播」：选本标签页，画面带声音一起推 */
  const startManual = async () => {
    if (!gameSlug || manualBusy || liveRef.current) return
    const attempt = ++manualAttemptRef.current
    setManualBusy(true)
    setManualFailed(false)
    let stream: MediaStream | null = null
    try {
      stream = await shareTab(captureRef?.current ?? null)
      if (attempt !== manualAttemptRef.current) {
        // 玩家在选择器弹着时已经关播 / 换局；不能让迟到的授权在后台重新开播。
        for (const tr of stream.getTracks()) tr.stop()
        return
      }
      tabStreamRef.current = stream
      /**
       * ended 监听必须在开播握手**之前**挂。
       * 玩家可能在那几秒里从浏览器提示条点“停止共享”；以前监听还没挂上，随后照样创建直播间，
       * 观众只能看到永久黑屏。stop() 会递增代次，下面迟到的 Broadcast 随即自行收尾。
       */
      // 音频轨可能因为“停止共享标签页声音”单独结束；那不该把仍然正常的视频直播
      // 一起关掉。只有唯一决定画面是否存在的视频轨结束，才算这次分享真的结束。
      for (const tr of stream.getVideoTracks()) {
        tr.addEventListener('ended', () => {
          if (tabStreamRef.current === stream) stop()
        }, { once: true })
      }
      const b = await startBroadcast({
        sources: { stream },
        maxBitrate: tabBitrate(stream),
        // 分享标签页这一路游戏照样在本机的运行时里跑，2P 位一样有效（共用块里有 coopButtons）
        ...sharedLiveOptions(),
        onState: (state) => {
          if (state === 'reconnecting') setReconnecting(true)
          else if (state === 'live') setReconnecting(false)
          else if (state === 'ended') stop()
        },
      })
      if (attempt !== manualAttemptRef.current || !stream.getVideoTracks().some((track) => track.readyState === 'live')) {
        // 开播握手期间也可能离页。Broadcast 已经建出来了，必须连房间和采集资源一起拆掉。
        b.stop()
        for (const tr of stream.getTracks()) tr.stop()
        if (tabStreamRef.current === stream) tabStreamRef.current = null
        return
      }
      liveRef.current = b
      setLive(b)
      setRoomId(b.roomId)
      refreshLiveRooms()
    } catch (e) {
      // 多半是玩家在选择器里点了取消（NotAllowedError）—— 那就当没这回事
      if (stream) for (const tr of stream.getTracks()) tr.stop()
      if (tabStreamRef.current === stream) tabStreamRef.current = null
      // 拿到了画面才算推流失败；没拿到是玩家取消了选择器
      if (stream && attempt === manualAttemptRef.current) setManualFailed(true)
      console.warn('[live] 分享标签页没成', e)
    } finally {
      // 旧流程迟到时不能把更新一轮的 busy 提前撤掉。
      if (attempt === manualAttemptRef.current) setManualBusy(false)
    }
  }

  /*
    原来这里是 `return null`。改成一个布尔量往下带，因为下面要加一个把开关交出去的
    useEffect —— 早退挡在它前面就成了条件调用 hook，React 会当场报错。
    真正的 return null 挪到 JSX 之前。
  */
  const available = Boolean(handle && gameSlug && liveEnabled() && active)

  const toggleHidden = () => {
    // 走标签页分享的这一路，点一下就是开 / 停，不切换自动开播的隐私状态：
    // 这类游戏每局都必须由玩家手动授权分享。
    if (needsManual && !hidden) {
      if (liveRef.current) stop()
      else void startManual()
      return
    }
    // 没推出去时按钮写的是「重试直播」，点下去就得真的重试
    if (phase === 'off') {
      setRetryNonce((n) => n + 1)
      return
    }
    const next = !hidden
    setHidden(next)
    if (next) stop()
  }

  const copy = async () => {
    // gameSlug 的判断以前是靠上面那句 early return 收窄的；它改成 available 之后
    // 这里的类型不再被收窄，得自己判一次
    if (!live || !roomId || !gameSlug) return
    const url = liveLink(gameSlug, roomId)
    try {
      if (await copyText(url)) {
        setCopied(true)
        window.setTimeout(() => setCopied(false), 2000)
      } else {
        setManualLink(url)
      }
    } catch {
      // 剪贴板被拦（非 https / 没授权）就把链接显示出来让人手动复制
      setManualLink(url)
    }
  }

  // 「不公开」是玩家的选择，优先于一切；其余按推流自己的进度排
  const phase: Phase = hidden
    ? 'hidden'
    : live
      ? reconnecting
        ? 'reconnecting'
        : 'live'
      : connecting || manualBusy
        ? 'starting'
        : needsManual && !manualFailed
          ? 'manual'
          : 'off'

  const label: Record<Phase, string> = {
    /*
      按钮上只报人数（「3 人」），不再写「直播中 · 3 人在看」。
      左边就贴着 📡，那个符号已经把「在播」说完了；按钮亮着 border-live 的样式又说了一遍。
      再写一遍「直播中」，等于同一件事说三遍，却把这一行在 360pt 上的宽度吃光。
      ⚠️ 和 tt.liveOn 不是同一个东西：那一条给的是观众端画面上方那块「观众席」徽标
      （EmulatorPlayer 里 session?.live 那一段），那里没有按钮的高亮样式，
      需要自己把「直播中」说出来。改一个别顺手改另一个。
    */
    live: fmt(tt.liveViewerCount, { n: String(viewers) }),
    reconnecting: t.runtime.liveReconnecting,
    starting: tt.liveStarting,
    off: tt.liveRetry,
    manual: tt.liveManual,
    hidden: tt.liveHidden,
  }

  /** 点下去干什么，也随状态变 —— 在播是「停止公开」，不公开是「开始公开」 */
  /** 受限时把原因缀在按钮说明后面 —— 不新增界面元素，但主播一 hover 就知道为什么糊 */
  const qualityNote =
    phase !== 'live' || quality === 'none' || quality === 'other'
      ? ''
      : ` · ${quality === 'cpu' ? t.runtime.liveLimitedCpu : t.runtime.liveLimitedBandwidth}`

  const tierLabel = qualityInfo?.tier === 'low'
    ? t.runtime.liveQualityTierLow
    : qualityInfo?.tier === 'balanced'
      ? t.runtime.liveQualityTierBalanced
      : t.runtime.liveQualityTierHigh
  const qualityStats = phase === 'live' && qualityInfo?.viewers
    ? ` · ${fmt(t.runtime.liveQualityStats, {
        resolution: qualityInfo.width > 0 && qualityInfo.height > 0 ? `${qualityInfo.width}×${qualityInfo.height}` : '—',
        fps: String(qualityInfo.fps || '—'),
        kbps: String(qualityInfo.kbps),
        tier: tierLabel,
      })}`
    : ''

  const hint: Record<Phase, string> = {
    live: tt.liveHideTitle,
    reconnecting: tt.liveReconnectingTitle,
    starting: tt.liveStartingTitle,
    off: tt.liveOffTitle,
    manual: tt.liveManualTitle,
    hidden: tt.liveShowTitle,
  }

  /*
    把开关交出去，让弹幕框那边画按钮。

    toggleHidden 每次渲染都是新函数，直接放进依赖数组会让这个 effect 每帧都跑，
    父组件跟着每帧重渲染。所以存一个 ref，对外给的是一个**恒定**的包装函数，
    依赖数组里只留真正会变的那几个值。
  */
  const toggleRef = useRef(toggleHidden)
  toggleRef.current = toggleHidden
  const stableToggle = useCallback(() => toggleRef.current(), [])

  const btnLabel = label[phase]
  const btnHint = hint[phase] + qualityNote + qualityStats
  // 信令断着就按最差算，这时拿不到新的采样
  const networkLevel: LiveNetworkLevel = phase === 'reconnecting' ? 'poor' : network.level

  const qualityControl = useMemo<ChatBarQualityControl>(() => ({
    value: qualityPreference,
    hint: t.runtime.liveQualityHint,
    options: [
      { value: 'auto', label: t.runtime.liveQualityAuto },
      { value: 'clear', label: t.runtime.liveQualityClear },
      { value: 'smooth', label: t.runtime.liveQualitySmooth },
    ],
    change: setQualityPreference,
  }), [qualityPreference, t.runtime.liveQualityAuto, t.runtime.liveQualityClear, t.runtime.liveQualityHint, t.runtime.liveQualitySmooth])

  /*
    「让观众上场当 2P」那颗按钮的文案与动作。

    什么时候有：这一局的运行时报了 2P 键位（同屏双打的 Flash 游戏，见 flashKeys 的 p2）
    **并且**正在播 —— 通道挂在直播的 PeerConnection 上，不播就没有通道。

    一颗按钮管三态，别拆成两颗（工具条上再多一颗就要折行了）：
      有人在等   → 「让 TA 上场」，按一下就给他
      已经有 2P → 「请 2P 下场」，按一下收回
      没人在等   → 灰着，说明一句「等观众点上场」
  */
  const coopReady = (handle?.coopButtons?.length ?? 0) > 0 && (phase === 'live' || phase === 'reconnecting')
  /*
    请求会过期。房主可能正专心玩、根本没看到这张卡，而一张挂了十分钟的
    「有人想上场」既没意义又会误导（那人早走了）。过期之后观众可以再点一次。
  */
  useEffect(() => {
    if (!seatWant) return
    const timer = window.setTimeout(() => setSeatWant(null), SEAT_WANT_TTL_MS)
    return () => window.clearTimeout(timer)
  }, [seatWant])
  // 「还没人申请」的提示几秒后自己撤掉，别一直挂在画面上
  useEffect(() => {
    if (!coopNudge) return
    const timer = window.setTimeout(() => setCoopNudge(false), 4_000)
    return () => window.clearTimeout(timer)
  }, [coopNudge])
  const coopRef = useRef<{ want: string | null; seat: string | null }>({ want: null, seat: null })
  coopRef.current = { want: seatWant?.id ?? null, seat: seatOf }
  /** 恒定的包装函数，理由同 stableToggle */
  const coopToggle = useCallback(() => {
    const b = liveRef.current
    if (!b) return
    const { want, seat } = coopRef.current
    if (seat) b.revokeSeat()
    else if (want) b.grantSeat(want)
    // 没人申请也没人上场：这颗按钮此刻无事可做。与其让人以为坏了，不如说清楚原因
    else setCoopNudge(true)
  }, [])
  const coopAccept = useCallback(() => {
    const b = liveRef.current
    const want = coopRef.current.want
    if (b && want) b.grantSeat(want)
  }, [])
  const coopDismiss = useCallback(() => setSeatWant(null), [])
  /*
    ⚠️ 必须 useMemo。它在下面那个 effect 的依赖里，effect 会把整份开关交给父组件（setLiveCtl）。
    以前这里每次渲染都是新对象：一旦「同屏双打的 Flash（森林冰火人这类 p2 键位）+ 正在直播」
    让 coopReady 成立，就是 渲染 → effect → 父组件 setState → 再渲染 → 新对象 → effect …… 的死循环。
    普通优先级下它只是空转烧 CPU；玩家一次点击 / 按键 / resize 让这轮渲染变成同步优先级后，
    React 数到 50 层就抛 #185（Maximum update depth exceeded），整页落进兜底页。
    2026-11-17《森林冰火人 4》、11-20 从 Flash 页切到《超级马里奥》（快照里还是 Ruffle 在跑）都是这条。
  */
  const seatWantName = seatWant?.name
  const hasSeatWant = Boolean(seatWant)
  const coopCtl = useMemo<LiveControlsHandle['coop']>(() => coopReady
    ? {
        on: Boolean(seatOf),
        label: seatOf ? t.player.coopSeated : hasSeatWant ? t.player.coopLet : t.player.coop,
        hint: seatOf ? t.player.coopKickHint : hasSeatWant ? t.player.coopLetHint : t.player.coopIdleHint,
        toggle: coopToggle,
        // 已经有人在场时不再提示新的请求：座位只有一个，先把当前这位请下去
        pending: hasSeatWant && !seatOf,
        who: seatWantName,
        accept: coopAccept,
        dismiss: coopDismiss,
        nudge: coopNudge,
      }
    : null, [coopReady, seatOf, hasSeatWant, seatWantName, coopNudge, coopToggle, coopAccept, coopDismiss, t.player])

  useEffect(() => {
    if (!onControls) return
    onControls(
      available
        ? { phase, on: phase === 'live' || phase === 'reconnecting', viewers, network: networkLevel, label: btnLabel, hint: btnHint, toggle: stableToggle, quality: qualityControl, coop: coopCtl }
        : null,
    )
    // 卸载时收回：播放器换局、或者这一局不该开播了，按钮不能还留在弹幕框上
    return () => onControls(null)
  }, [onControls, available, phase, viewers, networkLevel, btnLabel, btnHint, stableToggle, qualityControl, coopCtl])

  if (!available) return null
  // 开关已经交给弹幕框了，这边就不画第二份（推流该干的活在上面的 effect 里照跑）
  if (chromeless) return null

  return (
    <div className={cx('flex flex-wrap items-center gap-1.5', className)}>
      <button
        type="button"
        className={cx(STATE_BTN, TONE[phase])}
        onClick={toggleHidden}
        title={hint[phase] + qualityNote}
        aria-label={label[phase]}
        aria-pressed={!hidden}
      >
        <span aria-hidden>📡</span>
        <span aria-hidden className={cx('h-1.5 w-1.5 shrink-0 rounded-full', DOT[phase])} />
        {/*
          窄屏上圆点是唯一的状态标记：工具栏在 320px 上要收在一行里，文字进 title 和
          aria-label（和 EmulatorTools 里状态徽章的处理一致）。只有两样东西值得在窄屏
          上占宽度：在看人数，和重连时的 ⏳ —— 重连中那个人数是断线前的，继续显示就是在骗人。
        */}
        <span aria-hidden className="hidden sm:inline">
          {label[phase]}
        </span>
        {phase === 'live' && (
          <span aria-hidden className="tabular-nums sm:hidden">
            {viewers}
          </span>
        )}
        {phase === 'reconnecting' && (
          <span aria-hidden className="sm:hidden">
            ⏳
          </span>
        )}
      </button>
      {live && (
        <button type="button" className={BTN} onClick={() => void copy()} title={tt.liveLink}>
          {copied ? tt.liveCopied : '🔗'}
        </button>
      )}
      {manualLink && (
        <input
          readOnly
          value={manualLink}
          onFocus={(e) => e.currentTarget.select()}
          className="w-48 rounded-md border border-line bg-transparent px-1.5 py-0.5 text-muted"
        />
      )}
    </div>
  )
}
