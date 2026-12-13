/*
  PvZ 发布前的离线完整性检查。

  线上资源可达性由 pvz:check-assets 负责；这里专门挡住不需要联网也能发现的事故：
  多语言片段分叉、语言包写错 FS 名、共用运行脚本漏进 dist、WASM 被误换，以及安全修复回退。
*/
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..')
const useDist = process.argv.includes('--dist')
const root = useDist ? resolve(repo, 'dist/client/web/PvZ') : resolve(repo, 'public/web/PvZ')
const sourceRoot = resolve(repo, 'public/web/PvZ')
const html5AdapterPath = resolve(repo, 'src/emulator/adapters/html5.ts')
const emulatorToolsPath = resolve(repo, 'src/emulator/EmulatorTools.tsx')
const snippet = readFileSync(resolve(repo, 'scripts/pvz-web/autoplay-snippet.html'), 'utf8')
const START = '<!-- PvZ_AUTOPLAY_START -->'
const END = '<!-- PvZ_AUTOPLAY_INJECTED -->'
const SHELL_VERSION = '20261213-html5-data-route-120s-stall'
const WASM_SHA256 = '851072d991cc7f5770244b9be7204ed03ff5ee769101446987bbd3e1329ec3a6'

const errors = []
const ok = (condition, message) => { if (!condition) errors.push(message) }
const text = (path) => readFileSync(path, 'utf8')
const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')

if (existsSync(html5AdapterPath)) {
  const html5Adapter = text(html5AdapterPath)
  ok(html5Adapter.includes(`const PVZ_SHELL_VERSION = '${SHELL_VERSION}'`), 'HTML5 播放器没有锁定当前 PvZ 外壳版本')
  ok(
    html5Adapter.includes("const pagesEntry = typeof options.game === 'string' ? versionHtml5Entry(options.game) : null")
      && html5Adapter.includes('let frameEntry = cnMirror?.url ?? pagesEntry')
      && html5Adapter.includes('iframe.src = frameEntry as string'),
    'HTML5 播放器没有给 PvZ 入口补发布代次',
  )
}

if (existsSync(emulatorToolsPath)) {
  const tools = text(emulatorToolsPath)
  const guard = 'if (!props.handle || props.caps.size === 0) return null'
  const ready = 'function ReadyEmulatorTools('
  ok(tools.includes(guard) && tools.indexOf(guard) < tools.indexOf(ready), '工具栏能力晚到保护不在无 Hook 外壳中')
  ok(!tools.slice(tools.indexOf(ready)).includes('if (!handle || caps.size === 0) return null'), '工具栏又在 Hook 中途提前返回，会触发 React #310 白屏')
}

function extractSnippet(html) {
  const start = html.indexOf(START)
  const end = html.indexOf(END)
  if (start < 0 || end < start) return ''
  return html.slice(start, end + END.length)
}

function safeRelativePath(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024 &&
    !value.startsWith('/') && !value.includes('\\') && !value.includes('\0') &&
    !/^[a-z][a-z0-9+.-]*:/i.test(value) &&
    !value.split('/').some((part) => part === '.' || part === '..')
}

