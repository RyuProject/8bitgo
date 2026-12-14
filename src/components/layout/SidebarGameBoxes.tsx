import { Link } from 'react-router-dom'
import { cx } from '@/lib/format'
import { useCurrentUser } from '@/services/authSession'
import { useShell } from './ShellContext'
import { useT } from '@/services/i18n'
import { useLang } from '@/services/lang'
import { useGamesBySlugs } from '@/services/gameCache'
import { useGuestRecents } from '@/services/recents'
import { platformMap } from '@/data/platforms'
import { gameTitle, platformLabel } from '@/services/i18nData'
import { GameCover } from '@/components/game/GameCover'
import { gameListed, useNoWasmMode } from '@/services/noWasm'
import { SIDEBAR_SECTION_TITLE } from './sidebarStyles'

const EMPTY_SLUGS: string[] = []

/**
 * 「稍后玩」：玩家自己标记的游戏，最多显示 3 款，点标题右边的箭头看全部。
 *
 * 数据就是原来的「收藏」（favorites 表），只是全站文案改叫「稍后玩」——
 * 玩家收藏一款老游戏，本来想的也就是「等会儿来玩」。
 *
 * 没登录、或者一款都没加时整块不渲染，不占位置。
 */
export function LaterBox() {
  const t = useT()
  const lang = useLang()
  const user = useCurrentUser()
  const { setMobileOpen } = useShell()
  // 只要前 3 个 slug，多取无益 —— gameCache 会按需向后端批量拉并缓存
  const favoriteSlugs = user?.favorites?.slice(0, 3) ?? EMPTY_SLUGS
  const games = useGamesBySlugs(favoriteSlugs)
  if (!games.length) return null

  // 新稿没画这一块（稿子是未登录态）；版式跟着「探索」分组走：上隔 12、小标题、条目 36 高。
  return (
    <div className="pt-3">
      <Link
        to="/me"
        onClick={() => setMobileOpen(false)}
        className={cx(SIDEBAR_SECTION_TITLE, 'transition hover:text-nav-fg')}
      >
        {t.sidebar.laterTitle}
        <span aria-hidden>›</span>
      </Link>
      <ul className="flex flex-col gap-0.5 pt-1.5">
        {games.map((g) => (
          <li key={g.slug}>
            <Link
              to={`/games/${g.slug}`}
              state={{ platformId: g.platform, adult: g.adult, runtime: g.runtime }}
              onClick={() => setMobileOpen(false)}
              className="flex h-9 items-center gap-3 rounded-lg px-2 text-sm tracking-[-0.15px] text-nav-fg transition hover:bg-black/5"
            >
              <span className="h-6 w-6 shrink-0 overflow-hidden rounded" aria-hidden>
                {/* 24px 的侧栏封面不需要视频预览；首屏不再为不可见细节加载媒体。 */}
                <GameCover game={g} ratio="square" showTitle={false} iconSize="sm" still />
              </span>
              <span className="min-w-0 flex-1 truncate">{gameTitle(g, lang)}</span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  )
}

/** 最近游玩使用登录同步或本机记录，最多四款；模块只在侧栏可见时挂载。 */
export function PlayedBox() {
  const t = useT()
  const lang = useLang()
  const user = useCurrentUser()
  const guest = useGuestRecents()
  const { setMobileOpen } = useShell()
  const noWasm = useNoWasmMode()
  const recentSlugs = (user ? user.recent : guest).slice(0, 4)
  const games = useGamesBySlugs(recentSlugs).filter((g) => gameListed(noWasm, g.platform, g.slug))
  if (!games.length) return null

  const title = <>{t.sidebar.playedTitle}</>

  // 2026-12 Figma 新稿：上下各 12、小标题到第一张卡 6；卡片 54 高，56×42 封面隔 12 放两行字（行间 2）。
  return (
    <div className="py-3">
      {/* 访客点 /me 只会被弹登录框，所以只有登录用户的标题才是链接 */}
      {user ? (
        <Link to="/me" onClick={() => setMobileOpen(false)} className={cx(SIDEBAR_SECTION_TITLE, 'transition hover:text-nav-fg')}>
          {title}
          <span aria-hidden>›</span>
        </Link>
      ) : (
        <p className={SIDEBAR_SECTION_TITLE}>{title}</p>
      )}
      <ul className="flex flex-col gap-0.5 pt-1.5">
        {games.map((g) => (
          <li key={g.slug}>
            <Link
              to={`/games/${g.slug}`}
              state={{ platformId: g.platform, adult: g.adult, runtime: g.runtime }}
              onClick={() => setMobileOpen(false)}
              title={gameTitle(g, lang)}
              className="flex h-[54px] items-center gap-3 rounded-lg px-2 py-1.5 transition hover:bg-black/5"
            >
              <span className="w-14 shrink-0 overflow-hidden rounded-md">
                {/* 56×42 缩略图用静态封面，避免重复解码当前游戏的视频。 */}
                <GameCover game={g} ratio="landscape" showTitle={false} showBadge={false} iconSize="sm" sizes="56px" quality={60} still />
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="block truncate text-sm font-semibold leading-4 text-nav-strong">{gameTitle(g, lang)}</span>
                <span className="block h-[17px] truncate text-xs leading-[16.5px] tracking-[0.0645px] text-nav-label">
                  {platformLabel(t, g.platform, platformMap[g.platform]?.name ?? g.platform)}
                </span>
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  )
}
