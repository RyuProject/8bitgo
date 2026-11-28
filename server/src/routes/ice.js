/**
 * ICE 配置下发：GET /api/netplay/ice
 *
 * 为什么要有这个接口 —— 两个原因：
 *
 * 1. **连通率**。P2P 直连要穿 NAT，只靠 STUN 大约有一到两成的组合连不通
 *    （对称型 NAT、部分企业网与移动网络），必须有 TURN 中继兜底。
 *    ⚠️ 更要命的是 STUN 本身可达不可达：内置的默认几台是 Google / Twilio 的，
 *    在部分地区**根本不可达** —— 那种情况下浏览器**连自己的公网地址都问不出来**，
 *    只有一堆 host 候选，除非两边在同一个路由器下面，否则必然连不通。
 *    配上 Cloudflare 那一路会顺带带来 stun.cloudflare.com，这个问题一并解决。
 *
 * 2. **凭证不能写进前端包**。以前 TURN 账号密码是通过 VITE_NETPLAY_ICE 打进 JS 的，
 *    任何人打开 DevTools 就能抄走，拿你的 TURN 当免费流量中转。
 *    这里改成按请求现算 / 现取一份**短期凭证**，密码永远不出服务器。
 *
 * ── 四种 TURN，可以同时配 ──────────────────
 *
 *   1. 自建 coturn      TURN_URLS + TURN_SECRET            static-auth-secret，服务端现算 HMAC
 *   2. 大陆 coturn      TURN_CN_URLS + TURN_CN_SECRET       仅 CF-IPCountry: CN 访客收到
 *   3. 托管（固定账号）  TURN_BACKUP_URLS + USERNAME/CREDENTIAL 或 BACKUP_SECRET
 *   4. Cloudflare       TURN_CF_KEY_ID + TURN_CF_API_TOKEN  服务端向 CF 现领短期凭证
 *
 * 普通游戏联机继续沿用多路一起下发。直播则分两档：首轮只下发 STUN 和两台本站自建 TURN，
 * 不下发额外托管中继；只有观众连接失败并显式申请时才单独下发 Cloudflare TURN，
 * 避免付费中继进入首轮 ICE 收集。
 * 普通游戏联机的候选会同时收集并检查，不是串行的「主挂了再试备」；其中某条不可达会由探针摘除。
 * 直播不靠候选顺序假装串行回退：Cloudflare 完全不在首轮配置里，只有自建路线明确失败后才
 * 显式取凭证并重建这位观众的连接，因而付费中继不会和免费路线一起被 ICE 收集。
 *
 * ⚠️ **Cloudflare Realtime 有两个完全不同的产品，别拿错：**
 *   · TURN Service —— 就是这里用的。仪表盘里建一个 **TURN key**，给你 Key ID + API token，
 *     服务端拿它去换短期 TURN 凭证。这才是能塞进 iceServers 的东西。
 *   · Realtime SFU —— 建出来的是 **App ID + App Secret**，走 /v1/apps/<id>/sessions，
 *     是个媒体服务器（大家把流推给它、再从它那儿拉），**不是 TURN，塞不进 iceServers**。
 *     它能解决的是另一个问题（房主上行扛不住十几路观众），要改的是整套推拉流架构。
 *
 * 一个都没配时退回纯 STUN，功能照常，只是连通率低一些 —— hasTurn 会如实报 false，
 * 前端据此把「连不上」的提示说得具体点，而不是让人对着转圈瞎猜。
 */
import { Router } from 'express'
import { createHmac } from 'node:crypto'
import { registerTurnPath, turnHealthSnapshot, turnPathDown } from '../turnProbe.js'
import { take, isMeaningfulIp } from '../rateLimit.js'
import { clientIpFrom } from '../presence.js'
import { envNumber, envNumberOrZero } from '../resource-limits.js'

export const iceRouter = Router()

const DEFAULT_STUN = [
  'stun:stun.l.google.com:19302',
  'stun:stun1.l.google.com:19302',
  'stun:global.stun.twilio.com:3478',
]

