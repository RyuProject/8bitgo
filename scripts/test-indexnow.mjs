import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { SITE_LANGUAGES } from '../shared/site-languages.js'
import {
  DEFAULT_INDEXNOW_KEY,
  buildIndexNowPayload,
  collectionDetailUrls,
  gameChangeUrls,
  gameDetailUrls,
  normalizeIndexNowUrls,
  postChangeUrls,
  postDetailUrls,
  submitIndexNowUrls,
  taxonomyDetailUrls,
} from '../server/src/indexnow.js'
import {
  buildGameSitemap,
  buildCollectionSitemap,
  buildPostSitemap,
  buildSitemapIndex,
  buildTaxonomySitemap,
  pickTaxonomyRows,
} from '../server/src/routes/sitemaps.js'
import { ENABLED_PLATFORM_IDS, GENRE_IDS } from '../shared/site-taxonomy.js'
import { OPEN_GENRES } from '../server/src/open/taxonomy.js'
import { assetPublicUrl, sitemapImagePublicUrl } from '../server/src/site-urls.js'

let passed = 0
async function check(name, fn) {
  await fn()
  passed++
  console.log(`  ✓ ${name}`)
}

await check('每款游戏生成全部语言 URL，默认语言使用裸路径', async () => {
  const urls = gameDetailUrls('theme hospital', 'https://8bitgo.com')
  assert.equal(urls.length, SITE_LANGUAGES.length)
  assert.equal(urls[0], 'https://8bitgo.com/games/theme%20hospital')
  assert.ok(urls.includes('https://8bitgo.com/en/games/theme%20hospital'))
})

await check('游戏变更同时覆盖详情、游戏列表、平台与类型页', async () => {
  const urls = gameChangeUrls(
    { slug: 'doom', platform: 'dos', genres: ['action', 'shooting'] },
    'https://8bitgo.com',
  )
  assert.equal(urls.length, 5 * SITE_LANGUAGES.length)
  assert.ok(urls.includes('https://8bitgo.com/games/doom'))
  assert.ok(urls.includes('https://8bitgo.com/ja/platforms/dos'))
  assert.ok(urls.includes('https://8bitgo.com/de/genres/shooting'))
})

await check('游戏变更会通知实际受影响的 ROM 语言专题页', async () => {
  const urls = gameChangeUrls({
    slug: 'language-edition',
    roms: { ja: 'roms/japanese.zip', '*': 'roms/generic.zip' },
  }, 'https://8bitgo.com')
  assert.ok(urls.includes('https://8bitgo.com/ja/rom-language/ja'))
  assert.ok(urls.includes('https://8bitgo.com/en/rom-language/ja'))
  assert.ok(!urls.includes('https://8bitgo.com/rom-language/en'), '通用 ROM 不得伪装成英文版本')
  assert.ok(!urls.includes('https://8bitgo.com/rom-language/fr'), '没有对应槽时不通知无关语言页')
})

await check('自动推送只提交有正文的游戏详情页，聚合页仍覆盖全部语言', async () => {
  const urls = gameChangeUrls(
    {
      slug: 'doom',
      platform: 'dos',
      genres: ['action'],
      description: '《毁灭战士》是一款第一人称射击游戏。',
      description_en: 'Doom is a shooter.',
      description_i18n: JSON.stringify({ fr: 'Doom est un jeu de tir.' }),
    },
    'https://8bitgo.com',
  )
  assert.ok(urls.includes('https://8bitgo.com/games/doom'))
  assert.ok(urls.includes('https://8bitgo.com/en/games/doom'))
  assert.ok(urls.includes('https://8bitgo.com/fr/games/doom'))
  assert.ok(!urls.includes('https://8bitgo.com/de/games/doom'))
  assert.ok(urls.includes('https://8bitgo.com/de/games'), '德文游戏列表自身有本地化正文，仍应通知')
})

