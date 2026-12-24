import { HomeHeading, HomeIntro } from '@/components/home/HomeIntro'
import { HomeBanner } from '@/components/home/HomeBanner'
import { LiveNowSection } from '@/components/home/LiveNowSection'
import { NoticeBar } from '@/components/home/NoticeBar'
import { CollectionsSection, FaqSection, GenreGridSection, LatestSection, MostPlayedSection, PickedSection, PlatformsSection, ScoreBoardsSection, TogetherSection } from '@/components/home/sections'
import { useSeo, faqSchema, organizationSchema, websiteSchema } from '@/services/seo'
import { useT } from '@/services/i18n'
import { usePageData, type HomeData } from '@/services/pageData'
import { GameCardSkeleton, SkeletonBlock } from '@/components/ui/PageSkeleton'
import { Button } from '@/components/ui/Button'
import { RomLanguageLinks } from '@/components/game/RomLanguageLinks'

export function HomePage() {
  const t = useT()
  // 首页不传 title，直接用站点默认标题；FAQ 结构化数据直接复用页面上的问答
  useSeo({
    description: t.seo.home,
    jsonLd: [websiteSchema(t.seo.home), organizationSchema(), faqSchema(t.faq)],
  })
  // 整页只取这一次：热门 / 最新 / 联机 / 分类样例 / facets 全在这份数据里。
  // 让每个区块自己取的话，首屏就是七八个并发请求，而它们本来就是同一次查询能出的结果。
  const state = usePageData<HomeData>('/', undefined, 'home')
  const data = state.data
  const loading = state.status === 'loading' && !data

  return (
    // 顺序：横幅（贴顶）→ 16px → 类型入口 → 40px → 其余区块（相互 40px）。
    // 类型入口放在 space-y 容器外面，就不用负 margin 去抵消 space-y-10 了。
    <div className="home-page pb-8">
      <HomeHeading />
      {/*
        公告条：夹在顶栏搜索框与横幅之间（后台控制，没配 / 关掉时它自己返回 null）。
        ⚠️ 位置就是它存在的意义 —— 别挪到横幅下面或页面底部：那两句语气分别说的是
        「站点在波动」和「抱歉，是我搞坏的」，玩家得在开始挑游戏**之前**看到。
      */}
      <NoticeBar notice={data?.notice} />
      {/* 顶部轮换从全站随机游戏抽样，不受站长精选名单影响；数据没到时横幅自己有兜底 */}
      <HomeBanner games={data?.heroGames} />

      <div className="pt-4">
        <HomeIntro facets={data?.facets} loading={loading} />
      </div>

      {/*
        取数失败时只在这里提一句就够了：横幅、FAQ、工具区都不依赖后端，页面本身还是能看的。
        文案直接用 usePageData 给的原始信息（「未配置后端」和网络错误要分得清），
        locales 里暂时没有对应的键。
      */}
      {state.status === 'error' && (
        <div className="container-x pt-6">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-line bg-surface px-4 py-3 text-sm text-muted" role="alert">
            <p>{state.error}</p>
            {state.retry && (
              <Button type="button" variant="secondary" size="sm" onClick={state.retry}>
                {t.common.retry}
              </Button>
            )}
          </div>
        </div>
      )}

      {/*
        还没取到数据时各区块拿到的是空列表：标题和轨道照常渲染，只是里面没有卡片。
        这样从 loading 到 ready 页面不会整段长出来把下面的内容顶走。
      */}
      <div className="space-y-10 pt-10">
        <LiveNowSection />
        {loading ? (
          <HomeDataSkeleton />
        ) : (
          <>
            {/* 后台钦点的那几款。一款都没填就整栏不出现，首页直接从下面那栏开始 */}
            <PickedSection games={data?.popular ?? []} curated={data?.popularCurated ?? false} />
            <PlatformsSection facets={data?.facets} />
            <RomLanguageLinks languages={data?.facets.romLanguages} className="container-x" />
            <LatestSection games={data?.newest ?? []} />
            <TogetherSection games={data?.multiplayer ?? []} />
            {/* 按游玩次数排的真榜，始终在，不受精选影响 */}
            <MostPlayedSection games={data?.hottest ?? []} />
            <ScoreBoardsSection boards={data?.scoreBoards ?? []} />
            <CollectionsSection
              collections={data?.collections ?? []}
              initialCollectionIds={data?.initialCollectionIds}
            />
            <GenreGridSection facets={data?.facets} genreSamples={data?.genreSamples} />
          </>
        )}
        <FaqSection links={data?.friendLinks ?? []} />
      </div>
    </div>
  )
}

/**
 * 首页一次要等热门、平台、最新等多组数据；先按真实横向轨道占住前三栏，
 * 用户往下滚时不会遇到大片空白，数据回来后卡片宽度和节奏也保持一致。
 */
function HomeDataSkeleton() {
  return (
    <div className="contents" aria-busy="true">
      {(['game', 'platform', 'wide'] as const).map((kind) => (
        <section key={kind} className="container-x" aria-hidden>
          <div className="mb-3 flex items-end justify-between gap-4">
            <div className="min-w-0 flex-1">
              <SkeletonBlock className="h-5 w-36" />
              <SkeletonBlock className="mt-2 h-3 w-56 max-w-[65vw]" />
            </div>
            <SkeletonBlock className="h-3 w-14" />
          </div>
          <div data-home-card-kind={kind} className="home-card-skeleton-track container-bleed flex gap-4 overflow-hidden pb-2">
            {Array.from({ length: kind === 'platform' ? 8 : 12 }, (_, i) => (
              <div
                key={i}
                className={kind === 'wide' ? 'w-64 shrink-0 sm:w-72' : kind === 'platform' ? 'w-52 shrink-0 sm:w-56' : 'w-56 shrink-0 sm:w-60'}
              >
                {kind === 'platform' ? (
                  <div className="h-44 rounded-card border border-line bg-surface p-4">
                    <SkeletonBlock className="h-12 w-12 rounded-xl" />
                    <SkeletonBlock className="mt-5 h-4 w-2/3" />
                    <SkeletonBlock className="mt-3 h-3 w-full" />
                    <SkeletonBlock className="mt-2 h-3 w-3/5" />
                  </div>
                ) : (
                  <GameCardSkeleton coverRatio={kind === 'wide' ? 'landscape' : 'square'} />
                )}
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  )
}
