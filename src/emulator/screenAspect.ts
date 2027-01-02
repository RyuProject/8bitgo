import type { PlatformId } from '@/types'
import { isDualScreen } from './dualScreen'
import { usableVideoSize } from './videoTuning'

/**
 * 各平台画面的原生宽高比，只在**移动端**用来决定播放器画面区的高度。
 *
 * 为什么需要它：桌面端播放器是一个 16:9 的框，工具栏是框里的最后一行 ——
 * 屏幕宽的时候 16:9 足够高，让出一行工具栏没什么感觉。手机上完全不成立：
 * 390pt 宽的屏幕，16:9 只有 200pt 高，工具栏一占就剩不到 80pt 给画面，
 * 红白机的游戏窗口小到几乎看不见（用户实测截图）。
 *
 * 所以移动端改成「画面自己占一个按原生比例的框，工具栏排在框下面」。
 * 比例按平台给，不再一律 16:9 —— 引擎无论如何都会在容器里保持自己的比例居中，
 * 容器比内容宽只是两侧多出黑边、画面大小不变；而容器比内容**矮**才是真的把画面压小。
 * 所以这里宁可给得偏高一点：4:3 的游戏放进 4:3 的框，比放进 16:9 的框高出三分之一。
 *
 * ⚠️ 值必须写成完整的 Tailwind 类名字面量。Tailwind 是扫源码文本生成 CSS 的，
 * 拼接出来的类名（`aspect-[${x}]`）不会被扫到，上线后是**没有这条 CSS** 的。
 */
const MOBILE_ASPECT: Partial<Record<PlatformId, string>> = {
  // 主机与街机基本都是 4:3（CRT 年代的显示比例，不是像素比例）
  nes: 'aspect-[4/3]',
  snes: 'aspect-[4/3]',
  n64: 'aspect-[4/3]',
  psx: 'aspect-[4/3]',
  ps2: 'aspect-[4/3]',
  gamecube: 'aspect-[4/3]',
  wii: 'aspect-[4/3]',
  segaMD: 'aspect-[4/3]',
  segaMS: 'aspect-[4/3]',
  segaCD: 'aspect-[4/3]',
  sega32x: 'aspect-[4/3]',
  pce: 'aspect-[4/3]',
  atari2600: 'aspect-[4/3]',
  atari5200: 'aspect-[4/3]',
  atari7800: 'aspect-[4/3]',
  c64: 'aspect-[4/3]',
  amiga: 'aspect-[4/3]',
  arcade: 'aspect-[4/3]',
  dos: 'aspect-[4/3]',
  // Flash 时代的网页游戏多数也是 4:3；真是宽屏的那些只会多出上下黑边，画面不缩小
  flash: 'aspect-[4/3]',
  // 掌机各有各的屏
  gb: 'aspect-[10/9]', // 160×144
  gbc: 'aspect-[10/9]',
  segaGG: 'aspect-[10/9]', // 160×144
  gba: 'aspect-[3/2]', // 240×160
  ngp: 'aspect-[20/19]', // 160×152
  lynx: 'aspect-[80/51]', // 160×102
  ws: 'aspect-[14/9]', // 224×144
  // 双屏上下叠着，是竖的 —— 给 16:9 的话上下两块屏会被压成两条。
  // 256×(192+192) = 256×384 = 2/3。以前写的 3/4 比原生**更矮**，
  // 恰好违反上面那条「宁可偏高不可偏矮」：画面被按高度缩掉约 11%，
  // 两侧多出黑边，本来就小的下屏触摸区更难点。
  nds: 'aspect-[2/3]',
  // J2ME 手机游戏，竖屏 240×320 居多
  java: 'aspect-[3/4]',
  // 现代网页游戏就是宽屏
  html5: 'aspect-video',
}

/**
 * 实测比例 → Tailwind 字面量的阶梯。**降序**，每一档的 min 就是那个类名的真实比例。
 *
 * 为什么 min 必须等于类名自己的比例、而不是一个稍小的整数：查表是**向下取**的
 * （见 aspectClass），取到的那一档必须不比内容更宽。差一点就反了 ——
 * 比方说给 aspect-video 配 min:1.7，内容比例 1.72 会落到 16:9（1.778）这一档，
 * 容器比内容宽，画面就按高度缩了。这正是这个文件开头那条「宁可偏高不可偏矮」
 * 想避免的事，只是这次错在取整方向上。
 *
 * ⚠️ 值必须是完整的类名字面量，理由同 MOBILE_ASPECT（Tailwind 扫源码文本）。
 */
