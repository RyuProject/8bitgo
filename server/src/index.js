import 'dotenv/config'
import express from 'express'
import { createServer } from 'node:http'
import { listenWithSystemdSocket } from './systemd-socket-listener.js'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import cors from 'cors'
import { ping } from './db.js'
import { ssrAvailable, renderPage, CLIENT_DIR } from './ssr.js'
import { normalizeUrl } from './url-normalize.js'
import { ASSETS_ORIGIN_QUERY, stripCoverCdnQuery, stripQueryParam } from '../../shared/cover-cdn-hint.js'
import { createCnEdgeMiddleware } from './cn-edge.js'
import { tvRobots } from './tv-robots.js'
import { playShell } from './routes/play.js'
import { j2meJarProxy, uploadGate, uploadJar, releaseJar, keepaliveJar, startSweeper, MAX_BYTES, TTL_MS } from './j2me.js'
import { terrariaFrameworkProxy } from './terraria.js'
import { celesteFrameworkProxy } from './celeste.js'
import { diabloCoreProxy } from './diablo.js'
import { ADMIN_AUTH_DISABLED, adminBackdoorFatal, authSecretsFatal, optionalUser } from './auth.js'
import { CACHE, noStore, staticCacheHeaders } from './cache.js'
import { gzipResponse } from './compress.js'
import { precompressedStatic } from './precompressed-static.js'
import { runtimeVersionGuard } from './runtime-version-guard.js'
import { retryableErrorResponse } from './retryable-error-response.js'
import { take, takeAnonymous, clientKey } from './rateLimit.js'
import { authRouter } from './routes/auth.js'
import { gamesRouter } from './routes/games.js'
import { gameDescriptionPushRouter } from './routes/game-description-push.js'
import { postsRouter } from './routes/posts.js'
import { commentsRouter } from './routes/comments.js'
import { gameGuidesRouter } from './routes/game-guides.js'
import { adminGameGuidesRouter } from './routes/admin-game-guides.js'
import { ratingsRouter } from './routes/ratings.js'
import { collectionsRouter } from './routes/collections.js'
import { meRouter } from './routes/me.js'
import { usersRouter } from './routes/users.js'
import { adminRouter } from './routes/admin.js'
import { roomsRouter } from './routes/rooms.js'
import { pageRouter } from './routes/page.js'
import { platformBiosRouter } from './routes/platform-bios.js'
import { systemImageSourcesRouter, adminSystemImageSourcesRouter } from './system-image-sources.js'
import { siteNoticeRouter, adminSiteNoticeRouter } from './routes/site-notice.js'
import { hotfixPublicRouter, adminAiRouter } from './routes/ai-hotfix.js'
import { createAssetRepairRouter } from './routes/asset-repair.js'
import { createRouteReportRouter } from './route-report.js'
import { developersRouter } from './routes/developers.js'
import { friendLinksRouter } from './routes/friend-links.js'
import { appsRouter } from './routes/apps.js'
import { adminAppsRouter } from './routes/admin-apps.js'
import { IN, friendLinkHostMap, hostOf, normalizeHost, recordFriendLinkHit } from './friend-link-hits.js'
import { isCrawlerUa } from './sseGuard.js'
import { checkSchema } from './schema-check.js'
import { savesRouter } from './routes/saves.js'
import { flashSavesRouter } from './routes/flash-saves.js'
import { adminScoresRouter, scoresRouter } from './routes/scores.js'
import { flashSaveConfigured, flashSaveConfigurationError } from './flash-save-token.js'
import { attachNetplay, netplayRooms } from './netplay.js'
import { countPlayingNow } from './playing-now.js'
import { attachJsnesNetplay, isJsnesNetplayHost } from './jsnes-netplay.js'
import { attachLive, canAccessAdultLive, liveCapacity, liveRoom, liveRooms, subscribeLiveRooms } from './live.js'
import { admitSse, sseWrite, SSE_HEARTBEAT_FRAME, SSE_HEARTBEAT_MS } from './sseGuard.js'
import { iceRouter, registerTurnProbeTargets } from './routes/ice.js'
import { startTurnHealth } from './turnProbe.js'
import { imRouter } from './routes/im.js'
import { openRouter } from './routes/open.js'
import { openErrorMiddleware } from './open/errors.js'
import { publicSiteUrl } from './site-urls.js'
import { openAppsRouter } from './routes/open-apps.js'
import { openDeviceRouter } from './routes/open-device.js'
import { oauthRouter } from './routes/oauth.js'
import { adminOpenAppsRouter } from './routes/admin-open-apps.js'
import { adminConfigRouter } from './routes/admin-config.js'
import { pspConversionsRouter } from './routes/psp-conversions.js'
import { startPspConversionQueue } from './psp-conversion.js'
import { sockdriveConversionsRouter } from './routes/sockdrive-conversions.js'
import { startSockdriveConversionQueue } from './sockdrive-conversion.js'
import { openConfigDiagnosis } from './open/config.js'
import { wellKnownRouter } from './routes/well-known.js'
import { diagRouter } from './routes/diag.js'
import { submitGameRouter } from './routes/submit-game.js'
import { gameSubmissionsRouter } from './routes/game-submissions.js'
import { adminGameSubmissionsRouter } from './routes/admin-game-submissions.js'
import { adminAiGameImportRouter } from './routes/admin-ai-game-import.js'
import { startAiGameImportQueue } from './ai-game-import.js'
import { startGameSubmissionCleanup } from './game-submission-cleanup.js'
import { startGameAssetCleanup } from './game-asset-cleanup.js'
import { tvRouter } from './routes/tv.js'
import { mailProvider, submitMailProvider } from './mail.js'
import { collectionSitemap, gameSitemap, postSitemap, sitemapIndex, taxonomySitemap } from './routes/sitemaps.js'
import { logSearchPushStatus } from './search-push.js'
import { romPackRouter } from './routes/rom-pack.js'
import { isRomPackConfigured } from './rom-pack-key.js'
import { createSfsService } from './sfs.js'
import { createCs16RelayService } from './cs16-relay.js'
import { createCs16RoomService } from './cs16-rooms.js'
import { createWebGameHtmlRenderer } from './web-game-html.js'
import { createNdsWfcService } from './nds-wfc.js'
import { systemImageProxy } from './system-images.js'

const app = express()

function originOfSite() {
  try {
    return new URL(publicSiteUrl()).origin
  } catch {
    return ''
  }
}
app.disable('x-powered-by')

/**
 * 反代信任设置 —— 决定 req.ip 拿到的是真实访客还是 nginx。
 *
 * 默认 'loopback'：只有当直连过来的是 127.0.0.1（也就是同机的 nginx）时才采信
 * X-Forwarded-For。这条默认值是安全的 —— 万一哪天这个进程被直接暴露到公网，
 * 对端不是 loopback，伪造的 X-Forwarded-For 会被忽略，不会把限流骗过去。
 *
 * ⚠️ Cloudflare 在 nginx 前面时，nginx 那边要把真实 IP 透传下来：
 *      proxy_set_header X-Forwarded-For $http_cf_connecting_ip;
 *    只写 $remote_addr 的话这里拿到的是 Cloudflare 边缘节点的地址，
 *    按 IP 限流会退化成「全 Cloudflare 共用一个额度」。
 */
app.set('trust proxy', process.env.TRUST_PROXY || 'loopback')

