import { useState } from 'react'
import { Link } from 'react-router-dom'
import { InternalLink } from '@/components/ui/InternalLink'
import type { Platform, PlatformId } from '@/types'
import type { Translation } from '@/locales'
import { usePageData, type DevelopersData, type GenresData, type PlatformsData } from '@/services/pageData'
import { platforms, platformMap } from '@/data/platforms'
import { genres } from '@/data/genres'
import { isPlatformEnabled } from '@/config/platforms'
import { cx } from '@/lib/format'
import { useSeo, breadcrumbSchema } from '@/services/seo'
import { useT, fmt } from '@/services/i18n'
import { useLang } from '@/services/lang'
import { gameDescription, gameTitle, genreDesc, genreLabel } from '@/services/i18nData'

import { coverImageUrl, coverQualityForSizes, coverSrcSet, gameMediaUrl, reportCoverLoadFailure, romUrlForKey } from '@/services/roms'
import { PlatformCard } from '@/components/game/PlatformCard'
import { SkeletonBlock } from '@/components/ui/PageSkeleton'
import { Button } from '@/components/ui/Button'
import { RomLanguageLinks } from '@/components/game/RomLanguageLinks'

/**
 * 平台 / 类型 / 开发商三个总览页。
 *
 * 这三页要的只是「每一项底下有多少款游戏」，后端把它算成 facets 一次回来，
 * 不用再为了数数把整个游戏库拉到浏览器里。
 *
 * 平台和类型本身（名称、图标、描述、是否对外开放）仍然是代码里的配置，
 * facets 只补上数量 —— 所以一个刚上线、还没有游戏的平台也照样会出现在列表里。
 */

function PageIntro({ eyebrow, title, desc }: { eyebrow: string; title: string; desc: string }) {
  return (
    <div className="max-w-2xl">
      <span className="text-pixel text-[11px] text-brand-hover">{eyebrow}</span>
      <h1 className="mt-2 text-3xl font-extrabold tracking-tight">{title}</h1>
      <p className="mt-3 leading-relaxed text-muted">{desc}</p>
    </div>
  )
}

/** 数量还没回来时的卡片占位：撑住和真实卡片相近的高度，数据到位时页面不会跳一下 */
function CardGridSkeleton({ count, grid, height }: { count: number; grid: string; height: string }) {
  return (
    <div className={grid} aria-hidden>
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className={cx('flex gap-4 rounded-card border border-line bg-surface p-4', height)}>
          <SkeletonBlock className="h-12 w-12 shrink-0 rounded-xl" />
          <div className="min-w-0 flex-1 pt-1">
            <SkeletonBlock className="h-4 w-2/3" />
            <SkeletonBlock className="mt-3 h-3 w-full" />
            <SkeletonBlock className="mt-2 h-3 w-3/5" />
          </div>
        </div>
      ))}
    </div>
  )
}

function LoadError({ message, onRetry }: { message: string; onRetry?: () => void }) {
  const t = useT()
  return (
    <div className="mt-8" role="alert">
      <p className="text-sm text-muted">{message}</p>
      {onRetry && (
        <Button type="button" variant="secondary" size="sm" className="mt-4" onClick={onRetry}>
          {t.common.retry}
        </Button>
      )}
    </div>
  )
}

/** id → 数量。查不到当 0：平台和类型是配置里就有的，只是还没上架游戏。 */
function countsOf(rows: Array<{ id: string; count: number }> | undefined): Map<string, number> {
  return new Map(rows?.map((r) => [r.id, r.count]))
}

const PLATFORM_GRID = 'adaptive-platform-grid'
const GENRE_GRID = 'mt-8 adaptive-platform-grid'
const DEVELOPER_GRID = 'mt-8 adaptive-developer-grid'

/* ---------------- 平台 ---------------- */

/**
 * 平台列表的分组展示（只动 /platforms 页面的外观，不碰平台配置和后端数据）。
 * 「顶置」组是站点主打的网页 / 街机 / 电脑系，排最前面；「任天堂」组是任天堂主机掌机系。
 * 以后新开放、不在名单里的平台会兜底进「其它平台」，不会从页面上消失。
 */