const ASPECT_LADDER: readonly { readonly min: number; readonly cls: string }[] = [
  { min: 8 / 3, cls: 'aspect-[8/3]' },
  { min: 16 / 9, cls: 'aspect-video' },
  { min: 3 / 2, cls: 'aspect-[3/2]' },
  { min: 4 / 3, cls: 'aspect-[4/3]' },
  { min: 10 / 9, cls: 'aspect-[10/9]' },
  { min: 1, cls: 'aspect-square' },
  { min: 3 / 4, cls: 'aspect-[3/4]' },
  { min: 2 / 3, cls: 'aspect-[2/3]' },
  { min: 0, cls: 'aspect-[1/2]' },
]

/**
 * 把一个实测比例落到最近的、**不比它更宽**的那一档类名。
 *
 * 容器宽度是页面定的、高度由 aspect-ratio 算出来。所以：
 *   容器比内容窄（比例更小）→ 内容按宽度铺满，上下多黑边，**画面尺寸一点不损失**
 *   容器比内容宽（比例更大）→ 内容按高度缩，两侧黑边，**画面真的变小了**
 * 两种偏差不对称，所以一律向「更竖」的那一档取。
 */
export function aspectClass(ratio: number): string {
  const r = Number(ratio)
  if (!Number.isFinite(r) || r <= 0) return 'aspect-video'
  for (const step of ASPECT_LADDER) if (r >= step.min) return step.cls
  return 'aspect-video'
}

/**
 * 移动端画面区该用的 aspect 类名。认不出的平台按 16:9 处理 ——
 * 那是最保守的选择：只可能偏矮，不会把页面撑得离谱。
 *
 * `geometry` 是画布的**实测**尺寸（核心的 av_info 几何，见 adapters/emulatorjs.ts
 * 的 reportGeometry）。只有双屏机型才认它：那一类的画面比例会随玩家换布局在
 * 2:3（上下叠）、8:3（并排）、4:3（单屏）之间跳，查表给不出。
 *
 * 其余平台**故意继续查表**：MOBILE_ASPECT 里写的是 CRT 年代的**显示**比例
 * （红白机 4:3），而画布的像素尺寸是 256×224（10:9）—— 拿实测值去顶，
 * 会把所有主机平台的框悄悄改矮一档。NDS 两块屏都是方像素（每屏 256×192 = 4:3），
 * 实测和显示比例一致，才敢这么用。
 */
export function mobileScreenAspect(platform: PlatformId, geometry?: { width: number; height: number } | null): string {
  if (isDualScreen(platform) && geometry && geometry.width > 0 && geometry.height > 0) {
    return aspectClass(geometry.width / geometry.height)
  }
  /*
    竖版街机（1942、怒首领蜂、雷电……）：CRT 是竖着装的，显示比例是 3:4。核心报的几何高大于宽
    （FBNeo / MAME 都会按 ROT90/270 旋转后上报）。以前一律 4:3 的横框，竖版画面只用到约 56% 的宽度。
    只认「竖」这一个事实，不拿像素比例去顶显示比例（理由见上面的注释）。
  */
  if (platform === 'arcade' && geometry && geometry.width > 0 && geometry.height > geometry.width) {
    return 'aspect-[3/4]'
  }
  return MOBILE_ASPECT[platform] ?? 'aspect-video'
}

/**
 * 桌面端播放器外框该用的 aspect 类名。**默认就是全站那个 16:9**，
 * 所以调用方直接用它顶掉写死的 `sm:aspect-video`，不要两个类名一起挂 ——
 * 同为 aspect-ratio 的两条规则谁赢取决于 Tailwind 生成的先后，那是碰运气。
 *
 * 桌面端跟移动端不是一回事：这个框的宽度是版面给的一整行，16:9 已经足够高，
 * 全站统一也让详情页的高度可预测。只有一种情况值得破例 —— 双屏机型选了
 * 上下叠：2:3 的画面在 16:9 的框里只能用到三分之一的宽度（960 的框里画面
 * 只有 360 宽）。放到 4:3 就是 480×720，线性大三分之一。
 *
 * 为什么**只放到 4:3、不按实测值一路给到 2:3**：那会是一个 960×1440 的播放器，
 * 一屏装不下，玩家得滚动着玩，比黑边糟得多。这里是刻意的取舍，不是漏了 ——
 * 想要满比例的人可以进全屏（全屏那条路不走这个函数）。
 */
