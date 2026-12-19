/**
 * 开放平台 · 应用级接口 `/api/open/v1/*`
 *
 * 面向第三方：用 **AppID + key**（client_id + client_secret）换一枚应用级令牌，
 * 然后读游戏元数据、封面、ROM 短期凭据、嵌入播放器地址。
 * 用户相关的那半（OIDC 授权码 + PKCE）在 `routes/oauth.js`，两者共用同一套令牌与 scope。
 *
 * ## 三条不能动的规矩
 *
 * 1. **令牌与站内的互不相认**。见 `open/tokens.js` 的文件头 —— 那是这套东西唯一一个
 *    「错一次全盘皆输」的点。这里只做一件相关的事：中间件只认 `verifyOpenToken`，
 *    绝不去调 `requireUser`，也绝不复用任何站内路由对象。
 * 2. **输出走 `open/mapper.js` 的白名单**。`mappers.js` 那份是给自己人用的，
 *    带着对象 key 原文和后台运行参数。
 * 3. **CORS 单独一套**。第三方站点的浏览器会直接调这些接口，所以要放开到任意 Origin；
 *    但**绝不能**把站内的 `ALLOWED_ORIGINS` 改成 `*` —— 那会把 `/api/me`、`/api/admin`
 *    一起放开。两套策略分开写，就是下面那个 `openCors`。
 */
import express, { Router } from 'express'
import { listGames, recordPlay as recordGamePlay } from '../games-repo.js'
import { ping, query, queryOne, withTransaction } from '../db.js'
import { take, isMeaningfulIp } from '../rateLimit.js'
import { assetPublicUrl, downloadPublicUrl, publicSiteUrl } from '../site-urls.js'
import { CACHE } from '../cache.js'
import { clientIpFrom } from '../presence.js'
import { tokenVersionOf } from '../auth.js'
import { openClaimsStillValid } from '../open/revocation.js'
import { trustedProxyClientIp } from '../download-proxy.js'
import { openConfig } from '../open/config.js'
import { authenticateApp, readClientCredentials } from '../open/apps.js'
import { issueAppToken, issueUserToken, verifyOpenToken, OPEN_ACCESS_TTL_SEC } from '../open/tokens.js'
import {
  issueLivePublisherToken,
  LIVE_PUBLISHER_TTL_SEC,
} from '../open/live-publisher.js'
import {
  DEVICE_CODE_TTL_SEC,
  DEVICE_POLL_INTERVAL_SEC,
  createDeviceAuth,
  pollDeviceAuth,
} from '../open/device.js'
import { favIds, recentIds } from '../userdata.js'
import {
  MAX_SAVE_BYTES,
  MAX_SAVES_PER_USER,
  MAX_TOTAL_BYTES,
  isDeletedSave,
  isSaveReplay,
  markSaveDeleted,
  saveCoords,
  saveDeleteRevisionHeader,
  saveQuotaError,
  saveRevisionHeaders,
} from './saves.js'
import { APP_SCOPES, formatScopes, hasScope, missingScopes, parseScopes } from '../open/scopes.js'
import { openGame, openPage } from '../open/mapper.js'
import { OPEN_PLATFORMS } from '../open/platforms.js'
import { OPEN_GENRES, OPEN_LANGUAGES } from '../open/taxonomy.js'
import { liveCapacity, liveRooms, liveRoom } from '../live.js'
import { netplayRooms, netplayRoom } from '../netplay.js'
import { playIdentityForUser } from '../playcount.js'
import { netplayGameId } from '../../../shared/netplay-game-id.js'
import { listPublicCollections, getPublicCollection } from '../routes/collections.js'
import { normalizeLang, pickRom } from '../open/i18n.js'
import { ROM_GRANT_TTL_SEC, EMBED_TTL_SEC, signEmbed, signRomGrant, verifyRomGrant } from '../open/sign.js'
import { flashBundleAssetPaths, flashBundleEntryPath } from '../mappers.js'
import { canRedeemSandboxRom, isSandboxRomSample, listSandboxRomSamples, romAccessForApp } from '../open/sandbox-roms.js'
import { recordRecent } from '../userdata.js'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import {
  ROM_PACK_MAX_ENCODED_CHUNK_BYTES,
  ROM_PACK_MAX_HEADER_BYTES,
  ByteReader,
  decryptRomPackChunk,
  deriveRomPackKey,
  isRomPackHeadPrefix,
  parseRomByteRange,
  parseUpstreamContentRange,
  planRomPackChunks,
  readRomPackHead,
  releaseTranscodeSlot,
  resolveZstd,
  romPackInnerName,
  romTranscodeLimits,
  tryAcquireTranscodeSlot,
  validateUpstreamPartialRange,
} from '../rom-pack-transcode.js'

export const openRouter = Router()

/* ---------------- CORS：只给 /api/open/*，和站内白名单是两套 ---------------- */

openRouter.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*')
  res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, Range, If-Range, X-Save-Revision, X-Save-Parent-Revision, X-Save-Delete-Revision')
  res.set('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, DELETE, OPTIONS')
  res.set('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Disposition, Content-Length, Content-Range, ETag, X-Save-Revision, X-Save-Parent-Revision, X-Save-Updated-At, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, Retry-After')
  // 放开到任意 Origin 的接口**一律不带 cookie**：Bearer 走 header，天然没有 CSRF 面。
  // 这里显式不发 Allow-Credentials —— 带上它 + '*' 浏览器本来也会拒，但写明白省得有人去「修」。
  res.set('Vary', 'Origin')
  if (req.method === 'OPTIONS') return res.sendStatus(204)
  next()
})

/** OAuth 风格的错误体，现成的库能直接解析 */
function fail(res, status, error, description, extra) {
  return res.status(status).json({
    error,
    error_description: description,
    error_uri: `${publicSiteUrl()}/developers/docs/errors#${error}`,
    ...(extra || {}),
  })
}

/**
 * token 端点的请求体解析。
 *
 * ⚠️ **RFC 6749 §4.1.3 规定 token 端点收的是 `application/x-www-form-urlencoded`**，
 * 而这个应用全局只挂了 `express.json`（index.js）—— 于是标准写法发过来
 * `req.body` 是空的、`grant_type` 读不到，回一句 `400 unsupported_grant_type`。
 *
 * 现成的 OAuth 客户端库默认就发 form-encoded，**在这里一律会失败**，
 * 而那句错误里完全看不出真正的原因：它说的是「不支持这个 grant_type」，
 * 可调用方明明传了 `client_credentials`。不抓包根本查不出来。
 *
 * 所以在这一条路由上单独补一个解析器。JSON 那种写法继续照收 ——
 * 上游 express.json 已经解好了，content-type 对不上时这个解析器会跳过、不动 req.body。
 *
 * **不挂全局**，两个理由：
 *   · 那会让站内每一个 POST/PUT 都接受表单体，而跨域表单提交是不触发预检的
 *     「简单请求」—— 为了一个端点的兼容性平白多出一整个 CSRF 面。
 *   · 限额也该单独给：这个请求体最多几百字节，没有理由跟着全局那个 4MB 走。
 */
const tokenBody = express.urlencoded({ extended: false, limit: '16kb' })

/* ---------------- 系统：健康检查（公开，无需令牌） ---------------- */

/**
 * `GET /v1/health` —— 服务存活 + 数据库连通性探测。
 *
 * 公开、匿名并开放 CORS，方便监控和第三方程序直接探测本站。
 * 故意**不挂 requireApp**：健康检查如果被令牌限流挡住，就探不出真实的「服务挂了」。
 * 回的形状对齐 `/api/health`（`{ service, db }`）再多带一个 `timestamp`，
 * 便于调用方判断探测时差。
 */
openRouter.get('/v1/health', async (req, res) => {
  const dbOk = await healthProbe()
  const status = dbOk ? 200 : 503
  res.status(status).json({
    service: '8bitgo-open',
    db: dbOk,
    timestamp: new Date().toISOString(),
  })
})

/**
 * ping 的结果缓存 + 单飞。**这不是性能优化，是可用性**。
 *
 * 这条接口公开、匿名、不限流（上面那段注释解释了为什么不能限流），
 * 而 `ping()` 每一次都真的从**连接池**借一条连接出去。那个池子是 SSR、直播、
 * 联机房间共用的 —— 也就是说一个 `while true; do curl …; done` 就能把它占满，
 * 一条健康检查接口足以把整站拖下水。而且症状会反过来骗人：站真的开始 503 了，
 * 监控看到的也是 503，于是「健康检查是对的」，没人会怀疑到健康检查本身。
 *
 * 两道一起才够：
 *   · **TTL**：5 秒。监控探针（10~60 秒一次）完全无感，数据库那边封顶在每 5 秒一次。
 *   · **单飞**：只有 TTL 挡不住「缓存冷的那一刻并发打进来 N 条」——
 *     而并发打进来正是要防的事。同一时刻最多一次真的探测在飞，其余请求等它的结果。
 *
 * 代价：数据库刚恢复时，最多 5 秒之后这条接口才会由 503 变回 200。
 */
const HEALTH_TTL_MS = 5000
let healthCache = { at: 0, ok: false }
let healthInFlight = null

function healthProbe() {
  if (Date.now() - healthCache.at < HEALTH_TTL_MS) return Promise.resolve(healthCache.ok)
  if (!healthInFlight) {
    healthInFlight = (async () => {
      let ok = false
      try {
        ok = await ping()
      } catch {
        ok = false
      }
      healthCache = { at: Date.now(), ok }
      /*
        ⚠️ **这一行不能少。** 漏了它 `healthInFlight` 永远非空，
        于是这个函数从第二次调用起一直返回**第一次那个已经落定的 promise** ——
        数据库真的挂了，这条接口也会永远回 200。
        比「没有缓存」糟得多：没有缓存只是慢，这个是**健康检查本身在撒谎**。
        （变异测试实测过：只删这一行，TTL 那条用例照样绿 ——
         所以下面 expireHealthCache 刻意**不碰** healthInFlight，见那段注释。）
      */
      healthInFlight = null
      return ok
    })()
  }
  return healthInFlight
}

/**
 * 只给测试用：把缓存**过期掉**（不是「重置整个状态」）。
 *
 * ⚠️ 刻意不动 `healthInFlight`。测试要问的是「TTL 到了之后会不会真的再探一次」，
 * 而那件事成立的前提正是上面那行 `healthInFlight = null` 还在。
 * 这里要是顺手把 in-flight 也清了，就等于替被测代码把它复位 ——
 * 那行删掉测试也不会红。
 */
export function expireHealthCache() {
  healthCache = { at: 0, ok: false }
}

/* ---------------- 设备码流程（RFC 8628） ---------------- */

/** 协议规定的 grant_type 值，一个字都不能改 */
export const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'

/**
 * 轮询时那几种「还不行」的说明。
 * ⚠️ `authorization_pending` 和 `slow_down` **不是失败** —— 它们的意思是「接着等」。
 * 说清楚是因为接入方最容易在这里写错：把 400 一律当错误退出，
 * 结果就是用户明明在手机上点了同意，设备却已经放弃了。
 */
const DEVICE_ERROR_HINT = {
  authorization_pending: '用户还没在网页上确认，按 interval 接着轮询',
  slow_down: '轮询太快了，把间隔加大一点再继续',
  access_denied: '用户拒绝了这次授权',
  expired_token: '这串码已经过期，重新要一串',
  invalid_grant: 'device_code 无效',
}

/**
 * `POST /api/open/v1/device/code` —— 设备要一串码。
 *
 * 要 AppID + key（和取令牌同一套认证）：设备上本来就存着 key，
 * 而公开客户端那条路我们整个不开（见 §1.1，前端藏不住密钥）。
 */
