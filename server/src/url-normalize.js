/**
 * URL 归一化中间件。单独一个文件是为了能被单测直接 import ——
 * 放在 index.js 里的话，测试一 import 就把服务器起起来了。
 * 回归：`npm run test:robots`。
 */
import { CACHE, setCacheHeaders } from './cache.js'
import { publicSiteUrl } from './site-urls.js'
import { tvRedirect } from '../../shared/tv-host.js'
import { SITE_DEFAULT_LANGUAGE, SITE_LANGUAGES } from '../../shared/site-languages.js'
import { ENABLED_PLATFORM_IDS, GENRE_IDS } from '../../shared/site-taxonomy.js'

/**
 * URL 归一（原名 `normalizeTrailingSlash`，现在管尾斜杠、`/index.html`、`www.` 三件事）。
 * 三件事在**同一趟**里做完，一个请求最多吃一次 301 —— 链式重定向要多一个往返，
 * 而且 Google 只跟有限几跳。`http://www.8bitgo.com/index.html` 一步到位跳
 * `https://8bitgo.com/`，而不是 www → apex → 去 index.html 跳三次。
 *
 * ── 一、尾斜杠：`/games/` → `/games` ──────────────────────────
 * Express 默认不区分这两者，所以以前两份都回 200、内容一模一样。canonical 确实
 * 指向了无斜杠那份，搜索引擎最终不会重复收录 —— 但两份都会被抓、外链权重也散在
 * 两个 URL 上。一次 301 就把它们合并了，也顺带让日志和统计只剩一种写法。
 *
 * ── 二、站点页面的 `/index.html` → `/`（2026-09-07，Search Console 报出来的）─
 * `index.html` 是 `dist/client/` 里一个**真实文件**，而 `express.static` 的
 * `index: false` 只关掉「**目录**请求自动吐 index.html」，**不阻止**显式请求
 * `/index.html` —— 那条请求直接被静态中间件吐了原始构建模板，**绕过 SSR**。
 *
 * 后果绕了一圈才显形，很难自己想到：
 *   1. 模板 head 里是 `data-ssr-default` 的那份 `robots=index,follow`、**没有 canonical**
 *      （canonical 是 SSR 时才拼进去的），于是首页凭空多出一个可收录的副本。
 *   2. Google 会执行 JS：SPA 起来后拿路径 `/index.html` 去匹配路由，一条都不中，
 *      落到 `NotFoundPage` → `useSeo({ noindex: true })` 改写了 head。
 *      所以 Search Console 报的是**「被 noindex 标记排除」**，而 curl 看到的是
 *      `index,follow` —— 两边看起来矛盾，其实是渲染前后两个阶段。
 * 归一到目录本身，这个 URL 就不存在了。`/it/index.html` 同理 → `/it`。
 * 但模拟器和网页游戏目录里的 `index.html` 是**真实运行入口**，绝不能去掉；PPSSPP 曾因此
 * 被 301 到不存在的 `/ppsspp/<版本>`，iframe 最终 404，玩家只看到黑框。
 *
 * ── 三、`www.` → 裸域（2026-09-07，同一份 Search Console 报告查出来的）──
 * `www.8bitgo.com` 之前**整站都能打开**，一条重定向都没有 —— 每个页面都有两份，
 * 抓取预算白花一半、外链权重散在两个主机名上。绝大多数页面靠 canonical（永远指向
 * `publicSiteUrl()`，也就是裸域）兜住了，所以只有**唯一没有 canonical 的那个 URL**
 * 被报出来：`http://www.8bitgo.com/index.html` —— 它绕过 SSR 吐的是构建模板，
 * 而 canonical 是 SSR 时才拼进去的。第二节修的是「绕过 SSR」，这一节修的是
 * 「为什么它长在 www 上」，两个病灶叠在同一个 URL 上，缺一个都不算修完。
 *
 * 只认 `www.<裸域>` 这一种写法，不写成「凡是不等于裸域的 host 都跳」：
 * 后者会把 localhost、内网 IP、健康检查、预览域名全都跳走，而且万一
 * `PUBLIC_SITE_URL` 配成了带 www 的地址就会自己跳自己、死循环。
 * 目标用 `publicSiteUrl()` 的 origin，所以顺带把 http 升成 https。
 *
 * ⚠️ 边缘缓存是**按主机名分条目**的，这一条上线后 `www.` 上那批旧的 200
 * 响应还躺在 Cloudflare 里，必须清一次缓存才会开始回 301。
 *
 * 注意五点：
 *  1. 只管 GET / HEAD，别去动接口的写请求；`/api/` 一律放过（客户端可能依赖原样路径）。
 *     `/api/` 连 host 归一也放过：跨主机 301 会让浏览器把 POST 降级、还要多过一次
 *     预检，而页面一旦被跳到裸域，它发出的接口请求本来就是同源的裸域了。
 *  2. **必须先把开头的多余斜杠折掉**。`//evil.com/` 的 pathname 就是 `//evil.com/`，
 *     直接去尾会得到 `//evil.com` —— 那是协议相对 URL，等于开了一个跳到外站的开放重定向。
 *  3. 用 originalUrl 切出 pathname 和查询串，保持原有的百分号编码不被重新编码一遍。
 *  4. 去站点页 `index.html` 的正则必须锚在 `(^|/)` 和 `$` 上：少了前面那半，
 *     `/myindex.html` 会被切成 `/my`；少了后面那半，`/assets/index-abc.js` 之类也会中招。
 *     `dolphin` / `j2me` / `ppsspp` / `web` 四个公开运行时根目录必须跳过这一刀。
 *  5. 比 host 之前要先把端口切掉（`www.8bitgo.com:8080`）、转小写、并且认一下
 *     `X-Forwarded-Host` —— 见下面 `requestHostname()` 的注释。
 *
 * ⚠️ 这个中间件必须注册在 `express.static` **之前**，否则静态文件先被吐出去，
 * 归一根本没机会跑（`/index.html` 那条就是这么漏掉的）。
 *
 * 大小写**不做**归一：库里的 slug 没有强制小写，`/Games` 一律转小写有可能把真实存在的
 * URL 301 到 404。那类重复交给 canonical 处理就够了（页面里写的是硬编码的小写路径）。
 * `index.html` 是个例外 —— 它是固定文件名不是 slug，所以那一条带 `i` 标志。
 */
