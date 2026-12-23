import { useEffect, useState } from 'react'
import { decodeScore, selectScoreProfile } from '../../shared/score-profile.js'
import type { ScoreMemoryAccess } from '@/emulator/scoreMemory'
import { fetchScoreBoard, fetchScoreBoardConfigured } from './scoreBoard'

type Sample = { slug: string; memory: ScoreMemoryAccess; value: string }

/** 只有当前游戏与 ROM 有已配置的分数布局时才读取，读不到就隐藏建议。 */
export function useCommentScore(slug: string, memory: ScoreMemoryAccess | null): string | null {
  const [sample, setSample] = useState<Sample | null>(null)

  useEffect(() => {
    if (!memory) return
    const controller = new AbortController()
    let timeout = 0
    let interval = 0
    let attempts = 0
    const active = () => !controller.signal.aborted

    const start = async () => {
      try {
        if (!await fetchScoreBoardConfigured(slug) || !active()) return
        const tryHash = async () => {
          if (!active()) return
          const hash = await memory.romSha256(attempts > 0).catch(() => null)
          attempts += 1
          if (!active()) return
          if (!hash) {
            if (attempts < 10) timeout = window.setTimeout(() => void tryHash(), 2000)
            return
          }
          try {
            const board = await fetchScoreBoard(slug, hash, controller.signal)
            if (!active() || !board.supported || !board.layout) return
            const profile = selectScoreProfile([board.layout], { gameSlug: slug, platform: memory.platform, romSha256: hash })
            if (!profile) return
            const read = () => {
              if (!active()) return
              try {
                const score = decodeScore(memory.snapshot()?.[profile.region], profile)
                setSample((previous) => {
                  if (!score) return previous?.memory === memory ? null : previous
                  return previous?.slug === slug && previous.memory === memory && previous.value === score.value
                    ? previous : { slug, memory, value: score.value }
                })
              } catch {
                setSample((previous) => previous?.memory === memory ? null : previous)
              }
            }
            read()
            interval = window.setInterval(read, 2000)
          } catch {
            // 评论仍可正常使用，分数建议失败无需打断玩家。
          }
        }
        await tryHash()
      } catch {
        // 配置不可用时保留普通评论输入。
      }
    }
    void start()
    return () => {
      controller.abort()
      window.clearTimeout(timeout)
      window.clearInterval(interval)
    }
  }, [slug, memory])

  return sample?.slug === slug && sample.memory === memory ? sample.value : null
}
