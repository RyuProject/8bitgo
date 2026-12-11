#!/usr/bin/env node

/**
 * 校验 /web/terraria 的产物（prebuild / postbuild:client 都会跑）。
 *
 * 这个页面的失败形态都很安静，所以检查项都是「安静地坏掉」那一类：
 *
 *  1. **补丁掉了一处**。上游是构建产物，我们用字符串定点替换（见 patch-terraria-web.mjs）。
 *     漏一处 service worker 注册，就会给整个 8bitgo.com 装一个全局 SW；
 *     漏一处 libcurl 接线，站内请求会绕道第三方代理。这些都不会报错，只会「不太对」。
 *  2. **子路径写错**。`/_framework/dotnet.js` 这种根绝对路径在 /web/terraria 下就是 404，
 *     页面白屏且控制台只有一句含糊的模块加载失败。
 *  3. **dist 里是旧拷贝**。入口文件名不带内容哈希，肉眼分不出新旧（同 AGENTS.md §2.5）。
 *
 * `_framework/` 不在检查范围：生产中它在 R2，由 server/src/terraria.js 代理回源，
 * 本机想跑起来时把上游那份放到 public/web/terraria/_framework/（已 gitignore）即可。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { builtinWebGameFor } from '../shared/builtin-web-games.js'
import { isolatedEmbedFor } from '../shared/isolated-embeds.js'
import { WEB_GAME_PAGES } from '../deploy/cloudflare-pages/web-games-config.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const publicDir = join(root, 'public/web/terraria')
const useDist = process.argv.includes('--dist')
const runtimeDir = useDist ? join(root, 'dist/client/web/terraria') : publicDir
const fail = (message) => { console.error(`✖ Terraria 检查失败：${message}`); process.exit(1) }

const pagesEntry = 'https://terraria.8bitgo.com/web/terraria/'
if (builtinWebGameFor('terraria')?.entry !== pagesEntry) fail('内置 Web 游戏注册表没有指向 Terraria 独立 Pages')
if (isolatedEmbedFor('terraria')?.embed !== pagesEntry) fail('terraria 没用独立 Pages 注册隔离薄壳（SharedArrayBuffer 会不可用）')

const indexFile = join(runtimeDir, 'index.html')
if (!existsSync(indexFile)) fail(`缺少 ${indexFile}（先跑 npm run terraria:patch）`)
const index = readFileSync(indexFile, 'utf8')

if (!index.includes('<base href="/web/terraria/')) fail('index.html 缺 <base href="/web/terraria/">')
if (index.includes('canonical" href="https://terraria.mercurywork.shop')) fail('index.html 的 canonical 还指向上游站点')

// index.html 里的每个引用都要落在磁盘上。相对路径按 /web/terraria/ 解析
// （这正是 <base> 的作用，生产 URL 不带尾斜杠时"diablo 当成文件"那个坑同源）。
const referenced = []
for (const match of index.matchAll(/(?:src|href)="([^"]+)"/g)) {
  const url = match[1].replace(/^\.\//, '')
  if (/^(?:https?:|data:|#)/.test(url)) continue
  const relative = url.startsWith('/web/terraria/') ? url.slice('/web/terraria/'.length) : url.replace(/^\//, '')
  referenced.push(relative)
}
for (const relative of referenced) {
  const file = join(runtimeDir, relative.split('?')[0])
  if (!existsSync(file) || statSync(file).size === 0) fail(`index.html 引用了不存在的文件：${relative}`)
}

const bundleFile = join(runtimeDir, 'assets/index.js')
if (!existsSync(bundleFile)) fail('缺少 assets/index.js')
const bundle = readFileSync(bundleFile, 'utf8')
const bundleVersion = createHash('sha256').update(bundle).digest('hex').slice(0, 16)
if (!index.includes(`src="./assets/index.js?v=${bundleVersion}"`)) {
  fail('index.html 必须按 bundle 内容哈希引用 JavaScript，避免边缘缓存继续运行旧启动逻辑')
}
const contentArchive = WEB_GAME_PAGES.terraria.contentArchive
if (!contentArchive?.path || !/^[a-f0-9]{64}$/.test(contentArchive.sha256) ||
    !Number.isSafeInteger(contentArchive.sizeBytes) || !Number.isSafeInteger(contentArchive.fileCount)) {
  fail('Pages 配置缺少已校验的 Terraria 素材包信息')
}
const contentFile = `terraria-content-${contentArchive.sha256.slice(0, 16)}.tar.gz`
if (contentArchive.path !== `/game-data/${contentFile}` || contentArchive.objectKey !== `web/terraria/${contentFile}` || contentArchive.sizeBytes <= 0) {
  fail('Terraria 素材 URL、R2 键和完整 SHA-256 必须指向同一版本')
}
const optimizedUrl = new URL(contentArchive.optimizedUrl)
if (optimizedUrl.hostname !== 'download.8bitgo.com' || optimizedUrl.pathname !== `/${contentArchive.objectKey}` ||
    optimizedUrl.searchParams.get('v') !== contentArchive.sha256) {
  fail('Terraria 素材主线路必须使用带 SHA-256 版本号的 download 优选域名')
}
if (!bundle.includes(contentArchive.optimizedUrl) || !bundle.includes(contentArchive.path) || !bundle.includes(`this.next="simpledownload"`)) {
  fail('首次打开 Terraria 时必须自动安装当前版本的本站素材')
}
if (!bundle.includes(`.ContentExists-${contentArchive.sha256.slice(0, 16)}`)) {
  fail('素材标记没有绑定当前内容版本，已安装的旧包不会自动补装')
}
if (!bundle.includes('.TerrariaUiAliasesV3') || !bundle.includes('Projectile_398.xnb') ||
    !bundle.includes('MiniMinotaur.xnb') || !bundle.includes('Thunder_5.xnb') || !bundle.includes('Thunder_6.xnb')) {
  fail('旧素材版本缺少宠物纹理或雷声索引时没有迁移兼容路径')
}
if (!bundle.includes('location.origin') || !bundle.includes('setTimeout(()=>controller.abort(),6000)') ||
    !bundle.includes('this.extracting=!0,this.percent=0;try{let extracted=0,lastProgress=15,s=new URL') ||
    !bundle.includes('s=new URL("/game-data/')) {
  fail('素材安装必须优先走优选线路、保留同源回退，并在收到响应前显示进度')
}
if (!bundle.includes('h("div",{class:"step",style:"width:100%;margin:auto"},h(Progress,{percent:use(this.percent)}))') ||
    bundle.includes('正在下载并解压本站素材') || bundle.includes('h("img",{src:"logo.png"}),')) {
  fail('首次安装画面只能显示进度条')
}
if (!bundle.includes('navigator.deviceMemory') || !bundle.includes('new Blob(chunks)') ||
    !bundle.includes('m/w*15') || !bundle.includes(`extracted/${contentArchive.fileCount}*84`) ||
    bundle.includes('console.log(`extracted ${T} ${D}`)')) {
  fail('素材解包必须使用内存受限的并发写入、双阶段进度，且不能逐文件刷日志')
}
const opfsWorkerFile = join(runtimeDir, 'assets/opfs-write-worker.js')
if (!existsSync(opfsWorkerFile) || statSync(opfsWorkerFile).size === 0) fail('缺少 OPFS 同步写入 Worker')
const opfsWorker = readFileSync(opfsWorkerFile, 'utf8')
try {
  execFileSync(join(root, 'node_modules/.bin/esbuild'), [opfsWorkerFile, '--outfile=/dev/null', '--log-level=warning'], { stdio: 'pipe' })
} catch (e) {
  const detail = String(e.stderr || e.message).split('\n').slice(0, 6).join('\n')
  fail(`OPFS Worker 语法错误：\n${detail}`)
}
const opfsWorkerVersion = createHash('sha256').update(opfsWorker).digest('hex').slice(0, 16)
if (!bundle.includes(`/web/terraria/assets/opfs-write-worker.js?v=${opfsWorkerVersion}`) ||
    !bundle.includes('async function makePool(count)') || !bundle.includes('pool.write([...parts,name].join("/"),body)') ||
    !opfsWorker.includes('createSyncAccessHandle') || !opfsWorker.includes('access.write(value.subarray(written)')) {
  fail('本站素材安装没有使用版本化的 OPFS Worker 同步写入，并保留旧浏览器回退')
}

// 补丁必须在位（与 patch-terraria-web.mjs 的 FORBIDDEN_AFTER_PATCH 同源）
const forbidden = [
  ['navigator.serviceWorker.register', 'service worker 注册（根作用域，绝对不能发出去）'],
  ['staging2.velzie.rip', '第三方 wisp 代理地址'],
  ['cdn.jsdelivr.net', '第三方 CDN'],
  ['Download Assets from Steam', 'Steam 下载入口'],
  ['import("/_framework/', '根绝对路径的 _framework 入口'],
  // 对外 URL 都必须在 /web/terraria 下；`/tmp`、`/dev` 那些是 Emscripten 的虚拟文件系统路径，不算。
  [/url\(\/(?!web\/terraria\/)/i, 'CSS 里的根绝对路径'],
  [/src:"\/(?!web\/terraria\/)/, 'src 指向站点根的绝对路径'],
]
for (const [pattern, label] of forbidden) {
  const hit = pattern instanceof RegExp ? pattern.test(bundle) : bundle.includes(pattern)
  if (hit) fail(`assets/index.js 里仍有${label}：${pattern}`)
}
for (const needle of ['/web/terraria/_framework/dotnet.js', '/web/terraria/backdrop.png', '/web/terraria/app.ico']) {
  if (!bundle.includes(needle)) fail(`assets/index.js 缺少 ${needle}`)
}

/*
  **必须真解析一遍**：补丁是字符串替换，删多了/删少了括号，上面的字符串检查照样全绿，
  而线上是整页白屏 + 控制台一句 `Unexpected token ')'`（这个错误真实发生过一次：
  移除 Steam 登录路由时把收尾的 `)` 留在原地）。esbuild 只解析不打包，几十毫秒。
*/
try {
  execFileSync(join(root, 'node_modules/.bin/esbuild'), [bundleFile, '--outfile=/dev/null', '--log-level=warning'], { stdio: 'pipe' })
} catch (e) {
  const detail = String(e.stderr || e.message).split('\n').slice(0, 6).join('\n')
  fail(`assets/index.js 语法错误（补丁打坏了？）：\n${detail}`)
}

