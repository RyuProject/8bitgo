const ROM_LANGUAGES = new Set([
  'zh-Hans', 'zh-Hant', 'en', 'ja', 'ko', 'es', 'fr', 'de', 'it', 'pt-BR',
  'ru', 'ar', 'nl', 'pl', 'sv', 'th', 'tr',
])

/** 新提交的通用 ROM 归入 English，避免数据库和公开游戏资料继续出现 * 槽位。 */
export function canonicalAiImportRomLanguage(value) {
  const raw = String(value ?? '*').trim()
  if (!raw || raw === '*') return 'en'
  let canonical
  try { canonical = Intl.getCanonicalLocales(raw)[0] } catch { return null }
  return canonical && canonical.length <= 10 && ROM_LANGUAGES.has(canonical) ? canonical : null
}

/** 老任务仍可能带 *；发布时映射到 en，并让显式 English ROM 优先。 */
export function aiImportRomSlots(assets) {
  const roms = new Map()
  for (const asset of assets) {
    if (asset.role !== 'rom') continue
    const language = canonicalAiImportRomLanguage(asset.language)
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
