/**
 * SSR 的取数层（schema v2）。
 *
 * v1 是「把整个游戏库和全部文章查出来，塞进每一个页面的 HTML」。91 款时无所谓，
 * 上千款时每次打开首页都要下载整个目录 —— 首屏体积和内存都会失控。
 *
 * v2 改成**按路由取数**：每个页面只查自己要渲染的那部分，
 * 注入 HTML 的也只有这部分。首页几十条、列表页一页、详情页一款 + 相关推荐。
 *
 * 仍然保留一层短缓存（SSR_CACHE_MS，默认 60 秒），但缓存的是「每个路由的结果」
 * 而不是整个库，且带容量上限，不会被爬虫翻页翻到内存爆掉。
 */
import { listGames, listHomePicks, randomGameCards, getGameBySlug, getGameCardsByIds, platformCounts, genreCounts, developerCounts, verifiedFlashGameCount, filteredGameFacetCounts, romLanguageCounts } from './games-repo.js'
import { getPublicCollectionDetail, homeCollections, listPublicCollections } from './routes/collections.js'
import { query } from './db.js'
import { readI18nMap } from './mappers.js'
import { attachPostTags } from './routes/posts.js'
import { listPublicFriendLinks } from './friend-links.js'
import { loadVisibleNotice } from './site-notice.js'
import { isolatedRuntimeRoute } from '../../shared/isolated-runtime-platforms.js'
import { schedulePurge } from './edge-purge.js'
import { clearGameRoomPolicyCache } from './netplay-game-policy.js'
import { loadGameContributors } from './game-contributors.js'
import { listPublicScoreBoards } from './routes/scores.js'
import { WASM_FREE_GAME_SLUGS, WASM_FREE_PLATFORM_IDS } from '../../shared/wasm-free-platforms.js'
import { SITE_LANGUAGES } from '../../shared/site-languages.js'
import { ENABLED_PLATFORM_IDS } from '../../shared/site-taxonomy.js'

const TTL = Number(process.env.SSR_CACHE_MS || 60_000)
/** 缓存最多存多少个路由的结果 */
const MAX_ENTRIES = Number(process.env.SSR_CACHE_MAX || 500)

/** key -> { at, generation, data } */
const cache = new Map()
const inflight = new Map()
/**
 * 缓存代数。后台写数据时 +1；正在飞的那次查询回来时如果代数变了，
 * 说明它读到的是写库**之前**的数据，直接丢弃不写进缓存 ——
 * 否则后台明明改完了，前台还会拿旧数据顶满一个 TTL。
 */
let generation = 0

export function invalidateContent() {
  generation += 1
  cache.clear()
  // 后台写入后，新请求不能复用写入前还在飞的旧查询；否则首个访客仍会看到旧数据。
  inflight.clear()
  // 联机开房的人数 / 下架判断也有 30 秒缓存，后台改了游戏要立刻生效
  clearGameRoomPolicyCache()
  // 进程内缓存清了，边缘上的 HTML 也要清（长缓存靠它才不会一天内都是旧的）
  schedulePurge()
}

/**
 * 一次查询最多允许飞多久。
 *
 * ⚠️ 没有这条，inflight 就是**永久挂起**的入口：db.js 只设了 connectTimeout，
 * 没有查询超时，一条被锁等待 / 半死连接卡住的 SQL 会让那个 promise 永远不落定。
 * 而 inflight 唯一的删除条件是「loader 自己落定」，cache 里又没有这一条 ——
 * 于是之后每一个打这个 key 的请求（首页就是 `'home'`）都复用那个永不落定的
 * promise，整站 SSR 对一个路由永久挂起，且没有任何报错。
 *
 * 超过这个时间就当作那次查询已经没意义了，丢掉记录、让下一个请求重新发起。
 * 旧查询真的回来时也不能写坏缓存 —— 缓存写入还要确认它仍是当前共享查询。
 */
const INFLIGHT_MAX_MS = Number(process.env.SSR_INFLIGHT_MAX_MS || 15_000)

