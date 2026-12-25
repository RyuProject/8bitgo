/**
 * games 的数据访问层（schema v2）。
 *
 * 全部筛选、排序、分页都在 SQL 里做。v1 是把整个游戏库发给浏览器再用 JS 过滤，
 * 91 款时看不出问题，上千款时首屏要下载整个目录 —— 这一层就是为了终结那种做法。
 *
 * 关联数据（类型 / 标签 / ROM）一律批量装配：一页 24 条只多打 3 条
 * WHERE game_id IN (...)，不会变成每款查三次。
 */
import { jsonMemberPath, query, queryOne, withTransaction } from './db.js'
import { syncNetplayDerived } from './netplay-auto.js'
import { netplayModeFromInput } from '../../shared/netplay-players.js'
import { changedRomLangs, recordMaintainers } from './game-contributors.js'
import { gameRowToApi, gameApiToRow, dateTimeIso, readI18nMap, romRelationRows, flashBundleAssetPaths, GENERIC_ROM_LANG } from './mappers.js'
import { boundedSearchLimit, buildGameTokens, queryTerms, tokenMatchSql, normalize, tokenize, escapeLike } from './search.js'
import { BAYES_SCORE_SQL } from './ratings-repo.js'
import { SITE_LANGUAGES } from '../../shared/site-languages.js'
import { BUILTIN_WEB_GAME_SLUGS, excludeBuiltinHtml5Sql } from './builtin-web-playability.js'
import { gameAssetRefs, queueSupersededCover } from './game-asset-refs.js'

/** 列表页每页最多给多少条，挡住 ?pageSize=100000 这种请求 */
const MAX_PAGE_SIZE = 100

/* ---------------- 读 ---------------- */

/**
 * 给一批 games 行装配关联数据。
 * @param {object[]} rows games 表的原始行
 * @returns {Promise<object[]>} 前端的 Game 对象数组，顺序与 rows 一致
 */
export async function attachRelations(rows) {
  if (!rows.length) return []
  const ids = rows.map((r) => r.id)
  const holes = ids.map(() => '?').join(',')
  const [genreRows, tagRows, romRows] = await Promise.all([
    query(`SELECT game_id, genre_id FROM game_genres WHERE game_id IN (${holes})`, ids),
    query(`SELECT game_id, tag FROM game_tags WHERE game_id IN (${holes})`, ids),
    // 迁移前旧表还没有 dos_executable；SELECT * 让前台读保持可用，缺列只影响后台写入。
    query(`SELECT * FROM game_roms WHERE game_id IN (${holes})`, ids),
  ])
  // BIGINT 在 mysql2 里可能回成数字也可能回成字符串（取决于是否超出安全整数范围），
  // 两边都统一成字符串当 key，免得 Map 对不上导致关联数据凭空丢失
  const key = (v) => String(v)
  const genres = new Map()
  const tags = new Map()
  const roms = new Map()
  const dosExecutables = new Map()
  const dosStartupCommands = new Map()
  const dosSockdrives = new Map()
  const romBackups = new Map()
  const romAssets = new Map()
  const romBundleEntries = new Map()
  for (const r of genreRows) {
    const k = key(r.game_id)
    if (!genres.has(k)) genres.set(k, [])
    genres.get(k).push(r.genre_id)
  }
  for (const r of tagRows) {
    const k = key(r.game_id)
    if (!tags.has(k)) tags.set(k, [])
    tags.get(k).push(r.tag)
  }
  for (const r of romRows) {
    const k = key(r.game_id)
    if (!roms.has(k)) roms.set(k, {})
    roms.get(k)[r.lang] = r.object_key
    if (r.lang !== GENERIC_ROM_LANG && r.backup_key) {
      if (!romBackups.has(k)) romBackups.set(k, {})
      romBackups.get(k)[r.lang] = r.backup_key
    }
    if (r.lang !== GENERIC_ROM_LANG && r.dos_executable) {
      if (!dosExecutables.has(k)) dosExecutables.set(k, {})
      dosExecutables.get(k)[r.lang] = r.dos_executable
    }
    if (r.lang !== GENERIC_ROM_LANG && r.dos_startup_commands) {
      if (!dosStartupCommands.has(k)) dosStartupCommands.set(k, {})
      dosStartupCommands.get(k)[r.lang] = r.dos_startup_commands
    }
    if (r.lang !== GENERIC_ROM_LANG && r.dos_sockdrive) {
      if (!dosSockdrives.has(k)) dosSockdrives.set(k, {})
      dosSockdrives.get(k)[r.lang] = r.dos_sockdrive
    }
    const assets = flashBundleAssetPaths(r.bundle_assets)
    if (assets.length) {
      if (!romAssets.has(k)) romAssets.set(k, {})
      romAssets.get(k)[r.lang] = assets
    }
    if (r.bundle_entry) {
      if (!romBundleEntries.has(k)) romBundleEntries.set(k, {})
      romBundleEntries.get(k)[r.lang] = r.bundle_entry
    }
  }
  return rows.map((r) => {
    const k = key(r.id)
    return gameRowToApi(r, {
      genres: genres.get(k) ?? [],
      tags: tags.get(k) ?? [],
      roms: roms.get(k) ?? {},
      dosExecutables: dosExecutables.get(k) ?? {},
      dosStartupCommands: dosStartupCommands.get(k) ?? {},
      dosSockdrives: dosSockdrives.get(k) ?? {},
      romBackups: romBackups.get(k) ?? {},
      romAssets: romAssets.get(k) ?? {},
      romBundleEntries: romBundleEntries.get(k) ?? {},
    })
  })
}

/**
 * 首页卡片只需要封面、标题和几项统计，不能把简介、ROM 清单、DOS 配置、RomData 等
 * 详情字段重复塞进五六十张卡片。线上首页的 /api/page JSON 因此膨胀到 155 KB，
 * SSR HTML 达到 428 KB；其中一款游戏的双语简介就占 2 KB，画卡片时一个字都不用。
 *
 * 这里只补卡片真正消费的 genres；是否可立即游玩由 SELECT 的 has_rom 给出，
 * 不读取、更不下发对象 key。详情页与后台仍走 attachRelations，数据形状不受影响。
 */
async function attachCardRelations(rows) {
  if (!rows.length) return []
  const ids = rows.map((r) => r.id)
  const holes = ids.map(() => '?').join(',')
  const genreRows = await query(`SELECT game_id, genre_id FROM game_genres WHERE game_id IN (${holes})`, ids)
  const genres = new Map()
  for (const row of genreRows) {
    const key = String(row.game_id)
    if (!genres.has(key)) genres.set(key, [])
    genres.get(key).push(row.genre_id)
  }
  return rows.map((row) => gameRowToApi(row, {
    genres: genres.get(String(row.id)) ?? [],
    playable: Boolean(row.has_rom),
  }))
}

/** 首页卡片严格需要的主表列；别改回 g.*，那会把长简介与运行配置重新灌进首屏。 */
const CARD_COLUMNS = [
  'g.id', 'g.slug', 'g.title', 'g.title_zh', 'g.title_i18n', 'g.title_localized', 'g.platform',
  'g.year', 'g.developer', 'g.plays', 'g.players', 'g.multiplayer', 'g.coin_reward',
  'g.icon', 'g.cover', 'g.video', 'g.added_at', 'g.created_at', 'g.updated_at',
  'g.adult', 'g.hidden', 'g.home_rank', 'g.rating_sum', 'g.rating_weight', 'g.rating_count',
  'EXISTS(SELECT 1 FROM game_roms gr WHERE gr.game_id = g.id) AS has_rom',
].join(', ')

/**
 * 按主键批量取游戏卡片数据。合集详情按作者顺序最多装 500 张卡片，不能再装配 ROM / 标签 / 长简介。
 * 返回主键和展示对象分开，调用方可恢复输入顺序，又不会把数据库 id 暴露到公开 Game 形状。
 */
export async function getGameCardsByIds(ids) {
  if (!ids.length) return []
  const holes = ids.map(() => '?').join(',')
  const rows = await query(
    `SELECT ${CARD_COLUMNS} FROM games g WHERE g.hidden = 0 AND g.id IN (${holes})`,
    ids,
  )
  const games = await attachCardRelations(rows)
  return rows.map((row, index) => ({ id: row.id, game: games[index] }))
}

