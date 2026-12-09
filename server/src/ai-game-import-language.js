const ROM_LANGUAGES = new Set([
  'zh-Hans', 'zh-Hant', 'en', 'ja', 'ko', 'es', 'fr', 'de', 'it', 'pt-BR',
  'ru', 'ar', 'nl', 'pl', 'sv', 'th', 'tr',
])

function hasRegionNameTag(name, regions) {
  const regionWords = String.raw`\b(?:${regions.join('|')})\b`
  // ROM 文件名常把地区写在括号中；要求命中括号标签，避免误把含地区名的游戏标题当成版本标记。
  return new RegExp(String.raw`[([{][^\])}]*${regionWords}[^\])}]*[)\]}]`, 'i')
    .test(String(name ?? '').normalize('NFKC'))
}

function isJapaneseRomRelease(region, name) {
  return /\b(?:japan|japanese|jpn|jp)\b/i.test(String(region ?? '').normalize('NFKC')) || hasRegionNameTag(name, ['japan', 'japanese', 'jpn', 'jp'])
}

/** 通用 ROM 按可识别的日本发行信息归入 Japanese；其它通用 ROM 默认 English，显式语言码优先。 */
export function canonicalAiImportRomLanguage(value, { region, name } = {}) {
  const raw = String(value ?? '*').trim()
  const unspecified = !raw || raw === '*'
  // 地区只能补全通用槽；不能覆盖明确语言，否则欧版法语 / 德语 ROM 会被吞进 English 槽。
  if (unspecified) return isJapaneseRomRelease(region, name) ? 'ja' : 'en'
  let canonical
  try { canonical = Intl.getCanonicalLocales(raw)[0] } catch { return null }
  return canonical && canonical.length <= 10 && ROM_LANGUAGES.has(canonical) ? canonical : null
}

/** 老任务仍可能带 * 或错标欧版语言；发布时映射到 en，并让显式 English ROM 优先。 */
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
