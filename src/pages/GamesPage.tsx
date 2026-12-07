import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { SearchRescue } from '@/components/game/SearchRescue'
import type { Game, GenreId, PlatformId, SortKey } from '@/types'
import type { Translation } from '@/locales'
import { fetchPageData, usePageData, type Facets, type GamesData, type Paged } from '@/services/pageData'
import { useInfinite } from '@/services/infinite'
import { InfiniteFooter } from '@/components/ui/InfiniteFooter'
import { platforms, platformMap } from '@/data/platforms'
import { genres, genreMap } from '@/data/genres'
import { romLanguageLabel } from '@/data/rom-language-labels'
import { LANGUAGES } from '@/config/languages'
import { isPlatformEnabled } from '@/config/platforms'
import { platformListed, useNoWasmMode } from '@/services/noWasm'
import { useSeo, breadcrumbSchema, itemListSchema } from '@/services/seo'
import { useT, fmt } from '@/services/i18n'
import { gameTitle, genreDesc, genreLabel, platformDesc, platformLabel } from '@/services/i18nData'
import { useLang } from '@/services/lang'
import { ABOVE_FOLD_CARDS, GAME_CARD_IMAGE_SIZES, GameCard } from '@/components/game/GameCard'
import { Pagination } from '@/components/ui/Pagination'
import { Button } from '@/components/ui/Button'
import { GameGridSkeleton } from '@/components/ui/PageSkeleton'
import { RomLanguageLinks } from '@/components/game/RomLanguageLinks'
import { FEATURES } from '@/config/features'
import { cx } from '@/lib/format'

function sortsFor(t: Translation): Array<{ key: SortKey; label: string }> {
  return [
    { key: 'popular', label: t.games.sortPopular },
    { key: 'newest', label: t.games.sortNewest },
    // 评分排序在功能关掉时整格不出现：留着的话点了会按「最热门」返回，看起来像坏了
    ...(FEATURES.ratings ? [{ key: 'rating' as SortKey, label: t.games.sortRating }] : []),
    { key: 'name', label: t.games.sortName },
  ]
}

const SORT_KEYS: SortKey[] = FEATURES.ratings
  ? ['popular', 'newest', 'rating', 'name']
  : ['popular', 'newest', 'name']

/**
 * facets 只回「id → 数量」，平台和类型的名称、图标、描述仍然是代码里的配置。
 * 查不到就是 undefined 而不是 0 —— 数据还没到位时宁可不显示数字，
 * 也好过给每个筛选项挂一个假的「0」。
 */
function countsOf(rows: Array<{ id: string; count: number }> | undefined): Map<string, number> {
  return new Map(rows?.map((r) => [r.id, r.count]))
}

/**
 * 游戏库页面。所有筛选条件都保存在 URL 查询参数里，方便分享与前进后退：
 *   /games?platform=gba&genre=rpg&players=2&q=zelda&sort=rating&multiplayer=1&coin=1&page=2
 *
 * 数据由后端按这些条件查好、分好页再回来（见 services/pageData）：
 * 前端不再持有整个游戏库，页面上的总数、页数、筛选项数量全部以后端返回的为准。
 */
