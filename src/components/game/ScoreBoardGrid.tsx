import { Link } from 'react-router-dom'
import { GameCover } from '@/components/game/GameCover'
import { gameTitle } from '@/services/i18nData'
import { useLang } from '@/services/lang'
import { useT } from '@/services/i18n'
import type { HomeScoreBoard } from '@/services/pageData'

const MEDALS = ['🥇', '🥈', '🥉']

/** 分数榜卡片按 ROM 指纹分榜；有记录时展示前三名，空榜显示三个待挑战席位。 */
export function ScoreBoardGrid({ boards }: { boards: HomeScoreBoard[] }) {
  const lang = useLang()
  const t = useT()

  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
      {boards.map(({ game, entries }) => {
        const title = gameTitle(game, lang)
        return (
          <article key={game.slug} className="overflow-hidden rounded-card border border-line bg-surface">
            <Link
              to={`/games/${game.slug}`}
              state={{ platformId: game.platform, adult: game.adult, runtime: game.runtime }}
              className="group relative block overflow-hidden"
              aria-label={`${title} · ${t.sections.scoreBoardsTitle}`}
            >
              <GameCover game={game} ratio="wide" showTitle={false} still deferMedia sizes="(min-width: 1280px) 25vw, (min-width: 640px) 50vw, 100vw" />
              <div className="absolute inset-0 bg-gradient-to-t from-black/85 via-black/10 to-transparent" aria-hidden />
              <h3 className="absolute inset-x-0 bottom-0 truncate px-4 pb-3 pt-8 text-base font-bold text-white drop-shadow sm:text-lg">
                {title}
              </h3>
            </Link>

            <ol className="space-y-1.5 p-2.5" aria-label={`${title} · ${t.sections.scoreBoardsTitle}`}>
              {MEDALS.map((medal, index) => {
                const entry = entries.find((item) => item.place === index + 1)
                return entry ? (
                  <li
                    key={entry.place}
                    className={`flex min-h-14 min-w-0 items-center gap-2.5 rounded-lg px-2.5 ${index === 0 ? 'bg-amber-50 dark:bg-amber-950/30' : ''}`}
                    aria-label={`${entry.place}. ${entry.nickname}: ${entry.score}`}
                  >
                    <span className="shrink-0 text-base" aria-hidden>{medal}</span>
                    <span className="grid size-9 shrink-0 place-items-center rounded-full border border-line bg-surface-2 text-base" aria-hidden>
                      {entry.avatar || entry.nickname.slice(0, 1) || '🕹️'}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-sm font-medium text-fg" title={entry.nickname}>
                      {entry.nickname}
                    </span>
                    <span className={`shrink-0 font-mono text-sm font-bold tabular-nums ${index === 0 ? 'text-amber-600 dark:text-amber-400' : 'text-fg'}`}>
                      {entry.score}
                    </span>
                  </li>
                ) : (
                  <li key={index} className="flex min-h-14 items-center gap-2.5 rounded-lg border border-dashed border-line px-2.5 text-sm text-muted">
                    <span className="shrink-0 opacity-35" aria-hidden>{medal}</span>
                    <span>{t.sections.scoreBoardsEmpty}</span>
                  </li>
                )
              })}
            </ol>
          </article>
        )
      })}
    </div>
  )
}
