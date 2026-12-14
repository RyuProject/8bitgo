import type { Game } from '@/types'
import { SCORE_PLATFORMS, type ScoreEncoding, type ScorePlatform, type ScoreRegion } from '../../shared/score-profile.js'

/**
 * 后台「分数识别」的展示与前置条件。地址按各平台玩家熟悉的写法显示：
 * NES $07DD、SNES $7E:0F34、GBA 0x03001234；街机没有固定内存地址，只能写存档里的偏移。
 */
export function formatScoreAddress(region: ScoreRegion, offsets: readonly number[]): string {
  if (!offsets.length) return '地址未知'
  const one = (offset: number) => {
    switch (region) {
      case 'ram':
        return `$${offset.toString(16).toUpperCase().padStart(4, '0')}`
      case 'wram': {
        const bank = offset >= 0x10000 ? '7F' : '7E'
        return `$${bank}:${(offset & 0xffff).toString(16).toUpperCase().padStart(4, '0')}`
      }
      case 'iwram':
        return `0x${(0x03000000 + offset).toString(16).toUpperCase()}`
      case 'ewram':
        return `0x${(0x02000000 + offset).toString(16).toUpperCase()}`
      default:
        return `+0x${offset.toString(16).toUpperCase()}`
    }
  }
  const first = offsets[0]
  const last = offsets[offsets.length - 1]
  const contiguous = offsets.every((offset, index) => offset === first + index)
  const body = contiguous && offsets.length > 1 ? `${one(first)}–${one(last)}` : offsets.map(one).join(', ')
  return region === 'state' ? `即时存档 ${body}` : body
}

export function describeScoreEncoding(encoding: ScoreEncoding, multiplier = 1): string {
  const order = 'byteOrder' in encoding ? (encoding.byteOrder === 'little' ? '小端' : '大端') : ''
  const name = encoding.kind === 'binary'
    ? `二进制（${order}）`
    : encoding.kind === 'packed-bcd'
      ? `压缩 BCD（${order}，${encoding.nibbleOrder === 'low-first' ? '低半字节在前' : '高半字节在前'}）`
      : encoding.kind === 'decimal-digits'
        ? `每字节一位数字（${order}）`
        : 'ASCII 数字'
  return multiplier > 1 ? `${name} × ${multiplier}` : name
}

export const SCORE_PLATFORM_LABEL: Record<ScorePlatform, string> = {
  nes: 'NES',
  snes: 'SNES',
  gba: 'GBA',
  arcade: '街机',
}

export function isScorePlatform(platform: string | undefined): platform is ScorePlatform {
  return Boolean(platform && (SCORE_PLATFORMS as readonly string[]).includes(platform))
}

type ScoreGame = Pick<Game, 'slug' | 'platform' | 'roms' | 'rom'>

function sameRomBindings(saved: ScoreGame, current: ScoreGame): boolean {
  const sorted = (roms: ScoreGame['roms']) => JSON.stringify(Object.entries(roms ?? {}).sort(([a], [b]) => a.localeCompare(b)))
  return sorted(saved.roms) === sorted(current.roms) && (saved.rom ?? '') === (current.rom ?? '')
}

/**
 * 识别时跑的必须是这款游戏保存在库里的 ROM：识别结果按 ROM 指纹存，用没保存的文件识别
 * 等于给一个玩家永远拿不到的版本配地址。
 */
export function scoreWorkbenchUnavailableReason({
  savedGame,
  currentGame,
  currentSlug,
  personalLibrary,
}: {
  savedGame?: ScoreGame
  currentGame: ScoreGame
  currentSlug: string
  personalLibrary: boolean
}): string | null {
  if (personalLibrary) return '个人库的游戏没有公开排行榜，不能配置分数识别。'
  if (!savedGame) return '先保存游戏，再识别分数。'
  if (!isScorePlatform(savedGame.platform) || savedGame.platform !== currentGame.platform) {
    return `分数识别只支持 ${SCORE_PLATFORMS.map((platform) => SCORE_PLATFORM_LABEL[platform]).join(' / ')}；改了平台请先保存。`
  }
  if (currentSlug !== savedGame.slug) return 'slug 有未保存的改动，请先保存。'
  if (!sameRomBindings(savedGame, currentGame)) return 'ROM 有未保存的改动，请先保存，识别要用玩家实际拿到的那份。'
  return null
}
