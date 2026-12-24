import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { SectionHeader } from '@/components/ui/SectionHeader'
import { HScroll } from '@/components/ui/HScroll'
import { Accordion } from '@/components/ui/Accordion'
import { Button } from '@/components/ui/Button'
import { GameCard } from '@/components/game/GameCard'
import { GameRankCard } from '@/components/game/GameRankCard'
import { ScoreBoardGrid } from '@/components/game/ScoreBoardGrid'
import { CollectionCard } from '@/components/game/CollectionCard'
import { GameCardWide } from '@/components/game/GameCardWide'
import { PlatformCard } from '@/components/game/PlatformCard'
import { GameCover } from '@/components/game/GameCover'
import { genreMap, genres } from '@/data/genres'
import { platformMap, platforms } from '@/data/platforms'
import { isPlatformEnabled } from '@/config/platforms'
import { gameListed, useNoWasmMode } from '@/services/noWasm'
import { gradientFor } from '@/lib/gradients'
import { cx, formatCount } from '@/lib/format'
import { useLang } from '@/services/lang'
import { useT, fmt } from '@/services/i18n'
import { genreLabel, gameTitle } from '@/services/i18nData'
import { mediaAssetUrl } from '@/services/gameMedia'
import { reportFriendLinkClick, type FriendLink } from '@/services/friendLinks'
import type { Facets, HomeScoreBoard } from '@/services/pageData'
import type { Translation } from '@/locales'
import type { Collection, Game, Genre, GenreId, Platform } from '@/types'

/*
 * 这些区块一律不自己取数，数据由 HomePage 一次拉好再传进来。
 * 各区块各调各的 getXxxGames() 是 v1 的做法 —— 那时整个游戏库本来就在内存里，
 * 多调几次不花钱；v2 每次都是一趟网络请求，首屏会被拆成七八个并发。
 */

/** 名称、图标、配色这些是常量，仍旧从 src/data 读；facets 只负责补上「有多少款」 */
type PlatformWithCount = Platform & { count: number }
type GenreWithCount = Genre & { count: number }

/** 数量为 0 的平台不进首页入口 —— 点进去是空列表，不如不给 */
function platformsWithCount(facets: Facets | undefined): PlatformWithCount[] {
  const counts = new Map<string, number>(facets?.platforms.map((p) => [p.id, p.count] as const) ?? [])
  return (
    platforms
      // facets 是直接按数据库分组出来的，不认识前台的平台白名单，这道闸得自己关
      .filter((p) => isPlatformEnabled(p.id))
      .map((p) => ({ ...p, count: counts.get(p.id) ?? 0 }))
      .filter((p) => p.count > 0)
      .sort((a, b) => b.count - a.count)
  )
}

/** 顺序沿用 src/data/genres 的排列而不是按数量排，免得上新一款游戏首页的类型就换个位置 */
function genresWithCount(facets: Facets | undefined): GenreWithCount[] {
  const counts = new Map<string, number>(facets?.genres.map((g) => [g.id, g.count] as const) ?? [])
  return genres.map((g) => ({ ...g, count: counts.get(g.id) ?? 0 })).filter((g) => g.count > 0)
}

/* ---------------- 站长精选 ---------------- */
// 超宽屏卡片比普通桌面略宽，首张封面也需要按实际宽度选图。
const HOME_CARD_SIZES = '(min-width: 2048px) 320px, 240px'

/**
 * 首页最上面那一栏，**只在后台钦点过的时候出现**（有游戏填了「首页排序」）。
 *
 * 一款都没钦点就整栏不画 —— 这时候后端给的 popular 就是按游玩次数排的那份，
 * 和下面「最多人玩」那一栏是同一批数据，两栏并排等于把同一个榜贴两遍。
 *
 * 不挂 #1 #2 排名角标：顺序是人排的，角标会让人以为这是真实的热度榜。
 * 界面陈述的事实必须成立，这和站里清掉的那批假数据是同一条底线。
 */
export function PickedSection({ games, curated }: { games: Game[]; curated: boolean }) {
  const t = useT()
  if (!curated || !games.length) return null
  return (
    <section className="container-x">
      <SectionHeader
        title={t.sections.pickedTitle}
        subtitle={t.sections.pickedSubtitle}
        icon="⭐"
        // 精选位是人排的，「查看全部」别再指向热度榜，直接进游戏库
        moreTo="/games"
      />
      <HScroll className="home-game-track">
        {games.map((g, i) => (
          // 首张是 LCP 候选；其余卡片靠近视口时再加载封面，视频只在可见后播放。
          <GameCard key={g.slug} game={g} priority={i === 0} eager={i === 0} deferCover={i !== 0} coverSizes={HOME_CARD_SIZES} videoMode="visible" />
        ))}
      </HScroll>
    </section>
  )
}