/**
 * 从当前公开目录随机抽一小批首页横幅卡片。
 * 只让数据库随机排序主键，再按主键读取轻量卡片字段，避免把游戏简介、ROM 配置等详情字段拖进排序缓冲。
 */
export async function randomGameCards({ limit = 8, platforms, gameSlugs } = {}) {
  const filters = gameFilterParts({ platforms, gameSlugs })
  if (filters.emptySearch) return []
  const size = Math.max(1, Math.min(24, Math.trunc(Number(limit) || 8)))
  const rows = await query(
    `SELECT g.id FROM games g ${filters.join} ${filters.whereSql} ORDER BY RAND() LIMIT ${size}`,
    filters.allParams,
  )
  if (!rows.length) return []
  const cards = await getGameCardsByIds(rows.map((row) => row.id))
  const byId = new Map(cards.map(({ id, game }) => [String(id), game]))
  return rows.map(({ id }) => byId.get(String(id))).filter(Boolean)
}

/** 把 ?sort= 翻成 ORDER BY。带 g. 前缀是因为按类型筛选时要 join。 */
function orderBy(sort) {
  switch (sort) {
    case 'newest':
      // 上线日期可能为空（后台没填），用入库时间兜底，再用 id 保证顺序稳定
      return 'COALESCE(g.added_at, DATE(g.created_at)) DESC, g.id DESC'
    case 'name':
      return 'g.title ASC, g.id ASC'
    case 'rating':
      /**
       * 贝叶斯好评率，不是裸百分比（见 ratings-repo.js 的 PRIOR_*）。
       * 直接按好评率排，一款只有 1 票好评的冷门游戏会压在 500 票且多数好评的游戏上面 ——
       * 评分排序上线第一天就会变成「谁的样本少谁靠前」，等于给刷分开了正门。
       * 同分之间按票数、再按游玩次数兜底，保证翻页顺序稳定。
       */
      return `${BAYES_SCORE_SQL} DESC, g.rating_weight DESC, g.plays DESC, g.id DESC`
    case 'home':
      // 首页精选位：后台给的序号说了算。没给序号的排在最后，
      // 同号之间再按游玩次数，保证顺序不会每次查询都漂
      return 'g.home_rank IS NULL, g.home_rank ASC, g.plays DESC, g.id DESC'
    case 'popular':
    default:
      // 新站大量游戏 plays 都是 0，只按 plays 排会导致顺序随数据库返回顺序漂移，
      // 所以补上「上线日期 → id」兜底，保证翻页结果稳定
      return 'g.plays DESC, COALESCE(g.added_at, DATE(g.created_at)) DESC, g.id DESC'
  }
}

/**
 * 列表与筛选计数共用的过滤条件。
 * 筛选计数会忽略正在统计的那一维（平台或类型），但其余条件必须和列表一致，
 * 否则搜索结果是 4 款、筛选标签却仍显示全库 19 款这种错位还会出现。
 */
function gameFilterParts(q = {}, { omitPlatform = false, omitGenre = false, omitRomLanguage = false } = {}) {
  const where = []
  const params = []

  // includeHidden 只有管理员视角才会传；默认一律只给上架的
  if (!q.includeHidden) where.push('g.hidden = 0')
  // 管理员视角下还能进一步只看上架 / 只看下架。放在 SQL 里做，
  // 否则「只看已下架」会退化成在当前页的 24 条里挑，翻页结果毫无意义。
  else if (q.status === 'visible') where.push('g.hidden = 0')
  else if (q.status === 'hidden') where.push('g.hidden = 1')
  if (q.platform && !omitPlatform) {
    where.push('g.platform = ?')
    params.push(String(q.platform))
  }
  // 只按真实语言槽筛选；通用 ROM（lang='*'）不能冒充日文或西语版本。
  if (q.romLanguage && !omitRomLanguage) {
    where.push(`EXISTS (
      SELECT 1 FROM game_roms gr_lang
       WHERE gr_lang.game_id = g.id AND gr_lang.lang = ? AND CHAR_LENGTH(TRIM(gr_lang.object_key)) > 0
    )`)
    params.push(String(q.romLanguage))
  }
  /*
    无 WebAssembly 的精简列表按平台白名单过滤，另外只放行逐款实测过的 Flash 游戏。
    过滤放 SQL 里做，列表、总数和筛选计数才会一致；语言 ROM 的 slug 后缀也保留。
  */
  if (Array.isArray(q.platforms) || Array.isArray(q.gameSlugs)) {
    const allowed = []
    if (Array.isArray(q.platforms) && q.platforms.length) {
      allowed.push(`g.platform IN (${q.platforms.map(() => '?').join(', ')})`)
      params.push(...q.platforms.map(String))
    }
    if (Array.isArray(q.gameSlugs) && q.gameSlugs.length) {
      const verified = q.gameSlugs.map(() => '(g.slug = ? OR g.slug LIKE ?)').join(' OR ')
      allowed.push(`(g.platform = 'flash' AND (${verified}))`)
      params.push(...q.gameSlugs.flatMap((slug) => [String(slug), `${String(slug)}~%`]))
    }
    where.push(allowed.length ? `(${allowed.join(' OR ')})` : '1 = 0')
  }
  // DOSBox-X 同时承载 Windows 客体和 PC-98；设备筛“需要 Windows”时不能把后者误排掉。
  if (q.requiresWindows === true) where.push("g.platform = 'dos' AND g.dos_backend = 'dosboxX' AND COALESCE(g.dos_pc98, 0) = 0")
  else if (q.requiresWindows === false) where.push("(g.platform <> 'dos' OR COALESCE(g.dos_backend, '') <> 'dosboxX' OR COALESCE(g.dos_pc98, 0) = 1)")
  if (q.developer) {
    // 一款游戏可以录多家开发商；边界匹配避免「SNK」误命中「SNK Playmore」。
    where.push("FIND_IN_SET(?, REPLACE(REPLACE(g.developer, '，', ','), ', ', ',')) > 0")
    params.push(String(q.developer))
  }
  /*
    成人内容整体排除。**只有开放平台（routes/open.js）会传**。
    必须同时用于列表和计数，避免标签显示玩家实际看不到的内容。
  */
  if (q.excludeAdult) where.push('g.adult = 0')
  // 联机专区只能列出服务端真的允许开房的游戏。历史脏数据可能勾了联机却仍是 1 人，
  // 只筛 multiplayer 会把一个注定失败的「创建房间」入口送到首页和联机游戏库。
  if (q.multiplayer) where.push('g.multiplayer = 1 AND g.players >= 2')
  // 玩家人数按后台保存的最大人数精确筛选；限定 1–4，避免任意值进入 SQL 参数并保证选项和资料模型一致。
  const players = Number(q.players)
  if (Number.isInteger(players) && players >= 1 && players <= 4) {
    where.push('g.players = ?')
    params.push(players)
  }
  if (q.coin) where.push('g.coin_reward > 0')
  // 字母索引只认 A-Z，拼进 LIKE 的模式固定是「单字母 + %」。
  if (q.letter) {
    const ch = String(q.letter).charAt(0).toUpperCase()
    if (/^[A-Z]$/.test(ch)) {
      where.push('g.title LIKE ?')
      params.push(`${ch}%`)
    }
  }
  // 首页精选位。true = 只看被钦点的，false = 只看没被钦点的（后台筛选用）
  if (q.home === true) where.push('g.home_rank IS NOT NULL')
  else if (q.home === false) where.push('g.home_rank IS NULL')

  // 按类型筛选走关联表。用 JOIN 而不是 EXISTS：genre_id 上有索引，
  // 先在小表上定位再回主键，比全表扫 games 快得多。
  const genreJoin = q.genre && !omitGenre ? 'JOIN game_genres gg ON gg.game_id = g.id AND gg.genre_id = ?' : ''
  const genreParams = q.genre && !omitGenre ? [String(q.genre)] : []

  /**
   * 关键词走倒排索引，不再用 LIKE '%…%'。
   * 上万款游戏时 LIKE 是全表扫，而联想下拉每敲一个字就查一次，扛不住。
   */
  let searchJoin = ''
  let searchParams = []
  let relevanceSql = ''
  let relevanceParams = []
  let emptySearch = false
  if (q.q && String(q.q).trim()) {
    const parsed = queryTerms(q.q, { prefixLast: q.prefixLast !== false })
    if (parsed.empty) {
      // 输入里一个可搜索字符都没有（比如全是标点）：直接给空，别退化成「搜全部」。
      emptySearch = true
    } else {
      const match = tokenMatchSql(parsed)
      searchJoin = `JOIN (${match.sql}) s ON s.game_id = g.id`
      searchParams = match.params
      const norm = normalize(q.q).trim()
      // 索引给的是「命中了什么」，这里再叠一层「命中得有多正」：
      // 标题整个就是这个词 > 标题以它开头 > 只是含在某处。
      // 不这么做的话，一个标签里带「马里奥」的冷门游戏会和《超级马里奥》并列。
      relevanceSql =
        '(s.score + CASE WHEN g.title = ? OR g.title_zh = ? THEN 1000 ELSE 0 END' +
        ' + CASE WHEN g.title LIKE ? OR g.title_zh LIKE ? THEN 300 ELSE 0 END) DESC, '
      /*
        ⚠️ LIKE 的模式要转义 `%` 和 `_`。

        normalize() 只做 NFKC / 繁转简 / 小写 / 去音调，不碰这两个通配符。
        搜「马_」的时候拼出来是 `LIKE '马_%'`，`_` 匹配任意单字符，
        会让本来不该拿前缀加分的游戏拿到分数，搜索排序就会错。
      */
      const likePrefix = `${escapeLike(norm)}%`
      relevanceParams = [norm, norm, likePrefix, likePrefix]
    }
  }

  const join = `${genreJoin} ${searchJoin}`.trim()
  const joinParams = [...genreParams, ...searchParams]
  return {
    join,
    whereSql: where.length ? `WHERE ${where.join(' AND ')}` : '',
    allParams: [...joinParams, ...params],
    relevanceSql,
    relevanceParams,
    emptySearch,
  }
}

