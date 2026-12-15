import { Link } from 'react-router-dom'
import { GameRankCard } from '@/components/game/GameRankCard'
import { ScoreBoardGrid } from '@/components/game/ScoreBoardGrid'
import { GameCardSkeleton } from '@/components/ui/PageSkeleton'
import { useT } from '@/services/i18n'
import { useLang } from '@/services/lang'
import { gameTitle } from '@/services/i18nData'
import { usePageData, type LeaderboardsData } from '@/services/pageData'
import { useSeo, breadcrumbSchema, itemListSchema } from '@/services/seo'
import { formatCount } from '@/lib/format'

const RANKING_SIZE = 20

/**
 * 榜单选择器：把参考页顶部两张大入口卡转成站内的「人气 / 好评」锚点。
 * 两栏都由服务端真实排序结果组成，详情数字和各自的排序依据保持一致。
 */
export function LeaderboardsPage() {
  const t = useT()
  const lang = useLang()
  const state = usePageData<LeaderboardsData>('/leaderboards', undefined, 'leaderboards')
  const popular = state.data?.popular ?? []
  const rating = state.data?.rating ?? []
  const scoreBoards = state.data?.scoreBoards ?? []

  useSeo({
    title: t.nav.ranking,
    description: `${t.sections.popularSubtitle} · ${t.games.sortRating}`,
    canonicalPath: '/leaderboards',
    noindex: state.status === 'error',
    jsonLd: [
      breadcrumbSchema([
        { name: t.common.home, path: '/' },
        { name: t.nav.ranking, path: '/leaderboards' },
      ]),
      itemListSchema(t.sections.popularTitle, popular.map((game) => ({ name: gameTitle(game, lang), path: `/games/${game.slug}` }))),
      itemListSchema(t.sections.topRatedTitle, rating.map((game) => ({ name: gameTitle(game, lang), path: `/games/${game.slug}` }))),
      itemListSchema(t.sections.scoreBoardsTitle, scoreBoards.map(({ game }) => ({ name: gameTitle(game, lang), path: `/games/${game.slug}` }))),
    ],
  })

  const sections = [
    {
      id: 'popular',
      title: t.sections.popularTitle,
      description: t.sections.popularSubtitle,
      icon: '🔥',
      games: popular,
      metric: (game: (typeof popular)[number]) => game.plays > 0 ? <>🔥 {formatCount(game.plays)}</> : undefined,
    },
    {
      id: 'rating',
      title: t.sections.topRatedTitle,
      description: t.sections.topRatedSubtitle,
      icon: '👍',
      games: rating,
      metric: (game: (typeof rating)[number]) => game.rating > 0 && game.ratingCount > 0
        ? <>👍 {Math.round(game.rating)}%</>
        : undefined,
    },
  ] as const
  const scoreNavItem = {
    id: 'scores',
    title: t.sections.scoreBoardsTitle,
    description: t.sections.scoreBoardsSubtitle,
    icon: '🏅',
  }
  const navItems = [...sections.map(({ id, title, description, icon }) => ({ id, title, description, icon })), scoreNavItem]

  return (
    <main className="container-x space-y-8 pb-12 pt-6 sm:space-y-10 sm:pt-8">
      <header className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <nav className="text-xs text-muted" aria-label={t.common.breadcrumb}>
            <Link to="/" className="hover:text-fg">{t.common.home}</Link>
            <span className="mx-1.5">/</span>
            <span className="text-fg">{t.nav.ranking}</span>
          </nav>
          <h1 className="mt-2 text-2xl font-extrabold tracking-tight sm:text-3xl">{t.nav.ranking}</h1>
        </div>
      </header>

      <nav aria-label={t.nav.ranking} className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 sm:gap-4">
        {navItems.map((section) => (
          <a
            key={section.id}
            href={`#${section.id}`}
            className="group flex min-h-[104px] items-center gap-4 rounded-2xl border border-line bg-surface p-4 shadow-sm transition hover:border-brand/50 hover:shadow-md sm:p-5"
          >
            <span className="grid size-12 shrink-0 place-items-center rounded-xl bg-brand/10 text-2xl" aria-hidden>{section.icon}</span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-base font-bold text-fg sm:text-lg">{section.title}</span>
              <span className="mt-1 block truncate text-sm text-muted">{section.description}</span>
            </span>
            <svg viewBox="0 0 24 24" aria-hidden className="size-5 shrink-0 text-muted transition group-hover:translate-x-1 group-hover:text-fg" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="m9 18 6-6-6-6" />
            </svg>
          </a>
        ))}
      </nav>

      {state.status === 'error' && (
        <div className="rounded-xl border border-line bg-surface px-4 py-3 text-sm text-muted" role="alert">
          <p>{state.error}</p>
          {state.retry && <button type="button" className="mt-2 font-semibold text-brand-hover" onClick={state.retry}>{t.common.retry}</button>}
        </div>
      )}

      {sections.map((section) => (
        <section key={section.id} id={section.id} className="scroll-mt-20">
          <div className="mb-4 flex items-end justify-between gap-4 border-b border-line pb-3">
            <div className="min-w-0">
              <h2 className="flex items-center gap-2 text-lg font-bold tracking-tight sm:text-xl">
                <span aria-hidden>{section.icon}</span>{section.title}
              </h2>
              <p className="mt-1 text-sm text-muted">{section.description}</p>
            </div>
            <span className="shrink-0 text-xs tabular-nums text-muted">{section.games.length || (state.status === 'loading' ? RANKING_SIZE : 0)}</span>
          </div>
          {state.status === 'loading' && !state.data ? (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 sm:gap-4" aria-busy="true">
              {Array.from({ length: 5 }, (_, index) => <GameCardSkeleton key={index} />)}
            </div>
          ) : section.games.length ? (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 sm:gap-4">
              {section.games.slice(0, RANKING_SIZE).map((game, index) => (
                <GameRankCard key={game.slug} game={game} rank={index + 1} metric={section.metric(game)} deferCover />
              ))}
            </div>
          ) : (
            <p className="rounded-xl border border-dashed border-line px-4 py-8 text-center text-sm text-muted">{t.common.listEnd}</p>
          )}
        </section>
      ))}

      <section id="scores" className="scroll-mt-20">
        <div className="mb-4 flex items-end justify-between gap-4 border-b border-line pb-3">
          <div className="min-w-0">
            <h2 className="flex items-center gap-2 text-lg font-bold tracking-tight sm:text-xl">
              <span aria-hidden>{scoreNavItem.icon}</span>{scoreNavItem.title}
            </h2>
            <p className="mt-1 text-sm text-muted">{scoreNavItem.description}</p>
          </div>
          <span className="shrink-0 text-xs tabular-nums text-muted">
            {scoreBoards.length || (state.status === 'loading' ? 4 : 0)}
          </span>
        </div>
        {state.status === 'loading' && !state.data ? (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4" aria-busy="true">
            {Array.from({ length: 4 }, (_, index) => <GameCardSkeleton key={index} />)}
          </div>
        ) : scoreBoards.length ? (
          <ScoreBoardGrid boards={scoreBoards} />
        ) : (
          <p className="rounded-xl border border-dashed border-line px-4 py-8 text-center text-sm text-muted">{t.common.listEnd}</p>
        )}
      </section>
    </main>
  )
}