/**
 * 裸域的 origin 和它对应的 `www.` 主机名。
 *
 * 按 env 的原文做记忆化，而不是模块加载时算一次就锁死：测试要能改
 * `PUBLIC_SITE_URL` 再验一遍（否则这条规则等于把 8bitgo.com 硬编码进了中间件，
 * 换域名时会静默失效）。`publicSiteUrl()` 自己会对畸形值抛错，这里不重复校验。
 */
let hostCache = { key: null, val: null }
function canonicalHost() {
  const key = `${process.env.PUBLIC_SITE_URL || ''}|${process.env.VITE_SITE_URL || ''}`
  if (hostCache.key !== key) {
    const origin = publicSiteUrl()
    const host = new URL(origin).hostname.toLowerCase()
    hostCache = { key, val: { origin, host, wwwHost: `www.${host}`, tvHost: `tv.${host}` } }
  }
  return hostCache.val
}

/**
 * 请求真正打在哪个主机名上。
 *
 * `Host` 之外还看一眼 `X-Forwarded-Host`：nginx 的反代配置里 `proxy_set_header Host`
 * 写成上游名字（而不是 `$host`）的情况很常见，那时 `Host` 就不是用户敲的那个域名了。
 * 这个头客户端能伪造，但**在这里伪造不出危害** —— 跳转目标永远是 `publicSiteUrl()`
 * 自己的 origin，伪造只能让自己被跳到本站的另一个写法上，不构成开放重定向
 * （真正危险的那种是把 host 拼进跳转目标，这里没有）。
 * 值可能是逗号分隔的一串，取第一段。
 */
export function requestHostname(req) {
  const raw = req.headers?.['x-forwarded-host'] || req.headers?.host || ''
  // 注意 5：端口和大小写都由客户端决定，比之前必须先规整
  return String(raw).split(',')[0].trim().toLowerCase().replace(/:\d+$/, '')
}

