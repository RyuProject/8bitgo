/**
 * PSP 固件的系统语言编号（sceUtility.h 的 PSP_SYSTEMPARAM_LANGUAGE_*）。
 *
 * PPSSPP 默认按浏览器语言设系统语言，而很多游戏只带自己发行地区的文字。2027-01-02《DJ Max Hot Tunes》：
 * 中文浏览器开英文 ROM，游戏去找不存在的语言文件并无限重试，跳过片头后一直黑屏。
 */
const PSP_LANGUAGES: Record<string, number> = {
  ja: 0, en: 1, fr: 2, es: 3, de: 4, it: 5, nl: 6, pt: 7, ru: 8, ko: 9, 'zh-Hant': 10, 'zh-Hans': 11,
}

/** 欧版光盘常是英 / 法 / 德 / 西 / 意多语言，归在「英文」ROM 下 */
const EUROPEAN = /^(?:fr|de|es|it)\b/i

/** 这一局该用的系统语言；undefined 表示照旧跟随浏览器。 */
export function pspSystemLanguage(romLang: string | undefined, browserLanguage: string): number | undefined {
  if (!romLang) return undefined
  if (romLang === 'en' && EUROPEAN.test(browserLanguage)) return undefined
  return Object.hasOwn(PSP_LANGUAGES, romLang) ? PSP_LANGUAGES[romLang] : undefined
}
