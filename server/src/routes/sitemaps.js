import { query } from '../db.js'
import { CACHE } from '../cache.js'
import { localizedPublicUrl, publicSiteUrl, sitemapImagePublicUrl } from '../site-urls.js'
import { SITE_DEFAULT_LANGUAGE, SITE_LANGUAGES } from '../../../shared/site-languages.js'
import { ENABLED_PLATFORM_IDS, GENRE_IDS } from '../../../shared/site-taxonomy.js'
import { gameHasRomForLanguage } from '../../../shared/rom-language-seo.js'
import { shouldIndexCollection } from '../../../shared/collection-seo.js'

/**
 * 只收前台真能打开的平台。GameDetailPage 对不在 ENABLED_PLATFORM_IDS 里的平台直接回 404，
 * 以前 sitemap 只按 hidden = 0 过滤 —— 下线平台（n64 / segaMD / ws …）上的游戏被主动提交给
 * 搜索引擎，抓回来全是 404，Search Console 里堆一片「已提交的网址返回 404」。
 * 名单是代码里的常量，不来自请求，直接拼进 SQL 是安全的（仍按字面量转义一遍）。
 */
const ENABLED_PLATFORM_SQL = ENABLED_PLATFORM_IDS.length
  ? ` AND platform IN (${ENABLED_PLATFORM_IDS.map((id) => `'${String(id).replace(/[^a-z0-9_-]/gi, '')}'`).join(', ')})`
  : ''

const XML_HEADER = '<?xml version="1.0" encoding="UTF-8"?>'
const languageCodes = new Set(SITE_LANGUAGES.map((item) => item.code))

const escapeXml = (value) => String(value)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&apos;')

function dateOnly(value) {
  // null / undefined 必须先挡掉：new Date(null) 是 1970-01-01（合法日期！），
  // 会给 sitemap 写进一个「1970 年最后修改」的 lastmod，比不写 lastmod 更糟。
  if (!value) return ''
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.valueOf()) ? '' : date.toISOString().slice(0, 10)
}

/**
 * 一份 <urlset>：把「路径前缀 + slug」按某种语言展开。
 *
 * 游戏和文章共用这一个生成器。两边唯一的差别是路径前缀和 lastmod 取哪几列，
 * 各写一份的话，下次改转义、改 lastmod 兜底顺序或者加字段，就会出现
 * 「游戏 sitemap 改了、文章 sitemap 没改」这种只有逐行比对才看得出来的偏差。
 */
const IMAGE_NS = 'http://www.google.com/schemas/sitemap-image/1.1'

/**
 * 一条 <image:image>。
 *
 * ⚠️ 只输出 <image:loc>。<image:title>、<image:caption>、<image:license>、
 * <image:geo_location> 这四个标签 Google 已经在 2022 年那次「sitemap 扩展大扫除」里
 * 停止支持了 —— 现在写进去不会报错，但完全不被读取，只是白白让每份 sitemap 变大。
 * 图片的替代文字和标题靠页面里的 alt 与结构化数据表达，不靠 sitemap。
 */
const imageTag = (url) => `\n    <image:image>\n      <image:loc>${escapeXml(url)}</image:loc>\n    </image:image>`

/**
 * 一份 <urlset>：把若干行数据按某种语言展开成带 hreflang 前缀的 URL。
 *
 * 游戏、文章、平台/类型三份 sitemap 共用这一个生成器，差别只在三个回调：
 * pathOf（与语言无关的站内路径）、lastmodOf、imageOf。各写一份的话，下次改转义、
 * 改 lastmod 兜底顺序或者加字段，就会出现「游戏 sitemap 改了、别的没改」
 * 这种只有逐行比对才看得出来的偏差。
 *
 * imageOf 返回图片绝对地址或空串。只有真的有图时才声明 image 命名空间 ——
 * 一份图片一张都没有的 sitemap 还挂着 xmlns:image，纯属噪音。
 */
function buildUrlsetSitemap(rows, language, siteUrl, pathOf, lastmodOf, imageOf) {
  if (!languageCodes.has(language)) throw new Error(`不支持的 sitemap 语言：${language}`)
  let hasImage = false
  const entries = rows.map((row) => {
    const loc = localizedPublicUrl(pathOf(row), language, siteUrl)
    const lastmod = dateOnly(lastmodOf(row))
    const image = imageOf ? imageOf(row) : ''
    if (image) hasImage = true
    return `  <url>\n    <loc>${escapeXml(loc)}</loc>${lastmod ? `\n    <lastmod>${lastmod}</lastmod>` : ''}${image ? imageTag(image) : ''}\n  </url>`
  })
  const ns = `xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"${hasImage ? ` xmlns:image="${IMAGE_NS}"` : ''}`
  return `${XML_HEADER}\n<urlset ${ns}>\n${entries.join('\n')}\n</urlset>\n`
}

