/**
 * 浏览器语言自动跳转的回归测试。
 *
 *   npm run test:lang
 *
 * 两件事：
 *
 *   一、把 index.html 头部那段内联脚本抠出来，在 node:vm 里真的跑一遍
 *       （造假的 location / navigator / localStorage），断言它跳到哪、跳不跳。
 *       测的是**线上真正执行的那份代码**，不是照着它另写一遍。
 *
 *   二、逐个语言标记比对内联脚本和 src/config/languages.ts 的 matchBrowserLang()。
 *       内联脚本必须内联（要在首屏绘制前跑完），所以规则不可避免地存在两份 ——
 *       这一步就是防止改了一处忘了另一处。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createContext, runInContext } from 'node:vm'
import assert from 'node:assert/strict'

const root = new URL('..', import.meta.url)
const read = (f) => readFileSync(fileURLToPath(new URL(f, root)), 'utf8')

/* ---------- 抠出 index.html 里那段脚本 ---------- */

const html = read('index.html')
const inline = html.match(/<script>\s*\(function \(\) \{[\s\S]*?\}\)\(\)\s*<\/script>/)
assert.ok(inline, '❌ index.html 里找不到语言跳转脚本 —— 是不是被删了或改了写法？')
const SCRIPT = inline[0].replace(/^<script>/, '').replace(/<\/script>$/, '')

const UA_CHROME =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36'

/**
 * 跑一次脚本，返回它把浏览器带去了哪。
 * @returns {string|null} location.replace 的目标；null = 没跳
 */
function run({ path = '/', search = '', hash = '', langs = [], saved = null, ua = UA_CHROME } = {}) {
  let target = null
  const ctx = createContext({
    location: {
      pathname: path,
      search,
      hash,
      replace: (url) => {
        target = url
      },
    },
    navigator: { languages: langs, language: langs[0] || '', userAgent: ua },
    localStorage: {
      getItem: (k) => (k === '8bitgo.lang' ? saved : null),
    },
  })
  runInContext(SCRIPT, ctx)
  return target
}

/* ---------- 把 matchBrowserLang 从 TS 里读出来（不引 TS 工具链） ---------- */

const ts = read('src/config/languages.ts')
const sharedLanguages = read('shared/site-languages.js')
const fnSrc = ts.slice(ts.indexOf('export function matchBrowserLang'))
const body = fnSrc.slice(0, fnSrc.indexOf('\n}\n') + 3)
// 去掉类型标注，剩下的就是能直接跑的 JS
const asJs = body
  .replace('export function matchBrowserLang(tags: readonly string[]): Lang | null', 'function matchBrowserLang(tags)')
  .replace(/'zh-Hans'|'zh-Hant'/g, (m) => m)