const list = (v) =>
  String(v || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

/** coturn 的短期凭证：用户名里带过期时间，密码是它的 HMAC */
function turnCredentials(secret, ttlSec, label) {
  const expiry = Math.floor(Date.now() / 1000) + ttlSec
  const username = `${expiry}:${label}`
  const credential = createHmac('sha1', secret).update(username).digest('base64')
  return { username, credential, expiry }
}

/* ---------------- Cloudflare Realtime TURN ---------------- */

/**
 * 覆盖用（测试里指向本地假服务）。正式环境不要动。
 * 和这个文件里其它配置一样**按请求现读** —— 写成模块级常量的话，
 * 测试里改了 env 也已经晚了（模块早加载完了），线上改配置也得重启进程。
 */
const cfApiBase = () => process.env.TURN_CF_API_BASE || 'https://rtc.live.cloudflare.com/v1'
/** 向 CF 领一份凭证的有效期。它家默认给 86400（24 小时） */
const cfTtl = () => envNumber('TURN_CF_TTL_SEC', 86_400, { min: 600, max: 172_800 })
/** 直播末级兜底只发短时凭证，降低客户端凭证泄露后的可用窗口。 */
const cfFallbackTtl = () => envNumber('TURN_CF_FALLBACK_TTL_SEC', 900, { min: 600, max: 3_600 })
/**
 * 领凭证的超时。这个接口在**开局的关键路径上** —— 玩家点开始游戏就要等它。
 * CF 那边抽风的话宁可这一轮没有 CF 中继，也不能让所有人卡在这里。
 */
const cfTimeoutMs = () => envNumber('TURN_CF_TIMEOUT_MS', 2_500, { min: 250, max: 30_000 })
/** 快过期多久就重新领。凭证 24 小时有效，提前 10 分钟换足够 */
const CF_REFRESH_MARGIN_SEC = 600
/** 领失败之后多久才再试。CF 挂了的时候不能每个请求都去撞一次、每次多等 2.5 秒 */
const CF_COOLDOWN_MS = 30_000

/**
 * 缓存住领来的那份，别每次请求都去调 CF 的接口。
 *
 * 按「key + 接口地址 + ttl」缓存：运维换了 key（或者轮换了 token）之后，
 * 缓存和冷却计时都要跟着作废 —— 否则旧凭证还会挂着用到过期，换 key 等于没换。
 */
let cfScope = ''
const cfStates = new Map()

function cfSlot(keyId, base, ttl) {
  const scope = `${keyId}|${base}`
  // 轮换 key / API 地址时丢掉旧的短期凭证；同一配置下则让普通 ICE 与直播兜底 TTL 各自缓存。
  if (cfScope !== scope) {
    cfStates.clear()
    cfScope = scope
  }
  const cacheKey = String(ttl)
  let state = cfStates.get(cacheKey)
  if (!state) {
    state = { cache: null, inflight: null, failedAt: 0, warned: false }
    cfStates.set(cacheKey, state)
  }
  return state
}

/**
 * 向 Cloudflare 领一份短期 TURN 凭证。
 *
 *   POST /v1/turn/keys/<keyId>/credentials/generate-ice-servers
 *   Authorization: Bearer <api token>
 *   {"ttl": 86400}
 *
 * ⚠️ **响应的分组方式不要赌。** CF 文档给的示例是两条
 * （`[{urls:[stun...]}, {urls:[turn...], username, credential}]`），
 * 而仪表盘上「如何创建凭据」给的示例是**一条**里 stun 和 turn 混排、凭证挂在这一条上。
 * 两种都见过，将来还可能再变。所以这里**不按条目结构解析，按 URL 的 scheme 拆**：
 * `stun:` 归 STUN 组（不需要凭证），`turn:` / `turns:` 归 TURN 组（带上这一条的凭证）。
 * 怎么分组都能解析对。
 *
 * 顺带：CF 自己会带 stun.cloudflare.com，我们把它并进 STUN 那一格 ——
 * 顺手解决「默认那几台 STUN 在部分地区不可达」的老问题，这是配 CF 的额外收益。
 *
 * 拿不到就返回 null：调用方照常下发其它几路，绝不让这一路的故障拖垮整个接口。
 */
async function cloudflareIce(ttlOverride = cfTtl()) {
  const keyId = (process.env.TURN_CF_KEY_ID || '').trim()
  const token = (process.env.TURN_CF_API_TOKEN || '').trim()
  if (!keyId || !token) return null

  const ttl = Math.max(600, Math.min(172_800, Number(ttlOverride) || cfTtl()))
  const base = cfApiBase()
  const st = cfSlot(keyId, base, ttl)
  const now = Math.floor(Date.now() / 1000)
  if (st.cache && st.cache.expiry - now > CF_REFRESH_MARGIN_SEC) return st.cache
  if (st.inflight) return st.inflight
  if (Date.now() - st.failedAt < CF_COOLDOWN_MS) return st.cache // 刚失败过，先用旧的（可能是 null）

  st.inflight = (async () => {
    try {
      const res = await fetch(`${base}/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ ttl }),
        signal: AbortSignal.timeout(cfTimeoutMs()),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json()
      // iceServers 可能是数组，也可能被写成单个对象 —— 两种都收
      const entries = Array.isArray(data?.iceServers)
        ? data.iceServers
        : data?.iceServers
          ? [data.iceServers]
          : []
      const stunUrls = []
      const turns = []
      for (const e of entries) {
        const urls = Array.isArray(e?.urls) ? e.urls : e?.urls ? [e.urls] : []
        const turnUrls = []
        for (const raw of urls) {
          const u = String(raw)
          if (u.startsWith('stun:')) stunUrls.push(u)
          else if (u.startsWith('turn:') || u.startsWith('turns:')) turnUrls.push(u)
        }
        // TURN 必须带凭证才有用：没凭证的 turn: 交给浏览器只会报错
        if (turnUrls.length && e?.username && e?.credential) {
          turns.push({ urls: turnUrls, username: String(e.username), credential: String(e.credential) })
        }
      }
      if (!turns.length) throw new Error('响应里没有带凭证的 TURN 地址')
      st.cache = { stunUrls, turns, expiry: now + ttl }
      st.failedAt = 0
      st.warned = false
      return st.cache
    } catch (e) {
      st.failedAt = Date.now()
      if (!st.warned) {
        st.warned = true
        console.warn('[ice] 向 Cloudflare 领 TURN 凭证失败（冷却 30 秒后再试，其余几路不受影响）：', e?.message || e)
      }
      return st.cache // 旧的还没过期就先用着；没有就是 null
    } finally {
      st.inflight = null
    }
  })()
  return st.inflight
}

/**
 * 自建 / 托管那两路短期凭证的有效期。
 *
 * ⚠️ 这个值同时是**「ICE 接口被缓存多久还不至于出事」的上限**：coturn 校验 username 里的
 * 时间戳，过期即 401。默认 3600 意味着缓存超过一小时那一路就对所有人废了。
 * 前面那层 CDN 只要没把 /api/ 排除出缓存规则，就应该把这个值调大（43200 = 12 小时），
 * 让自建这路和 CF 那路（TTL 24 小时）的抗缓存能力对齐 ——
 * 别再出现「CF 活着、自建早死了」这种半死不活最难查的状态。
 */
const iceTtl = () => Math.max(300, Math.min(86400, Number(process.env.TURN_TTL_SEC) || 3600))

/* ---------------- 三路 TURN 的配置读取（探活和下发共用一份） ---------------- */

const selfHostedUrls = () => list(process.env.TURN_URLS)
const managedUrls = () => list(process.env.TURN_BACKUP_URLS)
const mainlandTurnUrls = () => list(process.env.TURN_CN_URLS)
const mainlandStunUrls = () => list(process.env.STUN_CN_URLS)

/** 探活时用的签名函数：**每次现签**，不能存签好的凭证（见 turnProbe.js 里 registerTurnPath 的注释） */
function mintSelfHosted() {
  const secret = (process.env.TURN_SECRET || '').trim()
  if (!secret) throw new Error('TURN_SECRET 没配')
  return turnCredentials(secret, iceTtl(), 'probe')
}

/** 大陆中继单独用密钥，避免把一个地区节点的配置错误扩大到全球 TURN。 */
function mintMainland() {
  const secret = (process.env.TURN_CN_SECRET || '').trim()
  if (!secret) throw new Error('TURN_CN_SECRET 没配')
  return turnCredentials(secret, iceTtl(), 'cn')
}

function mintManaged() {
  const secret = (process.env.TURN_BACKUP_SECRET || '').trim()
  if (secret) return turnCredentials(secret, iceTtl(), 'probe')
  const username = (process.env.TURN_BACKUP_USERNAME || '').trim()
  const credential = (process.env.TURN_BACKUP_CREDENTIAL || '').trim()
  if (!username || !credential) throw new Error('托管那路的凭证没配全')
  return { username, credential }
}

async function mintCloudflare() {
  const cf = await cloudflareIce()
  const t = cf?.turns?.[0]
  if (!t) throw new Error('CF 那路还没领到凭证')
  return { username: t.username, credential: t.credential }
}

/**
 * 把当前配到的几路 TURN 登记给探针。
 *
 * 每次请求都调一遍（很便宜，就是覆盖几个 Map 条目），这样运维改了 env 不用重启也能生效 ——
 * 和这个文件里「所有配置按请求现读」的约定一致。src/index.js 启动时也调一次，
 * 免得开站到第一个玩家之间那段时间探针没东西可探。
 */
export async function registerTurnProbeTargets({ includeCloudflare = true } = {}) {
  const self = selfHostedUrls()
  registerTurnPath('self-hosted', (process.env.TURN_SECRET || '').trim() ? self : [], mintSelfHosted)

  const mainland = mainlandTurnUrls()
  registerTurnPath('mainland', (process.env.TURN_CN_SECRET || '').trim() ? mainland : [], mintMainland)

  const managed = managedUrls()
  const hasManagedCred =
    (process.env.TURN_BACKUP_SECRET || '').trim() ||
    ((process.env.TURN_BACKUP_USERNAME || '').trim() && (process.env.TURN_BACKUP_CREDENTIAL || '').trim())
  registerTurnPath('managed', hasManagedCred ? managed : [], mintManaged)

  // 直播首轮不碰 CF 凭证，也不启动付费路径的探活；普通联机或显式末级兜底才登记它。
  if (includeCloudflare) {
    let cfUrls = []
    try {
      const cf = await cloudflareIce()
      cfUrls = (cf?.turns || []).flatMap((t) => t.urls)
    } catch {
      cfUrls = []
    }
    registerTurnPath('cloudflare', cfUrls, mintCloudflare)
  }
}

/**
 * ⚠️ **不能要求登录** —— 访客点开一个联机邀请链接就要用它，加了 requireUser
 * 等于把「不注册也能一起玩」这条路砍掉。所以这里用限流当闸。
 *
 * 为什么必须有闸：这是全站唯一一个「不需要任何身份 + 直接发放计费资源凭证」的接口。
 * TTL 最长 86400 秒，凭证拿去就能当通用 TURN 中继用 ——
 * Cloudflare TURN 按 GB 计量，自建 coturn 吃的是你的带宽。
 * 也就是说，没有闸的时候这是一个**对外开放的匿名中继代理，账单记在你头上**。
 *
 * 两层，和站里其它花钱的接口（翻译 / 验证码 / j2me）同一个形状：
 *   · 按 IP —— 正常玩家开一局最多取几次（进房 + 续期），60 次/小时绰绰有余；
 *   · 全站 —— 换着 IP 刷的时候兜底。这一层宁可偶尔误伤，也不能让账单没有上限。
 *
 * ⚠️ 顺序是先 IP 后全站：反过来的话，一个刷子把全站额度吃光，正常玩家全被挡在外面，
 * 而我们连「是谁在刷」都没记下来。
 */
// 配额的 0 表示关闭该入口（take(..., 0) 会全部拒绝）；负数 / 拼错的值回到默认，不能静默拆掉付费中继闸门。
const ICE_PER_IP_PER_HOUR = envNumberOrZero('ICE_PER_IP_PER_HOUR', 60, { max: 1_000 })
const ICE_GLOBAL_PER_MIN = envNumberOrZero('ICE_GLOBAL_PER_MIN', 600, { max: 6_000 })
// 同一 NAT 下 12 位观众 + 主播会为同一直播各请求一次兜底配置，40 次能覆盖全员且留有少量重试余量。
const ICE_CF_FALLBACK_PER_IP_PER_HOUR = envNumberOrZero('ICE_CF_FALLBACK_PER_IP_PER_HOUR', 40, { max: 400 })
const ICE_CF_FALLBACK_GLOBAL_PER_MIN = envNumberOrZero('ICE_CF_FALLBACK_GLOBAL_PER_MIN', 240, { max: 2_400 })

iceRouter.get('/', async (req, res) => {
  const liveRequest = String(req.query.purpose || '').trim() === 'live'
  const cloudflareFallback = liveRequest && String(req.query.fallback || '').trim() === 'cloudflare'
  const ip = clientIpFrom(req.ip, req.headers)
  if (isMeaningfulIp(ip)) {
    const perIp = take(`ice:ip:${ip}`, ICE_PER_IP_PER_HOUR, 3600_000)
    if (!perIp.ok) {
      return res
        .status(429)
        .set('Retry-After', String(perIp.retryAfter))
        .json({ error: '取中继凭证太频繁了，稍后再试', retryAfter: perIp.retryAfter })
    }
    if (cloudflareFallback) {
      const paidPerIp = take(`ice:live-cf:${ip}`, ICE_CF_FALLBACK_PER_IP_PER_HOUR, 3600_000)
      if (!paidPerIp.ok) {
        return res
          .status(429)
          .set('Retry-After', String(paidPerIp.retryAfter))
          .json({ error: '付费中继兜底请求过于频繁，请稍后重试', retryAfter: paidPerIp.retryAfter })
      }
    }
  }
  const global = take('ice:global', ICE_GLOBAL_PER_MIN, 60_000)
  if (!global.ok) {
    return res
      .status(429)
      .set('Retry-After', String(global.retryAfter))
      .json({ error: '中继服务正忙，稍后再试', retryAfter: global.retryAfter })
  }
  if (cloudflareFallback) {
    const paidGlobal = take('ice:live-cf:global', ICE_CF_FALLBACK_GLOBAL_PER_MIN, 60_000)
    if (!paidGlobal.ok) {
      return res
        .status(429)
        .set('Retry-After', String(paidGlobal.retryAfter))
        .json({ error: '付费中继兜底当前请求较多，请稍后重试', retryAfter: paidGlobal.retryAfter })
    }
  }

  const ttl = iceTtl()
  // Cloudflare 会在边缘覆盖此头；只按它判断，缺失/未知时不把大陆节点泄露给海外访客。
  const isMainlandVisitor = String(req.headers['cf-ipcountry'] || '').trim().toUpperCase() === 'CN'
  // 标签只用来在 coturn 日志里区分来源，不参与鉴权，所以放个粗粒度的标识就行
  const label = String(req.query.u || 'guest').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) || 'guest'

  /** 各路凭证的过期时间。前端按**最早**的那个安排续期，不然先过期的那路会静默失效 */
  const expiries = []
  /** 哪几路真的生效了。运维自查用：线上打开这个接口就知道兜底到底配上没有 */
  const turnSources = []

  // 普通联机继续沿用现有候选；直播首轮完全不申请 Cloudflare 凭证，只有显式兜底才申请短时凭证。
  let cf = null
  const includeCloudflare = !liveRequest || cloudflareFallback
  if (includeCloudflare) {
    try {
      cf = await cloudflareIce(cloudflareFallback ? cfFallbackTtl() : cfTtl())
    } catch {
      cf = null // cloudflareIce 内部已经兜过了，这里只是再保一层：绝不让它 500
    }
  }

  const stun = list(process.env.STUN_URLS)
  const stunUrls = [
    ...(isMainlandVisitor ? mainlandStunUrls() : []),
    ...(stun.length ? stun : DEFAULT_STUN),
    ...(includeCloudflare ? (cf?.stunUrls ?? []) : []),
  ]
  const iceServers = [{ urls: [...new Set(stunUrls)] }]

  /**
   * 各路先各自算出来，**最后再决定发哪几路** —— 切换就发生在这一步。
   *
   * WebRTC 那边没有串行回退（所有服务器一起收集候选），所以「自建挂了换 CF」
   * 唯一能做手脚的地方就是这里：探针说某一路是死的，就干脆不把它交给浏览器。
   * 好处不只是省掉那条路白耗的候选收集时间，更重要的是**故障不再是静默的**：
   * turnSources 会少掉那一路，turnHealth 里写着为什么。
   */
  const candidates = []

  // ── 1. 自建 coturn ──
  const turnUrls = selfHostedUrls()
  const secret = (process.env.TURN_SECRET || '').trim()
  if (!cloudflareFallback && turnUrls.length && secret) {
    const cred = turnCredentials(secret, ttl, label)
    candidates.push({
      name: 'self-hosted',
      server: { urls: turnUrls, username: cred.username, credential: cred.credential },
      expiry: cred.expiry,
    })
  }

  // 大陆 TURN 只在 Cloudflare 明确标记为 CN 时下发；其它地区不尝试这个高延迟节点。
  const cnTurnUrls = mainlandTurnUrls()
  const cnSecret = (process.env.TURN_CN_SECRET || '').trim()
  if (!cloudflareFallback && isMainlandVisitor && cnTurnUrls.length && cnSecret) {
    const cred = turnCredentials(cnSecret, ttl, label)
    candidates.unshift({
      name: 'mainland',
      server: { urls: cnTurnUrls, username: cred.username, credential: cred.credential },
      expiry: cred.expiry,
    })
  }

  // ── 2. 托管服务（固定账号密码，或同样的 HMAC 约定）──
  const backupUrls = managedUrls()
  const backupSecret = (process.env.TURN_BACKUP_SECRET || '').trim()
  const backupUser = (process.env.TURN_BACKUP_USERNAME || '').trim()
  const backupCred = (process.env.TURN_BACKUP_CREDENTIAL || '').trim()
  if (!liveRequest && !cloudflareFallback && backupUrls.length) {
    if (backupSecret) {
      const cred = turnCredentials(backupSecret, ttl, label)
      candidates.push({
        name: 'managed',
        server: { urls: backupUrls, username: cred.username, credential: cred.credential },
        expiry: cred.expiry,
      })
    } else if (backupUser && backupCred) {
      // 固定账号密码：不会过期，所以不进 expiries
      candidates.push({
        name: 'managed',
        server: { urls: backupUrls, username: backupUser, credential: backupCred },
      })
    }
  }

  // ── 3. Cloudflare Realtime TURN ──
  if (cf?.turns?.length) {
    for (const t of cf.turns) {
      candidates.push({
        name: 'cloudflare',
        server: { urls: t.urls, username: t.username, credential: t.credential },
        expiry: cf.expiry,
      })
    }
  }

  /**
   * ⚠️ **安全阀：摘掉之后一路都不剩的话，照旧全发。**
   *
   * 探针是**从服务器**发出去的，所以它能可靠地判「坏」，判不了「全世界都到得了」。
   * 万一它把唯一一路误判死了，宁可发一条可能坏的中继，也不能让所有人退回纯 STUN
   * （只有 host/srflx 候选时，一到两成的玩家组合是**必然**连不通的）。
   * 这种时候 hasTurn 如实报 false —— 观众端据此把「网络之间没有通路」和「主播下播了」分开。
   */
  // 浏览器与源站到 TURN 的网络路径可能完全不同，不能用服务器探针替浏览器否决末级兜底。
  const downNames = new Set(
    cloudflareFallback ? [] : candidates.filter((c) => turnPathDown(c.name)).map((c) => c.name),
  )
  const kept = candidates.filter((c) => !downNames.has(c.name))
  // 普通 ICE 保留「探针全误判时照发」的安全阀；显式兜底时优先以浏览器可达性为准。
  const serving = kept.length ? kept : candidates
  const turnDropped = cloudflareFallback ? [] : kept.length ? [...downNames] : []

  for (const c of serving) {
    iceServers.push(c.server)
    if (c.expiry) expiries.push(c.expiry)
    if (!turnSources.includes(c.name)) turnSources.push(c.name)
  }

  // 顺手把「现在配到了哪几路」同步给探针（很便宜，改了 env 不用重启）。
  // **不 await** —— 这个接口在开局的关键路径上，一毫秒都不该为探活的簿记等。
  registerTurnProbeTargets({ includeCloudflare: !liveRequest }).catch(() => {})

  /**
   * 凭证会过期，别让 CDN / 浏览器缓存住。
   *
   * ⚠️ 光有 `Cache-Control` 不够。2026-09-07 线上实测：这个接口被前面那层缓存了
   * **13.7 小时**，发给所有人的都是十几个小时前签的凭证 —— 自建 coturn 的 username
   * 是 `<过期时间戳>:label`，过期即 401，那一路对所有人都废了，而 hasTurn 照报 true。
   * Cloudflare 的 "Cache Everything" 规则会盖掉源站的 `Cache-Control`，
   * 但它认这两个更高优先级的头（Cloudflare-CDN-Cache-Control > CDN-Cache-Control > Cache-Control）。
   *
   * 这只是第二道闸：**真正该做的是把 /api/ 排除出缓存规则**，
   * 而且 Edge TTL 被设成固定值时这几个头一样会被无视 —— 所以客户端那边还带了
   * 分钟桶参数兜底（见 src/services/netplay.ts 的 iceBucket）。
   */
  res.set('Cache-Control', 'no-store')
  res.set('CDN-Cache-Control', 'no-store')
  res.set('Cloudflare-CDN-Cache-Control', 'no-store')
  res.json({
    iceServers,
    /** 有没有当前档位可用的 TURN；普通 ICE 的安全阀可能仍保留被探针判死的地址，但这里如实报 false。 */
    hasTurn: kept.length > 0,
    /** 配了几路 TURN */
    turnCount: turnSources.length,
    /** 让直播端验证付费兜底确实到手，避免把普通 STUN 误当成 Cloudflare 已启用。 */
    fallback: cloudflareFallback ? 'cloudflare' : undefined,
    /** 分别是哪几路（self-hosted / managed / cloudflare）—— 自查用 */
    turnSources,
    /**
     * 探活把哪几路摘掉了。**这就是「自动切换」发生过的凭据** ——
     * 线上一 curl 就知道：`turnDropped: ["self-hosted"]` 意味着现在 CF 在扛全部中继流量。
     * 详细原因（错误码 + 该去查哪一行配置）在 GET /api/diag 的 turn 段里。
     */
    turnDropped,
    /** 每一路现在的状态：up / down / unknown（还没探过，一律按能用处理）*/
    turnHealth: turnHealthSnapshot(),
    /** 最早的凭证过期时间（unix 秒）；0 表示没有会过期的凭证，无需续期 */
    expiry: expiries.length ? Math.min(...expiries) : 0,
    /** 兜底凭证暂时不可用时，客户端短暂缓存后可重试；不把一次 CF 抖动记成永久无兜底。 */
    ...(cloudflareFallback && !turnSources.includes('cloudflare') ? { retryAt: Math.floor(Date.now() / 1000) + 30 } : {}),
    ttl,
  })
})
