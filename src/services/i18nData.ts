/**
 * 数据类文案（类型 / 平台）的翻译查表。
 *
 * 游戏的类型与平台在 src/data/*.ts 里是带中文名的静态数据，
 * 这里按 id 去各语言文案里取名字/描述；找不到就回退到数据文件里的原值，
 * 所以新增一个类型/平台而忘了加翻译时，界面只会显示中文，不会崩。
 */
import type { Translation } from '@/locales'
import { LANGUAGES, type Lang } from '@/config/languages'
import { gameHasRomForLanguage } from '../../shared/rom-language-seo.js'

type GenreKey = keyof Translation['genres']
type PlatformKey = keyof Translation['platforms']

export function genreLabel(t: Translation, id: string, fallback = ''): string {
  return t.genres[id as GenreKey]?.name ?? fallback ?? id
}

export function genreDesc(t: Translation, id: string, fallback = ''): string {
  return t.genres[id as GenreKey]?.desc ?? fallback
}

export function platformLabel(t: Translation, id: string, fallback = ''): string {
  return t.platforms[id as PlatformKey]?.name ?? fallback ?? id
}

export function platformDesc(t: Translation, id: string, fallback = ''): string {
  return t.platforms[id as PlatformKey]?.desc ?? fallback
}

/* ---------------- 游戏显示名 ---------------- */

/**
 * 按当前语言选游戏名。
 * titleZh 是简体中文译名；其余语言优先使用管理员校对过的 titleLocalized，再回退到原名。
 * 这样英文页面仍保留游戏原题，上传了西语 ROM 的游戏则可以显示经过校对的西语标题。
 *
 * titleZh 收 null 和空串：静态数据里它是 undefined，而搜索接口回来的
 * SuggestItem 是 null，后台也可能存进一个空串 —— 三种「没有译名」都得落回原名，
 * 所以这里用 || 而不是 ??。
 *
 * ── 繁体那一层（2026-09-07 加）────────────────────────────────
 * 以前 zh-Hant 直接返回 `titleZh`，也就是**简体译名**。于是 `/zh-Hant/platforms/arcade`
 * 上二十来个游戏名全是简体，整页只有界面文案是繁体 —— Search Console 把它判成
 * `/platforms/arcade` 的重复页（「Google 选择的规范网页与用户指定的不同」）。
 *
 * 现在优先取人工校对的繁体标题，再取 `titleI18n['zh-Hant']`（OpenCC 离线转好落库的，
 * 见 server/src/zh-convert.js），没生成过才退回简体译名 —— 回退依然是「能读」而不是空白，
 * 生成过一遍之后繁体页面就真的是繁体了。
 */
export function gameTitle(
  game: {
    title: string
    titleZh?: string | null
    titleI18n?: Record<string, string>
    titleLocalized?: Record<string, string>
  },
  lang: Lang,
): string {
  if (lang === 'zh-Hant') return game.titleLocalized?.[lang] || game.titleI18n?.[lang] || game.titleZh || game.title
  if (lang === 'zh-Hans') return game.titleZh || game.title
  if (lang !== 'en' && game.titleLocalized?.[lang]) return game.titleLocalized[lang]
  return game.title
}

/**
 * 详情页的搜索标题要带平台版本。
 *
 * 同名游戏跨平台非常常见：例如 FC 与街机《双截龙》、NDS 与网页版《植物大战僵尸》。
 * 页面正文和 ROM 明明不同，若 title 只写游戏名，搜索引擎看到的却是一组成对的重复页，
 * 搜索结果里玩家也分不清点进去的是哪个版本。平台缩写放在游戏名后、通用站点模板前，
 * 既让每一版拥有稳定的独立检索词，又不会把冗长的平台全称塞进本来就有限的标题空间。
 */
export function gameSeoTitle(title: string, platform: string, lang: Lang): string {
  const cleanTitle = title.trim()
  const cleanPlatform = platform.trim()
  if (!cleanPlatform) return cleanTitle
  return lang === 'zh-Hans' || lang === 'zh-Hant' || lang === 'ja'
    ? `${cleanTitle}（${cleanPlatform}）`
    : `${cleanTitle} (${cleanPlatform})`
}

/**
 * 按当前语言选可选资料片的名字（开始界面那个开关上的「隐秘行动」）。
 *
 * 只有两档，和 gameTitle 一样不走按需翻译：这是专有名词，机器翻出来的
 * 「Secret Action」只会让玩家找不到自己认识的那个资料片。
 * 两边都空就返回空串，调用方退回各语言自己的「扩展包 / the expansion」。
 */
export function dosExtrasName(
  game: { dosExtrasLabel?: string | null; dosExtrasLabelEn?: string | null },
  lang: Lang,
): string {
  const zh = game.dosExtrasLabel?.trim() ?? ''
  const en = game.dosExtrasLabelEn?.trim() ?? ''
  // 繁体没有单独一份，跟简体走（和 gameTitle 在没有 titleI18n 时的行为一致）
  return lang === 'zh-Hans' || lang === 'zh-Hant' ? zh || en : en || zh
}

