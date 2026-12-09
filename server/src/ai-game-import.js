/** AI ROM 入库队列：源站流式核验；Worker 只负责私有对象读写和字节复制。 */
import { createHash, randomUUID } from 'node:crypto'
import { query, queryOne, withTransaction } from './db.js'
import { createGameInTransaction } from './games-repo.js'
import { invalidateContent } from './content.js'
import { issueAiGameImportPartCredential } from './ai-game-import-upload.js'
import { gameSubmissionWorkerConfig as workerConfig } from './game-submission-cleanup.js'
import { romUploadSigningSecret } from './rom-upload-credential.js'
import {
  importRetryDelayMinutes, isRetryableImportError, isTransientStorageStatus, retryImportOperation,
  isTransientValidationReport, retryableImportError,
} from './ai-game-import-retry.js'
import { ENABLED_PLATFORM_IDS } from '../../shared/site-taxonomy.js'
import { aiImportRomSlots, canonicalAiImportRomLanguage } from './ai-game-import-language.js'

export const AI_IMPORT_MAX_ASSET_BYTES = 5 * 1024 * 1024 * 1024
const AI_IMPORT_MAX_COVER_BYTES = 10 * 1024 * 1024
const AI_IMPORT_MAX_JOB_BYTES = 20 * 1024 * 1024 * 1024
export const AI_IMPORT_PART_BYTES = 8 * 1024 * 1024
export const AI_IMPORT_BLOCK_BYTES = 2 * 1024 * 1024
const MAX_BLOCKS = 2560
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SLUG = /^[a-z0-9][a-z0-9-]{0,119}$/
const ROM_FORMATS = {
  // 一个语言槽只绑定一个对象 key；需要 CUE/BIN、CCD/IMG 等伴随文件的盘片必须先制成 CHD 等单文件格式。
  psx: ['bin', 'iso', 'img', 'pbp', 'chd', 'zip'], psp: ['iso', 'cso', 'chd', 'pbp'],
  ps2: ['iso', 'chd', 'cso', 'zso', 'isz', 'bin'], gamecube: ['iso', 'gcm', 'rvz', 'ciso', 'gcz', 'dol', 'elf'],
  wii: ['iso', 'rvz', 'ciso', 'gcz', 'wbfs', 'wad', 'dol', 'elf'], flash: ['swf'], arcade: ['zip'],
  n64: ['z64', 'n64', 'v64', 'zip'], nes: ['nes', 'unf', 'fds', 'zip'], snes: ['sfc', 'smc', 'fig', 'zip'],
  nds: ['nds', 'srl', 'zip'], gba: ['gba', 'zip'], gb: ['gb', 'zip'], gbc: ['gbc', 'zip'],
  segaMD: ['md', 'gen', 'bin', 'smd', 'zip'], segaMS: ['sms', 'sg', 'zip'], segaGG: ['gg', 'zip'],
  segaCD: ['chd', 'iso', 'bin', 'zip'], pce: ['pce', 'sgx', 'chd', 'iso', 'zip'],
  ngp: ['ngp', 'ngc', 'zip'], atari2600: ['a26', 'bin', 'zip'], atari5200: ['a52', 'bin', 'zip'],
  atari7800: ['a78', 'bin', 'zip'], lynx: ['lnx', 'zip'], sega32x: ['32x', 'bin', 'zip'],
  c64: ['d64', 'd71', 'd81', 't64', 'tap', 'crt', 'prg', 'p00', 'zip'],
  amiga: ['adf', 'adz', 'dms', 'ipf', 'hdf', 'lha', 'uae', 'zip'], ws: ['ws', 'wsc', 'zip'],
  symbian: ['sis', 'zip', 'sisx'],
}
const GENRES = new Set(['action', 'adventure', 'beat-em-up', 'board', 'card', 'casino', 'casual', 'fighting', 'kids', 'music', 'platformer', 'puzzle', 'racing', 'rpg', 'shooter', 'simulation', 'sports', 'strategy', 'trivia', 'word'])
const EVIDENCE_FIELDS = new Set(['title', 'titleZh', 'titleLocalized', 'genres', 'year', 'developers', 'descriptions', 'tags'])
const RIGHTS_KINDS = new Set(['owned', 'licensed', 'public-domain', 'generated', 'unknown'])
const LANGUAGES = new Set(['*', 'zh-Hans', 'zh-Hant', 'en', 'ja', 'ko', 'es', 'fr', 'de', 'it', 'pt-BR', 'ru', 'ar', 'nl', 'pl', 'sv', 'th', 'tr'])
const UNKNOWN_TEXT = new Set(['unknown', 'n/a', 'na', 'tba', 'tbd', '未知', '不详', '不明', '-', '—'])
// 空队列低频探测；队列有积压时，每项完成后立即接下一项，避免每单再空等 5 秒。
const TIMER_MS = 5000
// ROM 校验与 R2 提升都是流式/服务端复制；两路足以利用余量，同时限制存储与内存压力。
const QUEUE_CONCURRENCY = 2
const ASSET_TRANSFER_TIMEOUT_MS = 2 * 60 * 60 * 1000
let timer
let cleanupTimer
let capabilityRetryTimer
let queueActive = 0
let workerCapabilitiesAt = 0
let workerCapabilitiesPromise

export class AiImportError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code }
}