export function GamesPage() {
  const [params, setParams] = useSearchParams()
  const t = useT()
  const noWasm = useNoWasmMode()
  const lang = useLang()
  const SORTS = sortsFor(t)

  const q = params.get('q') ?? ''
  const [searchText, setSearchText] = useState(q)
  useEffect(() => setSearchText(q), [q])
  const platformId = (params.get('platform') as PlatformId | null) ?? undefined
  const genreId = (params.get('genre') as GenreId | null) ?? undefined
  const romLanguageParam = params.get('romLanguage')
  const romLanguage = LANGUAGES.some(({ code }) => code === romLanguageParam) ? romLanguageParam ?? undefined : undefined
  const playersParam = params.get('players')
  const players = playersParam && /^[1-4]$/.test(playersParam) ? Number(playersParam) as 1 | 2 | 3 | 4 : undefined
  const developer = params.get('developer') ?? undefined
  const multiplayer = params.get('multiplayer') === '1'
  const coin = params.get('coin') === '1'
  const sortParam = params.get('sort') as SortKey | null
  const sort: SortKey = sortParam && SORT_KEYS.includes(sortParam) ? sortParam : 'popular'
  // 取整：?page=2.5 不该算一个独立页面（后端也按整数分页）
  const page = Math.max(1, Math.trunc(Number(params.get('page') ?? 1)) || 1)
  const activeFilterCount = [platformId, genreId, romLanguage, players, developer, multiplayer, coin, q].filter(Boolean).length
  // 手机首屏只露搜索框与排序；带筛选的分享链接仍默认展开条件，避免条件被藏住。
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(activeFilterCount > 0)

  const platform = platformId ? platformMap[platformId] : undefined
  const genre = genreId ? genreMap[genreId] : undefined

  /**
   * 取数条件。usePageData 和「续接下一页」共用同一份，
   * 分成两处写迟早会出现「筛选用 A、续接却按 B 取」的错位。
   */
  const query = {
    // 传认得的 id 而不是原始参数：?platform=乱填 应当被当成「没筛平台」，
    // 而不是拿去查一个根本不存在的平台、回一页空列表
    platform: platform?.id,
    genre: genre?.id,
    romLanguage,
    players,
    developer,
    multiplayer: multiplayer ? 1 : undefined,
    coin: coin ? 1 : undefined,
    q,
    // 用校验过的 sort，不是原始参数：下拉框显示的是 sort，
    // 传 sortParam 会出现「显示最热门、列表却没排序」的对不上
    sort,
    page,
  }

  const state = usePageData<GamesData>('/games', query, 'games')
  // 换页 / 换筛选条件时 usePageData 会保留上一次的数据，所以这里通常不是空的；
  // 只有首次进入（且没有服务端注入的首屏数据）才会是 undefined
  const list = state.data?.list
  const facets: Facets | undefined = state.data?.facets

  /**
   * 往下滚时接后面的页。
   *
   * resetKey 用整份查询条件做指纹：换平台、换排序、换页码都会把已接上的部分丢掉重来。
   * 少放一个条件进去，就会出现「切了平台，下面还挂着上一个平台的第 2 页」。
   */
  const resetKey = JSON.stringify(query)
  const fetchMore = useCallback(
    async (nextPage: number, signal?: AbortSignal): Promise<Paged<Game>> => {
      const d = await fetchPageData('/games', { ...query, page: nextPage }, signal)
      if (d.route !== 'games') throw new Error('unexpected route payload')
      return d.list
    },
    // query 每次渲染都是新对象，直接进依赖会让回调每帧都变；用它的指纹当依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [resetKey],
  )
  const inf = useInfinite({
    first: list,
    // 只有数据确实是当前这套条件的结果才允许续接（见 useInfinite 里 ready 的说明）
    ready: state.status === 'ready',
    fetchPage: fetchMore,
    resetKey,
  })
  /** 有没有已经往下接过内容。接过之后再显示页码就是在骗人了 */
  const appended = inf.items.length > (list?.items.length ?? 0)

  const platformCounts = countsOf(facets?.platforms)
  const genreCounts = countsOf(facets?.genres)
  const romLanguageCounts = countsOf(facets?.romLanguages)
  const romLanguageLinks = LANGUAGES
    .flatMap(({ code }) => {
      const count = romLanguageCounts.get(code)
      return count ? [{ code, count }] : []
    })
  // 平台顺序沿用「收录多的排前面」；数量还没回来时 sort 是稳定的，保持配置里的顺序
  const platformChips = platforms
    .filter((p) => isPlatformEnabled(p.id) && platformListed(noWasm, p.id))
    .map((p) => ({ ...p, count: platformCounts.get(p.id) }))
    .sort((a, b) => (b.count ?? 0) - (a.count ?? 0))
  const romLanguageOptions = LANGUAGES
    .map(({ code }) => ({ code, count: romLanguageCounts.get(code) }))
    .sort((a, b) => (b.count ?? 0) - (a.count ?? 0))

  const title = q
    ? fmt(t.games.titleSearch, { q })
    : developer
      ? fmt(t.games.titleDeveloper, { name: developer })
      : platform && genre
        ? fmt(t.games.titlePlatformGenre, {
            platform: platformLabel(t, platform.id, platform.name),
            genre: genreLabel(t, genre.id, genre.name),
          })
        : platform
          ? fmt(t.games.titlePlatform, { platform: platformLabel(t, platform.id, platform.name) })
          : genre
            ? fmt(t.games.titleGenre, { genre: genreLabel(t, genre.id, genre.name) })
            : romLanguage
              ? fmt(t.games.romLanguageTitle, { language: romLanguageLabel(lang, romLanguage) })
              : multiplayer
                ? t.games.titleMultiplayer
                : coin
                  ? t.games.titleCoin
                  : t.games.titleAll

  /**
   * 没有任何筛选、也没换排序的「干净列表」。
   *
   * 分页不算筛选：`/games?page=2` 是同一份列表的下一段，内容和第 1 页并不相同，
   * 把它 canonical 到 `/games` 等于告诉搜索引擎「这页不用看」，第 2 页往后的游戏
   * 就只剩 sitemap 一条入口了。平台页 / 类型页早就是 self-canonical 的
   * （见 CollectionPage.tsx），这里跟上。
   *
   * 而带筛选、带搜索、换过排序的那些仍然统一指回 `/games` —— 它们是同一批游戏的
   * 不同切片，组合数是乘积级的，内链层也只给裸的 `?page=` 输出 href。
   */
  const plainList = !q && !platformId && !genreId && !romLanguage && !players && !developer && !multiplayer && !coin && sort === 'popular'
  /**
   * SEO 用后端夹过的页码：/games?page=9999 后端回的是最后一页，
   * 用 URL 里的 9999 当 canonical 会生成无穷多个自称 canonical 的重复页（标题还是「第 9999 / 9 页」）。
   * 这样越界页 canonical 到真实的最后一页。
   */
  const seoPage = list?.page ?? page
  const paged = plainList && seoPage > 1
  const totalPages = list?.totalPages ?? 1

  useSeo({
    // 第 2 页起标题带上页码，避免多页共用同一个 title
    title: paged ? `${title}${fmt(t.games.pageOf, { page: seoPage, total: totalPages })}` : title,
    description: t.seo.games,
    canonicalPath: paged ? `/games?page=${seoPage}` : '/games',
    // 站内搜索结果没有收录价值（内容随关键词无限组合），但仍允许抓取，
    // 这样 canonical 能被读到，首页 JSON-LD 里的站内搜索框也才验证得过
    noindex: Boolean(q || romLanguage || players || state.status === 'error'),
    jsonLd: [
      // 爬虫拿到的是服务端渲染好的 HTML，那时 list 已经有值；
      // 客户端跳转过来的第一帧列表还没到，先给个空清单，数据回来会重写
      itemListSchema(
        title,
        (list?.items ?? []).map((g) => ({ name: gameTitle(g, lang), path: `/games/${g.slug}` })),
      ),
      breadcrumbSchema([
        { name: t.common.home, path: '/' },
        { name: t.common.library, path: '/games' },
      ]),
    ],
  })

  /**
   * 分页链接的地址。保留当前筛选条件，第 1 页不带 page 参数 —— 和 canonical
   * （固定指向干净的 /games）保持同一套 URL 形状。
   * 注意只有裸的 `/games?page=` 会输出真内链；带筛选的分页仍只做客户端跳转。
   */
  const pageHref = (p: number) => {
    const next = new URLSearchParams(params)
    if (p <= 1) next.delete('page')
    else next.set('page', String(p))
    const qs = next.toString()
    return qs ? `/games?${qs}` : '/games'
  }

  const set = (key: string, value: string | null) => {
    const next = new URLSearchParams(params)
    if (value === null || value === '') next.delete(key)
    else next.set(key, value)
    if (key !== 'page') next.delete('page')
    setParams(next)
  }

  const hasFilters = Boolean(q || platformId || genreId || romLanguage || players || developer || multiplayer || coin)
  const submitSearch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    // 只在提交时更新 URL，避免用户每敲一个字就重新请求整页结果。
    set('q', searchText.trim() || null)
  }
  const clearAll = () => {
    setSearchText('')
    setMobileFiltersOpen(false)
    setParams(new URLSearchParams())
  }

  return (
    <div className="container-x py-8 sm:py-10">
      {/* 标题 */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <nav className="text-xs text-muted" aria-label={t.common.breadcrumb}>
            <Link to="/" className="hover:text-fg">
              {t.common.home}
            </Link>
            <span className="mx-1.5">/</span>
            <span className="text-fg">{t.common.library}</span>
          </nav>
          <h1 className="mt-2 flex items-center gap-2 text-2xl font-extrabold tracking-tight sm:text-3xl">
            {platform && <span aria-hidden>{platform.icon}</span>}
            {title}
          </h1>
          {(platform || genre) && (
            <p className="mt-1 text-sm text-muted">
              {platform
                ? platformDesc(t, platform.id, platform.description)
                : genre
                  ? genreDesc(t, genre.id, genre.description)
                  : null}
            </p>
          )}
        </div>
      </div>

      <div
        id="game-library-filters"
        className="mt-6 rounded-2xl border border-line bg-surface p-3 shadow-sm sm:p-4"
      >
        <form
          role="search"
          onSubmit={submitSearch}
          className="grid grid-cols-1 gap-2 lg:grid-cols-4 2xl:grid-cols-[minmax(220px,1.5fr)_repeat(6,minmax(125px,1fr))]"
        >
          <div className="flex h-11 min-w-0 overflow-hidden rounded-xl border border-line bg-surface focus-within:border-brand focus-within:ring-2 focus-within:ring-brand/20">
            <label htmlFor="game-library-search" className="sr-only">{t.topbar.searchPlaceholder}</label>
            <input
              id="game-library-search"
              type="search"
              value={searchText}
              onChange={(event) => setSearchText(event.target.value)}
              placeholder={t.topbar.searchPlaceholder}
              autoComplete="off"
              className="min-w-0 flex-1 bg-transparent px-3 text-sm text-fg outline-none placeholder:text-muted"
            />
            <button
              type="submit"
              aria-label={t.topbar.searchPlaceholder}
              className="grid w-11 shrink-0 place-items-center bg-brand text-white transition hover:brightness-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/60"
            >
              <svg aria-hidden="true" viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2">
                <circle cx="11" cy="11" r="7" />
                <path d="m20 20-4-4" />
              </svg>
            </button>
          </div>

          <div className="min-w-0 lg:contents">
            <button
              type="button"
              aria-controls="game-library-filter-options"
              aria-expanded={mobileFiltersOpen}
              onClick={() => setMobileFiltersOpen((open) => !open)}
              className="flex h-11 items-center justify-between rounded-xl border border-line bg-surface px-3 text-sm font-semibold text-fg sm:hidden lg:hidden"
            >
              <span>{t.common.moreFilters.replace(/\s*→\s*$/, '')}</span>
              <span className="flex items-center gap-2">
                {activeFilterCount > 0 && <span className="grid min-w-5 place-items-center rounded-full bg-brand px-1.5 py-0.5 text-xs text-white">{activeFilterCount}</span>}
                <span aria-hidden className={cx('transition-transform', mobileFiltersOpen && 'rotate-180')}>⌄</span>
              </span>
            </button>
            <div
              id="game-library-filter-options"
              className={cx(
                'grid grid-cols-1 gap-2 sm:grid-cols-2 lg:contents',
                mobileFiltersOpen ? 'grid' : 'hidden sm:grid',
              )}
            >
              <FilterSelect label={t.games.filterGenre} value={genreId ?? ''} onChange={(value) => set('genre', value || null)}>
                <option value="">{t.games.filterGenre} · {t.common.all}</option>
                {genres.map((g) => {
                  const count = genreCounts.get(g.id)
                  return <option key={g.id} value={g.id}>{g.icon} {genreLabel(t, g.id, g.name)}{count == null ? '' : ` (${count})`}</option>
                })}
              </FilterSelect>

              <FilterSelect label={t.games.filterPlatform} value={platformId ?? ''} onChange={(value) => set('platform', value || null)}>
                <option value="">{t.games.filterPlatform} · {t.common.all}</option>
                {platformChips.map((platformOption) => (
                  <option key={platformOption.id} value={platformOption.id}>
                    {platformOption.icon} {platformOption.shortName}{platformOption.count == null ? '' : ` (${platformOption.count})`}
                  </option>
                ))}
              </FilterSelect>

              <FilterSelect label={t.games.filterRomLanguage} value={romLanguage ?? ''} onChange={(value) => set('romLanguage', value || null)}>
                <option value="">{t.games.filterRomLanguage} · {t.common.all}</option>
                {romLanguageOptions.map(({ code, count }) => (
                  <option key={code} value={code}>{romLanguageLabel(lang, code)}{count == null ? '' : ` (${count})`}</option>
                ))}
              </FilterSelect>

              <FilterSelect label={t.game.players} value={players ? String(players) : ''} onChange={(value) => set('players', value || null)}>
                <option value="">{t.game.players} · {t.common.all}</option>
                {[1, 2, 3, 4].map((count) => <option key={count} value={count}>{count}P</option>)}
              </FilterSelect>

              <FilterSelect label={t.games.chipMultiplayer} value={multiplayer ? '1' : ''} onChange={(value) => set('multiplayer', value || null)}>
                <option value="">{t.games.chipMultiplayer} · {t.common.all}</option>
                <option value="1">{t.games.chipMultiplayer}</option>
              </FilterSelect>
            </div>
          </div>

          <FilterSelect label={t.games.sortLabel} value={sort} onChange={(value) => set('sort', value)}>
            {SORTS.map((option) => <option key={option.key} value={option.key}>{option.label}</option>)}
          </FilterSelect>
        </form>

        {(FEATURES.coins || developer || hasFilters) && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
            <div className="flex flex-wrap items-center gap-3">
              {FEATURES.coins && (
                <label className="inline-flex min-h-8 cursor-pointer items-center gap-2 text-sm text-fg">
                  <input
                    type="checkbox"
                    checked={coin}
                    onChange={() => set('coin', coin ? null : '1')}
                    className="h-4 w-4 accent-brand"
                  />
                  {t.games.chipCoin}
                </label>
              )}
              {developer && (
                <button
                  type="button"
                  onClick={() => set('developer', null)}
                  className="rounded-full bg-surface-2 px-3 py-1 text-xs text-muted hover:text-fg"
                >
                  🏢 {developer} <span aria-hidden>×</span>
                </button>
              )}
            </div>
            {hasFilters && (
              <button
                type="button"
                onClick={clearAll}
                className="text-xs font-semibold text-muted underline-offset-2 hover:text-fg hover:underline"
              >
                {t.games.clearAll} <span className="tabular-nums">({activeFilterCount})</span>
              </button>
            )}
          </div>
        )}
      </div>

      {romLanguageLinks.length > 0 && (
        <details className="mt-3 text-sm text-muted">
          <summary className="w-fit cursor-pointer rounded-md py-1 underline decoration-dotted underline-offset-4 hover:text-fg">
            {t.games.filterRomLanguage}
          </summary>
          <RomLanguageLinks languages={facets?.romLanguages} className="mt-2" />
        </details>
      )}

      {/* 结果 */}
      {state.status === 'error' ? (
        <LoadError message={state.error} onRetry={state.retry} />
      ) : !list ? (
        <GameGridSkeleton
          count={10}
          className="mt-10 adaptive-game-grid"
        />
      ) : (
        <>
          <p className="mt-6 text-sm text-muted">
            {fmt(t.games.total, { n: list.total })}
            {/* 已经往下接过之后就别再报页码了：显示着 120 款、却写「第 1 / 40 页」是自相矛盾 */}
            {!appended && list.totalPages > 1 && fmt(t.games.pageOf, { page: list.page, total: list.totalPages })}
          </p>

          {inf.items.length > 0 ? (
            <div className="mt-4 adaptive-game-grid" aria-busy={state.status === 'loading'}>
              {inf.items.map((g, i) => (
                // PSI 测到首屏第 3 张封面是 LCP，所以前三张提到高优先级；原生 lazy 会提前拉较远的图，后续封面等到距视口 280px 再挂载。
                <GameCard
                  key={g.slug}
                  game={g}
                  coverRatio="square"
                  eager={i < ABOVE_FOLD_CARDS}
                  priority={i < 3}
                  deferCover={i >= ABOVE_FOLD_CARDS}
                  coverSizes={GAME_CARD_IMAGE_SIZES}
                />
              ))}
            </div>
          ) : (
            <div className="mt-6 rounded-2xl border border-dashed border-line py-16 text-center">
              <p className="text-4xl" aria-hidden>
                👾
              </p>
              <p className="mt-3 font-semibold">{t.games.emptyTitle}</p>
              <p className="mt-1 text-sm text-muted">{t.games.emptyHint}</p>
              <Button variant="secondary" size="sm" className="mt-4" onClick={() => setParams(new URLSearchParams())}>
                {t.games.clearFilters}
              </Button>
            </div>
          )}

          {/* 关键词搜了个空：给拼写建议和放宽条件后的相关游戏，别丢一个空页面给用户 */}
          {q && inf.items.length === 0 && state.status !== 'loading' && (
            <SearchRescue q={q} onPick={(next) => set('q', next)} />
          )}

          <InfiniteFooter list={inf} pageSize={list.pageSize} />

          {/*
            页码留着当「跳着看」的入口：一路点「加载更多」翻到第 40 页太苦。
            但一旦开始往下接，它显示的页码就跟实际看到的内容对不上了，所以那时收起来。
          */}
          {!appended && (
            <div className="mt-6">
              <Pagination
                page={list.page}
                totalPages={list.totalPages}
                onChange={(p) => set('page', String(p))}
                hrefFor={pageHref}
              />
            </div>
          )}
        </>
      )}
    </div>
  )
}

function FilterSelect({
  label,
  value,
  onChange,
  children,
}: {
  label: string
  value: string
  onChange: (value: string) => void
  children: ReactNode
}) {
  return (
    <label className="block min-w-0">
      <span className="sr-only">{label}</span>
      <select
        aria-label={label}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="h-11 w-full min-w-0 truncate rounded-xl border border-line bg-surface px-3 text-sm text-fg transition-colors focus:border-brand focus:outline-none focus:ring-2 focus:ring-brand/20"
      >
        {children}
      </select>
    </label>
  )
}

/** 取数失败。复用空结果那套外壳，避免为一个边缘状态再造一套样式。 */
function LoadError({ message, onRetry }: { message: string; onRetry?: () => void }) {
  const t = useT()
  return (
    <div className="mt-6 rounded-2xl border border-dashed border-line py-16 text-center" role="alert">
      <p className="text-4xl" aria-hidden>
        📡
      </p>
      <p className="mt-3 font-semibold">{message}</p>
      {onRetry && (
        <Button type="button" variant="secondary" size="sm" className="mt-5" onClick={onRetry}>
          {t.common.retry}
        </Button>
      )}
    </div>
  )
}
