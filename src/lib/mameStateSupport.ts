/**
 * 即时存档读回来会把游戏卡死的 MAME 街机 romset：对它们关掉存 / 读档，免得玩家一按 F4 就丢掉这一局。
 *
 * 《死亡之屋》（Model 2C）：MAME 0.289 的 MB86235 协处理器只把 `pr` 一组寄存器写进存档，PC、标志、栈等几十个
 * 状态都没存；主 CPU 与它之间的 FIFO 内容也没存。读档后协处理器停在错的位置，主 CPU 一直等它 ——
 * 2027-01-02 实测同一局存了马上读也卡死。核心的 supportsStates() 照样答「支持」，所以只能按名单关。
 * 修复要给核心补上这些字段并重编；换了新核心、实测读档后还能继续打，再从这里删掉。
 *
 * Model 2 的其它游戏在 MAME 里同样没标「支持存档」，但没有实测过，先不收进来。
 */
import { romsetFromKey } from '../../shared/mahjong-panel-sets.js'

export const MAME_STATE_BROKEN_SETS: readonly string[] = ['hotd', 'hotdo', 'hotdp']

const SETS = new Set(MAME_STATE_BROKEN_SETS)

export function isMameStateBroken(platform: string | undefined, core: string | null | undefined, romKeys: readonly (string | null | undefined)[]): boolean {
  return platform === 'arcade' && core === 'mame-current' && romKeys.some((key) => SETS.has(romsetFromKey(key)))
}