// CORS：ALLOWED_ORIGINS 为逗号分隔白名单，或 * 放行全部
// ⚠️ 必须注册在 express.json 之前。body 解析失败时会直接 next(err)，跳过后面所有
// 普通中间件 —— cors 排在后面的话，413 / 400 这类响应就没有跨域头，
// 浏览器只报一句 CORS 错误，前端根本读不到「文件过大」这种真正的原因。
const origins = (process.env.ALLOWED_ORIGINS || '*').split(',').map((s) => s.trim()).filter(Boolean)
// SFS 是可选旁路：这里创建配置与只读接口，真正的 WebSocket 桥要到 httpServer 建好后才挂。
// 默认 SFS_ENABLED=0，因此 Java sidecar 不存在也不会影响主站启动。
const sfs = createSfsService()
// 浏览器没有原生 UDP；CS1.6 只把服务端发现并验证过的目标经同源 WSS 接到 Xash 虚拟网络层。
const cs16Relay = createCs16RelayService({ defaultAllowedOrigins: origins })
// 房间数据只在浏览器之间转发，与公网 UDP 目录分开，避免某一边关闭时误伤另一种联机方式。
const cs16Rooms = createCs16RoomService({ defaultAllowedOrigins: origins })
// WFC 使用真实 TCP/UDP，必须与只转发手柄输入的 netplay 分开，并默认关闭公网出口。
const ndsWfc = createNdsWfcService()
app.use(
  cors({
    origin: origins.includes('*') ? true : origins,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key'],
    // 大陆访客的只读 API 经 cn.<裸域> 跨域（cn-edge.js），带登录令牌的请求每次都要预检；缓存两小时
    maxAge: 7200,
    /**
     * 跨域时浏览器默认只把七个「安全」响应头交给 JS，自定义头一律读不到 ——
     * res.headers.get('x-save-updated-at') 会返回 null，而且不报任何错。
     *
     * 前端拿这个头判断云存档是什么时候的（services/saves.ts 的 pullSave）。
     * 少了它，VITE_API_URL 填绝对地址（前后端分域）的部署里，云存档的时间
     * 永远退回成「刚刚」。same-origin 部署碰不到，所以很容易一直没人发现。
     */
    exposedHeaders: ['x-save-updated-at'],
  }),
)

/*
  gzip。必须注册在所有路由**之前**，但要在 socket.io 那条路之外 ——
  engine.io 自己 writeHead 并写响应，交给它会把长连接轮询的帧攒进 zlib 缓冲区里，
  心跳就不再是即时的了（见 compress.js 里为什么用 headersSent 兜底，这里是第二道）。
*/
app.use((req, res, next) => {
  if (req.url?.startsWith('/socket.io/')) return next()
  return gzipResponse(req, res, next)
})

// 大陆访客在 8bitgo.com 上从 EdgeOne 取静态与只读 API 的入口（见 cn-edge.js）。
// 放在所有路由之前：它只剥掉 /_cn 前缀、补 CORS 头，后面照常由静态 / API 路由处理。
app.use(createCnEdgeMiddleware({ clientDir: CLIENT_DIR, siteOrigin: originOfSite() }))

// WHIP/WHEP 只传一段完整 SDP，不需要通用接口的 4MB 上限；先单独解析，减少大正文并发时的内存峰值。
app.use('/api/live/srs', express.json({ limit: '512kb' }))
// SRS hook 只有房间、客户端和票据字段，限制它的解析体积，避免外部请求先占用大块缓冲。
app.use('/api/live/srs-hook', express.json({ limit: '64kb' }))
// 事件流观众的几个 POST 只带 key / 会话令牌 / 一条弹幕；单独限小，别吃全局那份 4MB
app.use('/api/live/rooms', express.json({ limit: '16kb' }))
app.use(express.json({ limit: '4mb' }))

// /api 默认一律不缓存。公开只读接口（games / posts）会自己覆盖成短缓存 ——
// 默认安全：漏配只是少一层缓存，配反了就可能把某个用户的数据缓存给下一个人。
app.use('/api', noStore)
app.use('/api/sfs', sfs.router)
app.use('/api/cs16', cs16Relay.router)
app.use('/api/cs16', cs16Rooms.router)
app.use('/api/nds-wfc', ndsWfc.router)

/*
  健康检查。公开、匿名。

  ⚠️ **不把异常信息回给调用方**。原来这里是 `error: String(e.message || e)` ——
  mysql2 的连接错误里带着主机名、端口，有时还带着出错的那条 SQL，
  而这条接口任何人都能打。一句「db: false」调用方已经够用了，
  真正要排错的人看的是进程日志，不是这个 JSON。
*/
app.get('/api/health', async (_req, res) => {
  try {
    const ok = await ping()
    // 只报布尔能力，不暴露提交号或文件路径。部署时用它区分“库已经迁移”与
    // “PM2 其实还在跑另一个目录里的旧 API”，后者仅靠 db:true 完全看不出来。
    res.json({ service: '8bitgo-api', db: ok, capabilities: { dosStartupCommands: true, romPack: isRomPackConfigured(), flashOnlineSave: flashSaveConfigured(), sfs: sfs.config.enabled } })
  } catch (e) {
    console.error('[health] 数据库探测失败', e)
    res.status(500).json({ service: '8bitgo-api', db: false, capabilities: { dosStartupCommands: true, romPack: isRomPackConfigured(), flashOnlineSave: flashSaveConfigured(), sfs: sfs.config.enabled } })
  }
})

/*
  开放平台 OpenAPI 规格自发现（仿 `/.well-known/openapi.json` 约定）。
  公开、匿名、CORS 放开到任意 Origin，方便 agent / 代码生成器发现本站。
  文件在 server/openapi.json（与 routes/open.js 对齐）。读不到就 404，不拖垮整个进程。
*/
const OPENAPI_SPEC = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../openapi.json', import.meta.url), 'utf8'))
  } catch {
    return null
  }
})()
/*
  开放平台的自发现：JWKS + RFC 8414 元数据。
  ⚠️ 这两条不在 /api 下，不经过全局 noStore，缓存头由路由自己写。
*/
app.use('/.well-known', wellKnownRouter)

app.get('/.well-known/openapi.json', (_req, res) => {
  if (!OPENAPI_SPEC) return res.status(404).json({ error: 'not_found', error_description: 'OpenAPI 规格未找到' })
  res.set('Access-Control-Allow-Origin', '*')
  res.set('Cache-Control', 'public, max-age=3600')
  res.type('application/json').json(OPENAPI_SPEC)
})

/*
  开放平台。**挂在最前面**是有意的：它有自己的一套 CORS（放开到任意 Origin）、
  自己的一套令牌（RS256，与站内互不相认）、自己的错误体（OAuth 风格）。
  和站内路由混在一起最容易出的事就是顺手复用了某个中间件 —— 见 routes/open.js 的文件头。
*/
app.use('/api/open', openRouter)

