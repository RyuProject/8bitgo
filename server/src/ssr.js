/**
 * 服务端渲染中间件。
 *
 * 流程：读 dist/client/index.html 当模板 -> 调 dist/server 的 render() 得到 HTML 与 head
 *      -> 把两者塞进模板 -> 连同数据一起返回。
 *
 * 没有构建产物时（还没 npm run build）会直接跳过，方便只跑 API 的场景。
 */
import { readFileSync, existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadForRoute } from './content.js'
import { CACHE } from './cache.js'
import { HTML_CACHE_TAG, edgePurgeEnabled } from './edge-purge.js'
import { earlyHintLinks, preloadSsrStylesheet, promoteSsrStylesheet, retargetCoverHints } from './early-hints.js'
import { localePreloadTag, routePagePreloadTag } from './locale-preload.js'
import { coverBaseUrl, publicSiteUrl } from './site-urls.js'
import { requestHostname } from './url-normalize.js'
import { tvRenderPath } from '../../shared/tv-host.js'
import { CN_SITE_ATTR, CN_SITE_HEADER, CN_SUBDOMAIN, isCnRequest } from '../../shared/cn-host.js'
import { ROCKET_LOADER_OPT_OUT, optOutRocketLoader } from '../../shared/rocket-loader-optout.js'
import { COVER_CDN_META, cnEdgeOrigin, coverCdnHint, retargetStaticToCnEdge, retargetStaticToOrigin } from '../../shared/cover-cdn-hint.js'
import { isolatedRuntimeRoute } from '../../shared/isolated-runtime-platforms.js'
import { isInlineIsolatedPlatform } from '../../shared/inline-isolated-platforms.js'

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)))
const CLIENT_DIR = path.join(root, 'dist/client')
const TEMPLATE = path.join(CLIENT_DIR, 'index.html')
const SERVER_ENTRY = path.join(root, 'dist/server/entry-server.js')
const SSR_HEAD_MARKER = '<!-- 8bitgo-ssr-head -->'

export function ssrAvailable() {
  const available = existsSync(TEMPLATE) && existsSync(SERVER_ENTRY)
  if (available) {
    // 生产部署会在旧进程仍接流量时原地重建 dist。启动时就把两份 SSR 关键产物放进内存，
    // 后续几秒的“旧 dist 已删、新 dist 未写完”窗口仍能给爬虫完整 HTML，而不是偶发 500。
    primeTemplate()
    void loadRender().catch((error) => console.error('[ssr] 预加载渲染入口失败：', error))
  }
  return available
}

let renderFn = null
let renderPromise = null
function loadRender() {
  if (renderFn) return Promise.resolve(renderFn)
  if (!renderPromise) {
    renderPromise = import(path.toNamespacedPath(SERVER_ENTRY))
      .then((mod) => {
        renderFn = mod.render
        return renderFn
      })
      .catch((error) => {
        // 启动时的预加载若失败，别把拒绝的 Promise 永久钉住；下一次请求还能自愈重试。
        renderPromise = null
        throw error
      })
  }
  return renderPromise
}

async function getRender() {
  return renderFn || loadRender()
}

// 模板缓存。按 mtime 判断是否需要重读：
// 重新 npm run build 之后 index.html 里的资源哈希会变，如果这里一直用启动时读到的旧内容，
// 页面会去请求已经被删掉的 assets/xxx.js，浏览器只拿到 HTML，白屏且报 MIME 错误。
// 加这一下，构建完不重启 node 也不会挂。
let template = null
let templateMtime = 0
function primeTemplate() {
  if (template !== null || !existsSync(TEMPLATE)) return
  template = optOutRocketLoader(readFileSync(TEMPLATE, 'utf8'))
  templateMtime = statSync(TEMPLATE).mtimeMs
}