await check('自动推送只提交默认就能启动对应语言 ROM 的详情页', async () => {
  const urls = gameChangeUrls(
    {
      slug: 'multi-language',
      description: '中文介绍',
      description_en: 'English description',
      description_i18n: JSON.stringify({ ja: '日本語の紹介', de: 'Deutsche Beschreibung' }),
      // 日文与英文有专属槽；中文、德文在播放器里会回退，但不能当作可独立收录的版本提交。
      roms: { en: 'roms/en.zip', ja: 'roms/ja.zip' },
    },
    'https://8bitgo.com',
  )
  assert.ok(urls.includes('https://8bitgo.com/en/games/multi-language'))
  assert.ok(urls.includes('https://8bitgo.com/ja/games/multi-language'))
  assert.ok(!urls.includes('https://8bitgo.com/games/multi-language'))
  assert.ok(!urls.includes('https://8bitgo.com/de/games/multi-language'))
  assert.ok(urls.includes('https://8bitgo.com/de/games'), '聚合页不依赖某款游戏的 ROM 槽，仍要通知')
})

await check('人工多语言简介会随对应 ROM 进入主动索引推送', async () => {
  const urls = gameChangeUrls({
    slug: 'curated-language',
    description: '中文介绍',
    description_localized: JSON.stringify({ fr: 'Description française' }),
    roms: { fr: 'roms/fr.zip' },
  }, 'https://8bitgo.com')
  assert.ok(urls.includes('https://8bitgo.com/fr/games/curated-language'))
  assert.ok(!urls.includes('https://8bitgo.com/de/games/curated-language'))
})

await check('缺少基准正文时不主动推默认语言薄页，有真实正文的其它语言不受影响', async () => {
  const urls = gameChangeUrls({
    slug: 'thin-game',
    description: '   ',
    description_en: 'This version has an English description.',
  }, 'https://8bitgo.com')
  assert.ok(!urls.includes('https://8bitgo.com/games/thin-game'))
  assert.ok(urls.includes('https://8bitgo.com/en/games/thin-game'))
  assert.ok(urls.includes('https://8bitgo.com/games'), '默认语言列表页仍有独立正文，应该通知')
})

await check('只保留本站 URL，并去重和去掉 hash', async () => {
  const urls = normalizeIndexNowUrls([
    'https://8bitgo.com/games/doom#player',
    'https://8bitgo.com/games/doom',
    'https://example.com/games/doom',
    'not-a-url',
  ], 'https://8bitgo.com')
  assert.deepEqual(urls, ['https://8bitgo.com/games/doom'])
})

await check('IndexNow payload 包含根目录 keyLocation', async () => {
  const payload = buildIndexNowPayload(['https://8bitgo.com/games/doom'], {
    siteUrl: 'https://8bitgo.com',
  })
  assert.equal(payload.host, '8bitgo.com')
  assert.equal(payload.key, DEFAULT_INDEXNOW_KEY)
  assert.equal(payload.keyLocation, `https://8bitgo.com/${DEFAULT_INDEXNOW_KEY}.txt`)
})

await check('提交使用批量 JSON，200/202 都视为搜索引擎已接收', async () => {
  let sent
  const result = await submitIndexNowUrls([
    'https://8bitgo.com/games/doom',
    'https://8bitgo.com/games/doom',
  ], {
    enabled: true,
    siteUrl: 'https://8bitgo.com',
    fetchImpl: async (endpoint, options) => {
      sent = { endpoint, options, body: JSON.parse(options.body) }
      return { status: 202, text: async () => '' }
    },
  })
  assert.equal(result.submitted, 1)
  assert.equal(result.batches, 1)
  assert.equal(sent.options.method, 'POST')
  assert.equal(sent.body.urlList[0], 'https://8bitgo.com/games/doom')
})

await check('动态游戏 sitemap 使用数据库更新时间和指定语言路径', async () => {
  /*
    ⚠️ 这行 fixture 必须带英文正文。

    2026-09-08 加语言门控（只承诺正文确实是这门语言的 URL）之后，没有 description_en /
    description_i18n.en 的行会被正确地滤掉 —— 而当时漏改了这里的数据，于是
    buildGameSitemap 回了一份空 urlset，这条断言从那天起一直是红的，
    **整套 test:indexnow（27 项）就此什么都没在守**，直到 09-11 才发现。

    补数据而不是关门控（别改成 { gate: false }）：这条测的是 URL 算法和 lastmod，
    应该走和线上一模一样的那条路。
  */
  const xml = buildGameSitemap(
    [{ slug: 'theme-hospital', updated_at: new Date('2026-08-31T12:00:00Z'), description_en: 'A hospital sim.' }],
    'en',
    'https://8bitgo.com',
  )
  assert.match(xml, /<loc>https:\/\/8bitgo\.com\/en\/games\/theme-hospital<\/loc>/)
  assert.match(xml, /<lastmod>2026-08-31<\/lastmod>/)
})