export function desktopScreenAspect(platform: PlatformId, geometry?: { width: number; height: number } | null): string {
  if (!isDualScreen(platform) || !geometry || geometry.width <= 0 || geometry.height <= 0) return 'sm:aspect-video'
  const ratio = geometry.width / geometry.height
  // 比 16:9 还宽（并排布局 8:3）→ 16:9 里画面宽度已经铺满，再改只是白占页面高度
  if (ratio >= 16 / 9) return 'sm:aspect-video'
  if (ratio >= 3 / 2) return 'sm:aspect-[3/2]'
  return 'sm:aspect-[4/3]'
}

/**
 * 游戏详情页（2026-11 新版设计稿）舞台：中等宽度沿用 2:1；设计稿桌面外框为 1144×564，
 * 边框四边各占 1px，因此内层比例按 1142×562，
 * 比 16:9 矮约 11%，让标题和资料在常见 1440×900 屏上露出首屏。
 * 桌面窄列仍保留至少 23rem 高度：视口已进入桌面断点、但侧栏或抽屉挤窄内容列时，
 * 封面、标题、就绪提示和开始按钮的总高度会超过窄列按 2:1 算出的舞台高度；
 * 外框会裁掉底部按钮。最小高度只在舞台不足 23rem 时生效，不改变设计稿的常规尺寸。
 *
 * 只改「默认那一档」：双屏机型上下叠时 desktopScreenAspect 给的 3:2 / 4:3 原样保留 ——
 * 2:3 的画面放进 2:1 的框只剩四分之一宽，那是比黑边更糟的取舍（理由同上面那段）。
 * 画面本身照旧 object-fit: contain，多出来的只是左右黑边；全屏 / 沉浸不走这里。
 *
 * ⚠️ 返回值必须是完整类名字面量（Tailwind 扫源码文本），别拼字符串。
 */
export const DETAIL_PAGE_STAGE_ASPECT = 'sm:aspect-[2/1] xl:aspect-[571/281] lg:min-h-[23rem]'

export function detailPageScreenAspect(platform: PlatformId, geometry?: { width: number; height: number } | null): string {
  const base = desktopScreenAspect(platform, geometry)
  return base === 'sm:aspect-video' ? DETAIL_PAGE_STAGE_ASPECT : base
}

/* ---------------- 详情页 16:9 舞台的高度上限 ---------------- */

/**
 * 为什么是**限高**而不是限宽（2026-09-07 改，站长拿红线标了要对齐）。
 *
 * 原来的做法是给那个 16:9 的框设宽度上限（`max-w = (100dvh - 10rem) * 16/9`）再居中，
 * 为的是矮屏（1280×720 的笔记本）上 16:9 铺满宽度会比视口还高、玩家得滚着玩。
 * 代价是框的两侧缩进，**和底下的标题、资料区对不齐** —— 一眼看过去像没对齐。
 *
 * 换成限高之后：框铺满内容列宽度、边缘和内容列对齐；高度到顶就停，
 * 而引擎画布是 `object-fit: contain`，于是画面在框内左右留黑边。
 * **画面本身的尺寸一模一样**（受同一个高度约束），只是黑边从「框外的页面底色」
 * 变成「框内的黑」。矮屏那条约束一点没放松。
 *
 * ⚠️ **必须挂在真正带 aspect-ratio 的那个元素上**，不是它的外框。
 * 详情页里那三块都是「外框（overflow-hidden rounded-2xl）+ 内层 16:9」的结构 ——
 * 上限挂到外框上，内层照旧按 16:9 算高度、然后被 `overflow-hidden` 裁掉一截
 * （年龄门那种居中的内容会被推出视野）。所以：
 *   · 播放器      —— 挂在舞台上，而且**只挂在「普通」那一支**：全屏时舞台自己是
 *                    fullscreen 元素、游玩布局时是 `fixed inset-0`，
 *                    一个 max-h 会把这两种铺满视口的形态一起夹住。
 *   · 年龄门      —— 由 GameAgeGuard 的 className 传到它内层那个 16:9 上
 *   · 跨源入口卡  —— 由 IsolatedPlayCard 的 frameClassName 传到内层
 *
 * ⚠️ 两个值都必须是**完整的类名字面量**（理由同 MOBILE_ASPECT：Tailwind 扫源码文本）。
 * 沉浸模式那一档不带 `lg:` 前缀，沿用改动前的写法。
 *
 * 刻意**没有**做成「挂外框、用 `[&>*]:` 变体转给子元素」那种写法：少改两个组件，
 * 但换来一条只有构建之后才验得出来的花招 CSS，不值得。
 */