function getTemplate() {
  let mtime
  try {
    mtime = statSync(TEMPLATE).mtimeMs
  } catch {
    /**
     * 线上构建会先整理 dist/client，这个几秒窗口里 index.html 可能短暂不存在。
     * 旧逻辑虽然注释写“用缓存”，却把 mtime 留成 0 后立刻 readFileSync，
     * 实际是每个新访客都拿到 500。进程已经有一份完整模板时应继续服务它；
     * 只有冷启动就没有产物时才让下面的 readFileSync 明确报错。
     */
    if (template !== null) return template
  }
  if (template === null || mtime !== templateMtime) {
    // 构建期的 vite 插件已经加过 data-cfasync；这里再兜一次，旧产物 / 手改模板也不被 Rocket Loader 推迟
    template = optOutRocketLoader(readFileSync(TEMPLATE, 'utf8'))
    templateMtime = mtime ?? 0
  }
  return template
}

/** Early Hints 的 Link 头跟着模板走：模板换了（重新构建）才重算，不在每个请求上解析 HTML */
let linkTemplate = null
let linkHeader = ''
function earlyHintsFor(page) {
  if (page !== linkTemplate) {
    linkTemplate = page
    linkHeader = earlyHintLinks(page)
  }
  return linkHeader
}

/** 地址 → origin；配错的环境变量返回空串，不能让一次 new URL 失败把整页降级成 503 */
function originOf(value) {
  try {
    return value ? new URL(value).origin : ''
  } catch {
    return ''
  }
}

/** 防止数据里的 </script> 提前结束脚本块 */
function safeJson(data) {
  return JSON.stringify(data).replace(/</g, '\\u003c')
}

/**
 * HTML 文本转义。<title> 里的内容会被浏览器当普通文本解析，但只要出现 </title>
 * 就会提前闭合标签，后面的东西按 HTML 解析 —— 页面标题里带搜索关键词时，
 * 一条 /games?q=</title><script>… 的链接就能在本站域名下执行脚本。
 */