openRouter.post('/v1/device/code', tokenBody, async (req, res, next) => {
  try {
    const cfg = openConfig()
    if (!cfg) return fail(res, 501, 'temporarily_unavailable', '开放平台未启用')

    const { clientId, clientSecret } = readClientCredentials(req)
    // 顺序和取令牌那条一样：先 IP 后 client_id，理由见那边的注释
    const ip = clientIpFrom(req.ip, req.headers)
    if (ip) {
      const byIp = take(`open:device:ip:${ip}`, 60, 3600_000)
      if (!byIp.ok) return rateLimited(res, byIp)
    }
    if (clientId) {
      const byApp = take(`open:device:${clientId}`, 60, 3600_000)
      if (!byApp.ok) return rateLimited(res, byApp)
    }

    const app = await authenticateApp(clientId, clientSecret)
    if (!app) return fail(res, 401, 'invalid_client', 'AppID 或 key 不正确')
    if (app.clientType !== 'confidential') {
      return fail(res, 400, 'unauthorized_client', '公开客户端（无 key）不能用设备码流程')
    }

    /*
      要哪些 scope。规矩和 client_credentials 那边**一模一样**：
      不传就给已获批的全部，传了就必须是子集，**不静默降级**。
      唯一的区别是这里不过滤 APP_SCOPES —— 设备码换来的是用户级令牌，
      user 级 scope 正是它存在的理由。
    */
    let scopes = [...app.approvedScopes]
    if (req.body?.scope) {
      const parsed = parseScopes(req.body.scope)
      if (parsed.unknown.length) return fail(res, 400, 'invalid_scope', `不认识的 scope：${parsed.unknown.join(' ')}`)
      const missing = missingScopes(parsed.scopes, app.approvedScopes)
      if (missing.length) return fail(res, 400, 'invalid_scope', `应用未获批：${missing.join(' ')}`)
      scopes = parsed.scopes
    }
    if (!scopes.length) return fail(res, 400, 'invalid_scope', '这个应用没有任何已获批的权限')

    const made = createDeviceAuth({ appId: app.id, scopes })
    // 待授权表满了。这是我们这边的容量问题，不是调用方做错了什么 —— 按 503 说
    if (!made) return fail(res, 503, 'temporarily_unavailable', '待授权的请求太多，稍后再试')

    const verify = new URL('/open/device', publicSiteUrl())
    const complete = new URL('/open/device', publicSiteUrl())
    complete.searchParams.set('code', made.userCode)
    res.json({
      device_code: made.deviceCode,
      user_code: made.userCode,
      verification_uri: verify.href,
      /* 带着码的完整地址：能显示二维码的设备直接把它编成码，用户不用手打 */
      verification_uri_complete: complete.href,
      expires_in: DEVICE_CODE_TTL_SEC,
      interval: DEVICE_POLL_INTERVAL_SEC,
    })
  } catch (e) {
    next(e)
  }
})

/* ---------------- 取令牌：AppID + key ---------------- */

/*
  解析失败（畸形、超限）**不用在这里接**：错误顺着 next(err) 走到 index.js 里那道
  openErrorMiddleware，会被翻成 OAuth 形状的错误体。JSON 那一路在全局的
  express.json 里就失败了、根本到不了这个路由，走的也是同一道 —— 两条路同一个出口。

  ⚠️ 这里原本包了一层自己转错误的中间件，和那道守卫**做的是同一件事**：
  删掉它测试一条都不红（变异测试实测）。两份等价的实现摆在两处，
  迟早有人只改其中一处。
*/

/**
 * `POST /api/open/v1/token`
 *
 * 只支持 `grant_type=client_credentials`（应用级）。用户级令牌走 `/api/oauth/token`
 * 的授权码流程 —— **两个入口刻意分开**：混在一起的话，一个写错 grant_type 的请求
 * 会在两套完全不同的安全模型之间滑动，而错误信息又不能说得太细。
 *
 * ⚠️ 这里签出来的令牌**背后没有用户**，所以它永远拿不到 user 级 scope（见 APP_SCOPES）。
 */
openRouter.post('/v1/token', tokenBody, async (req, res, next) => {
  try {
    const cfg = openConfig()
    if (!cfg) return fail(res, 501, 'temporarily_unavailable', '开放平台未启用')

    const { clientId, clientSecret } = readClientCredentials(req)
    /*
      限流按 IP + client_id 两层：只按 app 限，一个坏用户能拖垮整个应用；
      只按 IP 限，应用服务端的出口 IP 会互相挤占。

      ⚠️ **顺序要紧：先 IP，后 client_id。** client_id 是请求体/Basic 里的任意字符串，
      在 authenticateApp 之前它没经过任何验证 —— 先按它建桶的话，每一条伪造 client_id
      的请求都会往限流表里净增一条记录，而且这里的窗口是**一小时**，
      比 ratings 那条（60 秒）恶劣得多：一小时内一条都清不掉。
      先判 IP、超了就出去，未认证的请求就只能撑开有界的 IP key 空间。
    */
    const ip = clientIpFrom(req.ip, req.headers)
    if (ip) {
      const byIp = take(`open:token:ip:${ip}`, 120, 3600_000)
      if (!byIp.ok) return rateLimited(res, byIp)
    }
    if (clientId) {
      const byApp = take(`open:token:${clientId}`, 60, 3600_000)
      if (!byApp.ok) return rateLimited(res, byApp)
    }

    const grant = String(req.body?.grant_type || '')
    if (grant !== 'client_credentials' && grant !== DEVICE_GRANT) {
      return fail(
        res,
        400,
        'unsupported_grant_type',
        `这个端点支持 client_credentials（应用级）和 ${DEVICE_GRANT}（设备码，用户级）`,
      )
    }

    const app = await authenticateApp(clientId, clientSecret)
    // ⚠️ 认不出来一律同一句话：区分「没这个应用」和「密钥不对」就成了 AppID 探针
    if (!app) return fail(res, 401, 'invalid_client', 'AppID 或 key 不正确')
    if (app.clientType !== 'confidential') {
      return fail(res, 400, 'unauthorized_client', '公开客户端（无 key）不能用这个端点取令牌')
    }

    /*
      设备码兑现。RFC 8628 §3.4/§3.5。
      这一支**签的是用户级令牌**（kind='user'，sub=用户 id），所以它能拿到
      library.* / saves.* 这些应用级流程永远拿不到的 scope。
    */
    if (grant === DEVICE_GRANT) {
      const r = pollDeviceAuth(String(req.body?.device_code || ''), { appId: app.id })
      if (!r.ok) {
        // authorization_pending / slow_down 都是 400 —— 协议规定的，不是我们随便定的。
        // 设备拿它们当「接着等」，不是当失败。
        const status = r.error === 'expired_token' || r.error === 'access_denied' ? 400 : 400
        return fail(res, status, r.error, DEVICE_ERROR_HINT[r.error] ?? '', {
          ...(r.error === 'slow_down' ? { interval: DEVICE_POLL_INTERVAL_SEC } : {}),
        })
      }
      // 用户批准设备后仍可能被封、注销或退出所有设备；兑现时重新读取当前账号版本。
      const user = await queryOne('SELECT status, token_version FROM users WHERE id = ?', [r.userId])
      if (!user || user.status === 'banned') return fail(res, 400, 'access_denied', '用户授权已失效')
      const access_token = issueUserToken({
        privateKey: cfg.privateKey,
        kid: cfg.kid,
        issuer: cfg.issuer,
        appId: app.id,
        sub: r.userId,
        tv: tokenVersionOf(user),
        scopes: r.scopes,
        ttl: OPEN_ACCESS_TTL_SEC,
      })
      return res.json({
        access_token,
        token_type: 'Bearer',
        expires_in: OPEN_ACCESS_TTL_SEC,
        scope: formatScopes(r.scopes),
      })
    }

    // 不传 scope 就给当前可用的应用级权限；沙箱样本与上产全库仍由后面的状态检查区分。
    const approvedApp = app.approvedScopes.filter((s) => APP_SCOPES.includes(s))
    // 沙箱只把 games.rom 用于站长挑的样本；生产的 approved_scopes 仍须人工审核。
    if (app.status === 'sandbox' && app.requestedScopes.includes('games.rom')) approvedApp.push('games.rom')
    const availableApp = parseScopes(approvedApp.join(' ')).scopes
    let scopes = availableApp
    if (req.body?.scope) {
      const parsed = parseScopes(req.body.scope)
      if (parsed.unknown.length) return fail(res, 400, 'invalid_scope', `不认识的 scope：${parsed.unknown.join(' ')}`)
      const userLevel = parsed.scopes.filter((s) => !APP_SCOPES.includes(s))
      if (userLevel.length) {
        return fail(res, 400, 'invalid_scope', `${userLevel.join(' ')} 需要用户授权，不能用 client_credentials 取`)
      }
      // **不静默降级**：少给一个 scope 却照常发令牌，接入方要到线上功能失效才发现
      const missing = missingScopes(parsed.scopes, availableApp)
      if (missing.length) return fail(res, 400, 'invalid_scope', `应用未获批：${missing.join(' ')}`)
      scopes = parsed.scopes
    }
    if (!scopes.length) return fail(res, 400, 'invalid_scope', '这个应用没有任何应用级权限')

    const access_token = issueAppToken({
      privateKey: cfg.privateKey,
      kid: cfg.kid,
      issuer: cfg.issuer,
      appId: app.id,
      scopes,
      ttl: OPEN_ACCESS_TTL_SEC,
    })
    res.json({
      access_token,
      token_type: 'Bearer',
      expires_in: OPEN_ACCESS_TTL_SEC,
      scope: formatScopes(scopes),
      rom_access: scopes.includes('games.rom') ? (app.status === 'sandbox' ? 'samples' : 'full') : 'none',
    })
  } catch (e) {
    next(e)
  }
})

function rateLimited(res, gate) {
  return res
    .status(429)
    .set('Retry-After', String(gate.retryAfter))
    .json({ error: 'rate_limited', error_description: '请求过于频繁', retry_after: gate.retryAfter })
}

/* ---------------- 鉴权中间件 ---------------- */

/**
 * 匿名（公开接口）的配额。
 *
 * **按分钟，不是按小时**，和取令牌那几条刻意不同，两个理由：
 *   · 语义：这里没有「猜密码」那种需要长时间锁定的事，误伤一个真实用户就要他等一小时，太重；
 *   · 开销：`take` 用的是时间戳数组，上限多大数组就多长。
 *     「一小时 N 万次」意味着满载时**每一条请求**都要 slice 一个几万元素的数组。
 */
const PUBLIC_PER_IP_PER_MIN = 300
const PUBLIC_GLOBAL_PER_MIN = 3000

/**
 * 匿名调用方的限流。放行回 null，否则回那个已经用到顶的闸门。
 *
 * ⚠️ 反代没把真实访客 IP 透传下来时（`isMeaningfulIp` 为假）**跳过按 IP 那一道**。
 * 那种情况下所有人塌缩成同一个值（Cloudflare 边缘节点地址 / 127.0.0.1），
 * 按 IP 限流就从「按人」退化成「全站每分钟 N 次」—— 几个真实用户就能把其他人全锁在门外。
 * 宁可放宽，不能误伤；兜底交给下面那条全站总量。
 *
 * ⚠️ 所以全站那一道**不是冗余**：按 IP 那道可能整个不执行，它是唯一的下限。
 */
function anonGate(req) {
  const ip = clientIpFrom(req.ip, req.headers)
  if (isMeaningfulIp(ip)) {
    const byIp = take(`open:pub:ip:${ip}`, PUBLIC_PER_IP_PER_MIN, 60_000)
    if (!byIp.ok) return byIp
  }
  const global = take('open:pub:global', PUBLIC_GLOBAL_PER_MIN, 60_000)
  return global.ok ? null : global
}

/**
 * 要一枚带指定 scope 的开放平台令牌。
 *
 * ⚠️ 只认 `verifyOpenToken`。**不要**在这里「顺手也试试站内 JWT」——
 * 那一行会把两套令牌重新打通，等于把文件头第 1 条作废。
 */