function fail(status, code, message) { throw new AiImportError(status, code, message) }
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`
  return JSON.stringify(value)
}
function sha256(value) { return createHash('sha256').update(value).digest('hex') }
function safeText(value, label, max, { optional = false } = {}) {
  if (value == null && optional) return ''
  if (typeof value !== 'string') fail(400, 'invalid_request', `${label} 必须是文本`)
  const text = value.trim().replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
  if (!text && optional) return ''
  if (!text || [...text].length > max) fail(400, 'invalid_request', `${label} 不能为空或超过 ${max} 个字符`)
  return text
}
function isPlainObject(value) { return Boolean(value) && typeof value === 'object' && !Array.isArray(value) }
function meaningfulText(value, label, max) {
  const text = safeText(value, label, max)
  if (UNKNOWN_TEXT.has(text.toLocaleLowerCase())) fail(400, 'metadata_incomplete', `${label} 不能用未知值占位`)
  return text
}
function cleanFileName(value) {
  const name = safeText(value, '文件名', 180)
  if (name === '.' || name === '..' || name.includes('..') || /[\\/\x00-\x1f\x7f]/.test(name) || !/^[\p{L}\p{N}][\p{L}\p{N}._() -]*$/u.test(name)) {
    fail(400, 'invalid_asset_name', '文件名只可包含字母、数字、空格、点、括号、下划线和连字符，且不能含路径')
  }
  return name
}
function cleanAssetSource(raw) {
  if (!isPlainObject(raw) || !RIGHTS_KINDS.has(raw.kind)) fail(400, 'invalid_source', '每个文件都必须提供 source.kind')
  const source = {
    kind: raw.kind,
    url: raw.url ? safeText(raw.url, '文件来源链接', 1000) : '',
    license: safeText(raw.license, '授权/许可说明', 300),
    ...(raw.note ? { note: safeText(raw.note, '来源备注', 500) } : {}),
  }
  if (source.url) {
    try {
      const parsed = new URL(source.url)
      if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error()
      source.url = parsed.toString()
    } catch { fail(400, 'invalid_source', '文件来源链接必须是无账号信息的 HTTP 或 HTTPS 链接') }
  }
  if (['licensed', 'public-domain'].includes(source.kind) && !source.url) fail(400, 'invalid_source', '许可或公有领域文件必须提供可核对的来源链接')
  return source
}
function canonicalLanguage(value) {
  const raw = String(value || '*').trim()
  if (raw === '*') return '*'
  let canonical
  try { canonical = Intl.getCanonicalLocales(raw)[0] } catch { /* 下方统一报可读输入错误 */ }
  if (!canonical || canonical.length > 10 || !LANGUAGES.has(canonical)) fail(400, 'invalid_language', `不支持 ROM 语言槽：${raw}`)
  return canonical
}
function cleanMetadata(input, evidence) {
  if (!isPlainObject(input)) fail(400, 'invalid_metadata', 'metadata 必须是对象')
  const metadata = {
    title: meaningfulText(input.title, '英文标题', 200),
    titleZh: meaningfulText(input.titleZh, '简体中文标题', 200),
    titleLocalized: {},
    genres: [], year: Number(input.year), developers: [], descriptions: {}, tags: [],
  }
  if (isPlainObject(input.titleLocalized)) {
    for (const [language, value] of Object.entries(input.titleLocalized)) {
      const canonical = canonicalLanguage(language)
      if (canonical === '*' || canonical === 'zh-Hans' || canonical === 'en') fail(400, 'invalid_metadata', 'titleLocalized 只接受额外语言码')
      if (Object.hasOwn(metadata.titleLocalized, canonical)) fail(400, 'invalid_metadata', `titleLocalized 存在重复语言码：${canonical}`)
      metadata.titleLocalized[canonical] = meaningfulText(value, `标题 ${canonical}`, 200)
    }
  } else if (input.titleLocalized != null) fail(400, 'invalid_metadata', 'titleLocalized 必须是对象')
  if (!Number.isInteger(metadata.year) || metadata.year < 1970 || metadata.year > 2035) fail(400, 'invalid_metadata', '发行年份须为 1970 至 2035 的整数')
  if (!Array.isArray(input.genres) || input.genres.length < 1 || input.genres.length > 5 || input.genres.some((id) => typeof id !== 'string' || !GENRES.has(id)) || new Set(input.genres).size !== input.genres.length) {
    fail(400, 'invalid_metadata', 'genres 须包含 1 至 5 个有效且不重复的类型 id')
  }
  metadata.genres = input.genres
  if (!Array.isArray(input.developers) || input.developers.length < 1 || input.developers.length > 8) fail(400, 'invalid_metadata', 'developers 须包含 1 至 8 家开发商')
  metadata.developers = [...new Map(input.developers.map((name) => {
    const text = meaningfulText(name, '开发商', 120)
    return [text.toLocaleLowerCase(), text]
  })).values()]
  if (!metadata.developers.length || [...metadata.developers.join(', ')].length > 200) fail(400, 'invalid_metadata', '开发商合并后不能超过 200 个字符')
  if (metadata.developers.some((name) => /[,，]/.test(name))) fail(400, 'invalid_metadata', '开发商名称不能含逗号，请拆成多项')
  if (!isPlainObject(input.descriptions)) fail(400, 'invalid_metadata', 'descriptions 必须是语言码到简介的对象')
  for (const [language, value] of Object.entries(input.descriptions)) {
    const canonical = canonicalLanguage(language)
    if (canonical === '*') fail(400, 'invalid_metadata', '简介语言码无效')
    if (Object.hasOwn(metadata.descriptions, canonical)) fail(400, 'invalid_metadata', `descriptions 存在重复语言码：${canonical}`)
    metadata.descriptions[canonical] = meaningfulText(value, `${canonical} 简介`, 4000)
  }
  for (const language of ['zh-Hans', 'en']) {
    if ([...(metadata.descriptions[language] || '')].length < 20) fail(400, 'metadata_incomplete', `${language} 简介至少需要 20 个字符`)
  }
  if (!Array.isArray(input.tags) || input.tags.length < 3 || input.tags.length > 8) fail(400, 'metadata_incomplete', 'tags 须包含 3 至 8 个标签')
  metadata.tags = [...new Map(input.tags.map((tag) => {
    const text = meaningfulText(tag, '标签', 60)
    return [text.toLocaleLowerCase(), text]
  })).values()]
  if (metadata.tags.length !== input.tags.length) fail(400, 'invalid_metadata', 'tags 不能重复')
  if (!Array.isArray(evidence) || evidence.length < 1 || evidence.length > 80) fail(400, 'invalid_evidence', 'evidence 须包含来源记录')
  const validEvidence = evidence.map((item) => {
    if (!isPlainObject(item)) fail(400, 'invalid_evidence', '每条 evidence 必须是对象')
    const field = safeText(item.field, 'evidence.field', 120)
    const exactField = EVIDENCE_FIELDS.has(field) || /^(?:titleLocalized|descriptions)\.[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(field)
    if (!exactField) fail(400, 'invalid_evidence', `未知资料证据字段：${field}`)
    const source = safeText(item.source, '证据来源名称', 200)
    let url = ''
    if (item.url != null && item.url !== '') {
      try {
        const parsed = new URL(safeText(item.url, '证据链接', 1000))
        if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error()
        url = parsed.toString()
        if (url.length > 1000) throw new Error()
      }
      catch { fail(400, 'invalid_evidence', `证据链接无效：${field}`) }
    }
    if (!url) fail(400, 'invalid_evidence', `资料证据必须提供可打开的来源链接：${field}`)
    if (!['high', 'medium'].includes(item.confidence)) fail(400, 'invalid_evidence', `证据置信度无效：${field}`)
    return { field, source, url, confidence: item.confidence, ...(item.note ? { note: safeText(item.note, '证据说明', 500) } : {}) }
  })
  const evidenceFields = new Set(validEvidence.map((item) => item.field))
  const required = ['title', 'titleZh', 'genres', 'year', 'developers', 'descriptions.zh-Hans', 'descriptions.en', 'tags']
  for (const language of Object.keys(metadata.titleLocalized)) required.push(`titleLocalized.${language}`)
  for (const language of Object.keys(metadata.descriptions).filter((key) => !['zh-Hans', 'en'].includes(key))) required.push(`descriptions.${language}`)
  const missing = required.filter((field) => !evidenceFields.has(field))
  if (missing.length) fail(400, 'evidence_incomplete', `以下资料缺少来源证据：${missing.join(', ')}`)
  return { metadata, evidence: validEvidence }
}
function cleanAsset(raw, jobId, seen, platform) {
  if (!isPlainObject(raw) || !['rom', 'cover'].includes(raw.role)) fail(400, 'invalid_asset', 'asset role 必须是 rom 或 cover')
  const id = randomUUID()
  const role = raw.role
  const originalName = cleanFileName(raw.name)
  const extension = originalName.includes('.') ? originalName.split('.').at(-1).toLowerCase() : ''
  if (role === 'cover' ? !['webp', 'jpg'].includes(extension) : !ROM_FORMATS[platform]?.includes(extension)) fail(400, 'invalid_asset_extension', `.${extension || '无扩展名'} 不是 ${platform} 平台支持的文件类型`)
  const region = role === 'rom' && raw.region ? safeText(raw.region, '发行地区', 32) : null
  const language = role === 'rom' ? canonicalAiImportRomLanguage(raw.language, { region, name: originalName }) : null
  if (role === 'rom' && !language) {
    const rawLanguage = String(raw.language ?? '').trim()
    fail(400, 'invalid_language', `不支持 ROM 语言槽：${rawLanguage || '(empty)'}`)
  }
  const slot = `${role}:${language || ''}`
  if (seen.has(slot)) fail(400, 'duplicate_asset_slot', `重复的文件槽位：${slot}`)
  seen.add(slot)
  const size = Number(raw.size)
  if (!Number.isSafeInteger(size) || size < 1 || size > AI_IMPORT_MAX_ASSET_BYTES) fail(413, 'asset_size_invalid', '文件须大于 0 且不超过 5 GiB')
  if (role === 'cover' && size > AI_IMPORT_MAX_COVER_BYTES) fail(413, 'cover_size_limit', '封面文件不能超过 10 MiB')
  if (!/^[a-f0-9]{64}$/i.test(String(raw.sha256 || ''))) fail(400, 'invalid_sha256', '每个文件都必须提供 64 位 SHA-256')
  const source = cleanAssetSource(raw.source)
  if (role === 'cover' && !['webp', 'jpg'].includes(extension)) fail(400, 'invalid_cover', '封面必须使用 WebP 或 JPG')
  const finalKey = role === 'cover'
    ? `covers/${id}.${extension}`
    : `roms/${platform}/${language}/${id}/${originalName}`
  return {
    id, role, language, region, originalName, extension,
    contentType: extension === 'webp' ? 'image/webp' : extension === 'jpg' ? 'image/jpeg' : 'application/octet-stream',
    size, expectedSha256: String(raw.sha256).toLowerCase(), source,
    stagingKey: `user-submissions/${jobId}/${id}.${extension}`, finalKey,
  }
}
function platformValid(platform) { return typeof platform === 'string' && platform.length <= 20 && ENABLED_PLATFORM_IDS.includes(platform) }
function validateTitleLanguages(metadata, assets) {
  const romLanguages = new Set(assets.filter((asset) => asset.role === 'rom').map((asset) => asset.language))
  const missing = Object.keys(metadata.titleLocalized || {}).filter((language) => !romLanguages.has(language))
  if (missing.length) fail(400, 'invalid_title_language', `逐语言标题只能对应任务里实际存在的 ROM 槽位：${missing.join(', ')}`)
}

export async function createImportJob({ tokenId, body, idempotencyKey }) {
  if (!/^[a-z0-9_-]{16,128}$/i.test(String(idempotencyKey || ''))) fail(400, 'idempotency_key_required', 'Idempotency-Key 须为 16 至 128 个字母、数字、下划线或连字符')
  if (!isPlainObject(body) || body.schema !== '8bitgo.game-metadata.v1' || !isPlainObject(body.game)) fail(400, 'invalid_request', '请求必须使用 8bitgo.game-metadata.v1，并提供 game 对象')
  const slug = String(body.game.slug || '').trim().toLowerCase()
  const platform = String(body.game.platform || '')
  if (!SLUG.test(slug)) fail(400, 'invalid_slug', 'slug 须为小写字母、数字和连字符，且以字母或数字开头')
  if (!platformValid(platform)) fail(400, 'invalid_platform', 'platform 不在当前已开放平台列表中')
  if (['dos', 'html5', 'java'].includes(platform)) fail(400, 'specialized_platform', 'DOS、HTML5 和 Java 游戏需要额外启动文件或专用 JAR 配置，请使用后台手动录入流程')
  if (!Object.hasOwn(ROM_FORMATS, platform)) fail(400, 'platform_import_unsupported', '该平台尚无通用 ROM 入库规则，请使用后台手动录入流程')
  if (platform === 'symbian' && !await queryOne("SELECT platform FROM platform_bios WHERE platform = 'symbian' LIMIT 1")) {
    fail(409, 'platform_firmware_missing', '塞班游戏入库前须先在后台配置 EKA2L1 固件')
  }
  const clean = cleanMetadata(body.metadata, body.evidence)
  if (!Array.isArray(body.assets) || body.assets.length < 2 || body.assets.length > 13) fail(400, 'invalid_assets', '至少需要 1 个 ROM 和 1 个封面，最多 13 个文件')
  const id = randomUUID()
  const seen = new Set()
  const assets = body.assets.map((asset) => cleanAsset(asset, id, seen, platform))
  validateTitleLanguages(clean.metadata, assets)
  if (assets.reduce((sum, asset) => sum + asset.size, 0) > AI_IMPORT_MAX_JOB_BYTES) fail(413, 'job_size_limit', '单个任务的所有文件合计不能超过 20 GiB')
  if (assets.filter((asset) => asset.role === 'rom').length < 1 || assets.filter((asset) => asset.role === 'cover').length !== 1) fail(400, 'invalid_assets', '任务须包含至少一个 ROM 和且仅一个封面')
  const arcade = platform === 'arcade'
  if (arcade && assets.filter((asset) => asset.role === 'rom').length !== 1) {
    fail(400, 'arcade_rom_identity', '街机任务必须只有一个 ROM；上传文件名会作为街机驱动识别名保留')
  }
  for (const asset of assets) {
    if (asset.role === 'rom') asset.finalKey = `roms/${slug}/${asset.language}/${asset.id}/${asset.originalName}`
    else asset.finalKey = `covers/${slug}-${asset.id}.${asset.extension}`
  }
  const requestHashForLanguages = (languageOf) => sha256(stable({ schema: body.schema, game: { slug, platform }, metadata: clean.metadata, evidence: clean.evidence,
    assets: assets.map((asset, index) => ({ role: asset.role, language: asset.role === 'rom' ? languageOf(asset, body.assets[index]) : null,
      region: asset.region, originalName: asset.originalName, size: asset.size, expectedSha256: asset.expectedSha256, source: asset.source })) }))
  const requestHash = requestHashForLanguages((asset) => asset.language)
  // 旧客户端用 * / 空值表示通用 ROM；兼容它们对未完成任务使用原 Idempotency-Key 重试。
  const legacyGenericRequestHash = requestHashForLanguages((asset, raw) => {
    const rawLanguage = String(raw.language ?? '').trim()
    return asset.language === 'en' && (!rawLanguage || rawLanguage === '*') ? '*' : asset.language
  })
  const actorKey = `token:${tokenId}`
  const prior = await queryOne('SELECT id, request_hash FROM ai_game_import_jobs WHERE actor_key = ? AND idempotency_key = ?', [actorKey, idempotencyKey])
  if (prior) {
    if (prior.request_hash !== requestHash && prior.request_hash !== legacyGenericRequestHash) fail(409, 'idempotency_conflict', '相同 Idempotency-Key 已用于不同内容')
    return getImportJob(prior.id, { actorKey })
  }
  if (await queryOne('SELECT slug FROM games WHERE slug = ? LIMIT 1', [slug])) fail(409, 'slug_exists', '正式游戏库里已存在这个 slug')
  if (await queryOne("SELECT id FROM ai_game_import_jobs WHERE slug = ? AND status NOT IN ('rejected','failed','expired') LIMIT 1", [slug])) {
    fail(409, 'slug_pending', '已有任务正在处理这个 slug；先完成、拒绝或撤回原任务')
  }
  try {
    await withTransaction(async (run) => {
      await run(`INSERT INTO ai_game_import_jobs
        (id, actor_key, idempotency_key, request_hash, slug, platform, status, metadata, evidence, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?, DATE_ADD(NOW(), INTERVAL 14 DAY))`,
      [id, actorKey, idempotencyKey, requestHash, slug, platform, JSON.stringify(clean.metadata), JSON.stringify(clean.evidence)])
      for (const asset of assets) {
        await run(`INSERT INTO ai_game_import_assets
          (id, job_id, role, language, region, original_name, extension, content_type, size_bytes, expected_sha256,
           source, staging_key, final_key, status)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'planned')`,
        [asset.id, id, asset.role, asset.language, asset.region, asset.originalName, asset.extension, asset.contentType,
          asset.size, asset.expectedSha256, JSON.stringify(asset.source), asset.stagingKey, asset.finalKey])
      }
    })
  } catch (error) {
    if (error?.code === 'ER_DUP_ENTRY') {
      const raced = await queryOne('SELECT id, request_hash FROM ai_game_import_jobs WHERE actor_key = ? AND idempotency_key = ?', [actorKey, idempotencyKey])
      if (raced?.request_hash === requestHash) return getImportJob(raced.id, { actorKey })
      if (raced) fail(409, 'idempotency_conflict', '相同 Idempotency-Key 已用于不同内容')
    }
    throw error
  }
  return getImportJob(id, { actorKey })
}

export async function getImportJob(id, { actorKey = null, review = false } = {}) {
  if (!UUID.test(String(id || ''))) fail(404, 'job_not_found', '入库任务不存在')
  const job = await queryOne(`SELECT id, actor_key, slug, platform, status, metadata, evidence, validation_report,
    revision, review_note, reviewer_id, reviewer_label, published_at, created_at, updated_at, expires_at
    FROM ai_game_import_jobs WHERE id = ?${actorKey ? ' AND actor_key = ?' : ''} LIMIT 1`, actorKey ? [id, actorKey] : [id])
  if (!job || (actorKey && job.actor_key !== actorKey)) fail(404, 'job_not_found', '入库任务不存在')
  const assets = await query(`SELECT id, role, language, region, original_name AS name, extension, content_type AS contentType,
      size_bytes AS size, status, expected_sha256 AS sha256, etag, final_key AS finalKey, source, image_width AS width, image_height AS height, error_code AS errorCode
    FROM ai_game_import_assets WHERE job_id = ? ORDER BY role, language`, [id])
  const reviews = review ? await query(`SELECT id, reviewer_id AS reviewerId, reviewer_label AS reviewerLabel, action, note, created_at AS createdAt
    FROM ai_game_import_reviews WHERE job_id = ? ORDER BY created_at ASC, id ASC`, [id]) : undefined
  return {
    id: job.id, slug: job.slug, platform: job.platform, status: job.status, metadata: job.metadata, evidence: job.evidence,
    validationReport: job.validation_report, revision: Number(job.revision), reviewNote: job.review_note || '',
    ...(review ? { reviewerId: job.reviewer_id || null, reviewerLabel: job.reviewer_label || '', reviews } : {}), publishedAt: job.published_at,
    createdAt: job.created_at, updatedAt: job.updated_at, expiresAt: job.expires_at,
    assets: assets.map((asset) => ({ ...asset, size: Number(asset.size) })),
  }
}

export async function listImportJobs({ actorKey = null, status = '', cursor = '', limit = 50 } = {}) {
  const allowed = new Set(['draft', 'uploading', 'validating', 'needs_review', 'ready', 'publishing', 'imported', 'published', 'rejected', 'failed', 'expired'])
  if (status && !allowed.has(status)) fail(400, 'invalid_status', '任务状态筛选无效')
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 50))
  const conditions = []; const params = []
  if (actorKey) { conditions.push('actor_key = ?'); params.push(actorKey) }
  if (status) { conditions.push('status = ?'); params.push(status) }
  if (cursor) {
    let point
    try { point = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) } catch { /* 下方统一返回游标错误 */ }
    if (!point || typeof point.at !== 'string' || !UUID.test(String(point.id || '')) || Number.isNaN(Date.parse(point.at))) fail(400, 'invalid_cursor', '分页游标无效')
    const at = new Date(point.at)
    conditions.push('(created_at < ? OR (created_at = ? AND id < ?))'); params.push(at, at, point.id)
  }
  params.push(safeLimit + 1)
  const rows = await query(`SELECT id, slug, platform, status, validation_report, created_at, updated_at, expires_at
    FROM ai_game_import_jobs ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
    ORDER BY created_at DESC, id DESC LIMIT ?`, params)
  const page = rows.slice(0, safeLimit)
  const last = page.at(-1)
  const nextCursor = rows.length > safeLimit && last
    ? Buffer.from(JSON.stringify({ at: new Date(last.created_at).toISOString(), id: last.id })).toString('base64url') : ''
  return { items: page.map((row) => ({ ...row, validationReport: row.validation_report })), nextCursor }
}

export async function updateImportMetadata(id, actorKey, metadata, evidence, expectedRevision) {
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) fail(400, 'revision_required', '资料修订必须携带读取任务时得到的 revision')
  const clean = cleanMetadata(metadata, evidence)
  const outcome = await withTransaction(async (run) => {
    const rows = await run('SELECT status, revision FROM ai_game_import_jobs WHERE id = ? AND actor_key = ? FOR UPDATE', [id, actorKey])
    if (!rows.length) return 'missing'
    if (Number(rows[0].revision) !== expectedRevision) return 'stale'
    if (!['draft', 'uploading', 'needs_review'].includes(rows[0].status)) return 'state'
    // 先锁定并确认归属，再读任务文件槽位；否则调用方可用错误差异探测其他任务的 ROM 语言。
    const assets = await run('SELECT role, language FROM ai_game_import_assets WHERE job_id = ?', [id])
    validateTitleLanguages(clean.metadata, assets)
    await run(`UPDATE ai_game_import_jobs SET metadata = ?, evidence = ?, validation_report = NULL,
      expires_at = DATE_ADD(NOW(), INTERVAL 14 DAY),
      revision = revision + 1, status = CASE WHEN status = 'needs_review' THEN 'uploading' ELSE status END WHERE id = ?`,
    [JSON.stringify(clean.metadata), JSON.stringify(clean.evidence), id])
    return 'ok'
  })
  if (outcome === 'missing') fail(404, 'job_not_found', '入库任务不存在')
  if (outcome === 'stale') fail(409, 'revision_conflict', '任务资料已被其他请求修改；请重新读取任务后再提交')
  if (outcome === 'state') fail(409, 'job_state_conflict', '任务已进入审核或发布阶段，不能修改资料')
  return getImportJob(id, { actorKey })
}

export async function updateImportAssetFacts(id, assetId, actorKey, body) {
  if (!isPlainObject(body)) fail(400, 'invalid_asset_update', '请求必须是对象')
  const expectedRevision = body.revision
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) fail(400, 'revision_required', '文件资料修订必须携带读取任务时得到的 revision')
  const hasHash = Object.hasOwn(body, 'sha256')
  const hasSource = Object.hasOwn(body, 'source')
  if (!hasHash && !hasSource) fail(400, 'invalid_asset_update', '至少更新 sha256 或 source')
  const hash = hasHash ? String(body.sha256 || '').toLowerCase() : null
  if (hasHash && !/^[a-f0-9]{64}$/.test(hash)) fail(400, 'invalid_sha256', 'sha256 必须是 64 位十六进制摘要')
  const source = hasSource ? cleanAssetSource(body.source) : null
  const outcome = await withTransaction(async (run) => {
    const rows = await run(`SELECT j.status AS job_status, j.revision, a.status AS asset_status FROM ai_game_import_jobs j
      JOIN ai_game_import_assets a ON a.job_id = j.id WHERE j.id = ? AND j.actor_key = ? AND a.id = ? FOR UPDATE`, [id, actorKey, assetId])
    if (!rows.length) return 'missing'
    if (Number(rows[0].revision) !== expectedRevision) return 'stale'
    if (!['draft', 'uploading', 'needs_review'].includes(rows[0].job_status) || !['planned', 'uploading', 'uploaded', 'verified'].includes(rows[0].asset_status)) return 'state'
    await run(`UPDATE ai_game_import_assets SET expected_sha256 = COALESCE(?, expected_sha256),
      source = COALESCE(?, source), status = CASE WHEN ? IS NOT NULL AND status = 'verified' THEN 'uploaded' ELSE status END,
      integrity_manifest = CASE WHEN ? IS NOT NULL THEN NULL ELSE integrity_manifest END,
      error_code = CASE WHEN ? IS NOT NULL THEN NULL ELSE error_code END WHERE id = ? AND job_id = ?`,
    [hash, source ? JSON.stringify(source) : null, hash, hash, hash, assetId, id])
    await run(`UPDATE ai_game_import_jobs SET status = CASE WHEN status = 'needs_review' THEN 'uploading' ELSE status END,
      validation_report = NULL, expires_at = DATE_ADD(NOW(), INTERVAL 14 DAY), revision = revision + 1
      WHERE id = ? AND status IN ('draft','uploading','needs_review')`, [id])
    return 'ok'
  })
  if (outcome === 'missing') fail(404, 'asset_not_found', '任务文件不存在')
  if (outcome === 'stale') fail(409, 'revision_conflict', '任务资料已被其他请求修改；请重新读取任务后再提交')
  if (outcome === 'state') fail(409, 'asset_state_conflict', '当前任务阶段不能修改文件资料')
  return getImportJob(id, { actorKey })
}

export async function createUploadSession(id, assetId, actorKey) {
  const rows = await query(`SELECT j.status AS job_status, a.* FROM ai_game_import_jobs j
    JOIN ai_game_import_assets a ON a.job_id = j.id WHERE j.id = ? AND j.actor_key = ? AND a.id = ? LIMIT 1`, [id, actorKey, assetId])
  const asset = rows[0]
  if (!asset) fail(404, 'asset_not_found', '任务文件不存在')
  if (!['draft', 'uploading', 'needs_review'].includes(asset.job_status) || !['planned', 'uploading', 'uploaded', 'verified'].includes(asset.status)) fail(409, 'asset_state_conflict', '当前文件不能开始上传')
  const config = workerConfig()
  const signingSecret = romUploadSigningSecret()
  if (!config.url || !config.token || !signingSecret) fail(503, 'upload_unavailable', 'ROM 上传服务尚未完成配置')
  await ensureAiImportWorkerCapabilities()
  const requestId = asset.id
  const response = await workerRequest(config, `/${encodeKey(asset.staging_key)}?uploads`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ contentType: asset.content_type, size: Number(asset.size_bytes), partSize: AI_IMPORT_PART_BYTES,
      name: asset.original_name, requestId, integrityRequired: false }),
  })
  if (!response.uploadId || !response.marker || !response.requestSignature) fail(502, 'upload_session_invalid', '存储服务没有返回可恢复的上传会话')
  const saved = await withTransaction(async (run) => {
    const current = await run(`SELECT j.status AS job_status, a.status AS asset_status FROM ai_game_import_jobs j
      JOIN ai_game_import_assets a ON a.job_id = j.id WHERE j.id = ? AND j.actor_key = ? AND a.id = ? FOR UPDATE`, [id, actorKey, assetId])
    if (!current.length) return 'missing'
    if (!['draft', 'uploading', 'needs_review'].includes(current[0].job_status) ||
        !['planned', 'uploading', 'uploaded', 'verified'].includes(current[0].asset_status)) return 'state'
    await run(`UPDATE ai_game_import_assets SET upload_id = ?, upload_marker = ?, request_signature = ?, status = 'uploading',
        etag = NULL, integrity_manifest = NULL, error_code = NULL WHERE id = ? AND job_id = ?`,
    [response.uploadId, response.marker, response.requestSignature, assetId, id])
    await run(`UPDATE ai_game_import_jobs SET status = CASE WHEN status = 'draft' THEN 'uploading' ELSE status END,
      expires_at = DATE_ADD(NOW(), INTERVAL 14 DAY) WHERE id = ?`, [id])
    return 'ok'
  })
  if (saved !== 'ok') {
    const params = new URLSearchParams({ uploadId: response.uploadId, marker: response.marker })
    await workerRequest(config, `/${encodeKey(asset.staging_key)}?${params}`, { method: 'DELETE' })
      .catch((error) => console.warn('[ai-game-import] 竞争创建的分片会话稍后由清理器回收：', error?.message || error))
    if (saved === 'missing') fail(404, 'job_not_found', '入库任务不存在')
    fail(409, 'asset_state_conflict', '任务状态已变化，未保留新的分片会话')
  }
  const grant = issueAiGameImportPartCredential({ secret: signingSecret, jobId: id,
    assetId, key: asset.staging_key, size: Number(asset.size_bytes) })
  return { key: asset.staging_key, workerUrl: config.url, uploadId: response.uploadId, marker: response.marker,
    requestSignature: response.requestSignature, partSize: AI_IMPORT_PART_BYTES, partCount: Math.ceil(Number(asset.size_bytes) / AI_IMPORT_PART_BYTES),
    maxPartBytes: response.maxPartBytes, partTicket: response.partTicket || '', partNumberInHeader: response.partNumberInHeader === true,
    credential: grant.token, credentialExpiresAt: new Date(grant.expiresAt).toISOString(),
    partUrlTemplate: `${config.url}/${encodeKey(asset.staging_key)}?uploadId=${encodeURIComponent(response.uploadId)}&marker=${encodeURIComponent(response.marker)}&partNumber={partNumber}` }
}

function encodeKey(key) { return key.split('/').map(encodeURIComponent).join('/') }
async function workerRequest(config, path, options = {}) {
  if (!config.url || !config.token) fail(503, 'worker_unavailable', 'ROM Worker 服务端地址或凭据未配置')
  const { timeoutMs = 30_000, ...requestOptions } = options
  let response
  try {
    response = await fetch(`${config.url}${path}`, { ...requestOptions,
      headers: { Authorization: `Bearer ${config.token}`, ...(options.headers || {}) },
      cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) })
  } catch (error) { throw retryableImportError('存储服务暂时不可用，入库队列将稍后自动重试', { status: 503, code: 'worker_unavailable', cause: error }) }
  let text = ''
  try { text = await response.text() }
  catch (error) { throw retryableImportError('存储服务响应中断，入库队列将稍后自动重试', { status: 503, code: 'worker_response_interrupted', cause: error }) }
  let data = {}; try { data = text ? JSON.parse(text) : {} } catch { /* 避免把上游错误正文回传 */ }
  if (!response.ok) {
    const details = { status: response.status >= 500 ? 503 : response.status, code: data.code || 'worker_error' }
    if (isTransientStorageStatus(response.status)) throw retryableImportError(data.error || `存储服务暂时不可用（${response.status}）`, details)
    throw Object.assign(new Error(data.error || `存储服务请求失败（${response.status}）`), details)
  }
  return { ...data, _headers: response.headers, _status: response.status }
}

async function ensureAiImportWorkerCapabilities() {
  if (Date.now() - workerCapabilitiesAt < 60_000) return true
  if (workerCapabilitiesPromise) return workerCapabilitiesPromise
  workerCapabilitiesPromise = (async () => {
    const ping = await workerRequest(workerConfig(), '/ping')
    const features = ping.features || {}
    const required = ['privateStagingRead', 'aiImportPartCredential', 'aiImportPromotion', 'integrityManifest', 'integrityAtomicUpload']
    const missing = required.filter((name) => features[name] !== true)
    if (ping.writable !== true) missing.push('adminWriteAuthorization')
    if (missing.length) fail(503, 'worker_capability_missing', `ROM Worker 尚未启用 AI 入库所需能力：${missing.join(', ')}`)
    workerCapabilitiesAt = Date.now()
    return true
  })()
  try { return await workerCapabilitiesPromise }
  finally { workerCapabilitiesPromise = null }
}

export async function completeUpload(id, assetId, actorKey, parts) {
  const rows = await query(`SELECT j.status AS job_status, a.* FROM ai_game_import_jobs j
    JOIN ai_game_import_assets a ON a.job_id = j.id WHERE j.id = ? AND j.actor_key = ? AND a.id = ? LIMIT 1`, [id, actorKey, assetId])
  const asset = rows[0]
  if (!asset) fail(404, 'asset_not_found', '任务文件不存在')
  if (!['draft', 'uploading', 'needs_review'].includes(asset.job_status)) fail(409, 'asset_state_conflict', '当前任务不能完成文件上传')
  // API 回包可能在数据库提交后丢失；重放完成请求要返回已完成状态，不能要求客户端重新上传。
  if (asset.status === 'uploaded' && !asset.upload_id && asset.etag) {
    return { id: assetId, status: 'uploaded', size: Number(asset.size_bytes), etag: asset.etag, reused: true }
  }
  if (!asset.upload_id || !asset.upload_marker) fail(409, 'asset_state_conflict', '文件还没有可完成的分片上传')
  if (!Array.isArray(parts) || !parts.length || parts.length > 10000) fail(400, 'invalid_parts', 'parts 必须是已上传分片的编号与 ETag 数组')
  const count = Math.ceil(Number(asset.size_bytes) / AI_IMPORT_PART_BYTES)
  if (parts.length !== count || parts.some((part, index) => Number(part?.partNumber) !== index + 1 || typeof part?.etag !== 'string' || !/^"?[^"\r\n]{1,250}"?$/.test(part.etag))) {
    fail(400, 'invalid_parts', '分片必须从 1 开始连续排列，并包含每片返回的 ETag')
  }
  const worker = workerConfig()
  const completePath = `/${encodeKey(asset.staging_key)}?uploadId=${encodeURIComponent(asset.upload_id)}`
  const completeOptions = {
    method: 'POST', timeoutMs: ASSET_TRANSFER_TIMEOUT_MS, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ parts, size: Number(asset.size_bytes), requestId: asset.id, requestSignature: asset.request_signature,
      marker: asset.upload_marker, integrityRequired: false }),
  }
  // R2 偶发在已合并或正在合并时返回 503；同一 uploadId + 请求签名可安全重放，避免 AI 客户端断线后遗留“上传中”。
  const complete = await retryImportOperation(() => workerRequest(worker, completePath, completeOptions))
  const head = await retryImportOperation(async () => {
    let response
    try {
      response = await fetch(`${worker.url}/${encodeKey(asset.staging_key)}`, { method: 'HEAD', headers: { Authorization: `Bearer ${worker.token}` },
        cache: 'no-store', signal: AbortSignal.timeout(30_000) })
    } catch (error) {
      throw retryableImportError('存储对象确认请求暂时失败', { status: 503, code: 'worker_head_unavailable', cause: error })
    }
    if (isTransientStorageStatus(response.status)) {
      await response.body?.cancel().catch(() => {})
      throw retryableImportError(`存储对象确认暂时失败（${response.status}）`, { status: 503, code: 'worker_head_unavailable' })
    }
    return response
  })
  if (!head.ok || Number(head.headers.get('content-length')) !== Number(asset.size_bytes)) fail(502, 'uploaded_object_mismatch', '上传后文件长度校验失败')
  const etag = head.headers.get('etag')
  if (!etag || etag !== complete.etag) fail(502, 'uploaded_object_changed', '存储对象版本校验失败')
  const saved = await withTransaction(async (run) => {
    const current = await run(`SELECT j.status AS job_status, a.status AS asset_status, a.upload_id, a.etag
      FROM ai_game_import_jobs j JOIN ai_game_import_assets a ON a.job_id = j.id
      WHERE j.id = ? AND j.actor_key = ? AND a.id = ? FOR UPDATE`, [id, actorKey, assetId])
    if (!current.length) return 'missing'
    if (current[0].asset_status === 'uploaded' && !current[0].upload_id && current[0].etag === etag) return 'already_done'
    if (!['draft', 'uploading', 'needs_review'].includes(current[0].job_status) || current[0].upload_id !== asset.upload_id) return 'state'
    await run(`UPDATE ai_game_import_assets SET status = 'uploaded', etag = ?, upload_id = NULL, upload_marker = NULL
      WHERE id = ? AND job_id = ?`, [etag, assetId, id])
    await run(`UPDATE ai_game_import_jobs SET status = CASE WHEN status = 'draft' THEN 'uploading' ELSE status END,
      expires_at = DATE_ADD(NOW(), INTERVAL 14 DAY) WHERE id = ?`, [id])
    return 'saved'
  })
  if (saved === 'missing') fail(404, 'job_not_found', '入库任务不存在')
  if (saved === 'state') fail(409, 'asset_state_conflict', '任务状态已变化；分片对象已保留，可查询任务状态后重试')
  return { id: assetId, status: 'uploaded', size: Number(asset.size_bytes), etag, ...(saved === 'already_done' ? { reused: true } : {}) }
}

export async function enqueueValidation(id, actorKey) {
  const outcome = await withTransaction(async (run) => {
    const jobs = await run('SELECT status FROM ai_game_import_jobs WHERE id = ? AND actor_key = ? FOR UPDATE', [id, actorKey])
    if (!jobs.length) return 'missing'
    if (!['draft', 'uploading', 'needs_review'].includes(jobs[0].status)) return jobs[0].status === 'validating' || jobs[0].status === 'ready' ? 'duplicate' : 'state'
    const assets = await run('SELECT role, status FROM ai_game_import_assets WHERE job_id = ?', [id])
    if (assets.length < 2 || assets.some((asset) => !['uploaded', 'verified'].includes(asset.status)) || !assets.some((asset) => asset.role === 'rom') || assets.filter((asset) => asset.role === 'cover').length !== 1) return 'assets'
    await run(`UPDATE ai_game_import_jobs SET status = 'validating', validation_report = NULL, lease_owner = NULL, lease_until = NULL,
      validation_attempts = 0, expires_at = DATE_ADD(NOW(), INTERVAL 14 DAY) WHERE id = ?`, [id])
    return 'queued'
  })
  if (outcome === 'missing') fail(404, 'job_not_found', '入库任务不存在')
  if (outcome === 'state') fail(409, 'job_state_conflict', '任务当前状态不能开始校验')
  if (outcome === 'assets') fail(409, 'assets_incomplete', '所有文件上传完成后才能校验')
  return { id, status: outcome === 'duplicate' ? 'processing' : 'validating' }
}

export async function reviewImportJob(id, reviewerId, reviewerLabel, action, note) {
  if (!['approve', 'reject'].includes(action)) fail(400, 'invalid_review_action', '审核操作必须是 approve 或 reject')
  const cleanNote = String(note || '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, 2000)
  if (cleanNote.length < 3) fail(400, 'review_note_required', '审核时请填写至少 3 个字符的依据或说明')
  const result = await withTransaction(async (run) => {
    const jobs = await run('SELECT status, slug, validation_report FROM ai_game_import_jobs WHERE id = ? FOR UPDATE', [id])
    if (!jobs.length) return 'missing'
    const current = jobs[0]
    if (action === 'approve' && current.status !== 'ready') return 'state'
    if (action === 'reject' && !['ready', 'needs_review'].includes(current.status)) return 'state'
    if (action === 'approve' && await run('SELECT slug FROM games WHERE slug = ? LIMIT 1', [current.slug]).then((rows) => rows.length)) return 'slug'
    const status = action === 'approve' ? 'publishing' : 'rejected'
    await run(`UPDATE ai_game_import_jobs SET status = ?, reviewer_id = ?, reviewer_label = ?, review_note = ?, lease_owner = NULL, lease_until = NULL,
      expires_at = DATE_ADD(NOW(), INTERVAL 30 DAY) WHERE id = ?`, [status, reviewerId || null, reviewerLabel || '后台口令', cleanNote, id])
    await run('INSERT INTO ai_game_import_reviews (job_id, reviewer_id, reviewer_label, action, note) VALUES (?, ?, ?, ?, ?)', [id, reviewerId || null, reviewerLabel || '后台口令', action, cleanNote])
    return status
  })
  if (result === 'missing') fail(404, 'job_not_found', '入库任务不存在')
  if (result === 'state') fail(409, 'job_state_conflict', '任务状态已变化，不能执行该审核操作')
  if (result === 'slug') fail(409, 'slug_exists', '正式游戏库已存在该 slug')
  return { id, status: result }
}

export async function deleteImportJob(id, actorKey) {
  const job = await queryOne('SELECT status FROM ai_game_import_jobs WHERE id = ? AND actor_key = ?', [id, actorKey])
  if (!job) fail(404, 'job_not_found', '入库任务不存在')
  if (!['draft', 'uploading', 'needs_review', 'failed', 'rejected'].includes(job.status)) fail(409, 'job_state_conflict', '当前任务不能撤回')
  await query("UPDATE ai_game_import_jobs SET status = 'expired', expires_at = NOW() WHERE id = ? AND actor_key = ?", [id, actorKey])
  return { id, status: 'expired' }
}

async function claimJob() {
  return withTransaction(async (run) => {
    const rows = await run(`SELECT id, status FROM ai_game_import_jobs
      WHERE status IN ('validating','publishing','ready') AND expires_at > NOW()
        AND (lease_until IS NULL OR lease_until < NOW())
      ORDER BY updated_at ASC LIMIT 1 FOR UPDATE`)
    if (!rows.length) return null
    const id = rows[0].id
    // 旧版的 ready 任务原本等单独审核接口批准；现在校验通过即自动入库为下架条目。
    const status = rows[0].status === 'ready' ? 'publishing' : rows[0].status
    const owner = randomUUID()
    await run('UPDATE ai_game_import_jobs SET status = ?, lease_owner = ?, lease_until = DATE_ADD(NOW(), INTERVAL 30 MINUTE), validation_attempts = validation_attempts + 1 WHERE id = ?', [status, owner, id])
    return { id, owner, status }
  })
}

function coverDimensions(bytes, extension) {
  if (extension === 'webp') {
    if (bytes.length < 30 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP') throw new Error('封面不是有效 WebP')
    const kind = bytes.toString('ascii', 12, 16)
    if (kind === 'VP8X') return { width: 1 + bytes.readUIntLE(24, 3), height: 1 + bytes.readUIntLE(27, 3) }
    if (kind === 'VP8L' && bytes[20] === 0x2f && bytes.length >= 25) {
      const bits = bytes.readUInt32LE(21)
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
    }
    if (kind === 'VP8 ' && bytes.length >= 30 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff }
    }
    throw new Error('无法识别 WebP 封面尺寸')
  }
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new Error('封面不是有效 JPEG')
  let offset = 2
  while (offset + 4 < bytes.length) {
    if (bytes[offset] !== 0xff) { offset++; continue }
    const marker = bytes[offset + 1]; offset += 2
    if ([0xd8, 0xd9, 0x01, 0xd0, 0xd1, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7].includes(marker)) continue
    const length = bytes.readUInt16BE(offset)
    if (length < 2 || offset + length > bytes.length) break
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      return { height: bytes.readUInt16BE(offset + 3), width: bytes.readUInt16BE(offset + 5) }
    }
    offset += length
  }
  throw new Error('无法识别 JPEG 封面尺寸')
}

async function inspectAsset(job, asset) {
  const config = workerConfig()
  let response
  try {
    response = await fetch(`${config.url}/${encodeKey(asset.staging_key)}`, {
      headers: { Authorization: `Bearer ${config.token}`, ...(asset.etag ? { 'If-Match': asset.etag } : {}) },
      cache: 'no-store', signal: AbortSignal.timeout(ASSET_TRANSFER_TIMEOUT_MS),
    })
  } catch (error) {
    throw retryableImportError('私有暂存文件读取中断，入库队列将稍后自动重试', { status: 503, code: 'staging_read_interrupted', cause: error })
  }
  if (!response.ok || !response.body) {
    const status = response.status
    await response.body?.cancel().catch(() => {})
    if (isTransientStorageStatus(status)) {
      throw retryableImportError(`私有暂存文件读取失败（${status}）`, { status, code: 'staging_read_transient' })
    }
    throw new Error(`私有暂存文件读取失败（${status}）`)
  }
  const hash = createHash('sha256')
  const blockHashes = []
  let blockHash = createHash('sha256')
  let blockLength = 0
  let size = 0
  const prefixChunks = []; let prefixSize = 0
  const reader = response.body.getReader()
  let streamComplete = false
  try {
    while (true) {
      let part
      try { part = await reader.read() }
      catch (error) {
        throw retryableImportError('私有暂存文件读取流中断，入库队列将稍后自动重试', { status: 503, code: 'staging_stream_interrupted', cause: error })
      }
      if (part.done) { streamComplete = true; break }
      const rawChunk = part.value
      const chunk = Buffer.from(rawChunk)
      size += chunk.length
      if (size > Number(asset.size_bytes) || size > AI_IMPORT_MAX_ASSET_BYTES) throw new Error('文件实际大小超过任务声明')
      hash.update(chunk)
      if (prefixSize < 1024 * 1024) {
        const sample = chunk.subarray(0, Math.min(chunk.length, 1024 * 1024 - prefixSize))
        prefixChunks.push(sample); prefixSize += sample.length
      }
      let offset = 0
      while (offset < chunk.length) {
        const take = Math.min(AI_IMPORT_BLOCK_BYTES - blockLength, chunk.length - offset)
        blockHash.update(chunk.subarray(offset, offset + take)); offset += take; blockLength += take
        if (blockLength === AI_IMPORT_BLOCK_BYTES) { blockHashes.push(blockHash.digest('hex')); blockHash = createHash('sha256'); blockLength = 0 }
      }
    }
  } finally {
    if (!streamComplete) await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  if (size !== Number(asset.size_bytes)) throw new Error('文件实际大小与任务声明不符')
  if (blockLength) blockHashes.push(blockHash.digest('hex'))
  if (blockHashes.length > MAX_BLOCKS) throw new Error('文件过大，无法生成 ROM 完整性清单')
  const digest = hash.digest('hex')
  if (digest !== asset.expected_sha256) throw new Error('文件 SHA-256 与 AI 提供的摘要不一致')
  const sample = Buffer.concat(prefixChunks, prefixSize)
  const warnings = []
  let image = null
  if (asset.role === 'cover') {
    image = coverDimensions(sample, asset.extension)
    if (image.width !== 300 || image.height !== 300) throw new Error(`封面须为 300×300 像素，当前 ${image.width}×${image.height}`)
  } else {
    const signatures = { zip: sample.subarray(0, 2).toString('hex') === '504b', '7z': sample.subarray(0, 6).toString('hex') === '377abcaf271c', nes: sample.subarray(0, 4).toString('hex') === '4e45531a', chd: sample.subarray(0, 8).toString('ascii') === 'MComprHD' }
    if (asset.extension === 'nes' && !signatures.nes) {
      if (signatures.zip || signatures['7z']) throw new Error('文件内容是压缩包，但扩展名为 .nes；请上传解压后的完整 iNES/NES 2.0 文件，或保留 .zip 扩展名')
      throw new Error('NES ROM 缺少 iNES/NES 2.0 文件头（开头须为 NES\\x1A）。这通常表示只上传了 PRG/CHR 数据；不能靠改扩展名或盲目补头修复，请提供完整、可启动的 .nes 文件')
    }
    if (Object.hasOwn(signatures, asset.extension) && !signatures[asset.extension]) throw new Error(`文件头与 .${asset.extension} 扩展名不匹配`)
    if (!Object.hasOwn(signatures, asset.extension)) warnings.push('服务器确认了摘要和长度；归档内部结构及模拟器可玩性需人工审核')
  }
  return { sha256: digest, size, blockHashes, image, warnings }
}

async function validateJob(claim) {
  const job = await queryOne('SELECT * FROM ai_game_import_jobs WHERE id = ? AND lease_owner = ?', [claim.id, claim.owner])
  if (!job) return
  const assets = await query('SELECT * FROM ai_game_import_assets WHERE job_id = ? ORDER BY role, language', [claim.id])
  if (claim.status === 'validating') {
    const errors = []; const warnings = []
    if (job.platform === 'ps2') warnings.push({ assetId: null, message: 'PS2 平台仍属实验阶段；批准前必须确认线上 Play! 运行时已部署并实际开局' })
    let verifiedCount = 0
    for (const asset of assets) {
      // 警告应由当前资产事实重新生成，不能只在首次哈希时产生；否则第二次校验会丢掉审核提醒。
      if (asset.source?.kind === 'unknown') warnings.push({ assetId: asset.id, message: '文件来源或授权情况未确认' })
      if (asset.role === 'rom' && asset.extension === 'zip') warnings.push({ assetId: asset.id, message: '只检查了 ZIP 文件头，内部目录、完整文件集和游戏能否开局须人工核对' })
      if (job.platform === 'arcade' && asset.role === 'rom') warnings.push({ assetId: asset.id, message: '街机按 ROM 文件名匹配驱动；请审核文件名和完整性后再批准' })
      if (asset.status === 'verified' && asset.integrity_manifest?.sha256 && asset.integrity_manifest?.manifest) {
        verifiedCount++
        continue
      }
      try {
        const result = await inspectAsset(job, asset)
        warnings.push(...result.warnings.map((message) => ({ assetId: asset.id, message })))
        const manifest = { v: 1, alg: 'sha256', key: asset.final_key, size: result.size, blockBytes: AI_IMPORT_BLOCK_BYTES, blocks: result.blockHashes }
        const stored = JSON.stringify({ sha256: result.sha256, manifest })
        if (result.image) await query("UPDATE ai_game_import_assets SET status = 'verified', image_width = ?, image_height = ?, integrity_manifest = ?, error_code = NULL WHERE id = ?",
          [result.image.width, result.image.height, stored, asset.id])
        else await query("UPDATE ai_game_import_assets SET status = 'verified', integrity_manifest = ?, error_code = NULL WHERE id = ?", [stored, asset.id])
        verifiedCount++
      } catch (error) {
        // 503、429 或读取流中断时暂存对象可能完好；留给队列退避重读，不能降成永久待人工修复。
        if (isRetryableImportError(error)) throw error
        errors.push({ assetId: asset.id, message: String(error.message || error).slice(0, 500) })
        await query("UPDATE ai_game_import_assets SET status = 'uploaded', integrity_manifest = NULL, error_code = ? WHERE id = ?", [String(error.code || 'validation_failed').slice(0, 64), asset.id])
      }
    }
    const report = { version: 1, checkedAt: new Date().toISOString(), errors, warnings,
      checks: { metadata: true, fileLength: assets.length === assets.filter((asset) => asset.size_bytes > 0).length,
        sha256: assets.length === verifiedCount, coverDimensions: !errors.some((error) => assets.find((asset) => asset.id === error.assetId)?.role === 'cover'),
        emulatorBoot: false }, recommendation: errors.length ? '修正失败文件后重试校验' : '游戏已自动加入游戏管理并保持下架；请人工核对授权来源、模拟器配置和实际开局后再手动上架' }
    await query(`UPDATE ai_game_import_jobs SET status = ?, validation_report = ?, lease_owner = NULL, lease_until = NULL,
      expires_at = DATE_ADD(NOW(), INTERVAL ${errors.length ? 14 : 30} DAY)
      WHERE id = ? AND lease_owner = ?`, [errors.length ? 'needs_review' : 'publishing', JSON.stringify(report), claim.id, claim.owner])
    return
  }
  if (claim.status === 'publishing') await publishJob(claim, job, assets)
}

async function publishJob(claim, job, assets) {
  const worker = workerConfig()
  for (const asset of assets) {
    const validation = asset.integrity_manifest
    if (!validation?.sha256 || !validation?.manifest || asset.status !== 'verified' && asset.status !== 'promoted') throw new Error('任务文件尚未通过完整性校验')
    if (asset.status !== 'promoted') {
      const promoted = await workerRequest(worker, '/ai-import-promote', { method: 'POST', timeoutMs: ASSET_TRANSFER_TIMEOUT_MS, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId: job.id, assetId: asset.id, slug: job.slug, role: asset.role,
          sourceKey: asset.staging_key, destinationKey: asset.final_key, sourceEtag: asset.etag, size: Number(asset.size_bytes), language: asset.language || '' }) })
      const manifest = validation.manifest
      if (asset.role === 'rom') {
        await workerRequest(worker, `/integrity?key=${encodeURIComponent(asset.final_key)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ etag: promoted.etag, size: Number(asset.size_bytes), manifest }) })
      }
      await query("UPDATE ai_game_import_assets SET status = 'promoted', etag = ? WHERE id = ? AND job_id = ?", [promoted.etag, asset.id, job.id])
    }
  }
  const promotedAssets = await query('SELECT * FROM ai_game_import_assets WHERE job_id = ? ORDER BY role, language', [job.id])
  const cover = promotedAssets.find((asset) => asset.role === 'cover')
  const roms = aiImportRomSlots(promotedAssets)
  const descriptions = job.metadata?.descriptions || {}
  const game = {
    slug: job.slug, title: job.metadata.title, titleZh: job.metadata.titleZh,
    titleLocalized: job.metadata.titleLocalized || {}, platform: job.platform,
    genres: job.metadata.genres, year: job.metadata.year, developer: job.metadata.developers.join(', '),
    description: descriptions['zh-Hans'], descriptionEn: descriptions.en,
    descriptionLocalized: Object.fromEntries(Object.entries(descriptions).filter(([language]) => !['zh-Hans', 'en'].includes(language))),
    // AI 审核只负责把完整条目放进游戏管理；公开上架由管理员再手动确认。
    tags: job.metadata.tags, roms, cover: cover?.final_key, hidden: true, icon: '🎮',
    addedAt: new Date().toISOString().slice(0, 10), players: 1, multiplayer: false,
  }
  const done = await withTransaction(async (run) => {
    const current = await run('SELECT status, lease_owner FROM ai_game_import_jobs WHERE id = ? FOR UPDATE', [job.id])
    if (!current.length || current[0].status !== 'publishing' || current[0].lease_owner !== claim.owner) return false
    await createGameInTransaction(run, job.slug, game)
    await run(`UPDATE ai_game_import_jobs SET status = 'imported', published_at = NOW(), lease_owner = NULL, lease_until = NULL WHERE id = ?`, [job.id])
    return true
  })
  if (done) {
    invalidateContent()
    void cleanupStaging(job.id).catch((error) => console.warn('[ai-game-import] 发布后暂存清理会重试：', error?.message || error))
  }
}