function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * String.prototype.replace 的**替换串**里，$& / $` / $' / $$ 是有特殊含义的模式。
 * 我们要塞进模板的是渲染结果和 JSON 数据，里面完全可能出现这些字符
 * （文章正文里的 shell 片段、搜索关键词……），一旦被当成模式解释，
 * 整个页面会被复制/撕碎。用函数形式的替换值就不会走模式解析。
 */
function injectOnce(page, marker, value) {
  return page.replace(marker, () => value)
}

/**
 * 后台路径（/admin、/en/admin …）不做服务端渲染。
 *
 * 理由有三：
 *  1. SSR 注入的是前台数据（hidden=0 / published=1），后台需要看全量，预渲染反而误导；
 *  2. 后台是 noindex 的，预渲染没有 SEO 收益；
 *  3. 是否解锁取决于 sessionStorage，服务端拿不到，渲染出来必然与客户端不一致。
 * 直接返回空壳模板，让浏览器自己渲染。
 */
const LANG_SEG = new Set(['zh-Hans', 'zh-Hant', 'en', 'es', 'fr', 'it', 'de', 'ja'])

/** 剥掉语言前缀：/en/games -> /games */
function stripLang(pathname) {
  const parts = pathname.split('?')[0].split('/').filter(Boolean)
  if (parts[0] && LANG_SEG.has(parts[0])) parts.shift()
  return '/' + parts.join('/')
}

function isAdminPath(pathname) {
  return stripLang(pathname).split('/')[1] === 'admin'
}

/**
 * 第三方登录回调（/auth/…）不进缓存。
 *
 * 页面本身是空壳（登录全在浏览器里做），但 URL 上挂着一次性的授权 code，
 * 而边缘缓存是按完整 URL 分条目的 —— 按 CACHE.page 发出去，等于每个人登录一次
 * 就在 Cloudflare 上留一条永远不会再被命中的缓存。
 */
function isNoStorePath(pathname) {
  return stripLang(pathname).split('/')[1] === 'auth'
}

/** Play! / Dolphin 固定启用 pthread；本地 ROM 页也要能接住 GameCube / Wii 文件。 */
function isIsolatedPlayPath(pathname) {
  const route = stripLang(pathname)
  return route === '/play-local' || Boolean(isolatedRuntimeRoute(route))
}

/**
 * 只有 `/play/<平台>/<slug>` 是详情页的重复运行外壳。
 *
 * `/play-local` 虽然同样需要 COOP / COEP，却有独立的本地化说明、H1、canonical 和工具能力，
 * 是值得收录的正式落地页。以前把“需要跨源隔离”和“应该 noindex”绑成一个布尔值，
 * 导致 HTML 声明 index、响应头却用 X-Robots-Tag 强制 noindex；响应头最终获胜，正好命中
 * Search Console 的“被 noindex 排除”。两种含义必须分开。
 */
function isIsolatedRuntimeShellPath(pathname) {
  return Boolean(isolatedRuntimeRoute(stripLang(pathname)))
}

export async function renderPage(req, res, next) {
  const isolatedPlayRequest = isIsolatedPlayPath(req.path)
  const isolatedShellRequest = isIsolatedRuntimeShellPath(req.path)
  // 数据取到后若确认是 PSP / 塞班详情页，即使 React SSR 随后失败，空壳也必须保留隔离头；
  // 否则浏览器虽能客户端渲染出“开始游戏”，PPSSPP 却会因为没有 SharedArrayBuffer 必挂。
  let isolatedDocumentForFallback = isolatedPlayRequest
  try {
    if (isAdminPath(req.path)) {
      return res
        .status(200)
        .set({
          'Content-Type': 'text/html; charset=utf-8',
          'X-Robots-Tag': 'noindex, nofollow',
          'Cache-Control': CACHE.none,
        })
        .end(getTemplate())
    }

    const render = await getRender()
    const url = req.originalUrl
    // v2：按路由取数，只把这个页面要渲染的那部分注入 HTML。
    // v1 是把整个游戏库塞进每一个页面 —— 上千款游戏时首屏体积会失控。
    const [pathname, qs] = url.split('?')
    const isolatedPlay = isIsolatedPlayPath(pathname)
    const isolatedShell = isIsolatedRuntimeShellPath(pathname)
    const data = await loadForRoute(stripLang(pathname), new URLSearchParams(qs ?? ''))

    /*
      游戏 slug 大小写 / 重音 / 尾随空格不同也能查到（slug 列是 utf8mb4_unicode_ci），
      /games/METAL-SLUG-3 与 /games/metal-slug-3 都回 200 就是一对重复页、分走外链权重。
      统一 301 到数据库里的真 slug（语言前缀和查询串原样保留）。
    */
    if (data?.route === 'game' && data.game?.slug) {
      const bare = stripLang(pathname)
      const seg = bare.split('/').filter(Boolean)
      if (seg[0] === 'games' && seg.length === 2) {
        let requested = null
        try {
          requested = decodeURIComponent(seg[1])
        } catch {
          /* 解不开的前面已按 404 处理，走不到这里 */
        }
        if (requested !== null && requested !== data.game.slug) {
          // 前缀只从白名单语言里取，不能拿原始 pathname 切：`//games/x` 这类路径切出来的
          // 前缀会拼成协议相对地址，变成开放重定向
          const first = pathname.split('/').filter(Boolean)[0]
          const prefix = LANG_SEG.has(first) ? `/${first}` : ''
          const target = `${prefix}/games/${encodeURIComponent(data.game.slug)}${qs ? `?${qs}` : ''}`
          return res.set('Cache-Control', CACHE.meta).redirect(301, target)
        }
      }
    }
    /**
     * PSP 不再跳到铺满视口的精简页：正常详情页本身就是顶层隔离文档，
     * 所以玩家按“开始”后仍留在播放器、标题、资料与侧栏同在的页面里。
     * 这里只给 PSP 开；PS2 / Dolphin 仍保留独立页，避免一次改变所有实验运行时。
     */
    // PSP / 塞班的播放器内嵌在详情页里，详情页本身要跨源隔离（shared/inline-isolated-platforms.js）
    const inlineIsolatedPlayer = data?.route === 'game' && isInlineIsolatedPlatform(data.game?.platform)
    const isolatedDocument = isolatedPlay || inlineIsolatedPlayer
    isolatedDocumentForFallback = isolatedDocument

    /*
      TV 子域（tv.8bitgo.com）的根要渲 TV 页而不是首页。判定走 shared/tv-host.js，
      和客户端同一套规则 —— 客户端读 location.hostname，服务端没有 location，
      所以在这里算好塞进去。两边不一致的表现是页面先渲 TV 页、hydrate 之后变回首页。

      ⚠️ 只影响 `/` 挂哪个组件，**不影响取数**：TV 页的数据是它自己在客户端拉的
      （services/tv.ts + fetchPageData），loadForRoute 里没有 /tv 这一路，
      所以上面那行 loadForRoute 不用跟着改。
    */
    const tvHost = Boolean(
      tvRenderPath({ hostname: requestHostname(req), pathname, siteOrigin: publicSiteUrl() }),
    )

    /*
      大陆入口 cn.8bitgo.com 走 EdgeOne，回源 Host 是 8bitgo.com，这里看不到 cn 这个域名；
      只能认源站 nginx 在 EdgeOne 回源密钥校验通过后补的 X-8bitgo-Site 头（见 shared/cn-host.js）。
      它决定封面用哪个域。边缘缓存不会串：Cloudflare 那边的请求永远不带这个头，
      EdgeOne 缓存的又只有 cn 的页面。
    */
    const cnSite = isCnRequest({
      hostname: requestHostname(req),
      siteHostname: originOf(publicSiteUrl()).replace(/^https?:\/\//, ''),
      siteHeader: req.headers?.[CN_SITE_HEADER],
    })

    // 封面走哪个域：边缘按国家改写的参数 > Cloudflare 的国家头 > 不下结论（客户端测速）
    const coverHint = coverCdnHint({
      cnSite,
      queryValue: req.coverCdnQuery,
      country: cnSite ? '' : req.headers?.['cf-ipcountry'],
    })

    const { html, head, lang, notFound, coverBase } = await render({ url, data, tvHost, cnSite, coverHint })

    const templatePage = retargetCoverHints(getTemplate(), originOf(coverBaseUrl()), originOf(coverBase))
    const headPreloads = [
      localePreloadTag(templatePage, lang, CLIENT_DIR),
      !notFound && routePagePreloadTag(templatePage, data?.route, pathname, tvHost, CLIENT_DIR),
    ].filter(Boolean).join('\n')
    let page = headPreloads
      ? injectOnce(templatePage, SSR_HEAD_MARKER, `${headPreloads}\n${SSR_HEAD_MARKER}`)
      : templatePage
    // 大陆主域与 cn 子域统一使用 /_cn 资源路径：从主域跳到 cn 子域时，浏览器可复用已开始的 CSS / JS 请求。
    // 带 __assets=origin 的是兜底页在 EdgeOne 取不下来 chunk 后的重新载入：这次整页留在主站（shared/cover-cdn-hint.js）
    if (cnSite && req.assetsFromOrigin) page = retargetStaticToOrigin(page, publicSiteUrl())
    else if (coverHint === 'cn' && !req.assetsFromOrigin) page = retargetStaticToCnEdge(page, cnEdgeOrigin(publicSiteUrl()))
    // CN 页面选路后仍用同一条 /_cn URL，因此大陆边缘与主域兜底都能复用提前开始的 CSS 请求。
    // 未知地域仍不预载：客户端可能换主机，SSR 尚无可复用的最终资源 URL。
    const canPreloadSsrCss = !notFound && (cnSite || coverHint === 'cn' || coverHint === 'main' || Boolean(req.assetsFromOrigin))
    page = preloadSsrStylesheet(page, canPreloadSsrCss)
    // Vite 默认把阻塞 CSS 放在 head 尾部；主域大陆变体没有可安全复用的 103，必须尽早发现样式。
    page = promoteSsrStylesheet(page)
    /*
      只给 200 页面发：Cloudflare 只从 200 HTML 学 Link，404 页带着也白带。
      主站上同一个地址有两份资源写法（大陆访客的 JS / CSS 走 cn.<裸域>/_cn，见上），而 Cloudflare 的 Early Hints
      按浏览器看到的地址缓存 Link —— 国家改写追加的 __cdn=cn 不进它的键，两份互相覆盖、谁后来谁说了算。
      2026-11-18 /rooms 实测：大陆访客收到的 103 让浏览器从 8bitgo.com（洛杉矶）预载 index / react-vendor / CSS，
      HTML 却从 EdgeOne 取，入口包下了两遍，控制台报「preloaded using link preload in Early Hints but not used」。
      所以主站有大陆加速入口时不发 Link（HTML 里的 modulepreload 照旧）；大陆入口本身不经过 Cloudflare，照发。
    */
    const assetVariants = !cnSite && Boolean(cnEdgeOrigin(publicSiteUrl()))
    const earlyHints = notFound || assetVariants ? '' : earlyHintsFor(page)

    // <html lang> 跟随当前语言
    page = page.replace(/<html([^>]*)\slang="[^"]*"/, `<html$1 lang="${lang}"`)
    // 边缘路由（public/edge-route-v6.js）在 <head> 里同步运行，要当场知道 Cloudflare 判定的地域；
    // 下面的封面 meta 若写在模板 head 区块后部，边缘路由运行时还没解析到。值只会是 cn / main。
    if (coverHint) page = page.replace(/<html\b/, `<html data-8bitgo-cdn="${coverHint}"`)
    // 这页经 EdgeOne 回源（cn 子域，或 NS 迁出 Cloudflare 后经 EdgeOne 打开的主域，见 deploy/saas/README.md）：
    // 边缘路由据此留在当前域，前端据此把 API / 运行时都当同源（src/services/cnHost.ts 的 onCnSite）。
    // 值只来自 nginx 校验过回源密钥后补的头，客户端伪造不进来；Cloudflare 那边的 HTML 永远不带它。
    if (cnSite) page = page.replace(/<html\b/, `<html ${CN_SITE_ATTR}="${CN_SUBDOMAIN}"`)

    // 用本页真实的 head 覆盖模板里的默认值：
    // 先删掉模板里会重复的那几项，再插入渲染出来的标签。
    // 按 data-ssr-default 标记删除模板里的默认标签。
    // 以前是按属性名逐个匹配（name="description" 之类），但模板里那两个标签是多行写的，
    // [^>]* 匹配不到跨行内容 —— 结果每个页面都留着模板里的中文 description，
    // 加上本页的就是两份，搜索引擎取第一份，8 种语言的摘要全是中文。
    // 现在改成认标记，并要求模板里这些标签写在一行内（index.html 里有注释说明）。
    page = page
      .replace(/<title>[\s\S]*?<\/title>/, '')
      .replace(/<meta\b[^>]*\bdata-ssr-default\b[^>]*>/g, '')

    const coverMeta = coverHint ? `\n<meta name="${COVER_CDN_META}" content="${coverHint}">` : ''
    const headHtml = `<title>${escapeHtml(head.title)}</title>\n${head.tags.join('\n')}${coverMeta}`
    page = injectOnce(page, SSR_HEAD_MARKER, headHtml)

    // 首屏 HTML + 给客户端 hydrate 用的数据
    // data-cfasync：别让 Cloudflare Rocket Loader 把注水数据推迟到 load 之后（shared/rocket-loader-optout.js）
    const bootstrap = `<script ${ROCKET_LOADER_OPT_OUT}>window.__8BITGO__=${safeJson({ data, lang })}</script>`
    page = injectOnce(page, '<div id="root"></div>', `<div id="root">${html}</div>\n${bootstrap}`)

    // 渲染出「页面不存在」时回 404：一律 200 会让爬虫把不存在的 URL 当正常页面收录
    // 页面是匿名的（登录态在客户端 localStorage 里，SSR 不碰用户数据），
    // 所以可以放心让 Cloudflare 缓存。后台改完内容想立刻生效就清一次 Cloudflare 缓存。
    const cacheControl = cnSite && req.assetsFromOrigin
      ? CACHE.none
      : isolatedPlay ? CACHE.none : notFound ? CACHE.notFound : isNoStorePath(req.path) ? CACHE.none : CACHE.page
    // 只有正常的可缓存页面才在 Cloudflare 上长缓存；404 / 隔离页 / 登录回调保持原样
    // 大陆入口（EdgeOne）不经过 Cloudflare、也没有清缓存通道，不发这个头，免得哪天 EdgeOne 认了它
    const longEdgeCache = !cnSite && cacheControl === CACHE.page && Boolean(CACHE.pageEdge) && edgePurgeEnabled()
    res
      .status(notFound ? 404 : 200)
      .set({
        'Content-Type': 'text/html; charset=utf-8',
        // 隔离头是播放器能否启动的条件；边缘沿用旧 HTML 会让新前端配旧响应头。
        'Cache-Control': cacheControl,
        // 后台改内容后按这个标签清掉边缘上的全部 HTML（edge-purge.js）；Cloudflare 不会把它发给访客
        'Cache-Tag': HTML_CACHE_TAG,
        ...(longEdgeCache ? { 'Cloudflare-CDN-Cache-Control': CACHE.pageEdge } : {}),
        Vary: 'Accept-Encoding',
        ...(earlyHints ? { Link: earlyHints } : {}),
        ...(isolatedDocument
          ? {
              'Cross-Origin-Opener-Policy': 'same-origin',
              'Cross-Origin-Embedder-Policy': 'require-corp',
              // `/play/<平台>/<slug>` 是重复外壳；/play-local 与 PSP / 塞班详情页都是正牌页面。
              ...(isolatedShell ? { 'X-Robots-Tag': 'noindex, follow' } : {}),
            }
          : {}),
      })
      .end(page)
  } catch (e) {
    console.error('[ssr] 渲染失败，退回纯客户端渲染：', e)
    // SSR 挂了不能让站点打不开：返回不带首屏内容的模板，浏览器自己渲染
    try {
      /*
        状态码是 503 而不是 200，这一条是给爬虫看的。

        降级返回的是一个**空壳**：<div id="root"> 里什么都没有，head 里是 index.html
        的默认标题和描述。浏览器拿到它会自己把页面渲染出来，用户无感；但爬虫大多不执行
        JS（就算执行也未必等得到），它看到的就是一个「标题千篇一律、正文空白」的页面。
        用 200 说出去的意思是「这就是这个 URL 的正确内容」—— 于是 SSR 出问题的那段时间里，
        被抓到的每个 URL 都会以空壳的样子进索引，而且全站共用同一个标题和描述，
        典型后果是大批页面被判成重复内容或软 404，恢复之后还得等它重新抓一遍才能纠正。

        503 的语义正好是「临时的，等会儿再来」：Google 明确说收到 503 会推迟处理、
        不会拿这一次的内容去更新索引，配合 Retry-After 还能提示多久之后重试。
        代价是监控会报警 —— 但 SSR 挂了本来就该报警，这不算副作用。

        Cache-Control 仍然是 none：这个空壳一旦被边缘缓存住，故障恢复之后用户还会
        继续拿到没有首屏的页面。
      */
      res
        .status(503)
        .set({
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': CACHE.none,
          'Retry-After': '60',
          ...(isolatedDocumentForFallback
            ? {
                'Cross-Origin-Opener-Policy': 'same-origin',
                'Cross-Origin-Embedder-Policy': 'require-corp',
                // 正常 PSP / 塞班详情页和 /play-local 都可收录；只有重复的 /play 外壳需要 noindex。
                ...(isolatedShellRequest ? { 'X-Robots-Tag': 'noindex, follow' } : {}),
              }
            : {}),
        })
        .end(getTemplate())
    } catch {
      next(e)
    }
  }
}

export { CLIENT_DIR }
