import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { usePrefersReducedMotion } from '@/lib/motion'
import type { LiveChatMessage } from '@/services/live'
import { cx } from '@/lib/format'
import { useT } from '@/services/i18n'
import { UserRoleDot } from '@/components/UserRole'
import { CHAT_MAX_LENGTH, chatTextLength, sanitizeChatText } from '../../shared/live-chat.js'
import type { ChatSendResult } from './chatSend'
import type { LiveNetworkLevel } from './liveNetwork'
import type { LiveQualityPreference } from './liveAdaptiveQuality'
import { appendChat } from './liveChatStore'
// 详情页弹幕栏（设计稿）里的两枚图标：输入框左侧的「历史」、联机按钮
import clockIcon from '@/assets/game-detail/clock.svg?no-inline'
import netplayIcon from '@/assets/game-detail/netplay.svg?no-inline'
import liveBroadcastIcon from '@/assets/game-detail/live-broadcast.svg?no-inline'
import liveRetryIcon from '@/assets/game-detail/live-retry.svg?no-inline'
import netplayCloseIcon from '@/assets/game-detail/live-netplay-close.svg?no-inline'
import netplayOpenIcon from '@/assets/game-detail/live-netplay-open.svg?no-inline'
import signalFairIcon from '@/assets/game-detail/live-signal-fair.svg?no-inline'
import signalGoodIcon from '@/assets/game-detail/live-signal-good.svg?no-inline'
import signalPoorIcon from '@/assets/game-detail/live-signal-poor.svg?no-inline'

/**
 * 直播弹幕。三块东西：
 *
 *   LiveChatLane     飘过画面的那一层（贴在舞台上，pointer-events-none）
 *   LiveChatBar      输入框。普通主播在画面下方，观众和联机玩家在各自右栏
 *   LiveChatHistory  右栏的历史列表（2026-09-11 加回来的）
 *
 * ── 「要不要历史」这件事来回过两次，先读完再动 ────────────────
 * 09-07 站长说「不要历史记录」，于是列表整块删掉，取舍写的是「飘过就没了，气氛优先」。
 * 09-11 站长重新要：观众端右栏要「弹幕 + 弹幕历史记录（临时存储，关播后清除，限 100 条）」。
 * **现在是后者。** 当初记下的三条连带影响，对应现在的处置：
 *   1. 服务端的补历史**接回来了**（adapters/liveview.ts 的 watch ack，30 条环形缓冲）。
 *   2. 中途进来的观众**看得到**他进来之前的弹幕 —— 09-07 到 09-11 之间看不到是刻意的，现在不是了。
 *   3. `KEEP` 从 16 抬回 100。它重新是「历史」，不只是飘幕的输入缓冲。
 *
 * ⚠️ 当初那条「自己发的话堆在框里不走、看着像评论区」的顾虑仍然成立，处置是**分工**：
 * 飘幕只飞新消息（历史那批带 `history` 标记，不飞），历史在观众端右栏是**常驻列表**，
 * 在主播端是**一颗默认收起的按钮**（2026-09-12 站长要的）。
 *
 * 主播端为什么是按钮而不是列表：原来的取舍是「主播要的是画面，不是聊天室」——
 * 那句话针对的是**常驻**列表（永久占掉画面下方一块地方、还会自己长高）。
 * 收起的按钮不占地方，点开才有，所以那条取舍没被推翻，是被满足了。
 * ⚠️ 别把它改成默认展开：一展开就退回成当初删掉的那个东西了。
 *
 * ⚠️ 历史是**临时的**：`useLiveChat` 跟着 `session.id` 清空，换一局 / 散场都不留痕，
 * 也不落任何存储。这一条是站长明确要求的（「关播后清除所有记录」），别顺手加持久化 ——
 * 存下来就得再配一套删除、举报、审核，那是评论该干的事。
 *
 * 消息**一律来自服务端**（自己发的那条也是服务端广播回来的），本地不做乐观回显 ——
 * 这样每个人看到的顺序完全一致。代价是自己发完到看见有一个 RTT 的延迟，
 * 但弹幕本来就是「大家一起看同一条时间线」，顺序比那点延迟重要。
 */

/** 画面上同时最多飘几条。再多就糊成一片，谁也读不了 */
const FLYING_MAX = 8
/** 弹幕分几条轨道 */
const LANES = 4
/**
 * 已经飞过的 id 最多记多少个。
 *
 * 这个集合原来**只增不减** —— 一场开六个小时、聊得热闹的直播就是几万个 id 一直挂在内存里。
 * 修剪是安全的：能被重发的只有服务端重连时那一小批，而 useLiveChat 自己也按 id 去重
 * （它留最近 KEEP 条），所以「记得住最近这些」就够了，再往前的那些本来也回不来。
 */
const SEEN_MAX = 200
/**
 * 「动画结束了」的兜底闹钟：动画时长 + 这么久还没收到 animationend 就自己下场。
 *
 * ⚠️ 没有它的话，`onAnimationEnd` 是唯一的下场途径 —— 而那个事件在几种情况下**不会来**：
 * 用户的系统开了「减少动态效果」（下面 reduced 那一支就把动画整个去掉了）、
 * 浏览器扩展或用户样式表把 animation 关了、标签页在后台被冻住之后回来。
 * 那时弹幕会一动不动地糊在画面上，直到被 FLYING_MAX 挤掉 —— 挤不掉的就是永久的。
 */