/* ---------------- 最多人玩（榜单网格） ---------------- */
/**
 * 按累计游玩次数排出来的真榜。**不受站长精选影响**，只要有游戏就在。
 *
 * 和 PickedSection 的分工，别看混了：那一栏是人挑的、后台没填就整栏没有；
 * 这一栏是机器排的，一直在。位置在首页「和朋友一起玩」和「合集」之间（2026-09-12 定的）。
 *
 * ⚠️ 数据来自后端的 hottest 字段。老版本后端没有这个字段，这里会拿到空数组，
 * 于是整栏静默消失（2026-09-12 线上就是这样：前端构建过了，Node 没重启）。
 * 排查「这一栏不见了」先看 /api/page?path=/ 的 JSON 里有没有 hottest 这个键。
 */
export function MostPlayedSection({ games }: { games: Game[] }) {
  const t = useT()
  if (!games.length) return null
  return (
    <section className="container-x home-deferred-section home-deferred-section--popular">
      <SectionHeader
        title={t.sections.popularTitle}
        subtitle={t.sections.popularSubtitle}
        icon="🔥"
        /*
          以前指的是 /games?sort=popular —— 而 popular 本来就是默认排序，
          GamesPage 对「无筛选 + 默认排序」是 self-canonical，也就是说那个地址和
          干净的 /games **是同一个页面**，只不过它落在 robots 的 Disallow 里。
          所以这里不是加 nofollow，是直接指对：一条死路换成一条给 /games 的内链。
        */
        moreTo="/games"
      />
      {/* 列数和卡片总数一起跟随内容区宽度变化，始终展示两行。 */}
      <div className="adaptive-game-grid adaptive-ranked-grid">
        {games.map((g, i) => (
          <GameRankCard
            key={g.slug}
            game={g}
            rank={i + 1}
            deferCover
            /*
              显示的量必须和排序依据一致 —— 这一栏按累计游玩次数排，就显示游玩次数。
              0 次时传 undefined 让卡片整块不画：「🔥 0」会被读成「没人玩」，
              而真相是「还没统计到」。这条规矩 GameCard 那边也一样。
            */
            metric={g.plays > 0 ? <>🔥 {formatCount(g.plays)}</> : undefined}
          />
        ))}
      </div>
    </section>
  )
}

/* ---------------- 分数挑战榜 ---------------- */
/** 已配置有效分数识别的游戏都会展示；有真实成绩的榜排前面，空榜保留三个挑战席位。 */
export function ScoreBoardsSection({ boards }: { boards: HomeScoreBoard[] }) {
  const t = useT()
  if (!boards.length) return null
  return (
    <section className="container-x">
      <SectionHeader
        title={t.sections.scoreBoardsTitle}
        subtitle={t.sections.scoreBoardsSubtitle}
        icon="🏅"
        moreTo="/leaderboards#scores"
        moreLabel={t.sections.scoreBoardsMore}
      />
      <ScoreBoardGrid boards={boards} />
    </section>
  )
}

/* ---------------- 按平台 ---------------- */
export function PlatformsSection({ facets }: { facets?: Facets }) {
  const t = useT()
  // 局部变量避开 platforms 这个名字：模块顶部的同名导入才是静态平台表
  const shown = platformsWithCount(facets).slice(0, 8)
  return (
    <section className="container-x home-deferred-section home-deferred-section--platforms">
      <SectionHeader title={t.sections.platformsTitle} subtitle={t.sections.platformsSubtitle} icon="🎮" moreTo="/platforms" />
      <HScroll className="home-platform-track" itemClassName="w-52 sm:w-56">
        {shown.map((p) => (
          <PlatformCard key={p.id} platform={p} className="h-full" />
        ))}
      </HScroll>
    </section>
  )
}

/* ---------------- 最新上线 ---------------- */
export function LatestSection({ games }: { games: Game[] }) {
  const t = useT()
  return (
    <section className="container-x home-deferred-section home-deferred-section--card-row">
      <SectionHeader title={t.sections.latestTitle} subtitle={t.sections.latestSubtitle} icon="✨" moreTo="/games?sort=newest" />
      <HScroll className="home-wide-track" itemClassName="w-64 sm:w-72">
        {games.map((g, i) => (
          // 手机实测此栏首张封面在首屏下方约 770px；不预取它，避免与真正首屏图争高优先级带宽。
          <GameCardWide key={g.slug} game={g} isNew={i < 3} deferCover />
        ))}
      </HScroll>
    </section>
  )
}

