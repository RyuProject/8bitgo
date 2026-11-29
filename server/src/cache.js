/**
 * 缓存策略集中在这里。
 *
 * Cache-Control 保留浏览器 / 其它 CDN 的策略；Cloudflare 另收专用头。
 * 原因是 Cloudflare 把 Cache-Control 里的 s-maxage 当成 proxy-revalidate，
 * 和 stale-while-revalidate 同时出现时会禁用后台刷新。setCacheHeaders() 会把 s-maxage
 * 转成 Cloudflare-CDN-Cache-Control 里的 max-age，让两种策略分别生效。
 *
 * ⚠️ 光有响应头还不够：Cloudflare 默认只缓存静态后缀，HTML 和 /api 是不缓存的。
 * 需要在控制台加一条 Cache Rule 才会生效，见 server/README.md 的「Cloudflare 缓存」一节。
 */
import { applyNoStore } from './runtime-version-guard.js'

const n = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d)

/** SSR 页面在边缘的缓存秒数。后台改了内容最多这么久之后前台才会变（也可以手动清缓存） */
const PAGE_S_MAXAGE = n(process.env.PAGE_S_MAXAGE, 300)
/**
 * 只给 Cloudflare 看的页面缓存秒数（Cloudflare-CDN-Cache-Control）。
 * 只有配置了清缓存令牌时才发（见 edge-purge.js）：后台每次改内容都会按 Cache-Tag 清掉全部 HTML，
 * 所以可以放心缓存一天，让长尾页面也能命中边缘。设 0 关掉，退回上面的 5 分钟。
 */
const PAGE_EDGE_MAXAGE = Number.isFinite(Number(process.env.PAGE_EDGE_MAXAGE)) && process.env.PAGE_EDGE_MAXAGE !== ''
  ? Math.max(0, Number(process.env.PAGE_EDGE_MAXAGE))
  : 86400
/** 公开只读接口在边缘的缓存秒数 */
const API_S_MAXAGE = n(process.env.API_S_MAXAGE, 300)

