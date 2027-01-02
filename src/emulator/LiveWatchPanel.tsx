import { Fragment, useEffect, useState } from 'react'
import { cx } from '@/lib/format'
import { useT, fmt } from '@/services/i18n'
import { useLang } from '@/services/lang'
import { countryName, type Presence } from '@/services/presence'
import { flagOrSvg } from '@/components/Flag'
import seatDesktop from '@/assets/game-detail/seat-desktop.svg'
import seatMobile from '@/assets/game-detail/seat-mobile.svg'
import seatNetGood from '@/assets/game-detail/seat-net-good.svg'
import netFair from '@/assets/game-detail/live-signal-fair.svg'
import netPoor from '@/assets/game-detail/live-signal-poor.svg'
import seatLink from '@/assets/game-detail/seat-link.svg'
import type { LiveChatMessage, LiveViewerEntry } from '@/services/live'
import { watchNetplayRoom, type NetplayRoom } from '@/services/netplay'
import { LiveChatBar, LiveChatHistory } from './LiveChat'
import type { ChatBarToggle } from './LiveChat'
import type { ChatSendResult } from './chatSend'
import { UserRoleDot } from '@/components/UserRole'

/**
 * 观众看直播时右栏那块面板（2026-09-11，站长指定的观看 UI）。
 *
 * 自上而下：**1P–4P 座位 → 观众 → 弹幕（输入 + 记录）**，2027-01-03 按 Figma 新稿重排。
 *
 * ── 为什么它不在 EmulatorPlayer 的画面下方 ────────────────
 * 观众端整页走的是 2:1 两栏（见 GameDetailPage 的 watchLayout）：播放器在左、
 * 这块面板在右、和播放器顶边齐。站长的原话是「观众端清除最右侧的内容
 * （平台卡 / 评分 / 评论），然后右侧放现在观看的联机+观众，下面放弹幕，
 * 然后弹幕历史记录」。
 *
 * ⚠️ 这个组件由 **EmulatorPlayer 通过 portal** 渲染进右栏，而不是由 GameDetailPage 自己画。
 * 原因是它要的四样东西（名单、人数、消息、发送句柄）全在 EmulatorPlayer 的 state 里，
 * 而把那些 state 提上去意味着重构整个播放器。portal 只搬 DOM 位置、不动组件树，
 * 播放器一个像素都不会被卸载重建 —— 这一点在直播场景下是硬要求（重建 = 断流）。
 *
 * ⚠️ 主播端**不画这块**。主播要的是画面，不是聊天室；他的输入框仍在画面下方。
 */

/** 站内最多四个手柄位（shared/netplay-players.js 的硬上限），座位固定画四格 */
const SEATS = 4
/** 直播数据里没有头像，用账号的默认头像（schema 里 users.avatar 的默认值）占位 */
const DEFAULT_AVATAR = '🕹️'

interface Seat {
  name?: string
  /** 悬停时的全名 / 说明 */
  title?: string
  presence?: Presence
  /** 空着但能坐（联机房还有位子） */
  free?: boolean
  /** 「我要上场当 2P」 */
  action?: ChatBarToggle
}

/** 座位下面那一行：设备、网络、国旗。不知道的就不画 */
function SeatPresence({ presence }: { presence?: Presence }) {
  const tr = useT().rooms
  const lang = useLang()
  if (!presence) return null
  const { device, net, country, rtt } = presence
  const flag = flagOrSvg(country)
  if (device === 'unknown' && net === 'unknown' && !flag) return null
  const deviceLabel = device === 'mobile' ? tr.deviceMobile : tr.deviceDesktop
  const netLabel = net === 'good' ? tr.netGood : net === 'fair' ? tr.netFair : tr.netPoor
  const netTitle = rtt === null ? netLabel : `${netLabel} · ${fmt(tr.netRtt, { ms: String(rtt) })}`
  return (
    <span className="flex h-3 items-center gap-1">
      {device !== 'unknown' && (
        <img src={device === 'mobile' ? seatMobile : seatDesktop} alt={deviceLabel} title={deviceLabel} draggable={false} className="block h-3 w-auto shrink-0" />
      )}
      {net !== 'unknown' && (
        <img src={net === 'good' ? seatNetGood : net === 'fair' ? netFair : netPoor} alt={netTitle} title={netTitle} draggable={false} className="block h-3 w-auto shrink-0" />
      )}
      {flag && (
        <span role="img" aria-label={countryName(country, lang)} title={countryName(country, lang)} className="text-[11px] leading-none text-muted">
          {flag}
        </span>
      )}
    </span>
  )
}