await check('⭐ 同一行没有英文正文时就该被门控滤掉（上一条别靠关门控来过）', async () => {
  const xml = buildGameSitemap(
    [{ slug: 'theme-hospital', updated_at: new Date('2026-08-31T12:00:00Z') }],
    'en',
    'https://8bitgo.com',
  )
  assert.doesNotMatch(xml, /<loc>/)
})

await check('文章生成全部语言 URL，默认语言使用裸路径', async () => {
  const urls = postDetailUrls('why emulation matters', 'https://8bitgo.com')
  assert.equal(urls.length, SITE_LANGUAGES.length)
  assert.equal(urls[0], 'https://8bitgo.com/blog/why%20emulation%20matters')
  assert.ok(urls.includes('https://8bitgo.com/ja/blog/why%20emulation%20matters'))
})

await check('文章变更同时覆盖详情页与博客列表', async () => {
  const urls = postChangeUrls({ slug: 'nes-history' }, 'https://8bitgo.com')
  assert.equal(urls.length, 2 * SITE_LANGUAGES.length)
  assert.ok(urls.includes('https://8bitgo.com/blog/nes-history'))
  assert.ok(urls.includes('https://8bitgo.com/en/blog'))
})

await check('自动推送不提交半翻译文章详情页', async () => {
  const urls = postChangeUrls({
    slug: 'nes-history',
    title_i18n: { en: 'NES history', fr: 'Histoire NES' },
    excerpt_i18n: { en: 'A short history', fr: 'Résumé' },
    content_i18n: { en: 'The full article' },
  }, 'https://8bitgo.com')
  assert.ok(urls.includes('https://8bitgo.com/blog/nes-history'))
  assert.ok(urls.includes('https://8bitgo.com/en/blog/nes-history'))
  assert.ok(!urls.includes('https://8bitgo.com/fr/blog/nes-history'))
  assert.ok(urls.includes('https://8bitgo.com/fr/blog'), '法文博客列表仍有本地化界面内容')
})

await check('动态文章 sitemap 使用数据库更新时间和指定语言路径', async () => {
  // ⚠️ 同上：语言门控要求这一行真有德文正文，否则整份 sitemap 是空的
  const xml = buildPostSitemap(
    [
      {
        slug: 'nes-history',
        updated_at: new Date('2026-09-02T08:00:00Z'),
        title_i18n: JSON.stringify({ de: 'Die Geschichte des NES' }),
        excerpt_i18n: JSON.stringify({ de: 'Ein kurzer Überblick.' }),
        content_i18n: JSON.stringify({ de: 'Die Geschichte des NES.' }),
      },
    ],
    'de',
    'https://8bitgo.com',
  )
  assert.match(xml, /<loc>https:\/\/8bitgo\.com\/de\/blog\/nes-history<\/loc>/)
  assert.match(xml, /<lastmod>2026-09-02<\/lastmod>/)
})

await check('三个时间列都为空时不写 lastmod，而不是退回 1970-01-01', async () => {
  const xml = buildPostSitemap(
    [
      {
        slug: 'draft-less',
        updated_at: null,
        created_at: null,
        date: null,
        title_i18n: JSON.stringify({ en: 'No dates' }),
        excerpt_i18n: JSON.stringify({ en: 'No dates at all.' }),
        content_i18n: JSON.stringify({ en: 'No dates at all.' }),
      },
    ],
    'en',
  )
  /*
    ⚠️ 这条前置断言不能删。09-08 加语言门控之后这行 fixture 没有英文正文，被滤成了空
    sitemap —— 而「不含 lastmod」「不含 1970」在空文件上**自动成立**，于是这条用例
    从那天起一直是**空转的假绿**，什么都没在验。现在先确认真的产出了 URL 再往下断言。
  */
  assert.match(xml, /<loc>/, '门控把这一行滤掉了，下面两条断言会变成空转')
  assert.ok(!xml.includes('<lastmod>'), '不该出现 lastmod')
  assert.ok(!xml.includes('1970'))
})

