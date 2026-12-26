/**
 * 「哪种格式用哪个引擎」的配置表 —— 想换引擎改这里就够了。
 *
 * 解析顺序（见 src/emulator/registry.ts）：
 *   1. 扩展名在下面的覆盖表里 → 直接用指定引擎
 *   2. 否则在「支持该扩展名」的引擎里挑 priority 最高的
 *   3. 再否则退回平台自己配置的引擎（src/data/platforms.ts 的 runtime 字段）
 *
 * 覆盖表只在该引擎 available() 为真时生效，否则自动往下走，不会把页面卡死。
 * NES 是例外：同为 `.nes`，mapper 支持范围也不同，必须走 registry.ts 的能力策略，
 * 不能在这里只凭扩展名写死成 jsnes。
 */
import type { RuntimeId } from '@/emulator/types'

export const EXT_RUNTIME_OVERRIDES: Record<string, RuntimeId> = {
  // Flash
  swf: 'ruffle',

  // 现代网页游戏直接加载自己的 HTML 入口；复杂游戏通常是部署好的完整站点，而非单文件。
  html: 'html5',
  htm: 'html5',

  // Java 手机游戏：需要自托管 J2ME 运行时，没配置时会自动跳过
  jar: 'j2me',
  jad: 'j2me',

  /*
    NDS 不再交给 webretro。自 2026-10-16 起已把 melonDS DS 1.4.0 编成 EmulatorJS 的
    自托管 `melondsds` 核心；这里若还强制 webretro，部署过 webretro 的机器反而会
    悄悄继续跑旧 melonDS，形成「同一站点两种核心」的灰度事故。
  */

  // DOS：js-dos（DOSBox 浏览器移植）比 EmulatorJS 的 dosbox_pure 核心启动快、兼容性好。
  // .zip / .exe / .com 没写在这里 —— 那几个扩展名别的平台也在用，
  // 靠 jsdos 的 supports(dos) + priority 去争，不能一刀切。
  jsdos: 'jsdos',
}

/**
 * 后台「模拟器核心」下拉里可选的核心（按平台）。
 *
 * 只影响 EmulatorJS 这一路（EJS_core），别的引擎不吃这个值。
 * 留空 = 用 src/data/platforms.ts 里该平台的默认核心。
 *
 * 街机是唯一真正需要逐款调的：「街机」在我们这儿是一个平台，
 * 在现实里却是好几套完全不同的硬件 ——
 *   - 拳皇、合金弹头、侍魂  → Neo Geo，fbneo
 *   - 街霸 2、恐龙快打      → CPS1/CPS2，fbalpha2012_cps1 / cps2
 *   - 更老或更杂的板子      → mame2003_plus 兼容面最广，但也最慢
 * 换核心往往比换 ROM 有用：每个核心认的 romset 版本不一样，
 * 报「缺文件」时先换核心试试。
 *
 * PS1 是第二个需要逐款调的：普通镜像仍优先轻量 PCSX，CHD 则用已验证的软件 Beetle——
 *   - pcsx_rearmed（EmulatorJS 的 psx 默认）：为手机而生，快、省内存，
 *     但 GTE 精度和一些特效是近似的，个别游戏会花屏或几何抖动。
 *   - mednafen_psx（Beetle 软件版）：为 CHD Range 关闭整盘预缓存，浏览器样例已进游戏；
 *     精度更高但比 PCSX 吃 CPU，不能给所有 ISO 一刀切。
 *   - mednafen_psx_hw（Beetle HW）：支持高清但此批核心的浏览器 CHD 路径会触发 WASM 陷阱；
 *     保留旧配置与非 CHD 用途，不再给 CHD 自动选择它。
 *
 * NDS 是第三个：默认已经硬切到 melonDS DS 1.4.0（`melondsds`）。它是继续维护的
 * 新核心，布局、触控和兼容性都比旧 `melonds` 完整；旧核心不再出现在下拉或资源目录。
 * 站点普通详情页没有 COOP/COEP，故自构建的是兼容所有页面的非 pthread 软件渲染版。
 * DeSmuME 两档仍保留作逐游戏兜底：某款游戏在新核心上跑不动时才单独切换。
 */
