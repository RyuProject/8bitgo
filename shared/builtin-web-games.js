/**
 * 随主站发布的 HTML5 / WebAssembly 游戏入口。
 *
 * 这些不是 R2 里的单文件 ROM，而是各自独立部署的一整套网站。
 * 把入口集中在 shared/，前端的 ROM 解析、隔离页登记和服务端测试才能认同一份事实；
 * 自托管游戏使用各自的 Pages 自定义域名，少数第三方游戏可在此登记顶层外开地址。
 */
export const BUILTIN_WEB_GAMES = Object.freeze({
  diablo: Object.freeze({
    entry: 'https://diablo.8bitgo.com/web/diablo/',
    title: 'Diablo',
    isolated: false,
  }),
  terraria: Object.freeze({
    entry: 'https://terraria.8bitgo.com/web/terraria/',
    title: 'Terraria',
    // .NET WASM 的 pthread 依赖 SharedArrayBuffer，必须从带 COOP/COEP 的顶层页启动。
    isolated: true,
  }),
  celeste: Object.freeze({
    entry: 'https://celeste.8bitgo.com/web/celeste/',
    title: 'Celeste',
    // 与 terraria 同架构（.NET WASM + FNA + pthread 渲染），同样必须跨源隔离。
    isolated: true,
  }),
  undertale: Object.freeze({
    entry: 'https://undertale.8bitgo.com/web/undertale/?lang=en',
    // 详情页沿用 ROM 语言下拉框；各语言共用同一启动器，只由 lang 选择本机缓存的 data.win。
    romLanguages: Object.freeze({
      'zh-Hans': 'https://undertale.8bitgo.com/web/undertale/?lang=zh-Hans',
      en: 'https://undertale.8bitgo.com/web/undertale/?lang=en',
      es: 'https://undertale.8bitgo.com/web/undertale/?lang=es',
    }),
    title: 'UNDERTALE · Auto-launch runner',
    isolated: false,
  }),
  pokemontwilight: Object.freeze({
    entry: 'https://8bitgo-pokemon-twilight.pages.dev/',
    title: '宝可梦暮光 · 网页版',
    // mkxp-z 使用多线程 WASM；详情页必须跳到带 COOP/COEP 的 /play 隔离页再嵌入游戏。
    isolated: true,
  }),
  minecraft: Object.freeze({
    entry: 'https://minecraft.8bitgo.com/web/Minecraft/',
    title: 'Minecraft (Eaglercraft 1.8)',
    // EaglercraftX 1.8 常规 JS 客户端是单线程，不依赖 SharedArrayBuffer，
    // 不需要 COOP/COEP 隔离壳；直接 /web/Minecraft 嵌入，同 PvZ / diablo。
    isolated: false,
  }),
  pvz2: Object.freeze({
    entry: '/web/PvZ2',
    title: 'PvZ2 Gardendless',
    // Cocos Creator 导出，单线程 WebGL，不依赖 SharedArrayBuffer / pthread，
    // 不需要 COOP/COEP 隔离壳；整目录自托管到 /web/PvZ2（见 scripts/fetch-pvzge.mjs），
    // 站内用 <base href="/web/PvZ2/"> 解析相对资源（同 PvZ / diablo / minecraft）。
    isolated: false,
  }),
  'gamblers-table': Object.freeze({
    entry: '/web/gamblers-table/',
    title: 'Gamblers Table',
    // Godot 4 Web 导出，单线程（GODOT_THREADS_ENABLED=false），不依赖 SharedArrayBuffer，
    // 不需要 COOP/COEP 隔离壳；整目录自托管到 /web/gamblers-table/（同 diablo / minecraft / pvz2）。
    // Godot 的 /userfs 通过 IDBFS 快照接入 8BitGo 存档桥；自动云存档仍遵守玩家选定的本地 / 云端落点。
    isolated: false,
  }),
  'plants-vs-zombies': Object.freeze({
    entry: 'https://pvz.8bitgo.com/web/PvZ/cn/',
    languageEntries: Object.freeze({
      'zh-Hans': 'https://pvz.8bitgo.com/web/PvZ/cn/',
      en: 'https://pvz.8bitgo.com/web/PvZ/en/',
      de: 'https://pvz.8bitgo.com/web/PvZ/de/',
      fr: 'https://pvz.8bitgo.com/web/PvZ/fr/',
      es: 'https://pvz.8bitgo.com/web/PvZ/es/',
      it: 'https://pvz.8bitgo.com/web/PvZ/it/',
    }),
    title: 'Plants vs. Zombies',
    // PvZ Portable 是单线程 WASM；独立项目仍可在普通播放器 iframe 内运行和交换云存档。
    isolated: false,
  }),
  pokecatch: Object.freeze({
    entry: 'https://pokecatch-online.netlify.app/#',
    title: 'Pokecatch',
    // 游戏方的 Google / Discord OAuth 不允许在 iframe 内完成；从 8BitGo 点击后直接在新标签页打开。
    isolated: false,
    externalLaunchUrl: 'https://pokecatch-online.netlify.app/#',
  }),
  'animal-crossing-wild-world': Object.freeze({
    entry: 'https://truffled.lol/iframe.html?g=QGfAADLtREFQRXRgADKMwCUUxW',
    title: 'Animal Crossing: Wild World · Truffled',
    isolated: false,
    externalLaunchUrl: 'https://truffled.lol/iframe.html?g=QGfAADLtREFQRXRgADKMwCUUxW',
  }),
  'brotato-wasm-rip': Object.freeze({
    entry: 'https://wasm.rip/files/bpac/index.html',
    title: 'Brotato · wasm.rip',
    isolated: false,
    externalLaunchUrl: 'https://wasm.rip/files/bpac/index.html',
  }),
  'keep-talking-nobody-explodes-wasm-rip': Object.freeze({
    entry: 'https://wasm.rip/files/ktane/index.html',
    title: 'Keep Talking and Nobody Explodes · wasm.rip',
    isolated: false,
    externalLaunchUrl: 'https://wasm.rip/files/ktane/index.html',
  }),
  'hill-climb-racing-truffled': Object.freeze({
    entry: 'https://truffled.lol/iframe.html?g=oFAXwgSfMwCUUxW',
    title: 'Hill Climb Racing · Truffled',
    isolated: false,
    externalLaunchUrl: 'https://truffled.lol/iframe.html?g=oFAXwgSfMwCUUxW',
  }),
  'chaotic-spin': Object.freeze({
    entry: 'https://gamemonetize.com/chaotic-spin-game',
    title: 'Chaotic Spin · GameMonetize',
    isolated: false,
    externalLaunchUrl: 'https://gamemonetize.com/chaotic-spin-game',
  }),
  'color-turntable': Object.freeze({
    entry: 'https://html5.gamemonetize.com/9f2npv6tegdd3jl8w1fwu76hks9o1cwb/',
    title: 'ColorTurntable · GameMonetize',
    isolated: false,
    externalLaunchUrl: 'https://html5.gamemonetize.com/9f2npv6tegdd3jl8w1fwu76hks9o1cwb/',
  }),
  tamaweb: Object.freeze({
    entry: 'https://autosam.github.io/Tamaweb/',
    title: 'Tamaweb',
    isolated: false,
    externalLaunchUrl: 'https://autosam.github.io/Tamaweb/',
  }),
  'diablo-1-d07riv-web': Object.freeze({
    entry: 'https://d07riv.github.io/diabloweb/',
    title: 'Diablo · DiabloWeb',
    isolated: false,
    externalLaunchUrl: 'https://d07riv.github.io/diabloweb/',
  }),
  'super-mario-galaxy-smgwebport': Object.freeze({
    entry: 'https://shturl.cc/HSXM4',
    title: 'Super Mario Galaxy · SMGwebport',
    isolated: false,
    externalLaunchUrl: 'https://shturl.cc/HSXM4',
  }),
  'little-fighter-2-online': Object.freeze({
    entry: 'https://lf2.pro/',
    title: 'Little Fighter 2 Online',
    isolated: false,
    externalLaunchUrl: 'https://lf2.pro/',
  }),
  'max-payne-browser-port': Object.freeze({
    entry: 'https://maxpayne.cc/',
    title: 'Max Payne · Browser Port',
    isolated: false,
    externalLaunchUrl: 'https://maxpayne.cc/',
  }),
  murdoku: Object.freeze({
    entry: 'https://murdoku.com/play/',
    title: 'Murdoku',
    isolated: false,
    externalLaunchUrl: 'https://murdoku.com/play/',
  }),
  'starcraft-openbw': Object.freeze({
    entry: 'https://openbw.heiner.ai/',
    title: 'StarCraft · OpenBW Web',
    isolated: false,
    externalLaunchUrl: 'https://openbw.heiner.ai/',
  }),
  'undertale-turbowarp-project': Object.freeze({
    entry: 'https://turbowarp.org/791527350',
    title: 'Undertale · TurboWarp Fan Project',
    isolated: false,
    externalLaunchUrl: 'https://turbowarp.org/791527350',
  }),
  'quake-fteqw-webgl': Object.freeze({
    entry: 'https://www.fteqw.org/demo_q1.html',
    title: 'Quake · FTEQW WebGL Demo',
    isolated: false,
    externalLaunchUrl: 'https://www.fteqw.org/demo_q1.html',
  }),
  'tsukihime-tsukiweb': Object.freeze({
    entry: 'https://tsukiweb.holofield.fr/',
    title: 'Tsukihime · TsukiWeb',
    isolated: false,
    externalLaunchUrl: 'https://tsukiweb.holofield.fr/',
  }),
  'red-alert-2-ra2web': Object.freeze({
    entry: 'https://gonghui.k0s.cn/',
    title: 'Command & Conquer: Red Alert 2 · RA2Web',
    isolated: false,
    externalLaunchUrl: 'https://gonghui.k0s.cn/',
  }),
  'ride-tales': Object.freeze({
    entry: 'https://ridetales.lumaris.works/',
    title: 'Ride Tales',
    isolated: false,
    externalLaunchUrl: 'https://ridetales.lumaris.works/',
  }),
  'roadster-rush': Object.freeze({
    entry: 'https://roadster-rush.ai.studio/',
    title: 'Roadster Rush',
    isolated: false,
    externalLaunchUrl: 'https://roadster-rush.ai.studio/',
  }),
  'beyond-the-mountain-gate': Object.freeze({
    entry: 'https://temple.rushiwowen.co/',
    title: 'Beyond the Mountain Gate',
    isolated: false,
    externalLaunchUrl: 'https://temple.rushiwowen.co/',
  }),
  'doodle-shooter': Object.freeze({
    entry: 'https://doodleshooter.vercel.app/',
    title: 'Doodle Shooter',
    isolated: false,
    externalLaunchUrl: 'https://doodleshooter.vercel.app/',
  }),
  'tesana-browser-games': Object.freeze({
    entry: 'https://play.tesana.ai/',
    title: 'Tesana · Browser Games',
    isolated: false,
    externalLaunchUrl: 'https://play.tesana.ai/',
  }),
  'the-legend-of-zelda-breath-of-the-wild-html5-2017': Object.freeze({
    // 直接打开 PlayObsidian 的游戏运行页，跳过只负责展示游戏介绍的 launch 外壳。
    entry: 'https://playobsidian.com/cdn/assets/html/ef03b68c-b26e-4a2d-a340-d37b25f80c42/2/index.html',
    title: 'The Legend of Zelda: Breath of the Wild',
    isolated: false,
    externalLaunchUrl: 'https://playobsidian.com/cdn/assets/html/ef03b68c-b26e-4a2d-a340-d37b25f80c42/2/index.html',
  }),
})

export function builtinWebGameFor(slug) {
  if (!slug) return undefined
  return Object.prototype.hasOwnProperty.call(BUILTIN_WEB_GAMES, slug)
    ? BUILTIN_WEB_GAMES[slug]
    : undefined
}

/** 返回内置网页游戏所选语言的入口；没有独立语言页时继续用默认入口。 */
export function builtinWebGameEntryFor(slug, language) {
  const game = builtinWebGameFor(slug)
  return (language && game?.languageEntries?.[language]) || game?.entry
}