/**
 * 按当前语言选游戏简介。
 *
 * 三层回退（每层都是「有就用、没有就走下一层」）：
 *
 *   zh-Hans → description（基准就是中文）
 *   zh-Hant → descriptionLocalized?.['zh-Hant']（人工）→ descriptionI18n?.['zh-Hant']（自动）
 *            → description                    ← 没点过就退回到中文（繁体用户看简体中文）
 *   en      → descriptionEn
 *   es/fr/it/de/ja
 *           → descriptionLocalized?.[lang]（人工）→ descriptionI18n?.[lang]（自动）
 *           → descriptionEn                  ← 没点过翻译就看英文
 *           → description                    ← 没英文就再退到中文（中文用户帮缺英文版的兜底）
 *
 * 人工校对稿高于按需机器翻译；两种译文都独立于基准文案保存，后台编辑基准时只清机器缓存，
 * 人工稿保留以免丢失 SEO 编辑成果。
 * 后台改 description / description_en 时后端会把整张 descriptionI18n 清空，所以「改了基准后旧的点过
 * 的译文」这种漂移根本不会发生。
 */
export function gameDescription(
  game: { description?: string; descriptionEn?: string; descriptionI18n?: Record<string, string>; descriptionLocalized?: Record<string, string> },
  lang: Lang,
): string {
  // 中文界面没有「翻译」按钮（基准就是中文，没什么好翻的），没用过 descriptionI18n
  if (lang === 'zh-Hans') return game.description ?? ''
  // 繁体：点过翻译就是首选；繁体界面也支持「翻译」按钮，所以可能存在 i18n['zh-Hant']
  if (lang === 'zh-Hant') {
    return game.descriptionLocalized?.['zh-Hant'] || game.descriptionI18n?.['zh-Hant'] || game.description || ''
  }
  // 人工校对的 ROM 语言简介优先于机器翻译；缺失时仍按原有缓存 → 英文 → 中文回退。
  return game.descriptionLocalized?.[lang] || game.descriptionI18n?.[lang] || game.descriptionEn || game.description || ''
}

/**
 * 游戏详情页可独立抓取的语言，以及当前 URL 应归到哪一份 canonical。
 *
 * 页面为了让访客至少能读懂，会把缺少的西语/法语等简介退回英文，繁体退回简体。
 * hreflang 还要求页面默认启动对应语言 ROM；有译文但没有该语言 ROM 时，这只是可读的
 * 回退页，不应被搜索引擎当成独立可玩的语言版本。
 */
export function gameSeoLanguagePlan(
  game: {
    description?: string
    descriptionEn?: string
    descriptionI18n?: Record<string, string>
    descriptionLocalized?: Record<string, string>
    rom?: string
    roms?: Partial<Record<string, string>>
    rom_languages?: unknown
    romLanguages?: unknown
  },
  current: Lang,
): { contentLanguages: Lang[]; canonicalLanguage: Lang } {
  const translated = game.descriptionI18n ?? {}
  const curated = game.descriptionLocalized ?? {}
  const contentLanguages = LANGUAGES
    .map(({ code }) => code)
    .filter((code) => {
      if (code === 'zh-Hans') return true
      if (code === 'en') return Boolean(String(translated.en || game.descriptionEn || '').trim())
      return Boolean(String(curated[code] || translated[code] || '').trim())
    })
    // 译文与可启动 ROM 必须同时存在，才声明这是搜索引擎可独立抓取的语言版本。
    .filter((code) => gameHasRomForLanguage(game, code))

  if (contentLanguages.includes(current)) return { contentLanguages, canonicalLanguage: current }
  // 页面正文按繁体 → 简体、其它语言 → 英文 → 简体回退；若回退语言没有对应 ROM，
  // canonical 选剩余真实版本，避免把不可独立启动的语言继续声明为抓取入口。
  const canonicalLanguage = current === 'zh-Hant' && contentLanguages.includes('zh-Hans')
    ? 'zh-Hans'
    : contentLanguages.includes('en')
      ? 'en'
      : contentLanguages.includes('zh-Hans')
        ? 'zh-Hans'
        : contentLanguages[0] ?? current
  return { contentLanguages, canonicalLanguage }
}

/**
 * 这个语种要不要在游戏简介旁显示「翻译」按钮。
 *
 * 规则：
 *   zh-Hans / en —— passthrough，没有「翻译」目标，点了一次也是空操作；
 *   其它 6 种 —— i18n 里已经有了就别再让人点（按钮变成无意义），没有就给按钮
 *
 * 状态用「需要翻译」描述，符合按钮的语义；前端别去反推 disable / hidden。
 */
export function needsTranslation(game: { descriptionI18n?: Record<string, string>; descriptionLocalized?: Record<string, string> }, lang: Lang): boolean {
  if (lang === 'zh-Hans' || lang === 'en') return false
  return !game.descriptionLocalized?.[lang] && !game.descriptionI18n?.[lang]
}

/* ---------------- 文章按需翻译 ---------------- */

