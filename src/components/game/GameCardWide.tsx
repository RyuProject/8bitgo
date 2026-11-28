import { useState } from 'react'
import { Link } from 'react-router-dom'
import type { Game } from '@/types'
import { platformMap } from '@/data/platforms'
import { cx, formatCount } from '@/lib/format'
import { GameCover } from './GameCover'
import { Badge } from '@/components/ui/Badge'
import { RatingText } from './StarRating'
import { useLang } from '@/services/lang'
import { useT } from '@/services/i18n'
import { gameTitle, platformLabel } from '@/services/i18nData'
import { useGameListed } from '@/services/noWasm'

interface Props {
  game: Game
  className?: string
  /** 显示「新」角标 */
  isNew?: boolean
  /** 首屏 LCP 候选；首页只给第一张封面。 */
  priority?: boolean
  /** 首页长列表的封面靠近视口时才挂载，避免原生 lazy 提前下载几屏后的资源。 */
  deferCover?: boolean
}

/**
 * 宽卡片（1:1 封面），用于「最新上线」「一起玩」等区块。
 *
 * 封面上不叠播放按钮：视频只在鼠标悬停卡片时加载播放，动起来的画面本身已经足够
 * 说明「这里有视频」，中间压一个圆钮只会挡住画面中心。
 */
export function GameCardWide({ game, className, isNew, priority, deferCover }: Props) {
  const [previewActive, setPreviewActive] = useState(false)
  const lang = useLang()
  const t = useT()
  const platform = platformMap[game.platform]
  // 中文界面下要显示中文译名。以前这里直接写 game.title，于是「最新上线」整块
  // 在中文站上全是英文原名，而旁边用 GameCard 的区块却是中文 —— 同一页两套名字
  const title = gameTitle(game, lang)
  // 浏览器没有 WebAssembly 时只画能跑的平台（services/noWasm.ts）
  const listed = useGameListed(game.platform, game.slug)
  if (!listed) return null

  return (
    <Link
      to={`/games/${game.slug}`}
      onMouseEnter={() => {
        if (game.video && (typeof matchMedia !== 'function' || matchMedia('(hover: hover) and (pointer: fine)').matches)) {
          setPreviewActive(true)
        }
      }}
      onMouseLeave={() => setPreviewActive(false)}
      className={cx('group card-hover block overflow-hidden rounded-card border border-line bg-surface hover:border-brand/60', className)}
    >
      <div className="relative">
        <GameCover
          game={game}
          ratio="square"
          showTitle={false}
          iconSize="md"
          videoMode="hover"
          videoPreviewActive={previewActive ? true : undefined}
          priority={priority}
          deferMedia={deferCover}
          // 首页横卡宽度固定为 256/288px，避免把 100vw 误当成图片展示宽度。
          sizes="(min-width: 640px) 288px, 256px"
        />
        {isNew && (
          <Badge tone="brand" className="absolute right-2 top-2">
            NEW
          </Badge>
        )}
      </div>
      <div className="p-3">
        <h3 className="truncate text-sm font-semibold" title={title}>
          {title}
        </h3>
        <p className="mt-1 flex items-center justify-between text-[11px] text-muted">
          <span>
            {platformLabel(t, game.platform, platform.name)}{game.year > 0 ? ` · ${game.year}` : ''}
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            <RatingText rating={game.rating} count={game.ratingCount} />
            {game.plays > 0 && <span>▶ {formatCount(game.plays)}</span>}
          </span>
        </p>
      </div>
    </Link>
  )
}