await check('sitemap 索引列出全部四类，各自的 lastmod 互不影响', async () => {
  const xml = buildSitemapIndex({
    siteUrl: 'https://8bitgo.com',
    staticLastmod: '2026-08-20',
    gamesLastmod: '2026-09-01',
    postsLastmod: '2026-09-02',
    taxonomyLastmod: '2026-09-01',
    collectionsLastmod: '2026-09-03',
  })
  for (const { code } of SITE_LANGUAGES) {
    assert.ok(xml.includes(`https://8bitgo.com/sitemaps/games-${code}.xml`), `缺游戏 ${code}`)
    assert.ok(xml.includes(`https://8bitgo.com/sitemaps/posts-${code}.xml`), `缺文章 ${code}`)
    assert.ok(xml.includes(`https://8bitgo.com/sitemaps/taxonomy-${code}.xml`), `缺平台类型 ${code}`)
  }
  // 索引里一共 1 份静态 + 1 份合集 + 8×3 份其它动态内容
  assert.equal(xml.match(/<sitemap>/g).length, 2 + SITE_LANGUAGES.length * 3)
  assert.match(xml, /posts-en\.xml<\/loc>\n    <lastmod>2026-09-02</)
  assert.match(xml, /games-en\.xml<\/loc>\n    <lastmod>2026-09-01</)
  assert.match(xml, /collections\.xml<\/loc>\n    <lastmod>2026-09-03</)
})

await check('某一类没有内容时，只有它的条目不带 lastmod', async () => {
  const xml = buildSitemapIndex({
    siteUrl: 'https://8bitgo.com',
    staticLastmod: '2026-08-20',
    gamesLastmod: '2026-09-01',
    postsLastmod: '',
  })
  const entry = (name) => xml.split('<sitemap>').find((chunk) => chunk.includes(name))
  assert.ok(!entry('posts-en.xml').includes('<lastmod>'), '没文章时不该有 lastmod')
  assert.ok(entry('games-en.xml').includes('<lastmod>2026-09-01</lastmod>'), '游戏的 lastmod 不该被带走')
})

await check('平台页与类型页按名单顺序输出，lastmod 取该页最新的游戏', async () => {
  const xml = buildTaxonomySitemap([
    { kind: 'platforms', id: 'nes', latest: new Date('2026-09-01T00:00:00Z') },
    { kind: 'genres', id: 'action', latest: new Date('2026-08-15T00:00:00Z') },
  ], 'en', 'https://8bitgo.com')
  assert.match(xml, /<loc>https:\/\/8bitgo\.com\/en\/platforms\/nes<\/loc>/)
  assert.match(xml, /<loc>https:\/\/8bitgo\.com\/en\/genres\/action<\/loc>/)
  assert.match(xml, /<lastmod>2026-09-01<\/lastmod>/)
  assert.match(xml, /<lastmod>2026-08-15<\/lastmod>/)
  // 平台/类型页没有封面，不该带图片扩展
  assert.ok(!xml.includes('image:'))
})

await check('用户合集 sitemap 只提交默认语言 canonical，并使用合集更新时间', async () => {
  const xml = buildCollectionSitemap([
    { id: 5, visible_game_count: 5, description: '', updated_at: new Date('2026-09-03T00:00:00Z') },
  ], 'https://8bitgo.com')
  assert.match(xml, /<loc>https:\/\/8bitgo\.com\/collections\/5<\/loc>/)
  assert.match(xml, /<lastmod>2026-09-03<\/lastmod>/)
  assert.doesNotMatch(xml, /\/en\/collections\/5/)
})

await check('没有公开合集时，索引不列空 sitemap', async () => {
  const xml = buildSitemapIndex({ siteUrl: 'https://8bitgo.com', hasCollections: false })
  assert.doesNotMatch(xml, /sitemaps\/collections\.xml/)
})

await check('空页面、白名单外的平台、已下线的类型都不进 sitemap', async () => {
  const d = new Date('2026-09-01T00:00:00Z')
  const rows = pickTaxonomyRows(
    [
      { id: 'nes', latest: d },
      // snes 已开放，必须跟着进入 sitemap；n64 仍在白名单外，不该出现。
      { id: 'snes', latest: d },
      { id: 'n64', latest: d },
    ],
    [
      { id: 'action', latest: d },
      // 库里残留的、已经不在 GENRE_IDS 里的类型：前台是 404
      { id: 'retired-genre', latest: d },
    ],
  )
  const paths = rows.map((r) => `/${r.kind}/${r.id}`)
  assert.deepEqual(paths, ['/platforms/nes', '/platforms/snes', '/genres/action'])
})