/**
 * 文章标题按当前语言选段。
 *
 * ⚠️ **这一层以前不存在**（2026-09-07 加）：`BlogPage` / `PostPage` 直接渲染
 * `post.title`，所以八种语言的博客列表标题一字不差 —— 那是 GSC 把 `/fr/blog`
 * 判成重复页时，页面上占比最大的一块相同文本。
 *
 * 回退链和 postExcerpt 一样只有两层，理由也一样：post 没有英文基准列，
 * `en` 也得靠 titleI18n，没有则看中文原标题。
 */
export function postTitle(
  post: { title?: string; titleI18n?: Record<string, string> },
  lang: Lang,
): string {
  if (lang === 'zh-Hans') return post.title ?? ''
  return post.titleI18n?.[lang] || post.title || ''
}

/**
 * 文章摘要按当前语言选段。
 *
 * 和 game 的不同：post 没有英文基准列（不像 game 有 description_en），所以 en 界面看到的也是
 * 中文原文，需要翻译按钮把中文翻成英文。因此回退链只有两层：
 *   zh-Hans → excerpt（中文基准）
 *   其它语言 → excerptI18n?.[lang] → excerpt（没翻过就看中文原文）
 *
 * 优先级里 i18n 永远最高：玩家点过翻译的版本就是他看过的版本，哪怕后台后来改了也没关系
 * （后台改 excerpt 时后端会把整张 excerptI18n 清空，见 routes/posts.js 的 PUT handler）。
 */
export function postExcerpt(
  post: { excerpt?: string; excerptI18n?: Record<string, string> },
  lang: Lang,
): string {
  if (lang === 'zh-Hans') return post.excerpt ?? ''
  return post.excerptI18n?.[lang] || post.excerpt || ''
}

/**
 * 文章正文（Markdown）按当前语言选段。逻辑和 postExcerpt 完全一致，只是字段换成 content。
 * 详见 postExcerpt 的回退链说明。
 */
export function postContent(
  post: { content?: string; contentI18n?: Record<string, string> },
  lang: Lang,
): string {
  if (lang === 'zh-Hans') return post.content ?? ''
  return post.contentI18n?.[lang] || post.content || ''
}

/**
 * 文章详情页要不要在标题旁显示「翻译」按钮。
 *
 * 规则（和 game 不同，因为 post 没有英文基准列）：
 *   zh-Hans     —— passthrough，原文就是中文，没东西好翻，不显示；
 *   其它 7 种    —— title / excerpt / content 三个字段都翻译过了才隐藏按钮，否则就显示。
 *                 只要有一个字段没翻过（包括「partial 翻译」那种只翻了一部分的情况），
 *                 按钮依然在，玩家再点一次能补上缺的那个字段。
 *
 * 标题是 2026-09-07 加进这个判据的 —— 加之前，标题永远没有译文，而按钮看
 * excerpt/content 已齐就把自己藏了，等于没有任何入口能补上标题。
 */
export function needsPostTranslation(
  post: {
    titleI18n?: Record<string, string>
    excerptI18n?: Record<string, string>
    contentI18n?: Record<string, string>
  },
  lang: Lang,
): boolean {
  if (lang === 'zh-Hans') return false
  return !(post.titleI18n?.[lang] && post.excerptI18n?.[lang] && post.contentI18n?.[lang])
}

/**
 * 文章只有标题、摘要、正文三项都齐，才算一份可独立收录的译文。
 * 只翻了正文却把该语言写进 hreflang，会让搜索摘要仍出现中文标题，搜索引擎也会把它
 * 视为不完整或重复页面。缺译文的页面实际显示中文原文，因此 canonical 回到简体页。
 */
export function postSeoLanguagePlan(
  post: {
    titleI18n?: Record<string, string>
    excerptI18n?: Record<string, string>
    contentI18n?: Record<string, string>
  },
  current: Lang,
): { contentLanguages: Lang[]; canonicalLanguage: Lang } {
  const contentLanguages = LANGUAGES
    .map(({ code }) => code)
    .filter((code) => {
      if (code === 'zh-Hans') return true
      return Boolean(
        String(post.titleI18n?.[code] || '').trim()
        && String(post.excerptI18n?.[code] || '').trim()
        && String(post.contentI18n?.[code] || '').trim(),
      )
    })
  return {
    contentLanguages,
    canonicalLanguage: contentLanguages.includes(current) ? current : 'zh-Hans',
  }
}

/**
 * meta description 用的「收录 A、B、C 等作品」。平台、类型和合集页的模板描述只有名称和数量，
 * Bing 嫌短，而列出头几款游戏名既能补足长度，又让每一页的摘要各不相同、带上玩家真会搜的词。
 * 没有游戏时返回空串，由调用方跳过。
 */
export function includesGamesSentence(t: Translation, titles: readonly string[], limit = 4): string {
  const picked = [...new Set(titles.map((title) => title.trim()).filter(Boolean))].slice(0, limit)
  if (!picked.length) return ''
  // 不引 services/i18n 的 fmt：本文件被很多轻量模块引用，避免带出循环依赖。
  const games = picked.map((title) => t.seo.listItem.replace('{title}', title)).join(t.seo.listSeparator)
  return t.seo.includesGames.replace('{games}', games)
}
