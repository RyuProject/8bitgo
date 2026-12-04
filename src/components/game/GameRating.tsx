/**
 * 游戏的好评/差评摘要和投票入口。
 * 百分比与排序都按好评票数 / 总票数计算；保留在数据库里的旧身份权重不参与展示，
 * 避免用户看到的比例和实际人数对不上。
 */
import { useEffect, useRef, useState } from 'react'
import type { RatingSummary, RatingVote } from '@/types'
import { fmt, useT } from '@/services/i18n'
import { getLang } from '@/services/lang'
import { clearRating, fetchRating, ratingsAvailable, submitRating, subscribeRating } from '@/services/ratings'
import { cx } from '@/lib/format'
import { SkeletonBlock } from '@/components/ui/PageSkeleton'

function ThumbIcon({ down = false }: { down?: boolean }) {
  return (
    <svg viewBox="0 0 24 24" className={cx('h-[18px] w-[18px]', down && 'rotate-180')} fill="none" aria-hidden="true">
      <path d="M7.5 10.5v10H4.8a1.8 1.8 0 0 1-1.8-1.8v-6.4a1.8 1.8 0 0 1 1.8-1.8h2.7Zm0 0 4.3-7.2c.7-1.1 2.4-.6 2.3.7l-.5 5.2h5.1a2 2 0 0 1 1.9 2.6l-2.1 7.1a2.2 2.2 0 0 1-2.1 1.6H7.5" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  )
}

function useRating(gameSlug: string) {
  const [data, setData] = useState<RatingSummary | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let active = true
    setData(null)
    setLoading(true)
    const unsubscribe = subscribeRating(gameSlug, (next) => {
      if (active) {
        setData(next)
        setLoading(false)
      }
    })
    void fetchRating(gameSlug).then((next) => {
      if (active) setData(next)
    }).catch(() => {
      if (active) setData(null)
    }).finally(() => {
      if (active) setLoading(false)
    })
    return () => {
      active = false
      unsubscribe()
    }
  }, [gameSlug])

  return { data, setData, loading }
}

/** 标题旁的紧凑好评率。 */
export function GameRatingBadge({ gameSlug }: { gameSlug: string }) {
  const t = useT()
  const r = t.ratings
  const { data } = useRating(gameSlug)

  if (!ratingsAvailable() || !data) return null
  const percent = data.positivePercent == null ? '—' : `${data.positivePercent}%`

  return (
    <div
      className="inline-flex shrink-0 items-center gap-3 rounded-xl border border-line bg-surface px-3 py-2"
      aria-label={`${percent}${r.likePercent}, ${fmt(r.compactCount, { n: data.count.toLocaleString(getLang()) })}`}
    >
      <span className="grid h-12 w-12 place-items-center rounded-xl bg-brand text-2xl font-black leading-none text-black">
        {percent}
      </span>
      <span className="min-w-0">
        <span className="block whitespace-nowrap text-sm font-bold leading-5">{r.likePercent}</span>
        <span className="block whitespace-nowrap text-xs leading-4 text-muted">
          {fmt(r.compactCount, { n: data.count.toLocaleString(getLang()) })}
        </span>
      </span>
    </div>
  )
}

/** 详情页右栏展示好评率和用户评论中累计的标签。 */
export function GameRating({ gameSlug }: { gameSlug: string; variant?: 'default' | 'card' }) {
  const t = useT()
  const r = t.ratings
  const { data, loading } = useRating(gameSlug)
  const showLoading = loading && ratingsAvailable()
  const available = ratingsAvailable() && Boolean(data)

  return (
    <section className="px-[18px] pb-5 pt-[15px]" aria-label={r.cardTitle} aria-busy={showLoading || undefined}>
      <h2 className="text-base font-semibold leading-[21px] tracking-[-0.31px] text-[#40485b]">{r.cardTitle}</h2>
      <div className="mt-4 flex items-center gap-3">
        {showLoading ? (
          <SkeletonBlock className="h-[60px] w-[77px] shrink-0 rounded-[15px]" />
        ) : (
          <span
            className={cx(
              'grid h-[60px] min-w-[77px] shrink-0 place-items-center rounded-[15px] px-[13px] text-2xl font-semibold leading-[21px] tracking-[-0.31px] tabular-nums',
              data?.positivePercent == null ? 'bg-[#f2f4f8] text-[#858891]' : 'bg-[#f44527] text-white',
            )}
          >
            {data?.positivePercent == null ? '—' : `${data.positivePercent}%`}
          </span>
        )}
        <div className="min-w-0 text-base font-semibold leading-[21px] tracking-[-0.31px]">
          {showLoading ? (
            <>
              <SkeletonBlock className="h-4 w-24" />
              <SkeletonBlock className="mt-1.5 h-4 w-14" />
            </>
          ) : !available ? (
            <p className="text-sm font-normal text-[#858891]">{r.unavailable}</p>
          ) : (
            <>
              <p className="text-[#40485b]">{data?.count ? r.likeThis : r.none}</p>
              <p className="text-[#858891]">
                {data?.count ? fmt(r.compactCount, { n: data.count.toLocaleString(getLang()) }) : r.beFirst}
              </p>
            </>
          )}
        </div>
      </div>

      {available && Boolean(data?.tags.length) && (
        <div className="mt-4 flex flex-wrap gap-2" aria-label={r.tagsTitle}>
          {data!.tags.map(({ tag, count }) => (
            <span
              key={tag}
              title={fmt(r.tagCount, { n: count })}
              className="inline-flex min-h-[28px] items-center gap-1.5 rounded-[10px] border border-[#dfe4ea] bg-[#f2f4f8] px-2.5 py-1 text-sm leading-5 text-[#40485b]"
            >
              <span>{tag}</span>
              <span className="rounded-full bg-[#dfe4ea] px-1.5 text-xs leading-[18px] text-[#858891]">{count}</span>
            </span>
          ))}
        </div>
      )}
    </section>
  )
}

