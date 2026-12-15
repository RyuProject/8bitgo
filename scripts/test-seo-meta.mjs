#!/usr/bin/env node
/**
 * 页面标题、meta description 与 robots 的回归测试。跑：npm run test:seo-meta
 *
 * 病史（2026-09-11，Bing Webmaster Tools 报的三条「中度严重」里的两条）：
 *
 *   1. Meta descriptions on many of your pages are too short.
 *      线上实测 `/collections` 的描述只有 **11 个字**（「玩家自己整理的游戏清单」）——
 *      那句本来是页面上的小标题，被顺手拿来当 SEO 描述了。更糟的是合集**详情页**
 *      在「这个合集没写简介」时也回退到同一句，而大多数合集都没写简介 ——
 *      于是几乎每个合集页都挂着同一句过短的描述。
 *      顺带查出简体/繁体的 seo 文案整体比其他六种语言短一半（31~49 字），
 *      那几句是早期写的，后来其他语言重写过而中文没跟上。
 *
 *   2. Important pages using meta robots tag that need review.
 *      站内有几页是 noindex 而且挂在**全站导航**上（/rooms、/apps、/submit、/open）。
 *      noindex 是对的（实时房间列表 / 占位页 / 表单 / 控制台都不该收录），
 *      但当时一并给了 `nofollow` —— 那会把这些页面上的内链权重整个掐断，
 *      而 /rooms 整页都是通往游戏详情页的链接。
 *
 * ⚠️ 这两类问题都**不会报错**：页面照常渲染、测试照常绿，只有搜索引擎知道。
 */
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8')
const code = (rel) => read(rel).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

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

const LANGS = ['zh-Hans', 'zh-Hant', 'en', 'ja', 'es', 'fr', 'de', 'it']

/**
 * `seo` 块里真正会被当成 meta description 用的那些 key。
 * 其余的（platformH1 / genreH1 / platformArticle / platformIntro）不是描述，不查。
 */
const DESC_KEYS = [
  'home', 'games', 'platforms', 'genres', 'developers', 'blog', 'playLocal',
  'collections', 'gameDesc', 'platformDesc', 'genreDesc', 'collectionDesc',
]

/**
 * 描述的最短长度。
 *
 * 50 是 Bing 判「too short」的那条线。按**码点**数，不是字节 ——
 * 中文一个字就是一个码点，50 个中文字已经是相当完整的一句；
 * 英文 50 个字符偏短，所以其他语言实际都在 100 以上，这条线只是兜底。
 */
const MIN_DESC = 50
// 2026-12-04 Bing 把 87～113 码点的中日文摘要仍判为 too short，建议 150～160 字符；
// 它按字符数、不分 CJK，所以所有语言统一以 150 为下限、160 为上限。
const MIN_EXPANDED_DESC = 150
const MAX_DESC = 160
const MIN_CJK_TITLE = 22
const MIN_LATIN_TITLE = 35

function siteBlock(lang) {
  const src = read(`src/locales/${lang}.ts`)
  const i = src.indexOf('\n  site: {')
  assert.ok(i > 0, `${lang} 找不到 site 块`)
  const j = src.indexOf('\n  },', i)
  return src.slice(i, j)
}

function seoBlock(lang) {
  const src = read(`src/locales/${lang}.ts`)
  const i = src.indexOf('\n  seo: {')
  assert.ok(i > 0, `${lang} 找不到 seo 块`)
  const j = src.indexOf('\n  },', i)
  return src.slice(i, j)
}

function valueOf(block, key) {
  const single = block.match(new RegExp(`^\\s*${key}: '((?:[^'\\\\]|\\\\.)*)',$`, 'm'))
  if (single) return single[1]
  const dbl = block.match(new RegExp(`^\\s*${key}: "((?:[^"\\\\]|\\\\.)*)",$`, 'm'))
  return dbl ? dbl[1] : null
}

/**
 * 直接执行 seo.ts 里的摘要函数（只截取纯函数那一段，避免带出 React / 环境变量依赖），
 * 拿真实逻辑而不是正则去验长度。
 */