/* ---------------- 一起玩 ---------------- */
export function TogetherSection({ games }: { games: Game[] }) {
  const t = useT()
  return (
    <section className="container-x home-deferred-section home-deferred-section--card-row">
      <SectionHeader
        title={t.sections.togetherTitle}
        subtitle={t.sections.togetherSubtitle}
        icon="👥"
        moreTo="/games?multiplayer=1"
      />
      <HScroll className="home-game-track">
        {games.map((g) => (
          <GameCard key={g.slug} game={g} deferCover coverSizes={HOME_CARD_SIZES} />
        ))}
      </HScroll>
    </section>
  )
}

/* ---------------- 合集 ---------------- */

/**
 * 玩家自己整理的合集。
 *
 * 和别的首页栏目不一样，这里用**网格**而不是横向轨道（HScroll）：合集卡片本身
 * 已经是四宫格拼出来的，横着滚会让一屏里出现十几张小封面，看起来像一堵碎图墙。
 * 一行摆满就够了，剩下的交给「查看全部」。
 *
 * 一个合集都没有时整栏不画 —— 空栏目会让首页看起来是坏的，而这一栏在站点刚上线时
 * 本来就该是空的。
 */
const HOME_COLLECTION_SAMPLE_SIZE = 8
const HOME_COLLECTION_SAMPLE_KEY = '8bitgo.home.collection-sample.v1'

export function CollectionsSection({
  collections,
  initialCollectionIds,
}: {
  collections: Collection[]
  initialCollectionIds?: number[]
}) {
  const t = useT()
  // 首次渲染与 SSR 使用同一组高信息合集；水合后才抽样，避免随机数造成水合不匹配。
  const initialCollections = initialCollectionIds
    ? initialCollectionIds
      .map((id) => collections.find((collection) => collection.id === id))
      .filter((collection): collection is Collection => Boolean(collection))
    : collections.slice(0, HOME_COLLECTION_SAMPLE_SIZE)
  const [visibleCollections, setVisibleCollections] = useState(() =>
    initialCollections.slice(0, HOME_COLLECTION_SAMPLE_SIZE),
  )
  useEffect(() => {
    if (collections.length <= HOME_COLLECTION_SAMPLE_SIZE) {
      setVisibleCollections(collections.slice(0, HOME_COLLECTION_SAMPLE_SIZE))
      return
    }

    let previousIds: number[] = []
    try {
      const stored = JSON.parse(window.sessionStorage.getItem(HOME_COLLECTION_SAMPLE_KEY) || '[]')
      if (Array.isArray(stored) && stored.every((id) => Number.isSafeInteger(id) && id > 0)) {
        previousIds = stored
      }
    } catch {
      // 隐私模式禁用 sessionStorage 时仍能抽样，只是不保证跨刷新避开上一组。
    }

    const shuffled = [...collections]
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1))
      ;[shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]]
    }

    const selected = shuffled.slice(0, HOME_COLLECTION_SAMPLE_SIZE)
    // 边缘缓存可能重复返回相同的 SSR 列表；刷新时确保下一组至少换掉一个合集。
    const samePreviousSet =
      previousIds.length === HOME_COLLECTION_SAMPLE_SIZE &&
      selected.every((collection) => previousIds.includes(collection.id))
    if (samePreviousSet) {
      const replacement = shuffled.find((collection) => !previousIds.includes(collection.id))
      if (replacement) selected[selected.length - 1] = replacement
    }

    setVisibleCollections(selected)
    try {
      window.sessionStorage.setItem(HOME_COLLECTION_SAMPLE_KEY, JSON.stringify(selected.map(({ id }) => id)))
    } catch {
      // 存储不可用不影响本次随机结果。
    }
  }, [collections])
  if (!collections.length) return null
  return (
    <section className="container-x home-deferred-section home-deferred-section--collections">
      <SectionHeader
        title={t.collections.title}
        subtitle={t.collections.subtitle}
        icon="📚"
        moreTo="/collections"
      />
      <div className="adaptive-entity-grid home-collection-grid">
        {visibleCollections.map((c) => (
          <CollectionCard key={c.id} collection={c} deferCover />
        ))}
      </div>
    </section>
  )
}