function requireApp(scope) {
  return async (req, res, next) => {
    try {
    const cfg = openConfig()
    if (!cfg) return fail(res, 501, 'temporarily_unavailable', '开放平台未启用')
    const h = String(req.headers.authorization || '')
    const token = h.startsWith('Bearer ') ? h.slice(7).trim() : ''
    const claims = verifyOpenToken(token, { publicKey: cfg.publicKey, issuer: cfg.issuer })
    if (!claims) return fail(res, 401, 'invalid_token', '令牌无效或已过期')
    // JWT 验签不够：退出所有设备、封号、删号或停用应用后，旧票最多 30 秒内失效。
    if (!(await openClaimsStillValid(claims))) return fail(res, 401, 'invalid_token', '令牌已撤销或账号 / 应用已停用')
    if (scope && !hasScope(claims.scopes, scope)) {
      return fail(res, 403, 'insufficient_scope', `需要 ${scope}`, { scope })
    }
    req.openClaims = claims
    /*
      按应用一层。

      ⚠️ 这里原本写的是「每应用每 IP 两层限流，和取令牌那条同一个理由」——
      两句都不对，2026-09-13 改掉：
        1. 代码里从来只有 appId 这一层，没有 IP 那一层；
        2. 而且在这条路上再加一层 IP **也没用**。取令牌那边需要它，是因为
           `client_id` 在认证之前是调用方任意写的字符串；而这里令牌已经验过签名，
           appId 是真的。再挂一个**同等上限**的 IP 桶，只会让一枚泄露的 key
           从 N 台机器打过来时拿到 N 倍总配额（更差）；设成**更低**的上限又会把
           「所有流量走一台服务器」这种正常接入方式直接卡死。
      所以正确的做法是删掉那句假话，而不是补一个什么都不干的桶去对应它。
      真正需要按 IP 的是**匿名**那条路（`anonGate`）：那里根本没有 appId 可以计数。
    */
    const gate = take(`open:api:${claims.appId}`, 3600, 3600_000)
    if (!gate.ok) return rateLimited(res, gate)
    next()
    } catch (error) {
      next(error)
    }
  }
}

/**
 * **公开**接口：不要求令牌，但带了就必须是有效的。
 *
 * ⚠️⚠️ **「带了一枚坏令牌」不能当匿名放行。**
 *
 * 这是这一改里最容易写错的一处：随手写成
 * `const claims = verifyOpenToken(token) ; if (claims) req.openClaims = claims; next()`，
 * 看上去「更宽容」，实际后果是接入方的令牌过期之后列表接口**照常回 200**，
 * 只是悄悄降了权限 —— 他们要到调 ROM 那条时才发现，
 * 而那句错误指向的是「ROM 权限不够」，不是「你的令牌两小时前就过期了」。
 * 同一个形状的 bug 刚在后台口令那边踩过一次（错的 admin token 遮住了正确的登录态）。
 *
 * 所以：**没有 Authorization 头 = 匿名；有头但验不过 = 401。**
 *
 * ⚠️ 带了有效令牌时**不校验任何 scope**。资源本身已经是公开的，
 * 再要求 `games.read` 就成了「匿名 curl 能读，带了只有 games.rom 的令牌反而 403」。
 */
function optionalApp() {
  const strict = requireApp()
  return (req, res, next) => {
    /*
      ⚠️⚠️ **这里刻意不查 `openConfig()`。**

      公开目录一把密钥都用不上：它只查数据库，不签、不验任何东西。
      而 `openConfig()` 为空的意思是「`OPEN_JWT_PRIVATE_KEY` 没配」——
      那是**取令牌**这件事的前提，不是**读游戏列表**的前提。

      这一条不是假设，是线上实测出来的：2026-09-13 生产环境 `/v1/platforms`
      回的就是 501 `开放平台未启用`（`server/.env` 里一个 OPEN_ 变量都没有）。
      如果这里跟着查一遍 cfg，那「游戏列表公开」就**依赖一个和它完全无关的环境变量** ——
      部署上去之后匿名调用方拿到的还是 501，整个改动等于没做。

      要密钥的那些（/v1/token、/v1/me、ROM、embed、设备码）照旧 501，那是对的：
      它们是真的需要密钥。
    */
    // 整个头缺席才算匿名。`Bearer `、`Basic …`、一串空白都算「带了凭证」，交给严格那条去拒
    // （带了令牌就必须验签，而验签要公钥 —— 所以那条路上 requireApp 仍然会 501）
    if (String(req.headers.authorization || '').trim()) return strict(req, res, next)
    const gate = anonGate(req)
    if (gate) return rateLimited(res, gate)
    next()
  }
}

/**
 * 要一枚**用户级**令牌（设备码换来的那种），而且带指定 scope。
 *
 * ⚠️ 和 requireApp 的区别不只是多判一个字段：`kind` 不对的话 `userId` 是空串，
 * 而下面那些查询全都是 `WHERE user_id = ?` —— 空串查出来是空集，
 * 看起来像「这个用户没有收藏」，而真相是「这枚令牌背后压根没有用户」。
 * 静默给出一个错误的空结果，比报错糟得多。
 *
 * 实际上应用级令牌永远拿不到 user 级 scope（client_credentials 那边挡着），
 * 所以这一道是纵深防御。纵深防御的意思就是：即使上游那道哪天破了，这里也不放行。
 */
function requireUserScope(scope) {
  const base = requireApp(scope)
  return (req, res, next) =>
    base(req, res, () => {
      const c = req.openClaims
      if (c?.kind !== 'user' || !c.userId) {
        return fail(res, 403, 'insufficient_scope', '这个接口要用户授权过的令牌（设备码流程）', { scope })
      }
      next()
    })
}

/* ---------------- 游戏元数据 ---------------- */

const MAX_PAGE_SIZE = 50

function coverUrl(key) {
  return assetPublicUrl(key)
}

/**
 * `GET /v1/games` —— 分页列表。**公开，不需要令牌**（2026-09-13）。
 *
 * 成人内容（`adult=1`）**整体排除**，没有任何开关能打开。
 * （这里原本写着「除非应用单独申请并通过审核（include_adult=1 + 已获批）」——
 *  那套东西一行代码都不存在。留着一句不存在的后门说明，比没有说明更糟：
 *  会有人照着它去实现，也会有人以为已经实现了。）
 *
 * ⚠️ `excludeAdult` 必须传给 `listGames`，**不能**只靠下面 openGamesBySlugs 那道过滤：
 * `total` 是 listGames 算的。两边不一致的症状是「total 说 100，一页页翻到底只有 87 款」，
 * 而且某些页会短几条 —— 接入方查不出来，只会觉得我们的接口时好时坏。
 */
openRouter.get('/v1/games', optionalApp(), async (req, res, next) => {
  try {
    const requiresWindows = req.query.requires_windows
    // 设备用这个参数排除跑不动的 Windows 客体；拼错值不能静默退回全库。
    if (requiresWindows !== undefined && requiresWindows !== 'true' && requiresWindows !== 'false') {
      return fail(res, 400, 'invalid_request', 'requires_windows 只接受 true 或 false')
    }
    const lang = normalizeLang(req.query.lang)
    const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Number(req.query.page_size) || 24))
    const result = await listGames({
      excludeAdult: true,
      requiresWindows: requiresWindows === undefined ? undefined : requiresWindows === 'true',
      platform: req.query.platform ? String(req.query.platform) : undefined,
      genre: req.query.genre ? String(req.query.genre) : undefined,
      q: req.query.q ? String(req.query.q) : undefined,
      sort: req.query.sort ? String(req.query.sort) : undefined,
      page: Number(req.query.page) || 1,
      pageSize,
      // includeHidden 一个字都不传：下架的游戏对外根本不存在
    })
    /*
      ⚠️ listGames 回的是**站内形状**（gameRowToApi，带着 rom / roms / cover 的对象 key）。
      这里必须重新按白名单组装，不能直接 res.json(result.items)。
      为此再取一次原始行 —— 多一次查询换「新增一列不会自动漏出去」，这笔买卖值。
    */
    const slugs = result.items.map((g) => g.slug)
    const items = await openGamesBySlugs(slugs, lang)
    res.set('Cache-Control', CACHE.api)
    res.json(openPage({ ...result, items }))
  } catch (e) {
    next(e)
  }
})

/** 按 slug 取原始行 + 关联，再过对外 mapper。顺序与传入一致 */
async function openGamesBySlugs(slugs, lang) {
  if (!slugs.length) return []
  const holes = slugs.map(() => '?').join(',')
  const rows = await query(`SELECT * FROM games WHERE slug IN (${holes}) AND hidden = 0 AND adult = 0`, slugs)
  const rel = await relationsFor(rows)
  const bySlug = new Map(rows.map((r) => [r.slug, r]))
  return slugs
    .map((s) => bySlug.get(s))
    .filter(Boolean)
    .map((row) => openGame(row, rel.get(String(row.id)) ?? {}, { lang, coverUrl }))
}

/**
 * 关联数据（类型 / 标签 / ROM）。
 * 复用 `attachRelations` 的查询形状，但它会顺手过站内 mapper，所以这里自己查一遍 ——
 * **对外这条路上，原始行绝不能经过站内 mapper**。
 */
async function relationsFor(rows) {
  const out = new Map()
  if (!rows.length) return out
  const ids = rows.map((r) => r.id)
  const holes = ids.map(() => '?').join(',')
  const [genreRows, tagRows, romRows] = await Promise.all([
    query(`SELECT game_id, genre_id FROM game_genres WHERE game_id IN (${holes})`, ids),
    query(`SELECT game_id, tag FROM game_tags WHERE game_id IN (${holes})`, ids),
    query(`SELECT game_id, lang, object_key, bundle_assets, bundle_entry FROM game_roms WHERE game_id IN (${holes})`, ids),
  ])
  const bucket = (id) => {
    const k = String(id)
    if (!out.has(k)) out.set(k, { genres: [], tags: [], roms: {}, romAssets: {}, romBundleEntries: {} })
    return out.get(k)
  }
  for (const r of genreRows) bucket(r.game_id).genres.push(r.genre_id)
  for (const r of tagRows) bucket(r.game_id).tags.push(r.tag)
  for (const r of romRows) {
    const value = bucket(r.game_id)
    value.roms[r.lang] = r.object_key
    const assets = flashBundleAssetPaths(r.bundle_assets)
    if (assets.length) value.romAssets[r.lang] = assets
    const entry = flashBundleEntryPath(r.bundle_entry)
    if (entry) value.romBundleEntries[r.lang] = entry
  }
  return out
}

/**
 * `GET /v1/games/:slug` —— 详情。**公开，不需要令牌**。
 *
 * ⚠️ 这条和列表都盖掉了 /api 那道全局 no-store，换成 `CACHE.api`（边缘 5 分钟）。
 * 前提是**响应对所有调用方完全一样** —— 现在确实如此（带不带令牌、是哪个应用，回的都一样）。
 * 将来只要给这两条加上任何**按应用不同**的字段（比如「这个应用能不能看成人内容」），
 * 必须当场改回 private/no-store，否则边缘会把 A 应用那份发给 B。
 * 代价是后台下架一款游戏之后，开放接口那边最多还能看到它 5 分钟。
 */
openRouter.get('/v1/games/:slug', optionalApp(), async (req, res, next) => {
  try {
    const lang = normalizeLang(req.query.lang)
    const [item] = await openGamesBySlugs([String(req.params.slug)], lang)
    // 下架 / 成人 / 不存在，对外都是同一个 404：区分开就成了「这游戏是不是被下架了」的查询器
    if (!item) return fail(res, 404, 'not_found', '没有这款游戏')
    res.set('Cache-Control', CACHE.api)
    res.json(item)
  } catch (e) {
    next(e)
  }
})

/**
 * `POST /v1/games/:slug/play` —— 其它设备在游戏**真的进入可玩状态后**上报一次。
 *
 * 必须是设备码 / 授权码换来的用户级令牌，并带 `library.write`：只有账号身份才能与站内
 * `game_plays` 的去重口径对齐。应用级令牌背后没有人；让它自报 device_id 等于允许调用方
 * 随便换一个字符串刷数，所以这里不提供那条退路。
 *
 * 同一账号在网页、掌机、电视上玩同一款只计一次；重试也只会得到 counted:false。
 * 上报同时刷新「最近在玩」，不然设备明明已经开玩，账号的 library 却长期看不到它。
 */
