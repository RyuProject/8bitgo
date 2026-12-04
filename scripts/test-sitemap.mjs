/**
 * 动态 sitemap 的语言门控测试。跑：npm run test:sitemap
 *
 * 存在的理由（2026-09-08 的 GSC 报告）：
 * 站点 8 种语言 × 210 款游戏 = 1,680 条 URL 全交给 Google，而译文是按需生成的 ——
 * 没生成的语言，页面正文会回退到英文简介（繁体回退到简体）。实测 /de、/es、/fr、
 * /it、/ja 五份 1942 页面的 meta description **是同一段英文**。Google 抓上几条就
 * 判定「这站不值得抓」，1,952 条里 929 条落进「已发现 - 尚未编入索引」。
 *
 * 所以 sitemap 只承诺「正文确实是这门语言」的 URL。这一块的两类错误都是静默的：
 *   1. 漏掉门控 → 继续提交上千条重复页，抓取预算被自家页面吃掉（现状）
 *   2. 门控过头 → 7 种语言的 sitemap **全空**，XML 合法、HTTP 200、日志安静，
 *      而搜索引擎那边等于整站下线。第 2 类比第 1 类严重得多，下面用最多的断言守它。
 *
 * 纯 node，不连数据库（builder 是纯函数）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  buildGameSitemap,
  buildCollectionSitemap,
  buildPostSitemap,
  buildSitemapIndex,
  hasIndexableGameLanguage,
  hasLocalizedBody,
  hasLocalizedPostBody,
  sitemapRedirectTarget,
} from '../server/src/routes/sitemaps.js'
import { shouldIndexCollection } from '../shared/collection-seo.js'

let failed = 0
const check = (name, fn) => {
  try {
    fn()
    console.log(`  ✅ ${name}`)
  } catch (e) {
    failed++
    console.error(`  ❌ ${name}\n     ${e.message}`)
  }
}

const SITE = 'https://8bitgo.com'
/** 一款只有简体简介的游戏（站上绝大多数是这样） */
const bare = { slug: 'battle-city', description: '坦克大战…', updated_at: '2026-09-01' }
/** 有英文简介、没有别的译文 —— /en 该留，/de 不该留 */
const withEn = { slug: '1942', description: '《1942》…', description_en: '1942 is a shooter…', updated_at: '2026-09-01' }
/** 德语译文已生成 */
const withDe = { slug: 'doom', description: '《毁灭战士》…', description_en: 'Doom is…', description_i18n: { de: 'Doom ist…' }, updated_at: '2026-09-01' }
const locs = (xml) => [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1])

console.log('\n── 合集只把有独立内容价值的详情提交给搜索引擎 ──')
check('索引门槛按可见游戏数和说明长度组合判断，并按 Unicode 码点计数', () => {
  assert.equal(shouldIndexCollection({ gameCount: 0, description: 'x'.repeat(500) }), false)
  assert.equal(shouldIndexCollection({ gameCount: 1, description: 'x'.repeat(299) }), false)
  assert.equal(shouldIndexCollection({ gameCount: 1, description: '😀'.repeat(300) }), true)
  assert.equal(shouldIndexCollection({ gameCount: 2, description: 'x'.repeat(300) }), true)
  assert.equal(shouldIndexCollection({ gameCount: 3, description: 'x'.repeat(119) }), false)
  assert.equal(shouldIndexCollection({ gameCount: 3, description: 'x'.repeat(120) }), true)
  assert.equal(shouldIndexCollection({ gameCount: 5, description: '' }), true)
  assert.equal(shouldIndexCollection({ gameCount: 'bad', description: null }), false)
})