/* ---------------- 赢取 G 币 ---------------- */
/**
 * FEATURES.coins 关着，首页现在没挂这一块，所以后端的首页数据里也没有对应的列表。
 * 留着是为了 G 币上线时不用重写：那时 loadHome() 补一组数据，这里直接传进来即可。
 */
export function CoinSection({ games }: { games: Game[] }) {
  const t = useT()
  return (
    <section className="container-x">
      <div className="rounded-3xl border border-coin/25 bg-gradient-to-br from-coin/10 via-transparent to-transparent p-5 sm:p-6">
        <SectionHeader
          title={t.sections.coinTitle}
          subtitle={t.sections.coinSubtitle}
          icon="🪙"
          moreTo="/games?coin=1"
        />
        <HScroll bleed={false}>
          {games.map((g) => (
            <GameCard key={g.slug} game={g} />
          ))}
        </HScroll>
      </div>
    </section>
  )
}

/* ---------------- 评分最高 ---------------- */
/* ---------------- 分类网格 ---------------- */
/** 每个类型一套固定渐变，色相各不相同，让大卡片彼此区分 */
const GENRE_GRADIENTS: Record<GenreId, string> = {
  action: 'linear-gradient(135deg, #ef4444 0%, #991b1b 100%)',
  adventure: 'linear-gradient(135deg, #fbbf24 0%, #d97706 100%)',
  'beat-em-up': 'linear-gradient(135deg, #f97316 0%, #9a3412 100%)',
  board: 'linear-gradient(135deg, #a3a3a3 0%, #404040 100%)',
  card: 'linear-gradient(135deg, #fb7185 0%, #be123c 100%)',
  casino: 'linear-gradient(135deg, #facc15 0%, #a16207 100%)',
  casual: 'linear-gradient(135deg, #86efac 0%, #15803d 100%)',
  fighting: 'linear-gradient(135deg, #fb923c 0%, #c2410c 100%)',
  kids: 'linear-gradient(135deg, #f9a8d4 0%, #be185d 100%)',
  music: 'linear-gradient(135deg, #e879f9 0%, #a21caf 100%)',
  platformer: 'linear-gradient(135deg, #ec4899 0%, #9d174d 100%)',
  puzzle: 'linear-gradient(135deg, #2dd4bf 0%, #0f766e 100%)',
  racing: 'linear-gradient(135deg, #60a5fa 0%, #1d4ed8 100%)',
  rpg: 'linear-gradient(135deg, #a78bfa 0%, #6d28d9 100%)',
  shooter: 'linear-gradient(135deg, #22d3ee 0%, #0e7490 100%)',
  simulation: 'linear-gradient(135deg, #14b8a6 0%, #0f766e 100%)',
  sports: 'linear-gradient(135deg, #4ade80 0%, #15803d 100%)',
  strategy: 'linear-gradient(135deg, #818cf8 0%, #3730a3 100%)',
  trivia: 'linear-gradient(135deg, #67e8f9 0%, #155e75 100%)',
  word: 'linear-gradient(135deg, #c084fc 0%, #7e22ce 100%)',
}

/** 下方分栏里展示的类型（各挑 4 款游戏）——取游戏数量较多的几个，保证列表填满 */
const GENRE_COLUMNS: GenreId[] = ['action', 'adventure', 'rpg', 'puzzle']