function scheduleQueueRun() {
  const nextRun = setTimeout(() => {
    void runQueueOnce().catch((error) => console.error('[ai-game-import] 队列连续领取失败：', error?.message || error))
  }, 0)
  nextRun.unref?.()
}

async function runQueueOnce() {
  if (queueActive >= QUEUE_CONCURRENCY) return
  queueActive++
  let shouldDrain = false
  try {
    const claim = await claimJob()
    if (!claim) return
    // 当前任务已拿到独占租约，立刻补满另一个槽位；数据库行锁负责跨进程避免重复领取。
    if (queueActive < QUEUE_CONCURRENCY) scheduleQueueRun()
    const heartbeat = setInterval(() => {
      void query(`UPDATE ai_game_import_jobs SET lease_until = DATE_ADD(NOW(), INTERVAL 30 MINUTE)
        WHERE id = ? AND lease_owner = ?`, [claim.id, claim.owner]).catch((error) => console.warn('[ai-game-import] 任务租约续期失败：', error?.message || error))
    }, 60_000)
    heartbeat.unref?.()
    try {
      await validateJob(claim)
      shouldDrain = true
    }
    catch (error) {
      console.error('[ai-game-import] 队列任务失败', { id: claim.id, status: claim.status, message: String(error.message || error).slice(0, 500) })
      const row = await queryOne('SELECT validation_attempts FROM ai_game_import_jobs WHERE id = ? AND lease_owner = ?', [claim.id, claim.owner])
      const retryable = isRetryableImportError(error)
      const terminal = !retryable && Number(row?.validation_attempts) >= 4
      const retryMinutes = importRetryDelayMinutes(row?.validation_attempts)
      await query(`UPDATE ai_game_import_jobs SET status = ?, validation_report = JSON_OBJECT('errors', JSON_ARRAY(JSON_OBJECT('message', ?))),
        lease_owner = NULL, lease_until = ${terminal ? 'NULL' : `DATE_ADD(NOW(), INTERVAL ${retryMinutes} MINUTE)`},
        expires_at = IF(?, NOW(), expires_at) WHERE id = ? AND lease_owner = ?`,
      [terminal ? 'failed' : claim.status, String(error.message || error).slice(0, 500), terminal, claim.id, claim.owner])
      if (terminal) await cleanupStaging(claim.id).catch((cleanupError) => console.warn('[ai-game-import] 终止任务清理会重试：', cleanupError?.message || cleanupError))
      shouldDrain = true
    } finally { clearInterval(heartbeat) }
  } finally {
    queueActive--
    if (shouldDrain) scheduleQueueRun()
  }
}