openRouter.post('/v1/games/:slug/play', requireUserScope('library.write'), async (req, res, next) => {
  try {
    const slug = String(req.params.slug)
    // 下架 / 成人 / 不存在与公开详情同一个 404，不能借写接口探测隐藏内容。
    if (!(await getRawGame(slug))) return fail(res, 404, 'not_found', '没有这款游戏')
    const who = playIdentityForUser(req.openClaims.userId)
    if (!who) return fail(res, 401, 'invalid_token', '用户令牌里没有有效账号')
    const counted = await recordGamePlay(slug, who.kind, who.identity)
    await recordRecent(req.openClaims.userId, slug)
    res.set('Cache-Control', 'private, no-store').json({ ok: true, counted })
  } catch (e) {
    next(e)
  }
})

/* ---------------- 平台目录（只读参考） ---------------- */

/**
 * `GET /v1/platforms` —— 第三方客户端挑模拟器用的目录。
 *
 * 游戏对象只给 `platform` 这个 slug，不暴露 core / 扩展名 / 能不能本地跑
 * （那些属于内部信息，且 `core` 在 FORBIDDEN_OUT_KEYS 里）。
 * 但一个要自己起本地模拟器的客户端，恰恰需要这三样：拿到 slug 后查这张表，
 * 就知道该调哪个模拟器、ROM 是什么扩展名、这个平台到底能不能本地跑
 * （html5 是网页、ps2 不提供整份镜像，都 runnable:false）。
 *
 * **公开，不需要令牌**：它只是一张静态参考表，而它描述的那些游戏本身已经是公开的。
 * 数据来自 `open/platforms.js`。
 *
 * ⚠️ 每行带一个 `enabled` —— 站上并不是 16 个平台都开着（白名单在
 * shared/site-taxonomy.js）。不看这个字段的客户端会列出永远没有内容的分类。
 */
openRouter.get('/v1/platforms', optionalApp(), (req, res) => {
  /*
    ⚠️ 这条要覆盖掉 /api 那道全局 noStore。

    它是**静态的、不含任何用户数据**的目录，而文档明确建议客户端「缓存整张表（很少变）」——
    服务端却发 no-store，等于让每台设备每次开机都重新拉一遍，两边自相矛盾。
    一小时足够短（改了平台表最多一小时全网生效），也足够长（省掉绝大多数重复请求）。

    `public` 是可以的：这里没有按令牌变化的内容，所有应用拿到的是同一份。
    ⚠️ 将来如果给这张表加了**按应用不同**的字段（比如「这个应用能不能访问该平台」），
    必须立刻改回 private —— 否则中间层缓存会把 A 应用的那份发给 B。
  */
  res.set('Cache-Control', 'public, max-age=3600')
  res.json({ items: OPEN_PLATFORMS })
})

/** 沙箱可测试的游戏目录。由站长指定，公开只露 slug，不露 ROM 对象 key。 */
openRouter.get('/v1/rom-samples', optionalApp(), async (req, res, next) => {
  try {
    res.set('Cache-Control', 'public, max-age=30')
    res.json({ items: await listSandboxRomSamples() })
  } catch (e) {
    next(e)
  }
})

/* ---------------- 类型 / 语言目录（只读参考） ---------------- */

/**
 * `GET /v1/genres` —— 给客户端画「按类型筛选」用的枚举。
 *
 * 和 /v1/platforms 一样：静态参考、**公开**、可缓存一小时。
 * 数据来自 `open/taxonomy.js`（镜像 `GENRE_IDS` + `genres.ts`）。
 */
openRouter.get('/v1/genres', optionalApp(), (req, res) => {
  res.set('Cache-Control', 'public, max-age=3600')
  res.json({ items: OPEN_GENRES })
})

/**
 * `GET /v1/languages` —— 给客户端画「按语言筛选」用的枚举。
 *
 * 同样静态参考、可缓存。数据直接来自 `shared/site-languages.js` 的 `SITE_LANGUAGES`。
 */
openRouter.get('/v1/languages', optionalApp(), (req, res) => {
  res.set('Cache-Control', 'public, max-age=3600')
  res.json({ items: OPEN_LANGUAGES })
})

/* ---------------- 外部设备开播 + 直播 / 联机房间发现 ---------------- */

/**
 * `POST /v1/live/publish-token` —— 用短期用户 access token 换用途单一的设备开播凭证。
 *
 * access token 能读用户授权过的数据，不应在一场数小时的直播里长期挂在 Socket.IO 上；
 * 发布凭证只能连接 `/live` 当主播，拿去调 REST 会因为 typ / aud 不同而验不过。
 */
openRouter.post('/v1/live/publish-token', requireUserScope('live.write'), (req, res) => {
  const cfg = openConfig()
  const publisherToken = issueLivePublisherToken({
    privateKey: cfg.privateKey,
    kid: cfg.kid,
    issuer: cfg.issuer,
    appId: req.openClaims.appId,
    userId: req.openClaims.userId,
    tokenVersion: req.openClaims.tv,
  })
  const base = publicSiteUrl()
  res.set('Cache-Control', 'private, no-store').json({
    publisher_token: publisherToken,
    token_type: 'LivePublisher',
    expires_in: LIVE_PUBLISHER_TTL_SEC,
    protocol: '8bitgo-live-v1',
    signaling_url: new URL('/live', base).href,
    socket_path: '/socket.io',
    namespace: '/live',
    auth_field: 'publisherToken',
    capacity_url: new URL('/api/open/v1/live/capacity', base).href,
    ice_url: new URL('/api/netplay/ice', base).href,
  })
})

/** 直播快照补一条能直接打开的观看地址；信令 token 等内部字段仍由 live.js 的白名单挡住。 */
function openLiveRoom(room) {
  if (!room) return null
  const url = new URL(`/games/${encodeURIComponent(room.gameSlug)}`, publicSiteUrl())
  url.searchParams.set('live', room.roomId)
  return { ...room, watchUrl: url.href }
}

/**
 * P2P 房间去掉房主迁移时的内部候选 id。传了 game slug 时顺手给可直接加入的地址；
 * 没传时只有数值 gameId，调用方可用 shared/netplay-game-id.js 的 FNV-1a 规则匹配目录。
 */
function openNetplayRoom(room, gameSlug) {
  if (!room) return null
  const out = { ...room }
  delete out.nextHostUserId
  if (!gameSlug) return out
  const url = new URL(`/games/${encodeURIComponent(gameSlug)}`, publicSiteUrl())
  url.searchParams.set('p2p', room.roomId)
  return { ...out, gameSlug, joinUrl: url.href }
}

/**
 * `GET /v1/live/capacity` —— 开始采集和建 WebRTC 连接前的轻量预检。
 *
 * 设备端走版本化开放接口，站内网页走 `/api/live/capacity`；两条读的是同一份原始房间表。
 * 这里不能按大厅列表长度推算，因为切后台后从大厅隐藏的房间仍然占用全站席位。
 * 响应不缓存，而且只是一张瞬时快照；真正开房时 `go-live` 仍会原子复核。
 */
openRouter.get('/v1/live/capacity', optionalApp(), (_req, res) => {
  res.json(liveCapacity())
})

/**
 * `GET /v1/live/rooms` —— 当前在播的公开房间列表。
 *
 * 复用 `live.js` 的 `liveRooms()`，它已经走 `publicRoom()` 脱敏：不含主播 IP、续播 token、
 * 观众 socket.id，只给大厅要展示的字段（标题 / 游戏 / 主播名 / 人数 / 联机房号 / 2P 位）。
 * 和站内 `/api/live/rooms` 同一份内存房间表；`?game=<slug>` 只筛某一款游戏。
 * **公开，不需要令牌** —— 站内的 `GET /api/live/rooms`（index.js）本来就是匿名可读的同一份数据，
 * 在开放平台这边多加一道门只是形式。
 *
 * ⚠️ 这条**不加缓存**：房间是秒级变化的，缓存 30 秒等于把「谁在播」这件事变成假的。
 */
openRouter.get('/v1/live/rooms', optionalApp(), (req, res) => {
  const gameSlug = typeof req.query.game === 'string' && req.query.game ? req.query.game : undefined
  res.json({ items: liveRooms({ gameSlug }).map(openLiveRoom) })
})

/**
 * `GET /v1/live/rooms/:roomId` —— 单个房间快照。
 * 直链也能查到：不受「主播切后台太久了下榜」的影响（那是列表层面的过滤，单房照样在）。
 */
openRouter.get('/v1/live/rooms/:roomId', optionalApp(), (req, res) => {
  const room = liveRoom(req.params.roomId)
  if (!room) return fail(res, 404, 'not_found', '没有这个直播间')
  res.json(openLiveRoom(room))
})

/**
 * `GET /v1/netplay/rooms` —— 当前 P2P 联机房间。`?game=<slug>` 按游戏筛选，
 * 并让每个条目多出 gameSlug / joinUrl；不筛选时保留协议原生的数值 gameId。
 */
openRouter.get('/v1/netplay/rooms', optionalApp(), (req, res) => {
  const gameSlug = typeof req.query.game === 'string' && req.query.game ? req.query.game : undefined
  const gameId = gameSlug ? netplayGameId(gameSlug) : undefined
  res.json({ items: netplayRooms({ gameId }).map((room) => openNetplayRoom(room, gameSlug)) })
})

/** 单个 P2P 房间快照；房主迁移后仍可用旧 roomId 查询。 */
openRouter.get('/v1/netplay/rooms/:roomId', optionalApp(), (req, res) => {
  const gameSlug = typeof req.query.game === 'string' && req.query.game ? req.query.game : undefined
  const room = netplayRoom(req.params.roomId)
  if (!room || (gameSlug && String(room.gameId) !== String(netplayGameId(gameSlug)))) {
    return fail(res, 404, 'not_found', '没有这个联机房间')
  }
  res.json(openNetplayRoom(room, gameSlug))
})

/* ---------------- 合集（只读） ---------------- */

/**
 * `GET /v1/collections` —— 公开合集列表（分页）。**公开，不需要令牌**：
 * 站内 `GET /api/collections` 走的是 `optionalUser`，本来就匿名可读同一批数据。
 * 复用 `collections.js` 的 `listPublicCollections`（同一段查询 + 安全 `decorate`，
 * `viewerId` 传 null，所以输出里不会有 `mine`）。
 */
openRouter.get('/v1/collections', optionalApp(), async (req, res, next) => {
  try {
    const pageSize = Math.min(48, Math.max(1, Number(req.query.page_size) || 24))
    const { items, total, page, pageSize: size } = await listPublicCollections(req.query.page, pageSize)
    res.json({ items, page, page_size: size, total, total_pages: Math.ceil(total / size) })
  } catch (e) {
    next(e)
  }
})

/**
 * `GET /v1/collections/:id` —— 单个合集 + 里面的游戏。
 *
 * ⚠️ 游戏对象**不走**站内的 `attachRelations`（那会带出 ROM 真实地址等内部字段），
 * 而是用本文件的 `openGamesBySlugs` 白名单重新映射，和 /v1/games 的元素同一个形状。
 */
openRouter.get('/v1/collections/:id', optionalApp(), async (req, res, next) => {
  try {
    const lang = normalizeLang(req.query.lang)
    const found = await getPublicCollection(req.params.id)
    if (!found) return fail(res, 404, 'not_found', '没有这个合集')
    const games = await openGamesBySlugs(found.gameSlugs, lang)
    res.json({ collection: found.collection, games })
  } catch (e) {
    next(e)
  }
})

/* ---------------- ROM：短期签名凭据 ---------------- */

/** 单文件票留给断点续传；Flash 包票要允许同一入口加载数百个白名单资源。 */
const ROM_GRANT_MAX_REDEEM = 10
const ROM_BUNDLE_GRANT_MAX_REDEEM = 512

/**
 * `GET /v1/games/:slug/rom?lang=ja`
 *
 * 回一张**分钟级过期**的下载凭据，不回对象存储的真实地址。
 * 为什么这样而不是直接给地址：真实地址是永久的、可转发的、无法吊销的 ——
 * 一旦流出去，撤销这个应用的权限对它毫无影响。
 *
 * ⚠️ **前置改造还没做**：`assets.8bitgo.com` 目前公开可读，
 * 任何人从网络面板抄走地址就能无限下载。在那之前这一层只是「我们不主动给」，
 * 别对外宣传成访问控制。见 `open/sign.js` 的文件头与 docs/open-platform.md 的 P-1。
 */