/** 投票按钮放在游戏评论输入框下，与发表评论动作同一行。 */
export function GameRatingActions({ gameSlug }: { gameSlug: string }) {
  const t = useT()
  const r = t.ratings
  const { data, setData } = useRating(gameSlug)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const slugRef = useRef(gameSlug)
  slugRef.current = gameSlug

  useEffect(() => {
    setBusy(false)
    setError('')
  }, [gameSlug])

  const pick = async (vote: RatingVote) => {
    if (busy || !data) return
    const before = data
    const slug = gameSlug
    const mine = data.mine?.vote ?? null
    const nextVote = mine === vote ? null : vote
    const positiveCount = data.positiveCount - (mine === 'good' ? 1 : 0) + (nextVote === 'good' ? 1 : 0)
    const negativeCount = data.negativeCount - (mine === 'bad' ? 1 : 0) + (nextVote === 'bad' ? 1 : 0)
    const count = positiveCount + negativeCount
    setData({
      ...data,
      count,
      positiveCount,
      negativeCount,
      positivePercent: count ? Math.round((positiveCount / count) * 100) : null,
      distribution: { 1: negativeCount, 2: 0, 3: 0, 4: 0, 5: positiveCount },
      mine: nextVote ? { vote: nextVote, score: nextVote === 'good' ? 5 : 1, weight: data.mine?.weight ?? 1, anonymous: data.mine?.anonymous ?? false } : null,
    })
    setBusy(true)
    setError('')
    try {
      const next = nextVote ? await submitRating(slug, nextVote) : await clearRating(slug)
      if (slugRef.current === slug) setData(next)
    } catch (e) {
      if (slugRef.current === slug) {
        setData(before)
        setError(e instanceof Error ? e.message : r.failed)
      }
    } finally {
      if (slugRef.current === slug) setBusy(false)
    }
  }

  if (!ratingsAvailable() || !data) return null
  const mine = data.mine?.vote
  const buttonClass = 'inline-flex h-9 min-w-10 items-center justify-center gap-1.5 rounded-lg px-2 text-sm transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40 disabled:cursor-wait disabled:opacity-50'
  return (
    <div className="flex min-w-0 flex-col items-start" title={busy ? r.saving : undefined}>
      <div className="flex items-center gap-1">
        <button
          type="button"
          disabled={busy}
          aria-label={r.good}
          aria-pressed={mine === 'good'}
          onClick={() => void pick('good')}
          className={cx(buttonClass, mine === 'good' ? 'bg-[#eaf6ed] text-[#25864a]' : 'text-[#858891] hover:bg-[#f2f4f8] hover:text-[#25864a]')}
        >
          <ThumbIcon />
          <span className="tabular-nums">{data.positiveCount}</span>
        </button>
        <button
          type="button"
          disabled={busy}
          aria-label={r.bad}
          aria-pressed={mine === 'bad'}
          onClick={() => void pick('bad')}
          className={cx(buttonClass, mine === 'bad' ? 'bg-[#fff0ed] text-[#d64b37]' : 'text-[#858891] hover:bg-[#f2f4f8] hover:text-[#d64b37]')}
        >
          <ThumbIcon down />
          <span className="tabular-nums">{data.negativeCount}</span>
        </button>
      </div>
      {error && <span className="mt-1 max-w-[160px] text-[11px] leading-4 text-live" role="alert">{error}</span>}
    </div>
  )
}