export async function cached(key, loader) {
  const hit = cache.get(key)
  if (hit && hit.generation === generation && Date.now() - hit.at < TTL) {
    // 命中后挪到队尾（LRU）：淘汰按插入顺序，不刷新的话爬虫扫一遍长尾游戏页
    // 就会把首页、平台列表这些最热的 key 先挤出去。
    cache.delete(key)
    cache.set(key, hit)
    return hit.data
  }
  const flying = inflight.get(key)
  if (flying) {
    // 挂太久的那次不再复用：宁可多发一次查询，也不要让整个路由永久挂起
    if (Date.now() - flying.at < INFLIGHT_MAX_MS) return flying.p
    inflight.delete(key)
  }
  const startedAt = generation
  const p = loader()
    .then((data) => {
      // 超时后同一个 key 可能已重新发起查询。旧查询即使终于返回，也不能
      // 把新查询的结果覆盖回缓存；代数只在后台写入时变化，挡不住这类超时竞态。
      if (startedAt === generation && inflight.get(key)?.p === p) {
        // 超量就丢掉最早写入的那批（Map 按插入顺序迭代）
        if (cache.size >= MAX_ENTRIES) {
          for (const k of cache.keys()) {
            cache.delete(k)
            if (cache.size < MAX_ENTRIES) break
          }
        }
        cache.set(key, { at: Date.now(), generation, data })
      }
      return data
    })
    .finally(() => {
      // 旧查询若晚于新查询完成，不能把新查询的共享记录误删。
      const cur = inflight.get(key)
      if (cur && cur.p === p) inflight.delete(key)
    })
  inflight.set(key, { p, at: Date.now() })
  return p
}

/** 首页要用到的几组列表。数量刻意压得很小 —— 首屏只需要这些。 */
const HOME_SIZE = 12
/**
 * 首页「最多人玩」那一栏最多取 12 款，供桌面 6 列 × 2 行使用；窄屏由前端按列数少显示几款。
 * 必须 ≤ HOME_SIZE —— 它是从那次查询的结果里切出来的，不另跑一次 SQL。
 */
const HOT_SIZE = 12

/** 首页「分类网格」下面那几栏各列几款游戏 */
const GENRE_COLUMNS = ['action', 'adventure', 'rpg', 'puzzle']

/** 分数榜只回传卡片字段，避免详情页的 ROM 与运行配置挤进首页 JSON。 */
async function loadScoreBoardCards(platforms, gameSlugs, limit) {
  const boards = await listPublicScoreBoards({ platforms, gameSlugs, limit })
  if (!boards.length) return []
  const cards = await getGameCardsByIds(boards.map((board) => board.gameId))
  const gameById = new Map(cards.map(({ id, game }) => [String(id), game]))
  return boards.flatMap(({ gameId, gameSlug, entries }) => {
    const game = gameById.get(String(gameId))
    return game && game.slug === gameSlug ? [{ game, entries }] : []
  })
}