export async function startAiGameImportQueue() {
  if (timer || capabilityRetryTimer) return
  const worker = workerConfig()
  if (!worker.url || !worker.token || !romUploadSigningSecret()) {
    console.warn('[ai-game-import] 队列未启动：缺少 ROM Worker 或分片签名配置')
    return
  }
  try { await ensureAiImportWorkerCapabilities() }
  catch (error) {
    console.warn('[ai-game-import] 队列等待 ROM Worker 能力：', error?.message || error)
    if (isRetryableImportError(error) || ['worker_capability_missing', 'worker_error', 'worker_unavailable'].includes(error?.code)) {
      capabilityRetryTimer = setTimeout(() => {
        capabilityRetryTimer = null
        void startAiGameImportQueue().catch((retryError) => console.error('[ai-game-import] 队列能力重试失败：', retryError?.message || retryError))
      }, 60_000)
      capabilityRetryTimer.unref?.()
    }
    return
  }
  await queryOne('SELECT 1 AS ok FROM ai_game_import_jobs LIMIT 1').catch((error) => {
    console.warn('[ai-game-import] 队列未启动：先运行 cd server && npm run migrate', error?.message || error)
    throw error
  })
  const requeued = await requeueTransientValidationFailures()
  if (requeued) console.warn(`[ai-game-import] 已恢复 ${requeued} 个因临时 R2 错误停在待审核的任务`)
  timer = setInterval(() => void runQueueOnce().catch((error) => console.error('[ai-game-import] 队列轮询失败：', error?.message || error)), TIMER_MS)
  timer.unref?.()
  cleanupTimer = setInterval(() => void cleanupExpiredImportStaging().catch((error) => console.warn('[ai-game-import] 过期暂存清理失败：', error?.message || error)), 6 * 60 * 60 * 1000)
  cleanupTimer.unref?.()
  void runQueueOnce().catch((error) => console.error('[ai-game-import] 初始队列领取失败：', error?.message || error))
  void cleanupExpiredImportStaging().catch((error) => console.warn('[ai-game-import] 初次暂存清理失败：', error?.message || error))
}