for (const name of ['assets/index.css', 'app.ico', 'backdrop.png', 'logo.png', 'AndyBold.ttf']) {
  const file = join(runtimeDir, name)
  if (!existsSync(file) || statSync(file).size === 0) fail(`缺少 ${name}`)
}
// 上游的 sw.js 与 MILESTONE 是**故意不发**的；真出现在产物里说明有人整包拷了过来。
if (readdirSync(runtimeDir).includes('sw.js')) fail('产物里出现了 sw.js —— 本站不注册 service worker，别整包拷贝')

if (useDist) {
  const mismatched = []
  const walk = (relative = '') => {
    for (const entry of readdirSync(join(runtimeDir, relative), { withFileTypes: true })) {
      const next = relative ? posix.join(relative, entry.name) : entry.name
      if (entry.isDirectory()) { walk(next); continue }
      const source = join(publicDir, next)
      if (!existsSync(source) || !readFileSync(source).equals(readFileSync(join(runtimeDir, next)))) mismatched.push(next)
    }
  }
  walk()
  if (mismatched.length) fail(`${mismatched.length} 个文件与 public/web/terraria 不一致（重新 npm run build）：${mismatched.slice(0, 5).join('、')}`)
}

const frameworkNote = existsSync(join(runtimeDir, '_framework'))
  ? '_framework 就在本地（本机可直接跑）'
  : '_framework 走 R2 代理（本机要跑请把上游那份放进 public/web/terraria/_framework/）'
console.log(`✔ Terraria ${useDist ? '部署产物' : '公开目录'}完整（补丁在位、引用齐全；${frameworkNote}）`)