const ANIM_GRACE_MS = 1500
/** 「减少动态效果」时一条弹幕停留多久（不飘，就静静待着再消失） */
const STATIC_MS = 6000
/** 「没发出去」那句提示挂多久。够读完，又不至于一直杵在输入框下面 */
const NOTICE_MS = 4000

export interface LiveChatState {
  messages: LiveChatMessage[]
  push: (msg: LiveChatMessage) => void
  clear: () => void
}

/**
 * 消息流。放在播放器那一层拿着 —— 主播、观众和联机玩家的收弹幕入口各不同，
 * 但显示的东西是一样的；本局切换身份时也不用另存一份。
 */
export function useLiveChat(): LiveChatState {
  const [messages, setMessages] = useState<LiveChatMessage[]>([])
  const push = useCallback((msg: LiveChatMessage) => {
    setMessages((prev) => appendChat(prev, msg))
  }, [])
  const clear = useCallback(() => setMessages([]), [])
  return { messages, push, clear }
}

/** 一条弹幕的署名。登录用昵称，游客用服务端发的号 —— 两者都不是客户端说了算的 */
function useAuthorLabel() {
  const t = useT()
  return (msg: LiveChatMessage) => msg.name || `${t.player.tools.chatGuest} ${msg.guest ?? ''}`.trim()
}

/* ---------------- 飘过画面的那一层 ---------------- */

interface Flying extends LiveChatMessage {
  /** 第几条轨道 */
  lane: number
  /** 这一条飘多久（秒）。按 id 派生，不用随机数 —— 重渲染时不能变，否则动画会重来 */
  dur: number
}