for (const locale of ['cn', 'en', 'de', 'fr', 'es', 'it']) {
  const htmlPath = resolve(root, locale, 'index.html')
  const manifestPath = resolve(root, locale, 'pvz-manifest.json')
  ok(existsSync(htmlPath), `${locale}/index.html 缺失`)
  ok(existsSync(manifestPath), `${locale}/pvz-manifest.json 缺失`)
  if (!existsSync(htmlPath) || !existsSync(manifestPath)) continue

  const html = text(htmlPath)
  const config = ({
    cn: "window.PVZ_LOCALE='zh';window.PVZ_MANIFEST_URL='cn/pvz-manifest.json?v=4';",
    en: "window.PVZ_LOCALE='en';window.PVZ_MANIFEST_URL='en/pvz-manifest.json?v=4';",
    de: "window.PVZ_LOCALE='de';window.PVZ_MANIFEST_URL='de/pvz-manifest.json?v=1';",
    fr: "window.PVZ_LOCALE='fr';window.PVZ_MANIFEST_URL='fr/pvz-manifest.json?v=1';",
    es: "window.PVZ_LOCALE='es';window.PVZ_MANIFEST_URL='es/pvz-manifest.json?v=1';",
    it: "window.PVZ_LOCALE='it';window.PVZ_MANIFEST_URL='it/pvz-manifest.json?v=1';",
  })[locale]
  ok(extractSnippet(html).trimEnd() === snippet.trimEnd(), `${locale}/index.html 的自动加载片段未与唯一来源同步（运行 npm run pvz:sync-snippet）`)
  ok((html.match(/PvZ_AUTOPLAY_START/g) || []).length === 1, `${locale}/index.html 自动加载片段重复`)
  ok(html.includes('<base href=/web/PvZ/>'), `${locale}/index.html 缺少固定 base`)
  ok(!html.includes('<link rel=preload href=pvz-portable.wasm as=fetch crossorigin>'), `${locale}/index.html 仍在 preload 完整 wasm，会和 Range 下载重复耗流量`)
  ok(html.includes(`<link rel=stylesheet href=pvz-loading.css?v=${SHELL_VERSION}>`), `${locale}/index.html 没有引用当前加载画面样式`)
  ok(html.includes('id=pvz-loading-scene') && html.includes('id=pvz-loading-progress'), `${locale}/index.html 缺少游戏加载画面`)
  ok(html.includes(`<script src=pvz-wasm-loader.js?v=${SHELL_VERSION}></script>`), `${locale}/index.html 没有引用断点下载器`)
  ok(html.includes('instantiateWasm:window.__pvzInstantiateWasm'), `${locale}/index.html 没有把断点下载器接进 Emscripten`)
  ok(html.includes(`<script src=pvz-page.js?v=${SHELL_VERSION}></script>`), `${locale}/index.html 没有引用当前版本的共用运行脚本`)
  ok(html.includes('id=save-import-btn'), `${locale}/index.html 缺少游戏内读取存档按钮`)
  ok(html.includes('id=save-import-input'), `${locale}/index.html 缺少游戏内存档文件选择器`)
  ok(!html.includes('const collectedFiles'), `${locale}/index.html 又出现内联运行脚本，各语言入口会再次分叉`)
  ok(html.includes(config), `${locale}/index.html 语言或清单配置错误`)
  ok(html.includes("window.PVZ_DATA_BASE='https://html5.8bitgo.com/PvZ/properties/';"), `${locale}/index.html 没有使用网页游戏资源线路`)
  const engineAt = html.indexOf('<script src=pvz-portable.js async onerror=')
  const loaderAt = html.indexOf(`<script src=pvz-wasm-loader.js?v=${SHELL_VERSION}></script>`)
  const runtimeAt = html.indexOf(`<script src=pvz-page.js?v=${SHELL_VERSION}></script>`)
  const autoplayAt = html.indexOf(START)
  ok(loaderAt >= 0 && engineAt > loaderAt && runtimeAt > engineAt && autoplayAt > runtimeAt, `${locale}/index.html 脚本顺序错误`)

  let manifest
  try { manifest = JSON.parse(text(manifestPath)) } catch (error) { errors.push(`${locale} 清单 JSON 无效：${error.message}`); continue }
  ok(manifest?.format === '8bitgo.pvz.manifest.v2', `${locale} 不是 PvZ v2 流式清单`)
  if (manifest?.format !== '8bitgo.pvz.manifest.v2' || !Array.isArray(manifest.files) || !Array.isArray(manifest.bundles)) continue
  const entries = [...manifest.files, ...manifest.bundles]
  const fsSeen = new Set()
  for (const entry of entries) {
    ok(safeRelativePath(entry.r2) && safeRelativePath(entry.fs), `${locale} 清单包含不安全路径`)
    ok(!fsSeen.has(entry.fs), `${locale} 清单 fs 重复：${entry.fs}`)
    fsSeen.add(entry.fs)
    ok(Number.isSafeInteger(entry.size) && entry.size > 0, `${locale} 清单 size 无效：${entry.fs}`)
    ok(/^[0-9a-f]{64}$/.test(entry.sha256 || ''), `${locale} 清单 sha256 无效：${entry.fs}`)
  }
  const mains = entries.filter((entry) => entry.fs === 'main.pak')
  const expectedR2 = ({ cn: 'main.pak', en: 'en-main.pak', de: 'de-main.pak', fr: 'fr-main.pak', es: 'es-main.pak', it: 'it-main.pak' })[locale]
  ok(mains.length === 1, `${locale} 必须恰好有一个 FS main.pak`)
  ok(mains[0] && mains[0].r2 === expectedR2, `${locale} main.pak 应映射到 ${expectedR2}`)
  ok(mains[0] && mains[0].size > 40 * 1024 * 1024, `${locale} main.pak 缺少可信长度`)
  ok(!entries.some((entry) => entry.fs === 'en-main.pak'), `${locale} 存在引擎不会读取的 en-main.pak`)
  const bundle = entries.find((entry) => entry.fs === '@bundle/reanim')
  ok(bundle?.format === '8bitgo.pvz.gzip-pack.v1', `${locale} 缺少 reanim 流式包`)
  ok(bundle?.fileCount >= 2000 && bundle?.unpackedBytes > 100 * 1024 * 1024, `${locale} reanim 流式包元数据不完整`)
}