const { completeMetaDescription } = (() => {
  const src = read('src/services/seo.ts')
  const from = src.indexOf('export function normalizeMetaDescription(')
  const to = src.indexOf('export interface SeoLanguagePlan')
  assert.ok(from > 0 && to > from, 'seo.ts 里找不到摘要函数段')
  const compiled = ts.transpileModule(src.slice(from, to), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const module = { exports: {} }
  runInNewContext(compiled, { module, exports: module.exports })
  return module.exports
})()

console.log('一、每种语言的页面标题都带搜索上下文')

for (const lang of LANGS) {
  const minTitle = ['zh-Hans', 'zh-Hant', 'ja'].includes(lang) ? MIN_CJK_TITLE : MIN_LATIN_TITLE
  check(`${lang}：默认标题≥${minTitle} 码点，且模板是「页面名 - 品牌」形态`, () => {
    const block = siteBlock(lang)
    const defaultTitle = valueOf(block, 'defaultTitle')
    const template = valueOf(block, 'titleTemplate')
    assert.ok(defaultTitle, `${lang} 缺 site.defaultTitle`)
    assert.ok(template, `${lang} 缺 site.titleTemplate`)
    // 默认标题（站点标语）仍然要够长，它承担首页的搜索上下文。
    assert.ok([...defaultTitle.replace('{site}', '8BitGo')].length >= minTitle, `默认标题太短：${defaultTitle}`)
    // 模板必须是「页面名 + 品牌」的干净形态：含 {title} 与 {site}，且不再把整句营销标语
    // 硬编码进每个内页标题（那会造成「Play X Online | Play Classic Retro Games Online - 8BitGo」
    // 这种双分隔符 + 关键词堆砌的标题，Google 会判为低质量并改写）。
    assert.ok(template.includes('{title}') && template.includes('{site}'), `模板必须含 {title} 与 {site}：${template}`)
    // 用代表性短标题验证模板能正确展开成「页面名 - 品牌」，且不会退化成空标题。
    const sample = template.replace('{title}', 'Pong').replace('{site}', '8BitGo')
    assert.ok(sample.includes('Pong') && sample.includes('8BitGo'), `模板未正确展开：${sample}`)
    assert.ok([...sample].length >= 6, `模板展开后过短（可能丢了品牌）：${sample}`)
  })
}

console.log('二、每种语言的每条描述都不能太短')

for (const lang of LANGS) {
  check(`${lang}：${DESC_KEYS.length} 条描述都 ≥ ${MIN_DESC} 码点`, () => {
    const block = seoBlock(lang)
    const short = []
    for (const key of DESC_KEYS) {
      const v = valueOf(block, key)
      assert.ok(v !== null, `${lang} 缺 seo.${key}`)
      const n = [...v].length
      if (n < MIN_DESC) short.push(`${key}=${n}`)
    }
    assert.equal(short.length, 0, `太短：${short.join(', ')}`)
  })
}

for (const lang of LANGS) {
  check(`${lang}：本页上下文 + 通用补充足以把一句短简介扩展到 ${MIN_EXPANDED_DESC} 码点`, () => {
    const block = seoBlock(lang)
    const expansion = valueOf(block, 'descriptionFallback')
    assert.ok(expansion, `${lang} 缺 seo.descriptionFallback`)
    for (const key of ['gameMetaContext', 'includesGames', 'listItem', 'listSeparator']) {
      assert.ok(valueOf(block, key) !== null, `${lang} 缺 seo.${key}`)
    }
    const game = valueOf(block, 'gameMetaContext')
    assert.ok(game.includes('{title}') && game.includes('{platform}'), `gameMetaContext 必须带 {title} 与 {platform}：${game}`)
    assert.ok(valueOf(block, 'includesGames').includes('{games}'), 'includesGames 必须带 {games}')
    assert.ok(valueOf(block, 'listItem').includes('{title}'), 'listItem 必须带 {title}')
    const filled = completeMetaDescription(
      '短简介。',
      [game.replace('{title}', 'Contra').replace('{platform}', 'NES'), expansion],
    )
    assert.ok([...filled].length >= MIN_EXPANDED_DESC, `补充后仍太短（${[...filled].length}）：${filled}`)
  })
}

console.log('三、界面文案不能拿来当描述')

check('⚠️ 合集两个页面都不再用 collections.subtitle 当描述', () => {
  /*
    `t.collections.subtitle` 是页面上那行小标题（简体中文 11 个字）。
    它和 SEO 描述是两件事：小标题要短才好看，描述要够长才有用。
  */
  for (const rel of ['src/pages/CollectionsPage.tsx', 'src/pages/CollectionDetailPage.tsx']) {
    const src = code(rel)
    const i = src.indexOf('description:')
    assert.ok(i > 0, `${rel} 找不到 description`)
    const seg = src.slice(i, i + 200)
    assert.ok(!seg.includes('collections.subtitle'), `${rel} 还在拿小标题当描述`)
  }
})

check('合集详情页在没有简介时按标题和数量拼一句', () => {
  const src = code('src/pages/CollectionDetailPage.tsx')
  assert.match(src, /fmt\(t\.seo\.collectionDesc, \{ title: c\.title, n: c\.gameCount \}\)/, '回退的那句不是拼出来的')
})

check('合集列表与详情都接入 SSR 路由数据，不再把骨架屏发给爬虫', () => {
  const content = code('server/src/content.js')
  const pageData = code('src/services/pageData.ts')
  const listPage = code('src/pages/CollectionsPage.tsx')
  const detailPage = code('src/pages/CollectionDetailPage.tsx')
  assert.match(content, /route: 'collections'[\s\S]*?listPublicCollections/, '合集列表没有在 SSR 取数')
  assert.match(content, /route: 'collection'[\s\S]*?getPublicCollectionDetail/, '合集详情没有在 SSR 取数')
  assert.match(pageData, /interface CollectionsData \{ route: 'collections'/, '缺少合集列表的页面数据类型')
  assert.match(pageData, /interface CollectionData \{ route: 'collection'/, '缺少合集详情的页面数据类型')
  assert.match(listPage, /usePageData<CollectionsData>/, '合集列表首屏没有消费 SSR 数据')
  assert.match(detailPage, /usePageData<CollectionData>/, '合集详情首屏没有消费 SSR 数据')
})

check('首页合集卡片不再把「还没有描述」暴露给搜索摘要', () => {
  const src = code('src/components/game/CollectionCard.tsx')
  assert.ok(!src.includes('t.collections.noDescription'), '合集卡片仍在输出无意义占位文案')
  assert.match(
    src,
    /fmt\(t\.seo\.collectionDesc, \{ title: collection\.title, n: collection\.gameCount \}\)/,
    '空简介没有按标题和游戏数生成唯一摘要',
  )
})

console.log('四、短简介要补足上下文，过长简介要收敛成可读摘要')

check('所有语言统一按 150～160 码点收敛，再供 meta / Open Graph / Twitter 共用', () => {
  const src = code('src/services/seo.ts')
  assert.match(src, /META_DESCRIPTION_MIN_LENGTH = 150/, '摘要下限不再是 150 个 Unicode 码点')
  assert.match(src, /META_DESCRIPTION_MAX_LENGTH = 160/, '摘要上限不再是 160 个 Unicode 码点')
  assert.doesNotMatch(src, /CJK_META_DESCRIPTION_(MIN|MAX)_LENGTH/, 'CJK 又回到了更短的单独上下限，Bing 会继续判短')
  assert.match(
    src,
    /completeMetaDescription\([\s\S]*?description,[\s\S]*?descriptionContext[\s\S]*?t\.seo\.descriptionFallback/,
    '页面描述没有先补本页上下文、再补当前语言的通用说明',
  )
  assert.match(src, /maxLength = META_DESCRIPTION_MAX_LENGTH/, '默认摘要上限没有复用统一常量')
  assert.ok(src.includes("replace(/[，,]$/u, '')"), '软断句仍可能让摘要以逗号收尾')
  for (const tag of ["['name', 'description', shortDescription]", "['property', 'og:description', shortDescription]", "['name', 'twitter:description', shortDescription]"]) {
    assert.ok(src.includes(tag), `${tag} 没有使用同一份短摘要`)
  }
})

check('补全按整句追加：落在 150～160，原文开头保留，不重复、不拆开缩写', () => {
  const len = (v) => [...v].length
  // 中文：Bing 报过的《魂斗罗》简介 108 码点，补一句本页上下文就该越过 150。
  const contra = '《魂斗罗》（Contra）是 Konami 的横向卷轴射击游戏。街机版于 1987 年推出，NES 移植版于 1988 年发行。玩家操控比尔·雷泽或兰斯·比恩，穿越丛林、基地等关卡，对抗 Red Falcon 部队。'
  const zh = completeMetaDescription(contra, ['在 8BitGo 用浏览器直接玩红白机游戏《魂斗罗》，无需下载模拟器，支持即时存档、手柄和手机触屏操作。', '在 8BitGo 可直接使用浏览器体验相关经典游戏内容。'])
  assert.ok(len(zh) >= MIN_EXPANDED_DESC && len(zh) <= MAX_DESC, `中文摘要长度 ${len(zh)}：${zh}`)
  assert.ok(zh.startsWith(contra), '补全把原简介改掉了')
  // 英文：Dr. Mario / Bros. 这种缩写不能被当成句末拆开。
  const en = completeMetaDescription('Dr. Mario is a puzzle game.', ['Play Super Mario Bros. 3 (NES) free in your browser on 8BitGo, no emulator download needed.', 'Explore it in your browser on 8BitGo with no emulator installation, plus platform details, controls, save states, gamepad support and more classic games.'])
  assert.ok(len(en) >= MIN_EXPANDED_DESC && len(en) <= MAX_DESC, `英文摘要长度 ${len(en)}：${en}`)
  assert.ok(en.includes('Super Mario Bros. 3 (NES)'), `游戏名被拆开了：${en}`)
  // 原文已包含的句子不能再追加一遍（合集简介恰好就是模板那句时）。
  const same = '《Pokémon》是玩家整理的游戏清单，收录 16 款复古游戏。'
  const dedup = completeMetaDescription(same, [same, '收录《宝可梦 红》、《宝可梦 绿宝石》等作品。'])
  assert.equal(dedup.split('玩家整理的游戏清单').length, 2, `同一句重复出现：${dedup}`)
  // 已经够长的原文只收敛上限，且不在 150 之前截断。
  const long = '这是一段很长的简介。'.repeat(30)
  const capped = completeMetaDescription(long, ['不该被追加。'])
  assert.ok(len(capped) >= MIN_EXPANDED_DESC && len(capped) <= MAX_DESC, `长简介收敛后 ${len(capped)}`)
  assert.ok(!capped.includes('不该被追加'), '原文够长时仍追加了补充句')
  assert.equal(completeMetaDescription('', ['补充']), '', '没有原文时不该凭空造摘要')
})

check('平台 / 类型 / 合集 / 游戏页都传了本页专属的补充上下文', () => {
  const collection = code('src/pages/CollectionPage.tsx')
  const detail = code('src/pages/CollectionDetailPage.tsx')
  const game = code('src/pages/GameDetailPage.tsx')
  assert.match(collection, /descriptionContext: \[\s*includesGamesSentence\(/, '平台 / 类型页没有用头几款游戏名补摘要')
  assert.match(collection, /descriptionContext=\{platform\.id === 'symbian'[\s\S]*?platformDesc\(t, platform\.id[\s\S]*?t\.seo\.platformIntro/, '平台页没有用平台介绍补摘要')
  assert.match(collection, /descriptionContext=\{\[genreDesc\(t, genre\.id/, '类型页没有用类型说明补摘要')
  assert.match(detail, /descriptionContext: c[\s\S]*?t\.seo\.collectionDesc[\s\S]*?includesGamesSentence\(/, '合集详情没有用标题数量与游戏名补摘要')
  assert.match(game, /descriptionContext: \[fmt\(t\.seo\.gameMetaContext/, '游戏详情没有用本页上下文补摘要')
})

console.log('五、noindex 的页面要 follow，不能 nofollow')

check('⚠️ noindex 配的是 follow', () => {
  /*
    nofollow 会把这一页上的链接整个掐断。/rooms 整页都是通往游戏详情页的链接，
    搜索结果页（/games?q=）同理 —— 那些链接正是我们希望爬虫顺着走的。
  */
  const src = code('src/services/seo.ts')
  assert.match(src, /noindex \? 'noindex,follow'/, "noindex 的 robots 不是 'noindex,follow'")
  assert.ok(!src.includes('noindex,nofollow'), '还有 noindex,nofollow 残留')
})

check('可收录的页面照旧 index,follow + 大图预览', () => {
  const src = code('src/services/seo.ts')
  assert.match(src, /'index,follow,max-image-preview:large'/, '正常页面的 robots 被动了')
})

check('⚠️ noindex 的页面不写 canonical', () => {
  // 给一个不该被收录的页面写 canonical 等于自相矛盾，搜索引擎两条信号打架
  const src = code('src/services/seo.ts')
  assert.match(src, /if \(!noindex\) collected\.tags\.push\(`<link rel="canonical"/, 'noindex 页面又开始写 canonical 了')
})

check('⚠️ noindex 的页面不输出 JSON-LD', () => {
  const src = code('src/services/seo.ts')
  assert.match(src, /const visibleJsonLd = noindex \? \[\]/, 'noindex 页面仍可能输出结构化数据')
})

check('首页不再用已退役的 SearchAction 主动制造 noindex 搜索 URL', () => {
  const src = code('src/services/seo.ts')
  assert.doesNotMatch(src, /['"]SearchAction['"]/, '首页仍发布 SearchAction')
  assert.doesNotMatch(src, /search_term_string/, '首页仍把 /games?q= 模板交给爬虫')
  assert.match(src, /['"]@type['"]:\s*['"]WebSite['"]/, '移除搜索动作时不能把站点实体一起删掉')
})

check('/play-local 保留隔离头但不再被服务器强制 noindex', () => {
  const ssr = code('server/src/ssr.js')
  const content = code('server/src/content.js')
  const sitemap = code('scripts/gen-sitemap.mjs')
  assert.match(ssr, /isIsolatedRuntimeShellPath/, '没有把隔离文档和重复播放器外壳拆开')
  assert.match(ssr, /isolatedShell\s*\? \{ 'X-Robots-Tag': 'noindex, follow' \}/, '正常响应仍未按重复外壳决定 noindex')
  assert.match(ssr, /isolatedShellRequest\s*\? \{ 'X-Robots-Tag': 'noindex, follow' \}/, 'SSR 降级响应仍可能误伤 /play-local')
  assert.doesNotMatch(content, /facets-only/, '静态工具页仍会为了无用 facets 查询数据库并在故障时 503')
  assert.match(content, /route: 'other', facets: \{ platforms: \[\], genres: \[\], developers: \[\] \}/, '静态页没有返回稳定的无查询数据形状')
  assert.match(sitemap, /add\('\/play-local', '0\.7', 'monthly'\)/, '/play-local 没有进入静态 sitemap')
})

console.log('六、复用英文长正文的路由不能冒充独立译文')

check('VideoGame 结构化数据分别声明页面 canonical 语言与可直接启动的 ROM 语言', () => {
  const seo = code('src/services/seo.ts')
  const detail = code('src/pages/GameDetailPage.tsx')
  assert.match(seo, /inLanguage\?: readonly string\[\]/, 'VideoGame 输入缺少 ROM 语言字段')
  assert.match(seo, /schema\.inLanguage = \[\.\.\.new Set\(g\.inLanguage/, 'ROM 语言没有写入 VideoGame JSON-LD')
  assert.match(detail, /inLanguage: detailRomLangs/, '详情页没有把真实绑定的语言槽传给 JSON-LD')
  // 2026-11 新版详情页把「支持语言」那一格挪进了 GameDetailSections（视觉是 CN,EN 短码，完整名以 sr-only 写进 HTML）
  const sections = code('src/components/game/GameDetailSections.tsx')
  assert.match(sections, /romLanguageLabel/, '页面没有显示完整的 ROM 语言名')
  assert.match(sections, /<span className="sr-only">\{langFull\}<\/span>/, '完整语言名没有写进 HTML（只剩短码，爬虫和读屏只读到 CN / JP）')
})

check('ROM 语言专题页与游戏库筛选共用同一语言条件', () => {
  const routes = code('src/AppRoutes.tsx')
  const collection = code('src/pages/CollectionPage.tsx')
  const games = code('src/pages/GamesPage.tsx')
  const content = code('server/src/content.js')
  const repo = code('server/src/games-repo.js')
  assert.match(routes, /path="\/rom-language\/:language"/, 'ROM 语言专题页没有注册前端路由')
  assert.match(collection, /route !== 'rom-language'/, 'ROM 语言专题页的续页请求不会识别服务端响应')
  assert.match(content, /seg\[0\] === 'rom-language'/, '服务端 SSR / page API 没有解析 ROM 语言专题路径')
  assert.match(repo, /gr_lang\.lang = \? AND CHAR_LENGTH\(TRIM\(gr_lang\.object_key\)\) > 0/, 'ROM 语言专题把通用槽或空槽当成真实语言版本')
  assert.match(games, /romLanguage,\s*(?:players,\s*)?developer,/, '游戏库首屏查询没有包含 ROM 语言筛选')
  assert.match(games, /fetchPageData\('\/games', \{ \.\.\.query, page: nextPage \},\s*signal\)/, '游戏库续页没有复用筛选条件并传递取消信号')
})

check('目录数据加载失败时不把临时错误页留在搜索索引中', () => {
  const collection = code('src/pages/CollectionPage.tsx')
  assert.match(collection, /description,\s*descriptionContext: \[[\s\S]*?\],\s*noindex: Boolean\(error\)/, '平台、类型或 ROM 语言目录报错时仍可索引')
  const browse = code('src/pages/BrowsePages.tsx')
  assert.equal((browse.match(/noindex: state\.status === 'error'/g) ?? []).length, 3, '平台、类型与开发商目录错误态都要 noindex')
  const games = code('src/pages/GamesPage.tsx')
  assert.match(games, /noindex: Boolean\(q \|\| romLanguage \|\| (?:players \|\| )?state\.status === 'error'\)/, '游戏库错误态仍可索引')
})

check('好评/差评票不会伪装成星级结构化评分', () => {
  const seo = code('src/services/seo.ts')
  assert.match(seo, /'@type':\s*'VideoGame'/, '游戏详情必须保留 VideoGame 类型')
  assert.doesNotMatch(seo, /aggregateRating|ratingValue|bestRating|worstRating/, '二元好评/差评不能冒充 1–5 星聚合评分')
})

check('本地化详情页的结构化实体保留页面可见的原名作为 alternateName', () => {
  const seo = code('src/services/seo.ts')
  const detail = code('src/pages/GameDetailPage.tsx')
  assert.match(seo, /alternateName\?: string/, 'VideoGame 输入缺少原名别名')
  assert.match(seo, /schema\.alternateName = alternateName/, '原名没有进入 JSON-LD')
  assert.match(detail, /alternateName: game\.title/, '结构化别名必须来自详情页实际可见的原名')
})

check('不同 UI 语言下的同一游戏共享稳定的 VideoGame 实体 ID', () => {
  const seo = code('src/services/seo.ts')
  assert.match(seo, /function gameEntityId\(slug: string\): string\s*\{\s*return absoluteUrl\(`\/games\/\$\{encodeURIComponent\(slug\)\}#game`\)\s*\}/, '游戏实体 ID 必须由稳定 slug 生成')
  assert.match(seo, /'@id': gameEntityId\(g\.slug\)/, 'VideoGame 没有引用稳定实体 ID')
  assert.doesNotMatch(seo.match(/function gameEntityId\(slug: string\): string[\s\S]*?\n\}/)?.[0] ?? '', /langUrl|localizedPath|language/, '实体 ID 不得随 UI 语言或 hreflang 改变')
})

check('关于页与法律页只声明简中、繁中、英文三份真实长正文', () => {
  const languages = code('src/config/languages.ts')
  assert.match(
    languages,
    /ENGLISH_FALLBACK_LONGFORM_LANGUAGES\s*=\s*\[\s*'zh-Hans',\s*'zh-Hant',\s*'en',?\s*\]/,
    '真实长正文语言清单必须只有 zh-Hans / zh-Hant / en',
  )

  for (const rel of ['src/pages/AboutPage.tsx', 'src/pages/LegalDoc.tsx']) {
    const src = code(rel)
    assert.match(src, /resolveSeoLanguagePlan\(lang, ENGLISH_FALLBACK_LONGFORM_LANGUAGES, 'en'\)/, `${rel} 没有把复用正文归到英文 canonical`)
    assert.match(src, /contentLanguages: seoLanguages\.contentLanguages/, `${rel} 没有限制 hreflang`)
    assert.match(src, /canonicalLanguage: seoLanguages\.canonicalLanguage/, `${rel} 没有同步 canonical`)
  }
})

check('法律页的结构化面包屑跟随同一条 canonical', () => {
  const src = code('src/pages/LegalDoc.tsx')
  assert.match(
    src,
    /breadcrumbSchema\([\s\S]*?seoLanguages\.canonicalLanguage\)/,
    'canonical 已切到英文时，面包屑 URL 仍可能留在重复语言路径',
  )
})

console.log('七、跨平台同名游戏必须有唯一搜索标题')

check('跨平台同名游戏的 title 带平台名，H1 仍保持干净的游戏名', () => {
  const page = code('src/pages/GameDetailPage.tsx')
  const i18n = code('src/services/i18nData.ts')
  // DOS 分类还承载 Windows 客体；SEO 后缀应使用页面计算出的实际平台名，普通平台仍回退到缩写。
  assert.match(page, /gameSeoTitle\(seoTitle, seoPlatformVersion, lang\)/, '没有用实际客体平台名生成搜索标题')
  assert.match(page, /const seoPlatformVersion = dosGuestPlatformName \|\| \(seoPlatform\?\.shortName \?\? ''\)/, '普通平台缩写或 Windows 客体名称没有进入搜索标题')
  assert.match(page, /dosGuestPlatformName = game\?\.platform === 'dos'/, 'DOS 客体平台名称缺少与运行配置的对应')
  assert.match(page, /game\.dosWindowsVersion === '9x'[\s\S]*?'Windows 95\/98'[\s\S]*?game\.dosWindowsVersion === '3x'[\s\S]*?'Windows 3\.x'/, 'Windows 客体游戏没有使用真实 Windows 版本名')
  assert.match(page, /title: fmt\(t\.game\.docTitle, \{ title: seoDocumentTitle \}\)/, 'meta title 没有使用唯一标题')
  assert.match(page, /aria-label=\{`\$\{t\.player\.start\} · \$\{localizedTitle\}`\}/, '外链启动按钮的无障碍名称没有使用当前 UI 语言标题')
  // H1 在 GameDetailHeading 里画，页面传进去的必须是干净的 seoTitle，不是带平台后缀的 seoDocumentTitle
  assert.match(page, /<GameDetailHeading[\s\S]*?title=\{seoTitle\}/, 'H1 不应被平台后缀污染')
  assert.match(code('src/components/game/GameDetailSections.tsx'), /<h1[^>]*>\s*\{title\}\s*<\/h1>/, 'GameDetailHeading 的 H1 没有直接用传进来的标题')
  assert.match(i18n, /`\$\{cleanTitle\}（\$\{cleanPlatform\}）`/, 'CJK 标题没有使用全角括号')
  assert.match(i18n, /`\$\{cleanTitle\} \(\$\{cleanPlatform\}\)`/, '拉丁语言标题没有使用平台后缀')
})

check('VideoGame 作者按已核实身份声明 Person 或 Organization', () => {
  const developerSource = read('src/lib/developers.ts')
  const seo = code('src/services/seo.ts')
  const compiled = ts.transpileModule(developerSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const module = { exports: {} }
  runInNewContext(compiled, { module, exports: module.exports })
  const { developerSchemaType } = module.exports

  for (const person of ['Bui', 'Clemaister', 'xiaoniao', 'MrLee', 'OzMafioso', 'David Ronai (Makio64)']) {
    assert.equal(developerSchemaType(person), 'Person', `${person} 应作为个人创作者`)
  }
  assert.equal(developerSchemaType('SEGA AM2'), 'Organization', '工作室仍应使用 Organization')
  assert.match(seo, /'@type': developerSchemaType\(name\)/, 'VideoGame JSON-LD 没有按开发者身份生成作者类型')
})

console.log('八、原生图片必须显式提供替代文字')

check('所有 TSX 的 <img> 都显式声明 alt', () => {
  // 用 TypeScript AST 检查，避免正则把注释、字符串或跨行 JSX 当成真实标签。
  const files = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && entry.name.endsWith('.tsx')) files.push(full)
    }
  }
  walk(path.join(ROOT, 'src'))

  const missing = []
  for (const file of files) {
    const content = readFileSync(file, 'utf8')
    const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
    const visit = (node) => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        if (node.tagName.getText(source) === 'img') {
          const hasAlt = node.attributes.properties.some(
            (property) => ts.isJsxAttribute(property) && property.name.getText(source) === 'alt',
          )
          if (!hasAlt) {
            const { line } = source.getLineAndCharacterOfPosition(node.getStart(source))
            missing.push(`${path.relative(ROOT, file)}:${line + 1}`)
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }

  assert.deepEqual(missing, [], `缺少 alt：${missing.join(', ')}`)
})

console.log(failed ? `\n${failed} 项未通过` : '\n全部通过 ✅')
process.exit(failed ? 1 : 0)
