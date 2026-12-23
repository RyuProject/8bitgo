import { useCallback, useEffect, useRef, useState } from 'react'
import { decodeScore, selectScoreProfile, type ScoreProfile } from '../../shared/score-profile.js'
import type { ScoreMemoryAccess } from '@/emulator/scoreMemory'
import { fetchScoreBoard, fetchScoreBoardConfigured } from './scoreBoard'
import { recordCommentScore, type CommentGameScore, type CommentScoreSession } from './commentScoreSession'
export type { CommentGameScore } from './commentScoreSession'

type ActiveScore = { slug: string; memory: ScoreMemoryAccess; romSha256: string; profile: ScoreProfile }
type Sample = { slug: string; memory: ScoreMemoryAccess; value: string }

/** 分数只来自当前游戏、当前 ROM 已匹配的布局；发表时再读一次，避免使用两秒前的显示值。 */
export function useCommentScore(slug: string, memory: ScoreMemoryAccess | null) {
  const [configuredSlug, setConfiguredSlug] = useState<string | null>(null)
  const [sample, setSample] = useState<Sample | null>(null)
  const current = useRef<ActiveScore | null>(null)
  const session = useRef<CommentScoreSession | null>(null)

  const readScore = useCallback((): CommentGameScore | null => {
    const active = current.current
    const last = session.current
    if (!active || active.slug !== slug || active.memory !== memory) {
      // 退出模拟器后仍可为刚才这一局发表评论，新会话不能沿用旧成绩。
      return !memory && last?.slug === slug ? { value: last.value, romSha256: last.romSha256 } : null
    }
    try {
      const score = decodeScore(active.memory.snapshot()?.[active.profile.region], active.profile)
      if (score) {
        session.current = recordCommentScore(last, { slug, memory: active.memory, romSha256: active.romSha256, value: score.value })
      }
    } catch {
      // 瞬时读不到时只保留本会话已经观察到的有效成绩。
    }
    const recorded = session.current
    return recorded?.slug === slug && recorded.memory === memory && recorded.romSha256 === active.romSha256
      ? { value: recorded.value, romSha256: recorded.romSha256 } : null
  }, [slug, memory])

  useEffect(() => {
    const controller = new AbortController()
    let timeout = 0
    let interval = 0
    let attempts = 0
    const active = () => !controller.signal.aborted
    if ((session.current && session.current.slug !== slug) || (memory && session.current?.memory !== memory)) {
      session.current = null
      setSample(null)
    }
    const start = async () => {
      try {
        if (!await fetchScoreBoardConfigured(slug) || !active()) return
        setConfiguredSlug(slug)
        if (!memory) return
        const tryHash = async () => {
          if (!active()) return
          const hash = await memory.romSha256(attempts > 0).catch(() => null)
          attempts += 1
          if (!active()) return
          if (!hash) {
            if (attempts < 10) timeout = window.setTimeout(() => void tryHash(), 2000)
            return
          }
          const board = await fetchScoreBoard(slug, hash, controller.signal)
          if (!active() || !board.supported || !board.layout) return
          const profile = selectScoreProfile([board.layout], { gameSlug: slug, platform: memory.platform, romSha256: hash })
          if (!profile) return
          current.current = { slug, memory, romSha256: hash, profile }
          const read = () => {
            if (!active()) return
            const score = readScore()
            setSample((previous) => {
              if (!score) return previous?.memory === memory ? null : previous
              return previous?.slug === slug && previous.memory === memory && previous.value === score.value
                ? previous : { slug, memory, value: score.value }
            })
          }
          read()
          interval = window.setInterval(read, 2000)
        }
        await tryHash()
      } catch {
        // 分数配置或读数暂不可用时，普通评论仍可使用。
      }
    }
    void start()
    return () => {
      controller.abort()
      window.clearTimeout(timeout)
      window.clearInterval(interval)
      if (current.current?.slug === slug && current.current.memory === memory) current.current = null
    }
  }, [slug, memory, readScore])

  return {
    configured: configuredSlug === slug,
    score: sample?.slug === slug && (sample.memory === memory || !memory) ? sample.value : null,
    readScore,
  }
}