/** 这些目录里的 index.html 是 iframe / 网页游戏真入口，不是站点页面的重复 URL。 */
const RUNTIME_INDEX_ROOTS = new Set(['dolphin', 'eka2l1', 'j2me', 'ppsspp', 'web'])
function isRuntimeIndexPath(pathname) {
  const parts = pathname.replace(/^\/+/, '').split('/')
  return RUNTIME_INDEX_ROOTS.has(parts[0]) && /^index\.html$/i.test(parts.at(-1) || '')
}

/**
 * 已更名且新地址仍在线的公开内容。
 *
 * 只给经过线上核对的确切一对一关系做 301；不能把任意 404 都送去 `/games`，那会变成
 * soft 404。每种真实语言前缀都展开一次，旧外链的语言语义因此不会被重定向吃掉。
 */
const LEGACY_GAME_PATHS = new Map(
  ['', ...SITE_LANGUAGES.filter(({ code }) => code !== SITE_DEFAULT_LANGUAGE).map(({ code }) => `/${code}`)]
    .map((prefix) => [
      `${prefix}/games/taiko-web`,
      `${prefix}/games/taiko-no-tatsujin-web`,
    ]),
)

const LANGUAGE_PREFIX_PATTERN = SITE_LANGUAGES
  .filter(({ code }) => code !== SITE_DEFAULT_LANGUAGE)
  .map(({ code }) => code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  .join('|')
const GAMES_LIST_PATH = new RegExp(`^/(?:(${LANGUAGE_PREFIX_PATTERN})/)?games$`)
const PLATFORM_IDS = new Set(ENABLED_PLATFORM_IDS)
const GENRES = new Set(GENRE_IDS)

/**
 * 旧版平台 / 类型筛选已经有一对一的干净落地页，把历史 URL 永久并过去。
 *
 * `/games?platform=nes` 若继续回 200 + canonical，Google 仍要先抓一遍才知道它是重复页；
 * `/platforms/nes` 已有独立标题、正文和分页，301 是更强也更省抓取预算的信号。
 * 只处理“一个 taxonomy + 可选 page”的精确形状：开发商没有独立详情页，组合筛选也没有
 * 一对一落点，擅自跳转会丢失用户选择，所以继续由页面 canonical 收敛。
 */
function legacyTaxonomyRedirect(pathname, search) {
  if (!search) return null
  const match = GAMES_LIST_PATH.exec(pathname)
  if (!match) return null

  const params = new URLSearchParams(search.slice(1))
  const keys = [...params.keys()]
  const taxonomyKeys = ['platform', 'genre'].filter((key) => params.has(key))
  if (taxonomyKeys.length !== 1) return null
  const taxonomy = taxonomyKeys[0]
  if (keys.some((key) => key !== taxonomy && key !== 'page')) return null
  if (params.getAll(taxonomy).length !== 1 || params.getAll('page').length > 1) return null

  const id = params.get(taxonomy) || ''
  const known = taxonomy === 'platform' ? PLATFORM_IDS.has(id) : GENRES.has(id)
  if (!known) return null

  const rawPage = params.get('page')
  if (rawPage !== null && !/^[1-9]\d*$/.test(rawPage)) return null
  const prefix = match[1] ? `/${match[1]}` : ''
  const base = `${prefix}/${taxonomy === 'platform' ? 'platforms' : 'genres'}/${encodeURIComponent(id)}`
  return { pathname: base, search: rawPage && rawPage !== '1' ? `?page=${rawPage}` : '' }
}

export function normalizeUrl(req, res, next) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next()
  const cut = req.originalUrl.indexOf('?')
  const pathname = cut >= 0 ? req.originalUrl.slice(0, cut) : req.originalUrl
  let search = cut >= 0 ? req.originalUrl.slice(cut) : ''
  if (pathname.startsWith('/api/')) return next()

  const site = canonicalHost()
  const hostname = requestHostname(req)
  /*
    ── 四、未知的本站子域直接 404（2026-09-29，Bing Site Explorer 查出来的）──

    DNS / Cloudflare 的通配记录会把不存在的 `anything.<裸域>` 也送进这个 Express。
    以前应用不看 Host，最终由 SSR 把它当主站首页回 200；Bing 因此发现了大量
    adminlogin / kakao / 随机字符串之类的“站点”，每个又能展开整棵主站 URL。

    不能把它们 301 到首页：那会把一批本来不存在的地址变成“重定向软 404”，
    搜索引擎仍得逐条抓。正确语义就是 404，并明确 noindex。只拦截**确实属于本站裸域**
    的未知子域；localhost、内网 IP、Cloudflare 预览域和其它测试 host 都照旧放行。

    `www` 留给下面的 canonical 301，`tv` 是同一应用承载的真实子域。assets / image /
    html5 等真实服务正常情况下由各自的 Worker / Pages 接住；若它们误落到主站源站，
    回 404 也比静默吐主站首页安全。
  */
  const unknownSiteSubdomain =
    hostname.endsWith(`.${site.host}`) && hostname !== site.wwwHost && hostname !== site.tvHost
  if (unknownSiteSubdomain) {
    return setCacheHeaders(res, CACHE.notFound)
      .set('X-Robots-Tag', 'noindex, nofollow')
      .status(404)
      .type('text/plain')
      .send('Not Found')
  }

  // 开头的多余斜杠先折掉（见注意 2），再去尾斜杠
  let clean = '/' + pathname.replace(/^\/+/, '').replace(/\/+$/, '')
  // 只归一站点页面；模拟器内部的 index.html 是实际文件，去掉就会把 iframe 送进 404。
  if (!isRuntimeIndexPath(clean)) clean = clean.replace(/(^|\/)index\.html$/i, '')
  if (clean === '') clean = '/'

  // 默认语言的 canonical 是裸路径；历史外链或手输的 /zh-Hans/... 若也回 200，就会让
  // 每个中文页面多一份重复 URL。和尾斜杠、www 一次性归一，避免再多一跳。
  const defaultLanguagePrefix = `/${SITE_DEFAULT_LANGUAGE}`
  if (clean === defaultLanguagePrefix) clean = '/'
  else if (clean.startsWith(`${defaultLanguagePrefix}/`)) clean = clean.slice(defaultLanguagePrefix.length)

  // GSC 仍在抓旧的 taiko-web；现存内容已经更名。这里和 www / 尾斜杠合并成一次 301。
  clean = LEGACY_GAME_PATHS.get(clean) || clean

  // 已有正式 taxonomy 页的旧筛选 URL 也在这一跳里收敛；见 legacyTaxonomyRedirect。
  const taxonomy = legacyTaxonomyRedirect(clean, search)
  if (taxonomy) {
    clean = taxonomy.pathname
    search = taxonomy.search
  }

  // host 归一和路径归一合成同一次 301（见开头）。带上 origin 就是跨主机跳转，
  // 顺带把 http 升成 https；不带则保持相对，免得把 localhost 上的请求跳到线上。
  const { origin, wwwHost } = site
  let prefix = hostname === wwwHost ? origin : ''

  /*
    ── 五、TV 子域（2026-09-12）─────────────────────────────
    `/tv` 这一页搬到了 `tv.<裸域>`，规则全在 shared/tv-host.js 里（前后端共用一份）。
    这里只负责把它**并进同一次 301** —— 和上面三条一样，一个请求最多吃一次。
    `www.8bitgo.com/tv` 因此是一步到位跳 `https://tv.8bitgo.com/`，
    而不是先跳裸域再跳子域。

    ⚠️ 放在 www 那条**之后**并覆盖它：两条都命中时，TV 那条才是最终目的地。
    ⚠️ 子域上的其它路径**不跳**（tvRedirect 会返回 null）—— 跳了会把 TV 页自己的
       js / wasm / 字体一起跳走。理由见 shared/tv-host.js 的文件头。
  */
  const tv = tvRedirect({ hostname, pathname: clean, siteOrigin: origin })
  if (tv) {
    return setCacheHeaders(res, CACHE.meta).redirect(301, tv.origin + tv.path + search)
  }

  if (!prefix && clean === pathname) return next()
  return setCacheHeaders(res, CACHE.meta).redirect(301, prefix + clean + search)
}