for (const name of ['pvz-page.js', 'pvz-wasm-loader.js', 'pvz-portable.js', 'pvz-portable.wasm', 'jszip.min.js', 'pvz-pack.json', 'pvz-loading.css', 'pvz-loading-scene.webp']) {
  ok(existsSync(resolve(root, name)), `${name} 缺失`)
}

if (existsSync(resolve(root, 'pvz-wasm-loader.js'))) {
  const loader = text(resolve(root, 'pvz-wasm-loader.js'))
  try { new Function(loader) } catch (error) { errors.push(`pvz-wasm-loader.js 语法错误：${error.message}`) }
  for (const marker of ['Range:', 'Content-Range', 'CACHE_PREFIX', 'idbPutMany', 'MAX_ATTEMPTS', WASM_SHA256, 'WebAssembly.instantiate']) {
    ok(loader.includes(marker), `pvz-wasm-loader.js 缺少关键保护：${marker}`)
  }
}

if (existsSync(resolve(root, 'pvz-page.js'))) {
  const runtime = text(resolve(root, 'pvz-page.js'))
  try { new Function(runtime) } catch (error) { errors.push(`pvz-page.js 语法错误：${error.message}`) }
  for (const marker of ['inspectZip', 'unpackPvzBundle', 'DecompressionStream', 'EXIT_SAVE_TIMEOUT_MS', 'saveSyncQueued = true', 'window.__pvzStartTs = Date.now()', 'if (!window.__pvzGuardedReload())', '8bitgo-save-bridge', 'buildSaveArchive', 'applySaveArchive', 'request-load', 'installMobileSoftKeyboardAssist', 'pvz-keyboard-btn']) {
    ok(runtime.includes(marker), `pvz-page.js 缺少关键保护：${marker}`)
  }
  ok(runtime.includes('hasProperties || allowBuiltInProperties'), '自动清单缺 properties/ 时仍会被旧启动校验拦截')
  // 开局云存档比较：按「上次同步的指纹」决定用云端 / 留本地 / 冲突，绝不无条件拿云端盖掉本地进度。
  const decideSource = runtime.match(/function decidePvzCloudSync\([^)]*\) \{[\s\S]*?\n\}/)?.[0]
  ok(Boolean(decideSource), 'pvz-page.js 缺少开局云存档比较 decidePvzCloudSync')
  if (decideSource) {
    const decide = new Function(`${decideSource}; return decidePvzCloudSync`)()
    const cases = [
      [['', '', '', false], 'none'],
      [['L', '', '', false], 'keep-local'],
      [['', 'C', '', false], 'use-cloud'],
      [['X', 'X', '', false], 'in-sync'],
      [['L0', 'C1', 'L0', false], 'use-cloud'],
      [['L1', 'C0', 'C0', false], 'keep-local'],
      [['L1', 'C1', 'B0', false], 'conflict'],
      [['L1', 'C1', '', false], 'conflict'],
      [['L1', 'P0', '', true], 'keep-local'],
    ]
    for (const [args, expected] of cases) {
      ok(decide(...args) === expected, `decidePvzCloudSync(${args.join(', ')}) 应为 ${expected}`)
    }
  }
  for (const marker of ['auto-final-snapshot', 'auto-final-done', 'auto-conflict', 'AUTO_CLOUD_SYNCED_KEY_PREFIX', 'if (status === "saved") writeAutoSyncedFingerprint', '"cn.8bitgo.com", "tv.8bitgo.com"']) {
    ok(runtime.includes(marker), `pvz-page.js 缺少云存档比较 / 收尾保护：${marker}`)
  }
  ok(runtime.includes('const CLOUD_SAVE_IMPORT_LIMITS = { maxArchive: 10 * MB') &&
    runtime.includes('const LOCAL_SAVE_IMPORT_LIMITS = { maxFiles: 4096 }') &&
    !runtime.includes('存档 ZIP 超过 64 MB'), '本地 PvZ 存档文件无体积上限，云端导入仍守 10 MiB')
  ok(!/response\.data instanceof ArrayBuffer && response\.data\.byteLength > 0\) \{\s*await applySaveArchive/.test(runtime),
    'pvz-page.js 又在开局无条件应用云端存档')
  ok(!runtime.includes('__pvzGuardedReload() || window.location.reload()'), '退出刷新守卫被兜底 reload 绕过')
}