const PLATFORM_GROUPS: ReadonlyArray<{ titleKey: keyof Translation['browse']; ids: readonly PlatformId[] }> = [
  { titleKey: 'platformGroupPinned', ids: ['flash', 'arcade', 'dos', 'java', 'html5', 'symbian'] },
  { titleKey: 'platformGroupNintendo', ids: ['gamecube', 'wii', 'nes', 'gba', 'gbc', 'gb'] },
]

export function PlatformsPage() {
  const t = useT()
  const state = usePageData<PlatformsData>('/platforms', undefined, 'platforms')
  useSeo({
    title: t.browse.platformsTitle,
    description: t.seo.platforms,
    noindex: state.status === 'error',
    jsonLd: [
      breadcrumbSchema([
        { name: t.common.home, path: '/' },
        { name: t.browse.platformsTitle, path: '/platforms' },
      ]),
    ],
  })
  const facets = state.data?.facets
  const counts = countsOf(facets?.platforms)
  // 开放哪些平台是配置说了算，和后端有没有数据无关 ——
  // 所以「共 N 个平台」这句话不用等取数，首帧就是对的
  const enabled = platforms.filter((p) => isPlatformEnabled(p.id))

  // 按分组名单铺卡片，组内顺序固定，不再像以前那样按游玩数倒序 ——
  // 不然数量一变卡片就换位置，分组的意义就没了。
  const grouped = PLATFORM_GROUPS.map((g) => ({
    ...g,
    cards: g.ids
      .map((id) => enabled.find((p) => p.id === id))
      .filter((p): p is Platform => Boolean(p))
      .map((p) => ({ ...p, count: counts.get(p.id) ?? 0 })),
  }))
  // 兜底组：名单外的平台（以后新开放的）按数量倒序排在最后，避免从页面上消失
  const known = new Set(PLATFORM_GROUPS.flatMap((g) => g.ids))
  const others = enabled
    .filter((p) => !known.has(p.id))
    .map((p) => ({ ...p, count: counts.get(p.id) ?? 0 }))
    .sort((a, b) => b.count - a.count)

  return (
    <div className="container-x py-8 sm:py-10">
      <PageIntro
        eyebrow="PLATFORMS"
        title={t.browse.platformsTitle}
        desc={fmt(t.browse.platformsDesc, { n: enabled.length })}
      />
      <RomLanguageLinks languages={facets?.romLanguages} className="mt-6" />
      {state.status === 'error' ? (
        <LoadError message={state.error} onRetry={state.retry} />
      ) : !facets ? (
        <CardGridSkeleton count={enabled.length} grid={cx('mt-8', PLATFORM_GRID)} height="h-44" />
      ) : (
        <div className="mt-8 space-y-10">
          {grouped.map((g) => (
            <section key={g.titleKey} aria-labelledby={`platform-group-${g.titleKey}`}>
              <h2 id={`platform-group-${g.titleKey}`} className="mb-3 text-lg font-bold tracking-tight sm:text-xl">
                {t.browse[g.titleKey]}
              </h2>
              <div className={PLATFORM_GRID}>
                {g.cards.map((p) => (
                  <PlatformCard key={p.id} platform={p} />
                ))}
              </div>
            </section>
          ))}
          {others.length > 0 && (
            <section aria-labelledby="platform-group-others">
              <h2 id="platform-group-others" className="mb-3 text-lg font-bold tracking-tight sm:text-xl">
                {t.browse.platformGroupOthers}
              </h2>
              <div className={PLATFORM_GRID}>
                {others.map((p) => (
                  <PlatformCard key={p.id} platform={p} />
                ))}
              </div>
            </section>
          )}
        </div>
      )}
      {/* Linux 是独立虚拟机，不进游戏平台计数；入口仍应在平台总览里找得到。 */}
      <a
        href="/linux"
        className="group mt-10 flex flex-wrap items-center gap-4 rounded-card border border-line bg-surface p-5 hover:border-brand/60"
      >
        <span className="grid h-14 w-14 shrink-0 place-items-center rounded-xl bg-brand-soft text-3xl" aria-hidden>🐧</span>
        <span className="min-w-0 flex-1">
          <span className="block text-lg font-bold">{t.browse.linuxTitle}</span>
          <span className="mt-1 block text-sm text-muted">{t.browse.linuxCaption}</span>
        </span>
        <span className="text-sm font-semibold text-brand-hover">{t.browse.linuxAction}</span>
      </a>
    </div>
  )
}

