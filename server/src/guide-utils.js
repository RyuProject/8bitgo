import { dateTimeIso } from './mappers.js'

export const GUIDE_TITLE_MAX = 120
export const GUIDE_CONTENT_MAX = 12_000
export const GUIDE_REVIEW_NOTE_MAX = 1_000

export function cleanGuideTitle(raw) {
  if (typeof raw !== 'string') return ''
  return raw.normalize('NFC').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
}

export function cleanGuideContent(raw) {
  if (typeof raw !== 'string') return ''
  return raw.normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim()
}

export function cleanGuideNote(raw) {
  if (typeof raw !== 'string') return ''
  return raw.normalize('NFC').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
}

export function guideCursorFrom(raw) {
  if (typeof raw !== 'string' || raw.length > 240) return null
  try {
    const decoded = Buffer.from(raw, 'base64url').toString('utf8')
    const match = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{6})\n(\d{1,20})$/.exec(decoded)
    return match ? { time: match[1], id: match[2] } : null
  } catch {
    return null
  }
}

export function guideCursorTo(time, id) {
  return Buffer.from(`${time}\n${id}`, 'utf8').toString('base64url')
}

export function guideRow(row, { admin = false, mine = false } = {}) {
  const item = {
    id: String(row.id),
    gameSlug: row.game_slug ?? undefined,
    gameTitle: row.game_title ?? undefined,
    title: String(row.title ?? ''),
    content: String(row.content ?? ''),
    status: String(row.status ?? 'pending'),
    createdAt: dateTimeIso(row.created_at),
    updatedAt: dateTimeIso(row.updated_at),
    author: {
      nickname: String(row.author_nickname ?? row.nickname ?? '玩家'),
      avatar: String(row.author_avatar ?? row.avatar ?? '🕹️'),
    },
  }
  if (admin || mine) {
    item.reviewNote = row.review_note ? String(row.review_note) : ''
    item.deletedAt = dateTimeIso(row.deleted_at) || null
  }
  if (admin) {
    item.submitter = {
      nickname: String(row.author_nickname ?? row.nickname ?? '玩家'),
      email: String(row.author_email ?? row.email ?? ''),
    }
  }
  return item
}
