/**
 * 开放平台 · 用户级令牌那一半：授权码 + PKCE（OIDC 的授权码流程）。
 *
 * `routes/open.js` 里是应用级（client_credentials）那半；这一份是**用户级**那半——
 * 一枚令牌背后站着一个真实用户（sub = users.id），靠它才能拿 library.* / saves.*。
 * 设备码那一半在 `routes/open.js` 的 `/v1/token` 里（同样调用 issueUserToken），
 * 这一份是给**有浏览器**的 Web 应用用的：用户在 8bitgo 上登录、点同意，
 * 浏览器被重定向回应用的 redirect_uri 带一枚 code，应用用 code + PKCE 换用户令牌。
 *
 * ## 为什么强制 PKCE（RFC 7636）
 *
 * 公开客户端（纯前端 SPA）藏不住 client_secret，截获的授权码能被人直接拿去换令牌。
 * PKCE 让「换令牌」这一步必须出示授权码时对应的 code_verifier，截获 code 没用。
 * 所以这里 **code_challenge 必填、且 method 只能是 S256**（plain 直接拒）。
 *
 * ## 授权码只把哈希存在数据库里
 *
 * 站点重启或 PM2 多实例都不能让授权流程随机失效。明文只交给调用方，库里保存 SHA-256；
 * 兑换时用行锁把“核验 + 标记已使用”串行化，两个并发请求不可能换出两枚令牌。
 */
import express, { Router } from 'express'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { openConfig } from '../open/config.js'
import { getApp, canAuthorize } from '../open/apps-repo.js'
import { authenticateApp, readClientCredentials } from '../open/apps.js'
import { issueUserToken, OPEN_ACCESS_TTL_SEC } from '../open/tokens.js'
import { OPEN_SCOPES, parseScopes, missingScopes } from '../open/scopes.js'
import { parseUriList } from '../open/review.js'
import { requireUser } from '../auth.js'
import { query, queryOne, withTransaction } from '../db.js'
import { tokenVersionOf } from '../auth.js'
import { publicSiteUrl } from '../site-urls.js'
import { take } from '../rateLimit.js'
import { clientIpFrom } from '../presence.js'

export const oauthRouter = Router()

/* ---------------- CORS：授权码换令牌的可能是浏览器里的公开客户端 ---------------- */
oauthRouter.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*')
  res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type')
  res.set('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
  res.set('Vary', 'Origin')
  if (req.method === 'OPTIONS') return res.sendStatus(204)
  next()
})

/** OAuth 风格错误体（和 open.js 同一个形状） */
function fail(res, status, error, description, extra) {
  const body = {
    error,
    error_description: description,
    error_uri: `${publicSiteUrl()}/developers/docs/errors#${error}`,
  }
  if (extra) Object.assign(body, extra)
  return res.status(status).json(body)
}

/* ---------------- 授权码存储（数据库，60 秒，一次性） ---------------- */

// 设计文档对外承诺 60 秒。授权码出现在浏览器地址栏与第三方回调日志里，
// 它不该和设备码一样活 5 分钟；PKCE 是第二道闸，不是延长 bearer 凭证寿命的理由。
const CODE_TTL_SEC = 60

const codeHash = (code) => createHash('sha256').update(String(code || '')).digest('hex')

