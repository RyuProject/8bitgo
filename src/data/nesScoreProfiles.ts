import type { NesScoreProfile } from '@/emulator/nesScore'

/**
 * 经实机 / 游戏内画面核实的 NES 分数布局。
 *
 * 新增行必须同时确认游戏 slug、ROM 裸数据 SHA-256、RAM 偏移和编码；同一游戏的不同 ROM
 * 修订版各写一行。未知 ROM 不继承相邻版本，也不猜地址，以免把玩家 RAM 误报成分数。
 */
export const NES_SCORE_PROFILES: readonly NesScoreProfile[] = Object.freeze([
  {
    gameSlug: 'super-mario-bros',
    romSha256: '0285563ade3d4cab03231497eb05bb966e9f85ac857e1266fcdde51bb2b020d9',
    version: '本站英文版（PRG CRC32 5CF548D3）',
    byteOffsets: [0x7dd, 0x7de, 0x7df, 0x7e0, 0x7e1, 0x7e2],
    encoding: { kind: 'decimal-digits', byteOrder: 'big' },
    scoreMultiplier: 10,
  },
])
