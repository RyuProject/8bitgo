import { ALLOWED_GAME_SUBMISSION_EXT, GAME_SUBMISSION_PLATFORM_IDS, romExtOf, submissionFileNameKey, submissionFileNameOf } from '../../shared/game-submission.js'

export const GAME_SUBMISSION_MAX_FILES = 8
export const GAME_SUBMISSION_MAX_FILE_BYTES = 256 * 1024 * 1024
export const GAME_SUBMISSION_MAX_TOTAL_BYTES = 512 * 1024 * 1024
const PLATFORM_IDS = new Set(GAME_SUBMISSION_PLATFORM_IDS)
const EXTENSIONS = new Set(ALLOWED_GAME_SUBMISSION_EXT)

function cleanText(value, max, multiline = false) {
  if (typeof value !== 'string') return ''
  const clean = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim()
  return (multiline ? clean.replace(/\r\n?/g, '\n') : clean.replace(/\s+/g, ' ')).slice(0, max)
}

export function normalizeGameSubmission(input) {
  const title = cleanText(input?.title, 120)
  const platform = cleanText(input?.platform, 32)
  const description = cleanText(input?.description, 2000, true)
  const sourceUrl = cleanText(input?.sourceUrl, 500)
  const yearText = input?.year === '' || input?.year == null ? '' : String(input.year).trim()
  const year = yearText ? Number(yearText) : null
  if (title.length < 2) return { error: '游戏名称至少需要 2 个字符' }
  if (!PLATFORM_IDS.has(platform)) return { error: '请选择当前开放的平台' }
  if (year !== null && (!Number.isInteger(year) || year < 1950 || year > 2050)) return { error: '发行年份需在 1950–2050 之间' }
  if (sourceUrl) {
    try {
      const parsed = new URL(sourceUrl)
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password || sourceUrl.length > 500) throw new Error('url')
    } catch { return { error: '来源链接必须是有效的 HTTPS 地址' } }
  }
  if (input?.rightsConfirmed !== true) return { error: '请先确认你拥有提交该文件的权利' }
  if (!Array.isArray(input?.files) || input.files.length < 1 || input.files.length > GAME_SUBMISSION_MAX_FILES) {
    return { error: `每次需提交 1–${GAME_SUBMISSION_MAX_FILES} 个 ROM 文件` }
  }
  let total = 0
  const files = []
  const names = new Set()
  for (let i = 0; i < input.files.length; i++) {
    const raw = input.files[i] || {}
    const originalName = submissionFileNameOf(raw.name)
    const size = Number(raw.size)
    const ext = romExtOf(originalName)
    if (!originalName || !EXTENSIONS.has(ext)) return { error: `文件「${originalName || i + 1}」的格式不在支持列表中` }
    const fileNameKey = submissionFileNameKey(originalName)
    if (names.has(fileNameKey)) return { error: `文件名「${originalName}」重复，请重命名后再提交` }
    names.add(fileNameKey)
    if (!Number.isSafeInteger(size) || size <= 0 || size > GAME_SUBMISSION_MAX_FILE_BYTES) {
      return { error: `单个文件不能超过 ${GAME_SUBMISSION_MAX_FILE_BYTES / 1024 / 1024} MB` }
    }
    total += size
    if (total > GAME_SUBMISSION_MAX_TOTAL_BYTES) return { error: `每次提交的文件总量不能超过 ${GAME_SUBMISSION_MAX_TOTAL_BYTES / 1024 / 1024} MB` }
    files.push({ position: i, originalName, size, ext })
  }
  return { value: { title, platform, year, description, sourceUrl, files, totalBytes: total } }
}