const CAP = {
  immersive: 'max-h-[calc(100dvh-7rem)]',
  // game-stage-short（index.css）：手机横屏时舞台不高过一屏，「开始游戏」不用滚就能点到
  normal: 'game-stage-short lg:max-h-[calc(100dvh-10rem)]',
} as const

export const stageHeightCap = (immersive: boolean): string => (immersive ? CAP.immersive : CAP.normal)

/**
 * 和 `CAP` 是**同一份数字**，给需要在 inline style 里做 `min()` 的地方用（见 liveStageStyle）。
 *
 * ⚠️ 只能写两遍：Tailwind 的类名必须是字面量（理由同 MOBILE_ASPECT），
 * 而 CSS 的 `calc()` 里减号两侧要有空格、Tailwind 的任意值里不能有空格 ——
 * 两种写法拼不成一个。`scripts/test-live-scale.mjs` 有一条断言把两边钉在一起，
 * 改了一处忘了另一处会红。
 */
export const STAGE_CAP_EXPR = {
  immersive: 'calc(100dvh - 7rem)',
  normal: 'calc(100dvh - 10rem)',
} as const

/* ---------------- 看直播时：画面最多多大 ---------------- */

/**
 * 观众端画面的放大上限（2026-09-11，站长报「大播放器会导致串流画面很糊」）。
 *
 * ## 09-11 线上实测：第一版这个上限是**空转**的
 *
 * 这个常量最早写成「流的原生分辨率 × 3」，前提是「推过来的流就是游戏的原生分辨率」。
 * 上线后站长报「没有改动」，进他正在播的那间量了一遍，前提是错的：
 *
 * | 量 | 值 |
 * |---|---|
 * | 推过来的流 | **2079 × 1098** |
 * | 游戏原生（CPS1 恐龙快打） | 384 × 224 |
 * | 观众端实际显示 | 641 × 339 |
 * | 观众端缩放 | **0.31×（在缩小，不是放大）** |
 *
 * 原因见 videoTuning 的 encodeScaleFor：抓屏抓的是 `canvas.width/height`，
 * 而 EmulatorJS 的画布是按**主播屏幕上容器的大小 × dpr** 建的。
 * 于是 `2079 × 3 = 6237px` 的上限比任何显示器都宽 —— 永远不生效。
 *
 * ## 两条上限，各管一段
 *
 * 1. `LIVE_MAX_SCALE` —— 按流的尺寸算。encodeScaleFor 上线后流本身就≈原生了，
 *    这一条才真正开始工作（NES 256 宽 → 768px，街机 424 宽 → 1272px 再被下面那条夹住）。
 * 2. `LIVE_MAX_WIDTH_PX` —— **绝对宽度**，不看流。
 *    留它是因为「流≈原生」这件事有漏网的路径：主播走「分享标签页」推的是整个标签页
 *    （1080p 起步，没有原生尺寸可言，故意不缩）、或者主播的浏览器不认
 *    `scaleResolutionDownBy`。那些情况下第 1 条又会空转，而观众看到的照样是糊的。
 *    站长的要求是「观众端看起来糊，用小播放器来弥补」—— 那就得有一条**无论如何**都成立的上限。
 *
 * 880 怎么来的：1440 屏上内容列约 1100、1920 屏上约 1200+，取 880 是肉眼可辨的
 * 「明显小了一圈」，同时街机（384 宽）落在 2.3 倍、NES（256 宽）会先被 3 倍那条夹到 768 ——
 * 两条线接得上，不会出现「某个平台特别小」。
 *
 * 3 倍怎么来的：2 倍在 1080p 屏上偏小（NES 只有 512×480），4 倍回到糊的量级
 * （09-11 用真 Chromium 量过：1920×1170 下是 4.21×、2560×1440 下是 4.45×，都已经在糊）。
 *
 * ⚠️ 矮屏上这两条都不生效 —— 那里限住画面的本来就是视口高度
 * （`calc(100dvh - 10rem)`，见 stageHeightCap）。1280×720 上画面是 597×560，
 * 加不加这个上限一模一样。也就是说它只在「窗口大到开始糊」时才起作用。
 */
export const LIVE_MAX_SCALE = 3