/* ---------------- 类型 ---------------- */
export function GenresPage() {
  const t = useT()
  const state = usePageData<GenresData>('/genres', undefined, 'genres')
  useSeo({
    title: t.browse.genresTitle,
    description: t.seo.genres,
    noindex: state.status === 'error',
    jsonLd: [
      breadcrumbSchema([
        { name: t.common.home, path: '/' },
        { name: t.browse.genresTitle, path: '/genres' },
      ]),
    ],
  })
  const facets = state.data?.facets
  const counts = countsOf(facets?.genres)
  const visibleGenres = state.status === 'ready'
    ? genres.filter((g) => (counts.get(g.id) ?? 0) > 0)
    : genres

  return (
    <div className="container-x py-8 sm:py-10">
      <PageIntro eyebrow="GENRES" title={t.browse.genresTitle} desc={t.browse.genresDesc} />
      <RomLanguageLinks languages={facets?.romLanguages} className="mt-6" />
      {state.status === 'error' ? (
        <LoadError message={state.error} onRetry={state.retry} />
      ) : !facets ? (
        <CardGridSkeleton count={genres.length} grid={GENRE_GRID} height="h-52" />
      ) : (
        <div className={GENRE_GRID}>
          {visibleGenres.map((g) => (
            <Link
              key={g.id}
              to={`/genres/${g.id}`}
              className="group card-hover rounded-card border border-line bg-surface p-5 hover:border-brand/60"
            >
              <span className="grid h-12 w-12 place-items-center rounded-xl bg-brand-soft text-2xl transition group-hover:scale-110" aria-hidden>
                {g.icon}
              </span>
              <h2 className="mt-4 text-lg font-bold">{genreLabel(t, g.id, g.name)}</h2>
              <p className="mt-1 line-clamp-2 text-sm text-muted">{genreDesc(t, g.id, g.description)}</p>
              <p className="mt-3 text-sm font-semibold text-brand-hover">
                {fmt(t.common.gamesCountArrow, { n: counts.get(g.id) ?? 0 })}
              </p>
            </Link>
          ))}
        </div>
      )}
    </div>
  )
}