async function cleanupStaging(jobId) {
  const job = await queryOne('SELECT status, slug, expires_at, staging_deleted_at FROM ai_game_import_jobs WHERE id = ?', [jobId])
  const imported = ['imported', 'published'].includes(job?.status)
  if (!job || job.staging_deleted_at || !(imported || ['rejected', 'failed', 'expired'].includes(job.status))) return false
  if (!imported && new Date(job.expires_at).getTime() > Date.now()) return false
  const assets = await query('SELECT staging_key, final_key FROM ai_game_import_assets WHERE job_id = ?', [jobId])
  const keys = new Set(assets.map((asset) => asset.staging_key))
  // 发布在多对象复制期间失败时，任务专属目标 key 可能已有孤儿对象；数据库确认没有游戏行后一起回收。
  if (!imported && !await queryOne('SELECT id FROM games WHERE slug = ? LIMIT 1', [job.slug])) {
    for (const asset of assets) keys.add(asset.final_key)
  }
  const worker = workerConfig()
  let cursor = ''
  const seen = new Set()
  for (let page = 0; page < 1000; page++) {
    const data = await workerRequest(worker, `/multipart${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`)
    for (const item of data.uploads || []) {
      if (!keys.has(item.key) || !item.uploadId) continue
      const params = new URLSearchParams({ uploadId: item.uploadId, ...(item.marker ? { marker: item.marker } : {}) })
      await workerRequest(worker, `/${encodeKey(item.key)}?${params}`, { method: 'DELETE' })
    }
    if (!data.truncated) break
    if (!data.cursor || seen.has(data.cursor)) throw new Error('R2 分片清单分页没有前进')
    seen.add(data.cursor); cursor = data.cursor
    if (page === 999) throw new Error('R2 分片清单超过安全分页上限')
  }
  if (keys.size) {
    const result = await workerRequest(worker, '/bulk', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keys: [...keys] }) })
    if (result.failed?.length) throw new Error('私有暂存对象删除未确认完成')
  }
  await query('UPDATE ai_game_import_jobs SET staging_deleted_at = NOW() WHERE id = ? AND staging_deleted_at IS NULL', [jobId])
  return true
}

