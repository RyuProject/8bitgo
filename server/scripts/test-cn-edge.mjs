// 8bitgo.com 上的大陆访客从 EdgeOne 取静态 / 只读 API（server/src/cn-edge.js + shared/cover-cdn-hint.js）。不联网。
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { cnEdgeOrigin, retargetStaticToCnEdge, retargetStaticToOrigin } from '../../shared/cover-cdn-hint.js'
import { createCnEdgeMiddleware, rewriteCssFontUrls } from '../src/cn-edge.js'

let passed = 0
const ok = (name) => { passed += 1; console.log(`  ✓ ${name}`) }

assert.equal(cnEdgeOrigin('https://8bitgo.com'), 'https://cn.8bitgo.com')
assert.equal(cnEdgeOrigin('https://www.8bitgo.com/'), 'https://cn.8bitgo.com')
assert.equal(cnEdgeOrigin('http://localhost:5173'), '')
assert.equal(cnEdgeOrigin(''), '')
ok('由站点地址推出大陆加速入口')

const tpl = `<html><head>
<link rel="preload" href="/fonts/demo.woff2" as="font" crossorigin>
<link rel="stylesheet" href="/fonts/ark-pixel/split/faces.css" media="(hover: hover)" />
<script type="module" crossorigin src="/assets/index-A.js"></script>
<link rel="modulepreload" crossorigin href="/assets/react-B.js">
<link rel="stylesheet" crossorigin href="/assets/index-C.css">
<link rel="icon" href="/favicon.ico">
<script nomodule crossorigin id="vite-legacy-entry" data-src="/assets/index-legacy-D.js">x</script>
</head><body></body></html>`
const out = retargetStaticToCnEdge(tpl, 'https://cn.8bitgo.com')
const B = 'https://cn.8bitgo.com/_cn'
assert.match(out, /<head>\n<link rel="preconnect" href="https:\/\/cn\.8bitgo\.com" crossorigin>/)
assert.ok(out.includes(`href="${B}/fonts/demo.woff2"`))
assert.ok(out.includes(`src="${B}/assets/index-A.js" onerror=`), '入口脚本带同源回退')
assert.ok(out.includes(`s.src='/assets/index-A.js'`))
assert.ok(out.includes(`href="${B}/assets/react-B.js"`))
assert.ok(out.includes(`href="${B}/assets/index-C.css" onerror="this.onerror=null;this.href='/assets/index-C.css'"`))
assert.ok(out.includes(`href="${B}/fonts/ark-pixel/split/faces.css" media="(hover: hover)" onerror=`))
assert.ok(out.includes(`data-src="${B}/assets/index-legacy-D.js"`))
assert.ok(out.includes('href="/favicon.ico"'), '其它静态不动')
assert.equal(retargetStaticToCnEdge(tpl, ''), tpl)
ok('模板里的 assets / fonts 改指加速入口，入口脚本与样式表能退回同源')

const originTpl = retargetStaticToOrigin(tpl, 'https://8bitgo.com')
assert.match(originTpl, /<head>\n<link rel="preconnect" href="https:\/\/8bitgo\.com" crossorigin>/)
assert.ok(originTpl.includes('href="https://8bitgo.com/fonts/demo.woff2"'))
assert.ok(originTpl.includes('src="https://8bitgo.com/assets/index-A.js" onerror='), '入口模块从主站加载，失败时回到当前 CN 入口')
assert.ok(originTpl.includes("s.src='/assets/index-A.js'"))
assert.ok(originTpl.includes('href="https://8bitgo.com/assets/index-C.css" onerror="this.onerror=null;this.href=\'/assets/index-C.css\'"'))
assert.ok(originTpl.includes('href="https://8bitgo.com/assets/react-B.js"'))
assert.ok(originTpl.includes('data-src="https://8bitgo.com/assets/index-legacy-D.js"'))
assert.ok(originTpl.includes('href="/favicon.ico"'), '其它静态不动')
assert.equal(retargetStaticToOrigin(tpl, 'not a URL'), tpl, '主站地址无效时保留原模板')
ok('CN 站点保留原页状态，将整张 JS/CSS 模块图切回主站并带同源退路')

assert.equal(rewriteCssFontUrls(`a{src:url('/fonts/x.woff2')}b{src:url(/fonts/y.woff2)}c{src:url("/fonts/z")}d{src:url(/img/q.png)}`),
  `a{src:url('/_cn/fonts/x.woff2')}b{src:url(/_cn/fonts/y.woff2)}c{src:url("/_cn/fonts/z")}d{src:url(/img/q.png)}`)