export const CACHE = {
  /** 带内容哈希的构建产物：文件名变了才算新文件，可以永久缓存 */
  immutable: 'public, max-age=31536000, immutable',

  /** 字体：名字不带哈希，但内容基本不会变；真要换字体请顺手改文件名 */
  font: 'public, max-age=31536000, immutable',

  /** 带版本目录的引擎产物。版本升级会换 URL，所以可以放心长期缓存。 */
  engineVersioned: 'public, max-age=31536000, immutable',

  /**
   * 仍使用固定 URL 的引擎。这里不能再缓存 30 天：EmulatorJS 的文件名不带哈希，
   * 补丁升级后长期命中旧边缘副本会让线上和构建验收成为两套代码。
   */
  engine: 'public, max-age=300, s-maxage=3600, stale-while-revalidate=300',

  /**
   * 公告条（/api/site-notice）。**故意比别的内容短得多**。
   *
   * 它的用途就是「站点出事了，立刻告诉所有人」，而其它内容走的是 PAGE_S_MAXAGE(300)
   * 那档 —— 公告迟到五分钟，恰好就错过了唯一需要它的那五分钟。
   * 这里不给 stale-while-revalidate：可以先看旧的，不适合一条「正在故障」的声明。
   */
  notice: 'public, max-age=30, s-maxage=30',

  /** 图片、favicon 之类 */
  image: 'public, max-age=3600, s-maxage=604800, stale-while-revalidate=86400',

  /** robots.txt / sitemap.xml：构建时生成，别缓存太久 */
  meta: 'public, max-age=300, s-maxage=3600, stale-while-revalidate=3600',

  /**
   * SSR 出来的 HTML。浏览器不缓存（max-age=0，保证用户刷新一定拿到新的），
   * 但边缘可以缓存 —— 页面是匿名的，登录态和后台数据都在客户端，不存在串号。
   *
   * 这里**故意不带 no-transform**。它曾经用来挡 Cloudflare 的 Email Obfuscation（把正文邮箱
   * 改写成 `/cdn-cgi/l/email-protection`，被 Google 当普通链接抓到后报 404），代价是边缘也
   * 不能改压缩：源站 nginx 给的 gzip 原样下发，静态 JS 早就是 zstd，HTML 却一直是 gzip。
   * 2026-10-26 起改为在区域里关掉 Email Obfuscation（Speed/Scrape Shield 设置），HTML 才能
   * 和其它资源一样由边缘按浏览器选 Brotli / zstd。重新打开那个开关之前先看这里。
   */
  // 内容上架后这段 stale 窗口也算进可见延迟；留 5 分钟扛回源抖动，
  // 避免旧首页/详情页在边缘继续可用整整一天，尤其影响低流量页面的爬虫首访。
  page: `public, max-age=0, s-maxage=${PAGE_S_MAXAGE}, stale-while-revalidate=300`,

  /**
   * Cloudflare 专用的页面缓存时长。Cloudflare 优先认这个头、其它 CDN 和浏览器不认，
   * 所以 cn.8bitgo.com（EdgeOne，没有清缓存通道）和浏览器仍按上面 page 那条走。
   * 由 ssr.js 在 edgePurgeEnabled() 时附上；源站部署后由 deploy/redeploy.sh 清一次，
   * 否则新版前端要等边缘过期才上线。
   */
  pageEdge: PAGE_EDGE_MAXAGE > 0 ? `max-age=${PAGE_EDGE_MAXAGE}, stale-while-revalidate=3600` : '',

  /** 404：短暂缓存一下挡住爬虫的反复请求，又不至于长期钉死 */
  notFound: 'public, max-age=0, s-maxage=60',

  /** 公开只读接口 */
  api: `public, max-age=30, s-maxage=${API_S_MAXAGE}, stale-while-revalidate=600`,

  /**
   * 平台 BIOS 映射（/api/platform-bios）。一行数据，但**配错或读到旧的，街机就整个起不来**。
   *
   * BIOS 绑定会在后台频繁读写；大陆页面的只读请求还会经过 EdgeOne。即使只缓存 30 秒，
   * 保存后触发的重读也可能拿到旧 key，再把输入框恢复成旧地址。这个响应很小，
   * 而且改绑定必须立即可见，所以浏览器与边缘都不缓存。
   */
  bios: 'no-store',

  /** 任何跟身份有关、或者实时性要求高的东西 */
  none: 'no-store',
}

/** express.static 的 setHeaders：按路径决定缓存多久 */
/**
 * 模拟器运行页不是搜索落地页。真正应被收录的是带游戏资料、封面、说明和结构化数据的
 * `/games/:slug`；这些 HTML 只是 iframe / 独立运行时的启动壳。
 *
 * 不把规则散落进每个第三方 index.html：PPSSPP、Dolphin 和网页游戏升级时会整批覆盖
 * 上游文件，漏掉一份就又会产生一个 200 的重复页。响应头对 HTML 比 `<meta>` 优先，
 * 也同时覆盖历史版本目录和带查询串的访问。
 */
export function isRuntimeHtmlShell(filePath) {
  const p = String(filePath || '').replace(/\\/g, '/')
  if (!/\.html?$/i.test(p)) return false
  return /\/(?:web|ppsspp|dolphin|eka2l1|j2me)\//i.test(p)
}

/** 请求 URL 带非空的 `v` 查询参数（express.static 的 setHeaders 只给文件路径，URL 要从 res.req 取） */
function isVersionedRequest(res) {
  const url = res?.req?.originalUrl ?? res?.req?.url
  if (typeof url !== 'string') return false
  const q = url.indexOf('?')
  if (q < 0) return false
  return Boolean(new URLSearchParams(url.slice(q + 1)).get('v'))
}