async function loadHome(platforms, gameSlugs) {
  const [picks, popular, heroGames, newest, multiplayer, facets, collectionData, friendLinks, notice, scoreBoards, ...samples] = await Promise.all([
    // 首页第一栏：后台钦点的优先
    listHomePicks(HOME_SIZE, platforms, gameSlugs),
    listGames({ sort: 'popular', pageSize: HOME_SIZE, card: true, platforms, gameSlugs }),
    // 顶部横幅必须从全站公开目录随机抽样；不能复用 popular，因为有精选时它会变成站长手选名单。
    randomGameCards({ limit: 8, platforms, gameSlugs }),
    listGames({ sort: 'newest', pageSize: HOME_SIZE, card: true, platforms, gameSlugs }),
    listGames({ multiplayer: true, sort: 'popular', pageSize: HOME_SIZE, card: true, platforms, gameSlugs }),
    loadFacets({ platforms, gameSlugs }),
    // 合集：首页会随机展示 4 个，候选池多取一些；SSR 首屏另保留符合索引门槛的合集。
    // 表还没迁移时不能把整个首页拖垮，所以单独兜一层。
    homeCollections(12).catch(() => ({ items: [], initialItems: [] })),
    // 新代码可能先于迁移上线。特别鸣谢缺表时只隐藏这一栏，不能拖垮整个首页。
    listPublicFriendLinks().catch(() => []),
    /*
      公告条（首页搜索框与横幅之间）。跟着首页数据一起下发，而不是让前端再发一个请求：

        · SSR 出来就有 —— 前端自己取的话，公告会在水合之后才出现，把下面整屏推一下；
        · 少一个首屏请求 —— 首页本来就够重了（这条只有几十字节，跟着走不花什么）。
      读失败（表还没迁移）时是 null，整条不画，见 site-notice.js 的 readStoredNoticeSoft。
    */
    loadVisibleNotice(),
    // 分数区块依赖可选榜单表；成绩读取失败时只隐藏这一栏，不能拖垮首页其它内容。
    loadScoreBoardCards(platforms, gameSlugs, 4).catch(() => []),
    ...GENRE_COLUMNS.map((id) => listGames({ genre: id, sort: 'popular', pageSize: 4, card: true, platforms, gameSlugs })),
  ])
  const genreSamples = {}
  GENRE_COLUMNS.forEach((id, i) => {
    if (samples[i].items.length) genreSamples[id] = samples[i].items
  })
  /**
   * curated 要一路带到前台：前台靠它决定「站长精选」那一栏画不画
   * （PickedSection，一款都没钦点就整栏不出现）。
   *
   * 没钦点时 popular 退回按游玩次数自动排 —— 那份数据这时只喂首页横幅，
   * 精选那一栏不会拿它冒充「站长挑的」。
   */
  const curated = picks.length > 0
  const collections = collectionData.items ?? []

  return {
    popular: curated ? picks : popular.items,
    popularCurated: curated,
    heroGames,
    /**
     * 首页「最多人玩的模拟器游戏」那一栏（前台 MostPlayedSection）。
     * **始终**是按游玩次数排出来的那份真榜，不受精选影响。
     *
     * 为什么不让前台直接用上面的 popular：钦点了首页排序之后 popular 装的是人排的顺序，
     * 拿它当榜就是让界面陈述一件不成立的事。这个字段和它是两回事，别合并。
     *
     * 切的是同一次查询的结果，**不多跑一次 SQL**。
     *
     * ⚠️ 字段名保持 hottest 不动 —— 线上前端按这个名字取数，改名等于让所有还没
     * 更新的前端整栏消失（2026-09-12 前后端版本错位那次就是这个症状）。
     */
    hottest: popular.items.slice(0, HOT_SIZE),
    newest: newest.items,
    multiplayer: multiplayer.items,
    genreSamples,
    facets,
    collections,
    initialCollectionIds: (collectionData.initialItems ?? []).map(({ id }) => id),
    friendLinks,
    scoreBoards,
    /** 公告条。没有 / 关掉时是 null，前台据此整条不画 */
    notice,
    total: popular.total,
  }
}

