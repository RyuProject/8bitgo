import assert from 'node:assert/strict'
import { coverCdnProbeUrl, coverTransformationsAllowed, isCoverTransformUrl, reportCoverCdnFailure, selectedCoverCdn, startCoverCdnProbe, subscribeCoverCdn } from '../src/services/coverCdn.ts'
import { ASSETS_ORIGIN_QUERY, coverCdnHint, retargetStaticToCnEdge, stripCoverCdnQuery, stripQueryParam } from '../shared/cover-cdn-hint.js'
import { readFileSync } from 'node:fs'

const main = 'https://image.8bitgo.com'
const cn = 'https://image-cn.8bitgo.com'
const candidates = [main, cn]
const config = { candidates, preferred: main, cnBase: cn, transformEnabled: true }

assert.equal(
  coverCdnProbeUrl(cn, 'covers/game cover.webp', cn, true),
  `${cn}/cdn-cgi/image/width=16,quality=30,format=webp,fit=scale-down/covers/game%20cover.webp`,
)
assert.equal(
  coverCdnProbeUrl(main, 'covers/game.webp', cn, false),
  `${main}/covers/game.webp`,
)

const values = new Map()
let probeCount = 0
globalThis.window = {
  localStorage: {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  },
  setTimeout,
  clearTimeout,
}
globalThis.Image = class FakeImage {
  set src(url) {
    if (!url) return
    probeCount++
    const delay = url.includes('image-cn.8bitgo.com') ? 5 : 30
    setTimeout(() => this.onload?.(), delay)
  }
}

let changes = 0
subscribeCoverCdn(() => changes++)
startCoverCdnProbe('covers/game.webp', config)
await new Promise((resolve) => setTimeout(resolve, 60))

assert.equal(selectedCoverCdn(candidates), cn, '应选择较快的 CDN')
assert.equal(probeCount, 2, '每轮只对两域各发一个轻量探测')
assert.equal(changes, 1, '胜出域名不同于默认值时通知封面重算 URL')
assert.match(values.get('8bitgo.cover-cdn.v1'), /image-cn\.8bitgo\.com/)

// 缓存命中时直接复用结果，不重复发探测图。
startCoverCdnProbe('covers/another.webp', config)
await new Promise((resolve) => setTimeout(resolve, 10))
assert.equal(probeCount, 2)

// 边缘已经定了就不测速
startCoverCdnProbe('covers/third.webp', { ...config, candidates: [main, cn, 'https://x.example'], decided: true })
await new Promise((resolve) => setTimeout(resolve, 10))
assert.equal(probeCount, 2, 'decided 时不发探测')

// 故障切换：同一域名三张不同的图失败才切；同一张图反复失败不算
reportCoverCdnFailure(`${cn}/covers/a.webp`, candidates)
reportCoverCdnFailure(`${cn}/covers/a.webp`, candidates)
reportCoverCdnFailure(`${cn}/covers/b.webp`, candidates)
assert.equal(selectedCoverCdn(candidates, main), cn, '两张不同的图失败还不切')
reportCoverCdnFailure(`${cn}/covers/c.webp`, candidates)
assert.equal(selectedCoverCdn(candidates, main), main, '三张不同的图失败切到主域')
await new Promise((resolve) => setTimeout(resolve, 5))
assert.equal(changes, 2, '切换时通知封面重算')
// 两边都坏：不再来回切
for (const k of ['a', 'b', 'c']) reportCoverCdnFailure(`${main}/covers/${k}.webp`, candidates)
assert.equal(selectedCoverCdn(candidates, main), cn, '两边都坏时留在原测速结果')

