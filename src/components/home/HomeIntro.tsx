import { genres } from '@/data/genres'
import { PixelButton } from '@/components/ui/PixelButton'
import { useT } from '@/services/i18n'
import { genreLabel } from '@/services/i18nData'
import type { Facets } from '@/services/pageData'
import { SkeletonBlock } from '@/components/ui/PageSkeleton'
import actionIcon from '@/assets/ui/genre-icons/action.svg'
import adventureIcon from '@/assets/ui/genre-icons/adventure.svg'
import fightingIcon from '@/assets/ui/genre-icons/fighting.svg'
import platformerIcon from '@/assets/ui/genre-icons/platformer.svg'
import puzzleIcon from '@/assets/ui/genre-icons/puzzle.svg'
import racingIcon from '@/assets/ui/genre-icons/racing.svg'
import rpgIcon from '@/assets/ui/genre-icons/rpg.svg'
import shooterIcon from '@/assets/ui/genre-icons/shooter.svg'
import strategyIcon from '@/assets/ui/genre-icons/strategy.svg'

// 构建期哈希 URL 可长期缓存；public/ui 原件继续兼容旧页面和外部引用。
const CUSTOM_GENRE_ICONS: Partial<Record<string, string>> = {
  action: actionIcon,
  adventure: adventureIcon,
  fighting: fightingIcon,
  platformer: platformerIcon,
  puzzle: puzzleIcon,
  racing: racingIcon,
  rpg: rpgIcon,
  shooter: shooterIcon,
  strategy: strategyIcon,
}

/**
 * 首页隐藏的 h1：屏幕上看不见，搜索引擎与读屏软件仍能读到。
 * 首页可见的大标题（HomeBanner）是 h2，没有这个 h1 首页就一个 h1 都没有，对 SEO 不利。
 * 想恢复显示：把 sr-only 换成 text-3xl font-extrabold tracking-tight sm:text-4xl
 */
export function HomeHeading() {
  const t = useT()
  return (
    <h1 className="sr-only">
      {t.home.introHeadline1}
      {t.home.introHeadline2}
    </h1>
  )
}

/**
 * 类型快捷入口（横幅下方那一排）。按钮沿用站内统一的 3D chip 样式。
 *
 * 数量由 HomePage 一次取好的 facets 提供；facets 还没到（首帧 loading）就先一个都不渲染，
 * 而不是先把 12 个类型全铺上去 —— 那样数据到了要抽掉几个，整排 chip 会跳一下。
 */
export function HomeIntro({ facets, loading = false }: { facets?: Facets; loading?: boolean }) {
  const t = useT()
  // chip 上的图标和名字仍旧来自 src/data/genres，facets 只用来筛掉空类型
  const nonEmpty = new Set<string>(facets?.genres.filter((g) => g.count > 0).map((g) => g.id))
  const shown = genres.filter((g) => nonEmpty.has(g.id))

  return (
    <section className="container-x">
      <nav
        className="flex flex-nowrap items-center gap-2 overflow-x-auto overscroll-x-contain px-1 py-2 touch-pan-x"
        aria-label={t.home.browseByGenre}
      >
        {loading
          ? Array.from({ length: 9 }, (_, i) => (
              <span
                key={i}
                className={i % 3 === 0
                  ? 'flex h-9 w-28 shrink-0 items-center gap-2 rounded-xl border border-line bg-surface-2 px-2.5'
                  : 'flex h-9 w-24 shrink-0 items-center gap-2 rounded-xl border border-line bg-surface-2 px-2.5'}
                aria-hidden
              >
                <SkeletonBlock className="h-4 w-4 shrink-0 rounded-full" />
                <SkeletonBlock className="h-2 flex-1 rounded-full" />
              </span>
            ))
          : shown.map((g) => (
              <PixelButton key={g.id} to={`/genres/${g.id}`} compact className="shrink-0">
                {CUSTOM_GENRE_ICONS[g.id] ? (
                  <img
                    src={CUSTOM_GENRE_ICONS[g.id]}
                    alt=""
                    className="h-5 w-5 object-contain [image-rendering:pixelated]"
                    aria-hidden
                  />
                ) : (
                  <span aria-hidden>{g.icon}</span>
                )}
                <span>{genreLabel(t, g.id)}</span>
              </PixelButton>
            ))}
      </nav>
    </section>
  )
}
