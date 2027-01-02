/**
 * PS1 多盘组「从指定光盘启动」。
 *
 * 核心换盘后约 2 秒内仍报告光驱盖打开，且按真实时间计算。这段时间里重置，BIOS 会当成没有光盘，
 * 停在 PS1 自带的主菜单（2027-01-02《生化危机 2》实测），所以必须等合盖之后再重置。
 * 等待期间暂停旧游戏：它已经拿到另一张盘，继续跑只会拿错误的数据读盘、抢带宽。
 */
export const PSX_LID_CLOSE_MS = 3200

export interface PsxDiscBootDeps {
  /** 重置前把记忆卡刷进浏览器存档，记忆卡本身留在核心内存里，两张盘共用。 */
  flushSaves: () => void
  pause: () => void
  play: () => void
  currentDisc: () => number
  selectDisc: (index: number) => boolean
  restart: () => void
  isAlive: () => boolean
  wait?: (ms: number) => Promise<void>
}

/** 成功重置返回 true；换盘失败时恢复原游戏并返回 false，不重置。 */
export async function bootPsxDisc(index: number, deps: PsxDiscBootDeps): Promise<boolean> {
  if (!deps.isAlive()) return false
  const wait = deps.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  deps.flushSaves()
  deps.pause()
  try {
    // 目标就是当前盘时光驱没开过，不用等。
    if (deps.currentDisc() !== index) {
      if (!deps.selectDisc(index)) return false
      await wait(PSX_LID_CLOSE_MS)
      if (!deps.isAlive()) return false
    }
    deps.restart()
    return true
  } finally {
    if (deps.isAlive()) deps.play()
  }
}

/** 每张盘都能独立启动的游戏：换盘菜单直接从所选光盘启动，并显示各盘内容。 */
const STANDALONE_DISC_SETS: Record<string, readonly ('discNameLeon' | 'discNameClaire')[]> = {
  // 美版第 1 张 SLUS-00421 是里昂篇，第 2 张 SLUS-00592 是克莱尔篇，通关后换另一张读档玩里篇。
  'resident-evil-2': ['discNameLeon', 'discNameClaire'],
}

/** 盘数对不上说明绑定的不是已核对的那套光盘，按普通多盘游戏处理。 */
export function standaloneDiscNames(slug: string | undefined, count: number) {
  const names = slug && Object.hasOwn(STANDALONE_DISC_SETS, slug) ? STANDALONE_DISC_SETS[slug] : undefined
  return names?.length === count ? names : undefined
}