/**
 * 从 JSON 列里取某个语言的译文。
 *
 * mysql2 会把 JSON 列直接解析成对象，但同一份代码也可能读到字符串
 * （不同驱动版本、或者列被存成了 TEXT），所以两种形状都认。认不出就当没翻译。
 */
function i18nText(raw, language) {
  let map = raw
  if (typeof map === 'string') {
    try {
      map = JSON.parse(map)
    } catch {
      return ''
    }
  }
  if (!map || typeof map !== 'object' || Array.isArray(map)) return ''
  const value = map[language]
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 这一行内容在 `language` 下**有没有真正属于这门语言的正文**。
 *
 * ── 为什么 sitemap 要管这件事 ────────────────────────────────
 * 游戏目录会持续增长，不能按「游戏数 × 站点语言数」把所有组合都交给 Google。而译文是
 * **按需生成**的（见 [[8bitgo-i18n-content]] 那套 pretranslate）：没生成的语言，
 * 页面正文会一路回退到英文简介、繁体回退到简体（`i18nData.ts` 的 gameDescription
 * 就是这么写的，那是刻意的用户体验兜底，不是 bug）。
 *
 * 对读者这个兜底是好事，对搜索引擎是灾难：/de/、/es/、/fr/、/it/、/ja/ 五份页面的
 * 正文会是**同一段英文**。Google 抓上几条就得出「这站的 URL 不值得抓」的结论，
 * 剩下的全落进「已发现 - 尚未编入索引」（2026-09-08 实测：1,952 条里 929 条如此），
 * 顺带把真正有内容的页面也拖慢。抓取预算是全站共享的，喂重复页 = 从正文页那里偷。
 *
 * 所以规则是：**sitemap 只承诺那些正文确实是这门语言的 URL**。
 * 译文一生成，这里下一次被抓时就自动带上了 —— 不需要重新部署，也不用手工维护名单。
 *
 * ⚠️ 页面本身照旧可访问；head 里的 hreflang 也只列真正有正文的语言，和这里保持一致。
 * 未翻译 URL 会 canonical 到它实际回退显示的英文或简体版本。
 *
 * ⚠️ 基准语言（zh-Hans）也要有正文才主动提交。页面本身仍可访问，简介补齐后会自动
 * 回到 sitemap；但把只有标题和播放器的薄页交给 Google，只会消耗本来就紧张的抓取预算。
 * 2026-09-29 的 GSC 报告里，38 款缺少基准简介的游戏有 27 款落在
 * 「已发现 - 尚未编入索引」，证明「无条件保留」并没有帮助它们被收录。
 *
 * @param row 数据库行
 * @param language 站点语言码（已经过 languageCodes 校验）
 * @param cols `{ base: 'description', i18n: 'description_i18n', localized: 'description_localized', en: 'description_en' }` —— 正文列名，
 *             `en` 是「这门语言有独立基准列」的特例（游戏的英文简介是单独一列，文章没有）
 */
export function hasLocalizedBody(row, language, cols = {}) {
  // 没传 base 时保留通用 helper 过去的语义；游戏 sitemap 会明确传入 description。
  if (language === SITE_DEFAULT_LANGUAGE) {
    return !cols.base || Boolean(String(row?.[cols.base] ?? '').trim())
  }
  if (cols.localized && i18nText(row?.[cols.localized], language)) return true
  if (cols.i18n && i18nText(row?.[cols.i18n], language)) return true
  // 英文简介在 games 里是独立的一列，不在 description_i18n 里
  if (language === 'en' && cols.en && String(row?.[cols.en] ?? '').trim()) return true
  return false
}

/**
 * 详情页可以把不匹配的 ROM 回退到其它语言，方便玩家；但 sitemap 不能把这种回退页
 * 当成一份「本语言可玩」的独立内容提交。正文和默认 ROM 同时具备才收录。
 *
 * `gameHasRomForLanguage` 对没有查询 ROM 关联的旧行保持放行，避免迁移窗口把全部
 * sitemap 清空；主查询明确带 `rom_languages`，所以生产正常路径会严格执行此判断。
 */
export function hasIndexableGameLanguage(row, language) {
  return hasLocalizedBody(row, language, {
    base: 'description',
    i18n: 'description_i18n',
    localized: 'description_localized',
    en: 'description_en',
  }) && gameHasRomForLanguage(row, language)
}

/**
 * 文章的标题、摘要、正文是三份独立 JSON；只翻其中一份仍然是半中文页面。
 * 三项都齐才允许进入该语言 sitemap，这个判据要和前端 postSeoLanguagePlan 保持一致。
 */
export function hasLocalizedPostBody(row, language) {
  if (language === SITE_DEFAULT_LANGUAGE) return true
  return ['title_i18n', 'excerpt_i18n', 'content_i18n']
    .every((column) => Boolean(i18nText(row?.[column], language)))
}

/** 多语言简介列在数据库里不存在（migrate 还没跑），已经退回过一次 */
const missingI18nColumns = new Set()
const missingLocalizedDescriptionColumns = new Set()
const isUnknownColumn = (error) =>
  error?.code === 'ER_BAD_FIELD_ERROR' || /unknown column/i.test(String(error?.message || ''))

/**
 * 取 sitemap 的数据行：先按最新的「人工简介 + 译文列」查；新列缺失时退回旧版译文查询，
 * 两类多语言列都缺失才退回原查询，
 * 并**回报这一份数据到底带不带译文列**（`gate`）。
 *
 * 为什么要退回：译文列是靠 `npm run migrate` 加的，而这个仓库的常态是
 * **代码先上、迁移后跑**（见 [[8bitgo-local-env]]）。那个空窗期里如果直接抛，
 * sitemap.xml 会变成 500 —— 搜索引擎拿不到任何 URL，比「多提交了几百条重复页」
 * 严重得多。**记下来不再重试**：sitemap 是给爬虫打的，别为每次抓取都白扔一条错查询；
 * migrate 跑完之后进程重启一次就自然恢复。
 *
 * ⚠️ `gate` 这个返回值不是可选的讲究，是这段的**要害**：退回来的行里根本没有
 * 多语言简介列，此时若照旧按 hasLocalizedBody 过滤，
 * 每一行都会被判成「没有译文」—— 7 种语言的 sitemap 会**全部变成空的**，
 * 比不做这个功能糟糕一百倍，而且看不出来（XML 合法、HTTP 200、日志安静）。
 * 所以列不在时必须整个关掉过滤，退回「展开全部语言」的旧行为。
 */
async function sitemapRows(key, sqlWithI18n, sqlPlain, sqlWithLegacyI18n) {
  if (!missingI18nColumns.has(key) && !missingLocalizedDescriptionColumns.has(key)) {
    try {
      return { rows: await query(sqlWithI18n), gate: true }
    } catch (error) {
      if (!isUnknownColumn(error)) throw error
      if (sqlWithLegacyI18n) {
        missingLocalizedDescriptionColumns.add(key)
        console.warn(`[sitemap] ${key}：数据库还没有逐语言人工简介列，暂用自动译文继续精确门控（跑 npm run migrate 再重启即可）`)
      } else {
        missingI18nColumns.add(key)
        console.warn(`[sitemap] ${key}：数据库还没有多语言简介列，这一份退回「展开全部语言」（跑 npm run migrate 再重启即可）：`, error.message)
      }
    }
  }
  if (!missingI18nColumns.has(key) && sqlWithLegacyI18n) {
    try {
      return { rows: await query(sqlWithLegacyI18n), gate: true }
    } catch (error) {
      if (!isUnknownColumn(error)) throw error
      missingI18nColumns.add(key)
      console.warn(`[sitemap] ${key}：数据库还没有自动译文列，这一份退回「展开全部语言」（跑 npm run migrate 再重启即可）：`, error.message)
    }
  }
  return { rows: await query(sqlPlain), gate: false }
}

/**
 * 每种语言单独一份，避免游戏增长后「游戏数 × 8 种语言」撞上单份 sitemap
 * 最多 50,000 URL 的协议上限。各语言之间的关系由页面 head 的 hreflang 说明。
 */
export function buildGameSitemap(rows, language, siteUrl = publicSiteUrl(), { gate = true } = {}) {
  return buildUrlsetSitemap(
    // 只承诺正文和默认 ROM 都确实属于这门语言的游戏，见 hasIndexableGameLanguage。
    // gate=false 是「这批行里没有译文列」，此时不能过滤，见 sitemapRows
    gate
      ? rows.filter((row) => hasIndexableGameLanguage(row, language))
      : rows,
    language,
    siteUrl,
    (row) => `/games/${encodeURIComponent(String(row.slug))}`,
    (row) => row.updated_at || row.created_at || row.added_at,
    // 只提交本站可验证域名上的图片；第三方热链无法证明归属，见 sitemapImagePublicUrl。
    // 没绑封面的游戏用的是程序生成的渐变块，不是真图片，跳过。
    (row) => sitemapImagePublicUrl(row.cover, siteUrl),
  )
}

/** 始终从数据库读取上架游戏，后台新增后不需要等下一次前端构建。 */
export async function gameSitemap(req, res, next) {
  try {
    const language = String(req.params.language || '')
    if (!languageCodes.has(language)) {
      return res.status(404).set('Cache-Control', CACHE.notFound).type('text/plain').send('Not Found')
    }
    const { rows, gate } = await sitemapRows(
      'games',
      `SELECT slug, cover, added_at, created_at, updated_at, description, description_en, description_i18n, description_localized, COALESCE((SELECT GROUP_CONCAT(DISTINCT gr.lang ORDER BY gr.lang) FROM game_roms gr WHERE gr.game_id = games.id AND CHAR_LENGTH(TRIM(gr.object_key)) > 0), '') AS rom_languages FROM games WHERE hidden = 0${ENABLED_PLATFORM_SQL} ORDER BY id ASC`,
      `SELECT slug, cover, added_at, created_at, updated_at, description, COALESCE((SELECT GROUP_CONCAT(DISTINCT gr.lang ORDER BY gr.lang) FROM game_roms gr WHERE gr.game_id = games.id AND CHAR_LENGTH(TRIM(gr.object_key)) > 0), '') AS rom_languages FROM games WHERE hidden = 0${ENABLED_PLATFORM_SQL} ORDER BY id ASC`,
      `SELECT slug, cover, added_at, created_at, updated_at, description, description_en, description_i18n, COALESCE((SELECT GROUP_CONCAT(DISTINCT gr.lang ORDER BY gr.lang) FROM game_roms gr WHERE gr.game_id = games.id AND CHAR_LENGTH(TRIM(gr.object_key)) > 0), '') AS rom_languages FROM games WHERE hidden = 0${ENABLED_PLATFORM_SQL} ORDER BY id ASC`,
    )
    res.setHeader('Cache-Control', CACHE.meta)
    res.setHeader('Vary', 'Accept-Encoding')
    res.type('application/xml; charset=utf-8').send(buildGameSitemap(rows, language, publicSiteUrl(), { gate }))
  } catch (error) {
    next(error)
  }
}


/* ---------------- 文章 sitemap ---------------- */

/**
 * 和游戏 sitemap 同构，单独一份的理由也一样：后台随时能发文章，
 * 烘进构建产物的话，不重新部署就永远进不了 sitemap。
 */
export function buildPostSitemap(rows, language, siteUrl = publicSiteUrl(), { gate = true } = {}) {
  // `date` 是作者手填的发布日期，可能留空也可能是未来日期，所以只当最后的兜底。
  return buildUrlsetSitemap(
    // 文章要标题、摘要、正文三项都齐；只看正文会把半翻译页面主动提交出去。
    gate ? rows.filter((row) => hasLocalizedPostBody(row, language)) : rows,
    language,
    siteUrl,
    (row) => `/blog/${encodeURIComponent(String(row.slug))}`,
    (row) => row.updated_at || row.created_at || row.date,
  )
}

/** 只收已发布的文章：草稿在前台是 404，进 sitemap 等于主动提交一批错误页。 */
export async function postSitemap(req, res, next) {
  try {
    const language = String(req.params.language || '')
    if (!languageCodes.has(language)) {
      return res.status(404).set('Cache-Control', CACHE.notFound).type('text/plain').send('Not Found')
    }
    const { rows, gate } = await sitemapRows(
      'posts',
      'SELECT slug, `date`, created_at, updated_at, title_i18n, excerpt_i18n, content_i18n FROM posts WHERE published = 1 ORDER BY id ASC',
      'SELECT slug, `date`, created_at, updated_at FROM posts WHERE published = 1 ORDER BY id ASC',
    )
    res.setHeader('Cache-Control', CACHE.meta)
    res.setHeader('Vary', 'Accept-Encoding')
    res.type('application/xml; charset=utf-8').send(buildPostSitemap(rows, language, publicSiteUrl(), { gate }))
  } catch (error) {
    next(error)
  }
}


/* ---------------- 平台 / 类型 / ROM 语言 sitemap ---------------- */

/**
 * 平台页、类型页与按真实 ROM 语言筛选的目录页。
 *
 * 这些页面是主要的搜索入口（/platforms/nes、/genres/action、/rom-language/ja …），有独立的 H1、
 * 正文和结构化数据。它们原来由构建期的 gen-sitemap.mjs 烘进 sitemap-static.xml，
 * 而「哪些平台/类型有游戏」完全由数据库决定 —— 于是后台加了上百款游戏之后，
 * 线上 sitemap 里长期只剩 /platforms/flash 和 /platforms/html5，类型页一条都没有。
 * 现在和游戏、文章一样实时生成。
 *
 * 两类合成一份就够：数量是几十条，远够不上单份 50,000 URL 的上限，
 * 再拆只会让索引更长、更难看出哪份出了问题。
 */
export function buildTaxonomySitemap(rows, language, siteUrl = publicSiteUrl()) {
  return buildUrlsetSitemap(
    rows,
    language,
    siteUrl,
    (row) => `/${row.kind}/${encodeURIComponent(String(row.id))}`,
    (row) => row.latest,
  )
}

/**
 * 把两组「id + 最新时间」的聚合结果整理成 sitemap 要的行。纯函数，便于单测。
 *
 * 做两件事：**过滤**和**定序**。
 *   - 过滤：一款可见游戏都没有的平台 / 类型 / ROM 语言是空页面，不进 sitemap；白名单外的平台
 *     前台根本不展示，它的详情页也不该被收录；库里可能还留着已经下线的 genre_id
 *     （游戏身上挂着旧类型），那种页面在前台是 404，写进去等于主动提交错误页。
 *   - 定序：按 id 名单的顺序而不是数据库返回的顺序，这样同一批 URL 顺序稳定，
 *     两次输出可以直接 diff。
 *
 * lastmod 取「这一页里最新的那款游戏的更新时间」—— 聚合页本身没有修改时间，
 * 它们的内容就是那批游戏，某个平台新上架一款，那一页确实变了。
 */
export function pickTaxonomyRows(platformRows = [], genreRows = [], romLanguageRows = []) {
  const shape = (ids, rows, kind) => {
    const latestById = new Map(rows.map((row) => [String(row.id), row.latest]))
    return ids.filter((id) => latestById.has(id)).map((id) => ({ kind, id, latest: latestById.get(id) }))
  }
  // ENABLED_PLATFORM_IDS 为空表示「全部平台开放」，这时以数据库里实际有的平台为准 ——
  // 写成 includes 的话，清空白名单会反过来变成「全部平台都被禁」，sitemap 直接空掉。
  const platformIds = ENABLED_PLATFORM_IDS.length
    ? [...ENABLED_PLATFORM_IDS]
    : [...new Set(platformRows.map((row) => String(row.id)))]
  return [
    ...shape(platformIds, platformRows, 'platforms'),
    ...shape([...GENRE_IDS], genreRows, 'genres'),
    ...shape(SITE_LANGUAGES.map(({ code }) => code), romLanguageRows, 'rom-language'),
  ]
}

export async function taxonomyRows() {
  const languageCodes = SITE_LANGUAGES.map(({ code }) => code)
  const [platformRows, genreRows, romLanguageRows] = await Promise.all([
    query(
      `SELECT platform AS id, MAX(COALESCE(updated_at, created_at, added_at)) AS latest
         FROM games WHERE hidden = 0
        GROUP BY platform`,
    ),
    query(
      `SELECT gg.genre_id AS id, MAX(COALESCE(g.updated_at, g.created_at, g.added_at)) AS latest
         FROM game_genres gg JOIN games g ON g.id = gg.game_id
        WHERE g.hidden = 0${ENABLED_PLATFORM_SQL}
        GROUP BY gg.genre_id`,
    ),
    query(
      `SELECT gr.lang AS id, MAX(COALESCE(g.updated_at, g.created_at, g.added_at)) AS latest
         FROM game_roms gr JOIN games g ON g.id = gr.game_id
        WHERE g.hidden = 0${ENABLED_PLATFORM_SQL}
          AND gr.lang IN (${languageCodes.map(() => '?').join(', ')})
          AND CHAR_LENGTH(TRIM(gr.object_key)) > 0
        GROUP BY gr.lang`,
      languageCodes,
    ),
  ])
  return pickTaxonomyRows(platformRows, genreRows, romLanguageRows)
}

export async function taxonomySitemap(req, res, next) {
  try {
    const language = String(req.params.language || '')
    if (!languageCodes.has(language)) {
      return res.status(404).set('Cache-Control', CACHE.notFound).type('text/plain').send('Not Found')
    }
    const rows = await taxonomyRows()
    res.setHeader('Cache-Control', CACHE.meta)
    res.setHeader('Vary', 'Accept-Encoding')
    res.type('application/xml; charset=utf-8').send(buildTaxonomySitemap(rows, language))
  } catch (error) {
    next(error)
  }
}


/* ---------------- 用户合集 sitemap ---------------- */

/**
 * 合集详情只有默认语言这一份真实正文（其它语言前缀 canonical 回来），所以不按 8 种语言拆。
 * `/collections` 列表页本身是固定入口，放在 sitemap-static.xml；这里仅列公开且达到内容门槛的详情。
 */
function indexableCollectionRows(rows) {
  return rows.filter((row) => shouldIndexCollection({
    gameCount: row.visible_game_count ?? row.game_count ?? row.gameCount,
    description: row.description,
  }))
}

export function buildCollectionSitemap(rows, siteUrl = publicSiteUrl()) {
  return buildUrlsetSitemap(
    indexableCollectionRows(rows),
    SITE_DEFAULT_LANGUAGE,
    siteUrl,
    (row) => `/collections/${Number(row.id)}`,
    (row) => row.updated_at || row.created_at,
  )
}

/** 只读 sitemap 所需字段，并用实际仍可见的游戏数评估合集内容价值。 */
async function collectionSitemapRows() {
  return query(
    `SELECT c.id, c.created_at, c.updated_at, c.description, COUNT(g.id) AS visible_game_count
     FROM collections c
     LEFT JOIN collection_items ci ON ci.collection_id = c.id
     LEFT JOIN games g ON g.id = ci.game_id AND g.hidden = 0
     WHERE c.hidden = 0
     GROUP BY c.id, c.created_at, c.updated_at, c.description`,
  )
}

function latestDate(rows, getValue) {
  let latestTime = 0
  let latestValue = null
  for (const row of rows) {
    const value = getValue(row)
    const time = value ? new Date(value).valueOf() : 0
    if (Number.isFinite(time) && time > latestTime) {
      latestTime = time
      latestValue = value
    }
  }
  return latestValue
}

export async function collectionSitemap(_req, res, next) {
  try {
    const rows = await collectionSitemapRows()
    if (!indexableCollectionRows(rows).length) {
      res.setHeader('Cache-Control', CACHE.notFound)
      return res.status(404).type('text/plain; charset=utf-8').send('没有达到收录标准的公开合集')
    }
    res.setHeader('Cache-Control', CACHE.meta)
    res.setHeader('Vary', 'Accept-Encoding')
    res.type('application/xml; charset=utf-8').send(buildCollectionSitemap(rows))
  } catch (error) {
    next(error)
  }
}


/* ---------------- sitemap 索引 ---------------- */

/**
 * sitemap 索引。
 *
 * 为什么不能只用构建时生成的 public/sitemap.xml：那份里 8 条游戏 sitemap 的 lastmod
 * 是**构建当天**的日期，之后后台再上架多少款游戏它都不变。索引里的 lastmod 恰恰是
 * 搜索引擎判断「这份子 sitemap 要不要重新抓」的依据 —— 不变就等于告诉它们不必再看，
 * 于是游戏 sitemap 明明已经实时更新了，抓取却迟迟不来。
 * 这里把 lastmod 换成数据库里可见游戏的最新更新时间，上架即变。
 */
export function buildSitemapIndex({
  siteUrl = publicSiteUrl(),
  gamesLastmod = '',
  postsLastmod = '',
  taxonomyLastmod = '',
  collectionsLastmod = '',
  hasCollections = true,
  /**
   * 哪几门语言的游戏 / 文章 sitemap 里**真的有 URL**。传 null = 全都有。
   *
   * 为什么要有这个：语言门控只承诺「正文确实是这门语言」的 URL，某门语言译文还没生成时
   * 那一份就是个合法但空的 `<urlset></urlset>`。而**空 sitemap 在 GSC 里是一条永久错误**
   * （报的是「XML 标记缺失：父标记 urlset，标记 url」—— 就是「里面一个 url 都没有」），
   * 2026-09-11 es / fr 两份正是这样。挂着的错误会一直响，还会盖住别的 sitemap 的真问题。
   *
   * ⚠️ **拿不准的时候一律当「有」。** 少列一门语言 = 那门语言整个从搜索引擎视野里消失，
   * 比多列一个空文件严重得多。所以 null、异常、译文列不存在，全都走「全列」。
   */
  gamesLangs = null,
  postsLangs = null,
} = {}) {
  const hasGames = (code) => !gamesLangs || gamesLangs.has(code)
  const hasPosts = (code) => !postsLangs || postsLangs.has(code)
  /**
   * 每一类的 lastmod 都单独算，不共用一个时间戳。
   *
   * 索引里的 lastmod 是搜索引擎判断「这份子 sitemap 要不要重新抓」的唯一依据。
   * 共用的话，改一款游戏就会把 8 份文章 sitemap 的 lastmod 一起顶新，
   * 等于每次上架都骗它回来重抓一批没变过的文章；反过来漏更新则是它永远不回来。
   */
  const files = [
    // 固定页面没有可信的内容更新时间。构建/部署时间不是内容更新时间，伪造 lastmod
    // 会让每次发版都诱导爬虫重抓 About、条款等完全没变的页面，所以这项明确省略。
    { loc: `${siteUrl}/sitemap-static.xml`, lastmod: '' },
    ...(hasCollections ? [{ loc: `${siteUrl}/sitemaps/collections.xml`, lastmod: collectionsLastmod }] : []),
    ...SITE_LANGUAGES.filter(({ code }) => hasGames(code)).map(({ code }) => ({
      loc: `${siteUrl}/sitemaps/games-${code}.xml`,
      lastmod: gamesLastmod,
    })),
    ...SITE_LANGUAGES.filter(({ code }) => hasPosts(code)).map(({ code }) => ({
      loc: `${siteUrl}/sitemaps/posts-${code}.xml`,
      lastmod: postsLastmod,
    })),
    ...SITE_LANGUAGES.map(({ code }) => ({
      loc: `${siteUrl}/sitemaps/taxonomy-${code}.xml`,
      lastmod: taxonomyLastmod,
    })),
  ]
  const entries = files.map(
    ({ loc, lastmod }) =>
      `  <sitemap>\n    <loc>${escapeXml(loc)}</loc>${lastmod ? `\n    <lastmod>${lastmod}</lastmod>` : ''}\n  </sitemap>`,
  )
  return `${XML_HEADER}\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries.join('\n')}\n</sitemapindex>\n`
}

/**
 * 通配 DNS 会把未配置的子域送到主站源站。搜索引擎探测这些 host 时，若各自拿到一份
 * HTTP 200 的 sitemap 索引，就会把同一组主站 URL 当成多个 sitemap 来源反复处理。
 * 主站和大陆 EdgeOne 入口共用这份索引；其他 host 统一回到规范 sitemap。
 */
export function sitemapRedirectTarget(hostname, siteUrl = publicSiteUrl()) {
  const host = String(hostname || '').trim().toLowerCase().replace(/\.$/, '')
  if (!host || host === 'localhost' || host === '127.0.0.1' || host === '[::1]') return null
  const origin = new URL(siteUrl)
  const canonicalHost = origin.hostname.toLowerCase()
  if (host === canonicalHost || host === `cn.${canonicalHost}`) return null
  return `${origin.origin}/sitemap.xml`
}

/**
 * 算出哪几门语言的 games / posts sitemap 里真的有 URL，好让索引不去列空文件。
 *
 * ⚠️ **失败方向必须是「全列」。** 少列一门语言 = 那门语言整个从搜索引擎视野里消失；
 * 多列一个空文件只是 GSC 里一条警告。所以：译文列不存在（gate=false）→ null，
 * 查询抛了 → null，两者调用方都当成「全都有」。
 *
 * 查的是**只带 i18n 列的轻量版**，不是 sitemap 那两句完整查询 —— 这里只需要判断有没有，
 * 不需要 slug / 封面 / 时间。`/sitemap.xml` 本身带 CACHE.meta（边缘缓存 1 小时），
 * 多这两句不会打到库上。
 */
async function langsWithContent() {
  const pick = (rows, gate, predicate) => {
    if (!gate) return null
    const set = new Set()
    for (const { code } of SITE_LANGUAGES) {
      if (rows.some((row) => predicate(row, code))) set.add(code)
    }
    return set
  }
  try {
    const [g, p] = await Promise.all([
      sitemapRows(
        'index-games',
        `SELECT description, description_en, description_i18n, description_localized, COALESCE((SELECT GROUP_CONCAT(DISTINCT gr.lang ORDER BY gr.lang) FROM game_roms gr WHERE gr.game_id = games.id AND CHAR_LENGTH(TRIM(gr.object_key)) > 0), '') AS rom_languages FROM games WHERE hidden = 0${ENABLED_PLATFORM_SQL}`,
        `SELECT description, COALESCE((SELECT GROUP_CONCAT(DISTINCT gr.lang ORDER BY gr.lang) FROM game_roms gr WHERE gr.game_id = games.id AND CHAR_LENGTH(TRIM(gr.object_key)) > 0), '') AS rom_languages FROM games WHERE hidden = 0${ENABLED_PLATFORM_SQL}`,
        `SELECT description, description_en, description_i18n, COALESCE((SELECT GROUP_CONCAT(DISTINCT gr.lang ORDER BY gr.lang) FROM game_roms gr WHERE gr.game_id = games.id AND CHAR_LENGTH(TRIM(gr.object_key)) > 0), '') AS rom_languages FROM games WHERE hidden = 0${ENABLED_PLATFORM_SQL}`,
      ),
      sitemapRows(
        'index-posts',
        'SELECT title_i18n, excerpt_i18n, content_i18n FROM posts WHERE published = 1',
        'SELECT slug FROM posts WHERE published = 1',
      ),
    ])
    return {
      gamesLangs: pick(g.rows, g.gate, hasIndexableGameLanguage),
      postsLangs: pick(p.rows, p.gate, hasLocalizedPostBody),
    }
  } catch (error) {
    console.warn('[sitemap] 算不出各语言有没有内容，索引照旧全列：', error?.message)
    return { gamesLangs: null, postsLangs: null }
  }
}

export async function sitemapIndex(req, res, next) {
  try {
    const redirectTarget = sitemapRedirectTarget(req?.hostname)
    if (redirectTarget) {
      res.setHeader('Cache-Control', CACHE.meta)
      return res.redirect(301, redirectTarget)
    }
    const [gameRows, postRows, collectionRows, langs] = await Promise.all([
      query(`SELECT MAX(COALESCE(updated_at, created_at, added_at)) AS latest FROM games WHERE hidden = 0${ENABLED_PLATFORM_SQL}`),
      query('SELECT MAX(COALESCE(updated_at, created_at)) AS latest FROM posts WHERE published = 1'),
      collectionSitemapRows(),
      langsWithContent(),
    ])
    // 一篇文章都没发布 / 一款游戏都没上架时 MAX() 是 NULL。这时不写 lastmod
    //（协议里它是可选的），而不是退回今天 —— 退回今天等于每天都宣告「有更新」，
    // 让搜索引擎白跑一趟，正好是我们想避免的那件事。
    const gamesLastmod = dateOnly(gameRows?.[0]?.latest)
    const postsLastmod = dateOnly(postRows?.[0]?.latest)
    const eligibleCollections = indexableCollectionRows(collectionRows)
    const collectionsLastmod = dateOnly(latestDate(eligibleCollections, (row) => row.updated_at || row.created_at))
    // 平台页 / 类型页的内容就是那批游戏，所以跟着游戏的最新更新时间走。
    const taxonomyLastmod = gamesLastmod
    res.setHeader('Cache-Control', CACHE.meta)
    res.setHeader('Vary', 'Accept-Encoding')
    res.type('application/xml; charset=utf-8').send(
      buildSitemapIndex({
        siteUrl: publicSiteUrl(),
        gamesLastmod,
        postsLastmod,
        taxonomyLastmod,
        collectionsLastmod,
        hasCollections: eligibleCollections.length > 0,
        // 没译文的语言那一份是空的，空 sitemap 在 GSC 里是永久错误 —— 干脆别列
        gamesLangs: langs.gamesLangs,
        postsLangs: langs.postsLangs,
      }),
    )
  } catch (error) {
    next(error)
  }
}