await check('ROM 语言 sitemap 只含有实际语言槽的站点语言', async () => {
  const d = new Date('2026-09-01T00:00:00Z')
  const rows = pickTaxonomyRows([], [], [
    { id: 'ja', latest: d },
    { id: 'en', latest: d },
    { id: '*', latest: d },
    { id: 'pt-BR', latest: d },
  ])
  assert.deepEqual(rows.map(({ kind, id }) => [kind, id]), [
    ['rom-language', 'en'], ['rom-language', 'ja'],
  ])
})

await check('平台与类型都按名单顺序排，不跟数据库返回顺序', async () => {
  const d = new Date('2026-09-01T00:00:00Z')
  // 故意用和名单相反的顺序喂进去
  const rows = pickTaxonomyRows(
    [{ id: 'dos', latest: d }, { id: 'nes', latest: d }],
    [{ id: 'rpg', latest: d }, { id: 'action', latest: d }],
  )
  const ids = rows.map((r) => r.id)
  // ENABLED_PLATFORM_IDS 里 nes 在 dos 之前；GENRE_IDS 里 action 在 rpg 之前
  assert.ok(ids.indexOf('nes') < ids.indexOf('dos'))
  assert.ok(ids.indexOf('action') < ids.indexOf('rpg'))
  // 平台整体排在类型之前
  assert.ok(ids.indexOf('dos') < ids.indexOf('action'))
})

await check('一款游戏都没有时返回空数组，而不是一堆空页面', async () => {
  assert.deepEqual(pickTaxonomyRows([], []), [])
  assert.deepEqual(pickTaxonomyRows(), [])
})

await check('默认语言的平台页用裸路径，不带 /zh-Hans 前缀', async () => {
  const xml = buildTaxonomySitemap([{ kind: 'platforms', id: 'gbc', latest: new Date() }], 'zh-Hans', 'https://8bitgo.com')
  assert.match(xml, /<loc>https:\/\/8bitgo\.com\/platforms\/gbc<\/loc>/)
  assert.ok(!xml.includes('/zh-Hans/'))
})

await check('shared 的类型 id 名单与前台 src/data/genres.ts 一致', async () => {
  // 名单分家的症状是「sitemap 里有一个前台 404 的类型页」，只有逐条点开才看得出来。
  // 这里直接对 genres.ts 做文本提取，避免依赖只有 macOS 侧才装了二进制的 esbuild。
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('../src/data/genres.ts', import.meta.url), 'utf8')
  const fromUi = [...src.matchAll(/^\s*\{\s*id:\s*'([a-z0-9-]+)'/gm)].map((m) => m[1])
  assert.deepEqual(fromUi, [...GENRE_IDS])
})