check('合集 sitemap 只包含达到门槛的公开合集数据', () => {
  const xml = buildCollectionSitemap([
    { id: 1, visible_game_count: 1, description: '', updated_at: '2026-11-01' },
    { id: 2, visible_game_count: 3, description: 'x'.repeat(120), updated_at: '2026-11-02' },
    { id: 3, visible_game_count: 5, description: '', updated_at: '2026-11-03' },
  ], SITE)
  assert.deepEqual(locs(xml), [`${SITE}/collections/2`, `${SITE}/collections/3`])
  assert.match(xml, /<lastmod>2026-11-02<\/lastmod>/)
  assert.match(xml, /<lastmod>2026-11-03<\/lastmod>/)
  assert.doesNotMatch(xml, /\/collections\/1(?:<|&)/)
})

check('没有达到门槛的合集时 sitemap 索引不引用合集 sitemap', () => {
  const xml = buildSitemapIndex({ siteUrl: SITE, hasCollections: false })
  assert.ok(!locs(xml).some((url) => url.endsWith('/sitemaps/collections.xml')))
})

check('合集 sitemap 计数只纳入仍公开的游戏', () => {
  const src = readFileSync(new URL('../server/src/routes/sitemaps.js', import.meta.url), 'utf8')
  const query = src.match(/async function collectionSitemapRows\(\)\s*\{\s*return query\(\s*`([\s\S]*?)`/)
  assert.ok(query, '应当有合集 sitemap 的数据库查询')
  assert.match(query[1], /g\.hidden\s*=\s*0/, '下架游戏不能抬高合集索引分数')
  assert.match(query[1], /WHERE c\.hidden\s*=\s*0/, '隐藏合集不能进入 sitemap')
})

check('基准语言也只提交有正文的游戏，薄页保留可访问但不主动消耗抓取预算', () => {
  assert.equal(hasLocalizedBody({}, 'zh-Hans', { base: 'description', i18n: 'description_i18n' }), false)
  assert.equal(hasLocalizedBody(bare, 'zh-Hans', { base: 'description', i18n: 'description_i18n' }), true)
  assert.equal(locs(buildGameSitemap([bare, withEn, withDe], 'zh-Hans', SITE)).length, 3)
  assert.deepEqual(locs(buildGameSitemap([{ slug: 'thin', description: '   ' }], 'zh-Hans', SITE)), [])
})

check('没有译文的语言不进 sitemap（正文会回退成英文/简体 = 重复页）', () => {
  for (const lang of ['de', 'es', 'fr', 'it', 'ja']) {
    assert.equal(hasLocalizedBody(withEn, lang, { i18n: 'description_i18n', en: 'description_en' }), false, lang)
  }
  assert.deepEqual(locs(buildGameSitemap([bare, withEn, withDe], 'de', SITE)), [`${SITE}/de/games/doom`])
})

check('繁体也一样：回退到简体的不算翻译过', () => {
  assert.equal(hasLocalizedBody(withEn, 'zh-Hant', { i18n: 'description_i18n', en: 'description_en' }), false)
  assert.equal(
    hasLocalizedBody({ description_i18n: { 'zh-Hant': '《1942》…' } }, 'zh-Hant', { i18n: 'description_i18n' }),
    true,
  )
})

check('人工简介能产生语言页，但仍必须有对应语言 ROM', () => {
  const row = {
    slug: 'localized-description',
    description: '中文介绍',
    description_localized: JSON.stringify({ fr: 'Description française' }),
    rom_languages: 'fr',
  }
  assert.equal(hasIndexableGameLanguage(row, 'fr'), true)
  assert.equal(hasIndexableGameLanguage({ ...row, rom_languages: 'en' }, 'fr'), false)
  assert.deepEqual(locs(buildGameSitemap([row], 'fr', SITE)), [`${SITE}/fr/games/localized-description`])
})

check('英文认独立的 description_en 列（游戏的英文简介不在 description_i18n 里）', () => {
  assert.equal(hasLocalizedBody(withEn, 'en', { i18n: 'description_i18n', en: 'description_en' }), true)
  assert.equal(hasLocalizedBody(bare, 'en', { i18n: 'description_i18n', en: 'description_en' }), false)
  // i18n 里若真有 en 也认
  assert.equal(hasLocalizedBody({ description_i18n: { en: 'x' } }, 'en', { i18n: 'description_i18n' }), true)
})

check('语言页必须同时有本语言 ROM；播放器的跨语言回退不能被 sitemap 当成独立版本', () => {
  const row = {
    slug: 'multi-language',
    description: '中文介绍',
    description_en: 'English description',
    description_i18n: { ja: '日本語の紹介', de: 'Deutsche Beschreibung' },
    // 这是主查询从 game_roms 聚合出的值：日文有专属 ROM，德文只能回退英文。
    rom_languages: 'en,ja',
  }
  assert.equal(hasIndexableGameLanguage(row, 'ja'), true)
  assert.equal(hasIndexableGameLanguage(row, 'en'), true)
  assert.equal(hasIndexableGameLanguage(row, 'de'), false)
  assert.deepEqual(locs(buildGameSitemap([row], 'ja', SITE)), [`${SITE}/ja/games/multi-language`])
  assert.deepEqual(locs(buildGameSitemap([row], 'de', SITE)), [])
})

check('通用 ROM 可以承载每种已有正文的语言页；已查到空 ROM 槽时不再误收录', () => {
  const generic = {
    slug: 'language-neutral',
    description: '中文介绍',
    description_en: 'English description',
    description_i18n: { fr: 'Description française' },
    rom_languages: '*',
  }
  assert.equal(hasIndexableGameLanguage(generic, 'zh-Hans'), true)
  assert.equal(hasIndexableGameLanguage(generic, 'en'), true)
  assert.equal(hasIndexableGameLanguage(generic, 'fr'), true)
  assert.equal(hasIndexableGameLanguage({ ...generic, rom_languages: '' }, 'en'), false)
  // 没有 ROM 关联字段是旧的轻量调用，不可因此把既有 sitemap 在迁移窗口清空。
  assert.equal(hasIndexableGameLanguage({ ...generic, rom_languages: undefined }, 'en'), true)
})

check('文章没有独立英文列，标题、摘要、正文三份英文译文必须全部齐', () => {
  const post = { slug: 'p1', content: '中文正文', updated_at: '2026-09-01' }
  assert.deepEqual(locs(buildPostSitemap([post], 'en', SITE)), [])
  const translated = {
    ...post,
    title_i18n: { en: 'English title' },
    excerpt_i18n: { en: 'English excerpt' },
    content_i18n: { en: 'English body' },
  }
  assert.equal(hasLocalizedPostBody(translated, 'en'), true)
  assert.equal(hasLocalizedPostBody({ ...translated, excerpt_i18n: {} }, 'en'), false)
  assert.deepEqual(locs(buildPostSitemap([translated], 'en', SITE)), [
    `${SITE}/en/blog/p1`,
  ])
  // 基准语言照旧
  assert.deepEqual(locs(buildPostSitemap([post], 'zh-Hans', SITE)), [`${SITE}/blog/p1`])
})

check('⚠️ 没有译文列时必须整个关掉门控，否则 7 种语言的 sitemap 全空', () => {
  // sitemapRows 退回旧查询时行里根本没有 description_i18n 这一列
  const plain = [{ slug: 'a', updated_at: '2026-09-01' }, { slug: 'b', updated_at: '2026-09-01' }]
  assert.equal(locs(buildGameSitemap(plain, 'de', SITE, { gate: false })).length, 2, 'gate=false 要展开全部语言')
  assert.equal(locs(buildPostSitemap(plain, 'de', SITE, { gate: false })).length, 2)
  // 门控开着时同样的行是空的 —— 正是上面那条要防的塌陷
  assert.equal(locs(buildGameSitemap(plain, 'de', SITE)).length, 0)
})

check('⚠️ 游戏那句 SQL 必须把门控要读的列查出来（漏一列 = 全空）', () => {
  const src = readFileSync(new URL('../server/src/routes/sitemaps.js', import.meta.url), 'utf8')
  // 取 sitemapRows 的两个模板字面量，而不是靠单引号截 SQL：ROM 聚合里本来就需要 '' 兜底。
  const gameMatch = src.match(/sitemapRows\(\s*'games',\s*`([\s\S]*?)`,\s*`([\s\S]*?)`/)
  const sql = gameMatch ? [gameMatch[1], gameMatch[2]] : []
  assert.ok(sql.length >= 2, '应当有「带译文列」和「退回」两句')
  const rich = sql.find((q) => q.includes('description_i18n'))
  assert.ok(rich, 'games 的主查询必须 SELECT description_i18n，否则每一行都判成没翻译')
  assert.match(rich, /\bdescription\b/, 'zh-Hans 那一档靠 description，也必须查出来')
  assert.ok(rich.includes('description_en'), 'en 那一档靠 description_en，也必须查出来')
  assert.ok(rich.includes('description_localized'), '人工多语言简介必须由主查询读取')
  assert.ok(rich.includes('rom_languages') && rich.includes('game_roms'), '主查询必须带已绑定 ROM 语言，否则无法拦住跨语言回退页')
  const posts = src.match(/SELECT[^']*FROM posts WHERE published = 1[^']*/g) || []
  assert.ok(
    posts.some((q) => q.includes('title_i18n') && q.includes('excerpt_i18n') && q.includes('content_i18n')),
    'posts 的主查询必须同时 SELECT 标题、摘要、正文三份译文',
  )
})

check('JSON 列是字符串形状也认（驱动版本 / 列被存成 TEXT）', () => {
  const row = { description_i18n: JSON.stringify({ de: 'Doom ist…' }) }
  assert.equal(hasLocalizedBody(row, 'de', { i18n: 'description_i18n' }), true)
  assert.equal(hasLocalizedBody(row, 'fr', { i18n: 'description_i18n' }), false)
  assert.equal(hasLocalizedBody({ description_localized: JSON.stringify({ fr: 'Description' }) }, 'fr', { localized: 'description_localized' }), true)
})

check('空串 / 全空白的译文当没翻译（被删过的译文不该把 URL 带进来）', () => {
  assert.equal(hasLocalizedBody({ description_i18n: { de: '   ' } }, 'de', { i18n: 'description_i18n' }), false)
  assert.equal(hasLocalizedBody({ description_en: '  ' }, 'en', { i18n: 'description_i18n', en: 'description_en' }), false)
})

check('脏输入不炸', () => {
  for (const bad of [null, undefined, 0, '', 'nope', [], [1], { de: 1 }, '{坏 JSON']) {
    assert.equal(hasLocalizedBody({ description_i18n: bad }, 'de', { i18n: 'description_i18n' }), false)
  }
  assert.equal(hasLocalizedBody(null, 'de', { i18n: 'description_i18n' }), false)
  assert.equal(hasLocalizedBody(undefined, 'zh-Hans', { base: 'description' }), false)
  // 没指定基准列的通用调用仍保留旧语义，避免其它内容类型被误伤。
  assert.equal(hasLocalizedBody(undefined, 'zh-Hans', {}), true)
})

check('过滤之后 loc 前缀、lastmod、图片这些老行为不变', () => {
  const xml = buildGameSitemap([withDe], 'de', SITE)
  assert.match(xml, /<loc>https:\/\/8bitgo\.com\/de\/games\/doom<\/loc>/)
  assert.match(xml, /<lastmod>2026-09-01<\/lastmod>/)
  assert.match(xml, /<urlset[^>]*>/)
})

console.log('\n── 静态长正文：sitemap 只提交真实 canonical ──')

check('关于页、条款和隐私政策不再提交复用英文正文的五个语言 URL', () => {
  const xml = readFileSync(new URL('../public/sitemap-static.xml', import.meta.url), 'utf8')
  const submitted = new Set(locs(xml))
  for (const path of ['about', 'terms', 'privacy']) {
    assert.ok(submitted.has(`${SITE}/${path}`), `${path} 缺简体 canonical`)
    assert.ok(submitted.has(`${SITE}/zh-Hant/${path}`), `${path} 缺繁体 canonical`)
    assert.ok(submitted.has(`${SITE}/en/${path}`), `${path} 缺英文 canonical`)
    for (const lang of ['es', 'fr', 'it', 'de', 'ja']) {
      assert.ok(!submitted.has(`${SITE}/${lang}/${path}`), `${lang}/${path} 仍作为重复正文被提交`)
    }
  }
})

check('英文长正文条目的 hreflang 不再宣称五份不存在的译文', () => {
  const xml = readFileSync(new URL('../public/sitemap-static.xml', import.meta.url), 'utf8')
  const block = xml.match(/<url>\s*<loc>https:\/\/8bitgo\.com\/en\/terms<\/loc>([\s\S]*?)<\/url>/)?.[1] ?? ''
  assert.ok(block, '找不到英文条款 sitemap 条目')
  for (const lang of ['zh-Hans', 'zh-Hant', 'en', 'x-default']) {
    assert.match(block, new RegExp(`hreflang="${lang}"`), `英文条款缺 ${lang} alternate`)
  }
  for (const lang of ['es', 'fr', 'it', 'de', 'ja']) {
    assert.doesNotMatch(block, new RegExp(`hreflang="${lang}"`), `英文条款仍虚构 ${lang} alternate`)
  }
})

check('本地 ROM 工具页的 8 种独立译文都进入 sitemap', () => {
  const xml = readFileSync(new URL('../public/sitemap-static.xml', import.meta.url), 'utf8')
  const submitted = locs(xml).filter((url) => /\/play-local$/.test(url))
  assert.deepEqual(submitted, [
    `${SITE}/play-local`,
    `${SITE}/zh-Hant/play-local`,
    `${SITE}/en/play-local`,
    `${SITE}/es/play-local`,
    `${SITE}/fr/play-local`,
    `${SITE}/it/play-local`,
    `${SITE}/de/play-local`,
    `${SITE}/ja/play-local`,
  ])
})

check('静态页面不拿构建日期冒充内容更新时间', () => {
  const staticXml = readFileSync(new URL('../public/sitemap-static.xml', import.meta.url), 'utf8')
  const fallbackIndex = readFileSync(new URL('../public/sitemap.xml', import.meta.url), 'utf8')
  assert.doesNotMatch(staticXml, /<lastmod>/, '固定页面的 lastmod 仍会随每次构建变化')
  assert.doesNotMatch(fallbackIndex, /<lastmod>/, '构建期兜底索引仍在给所有子 sitemap 伪造今天')
  const dynamic = buildSitemapIndex({
    siteUrl: SITE,
    gamesLastmod: '2026-09-20',
    postsLastmod: '2026-09-21',
    taxonomyLastmod: '2026-09-20',
  })
  const staticEntry = dynamic.match(/<sitemap>\s*<loc>https:\/\/8bitgo\.com\/sitemap-static\.xml<\/loc>([\s\S]*?)<\/sitemap>/)?.[1] ?? ''
  assert.doesNotMatch(staticEntry, /<lastmod>/, '动态索引仍拿部署时间标记静态 sitemap')
  assert.match(dynamic, /<lastmod>2026-09-20<\/lastmod>/, '数据库驱动的游戏/分类 lastmod 不该被删')
  assert.match(dynamic, /<lastmod>2026-09-21<\/lastmod>/, '数据库驱动的文章 lastmod 不该被删')
})

/* ---------------- 索引不列空的语言 sitemap ---------------- */

console.log('\n── 索引：没内容的语言别列进去 ──')
{
  /*
    病例（2026-09-11）：GSC 报 games-es.xml「XML 标记缺失：父标记 urlset，标记 url」——
    那是它对「<urlset> 里一个 <url> 都没有」的说法。es / fr 还没生成译文，语言门控
    正确地把所有游戏都滤掉了，于是产出一份合法但空的 sitemap。
    **空 sitemap 在 GSC 里是一条永久错误**，会一直响，还会盖住别的 sitemap 的真问题。
    所以索引里干脆别列它。
  */
  const locs = (xml) => [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1])

  const all = locs(buildSitemapIndex({ siteUrl: 'https://x.test' }))
  check('不传参数时照旧全列（默认行为不变）', () => {
    assert.ok(all.some((u) => u.endsWith('/sitemaps/games-es.xml')))
    assert.ok(all.some((u) => u.endsWith('/sitemaps/posts-fr.xml')))
  })

  const trimmed = locs(
    buildSitemapIndex({ siteUrl: 'https://x.test', gamesLangs: new Set(['zh-Hans', 'en']) }),
  )
  check('⭐ 没内容的语言的 games sitemap 不进索引', () => {
    assert.ok(!trimmed.some((u) => u.endsWith('/sitemaps/games-es.xml')), 'es 还在索引里')
    assert.ok(!trimmed.some((u) => u.endsWith('/sitemaps/games-fr.xml')), 'fr 还在索引里')
    assert.ok(trimmed.some((u) => u.endsWith('/sitemaps/games-en.xml')), 'en 不该被摘掉')
    assert.ok(trimmed.some((u) => u.endsWith('/sitemaps/games-zh-Hans.xml')), '基准语言不该被摘掉')
  })
  check('摘 games 不影响 posts 和 taxonomy', () => {
    assert.ok(trimmed.some((u) => u.endsWith('/sitemaps/posts-es.xml')))
    assert.ok(trimmed.some((u) => u.endsWith('/sitemaps/taxonomy-es.xml')))
    assert.ok(trimmed.some((u) => u.endsWith('/sitemap-static.xml')))
  })

  check('⭐ 传 null 一律全列 —— 这是拿不准时唯一安全的方向', () => {
    const n = locs(buildSitemapIndex({ siteUrl: 'https://x.test', gamesLangs: null, postsLangs: null }))
    assert.deepEqual(n, all, '传 null 应该和不传完全一样')
  })

  // 源码守卫：算不出来的时候必须回 null，不能回空集合
  const src = readFileSync(new URL('../server/src/routes/sitemaps.js', import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '')
  check('⭐ 译文列不存在（gate=false）时回 null，不是空集合', () => {
    assert.match(src, /if \(!gate\) return null/)
  })
  check('⭐ 查询抛了也回 null（全列），不能让索引塌成空的', () => {
    assert.match(src, /gamesLangs: null, postsLangs: null/)
  })
}

console.log('\n── sitemap 规范 host ──')
{
  const sitemap = 'https://8bitgo.com/sitemap.xml'
  check('未配置的通配子域重定向到唯一 sitemap', () => {
    assert.equal(sitemapRedirectTarget('jenkins.8bitgo.com', 'https://8bitgo.com'), sitemap)
    assert.equal(sitemapRedirectTarget('z8w5yxqx6s3k2320.8bitgo.com', 'https://8bitgo.com'), sitemap)
  })
  check('主站与 EdgeOne 入口继续直接提供 sitemap', () => {
    assert.equal(sitemapRedirectTarget('8bitgo.com', 'https://8bitgo.com'), null)
    assert.equal(sitemapRedirectTarget('cn.8bitgo.com', 'https://8bitgo.com'), null)
  })
  check('未知 Host 不会成为重定向目标，本地开发仍可访问', () => {
    assert.equal(sitemapRedirectTarget('attacker.example', 'https://8bitgo.com'), sitemap)
    assert.equal(sitemapRedirectTarget('localhost', 'https://8bitgo.com'), null)
    assert.equal(sitemapRedirectTarget('', 'https://8bitgo.com'), null)
  })
}

console.log(failed ? `\n${failed} 项失败` : '\n全部通过')
process.exit(failed ? 1 : 0)
