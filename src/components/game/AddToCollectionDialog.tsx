import { useCallback, useEffect, useRef, useState } from 'react'
import { addGameToCollection, myCollectionOptions, type CollectionOption } from '@/services/collections'
import { CollectionFormDialog } from './CollectionFormDialog'
import { Button } from '@/components/ui/Button'
import { useT, fmt } from '@/services/i18n'
import { cx } from '@/lib/format'

interface Props {
  gameSlug: string
  onClose: () => void
}

/**
 * 「把这款游戏加进哪个合集」。
 *
 * 一个合集都没有时直接显示新建表单 —— 让玩家先关掉这个弹窗、去别处建一个再回来加，
 * 是把我们的数据结构当成他的操作步骤。
 */
export function AddToCollectionDialog({ gameSlug, onClose }: Props) {
  const t = useT()
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const [list, setList] = useState<CollectionOption[] | null>(null)
  const [creating, setCreating] = useState(false)
  const [busyIds, setBusyIds] = useState<Set<number>>(new Set())
  /** 这一次弹窗里已经加进去的合集，用来把按钮换成「已加入」 */
  const [done, setDone] = useState<Set<number>>(new Set())
  const [error, setError] = useState<string | null>(null)

  const loadOptions = useCallback((signal?: AbortSignal) => {
    setError(null)
    return myCollectionOptions(signal)
      .then((r) => setList(r.items))
      .catch((e: unknown) => {
        if (!signal?.aborted) setError(e instanceof Error ? e.message : String(e))
      })
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void loadOptions(controller.signal)
    return () => controller.abort()
  }, [loadOptions])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !creating) onCloseRef.current()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [creating])

  // 一个都没有：直接进新建，省掉一次「先关掉再去建」的往返
  useEffect(() => {
    if (list && list.length === 0) setCreating(true)
  }, [list])

  const add = async (c: Pick<CollectionOption, 'id'>) => {
    setBusyIds((prev) => new Set(prev).add(c.id))
    setError(null)
    try {
      await addGameToCollection(c.id, gameSlug)
      setDone((prev) => new Set(prev).add(c.id))
    } catch (e) {
      setError(e instanceof Error ? e.message : t.collections.saveFailed)
    } finally {
      setBusyIds((prev) => {
        const next = new Set(prev)
        next.delete(c.id)
        return next
      })
    }
  }

  if (creating) {
    return (
      <CollectionFormDialog
        onClose={() => (list && list.length === 0 ? onClose() : setCreating(false))}
        onSaved={async (c) => {
          setCreating(false)
          setList((prev) => [
            { id: c.id, title: c.title, gameCount: c.gameCount },
            ...(prev ?? []).filter((item) => item.id !== c.id),
          ])
          // 新建之后顺手把这款游戏放进去 —— 玩家点「加入合集」的意图就是这个
          await add(c)
        }}
      />
    )
  }

  return (
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center overflow-y-auto bg-black/50 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="add-to-collection-title"
    >
      <div className="my-auto flex max-h-[calc(100vh-2rem)] w-full max-w-md flex-col rounded-2xl border border-line bg-surface p-5 shadow-2xl supports-[height:100dvh]:max-h-[calc(100dvh-2rem)]">
        <h2 id="add-to-collection-title" className="text-lg font-bold">{t.collections.addToTitle}</h2>

        {error && (
          <div className="mt-3 flex items-center justify-between gap-3 text-xs">
            <p className="text-live">{error}</p>
            {list === null && <Button variant="ghost" size="sm" onClick={() => void loadOptions()}>{t.common.retry}</Button>}
          </div>
        )}

        <div className="mt-4 max-h-72 min-h-10 flex-1 space-y-2 overflow-y-auto">
          {list === null ? (
            <div className="h-10 animate-pulse rounded-lg bg-surface-2" />
          ) : (
            list.map((c) => {
              const added = done.has(c.id)
              return (
                <div key={c.id} className="flex items-center justify-between gap-3 rounded-lg border border-line px-3 py-2">
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-semibold">{c.title}</span>
                    <span className="block text-[11px] text-muted">
                      {fmt(t.collections.gameCount, { n: String(c.gameCount) })}
                    </span>
                  </span>
                  <Button
                    size="sm"
                    variant={added ? 'primary' : 'secondary'}
                    disabled={added || busyIds.has(c.id)}
                    onClick={() => void add(c)}
                    className={cx('shrink-0')}
                  >
                    {added ? t.collections.added : t.collections.addTo}
                  </Button>
                </div>
              )
            })
          )}
        </div>

        <div className="mt-5 flex justify-between gap-2">
          <Button variant="ghost" size="sm" onClick={() => setCreating(true)}>
            ＋ {t.collections.create}
          </Button>
          <Button variant="secondary" size="sm" onClick={onClose}>
            {t.collections.cancel}
          </Button>
        </div>
      </div>
    </div>
  )
}