export function LiveChatLane({ messages, className }: { messages: LiveChatMessage[]; className?: string }) {
  const t = useT()
  const authorLabel = useAuthorLabel()
  const boxRef = useRef<HTMLDivElement>(null)
  const [flying, setFlying] = useState<Flying[]>([])
  const seen = useRef(new Set<string>())
  const lane = useRef(0)
  /**
   * 开了「减少动态效果」就不飘 —— 横穿画面的文字对前庭敏感的人是明确的触发源。
   *
   * 这一条不是新规矩：顶栏那条新消息走马灯（.im-marquee）早就为此整条关掉了
   * （见 index.css）。而糊在游戏画面上、同时最多 8 条的弹幕比走马灯强烈得多，
   * 却一直没做 —— 2026-09-11 补上。
   *
   * **不能只在 CSS 里 `animation: none`**：那样 animationend 永远不来，弹幕会永久卡在画面上
   * （见 ANIM_GRACE_MS）。所以这里是一整条分支：不飘、同屏只留 LANES 条（静止的要是重叠就没法读了）、
   * 到点自己消失。
   */
  const reduced = usePrefersReducedMotion()
  /** 每条弹幕的兜底闹钟。卸载时要全部清掉，否则闹钟会对着已经没了的组件 setState */
  const timers = useRef(new Map<string, number>())

  const drop = useCallback((id: string) => {
    const timer = timers.current.get(id)
    if (timer) {
      window.clearTimeout(timer)
      timers.current.delete(id)
    }
    setFlying((prev) => (prev.some((x) => x.id === id) ? prev.filter((x) => x.id !== id) : prev))
  }, [])

  useEffect(() => {
    const pending = timers.current
    return () => {
      for (const timer of pending.values()) window.clearTimeout(timer)
      pending.clear()
    }
  }, [])

  /**
   * 只让**新**消息起飞。
   *
   * 补历史那一批（中途进来时 watch 的 ack 给的，带 `history` 标记）**不飞** ——
   * 那些是「刚才说的」，属于右栏那段历史列表，不属于此刻的画面。
   * 三十条一次性起飞的后果有两重：瞬间糊满屏没人读得了，而且会把真正该飞的新消息
   * 从 FLYING_MAX 里挤出去。
   *
   * ⚠️ 历史那批**照样要进 `seen`**：不进的话，它们会在每一次 messages 变化时
   * 重新被算成「新的」，于是每来一条新弹幕就连带把三十条历史再飞一遍。
   */
  useEffect(() => {
    const fresh = messages.filter((m) => !seen.current.has(m.id))
    for (const m of fresh) seen.current.add(m.id)
    // 修剪：只保留「还可能再见到」的那些（手上这一批 + 正在飞的），见 SEEN_MAX
    if (seen.current.size > SEEN_MAX) {
      seen.current = new Set([...messages.map((m) => m.id), ...flying.map((m) => m.id)])
    }
    const flyable = fresh.filter((m) => !m.history)
    if (!flyable.length) return
    const cap = reduced ? LANES : FLYING_MAX
    /*
      轨道分配和兜底闹钟**必须算在 setState 的 updater 外面**。

      StrictMode 会把 updater 重复调用一遍来检测纯度（entry-client 开了 StrictMode）：
        · `lane.current` 被多推进一格 —— 几条弹幕挤到相邻轨道上；
        · `timers.current.set` 用同一个 id 覆盖两次 —— 第一个句柄再也拿不到，
          只能等它自己到点触发，卸载时的清理就漏了一条。
      把副作用挪出来，updater 里就只剩纯的「拼数组 + 按 cap 截断」。
    */
    const add = flyable.map((m) => {
      lane.current = (lane.current + 1) % LANES
      /*
        id 是 base64url，取两个字符当种子，够把时长摊开一点。
        ⚠️ `|| 0`：id 只有一个字符时 charCodeAt(1) 是 NaN，算出来的 dur 也是 NaN，
        喂进 --danmaku-dur 就是一个非法值 —— 动画时长退回默认、animationend 什么时候来没准。
        服务端给的 id 是 11 个字符，但这里不该依赖那个约定。
      */
      const seed = ((m.id.charCodeAt(0) || 0) + (m.id.charCodeAt(1) || 0)) % 5
      return { ...m, lane: lane.current, dur: 8 + seed * 0.6 }
    })
    // 兜底闹钟：animationend 不来的时候靠它下场（见 ANIM_GRACE_MS）
    for (const m of add) {
      const ms = reduced ? STATIC_MS : m.dur * 1000 + ANIM_GRACE_MS
      timers.current.set(m.id, window.setTimeout(() => drop(m.id), ms))
    }
    setFlying((prev) => {
      const next = [...prev, ...add]
      return next.length > cap ? next.slice(next.length - cap) : next
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages])

  /**
   * 舞台有多宽 —— 弹幕的起点在右边界外，而 translateX 的百分比是相对**自身**宽度的，
   * 拿它做不出「从容器右边进来」。所以量一次宽度，用 px 喂给 --danmaku-span。
   */
  useEffect(() => {
    const el = boxRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const apply = () => el.style.setProperty('--danmaku-span', `${el.clientWidth}px`)
    apply()
    const ro = new ResizeObserver(apply)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  return (
    /*
      弹幕永远在最顶层，z-40 是这个「永远」的落点。舞台内的浮层上限是 z-30 ——
      加载遮罩 z-10、工具条 z-20、「主播暂时离开」/「点一下回去玩」/ 手柄提示这些蒙版 z-30 ——
      所以 40 一定盖得住它们。

      2026-09-16 之前这里**没有** z-index，只靠 DOM 顺序排在蒙版前面。于是
      「主播暂时离开」那张蒙版一出来就把整层弹幕糊住了，观众看不到别人在说什么。
      改成显式 z-40 之后无论蒙版排在哪、加多少张，弹幕都在它们上面。

      ⚠️ 敢放最顶层的前提是 pointer-events-none：它一个指针事件都不接，
         所以盖住按钮也不会让按钮点不动。别把这条去掉。
    */
    <div
      ref={boxRef}
      className={cx('pointer-events-none absolute inset-0 z-40 overflow-hidden', className)}
      aria-hidden
    >
      {flying.map((m) => (
        <span
          key={m.id}
          onAnimationEnd={() => drop(m.id)}
          style={{ top: `${m.lane * 2 + 0.5}rem`, ['--danmaku-dur' as string]: `${m.dur}s` }}
          className={cx(
            'absolute left-0 whitespace-nowrap px-2 text-sm font-semibold',
            // 不飘那一支：贴着左边静静待着，到点由闹钟撤掉（见 reduced 的注释）
            reduced ? 'max-w-full truncate' : '[animation:var(--animate-danmaku)]',
            // 描边而不是加底色：底色会挡住游戏画面，而弹幕本来就该让位给画面
            '[text-shadow:0_1px_2px_rgba(0,0,0,.9),0_0_1px_rgba(0,0,0,.9)]',
            m.host ? 'text-coin' : 'text-white',
          )}
        >
          {m.host && '★ '}
          <span className="opacity-80">{authorLabel(m)}</span>
          <UserRoleDot
            role={m.role}
            title={m.role === 'admin' ? t.common.roleAdmin : m.role === 'volunteer' ? t.common.roleVolunteer : undefined}
          />
          <span className="mx-1 opacity-50">:</span>
          {m.text}
        </span>
      ))}
    </div>
  )
}

/* ---------------- 画面下方：只有输入框 ---------------- */

/**
 * 主播侧的一个开关（直播 / 联机共用这个形状）。
 * 文案由上游算好 —— 这里不认 Phase，也不认联机的房间状态。
 */
export interface ChatBarToggle {
  on: boolean
  /** 按钮上的字（窄屏收进 title） */
  label: string
  /** title / aria-label */
  hint: string
  busy?: boolean
  toggle: () => void
}

/** 主播选择直播画质；选项文案由 LiveControls 按当前语言提供。 */
export interface ChatBarQualityControl {
  value: LiveQualityPreference
  hint: string
  options: Array<{ value: LiveQualityPreference; label: string }>
  change: (value: LiveQualityPreference) => void
}

/**
 * 直播开关额外带的两格状态，只有详情页那一版（variant="page"）用来决定样子：
 * 设计稿上在播是浅红底 + 信号格，没播成是实心红「重试直播」，开局前 / 不公开是中性的白底按钮。
 * 默认那一版不看它们，照旧只认 on。
 */
export interface ChatBarLiveToggle extends ChatBarToggle {
  quality?: ChatBarQualityControl
  /** LiveControls 的阶段（starting / live / reconnecting / off / manual / hidden）；开局前没有 */
  phase?: string
  viewers?: number
  /** 推流网络，决定信号格 */
  network?: LiveNetworkLevel
  /** 开局前的「开局后要不要公开」那一颗（详情页） */
  standby?: boolean
}

export function LiveChatBar({
  onSend,
  live,
  match,
  coop,
  history,
  historyHint,
  className,
  variant = 'default',
}: {
  /**
   * null = 现在发不了（还没连上 / 已经散场）。这时输入框禁用，而不是让人白打一段字。
   *
   * 返回 Promise 的话，兑现值就是服务端的答复（见 chatSend.ts）：
   * 'too-fast' / 'dropped' 会在这一行下面显示一句提示。
   * **这一条是必须的**：弹幕不做本地回显，被丢掉的那条和「没人说话」长得一模一样。
   */
  onSend: ((text: string) => void | Promise<ChatSendResult>) | null
  /**
   * 主播侧的两个开关：直播、联机。观众传 undefined，按钮就不画。
   *
   * 为什么放在这一行而不是工具栏：工具栏那排图标在 360pt 上已经要折行了，而这两个
   * 是**主播才用**的东西，跟观众无关；弹幕框本来就是主播的手停留的地方。
   */
  live?: ChatBarLiveToggle | null
  match?: ChatBarToggle | null
  /**
   * 「上场当 2P」（见 coopSeat.ts）。**这一颗两边都有**，只是语义相反：
   * 主播那边是「让 TA 上场 / 请 TA 下场」，观众那边是「我要上场 / 我下场」。
   * 文案由上游算好，这里照旧只管画。
   */
  coop?: ChatBarToggle | null
  /**
   * 弹幕历史。给了就在这一行多一颗按钮，点开在输入框下面展开一段列表；不给就没有这颗按钮。
   *
   * 观众端右栏（LiveWatchPanel）**不要传** —— 那边 LiveChatHistory 是常驻的，
   * 再来一颗按钮就是同一段列表两个入口。这颗是给主播的：弹幕飞过去就没了，
   * 主播正盯着游戏，漏掉一条只能靠它翻回来。
   *
   * 内容直接就是 useLiveChat 手里那个数组（最多 KEEP 条、跟着 session 清空），
   * 这里不另存一份 —— 「关播后清除所有记录」是靠那一层做到的。
   */
  history?: LiveChatMessage[]
  /** 联机玩家的记录也有玩家发言，提示文案由上游换成中性的一句。 */
  historyHint?: string
  className?: string
  /**
   * 'page' = 游戏详情页新版设计稿：贴在画面正下方、和画面拼成一张卡（只留下圆角），
   * 输入框左边是「弹幕记录」小钟，发送键与输入框拼成蓝色分段控件；右侧开播键是白底细描边。
   * 行为（发送、限流提示、还字、历史面板）两版完全共用，只换外观。
   */
  /**
   * 'panel' = 看直播的右栏（LiveWatchPanel）：发送键压在输入框右端，外框由面板统一画。
   */
  variant?: 'default' | 'page' | 'panel'
}) {
  const t = useT()
  const tt = t.player.tools
  const [text, setText] = useState('')
  /**
   * 历史面板展开着没有。**默认收起**，而且刻意不记住上次的选择 ——
   * 见文件头：常驻的列表正是当初被删掉的那个东西，每一局都从「不占地方」开始。
   */
  const [historyOpen, setHistoryOpen] = useState(false)
  /** 按钮的 aria-controls 要指到面板上；同一页可能有不止一个播放器，id 不能写死 */
  const historyId = useId()
  /**
   * 上一条没发出去时的提示。**一定要有** —— 服务端会因为限流 / 房间散了拒收，
   * 而弹幕没有本地回显，不说一声的话用户看到的就是「我发了，但什么都没发生」。
   */
  const [notice, setNotice] = useState<Exclude<ChatSendResult, null>>()
  /** 提示自己消失的闹钟。换一条新的要把旧的撤掉，否则上一条的计时会提前关掉这一条 */
  const noticeTimer = useRef(0)
  /**
   * 组件还在不在。服务端的答复可能在**卸载之后**才回来（换一局、进沉浸模式都会卸掉这一行），
   * 那时再去 setState、再上一个 4 秒的闹钟，纯属对着一个不存在的组件干活。
   */
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      window.clearTimeout(noticeTimer.current)
    }
  }, [])

  const showNotice = (r: Exclude<ChatSendResult, null>) => {
    setNotice(r)
    window.clearTimeout(noticeTimer.current)
    noticeTimer.current = window.setTimeout(() => setNotice(undefined), NOTICE_MS)
  }

  const send = () => {
    const clean = sanitizeChatText(text)
    if (!clean || !onSend) return
    setNotice(undefined)
    window.clearTimeout(noticeTimer.current)
    /*
      **先清空输入框**（乐观），失败了再把字还回去。反过来（等服务端答复再清空）的话，
      正常那一条要等一个 RTT 才空，手快的人会以为没发出去、再按一次。

      ⚠️ 还字**只在输入框仍然是空的时候**。用户在这几百毫秒里已经开始打下一句了的话，
      拿旧文本盖掉他正在打的字是更糟的一种「帮忙」—— 站内消息那边踩过这个坑
      （见 components/im/ImPanel.tsx 里 send 的注释）。
    */
    setText('')
    const r = onSend(clean)
    if (!r || typeof r.then !== 'function') return
    void r.then((outcome) => {
      if (!outcome || !alive.current) return
      showNotice(outcome)
      setText((cur) => (cur ? cur : clean))
    })
  }

  const used = chatTextLength(text)
  const remaining = CHAT_MAX_LENGTH - used

  const onInputChange = (v: string) => {
    // 按码点截断，和服务端同一套算法（shared/live-chat.js）
    setText(chatTextLength(v) > CHAT_MAX_LENGTH ? Array.from(v).slice(0, CHAT_MAX_LENGTH).join('') : v)
  }
  const onInputKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter') return
    e.preventDefault()
    // 输入法组字中途的回车是「上屏」，不是「发送」
    if (e.nativeEvent.isComposing) return
    send()
  }
  const noticeLine = notice && (
    <p role="status" className="px-3 pb-2 text-[11px] leading-relaxed text-live">
      {notice === 'too-fast' ? tt.chatTooFast : tt.chatDropped}
    </p>
  )
  const historyPanel = history && historyOpen && (
    <div id={historyId} className="border-t border-line px-3 py-2">
      <LiveChatHistory messages={history} className="max-h-48" />
    </div>
  )

  if (variant === 'panel') {
    return (
      <div className={className}>
        <div className="relative h-9">
          <input
            value={text}
            onChange={(e) => onInputChange(e.target.value)}
            onKeyDown={onInputKeyDown}
            disabled={!onSend}
            aria-label={tt.chatPlaceholder}
            placeholder={tt.chatPlaceholder}
            className={cx(
              'h-9 w-full rounded-lg border border-[#dfdfdf] bg-white pl-3 text-sm tracking-[-0.3px] text-fg shadow-[0_2px_10px_0_#0000001a] placeholder:text-[#a1a1a1] focus:border-brand focus:outline-none focus:ring-1 focus:ring-brand/30 disabled:cursor-not-allowed',
              remaining < 20 ? 'pr-[68px]' : 'pr-[46px]',
            )}
          />
          {remaining < 20 && (
            <span className="pointer-events-none absolute right-11 top-1/2 -translate-y-1/2 text-[11px] tabular-nums text-dim">{remaining}</span>
          )}
          <button
            type="button"
            onClick={send}
            disabled={!onSend || !sanitizeChatText(text)}
            aria-label={tt.chatSend}
            title={tt.chatSend}
            className={cx(
              'absolute right-0 top-0 inline-flex size-9 items-center justify-center rounded-r-lg border border-[#0060e6] bg-gradient-to-b from-[#08f] to-[#0070ff] text-sm font-semibold leading-5 text-white shadow-[inset_0_2px_0_0_#4ba0ff] transition-[filter] hover:brightness-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:cursor-not-allowed',
              // 只是还没打字时保持设计稿的正常态；真的发不了（没连上 / 散场）才变淡
              !onSend && 'opacity-50',
            )}
          >
            →
          </button>
        </div>
        {notice && (
          <p role="status" className="px-1 pt-1.5 text-[11px] leading-relaxed text-live">
            {notice === 'too-fast' ? tt.chatTooFast : tt.chatDropped}
          </p>
        )}
      </div>
    )
  }

  if (variant === 'page') {
    /*
      详情页那一版。小钟只有真的有东西可翻时才是按钮：开局前既发不了也没有记录，
      做成可点的按钮只会展开一块空面板。还没开局时输入框禁用但**不变灰**（设计稿是正常态），
      title 说明为什么打不了字 —— 光一个禁用光标不解释，玩家会以为坏了。
    */
    const historyUsable = Boolean(history) && (Boolean(onSend) || Boolean(history?.length))
    return (
      <div className={cx('min-h-12 rounded-b-2xl border border-t-0 border-[#dce3e8] bg-[#fcfcfc] sm:min-h-[60px]', className)}>
        <div className="flex items-center gap-2 px-2 py-2 sm:gap-3 sm:px-4 sm:py-3">
          {/* 发不了时的说明挂在外层：禁用的 <input> 在部分浏览器上不触发悬停，title 不会出现 */}
          <div className="relative flex min-w-0 flex-1 items-center sm:max-w-[465px]" title={onSend ? undefined : tt.chatIdleHint}>
            {historyUsable ? (
              <button
                type="button"
                onClick={() => setHistoryOpen((v) => !v)}
                title={historyHint ?? tt.chatHistoryHint}
                aria-label={tt.watchHistory}
                aria-expanded={historyOpen}
                aria-controls={historyId}
                className={cx(
                  'absolute left-[9px] top-1/2 z-10 grid size-6 -translate-y-1/2 place-items-center rounded-md transition hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand',
                  historyOpen && 'bg-surface-2',
                )}
              >
                <img src={clockIcon} alt="" width={14} height={14} draggable={false} />
              </button>
            ) : (
              <img
                src={clockIcon}
                alt=""
                aria-hidden
                width={14}
                height={14}
                draggable={false}
                className="pointer-events-none absolute left-[13px] top-1/2 z-10 -translate-y-1/2 opacity-80"
              />
            )}
            <input
              value={text}
              onChange={(e) => onInputChange(e.target.value)}
              onKeyDown={onInputKeyDown}
              disabled={!onSend}
              title={onSend ? undefined : tt.chatIdleHint}
              aria-label={tt.chatPlaceholderPage}
              placeholder={tt.chatPlaceholderPage}
              className="h-9 min-w-0 flex-1 rounded-l-lg border border-r-0 border-[#dfdfdf] bg-white pl-10 pr-2 text-sm tracking-[-0.15px] text-fg placeholder:text-[#a1a1a1] shadow-[0_2px_10px_0_#0000001a] focus:z-[1] focus:border-brand focus:outline-none focus:ring-1 focus:ring-brand/30 disabled:cursor-not-allowed"
            />
            {remaining < 20 && (
              <span className="pointer-events-none absolute right-12 top-1/2 -translate-y-1/2 text-[11px] tabular-nums text-dim">{remaining}</span>
            )}
            <button
              type="button"
              onClick={send}
              disabled={!onSend || !sanitizeChatText(text)}
              title={onSend ? undefined : tt.chatIdleHint}
              aria-label={tt.chatSend}
              className="z-[1] inline-flex h-9 w-10 shrink-0 items-center justify-center rounded-r-lg border border-[#0060e6] bg-[#007fff] text-sm font-bold leading-none text-white shadow-[inset_0_2px_0_0_#4ba0ff] transition-colors hover:bg-[#006fe6] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-50"
            >
              →
            </button>
          </div>

          <div className="ml-auto flex shrink-0 items-center gap-2 sm:gap-3">
            {live?.quality && (
              <select
                aria-label={live.quality.hint}
                title={live.quality.hint}
                value={live.quality.value}
                onChange={(event) => live.quality?.change(event.currentTarget.value as LiveQualityPreference)}
                className="h-8 max-w-24 shrink rounded-2xl border-2 border-[#dfe4ea] bg-white px-2 text-[11px] font-semibold text-muted focus:border-brand focus:outline-none"
              >
                {live.quality.options.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </select>
            )}
            {live && <PageLiveButton t={live} match={match} />}
            {/* 在播时联机开关拼在直播按钮右边，不再单独画一颗 */}
            {match && !(live && isOnAir(live)) && (
              <PageToggleButton
                t={match}
                icon={<img src={netplayIcon} alt="" width={13} height={12} draggable={false} className="block h-3 w-[13px] shrink-0" />}
              />
            )}
            {coop && <PageToggleButton t={coop} icon={<span aria-hidden>👥</span>} />}
          </div>
        </div>
        {noticeLine}
        {historyPanel}
      </div>
    )
  }

  return (
    <div className={cx('rounded-2xl border border-line bg-surface', className)}>
      {/* 只有这一行。消息列表在 2026-09-07 整块删掉了，理由见文件头 */}
      <div className="flex items-center gap-3 px-4 py-3">
        <input
          value={text}
          onChange={(e) => onInputChange(e.target.value)}
          onKeyDown={onInputKeyDown}
          disabled={!onSend}
          placeholder={tt.chatPlaceholder}
          className="min-w-0 flex-1 rounded-xl border border-line bg-surface-2 px-2.5 py-1.5 text-sm text-fg placeholder:text-dim focus:border-brand focus:outline-none focus:ring-2 focus:ring-brand/30 disabled:opacity-50"
        />
        {remaining < 20 && <span className="shrink-0 text-[11px] tabular-nums text-dim">{remaining}</span>}

        {/*
          几个开关。摆在「发送」左边：发送是这一行的主动作，留在最右边，
          位置固定，不会因为开关出现 / 消失而左右横跳。
          窄屏只留符号，文字进 title —— 和工具栏那排按钮同一套处理。
        */}
        {live?.quality && (
          <select
            aria-label={live.quality.hint}
            title={live.quality.hint}
            value={live.quality.value}
            onChange={(event) => live.quality?.change(event.currentTarget.value as LiveQualityPreference)}
            className="h-7 max-w-24 shrink rounded-xl border border-line bg-surface px-1.5 text-[11px] text-muted focus:border-brand focus:outline-none"
          >
            {live.quality.options.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
        )}
        {live && <ToggleButton icon="📡" t={live} />}
        {match && <ToggleButton icon="🎮" t={match} />}
        {/* 「上场当 2P」。👥 两边都可能出现，见上面 coop 的注释 */}
        {coop && <ToggleButton icon="👥" t={coop} />}
        {/*
          弹幕历史。和上面几颗长得一样，但语义不同：那几颗是**开关**（改变直播 / 联机的状态），
          这颗只是**展开**（不改变任何东西）。所以走 expands 那一支换成 aria-expanded ——
          读屏对这两者的播报不一样，用错会让人以为点一下会把什么东西打开或关掉。
        */}
        {history && (
          <ToggleButton
            icon="💬"
            expands={historyId}
            t={{
              on: historyOpen,
              label: tt.watchHistory,
              hint: historyHint ?? tt.chatHistoryHint,
              toggle: () => setHistoryOpen((v) => !v),
            }}
          />
        )}

        <button
          type="button"
          onClick={send}
          disabled={!onSend || !sanitizeChatText(text)}
          className="shrink-0 rounded-xl border border-line px-2.5 py-1.5 text-xs font-semibold text-fg transition hover:border-brand hover:text-brand-hover disabled:opacity-40 disabled:hover:border-line disabled:hover:text-fg"
        >
          {tt.chatSend}
        </button>
      </div>

      {/*
        「这条没发出去」。role="status" 而不是 alert：读屏在原地播报，焦点不动
        —— 用户多半正要接着打下一句。
      */}
      {noticeLine}

      {/*
        展开的历史。放在输入框**下面**而不是上面：这一行贴在画面底下，
        往上长会把画面顶走（正在玩的那一局被推出视口是最糟的一种「帮忙」），
        往下长只是把页面后面的内容推下去。
        max-h 是必须的 —— 100 条不封顶的话，展开就是一整屏。
      */}
      {historyPanel}
    </div>
  )
}

/** 底栏的直播 / 联机操作共用 Figma 的 36px 白底细描边按钮。 */
const PAGE_BAR_BUTTON =
  'inline-flex h-9 shrink-0 items-center justify-center rounded-lg border border-[#dfdfdf] bg-white px-3 text-sm font-normal text-[#171717] shadow-[0_1px_3px_0_#0000000d] transition-colors duration-150 hover:bg-[#f7f7f7] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-1 disabled:pointer-events-none disabled:opacity-50'

/*
  Figma「直播按钮」各状态。描边画成内阴影而不是 border：设计稿的渐变铺满 36px、
  高光也从外沿量起，用 border 的话渐变和圆角处的高光都会差一圈。
*/
// 线上字体的基线比设计稿高半像素，直播按钮的文字各下移 0.5px
const LIVE_BASE =
  'inline-flex h-9 shrink-0 items-center justify-center text-sm font-normal transition-[filter] duration-150 focus-visible:z-[1] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:pointer-events-none disabled:opacity-50'
const LIVE_SOFT = 'text-[#f44527] shadow-[inset_0_0_0_1px_#f44527,0_1px_3px_0_#0000000d] hover:brightness-[0.97]'
const LIVE_ON_AIR = 'gap-[5px] bg-[linear-gradient(#fff,#ffdbd4)] pl-3 pr-[13px]'

const SIGNAL_ICON: Record<LiveNetworkLevel, string> = { good: signalGoodIcon, fair: signalFairIcon, poor: signalPoorIcon }

/**
 * 详情页的直播按钮。
 *
 *   在播    浅红底 + 信号格 + 「直播中....」；这一局能联机时右边拼一格联机开关（浅色 = 点了开房，实心红 = 点了关房）
 *   没推出去 实心红「重试直播」
 *   其余    白底细描边（开局前 / 连接中 / 不公开 / 要手动分享）
 *
 * 文案一律说此刻的真实状态：没在播时绝不写「直播中」。观看人数设计稿上没有位置，放进悬停说明和读屏文字。
 */
function PageLiveButton({ t, match }: { t: ChatBarLiveToggle; match?: ChatBarToggle | null }) {
  const tt = useT().player.tools
  if (isOnAir(t)) {
    // t.label 在播时是「3 人」，重连时是「重连中」
    const spoken = `${tt.liveNow.replace(/\.+$/, '')} · ${t.label}`
    const main = (
      <button
        type="button"
        onClick={t.toggle}
        disabled={t.busy}
        title={`${t.label} · ${t.hint}`}
        aria-label={spoken}
        aria-pressed={t.on}
        data-network={t.network ?? 'good'}
        className={cx(LIVE_BASE, LIVE_SOFT, LIVE_ON_AIR, match ? 'rounded-l-lg' : 'rounded-lg')}
      >
        <img src={SIGNAL_ICON[t.network ?? 'good']} alt="" aria-hidden width={17} height={16} draggable={false} />
        <span className="hidden translate-y-[0.5px] sm:inline">{tt.liveNow}</span>
      </button>
    )
    if (!match) return main
    return (
      <span className="inline-flex shrink-0">
        {main}
        <button
          type="button"
          onClick={match.toggle}
          disabled={match.busy}
          title={match.hint}
          aria-label={match.label}
          aria-pressed={match.on}
          className={cx(
            LIVE_BASE,
            '-ml-px w-10 rounded-r-lg',
            match.on
              ? 'bg-[linear-gradient(#f24324,#e52403)] shadow-[inset_0_0_0_1px_#f44527,inset_0_2px_0_0_#fe9797,0_1px_3px_0_#0000000d] hover:brightness-105'
              : cx(LIVE_SOFT, 'bg-[linear-gradient(#fff,#ffd4d4)]'),
          )}
        >
          <img src={match.on ? netplayCloseIcon : netplayOpenIcon} alt="" aria-hidden width={16} height={16} draggable={false} />
        </button>
      </span>
    )
  }
  if (t.phase === 'off') {
    return (
      <button
        type="button"
        onClick={t.toggle}
        disabled={t.busy}
        title={t.hint}
        aria-label={tt.liveRetry}
        className={cx(
          LIVE_BASE,
          'gap-[4.5px] rounded-lg bg-[linear-gradient(#f44527,#e42100)] pl-3 pr-[13.5px] text-white shadow-[inset_0_0_0_1px_#dd2000,inset_0_2px_0_0_#fe9797] hover:brightness-105',
        )}
      >
        <img src={liveRetryIcon} alt="" aria-hidden width={17} height={16} draggable={false} />
        <span className="hidden sm:inline">{tt.liveRetry}</span>
      </button>
    )
  }
  // 开局后「不公开」和「要手动分享」点下去都是开播，按钮写动作；开局前的「不公开」是选好的结果，照写
  const text = t.phase === 'hidden' || t.phase === 'manual' ? tt.autoLivePending : t.label
  return (
    <button
      type="button"
      onClick={t.toggle}
      disabled={t.busy}
      title={t.hint}
      aria-label={text}
      aria-pressed={t.on}
      className={cx(PAGE_BAR_BUTTON, 'gap-[5.25px]')}
    >
      <img src={liveBroadcastIcon} alt="" aria-hidden width={16} height={16} draggable={false} />
      <span className="hidden translate-y-[0.5px] sm:inline">{text}</span>
    </button>
  )
}

function isOnAir(t: ChatBarLiveToggle): boolean {
  return t.on && (t.phase === 'live' || t.phase === 'reconnecting')
}

/** 详情页的联机 / 上场按钮：中性白底，开着时换成和直播同一种红色强调 */
function PageToggleButton({ t, icon }: { t: ChatBarToggle; icon: ReactNode }) {
  return (
    <button
      type="button"
      onClick={t.toggle}
      disabled={t.busy}
      title={t.hint}
      aria-label={t.label}
      aria-pressed={t.on}
      className={cx(PAGE_BAR_BUTTON, 'gap-1.5')}
    >
      <span aria-hidden className="grid place-items-center">{icon}</span>
      {/* 正在切换时无论宽窄都显示文字 —— 是个在变的状态，光一个符号说不清（同默认那一版） */}
      <span className={t.busy ? undefined : 'hidden sm:inline'}>{t.label}</span>
    </button>
  )
}

/**
 * 弹幕框里的按钮。亮着 = 开着 / 展开着。
 *
 * `expands` 给的是被展开那一块的 id：给了就按「展开」播报（aria-expanded + aria-controls），
 * 不给就按「开关」播报（aria-pressed）。两者对读屏用户是**不同的承诺** ——
 * 前者是「点一下这里会多出一段内容」，后者是「点一下会改变某个状态」。
 */
function ToggleButton({ icon, t, expands }: { icon: string; t: ChatBarToggle; expands?: string }) {
  return (
    <button
      type="button"
      onClick={t.toggle}
      disabled={t.busy}
      title={t.hint}
      aria-label={t.label}
      aria-pressed={expands ? undefined : t.on}
      aria-expanded={expands ? t.on : undefined}
      aria-controls={expands}
      className={cx(
        'inline-flex shrink-0 items-center gap-1 rounded-xl border px-2.5 py-1.5 text-xs font-semibold transition disabled:opacity-40',
        t.on
          ? 'border-live bg-live/15 text-live'
          : 'border-line text-muted hover:border-brand hover:text-brand-hover',
      )}
    >
      <span aria-hidden>{icon}</span>
      {/* 文字只在 sm 以上出现；正在切换时无论宽窄都显示 —— 是个在变的状态，光一个符号说不清 */}
      <span className={t.busy ? undefined : 'hidden sm:inline'}>{t.label}</span>
    </button>
  )
}

/* ---------------- 观众端右栏：弹幕历史 ---------------- */

/**
 * 弹幕历史列表。观众和联机玩家的右栏共用；普通主播在画面下方仍然只有输入框。
 *
 * 内容就是 `useLiveChat` 手里那个数组（最多 KEEP=100 条，跟着 session 清空），
 * 这里不自己存任何东西 —— 「关播后清除所有记录」是靠那一层做到的，别在这里加缓存。
 *
 * ⚠️ **贴底要看用户有没有自己往上翻**。无条件 scrollTop = scrollHeight 的话，
 * 人正在回头看前面几条时会被每一条新弹幕拽回底部，等于没法读。
 * 判据是「当前离底部还有多远」，留 STICK_SLACK 的余量：浏览器缩放和小数像素会让
 * scrollTop + clientHeight 差着零点几像素永远等不到 scrollHeight。
 */
const STICK_SLACK = 24

export function LiveChatHistory({ messages, className, bare = false }: {
  messages: LiveChatMessage[]
  className?: string
  /** 看直播的右栏：不画「弹幕记录」小标题（改成读屏标签），边框圆角跟面板走 */
  bare?: boolean
}) {
  const t = useT()
  const authorLabel = useAuthorLabel()
  const boxRef = useRef<HTMLDivElement>(null)
  /** 现在还贴着底吗。用 ref 不用 state：它每次滚动都变，进 state 会让整段列表重渲染 */
  const stick = useRef(true)

  const onScroll = useCallback(() => {
    const box = boxRef.current
    if (!box) return
    stick.current = box.scrollHeight - box.scrollTop - box.clientHeight <= STICK_SLACK
  }, [])

  useEffect(() => {
    const box = boxRef.current
    if (!box || !stick.current) return
    box.scrollTop = box.scrollHeight
  }, [messages])

  return (
    <div className={cx('flex min-h-0 flex-col', className)}>
      {!bare && <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-dim">{t.player.tools.watchHistory}</p>}
      <div
        ref={boxRef}
        onScroll={onScroll}
        /* role=log + aria-live：读屏会把新来的那条念出来，而不是要求用户自己去翻 */
        role="log"
        aria-live="polite"
        aria-label={bare ? t.player.tools.watchHistory : undefined}
        className={cx('min-h-0 flex-1 space-y-1.5 overflow-y-auto border border-line p-2.5 text-sm', bare ? 'rounded-lg bg-white' : 'rounded-xl bg-surface')}
      >
        {messages.length === 0 ? (
          <p className="text-xs text-dim">{t.player.tools.chatEmpty}</p>
        ) : (
          messages.map((m) => (
            <p key={m.id} className="break-words leading-snug">
              <span className={cx('mr-1.5 inline-flex items-center gap-1 text-xs', m.host ? 'font-bold text-live' : 'text-muted')}>
                {authorLabel(m)}
                <UserRoleDot
                  role={m.role}
                  title={m.role === 'admin' ? t.common.roleAdmin : m.role === 'volunteer' ? t.common.roleVolunteer : undefined}
                />
              </span>
              <span className="text-fg">{m.text}</span>
            </p>
          ))
        )}
      </div>
    </div>
  )
}