export function staticCacheHeaders(res, filePath) {
  const p = filePath.replace(/\\/g, '/')
  const set = (v) => setCacheHeaders(res, v)

  /*
    不该被收录的静态 HTML：`__*.html` 是本地复现用的调试页（标题是中文调试说明），
    flash-frame.html 是播放器 iframe 的空壳。express.static 直接回 200、没有 robots 信号，
    爬虫顺着任何外链就能把它们当正常页面收录。
  */
  if (isRuntimeHtmlShell(p) || /\/(?:__[^/]*|flash-frame)\.html$/i.test(p)) {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow')
  }

  // /play-local 是跨源隔离文档，它内嵌这个同源页时，子文档也必须声明
  // COEP。否则 Chromium 不报 SWF 错误，而是直接把 iframe 换成 chrome-error 黑屏。
  if (p.endsWith('/flash-frame.html')) {
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  }

  // pthread Worker 必须自己声明 COEP；只有顶层 /linux 声明会让 Worker 在加载时失败，
  // QEMU 就永远卡在 Emscripten 的 loading-workers 依赖上，画面一片黑且不报错。
  if (p.endsWith('/qemu-wasm/qemu-system-x86_64.worker.js')) {
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp')
  }
  // Play.js 同时是主线程 ES module 和 pthread Worker 入口；官方部署也给它发这两项。
  const versionedPlayAsset = /\/play\/[^/]+\/(?:Play\.js|Play\.wasm)$/i.test(p)
  if (p.endsWith('/play/Play.js') || /\/play\/[^/]+\/Play\.js$/i.test(p)) {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    return set(versionedPlayAsset || isVersionedRequest(res) ? CACHE.engineVersioned : CACHE.engine)
  }
  // wasm-dolphin 的页面、Worker 和 WASM 都在隔离页里加载；任一层少 COEP 都会白屏。
  if (p.includes('/dolphin/')) {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    return set(CACHE.engineVersioned)
  }
  // PPSSPP 同样是 pthread 构建；页面、胶水、Worker、WASM、data 必须处在同一个隔离上下文。
  if (p.includes('/ppsspp/')) {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp')
    // 大陆访客经 EdgeOne 取 wasm / data（server/src/cn-edge.js 标的 req.cnEdge）是跨源请求，
    // 这里再写 same-origin 会盖掉 cn-edge 给的 cross-origin，浏览器在跨源隔离页里直接拦下。
    res.setHeader('Cross-Origin-Resource-Policy', res.req?.cnEdge ? 'cross-origin' : 'same-origin')
    // index.html 只是启动入口，不是内容寻址产物。若某次部署中浏览器先缓存到缺文件时的
    // 回退响应，immutable 会让 iframe 长期显示 ERR_BLOCKED_BY_RESPONSE；核心二进制仍可
    // 长缓存，只有这不足 2KB 的外壳每次重新校验。
    if (/\/ppsspp\/[^/]+\/v\d+\/index\.html$/i.test(p)) return set(CACHE.engine)
    return set(CACHE.engineVersioned)
  }

  /*
    EKA2L1（塞班）同样是 pthread 构建：页面、胶水（同时是 pthread Worker 入口）、wasm、data
    必须处在同一个跨源隔离上下文，每一层都要自己声明 COEP。目录名是内容哈希代次
    （/eka2l1/v<12位hex>/，scripts/build-eka2l1-web.mjs 生成，换构建就换目录），所以二进制
    可以长期缓存；index.html / run.html 是入口，仍每次校验。
  */
  if (/\/eka2l1\/v[0-9a-f]{12}\//.test(p)) {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp')
    res.setHeader('Cross-Origin-Resource-Policy', res.req?.cnEdge ? 'cross-origin' : 'same-origin')
    // 游戏内摄像头仅在本页、麦克风一律不给；与上游部署一致。
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=()')
    if (/\.html$/i.test(p)) return set(CACHE.engine)
    return set(CACHE.engineVersioned)
  }

  /*
    自托管的网页游戏（`public/web/<名字>/`）：js / wasm 的文件名不带哈希，
    所以走「固定 URL 的引擎」那档，而不是永久缓存 —— 换一版 PvZ 是**覆盖同名文件**，
    边缘留旧副本会让线上和构建验收变成两套代码（和上面 EmulatorJS 那条同理）。
  */
  /*
    Terraria 的运行时文件（本地放一份时才走这里，线上通常由 server/src/terraria.js
    从对象存储转发）。文件名里带内容哈希（`terraria.<hash>.dll`、`dotnet.native.<hash>.wasm`），
    可以长期缓存；只有 `dotnet.js` 与 `blazor.boot.json` 这两个「入口」不带哈希，
    必须短缓存 —— 否则换了构建，边缘还在指着上一版的哈希文件。
    这套策略与代理那条路保持一致，别只改一边。
  */
  if (p.includes('/web/terraria/_framework/')) {
    const file = p.slice(p.lastIndexOf('/') + 1)
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    // pthread Worker 入口要自己声明 COEP，同上面 qemu 那条。
    // ⚠️ 名字是 `dotnet.native.worker.<hash>.mjs`，哈希在中间，别写成 endsWith('.worker.mjs')。
    if (file.includes('.worker.')) res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp')
    // ⚠️ `blazor.boot.json` 虽然后缀是 json，但它是「清单」不是内容寻址的产物。
    return set(file === 'dotnet.js' || file === 'blazor.boot.json' ? CACHE.engine : CACHE.immutable)
  }
  // express.static 传进来的是绝对文件路径（例如
  // `/var/www/8bitgo/dist/client/web/PvZ/...`），不是 URL pathname。这里若用
  // startsWith('/web/') 会永远落到默认的 1 小时 stale 窗口：网页游戏发版后可能把新
  // index.html 与旧 wasm / js 混用。前面的 Terraria 分支已先截住其内容寻址文件。
  if (p.includes('/web/')) return set(CACHE.engine)
  if (p.includes('/assets/')) return set(CACHE.immutable)
  if (p.includes('/fonts/')) return set(CACHE.font)
  // 首屏边缘选路脚本在 React 前执行，文件名本身就是代次。长期缓存可以避免它反过来
  // 变成每次访问都要校验的一跳；修改逻辑时必须新增 edge-route-vN.js，而不是原地覆盖。
  if (/\/edge-route-v\d+\.js$/i.test(p)) return set(CACHE.engineVersioned)
  // 坏 chunk 自修复脚本同理：只在出错时加载，文件名就是代次，改逻辑新建 asset-repair-vN.js
  if (/\/asset-repair-v\d+\.js$/i.test(p)) return set(CACHE.engineVersioned)
  // Pages 构建器按桥脚本内容生成 ?v= 指纹；版本变化即换 URL，可免去每次启动的回源校验。
  if (p.endsWith('/html5-api/8bitgo-runtime-bridge.js') && isVersionedRequest(res)) return set(CACHE.engineVersioned)
  if (/\/html5-api\/8bitgo-(?:game-sdk(?:\.min)?|media-bridge)\.js$/i.test(p) && isVersionedRequest(res)) return set(CACHE.engineVersioned)
  if (/\/(?:ruffle|jsdos|awayfl)\/v[^/]+\//.test(p) || /\/awayfl\/host-v\d+\//.test(p)) return set(CACHE.engineVersioned)
  /*
    EmulatorJS 的文件名不带哈希，但播放器交给引擎的入口、样式、核心与核心报告全部经
    EJS_paths 带上 `?v=<EJS_RUNTIME_GENERATION>`（src/emulator/paths.ts），换代就换 URL。
    这些带版本的请求可以长期缓存：以前一律 max-age=300，玩家隔几分钟再开同一款游戏，
    loader → emulator.min.js → css → 核心报告 → 核心 HEAD 每一步都要回源校验一次，
    串行叠成近一秒；引擎的 IndexedDB 核心缓存也按这个 max-age 记过期时间。
    不带 ?v 的（引擎自己拼的 compression/*.js、localization/*.json）仍走短缓存。
  */
  if (p.includes('/emulatorjs/') && isVersionedRequest(res)) {
    // 版本号与磁盘内容对不上（部署窗口 / 回滚 / 版本表过期，见 runtime-version-guard.js）：绝不能 immutable 一年
    if (res.locals?.runtimeVersionMismatch) return applyNoStore(res)
    return set(CACHE.engineVersioned)
  }
  if (p.includes('/binjgb/') && isVersionedRequest(res)) return set(CACHE.engineVersioned)
  if (p.includes('/iodinegba/') && isVersionedRequest(res)) return set(CACHE.engineVersioned)
  if (p.includes('/binjgb/') || p.includes('/iodinegba/') || p.includes('/ruffle/') || p.includes('/emulatorjs/') || p.includes('/j2me/') || p.includes('/jsdos/') || p.includes('/awayfl/') || p.includes('/webretro/') || p.includes('/qemu-wasm/')) return set(CACHE.engine)
  if (p.includes('/play/')) return set(versionedPlayAsset || isVersionedRequest(res) ? CACHE.engineVersioned : CACHE.engine)
  if (/\.(png|jpg|jpeg|gif|webp|avif|svg|ico)$/i.test(p)) return set(CACHE.image)
  // ads.txt 跟 robots / sitemap 一样属于「构建时生成、但要能被外部频繁核对」的元文件，
  // 走兜底那档 s-maxage=3600 会让广告主和爬虫拿着边缘缓存里的旧版本看半天。
  if (/\/(robots\.txt|ads\.txt|sitemap[^/]*\.xml)$/i.test(p)) return set(CACHE.meta)
  // 兜底：短缓存 + 允许边缘复用，总好过每次都回源
  set('public, max-age=300, s-maxage=3600, stale-while-revalidate=3600')
}

/**
 * /api 的默认策略：一律不缓存。
 * 公开只读的接口再自己调 publicApi() 覆盖掉 —— 默认安全，漏配只会少一层缓存，
 * 而不会把某个用户的资料发给下一个人。
 */
export function noStore(_req, res, next) {
  res.setHeader('Cache-Control', CACHE.none)
  next()
}

/**
 * 公开只读接口：可以被浏览器和边缘缓存一小会儿。
 * 个别接口对「拿到旧的」特别敏感，传第二个参数换一档更短的（见 CACHE.bios）。
 */
export function publicApi(res, policy = CACHE.api) {
  setCacheHeaders(res, policy)
  res.setHeader('Vary', 'Accept-Encoding')
}

/**
 * `s-maxage` 在 Cloudflare 会隐含 proxy-revalidate，与 stale-while-revalidate 冲突。
 * 单独发 Cloudflare 专用策略，让浏览器 / EdgeOne 保持原 Cache-Control，同时让 CF 真正能后台刷新。
 */
export function cloudflareCacheControl(policy) {
  const value = String(policy || '')
  const directives = value.split(',').map((part) => part.trim().toLowerCase())
  if (!directives.includes('public')) return null
  if (directives.some((part) => /^(?:private|no-store|no-cache|must-revalidate|proxy-revalidate)(?:=|$)/.test(part))) {
    return null
  }

  const sharedAge = directives.find((part) => /^s-maxage=\d+$/.test(part))
  if (!sharedAge) return null
  const edgePolicy = `max-age=${sharedAge.slice('s-maxage='.length)}`
  const stale = directives.find((part) => /^stale-while-revalidate=\d+$/.test(part))
  return stale ? `${edgePolicy}, ${stale}` : edgePolicy
}

/** 将同一份公开缓存策略分别交给浏览器/其它 CDN 与 Cloudflare。 */
export function setCacheHeaders(res, policy) {
  res.setHeader('Cache-Control', policy)
  const cloudflarePolicy = cloudflareCacheControl(policy)
  if (cloudflarePolicy) res.setHeader('Cloudflare-CDN-Cache-Control', cloudflarePolicy)
  return res
}