async function cleanupExpiredImportStaging() {
  await query(`UPDATE ai_game_import_jobs SET status = 'expired'
    WHERE (status IN ('draft','uploading','needs_review','ready','failed') AND expires_at <= NOW())
      OR (status IN ('validating','publishing') AND expires_at <= NOW() AND (lease_until IS NULL OR lease_until < NOW()))`)
  const rows = await query(`SELECT id FROM ai_game_import_jobs WHERE staging_deleted_at IS NULL
    AND (status IN ('imported','published') OR (status IN ('rejected','failed','expired') AND expires_at <= NOW()))
    ORDER BY updated_at ASC LIMIT 25`)
  let cleaned = 0
  for (const row of rows) if (await cleanupStaging(row.id)) cleaned++
  return { cleaned }
}

/** 部署前已被旧逻辑误标为待审核的纯 5xx 任务，恢复后沿用同一暂存对象自动重试。 */
async function requeueTransientValidationFailures() {
  let requeued = 0
  let cursor = ''
  while (true) {
    const rows = await query(`SELECT id, validation_report, updated_at FROM ai_game_import_jobs
      WHERE status = 'needs_review' AND expires_at > NOW() ${cursor ? 'AND id > ?' : ''}
      ORDER BY id ASC LIMIT 100`, cursor ? [cursor] : [])
    for (const row of rows) {
      if (!isTransientValidationReport(row.validation_report)) continue
      const result = await query(`UPDATE ai_game_import_jobs SET status = 'validating', validation_report = NULL,
          validation_attempts = 0, lease_owner = NULL, lease_until = NULL, expires_at = DATE_ADD(NOW(), INTERVAL 14 DAY)
        WHERE id = ? AND status = 'needs_review' AND updated_at = ?`, [row.id, row.updated_at])
      requeued += Number(result.affectedRows || 0)
    }
    if (rows.length < 100) break
    cursor = rows.at(-1).id
  }
  return requeued
}

