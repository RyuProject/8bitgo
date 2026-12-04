/**
 * 会出现在公开 URL 里的平台与类型 id。
 *
 * 和 shared/site-languages.js 同一个道理：前端路由、构建期 sitemap、**后端实时
 * sitemap** 三处都要用同一份 id 和同一套「哪些页面该被收录」的规则。
 * 各抄一份的后果已经真实发生过一次 —— 平台页和类型页原来只在构建期烘进
 * sitemap-static.xml，之后后台加了上百款游戏，线上 sitemap 里却长期只剩
 * /platforms/flash 和 /platforms/html5，全部类型页一条都没有。
 *
 * ⚠️ 这个文件必须是 .js：server/ 里的代码不经过 TypeScript 编译，import 不了 .ts。
 */

/**
 * 目前对外开放的平台白名单。不在名单里的平台、以及它们的游戏，前台一律不展示
 * （后台 /admin 仍可看到并管理全部平台的游戏），所以也不能进 sitemap。
 *
 * 空数组表示「不限制，全部平台开放」—— 判断一律走 isPlatformEnabled，别直接
 * 对这个数组做 includes，否则清空成 [] 时会变成「全部平台都被禁」。
 *
 * 说明：gb 与 gbc 是**两个**平台（1989 的 Game Boy 和 1998 的 Game Boy Color），
 *       模拟器核心同为 gambatte，但分类、ROM 目录（roms/gb、roms/gbc）各自独立；
 *       Flash 与 HTML5 是两种不同的网页游戏：前者交给 Ruffle，后者直接加载网页入口。
 */
export const ENABLED_PLATFORM_IDS = Object.freeze([
  // SNES 的平台定义、游戏数据和 snes9x 核心都已存在；此前只因漏了白名单，
  // 平台页和游戏详情页才会被统一拦成 404。
  'nes', 'snes', 'flash', 'html5', 'gba', 'gb', 'gbc', 'java', 'arcade', 'dos',
  // 这批平台都走已经随站点发布的 EmulatorJS 核心。首页仍按 count > 0 过滤，
  // 所以开放路由不会制造空入口；上传第一款游戏后才会真正出现在玩家面前。
  'segaMS', 'segaGG', 'segaCD', 'pce', 'ngp',
  'atari2600', 'atari5200', 'atari7800', 'lynx',
  'sega32x', 'c64', 'amiga',
  // 光盘平台。加进来是安全的：首页入口按「有几款游戏」过滤（count > 0），
  // sitemap 也只收数据库里真有游戏的那些平台（见 pickTaxonomyRows），
  // 所以在传第一款游戏之前，这两个平台在前台是完全看不见的，不会留空页面。
  'psx', 'psp',
  // ⚠️ PS2 是**实验性**的，而且需要自建 Play!（VITE_PLAY_PATH）才跑得起来。
  // 没自建时平台仍然可见但一款也玩不了 —— 所以在部署 Play.js/Play.wasm 之前
  // 别往这个平台上传游戏。详见 src/emulator/adapters/play.ts。
  'ps2',
  // Dolphin 同样走独立隔离页；没有游戏时平台页不会出现在首页或 sitemap。
  'gamecube', 'wii',
  /*
    NDS（2026-09-08 加）。**东西早就齐了，只是漏了这一行** ——
    平台定义在 src/data/platforms.ts（runtime: emulatorjs / core: melondsds）、三个核心也真发出去了
    （melonDS DS 1.4.0 / desmume / desmume2015）、双屏布局与触控 09-07 做完，
    而这份名单一直没加它。后果是**每一款 NDS 游戏的详情页都 404**
    （GameDetailPage 那句 `!isPlatformEnabled(...) → NotFoundPage`，SSR 跟着回 404），
    平台页 /platforms/nds 同理。站长报「cooking-mama 显示 404」就是撞在这里。

    ⚠️ 三个核心的分工别搞混（详见 [EmulatorJS 核心的发布与选择]）：melonDS DS 是默认，
    desmume 有帧跳和内部分辨率可以调，定位是「按游戏兜底」不是「提速」。
  */
  'nds', 'symbian',
])

export function isPlatformEnabledId(id) {
  return ENABLED_PLATFORM_IDS.length === 0 || ENABLED_PLATFORM_IDS.includes(id)
}

/**
 * 有独立详情页的类型 id，顺序与前台一致。
 *
 * 这里只有 id —— 名称、图标、简介是展示层的事，留在 src/data/genres.ts。
 * 两边的 id 集合必须一致，`npm run test:indexnow` 里有一条用例专门盯这个：
 * 库里出现一个不在名单里的 genre_id（例如类型下线了但游戏还挂着），
 * 它的详情页在前台是 404，绝不能被写进 sitemap。
 */
export const GENRE_IDS = Object.freeze([
  'action', 'adventure', 'beat-em-up', 'board', 'card', 'casino', 'casual', 'fighting', 'kids',
  'music', 'platformer', 'puzzle', 'racing', 'rpg', 'shooter', 'simulation', 'sports', 'strategy',
  'trivia', 'word',
])