openRouter.get('/v1/games/:slug/rom', requireApp('games.rom'), async (req, res, next) => {
  try {
    const cfg = openConfig()
    if (!cfg.romEnabled) return fail(res, 501, 'temporarily_unavailable', 'ROM 接口未启用')
    const requestedDelivery = req.query.delivery == null ? 'redirect' : String(req.query.delivery)
    if (requestedDelivery !== 'redirect' && requestedDelivery !== 'plain') {
      return fail(res, 400, 'invalid_request', 'delivery 只能是 redirect 或 plain')
    }
    const mode = await romAccessForApp(req.openClaims.appId)
    if (!mode) return fail(res, 403, 'app_not_authorized', '应用已停用或没有当前 ROM 权限')
    const slug = String(req.params.slug)
    const row = await getRawGame(slug)
    if (!row) return fail(res, 404, 'not_found', '没有这款游戏')

    if (mode === 'sandbox' && !(await isSandboxRomSample(row))) {
      return fail(res, 403, 'sandbox_resource_only', '沙箱只能下载 /v1/rom-samples 列出的逐机型测试游戏')
    }

    // ROM 单独一层配额：它是这套接口里唯一按 GB 计费的东西
    const gate = mode === 'sandbox'
      ? take(`open:rom:sandbox:${req.openClaims.appId}`, 10, 3600_000)
      : take(`open:rom:${req.openClaims.appId}`, 600, 3600_000)
    if (!gate.ok) return rateLimited(res, gate)

    const rel = await relationsFor([row])
    const relations = rel.get(String(row.id)) ?? {}
    const roms = relations.roms ?? {}
    const want = req.query.lang ? String(req.query.lang) : ''
    const hit = pickRom(roms, want)
    if (!hit) return fail(res, 404, 'rom_unavailable', '这款游戏没有可下载的 ROM')

    const mainKey = hit.key
    const mainPath = flashBundleEntryPath(relations.romBundleEntries?.[hit.lang]) || mainKey.split('/').pop() || ''
    const baseSuffix = `/${mainPath}`
    const mainDirectory = mainKey.endsWith(baseSuffix) ? mainKey.slice(0, -baseSuffix.length) : ''
    // 只有 Flash 的站内对象 key 才能开目录式授权；普通 ROM / 外链继续走旧的单文件 URL。
    const isInternalMain = Boolean(mainDirectory && mainPath && !/^https?:\/\//i.test(mainKey) &&
      !mainKey.startsWith('/') && !mainKey.split('/').some((part) => !part || part === '.' || part === '..'))
    const bundleAssets = row.platform === 'flash' && isInternalMain
      ? flashBundleAssetPaths(relations.romAssets?.[hit.lang]).filter((path) => path !== mainPath)
      : []
    const isBundle = bundleAssets.length > 0
    const grant = signRomGrant({
      secret: cfg.romSecret,
      appId: req.openClaims.appId,
      slug,
      lang: hit.lang,
      key: hit.key,
      mode,
      bundle: isBundle,
      // 不传 delivery 的旧客户端继续拿到可兼容两种兑现路径的凭据；
      // 新客户端显式选择后，凭据会绑定对应端点。
      delivery: req.query.delivery == null ? 'legacy' : requestedDelivery,
    })
    const apiBase = `${publicSiteUrl()}/api/open/v1`
    const singleUrl = `${apiBase}/rom/${grant}`
    const response = {
      // 凭据换成地址：注意 URL 里**没有** object key，抄走也只能下这一款、这几分钟
      url: singleUrl,
      expires_in: ROM_GRANT_TTL_SEC,
      lang_requested: want || null,
      lang_actual: hit.lang,
      filename: requestedDelivery === 'plain'
        ? (hit.key.split('/').pop() || '').replace(/\.8bg$/i, '')
        : hit.key.split('/').pop(),
      delivery: requestedDelivery,
      // null 表示尚未核实；不能把它当成「SWF 已经自包含」。
      requires_network: row.requires_network == null ? null : Number(row.requires_network) === 1,
    }
    if (isBundle) {
      const endpoint = requestedDelivery === 'plain' ? 'bundle-plain' : 'bundle'
      const urlFor = (path) => `${apiBase}/${endpoint}/${grant}/${path.split('/').map(encodeURIComponent).join('/')}`
      response.url = urlFor(mainPath)
      response.entry = { path: mainPath, url: response.url }
      response.assets = bundleAssets.map((path) => ({ path, url: urlFor(path) }))
      response.asset_count = response.assets.length + 1
      response.bundle = true
    } else if (requestedDelivery === 'plain') {
      response.url = singleUrl.replace('/v1/rom/', '/v1/rom-plain/')
    }
    res.json(response)
  } catch (e) {
    next(e)
  }
})

/**
 * 验一张 ROM 凭据，并复核应用当前授权档位。
 * `/v1/rom/:grant` 与 `/v1/rom-plain/:grant` 共用本函数 —— 任何一边漏了复核，
 * 就等于给另一张开了后门（例如只给转码那张加了 sandbox 校验、302 那张忘了）。
 * 失败时已 res 回包，调用方直接 return；成功时回 { v, target }。
 */
async function redeemRomGrant(req, res, expectedDelivery, { bundle = false } = {}) {
  const cfg = openConfig()
  if (!cfg?.romEnabled) { fail(res, 501, 'temporarily_unavailable', 'ROM 接口未启用'); return null }
  const v = verifyRomGrant(req.params.grant, { secret: cfg.romSecret })
  if (!v.ok) {
    const status = v.reason === 'expired' ? 410 : 403
    fail(res, status, v.reason === 'expired' ? 'grant_expired' : 'invalid_grant', '凭据无效或已过期')
    return null
  }
  // 旧票没有交付声明，且未显式选择方式的新票走兼容模式；
  // 显式选择 plain / redirect 的票不能被改路径来切换交付方式。
  if (v.delivery !== 'legacy' && v.delivery !== expectedDelivery) {
    fail(res, 403, 'invalid_grant', '凭据对应的 ROM 交付方式不匹配')
    return null
  }
  if (v.bundle !== bundle) {
    fail(res, 403, 'invalid_grant', bundle ? '这不是多文件包凭据' : '多文件包凭据必须通过资源路径兑现')
    return null
  }
  const currentAccess = await romAccessForApp(v.appId)
  if (!currentAccess || (v.mode === 'live' && currentAccess !== 'live')) {
    fail(res, 403, 'app_not_authorized', '应用已停用或 ROM 权限已撤销')
    return null
  }
  if (v.mode === 'sandbox' && !(await canRedeemSandboxRom(v))) {
    fail(res, 403, 'sandbox_resource_only', '测试样本已变更或 ROM 已下架')
    return null
  }
  /*
    按票。正常一次就够；留到 ROM_GRANT_MAX_REDEEM 是给断点续传和失败重试的余量。
    它把「抄走一张票 = 五分钟内无限下」变成「抄走一张票 = 最多再下 N 次」。

    ⚠️ 计数**必须放在验签之后** —— 放前面的话，随便伪造一串字符就能往限流表里
    净增一条记录，那正是 token 端点注释里写着要避免的那件事。
    key 用票本身：signRomGrant 里那个随机 nonce 保证同一个应用同一秒领两次也是两张票。
  */
  const byGrant = take(`open:romdl:${req.params.grant}`, bundle ? ROM_BUNDLE_GRANT_MAX_REDEEM : ROM_GRANT_MAX_REDEEM, ROM_GRANT_TTL_SEC * 1000)
  if (!byGrant.ok) { rateLimited(res, byGrant); return null }
  // 按 IP：挡住「拿一批票从一台机器上刷」。反代没透传真实 IP 时跳过，理由见 anonGate。
  // 经下载域名转发的请求，CF-Connecting-IP 是 Worker 出口，要用 Worker 带密钥报上来的 IP
  // （见 download-proxy.js），否则所有下载域名用户共用一个额度。
  const ip = trustedProxyClientIp(req.headers) || clientIpFrom(req.ip, req.headers)
  if (isMeaningfulIp(ip)) {
    const byIp = take(`open:romdl:ip:${ip}`, bundle ? 600 : 60, 60_000)
    if (!byIp.ok) { rateLimited(res, byIp); return null }
  }
  const target = downloadPublicUrl(v.key)
  if (!target) { fail(res, 404, 'not_found', 'ROM 不可用'); return null }
  return { v, target }
}

/** 兑现单个白名单相对路径；每次请求都复核入口仍绑定且依赖仍登记。 */
async function redeemBundleAsset(req, res, delivery) {
  const redeemed = await redeemRomGrant(req, res, delivery, { bundle: true })
  if (!redeemed) return null
  const { v } = redeemed
  const game = await getRawGame(v.slug)
  if (!game || game.platform !== 'flash') {
    fail(res, 404, 'not_found', 'Flash 游戏或资源包不可用')
    return null
  }
  const rows = await query('SELECT object_key, bundle_assets, bundle_entry FROM game_roms WHERE game_id = ? AND lang = ? LIMIT 1', [game.id, v.lang])
  const row = rows[0]
  if (!row || row.object_key !== v.key) {
    fail(res, 404, 'not_found', 'Flash 入口已变更，请重新获取资源凭据')
    return null
  }
  const entry = flashBundleEntryPath(row.bundle_entry)
  const assets = flashBundleAssetPaths(row.bundle_assets)
  const path = String(req.params.asset_path ?? req.params[0] ?? '')
  // 入口也允许从清单路由请求；其它路径必须精确命中登记清单，不提供目录枚举。
  if (!entry || (!assets.includes(path) && path !== entry)) {
    fail(res, 404, 'asset_not_found', '此文件不在 Flash 包依赖清单中')
    return null
  }
  const suffix = `/${entry}`
  if (!v.key.endsWith(suffix)) {
    fail(res, 404, 'not_found', 'Flash 入口路径与对象地址不匹配')
    return null
  }
  const base = v.key.slice(0, -suffix.length)
  if (!base || base.startsWith('/') || base.split('/').some((part) => !part || part === '.' || part === '..')) {
    fail(res, 404, 'not_found', 'Flash 包目录无效')
    return null
  }
  const target = downloadPublicUrl(`${base}/${path}`)
  if (!target) {
    fail(res, 404, 'not_found', 'Flash 资源不可用')
    return null
  }
  return { ...redeemed, target }
}

const bundleRedirectHandler = async (req, res, next) => {
  try {
    const redeemed = await redeemBundleAsset(req, res, 'redirect')
    if (!redeemed) return
    res.set('Cache-Control', 'private, no-store').redirect(302, redeemed.target)
  } catch (error) { next(error) }
}

const bundlePlainHandler = async (req, res, next) => {
  try {
    const redeemed = await redeemBundleAsset(req, res, 'plain')
    if (!redeemed) return
    // Flash 包内资源本来就是独立明文对象；直接跳到优选域可让首字节不经过应用服务器。
    res.set('Cache-Control', 'private, no-store').redirect(302, redeemed.target)
  } catch (error) { next(error) }
}

// OpenAPI 用命名单段参数描述；实际路由再加 wildcard 版本以接住 swf/、sound/ 等嵌套资源。
openRouter.get('/v1/bundle/:grant/:asset_path', bundleRedirectHandler)
openRouter.get('/v1/bundle/:grant/*', bundleRedirectHandler)
openRouter.get('/v1/bundle-plain/:grant/:asset_path', bundlePlainHandler)
openRouter.get('/v1/bundle-plain/:grant/*', bundlePlainHandler)

/**
 * `GET /v1/rom/:grant` —— 兑现凭据（302 直链）。
 *
 * **这一条不要求 Bearer**：凭据自己就是授权（它绑了 app / slug / 有效期），
 * 而下载多半发生在浏览器或 curl 里，带不上 Authorization 头。
 *
 * ⚠️ 正因为不要求 Bearer，**这是整套接口里唯一一条既没有令牌、原先也没有任何配额的路**。
 * 上游 `/v1/games/:slug/rom` 那道 600/小时 限的是**领票**，不是**兑票**：
 * 领一张票之后在五分钟里兑多少次，原来完全不设限。上面 redeemRomGrant 里两道限流补上了：
 * 一道按票（一张票最多兑这么多次），一道按 IP。
 */