await check('类型目录与 GGEMU 的 20 类一致，开放接口展示名同步', async () => {
  const expected = [
    'action', 'adventure', 'beat-em-up', 'board', 'card', 'casino', 'casual', 'fighting', 'kids',
    'music', 'platformer', 'puzzle', 'racing', 'rpg', 'shooter', 'simulation', 'sports', 'strategy',
    'trivia', 'word',
  ]
  assert.deepEqual([...GENRE_IDS], expected)

  const src = readFileSync(new URL('../src/data/genres.ts', import.meta.url), 'utf8')
  const uiGenres = [...src.matchAll(/^\s*\{\s*id:\s*'([a-z0-9-]+)'\s*,\s*name:\s*'([^']+)'/gm)]
    .map(([, id, name]) => ({ id, name }))
  assert.deepEqual(OPEN_GENRES, uiGenres)
})

await check('类型 sitemap 只聚合前台开放平台的游戏', async () => {
  const src = readFileSync(new URL('../server/src/routes/sitemaps.js', import.meta.url), 'utf8')
  const genreQuery = src.match(/SELECT gg\.genre_id AS id[\s\S]*?GROUP BY gg\.genre_id/)?.[0] ?? ''
  assert.match(genreQuery, /WHERE g\.hidden = 0\$\{ENABLED_PLATFORM_SQL\}/)
})

await check('shared 的平台白名单与前台 src/config/platforms.ts 是同一份', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('../src/config/platforms.ts', import.meta.url), 'utf8')
  // 前台必须是 re-export，不能自己再写一遍数组字面量
  assert.ok(src.includes("from '../../shared/site-taxonomy.js'"), 'platforms.ts 应从 shared 导入')
  assert.ok(!/ENABLED_PLATFORMS\s*:\s*PlatformId\[\]\s*=\s*\[['"]/.test(src), 'platforms.ts 不该重新写死数组')
  assert.ok(
    ENABLED_PLATFORM_IDS.includes('nes')
      && ENABLED_PLATFORM_IDS.includes('snes')
      && ENABLED_PLATFORM_IDS.includes('dos'),
  )
})

await check('封面 key 换算成对象存储上的绝对地址，逐段编码', async () => {
  assert.equal(
    assetPublicUrl('covers/contra 2.jpg', 'https://8bitgo.com', 'https://assets.8bitgo.com'),
    'https://assets.8bitgo.com/covers/contra%202.jpg',
  )
  // 站内路径拼站点域名，完整 URL 原样返回
  assert.equal(assetPublicUrl('/og-default.png', 'https://8bitgo.com'), 'https://8bitgo.com/og-default.png')
  assert.equal(assetPublicUrl('https://cdn.example.com/a.png', 'https://8bitgo.com'), 'https://cdn.example.com/a.png')
  // 拼不出来时给空串，不能输出一个必然 404 的地址
  assert.equal(assetPublicUrl('covers/a.jpg', 'https://8bitgo.com', ''), '')
  assert.equal(assetPublicUrl(null, 'https://8bitgo.com'), '')
})

await check('图片 sitemap 使用封面域，并丢弃无法验证的第三方热链', async () => {
  assert.equal(
    sitemapImagePublicUrl('covers/contra 2.jpg', 'https://8bitgo.com'),
    'https://image.8bitgo.com/covers/contra%202.jpg',
  )
  assert.equal(
    sitemapImagePublicUrl('https://assets.8bitgo.com/covers/legacy.jpg', 'https://8bitgo.com'),
    'https://assets.8bitgo.com/covers/legacy.jpg',
  )
  assert.equal(sitemapImagePublicUrl('https://cdn.example.com/a.png', 'https://8bitgo.com'), '')
})

await check('游戏 sitemap 带图片扩展，没封面的条目跳过', async () => {
  // ⚠️ 两行都要带英文正文，否则语言门控会把它们滤光，下面的计数全变成 0（假绿）
  const xml = buildGameSitemap([
    { slug: 'contra', cover: 'covers/contra.jpg', updated_at: new Date('2026-09-01T00:00:00Z'), description_en: 'Run and gun.' },
    { slug: 'bare', cover: null, updated_at: new Date('2026-09-01T00:00:00Z'), description_en: 'No cover.' },
  ], 'en', 'https://8bitgo.com')
  assert.match(xml, /xmlns:image="http:\/\/www\.google\.com\/schemas\/sitemap-image\/1\.1"/)
  assert.match(xml, /<image:loc>https:\/\/image\.8bitgo\.com\/covers\/contra\.jpg<\/image:loc>/)
  // 两条 URL，但只有一条带图
  assert.equal(xml.match(/<loc>/g).length, 2)
  assert.equal(xml.match(/<image:image>/g).length, 1)
})

await check('一张封面都没有时不声明 image 命名空间', async () => {
  const xml = buildGameSitemap(
    [{ slug: 'bare', cover: null, updated_at: new Date(), description_i18n: JSON.stringify({ ja: '説明' }) }],
    'ja',
    'https://8bitgo.com',
  )
  // ⚠️ 先确认真的产出了 URL：空 sitemap 上「不含 xmlns:image」自动成立，这条会变成空转
  assert.match(xml, /<loc>/, '门控把这一行滤掉了，下面两条断言会变成空转')
  assert.ok(!xml.includes('xmlns:image'))
  assert.ok(!xml.includes('image:'))
})

await check('不输出 Google 已停止支持的 image 子标签', async () => {
  const xml = buildGameSitemap(
    [{ slug: 'contra', cover: 'covers/contra.jpg', description: '魂斗罗是一款横版射击游戏。', updated_at: new Date() }],
    'zh-Hans',
    'https://8bitgo.com',
  )
  // 这四个在 2022 年那次 sitemap 扩展清理里被废弃，写了也没人读，只会让文件变大
  for (const tag of ['image:title', 'image:caption', 'image:license', 'image:geo_location']) {
    assert.ok(!xml.includes(tag), `${tag} 已废弃，不该出现`)
  }
})

await check('文章 sitemap 不带图片扩展（文章配图是 emoji 图标）', async () => {
  const xml = buildPostSitemap(
    [{
      slug: 'nes-history',
      updated_at: new Date(),
      title_i18n: JSON.stringify({ en: 'NES history' }),
      excerpt_i18n: JSON.stringify({ en: 'A short history.' }),
      content_i18n: JSON.stringify({ en: 'A history.' }),
    }],
    'en',
    'https://8bitgo.com',
  )
  // ⚠️ 同上：不先确认有 URL 的话，「不含 image:」在空 sitemap 上自动成立（假绿）
  assert.match(xml, /<loc>/, '门控把这一行滤掉了，下面那条断言会变成空转')
  assert.ok(!xml.includes('image:'))
})

await check('文章只翻正文时不能进入该语言 sitemap', async () => {
  const xml = buildPostSitemap(
    [{ slug: 'partial', content_i18n: JSON.stringify({ fr: 'Seulement le corps.' }) }],
    'fr',
    'https://8bitgo.com',
  )
  assert.doesNotMatch(xml, /<loc>/)
})

await check('聚合页 URL：kind 白名单是硬的，脏数据不能决定路径前缀', async () => {
  const urls = taxonomyDetailUrls(
    [
      { kind: 'platforms', id: 'nes' },
      { kind: 'genres', id: 'rpg' },
      { kind: 'rom-language', id: 'ja' },
      // 下面这些都不该产出任何 URL
      { kind: 'admin', id: 'games' },
      { kind: 'platforms', id: '' },
      { kind: '', id: 'nes' },
      null,
    ],
    'https://8bitgo.com',
    ['zh-Hans', 'en'],
  )
  assert.deepEqual(urls, [
    'https://8bitgo.com/platforms/nes',
    'https://8bitgo.com/en/platforms/nes',
    'https://8bitgo.com/genres/rpg',
    'https://8bitgo.com/en/genres/rpg',
    'https://8bitgo.com/rom-language/ja',
    'https://8bitgo.com/en/rom-language/ja',
  ])
})

await check('聚合页 URL 默认展开全部语言，且同一个 id 只出一次', async () => {
  const urls = taxonomyDetailUrls([{ kind: 'platforms', id: 'nes' }, { kind: 'platforms', id: 'nes' }])
  assert.equal(urls.length, SITE_LANGUAGES.length)
  assert.equal(new Set(urls).size, urls.length)
})

await check('用户合集详情 URL 去重、拒绝脏 id，且只生成默认语言', async () => {
  const urls = collectionDetailUrls([{ id: 5 }, { id: 5 }, { id: 0 }, { id: 'bad' }], 'https://8bitgo.com')
  assert.deepEqual(urls, ['https://8bitgo.com/collections/5'])
})

await check('补交脚本覆盖游戏、文章、分类与公开合集（防止又退回“只捞游戏”）', () => {
  for (const file of ['../server/scripts/submit-indexnow.mjs', '../server/scripts/submit-baidu.mjs']) {
    const src = readFileSync(new URL(file, import.meta.url), 'utf8')
    assert.match(src, /FROM games/, `${file} 少了游戏`)
    assert.match(src, /FROM posts/, `${file} 少了文章`)
    assert.match(src, /taxonomyRows/, `${file} 少了平台 / 类型页`)
    assert.match(src, /published = 1/, `${file} 必须只推已发布文章，草稿在前台是 404`)
    assert.match(src, /gameContentLanguages/, `${file} 游戏详情补交没有按真实正文语言过滤`)
    assert.match(src, /rom_languages/, `${file} 没有查询 ROM 语言，无法避免推送跨语言回退页`)
    assert.match(src, /postContentLanguages/, `${file} 文章详情补交没有按完整译文过滤`)
  }
  const indexNow = readFileSync(new URL('../server/scripts/submit-indexnow.mjs', import.meta.url), 'utf8')
  assert.match(indexNow, /FROM collections/, 'IndexNow 补交少了公开合集')
  assert.match(indexNow, /collectionDetailUrls/, 'IndexNow 合集没有复用 canonical URL 算法')
  assert.match(indexNow, /visible_game_count/, 'IndexNow 合集没有按可见游戏数执行索引门槛')
  assert.match(indexNow, /shouldIndexCollection/, 'IndexNow 合集没有复用页面与 sitemap 的内容门槛')
})

console.log(`✅ IndexNow / sitemap：${passed} 项检查通过`)