ok('CSS 里的 /fonts/ 改到 /_cn/fonts/（避开 EdgeOne 上没 CORS 头的旧缓存）')

// ── 中间件 ──
const dir = mkdtempSync(path.join(tmpdir(), 'cn-edge-'))
mkdirSync(path.join(dir, 'assets'))
writeFileSync(path.join(dir, 'assets', 'index-C.css'), `@font-face{src:url(/fonts/a.woff2)}`)
const mw = createCnEdgeMiddleware({ clientDir: dir, siteOrigin: 'https://8bitgo.com' })
function run(url, method = 'GET') {
  return new Promise((resolve) => {
    const headers = {}
    const res = {
      statusCode: 200,
      setHeader: (k, v) => { headers[k.toLowerCase()] = v },
      removeHeader: (k) => { delete headers[k.toLowerCase()] },
      set(obj) { for (const [k, v] of Object.entries(typeof obj === 'string' ? { [obj]: arguments[1] } : obj)) headers[k.toLowerCase()] = v; return this },
      status(c) { this.statusCode = c; return this },
      type() { return this },
      send(b) { resolve({ status: this.statusCode, headers, body: b, next: false }) },
      end() { resolve({ status: this.statusCode, headers, body: '', next: false }) },
    }
    const req = { url, method, originalUrl: url }
    mw(req, res, () => resolve({ next: true, req, headers }))
  })
}
let r = await run('/assets/x.js')
assert.equal(r.next, true); assert.equal(r.req.url, '/assets/x.js'); assert.equal(r.req.cnEdge, undefined)
r = await run('/_cn/assets/x.js')
assert.equal(r.next, true); assert.equal(r.req.url, '/assets/x.js'); assert.equal(r.req.originalUrl, '/assets/x.js')
assert.equal(r.headers['access-control-allow-origin'], 'https://8bitgo.com')
assert.equal(r.headers['cross-origin-resource-policy'], 'cross-origin')
r = await run('/_cn/api/games?x=1')
assert.equal(r.req.url, '/api/games?x=1')
assert.equal(r.headers.vary, 'Origin')
r = await run('/_cn/emulatorjs/cores/fbneo-legacy-wasm.data?v=x')
assert.equal(r.next, true); assert.equal(r.req.url, '/emulatorjs/cores/fbneo-legacy-wasm.data?v=x')
assert.equal(r.headers.vary, undefined, '静态文件不带 Vary: Origin，预热与 <script> 共用一条缓存')
assert.equal(r.headers['access-control-allow-origin'], 'https://8bitgo.com')
assert.equal(r.headers['access-control-expose-headers'], 'Content-Range, Accept-Ranges, Content-Length, Content-Encoding, ETag, Last-Modified', 'EmulatorJS 跨源续传要读 Range 与强 ETag 响应头')
for (const asset of ['/ruffle/v0.7.1/ruffle.js', '/jsdos/v8.5.3-8bitgo.9/emulators/wdosbox-x.wasm']) {
  r = await run(`/_cn${asset}`)
  assert.equal(r.next, true); assert.equal(r.req.url, asset)
  assert.equal(r.headers.vary, undefined); assert.equal(r.headers['access-control-allow-origin'], 'https://8bitgo.com')
}
ok('/_cn 前缀剥掉后交给原路由，固定带 CORS / CORP 头（含 EmulatorJS / Ruffle / js-dos）')
r = await run('/_cn/admin/x'); assert.equal(r.status, 404)
r = await run('/_cn/../server/.env'); assert.equal(r.status, 404)
r = await run('/_cn/assets/..%2f..%2fetc%2fpasswd.css'); assert.equal(r.status, 404)
r = await run('/_cn/ppsspp/x.js'); assert.equal(r.status, 404, 'PSP 只放名单里的核心文件')
for (const name of ['PPSSPPSDL.js', 'range-prefetch-worker.js']) {
  r = await run(`/_cn/ppsspp/v0dbfaca/v40/${name}`); assert.equal(r.next, true, `${name} 是同源挂住时的备用线路`)
  assert.equal(r.req.url, `/ppsspp/v0dbfaca/v40/${name}`)
}
r = await run('/_cn/ppsspp/v0dbfaca/v40/local-disc-sw.js'); assert.equal(r.status, 404, 'Service Worker 必须同源')
r = await run('/_cn/ppsspp/v0dbfaca/v19/host.js'); assert.equal(r.status, 404)
for (const name of ['PPSSPPSDL.wasm', 'PPSSPPSDL.data', 'PPSSPPSDL.vfpu.data', 'PPSSPPSDL.fonts.data', 'PPSSPPSDL.extra.data']) {
  r = await run(`/_cn/ppsspp/v0dbfaca/v19/${name}`)
  assert.equal(r.next, true); assert.equal(r.req.url, `/ppsspp/v0dbfaca/v19/${name}`); assert.equal(r.req.cnEdge, true)
}
{
  const { staticCacheHeaders } = await import('../src/cache.js')
  const headers = new Map()
  const fake = (cnEdge) => ({ req: { cnEdge }, setHeader: (k, v) => headers.set(k, v), getHeader: (k) => headers.get(k) })
  staticCacheHeaders(fake(true), '/dist/client/ppsspp/v0dbfaca/v19/PPSSPPSDL.wasm')
  assert.equal(headers.get('Cross-Origin-Resource-Policy'), 'cross-origin', '经加速入口的 PSP 核心必须允许跨源加载')
  staticCacheHeaders(fake(false), '/dist/client/ppsspp/v0dbfaca/v19/PPSSPPSDL.wasm')
  assert.equal(headers.get('Cross-Origin-Resource-Policy'), 'same-origin', '同源请求仍只许同源')
}
ok('只放行 assets / fonts / api / 三个模拟器目录，路径穿越 404')
r = await run('/_cn/assets/index-C.css')
assert.equal(r.status, 200); assert.equal(r.body, '@font-face{src:url(/_cn/fonts/a.woff2)}')
assert.match(r.headers['cache-control'], /immutable/)
ok('样式表现场改写字体地址')