/*
  开发者控制台与后台审核。**这两条是站内接口**（登录态 + 站内 CORS 白名单），
  和上面那个 /api/open 不是一套 —— 挂到 openRouter 下面会顺带把「管理应用、轮换密钥」
  也放开到任意 Origin，那等于任何网站都能拿着受害者的登录态替他建应用。
  ⚠️ admin-open-apps 必须挂在 /api/admin 之前：adminRouter 里有 /:id 这类通配路由。
*/
app.use('/api/open-apps', openAppsRouter)
/*
  设备码流程里「用户确认」那一步。**站内接口**，和上面那条同一个性质：
  要登录态、走站内 CORS 白名单。放开到任意 Origin 的话，任何网站都能拿着
  受害者的登录态替他批准一台设备 —— 那是这套流程最坏的失败方式。
*/
app.use('/api/open-device', openDeviceRouter)
/*
  用户级令牌那一半：授权码 + PKCE（OIDC 授权码流程）。设备码那一半在 routes/open.js 的
  /api/open/v1/token 里。两者共用同一套 RS256 令牌与 scope，但入口分开、安全模型不同。
*/
app.use('/api/oauth', oauthRouter)
app.use('/api/admin/open-apps', adminOpenAppsRouter)
app.use('/api/admin/game-submissions', adminGameSubmissionsRouter)
app.use('/api/admin/game-guides', adminGameGuidesRouter)
// AI 入库路由带 :id 参数，必须先于通用 adminRouter 挂载。
app.use('/api/admin/ai-game-import', adminAiGameImportRouter)
// 同理要排在 /api/admin 之前：adminRouter 里有 /:id 这类通配路由
app.use('/api/admin/config', adminConfigRouter)
// 必须排在 /api/admin 通用路由之前，避免被 adminRouter 的通配 id 吞掉。
app.use('/api/admin/system-image-sources', adminSystemImageSourcesRouter)
// 必须排在 /api/admin 之前：adminRouter 有通配参数，先挂可避免任务 id 被当成普通后台资源 id。
app.use('/api/admin/psp-conversions', pspConversionsRouter)
// 已有 PSP 地址保持兼容；新的中性入口让 PS1 不必依赖一个名字写死为 PSP 的 URL。
app.use('/api/admin/disc-conversions', pspConversionsRouter)
app.use('/api/admin/sockdrive-conversions', sockdriveConversionsRouter)
// AI 临时修补的后台（MiniMax 配置、修补记录）。同理排在 /api/admin 之前，免得 /ai/... 被通配 id 吞掉。
app.use('/api/admin/ai', adminAiRouter)

app.use('/api/auth', authRouter)
app.use('/api/rom-pack', romPackRouter)
app.use('/api/integrations/game-descriptions', gameDescriptionPushRouter)
app.use('/api/games', gamesRouter)
app.use('/api/posts', postsRouter)
// 游戏评论：读公开、发表必须登录、后台可隐藏（见 routes/comments.js）
app.use('/api/comments', commentsRouter)
app.use('/api/game-guides', gameGuidesRouter)
// 游戏好评 / 差评投票与用户标签摘要（见 routes/ratings.js）
app.use('/api/ratings', ratingsRouter)
app.use('/api/collections', collectionsRouter)
app.use('/api/me', meRouter)
app.use('/api/game-submissions', gameSubmissionsRouter)
app.use('/api/users', usersRouter)
app.use('/api/admin', adminRouter)
app.use('/api/rooms', roomsRouter)
// 按路由取数：SSR 与客户端共用同一份定义（见 routes/page.js）
app.use('/api/page', pageRouter)
app.use('/api/platform-bios', platformBiosRouter)
app.use('/api/system-image-sources', systemImageSourcesRouter)
app.use('/api/site-notice', siteNoticeRouter)
// 生效中的 AI 临时修补（浏览器开局前读；30 秒缓存，见 routes/ai-hotfix.js）
app.use('/api/hotfixes', hotfixPublicRouter)
// 坏 chunk 自修复：访客发现 Cloudflare 边缘缓存了坏的 /assets/ 文件时，按清单核对后清那几个 URL
app.use('/api/asset-repair', createAssetRepairRouter({ clientDir: CLIENT_DIR, siteOrigin: originOfSite() }))
// 大陆玩家连优选线路（rom / download）的成败回报；deploy/cname-optimizer 从本机读汇总，见 route-report.js
app.use('/api', createRouteReportRouter())
app.use('/api/admin/site-notice', adminSiteNoticeRouter)
app.use('/api/developers', developersRouter)
// 首页「特别鸣谢」的后台管理；公开列表跟着 /api/page 的首页数据返回
app.use('/api/friend-links', friendLinksRouter)
app.use('/api/apps', appsRouter)
// 云存档（必须登录，见 routes/saves.js）
app.use('/api/saves', savesRouter)
// 旧 Flash 游戏自己调用的在线槽；与 Ruffle SharedObject 快照分表，避免两种格式互相覆盖。
app.use('/api/flash-saves/v1', flashSavesRouter)
// 分数排行榜（NES / SNES / GBA / 街机）：布局由后台「分数识别」保存，见 routes/scores.js
app.use('/api/scores', scoresRouter)
app.use('/api/admin/scores', adminScoresRouter)
// P2P 联机的 ICE / TURN 配置（短期凭证，见 routes/ice.js）
app.use('/api/netplay/ice', iceRouter)
// 站内消息的 IM 凭证（短期 UserSig，密钥不出服务器，见 routes/im.js）
app.use('/api/im', imRouter)
// 自查：房间卡片的国旗 / 网络格子为什么是 ❓（见 routes/diag.js）
app.use('/api/diag', diagRouter)
// 用户提交游戏：登录后上传 ROM（multipart），ROM 作为邮件附件发出，不落存储
app.use('/api/submit-game', submitGameRouter)
app.use('/api/admin/apps', adminAppsRouter)
// 8BitGo TV：直播频道的当前节目单（收不到信号时前端退回游戏库浏览）
app.use('/api/tv', tvRouter)

// 游戏 sitemap 直接读数据库。放在静态资源之前，后台刚上架的游戏不必等下次构建才出现。
app.get('/sitemaps/games-:language.xml', gameSitemap)
// 文章同理：后台随时能发文，之前它们只在构建时烘进 sitemap-static.xml，
// 不重新部署就永远进不了 sitemap。
app.get('/sitemaps/posts-:language.xml', postSitemap)
// 平台页 / 类型页：「哪些平台和类型有游戏」同样只有数据库知道。烘在构建期的后果
// 已经真实发生过 —— 线上 sitemap 长期只剩 flash 和 html5 两个平台页、类型页一条没有。
app.get('/sitemaps/taxonomy-:language.xml', taxonomySitemap)
// 用户合集同样来自数据库；详情只收默认语言，避免把同一份用户正文重复提交 8 次。
app.get('/sitemaps/collections.xml', collectionSitemap)
/**
 * sitemap 索引同样接管掉，覆盖构建产物里的 public/sitemap.xml。
 * 那份静态文件里游戏 sitemap 的 lastmod 停在构建当天，之后上架多少游戏都不变，
 * 搜索引擎据此认为子 sitemap 没动过，就不会回来重抓（见 routes/sitemaps.js 的注释）。
 * 纯静态托管（只有 CDN、没有这个后端）时仍然由那份文件兜底。
 */
app.get('/sitemap.xml', sitemapIndex)

// 自动开播先看全站还有没有席位；真正开房时 live.js 仍会再判一次，防止并发超额。
app.get('/api/live/capacity', (_req, res) => {
  res.json(liveCapacity())
})