export async function loadFacets({ includeDevelopers = false, platforms: only, gameSlugs } = {}) {
  // 开发商统计要拆分字符串并运行窗口函数，只有 /developers 页面会展示它。
  // 首页和普通列表页只需要平台/类型数量，省掉这条查询也缩短首屏等待。
  const visiblePlatforms = only ?? (ENABLED_PLATFORM_IDS.length ? [...ENABLED_PLATFORM_IDS] : undefined)
  const [platforms, genres, developers, verifiedFlashCount, romLanguages] = await Promise.all([
    platformCounts(),
    genreCounts({ platforms: visiblePlatforms, gameSlugs }),
    includeDevelopers ? developerCounts({ platforms: visiblePlatforms, gameSlugs }) : Promise.resolve([]),
    Array.isArray(gameSlugs) ? verifiedFlashGameCount(gameSlugs) : Promise.resolve(0),
    romLanguageCounts({ platforms: visiblePlatforms, gameSlugs }),
  ])
  const platformFacets = platforms
    // 只显示开放平台；noWasm 模式下 Flash 进一步只显示实测名单内的数量。
    .filter((r) => (!Array.isArray(gameSlugs) || r.platform !== 'flash') && (!Array.isArray(visiblePlatforms) || visiblePlatforms.includes(r.platform)))
    .map((r) => ({ id: r.platform, count: Number(r.n) }))
  if (only && Array.isArray(gameSlugs) && verifiedFlashCount > 0) {
    platformFacets.push({ id: 'flash', count: verifiedFlashCount })
  }
  return {
    // noWasm 下平台、类型与代表作都使用同一份可运行平台范围。
    platforms: platformFacets,
    genres: genres.map((r) => ({ id: r.genre, count: Number(r.n) })),
    romLanguages,
    developers: developers.map((r) => ({
      name: r.developer,
      count: Number(r.n),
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
  }
}

async function loadPublishedPosts() {
  const rows = await query(
    'SELECT * FROM posts WHERE published = 1 ORDER BY COALESCE(`date`, DATE(created_at)) DESC, id DESC',
  )
  return attachPostTags(rows)
}

/**
 * 按路由取数。返回的对象会被原样注入 HTML，供客户端 hydrate。
 *
 * @param {string} pathname 已经剥掉语言前缀的路径
 * @param {URLSearchParams} search
 */
/**
 * 把 `?page=` 规整成缓存 key 能用的样子。
 *
 * ## 为什么缓存 key 不能直接用原始值
 *
 * 真正生效的页码在下游被夹过（games-repo：`min(max(1, n), totalPages)` 再取整），
 * 所以 `?page=1`、`?page=99999`、`?page=abc`、`?page=1.0` **拿到的是同一份数据**，
 * 而缓存 key 是四个。缓存只有 500 格、FIFO 淘汰 —— 一个 for 循环打 500 个不同的
 * page 就能把整个 SSR 缓存冲干净，之后每一个真实首屏都直穿数据库（每次两条查询：
 * count + select）。而这两条入口（/api/page 和 SSR）都是**未认证、无限流**的。
 *
 * 这里只做「规整」不做「夹到 totalPages」：那个上界要先查出总数才知道，
 * 而缓存 key 必须在查询之前就定下来。规整到整数 + 一个明显过大的上界，
 * 已经把可用的 key 空间从「无穷」压到几百个 —— 超出的那些全部塌缩成同一个 key，
 * 而它们本来就都会被下游夹成最后一页。
 */
const MAX_CACHE_PAGE = 500
export function cachePage(raw) {
  const n = Math.trunc(Number(raw))
  if (!Number.isFinite(n) || n <= 1) return 1
  return Math.min(n, MAX_CACHE_PAGE)
}

/** 游戏详情和各模拟器隔离播放页读的是同一份数据；集中一处避免两条路回退规则漂移。 */
function loadGamePage(slug, platforms, gameSlugs, cachePrefix = '') {
  // 详情页本身照常给（玩家点开始时播放器会说明原因），只有「相关推荐」按能跑的平台筛
  return cached(`${cachePrefix}game:${slug}`, async () => {
    const game = await getGameBySlug(slug)
    if (!game || game.hidden) return { route: 'game', game: null }
    const [related, developerLogos, contributors] = await Promise.all([
      loadRelatedGames(game, platforms, gameSlugs),
      loadDeveloperLogos(game.developer),
      // 公开数据（昵称 + 头像），和页面一起进缓存；按身份变的东西不能放进来
      loadGameContributors(slug, game.plays),
    ])
    return {
      route: 'game', game, related,
      ...(developerLogos ? { developerLogos } : {}),
      ...(contributors ? { contributors } : {}),
    }
  })
}

/** 开发商名里最多看几家：后台通常只录 1–2 家，这里只是给 IN (...) 一个上界 */
const MAX_DEVELOPER_LOGOS = 4

/**
 * 详情页「开发商」那一格的小 logo：developers 表里后台填过的才有。
 *
 * 和 /developers 页同一份数据（后台「开发公司」页维护），这里只读 name + logo 两列，
 * 跟着 game:<slug> 一起进 60 秒的进程缓存，所以不会每次渲染多一次查询。
 * 没填 logo 的开发商不进结果；一家都没有就返回 null，页面上只显示名字。
 * 查询失败（例如表还没迁移）一律当作没有 logo —— 这只是装饰，不能让整个详情页 500。
 */
async function loadDeveloperLogos(developer) {
  const names = [...new Set(String(developer || '').split(/[,，]/).map((s) => s.trim()).filter(Boolean))]
    .slice(0, MAX_DEVELOPER_LOGOS)
  if (!names.length) return null
  try {
    const rows = await query(
      `SELECT name, logo FROM developers WHERE name IN (${names.map(() => '?').join(',')}) AND logo <> ''`,
      names,
    )
    // name 列是 _ci 排序规则，大小写不同也会命中；键名换回游戏里写的那个原文，前端才对得上
    const byLower = new Map(names.map((n) => [n.toLowerCase(), n]))
    const out = {}
    for (const r of rows) {
      const key = byLower.get(String(r.name).toLowerCase())
      if (key && r.logo) out[key] = r.logo
    }
    return Object.keys(out).length ? out : null
  } catch (e) {
    console.warn('[content] 读开发商 logo 失败，按没有处理：', e?.message || e)
    return null
  }
}

/**
 * 相关推荐：做成「主题簇」而非「同平台热门榜」，强化同系列 / 同厂商 / 同类型的内链。
 *
 * 旧逻辑只取同平台按热度前 8（content.js 原来一行 `listGames({ platform, sort:'popular' })`），
 * 对 Metal Slug 4 这种游戏，推出来的其实是随机热门街机，而不是《合金弹头》系列 —— 既不利于
 * 用户找续作，也让 Google 抓不到「这几款是同一系列」的内链信号，整簇权威性上不去。
 *
 * 现在按三档信号分别取候选、加权聚合、去重后取前 8：
 *   3 分 · 同厂商（系列 / 厂商簇，权重最高）
 *   2 分 · 同类型 + 同平台（题材簇，Metal Slug 全系都靠这档聚起来）
 *   1 分 · 同平台（兜底，补满剩余位）
 * 同分再按热度排，保证顺序稳定。三档各取 12 条候选，在已缓存的 `game:slug` 里只跑一次。
 */
async function loadRelatedGames(game, platforms, gameSlugs) {
  const slug = game.slug
  // 厂商可能录了多家（「SNK, Mega Enterprise」）。listGames 的 developer 过滤是按
  // FIND_IN_SET 边界匹配的，必须传单个厂商 token，否则整串当成一个值去比永远命中不了。
  const primaryDev = String(game.developer || '')
    .split(/[,，]/)[0]
    ?.trim()
  const [devRows, genreRows, platRows] = await Promise.all([
    primaryDev
      ? listGames({ developer: primaryDev, sort: 'popular', pageSize: 12, platforms, gameSlugs })
      : { items: [] },
    Array.isArray(game.genres) && game.genres.length
      ? listGames({ genre: game.genres[0], platform: game.platform, sort: 'popular', pageSize: 12, platforms, gameSlugs })
      : { items: [] },
    listGames({ platform: game.platform, sort: 'popular', pageSize: 12, platforms, gameSlugs }),
  ])

  const seen = new Set([slug])
  const scored = []
  const push = (rows, score) => {
    for (const g of rows.items || []) {
      if (seen.has(g.slug)) continue
      seen.add(g.slug)
      scored.push({ g, score })
    }
  }
  push(devRows, 3) // 同厂商优先
  push(genreRows, 2) // 同类型同平台次之
  push(platRows, 1) // 同平台兜底

  scored.sort((a, b) => b.score - a.score || (b.g.plays ?? 0) - (a.g.plays ?? 0))
  return scored.slice(0, 8).map((x) => x.g)
}

/**
 * 路径段解码。畸形的百分号编码（/games/%E0%A4%A）会让 decodeURIComponent 抛 URIError，
 * 一路冒到 ssr.js 变成 503 + Retry-After —— 垃圾 URL 持续回 5xx，Google 会给全站降抓取频率。
 * 解不开就换成一个不可能命中任何数据的值，让页面按「不存在」走 404。
 */
const UNDECODABLE = '\u0000'
function safeDecode(s) {
  try {
    return decodeURIComponent(s)
  } catch {
    return UNDECODABLE
  }
}

export async function loadForRoute(pathname, search) {
  const seg = pathname.split('/').filter(Boolean)
  const qs = (k) => search?.get(k) ?? undefined
  /*
    `nowasm=1`：浏览器没有 WebAssembly（前端探测到才会带，SSR 永远不带），
    所有游戏列表只给 shared/wasm-free-platforms.js 里的平台。缓存 key 前缀 `nw:` 与普通访客分开。
  */
  const nowasm = qs('nowasm') === '1'
  // 所有公开目录都只能列出前台开放的平台；不然首页 / 类型页会链接到详情页 404。
  // 仅有 WebAssembly 精简模式会进一步缩小到纯 JS 后备平台。
  const platforms = nowasm
    ? [...WASM_FREE_PLATFORM_IDS]
    : ENABLED_PLATFORM_IDS.length ? [...ENABLED_PLATFORM_IDS] : undefined
  const visiblePlatforms = platforms ?? (ENABLED_PLATFORM_IDS.length ? [...ENABLED_PLATFORM_IDS] : undefined)
  const gameSlugs = nowasm ? [...WASM_FREE_GAME_SLUGS] : undefined
  const nw = nowasm ? 'nw:' : ''

  // 首页
  if (seg.length === 0) return cached(`${nw}home`, async () => ({ route: 'home', ...(await loadHome(platforms, gameSlugs)) }))

  // 排行榜页只查两组榜单所需的卡片字段，避免复用首页数据时额外读取横幅、合集和分类样例。
  if (seg[0] === 'leaderboards') {
    return cached(`${nw}leaderboards`, async () => {
      const [popular, rating, scoreBoards] = await Promise.all([
        listGames({ sort: 'popular', pageSize: 20, card: true, platforms, gameSlugs }),
        listGames({ sort: 'rating', pageSize: 20, card: true, platforms, gameSlugs }),
        loadScoreBoardCards(platforms, gameSlugs, 20).catch(() => []),
      ])
      return { route: 'leaderboards', popular: popular.items, rating: rating.items, scoreBoards }
    })
  }

  // /games、/games/:slug
  if (seg[0] === 'games') {
    if (seg[1]) {
      const slug = safeDecode(seg[1])
      return loadGamePage(slug, platforms, gameSlugs, nw)
    }
    // 和详情页、平台专题页共用公开平台白名单，避免把最终会 404 的游戏列进目录和语言页。
    const q = {
      platform: qs('platform'), genre: qs('genre'), developer: qs('developer'),
      romLanguage: qs('romLanguage'),
      players: qs('players'),
      multiplayer: qs('multiplayer') === '1', coin: qs('coin') === '1',
      q: qs('q'), sort: qs('sort'), page: qs('page'), letter: qs('letter'), platforms: visiblePlatforms, gameSlugs,
    }
    // 带搜索词的组合太发散，不进缓存，免得把内存塞满。
    // ⚠️ page 要规整过再进 key，理由见 cachePage
    const key = q.q ? null : `games:${JSON.stringify({ ...q, page: cachePage(q.page) })}`
    // 列表与上下文筛选计数并行查，首屏结果和标签数字使用同一组筛选条件。
    const load = async () => {
      const [list, counts] = await Promise.all([listGames(q), filteredGameFacetCounts(q)])
      const facets = { ...counts, developers: [] }
      return { route: 'games', list, facets }
    }
    return key ? cached(key, load) : load()
  }

  // /rom-language/:lang 是真实 ROM 语言的固定目录；不把通用 ROM 算成某门语言版本。
  if (seg[0] === 'rom-language') {
    const language = safeDecode(seg[1] ?? '')
    if (!SITE_LANGUAGES.some(({ code }) => code === language)) return { route: 'rom-language', language, list: { items: [], total: 0, page: 1, pageSize: 24, totalPages: 1 } }
    return cached(`${nw}rom-language:${language}:${cachePage(qs('page'))}`, async () => ({
      route: 'rom-language',
      language,
      list: await listGames({ romLanguage: language, sort: 'popular', page: qs('page'), platforms: visiblePlatforms, gameSlugs }),
    }))
  }

  // `/play/<平台>/:slug` 是独立的跨源隔离播放器，但首屏仍需同一款游戏的数据。
  const isolatedPlay = isolatedRuntimeRoute(pathname)
  if (isolatedPlay) {
    return loadGamePage(safeDecode(isolatedPlay.slug), platforms, gameSlugs, nw)
  }

  // /platforms、/platforms/:id
  if (seg[0] === 'platforms') {
    if (seg[1]) {
      const id = safeDecode(seg[1])
      return cached(`${nw}platform:${id}:${cachePage(qs('page'))}`, async () => ({
        route: 'platform',
        id,
        list: await listGames({ platform: id, sort: 'popular', page: qs('page'), platforms, gameSlugs }),
      }))
    }
    return cached(`${nw}platforms`, async () => ({ route: 'platforms', facets: await loadFacets({ platforms, gameSlugs }) }))
  }

  // /genres、/genres/:id
  if (seg[0] === 'genres') {
    if (seg[1]) {
      const id = safeDecode(seg[1])
      return cached(`${nw}genre:${id}:${cachePage(qs('page'))}`, async () => ({
        route: 'genre',
        id,
        list: await listGames({ genre: id, sort: 'popular', page: qs('page'), platforms, gameSlugs }),
      }))
    }
    return cached(`${nw}genres`, async () => ({ route: 'genres', facets: await loadFacets({ platforms, gameSlugs }) }))
  }

  if (seg[0] === 'developers') return cached(`${nw}developers`, async () => ({ route: 'developers', facets: await loadFacets({ includeDevelopers: true, platforms, gameSlugs }) }))

  // 合集以前只在浏览器 useEffect 里取数，SSR 永远是一屏骨架；搜索引擎因此看不到
  // 卡片链接、合集标题和里面的游戏。和其它公开内容页一样在进程内取好再渲染。
  if (seg[0] === 'collections') {
    if (seg[1]) {
      const raw = Number(safeDecode(seg[1]))
      const id = Number.isInteger(raw) && raw > 0 ? raw : 0
      return cached(`collection:${id}`, async () => ({
        route: 'collection',
        detail: await getPublicCollectionDetail(id),
      }))
    }
    const page = cachePage(qs('page'))
    return cached(`collections:${page}`, async () => ({
      route: 'collections',
      list: await listPublicCollections(page, 24),
    }))
  }

  // 博客：数量级小，一次给全
  if (seg[0] === 'blog') {
    return cached('blog', async () => ({ route: 'blog', posts: await loadPublishedPosts() }))
  }

  // 其余页面（/play-local、/rooms、/me、静态页…）不需要预取游戏数据
  // 以前注释虽这么写，实际却仍查了三组 facets；数据库短暂不可用时，完全静态的
  // /play-local 也因此跟着 SSR 503。空 facets 只是为了保持 PageData 的稳定形状，
  // 这些页面没有组件会消费它，侧边栏计数有自己独立的空闲加载接口。
  return { route: 'other', facets: { platforms: [], genres: [], developers: [] } }
}
