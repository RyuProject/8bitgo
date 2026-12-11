/**
 * 独立 Cloudflare Pages 项目的唯一配置来源。
 *
 * 入口仍保留 `/web/<游戏>/`，不是为了迁就 Pages，而是这些上游产物内部有大量
 * 根绝对路径。保留路径可以避免重写压缩后的脚本，也让源站与 Pages 能平滑回退。
 */
export const WEB_GAME_PAGES = Object.freeze({
  pvz: Object.freeze({
    project: '8bitgo-pvz',
    domain: 'pvz.8bitgo.com',
    sourceDir: 'PvZ',
    entry: '/web/PvZ/cn/',
    title: 'Plants vs. Zombies',
    runtime: '',
    isolated: false,
    html: [
      ['index.html', '.cards'],
      ['cn/index.html', 'body.game-mode canvas#canvas'],
      ['en/index.html', 'body.game-mode canvas#canvas'],
      ['de/index.html', 'body.game-mode canvas#canvas'],
      ['fr/index.html', 'body.game-mode canvas#canvas'],
      ['es/index.html', 'body.game-mode canvas#canvas'],
      ['it/index.html', 'body.game-mode canvas#canvas'],
    ],
  }),
  'gamblers-table': Object.freeze({
    project: '8bitgo-gamblers-table',
    domain: 'gamblers-table.8bitgo.com',
    sourceDir: 'gamblers-table',
    // Godot 的 WASM / PCK 超过 Pages 25 MiB 单文件上限，由 Worker 同源代理主站固定资源。
    excludeFiles: ['index.wasm', 'index.pck'],
    entry: '/web/gamblers-table/',
    title: 'Gamblers Table',
    runtime: '',
    isolated: false,
    html: [['index.html', '#canvas']],
  }),
  diablo: Object.freeze({
    project: '8bitgo-diablo',
    domain: 'diablo.8bitgo.com',
    sourceDir: 'diablo',
    entry: '/web/diablo/',
    title: 'Diablo',
    runtime: 'diablo',
    isolated: false,
    html: [['index.html', '#root > *']],
  }),
  minecraft: Object.freeze({
    project: '8bitgo-minecraft',
    domain: 'minecraft.8bitgo.com',
    sourceDir: 'Minecraft',
    entry: '/web/Minecraft/',
    title: 'Minecraft · Eaglercraft 1.8',
    runtime: '',
    isolated: false,
    // 直属子节点包含注入的桥接脚本，会在游戏启动前误报可玩；必须等 Eaglercraft 创建画布。
    html: [['eaglercraft/index.html', 'body#game_frame canvas']],
  }),
  celeste: Object.freeze({
    project: '8bitgo-celeste',
    domain: 'celeste.8bitgo.com',
    sourceDir: 'celeste',
    entry: '/web/celeste/',
    title: 'Celeste · Webleste',
    runtime: 'celeste',
    isolated: true,
    html: [['index.html', '#app > *']],
  }),
  terraria: Object.freeze({
    project: '8bitgo-terraria',
    domain: 'terraria.8bitgo.com',
    sourceDir: 'terraria',
    entry: '/web/terraria/',
    title: 'Terraria',
    runtime: 'terraria',
    isolated: true,
    contentArchive: Object.freeze({
      path: '/game-data/terraria-content-527eb940f2dcef1d.tar.gz',
      objectKey: 'web/terraria/terraria-content-527eb940f2dcef1d.tar.gz',
      optimizedUrl: 'https://download.8bitgo.com/web/terraria/terraria-content-527eb940f2dcef1d.tar.gz?v=527eb940f2dcef1dde7f57be844162b86fac98b9161ca02a7cbab894d26350af',
      sizeBytes: 196670415,
      fileCount: 16213,
      sha256: '527eb940f2dcef1dde7f57be844162b86fac98b9161ca02a7cbab894d26350af',
    }),
    html: [['index.html', '#app > *']],
  }),
  cs16: Object.freeze({
    project: '8bitgo-cs16',
    domain: 'cs16.8bitgo.com',
    sourceDir: 'cs16',
    entry: '/web/cs16/',
    title: 'Counter-Strike 1.6',
    runtime: '',
    isolated: false,
    apiOrigin: 'https://8bitgo.com',
    // 大包已经按内容哈希发布到 R2；Pages 只承载小型运行时，避免上传两份和触发单文件上限。
    excludeDirs: ['packs'],
    // 页面开头就有空画布；只有启动器隐藏后才表示已进到可玩的实战画面。
    html: [['index.html', '#overlay.hidden']],
  }),
  gtavc: Object.freeze({
    project: '8bitgo-gta-vc',
    domain: 'gta-vc.8bitgo.com',
    sourceDir: 'gta-vc',
    entry: '/web/gta-vc/',
    title: 'Grand Theft Auto: Vice City',
    runtime: '',
    // 上游开发服务器依赖这两项；保留隔离头，避免未来线程版 WASM 静默退化。
    isolated: true,
    // 只有这一个固定对象会经本站同源路由读取；不开放任意 R2 key 代理。
    r2ArchiveKey: 'web/gta-vc/revcdoseng.7z',
    html: [['index.html', '.start-container']],
  }),
  undertale: Object.freeze({
    project: '8bitgo-undertale',
    domain: 'undertale.8bitgo.com',
    sourceDir: 'undertale',
    entry: '/web/undertale/',
    title: 'UNDERTALE · Auto-launch runner',
    runtime: '',
    // Butterscotch 当前 Web 构建使用 JSPI 与 OPFS，不使用 SharedArrayBuffer，隔离头反而会限制外链说明页。
    isolated: false,
    html: [['index.html', '#canvas']],
  }),
  subway: Object.freeze({
    project: '8bitgo-subway-surfers',
    domain: 'subway-surfers.8bitgo.com',
    sourceDir: 'subway-surfers',
    entry: '/web/subway-surfers/',
    title: 'Subway Surfers',
    runtime: '',
    isolated: false,
    html: [['index.html', '']],
  }),
})

export function webGamePage(name) {
  return Object.prototype.hasOwnProperty.call(WEB_GAME_PAGES, name)
    ? WEB_GAME_PAGES[name]
    : undefined
}
