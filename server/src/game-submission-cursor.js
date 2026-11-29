const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SQL_TIMESTAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/

function validSqlTimestamp(value) {
  if (!SQL_TIMESTAMP.test(value)) return false
  const parsed = new Date(`${value.replace(' ', 'T')}Z`)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 19).replace('T', ' ') === value
}

/** 游标保留数据库原始秒级时间，避免 JS 时区转换导致分页边界来回漂移。 */
export function encodeGameSubmissionCursor(createdAt, id) {
  const timestamp = String(createdAt || '')
  const recordId = String(id || '')
  if (!validSqlTimestamp(timestamp) || !UUID.test(recordId)) throw new Error('游戏投稿分页游标参数无效')
  return Buffer.from(JSON.stringify({ createdAt: timestamp, id: recordId })).toString('base64url')
}

/** 游标只用于有序查询；坏值快速返回 400，不让它改变筛选或拼入 SQL。 */
export function decodeGameSubmissionCursor(value) {
  const token = String(value || '')
  if (!token) return null
  if (token.length > 256 || !/^[A-Za-z0-9_-]+$/.test(token)) return undefined
  try {
    const parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'))
    if (!validSqlTimestamp(parsed?.createdAt || '') || !UUID.test(parsed?.id || '')) return undefined
    return { createdAt: parsed.createdAt, id: parsed.id }
  } catch { return undefined }
}
