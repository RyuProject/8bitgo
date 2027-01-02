import { Router } from 'express'
import { isLocalDevTelemetry } from '../local-dev-origin.js'
import { requireAbility, hasAbility, optionalUser, roleOfRequest } from '../auth.js'
import { invalidateContent } from '../content.js'
import { publicApi } from '../cache.js'
import { playIdentity } from '../playcount.js'
import { recordGamePlayer } from '../game-contributors.js'
import { gameApiToPartialRow, relationsInPatch, dateOnly, readI18nMap } from '../mappers.js'
import { isAdultByBirthDate } from '../../../shared/age.js'
import { gameSupportsNetplay, netplayModeFromInput } from '../../../shared/netplay-players.js'
import { query } from '../db.js'
import { attachRelations, writeDescriptionTranslation } from '../games-repo.js'
import { queueGameSearchPush } from '../search-push.js'
import { runGameAssetCleanup } from '../game-asset-cleanup.js'
import {
  listGames,
  getGameBySlug,
  getGameMediaBySlug,
  getGamesBySlugs,
  createGame,
  upsertGame,
  patchGame,
  deleteGame,
  recordPlay,
  platformCounts,
  genreCounts,
  developerCounts,
  suggestGames,
  searchFallback,
} from '../games-repo.js'
import { createGameMediaProxy } from '../game-media.js'
import { isTranslationProviderConfigured, translateGateOk, translatePlan } from '../translate.js'
import { gameDescriptionSource, renderField } from '../i18n-generate.js'
import { getVolcTranslationUsage } from '../translation-usage.js'
import { takeAnonymous } from '../rateLimit.js'
import { clientIpFrom, resolveCountry } from '../presence.js'
import { isSlowStartup, normalizeStartupEvent, normalizeStartupEventBatch, recordStartupEvent, recordStartupEvents } from '../startup-metrics.js'
import { DIAGNOSTIC_EVENTS, hasUsefulDiagnostics, recordStartupDiagnostics } from '../startup-diagnostics.js'
import { dosGameConfigError, mergeGamePatchForDosValidation } from '../dos-game-config.js'
import {
  createVolunteerGame,
  deleteVolunteerGame,
  getVolunteerGame,
  listVolunteerGames,
  patchVolunteerGame,
  saveVolunteerGame,
} from '../volunteer-libraries.js'

export const gamesRouter = Router()
const gameMediaProxy = createGameMediaProxy({ loadGameMedia: getGameMediaBySlug })

const truthy = (v) => v === '1' || v === 'true'

/** 429 的统一写法。带上 retryAfter，前端才知道要等多久 */
const tooMany = (res, retryAfter, msg = '请求太频繁了，请稍后再试') =>
  res.status(429).json({ error: msg, retryAfter })

/** 后端唯一索引才是全库判重依据；回冲突时顺带指出占用者，方便管理员改 slug 或直接编辑旧条目。 */
const duplicateGameSlugMessage = (slug, game) => {
  const title = String(game?.titleZh || game?.title || '').trim()
  return title
    ? `slug「${slug}」已被「${title}」占用，本次没有覆盖现有游戏。请修改 slug，或搜索并编辑该游戏。`
    : `slug「${slug}」已存在，本次没有覆盖现有游戏。请修改 slug，或搜索并编辑该游戏。`
}