/**
 * 游戏库筛选标签的上下文计数。
 * 每一维按搜索词和其它筛选项统计，同时忽略这一维自身的选择，方便玩家判断切换后有多少结果。
 */
export async function filteredGameFacetCounts(q = {}) {
  const platformFilter = gameFilterParts(q, { omitPlatform: true })
  const genreFilter = gameFilterParts(q, { omitGenre: true })
  const romLanguageFilter = gameFilterParts(q, { omitRomLanguage: true })
  if (platformFilter.emptySearch || genreFilter.emptySearch || romLanguageFilter.emptySearch) {
    return { platforms: [], genres: [], romLanguages: [] }
  }

  const languageCodes = SITE_LANGUAGES.map(({ code }) => code)
  const [platformRows, genreRows, romLanguageRows] = await Promise.all([
    query(
      `SELECT g.platform AS id, COUNT(DISTINCT g.id) AS n
         FROM games g ${platformFilter.join} ${platformFilter.whereSql}
        GROUP BY g.platform`,
      platformFilter.allParams,
    ),
    query(
      `SELECT gg.genre_id AS id, COUNT(DISTINCT g.id) AS n
         FROM games g JOIN game_genres gg ON gg.game_id = g.id ${genreFilter.join} ${genreFilter.whereSql}
        GROUP BY gg.genre_id`,
      genreFilter.allParams,
    ),
    query(
      `SELECT gr.lang AS id, COUNT(DISTINCT g.id) AS n
         FROM games g JOIN game_roms gr ON gr.game_id = g.id ${romLanguageFilter.join} ${romLanguageFilter.whereSql}
          ${romLanguageFilter.whereSql ? 'AND' : 'WHERE'} gr.lang IN (${languageCodes.map(() => '?').join(', ')})
            AND CHAR_LENGTH(TRIM(gr.object_key)) > 0
        GROUP BY gr.lang`,
      [...romLanguageFilter.allParams, ...languageCodes],
    ),
  ])
  return {
    platforms: platformRows.map((row) => ({ id: row.id, count: Number(row.n) })),
    genres: genreRows.map((row) => ({ id: row.id, count: Number(row.n) })),
    romLanguages: romLanguageRows.map((row) => ({ id: row.id, count: Number(row.n) })),
  }
}

/** 按真实 ROM 语言槽统计可玩游戏，供首页和分类总览链接到稳定的语言专题页。 */
export async function romLanguageCounts(q = {}) {
  const filter = gameFilterParts(q)
  if (filter.emptySearch) return []
  const languageCodes = SITE_LANGUAGES.map(({ code }) => code)
  const rows = await query(
    `SELECT gr.lang AS id, COUNT(DISTINCT g.id) AS n
       FROM games g JOIN game_roms gr ON gr.game_id = g.id ${filter.join} ${filter.whereSql}
        ${filter.whereSql ? 'AND' : 'WHERE'} gr.lang IN (${languageCodes.map(() => '?').join(', ')})
          AND CHAR_LENGTH(TRIM(gr.object_key)) > 0
      GROUP BY gr.lang`,
    [...filter.allParams, ...languageCodes],
  )
  return rows.map((row) => ({ id: row.id, count: Number(row.n) }))
}

/**
 * 列表查询。
 * @param {object} q { platform, genre, players, developer, multiplayer, coin, q, sort, page, pageSize, includeHidden, excludeAdult, requiresWindows }
 * @returns {Promise<{items, total, page, pageSize, totalPages}>}
 */
export async function listGames(q = {}) {
  const filters = gameFilterParts(q)
  if (filters.emptySearch) {
    const pageSize = boundedSearchLimit(q.pageSize, 24, MAX_PAGE_SIZE)
    return { items: [], total: 0, page: 1, pageSize, totalPages: 1 }
  }
  const { join, whereSql, allParams, relevanceSql, relevanceParams } = filters

  const totalRow = await queryOne(`SELECT COUNT(*) AS n FROM games g ${join} ${whereSql}`, allParams)
  const total = Number(totalRow?.n ?? 0)

  /*
    ⚠️ **必须取整。** 下面 LIMIT / OFFSET 是直接拼进 SQL 的，而 MySQL 的 LIMIT
    只接受整数字面量 —— `?pageSize=2.5` 拼出来就是 `LIMIT 2.5`，直接 ER_PARSE_ERROR。

    后果不止是 500：SSR 走的是同一条路（content.js → loadForRoute），
    `GET /games?page=1.1` 会让整页渲染抛异常，最后回一个 **503 空壳**给爬虫。
    也就是说一条 URL 就能让 SEO 侧看到「服务不可用」。

    原来这里只有 Math.min/max 夹范围，夹不掉小数。同仓 comments.js 用的是
    Math.trunc，说明这是漏的不是取舍。
  */
  const pageSize = boundedSearchLimit(q.pageSize, 24, MAX_PAGE_SIZE)
  const totalPages = Math.max(1, Math.ceil(total / pageSize))
  const page = Math.trunc(Math.min(Math.max(1, Number(q.page) || 1), totalPages))
  const offset = (page - 1) * pageSize

  // 有关键词时默认按相关性排；用户显式选了排序方式就听他的
  const explicitSort = q.sort && q.sort !== 'popular'
  const order = relevanceSql && !explicitSort ? relevanceSql + orderBy(q.sort) : orderBy(q.sort)
  const orderParams = relevanceSql && !explicitSort ? relevanceParams : []

  // LIMIT / OFFSET 直接拼进 SQL：上面已经强制转成数字并夹在合理范围内，注不进东西
  const rows = await query(
    `SELECT ${q.card ? CARD_COLUMNS : 'g.*'} FROM games g ${join} ${whereSql} ORDER BY ${order} LIMIT ${pageSize} OFFSET ${offset}`,
    [...allParams, ...orderParams],
  )
  return { items: await (q.card ? attachCardRelations(rows) : attachRelations(rows)), total, page, pageSize, totalPages }
}