export const CORE_OPTIONS: Record<string, Array<{ id: string; label: string }>> = {
  arcade: [
    { id: 'fbneo', label: 'FBNeo（默认，Neo Geo / 拳皇首选）' },
    { id: 'fbneo-lowmem', label: 'FBNeo 低内存实验版（初始 72 MiB，按需增长）' },
    { id: 'fbalpha2012_cps1', label: 'FB Alpha CPS1（街霸 2 这类）' },
    { id: 'fbalpha2012_cps2', label: 'FB Alpha CPS2' },
    { id: 'mame2003_plus', label: 'MAME 2003-Plus（兼容面最广，较慢）' },
    { id: 'mame2003', label: 'MAME 2003' },
    // 当前版 MAME（libretro mame_current）：System 11/12、IGS027A 等 FBNeo / 旧 MAME 不覆盖的驱动。
    // 核心二进制由 scripts/build-mame-current-core.mjs
    // 在构建机上现编，产物 mame-current-wasm.data 丢进 public/emulatorjs/cores/ 即可。
    { id: 'mame-current', label: 'MAME 当前版（System 11/12、IGS027A；兼容面广但较慢）' },
  ],
  psx: [
    { id: 'psx', label: 'PCSX-ReARMed（默认，快、省内存，手机首选）' },
    { id: 'mednafen_psx', label: 'Beetle PSX 软件版（CHD 流式盘，已验证）' },
    { id: 'mednafen_psx_hw', label: 'Beetle PSX HW（更准、可高清，吃性能）' },
  ],
  nds: [
    { id: 'melondsds', label: 'melonDS DS 1.4.0（默认，持续维护）' },
    { id: 'desmume', label: 'DeSmuME（有帧跳 / 可调内部分辨率，跑不动时换它）' },
    { id: 'desmume2015', label: 'DeSmuME 2015（更老更轻，弱机兜底）' },
  ],
}

/** 某平台可选的核心列表；没配置的平台返回空数组（后台就不显示这一栏） */
export function coreOptionsFor(platform: string): Array<{ id: string; label: string }> {
  return CORE_OPTIONS[platform] ?? []
}

/**
 * 自构建或需要单独维护产物的核心：由 scripts/build-*.mjs 现编并放进
 * public/emulatorjs/cores/；FCEUmm 也在这里，因为站内版本额外导出 NES 主 RAM 读取接口。
 * test:ejs-cores 对它们跳过「引擎内建别名表」校验，改查实际产物。
 * 只要已经出现在后台下拉里就是对玩家的可用承诺：产物缺失必须阻断构建，
 * 不能只打一条线上根本没人看的警告后继续发布。
 */
export const MELONDSDS_VERSION = '1.4.0'

/*
  pcsx_rearmed-lowmem 不进后台下拉（它是 PS1 内存不足时的自动退路，见 src/emulator/psxLowmem.ts），
  但必须列在这里：npm run ejscores 会清空 cores/ 再复制，不在名单里的派生核心会被悄悄删掉。
*/
export const SELF_BUILT_CORES = new Set<string>(['mame-current', 'melondsds', 'mednafen_psx', 'fbneo-lowmem', 'fbneo-wofcn', 'fbneo-csilver', 'pcsx_rearmed-lowmem'])

/** 后台已承诺这些核心可用，缺任意一份产物都会让相应游戏无法启动。 */
export const REQUIRED_SELF_BUILT_CORES = new Set<string>(['mame-current', 'melondsds', 'mednafen_psx', 'fbneo-lowmem', 'fbneo-wofcn', 'fbneo-csilver', 'pcsx_rearmed-lowmem'])