// 变换额度耗尽（429 err=9422）：变换图失败不算封面域故障，两张不同的变换图失败后整页停用变换。
{
  const before = selectedCoverCdn(candidates, main)
  const changesBefore = changes
  assert.equal(coverTransformationsAllowed(), true, '未配置暂停日期时默认允许变换')
  assert.equal(isCoverTransformUrl(`${cn}/cdn-cgi/image/width=240,quality=60,format=webp,fit=scale-down/covers/x.webp`), true)
  assert.equal(isCoverTransformUrl(`${cn}/covers/x.webp`), false)
  reportCoverCdnFailure(`${cn}/cdn-cgi/image/width=240,quality=60,format=webp,fit=scale-down/covers/x.webp`, candidates)
  reportCoverCdnFailure(`${cn}/cdn-cgi/image/width=240,quality=60,format=webp,fit=scale-down/covers/x.webp`, candidates)
  assert.equal(coverTransformationsAllowed(), true, '同一张变换图反复失败不停用变换')
  for (const k of ['y', 'z', 'w']) reportCoverCdnFailure(`${cn}/cdn-cgi/image/width=160,quality=60,format=webp,fit=scale-down/covers/${k}.webp`, candidates)
  assert.equal(coverTransformationsAllowed(), false, '多张不同的变换图失败后本页停用变换')
  assert.equal(selectedCoverCdn(candidates, main), before, '变换失败不能触发换封面域')
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(changes, changesBefore + 1, '停用变换时通知封面改用原图')
}

// 边缘提示
assert.equal(coverCdnHint({ cnSite: true, country: 'US' }), 'cn')
assert.equal(coverCdnHint({ queryValue: 'cn' }), 'cn')
assert.equal(coverCdnHint({ country: 'US' }), 'main')
assert.equal(coverCdnHint({ country: 'CN' }), '', '大陆访客没带改写参数时不能渲染成 cn（会污染共用缓存）')
assert.equal(coverCdnHint({ country: 'XX' }), '')
assert.equal(coverCdnHint({}), '')
assert.deepEqual(stripCoverCdnQuery('/de/games/x?__cdn=cn'), { url: '/de/games/x', value: 'cn' })
assert.deepEqual(stripCoverCdnQuery('/games?page=2&__cdn=cn'), { url: '/games?page=2', value: 'cn' })
assert.deepEqual(stripCoverCdnQuery('/games?&__cdn=cn'), { url: '/games', value: 'cn' })
assert.deepEqual(stripCoverCdnQuery('/games?page=2'), { url: '/games?page=2', value: '' })
assert.deepEqual(stripCoverCdnQuery('/games'), { url: '/games', value: '' })
assert.deepEqual(stripCoverCdnQuery('/games?__cdn=%E0%A4'), { url: '/games', value: '' }, '坏的百分号编码不能让中间件抛错')

// 兜底页「改用主站资源重新载入」的参数（2026-11-16 诊断包 #761）：和 __cdn 一起剥，顺序无关
assert.equal(ASSETS_ORIGIN_QUERY, '__assets')
assert.deepEqual(stripQueryParam('/games/x?__assets=origin&__cdn=cn', ASSETS_ORIGIN_QUERY), { url: '/games/x?__cdn=cn', value: 'origin' })
assert.deepEqual(stripQueryParam('/games?page=2&__assets=origin', ASSETS_ORIGIN_QUERY), { url: '/games?page=2', value: 'origin' })
assert.deepEqual(stripQueryParam('/games?page=2', ASSETS_ORIGIN_QUERY), { url: '/games?page=2', value: '' })

