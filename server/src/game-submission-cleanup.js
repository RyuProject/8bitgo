/** 清除已过期的私有投稿对象与未完成 R2 分片，避免放弃投稿长期占用存储。 */
import { query } from './db.js'

const INTERVAL_MS = 6 * 60 * 60 * 1000
let timer
let running = false

export function gameSubmissionWorkerConfig() {
  return {
    url: String(process.env.PSP_CONVERT_WORKER_URL || '').trim().replace(/\/+$/, ''),
    token: String(process.env.PSP_CONVERT_WORKER_TOKEN || process.env.ADMIN_TOKEN || '').trim(),
  }
}
function objectUrl(base, key) { return `${base}/${key.split('/').map(encodeURIComponent).join('/')}` }
async function workerRequest(path, options = {}) {
  const { url, token } = gameSubmissionWorkerConfig()
  if (!url || !token) throw new Error('ROM Worker 服务端地址或凭据未配置')
  const response = await fetch(`${url}${path}`, {
    ...options, headers: { Authorization: `Bearer ${token}`, ...(options.headers || {}) },
    cache: 'no-store', signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) throw new Error(`ROM Worker 清理请求失败（${response.status}）`)
  return response.json()
}

async function abortMultipartFor(keys) {
  if (!keys.size) return
  let cursor = ''
  const seen = new Set()
  for (let pageNo = 0; pageNo < 1000; pageNo++) {
    const data = await workerRequest(`/multipart${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`)
    for (const item of data.uploads || []) {
      if (!keys.has(item.key) || !item.uploadId) continue
      const query = new URLSearchParams({ uploadId: item.uploadId, ...(item.marker ? { marker: item.marker } : {}) })
      const result = await workerRequest(`/${item.key.split('/').map(encodeURIComponent).join('/')}?${query}`, { method: 'DELETE' })
      if (result.ok !== true) throw new Error('未完成的投稿分片没有确认中止')
    }
    if (!data.truncated) return
    if (!data.cursor || seen.has(data.cursor)) throw new Error('R2 分片清单分页没有前进')
    seen.add(data.cursor)
    cursor = data.cursor
  }
  throw new Error('R2 分片清单超过安全分页上限')
}

export async function cleanupExpiredGameSubmissions() {
  if (running) return { skipped: true }
  running = true
  try {
    const expired = await query(`SELECT id FROM game_rom_submissions
      WHERE status <> 'expired' AND expires_at <= NOW() ORDER BY expires_at ASC LIMIT 50`)
    let cleaned = 0
    for (const row of expired) {
      const files = await query('SELECT object_key FROM game_rom_submission_files WHERE submission_id = ?', [row.id])
      const keys = new Set(files.map((file) => file.object_key))
      // 先中止 R2 multipart，再删已合并对象；任一步未确认都保留 DB 到期状态供下一轮重试。
      await abortMultipartFor(keys)
      if (keys.size) {
        const result = await workerRequest('/bulk', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keys: [...keys] }),
        })
        if (result.ok !== true || result.failed?.length) throw new Error('过期投稿对象删除未确认完成')
      }
      await query("UPDATE game_rom_submissions SET status = 'expired' WHERE id = ? AND status <> 'expired'", [row.id])
      cleaned++
    }
    return { cleaned }
  } finally { running = false }
}

export function startGameSubmissionCleanup() {
  if (timer) return
  const run = () => cleanupExpiredGameSubmissions().catch((error) => {
    console.warn('[game-submissions] 过期投稿清理失败，将在下个周期重试：', error?.message || error)
  })
  void run()
  timer = setInterval(run, INTERVAL_MS)
  timer.unref?.()
}