// 直播信令的 socket.io 客户端（2026-11-19：大陆访客经 Cloudflare 取同源那份要 26～30 秒，直播 8 秒就放弃）
{
  const real = readFileSync(new URL('../node_modules/socket.io/client-dist/socket.io.min.js', import.meta.url), 'utf8')
  for (const name of ['socket.io.min.js', 'socket.io.js']) {
    r = await run(`/_cn/socket.io/${name}`)
    assert.equal(r.next, false, `${name} 在加速入口这里直接发，不交给后面的路由（engine.io 只认原始路径）`)
    assert.equal(r.status, 200)
    assert.match(r.headers['content-type'], /javascript/)
    assert.equal(r.headers['access-control-allow-origin'], 'https://8bitgo.com', '前端按 CommonJS 取源码，跨域要 CORS')
    assert.equal(r.headers['cross-origin-resource-policy'], 'cross-origin', 'PSP 那类 require-corp 隔离页也要能加载')
    assert.equal(r.headers.vary, undefined, '不能带 Vary: Origin，否则 fetch 与 <script> 各存一份')
    assert.match(r.headers['cache-control'], /max-age=3600/, 'URL 不带版本、EdgeOne 清不了缓存：只缓存一小时')
    assert.match(r.headers.etag, /^"sio-\d+\.\d+\.\d+-socket\.io/)
  }
  r = await run('/_cn/socket.io/socket.io.min.js?v=1')
  assert.equal(r.status, 200); assert.equal(r.body, real, '发的就是服务端 socket.io 包里那份客户端')
  const etag = r.headers.etag
  const r304 = await new Promise((resolve) => {
    const headers = {}
    const res = {
      statusCode: 200,
      setHeader: (k, v) => { headers[k.toLowerCase()] = v },
      removeHeader: (k) => { delete headers[k.toLowerCase()] },
      set(obj) { for (const [k, v] of Object.entries(obj)) headers[k.toLowerCase()] = v; return this },
      status(c) { this.statusCode = c; return this },
      type() { return this },
      send(b) { resolve({ status: this.statusCode, body: b }) },
      end() { resolve({ status: this.statusCode, body: '' }) },
    }
    mw({ url: '/_cn/socket.io/socket.io.min.js', method: 'GET', headers: { 'if-none-match': etag } }, res, () => resolve({ next: true }))
  })
  assert.equal(r304.status, 304, 'EdgeOne 复验命中 ETag 时不重发正文')
  for (const bad of ['/_cn/socket.io/socket.io.js.map', '/_cn/socket.io/socket.io.esm.min.js', '/_cn/socket.io/?EIO=4&transport=polling', '/_cn/socket.io/../package.json']) {
    r = await run(bad)
    assert.equal(r.status, 404, `${bad} 不放行：这不是信令反代`)
  }
  r = await run('/_cn/socket.io/socket.io.min.js', 'POST')
  assert.equal(r.status, 405)
  const missing = createCnEdgeMiddleware({ clientDir: dir, siteOrigin: 'https://8bitgo.com', socketIoClientDir: '' })
  const r404 = await new Promise((resolve) => {
    const res = { statusCode: 200, setHeader() {}, removeHeader() {}, set() { return this }, status(c) { this.statusCode = c; return this }, type() { return this }, send() { resolve(this.statusCode) }, end() { resolve(this.statusCode) } }
    missing({ url: '/_cn/socket.io/socket.io.min.js', method: 'GET', headers: {} }, res, () => resolve('next'))
  })
  assert.equal(r404, 404, '找不到 socket.io 包时回 404，前端退回同源')
}
ok('加速入口发 socket.io 浏览器客户端（带 CORS / CORP / ETag，只放两份文件）')

// ── 接线 ──
const ssr = readFileSync(new URL('../src/ssr.js', import.meta.url), 'utf8')
assert.match(ssr, /if \(cnSite && req\.assetsFromOrigin\) page = retargetStaticToOrigin\(page, publicSiteUrl\(\)\)/, '大陆入口收到 __assets=origin 时，从主站加载静态图且保留当前页 sessionStorage')
assert.match(ssr, /const cacheControl = cnSite && req\.assetsFromOrigin\s*\? CACHE\.none/, '大陆入口主站资源退路不缓存 HTML，避免边缘忽略查询参数时串给正常访客')
assert.match(ssr, /else if \(coverHint === 'cn' && !req\.assetsFromOrigin\) page = retargetStaticToCnEdge/, '大陆主域与 CN 子域共用 EdgeOne URL，origin 退路仍不改写')
const api = readFileSync(new URL('../../src/services/api.ts', import.meta.url), 'utf8')
assert.match(api, /SAME_ORIGIN && method === 'GET' && !admin && !hasAuth \? cnEdgeApiBase\(\)/, '只有只读、非后台、未带认证信息的请求走加速入口')
assert.match(api, /markCnEdgeApiFailed\(\)/)
assert.match(api, /if \(result\.response\.status >= 502 && result\.response\.status <= 504\) \{\s*\/\/ 标记整个会话退回同源[\s\S]*?markCnEdgeApiFailed\(\)/, '加速网关报错后本次会话不再重复等待故障入口')
assert.match(api, /catch \(err\) \{\s*if \(signal\?\.aborted\) throw err[\s\S]*?result = await readSourceResponse\(`\$\{API_URL\}\$\{path\}`\)\s*\}\s*\/\/ 只对加速入口本身/, '同源回退失败不应被误捕获并重复请求')
assert.match(api, /CN_EDGE_API_TIMEOUT_MS = 8_000/, 'EdgeOne 只读请求需要较短时限，挂起时及时回到同源')
assert.match(api, /const text = await response\.text\(\)/, 'API 正文读取必须和响应头处于同一时限内')
const vite = readFileSync(new URL('../../vite.config.ts', import.meta.url), 'utf8')
assert.match(vite, /if \(hostType === 'html'\) return undefined[\s\S]*?return \{ relative: true \}/, 'chunk 预加载要相对引用方解析，否则大陆页面会下两遍')
assert.match(vite, /Worker-\[\\w-\]\+\\\.js\$\/\.test\(filename\)\) \{\s*return \{ runtime: `self\.location\.origin\+/, 'Worker 必须同源加载：浏览器禁止跨源 Worker')
const paths = readFileSync(new URL('../../src/emulator/paths.ts', import.meta.url), 'utf8')
assert.match(paths, /const edge = cnEdgeApiBase\(\)\s*runtimeEdgeOrigin = edge \|\| ''/, '大陆访客的运行时一律走加速入口')
assert.doesNotMatch(paths, /readCachedRomHost/, 'ROM 探针（64KB、量延迟）不能决定 8bitgo.com 大文件的线路：大陆实测 Cloudflare 只有几 KB/s')
assert.match(paths, /if \(runtimeEdgeOrigin === null\)/, '每页只定一次线路，预热与正式加载同一个 URL')
assert.match(paths, /export const ejsBase = \(\): string => runtimeBase\('ejs', EJS_PATH\)/)
assert.match(paths, /export const ruffleBase = \(\): string => runtimeBase\('ruffle', RUFFLE_PATH\)/)
assert.match(paths, /export const jsdosBase = \(\): string => runtimeBase\('jsdos', JSDOS_PATH\)/)
assert.match(paths, /`\$\{ejsBase\(\)\}\$\{name\}\?v=/)
assert.match(paths, /`\$\{ejsBase\(\)\}\$\{relativePath\}\?v=/)
const ejs = readFileSync(new URL('../../src/emulator/adapters/emulatorjs.ts', import.meta.url), 'utf8')
// 后来又补了「内存不足」「配置 / 本地读取错误」两类不退回同源的例外（3ee587b / c3b9ece），
// 这里只钉住卡住那一条仍在：标记前必须先判 !stalled。
assert.match(ejs, /const stalled = message\.startsWith\(rt\.ejsStalled\.split\('\{stage\}'\)\[0\]\)[\s\S]{0,400}?if \(usedEjsEdge && !stalled\b[^)\n]*\) markEjsEdgeFailed\(\)/, 'EmulatorJS 卡住不退回同源，避免重试走更慢的 Cloudflare')
assert.match(ejs, /if \(usedEjsEdge && !stalled && !outOfMemory && scope !== 'config' && !opts\.keepEdge\) markEjsEdgeFailed\(\)/, '卡住、内存不足、配置 / 本地读取错误及明确标记的 ROM 故障与线路无关，不退回同源')
assert.match(ejs, /EJS_pathtodata: ejsBase\(\)/)
assert.match(ejs, /if \(usedEjsEdge\) markEjsEdgeFailed\(\)\s*console\.warn/, '入口资源加载失败后自动重试退回同源')
const ruffle = readFileSync(new URL('../../src/emulator/adapters/ruffle.ts', import.meta.url), 'utf8')
assert.match(ruffle, /script\.src = `\$\{ruffleRoot\}ruffle\.js`/)
assert.match(ruffle, /publicPath: ruffleRoot,/, 'Ruffle 核心 wasm 与入口同一条线路')
assert.match(ruffle, /markRuffleEdgeFailed\(\)\s*ruffleRoot = mainRuffleRoot/, 'ruffle.js 取不到当场切到主站同版本资源')
assert.match(ruffle, /if \(!started\) markRuffleEdgeFailed\(\)/, '开局前报错让自动重试走同源')
const jsdos = readFileSync(new URL('../../src/emulator/adapters/jsdos.ts', import.meta.url), 'utf8')
assert.match(jsdos, /loadJsdosScript\(document, `\$\{root\}js-dos\.js`/, 'js-dos 入口由有界加载器插入并设置时限')
assert.match(jsdos, /markRuntimeEdgeBad\('jsdos'\)[\s\S]{0,180}return loadFrom\(JSDOS_PATH\)/, '加速入口失败后改走同源并持久化判坏')
assert.match(jsdos, /catch \(error\) \{\s*css\.remove\(\)\s*throw error/, '失败入口清理样式后才允许重试')
assert.match(jsdos, /if \(usedJsdosEdge && !readySent\) markJsdosEdgeFailed\(\)/)
assert.match(jsdos, /pathPrefix: emulatorsPrefix,/)
assert.match(jsdos, /emulatorsGlobal\.pathPrefix = emulatorsPrefix/, '已加载的 emulators.js 要跟着换线路')
const prewarm = readFileSync(new URL('../../src/emulator/prewarm.ts', import.meta.url), 'utf8')
assert.doesNotMatch(prewarm, /\$\{(RUFFLE|JSDOS)_PATH\}/, '预热与正式加载必须同一个 URL')
assert.match(prewarm, /warmHttpCache\(ppssppAsset\('PPSSPPSDL\.wasm'\), signal\)/, 'PSP 预热与桥取同一个 wasm 地址并接受悬停取消信号')
assert.match(paths, /\$\{ppssppUsingEdge\(\) \? '&edge=cn' : ''\}/, '大陆访客在 PSP iframe 地址上带 edge=cn')
ok('SSR / API / 构建配置 / 模拟器引擎接线')

console.log(`\n${passed} 项通过`)