/* ---------------- 联想 & 搜不到时的补救 ---------------- */

/**
 * 搜索框联想。刻意做得很轻：只回列表要显示的那几列，不装配类型/标签/ROM。
 * 每敲一个字就会调一次，多查一次关联表就是多一轮往返。
 */
export async function suggestGames(q, { limit = 8 } = {}) {
  const parsed = queryTerms(q)
  if (parsed.empty) return []
  const n = boundedSearchLimit(limit, 8, 20)
  const m = tokenMatchSql(parsed)
  const norm = normalize(q).trim()
  const likePrefix = `${escapeLike(norm)}%`
  const rows = await query(
    `SELECT g.id, g.slug, g.title, g.title_zh, g.title_i18n, g.title_localized, g.platform, g.year, g.icon, g.cover, g.plays
       FROM games g
       JOIN (${m.sql}) s ON s.game_id = g.id
      WHERE g.hidden = 0
      ORDER BY (s.score
                + CASE WHEN g.title = ? OR g.title_zh = ? THEN 1000 ELSE 0 END
                + CASE WHEN g.title LIKE ? OR g.title_zh LIKE ? THEN 300 ELSE 0 END) DESC,
               g.plays DESC, g.id DESC
      LIMIT ${n}`,
    [...m.params, norm, norm, likePrefix, likePrefix],
  )
  return rows.map((r) => ({
    slug: r.slug,
    title: r.title,
    titleZh: r.title_zh ?? null,
    titleI18n: readI18nMap(r.title_i18n),
    titleLocalized: readI18nMap(r.title_localized),
    platform: r.platform,
    year: Number(r.year) || null,
    icon: r.icon,
    cover: r.cover ?? null,
  }))
}

/** 编辑距离（带上限提前退出：超过 max 就不用算完了） */
function editDistance(a, b, max = 2) {
  if (Math.abs(a.length - b.length) > max) return max + 1
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    let best = i
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      )
      if (cur[j] < best) best = cur[j]
    }
    if (best > max) return max + 1
    prev = cur
  }
  return prev[b.length]
}

/**
 * 一个词都没搜到时的补救，两步：
 *   1. 把「所有词都要命中」放宽成「命中任意一个词」—— 多打了一个词、词序不对都能救回来
 *   2. 还是没有，就在索引里找拼写相近的 token（编辑距离 ≤ 2）当「你是不是想找…」
 *
 * 候选 token 按首字母 + 长度圈定，不是全表扫：搜不到本来就是低频路径，
 * 但也不能因为低频就允许它拖慢数据库。
 */
export async function searchFallback(q, { limit = 12 } = {}) {
  const parsed = queryTerms(q, { prefixLast: false })
  if (parsed.empty) return { suggestion: null, related: [] }
  const n = boundedSearchLimit(limit, 12, 24)

  // 第一步：任意一个 token 命中即可，按命中个数 × 权重排。
  // 这里用 tokenize 而不是 queryTerms，是为了把汉字拆到**单字**：
  // 搜「街霸」时二字组「街霸」在库里根本不存在，但拆成 街 / 霸 之后
  // 《街头霸王》两个都中，就能被捞回来 —— 缩写、简称基本都是这么救回来的。
  const loose = [...tokenize(q)].slice(0, 24)
  if (!loose.length) return { suggestion: null, related: [] }
  const holes = loose.map(() => '?').join(',')
  const looseRows = await query(
    `SELECT g.id, g.slug, g.title, g.title_zh, g.title_i18n, g.title_localized, g.platform, g.year, g.icon, g.cover
       FROM games g
       JOIN (SELECT game_id, SUM(weight) AS score, COUNT(*) AS hits
               FROM game_search_tokens WHERE token IN (${holes})
              GROUP BY game_id) s ON s.game_id = g.id
      WHERE g.hidden = 0
      ORDER BY s.hits DESC, s.score DESC, g.plays DESC, g.id DESC
      LIMIT ${n}`,
    loose,
  )
  const related = looseRows.map((r) => ({
    slug: r.slug,
    title: r.title,
    titleZh: r.title_zh ?? null,
    titleI18n: readI18nMap(r.title_i18n),
    titleLocalized: readI18nMap(r.title_localized),
    platform: r.platform,
    year: Number(r.year) || null,
    icon: r.icon,
    cover: r.cover ?? null,
  }))

  // 第二步：拼写纠正。只对拉丁词做 —— 汉字打错一个字，编辑距离意义不大，
  // 上面那步「命中任意一个词」对中文更管用
  let suggestion = null
  const word = parsed.required
    .map((t) => t.token)
    .filter((t) => /^[a-z]{4,}$/.test(t))
    .sort((a, b) => b.length - a.length)[0]
  if (word) {
    const rows = await query(
      `SELECT DISTINCT token FROM game_search_tokens
        WHERE token LIKE ? AND CHAR_LENGTH(token) BETWEEN ? AND ?
        LIMIT 400`,
      [`${word[0]}%`, word.length - 2, word.length + 2],
    )
    let best = null
    let bestD = 3
    for (const r of rows) {
      const d = editDistance(word, r.token, 2)
      if (d < bestD && d > 0) {
        bestD = d
        best = r.token
      }
    }
    if (best) suggestion = best
  }
  return { suggestion, related }
}

/* ---------------- 平台级 BIOS ---------------- */

/**
 * 各平台配的 BIOS（平台 id -> 对象存储 key）。
 *
 * Neo Geo 这类平台不给 BIOS 根本起不来（拳皇、合金弹头都要 neogeo.zip），
 * 而同一份 BIOS 是整个平台共用的，挂到每一款游戏上纯属重复录入。
 * 返回的只是 key，前台再拼成 URL —— 和 ROM 的处理方式保持一致。
 */
export async function listPlatformBios() {
  const rows = await query('SELECT platform, object_key FROM platform_bios')
  const out = {}
  for (const r of rows) out[r.platform] = r.object_key
  return out
}

export async function setPlatformBios(platform, objectKey) {
  await query(
    `INSERT INTO platform_bios (platform, object_key) VALUES (?, ?)
     ON DUPLICATE KEY UPDATE object_key = VALUES(object_key)`,
    [String(platform), String(objectKey)],
  )
}

export async function clearPlatformBios(platform) {
  await query('DELETE FROM platform_bios WHERE platform = ?', [String(platform)])
}

/**
 * 首页精选位：后台钦点了哪几款。
 *
 * 一款都没钦点时返回空数组 —— 调用方据此退回「按游玩次数自动排」，
 * 也就是这个功能加进来之前的行为。这样新装的站不需要先去后台点一遍才有首页。
 */
export async function listHomePicks(limit, platforms, gameSlugs) {
  const n = Math.min(MAX_PAGE_SIZE, Math.max(1, Number(limit) || 12))
  const allowed = []
  const params = []
  if (Array.isArray(platforms) && platforms.length) {
    allowed.push(`platform IN (${platforms.map(() => '?').join(', ')})`)
    params.push(...platforms.map(String))
  }
  if (Array.isArray(gameSlugs) && gameSlugs.length) {
    allowed.push(`(platform = 'flash' AND (${gameSlugs.map(() => '(slug = ? OR slug LIKE ?)').join(' OR ')}))`)
    params.push(...gameSlugs.flatMap((slug) => [String(slug), `${String(slug)}~%`]))
  }
  const hasFilter = Array.isArray(platforms) || Array.isArray(gameSlugs)
  const only = hasFilter ? ` AND (${allowed.length ? allowed.join(' OR ') : '1 = 0'})` : ''
  const rows = await query(
    `SELECT ${CARD_COLUMNS} FROM games g WHERE hidden = 0 AND home_rank IS NOT NULL${only}
      ORDER BY home_rank ASC, plays DESC, id DESC LIMIT ${n}`,
    params.length ? params : undefined,
  )
  return attachCardRelations(rows)
}