// 正在直播的房间列表。?game=<slug> 只看某个游戏的。成人房必须由服务端核实登录和年龄后才返回。
app.get('/api/live/rooms', optionalUser, (req, res) => {
  res.json(liveRooms({
    gameSlug: typeof req.query.game === 'string' ? req.query.game : undefined,
    includeAdult: canAccessAdultLive(req.user),
  }))
})
/*
  游戏详情页「正在玩」：按该游戏此刻的直播间 + 联机房实时数人（下限，口径见 playing-now.js）。
  只回一个数字，纯内存计算，不碰数据库。不进边缘缓存：成人游戏的结果随登录身份不同，
  缓存一份会让未核实年龄的人读到核实过的人的数（/api 默认就是 no-store）。
  每 IP 每分钟 30 次：前端一分钟只拉一次，限流只用来挡脚本刷。
*/
app.get('/api/live/playing', optionalUser, (req, res) => {
  const slug = typeof req.query.game === 'string' ? req.query.game.trim().slice(0, 128) : ''
  if (!slug) return res.status(400).json({ error: 'game required' })
  const gate = takeAnonymous(req, 'live-playing', { perIp: 30, global: 30000 })
  if (!gate.ok) return res.status(429).json({ error: 'too many requests', retryAfter: gate.retryAfter })
  res.json({
    game: slug,
    playing: countPlayingNow(slug, { includeAdult: canAccessAdultLive(req.user), live: liveRooms, netplay: netplayRooms }),
  })
})
app.get('/api/live/rooms/:roomId', optionalUser, (req, res) => {
  const room = liveRoom(req.params.roomId, { includeAdult: canAccessAdultLive(req.user) })
  if (!room) return res.status(404).json({ error: 'room not found' })
  res.json(room)
})

/**
 * 直播列表的事件流（SSE）。取代大厅那个 8 秒一次的轮询。
 *
 * 侧边栏挂在每个页面上，轮询等于每个在线访客都在持续打请求，而列表绝大多数时候没变。
 * 和 netplay 的 /api/netplay/events 是同一套做法（那边更早改的）。
 * 用 SSE 不用 WebSocket：单向推送够用，浏览器自带断线重连，也不用再引依赖。
 */
app.get('/api/live/events', optionalUser, (req, res) => {
  // 准入闸：爬虫直接拒、per-IP 与总量上限、最长存活时间。响应头也由它写。
  // 没有这道闸时爬虫会把这条流挂满源站，见 sseGuard.js 顶部那段病史。
  if (!admitSse(req, res)) return

  const unsubscribe = subscribeLiveRooms(res, { includeAdult: canAccessAdultLive(req.user) })
  if (res.destroyed || res.writableEnded) {
    unsubscribe()
    return
  }
  const beat = setInterval(() => {
    try {
      if (sseWrite(res, SSE_HEARTBEAT_FRAME)) return
    } catch {
      /* 下面统一清理 */
    }
    clearInterval(beat)
    unsubscribe()
  }, SSE_HEARTBEAT_MS)
  beat.unref?.()

  // GET 请求体读完也会让 req 发 close；只在响应连接关闭时移除订阅。
  res.once('close', () => {
    clearInterval(beat)
    unsubscribe()
  })
})

/* ---------------- J2ME 临时上传 ---------------- */
// 请求体就是 jar 原始字节，用 express.raw 收，省掉 multipart 依赖。
// 上限在这里也卡一道，避免超大请求先被完整读进内存再拒绝。
/*
  ⚠️ uploadGate **必须排在 express.raw 之前**。

  express.raw 一跑完，20MB 就已经整个进内存了 —— 被拒的请求和被放行的一样要先吃掉它。
  限流原来写在 uploadJar 的开头（注释还写着「挡掉的请求不该再花任何 CPU 或磁盘」），
  但在中间件顺序下那句话不成立。拆出来挂前面，429 才是在读 body 之前发出去的。
*/
app.post('/api/j2me/upload', uploadGate, express.raw({ type: '*/*', limit: MAX_BYTES }), uploadJar)
// 页面关闭时由 navigator.sendBeacon 调用，只能是 POST。
app.post('/api/j2me/release', express.text({ type: '*/*', limit: '1kb' }), releaseJar)
// 还在玩的时候续期，避免长时间游戏中途文件被清扫
app.post('/api/j2me/keepalive', express.text({ type: '*/*', limit: '1kb' }), keepaliveJar)
// 前端据此决定心跳间隔
app.get('/api/j2me/config', (_req, res) => res.json({ ttlMs: TTL_MS }))

/*
  Windows 客体系统盘的同源兜底。必须在静态与 SSR catch-all 之前；严格白名单和流式背压
  在 system-images.js 里，不能改成接收任意对象 key，否则会成为公开的 R2 中转器。
*/
app.get('/system-images/:file', systemImageProxy)

/* ---------------- 前端：静态资源 + 服务端渲染 ---------------- */

