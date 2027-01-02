import { romsetFromKey } from './mahjong-panel-sets.js'

/**
 * 用光枪玩的 MAME 街机 romset（MAME 0.289 的 sega/model2.cpp，端口是 IPT_LIGHTGUN_X / Y、
 * 扳机是 IPT_BUTTON1、对准画面最外圈 5% 开枪算「打屏幕外」即换弹）。
 *
 * 加新 set 前对源码核这三条：不满足「边缘开枪 = 换弹」的板子，播放器的换弹键会白开一枪。
 * 只对 mame-current 有意义（FBNeo 没有 Model 2）。
 */
/** @type {readonly string[]} */
export const MAME_LIGHTGUN_SETS = Object.freeze(['hotd', 'hotdo', 'hotdp', 'vcop', 'vcopa', 'vcop2'])

const SETS = new Set(MAME_LIGHTGUN_SETS)

/** @param {string | null | undefined} romset 短名或带路径 / 扩展名的文件名 */
export function isLightgunRomset(romset) {
  return SETS.has(romsetFromKey(romset))
}
