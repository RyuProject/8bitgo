/** 游戏卡片上的紧凑好评率。 */
import { fmt, useT } from '@/services/i18n'
import { FEATURES } from '@/config/features'

export function RatingText({ rating, count, className }: { rating: number; count: number; className?: string }) {
  const t = useT()
  const value = Number(rating) || 0
  const votes = Number(count) || 0
  if (!FEATURES.ratings || votes <= 0) return null
  return (
    <span className={className} title={fmt(t.ratings.compactCount, { n: votes })}>
      <span aria-hidden>👍 </span>
      {Math.round(Math.max(0, Math.min(100, value)))}%
    </span>
  )
}