if (ssrAvailable()) {
  /*
    Cloudflare 给大陆访客的页面请求追加了 `__cdn=cn`（见 shared/cover-cdn-hint.js）。
    必须在 normalizeUrl 之前剥掉：否则任何一次 301（尾斜杠、www）都会把它写进 Location，
    参数就露到访客的地址栏里，还会让后续页面请求都带着它。
  */
  app.use((req, res, next) => {
    const { url, value } = stripCoverCdnQuery(req.url)
    if (url !== req.url) {
      req.url = url
      req.originalUrl = stripCoverCdnQuery(req.originalUrl).url
      req.coverCdnQuery = value
    }
    // 兜底页带 `__assets=origin` 重新载入：这次整页资源从主站取（shared/cover-cdn-hint.js），同样不能写进 301
    const assets = stripQueryParam(req.url, ASSETS_ORIGIN_QUERY)
    if (assets.url !== req.url) {
      req.url = assets.url
      req.originalUrl = stripQueryParam(req.originalUrl, ASSETS_ORIGIN_QUERY).url
      req.assetsFromOrigin = assets.value === 'origin'
    }
    /*
      Bingbot 与 YandexBot 最近反复请求 `/页面%3F&__cdn=cn`，源站因此把它当作带编码问号的
      路径返回 404。公开 HTML 与 sitemap 没有生成这种链接，来源页日志也不可用；只修复这个
      精确的内部缓存提示尾缀，避免把任意未知路径都宽泛重定向到有效页面。
    */
    const cut = req.url.indexOf('?')
    const pathname = cut < 0 ? req.url : req.url.slice(0, cut)
    const search = cut < 0 ? '' : req.url.slice(cut)
    const malformedCoverHint = /%3f(?:&|%26)__cdn(?:=|%3d)cn$/i
    if ((req.method === 'GET' || req.method === 'HEAD') && malformedCoverHint.test(pathname)) {
      const target = pathname.replace(malformedCoverHint, '') || '/'
      return res.set('Cache-Control', CACHE.meta).redirect(301, target + search)
    }
    next()
  })
  // ⚠️ 必须在 express.static 之前 —— 见 url-normalize.js 里 /index.html 那一段
  app.use(normalizeUrl)

  /*
    TV 子域专用的 robots.txt。同样必须抢在 express.static 前面，
    否则 public/robots.txt（主域那份）先被吐出去。主域上这个中间件直接 next()。
  */
  app.use(tvRobots)

  /**
   * QEMU.wasm 的 pthread 和终端需要 SharedArrayBuffer。只给独立 Linux 页面加隔离头，
   * 不能加到整站：主站的跨源字体、封面和统计脚本会被 COEP 拦掉。
   * 这条在静态中间件之前，避免同名 HTML 绕开所需响应头。
   */
  // /linux.html 与 /linux 是同一页，301 收成一个 URL，避免重复页
  app.get('/linux.html', (req, res) => {
    const qs = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : ''
    res.set('Cache-Control', CACHE.meta).redirect(301, `/linux${qs}`)
  })
  app.get('/linux', (_req, res) => {
    res.set({
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cache-Control': CACHE.none,
    })
    res.sendFile('linux.html', { root: CLIENT_DIR })
  })

  // normalizeUrl 会去掉目录 URL 的尾斜杠，而静态中间件关闭了目录重定向和 index 查找。
  // 独立文曲星页面因此要像 /linux 一样显式接住 /wqx，避免最终落进 SSR 的 404。
  app.get('/wqx', (_req, res) => {
    res.set({
      'Cache-Control': CACHE.engine,
      'X-Robots-Tag': 'noindex, nofollow',
    })
    res.sendFile('wqx/index.html', { root: CLIENT_DIR })
  })

  /**
   * 旧 PSP 前端曾把运行时目录直接当成 iframe 地址，生成
   * `/ppsspp/v0dbfaca?embed=1&r=2`。static 明确关闭了目录重定向，所以老访客命中缓存
   * bundle 后会得到 404，并一直等到 120 秒启动超时。这里保留一个不缓存的兼容跳转。
   * Cloudflare 对这组静态资源忽略查询串，所以必须跳到当前实体代次目录；升级 PPSSPP
   * 时同步这里与 src/emulator/paths.ts 的 PPSSPP_RUNTIME_GENERATION。
   */
  app.get('/ppsspp/v0dbfaca', (_req, res) => {
    res.set('Cache-Control', CACHE.none)
    res.redirect(302, '/ppsspp/v0dbfaca/v36/index.html?embed=1&frame=6')
  })

  /**
   * 自托管的网页游戏：`public/web/<名字>/` 整个目录（当前只有 PvZ）。
   *
   * 为什么要专门写一条：静态中间件是 `index: false`（首页归 SSR 渲染），目录 URL
   * 不会自动吐 index.html，它会一路走到 SSR 兜底 —— 那条 catch-all 吃掉所有非 /api
   * 的 GET —— 于是 `/web/PvZ` 会渲染成一个「页面不存在」。
   * 目录里的 js / wasm 仍旧由 express.static 直接吐，这里只管目录 URL 那份 HTML。
   *
   * ⚠️ 必须注册在 `express.static` **之前**，和上面的 /linux 同理：静态中间件对
   * **目录**请求会先 301 加一个尾斜杠，而 normalizeUrl 又会把尾斜杠 301 去掉 ——
   * 两条互相踢皮球，`/web/PvZ` 会变成无限重定向（`/assets` 那种目录今天就是这个样子，
   * 只是没人访问才没被发现）。这里先接住，两条 301 都轮不到。
   * ⚠️ 名字必须白名单校验。Express 的 `:name` 不含 `/`，但 `..` 是合法参数值，
   * 不挡就能拼出越界路径；`sendFile` 的 root 越界保护是第二道。
  */
  const WEB_GAME_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
  const renderWebGameHtml = createWebGameHtmlRenderer(CLIENT_DIR)
  const CS16_REQUIRED_RUNTIME = [
    'index.html',
    'cs16.bundle.js',
    'zstd.wasm',
    'engine/dist/xash.wasm',
    'lib/cstrike/cl_dlls/client_emscripten_wasm32.wasm',
    'lib/cstrike/dlls/cs_emscripten_wasm32.wasm',
  ]
  /*
    第二层 `:sub` 是语言子目录（`/web/PvZ/cn/`、`/web/PvZ/en/`）。
    Express 的 `:name` 不吃 `/`，只注册一层的话这两个地址匹配不上，会掉到 SSR 兜底
    渲染成「页面不存在」——而同目录里带扩展名的 js / wasm / pvz-manifest.json 是
    express.static 直接吐的，照样 200。于是症状是「文件都在，就是页面打不开」。
    ⚠️ 两层都要过白名单：`..` 是合法的 `:sub` 取值，不校验就能拼出越界路径。
    ⚠️ 只匹配「到目录为止」的两层；`/web/PvZ/cn/pvz-manifest.json` 是三层，
    仍然走静态中间件，不受影响。
  */
  app.get(['/web/:name', '/web/:name/', '/web/:name/:sub', '/web/:name/:sub/'], (req, res, next) => {
    const name = String(req.params?.name ?? '')
    const sub = req.params?.sub != null ? String(req.params.sub) : ''
    if (!WEB_GAME_NAME.test(name)) return next()
    if (sub && !WEB_GAME_NAME.test(sub)) return next()
    // 这里返回的是原始网页游戏运行时，不是站内的游戏详情页。目录请求不会经过
    // express.static 的 setHeaders，因此必须在这一条也明确 noindex；否则
    // `/web/PvZ` 这类 200 页面会和 `/games/...` 争抢同一组搜索词。
    res.set('X-Robots-Tag', 'noindex, nofollow')
    // CS1.5（Xash3D-WASM）是实验性接入：1.5 资产 + 1.6 wasm 模块版本错配，进图会崩。
    // 设 CS15_DISABLED=1 即可整页下线，不影响其它 /web/ 游戏（如 PvZ）。
    if (name === 'cs15' && process.env.CS15_DISABLED === '1') {
      return res.status(503).type('html').send('<h1>CS1.5 网页版暂未开放</h1><p>维护中。</p>')
    }
    /*
      CS16 的页面很小，真正的运行时却分散在引擎、客户端 wasm 和 R2 数据包里。
      任一文件在部署时漏掉，旧行为仍会返回 200，用户只能看到黑屏；这里把缺文件变成
      明确的 503。R2 包由浏览器端清单和双 SHA 校验，这里只检查同源运行时。
    */
    if (name === 'cs16' && !sub) {
      const missing = CS16_REQUIRED_RUNTIME.find((file) => !existsSync(join(CLIENT_DIR, 'web', 'cs16', file)))
      if (missing) {
        console.error(`[web/cs16] 运行文件缺失：${missing}`)
        res.set('Cache-Control', CACHE.none)
        return res.status(503).type('html').send('<h1>CS1.6 网页版正在维护</h1><p>运行文件尚未完整部署，请稍后再试。</p>')
      }
    }
    /*
      Terraria 与 Celeste 都是 .NET WebAssembly + FNA 的移植，pthread（以及 dotnet 的
      "deputy thread" 渲染）要 SharedArrayBuffer，而它只在**跨源隔离**的文档里可用 ——
      必须给这两页单独发 COOP/COEP，和上面 /linux 那条同理，不能加到整站。

      上游的做法是注册一个作用域为 `/` 的 service worker，靠它往缓存响应上补这两个头，
      装完再刷新一次页面（见 scripts/patch-terraria-web.mjs 里删掉的那两处注册）。
      那样既把整站交给了一个第三方 SW，又多要一次刷新；这里服务端一次发对更省事。
    */
    if ((name === 'terraria' || name === 'celeste') && !sub) {
      res.set({
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
        'Cross-Origin-Resource-Policy': 'same-origin',
      })
    }
    // 固定 URL（不含哈希），走「引擎」那档短缓存；见 cache.js 里 /web/ 的说明
    res.set('Cache-Control', CACHE.engine)
    /*
      源站副本是大陆访客的镜像入口（经 cn.8bitgo.com / EdgeOne，见 html5.ts 的 cnMirrorHtml5Entry），
      PvZ 与 CS1.6 的登记入口都要和 Pages 版一样带生命周期桥 / 游戏 SDK / 媒体桥；注入不了就照发原文件。
    */
    const injected = renderWebGameHtml(name, sub)
    if (injected) return res.type('html').send(injected)
    res.sendFile(sub ? join(name, sub, 'index.html') : join(name, 'index.html'), { root: join(CLIENT_DIR, 'web') }, (err) => {
      // 目录里没有这一份就交回 SSR 渲染 404，别在这儿编错误页
      if (err && !res.headersSent) next()
    })
  })

  /*
    PPSSPPSDL.data 这类 octet-stream 大文件 Cloudflare 不压：有预压缩的 `.br` 就由源站直接吐
    （19.4MB → 约 9.2MB）。必须在 express.static 之前；条件不满足时原样放行给它。
  */
  /*
    /emulatorjs/ 的版本只在查询串里（?v=<内容哈希>），而静态中间件忽略查询串。版本号与磁盘内容不一致的响应
    标成 no-store，免得部署窗口 / 回滚期间把另一份引擎锁进边缘一年（runtime-version-guard.js）。
    必须在下面两个静态中间件之前：它们的 setHeaders 读 res.locals.runtimeVersionMismatch。
  */
  app.use(runtimeVersionGuard(CLIENT_DIR))
  app.use(precompressedStatic(CLIENT_DIR, { setHeaders: staticCacheHeaders }))

  // 带哈希的构建产物可以长期缓存；index.html 不能缓存（每次都要走 SSR）
  app.use(
    express.static(CLIENT_DIR, {
      index: false,
      /*
        ⚠️ `redirect: false`：默认行为是「目录请求 301 补一个尾斜杠」，而 normalizeUrl
        干的是反过来的事（把尾斜杠 301 去掉）—— 两条互相踢皮球，`/assets`、`/fonts`、
        `/bios` 这类目录 URL 会变成无限重定向（curl 跟满 5 跳就放弃）。尾斜杠的规范化
        归 normalizeUrl 一家管，静态中间件这里只负责吐文件。
      */
      redirect: false,
      // 带哈希的产物永久缓存；字体、模拟器内核、图片各有各的时长，
      // 具体规则见 cache.js
      setHeaders: staticCacheHeaders,
    }),
  )

  // J2ME：本地 public/j2me/jar/ 里没有的 .jar，转发到对象存储。
  // 必须注册在 express.static 之后 —— Express 按注册顺序匹配，
  // 放前面会让代理抢先，本地文件永远取不到。
  app.get('/j2me/jar/:name', j2meJarProxy)

  /**
   * Terraria 的 `_framework/`（134.9MiB）在对象存储里，本地有就优先命中上面的静态中间件。
   * 和 `/j2me/jar/:name` 一样**必须注册在 express.static 之后**，理由见上一行注释；
   * 详细取舍（为什么流式转发、为什么 accept-encoding 要固定成 identity）见 server/src/terraria.js。
   */
  app.get('/web/terraria/_framework/:file', terrariaFrameworkProxy)
  // Celeste 的 `_framework/`（130MiB）同 terraria 放 R2；本地有就优先命中上面的静态中间件。
  app.get('/web/celeste/_framework/:file', celesteFrameworkProxy)
  // Diablo 的 webpack URL 保持不变；本地若放着 wasm 会先被 static 命中，生产才回源 R2。
  app.get('/web/diablo/static/media/:file', diabloCoreProxy)

  /**
   * 跨源隔离的整页游玩外壳。必须注册在 SSR 兜底之前 —— 那条 catch-all 吃掉除 /api 外
   * 的所有 GET。没登记的 slug 会 next() 下去由 SSR 渲染 404，见 routes/play.js。
   */
  app.get('/play/:slug', playShell)
  app.get('/:lang/play/:slug', playShell)

  // 构建产物找不到就老实回 404。交给下面的 SSR 会返回一段 HTML，
  // 浏览器按 module 加载时只会报一句含糊的 MIME 错误，白屏还查不出原因。
  app.get(/^\/assets\//, (_req, res) => res.status(404).set('Cache-Control', CACHE.none).type('text/plain').send('Not Found'))

  /**
   * 入站友链统计：有人从友链对方的站点点进来了。
   *
   * 挂在 SSR 兜底**之前**，因为到这一步静态资源已经被 express.static 吃掉了，
   * 剩下的才是真正的页面请求。
   *
   * ⚠️ **先 next() 再统计**，顺序不能反：这是首屏渲染的必经之路，
   * 一次写库（哪怕 5ms）也不该挂在用户等首字节的那条线上。所以这里不 await 就放行，
   * 统计在后面自己慢慢做完，失败了也只是少一条数据。
   *
   * ⚠️ 站内跳转要排除：站内每一次前进都会带上自己的域名当 Referer，
   * 不排除的话，只要有一条友链填的是自己的域名（或者哪天做了多域名），数字会离谱地虚高。
   */
  app.get(/^(?!\/api\/).*/, (req, _res, next) => {
    next()
    void (async () => {
      try {
        const ref = req.headers?.referer || req.headers?.referrer
        if (!ref) return
        // 爬虫会带着上一跳的地址挨个抓，算进来的话热门友链全是蜘蛛
        if (isCrawlerUa(req.headers?.['user-agent'])) return
        const host = hostOf(ref)
        if (!host || host === normalizeHost(req.hostname)) return
        const id = (await friendLinkHostMap()).get(host)
        if (!id) return
        /*
          这道限流是 2026-09-22 补的。它挂在**每一个**页面请求上：
          任何人只要在任意 GET 上带一个指向友链域名的 Referer 头，就能让每一次
          SSR 渲染额外产生一次 INSERT。友链域名还是公开的（/api/page?path=/ 里就有）。
          INSERT IGNORE 的去重只在「同一个人同一天」内有效，挡不住并发放大。

          放在 hostMap 命中之后：没命中友链的那些请求（绝大多数）根本走不到这里，
          不会给限流器添无谓的桶。
        */
        const gate = take(`friendlink:in:${clientKey(req)}`, 30, 60_000)
        if (!gate.ok) return
        await recordFriendLinkHit(id, IN, req)
      } catch {
        /* 统计失败不该惊动任何人 */
      }
    })()
  })

  // 除 /api 外的所有 GET 都交给 SSR（/admin 也走，但它本身是 noindex 的后台）
  // /netplay/list 是 EmulatorJS 联机菜单读房间列表的 JSON 接口，由 attachNetplay 在后面注册；
  // 不排除的话这里先把它渲染成 HTML 页，引擎自带的房间列表永远是空的
  app.get(/^(?!\/api\/|\/netplay\/list$).*/, renderPage)

  console.log('[ssr] 已启用服务端渲染')
} else {
  console.log('[ssr] 未找到 dist/client 或 dist/server —— 只提供 API。先在项目根目录跑 npm run build')
}

// 兜底错误处理
/**
 * 开放平台的错误体是 OAuth 形状（RFC 6749 §5.2），**和站内不是一套**。
 *
 * 路由里那些错误走 routes/open.js 的 fail()，形状一直是对的；
 * 但**请求体解析失败的到不了路由** —— express.json 挂在全局（上面几十行），
 * 畸形 JSON 在进 openRouter 之前就 next(err) 了。不单独接一下的话，
 * 第三方拿到的是下面那句站内风格的「请求格式不正确」，而它的 OAuth 库只认
 * error 码，只会报一句「无法解析的响应」—— 真正的原因一个字都没传达到。
 *
 * ⚠️ **必须排在下面那个站内错误处理之前**：站内那个会把 413 先截走。
 * 不是开放平台的请求它原样 next(err) 放行，对站内没有任何影响。
 */
app.use(openErrorMiddleware(publicSiteUrl))

app.use((err, req, res, _next) => {
  // 静态 chunk 的 500 会让浏览器只显示「动态模块加载失败」；记录不含查询串的路径，
  // 线上才能把玩家报告的文件名和源站错误对应起来（查询串可能带凭据，不能记）。
  if (req.path?.startsWith('/assets/')) {
    console.error('[static asset error]', req.method, req.path, err?.code || err?.name || 'Error', err?.message || '')
  }
  if (res.headersSent || res.destroyed || res.writableEnded) {
    // 代理/下载的响应体已经开始后，只能掐断连接；再发送 JSON 会抛 ERR_HTTP_HEADERS_SENT。
    if (!res.destroyed && !res.writableEnded) res.destroy(err)
    return
  }
  // AI 入库等弱网写请求会保留续传状态；把可恢复错误降成 500 会让客户端误判为永久失败。
  const retryable = retryableErrorResponse(err)
  if (retryable) {
    res.setHeader('Retry-After', String(retryable.retryAfterSeconds))
    return res.status(retryable.status).json(retryable.body)
  }
  // body-parser 的超限错误要回 413，不然前端只看到一个含糊的 500
  if (err?.type === 'entity.too.large' || err?.status === 413) {
    return res.status(413).json({ error: '文件过大' })
  }
  // multer 单文件超限：ROM 上传走 multipart，超限是常见错误，给明确提示
  if (err?.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: '文件过大：单个 ROM 不能超过 25MB' })
  }
  // JSON 解析失败等客户端错误，body-parser 给的是 4xx，别一律降级成 500
  const status = Number(err?.status || err?.statusCode || 0)
  if (status >= 400 && status < 500) {
    return res.status(status).json({ error: err?.expose ? String(err.message) : '请求格式不正确' })
  }
  /**
   * 「列不存在」几乎只有一个原因：代码更新了、库没跑迁移。
   * 这种错如果也吞成「服务器内部错误」，表现就是后台点保存毫无反应，
   * 排查方向会被带到前端去 —— 所以单独挑出来，直接告诉人该跑什么。
   * 这里只回列名不回表结构，泄露面和普通报错一致。
   */
  if (err?.code === 'ER_BAD_FIELD_ERROR') {
    console.error('[api error] 表结构落后于代码：', err.sqlMessage || err.message)
    return res.status(500).json({
      error: '数据库结构落后于代码（缺列），请在 server 目录执行 npm run migrate 后重试',
    })
  }
  // 完整信息只进服务器日志。以前直接把 err.message 回给客户端，
  // 数据库报错会连表名、列名、索引名（uniq_email 之类）一起泄露出去。
  console.error('[api error]', err)
  res.status(500).json({ error: '服务器内部错误' })
})