async function issueAuthCode({ appId, userId, scopes, challenge, redirectUri }) {
  const code = randomBytes(24).toString('base64url')
  // 已使用的码保留一天，方便将来接入重放告警；更老的记录在发码时顺手清理，避免表只增不减。
  await query(
    'DELETE FROM oauth_codes WHERE expires_at < UTC_TIMESTAMP() - INTERVAL 1 DAY',
  )
  await query(
    `INSERT INTO oauth_codes
       (code_hash, app_id, user_id, scopes, redirect_uri, code_challenge, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      codeHash(code),
      String(appId),
      String(userId),
      (Array.isArray(scopes) ? scopes : []).join(' '),
      String(redirectUri),
      String(challenge),
      new Date(Date.now() + CODE_TTL_SEC * 1000),
    ],
  )
  return code
}

/** 用户只需对每个应用同意一次；扩大权限时再展示同意页。 */
async function hasAuthorization(userId, appId, scopes) {
  const row = await queryOne(
    'SELECT scopes FROM oauth_authorizations WHERE user_id = ? AND app_id = ?',
    [String(userId), String(appId)],
  )
  return missingScopes(scopes, parseScopes(row?.scopes).scopes).length === 0
}

/** 并发同意时锁住同一行，新增权限只累加，不会覆盖之前同意过的范围。 */
async function saveAuthorization(userId, appId, scopes) {
  await withTransaction(async (run) => {
    await run(
      'INSERT IGNORE INTO oauth_authorizations (user_id, app_id, scopes) VALUES (?, ?, ?)',
      [String(userId), String(appId), ''],
    )
    const rows = await run(
      'SELECT scopes FROM oauth_authorizations WHERE user_id = ? AND app_id = ? FOR UPDATE',
      [String(userId), String(appId)],
    )
    const granted = parseScopes(rows[0]?.scopes).scopes
    const combined = [...new Set([...granted, ...scopes])]
    await run(
      'UPDATE oauth_authorizations SET scopes = ?, updated_at = UTC_TIMESTAMP() WHERE user_id = ? AND app_id = ?',
      [combined.join(' '), String(userId), String(appId)],
    )
  })
}

/**
 * 兑现一枚授权码。
 *
 * @returns {{ ok: true, appId, userId, scopes } | { error: 'invalid_grant' | 'expired_token' }}
 *
 * ⚠️ **一次性**：成功后在同一事务内标记 used_at，重放同一枚 code 直接 invalid_grant。
 * ⚠️ PKCE 用**定长比较**：code_verifier 是用户控制的，普通 === 会泄露「前几位对没对」。
 */
async function redeemAuthCode(code, { verifier, appId, redirectUri }) {
  return withTransaction(async (run) => {
    const rows = await run(
      `SELECT code_hash, app_id, user_id, scopes, redirect_uri, code_challenge, expires_at, used_at
         FROM oauth_codes WHERE code_hash = ? FOR UPDATE`,
      [codeHash(code)],
    )
    const row = rows[0]
    if (!row || row.used_at) return { error: 'invalid_grant' }
    if (new Date(row.expires_at).getTime() <= Date.now()) return { error: 'expired_token' }

    /*
      授权码必须同时绑定 client_id 和 redirect_uri。

      以前虽然把 appId 存进了 Map，兑现时却一个字都没核对：A 应用拿到的 code 可以在
      B 应用的 /token 请求里兑现，最终令牌的 cid 还会被写成 B。那会绕过应用隔离、审核
      与按应用限流。redirect_uri 也一样——登记时精确匹配，兑换时不比，相当于只做了半道。

      失败时先别消费 code：知道 code、但不知道 verifier 的第三方不该能用一条错误请求把
      正常登录烧掉。成功时更新持有 FOR UPDATE 锁的同一行，跨进程也只能成功一次。
    */
    if (String(row.app_id) !== String(appId || '') || String(row.redirect_uri) !== String(redirectUri || '')) {
      return { error: 'invalid_grant' }
    }
    const got = createHash('sha256').update(String(verifier || '')).digest()
    const want = Buffer.from(String(row.code_challenge || ''), 'base64url')
    if (got.length !== want.length || !timingSafeEqual(got, want)) return { error: 'invalid_grant' }
    await run('UPDATE oauth_codes SET used_at = UTC_TIMESTAMP() WHERE code_hash = ?', [row.code_hash])
    return {
      ok: true,
      appId: String(row.app_id),
      userId: String(row.user_id),
      scopes: parseScopes(row.scopes).scopes,
    }
  })
}

/* ---------------- 参数校验（GET 和 POST 都要走一遍） ---------------- */

async function validateAuthorizeQuery(req) {
  // GET 参数在 query 里，POST（用户点同意的表单）在 body 里——两处都读
  const q = (req.method === 'POST' ? req.body : req.query) || {}
  const get = (k) => String(q[k] || '')
  const cfg = openConfig()
  if (!cfg) return { error: fail2('temporarily_unavailable', '开放平台未启用') }
  const clientId = get('client_id')
  if (!clientId) return { error: fail2('invalid_client', '缺少 client_id') }
  const app = await getApp(clientId)
  if (!app) return { error: fail2('invalid_client', 'AppID 不存在') }

  const redirectUri = get('redirect_uri')
  const uris = parseUriList(app.redirect_uris)
  if (!redirectUri || !uris.includes(redirectUri)) return { error: fail2('invalid_redirect_uri', 'redirect_uri 不在该应用的白名单里') }

  if (get('response_type') !== 'code') {
    return { error: fail2('unsupported_response_type', '只支持 response_type=code') }
  }
  const method = get('code_challenge_method')
  const challenge = get('code_challenge')
  // S256 的输出固定是 32 字节 SHA-256 的 base64url，也就是 43 个字符。
  // 只判“非空”会签出永远兑不了的授权码，把接入方的拼写错误拖到流程最后才暴露。
  if (!/^[A-Za-z0-9_-]{43}$/.test(challenge) || method !== 'S256') {
    return { error: fail2('invalid_request', '必须带合法的 code_challenge 且 method=S256（强制 PKCE）') }
  }

  // scope：不传给「全部已获批」；传了必须是子集（user 级 scope 这里允许，正是它的用途）
  let scopes = [...parseScopes(app.approved_scopes).scopes]
  if (q.scope) {
    const parsed = parseScopes(get('scope'))
    if (parsed.unknown.length) return { error: fail2('invalid_scope', `不认识的 scope：${parsed.unknown.join(' ')}`) }
    const missing = missingScopes(parsed.scopes, parseScopes(app.approved_scopes).scopes)
    if (missing.length) return { error: fail2('invalid_scope', `应用未获批：${missing.join(' ')}`) }
    scopes = parsed.scopes
  }

  /*
    沙箱应用只能申请人自己 + 白名单；live 才对所有人开放（见 apps-repo 的 canAuthorize）。

    ⚠️ 这里**不能直接 return error**，要把结论交出去让两侧各自处理：
      · GET  同意页照常渲染，只是把「同意」按钮灰掉并说明原因 ——
        直接报错的话用户看到的是一页 JSON，不知道自己该干什么；
      · POST 真正拦下（403）。GET 上灰掉按钮只是界面，改个请求就能绕过。

    2026-09-12 审计时这里是半截的：函数硬 return access_denied、**没有**返回
    `allowed` / `reason`，而两个调用方都在读 `v.allowed`。于是 GET 回的是
    `allowed: undefined`，POST 那句 `if (!v.allowed) return 403` **对所有人恒成立** ——
    整条授权码流程是死的，而且症状是「403 该应用暂未开放」，看起来像权限配置问题。
  */
  const allowed = await canAuthorize(app, req.user.id)
  return {
    app,
    redirectUri,
    scopes,
    challenge,
    state: get('state'),
    allowed,
    reason: allowed ? '' : '该应用暂未开放给此账号授权（沙箱应用仅限申请人与测试账号）',
  }
}

/** 给 validateAuthorizeQuery 用的小包装：把 {error: [code,desc]} 翻成 fail() */
function fail2(code, desc) {
  return { fail: (res, status = 400) => fail(res, status, code, desc) }
}

/* ---------------- 授权页（GET）+ 确认（POST） ---------------- */

/** 展示用的 scope 列表：id + 中文说明 + 是否敏感。说明来自 scopes.js，不在这儿另写一份 */
function describeScopes(list) {
  return parseScopes((list || []).join(' ')).scopes.map((id) => ({
    id,
    desc: OPEN_SCOPES[id]?.desc ?? id,
    sensitive: Boolean(OPEN_SCOPES[id]?.sensitive),
  }))
}

/**
 * `GET /api/oauth/authorize` —— 渲染同意页。
 *
 * 走 JSON 还是 HTML：接入方的 SPA 会带 `Accept: application/json` 来取「要同意哪些权限」
 * 自己画界面；直接浏览器打开就给一份最小可用的 HTML（含 Approve / Deny 表单）。
 */
oauthRouter.get('/authorize', requireUser, async (req, res, next) => {
  // code 属于一次性凭据；浏览器、边缘缓存都不能保存授权页或静默回跳响应。
  res.set('Cache-Control', 'no-store')
  try {
    const v = await validateAuthorizeQuery(req)
    if (v.error) return v.error.fail(res)
    const acceptsJson = String(req.headers.accept || '').includes('application/json')
    /*
      首次同意必须由用户明确点击；之后仅在应用仍可授权且请求权限未扩大时自动回跳。
      `prompt=consent` 留作用户主动重审授权的入口，PKCE、回调白名单与一次性 code 仍照常生效。
    */
    if (v.allowed && String(req.query.prompt || '') !== 'consent' && await hasAuthorization(req.user.id, v.app.id, v.scopes)) {
      const code = await issueAuthCode({
        appId: v.app.id,
        userId: req.user.id,
        scopes: v.scopes,
        challenge: v.challenge,
        redirectUri: v.redirectUri,
      })
      if (acceptsJson) {
        return res.json({
          redirect_uri: v.redirectUri,
          state: v.state || null,
          code,
          error: null,
          already_authorized: true,
        })
      }
      return redirectWithCode(res, v.redirectUri, v.state, code, null)
    }
    if (acceptsJson) {
      return res.json({
        client_id: v.app.id,
        app: {
          id: v.app.id,
          name: v.app.name,
          logo: v.app.logo || null,
          homepage: v.app.homepage || null,
          status: v.app.status,
        },
        scopes: describeScopes(v.scopes),
        redirect_uri: v.redirectUri,
        state: v.state,
        allowed: v.allowed,
        reason: v.reason,
      })
    }
    res.type('html').send(
      consentPage({ appName: v.app.name, scopes: v.scopes, query: req.query, allowed: v.allowed, reason: v.reason }),
    )
  } catch (e) {
    next(e)
  }
})

/**
 * 内嵌游戏复用 8BitGo 登录态：只有用户已明确同意过 profile 才能静默签码。
 * 游戏只收到短时、PKCE 绑定的一次性授权码；站内 JWT 始终留在 8BitGo 页面。
 */
oauthRouter.post('/authorize/silent', requireUser, express.json({ limit: '16kb' }), async (req, res, next) => {
  res.set('Cache-Control', 'no-store')
  try {
    const requestedAppId = String(req.body?.client_id || '')
    if (!/^[A-Za-z0-9_-]{4,128}$/.test(requestedAppId)) {
      return fail(res, 400, 'invalid_client', '缺少有效的 client_id')
    }

    const ip = clientIpFrom(req.ip, req.headers)
    if (ip) {
      const byIp = take(`open:oauth:silent:ip:${ip}`, 120, 3600_000)
      if (!byIp.ok) return rateLimited(res, byIp)
    }
    const byUserApp = take(`open:oauth:silent:${req.user.id}:${requestedAppId}`, 60, 3600_000)
    if (!byUserApp.ok) return rateLimited(res, byUserApp)

    const v = await validateAuthorizeQuery(req)
    if (v.error) return v.error.fail(res)
    if (!v.allowed) return fail(res, 403, 'access_denied', v.reason)
    if (v.scopes.length !== 1 || v.scopes[0] !== 'profile') {
      return fail(res, 400, 'invalid_scope', '静默登录只支持 profile 权限')
    }
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(v.state)) {
      return fail(res, 400, 'invalid_request', '静默登录必须带有效的 state')
    }
    if (!await hasAuthorization(req.user.id, v.app.id, ['profile'])) {
      return fail(res, 403, 'consent_required', '请先通过 8BitGo 登录并同意该游戏的账号权限')
    }

    const code = await issueAuthCode({
      appId: v.app.id,
      userId: req.user.id,
      scopes: ['profile'],
      challenge: v.challenge,
      redirectUri: v.redirectUri,
    })
    return res.json({ code, state: v.state })
  } catch (error) {
    next(error)
  }
})

/** 用户可查看并撤销已授予应用的长期权限；令牌仍是短时 JWT，撤销会阻止之后静默授权。 */
oauthRouter.get('/authorizations', requireUser, async (req, res, next) => {
  res.set('Cache-Control', 'private, no-store')
  try {
    const rows = await query(
      `SELECT a.app_id, a.scopes, a.created_at, a.updated_at,
              p.name, p.logo, p.homepage
         FROM oauth_authorizations a
         JOIN oauth_apps p ON p.id = a.app_id
        WHERE a.user_id = ?
        ORDER BY a.updated_at DESC, a.app_id ASC`,
      [String(req.user.id)],
    )
    return res.json({
      items: rows.map((row) => ({
        appId: String(row.app_id),
        name: row.name,
        logo: row.logo || null,
        homepage: row.homepage || null,
        scopes: describeScopes(parseScopes(row.scopes).scopes),
        createdAt: row.created_at || null,
        updatedAt: row.updated_at || null,
      })),
    })
  } catch (e) {
    next(e)
  }
})

oauthRouter.delete('/authorizations/:appId', requireUser, async (req, res, next) => {
  res.set('Cache-Control', 'private, no-store')
  try {
    await query(
      'DELETE FROM oauth_authorizations WHERE user_id = ? AND app_id = ?',
      [String(req.user.id), String(req.params.appId || '')],
    )
    return res.json({ ok: true })
  } catch (e) {
    next(e)
  }
})

/**
 * `POST /api/oauth/authorize` —— 用户点了同意 / 拒绝。
 *
 * 重新校验一遍（GET 那次校验不算数，参数可能被改），然后发授权码、按 302 跳回
 * redirect_uri?code=...&state=...（浏览器流）；带 `Accept: application/json` 就回 JSON
 * `{ code, redirect_uri, state }`（SPA 自己跳）。
 */
// 同时收 JSON（前端 SPA）和 urlencoded（第三方 OAuth 库）：两者 Content-Type 不同，各解析各的，
// 匹配到的中间件干活、另一个 next() 过去，不会冲突。
/*
  ⚠️⚠️ **requireUser 是这条路由上最要紧的一个词。**

  下面 issueAuthCode 把第三方应用绑到 `req.user.id`，validateAuthorizeQuery 里的
  canAuthorize 也用它 —— 这一步就是整个授权码流程中「证明你是谁」的那一步。
  少了守卫的话，这段代码在**没有任何身份证明**的情况下铸一枚指向某个 sub 的授权码。

  2026-09-12 审计时它确实是缺的。当时没被利用，只是因为 `req.user` 恰好 undefined、
  往下解引用直接抛异常变成 500 —— 挡住它的是一个崩溃，不是一道判断。
  谁为了「修这个 500」把它换成 optionalUser，当场就变成「匿名给任意 sub 铸授权码」。

  ⚠️ 另外记一笔：requireUser 只认 `Authorization: Bearer`（auth.js 的 bearer()，不看 cookie）。
  所以自带的那个最小同意页**必须用 fetch 提交并自己带上令牌** —— 纯 HTML form
  提交不了请求头，会 401。见 consentPage。
*/
oauthRouter.post(
  '/authorize',
  requireUser,
  express.json({ limit: '16kb' }),
  express.urlencoded({ extended: false, limit: '16kb' }),
  async (req, res, next) => {
  try {
    const v = await validateAuthorizeQuery(req)
    if (v.error) return v.error.fail(res)
    // ⚠️ 沙箱应用没通过 canAuthorize 时，GET 会灰掉按钮，但 POST 必须在这里真正拦下 ——
    // 用户改请求、或者别人直接打这个端点，都不能绕过沙箱限制。
    if (!v.allowed) return fail(res, 403, 'access_denied', v.reason)

    const decision = req.body?.decision
    if (decision === 'deny') {
      return redirectWithCode(res, v.redirectUri, v.state, null, 'access_denied')
    }
    /*
      ⚠️ 只认明确的 'approve'。以前是「不是 deny 就当同意」：
      漏传字段、拼错、或者某个表单把 decision 丢了，都会静默变成授权 —— 授权必须是用户的明确动作。
    */
    if (decision !== 'approve') return fail(res, 400, 'invalid_request', 'decision 必须是 approve 或 deny')
    await saveAuthorization(req.user.id, v.app.id, v.scopes)
    const code = await issueAuthCode({
      appId: v.app.id,
      userId: req.user.id,
      scopes: v.scopes,
      challenge: v.challenge,
      redirectUri: v.redirectUri,
    })
    return redirectWithCode(res, v.redirectUri, v.state, code, null)
  } catch (e) {
    next(e)
  }
})

/** 302 跳回 redirect_uri（带 code 或 error），或 JSON 形式（SPA） */
function redirectWithCode(res, redirectUri, state, code, error) {
  const acceptsJson = String(res.req.headers.accept || '').includes('application/json')
  const u = new URL(redirectUri)
  if (code) u.searchParams.set('code', code)
  if (state) u.searchParams.set('state', state)
  if (error) u.searchParams.set('error', error)
  if (acceptsJson) {
    return res.json({ redirect_uri: redirectUri, state: state || null, code: code || null, error: error || null })
  }
  return res.redirect(302, u.href)
}

/* ---------------- 换令牌：授权码 + PKCE ---------------- */

const tokenBody = express.urlencoded({ extended: false, limit: '16kb' })

/**
 * `POST /api/oauth/token` —— grant_type=authorization_code。
 *
 * 公开客户端（SPA）不发 secret，全靠 PKCE；机密客户端要 client_secret。
 * 两种都走完后，用 issueUserToken 签一枚**用户级**令牌（kind='user'，sub=用户 id）。
 */
oauthRouter.post('/token', tokenBody, async (req, res, next) => {
  try {
    const cfg = openConfig()
    if (!cfg) return fail(res, 501, 'temporarily_unavailable', '开放平台未启用')

    if (String(req.body?.grant_type || '') !== 'authorization_code') {
      return fail(res, 400, 'unsupported_grant_type', '这个端点只支持 authorization_code')
    }

    // 两层限流：先 IP 后 client_id（理由同 open.js 的令牌端点）
    const ip = clientIpFrom(req.ip, req.headers)
    if (ip) {
      const byIp = take(`open:oauth:ip:${ip}`, 120, 3600_000)
      if (!byIp.ok) return rateLimited(res, byIp)
    }
    const { clientId, clientSecret } = readClientCredentials(req)
    if (clientId) {
      const byApp = take(`open:oauth:${clientId}`, 60, 3600_000)
      if (!byApp.ok) return rateLimited(res, byApp)
    }

    const app = await getApp(clientId)
    // 机密客户端会在 authenticateApp 里挡 suspended；公开客户端不走那一步，必须在这里补齐。
    if (!app || app.status === 'suspended') return fail(res, 401, 'invalid_client', 'AppID 不存在或已停用')
    // 机密客户端必须验密钥；公开客户端靠 PKCE，没有 secret
    if (app.client_type === 'confidential') {
      const authed = await authenticateApp(clientId, clientSecret)
      if (!authed) return fail(res, 401, 'invalid_client', 'AppID 或 key 不正确')
    }

    const verifier = String(req.body?.code_verifier || '')
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) {
      return fail(res, 400, 'invalid_grant', '授权码无效')
    }
    const r = await redeemAuthCode(req.body?.code, {
      verifier,
      appId: app.id,
      redirectUri: req.body?.redirect_uri,
    })
    if (!r.ok) {
      const status = r.error === 'expired_token' ? 400 : 400
      return fail(res, status, r.error, r.error === 'expired_token' ? '授权码已过期，请重新发起授权' : '授权码无效')
    }

    // 用户批准后仍可能被封、注销或退出所有设备；授权码兑换时绑定当前账号版本。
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
    res.json({
      access_token,
      token_type: 'Bearer',
      expires_in: OPEN_ACCESS_TTL_SEC,
      scope: r.scopes.join(' '),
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

/* ---------------- 最小同意页（开发 / 自测用；正式界面由前端 SPA 接管） ---------------- */

function consentPage({ appName, scopes, query, allowed = true, reason = '' }) {
  const scopeInputs = Object.entries(query)
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(String(v))}">`)
    .join('')
  const scopeList = scopes.map((s) => `<li><code>${esc(s)}</code></li>`).join('')
  const reasonHtml = !allowed ? `<p style="color:#c0392b">${esc(reason)}</p>` : ''
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>授权 ${esc(appName)}</title></head>
<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto">
<h2>授权 <b>${esc(appName)}</b> 访问你的 8BitGo 账号？</h2>
<p>该应用将获得以下权限：</p><ul>${scopeList}</ul>
${reasonHtml}
<form method="post" action="/api/oauth/authorize">
${scopeInputs}
<button name="decision" value="approve" type="submit"${allowed ? '' : ' disabled'}>同意</button>
<button name="decision" value="deny" type="submit">拒绝</button>
</form></body></html>`
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
}