export async function mintImportToken({ name, createdBy, createdByLabel = '', expiresInDays = 30 }) {
  const label = safeText(name, '凭据名称', 100)
  const days = Number(expiresInDays)
  if (!Number.isInteger(days) || days < 1 || days > 90) fail(400, 'invalid_expiry', '凭据有效期须为 1 至 90 天')
  const id = randomUUID()
  const active = await queryOne('SELECT COUNT(*) AS total FROM ai_game_import_tokens WHERE revoked_at IS NULL AND expires_at > NOW()')
  if (Number(active?.total || 0) >= 20) fail(429, 'token_quota_exceeded', '当前最多保留 20 个有效 AI 入库凭据')
  const token = `8bgai1_${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`
  await query(`INSERT INTO ai_game_import_tokens (id, name, token_hash, scopes, created_by, created_by_label, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL ? DAY))`, [id, label, sha256(token), JSON.stringify(['jobs:write', 'assets:upload']), createdBy || null, createdByLabel || (createdBy ? String(createdBy) : '后台口令'), days])
  return { id, name: label, token, scopes: ['jobs:write', 'assets:upload'], expiresInDays: days }
}

export async function listImportTokens() {
  const rows = await query(`SELECT id, name, scopes, created_by_label AS createdBy, created_at AS createdAt, expires_at AS expiresAt,
    revoked_at AS revokedAt, last_used_at AS lastUsedAt FROM ai_game_import_tokens ORDER BY created_at DESC LIMIT 200`)
  return rows
}
export async function revokeImportToken(id) {
  if (!UUID.test(String(id || ''))) fail(404, 'token_not_found', '凭据不存在')
  const result = await query('UPDATE ai_game_import_tokens SET revoked_at = COALESCE(revoked_at, NOW()) WHERE id = ?', [id])
  if (!result.affectedRows) fail(404, 'token_not_found', '凭据不存在')
  return { id, revoked: true }
}
export async function transferImportJob(id, tokenId) {
  if (!UUID.test(String(id || '')) || !UUID.test(String(tokenId || ''))) fail(404, 'job_not_found', '任务或目标凭据不存在')
  const token = await queryOne('SELECT id FROM ai_game_import_tokens WHERE id = ? AND revoked_at IS NULL AND expires_at > NOW() LIMIT 1', [tokenId])
  if (!token) fail(404, 'token_not_found', '目标 AI 凭据不存在、已撤销或已过期')
  let outcome
  try {
    outcome = await withTransaction(async (run) => {
      const jobs = await run('SELECT status, idempotency_key FROM ai_game_import_jobs WHERE id = ? FOR UPDATE', [id])
      if (!jobs.length) return 'missing'
      if (!['draft', 'uploading', 'needs_review'].includes(jobs[0].status)) return 'state'
      const collision = await run('SELECT id FROM ai_game_import_jobs WHERE actor_key = ? AND idempotency_key = ? AND id <> ? LIMIT 1', [`token:${tokenId}`, jobs[0].idempotency_key, id])
      if (collision.length) return 'collision'
      await run('UPDATE ai_game_import_jobs SET actor_key = ?, revision = revision + 1 WHERE id = ?', [`token:${tokenId}`, id])
      return 'ok'
    })
  } catch (error) {
    // 两个后台窗口可能同时把不同任务转给同一 token；唯一键仍是最终裁决，转换成可重试的 409。
    if (error?.code === 'ER_DUP_ENTRY') fail(409, 'idempotency_conflict', '目标凭据下已有相同幂等 key 的任务')
    throw error
  }
  if (outcome === 'missing') fail(404, 'job_not_found', '入库任务不存在')
  if (outcome === 'state') fail(409, 'job_state_conflict', '只有草稿、上传中或需要修改的任务可以转交')
  if (outcome === 'collision') fail(409, 'idempotency_conflict', '目标凭据下已有相同幂等 key 的任务')
  return { id, actorKey: `token:${tokenId}`, transferred: true }
}
export async function authenticateImportToken(token) {
  if (typeof token !== 'string' || !/^8bgai1_[a-f0-9]{64}$/i.test(token)) return null
  const hash = sha256(token)
  const row = await queryOne(`SELECT id FROM ai_game_import_tokens
    WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > NOW() LIMIT 1`, [hash])
  if (!row) return null
  await query(`UPDATE ai_game_import_tokens SET last_used_at = NOW()
    WHERE id = ? AND (last_used_at IS NULL OR last_used_at < DATE_SUB(NOW(), INTERVAL 1 MINUTE))`, [row.id])
  return { id: row.id, actorKey: `token:${row.id}` }
}