/* ---------------- 开发商 ---------------- */
export function DevelopersPage() {
  const t = useT()
  const lang = useLang()
  const state = usePageData<DevelopersData>('/developers', undefined, 'developers')
  useSeo({
    title: t.browse.developersTitle,
    description: t.seo.developers,
    noindex: state.status === 'error',
    jsonLd: [
      breadcrumbSchema([
        { name: t.common.home, path: '/' },
        { name: t.browse.developersTitle, path: '/developers' },
      ]),
    ],
  })
  // 开发商不是配置，只能等 facets：名单和数量都由后端 GROUP BY 出来（已按数量倒序）
  const developers = state.data?.facets.developers
  const [brokenCover, setBrokenCover] = useState<Record<string, true>>({})

  return (
    <div className="container-x py-8 sm:py-10">
      <PageIntro
        eyebrow="DEVELOPERS"
        title={t.browse.developersTitle}
        // 家数要等名单回来才知道，先留空，免得闪一个「共 0 家」
        desc={developers ? fmt(t.browse.developersDesc, { n: developers.length }) : ''}
      />
      {state.status === 'error' ? (
        <LoadError message={state.error} onRetry={state.retry} />
      ) : !developers ? (
        <CardGridSkeleton count={12} grid={DEVELOPER_GRID} height="h-[88px]" />
      ) : (
        <div className={DEVELOPER_GRID}>
          {developers.map((d) => {
            // 三级回退，和后台那一页的预览完全一致：
            //   后台填的 logo → 代表作封面 → emoji 占位
            // 两者存的都是对象 key（logos/xxx.png、covers/xxx.webp），直接塞进 src 会
            // 404 裂图，必须先拼成公开地址 —— 跟 GameCover 的做法保持一致。
            const image = d.logo || d.topGame?.cover || ''
            const coverSource = !d.logo && d.topGame?.cover ? gameMediaUrl(d.topGame, 'cover') : ''
            const originalSource = d.logo ? romUrlForKey(image) : coverSource
            const coverQuality = coverQualityForSizes('64px')
            const cover = image && !brokenCover[d.name]
              ? coverImageUrl(originalSource, 96, undefined, undefined, coverQuality)
              : ''
            const coverSet = cover && !d.logo
              ? coverSrcSet(coverSource, undefined, undefined, '64px', coverQuality)
              : ''
            // 后台写了简介就顶掉「平台 · 代表作」那行：管理员特地写的一句话，
            // 比一个游戏名更值得占这个位置。
            const desc = gameDescription(d, lang)
            return (
            /*
              ?developer= 没有独立收录价值，整整一页这样的链接会主动制造
              /games?developer=… 的抓取入口，所以这里不出 href（见 lib/seoLinks.ts）。
              卡片内部有 <h2>/<p>，塞进 <button> 是无效 HTML，用 as="div"。
            */
            <InternalLink
              key={d.name}
              as="div"
              to={`/games?developer=${encodeURIComponent(d.name)}`}
              className="group card-hover flex items-center gap-4 rounded-card border border-line bg-surface p-3 hover:border-brand/60"
            >
              {/*
                封面用该开发商的「代表作」（游玩次数最高的那款）。
                这一项由后端在同一条 facets 查询里用窗口函数一起算出来 ——
                不是把每个开发商的游戏各查一遍，那才是 v2 要去掉的做法。
                还没有代表作（比如所有作品都下架了）就退回图标占位。
              */}
              {cover ? (
                <img
                  src={cover}
                  srcSet={coverSet || undefined}
                  sizes={coverSet ? '64px' : undefined}
                  alt=""
                  loading="lazy"
                  decoding="async"
                  width={64}
                  height={64}
                  // 图挂了（key 写错、文件被删）就记下来，下一帧换成图标占位；
                  // 不处理的话浏览器会画一整页默认裂图。
                  onError={(event) => {
                    const img = event.currentTarget
                    reportCoverLoadFailure(img.currentSrc || img.src)
                    let original = originalSource
                    try {
                      original = new URL(originalSource, img.ownerDocument.baseURI).href
                    } catch {
                      /* 非浏览器测试环境保留原值 */
                    }
                    if (originalSource && img.src !== original && (coverSet || cover !== originalSource)) {
                      img.removeAttribute('srcset')
                      img.src = originalSource
                      return
                    }
                    setBrokenCover((prev) => (prev[d.name] ? prev : { ...prev, [d.name]: true }))
                  }}
                  className="h-16 w-16 shrink-0 rounded-lg bg-brand-soft object-cover"
                />
              ) : (
                <span
                  className="grid h-16 w-16 shrink-0 place-items-center rounded-lg bg-brand-soft text-2xl"
                  aria-hidden
                >
                  {d.topGame?.icon ?? '🏢'}
                </span>
              )}
              <div className="min-w-0 flex-1">
                <h2 className="truncate font-bold">{d.name}</h2>
                {desc ? (
                  <p className="mt-0.5 truncate text-xs text-muted" title={desc}>
                    {desc}
                  </p>
                ) : (
                  d.topGame && (
                    <p className="mt-0.5 truncate text-xs text-muted">
                      {platformMap[d.topGame.platform]?.shortName ?? d.topGame.platform} ·{' '}
                      {gameTitle(d.topGame, lang)}
                    </p>
                  )
                )}
              </div>
              <span className="text-pixel shrink-0 text-[11px] text-brand-hover">{fmt(t.browse.countSuffix, { n: d.count })}</span>
            </InternalLink>
            )
          })}
        </div>
      )}
    </div>
  )
}
