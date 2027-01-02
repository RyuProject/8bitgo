import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pageDir = resolve(process.argv[2] || '')
if (!process.argv[2] || !existsSync(resolve(pageDir, 'index.html')) || !existsSync(resolve(pageDir, 'index.js'))) {
  console.error('用法：node scripts/patch-brotato-pages.mjs <Brotato Pages 构建目录> [--keep-bridges]')
  process.exit(2)
}

// 只改游戏页本身时用：保留目录里已发布的 SDK 与云存档桥，不顺带换成仓库里的新版。
const keepBridges = process.argv.includes('--keep-bridges')

function replaceExactly(source, before, after, label) {
  const hits = source.split(before).length - 1
  if (hits !== 1) throw new Error(`${label} 命中 ${hits} 次，期望恰好 1 次；停止修改`)
  return source.replace(before, after)
}

function replaceIfMissing(source, marker, before, after, label) {
  const markers = source.split(marker).length - 1
  if (markers > 1) throw new Error(`${label} 已重复 ${markers} 次；停止修改`)
  if (markers === 1) return source
  return replaceExactly(source, before, after, label)
}

function sha16(bytes) {
  return createHash('sha256').update(bytes).digest('hex').slice(0, 16)
}

function buildBrotatoSaveBridge() {
  let source = readFileSync(resolve(repo, 'public/web/gamblers-table/8bitgo-save-bridge.js'), 'utf8')
  const replacements = [
    ["const FORMAT = '8bitgo-gamblers-table-idbfs';", "const FORMAT = '8bitgo-brotato-idbfs';"],
    ["const AUTO_PAUSE_KEY = '8bitgo.gamblers-table.cloud-save-paused';", "const AUTO_PAUSE_KEY = '8bitgo.brotato.cloud-save-paused';"],
    ["const SYNCED_KEY_PREFIX = '8bitgo.gamblers-table.cloud-synced.v1:';", "const SYNCED_KEY_PREFIX = '8bitgo.brotato.cloud-synced.v1:';"],
    ['window.gamblersTableEngine', 'window.engine'],
    ['window.GamblersTableCloudSave', 'window.BrotatoCloudSave'],
  ]
  for (const [before, after] of replacements) source = replaceExactly(source, before, after, `Brotato 存档桥替换 ${before}`)
  source = source.replaceAll('Gamblers Table', 'Brotato')
  if (!source.includes("const DATABASE = '/userfs';") || !source.includes('const DATABASE_VERSION = 21;')) {
    throw new Error('Brotato IDBFS 数据库路径或版本与引擎不一致')
  }
  return source
}

