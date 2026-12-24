import { RoomCard, liveRoomView } from '@/components/game/RoomCard'
import { HScroll } from '@/components/ui/HScroll'
import { SectionHeader } from '@/components/ui/SectionHeader'
import { liveEnabled } from '@/services/roomFlags'
import { useLiveRooms } from '@/services/live'
import { fmt, useT } from '@/services/i18n'

/** 首页直播只消费共享房间快照；成人房过滤、断线恢复和 SSE 都由 live 服务统一处理。 */
export function LiveNowSection() {
  const t = useT()
  const enabled = liveEnabled()
  const rooms = useLiveRooms(enabled).filter((room) => room.roomId && room.gameSlug)

  // 房间少于四个时不占首页位置，避免直播栏目显得空荡。
  if (!enabled || rooms.length < 4) return null

  return (
    <section className="container-x">
      <SectionHeader
        title={t.sections.liveTitle}
        subtitle={fmt(t.sections.liveSubtitle, { n: String(rooms.length) })}
        icon="📡"
        moreTo="/rooms?live=1"
        moreLabel={t.sections.liveMore}
      />
      <HScroll className="home-live-track" itemClassName="basis-[84%] sm:basis-[calc((100%-1rem)/2)] lg:basis-[calc((100%-3rem)/4)]">
        {rooms.map((room) => (
          <RoomCard key={room.roomId} room={liveRoomView(room)} watchOnly />
        ))}
      </HScroll>
    </section>
  )
}