function SeatCell({ index, seat }: { index: number; seat: Seat }) {
  const t = useT()
  const { action } = seat
  const taken = Boolean(seat.name)
  const tile = (
    <span className="flex size-[30px] items-center justify-center rounded-lg border-[0.5px] border-[#e9e9e9] bg-[#f8f8f8]">
      <span
        aria-hidden
        className="flex size-[27px] items-center justify-center rounded-[7px] border-[0.5px] border-[#dfdfdf] bg-[#f2f4f8] text-base leading-none shadow-[0_2px_10px_0_#0000001a]"
      >
        {taken ? DEFAULT_AVATAR : action ? '+' : null}
      </span>
    </span>
  )
  const label = seat.name ?? (action ? action.label : seat.free ? t.rooms.slotFree : t.rooms.slotClosed)
  const text = (
    <span
      className={cx(
        'block max-w-full truncate text-xs leading-[17px]',
        taken ? 'text-[#25282d]' : action ? 'font-semibold text-brand-hover' : seat.free ? 'text-[#858891]' : 'text-[#bcc1cb]',
      )}
    >
      {label}
    </span>
  )
  return (
    <li className="flex min-w-0 max-w-[76px] flex-col items-center gap-2">
      <span className="text-xs font-medium leading-[17px] text-[#858891]">{index + 1}P</span>
      {action ? (
        <button
          type="button"
          onClick={action.toggle}
          disabled={action.busy}
          title={action.hint}
          aria-pressed={action.on}
          className="flex max-w-full flex-col items-center gap-1 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:opacity-60"
        >
          {tile}
          {text}
        </button>
      ) : (
        <span className="flex max-w-full flex-col items-center gap-1" title={seat.title ?? label}>
          {tile}
          <span className="flex max-w-full flex-col items-center gap-0.5">
            {text}
            {taken && <SeatPresence presence={seat.presence} />}
          </span>
        </span>
      )}
    </li>
  )
}

/**
 * 一行观众。名字拿不到时（服务端还在异步解析，见 live.js 的 resolveViewerName）
 * 退回「观众」这个占位 —— **不要画成空白行**，那看着像掉了数据。
 */