/** 只记录重复键的表 / 索引名，不把标签等用户填写的值写进服务日志。 */
const duplicateKeyContext = (error) => {
  const table = /^\s*INSERT\s+INTO\s+`?(game_[a-z_]+)`?/i.exec(String(error?.sql ?? ''))?.[1] ?? null
  const fullKey = /for key ['`](.+?)['`]$/i.exec(String(error?.sqlMessage ?? ''))?.[1] ?? ''
  return { table, key: fullKey.split('.').pop() || null }
}

// 数据库里的布尔列走 mysql2，tinyint(1) 回来的是数字 1/0，不是字符串。
// 别用上面那个 truthy() —— 它只认查询串里的 '1'/'true'，套在数据行上会一律判 false。
export const dbFlag = (v) => v === 1 || v === true || v === '1'

/**
 * 联机开关与人数必须一起保存。页面和开房接口会安全降级脏数据，但后台若继续允许
 * `multiplayer=true, players=1` 入库，运营下一次编辑又会造出同一种“按钮可见却必失败”。
 */
export function netplayGameConfigError(game) {
  // 自动 / 强制关闭时人数由服务端推断或不生效，表单里那两个值不参与校验；街机永远是自动
  if (game?.platform === 'arcade' || game?.netplayMode === 'auto' || game?.netplayMode === 'off') return null
  if (!dbFlag(game?.multiplayer)) return null
  return gameSupportsNetplay(game.multiplayer, game.players)
    ? null
    : '启用联机时，最大玩家数至少要设置为 2'
}

/**
 * CHD 是 mame-current 的内容目录约定，不能让它被填到 FBNeo 或其它平台后静默失效。
 * 这道业务校验放在路由：mappers 只负责防御性地收紧 JSON 形状，不应猜游戏意图。
 */
export function arcadeMameDiskConfigError(game) {
  let disks = game?.arcadeMameDisks
  // mappers 也接受 JSON 字符串形式；不先解析，`"[…]"` 就能绕过下面的平台 / 核心校验照样入库
  if (typeof disks === 'string') {
    if (!disks.trim() || disks.trim() === 'null') return null
    try {
      disks = JSON.parse(disks)
    } catch {
      return 'MAME CHD 媒体盘配置不是合法 JSON'
    }
  }
  if (!Array.isArray(disks) || !disks.length) return null
  if (game?.platform !== 'arcade') return 'MAME CHD 媒体盘只能绑定到街机游戏'
  if (String(game?.core ?? '').trim().toLowerCase() !== 'mame-current') {
    return '绑定 MAME CHD 媒体盘时，模拟器核心必须选择 mame-current'
  }
  return null
}

/**
 * 游戏列表。
 *
 * 所有筛选、排序、分页都在数据库里做，返回的是**一页**数据：
 *   { items, total, page, pageSize, totalPages }
 *
 * v1 是无条件把整库返回、由浏览器过滤，上千款游戏时首屏要下载整个目录。
 *
 * ?all=1 返回全部（含已下架），需要管理员身份 —— 否则「下架」形同虚设，
 * 任何人 curl 一下就能看到你下架的游戏。
 */
gamesRouter.get('/', async (req, res, next) => {
  try {
    /*
      带 q 的那一路比翻页贵得多（分词 + 每词一条 UNION ALL 子查询），
      而它又是匿名的。search.js 已经把「一次查询最多几个词」封住了，
      这里再封住「一分钟最多查几次」—— 两道闸管的是两个不同的方向。
    */
    if (req.query.q) {
      const gate = takeAnonymous(req, 'games-search', { perIp: 90, global: 1800 })
      if (!gate.ok) return tooMany(res, gate.retryAfter)
    }
    const wantAll = req.query.all === '1'
    const wantOwnLibrary = req.query.library === 'mine'
    if (wantOwnLibrary) {
      const role = await roleOfRequest(req)
      if (role === 'volunteer') {
        const ownerId = String(req.user?.id ?? '')
        if (!ownerId) return res.status(403).json({ error: '志愿者独立库必须使用账号登录' })
        return res.json(await listVolunteerGames(ownerId, {
          platform: req.query.platform,
          status: req.query.status,
          home: req.query.home == null ? undefined : truthy(req.query.home),
          q: req.query.q,
          sort: req.query.sort,
          page: req.query.page,
          pageSize: req.query.pageSize,
          summary: req.query.summary === '1',
        }))
      }
      // 管理员的「我的库」就是主库；普通用户不能借这个参数看草稿。
      if (role !== 'admin') return res.status(403).json({ error: '需要游戏库编辑权限' })
    }
    if (wantAll && !(await hasAbility(req, 'content:edit'))) {
      return res.status(403).json({ error: '只有管理员能查看主游戏库的全部内容' })
    }
    const result = await listGames({
      platform: req.query.platform,
      genre: req.query.genre,
      romLanguage: req.query.romLanguage,
      players: req.query.players,
      developer: req.query.developer,
      multiplayer: truthy(req.query.multiplayer),
      coin: truthy(req.query.coin),
      q: req.query.q,
      sort: req.query.sort,
      page: req.query.page,
      pageSize: req.query.pageSize,
      includeHidden: wantAll,
      // 只有管理员视角才认这个（上架 / 下架），公开列表永远只给上架的
      status: wantAll ? req.query.status : undefined,
      // 后台「只看首页位」筛选。home=1 只看钦点的，home=0 只看没钦点的
      home: wantAll && req.query.home != null ? truthy(req.query.home) : undefined,
      // 后台表格只展示摘要；完整编辑资料由 /:slug 按需读取。
      card: wantAll,
    })
    // 只有公开视角能缓存：管理员视角带着身份，缓存下来等于把下架游戏发给所有人
    if (!wantAll) publicApi(res)
    res.json(result)
  } catch (e) {
    next(e)
  }
})

/**
 * 搜索框联想。
 *
 *   GET /api/games/suggest?q=塞尔&limit=8
 *
 * 刻意做得比 /api/games 轻：只回列表要显示的那几列，不带类型/标签/ROM，也不分页。
 * 用户每敲一个字就会调一次，多查一次关联表就是多一轮往返。
 * 注意要注册在 /:slug 之前，否则会被当成 slug 吃掉。
 */
gamesRouter.get('/suggest', async (req, res, next) => {
  try {
    /*
      用户每敲一个字就调一次，是整个站里调用最密的接口之一 —— 而它走的是和
      /api/games 同一套分词 + UNION ALL 子查询（见 search.js 的 MAX_TERMS）。
      不限流的话一个循环就能把这十条连接占满，SSR 和联机一起停摆。
      每 IP 每分钟 120 次对真人输入绰绰有余（一分钟打不了 120 个字还每个字都联想）。
    */
    const gate = takeAnonymous(req, 'suggest', { perIp: 120, global: 2400 })
    if (!gate.ok) return tooMany(res, gate.retryAfter)
    const items = await suggestGames(req.query.q, { limit: req.query.limit })
    publicApi(res)
    res.json({ items })
  } catch (e) {
    next(e)
  }
})

/**
 * 一个都没搜到时的补救。
 *
 *   GET /api/games/search-fallback?q=zeldaa
 *   → { suggestion: 'zelda', related: [...] }
 *
 * 单独一条接口而不是塞进 /api/games 的返回里：只有真搜不到时才需要，
 * 塞进去等于给每一次正常搜索都加两条查询。
 */
gamesRouter.get('/search-fallback', async (req, res, next) => {
  try {
    const gate = takeAnonymous(req, 'search-fallback', { perIp: 60, global: 1200 })
    if (!gate.ok) return tooMany(res, gate.retryAfter)
    const out = await searchFallback(req.query.q, { limit: req.query.limit })
    publicApi(res)
    res.json(out)
  } catch (e) {
    next(e)
  }
})

/**
 * 按一组 slug 批量取游戏，返回顺序与传入一致。
 *
 *   GET /api/games/by-slugs?slugs=contra,super-mario-bros
 *
 * 首页轮播、侧边栏「稍后玩」、联机房间卡片都是「我有几个 slug，要对应的游戏」，
 * 一个个查会打出一串请求，所以给一条批量的。下架的游戏不会返回。
 * 注意要注册在 /:slug 之前，否则会被当成 slug 吃掉。
 */
gamesRouter.get('/by-slugs', async (req, res, next) => {
  try {
    const slugs = String(req.query.slugs || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 60) // 挡住一次要几千个的请求
    if (!slugs.length) return res.json([])
    const games = (await getGamesBySlugs(slugs)).filter((g) => !g.hidden)
    publicApi(res)
    res.json(games)
  } catch (e) {
    next(e)
  }
})

/**
 * 随机一款上架游戏。
 *
 *   GET /api/games/random?exclude=<slug>
 *
 * v1 是把整库拉到浏览器再随机取下标；v2 不再全量加载，改成让数据库随机排一条。
 * ORDER BY RAND() 在几千行的量级上完全够用（一次全表扫 + 排序，毫秒级）；
 * 真到几十万行再换成「先随机取 id 区间」的做法。
 *
 * 「能不能在线运行」由前端的平台白名单决定，后端不认识那套配置，
 * 所以这里只保证是上架游戏，前端拿到后自己判断，不合适就再点一次。
 */
gamesRouter.get('/random', async (req, res, next) => {
  try {
    const gate = takeAnonymous(req, 'games-random', { perIp: 60, global: 600 })
    if (!gate.ok) return tooMany(res, gate.retryAfter)
    const exclude = String(req.query.exclude || '')
    /*
      ⚠️ 只随机出 id，再按主键把整行取回来 —— 不要写成
      `SELECT * FROM games ... ORDER BY RAND() LIMIT 1`。

      MySQL 的 ORDER BY 排的是**整行**：SELECT * 会把简介、ROM 配置这些长字段
      一起拖进排序缓冲（max_length_for_sort_data 一超就退化成双路排序，
      要为每一行多一次回表）。而这个接口是纯随机的，缓存不上，
      每点一次「随便玩玩」都要付一次全表排序。
      只排一个 bigint，代价降一个量级；第二句走主键，一次回表而已。
    */
    const picked = await query(
      'SELECT id FROM games WHERE hidden = 0 AND slug <> ? ORDER BY RAND() LIMIT 1',
      [exclude],
    )
    if (!picked.length) return res.status(404).json({ error: '还没有可玩的游戏' })
    const rows = await query('SELECT * FROM games WHERE id = ? LIMIT 1', [picked[0].id])
    if (!rows.length) return res.status(404).json({ error: '还没有可玩的游戏' })
    const [game] = await attachRelations(rows)
    res.json(game)
  } catch (e) {
    next(e)
  }
})

/** 各维度的数量统计（平台页 / 类型页 / 开发商页的列表） */
gamesRouter.get('/facets', async (_req, res, next) => {
  try {
    const [platforms, genres, developers] = await Promise.all([platformCounts(), genreCounts(), developerCounts()])
    publicApi(res)
    res.json({
      platforms: platforms.map((r) => ({ id: r.platform, count: Number(r.n) })),
      genres: genres.map((r) => ({ id: r.genre, count: Number(r.n) })),
      developers: developers.map((r) => ({
        name: r.developer,
        count: Number(r.n),
        // 代表作：该开发商游玩次数最高的一款，列表页拿它当封面
        // 后台填了就用自定义 logo，没填前台自己退回代表作封面
        logo: r.logo || undefined,
        description: r.description || undefined,
        descriptionEn: r.description_en || undefined,
        homepage: r.homepage || undefined,
        topGame: r.slug
          ? {
              slug: r.slug,
              title: r.title,
              titleZh: r.title_zh || undefined,
              titleI18n: readI18nMap(r.title_i18n),
              titleLocalized: readI18nMap(r.title_localized),
              icon: r.icon,
              cover: r.cover || undefined,
              platform: r.platform,
            }
          : undefined,
      })),
    })
  } catch (e) {
    next(e)
  }
})

/**
 * COEP 隔离页不能直接显示没有 CORP/CORS 头的第三方封面与视频。
 * 目标地址只从 games 表读取，客户端不能把这个接口变成任意 URL 代理。
 */
gamesRouter.get('/:slug/media/:kind', gameMediaProxy)

/**
 * 游玩前实时确认：这款游戏是不是成人游戏，以及**这个人**现在能不能玩。
 *
 * 游戏详情 HTML 和公开内容接口会经过 Cloudflare 缓存；后台刚勾选“成人游戏”时，旧详情页
 * 可能还会存活几分钟。这个极小的接口故意不套 publicApi()，让播放器每次挂载前都直接确认
 * 数据库里的当前值，避免缓存窗口成为绕过年龄门的路径。
 *
 * 成人游戏的放行条件由这里统一给出（前端只画结论，不自己算）：
 *   - 没登录                       -> allowed: false, reason: 'login'
 *   - 登录了、账号上没记出生日期     -> allowed: false, reason: 'birthDate'
 *   - 记了出生日期、未满 18          -> allowed: false, reason: 'underage'
 *   - 年满 18                       -> allowed: true
 * 非成人游戏一律 allowed: true。`adult` 字段保留 —— 旧前端产物只认它。
 *
 * 用 optionalUser 而不是 requireUser：非成人游戏游客也要能问，而且失效的令牌
 * 在这里只该被当成「没登录」，不该让整个播放器报错。
 *
 * ⚠️ optionalUser **不查 status**（它只比对 token_version），所以封禁要在这里自己挡：
 * 被封的账号手里那张令牌还没过期，不挡的话他照样拿到 allowed:true 进成人游戏，
 * 而同一件事在 live.js（adultLiveAccessError）、ratings.js、comments.js 都是挡了的。
 * 这里按「没登录」处理而不是单独回一个 reason —— 年龄门本来只有三种未通过原因，
 * 多一种要前端八种语言各加一句文案，而封禁账号需要的结论就是「不能进」。
 */
/**
 * 下架游戏只对有内容审核权限的管理员开放私密试玩；公开游戏不必再查一次角色。
 */
export function canAccessHiddenGame(hidden, canEdit) {
  return !hidden || canEdit === true
}

gamesRouter.get('/:slug/access', optionalUser, async (req, res, next) => {
  try {
    const rows = await query('SELECT adult, hidden FROM games WHERE slug = ? LIMIT 1', [req.params.slug])
    const game = rows[0]
    if (!game) return res.status(404).json({ error: '游戏不存在' })
    const hidden = dbFlag(game.hidden)
    const canEditHidden = hidden ? await hasAbility(req, 'content:edit') : false
    if (!canAccessHiddenGame(hidden, canEditHidden)) return res.status(404).json({ error: '游戏不存在' })
    const user = req.user?.status === 'banned' ? undefined : req.user
    res.setHeader('Cache-Control', 'no-store')
    res.json(adultAccessVerdict(dbFlag(game.adult), user))
  } catch (e) {
    next(e)
  }
})

/**
 * 成人游戏的放行判定。抽成纯函数是为了让 scripts/test-age-gate.mjs 不连库就能把四种情形跑一遍。
 * @param {boolean} adult   这款游戏是不是成人游戏
 * @param {object|undefined} user  users 表的一行；未登录为空
 */
export function adultAccessVerdict(adult, user) {
  if (!adult) return { adult: false, allowed: true, reason: null }
  if (!user) return { adult: true, allowed: false, reason: 'login' }
  const birthDate = user.birth_date ? dateOnly(user.birth_date) : null
  if (!birthDate) return { adult: true, allowed: false, reason: 'birthDate' }
  if (!isAdultByBirthDate(birthDate)) return { adult: true, allowed: false, reason: 'underage' }
  return { adult: true, allowed: true, reason: null }
}

/**
 * 记录一次真实游玩。前端在模拟器真的跑起来（onReady）时调用。
 *
 * 一个人对一款游戏只算一次：登录了按账号去重，没登录按 IP 去重
 * （身份怎么定、为什么这么定，见 playcount.js 开头）。
 *
 * 用 optionalUser 而不是 requireUser —— 游客也能玩、也要算数，
 * 只是带了 token 的时候顺手认出是谁，好让同一个人换设备不重复计数。
 *
 * 刻意**不**调 invalidateContent()：游玩上报是高频写，每次都清 SSR 缓存
 * 等于把缓存关掉；次数本来就允许有一个 TTL 的延迟。
 *
 * 注意这条要注册在 /:slug 之前，否则 'xxx/play' 会被当成 slug 吃掉。
 */
gamesRouter.post('/:slug/play', optionalUser, async (req, res, next) => {
  try {
    /*
      recordPlay 是 INSERT IGNORE + UPDATE games SET plays = plays+1 两次写，
      而这条路由**匿名**且原来是零限流 —— 一个循环脚本就能持续占住连接池。
      正常玩家一分钟点不了 30 次「开始游戏」（每次都要重新加载模拟器），
      给到每 IP 每分钟 60 次留足余量。
    */
    const gate = takeAnonymous(req, 'play', { perIp: 60, global: 1800 })
    if (!gate.ok) return tooMany(res, gate.retryAfter)
    const who = playIdentity(req)
    // 既没登录、又拿不到任何 IP：宁可不记，也不要把这类请求全塞进同一个身份里
    if (!who) return res.json({ ok: true, counted: false })
    const counted = await recordPlay(req.params.slug, who.kind, who.identity)
    // 登录玩家另记进详情页「贡献者」的头像名单（去重计数仍以 game_plays 为准）
    if (req.user?.id) await recordGamePlayer(req.params.slug, req.user.id)
    res.json({ ok: true, counted })
  } catch (e) {
    next(e)
  }
})

/**
 * 第一方启动漏斗。它与 /play 的永久去重计数分开：这里关心的是每一次启动到底卡在哪，
 * 所以同一玩家今天启动十次就应当保留十次，但同一阶段的网络重放仍由唯一键挡掉。
 *
 * 地区只信服务端看到的连接信息，不接收前端上报；库里也不保存 IP。
 */
gamesRouter.post('/:slug/startup', async (req, res, next) => {
  try {
    // 回成功而不是报错：前端把非 2xx 当成断网，会一直允许重投。
    if (isLocalDevTelemetry(req.headers)) return res.json({ ok: true, recorded: false })
    const gate = takeAnonymous(req, 'startup-funnel', { perIp: 360, global: 12_000 })
    if (!gate.ok) return tooMany(res, gate.retryAfter)
    if (Array.isArray(req.body?.events)) {
      let normalizedEvents
      try {
        normalizedEvents = normalizeStartupEventBatch(req.body.events)
      } catch (error) {
        return res.status(400).json({ error: error instanceof Error ? error.message : '启动事件格式不正确' })
      }
      const ip = clientIpFrom(req.socket?.remoteAddress, req.headers)
      const result = await recordStartupEvents(req.params.slug, normalizedEvents, resolveCountry(ip, req.headers) || 'XX')
      if (!result.accepted) return res.status(404).json({ error: '游戏不存在' })
      return res.json({ ok: true, recorded: result.recordedCount > 0, recordedCount: result.recordedCount })
    }
    let normalized
    try {
      normalized = normalizeStartupEvent(req.body)
    } catch (error) {
      return res.status(400).json({ error: error instanceof Error ? error.message : '启动事件格式不正确' })
    }
    const ip = clientIpFrom(req.socket?.remoteAddress, req.headers)
    const result = await recordStartupEvent(req.params.slug, normalized, resolveCountry(ip, req.headers) || 'XX')
    if (!result.accepted) return res.status(404).json({ error: '游戏不存在' })
    // 失败 / 超时 / 慢启动附带完整现场；缺包、无效包或完整包限流时留一份不含浏览器环境的摘要，
    // 避免漏斗有失败、后台却没有任何可排查记录。摘要限流更严，攻击者不能借兜底放大写库量。
    if (result.recorded && DIAGNOSTIC_EVENTS.has(result.event.event)) {
      const rawDiagnostics = req.body?.diagnostics
      const usefulDiagnostics = hasUsefulDiagnostics(rawDiagnostics)
      const fullAllowed = usefulDiagnostics
        && takeAnonymous(req, 'startup-diagnostics', { perIp: 6, global: 120 }).ok
      let saved = false
      if (fullAllowed) {
        saved = await recordStartupDiagnostics(req.params.slug, result.event, rawDiagnostics, {
          country: result.country,
          userAgent: req.headers['user-agent'],
        })
      }
      if (!saved && takeAnonymous(req, 'startup-diagnostic-summary', { perIp: 12, global: 240 }).ok) {
        const summaryNote = !rawDiagnostics ? 'missing'
          : !usefulDiagnostics ? 'invalid'
            : fullAllowed ? 'save_failed' : 'limited'
        await recordStartupDiagnostics(req.params.slug, result.event, null, {
          country: result.country,
          userAgent: req.headers['user-agent'],
          summaryNote,
        })
      }
    }
    if (isSlowStartup(result.event)) {
      console.warn('[startup] 启动超过 60 秒', {
        slug: req.params.slug,
        runtime: result.event.runtime || 'unknown',
        platform: result.event.platform || 'unknown',
        country: result.country,
        elapsedMs: result.event.elapsedMs,
      })
    }
    res.json({ ok: true, recorded: result.recorded })
  } catch (e) {
    next(e)
  }
})

gamesRouter.get('/:slug', async (req, res, next) => {
  try {
    if (req.query.library === 'mine') {
      const role = await roleOfRequest(req)
      if (role === 'volunteer') {
        const ownerId = String(req.user?.id ?? '')
        if (!ownerId) return res.status(403).json({ error: '志愿者独立库必须使用账号登录' })
        const personal = await getVolunteerGame(ownerId, req.params.slug)
        if (!personal) return res.status(404).json({ error: '你的游戏库里没有这款游戏' })
        return res.json(personal)
      }
      if (role !== 'admin') return res.status(403).json({ error: '需要游戏库编辑权限' })
    }
    const game = await getGameBySlug(req.params.slug)
    if (!game) return res.status(404).json({ error: '游戏不存在' })
    // 已下架的主库内容只给管理员；志愿者的权限只覆盖个人库，不能借详情接口看主库草稿。
    if (game.hidden && !(await hasAbility(req, 'content:edit'))) {
      return res.status(404).json({ error: '游戏不存在' })
    }
    if (!game.hidden) publicApi(res)
    res.json(game)
  } catch (e) {
    next(e)
  }
})

/**
 * 按需把游戏简介翻成当前 UI 语言，并缓存到 description_i18n。
 *
 *   POST /api/games/:slug/translate-description
 *   Content-Type: application/json
 *   { "lang": "es" }                        ← 站点语言代码，详 src/config/languages.ts
 *   → 200 { lang: "es", text: "...", cached: bool }
 *   → 400 { error: "语言 es 不需要翻译" }    ← passthrough（zh-Hans / en）
 *   → 400 { error: "不支持的目标语言：xx" }
 *   → 400 { error: "游戏没有简介可翻译" }
 *   → 404 { error: "游戏不存在" }
 *   → 502 { error: "翻译失败：…" }           ← 火山 API 报错
 *   → 503 { error: "翻译服务未配置（缺 VOLC_AK / VOLC_SK）" }
 *
 * 不要求登录：翻译是公开内容，每款游戏每种语言在缓存命中后只调一次，
 * 把这条功能拦在登录门后没收益（反而把不登录的访客挡在门外）。
 *
 * 必须注册在 /:slug 之前 —— Express 按声明顺序匹配，
 * "kof97/translate-description" 真有这种 slug 的话会被当成游戏查询。
 */
gamesRouter.post('/:slug/translate-description', async (req, res, next) => {
  try {
    // 同 posts 的 translate：不需要登录 + 使用共享翻译上游，必须限流。见 rateLimit.js
    if (!translateGateOk(req, res)) return
    const lang = String(req.body?.lang ?? '').trim()

    // ⚠️ 顺序变了（2026-09-07）：**先取游戏、再算计划**。
    // 计划要知道源文是哪种语言（有 description_en 就是英文，没有就是中文），
    // 而那要先把游戏读出来才知道 —— 见 translate.js 里 translatePlan 的注释。
    // 用「游戏不存在」涵盖简介空着的情况 —— 没东西好翻，
    // 让前端按"按钮可点但报失败"反而是把诊断难度推给访客。
    const game = await getGameBySlug(req.params.slug)
    if (!game) return res.status(404).json({ error: '游戏不存在' })
    // 下架游戏对匿名访客必须和不存在一样：否则这条接口能读出下架游戏的简介、探测隐藏 slug
    // （posts 的 translate 已经修过同一个问题，见 posts.js）
    if (game.hidden && !(await hasAbility(req, 'content:edit'))) {
      return res.status(404).json({ error: '游戏不存在' })
    }

    // 源文按目标语言挑：繁体优先中文原文（本地 OpenCC，不需要密钥），
    // 其余语言优先英文简介。见 i18n-generate.js 的注释
    const source = gameDescriptionSource(game, lang)
    if (!source) return res.status(400).json({ error: '游戏没有简介可翻译' })

    const plan = translatePlan(lang, source.lang)
    if (!plan) return res.status(400).json({ error: `不支持的目标语言：${lang}` })
    if (plan.passthrough) return res.status(400).json({ error: `语言 ${lang} 不需要翻译` })
    // 繁体走本地 OpenCC，不需要 AK/SK —— 这道闸只拦真的要出网的那一路，
    // 否则没配火山密钥的部署连简繁转换都做不了。
    if (!plan.convert && !isTranslationProviderConfigured()) {
      return res.status(503).json({ error: '翻译服务未配置（请检查 MyMemory / Lingva 服务地址）' })
    }

      // 已经缓存就直返回 —— 同款游戏同语言第二次之后都不再请求上游翻译，
    // 这是这套设计的核心防刷：成本 = N 种语言各一次。
    if (game.descriptionI18n?.[lang]) {
      return res.json({ lang, text: game.descriptionI18n[lang], cached: true })
    }

    let translated
    try {
      translated = await renderField(source.text, plan)
    } catch (e) {
      // 火山那边的错误码透传：AuthFailure / SignatureDoesNotMatch 是 AK/SK 错，
      // LimitExceeded 是 QPS 超限，QuotaExceeded 是欠费。
      // 这些都是上游服务问题，给 502（"翻译服务暂时不可用"）而不是 500，
      // 客户端的视图是「点完显示失败提示」，不该看到内部错误码
      // OPENCC_MISSING（繁体那一路没装 opencc-js）也落在这里 —— 对访客来说
      // 「这个功能现在用不了」是同一件事，错误文案已经把原因写在 message 里了。
      console.error('[translate] 生成译文失败：', e?.code, e?.message)
      return res.status(502).json({ error: `翻译失败：${e?.message || '未知错误'}` })
    }

    // 写库失败也得先把译文回给前端：UI 已经更新了，DB 写失败只是下次还得再请求上游。
    // 不能让用户点完了界面上不变还得翻个网络错误。
    // 写入带上翻译时的源文做条件：翻译期间后台改了简介（会清空 i18n），旧源文的译文不能再写回去。
    let written = false
    try {
      written = await writeDescriptionTranslation(req.params.slug, lang, translated, {
        description: game.description,
        descriptionEn: game.descriptionEn,
      })
    } catch (e) {
      console.error('[translate] 写 description_i18n 失败：', e?.message)
    }

    // 简介变了 —— 详情页是 SSR，缓存要刷；没写进去就不清，免得匿名请求随手清全站缓存。
    if (written) invalidateContent()

    res.json({ lang, text: translated, cached: false })
  } catch (e) {
    next(e)
  }
})

/**
 * 后台按需把英文简介翻成某个 ROM 语言，只把译文返回给表单，不写入自动翻译缓存。
 * 单独设管理员权限，避免匿名玩家借此消耗火山额度；slug 可以是尚未保存的新游戏。
 */
gamesRouter.post('/:slug/translate-description-preview', requireAbility('games:edit'), async (req, res, next) => {
  try {
    if (!translateGateOk(req, res)) return
    const lang = String(req.body?.lang ?? '').trim()
    const sourceText = String(req.body?.sourceText ?? '').trim()
    if (!sourceText) return res.status(400).json({ error: '请先填写英文简介' })
    if (sourceText.length > 4000) return res.status(400).json({ error: '英文简介不能超过 4000 个字符' })

    // 后台这条路径明确固定英文为源文；不能复用玩家端“繁体优先取中文”的自动翻译逻辑。
    const plan = translatePlan(lang, 'en')
    if (!plan) return res.status(400).json({ error: `暂不支持翻译成：${lang || '（空语言）'}` })
    if (plan.passthrough) return res.status(400).json({ error: `语言 ${lang} 与英文源文相同，无需翻译` })
    if (!isTranslationProviderConfigured()) {
      return res.status(503).json({ error: '翻译服务未配置（请检查 MyMemory / Lingva 服务地址）' })
    }

    let translated
    const providers = new Set()
    try {
      translated = await renderField(sourceText, plan, { onProvider: (provider) => providers.add(provider) })
    } catch (e) {
      console.error('[translate] 后台生成简介译文失败：', e?.code, e?.message)
      return res.status(502).json({ error: `翻译失败：${e?.message || '火山翻译暂时不可用'}` })
    }
    if (!translated.trim()) return res.status(502).json({ error: '翻译服务没有返回有效译文' })
    // 刻意不写 description_i18n、不刷新公开页缓存：管理员确认并保存游戏后才成为正式简介。
    let volcUsage = null
    try {
      volcUsage = await getVolcTranslationUsage()
    } catch (e) {
      console.error('[translate] 读取火山字符用量失败：', e?.message)
    }
    const provider = providers.size > 1 ? 'mixed' : [...providers][0] || 'unknown'
    return res.json({ lang, text: translated, provider, volcUsage })
  } catch (e) {
    next(e)
  }
})

/** 新增 / 整体覆盖一款游戏（后台）。主表与三张关联表在同一个事务里。 */
gamesRouter.put('/:slug', requireAbility('games:edit'), async (req, res, next) => {
  try {
    const slug = String(req.params.slug)
    const createOnly = req.query.create === '1'
    if (createOnly && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
      return res.status(400).json({ error: 'slug 只能使用小写字母、数字和连字符' })
    }
    if (slug.length > 120) return res.status(400).json({ error: 'slug 不能超过 120 个字符' })
    if (typeof req.body?.title !== 'string' || !req.body.title.trim()) return res.status(400).json({ error: '请填写英文标题' })
    if (typeof req.body?.platform !== 'string' || !req.body.platform.trim()) return res.status(400).json({ error: '请选择游戏平台' })
    const netplayError = netplayGameConfigError(req.body)
    if (netplayError) return res.status(400).json({ error: netplayError })
    const dosError = dosGameConfigError(req.body)
    if (dosError) return res.status(400).json({ error: dosError })
    const mameDiskError = arcadeMameDiskConfigError(req.body)
    if (mameDiskError) return res.status(400).json({ error: mameDiskError })
    if (req.staffRole === 'volunteer') {
      const ownerId = String(req.user?.id ?? '')
      if (!ownerId) return res.status(403).json({ error: '志愿者独立库必须使用账号登录' })
      try {
        const saved = createOnly
          ? await createVolunteerGame(ownerId, slug, req.body)
          : await saveVolunteerGame(ownerId, slug, req.body)
        return res.status(createOnly ? 201 : 200).json(saved)
      } catch (error) {
        if (createOnly && error?.code === 'ER_DUP_ENTRY') {
          const existing = await getVolunteerGame(ownerId, slug)
          if (existing) return res.status(409).json({ error: duplicateGameSlugMessage(slug, existing) })
        }
        throw error
      }
    }
    try {
      // 有账号的后台成员才有 id（管理员口令登录没有）：新建记为发布人、改动的 ROM 语言槽记为维护人
      const actorId = req.user?.id ? String(req.user.id) : null
      if (createOnly) await createGame(slug, req.body, actorId)
      else await upsertGame(slug, req.body, actorId)
    } catch (error) {
      if (createOnly && error?.code === 'ER_DUP_ENTRY') {
        const existing = await getGameBySlug(slug)
        if (existing) return res.status(409).json({ error: duplicateGameSlugMessage(slug, existing) })
        const duplicate = duplicateKeyContext(error)
        // createGame 的唯一键冲突也可能来自类型 / 标签 / ROM 关联表。
        // 只有查到同 slug 的游戏才报 409；否则把真实失败交给错误处理中间件，免得误导管理员改 slug。
        console.error('[games] 新增游戏遇到非 slug 重复键：', duplicate)
        if (duplicate.table === 'game_roms') {
          return res.status(400).json({ error: 'ROM 语言槽重复（语言代码大小写不同也视为重复），请合并后再保存。' })
        }
      }
      throw error
    }
    // INSERT / UPDATE 已在 games-repo 事务中提交；后续回读、缓存清理或搜索推送失败不能
    // 把成功写入伪装成失败，否则客户端重试新建会撞唯一索引，误以为游戏一直没建成。
    try {
      invalidateContent()
    } catch (error) {
      console.error('[games] 保存后清理页面缓存失败：', error?.message || error)
    }
    let saved
    try {
      saved = await getGameBySlug(slug)
    } catch (error) {
      console.error('[games] 保存后回读游戏失败，改用已提交的请求内容响应：', error?.message || error)
    }
    // 主表与关联表已经一起提交；在回读暂时不可用时回显本次已写入的资料，避免诱发重复 INSERT。
    if (!saved) saved = { ...req.body, slug }
    try {
      queueGameSearchPush(saved)
    } catch (error) {
      console.error('[games] 保存后加入搜索推送队列失败：', error?.message || error)
    }
    res.status(createOnly ? 201 : 200).json(saved)
  } catch (e) {
    next(e)
  }
})

/**
 * 局部更新（切换上下架、绑定 ROM …）。
 * 只写请求里带到的列 —— 整行回写会把 plays 之类的值按旧数据盖回去。
 */
gamesRouter.patch('/:slug', requireAbility('games:edit'), async (req, res, next) => {
  try {
    const slug = String(req.params.slug)
    if (req.staffRole === 'volunteer') {
      const ownerId = String(req.user?.id ?? '')
      if (!ownerId) return res.status(403).json({ error: '志愿者独立库必须使用账号登录' })
      const current = await getVolunteerGame(ownerId, slug)
      if (!current) return res.status(404).json({ error: '你的游戏库里没有这款游戏' })
      const candidate = mergeGamePatchForDosValidation(current, req.body)
      const netplayError = netplayGameConfigError(candidate)
      if (netplayError) return res.status(400).json({ error: netplayError })
      const dosError = dosGameConfigError(candidate)
      if (dosError) return res.status(400).json({ error: dosError })
      const mameDiskError = arcadeMameDiskConfigError(candidate)
      if (mameDiskError) return res.status(400).json({ error: mameDiskError })
      return res.json(await patchVolunteerGame(ownerId, slug, req.body))
    }
    const current = await getGameBySlug(slug)
    if (!current) return res.status(404).json({ error: '游戏不存在' })
    if (Object.hasOwn(req.body ?? {}, 'title') && (typeof req.body.title !== 'string' || !req.body.title.trim())) {
      return res.status(400).json({ error: '英文标题不能为空' })
    }
    if (Object.hasOwn(req.body ?? {}, 'platform') && (typeof req.body.platform !== 'string' || !req.body.platform.trim())) {
      return res.status(400).json({ error: '游戏平台不能为空' })
    }
    const candidate = mergeGamePatchForDosValidation(current, req.body)
    const netplayError = netplayGameConfigError(candidate)
    if (netplayError) return res.status(400).json({ error: netplayError })
    const dosError = dosGameConfigError(candidate)
    if (dosError) return res.status(400).json({ error: dosError })
    const mameDiskError = arcadeMameDiskConfigError(candidate)
    if (mameDiskError) return res.status(400).json({ error: mameDiskError })
    const patchRow = gameApiToPartialRow(req.body)
    const relations = relationsInPatch(req.body)
    if (!Object.keys(patchRow).length && !relations.genres && !relations.tags && !relations.roms && !netplayModeFromInput(req.body)) {
      return res.status(400).json({ error: '没有可更新的字段' })
    }
    const id = await patchGame(slug, patchRow, relations, req.body, req.user?.id ? String(req.user.id) : null)
    if (!id) return res.status(404).json({ error: '游戏不存在' })
    try {
      invalidateContent()
    } catch (error) {
      console.error('[games] 保存后清理内容缓存失败：', error?.message || error)
    }
    // 数据库事务已经提交；读回 / 缓存 / 搜索队列故障不能让客户端误以为保存失败，
    // 否则后台重试会覆盖其他管理员刚完成的编辑。
    let saved = candidate
    try {
      saved = await getGameBySlug(slug) ?? candidate
    } catch (error) {
      console.error('[games] 保存后回读失败，返回本次提交内容：', error?.message || error)
    }
    try {
      queueGameSearchPush(saved)
    } catch (error) {
      console.error('[games] 保存后加入搜索推送队列失败：', error?.message || error)
    }
    res.json(saved)
  } catch (e) {
    next(e)
  }
})

/**
 * 删除游戏。类型 / 标签 / ROM 绑定、收藏、最近游玩都有外键级联，
 * 数据库自己会清干净 —— v1 里这些孤儿行要靠应用层记得去删。
 *
 * R2 里的 ROM / 封面 / 视频文件不会被删除（可能被多款游戏共用），
 * 需要清理请到「后台 → ROM 存储」里手动删。
 */
gamesRouter.delete('/:slug', requireAbility('games:edit'), async (req, res, next) => {
  try {
    if (req.staffRole === 'volunteer') {
      const ownerId = String(req.user?.id ?? '')
      if (!ownerId) return res.status(403).json({ error: '志愿者独立库必须使用账号登录' })
      if (!(await deleteVolunteerGame(ownerId, req.params.slug))) {
        return res.status(404).json({ error: '你的游戏库里没有这款游戏' })
      }
      void runGameAssetCleanup().catch(error => console.warn('[game-assets] 启动清理失败：', error?.message || error))
      return res.json({ ok: true })
    }
    // 删除前先保留平台 / 类型，删除后除了详情 404，聚合页的内容和数量也发生了变化。
    const previous = await getGameBySlug(req.params.slug)
    if (!(await deleteGame(req.params.slug))) return res.status(404).json({ error: '游戏不存在' })
    // 清理失败不影响已提交的删除，队列会在服务重启后继续重试。
    void runGameAssetCleanup().catch(error => console.warn('[game-assets] 启动清理失败：', error?.message || error))
    try {
      invalidateContent()
    } catch (error) {
      console.error('[games] 删除后清理内容缓存失败：', error?.message || error)
    }
    try {
      queueGameSearchPush(previous)
    } catch (error) {
      console.error('[games] 删除后加入搜索推送队列失败：', error?.message || error)
    }
    res.json({ ok: true })
  } catch (e) {
    next(e)
  }
})