openRouter.get('/v1/rom/:grant', async (req, res, next) => {
  try {
    const redeemed = await redeemRomGrant(req, res, 'redirect')
    if (!redeemed) return
    const { target } = redeemed
    // 302 而不是代理转发：ROM 动辄几十上百 MB，全走源站的带宽没必要。
    // P-1 做完之后这里换成对象存储的预签名地址（同样是 302），调用方无感。
    res.set('Cache-Control', 'private, no-store').redirect(302, target)
  } catch (e) {
    next(e)
  }
})

/**
 * `GET /v1/rom-plain/:grant` —— 明文对象直达下载域；旧 8BG 才由服务端转码。
 *
 * 和 /v1/rom/:grant 用同一张凭据。普通对象校验后 302 到 download 域，让对象存储直接回首字节；
 * 旧 8BG 暂时保留原来的服务端流式转码，给没有 zstd / AES-256-GCM 解码能力的低端设备用。
 *
 * 特性：
 *   · 支持 Range 断点续传：按 8BG 分块索引映射，只解密解压命中的块。低端设备 WiFi 不稳，
 *     几十上百 MB 的 ROM 断网重来一次等于白烧一遍服务端 CPU，所以必须能续。
 *   · 非 8BG 对象由路由直接 302，不占转码并发槽。
 *   · 单 ROM 大小上限、全局并发闸、按 AppID/IP 限流，超额拒服务（见 romTranscodeLimits）。
 *   · 不落盘；当前打包器按 8MB 原文分块，内存随活动转码数和单块密文大小有界。
 */
openRouter.get('/v1/rom-plain/:grant', async (req, res, next) => {
  try {
    const redeemed = await redeemRomGrant(req, res, 'plain')
    if (!redeemed) return
    if (!/\.8bg$/i.test(redeemed.v.key)) {
      // 已明文发布的 ROM 只需校验短期凭据；文件体直接从优选下载域提供。
      res.set('Cache-Control', 'private, no-store').redirect(302, redeemed.target)
      return
    }
    const limits = romTranscodeLimits()
    // 此处只会转码旧 8BG；明文对象已在上面跳转，不占转码并发槽。
    await streamRomPlain({ req, res, target: redeemed.target, limits })
  } catch (e) {
    next(e)
  }
})

/** 非 8BG：把请求（含 Range）原样透传上游对象存储，行为和 302 那路等价。 */
async function pipeRomPassthrough({ req, res, target, signal }) {
  const upstream = await fetch(target, {
    method: req.method,
    headers: {
      'Accept-Encoding': 'identity',
      ...(req.headers.range ? { Range: req.headers.range } : {}),
      ...(req.headers['if-range'] ? { 'If-Range': req.headers['if-range'] } : {}),
    },
    redirect: 'follow',
    signal,
  })
  if (upstream.status === 206) {
    try {
      if (!req.headers.range) throw new Error('上游无请求却返回了部分 ROM')
      const actual = parseUpstreamContentRange(upstream.headers.get('content-range'))
      const expected = parseRomByteRange(req.headers.range, actual.total)
      if (expected.unsatisfiable) throw new Error('上游对不可满足的 ROM Range 返回了部分内容')
      validateUpstreamPartialRange(upstream, {
        start: expected.start,
        end: expected.end - 1,
        total: actual.total,
      })
    } catch (error) {
      await upstream.body?.cancel().catch(() => {})
      throw error
    }
  }
  res.status(upstream.status || 502)
  for (const name of ['content-range', 'content-length', 'content-disposition', 'etag', 'last-modified']) {
    const value = upstream.headers.get(name)
    if (value) res.set(name, value)
  }
  res.set('Content-Type', upstream.headers.get('content-type') || 'application/octet-stream')
  if (upstream.headers.get('accept-ranges')) res.set('Accept-Ranges', upstream.headers.get('accept-ranges'))
  else res.set('Accept-Ranges', 'bytes')
  res.set('Cache-Control', 'private, no-store')
  if (req.method === 'HEAD' || !upstream.body) {
    await upstream.body?.cancel().catch(() => {})
    return res.end()
  }
  await pipeline(Readable.fromWeb(upstream.body), res)
}

/**
 * 取回 8BG 对象 → 解密解压 → 流式吐明文。失败时若响应头还没发，回 502/413 JSON；
 * 已经开写了只能掐断连接（pipeline 会自己处理客户端 abort）。
 */
async function streamRomPlain({ req, res, target, limits }) {
  const ac = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; ac.abort() }, limits.timeoutMs)
  timer.unref?.()
  let transcodeSlot = false
  let responseClosed = false
  // 读取完 GET 请求体也会触发 req.close；这里只监听响应断开，避免把正常请求完成当成客户端掉线。
  const onResponseClose = () => {
    if (!res.writableEnded) {
      responseClosed = true
      ac.abort()
    }
  }
  res.once('close', onResponseClose)
  // 一次性辅助：取上游首块前 8 字节并释放连接（上游若忽略 Range 返回 200，cancel 能避免整包下载）
  const peek8 = async () => {
    const r = await fetch(target, {
      headers: { Range: 'bytes=0-7', 'Accept-Encoding': 'identity' },
      redirect: 'follow',
      signal: ac.signal,
    })
    if (!r.ok && r.status !== 206) {
      await r.body?.cancel().catch(() => {})
      throw new Error(`取 ROM 头失败：${r.status}`)
    }
    if (r.status === 206) {
      try {
        validateUpstreamPartialRange(r, { start: 0, end: 7, allowShortAtEof: true })
      } catch (error) {
        await r.body?.cancel().catch(() => {})
        throw error
      }
    }
    const reader = ByteReader.fromWeb(r.body)
    try {
      // ReadableStream 不保证第一次 read() 就给足 8 字节；短首包会把真实 8BG 错判成明文。
      return await reader.readUpTo(8)
    } finally {
      await reader.cancel().catch(() => {})
    }
  }
  try {
    const head8 = await peek8()
    if (head8.byteLength < 8 || !isRomPackHeadPrefix(head8)) {
      return await pipeRomPassthrough({ req, res, target, signal: ac.signal })
    }
    // 取完整头（最多 1MB 头的区间）。8BG 头是 JSON，通常几百字节，1MB 上限足够。
    const headRes = await fetch(
      target,
      {
        headers: { Range: `bytes=0-${ROM_PACK_MAX_HEADER_BYTES + 7}`, 'Accept-Encoding': 'identity' },
        redirect: 'follow',
        signal: ac.signal,
      },
    )
    if (!headRes.ok && headRes.status !== 206) {
      await headRes.body?.cancel().catch(() => {})
      throw new Error(`取 ROM 头失败：${headRes.status}`)
    }
    let sourceSize = null
    if (headRes.status === 206) {
      try {
        sourceSize = validateUpstreamPartialRange(headRes, {
          start: 0,
          end: ROM_PACK_MAX_HEADER_BYTES + 7,
          allowShortAtEof: true,
        }).total
      } catch (error) {
        await headRes.body?.cancel().catch(() => {})
        throw error
      }
    } else {
      const contentLength = headRes.headers.get('content-length')
      if (contentLength != null && /^\d+$/.test(contentLength)) sourceSize = Number(contentLength)
    }
    const headReader = ByteReader.fromWeb(headRes.body)
    let header, dataOffset
    try {
      ({ header, dataOffset } = await readRomPackHead(headReader))
    } finally {
      await headReader.cancel().catch(() => {})
    }
    if (header.originalSize > limits.maxBytes) {
      res.set('Cache-Control', 'private, no-store')
      return res.status(413).json({ error: 'payload_too_large', error_description: `ROM 明文超过上限 ${limits.maxBytes} 字节` })
    }
    for (const c of header.chunks) {
      // 格式通用上限是 128MB；再按源块大小收紧，避免小 ROM 头诱导服务端先分配超大密文缓冲。
      const maxChunkCipher = Math.min(ROM_PACK_MAX_ENCODED_CHUNK_BYTES, c.sourceSize * 2 + 128 * 1024 + 16)
      if (c.cipherSize > maxChunkCipher) throw new Error('ROM 分块超出转码安全上限')
    }
    const expectedPackSize = dataOffset + header.payloadSize
    if (!Number.isSafeInteger(expectedPackSize)) throw new Error('8BG 文件总大小超出安全整数范围')
    if (sourceSize != null && sourceSize !== expectedPackSize) throw new Error('8BG 声明大小与对象实际大小不一致')
    if (header.codec !== 'store' && header.codec !== 'zstd') {
      res.set('Cache-Control', 'private, no-store')
      return res.status(415).json({ error: 'unsupported_codec', error_description: '服务端暂不支持此 8BG 压缩算法' })
    }
    const innerName = romPackInnerName(header.originalName)
    const asciiName = innerName.replace(/[^\x20-\x7e]|["\\]/g, '_')
    const encodedName = encodeURIComponent(innerName).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)
    const etag = `"8bg-${header.packageId}"`
    const ifRange = String(req.headers['if-range'] || '').trim()
    const honorsIfRange = !req.headers.range || !ifRange || ifRange === etag
    const parsedRange = parseRomByteRange(honorsIfRange ? req.headers.range : '', header.originalSize)
    const range = parsedRange
    if (range.unsatisfiable) {
      res.set('Content-Range', `bytes */${header.originalSize}`)
      res.set('Cache-Control', 'private, no-store')
      return res.status(416).end()
    }
    const responseRange = range
    const writeResponseHeaders = () => {
      res.set('Content-Type', 'application/octet-stream')
      res.set('Content-Disposition', `attachment; filename="${asciiName}"; filename*=UTF-8''${encodedName}`)
      res.set('Accept-Ranges', 'bytes')
      res.set('Cache-Control', 'private, no-store')
      res.set('ETag', etag)
      res.set('Content-Length', String(responseRange.end - responseRange.start))
      if (responseRange.isRange) {
        res.status(206)
        res.set('Content-Range', `bytes ${responseRange.start}-${responseRange.end - 1}/${header.originalSize}`)
      }
    }
    if (req.method === 'HEAD') { writeResponseHeaders(); return res.end() }
    const key = deriveRomPackKey(header.packageId, header.keyId)
    if (header.codec === 'zstd') await resolveZstd()
    // 只有确认 8BG 且确实要发明文后才占槽；探头、HEAD、明文透传不消耗解码并发。
    if (!tryAcquireTranscodeSlot(limits)) {
      res.set('Cache-Control', 'private, no-store')
      return res.status(503).json({ error: 'server_busy', error_description: '转码服务繁忙，请稍后重试' })
    }
    transcodeSlot = true
    // 取命中分块对应的密文区间（分块在 payload 内连续）
    const plan = planRomPackChunks(header, responseRange.start, responseRange.end)
    if (!plan.length) {
      writeResponseHeaders()
      return res.end()
    }
    let payloadStart = 0
    for (let i = 0; i < plan[0].index; i++) payloadStart += header.chunks[i].cipherSize
    let payloadEnd = payloadStart
    for (let i = plan[0].index; i <= plan[plan.length - 1].index; i++) payloadEnd += header.chunks[i].cipherSize
    const requestedPayloadStart = dataOffset + payloadStart
    const requestedPayloadEnd = dataOffset + payloadEnd - 1
    const payRes = await fetch(
      target,
      {
        headers: { Range: `bytes=${requestedPayloadStart}-${requestedPayloadEnd}`, 'Accept-Encoding': 'identity' },
        redirect: 'follow',
        signal: ac.signal,
      },
    )
    if (payRes.status !== 206 && payRes.status !== 200) {
      await payRes.body?.cancel().catch(() => {})
      throw new Error(`取 ROM 数据失败：${payRes.status}`)
    }
    if (payRes.status === 206) {
      try {
        validateUpstreamPartialRange(payRes, {
          start: requestedPayloadStart,
          end: requestedPayloadEnd,
          total: expectedPackSize,
        })
      } catch (error) {
        await payRes.body?.cancel().catch(() => {})
        throw error
      }
    } else if (payloadStart > 0) {
      // Range 被忽略时从头丢弃大型容器会烧掉带宽和连接池；对续传快速失败，让设备稍后重试。
      await payRes.body?.cancel().catch(() => {})
      throw new Error('上游忽略了 ROM 续传 Range 请求')
    } else {
      const contentLength = payRes.headers.get('content-length')
      if (contentLength != null && /^\d+$/.test(contentLength) && Number(contentLength) !== expectedPackSize) {
        await payRes.body?.cancel().catch(() => {})
        throw new Error('上游整包大小与 8BG 头不一致')
      }
    }
    const reader = ByteReader.fromWeb(payRes.body)
    try {
      if (payRes.status === 200) await reader.skipExactly(dataOffset)
      // 先确认上游可读并处理被忽略的 Range，再发 ROM 长度；错误路径不能带着旧长度回 JSON。
      writeResponseHeaders()
      const gen = async function* () {
        for (const step of plan) {
          const encrypted = await reader.readExactly(header.chunks[step.index].cipherSize)
          const source = await decryptRomPackChunk({ header, key, index: step.index, encrypted })
          yield step.skipHead > 0 || step.takeLen < source.byteLength
            ? source.subarray(step.skipHead, step.skipHead + step.takeLen)
            : source
        }
      }
      await pipeline(Readable.from(gen()), res)
    } finally {
      // 上游忽略 Range 时只读到命中块末尾；必须取消剩余整包，归还连接与带宽。
      await reader.cancel().catch(() => {})
    }
  } catch (e) {
    if (responseClosed || res.destroyed || res.writableEnded) return
    if (!res.headersSent) {
      res.set('Cache-Control', 'private, no-store')
      if (timedOut) {
        return res.status(504).json({ error: 'upstream_timeout', error_description: 'ROM 下载或转码超时，请重试' })
      }
      if (/超过上限|payload_too_large/.test(String(e.message))) {
        return res.status(413).json({ error: 'payload_too_large', error_description: e.message })
      }
      return res.status(502).json({ error: 'bad_gateway', error_description: 'ROM 取回或转码失败' })
    }
    try { res.destroy() } catch {}
    throw e
  } finally {
    if (transcodeSlot) releaseTranscodeSlot()
    clearTimeout(timer)
    res.off('close', onResponseClose)
  }
}