function Viewer({ label, role }: { label: string; role?: import('@/types').UserRole }) {
  const t = useT()
  return (
    <li className="flex h-5 items-center gap-1.5">
      <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-[#dce5da]" />
      <span className="truncate text-sm leading-5 tracking-[-0.15px] text-[#536354]">{label}</span>
      <UserRoleDot
        role={role}
        title={role === 'admin' ? t.common.roleAdmin : role === 'volunteer' ? t.common.roleVolunteer : undefined}
      />
    </li>
  )
}

export function LiveWatchPanel({
  hostName,
  hostPresence,
  viewers,
  roster,
  netplayRoomId,
  messages,
  onSend,
  coop,
  className,
}: {
  hostName?: string | null
  /** 主播的设备 / 地区 / 网络，服务端从握手信息里看出来的 */
  hostPresence?: Presence
  viewers: number
  /** 观众名单。服务端派生的署名，可能还没解析完（空对象），见 services/live 的 LiveViewerEntry */
  roster: LiveViewerEntry[]
  /** 主播同时开着的联机房号。null = 这一局没有联机，2P–4P 显示「暂时关闭」 */
  netplayRoomId: string | null
  messages: LiveChatMessage[]
  /** null = 现在发不了（还没连上 / 已经散场）。LiveChatBar 据此禁用输入框 */
  onSend: ((text: string) => void | Promise<ChatSendResult>) | null
  /** 「我要上场当 2P」。没有 2P 位时上游传 null，2P 那一格就是普通座位 */
  coop?: ChatBarToggle | null
  className?: string
}) {
  const t = useT()
  const tt = t.player.tools
  const [match, setMatch] = useState<NetplayRoom | null>(null)

  /*
    联机名单。**只在主播真的开了联机房时才订阅** —— 绝大多数直播没有联机房，
    无条件订阅等于给每个观众页多开一条 SSE（每 IP 的并发流是有上限的，见 sseGuard）。
  */
  useEffect(() => {
    setMatch(null)
    if (!netplayRoomId) return
    return watchNetplayRoom(netplayRoomId, {
      onRoom: setMatch,
      onGone: () => setMatch(null),
    })
  }, [netplayRoomId])

  const players = (match?.members ?? []).filter((m) => m.role !== 'spectator').slice(0, SEATS)
  const seats: Seat[] = Array.from({ length: SEATS }, (_, i) => {
    const member = players[i]
    if (member) return { name: member.nickname, title: member.host ? `${member.nickname} · ${tt.watchHost}` : member.nickname, presence: member.presence ?? (member.host ? hostPresence : undefined) }
    // 联机名单还没到（或没开联机）时，1P 永远是主播
    if (i === 0) return { name: hostName || tt.watchHost, title: hostName ? `${hostName} · ${tt.watchHost}` : undefined, presence: hostPresence }
    if (i === 1 && coop) return { action: coop }
    return { free: Boolean(match) && i < (match?.max ?? 0) }
  })

  return (
    <div className={cx('flex flex-col gap-4', className)}>
      <div className="rounded-lg border border-[#dfe4ea] bg-white drop-shadow-[0_4px_5px_#0000000d]">
        {/* 一、谁在玩 */}
        <div className="flex flex-col gap-4 p-4">
          <p className="flex h-5 items-center gap-1.5 text-sm font-semibold leading-5 tracking-[-0.15px] text-[#263329]">
            <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-[#c9363e]" />
            {t.rooms.liveH1}
          </p>
          <ol className="flex min-h-[90px] items-start justify-between px-3 lg:px-0 xl:px-3">
            {seats.map((seat, i) => (
              <Fragment key={i}>
                {i > 0 && (
                  <li aria-hidden className="flex w-[9px] shrink-0 items-center self-stretch">
                    <img src={seatLink} alt="" width={10} height={1} draggable={false} className="-mx-[0.5px] block max-w-none" />
                  </li>
                )}
                <SeatCell index={i} seat={seat} />
              </Fragment>
            ))}
          </ol>
        </div>

        {/* 二、谁在看 */}
        <div className="border-t border-[#dfe4ea] p-4">
          <p className="text-[11px] font-semibold uppercase leading-[17px] tracking-[0.34px] text-[#687668]">
            {tt.watchViewers} · {viewers}
          </p>
          {roster.length > 0 && (
            <ul className="space-y-1 pt-1.5">
              {roster.map((v, i) => (
                /*
                  key 用 index：名单是**全量重发**的（每次 viewers 事件整份换掉），
                  而且服务端刻意不发 socket.id（发了等于把「谁是谁」的句柄散给房间里所有人，
                  见 live.js 的 viewerList）。没有稳定 id 可用，也不需要 —— 这是一段纯展示的短列表。
                */
                <Viewer key={i} label={v.name || (v.guest ? `${tt.chatGuest} ${v.guest}` : tt.watchAnon)} role={v.role} />
              ))}
            </ul>
          )}
        </div>
      </div>

      {/*
        三、弹幕：输入框和记录装在同一个框里。

        高度写死在**这一段自己身上**（空的时候 177px，最多 28rem），不靠 flex-1 从父级分：
        父级是详情页的右栏，它的高度由页面内容决定，弹幕多了会把整页撑爆。
      */}
      <div className="flex max-h-[28rem] min-h-[177px] flex-col gap-1.5 rounded-xl border border-[#e9e9e9] bg-[#f8f8f8] py-1 pl-[5px] pr-1 drop-shadow-[0_4px_5px_#0000000d]">
        <LiveChatBar variant="panel" onSend={onSend} className="shrink-0" />
        <LiveChatHistory messages={messages} bare className="flex-1" />
      </div>
    </div>
  )
}
