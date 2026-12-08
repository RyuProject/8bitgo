import type { Game } from '@/types'
import { splitDevelopers } from '@/lib/developers'

export const GAME_METADATA_SCHEMA_ID = '8bitgo.game-metadata.v1'
export const GAME_METADATA_SCHEMA_URL = 'https://8bitgo.com/schemas/game-metadata.v1.schema.json'

export interface MetadataChoice {
  id: string
  name: string
}

export interface MetadataLanguageChoice {
  code: string
  label: string
}

export interface MetadataRequestInput {
  game: Pick<Game, 'slug' | 'title' | 'titleZh' | 'titleLocalized' | 'platform' | 'genres' | 'year' | 'developer' | 'description' | 'descriptionEn' | 'descriptionLocalized' | 'descriptionI18n' | 'roms' | 'rom'>
  tags: string[]
  platformLabel: string
  genres: MetadataChoice[]
  descriptionLanguages: MetadataLanguageChoice[]
  titleLanguages: MetadataLanguageChoice[]
}

export interface GameMetadataPatch {
  title?: string
  titleZh?: string
  titleLocalized?: Record<string, string>
  genres?: string[]
  year?: number
  developers?: string[]
  descriptions?: Record<string, string>
  tags?: string[]
}

export interface MetadataEvidence {
  field: string
  source: string
  url: string
  confidence: 'high' | 'medium'
  note?: string
}

export interface ParsedGameMetadata {
  metadata: GameMetadataPatch
  evidence: MetadataEvidence[]
}