/**
 * 这款游戏最新一条**可见**评论的时间（ISO 8601）；一条都没有就返回空串。
 *
 * 用途只有一个：头条时间因子的 `bytedance:lrDate_time`，平台的字段解释里写的是
 * **「内容最新回复时间」**，不是内容更新时间。以前那里填的是 updated_time 的值，
 * 两个标签永远一模一样，等于把「有没有人回复、最后一条什么时候」谎报了一遍。
 *
 * 可见的定义必须和前台评论列表完全一致（routes/comments.js 的 visible）：
 * `pending_review = 0 AND hidden = 0 AND deleted_at IS NULL` —— 游客待审、管理员隐藏的
 * 和作者自己删的都不算数，
 * 否则会出现「页面上一条回复都看不到，头条那边却显示昨天有新回复」。
 * 走 idx_cmt_game_time (game_id, created_at DESC) 这个索引，是笔很便宜的查询。
 *
 * 整段用 try 兜住：game_comments 是后来 migrate 出来的表，没建表的部署上
 * 这里报错不该把整个详情页拖挂 —— 少一个 meta 标签而已。
 */
async function latestVisibleCommentIso(gameId) {
  try {
    const row = await queryOne(
      'SELECT MAX(created_at) AS latest FROM game_comments WHERE game_id = ? AND pending_review = 0 AND hidden = 0 AND deleted_at IS NULL',
      [gameId],
    )
    return dateTimeIso(row?.latest)
  } catch {
    return ''
  }
}

/** 按 slug 取单款游戏（含关联数据）；不存在返回 undefined */
export async function getGameBySlug(slug) {
  const row = await queryOne('SELECT * FROM games WHERE slug = ?', [slug])
  if (!row) return undefined
  // 只有详情页要 lastCommentAt，所以不放进 attachRelations —— 那条路列表页也走，
  // 一页 24 条就会变成 24 次多余的聚合查询。两者都只依赖 row，并行查（详情页是全站最热的路径）。
  const [[g], lastCommentAt] = await Promise.all([attachRelations([row]), latestVisibleCommentIso(row.id)])
  return lastCommentAt ? { ...g, lastCommentAt } : g
}

/**
 * 外链媒体代理只需要这两列。不能复用 getGameBySlug：那会为了每张侧栏封面再查三张关联表
 * 和最新评论时间，媒体还没开始传，数据库已经先做了一圈完全用不上的工作。
 */
export function getGameMediaBySlug(slug) {
  return queryOne('SELECT cover, video, hidden FROM games WHERE slug = ? LIMIT 1', [slug])
}

/** 按一组 slug 取游戏，返回顺序与传入的 slugs 一致（用于收藏 / 最近列表） */
export async function getGamesBySlugs(slugs) {
  if (!slugs.length) return []
  const holes = slugs.map(() => '?').join(',')
  const rows = await query(`SELECT * FROM games WHERE slug IN (${holes})`, slugs)
  const games = await attachRelations(rows)
  const bySlug = new Map(games.map((g) => [g.slug, g]))
  return slugs.map((s) => bySlug.get(s)).filter(Boolean)
}

/** 各平台的上架游戏数（平台页 / 首页用） */
export function platformCounts() {
  return query('SELECT platform, COUNT(*) AS n FROM games WHERE hidden = 0 GROUP BY platform')
}

/** 精简模式里唯一放行的 Flash slug 数量，用于把可玩的 Flash 平台入口显示出来。 */
export async function verifiedFlashGameCount(slugs) {
  if (!Array.isArray(slugs) || !slugs.length) return 0
  const match = slugs.map(() => '(slug = ? OR slug LIKE ?)').join(' OR ')
  const row = await queryOne(
    `SELECT COUNT(*) AS n FROM games WHERE hidden = 0 AND platform = 'flash' AND (${match})`,
    slugs.flatMap((slug) => [String(slug), `${String(slug)}~%`]),
  )
  return Number(row?.n) || 0
}

/** 各类型的上架游戏数；公开目录可传平台白名单，避免计入前台会 404 的游戏。 */
export function genreCounts(q = {}) {
  const filter = gameFilterParts(q)
  return query(
    `SELECT gg.genre_id AS genre, COUNT(DISTINCT g.id) AS n
       FROM games g JOIN game_genres gg ON gg.game_id = g.id ${filter.join} ${filter.whereSql}
      GROUP BY gg.genre_id`,
    filter.allParams,
  )
}

/**
 * 各开发商的上架游戏数，外加一款「代表作」（该开发商游玩次数最高的那款），
 * 开发商列表页用它做封面。
 *
 * 用窗口函数一次算出「计数 + 每组第一名」，避免为了拿封面把每个开发商的游戏
 * 再各查一遍 —— 那正是 v1 的做法（把全库拉进内存再 groupBy）。
 * MySQL 8.0+ / MariaDB 10.2+ 都支持 ROW_NUMBER()。
 */
export function developerCounts(q = {}) {
  const filter = gameFilterParts(q)
  const baseWhere = filter.whereSql
    ? `${filter.whereSql} AND g.developer <> ''`
    : `WHERE g.developer <> ''`
  return query(
    `WITH RECURSIVE developer_parts AS (
       SELECT g.id, g.slug, g.title, g.title_zh, g.title_i18n, g.title_localized, g.icon, g.cover, g.platform, g.plays,
              TRIM(SUBSTRING_INDEX(REPLACE(g.developer, '，', ','), ',', 1)) AS developer,
              CASE WHEN LOCATE(',', REPLACE(g.developer, '，', ',')) > 0
                   THEN SUBSTRING(REPLACE(g.developer, '，', ','), LOCATE(',', REPLACE(g.developer, '，', ',')) + 1)
                   ELSE '' END AS rest
         FROM games g ${filter.join} ${baseWhere}
       UNION ALL
       SELECT id, slug, title, title_zh, title_i18n, title_localized, icon, cover, platform, plays,
              TRIM(SUBSTRING_INDEX(rest, ',', 1)) AS developer,
              CASE WHEN LOCATE(',', rest) > 0 THEN SUBSTRING(rest, LOCATE(',', rest) + 1) ELSE '' END AS rest
         FROM developer_parts
        WHERE rest <> ''
     )
     SELECT ranked.developer, ranked.n, ranked.slug, ranked.title, ranked.title_zh, ranked.title_i18n, ranked.title_localized,
            ranked.icon, ranked.cover, ranked.platform,
            d.logo, d.description, d.description_en, d.homepage
       FROM (
         SELECT developer, slug, title, title_zh, title_i18n, title_localized, icon, cover, platform,
                COUNT(*)     OVER (PARTITION BY developer)                                 AS n,
                ROW_NUMBER() OVER (PARTITION BY developer ORDER BY plays DESC, id ASC)     AS rn
           FROM developer_parts
          WHERE developer <> ''
       ) ranked
       -- 人工资料是可选的：developers 表空着也能出完整名单，只是没有自定义 logo。
       -- 所以必须是 LEFT JOIN，而且要在 rn = 1 之后接 —— 放进 CTE 里会让每一行
       -- 都去 JOIN 一次，白白多算 N 倍。
       LEFT JOIN developers d ON d.name = ranked.developer
      WHERE ranked.rn = 1
      ORDER BY ranked.n DESC, ranked.developer ASC`,
    filter.allParams,
  )
}

/* ---------------- 开发商的人工资料 ---------------- */

/**
 * 后台用的开发商全名单。
 *
 * 名单的来源仍然是 games.developer（GROUP BY 出来的），developers 表只是往上贴资料 ——
 * 所以这里直接复用 developerCounts()，不再写第二份拆分逗号的 SQL。
 *
 * 另外补上「有资料、但名下已经没有游戏」的孤儿行：改了游戏里的开发商拼写之后
 * 老资料会留在表里，后台看不见就永远删不掉，只能靠这一段捞出来。
 */
export async function listDeveloperProfiles() {
  const [counted, profiles] = await Promise.all([
    developerCounts(),
    query('SELECT name, logo, description, description_en, homepage FROM developers'),
  ])
  const seen = new Set(counted.map((r) => r.developer))
  const orphans = profiles
    .filter((p) => !seen.has(p.name))
    .map((p) => ({ ...p, developer: p.name, n: 0, slug: null }))
  return [...counted, ...orphans]
}

