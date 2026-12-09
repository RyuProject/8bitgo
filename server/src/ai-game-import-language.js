const ROM_LANGUAGES = new Set([
  'zh-Hans', 'zh-Hant', 'en', 'ja', 'ko', 'es', 'fr', 'de', 'it', 'pt-BR',
  'ru', 'ar', 'nl', 'pl', 'sv', 'th', 'tr',
])

const FILENAME_LANGUAGE_TAGS = new Map([
  ['en', 'en'], ['eng', 'en'], ['english', 'en'],
  ['ja', 'ja'], ['jpn', 'ja'], ['japanese', 'ja'],
  ['ko', 'ko'], ['kor', 'ko'], ['korean', 'ko'],
  ['es', 'es'], ['spa', 'es'], ['spanish', 'es'],
  ['fr', 'fr'], ['fre', 'fr'], ['fra', 'fr'], ['french', 'fr'],
  ['de', 'de'], ['ger', 'de'], ['deu', 'de'], ['german', 'de'],
  ['it', 'it'], ['ita', 'it'], ['italian', 'it'],
  ['pt-br', 'pt-BR'], ['ptbr', 'pt-BR'],
  ['ru', 'ru'], ['rus', 'ru'], ['russian', 'ru'],
  ['nl', 'nl'], ['dut', 'nl'], ['nld', 'nl'], ['dutch', 'nl'],
  ['pl', 'pl'], ['pol', 'pl'], ['polish', 'pl'],
  ['sv', 'sv'], ['swe', 'sv'], ['swedish', 'sv'],
  ['th', 'th'], ['tha', 'th'], ['thai', 'th'],
  ['tr', 'tr'], ['tur', 'tr'], ['turkish', 'tr'],
  ['zh-hans', 'zh-Hans'], ['zhhans', 'zh-Hans'], ['simplifiedchinese', 'zh-Hans'],
  ['zh-hant', 'zh-Hant'], ['zhhant', 'zh-Hant'], ['traditionalchinese', 'zh-Hant'],
])

function languageTagFromFilename(name) {
  const normalized = String(name ?? '').normalize('NFKC')
  for (const match of normalized.matchAll(/[([{]([^)}\]]+)[)\]}]/g)) {
    for (const token of match[1].split(/[,;|+&\s]+/)) {
      const tag = token.toLowerCase().replace(/[^a-z0-9-]/g, '')
      const language = FILENAME_LANGUAGE_TAGS.get(tag)
      if (language) return language
    }
  }
  return null
}

function hasRegionNameTag(name, regions) {
  const regionWords = String.raw`\b(?:${regions.join('|')})\b`
  // ROM 文件名常把地区写在括号中；要求命中括号标签，避免误把含地区名的游戏标题当成版本标记。
  return new RegExp(String.raw`[([{][^\])}]*${regionWords}[^\])}]*[)\]}]`, 'i')
    .test(String(name ?? '').normalize('NFKC'))
}

function isJapaneseRomRelease(region, name) {
  return /\b(?:japan|japanese|jpn|jp)\b/i.test(String(region ?? '').normalize('NFKC')) || hasRegionNameTag(name, ['japan', 'japanese', 'jpn', 'jp'])
}

/** 通用 ROM 先读取文件名里的语言标签，再看地区；明确语言码永远优先于启发式判断。 */
export function canonicalAiImportRomLanguage(value, { region, name } = {}) {
  const raw = String(value ?? '*').trim()
  const unspecified = !raw || raw === '*'
  // 文件名里的 `(Japan) (En)` 表示英文版日区发行；语言标记要先于国家地区，否则会错标成日文。
  if (unspecified) return languageTagFromFilename(name) || (isJapaneseRomRelease(region, name) ? 'ja' : 'en')
  let canonical
  try { canonical = Intl.getCanonicalLocales(raw)[0] } catch { return null }
  return canonical && canonical.length <= 10 && ROM_LANGUAGES.has(canonical) ? canonical : null
}

/** 老任务仍可能带 *；发布时按原文件名和地区推断通用槽，显式 English ROM 在冲突时优先。 */
export function aiImportRomSlots(assets) {
  const roms = new Map()
  for (const asset of assets) {
    if (asset.role !== 'rom') continue
    const language = canonicalAiImportRomLanguage(asset.language, {
      region: asset.region,
      name: asset.original_name ?? asset.originalName,
    })
    if (!language) throw new Error(`Unsupported ROM language in import job: ${asset.language}`)
    const key = String(asset.final_key ?? asset.finalKey ?? '').trim()
    if (!key) throw new Error(`Missing ROM object key for import language: ${language}`)
    const isExplicitEnglish = asset.language === 'en'
    const previous = roms.get(language)
    if (!previous || isExplicitEnglish || !previous.isExplicitEnglish) {
      roms.set(language, { key, isExplicitEnglish })
    }
  }
  return Object.fromEntries([...roms].map(([language, value]) => [language, value.key]))
}
