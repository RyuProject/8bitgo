import { Link } from 'react-router-dom'
import { gameTitle } from '@/services/i18nData'
import { useLang } from '@/services/lang'
import type { GameTitleAward } from '@/services/gameTitles'

const TITLE_MEDALS = { 1: '🏆', 2: '🥈', 3: '🥉' } as const

/** 称号随榜单变动，名称使用站点当前语言的游戏名。 */
export function GameTitleBadges({ titles, linked = false }: { titles: GameTitleAward[]; linked?: boolean }) {
  const lang = useLang()
  if (!titles.length) return null
  return (
    <span className="flex flex-wrap gap-1.5">
      {titles.map((award) => {
        const label = `${gameTitle(award, lang)} ${TITLE_MEDALS[award.place]}`
        const style = 'inline-flex max-w-full items-center rounded-full border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 text-xs font-semibold text-amber-700 dark:text-amber-300'
        return linked ? (
          <Link key={award.gameSlug} to={`/games/${encodeURIComponent(award.gameSlug)}`} className={style}>{label}</Link>
        ) : <span key={award.gameSlug} className={style}>{label}</span>
      })}
    </span>
  )
}