export async function upsertDeveloperProfile(name, data) {
  await query(
    `INSERT INTO developers (name, logo, description, description_en, homepage)
     VALUES (?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE logo = VALUES(logo), description = VALUES(description),
                             description_en = VALUES(description_en), homepage = VALUES(homepage)`,
    [name, data.logo, data.description, data.descriptionEn, data.homepage],
  )
}

export async function deleteDeveloperProfile(name) {
  const r = await query('DELETE FROM developers WHERE name = ?', [name])
  return Number(r?.affectedRows ?? 0) > 0
}

/**
 * 后台概览要的全库聚合。
 *
 * 这些数字必须在数据库里算 —— 前端要算就得先把全库拉下来，正是 v2 要消灭的做法。
 */
export async function adminStats() {
  const [games, plays, rom, posts, users] = await Promise.all([
    queryOne(
      `SELECT COUNT(*) AS total,
              SUM(g.hidden = 0) AS visible,
              SUM(g.hidden = 1) AS hidden,
              SUM(g.hidden = 0 AND ${excludeBuiltinHtml5Sql('g')}
                  AND NOT EXISTS (SELECT 1 FROM game_roms gr WHERE gr.game_id = g.id)) AS visibleWithoutRomBinding
         FROM games g`,
      BUILTIN_WEB_GAME_SLUGS,
    ),
    // 全库之和：下架只是不对外展示，之前攒下的游玩次数还在，
    // 累计值不该因为下架一款热门游戏就往回跳
    queryOne('SELECT COALESCE(SUM(plays), 0) AS n FROM games'),
    // 一次查出「全库已绑 ROM」和「其中已上架的」：
    // 前者是录入进度（常见流程是先隐藏建条目、传完 ROM 再上架），
    // 后者用来反推「已上架但还缺 ROM」——那种条目点进去是玩不了的，属于要立刻修的
    queryOne(
      `SELECT COUNT(DISTINCT gr.game_id) AS total,
              COUNT(DISTINCT CASE WHEN g.hidden = 0 THEN gr.game_id END) AS visible
         FROM game_roms gr JOIN games g ON g.id = gr.game_id`,
    ),
    queryOne('SELECT COUNT(*) AS total, SUM(published = 1) AS published, SUM(published = 0) AS draft FROM posts'),
    queryOne("SELECT COUNT(*) AS total, SUM(status = 'banned') AS banned FROM users"),
  ])
  return {
    games: {
      total: Number(games?.total ?? 0),
      visible: Number(games?.visible ?? 0),
      hidden: Number(games?.hidden ?? 0),
      visibleWithoutRomBinding: Number(games?.visibleWithoutRomBinding ?? 0),
      withRom: Number(rom?.total ?? 0),
      visibleWithRom: Number(rom?.visible ?? 0),
    },
    plays: Number(plays?.n ?? 0),
    posts: {
      total: Number(posts?.total ?? 0),
      published: Number(posts?.published ?? 0),
      draft: Number(posts?.draft ?? 0),
    },
    users: {
      total: Number(users?.total ?? 0),
      banned: Number(users?.banned ?? 0),
    },
  }
}

/* ---------------- 写 ---------------- */

/** 关联表的写入：先全删再插，语义简单且天然幂等 */
async function writeRelations(run, gameId, game, only, actorId = null) {
  if (!only || only.genres) {
    await run('DELETE FROM game_genres WHERE game_id = ?', [gameId])
    // 数据库按 utf8mb4_unicode_ci 判重；类型 ID 是 ASCII 标识，先统一小写，避免 `RPG` / `rpg`
    // 在 JS Set 里不同、写到唯一键时却撞在一起。
    const genres = [...new Set((game.genres ?? [])
      .filter((x) => typeof x === 'string' && x)
      .map((x) => x.toLowerCase()))]
    if (genres.length) {
      await run(
        `INSERT INTO game_genres (game_id, genre_id) VALUES ${genres.map(() => '(?, ?)').join(', ')}
         ON DUPLICATE KEY UPDATE genre_id = VALUES(genre_id)`,
        genres.flatMap((gid) => [gameId, gid]),
      )
    }
  }
  if (!only || only.tags) {
    await run('DELETE FROM game_tags WHERE game_id = ?', [gameId])
    const tags = [...new Set((game.tags ?? []).map((t) => String(t).trim()).filter(Boolean))]
    if (tags.length) {
      await run(
        `INSERT INTO game_tags (game_id, tag) VALUES ${tags.map(() => '(?, ?)').join(', ')}
         ON DUPLICATE KEY UPDATE tag = VALUES(tag)`,
        tags.flatMap((t) => [gameId, t]),
      )
    }
  }
  if (!only || only.roms) {
    // ROM 存储页的 PATCH 只传 ROM key。重建关联表时保留仍指向同一 ZIP 的入口，
    // 换了 key 的槽不能继承旧入口，否则可能启动新包里碰巧同名的错误程序。
    const previous = await run('SELECT lang, object_key, backup_key, dos_executable, dos_startup_commands, dos_sockdrive, bundle_assets, bundle_entry FROM game_roms WHERE game_id = ?', [gameId])
    const roms = romRelationRows(game, previous, Boolean(only))
    await run('DELETE FROM game_roms WHERE game_id = ?', [gameId])
    if (roms.length) {
      await run(
        `INSERT INTO game_roms (game_id, lang, object_key, backup_key, dos_executable, dos_startup_commands, dos_sockdrive, bundle_assets, bundle_entry) VALUES ${roms.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}`,
        roms.flatMap((row) => [gameId, row.lang, row.key, row.backupKey, row.dosExecutable, row.dosStartupCommands, row.dosSockdrive, row.bundleAssets.length ? JSON.stringify(row.bundleAssets) : null, row.bundleEntry]),
      )
    }
    // 详情页「贡献者」：新增 / 换了对象的语言槽记到这个人名下。通用槽不是语言版本，不算。
    if (actorId) {
      const langs = changedRomLangs(previous, roms).filter((lang) => lang !== GENERIC_ROM_LANG)
      await recordMaintainers(run, gameId, actorId, langs)
    }
  }
}

/**
 * 重建一款游戏的搜索索引行。
 *
 * 每次写游戏都整条删掉重插，而不是算差量 —— 一款游戏也就几十个 token，
 * 删插比对比便宜得多，而且不会因为漏算差量留下过期 token
 * （改了译名之后旧译名还能搜到，是最难发现的那种 bug）。
 */
async function reindexGame(run, gameId, game) {
  await run('DELETE FROM game_search_tokens WHERE game_id = ?', [gameId])
  const convertedTitles = readI18nMap(game.titleI18n ?? game.title_i18n) ?? {}
  const localizedTitles = readI18nMap(game.titleLocalized ?? game.title_localized) ?? {}
  const tokens = buildGameTokens({
    title: game.title,
    title_zh: game.titleZh ?? game.title_zh,
    developer: game.developer,
    tags: game.tags,
    aliases: [
      ...(game.aliases ?? []),
      ...Object.values(convertedTitles),
      ...Object.values(localizedTitles ?? {}),
    ],
    // 繁体标题是中文，可用拼音；日文汉字标题不能按中文读音误造别名。
    pinyinAliases: [convertedTitles['zh-Hant'], localizedTitles['zh-Hant']].filter(Boolean),
  })
  if (!tokens.size) return
  const rows = [...tokens]
  // 分批插：一款游戏的 token 通常几十个，但标题特别长时可能上百，
  // 一条 INSERT 塞太多占位符会顶到 max_allowed_packet
  const CHUNK = 200
  for (let i = 0; i < rows.length; i += CHUNK) {
    const part = rows.slice(i, i + CHUNK)
    await run(
      `INSERT INTO game_search_tokens (token, game_id, weight) VALUES ${part.map(() => '(?, ?, ?)').join(', ')}
       ON DUPLICATE KEY UPDATE weight = VALUES(weight)`,
      part.flatMap(([token, weight]) => [token, gameId, weight]),
    )
  }
}

