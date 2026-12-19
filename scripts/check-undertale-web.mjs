import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { builtinWebGameFor } from '../shared/builtin-web-games.js'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dist = process.argv.includes('--dist')
const root = resolve(repo, dist ? 'dist/client/web/undertale' : 'public/web/undertale')
const expectedCommit = '54e10ec4e4a5713130675c7719dda7c437b4f849'

assert.ok(existsSync(root), `UNDERTALE 本地运行端不存在：${root}`)

function walk(directory) {
  const files = []
  for (const item of readdirSync(directory, { withFileTypes: true })) {
    const path = resolve(directory, item.name)
    if (item.isDirectory()) files.push(...walk(path))
    else if (item.isFile()) files.push(path)
  }
  return files
}

function digest(path) {
  const bytes = readFileSync(path)
  return {
    bytes: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }
}

const manifest = JSON.parse(readFileSync(resolve(root, 'runtime-manifest.json'), 'utf8'))
assert.equal(manifest.format, '8bitgo.undertale-runtime.v1')
assert.equal(manifest.commit, expectedCommit)
assert.equal(manifest.license, 'MPL-2.0')
assert.equal(manifest.gameDataIncluded, false)

for (const [name, expected] of Object.entries(manifest.files)) {
  assert.deepEqual(digest(resolve(root, name)), expected, `${name} 与核验过的上游构建不一致`)
}

const files = walk(root)
const relativeFiles = files.map((path) => relative(root, path).replaceAll('\\', '/'))
for (const name of relativeFiles) {
  assert.ok(statSync(resolve(root, name)).size <= 25 * 1024 * 1024, `${name} 超过 Pages 单文件上限`)
  assert.doesNotMatch(name, /(?:^|\/)(?:data\.win|game\.(?:unx|ios|droid)|[^/]+\.(?:ogg|rar|zip|7z))$/i,
    `不得把商业游戏数据或归档发布到 Pages：${name}`)
}

const index = readFileSync(resolve(root, 'index.html'), 'utf8')
const app = readFileSync(resolve(root, 'app.js'), 'utf8')
const saveBridge = readFileSync(resolve(root, '8bitgo-save-bridge.js'), 'utf8')
const serviceWorker = readFileSync(resolve(root, 'sw.js'), 'utf8')
const detailPage = readFileSync(resolve(repo, 'src/pages/GameDetailPage.tsx'), 'utf8')
const distribution = JSON.parse(readFileSync(resolve(root, 'distribution-manifest.json'), 'utf8'))
const distributionV2 = JSON.parse(readFileSync(resolve(root, 'distribution-manifest.v2.json'), 'utf8'))
const apiRoot = resolve(repo, dist ? 'dist/client/html5-api' : 'public/html5-api')
const sdkVersion = digest(resolve(apiRoot, '8bitgo-game-sdk.min.js')).sha256.slice(0, 16)
const mediaVersion = digest(resolve(apiRoot, '8bitgo-media-bridge.js')).sha256.slice(0, 16)
const saveBridgeVersion = digest(resolve(root, '8bitgo-save-bridge.js')).sha256.slice(0, 16)

assert.match(index, /<progress id="progress"[^>]+aria-label="游戏加载进度"/)
assert.equal((index.match(/<progress\b/g) || []).length, 1, '首页只能有一个进度条')
assert.match(index, /Butterscotch 实验性开源运行端/)
assert.match(index, /非 Toby Fox、GameMaker 或其关联方的官方产品/)
assert.doesNotMatch(index, /下载授权版并启动|准备授权版游戏资源/, '启动页不得展示下载按钮或说明文案')
assert.ok(index.includes('/html5-api/8bitgo-media-bridge.js?v=' + mediaVersion), '运行端启动前要安装当前版本游戏音频采集桥')
assert.ok(index.includes('/html5-api/8bitgo-game-sdk.min.js?v=' + sdkVersion), '游戏画布必须通过当前版本 8BitGo SDK 提供直播采集')
assert.match(index, /data-canvas-selector="#canvas"/, '游戏 SDK 必须绑定 Undertale 主画布')
assert.ok(index.includes('8bitgo-save-bridge.js?v=' + saveBridgeVersion), '必须加载当前版本 Undertale OPFS 云存档桥')
assert.ok(serviceWorker.includes('cache.put(request, response.clone())'),
  'Service Worker 必须在联网访问成功后缓存游戏脚本和存档桥')