export function GenreGridSection({
  facets,
  genreSamples,
}: {
  facets?: Facets
  genreSamples?: Record<string, Game[]>
}) {
  const lang = useLang()
  const t = useT()
  const genreList = genresWithCount(facets)
  // 服务端只给「确实有游戏」的类型建键，所以这里取不到就是这一栏没内容，整栏不渲染
  const noWasm = useNoWasmMode()
  const columns = GENRE_COLUMNS.map((id) => ({
    genre: genreMap[id],
    // 浏览器没有 WebAssembly 时只列能跑的平台（services/noWasm.ts）
    games: (genreSamples?.[id] ?? []).filter((g) => gameListed(noWasm, g.platform, g.slug)),
  })).filter((c) => c.games.length > 0)

  return (
    <section className="container-x home-deferred-section home-deferred-section--genres">
      <SectionHeader title={t.sections.genreGridTitle} subtitle={t.sections.genreGridSubtitle} icon="🧭" moreTo="/genres" />

      {/* 大类型卡片：横向滑动 */}
      <HScroll className="home-wide-track" itemClassName="w-64 sm:w-72">
        {genreList.map((g) => (
          <Link
            key={g.id}
            to={`/genres/${g.id}`}
            className="card-hover relative flex h-36 flex-col justify-end overflow-hidden rounded-card p-5"
            style={{ background: GENRE_GRADIENTS[g.id] ?? gradientFor(g.id) }}
          >
            <span className="pixel-grid absolute inset-0 opacity-25" aria-hidden />
            <span
              className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[6.5rem] leading-none opacity-25 mix-blend-soft-light select-none"
              aria-hidden
            >
              {g.icon}
            </span>
            <span className="relative text-2xl font-extrabold tracking-tight text-white drop-shadow-[0_2px_6px_rgba(0,0,0,0.35)]">
              {genreLabel(t, g.id, g.name)}
            </span>
            <span className="relative mt-0.5 text-xs font-medium text-white/85">{fmt(t.common.gamesCount, { n: g.count })}</span>
          </Link>
        ))}
      </HScroll>

      {/* 分栏：每个类型列出几款样例（缩略图 + 标题 + 平台 + 查看） */}
      <div className="mt-8 grid gap-x-8 gap-y-6 sm:grid-cols-2 xl:grid-cols-4">
        {columns.map(({ genre, games }) => (
          <div key={genre.id}>
            <div className="mb-2 flex items-center justify-between">
              <h3 className="flex items-center gap-1.5 text-base font-bold">
                <span aria-hidden>{genre.icon}</span>
                {genreLabel(t, genre.id, genre.name)}
              </h3>
              <Link to={`/genres/${genre.id}`} className="text-xs text-muted transition hover:text-brand-hover">
                {t.common.more}
              </Link>
            </div>
            <ul className="space-y-1">
              {games.map((g) => (
                <li key={g.slug}>
                  <Link to={`/games/${g.slug}`} state={{ platformId: g.platform, adult: g.adult, runtime: g.runtime }} className="group flex items-center gap-3 rounded-xl p-1.5 transition hover:bg-black/[0.04]">
                    {/* 44px 的样例只取主图的 96px 变换响应，不下载 300px 原尺寸 */}
                    <GameCover
                      game={g}
                      ratio="square"
                      showTitle={false}
                      showBadge={false}
                      iconSize="sm"
                      thumb
                      videoMode="hover"
                      deferMedia
                      className="h-11 w-11 shrink-0 rounded-lg"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-semibold leading-tight">{gameTitle(g, lang)}</span>
                      <span className="block text-xs text-muted">{platformMap[g.platform]?.shortName}</span>
                    </span>
                    <span className="shrink-0 rounded-full bg-surface-2 px-3 py-1 text-xs font-semibold text-muted transition group-hover:bg-brand group-hover:text-white">
                      {t.common.view}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </section>
  )
}

/* ---------------- 工具与扩展 ---------------- */
function toolsFor(t: Translation) {
  return [
    {
      icon: '🤸',
      tag: 'Pose Control',
      title: t.tools.motionTitle,
      desc: t.tools.motionDesc,
      to: '/apps',
      cta: t.tools.motionCta,
    },
    {
      icon: '🎙️',
      tag: 'Voice Control',
      title: t.tools.voiceTitle,
      desc: t.tools.voiceDesc,
      to: '/apps',
      cta: t.tools.voiceCta,
    },
    {
      icon: '🎬',
      tag: 'AI Video',
      title: t.tools.videoTitle,
      desc: t.tools.videoDesc,
      to: '/apps',
      cta: t.tools.videoCta,
    },
  ]
}

export function ToolsSection() {
  const t = useT()
  return (
    <section className="container-x">
      <SectionHeader title={t.sections.toolsTitle} subtitle={t.sections.toolsSubtitle} icon="🧰" />
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        {toolsFor(t).map((tool) => (
          <article
            key={tool.title}
            className="group relative overflow-hidden rounded-card border border-line bg-surface p-6 transition hover:border-brand/60"
          >
            <div className="absolute -right-10 -top-10 h-40 w-40 rounded-full bg-brand/15 blur-3xl transition group-hover:bg-brand/30" aria-hidden />
            <div className="relative">
              <span className="text-pixel text-[10px] text-brand-hover">{tool.tag}</span>
              <div className="mt-3 flex items-center gap-3">
                <span className="grid h-12 w-12 place-items-center rounded-xl bg-brand-soft text-2xl" aria-hidden>
                  {tool.icon}
                </span>
                <h3 className="text-lg font-bold">{tool.title}</h3>
              </div>
              <p className="mt-4 text-sm leading-relaxed text-muted">{tool.desc}</p>
              <Button to={tool.to} variant="secondary" size="sm" className="mt-5">
                {tool.cta} →
              </Button>
            </div>
          </article>
        ))}
      </div>
    </section>
  )
}

/* ---------------- FAQ ---------------- */
export function FaqSection({ links = [] }: { links?: FriendLink[] }) {
  const t = useT()
  return (
    <section className="container-x home-deferred-section home-deferred-section--faq">
      <div className="grid grid-cols-1 gap-8 lg:grid-cols-12">
        <div className="lg:col-span-4">
          <SectionHeader title={t.sections.faqTitle} subtitle={t.sections.faqSubtitle} icon="❓" />
          <p className="text-sm leading-relaxed text-muted">
            {t.sections.faqHelper}
          </p>
          <div className="mt-4 flex gap-2">
            <Button to="/blog" variant="secondary" size="sm">
              {t.sections.faqReadBlog}
            </Button>
            <Button to="/about" variant="ghost" size="sm">
              {t.sections.faqAbout}
            </Button>
          </div>
          {links.length > 0 && <SpecialThanksBox links={links} />}
        </div>
        <div className="lg:col-span-8">
          <Accordion items={t.faq} />
        </div>
      </div>
    </section>
  )
}

/* ---------------- 特别鸣谢 ---------------- */

/**
 * 图片友链沿用互联网早期最常见的 88×31 按钮尺寸，和本站的复古气质正好一致。
 * 一条都没有时整栏不画：刚部署但还没去后台录入时，首页不该留下一个空框。
 */
function SpecialThanksBox({ links }: { links: FriendLink[] }) {
  const t = useT()
  return (
    <fieldset className="mt-6 min-w-0 rounded-xl border border-line-strong px-4 pb-4 pt-[10px]">
      <legend className="px-1.5 text-xs font-semibold text-fg">{t.sections.specialThanksTitle}</legend>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3 pt-0">
        {links.map((link) => <FriendLinkButton key={link.id} link={link} />)}
      </div>
    </fieldset>
  )
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    return ''
  }
}

function FriendLinkButton({ link }: { link: FriendLink }) {
  const [broken, setBroken] = useState(false)
  const lang = useLang()
  // 空串代表文字友链；先判空，避免资源根地址被误当成图片 URL。
  const src = broken || !link.image ? '' : mediaAssetUrl(link.image)
  // 中文界面用中文站名；其它语言没有翻译源，退回域名，避免英文页出现中文品牌名
  const displayName = lang === 'zh-Hans' ? link.name : (hostOf(link.url) || link.name)
  return (
    <a
      href={link.url}
      target="_blank"
      /*
        ⚠️ 是 `noopener` 不是 `noreferrer`（2026-09-11 改）。

        两者都防 `window.opener` 劫持，但 `noreferrer` 还会**把 Referer 一起抹掉** ——
        于是访客从这儿点过去时，对方的统计里显示成「直接访问」，
        **他永远看不到 8bitgo 给他带了多少人**。友链是互惠的，互换时你也拿不出凭据。
        换成 noopener 之后安全性一点不减，对方能看到来源域名
        （浏览器默认 strict-origin-when-cross-origin，只发域名不发具体路径）。
      */
      rel="noopener"
      /*
        出站点击埋点。走 sendBeacon，不挡跳转 —— 细节见 services/friendLinks 的 reportFriendLinkClick。
        onClick 而不是 onAuxClick + onClick 两个都挂：中键新标签页打开确实统计不到，
        但为了那一小部分人给每个链接挂两个监听器不划算。
      */
      onClick={() => reportFriendLinkClick(link.id)}
      aria-label={displayName}
      title={displayName}
      className={cx(
        'grid h-[31px] shrink-0 place-items-center overflow-hidden rounded-[3px] outline-offset-4 transition focus-visible:outline-2 focus-visible:outline-brand',
        src
          ? 'w-[88px] hover:opacity-75'
          : 'min-w-[88px] max-w-[180px] border border-line-strong bg-surface-2 px-3 text-center text-[11px] font-semibold leading-tight text-muted hover:border-brand hover:text-fg',
      )}
    >
      {src ? (
        <img
          src={src}
          alt={displayName}
          width={88}
          height={31}
          loading="lazy"
          decoding="async"
          onError={() => setBroken(true)}
          className="h-[31px] w-[88px] object-contain"
        />
      ) : (
        <span className="max-w-full truncate whitespace-nowrap">{displayName}</span>
      )}
    </a>
  )
}