/**
 * 写一款游戏的主表与关联表。
 *
 * createOnly 不能用「先 SELECT、不存在再 UPSERT」代替：两个管理员同时新增同一个 slug 时，
 * 两边都可能先读到不存在，后到的那次就会静默覆盖先到者。让数据库唯一索引裁决 INSERT，
 * 才能把这类竞态稳定地变成 409，而不是数据丢失。
 */
async function persistGameWithRun(run, slug, game, createOnly, actorId = null) {
  const row = gameApiToRow({ ...game, slug })
  // 锁住旧绑定，保证并发编辑时只回收这次实际替换的封面。
  const previous = createOnly ? [] : await run('SELECT cover FROM games WHERE slug = ? FOR UPDATE', [slug])
  const cols = Object.keys(row)
  const insert = `INSERT INTO games (${cols.map((c) => `\`${c}\``).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`
  if (createOnly) {
    await run(insert, cols.map((c) => row[c]))
  } else {
    const updates = cols.filter((c) => c !== 'slug').map((c) => `\`${c}\` = VALUES(\`${c}\`)`).join(', ')
    await run(`${insert} ON DUPLICATE KEY UPDATE ${updates}`, cols.map((c) => row[c]))
  }
  if (previous.length) await queueSupersededCover(run, previous[0].cover, row.cover)
  // 拿不到 insertId 时（走了 UPDATE 分支）再查一次
  const [{ id }] = await run('SELECT id FROM games WHERE slug = ?', [slug])
  // 整体覆盖：description / description_en 必然都重新写入了，按需缓存全部作废。
  // 不在这里清的话，玩家点过翻译的多语言版本会和新的基准对不上，但前端看不出来。
  await run('UPDATE games SET title_i18n = NULL, description_i18n = NULL WHERE id = ?', [id])
  // 发布人只在新建时记一次，之后的整体覆盖不改它
  if (createOnly && actorId) await recordSubmitter(run, id, actorId)
  await writeRelations(run, id, game, undefined, actorId)
  // 联机人数在 ROM 绑定写完之后重算（auto 模式按 ROM 推断，见 netplay-auto.js）
  await syncNetplayDerived(run, id, { mode: netplayModeFromInput(game) })
  await reindexGame(run, id, { ...game, slug })
  return id
}

async function persistGame(slug, game, createOnly, actorId = null) {
  return withTransaction((run) => persistGameWithRun(run, slug, game, createOnly, actorId))
}

/** 记发布人；缺列（没跑迁移）时跳过，新建游戏照常成功。只填空值，不覆盖已有发布人。 */
export async function recordSubmitter(run, gameId, userId) {
  try {
    await run('UPDATE games SET submitted_by = ?, updated_at = updated_at WHERE id = ? AND submitted_by IS NULL', [String(userId), gameId])
  } catch (error) {
    if (error?.code !== 'ER_BAD_FIELD_ERROR') throw error
  }
}

/** 原子新增：slug 已存在时由唯一索引拒绝，绝不覆盖旧游戏。 */
export async function createGame(slug, game, actorId = null) {
  return persistGame(slug, game, true, actorId)
}

/** 在调用方事务里新增游戏；用于让“游戏记录”和入库任务的发布状态原子提交。 */
export async function createGameInTransaction(run, slug, game) {
  return persistGameWithRun(run, slug, game, true)
}

/**
 * 新增 / 整体覆盖一款游戏（批量导入与明确的编辑操作）。主表和三张关联表在同一个事务里，
 * 中途失败不会留下「主表写了、类型没写」这种半成品。
 */
export async function upsertGame(slug, game, actorId = null) {
  return persistGame(slug, game, false, actorId)
}

/**
 * 后台首次导入与文章一并提交，避免第 N 款游戏写库失败后留下半批内容。
 * 调用方须先完整验证输入，再在一个事务中调用本函数。
 */
export async function upsertGamesInTransaction(run, games) {
  const ids = []
  for (const game of games) {
    ids.push(await persistGameWithRun(run, String(game.slug), game, false))
  }
  return ids
}

/** 局部更新（PATCH）。只动请求里带到的列和关联表。 */
export async function patchGame(slug, patchRow, relations, game, actorId = null) {
  return withTransaction(async (run) => {
    const found = await run('SELECT id, cover FROM games WHERE slug = ? FOR UPDATE', [slug])
    if (!found.length) return null
    const id = found[0].id
    if (Object.keys(patchRow).length) {
      const sets = Object.keys(patchRow).map((c) => `\`${c}\` = ?`).join(', ')
      await run(`UPDATE games SET ${sets} WHERE id = ?`, [...Object.values(patchRow), id])
      if (Object.hasOwn(patchRow, 'cover')) await queueSupersededCover(run, found[0].cover, patchRow.cover)
      // 简介基准一改，所有按需翻译的缓存都失去锚点 —— 一并清掉。
      // 改 cover 之类完全不影响翻译，因此只有碰过基准字段才清
      if ('description' in patchRow || 'description_en' in patchRow) {
        await run('UPDATE games SET description_i18n = NULL WHERE id = ?', [id])
      }
      // 中文译名改了，它的繁体版跟着作废。**只看 title_zh**：title 是原名，
      // 而 title_i18n 里只有 zh-Hant 一个键、是从 title_zh 转出来的，改原名与它无关。
      if ('title_zh' in patchRow) {
        await run('UPDATE games SET title_i18n = NULL WHERE id = ?', [id])
      }
    }
    if (relations.genres || relations.tags || relations.roms) {
      await writeRelations(run, id, game, relations, actorId)
    }
    // 换了 ROM、平台或联机模式都可能改变生效人数；没变时这一步只是一次读
    await syncNetplayDerived(run, id, { mode: netplayModeFromInput(game) })
    // PATCH 可能只改了标题、也可能只改了标签，两者都会影响索引。
    // 与其判断「这次改动是否涉及可搜索字段」，不如从库里读回完整一行重建 ——
    // 判断漏一个字段就是搜不到，代价远大于多跑一次几十行的插入。
    const [row] = await run(
      'SELECT g.title, g.title_zh, g.title_i18n, g.title_localized, g.developer FROM games g WHERE g.id = ?',
      [id],
    )
    const tagRows = await run('SELECT tag FROM game_tags WHERE game_id = ?', [id])
    await reindexGame(run, id, { ...row, tags: tagRows.map((t) => t.tag) })
    return id
  })
}

/* ---------------- 按需翻译缓存 ---------------- */

/**
 * 把 description_i18n 整个置成 lang -> text 的对象（合并写，不会动其它已翻译的语言）。
 * 用 MySQL 的 JSON_SET 增量更新：已有的 zh-Hant 不动、只加 / 改这一项。
 *
 * 单独一条 SQL 比读出来 → 解构 → 写回少一条往返，锁持有时间也短一截；
 * 多个人同时给一款游戏的不同语言翻不会撞车，因为 JSON_SET 对 key 的写是原子的。
 *
 * @param {string} slug
 * @param {string} lang   站点语言代码（'zh-Hant' / 'es' / ...），不是火山 API 短码
 * @param {string} text   已翻译的文本
 * @returns {Promise<boolean>} true = 有行被更新
 */
export async function writeDescriptionTranslation(slug, lang, text, sourceGuard = null) {
  if (!/^[a-zA-Z-]{2,10}$/.test(lang)) throw new Error('lang 必须是合法的语言代码')
  const safeText = String(text ?? '').slice(0, 4000) // 防御性截断，正常简介撑死几百字
  // JSON_OBJECT 的参数形式不支持「key 是变量」—— 用 JSON_QUOTE 包住 lang 当 key，
  // JSON_QUOTE 包住 text 当 value，双层转义由 MySQL 自己做，应用层不需要担心单引号
  const r = await query(
    `UPDATE games SET description_i18n = JSON_SET(
       COALESCE(description_i18n, JSON_OBJECT()),
       ?,
       CAST(? AS JSON)
     ),
       -- 译文缓存不是内容编辑：保留 updated_at，封面 ?v= 版本（gameMedia.ts）才不会被访客翻译刷新
       updated_at = updated_at
     WHERE slug = ?${sourceGuard ? ' AND COALESCE(description, \'\') = ? AND COALESCE(description_en, \'\') = ?' : ''}`,
    sourceGuard
      ? [jsonMemberPath(lang), JSON.stringify(safeText), slug, String(sourceGuard.description ?? ''), String(sourceGuard.descriptionEn ?? '')]
      : [jsonMemberPath(lang), JSON.stringify(safeText), slug],
  )
  return r.affectedRows > 0
}