const appScript = index.match(/<script type="module" src="\/web\/undertale\/app\.js\?v=([0-9-]+)"><\/script>/)
assert.ok(appScript, '游戏启动脚本必须带换代参数，避免旧 Service Worker 缓存旧语言清单校验逻辑')
assert.equal(appScript[1], '2026-12-19-3', '游戏启动脚本缓存版本必须与当前发布一致')
assert.match(app, /withDistributionIdleTimeout[\s\S]*?fetchDistributionResponse/, '下载必须限制连续无数据时间')
await import('./test-undertale-transfer.mjs')
assert.match(app, /updateViaCache: 'none'/, '旧浏览器启动时必须跳过 service worker 脚本的 HTTP 缓存')
assert.match(app, /registration\.update\(\)/, '每次打开页面都要主动检查 service worker 更新')
assert.match(serviceWorker, /event\.waitUntil\(self\.skipWaiting\(\)\)/, '新 Service Worker 必须立即接管旧页面')
assert.doesNotMatch(serviceWorker, /cache\.addAll\(/, '离线预缓存不能阻塞新语言入口接管')
const appScriptPosition = index.indexOf(appScript[0])
for (const script of ['/html5-api/8bitgo-media-bridge.js', '/html5-api/8bitgo-game-sdk.min.js', '8bitgo-save-bridge.js']) {
  assert.ok(index.indexOf(script) >= 0 && index.indexOf(script) < appScriptPosition,
    script + ' 必须在 Butterscotch 初始化前加载')
}
assert.ok(existsSync(resolve(root, 'LICENSE.butterscotch.txt')), '缺少 Butterscotch MPL-2.0 许可证')
assert.ok(existsSync(resolve(root, 'UPSTREAM.md')), '缺少来源、版权边界与更新说明')

assert.match(app, /navigator\.storage\.getDirectory/)
assert.match(app, /SUPPORTED_GAME_LANGUAGES = new Set\(\['en', 'es', 'fr', 'de', 'zh-Hans'\]\)/,
  '运行端必须识别英语、西班牙语、法语、德语和简体中文，不能让所选语言静默回落成英文')
assert.match(app, /new URL\(location\.href\)\.searchParams\.get\('lang'\)/,
  '运行端必须从嵌入地址读取已选语言')
assert.match(app, /downloadDistribution\(manifest, SELECTED_GAME_LANGUAGE, controller\.signal\)/,
  '授权资源下载必须按页面语言选择对应游戏数据')
assert.match(app, /finishCrc32\(await crc32OfFile\(file\)\) === entry\.crc32/,
  '复用本地游戏数据包前必须按语言清单校验 CRC，避免错误旧包绕过重新下载')
assert.match(app, /if \(await isCachedDistributionFileValid\(entry, file\)\) return/,
  '下载流程不能复用 CRC 校验失败的同尺寸游戏包')
assert.match(app, /file\?\.size === entry\.bytes && !\(await isCachedDistributionFileValid\(entry, file\)\)/,
  '缓存校验失败时必须先移除错误游戏包，再计算下载进度')
assert.match(app, /file\.stream\(\)\.getReader\(\)/, '大文件必须流式写入 OPFS')
assert.match(app, /createWritable\(\{ keepExistingData: false \}\)/)
assert.match(app, /magic !== 'FORM'/, '必须先验证 GameMaker 文件头')
assert.match(app, /WebAssembly\.Suspending/)
assert.match(app, /_mountOpfs\(\)/)
assert.match(app, /_startRunner/)
assert.match(app, /--save-folder/)
assert.match(app, /window\.EightBitGoGameSDK\?\.reportPlayable\?\.\(\)/, '游戏真正开局后必须通知播放器开始直播')
const restoreBeforeMount = app.indexOf('await window.UndertaleCloudSave?.initializeBeforeStart?.()')
const mountAfterRestore = app.indexOf('await mountRuntimeOpfs(runtime)')
assert.ok(restoreBeforeMount >= 0 && mountAfterRestore > restoreBeforeMount,
  '云端存档必须在 Butterscotch 挂载 OPFS 之前恢复')
assert.match(app, /navigator\.getGamepads/)
assert.match(saveBridge, /FORMAT = '8bitgo-undertale-opfs'/, '云存档桥必须使用 Undertale 专属快照格式')
assert.match(saveBridge, /getDirectoryHandle\(APP_ROOT/, '云存档只允许访问 Undertale 的 OPFS 根目录')
assert.match(saveBridge, /SAVE_DIR = 'saves'/, '云存档只交换游戏 saves 子目录')
assert.match(saveBridge, /PENDING_RESTORE_FILE/, '运行中的手动读档必须在重载后、挂载运行端前应用')
const keydownHandlerStart = app.indexOf("window.addEventListener('keydown'")
const keydownHandlerEnd = app.indexOf("window.addEventListener('keyup'", keydownHandlerStart)
const keydownHandler = app.slice(keydownHandlerStart, keydownHandlerEnd)
assert.match(keydownHandler, /event\.key === 'Escape' \|\| event\.keyCode === 27 \? 90 : event\.keyCode/,
  'Esc 应映射为确认键，避免 Butterscotch 将长按误判为退出')
assert.match(keydownHandler, /runtime\._onKeyDown\(keyCode\)/,
  '映射后的确认键必须传给游戏运行端')
assert.match(index, /location\.hostname === '8bitgo-undertale\.pages\.dev'[\s\S]*?location\.replace\('https:\/\/undertale\.8bitgo\.com\/web\/undertale\/' \+ location\.search \+ location\.hash\)/,
  '旧 Pages 地址必须保留语言并跳转到可读取资源的正式域名')
assert.equal(distribution.format, '8bitgo.undertale.distribution.v1')
assert.equal(distribution.resourceBase, 'https://html5.8bitgo.com/undertale/')
assert.deepEqual(distribution.allowedPageOrigins, ['https://8bitgo.com', 'https://*.8bitgo.com', 'https://8bitgo-undertale.pages.dev'])
assert.match(distribution.sourceArchiveSha256, /^[0-9a-f]{64}$/)
assert.ok(distribution.excludedFiles?.some((item) => item.path === 'splash.png'), '未说明分发包中不需要的桌面启动图')
for (const name of ['D3DX9_43.dll', 'steam_api.dll', 'UNDERTALE.exe']) {
  assert.ok(distribution.excludedFiles.some((item) => item.path === name), `未记录跳过的桌面文件：${name}`)
}
assert.ok(distribution.files.length > 0)
assert.equal(distribution.files.reduce((sum, item) => sum + item.bytes, 0), distribution.totalBytes)
assert.ok(distribution.files.some((item) => item.path === 'data.win'))
for (const item of distribution.files) {
  assert.ok(!item.path.startsWith('/') && !item.path.split('/').includes('..'), `授权清单存在不安全路径：${item.path}`)
  assert.ok(Number.isSafeInteger(item.bytes) && item.bytes >= 0, `授权清单文件大小无效：${item.path}`)
  assert.match(item.crc32, /^[0-9a-f]{8}$/, `授权清单缺少 ZIP CRC-32：${item.path}`)
}
assert.equal(distributionV2.format, '8bitgo.undertale.distribution.v2')
assert.deepEqual(Object.keys(distributionV2.variants).sort(), ['de', 'en', 'es', 'fr', 'zh-Hans'],
  '语言选择器和授权分发清单必须拥有相同的语言版本')
const gameLanguageEntries = builtinWebGameFor('undertale')?.romLanguages ?? {}
assert.deepEqual(Object.keys(gameLanguageEntries).sort(), ['de', 'en', 'es', 'fr', 'zh-Hans'],
  '8BitGo 游戏页语言选择器必须展示 Undertale 的全部五种 ROM 版本')
assert.equal(gameLanguageEntries.fr, 'https://undertale.8bitgo.com/web/undertale/?lang=fr',
  '法语 ROM 必须从可读取资源的正式域名启动')
assert.equal(gameLanguageEntries.de, 'https://undertale.8bitgo.com/web/undertale/?lang=de',
  '德语 ROM 必须从可读取资源的正式域名启动')
assert.match(detailPage, /lang === 'de' && undertaleLanguageUrls\.de \? 'de'/,
  '德语站点访问 UNDERTALE 时必须默认选择德语游戏资源')
assert.match(detailPage, /const detailRomLangs = undertaleRomLangs\.length \? undertaleRomLangs : romLangs/,
  '游戏页支持语言应来自实际可选的内置网页游戏版本')
assert.match(detailPage, /inLanguage: detailRomLangs/,
  '结构化数据必须包含实际可启动的德语版本')
assert.match(detailPage, /GameIntroFacts[^\n]+romLangs=\{detailRomLangs\}/,
  '详情页支持语言信息必须展示实际可选的德语版本')
for (const language of ['es', 'fr', 'de', 'zh-Hans']) {
  const variant = distributionV2.variants[language]
  assert.match(variant.sha256, /^[0-9a-f]{64}$/, `${language} data.win 必须有 SHA-256 内容标识`)
  assert.equal(variant.path, `data.${language}-${variant.sha256.slice(0, 16)}.win`,
    `${language} 本地数据文件名必须与内容哈希对应`)
  assert.equal(variant.remotePath, `variants/${language}/${variant.sha256}/data.win`,
    `${language} 数据必须从独立语言目录按内容哈希读取`)
  assert.equal(variant.path, `data.${language}-${variant.sha256.slice(0, 16)}.win`,
    `${language} 数据的本地文件名必须与内容哈希对应`)
  assert.ok(Number.isSafeInteger(variant.bytes) && variant.bytes > 0,
    `${language} 授权资源必须记录有效文件大小`)
  assert.match(variant.crc32, /^[0-9a-f]{8}$/, `${language} 授权资源必须记录 CRC-32`)
}
assert.equal(distributionV2.resourceBase, distribution.resourceBase, '两版清单必须使用同一授权资源入口')
assert.equal(distributionV2.resourceBase, 'https://html5.8bitgo.com/undertale/')
assert.match(app, /DISTRIBUTION_RESOURCE_BASE = 'https:\/\/html5\.8bitgo\.com\/undertale\//)
assert.match(app, /DISTRIBUTION_ALLOWED_PAGE_ORIGINS = \['https:\/\/8bitgo\.com', 'https:\/\/\*\.8bitgo\.com', 'https:\/\/8bitgo-undertale\.pages\.dev'\]/)
assert.match(app, /host === '8bitgo\.com' \|\| host\.endsWith\('\.8bitgo\.com'\) \|\| host === '8bitgo-undertale\.pages\.dev'/,
  '只允许主站、本站 HTTPS 子域和固定 UNDERTALE Pages 项目启动远端授权包')
assert.match(app, /mode: 'cors'/)
assert.match(app, /credentials: 'omit'/, '远端游戏资源请求不得携带站点 Cookie')
assert.match(app, /DISTRIBUTION_CHUNK_BYTES = 8 \* 1024 \* 1024/, '大文件必须分段下载，便于断点续传')
assert.match(app, /await startAuthorizedGame\(\)/, '主站打开后应自动下载授权资源并启动')
assert.match(app, /function updateProgress\(done, total\)/, '启动页只按资源总字节更新单条进度')
assert.match(app, /function installFogUniformPrecisionCompat\(\)/, 'WebGL 雾颜色 uniform 必须显式统一精度')
assert.ok(app.includes('uniform highp vec4 uFogColor'), '必须把两个着色器阶段的 uFogColor 精度统一为 highp')
const runtimeLoader = app.indexOf('async function loadRuntime()')
const compatInstall = app.indexOf('installFogUniformPrecisionCompat()', runtimeLoader)
const runtimeImport = app.indexOf("await import('/web/undertale/runtime/butterscotch.mjs')", runtimeLoader)
assert.ok(runtimeLoader >= 0 && compatInstall > runtimeLoader && runtimeImport > compatInstall,
  'WebGL 精度兼容层必须在运行端创建前安装')
assert.match(app, /installFogUniformPrecisionCompat\(\)\s*initialize\(\)\.catch\(/,
  'WebGL 精度兼容层必须在页面初始化与运行端预热之前安装')
assert.doesNotMatch(app, /https?:\/\/(?:steamrip|dos\.zone|github\.com\/ThePenguin-developer)/i,
  '本地运行端不得含第三方游戏数据或未授权仓库地址')
assert.doesNotMatch(app, /https?:\/\/(?!(?:html5\.8bitgo\.com\/undertale\/|8bitgo-undertale\.pages\.dev(?:\/|')))[^'"\s]*undertale/i,
  '授权游戏数据只能从已核验的资源域或固定 UNDERTALE Pages 项目读取')

assert.match(serviceWorker, /distribution-manifest\.json/, 'Service Worker 应缓存小型资源清单，离线时仍可启动本机副本')
assert.ok(serviceWorker.includes("if (url.pathname === `${BASE}distribution-manifest.json`)") &&
  serviceWorker.indexOf('fetch(request)') < serviceWorker.indexOf('caches.match(request)'),
  '授权包版本清单联网时必须先取最新版，断网时才使用缓存')
assert.doesNotMatch(serviceWorker, /html5\.8bitgo\.com|data\.win|game\.unx|\.ogg/i, 'Service Worker 不得代理或缓存商业游戏数据')

console.log(`UNDERTALE ${dist ? 'dist' : 'source'} 本地运行端完整：${relativeFiles.length} 个文件，未包含游戏数据`)
