import { Link } from 'react-router-dom'
import type { Game } from '@/types'
import { GameCover } from '@/components/game/GameCover'
import { platformMap } from '@/data/platforms'
import { genreMap } from '@/data/genres'
import { formatCount } from '@/lib/format'
import { useGameListed } from '@/services/noWasm'
import { useLang } from '@/services/lang'
import { useT } from '@/services/i18n'
import { gameTitle, genreLabel } from '@/services/i18nData'

/** 个人中心的卡片按设计保留封面、平台和类型，封面仍走站内的图片加载逻辑。 */
export function ProfileGameCard({ game }: { game: Game }) {
  const lang = useLang()
  const t = useT()
  const listed = useGameListed(game.platform, game.slug)
  const platform = platformMap[game.platform]
  const genre = genreMap[game.genres[0]]
  const title = gameTitle(game, lang)
  if (!listed) return null

  return (
    <Link
      className="profile-game-card"
      to={'/games/' + game.slug}
      state={{ platformId: game.platform, adult: game.adult, runtime: game.runtime }}
    >
      <div className="profile-game-cover">
        <GameCover game={game} ratio="square" showTitle={false} showBadge={false} still quality={45} sizes="(max-width: 560px) 45vw, 226px" />
        <span className="profile-game-platform">{platform.shortName}</span>
      </div>
      <div className="profile-game-info">
        <h3 title={title}>{title}</h3>
        <div className="profile-game-meta">
          <span>{platform.shortName} · {genreLabel(t, game.genres[0], genre?.name)}</span>
          {game.plays > 0 && <span className="profile-game-plays">🔥 {formatCount(game.plays)}</span>}
        </div>
      </div>
    </Link>
  )
}