const assets = [
  ['8bitgo-media-bridge.js', resolve(repo, 'public/html5-api/8bitgo-media-bridge.js')],
  ['8bitgo-runtime-bridge.js', resolve(repo, 'public/html5-api/8bitgo-runtime-bridge.js')],
  ['8bitgo-game-sdk.min.js', resolve(repo, 'public/html5-api/8bitgo-game-sdk.min.js')],
]
let html = readFileSync(resolve(pageDir, 'index.html'), 'utf8')
if (!keepBridges) {
  const apiDir = resolve(pageDir, 'html5-api')
  mkdirSync(apiDir, { recursive: true })
  for (const [name, sourcePath] of assets) copyFileSync(sourcePath, resolve(apiDir, name))

  const saveBridge = Buffer.from(buildBrotatoSaveBridge())
  writeFileSync(resolve(pageDir, '8bitgo-save-bridge.js'), saveBridge)

  const tags = [
    ...assets.map(([name, sourcePath]) => `<script src="/html5-api/${name}?v=${sha16(readFileSync(sourcePath))}"${name === '8bitgo-game-sdk.min.js' ? ' data-canvas-selector="#canvas"' : ''}></script>`),
    `<script src="/8bitgo-save-bridge.js?v=${sha16(saveBridge)}"></script>`,
  ].join('\n\t')
  const injectedScriptPaths = [
    '/html5-api/8bitgo-media-bridge.js',
    '/html5-api/8bitgo-runtime-bridge.js',
    '/html5-api/8bitgo-game-sdk.min.js',
    '/8bitgo-save-bridge.js',
  ]
  for (const scriptPath of injectedScriptPaths) {
    const escapedPath = scriptPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const pattern = new RegExp(`<script\\b(?=[^>]*\\bsrc=(['"])${escapedPath}(?:\\?[^'"]*)?\\1)[^>]*>\\s*<\\/script>`, 'gi')
    html = html.replace(pattern, '')
  }
  html = replaceExactly(html, '</head>', `${tags}\n</head>`, 'Brotato SDK 脚本插入点')
}
if (html.includes('window.BrotatoCloudSave.initializeBeforeStart()')) {
  for (const marker of [
    'window.EightBitGoBridge?.reportFailure(String(msg));',
    'window.EightBitGoBridge?.reportProgress(total > 0 ? current / total : undefined);',
    'window.BrotatoCloudSave.markStarted();',
    'window.EightBitGoGameSDK?.reportPlayable();',
  ]) {
    if (!html.includes(marker)) throw new Error(`Brotato 已打补丁但缺少必要接线：${marker}`)
  }
} else {
  html = replaceExactly(html, 'console.error(msg);', "console.error(msg);\n\t\t\t\twindow.EightBitGoBridge?.reportFailure(String(msg));", 'Brotato 启动错误上报')
  html = replaceExactly(html, "'onProgress': function (current, total) {", "'onProgress': function (current, total) {\n\t\t\t\t\t\twindow.EightBitGoBridge?.reportProgress(total > 0 ? current / total : undefined);", 'Brotato 启动进度上报')
  html = replaceExactly(html, 'engine.startGame({', 'window.BrotatoCloudSave.initializeBeforeStart().then(() => engine.startGame({', 'Brotato 云存档优先于引擎挂载')
  html = replaceExactly(html, "}).then(() => {\n\t\t\t\t\tsetStatusMode('hidden');", "})).then(() => {\n\t\t\t\t\twindow.BrotatoCloudSave.markStarted();\n\t\t\t\t\twindow.EightBitGoGameSDK?.reportPlayable();\n\t\t\t\t\tsetStatusMode('hidden');", 'Brotato 可玩与直播就绪通知')
}
// 这份导出默认走 GLES3，浏览器给不出 WebGL2 时引擎不会自己降级：下完约 100MB 后在启动里调空函数指针，
// 玩家只看到「null function」（2026-12，Chrome 156 / macOS 与 QQ 浏览器 13 / Windows）。改用引擎自带的 GLES2 就能玩。
html = replaceIfMissing(
  html,
  "['--video-driver', 'GLES2']",
  'var engine = new Engine(GODOT_CONFIG);',
  "if (!Engine.isWebGLAvailable(2)) GODOT_CONFIG.args = GODOT_CONFIG.args.concat(['--video-driver', 'GLES2']);\n\t\tvar engine = new Engine(GODOT_CONFIG);",
  'Brotato 无 WebGL2 时改用 GLES2',
)
if (!html.includes('/html5-api/8bitgo-media-bridge.js') || html.indexOf('/html5-api/8bitgo-media-bridge.js') > html.indexOf("src='index.js'")) {
  throw new Error('8BitGo 媒体桥必须在 Godot 引擎脚本之前加载')
}
writeFileSync(resolve(pageDir, 'index.html'), html)

let engine = readFileSync(resolve(pageDir, 'index.js'), 'utf8')
engine = replaceIfMissing(
  engine,
  "Module['8bitgoSyncPersistentFS']",
  'var GodotOS={request_quit:function()',
  "Module['8bitgoSyncPersistentFS']=function(){return GodotFS.sync().then(function(error){if(error)throw error;});};var GodotOS={request_quit:function()",
  'Brotato IDBFS 同步出口',
)
writeFileSync(resolve(pageDir, 'index.js'), engine)

console.log('Brotato Pages 已接入 8BitGo Game SDK、IDBFS 云存档桥和开局直播信号。')
