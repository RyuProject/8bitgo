import { genres } from '@/data/genres'
import { Link } from 'react-router-dom'
import { useT } from '@/services/i18n'
import { genreLabel } from '@/services/i18nData'
import { useLang } from '@/services/lang'
import type { Facets } from '@/services/pageData'
import { SkeletonBlock } from '@/components/ui/PageSkeleton'
import actionIcon from '@/assets/ui/genre-icons/figma/action.svg'
import adventureIcon from '@/assets/ui/genre-icons/figma/adventure.svg'
import boardIcon from '@/assets/ui/genre-icons/figma/board.svg'
import casualIcon from '@/assets/ui/genre-icons/figma/casual.svg'
import fightingIcon from '@/assets/ui/genre-icons/figma/fighting.svg'
import musicIcon from '@/assets/ui/genre-icons/figma/music.svg'
import platformerIcon from '@/assets/ui/genre-icons/figma/platformer.svg'
import puzzleIcon from '@/assets/ui/genre-icons/figma/puzzle.svg'
import racingIcon from '@/assets/ui/genre-icons/figma/racing.svg'
import rpgIcon from '@/assets/ui/genre-icons/figma/rpg.svg'
import shooterIcon from '@/assets/ui/genre-icons/figma/shooter.svg'
import simulationIcon from '@/assets/ui/genre-icons/figma/simulation.svg'
import sportsIcon from '@/assets/ui/genre-icons/figma/sports.svg'
import strategyIcon from '@/assets/ui/genre-icons/figma/strategy.svg'
import wordIcon from '@/assets/ui/genre-icons/figma/word.svg'

/** 顺序、图标占位尺寸和 Figma 的 15 个入口保持一致；SVG 自身的宽高保留原始像素。 */
const HOME_GENRE_CHIPS = [
  { id: 'action', label: '动作', icon: actionIcon, width: 14, height: 14 },
  { id: 'adventure', label: '冒险', icon: adventureIcon, width: 14, height: 12 },
  { id: 'board', label: '棋牌', icon: boardIcon, width: 10, height: 14 },
  { id: 'casual', label: '休闲', icon: casualIcon, width: 12, height: 14 },
  { id: 'fighting', label: '对战', icon: fightingIcon, width: 12, height: 12 },
  { id: 'music', label: '音乐', icon: musicIcon, width: 14, height: 14 },
  { id: 'platformer', label: '平台跳跃', icon: platformerIcon, width: 9, height: 14 },
  { id: 'puzzle', label: '益智', icon: puzzleIcon, width: 14, height: 14 },
  { id: 'racing', label: '竞速', icon: racingIcon, width: 17, height: 14 },
  { id: 'rpg', label: '角色扮演', icon: rpgIcon, width: 14, height: 14 },
  { id: 'shooter', label: '射击', icon: shooterIcon, width: 14, height: 14 },
  { id: 'simulation', label: '模拟', icon: simulationIcon, width: 17, height: 14 },
  { id: 'sports', label: '体育', icon: sportsIcon, width: 14, height: 14 },
  { id: 'strategy', label: '策略', icon: strategyIcon, width: 16, height: 15 },
  { id: 'word', label: '文字冒险', icon: wordIcon, width: 14, height: 13 },
] as const
const GENRE_BY_ID = new Map(genres.map((genre) => [genre.id, genre]))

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
 * 类型快捷入口（横幅下方那一排）；独立样式和 SVG 尺寸对齐 Figma，不套用全站的像素按钮。
 *
 * 列表顺序和入口来自 Figma；facets 只负责隐藏没有游戏的类型，设计稿里的「棋牌」入口始终保留。
 */
export function HomeIntro({ facets, loading = false }: { facets?: Facets; loading?: boolean }) {
  const t = useT()
  const lang = useLang()
  const nonEmpty = new Set<string>(facets?.genres.filter((g) => g.count > 0).map((g) => g.id))
  // Figma 包含棋牌入口，即使当前没有该类型的游戏也保留入口；其它类型避免链接到空分类。
  const shown = HOME_GENRE_CHIPS.filter((chip) => nonEmpty.has(chip.id) || chip.id === 'board')

  return (
    <section className="container-x">
      <nav
        className="scrollbar-none flex flex-nowrap items-center gap-2 overflow-x-auto overscroll-x-contain py-[3px] touch-pan-x"
        aria-label={t.home.browseByGenre}
      >
        {loading
          ? Array.from({ length: HOME_GENRE_CHIPS.length }, (_, i) => (
              <span
                key={i}
                className={i % 3 === 0
                  ? 'flex h-9 w-28 shrink-0 items-center gap-2 rounded-lg border border-line bg-surface-2 px-3'
                  : 'flex h-9 w-24 shrink-0 items-center gap-2 rounded-lg border border-line bg-surface-2 px-3'}
                aria-hidden
              >
                <SkeletonBlock className="h-4 w-4 shrink-0 rounded-full" />
                <SkeletonBlock className="h-2 flex-1 rounded-full" />
              </span>
            ))
          : shown.map((chip) => {
              const genre = GENRE_BY_ID.get(chip.id)
              if (!genre) return null
              return (
                <Link
                  key={chip.id}
                  to={`/genres/${chip.id}`}
                  className="inline-flex h-9 shrink-0 items-center justify-center gap-[6px] whitespace-nowrap rounded-[8px] border border-solid border-[#dfdfdf] bg-white px-3 font-sans text-[14px] font-normal leading-normal tracking-[-0.1504px] text-[#171717] shadow-[0px_1px_3px_0px_#0000000d] transition-[background-color,box-shadow] duration-200 ease-out hover:bg-[#f5f5f5] hover:shadow-[inset_0px_-3px_3px_0px_#ffffff40] motion-reduce:transition-none"
                >
                  <span className="relative inline-block shrink-0" style={{ width: chip.width, height: chip.height }}>
                    <img
                      src={chip.icon}
                      alt=""
                      className="absolute left-1/2 top-1/2 block max-w-none"
                      style={{ transform: 'translate(-50%, -50%)' }}
                      aria-hidden
                    />
                  </span>
                  <span>{lang === 'zh-Hans' ? chip.label : genreLabel(t, chip.id, genre.name)}</span>
                </Link>
              )
          })}
      </nav>
    </section>
  )
}