async function getRawGame(slug) {
  const rows = await query('SELECT * FROM games WHERE slug = ? AND hidden = 0 AND adult = 0 LIMIT 1', [slug])
  return rows[0] || null
}

/* ---------------- 嵌入播放器 ---------------- */

/**
 * `GET /v1/games/:slug/embed` —— 换一个带签名、会过期的嵌入地址。
 *
 * ⚠️⚠️ **这道门目前还不是真的门 —— 别对外宣传成访问控制。**
 *
 * 原来这里写的是「防盗链靠 `/embed/*` 响应头上的 `frame-ancestors <该应用登记的域名>`」。
 * 2026-09-11 核对：全仓库**没有任何地方下发过 CSP**（grep `frame-ancestors` 只有这段注释
 * 本身），`/embed/:slug` 是纯前端路由、由 SSR catch-all 返回，不带任何安全响应头；
 * `open/sign.js` 导出的 `verifyEmbed()` **一个调用点都没有**。
 * 也就是说 signEmbed 发出去的 `?a=&e=&s=` 三个参数无人校验，
 * 任何网站直接 `<iframe src="https://…/embed/<slug>">` 就能白嵌。
 *
 * 要把它变成真的门，需要给 `/embed/*` 单独一条 Express 路由：先 `verifyEmbed()`，
 * 再按该应用登记的 `embed_origins` 下发 `Content-Security-Policy: frame-ancestors …`。
 * 在那之前，Referer 只是弱校验和用量归因，挡不住任何人。
 */
openRouter.get('/v1/games/:slug/embed', requireApp('games.read'), async (req, res, next) => {
  try {
    const cfg = openConfig()
    if (!cfg.embedEnabled) return fail(res, 501, 'temporarily_unavailable', '嵌入播放器未启用')
    const slug = String(req.params.slug)
    const row = await getRawGame(slug)
    if (!row) return fail(res, 404, 'not_found', '没有这款游戏')
    const lang = normalizeLang(req.query.lang)
    const { sig, exp } = signEmbed({ secret: cfg.embedSecret, appId: req.openClaims.appId, slug })
    const url = new URL(`/embed/${encodeURIComponent(slug)}`, publicSiteUrl())
    url.searchParams.set('a', req.openClaims.appId)
    url.searchParams.set('e', String(exp))
    url.searchParams.set('s', sig)
    url.searchParams.set('lang', lang)
    res.json({
      url: url.href,
      expires_in: EMBED_TTL_SEC,
      allow: 'fullscreen; gamepad; autoplay; clipboard-write',
    })
  } catch (e) {
    next(e)
  }
})

/* ---------------- 用户数据（只读，要用户级令牌） ---------------- */

/**
 * `GET /v1/library` —— 收藏与最近在玩。
 *
 * 回的是**完整的游戏对象**（和 /v1/games 的元素同一个形状），不是一串 slug：
 * 接入方拿到十个 slug 之后必然要再发十次请求去换标题和封面，
 * 而那十次查的是我们这边本来一次就能出的东西。
 *
 * ⚠️ 仍旧过 openGamesBySlugs → openGame 那条白名单，和别的接口一样 ——
 * 「这是用户自己的数据」不是把内部字段发出去的理由。
 */
openRouter.get('/v1/library', requireUserScope('library.read'), async (req, res, next) => {
  try {
    const lang = normalizeLang(req.query.lang)
    const uid = req.openClaims.userId
    const [favSlugs, recentSlugs] = await Promise.all([favIds(uid), recentIds(uid)])
    /*
      收藏没有上限（站内那一路也没有），所以这里自己封顶。
      不封的话，一个收藏了两千款的账号会让这个接口一次吐出几 MB ——
      而接入方多半只想展示前几屏。
    */
    const [favorites, recent] = await Promise.all([
      openGamesBySlugs(favSlugs.slice(0, MAX_LIBRARY_ITEMS), lang),
      openGamesBySlugs(recentSlugs, lang),
    ])
    res.json({
      favorites,
      recent,
      /** 收藏被截断了没有。接入方要不要提示「还有更多」，靠这个判断 */
      favorites_total: favSlugs.length,
    })
  } catch (e) {
    next(e)
  }
})

/** 收藏最多一次给多少款 */
const MAX_LIBRARY_ITEMS = 100

/** 沙箱应用每日最多写 1000 次，上产应用最多 10000 次；覆盖与删除都计一次。 */
const OPEN_SAVE_DAILY_WRITES = Object.freeze({ sandbox: 1000, live: 10_000 })
const openSaveTier = (tier) => (String(tier || '').toLowerCase() === 'live' ? 'live' : 'sandbox')
const openSaveDailyLimit = (tier) => OPEN_SAVE_DAILY_WRITES[openSaveTier(tier)]
const saveEtag = (revision) => {
  const value = String(revision || 'legacy')
  return `"${/^[A-Za-z0-9._:-]{1,80}$/.test(value) ? value : 'legacy'}"`
}

function saveResetAt() {
  const next = new Date()
  next.setUTCHours(24, 0, 0, 0)
  return next
}

function setSaveRateHeaders(res, limit, used, resetAt = saveResetAt()) {
  res.setHeader('X-RateLimit-Limit', String(limit))
  res.setHeader('X-RateLimit-Remaining', String(Math.max(0, limit - used)))
  res.setHeader('X-RateLimit-Reset', String(Math.floor(resetAt.getTime() / 1000)))
}

function saveConflict(res, revision) {
  res.setHeader('x-save-revision', String(revision || 'none'))
  res.setHeader('ETag', saveEtag(revision || 'none'))
  return fail(res, 409, 'save_conflict', '云存档在另一台设备上已有更新；请读取最新版本后再保存', { current_revision: revision || 'none' })
}

/**
 * `GET /v1/saves` —— 存档清单。只返回元信息，避免一次下载全部二进制内容。
 */
openRouter.get(['/v1/saves', '/v1/me/saves'], requireUserScope('saves.read'), async (req, res, next) => {
  try {
    const rows = await query(
      `SELECT runtime, game_slug, slot, size, revision, parent_revision, created_at, updated_at
         FROM saves WHERE user_id = ? AND size > 0 ORDER BY updated_at DESC`,
      [req.openClaims.userId],
    )
    res.setHeader('cache-control', 'private, no-store')
    res.json({
      items: rows.map((r) => ({
        runtime: r.runtime,
        game_slug: r.game_slug,
        slot: Number(r.slot),
        size: Number(r.size),
        revision: r.revision || 'legacy',
        parent_revision: r.parent_revision || null,
        created_at: new Date(r.created_at).toISOString(),
        updated_at: new Date(r.updated_at).toISOString(),
      })),
    })
  } catch (e) {
    next(e)
  }
})

/**
 * `GET /v1/saves/usage` —— 当前用户的配额占用，以及本应用今日剩余写入次数。
 */
openRouter.get(['/v1/saves/usage', '/v1/me/saves/usage'], requireUserScope('saves.read'), async (req, res, next) => {
  try {
    const uid = req.openClaims.userId
    const appId = req.openClaims.appId
    const [used, app, daily] = await Promise.all([
      queryOne('SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes FROM saves WHERE user_id = ? AND size > 0', [uid]),
      queryOne('SELECT rate_tier FROM oauth_apps WHERE id = ?', [appId]),
      queryOne('SELECT write_count FROM oauth_save_daily_usage WHERE app_id = ? AND usage_date = UTC_DATE()', [appId]),
    ])
    const limit = openSaveDailyLimit(app?.rate_tier)
    const writes = Number(daily?.write_count || 0)
    const resetAt = saveResetAt()
    setSaveRateHeaders(res, limit, writes, resetAt)
    res.setHeader('cache-control', 'private, no-store')
    res.json({
      saves: { count: Number(used?.count || 0), bytes: Number(used?.bytes || 0), max_count: MAX_SAVES_PER_USER, max_bytes: MAX_TOTAL_BYTES, max_item_bytes: MAX_SAVE_BYTES },
      daily_writes: { used: writes, limit, remaining: Math.max(0, limit - writes), resets_at: resetAt.toISOString(), tier: openSaveTier(app?.rate_tier) },
    })
  } catch (e) {
    next(e)
  }
})

/**
 * `GET /v1/saves/:runtime/:slug?slot=0` —— 取一份存档的**二进制**。
 *
 * 坐标校验和站内共用同一个纯函数（saves.js 的 saveCoords）——
 * 各判一遍的话，哪天加个引擎名只会改其中一处，
 * 症状是「站内能存，第三方说未知的引擎」。
 */
openRouter.get(['/v1/saves/:runtime/:slug/meta', '/v1/me/saves/:runtime/:slug/meta'], requireUserScope('saves.read'), async (req, res, next) => {
  try {
    const c = saveCoords({ runtime: req.params.runtime, slug: req.params.slug, slot: req.query.slot })
    if (!c.ok) return fail(res, 400, 'invalid_request', c.reason === 'runtime' ? '未知的引擎' : c.reason === 'slug' ? '游戏标识不合法' : '存档位不合法')
    const row = await queryOne(
      'SELECT size, revision, parent_revision, created_at, updated_at FROM saves WHERE user_id = ? AND runtime = ? AND game_slug = ? AND slot = ? LIMIT 1',
      [req.openClaims.userId, c.runtime, c.slug, c.slot],
    )
    res.setHeader('cache-control', 'private, no-store')
    if (!row) return res.status(204).end()
    if (isDeletedSave(row)) {
      res.setHeader('x-save-revision', row.revision || 'legacy')
      return res.json({ size: 0, revision: row.revision || 'legacy', deleted: true })
    }
    const revision = row.revision || 'legacy'
    res.setHeader('ETag', saveEtag(revision))
    res.setHeader('x-save-revision', revision)
    res.setHeader('x-save-parent-revision', row.parent_revision || '')
    res.setHeader('x-save-updated-at', String(new Date(row.updated_at).getTime()))
    res.json({
      runtime: c.runtime,
      game_slug: c.slug,
      slot: c.slot,
      size: Number(row.size),
      revision,
      parent_revision: row.parent_revision || null,
      created_at: new Date(row.created_at).toISOString(),
      updated_at: new Date(row.updated_at).toISOString(),
    })
  } catch (e) {
    next(e)
  }
})