/** 未处理的异步拒绝先记日志，避免一条统计任务的遗漏直接带倒整个站点。 */
process.on('unhandledRejection', (reason) => {
  console.error('[未处理的 Promise 异常]', reason)
})
/**
 * 未捕获的同步异常可能是监听端口失败：只记日志会让进程一直活着、但根本不接请求。
 * 状态已经不可知时交给 PM2 重启，比让健康检查长期连接拒绝更容易发现和恢复。
 */
process.on('uncaughtException', (err) => {
  console.error('[未捕获异常]', err)
  process.exit(1)
})

/*
  ⚠️ 后台鉴权后门 + 非本机站点地址 = **拒绝启动**。

  roleOfRequest 的第一行就是 `if (ADMIN_AUTH_DISABLED) return 'admin'`，在读 token 之前 ——
  这个组合意味着一条不带凭证的请求就能提权和删库。
  原来这里只打一段警告，而警告拦不住任何事：2026-09-12 审计时，它正开在一份
  PUBLIC_SITE_URL 指向正式域名、DB 连着生产库的 .env 里。

  判断在 auth.js 的 adminBackdoorFatal（纯函数，有测试）。这里只负责把进程停掉，
  而且要停在 **listen 之前** —— 端口一旦开了，后门就已经对外可达了。
*/
const startupFatal = adminBackdoorFatal() || authSecretsFatal()
if (startupFatal) {
  console.error('')
  console.error('  ❌ 拒绝启动：' + startupFatal)
  console.error('')
  process.exit(1)
}

