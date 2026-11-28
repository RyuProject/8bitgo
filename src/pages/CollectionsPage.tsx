import { useCallback, useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import type { CollectionPage } from '@/types'
import { listCollections } from '@/services/collections'
import { usePageData, type CollectionsData } from '@/services/pageData'
import { CollectionCard } from '@/components/game/CollectionCard'
import { CollectionFormDialog } from '@/components/game/CollectionFormDialog'
import { SectionHeader } from '@/components/ui/SectionHeader'
import { Pagination } from '@/components/ui/Pagination'
import { Button } from '@/components/ui/Button'
import { useSeo } from '@/services/seo'
import { useT } from '@/services/i18n'
import { useCurrentUser } from '@/services/auth'
import { openAuthModal } from '@/services/authModal'

const PAGE_SIZE = 24
const MAX_PAGE = 500

/**
 * /collections —— 全站合集列表。
 *
 * 和平台页 / 类型页（CollectionPage.tsx，名字撞了但那是另一回事：那边是
 * 「NES 游戏」「射击游戏」这种 SEO 落地页）没有关系，这里是**用户自己建的**清单。
 */
export function CollectionsPage() {
  const t = useT()
  const user = useCurrentUser()
  const [params, setParams] = useSearchParams()
  const rawPage = Number(params.get('page'))
  const page = Number.isFinite(rawPage) ? Math.min(MAX_PAGE, Math.max(1, Math.trunc(rawPage) || 1)) : 1

  const state = usePageData<CollectionsData>('/collections', { page }, 'collections')
  /** 新建后只覆盖当前页；正常首屏与翻页始终以统一的 SSR / page API 数据为准。 */
  const [refreshed, setRefreshed] = useState<CollectionPage | null>(null)
  const [refreshError, setRefreshError] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const refreshController = useRef<AbortController | null>(null)

  // URL 翻页时旧的手动刷新结果已经不属于当前页，不能盖住 usePageData 的新数据。
  useEffect(() => {
    refreshController.current?.abort()
    refreshController.current = null
    setRefreshed(null)
    setRefreshError(null)
    return () => {
      refreshController.current?.abort()
      refreshController.current = null
    }
  }, [page])

  const refresh = useCallback(() => {
    refreshController.current?.abort()
    const controller = new AbortController()
    refreshController.current = controller
    setRefreshError(null)
    return listCollections(page, PAGE_SIZE, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setRefreshed(data)
      })
      .catch((e: unknown) => {
        if (!controller.signal.aborted) setRefreshError(e instanceof Error ? e.message : String(e))
      })
      .finally(() => {
        if (refreshController.current === controller) refreshController.current = null
      })
  }, [page])

  const list = refreshed ?? state.data?.list
  const items = list?.items ?? []
  const total = list?.total ?? 0
  const loading = !list && state.status === 'loading'
  const error = refreshError ?? (state.status === 'error' ? state.error : null)

  useSeo({
    title: t.collections.title,
    /*
      ⚠️ 别用 t.collections.subtitle 当描述：那句是页面上那行小标题（简体中文只有 11 个字），
      Bing Webmaster 2026-09-11 报「Meta descriptions … are too short」就是这儿。
      SEO 描述和界面文案是两件事，各写各的。
    */
    description: t.seo.collections,
    canonicalPath: page > 1 ? `/collections?page=${page}` : '/collections',
  })

  return (
    <div className="container-x py-6 sm:py-8">
      <SectionHeader
        title={t.collections.title}
        subtitle={t.collections.subtitle}
        icon="📚"
        as="h1"
        actions={
          <Button
            size="sm"
            onClick={() => (user ? setCreating(true) : openAuthModal())}
          >
            ＋ {t.collections.create}
          </Button>
        }
      />

      {error && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-line bg-surface px-4 py-3 text-sm" role="alert">
          <p className="text-live">{error}</p>
          {refreshError ? (
            <Button variant="secondary" size="sm" onClick={() => void refresh()}>{t.common.retry}</Button>
          ) : state.status === 'error' && state.retry ? (
            <Button variant="secondary" size="sm" onClick={state.retry}>{t.common.retry}</Button>
          ) : null}
        </div>
      )}

      {/* 骨架用和真卡片同样的格子，数据回来时不会整页跳动 */}
      {loading ? (
        <div className="adaptive-entity-grid">
          {Array.from({ length: 8 }, (_, i) => (
            <div key={i} className="overflow-hidden rounded-card border border-line bg-surface">
              <div className="aspect-square w-full animate-pulse bg-surface-2" />
              <div className="space-y-2 p-3">
                <div className="h-4 w-2/3 animate-pulse rounded bg-surface-2" />
                <div className="h-3 w-1/2 animate-pulse rounded bg-surface-2" />
              </div>
            </div>
          ))}
        </div>
      ) : items.length === 0 ? (
        <p className="rounded-card border border-line bg-surface px-4 py-8 text-center text-sm text-muted">
          {t.collections.empty}
        </p>
      ) : (
        <div className="adaptive-entity-grid">
          {items.map((c, i) => (
            <CollectionCard key={c.id} collection={c} eager={i < 4} priority={i === 0} />
          ))}
        </div>
      )}

      {total > PAGE_SIZE && (
        <Pagination
          page={page}
          totalPages={Math.ceil(total / PAGE_SIZE)}
          onChange={(next) => {
            const p = new URLSearchParams(params)
            if (next <= 1) p.delete('page')
            else p.set('page', String(next))
            setParams(p)
          }}
          hrefFor={(next) => (next > 1 ? `/collections?page=${next}` : '/collections')}
        />
      )}

      {creating && (
        <CollectionFormDialog
          onClose={() => setCreating(false)}
          onSaved={() => {
            setCreating(false)
            void refresh()
          }}
        />
      )}
    </div>
  )
}