export function createGameMetadataRequestId(): string {
  // 这是一次性回填标识，不承担鉴权；随机后缀用于拒绝粘贴旧任务的结果。
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`
}

function safeRomFileName(value: string): string {
  // 外站 ROM 地址可能带临时签名；只把路径最后一段交给模型，绝不带查询串或主机名。
  let path = value.split(/[?#]/, 1)[0]
  if (/^https?:\/\//i.test(path)) {
    try { path = new URL(path).pathname } catch { return '' }
  }
  const rawName = path.slice(path.lastIndexOf('/') + 1)
  let decoded = rawName
  try { decoded = decodeURIComponent(rawName) } catch { /* 保留原名；下面仍只取末段 */ }
  return decoded.split(/[\\/]/).filter(Boolean).at(-1)?.slice(0, 160) ?? ''
}

/**
 * 把一次 AI 请求固定成版本化合同；ROM 只提供槽位和文件名，绝不把地址或内容交给外部模型。
 */
function buildRequestContext(input: MetadataRequestInput) {
  const game = input.game
  const romFilesByLanguage = new Map<string, { language: string; fileName: string }>()
  for (const [storedLanguage, key] of Object.entries(game.roms ?? {})) {
    if (!key?.trim()) continue
    // 旧游戏可能仍用 * 保存通用 ROM；AI 元数据任务只呈现正式语言槽，并优先保留明确的 English ROM。
    const language = storedLanguage === '*' ? 'en' : storedLanguage
    const fileName = safeRomFileName(key)
    if (!fileName) continue
    if (!romFilesByLanguage.has(language) || storedLanguage === 'en') {
      romFilesByLanguage.set(language, { language, fileName })
    }
  }
  if (game.rom?.trim() && !romFilesByLanguage.has('en')) {
    const fileName = safeRomFileName(game.rom)
    if (fileName) romFilesByLanguage.set('en', { language: 'en', fileName })
  }
  const romFiles = [...romFilesByLanguage.values()]
  const romLanguages = [...new Set(romFiles.map(({ language }) => language))]
  const currentDescriptions: Record<string, string> = {
    'zh-Hans': game.description ?? '',
    ...game.descriptionI18n,
    ...game.descriptionLocalized,
    en: game.descriptionEn ?? '',
  }
  const currentTitles: Record<string, string> = {
    original: game.title ?? '',
    'zh-Hans': game.titleZh ?? '',
    ...game.titleLocalized,
  }
  return {
    $schema: GAME_METADATA_SCHEMA_URL,
    schema: GAME_METADATA_SCHEMA_ID,
    game: {
      slug: game.slug,
      platform: game.platform,
      platformLabel: input.platformLabel,
      romLanguages,
      romFiles,
      current: {
        titles: Object.fromEntries(Object.entries(currentTitles).filter(([, value]) => Boolean(value.trim()))),
        genres: game.genres,
        year: game.year || null,
        developers: splitDevelopers(game.developer),
        descriptions: Object.fromEntries(Object.entries(currentDescriptions).filter(([, value]) => Boolean(value.trim()))),
        tags: input.tags,
      },
    },
    allowed: {
      genres: input.genres,
      descriptionLanguages: input.descriptionLanguages,
      titleLanguages: input.titleLanguages,
    },
  }
}

/** 绑定任务所依据的现有资料；表单或 ROM 改动后，旧 AI 结果必须重新生成。 */
export function gameMetadataContextKey(input: MetadataRequestInput): string {
  // 本地比较完整对象 key，能识别同名文件换了目录或版本；这个快照绝不放进发给 AI 的任务。
  const game = input.game
  const romSources = [
    ...Object.entries(game.roms ?? {}).filter(([, key]) => Boolean(key?.trim())),
    ...(game.rom?.trim() ? [['*', game.rom] as [string, string]] : []),
  ]
  return JSON.stringify({ request: buildRequestContext(input), romSources })
}

export function buildGameMetadataTask(input: MetadataRequestInput, requestId: string): string {
  const request = {
    ...buildRequestContext(input),
    requestId,
    metadata: {
      title: null,
      titleZh: null,
      titleLocalized: {},
      genres: [],
      year: null,
      developers: [],
      descriptions: {},
      tags: [],
    },
    evidence: [],
  }

  return [
    '请为下面这款游戏补全缺失的公开元数据。先依据游戏标题、平台和 ROM 语言识别具体版本，再查找可靠来源。',
    '必须遵守：',
    '1. 只返回一个符合所附 JSON 规格的 JSON 对象，不要 Markdown 代码围栏或额外说明；原样保留 schema、requestId、game.slug 和 game.platform。',
    '2. 只填写有可靠依据且当前缺失或明显错误的字段；已有正确值不要重写。无法确认的字段保持 null、空数组或空对象，不要猜测。来源冲突或只有低置信线索时省略字段，不要输出 low 置信结果。',
    '3. year 是此平台/版本的首次发行年份，不是系列首作、移植版或重制版年份；developer 只列开发者，不把发行商、版权方或平台方误填为开发者。developers 每家公司单独一项；本站当前以逗号分隔多家公司，所以单个公司名不能含逗号，若正式全名有逗号则用可靠来源中的常用简称，否则留空。',
    '4. genres 只能从 allowed.genres 的 id 中选择；descriptionLanguages / titleLanguages 之外的语言代码不得输出。',
    '5. 简介用自己的话写 1–3 句，不复制来源原文；只写已核实的玩法、版本和特性，不推断联机、无线功能或地区差异。若填写 tags，必须输出 3–8 个不重复的短词/短语；无需补全时留空数组。',
    '6. 每个非空输出字段都必须在 evidence 中有对应条目，且 field 使用精确键：title、titleZh、titleLocalized.<语言码>、genres、year、developers、descriptions.<语言码> 或 tags。提供可直接打开的来源 URL、来源名称、high/medium 置信度和简短依据；来源冲突或版本无法匹配时省略该字段及其证据。',
    '7. 描述语言：zh-Hans 对应简体中文、en 对应英文；其它键使用 allowed.descriptionLanguages 中的语言代码。标题的 titleLocalized 仅用于 allowed.titleLanguages 中实际存在的 ROM 语言版本。',
    '',
    '机器规格与当前游戏信息：',
    JSON.stringify(request, null, 2),
  ].join('\n')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readJson(input: string): unknown {
  const trimmed = input.trim()
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i)
  return JSON.parse(fenced?.[1] ?? trimmed)
}

function nonEmptyString(value: unknown, label: string, max: number): string | undefined {
  if (value === null || value === undefined) return undefined
  if (typeof value !== 'string') throw new Error(`${label} 必须是字符串或 null`)
  const result = value.trim()
  if (!result) return undefined
  if (result.length > max) throw new Error(`${label} 不能超过 ${max} 个字符`)
  return result
}

const UNKNOWN_VALUES = new Set(['unknown', 'not known', 'n/a', 'na', 'tba', 'tbd', '暂无', '未知', '不详', '不明', '-', '—', '–'])

function meaningfulString(value: unknown, label: string, max: number): string | undefined {
  const text = nonEmptyString(value, label, max)
  if (text && UNKNOWN_VALUES.has(text.toLocaleLowerCase())) {
    throw new Error(`${label} 不能用“${text}”占位；无法确认时请留空或用 null。`)
  }
  return text
}

function readStringMap(
  value: unknown,
  label: string,
  allowedCodes: Set<string>,
  maxValueLength: number | ((code: string) => number),
): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined
  if (!isRecord(value)) throw new Error(`${label} 必须是以语言代码为键的 JSON 对象`)
  const result: Record<string, string> = {}
  for (const [code, raw] of Object.entries(value)) {
    if (!allowedCodes.has(code)) throw new Error(`${label} 使用了未开放的语言代码“${code}”`)
    const maxLength = typeof maxValueLength === 'number' ? maxValueLength : maxValueLength(code)
    const text = meaningfulString(raw, `${label}.${code}`, maxLength)
    if (text) result[code] = text
  }
  return Object.keys(result).length ? result : undefined
}

/** 校验 AI 返回值；只取允许的元数据字段，拒绝错游戏、越界值和未知类型代码。 */
export function parseGameMetadataResponse(
  input: string,
  options: { slug: string; platform: string; requestId: string; genreIds: string[]; descriptionLanguageCodes: string[]; titleLanguageCodes: string[] },
): ParsedGameMetadata {
  if (input.length > 250_000) throw new Error('AI 返回内容超过 250 KB，请分批处理语言简介和来源。')
  let root: unknown
  try {
    root = readJson(input)
  } catch {
    throw new Error('不是有效 JSON；请粘贴 AI 返回的完整 JSON 对象。')
  }
  if (!isRecord(root)) throw new Error('JSON 顶层必须是对象。')
  const allowedRootFields = new Set(['$schema', 'schema', 'requestId', 'game', 'allowed', 'metadata', 'evidence'])
  const unknownRootFields = Object.keys(root).filter((key) => !allowedRootFields.has(key))
  if (unknownRootFields.length) throw new Error(`JSON 顶层含有不支持的字段：${unknownRootFields.join('、')}`)
  if (root.schema !== GAME_METADATA_SCHEMA_ID) throw new Error(`schema 必须是 “${GAME_METADATA_SCHEMA_ID}”。`)
  if (root.$schema !== undefined && root.$schema !== GAME_METADATA_SCHEMA_URL) throw new Error('JSON Schema 地址与当前规格不匹配。')
  if (root.requestId !== options.requestId) throw new Error('AI 结果来自另一份或已过期的任务。请基于当前表单重新复制任务。')
  if (root.allowed !== undefined) {
    const allowedEchoFields = new Set(['genres', 'descriptionLanguages', 'titleLanguages'])
    if (!isRecord(root.allowed) || Object.keys(root.allowed).some((key) => !allowedEchoFields.has(key))) {
      throw new Error('allowed 含有不符合当前规格的字段。')
    }
  }
  const allowedGameFields = new Set(['slug', 'platform', 'platformLabel', 'romLanguages', 'romFiles', 'current'])
  if (!isRecord(root.game) || Object.keys(root.game).some((key) => !allowedGameFields.has(key)) || root.game.slug !== options.slug || root.game.platform !== options.platform) {
    throw new Error('游戏 slug 或平台与当前弹窗不一致。请复制当前游戏的 AI 任务后再生成结果。')
  }
  if (!isRecord(root.metadata)) throw new Error('缺少 metadata 对象。')

  const raw = root.metadata
  const allowedFields = new Set(['title', 'titleZh', 'titleLocalized', 'genres', 'year', 'developers', 'descriptions', 'tags'])
  const unknownFields = Object.keys(raw).filter((key) => !allowedFields.has(key))
  if (unknownFields.length) throw new Error(`metadata 含有不支持的字段：${unknownFields.join('、')}`)

  const metadata: GameMetadataPatch = {}
  const title = meaningfulString(raw.title, '英文/原始标题', 200)
  const titleZh = meaningfulString(raw.titleZh, '中文译名', 200)
  const titleLocalized = readStringMap(raw.titleLocalized, 'titleLocalized', new Set(options.titleLanguageCodes), 200)
  if (title) metadata.title = title
  if (titleZh) metadata.titleZh = titleZh
  if (titleLocalized) metadata.titleLocalized = titleLocalized

  if (raw.genres !== undefined && raw.genres !== null) {
    if (!Array.isArray(raw.genres) || raw.genres.some((id) => typeof id !== 'string')) throw new Error('genres 必须是类型代码数组。')
    const selected = [...new Set(raw.genres as string[])]
    const invalid = selected.filter((id) => !options.genreIds.includes(id))
    if (invalid.length) throw new Error(`genres 含有未知类型：${invalid.join('、')}`)
    if (selected.length > 5) throw new Error('最多选择 5 个游戏类型。')
    if (selected.length) metadata.genres = selected
  }

  if (raw.year !== undefined && raw.year !== null) {
    if (!Number.isInteger(raw.year) || Number(raw.year) < 1950 || Number(raw.year) > 2100) {
      throw new Error('year 必须是 1950–2100 的整数，未知年份请用 null。')
    }
    metadata.year = Number(raw.year)
  }

  if (raw.developers !== undefined && raw.developers !== null) {
    if (!Array.isArray(raw.developers) || raw.developers.some((name) => typeof name !== 'string')) {
      throw new Error('developers 必须是开发商名称数组。')
    }
    const rawDevelopers = raw.developers as string[]
    if (rawDevelopers.some((name) => /[,，]/.test(name))) {
      throw new Error('单个开发商名称不能包含逗号；本站会用逗号分隔多家公司。请使用不含逗号的常用名，无法安全简化时留空。')
    }
    const developers = splitDevelopers(rawDevelopers.map((name) => name.trim()).filter(Boolean).join(', '))
    if (developers.some((name) => name.length > 200)) throw new Error('单个开发商名称不能超过 200 个字符。')
    if (developers.length > 8) throw new Error('最多填写 8 家开发商。')
    if (developers.join(', ').length > 200) throw new Error('开发商合并后不能超过 200 个字符。')
    if (developers.length) metadata.developers = developers
  }

  const descriptions = readStringMap(
    raw.descriptions,
    'descriptions',
    new Set(options.descriptionLanguageCodes),
    (code) => code === 'zh-Hans' || code === 'en' ? 16_000 : 4_000,
  )
  if (descriptions) metadata.descriptions = descriptions

  if (raw.tags !== undefined && raw.tags !== null) {
    if (!Array.isArray(raw.tags) || raw.tags.some((tag) => typeof tag !== 'string')) throw new Error('tags 必须是字符串数组。')
    const tags = [...new Set((raw.tags as string[]).map((tag) => tag.trim()).filter(Boolean))]
    if (tags.some((tag) => tag.length > 50 || /[,，]/.test(tag))) throw new Error('标签不能超过 50 字，也不能包含逗号。')
    if (tags.length > 8) throw new Error('AI 补全标签最多 8 个。')
    if (tags.length > 0 && tags.length < 3) throw new Error('AI 补全标签需为 3–8 个；不需要补全时请留空数组。')
    if (tags.some((tag) => UNKNOWN_VALUES.has(tag.toLocaleLowerCase()))) throw new Error('tags 不能包含“未知 / Unknown”占位词。')
    if (tags.length) metadata.tags = tags
  }

  if (!Object.keys(metadata).length) throw new Error('没有可应用的非空元数据；请检查 AI 是否把字段留空或只返回了 null。')

  const evidence = readEvidence(root.evidence)
  const requiredEvidenceFields = new Set<string>([
    ...(metadata.title ? ['title'] : []),
    ...(metadata.titleZh ? ['titleZh'] : []),
    ...Object.keys(metadata.titleLocalized ?? {}).map((code) => `titleLocalized.${code}`),
    ...(metadata.genres ? ['genres'] : []),
    ...(metadata.year ? ['year'] : []),
    ...(metadata.developers ? ['developers'] : []),
    ...Object.keys(metadata.descriptions ?? {}).map((code) => `descriptions.${code}`),
    ...(metadata.tags ? ['tags'] : []),
  ])
  const citedFields = new Set(evidence.map(({ field }) => field))
  const unrelatedEvidence = evidence.filter(({ field }) => !requiredEvidenceFields.has(field))
  if (unrelatedEvidence.length) throw new Error(`evidence 引用了未导入的字段：${[...new Set(unrelatedEvidence.map(({ field }) => field))].join('、')}。请让 AI 只保留本次填写字段的来源。`)
  const missingEvidence = [...requiredEvidenceFields].filter((field) => !citedFields.has(field))
  if (missingEvidence.length) throw new Error(`这些字段缺少对应来源证据，未导入：${missingEvidence.join('、')}。请让 AI 按规格补充 evidence。`)
  return { metadata, evidence }
}

function readEvidence(value: unknown): MetadataEvidence[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new Error('evidence 必须是数组。')
  if (value.length > 30) throw new Error('evidence 最多 30 条。')
  const result: MetadataEvidence[] = []
  for (const [index, row] of value.entries()) {
    if (!isRecord(row)) throw new Error(`evidence 第 ${index + 1} 条必须是对象。`)
    const allowedEvidenceFields = new Set(['field', 'source', 'url', 'confidence', 'note'])
    const unknownFields = Object.keys(row).filter((key) => !allowedEvidenceFields.has(key))
    if (unknownFields.length) throw new Error(`evidence 第 ${index + 1} 条含有不支持的字段：${unknownFields.join('、')}`)
    const field = nonEmptyString(row.field, `evidence[${index}].field`, 80)
    const source = nonEmptyString(row.source, `evidence[${index}].source`, 200)
    const url = nonEmptyString(row.url, `evidence[${index}].url`, 2000)
    const confidence = row.confidence
    if (!field || !source || !url || !['high', 'medium'].includes(String(confidence))) {
      throw new Error(`evidence 第 ${index + 1} 条缺少 field、source、有效 URL 或 confidence。`)
    }
    let parsedUrl: URL
    try { parsedUrl = new URL(url) } catch { throw new Error(`evidence 第 ${index + 1} 条 URL 无效。`) }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') throw new Error(`evidence 第 ${index + 1} 条只允许 HTTP(S) 来源。`)
    if (parsedUrl.username || parsedUrl.password) throw new Error(`evidence 第 ${index + 1} 条 URL 不能包含账号或口令。`)
    const note = nonEmptyString(row.note, `evidence[${index}].note`, 500)
    result.push({ field, source, url: parsedUrl.toString(), confidence: confidence as MetadataEvidence['confidence'], ...(note ? { note } : {}) })
  }
  return result
}