openRouter.get(['/v1/saves/:runtime/:slug', '/v1/me/saves/:runtime/:slug'], requireUserScope('saves.read'), async (req, res, next) => {
  try {
    res.setHeader('cache-control', 'private, no-store')
    const c = saveCoords({ runtime: req.params.runtime, slug: req.params.slug, slot: req.query.slot })
    if (!c.ok) {
      const msg = c.reason === 'runtime' ? '未知的引擎' : c.reason === 'slug' ? '游戏标识不合法' : '存档位不合法'
      return fail(res, 400, 'invalid_request', msg)
    }
    const row = await query(
      'SELECT data, size, revision, parent_revision, updated_at FROM saves WHERE user_id = ? AND runtime = ? AND game_slug = ? AND slot = ? LIMIT 1',
      [req.openClaims.userId, c.runtime, c.slug, c.slot],
    )
    const hit = row[0]
    if (!hit || isDeletedSave(hit)) {
      if (hit) res.setHeader('x-save-revision', hit.revision || 'legacy')
      return fail(res, 404, 'not_found', '没有这份存档', { revision: hit?.revision || 'none' })
    }
    res.setHeader('content-type', 'application/octet-stream')
    res.setHeader('x-save-updated-at', String(new Date(hit.updated_at).getTime()))
    res.setHeader('x-save-revision', hit.revision || 'legacy')
    res.setHeader('x-save-parent-revision', hit.parent_revision || '')
    res.setHeader('ETag', saveEtag(hit.revision || 'legacy'))
    res.setHeader('content-length', String(Number(hit.size)))
    // 别人的存档不该进任何一层缓存
    res.setHeader('cache-control', 'private, no-store')
    res.send(hit.data)
  } catch (e) {
    next(e)
  }
})

const openSaveBody = express.raw({ type: () => true, limit: MAX_SAVE_BYTES })

/**
 * `PUT /v1/saves/:runtime/:slug` —— 条件写入二进制存档。
 * 新建时 parent_revision=none；覆盖时必须带读取到的 revision，避免旧设备覆盖新进度。
 */
openRouter.put(['/v1/saves/:runtime/:slug', '/v1/me/saves/:runtime/:slug'], requireUserScope('saves.write'), openSaveBody, async (req, res, next) => {
  try {
    const c = saveCoords({ runtime: req.params.runtime, slug: req.params.slug, slot: req.query.slot })
    if (!c.ok) return fail(res, 400, 'invalid_request', c.reason === 'runtime' ? '未知的引擎' : c.reason === 'slug' ? '游戏标识不合法' : '存档位不合法')
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) return fail(res, 400, 'invalid_request', '存档内容不能为空')
    if (req.body.length > MAX_SAVE_BYTES) return fail(res, 413, 'invalid_request', `单份存档最多 ${MAX_SAVE_BYTES} 字节`)
    const revisions = saveRevisionHeaders(req.headers)
    if (!revisions.ok) return fail(res, 400, 'invalid_request', '存档版本头不合法')
    if (!revisions.versioned) return fail(res, 428, 'precondition_required', '写入必须带 X-Save-Revision 和 X-Save-Parent-Revision')

    const uid = req.openClaims.userId
    const appId = req.openClaims.appId
    const result = await withTransaction(async (run) => {
      // 用户锁串行化同一账号的多个存档配额检查；每日应用锁则串行化不同用户的应用总额度。
      await run('SELECT id FROM users WHERE id = ? FOR UPDATE', [uid])
      const tier = (await run('SELECT rate_tier FROM oauth_apps WHERE id = ?', [appId]))[0]?.rate_tier
      const dailyLimit = openSaveDailyLimit(tier)
      await run('INSERT IGNORE INTO oauth_save_daily_usage (app_id, usage_date, write_count) VALUES (?, UTC_DATE(), 0)', [appId])
      const daily = (await run('SELECT write_count FROM oauth_save_daily_usage WHERE app_id = ? AND usage_date = UTC_DATE() FOR UPDATE', [appId]))[0]
      const usedWrites = Number(daily?.write_count || 0)
      const existing = (await run(
        'SELECT size, revision, parent_revision, data FROM saves WHERE user_id = ? AND runtime = ? AND game_slug = ? AND slot = ?',
        [uid, c.runtime, c.slug, c.slot],
      ))[0]
      const current = existing ? String(existing.revision || 'legacy') : 'none'
      if (isSaveReplay(existing, revisions, req.body)) return { replay: true, revision: current, size: Number(existing.size), usedWrites, dailyLimit }
      if (revisions.parent !== current) return { conflict: true, revision: current, usedWrites, dailyLimit }
      if (usedWrites >= dailyLimit) return { dailyLimitReached: true, usedWrites, dailyLimit }

      const usage = (await run('SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes FROM saves WHERE user_id = ? AND size > 0', [uid]))[0]
      const denied = saveQuotaError({ count: Number(usage?.count || 0), bytes: Number(usage?.bytes || 0) }, Number(existing?.size || 0), req.body.length)
      if (denied) return { denied, usedWrites, dailyLimit }
      await run(
        `INSERT INTO saves (user_id, runtime, game_slug, slot, size, data, revision, parent_revision)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE size = VALUES(size), data = VALUES(data), revision = VALUES(revision),
                                 parent_revision = VALUES(parent_revision), updated_at = CURRENT_TIMESTAMP`,
        [uid, c.runtime, c.slug, c.slot, req.body.length, req.body, revisions.revision, revisions.parent],
      )
      await run('UPDATE oauth_save_daily_usage SET write_count = write_count + 1, updated_at = CURRENT_TIMESTAMP WHERE app_id = ? AND usage_date = UTC_DATE()', [appId])
      return { revision: revisions.revision, size: req.body.length, usedWrites: usedWrites + 1, dailyLimit }
    })
    const resetAt = saveResetAt()
    setSaveRateHeaders(res, result.dailyLimit, result.usedWrites, resetAt)
    if (result.conflict) return saveConflict(res, result.revision)
    if (result.dailyLimitReached) {
      const retryAfter = Math.max(1, Math.ceil((resetAt.getTime() - Date.now()) / 1000))
      res.setHeader('Retry-After', String(retryAfter))
      return fail(res, 429, 'rate_limited', '本应用今日云存档写入次数已用完', { retry_after: retryAfter, resets_at: resetAt.toISOString() })
    }
    if (result.denied) return fail(res, result.denied.status, 'save_quota_exceeded', result.denied.error)
    res.setHeader('x-save-revision', result.revision)
    res.setHeader('ETag', saveEtag(result.revision))
    res.setHeader('cache-control', 'private, no-store')
    return res.json({
      ok: true,
      size: result.size,
      revision: result.revision,
      parent_revision: revisions.parent,
      updated_at: new Date().toISOString(),
      replayed: Boolean(result.replay),
      daily_writes: { used: result.usedWrites, limit: result.dailyLimit, remaining: Math.max(0, result.dailyLimit - result.usedWrites), resets_at: resetAt.toISOString() },
    })
  } catch (e) {
    next(e)
  }
})

/** `DELETE /v1/saves/:runtime/:slug` —— 必须确认当前 revision，防止旧页面误删新档。 */
openRouter.delete(['/v1/saves/:runtime/:slug', '/v1/me/saves/:runtime/:slug'], requireUserScope('saves.write'), async (req, res, next) => {
  try {
    const c = saveCoords({ runtime: req.params.runtime, slug: req.params.slug, slot: req.query.slot })
    if (!c.ok) return fail(res, 400, 'invalid_request', c.reason === 'runtime' ? '未知的引擎' : c.reason === 'slug' ? '游戏标识不合法' : '存档位不合法')
    const expected = saveDeleteRevisionHeader(req.headers)
    if (!expected.ok) return fail(res, 400, 'invalid_request', '删除版本头不合法')
    if (!expected.revision) return fail(res, 428, 'precondition_required', '删除必须带 X-Save-Delete-Revision')

    const uid = req.openClaims.userId
    const appId = req.openClaims.appId
    const result = await withTransaction(async (run) => {
      await run('SELECT id FROM users WHERE id = ? FOR UPDATE', [uid])
      const tier = (await run('SELECT rate_tier FROM oauth_apps WHERE id = ?', [appId]))[0]?.rate_tier
      const dailyLimit = openSaveDailyLimit(tier)
      await run('INSERT IGNORE INTO oauth_save_daily_usage (app_id, usage_date, write_count) VALUES (?, UTC_DATE(), 0)', [appId])
      const daily = (await run('SELECT write_count FROM oauth_save_daily_usage WHERE app_id = ? AND usage_date = UTC_DATE() FOR UPDATE', [appId]))[0]
      const usedWrites = Number(daily?.write_count || 0)
      const existing = (await run(
        'SELECT size, revision FROM saves WHERE user_id = ? AND runtime = ? AND game_slug = ? AND slot = ?',
        [uid, c.runtime, c.slug, c.slot],
      ))[0]
      if (isDeletedSave(existing)) return { absent: true, revision: existing.revision || 'legacy', usedWrites, dailyLimit }
      const current = existing ? String(existing.revision || 'legacy') : 'none'
      if (expected.revision !== current) return { conflict: true, revision: current, usedWrites, dailyLimit }
      if (usedWrites >= dailyLimit) return { dailyLimitReached: true, usedWrites, dailyLimit }
      const revision = await markSaveDeleted(run, [uid, c.runtime, c.slug, c.slot], current)
      await run('UPDATE oauth_save_daily_usage SET write_count = write_count + 1, updated_at = CURRENT_TIMESTAMP WHERE app_id = ? AND usage_date = UTC_DATE()', [appId])
      return { absent: !existing, revision, usedWrites: usedWrites + 1, dailyLimit }
    })
    const resetAt = saveResetAt()
    setSaveRateHeaders(res, result.dailyLimit, result.usedWrites, resetAt)
    if (result.conflict) return saveConflict(res, result.revision)
    if (result.dailyLimitReached) {
      const retryAfter = Math.max(1, Math.ceil((resetAt.getTime() - Date.now()) / 1000))
      res.setHeader('Retry-After', String(retryAfter))
      return fail(res, 429, 'rate_limited', '本应用今日云存档写入次数已用完', { retry_after: retryAfter, resets_at: resetAt.toISOString() })
    }
    res.setHeader('cache-control', 'private, no-store')
    if (result.revision) res.setHeader('x-save-revision', result.revision)
    return res.json({
      ok: true,
      deleted: !result.absent,
      revision: result.revision || 'none',
      daily_writes: { used: result.usedWrites, limit: result.dailyLimit, remaining: Math.max(0, result.dailyLimit - result.usedWrites), resets_at: resetAt.toISOString() },
    })
  } catch (e) {
    next(e)
  }
})

/* ---------------- 自省：接入方排错的第一站 ---------------- */

/**
 * `GET /v1/me` —— 这枚令牌是谁的、有哪些 scope、什么时候过期。
 * 有这条，「为什么我调那个接口 403」十秒就能自查完，不用来问我们。
 */
openRouter.get('/v1/me', requireApp(), (req, res) => {
  res.json({
    client_id: req.openClaims.appId,
    kind: req.openClaims.kind,
    /*
      用户级令牌要把用户 id 报出来 —— 接入方拿它区分「这是谁的授权」
      （同一个应用可能同时握着好几个用户的令牌）。应用级令牌背后没有用户，给 null，
      **不给空串**：空串在 JSON 里看起来像「有这个字段但值丢了」。
    */
    user_id: req.openClaims.kind === 'user' ? req.openClaims.userId : null,
    scope: formatScopes(req.openClaims.scopes),
    expires_at: new Date(req.openClaims.exp * 1000).toISOString(),
  })
})

export { requireApp }