/**
 * 写入一款游戏的人工本地化简介；只合并目标语言，避免并发推送覆盖其它语言。
 * 与 description_i18n（玩家端机器翻译缓存）分列存储，供后台表单和 SEO 页面使用。
 */
export async function writeLocalizedGameDescription(slug, lang, text) {
  if (!/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})?$/.test(lang)) {
    throw new Error('lang 必须是合法的站点语言代码')
  }
  const safeText = String(text ?? '').trim()
  if (!safeText || safeText.length > 4000) throw new Error('简介必须为 1～4000 个字符')
  const result = await query(
    `UPDATE games SET description_localized = JSON_SET(
       COALESCE(description_localized, JSON_OBJECT()),
       ?,
       CAST(? AS JSON)
     ) WHERE slug = ?`,
    [jsonMemberPath(lang), JSON.stringify(safeText), slug],
  )
  return result.affectedRows > 0
}

/**
 * 分页列出已绑定站点 ROM 语言的简介状态。JSON 读取路径只由站点语言常量生成，
 * 查询不先拉整张游戏表到 Node；状态筛选、游标和 limit 都在 MySQL 里执行。
 */
export async function listLocalizedGameDescriptions({ status, lang, after, limit }) {
  const languages = SITE_LANGUAGES.map(({ code }) => code).filter((code) => code !== 'zh-Hans' && code !== 'en')
  const textExpr = `CASE gr.lang ${languages.map((code) =>
    `WHEN '${code}' THEN JSON_UNQUOTE(JSON_EXTRACT(g.description_localized, '${jsonMemberPath(code)}'))`,
  ).join(' ')} ELSE NULL END`
  const where = [
    `gr.lang IN (${languages.map(() => '?').join(', ')})`,
    'CHAR_LENGTH(TRIM(gr.object_key)) > 0',
  ]
  const params = [...languages]

  if (lang) {
    where.push('gr.lang = ?')
    params.push(lang)
  }
  if (status === 'missing') where.push(`NULLIF(TRIM(${textExpr}), '') IS NULL`)
  else if (status === 'filled') where.push(`NULLIF(TRIM(${textExpr}), '') IS NOT NULL`)
  if (after) {
    where.push('(g.id > ? OR (g.id = ? AND gr.lang > ?))')
    params.push(after.id, after.id, after.lang)
  }

  params.push(limit + 1)
  const rows = await query(
    `SELECT CAST(g.id AS CHAR) AS cursor_id, g.slug, gr.lang,
            ${textExpr} AS localized_text,
            COALESCE(NULLIF(TRIM(g.description_en), ''), NULLIF(TRIM(g.description), '')) AS source_text,
            CASE WHEN NULLIF(TRIM(g.description_en), '') IS NOT NULL THEN 'en'
                 WHEN NULLIF(TRIM(g.description), '') IS NOT NULL THEN 'zh-Hans'
                 ELSE NULL END AS source_lang
       FROM games g
       JOIN game_roms gr ON gr.game_id = g.id
      WHERE ${where.join(' AND ')}
      ORDER BY g.id ASC, gr.lang ASC
      LIMIT ?`,
    params,
  )
  return rows.map((row) => ({
    cursorId: String(row.cursor_id),
    slug: String(row.slug),
    lang: String(row.lang),
    text: typeof row.localized_text === 'string' && row.localized_text.trim() ? row.localized_text.trim() : null,
    sourceText: typeof row.source_text === 'string' && row.source_text.trim() ? row.source_text.trim() : null,
    sourceLang: row.source_lang ? String(row.source_lang) : null,
  }))
}

/**
 * 把 title_i18n 里某个语言的译名写进去（合并写，同 writeDescriptionTranslation）。
 *
 * 实际只会被 `'zh-Hant'` 调用；其它语言的人工校对标题单独保存在 title_localized。
 * 截断到 200 字符和 `title_zh VARCHAR(200)` 对齐：译名比原名长的情况不存在
 * （简繁是一对一的字映射），真超了说明传错了东西，截断比写进一坨脏数据好。
 *
 * @param {string} slug
 * @param {string} lang 站点语言代码
 * @param {string} text 译名
 * @returns {Promise<boolean>} true = 有行被更新
 */
export async function writeTitleTranslation(slug, lang, text) {
  if (!/^[a-zA-Z-]{2,10}$/.test(lang)) throw new Error('lang 必须是合法的语言代码')
  const safeText = String(text ?? '').slice(0, 200)
  const r = await query(
    `UPDATE games SET title_i18n = JSON_SET(
       COALESCE(title_i18n, JSON_OBJECT()),
       ?,
       CAST(? AS JSON)
     ),
       -- 译文缓存不是内容编辑：保留 updated_at，封面 ?v= 版本（gameMedia.ts）才不会被访客翻译刷新
       updated_at = updated_at
     WHERE slug = ?`,
    [jsonMemberPath(lang), JSON.stringify(safeText), slug],
  )
  return r.affectedRows > 0
}

/** 删除前保存素材清单，避免外键级联后丢失关联信息。 */
export async function deleteGame(slug) {
  return withTransaction(async (run) => {
    const [game] = await run('SELECT * FROM games WHERE slug = ? FOR UPDATE', [slug])
    if (!game) return false
    const roms = await run('SELECT * FROM game_roms WHERE game_id = ? FOR UPDATE', [game.id])
    const assets = gameAssetRefs(game, roms)
    if (assets.keys.length || assets.prefixes.length) {
      await run('INSERT INTO game_asset_cleanup (assets) VALUES (?)', [JSON.stringify(assets)])
    }
    await run('DELETE FROM games WHERE id = ?', [game.id])
    return true
  })
}

/**
 * 记一次游玩。同一身份对同一款游戏只算一次，只对已上架的游戏生效。
 *
 * 去重靠 game_plays 的主键 (game_id, kind, identity)：
 * INSERT IGNORE 真插进去了才 +1；撞了唯一键说明这个人已经玩过，直接跳过。
 * 并发的两次上报也不会双记 —— 谁先插进去谁算数，这是数据库保证的，
 * 不是应用层「先查再写」判出来的（那中间有窗口，压测时必翻车）。
 *
 * 第一条语句用 INSERT ... SELECT 而不是先查 id 再插，省一次往返；
 * 游戏不存在或已下架时 SELECT 出不来行，自然什么也插不进去。
 *
 * 没放进事务里是有意的：这是全站写入最频繁的一条路径，而事务要独占一条
 * 连接池里的连接（池一共 10 条）。真正重要的不变式「不能重复计数」已经
 * 由唯一键锁死了；万一进程恰好在两条语句中间挂掉，最坏结果是某次游玩
 * 记进了名单但没加上计数 —— 一个热度数字少 1，可以接受。
 *
 * @param {string} slug     游戏
 * @param {'u'|'i'} kind    身份类型：账号 / IP，见 playcount.js
 * @param {string} identity 身份摘要（HMAC，不是明文）
 * @returns {Promise<boolean>} 这次有没有真的计上
 */
export async function recordPlay(slug, kind, identity) {
  const ins = await query(
    'INSERT IGNORE INTO game_plays (game_id, kind, identity) SELECT id, ?, ? FROM games WHERE slug = ? AND hidden = 0',
    [kind, identity, slug],
  )
  // 0 行 = 这个人已经玩过，或者这款游戏不存在 / 已下架
  if (ins.affectedRows === 0) return false
  // updated_at 现在会作为搜索引擎的「内容更新时间」。游玩数只是热度计数，
  // 显式保留原值，避免每来一个新玩家就把老游戏伪装成刚更新的内容。
  await query('UPDATE games SET plays = plays + 1, updated_at = updated_at WHERE slug = ? AND hidden = 0', [slug])
  return true
}

export { GENERIC_ROM_LANG, MAX_PAGE_SIZE }