const SIMPLE_MATCH = JSON.parse(ts.match(/SIMPLE_MATCH[^=]*=\s*(\[[^\]]*\])/)[1].replace(/'/g, '"'))
const matchCtx = createContext({ SIMPLE_MATCH, String })
runInContext(asJs, matchCtx)
const matchBrowserLang = matchCtx.matchBrowserLang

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

console.log('一、跳不跳')

check('简体中文浏览器进裸首页 -> 不跳（简体本来就是裸路径）', () => {
  assert.equal(run({ path: '/', langs: ['zh-CN', 'zh'] }), null)
})
check('英语浏览器进裸首页 -> /en', () => {
  assert.equal(run({ path: '/', langs: ['en-US', 'en'] }), '/en')
})
check('日语浏览器直接打开未加前缀详情页 -> 保留默认语言 URL', () => {
  assert.equal(run({ path: '/games/contra', langs: ['ja-JP'] }), null)
})
check('PageSpeed 桌面 Chrome UA 直达详情页 -> 不发生语言重定向', () => {
  const psiDesktopUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36'
  assert.equal(run({ path: '/games/the-king-of-fighters-97', langs: ['en-US'], ua: psiDesktopUa }), null)
})
check('已保存的英语偏好也不改写未加前缀详情页', () => {
  assert.equal(run({ path: '/games/contra', langs: ['zh-CN'], saved: 'en' }), null)
})
check('查询串和锚点原样带过去', () => {
  assert.equal(run({ path: '/', search: '?q=魂斗罗&page=2', hash: '#top', langs: ['de'] }), '/de?q=魂斗罗&page=2#top')
})
check('详情页的查询串和锚点不触发语言跳转', () => {
  assert.equal(run({ path: '/games/contra', search: '?source=share', hash: '#comments', langs: ['de'] }), null)
})

console.log('\n二、什么时候不该动')

check('URL 已带语言前缀 -> 一律不动（外链 / 搜索结果进来的）', () => {
  for (const p of ['/ja/games', '/en', '/zh-Hant/blog/x']) {
    assert.equal(run({ path: p, langs: ['de'] }), null, `${p} 被改了`)
  }
})
check('/admin -> 不动', () => {
  assert.equal(run({ path: '/admin/games', langs: ['ja'] }), null)
})
check('爬虫 -> 不动（保住每种语言各自被收录）', () => {
  const bots = [
    'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)',
    'Mozilla/5.0 (compatible; Baiduspider/2.0; +http://www.baidu.com/search/spider.html)',
    'Mozilla/5.0 (compatible; YandexBot/3.0)',
    // Search Console 网址检查的实时测试、Google 其它抓取器 —— UA 里没有 bot 字样
    'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36 (compatible; Google-InspectionTool/1.0;)',
    'Mozilla/5.0 (compatible; GoogleOther)',
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 (compatible; Google-Read-Aloud; +https://support.google.com/webmasters/answer/1061943)',
  ]
  for (const ua of bots) assert.equal(run({ path: '/', langs: ['en'], ua }), null, ua.slice(0, 40))
})
check('真实浏览器 UA 不会被当成爬虫误伤', () => {
  const reals = [
    UA_CHROME,
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:130.0) Gecko/20100101 Firefox/130.0',
  ]
  for (const ua of reals) assert.equal(run({ path: '/', langs: ['en'], ua }), '/en', ua.slice(0, 40))
})

/*
  测速工具 -> 不动。

  2026-09-07 PageSpeed Insights 报告顶上挂了「客户端重定向，建议改用
  https://8bitgo.com/en 重新测」：PSI 请求 `/`，被这段脚本送去了 /en，
  于是量的不是首页。`/` 的 canonical 就是它自己（zh-Hans 不带前缀），
  跳走等于这个 URL 的实验室数据永远拿不到。

  只认「自报家门」的那一类，见 index.html 里的注释。
*/
check('测速工具 -> 不动（不然 PSI 量不到 / 这个 URL）', () => {
  const probes = [
    // PSI 移动端（服务端日志里实际看到的形状：模拟机型 + Chrome-Lighthouse 后缀）
    'Mozilla/5.0 (Linux; Android 11; moto g power (2022)) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Mobile Safari/537.36 Chrome-Lighthouse',
    // PSI 桌面端
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36 Chrome-Lighthouse',
    // 老版 PSI 抓取器
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko; Google Page Speed Insights) Chrome/75.0.3777.100 Safari/537.36',
    // WebPageTest
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36 PTST/250101.120000',
    // GTmetrix
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36 GTmetrix',
  ]
  for (const ua of probes) assert.equal(run({ path: '/', langs: ['en'], ua }), null, ua.slice(-40))
})

/*
  这一条是**故意**期望「跳」的，别当成漏网。

  Lighthouse 本地 CLI / DevTools 面板用的模拟 UA 是 core/config/constants.js 里那个
  干净常量，没有 Chrome-Lighthouse 后缀 —— 和一台真实的 Moto G Power 完全无法区分。
  想认出它只能上指纹（navigator.webdriver、设备像素比、CDP 痕迹之类），
  那类判断误伤真人的代价远大于收益：测速工具吃一次跳转只是报告上多一行提示，
  把真人当机器则是直接不给他母语。所以这里明确选择不猜。
*/
check('干净的 Lighthouse 模拟 UA 照旧跳（和真实 Moto G 用户无法区分，故意不猜）', () => {
  const clean = 'Mozilla/5.0 (Linux; Android 11; moto g power (2022)) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Mobile Safari/537.36'
  assert.equal(run({ path: '/', langs: ['en'], ua: clean }), '/en')
})

console.log('\n三、用户自己选过的语言优先')

check('选过英语 + 日语浏览器 -> 听用户的，去 /en', () => {
  assert.equal(run({ path: '/', langs: ['ja-JP'], saved: 'en' }), '/en')
})
check('选过简体 + 英语浏览器 -> 不跳（尊重他选的母语站）', () => {
  assert.equal(run({ path: '/', langs: ['en-US'], saved: 'zh-Hans' }), null)
})
check('localStorage 里是垃圾值 -> 忽略，退回按浏览器语言', () => {
  assert.equal(run({ path: '/', langs: ['ja'], saved: 'klingon' }), '/ja')
})
check('隐私模式下 localStorage 抛异常 -> 不白屏，照常按浏览器语言', () => {
  let target = null
  const ctx = createContext({
    location: { pathname: '/', search: '', hash: '', replace: (u) => (target = u) },
    navigator: { languages: ['ja'], language: 'ja', userAgent: UA_CHROME },
    localStorage: {
      getItem: () => {
        throw new Error('SecurityError')
      },
    },
  })
  runInContext(SCRIPT, ctx)
  assert.equal(target, '/ja')
})

console.log('\n四、匹配规则（内联脚本 vs matchBrowserLang，逐个对）')