try {
  const snippetJs = snippet.match(/<script>([\s\S]*)<\/script>/)?.[1] || ''
  new Function(snippetJs)
} catch (error) {
  errors.push(`autoplay-snippet.html 语法错误：${error.message}`)
}
ok(snippet.includes("DATA_VERSION || '4'"), 'PvZ 资源缓存代次不是 4')
ok(snippet.includes('FETCH_STALL_TIMEOUT_MS = 120000'), 'PvZ 大资源 Range 下载空闲超时未放宽到 120 秒')
ok(snippet.includes("fs.indexOf('reanim/') === 0"), 'reanim/ 没有按必需资源处理')
ok(snippet.includes("fs === '@bundle/reanim'"), 'reanim 流式包没有按必需资源处理')
ok(snippet.includes('allowBuiltInProperties = true'), '自动清单没有启用内置 properties/ 回退')
ok(snippet.includes('downloaded[entry.fs] = bytes'), 'IndexedDB 写入失败时没有内存回退')
for (const marker of ['RANGE_CHUNK_SIZE', "headers: { Range:", 'partPrefix(entry)', 'scheduleAutoRetry', 'AUTO_RETRY_LIMIT', "getElementById('pvz-loading-fill')", "setAttribute('aria-valuenow'"]) {
  ok(snippet.includes(marker), `自动加载片段缺少弱网保护：${marker}`)
}

const packCatalogPath = resolve(root, 'pvz-pack.json')
if (existsSync(packCatalogPath)) {
  try {
    const catalog = JSON.parse(text(packCatalogPath))
    ok(catalog.format === '8bitgo.pvz.gzip-pack.v1', 'pvz-pack.json format 错误')
    ok(/^packs\/reanim-[0-9a-f]{16}\.pvzpack\.gz$/.test(catalog.r2 || ''), 'pvz-pack.json r2 不是内容寻址路径')
    ok(/^[0-9a-f]{64}$/.test(catalog.sha256 || '') && catalog.r2?.includes(catalog.sha256.slice(0, 16)), 'pvz-pack.json 路径与 SHA-256 不一致')
    for (const locale of ['cn', 'en', 'de', 'fr', 'es', 'it']) {
      const manifest = JSON.parse(text(resolve(root, locale, 'pvz-manifest.json')))
      const bundle = manifest.bundles?.[0]
      ok(bundle?.r2 === catalog.r2 && bundle?.sha256 === catalog.sha256 && bundle?.size === catalog.size, `${locale} 清单与 pvz-pack.json 不一致`)
    }
  } catch (error) {
    errors.push(`pvz-pack.json 无效：${error.message}`)
  }
}

const expectedHashes = {
  'pvz-portable.js': 'c4b6a4928cbf3d06824b75771907d556b0f49a8b61bb23ec17a77be2d9fffadd',
  'pvz-portable.wasm': WASM_SHA256,
  'jszip.min.js': 'acc7e41455a80765b5fd9c7ee1b8078a6d160bbbca455aeae854de65c947d59e',
}
for (const [name, expected] of Object.entries(expectedHashes)) {
  const path = resolve(root, name)
  if (existsSync(path)) ok(sha256(path) === expected, `${name} 与已验收的 PvZ Portable 0.2.3 产物不一致`)
}

if (useDist && existsSync(root)) {
  for (const name of ['pvz-page.js', 'pvz-wasm-loader.js', 'pvz-portable.js', 'pvz-portable.wasm', 'jszip.min.js', 'pvz-pack.json', 'pvz-loading.css', 'pvz-loading-scene.webp']) {
    const built = resolve(root, name)
    const source = resolve(sourceRoot, name)
    if (existsSync(built) && existsSync(source)) ok(sha256(built) === sha256(source), `dist 中的 ${name} 不是 public 最新版本`)
  }
}

if (errors.length) {
  console.error(`PvZ 检查失败（${useDist ? 'dist' : 'public'}）：`)
  for (const error of errors) console.error('  - ' + error)
  process.exit(1)
}
console.log(`PvZ 检查通过（${useDist ? 'dist' : 'public'}）：多语言清单、共用运行脚本、缓存/存档保护和引擎哈希均正常`)