/** 观众端画面的绝对宽度上限（px）。见 LIVE_MAX_SCALE 那段的第 2 条 */
export const LIVE_MAX_WIDTH_PX = 880

/**
 * 观众端只让真正变大的流更新舞台尺寸；网络降档时只让视频在原框里变糊。
 * WebRTC 的 videoWidth/Height 是**解码后的动态尺寸**，带宽不足会缩成一半，
 * 若直接拿它重算 maxWidth，视频和播放器就一起缩；网络恢复时又一起放大。
 * 同像素数但比例变了仍更新，以便 NDS 两块屏在上下叠和并排间切换。
 */
export function stableLiveGeometry(
  previous: { width: number; height: number } | null,
  next: { width: number; height: number },
): { width: number; height: number } | null {
  const w = Number(next.width)
  const h = Number(next.height)
  if (!usableVideoSize(w, h)) return previous
  if (!previous) return next
  const area = w * h
  const previousArea = previous.width * previous.height
  if (area < previousArea || (w === previous.width && h === previous.height)) return previous
  return next
}

/**
 * 观众端舞台的 inline style。传入观看期间保留的布局几何，网络降档不修改它。
 * `undefined` = 还不知道流多大，**不猜**（照常走类名那一套）。
 *
 * 三件事一起做，缺一件都不对：
 *
 * 1. **`aspectRatio` 按流的实际比例**。不这么做的话舞台还是 16:9，
 *    而 4:3 的流在里面 contain 一次 —— maxWidth 限的是那个 16:9 的框，
 *    画面只能拿到 `768 × 9/16 × 4/3 = 576` 宽，也就是 2.25 倍，不是 3 倍。
 *    直播这一支舞台里没有别的东西（桌面端工具栏是叠加的），所以舞台 = 画面，
 *    比例给准了就不会有任何一次多余的 contain。
 * 2. **`maxWidth`** = `min(流宽 × 倍数, 绝对上限)`。两条都要，理由见 LIVE_MAX_SCALE。
 * 3. **`maxHeight`** = `min(原来那个视口上限, 按 maxWidth 折算出来的高)`。
 *    ⚠️ 必须自己做这个 min：inline style 的优先级高过任何类名，
 *    直接写 `maxHeight: '720px'` 会把 stageHeightCap 那条**顶掉** ——
 *    矮屏上画面就会比视口还高，玩家得滚着看。
 *    ⚠️ 高度要从**夹完之后**的宽度折算，不能再写成 `流高 × 倍数`：
 *    绝对上限一旦生效，`流高 × 倍数` 就比宽度允许的高度大，那条 min 等于没写。
 *
 * ⚠️ **只在桌面端的普通分支用**：手机上舞台是 auto 高度（画面 + 手柄 + 工具栏三段），
 * 给它一个 aspectRatio 会把后两段挤出去；而全屏 / 游玩布局本来就是要铺满视口的。
 * 手机上也用不着 —— 390 宽的屏幕对 NES 只有 1.5 倍，压根不糊。
 */
export function liveStageStyle(
  geometry: { width: number; height: number } | null | undefined,
  immersive: boolean,
  maxScale: number = LIVE_MAX_SCALE,
  maxWidthPx: number = LIVE_MAX_WIDTH_PX,
): { aspectRatio: string; maxWidth: string; maxHeight: string } | undefined {
  const w = Number(geometry?.width) || 0
  const h = Number(geometry?.height) || 0
  if (w <= 0 || h <= 0) return undefined
  const scale = Math.max(1, Math.floor(maxScale) || 1)
  const hardWidth = Math.max(1, Math.floor(maxWidthPx) || 1)
  // 观众端播放器固定 16:9 —— 不管主播推的是竖屏还是带黑边的非标流，框都不变形。
  // 尺寸上限按流里较大的那条边算，竖屏流也不会被压成一条窄缝（画面里 object-fit:contain 会居中留边）。
  const base = Math.max(w, h)
  const capW = Math.min(base * scale, hardWidth)
  // 高度从夹完的宽度按 16:9 折算（不再跟着流的真实比例走）
  const capH = Math.round((capW * 9) / 16)
  const cap = immersive ? STAGE_CAP_EXPR.immersive : STAGE_CAP_EXPR.normal
  return {
    aspectRatio: '16 / 9',
    maxWidth: `${capW}px`,
    maxHeight: `min(${cap}, ${capH}px)`,
  }
}