// 接线：参数在 normalizeUrl 之前剥掉，SSR 写 meta，客户端读同一个 meta
const index = readFileSync(new URL('../server/src/index.js', import.meta.url), 'utf8')
assert.ok(index.indexOf('stripCoverCdnQuery(req.url)') < index.indexOf('app.use(normalizeUrl)'), '__cdn 必须在 normalizeUrl 之前剥掉')
assert.ok(index.indexOf('stripQueryParam(req.url, ASSETS_ORIGIN_QUERY)') < index.indexOf('app.use(normalizeUrl)'), '__assets 必须在 normalizeUrl 之前剥掉')
const ssr = readFileSync(new URL('../server/src/ssr.js', import.meta.url), 'utf8')
assert.match(ssr, /coverCdnHint\(\{[\s\S]*?queryValue: req\.coverCdnQuery/)
assert.match(ssr, /if \(cnSite && req\.assetsFromOrigin\) page = retargetStaticToOrigin\(/, '大陆资源兜底保持从主站取资源')
assert.match(ssr, /else if \(coverHint === 'cn' && !req\.assetsFromOrigin\) page = retargetStaticToCnEdge\(/, '主域和 CN 子域统一到同一条 EdgeOne 资源 URL')
assert.match(ssr, /page = preloadSsrStylesheet\(page, canPreloadSsrCss\)/, 'SSR 仅对可复用的地区 URL 提前预载 CSS')
assert.match(ssr, /const canPreloadSsrCss = !notFound && \(cnSite \|\| coverHint === 'cn' \|\| coverHint === 'main' \|\| Boolean\(req\.assetsFromOrigin\)\)/, '仅已知地区与固定资源兜底页提前预载 CSS')
const cnHostStatic = retargetStaticToCnEdge('<head><link rel="stylesheet" crossorigin href="/assets/index.css"></head>', 'https://cn.8bitgo.com')
assert.match(cnHostStatic, /href="https:\/\/cn\.8bitgo\.com\/_cn\/assets\/index\.css"/, 'CN 子域必须与主域大陆变体使用相同的可缓存资源 URL')
assert.match(ssr, /page = promoteSsrStylesheet\(page\)/, 'SSR 在地区静态资源改写后提前发现阻塞样式')
assert.match(ssr, /COVER_CDN_META/)
// 边缘路由（public/edge-route-v6.js）在 <head> 里同步读 <html data-8bitgo-cdn>：meta 在 </head> 前，那时还没解析到
assert.match(ssr, /if \(coverHint\) page = page\.replace\(\/<html\\b\/, `<html data-8bitgo-cdn="\$\{coverHint\}"`\)/)
const edgeRoute = readFileSync(new URL('../public/edge-route-v6.js', import.meta.url), 'utf8')
assert.match(edgeRoute, /var HINT_ATTR = 'data-8bitgo-cdn'/)
assert.doesNotMatch(edgeRoute, /<\/head/i, '内联路由源码不能含 HTML head 结束标记')
const indexHtml = readFileSync(new URL('../index.html', import.meta.url), 'utf8')
assert.equal((indexHtml.match(/<!-- 8bitgo-ssr-head -->/g) || []).length, 1, '模板必须有唯一的 SSR head 插入点')
const criticalCssPreloadMarker = '<!-- 8bitgo-ssr-critical-css-preload -->'
assert.equal((indexHtml.match(/<!-- 8bitgo-ssr-critical-css-preload -->/g) || []).length, 1, '模板必须有唯一的 CSS 早期预载插入点')
const criticalCssMarker = '<!-- 8bitgo-ssr-critical-css -->'
assert.equal((indexHtml.match(/<!-- 8bitgo-ssr-critical-css -->/g) || []).length, 1, '模板必须有唯一的早期 CSS 插入点')
assert.match(ssr, /SSR_HEAD_MARKER/)
assert.match(ssr, /injectOnce\(templatePage, SSR_HEAD_MARKER/, '语言预载必须先写入模板专用插入点')
assert.match(ssr, /injectOnce\(page, SSR_HEAD_MARKER, headHtml\)/, 'SSR head 只能写入模板专用插入点')
assert.doesNotMatch(ssr, /<\/head/i, 'SSR 不得搜索或替换 HTML head 结束标签')
const { EDGE_ROUTE_INLINE_OPEN, EDGE_ROUTE_PLACEHOLDER, inlineEdgeRouteHtml } = await import('./lib/edge-route-inline.mjs')
assert.ok(indexHtml.includes(EDGE_ROUTE_PLACEHOLDER), 'HTML 必须保留构建时内联选路的位置')
assert.ok(!/<script[^>]+src="\/edge-route-v6\.js"/.test(indexHtml), 'HTML 源码不应再为同步选路脚本发起单独请求')
assert.ok(!/<link[^>]+rel="preload"[^>]+edge-route-v6\.js/.test(indexHtml), 'HTML 源码不应保留已无用的选路脚本预载')
const inlinedIndexHtml = inlineEdgeRouteHtml(indexHtml, edgeRoute)
assert.ok(inlinedIndexHtml.includes(edgeRoute.trimEnd()), '构建转换必须内联完整选路脚本')
const routeInlineStart = inlinedIndexHtml.indexOf(EDGE_ROUTE_INLINE_OPEN)
const routeInlineEnd = inlinedIndexHtml.indexOf('\n</script>', routeInlineStart)
const criticalCssPreloadMarkerAt = inlinedIndexHtml.indexOf(criticalCssPreloadMarker)
const ssrHeadMarkerAt = inlinedIndexHtml.indexOf('<!-- 8bitgo-ssr-head -->')
const actualHeadCloseAt = inlinedIndexHtml.indexOf('</head>', ssrHeadMarkerAt)
assert.ok(routeInlineStart >= 0 && routeInlineEnd > routeInlineStart, '内联路由脚本必须有完整边界')
assert.ok(criticalCssPreloadMarkerAt >= 0 && criticalCssPreloadMarkerAt < routeInlineStart, 'CSS 预载槽位必须早于同步选路脚本')
assert.ok(ssrHeadMarkerAt > routeInlineEnd && actualHeadCloseAt > ssrHeadMarkerAt, 'SSR head 槽位必须在完整路由脚本之后、真实 </head> 之前')
assert.equal((inlinedIndexHtml.match(/data-8bitgo-edge-route="v6"/g) || []).length, 1)
assert.ok(inlinedIndexHtml.indexOf('data-8bitgo-edge-route="v6"') < inlinedIndexHtml.indexOf("var CODES = ['zh-Hans'"), '边缘选路必须先于语言跳转执行')
assert.ok(inlinedIndexHtml.indexOf('<html') < inlinedIndexHtml.indexOf('data-8bitgo-edge-route="v6"'), '<html> 上的属性在路由脚本运行前就已解析')
const languageRouteEnd = inlinedIndexHtml.indexOf('\n</script>', inlinedIndexHtml.indexOf("var CODES = ['zh-Hans'"))
const criticalCssMarkerAt = inlinedIndexHtml.indexOf(criticalCssMarker)
assert.ok(criticalCssMarkerAt > languageRouteEnd, 'CSS 插入点必须晚于同步语言 / 边缘选路，避免跳转前发起无用样式请求')
assert.throws(() => inlineEdgeRouteHtml(indexHtml.replace(EDGE_ROUTE_PLACEHOLDER, ''), edgeRoute), /恰好包含一个/)
const { preloadSsrStylesheet, promoteSsrStylesheet } = await import('../server/src/early-hints.js')
const stylesheetPreloadFixture = `<head>${criticalCssPreloadMarker}<script>route()</script><link rel="stylesheet" crossorigin href="/assets/index.css"></head>`
const preloadedStylesheet = preloadSsrStylesheet(stylesheetPreloadFixture)
assert.ok(preloadedStylesheet.indexOf('<link rel="preload" as="style"') < preloadedStylesheet.indexOf('<script>route()</script>'), 'CSS 请求必须早于同步选路脚本开始')
assert.match(preloadedStylesheet, /rel="preload" as="style" href="\/assets\/index\.css" crossorigin/)
assert.equal(preloadSsrStylesheet(stylesheetPreloadFixture, false).includes('rel="preload"'), false, '不确定选路结果时不产生无用的 CSS 预载')
const cnStylesheetPreloadFixture = stylesheetPreloadFixture.replace('href="/assets/index.css"', 'href="https://cn.8bitgo.com/_cn/assets/index.css"')
assert.match(preloadSsrStylesheet(cnStylesheetPreloadFixture), /href="https:\/\/cn\.8bitgo\.com\/_cn\/assets\/index\.css"/, '预载必须跟随 SSR 最终地区资源 URL')
const stylesheetFixture = `<head><script>route()</script>${criticalCssMarker}<meta name="theme-color"><link rel="stylesheet" crossorigin href="https://cn.8bitgo.com/_cn/assets/index.css" onerror="this.href='/assets/index.css'"></head>`
const promotedStylesheet = promoteSsrStylesheet(stylesheetFixture)
assert.ok(promotedStylesheet.indexOf('<script>route()</script>') < promotedStylesheet.indexOf('<link rel="stylesheet"'), 'CSS 必须保留在选路脚本之后')
assert.ok(promotedStylesheet.indexOf('<link rel="stylesheet"') < promotedStylesheet.indexOf('<meta name="theme-color"'), 'CSS 必须在 head 后段内容之前开始请求')
assert.equal((promotedStylesheet.match(/rel="stylesheet"/g) || []).length, 1, '提前 CSS 不能产生重复样式请求')
assert.match(promotedStylesheet, /href="https:\/\/cn\.8bitgo\.com\/_cn\/assets\/index\.css" onerror="this\.href='\/assets\/index\.css'"/, '移动 CSS 必须保留 EdgeOne 地址与主站失败回退')
const cnHost = readFileSync(new URL('../src/services/cnHost.ts', import.meta.url), 'utf8')
assert.match(cnHost, /meta\[name="\$\{COVER_CDN_META\}"\]/)

// 经 EdgeOne 回源的页面（cn 子域，或 NS 迁出后经 EdgeOne 打开的主域）：SSR 标在 <html> 上，
// 边缘路由据此留下，前端据此把 API / 运行时当同源（deploy/saas/README.md）
const { CN_SITE_ATTR, CN_SUBDOMAIN } = await import('../shared/cn-host.js')
assert.equal(CN_SITE_ATTR, 'data-8bitgo-site')
assert.match(ssr, /if \(cnSite\) page = page\.replace\(\/<html\\b\/, `<html \$\{CN_SITE_ATTR\}="\$\{CN_SUBDOMAIN\}"`\)/)
assert.match(edgeRoute, new RegExp(`var SITE_ATTR = '${CN_SITE_ATTR}'`), '边缘路由写死的属性名要和 shared/cn-host.js 一致')
assert.match(edgeRoute, new RegExp(`getAttribute\\(SITE_ATTR\\) \\|\\| ''\\) === '${CN_SUBDOMAIN}'`))
assert.match(cnHost, /getAttribute\(CN_SITE_ATTR\) === CN_SUBDOMAIN/, 'onCnSite 也认 SSR 的站点标记')
assert.match(cnHost, /if \(onCnSite\(\) \|\| coverCdnHint\(\) !== 'cn'\) return ''/, '在 EdgeOne 上就不再跨域去 cn/_cn')

console.log('✅ 封面 CDN：边缘决策、测速兜底、故障切换、缓存复用和 URL 体积约束通过')

// 预生成缩略图命名规则（前端、后台上传、补生成脚本共用）
{
  const v = await import('../shared/cover-variants.js')
  assert.deepEqual([...v.COVER_VARIANT_WIDTHS], [96, 160, 240])
  assert.equal(v.coverVariantKey('covers/contra.jpg', 160), 'covers/w160/contra.jpg.webp', '保留原扩展名，避免 jpg / png 撞名')
  assert.equal(v.coverVariantKey('covers/w160/contra.jpg.webp', 96), '', '变体本身不再派生')
  assert.equal(v.coverVariantKey('videos/x.mp4', 96), '')
  assert.equal(v.coverVariantKey('covers/contra.jpg', 320), '', '只有预定义的宽度')
  assert.equal(v.coverVariantWidthFor(90), 96)
  assert.equal(v.coverVariantWidthFor(160), 160)
  assert.equal(v.coverVariantWidthFor(241), 0, '超过最大档直接用主图')
  assert.equal(
    v.coverVariantUrl('https://image-cn.8bitgo.com/covers/the%20game.webp?v=abc', 240),
    'https://image-cn.8bitgo.com/covers/w240/the%20game.webp.webp?v=abc',
    '保留域名与 ?v= 版本',
  )
  assert.equal(v.coverVariantUrl('/api/games/x/media/cover?v=1', 96), '', '外链代理不派生')
  assert.equal(v.coverVariantUrl('https://image.8bitgo.com/covers/w96/a.png.webp', 96), '')
  assert.equal(v.isCoverVariantUrl('https://image.8bitgo.com/covers/w96/a.png.webp?v=1'), true)
  assert.equal(v.isCoverVariantUrl('https://image.8bitgo.com/covers/a.png'), false)
  assert.equal(isCoverTransformUrl('https://image.8bitgo.com/covers/w96/a.png.webp'), true, '变体失败与变换失败同样不算封面域故障')
}