const PORT = Number(process.env.PORT || 8788)

// P2P 联机信令：画面不经过服务器，这里只转发 WebRTC 握手（见 src/netplay.js）
const httpServer = createServer(app)
const io = attachNetplay(httpServer, app, origins)
// 直播（一人玩多人看）。和 netplay 共用 socket.io 服务但走独立命名空间；媒体由 SRS 或兼容 P2P 承载。
// SDP 先经本站后端代理，SRS HTTP API 不直接暴露给浏览器（见 src/live.js）
const live = attachLive(io, { isJsnesNetplayHost })
app.post('/api/live/srs/:mode', live.srsExchange)
// SRS 房的观众不开 socket.io：进房这条 POST 的响应就是他的事件流，换票 / 催主播 / 发弹幕各一个小 POST
// （见 live.js「不走 socket.io 的 SRS 观众」）。会话令牌放在请求体里，不进 URL。
app.post('/api/live/rooms/:roomId/watch', live.streamWatch)
app.post('/api/live/rooms/:roomId/grant', live.streamGrant)
app.post('/api/live/rooms/:roomId/nudge', live.streamNudge)
app.post('/api/live/rooms/:roomId/chat', live.streamChat)
app.post('/api/live/srs-hook', live.srsHook)
// jsnes 的 P2P 联机信令：与 EmulatorJS netplay 完全独立的一条路，走 /jsnes-netplay（见 jsnes-netplay.js）。
// 同样只转发 WebRTC 握手，画面与输入都不经过服务器。
attachJsnesNetplay(httpServer, origins)
// 旧 Flash 的裸 TCP 不能从浏览器直连；只接管 /sfs/sas3，其余 upgrade 继续交给 socket.io / IPX。
sfs.attach(httpServer)
cs16Relay.attach(httpServer)
cs16Rooms.attach(httpServer)
ndsWfc.attach(httpServer)
startSweeper()

/**
 * DOS 联机（js-dos 的 IPX 中继，见 src/ipx.js）。
 *
 * 默认跟主站共用端口，路径 /ipx/<房间> —— 前提是 public/jsdos 里的 js-dos.js
 * 打过补丁（scripts/copy-jsdos.mjs 复制时自动打，去掉写死的 1900 端口）。
 * 这样 IPX 走的就是 443，橙云代理、现成证书都能直接用。
 *
 * 如果你用的是没打补丁的原版 js-dos，把 IPX_PORT 设成 1900，会退回独立端口模式
 * —— 那种情况下 Cloudflare 代理不了这个端口，见 README。
 */
if (/^(1|true|yes|on)$/i.test(process.env.IPX_ENABLED || '')) {
  try {
    const { attachIpx, attachIpxToServer } = await import('./ipx.js')
    if (process.env.IPX_PORT) attachIpx({
      port: Number(process.env.IPX_PORT),
      host: process.env.IPX_PUBLIC_HOST || '127.0.0.1',
      allowedOrigins: origins,
    })
    else attachIpxToServer(httpServer, { publicHost: process.env.IPX_PUBLIC_HOST || 'ipx', allowedOrigins: origins })
  } catch (e) {
    console.warn(`[ipx] DOS 联机中继未启用：${e.message}`)
  }
}

