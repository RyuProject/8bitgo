import type { Game } from '@/types'

type TraceGame = Pick<Game, 'slug' | 'platform' | 'hidden' | 'roms' | 'rom'>

function sameRomBindings(saved: TraceGame, current: TraceGame): boolean {
  const savedRoms = JSON.stringify(Object.entries(saved.roms ?? {}).sort(([a], [b]) => a.localeCompare(b)))
  const currentRoms = JSON.stringify(Object.entries(current.roms ?? {}).sort(([a], [b]) => a.localeCompare(b)))
  return savedRoms === currentRoms && (saved.rom ?? '') === (current.rom ?? '')
}

/** 采样必须对应公开页实际使用的 ROM；未保存或下架状态下给出原因，避免采错版本。 */
export function nesScoreTraceUnavailableReason({
  savedGame,
  currentGame,
  currentSlug,
  personalLibrary,
}: {
  savedGame?: TraceGame
  currentGame: TraceGame
  currentSlug: string
  personalLibrary: boolean
}): string | null {
  if (!savedGame) return '先保存并上线游戏，采样工具才能读取正式页面使用的 ROM。'
  if (personalLibrary) return '个人库游戏没有公开详情页，无法读取正式 ROM。'
  if (savedGame.platform !== 'nes' || currentGame.platform !== 'nes') return '此入口只适用于 NES 游戏。'
  if (savedGame.hidden || currentGame.hidden) return '游戏下架时无法打开公开详情页；请先保存并上线。'
  if (currentSlug !== savedGame.slug) return '请先保存当前 slug，再为正式游戏页采样。'
  if (!sameRomBindings(savedGame, currentGame)) return 'ROM 有未保存的改动；请先保存，再采样正式 ROM。'
  return null
}