/** 语言标记 -> 期望的站点语言；null = 站点不支持，应该兜底到英语 */
const CASES = [
  [['zh-CN'], 'zh-Hans'],
  [['zh'], 'zh-Hans'],
  [['zh-SG'], 'zh-Hans'],
  [['zh-Hans-CN'], 'zh-Hans'],
  [['zh-TW'], 'zh-Hant'],
  [['zh-HK'], 'zh-Hant'],
  [['zh-MO'], 'zh-Hant'],
  [['zh-Hant-TW'], 'zh-Hant'],
  [['zh-Hans-HK'], 'zh-Hans'], // 简繁标注比地区码权威
  [['en-US'], 'en'],
  [['en-GB'], 'en'],
  [['ja-JP'], 'ja'],
  [['de-AT'], 'de'],
  [['fr-CA'], 'fr'],
  [['es-MX'], 'es'],
  [['it-CH'], 'it'],
  [['pt-BR'], null],
  [['ru'], null],
  [['ko-KR'], null],
  [['ar'], null],
  [['ru', 'ko', 'ja'], 'ja'], // 按偏好顺序取第一个能对上的
  [['pt-BR', 'en-US'], 'en'],
  [[''], null],
  [[], null],
]

for (const [tags, expected] of CASES) {
  const label = tags.length ? tags.join(', ') : '(空)'
  check(`${label} -> ${expected ?? '兜底 en'}`, () => {
    assert.equal(matchBrowserLang(tags), expected, `matchBrowserLang 给的是 ${matchBrowserLang(tags)}`)
    // 内联脚本的结果只能从「跳去哪」反推：兜底和 en 都会跳 /en，简体则不跳
    const want = expected === null ? '/en' : expected === 'zh-Hans' ? null : '/' + expected
    assert.equal(run({ path: '/', langs: tags }), want, '内联脚本和 matchBrowserLang 不一致')
  })
}

console.log('\n五、和配置文件的一致性')

check('内联脚本里的语言列表 = LANGUAGES 里的 8 种', () => {
  const inScript = JSON.parse(SCRIPT.match(/var CODES = (\[[^\]]*\])/)[1].replace(/'/g, '"'))
  const inConfig = [...sharedLanguages.matchAll(/\{ code: '([^']+)'/g)].map((m) => m[1])
  assert.deepEqual(inScript, inConfig, '加了新语言但忘了改 index.html')
  assert.match(ts, /SITE_LANGUAGES\.map/, '前端语言配置没有使用共享列表')
})
check('内联脚本的默认语言 / 兜底语言 = 配置里的 DEFAULT_LANG / FALLBACK_LANG', () => {
  assert.equal(
    SCRIPT.match(/var DEFAULT_LANG = '([^']+)'/)[1],
    sharedLanguages.match(/SITE_DEFAULT_LANGUAGE = '([^']+)'/)[1],
  )
  assert.equal(
    SCRIPT.match(/var FALLBACK_LANG = '([^']+)'/)[1],
    sharedLanguages.match(/SITE_FALLBACK_LANGUAGE = '([^']+)'/)[1],
  )
  assert.match(ts, /DEFAULT_LANG: Lang = SITE_DEFAULT_LANGUAGE/)
  assert.match(ts, /FALLBACK_LANG: Lang = SITE_FALLBACK_LANGUAGE/)
})
check('seo.ts 的 x-default 优先指向 FALLBACK_LANG（没有英文正文时跟 canonical）', () => {
  /*
    ⚠️ 这条原来钉的是**那一行的原样写法**（`absoluteUrl(localizedPath(barePath, FALLBACK_LANG))`）。
    2026-09-12 把 canonical / og:url / hreflang 三处统一到一个地址构造器上（为了 TV 子域
    能整组换根），那行写法变了，这条就红了 —— 而 x-default 指的还是 FALLBACK_LANG，
    行为一点没变。钉写法的断言就是这样：重构一次红一次，久了就被人随手改绿。

    按需翻译详情页可能根本没有英文正文。这时 x-default 必须跟它真正可用的 canonical，
    不能为了凑英语而指向一份回退页面。普通页面仍然优先 FALLBACK_LANG。
  */
  const seo = read('src/services/seo.ts')
  assert.match(seo, /available\.includes\(FALLBACK_LANG\) \? FALLBACK_LANG : canonicalLanguage/)
  assert.match(seo, /\['x-default', urlInLang\(languagePlan\.defaultLanguage\)\]/)
  assert.match(seo, /HREFLANG\[code\], urlInLang\(code\)/)
})

check('sitemap 的 x-default 也指向 FALLBACK_LANG', () => {
  assert.match(read('scripts/gen-sitemap.mjs'), /localized\(path, FALLBACK_LANG\)/)
})

console.log(failed === 0 ? '\n✅ 全部通过' : `\n❌ ${failed} 个用例未通过`)
process.exit(failed === 0 ? 0 : 1)