listenWithSystemdSocket(httpServer, {
  port: PORT,
  onListening: () => {
  console.log(`8BitGo API 已启动：http://127.0.0.1:${PORT}`)
  if (isRomPackConfigured()) console.log('[rom-pack] 8BG 数据密钥已配置')
  else console.warn('[rom-pack] 未配置 ROM_PACK_SECRET：旧 ROM 仍可玩，但 8BG 打包与播放不可用')
  // 后台队列自己做能力检查；没装 chdman / 没配 Worker 时只禁用 PSP 自动压缩，不拖垮主站。
  void startPspConversionQueue().catch((error) => console.error('[psp-convert] 队列启动失败：', error))
  // 与 PSP 一样，能力缺失只关闭这一条后台流水线，不能让公开站点跟着起不来。
  void startSockdriveConversionQueue().catch((error) => console.error('[sockdrive-convert] 队列启动失败：', error))
  void startAiGameImportQueue().catch((error) => console.error('[ai-game-import] 队列启动失败：', error))
  startGameSubmissionCleanup()
  startGameAssetCleanup()
  const flashSaveError = flashSaveConfigurationError()
  if (flashSaveError) console.warn(`[flash-save] ${flashSaveError}：游戏仍可使用本地存档，在线槽未启用`)
  else console.log('[flash-save] Flash 游戏在线存档已启用')

  /*
    开放平台的启动自检。

    ⚠️ 这几行是被一次真实故障逼出来的：.env 配好、密钥文件也在，但取令牌一直 501 ——
    因为文件是**在进程启动之后**才生成的，而配置只在启动时读一次。
    当时 SSR / IPX / 发信 / TURN 都有启动日志，唯独开放平台一个字都不打，
    于是「密钥没加载」这件事完全静默，只能靠一条条 curl 去猜。
  */
  const openDiag = openConfigDiagnosis()
  if (openDiag.ok) {
    const off = [!openDiag.romEnabled && 'ROM 凭据', !openDiag.embedEnabled && '嵌入地址'].filter(Boolean)
    console.log(
      `[open] 开放平台已启用${off.length ? `（${off.join(' / ')}还差密钥，那几条单独 501）` : ''}`,
    )
  } else if (openDiag.reason === 'not-configured') {
    // 没配不是错误：公开目录（/v1/games、/v1/platforms…）本来就不需要密钥
    console.log('[open] 开放平台：只开了公开目录。要令牌的那半没配密钥（OPEN_JWT_PRIVATE_KEY_PATH）')
  } else {
    console.warn('')
    console.warn(`⚠️  [open] 开放平台配了密钥但用不了 —— 取令牌 / ROM / 嵌入地址会一律 501。`)
    if (openDiag.reason === 'key-unreadable') {
      console.warn(`     读不出这个文件：${openDiag.path}`)
      console.warn('     · 文件存在吗？`ls -l` 一下')
      console.warn('     · 跑 node 的用户读得到吗？（600 + 属主不对就读不到）')
      console.warn('     · ⚠️ **文件是不是在这个进程启动之后才生成的？** 那就重启一次')
    } else if (openDiag.reason === 'key-malformed') {
      console.warn('     OPEN_JWT_PRIVATE_KEY 里不是 PEM 内容 —— 想给路径的话用 OPEN_JWT_PRIVATE_KEY_PATH')
    } else {
      console.warn(`     密钥读到了但解析不了：${openDiag.detail}`)
      console.warn('     生成：openssl genpkey -algorithm RSA -out open-jwt.pem -pkeyopt rsa_keygen_bits:2048')
    }
    console.warn('')
  }
  // 表结构落后于代码时，读接口一切正常、写接口全 500，症状极具误导性。
  // 启动时对一遍，把话说在前面
  void checkSchema()
  console.log('P2P 联机信令已就绪：/netplay（socket.io）')
  if (live.srsEnabled()) console.log('[live] SRS SFU 已启用；新直播间媒体走 SRS，协作输入保留点对点')
  else if (live.srsRequested()) console.warn('[live] SRS 配置不完整，直播保留 P2P；请核对 SRS 内网 API 与两把密钥')
  else console.log('[live] SRS 未启用；直播继续使用 P2P')
  /**
   * TURN 主动探活。
   *
   * 「自建挂了自动换 CF」这件事在浏览器那侧本来就是自动的（所有 ICE 服务器一起下发），
   * 但**没人会知道它发生了** —— turnSources 照报两路齐全，CF 从兜底变成扛 100% 流量，
   * 只有账单上看得出来。这个循环拿即将下发的凭证真的走一遍 Allocate，
   * 探到死的那路就不再下发，并在 /api/netplay/ice 和 /api/diag 里写明原因。
   *
   * 只在这里显式起（不接在请求路径上，也不在 import 时自启）——
   * 测试直接 import 路由时不会顺带对着假地址发出探测包。TURN_PROBE=off 可关。
   */
  // 开站时登记自建 / 已配置托管中继；Cloudflare 是付费末级兜底，不在启动或直播首轮申请凭证。
  void registerTurnProbeTargets({ includeCloudflare: false })
    .then(() => startTurnHealth())
    .catch((e) => console.warn('[turn] 探活没起来（不影响下发）：', e?.message || e))
  logSearchPushStatus()
  /**
   * 发信通路配错时会静默退回「只打印日志」，症状是「用户说收不到验证码」
   * 而服务器一切正常 —— 最难查的那类故障。所以启动时把结论直接说出来。
   */
  const from = process.env.MAIL_FROM || process.env.SMTP_FROM || process.env.SMTP_USER || '(未设置 MAIL_FROM)'
  const MAIL_LABEL = {
    resend: `[mail] 验证码走 Resend，发件 ${from}`,
    cloudflare: `[mail] 验证码走 Cloudflare Email Service，发件 ${from}`,
    smtp: `[mail] 验证码走 SMTP：${process.env.SMTP_HOST}，发件 ${from}`,
  }
  console.log(MAIL_LABEL[mailProvider()] || '[mail] ⚠️  未配置发信通道，验证码只会打印到日志（正式环境请配 RESEND_API_KEY + MAIL_FROM）')
  /**
   * 「提交游戏」那封信可以走另一条通路（SUBMIT_MAIL_PROVIDER）。同样要在启动时说出来 ——
   * 不说的话，「我明明配了 SMTP」和「信还是从 Resend 发出去的」这两件事永远对不上号，
   * 而且只有在附件超过 Resend 上限、整封发不出去的时候才会暴露。
   */
  try {
    const sp = submitMailProvider()
    const to = process.env.SUBMIT_GAME_TO_EMAIL || ''
    const toLabel = to ? to : `${from}（⚠️ 未设 SUBMIT_GAME_TO_EMAIL，退回用发件地址，多半收不到）`
    if (sp === 'none') {
      console.log('[mail] 玩家提交游戏：未配置发信通道，只会打印到日志')
    } else if (sp === 'cloudflare') {
      console.warn(`[mail] ⚠️  玩家提交游戏走 Cloudflare Email Service —— 这条通路不支持附件，带 ROM 文件的提交会被拒。请配 SMTP 并设 SUBMIT_MAIL_PROVIDER=smtp`)
    } else {
      console.log(`[mail] 玩家提交游戏走 ${sp === 'smtp' ? `SMTP：${process.env.SMTP_HOST}` : 'Resend'}，收件 ${toLabel}`)
    }
  } catch (e) {
    console.error(`[mail] ⚠️  SUBMIT_MAIL_PROVIDER 配置有误，提交游戏会失败：${e.message}`)
  }
  if (ADMIN_AUTH_DISABLED) {
    console.warn('')
    console.warn('  ****************************************************************')
    console.warn('  *  ⚠️  警告：后台鉴权已关闭（ADMIN_AUTH_DISABLED=1）              *')
    console.warn('  *  任何人都可以增删改你的游戏 / 文章 / 用户数据。                 *')
    console.warn('  *  这只能用于本机开发，上线前务必在 .env 中删除该项或设为 0。      *')
    console.warn('  ****************************************************************')
    console.warn('')
  }
  },
})
