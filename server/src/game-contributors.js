/**
 * 游戏详情页「贡献者」：发布人 / 多语言维护人 / 玩家。
 *
 * ## 数据从哪来
 *   - 发布人：games.submitted_by —— 有账号的后台成员新建这款游戏时记下，
 *     或管理员把玩家投稿标记为已导入时记成投稿人（routes/admin-game-submissions.js）。
 *     管理员口令登录没有账号 id，存量游戏也多半是空的：空就不画这一格。
 *   - 多语言维护人：game_maintainers —— 有账号的后台成员新增 / 更换 ROM 语言槽时记一笔
 *     （games-repo.js 的 writeRelations）。一个都没有时整格隐藏；发布人本人不重复列。
 *   - 玩家：总人数 = games.plays（game_plays 去重，含游客）。头像只来自有账号的玩家：
 *     有分数排行（nes_score_entries）时按个人最高分取前 5，不足 5 个再按最近游玩补齐
 *     （game_players）。game_plays 只存 HMAC 摘要，反查不出是谁 —— 那是刻意的，别去改它。
 *
 * ## 隐私
 * 这份数据跟着 /api/page 进公开缓存（进程 60 秒、边缘最长一天），所以**只放昵称和头像**：
 * 不下发 user id、邮箱，也不下发分数。封禁账号不出现。头像本来就只能是 shared/avatar.js
 * 白名单里的 emoji，这里再过一遍 avatarForShow，历史遗留值不会被当成别的东西。
 *
 * ## 失败策略
 * 贡献者是锦上添花：任何一张表缺失（没跑迁移）、任何一条查询失败，都只是少画那一格，
 * 绝不能让详情页整页 500。
 */
import { query } from './db.js'
import { avatarForShow } from '../../shared/avatar.js'

/** 玩家头像最多几个（设计稿 5 个） */
export const PLAYER_AVATARS = 5
/** 多语言维护人最多下发几个（叠放头像，第一个显示昵称） */
export const MAX_MAINTAINERS = 6

const MISSING = new Set(['ER_NO_SUCH_TABLE', 'ER_BAD_FIELD_ERROR'])

async function soft(label, fn, fallback) {
  try {
    return await fn()
  } catch (error) {
    if (!MISSING.has(error?.code)) console.warn(`[contributors] ${label} 失败：`, error?.message || error)
    return fallback
  }
}

const person = (row) => ({ nickname: String(row.nickname || ''), avatar: avatarForShow(row.avatar) })

/**
 * 记一次登录玩家的游玩。和 recordPlay 分开：那张表是去重计数，这张表是头像名单，
 * 而且这里每次都要刷新「最近一次」，不能 INSERT IGNORE。下架游戏不记。
 */
export async function recordGamePlayer(slug, userId) {
  if (!userId) return false
  return soft('记录玩家', async () => {
    const res = await query(
      `INSERT INTO game_players (game_id, user_id)
         SELECT id, ? FROM games WHERE slug = ? AND hidden = 0
       ON DUPLICATE KEY UPDATE last_played_at = CURRENT_TIMESTAMP(3)`,
      [String(userId), slug],
    )
    return res.affectedRows > 0
  }, false)
}

/**
 * 比较写入前后的 ROM 语言槽：新增的、换了对象的，都算这个人维护过。
 * 纯函数，单独导出给测试。
 */
export function changedRomLangs(previous, next) {
  const before = new Map((previous ?? []).map((r) => [String(r.lang), String(r.object_key ?? r.key ?? '')]))
  const out = []
  for (const r of next ?? []) {
    const lang = String(r.lang ?? '')
    const key = String(r.key ?? r.object_key ?? '')
    if (!lang || !key) continue
    if (before.get(lang) !== key) out.push(lang)
  }
  return [...new Set(out)]
}

/** 在调用方事务里记维护人。表不存在（没跑迁移）时静默跳过，保存游戏照常成功。 */
export async function recordMaintainers(run, gameId, userId, langs) {
  if (!userId || !langs?.length) return
  try {
    await run(
      `INSERT INTO game_maintainers (game_id, lang, user_id) VALUES ${langs.map(() => '(?, ?, ?)').join(', ')}
       ON DUPLICATE KEY UPDATE updated_at = CURRENT_TIMESTAMP(3)`,
      langs.flatMap((lang) => [gameId, lang.slice(0, 16), String(userId)]),
    )
  } catch (error) {
    if (!MISSING.has(error?.code)) throw error
  }
}

/**
 * 按排行优先、最近游玩补齐的顺序合并玩家名单。纯函数，单独导出给测试。
 * @param {Array<{id: string}>} ranked  按排行排好的
 * @param {Array<{id: string}>} recent  按最近游玩排好的
 */
export function mergePlayerLists(ranked, recent, limit = PLAYER_AVATARS) {
  const seen = new Set()
  const out = []
  for (const row of [...ranked, ...recent]) {
    if (out.length >= limit) break
    if (!row?.id || seen.has(row.id)) continue
    seen.add(row.id)
    out.push(row)
  }
  return out
}

/**
 * 详情页「贡献者」数据。游戏不存在时返回 null。
 * @param {string} slug
 * @param {number} plays games.plays（去重游玩人数，含游客）
 */
export async function loadGameContributors(slug, plays = 0) {
  const game = await soft('读游戏', async () => (await query('SELECT id, submitted_by FROM games WHERE slug = ?', [slug]))[0], null)
    ?? await soft('读游戏', async () => (await query('SELECT id FROM games WHERE slug = ?', [slug]))[0], null)
  if (!game) return null
  const gameId = game.id
  const submitterId = game.submitted_by ? String(game.submitted_by) : ''

  const [submitterRows, maintainerRows, rankedRows, recentRows] = await Promise.all([
    submitterId
      ? soft('读发布人', () => query("SELECT id, nickname, avatar FROM users WHERE id = ? AND status = 'active'", [submitterId]), [])
      : [],
    soft('读维护人', () => query(
      `SELECT u.id, u.nickname, u.avatar, GROUP_CONCAT(m.lang ORDER BY m.lang SEPARATOR ',') AS langs, MAX(m.updated_at) AS last_at
         FROM game_maintainers m JOIN users u ON u.id = m.user_id AND u.status = 'active'
        WHERE m.game_id = ?
        GROUP BY u.id, u.nickname, u.avatar
        ORDER BY last_at DESC, u.id
        LIMIT ${MAX_MAINTAINERS + 1}`,
      [gameId],
    ), []),
    // 每人取所有 ROM 版本里的最高分；同分先到先得（MIN(updated_at)）
    soft('读排行', () => query(
      `SELECT u.id, u.nickname, u.avatar
         FROM (SELECT user_id, MAX(score) AS best, MIN(updated_at) AS at
                 FROM nes_score_entries WHERE game_id = ? GROUP BY user_id
                ORDER BY best DESC, at ASC LIMIT ${PLAYER_AVATARS * 2}) s
         JOIN users u ON u.id = s.user_id AND u.status = 'active'
        ORDER BY s.best DESC, s.at ASC`,
      [gameId],
    ), []),
    soft('读玩家', () => query(
      `SELECT u.id, u.nickname, u.avatar
         FROM game_players p JOIN users u ON u.id = p.user_id AND u.status = 'active'
        WHERE p.game_id = ?
        ORDER BY p.last_played_at DESC
        LIMIT ${PLAYER_AVATARS * 2}`,
      [gameId],
    ), []),
  ])

  const submitter = submitterRows[0] ? person(submitterRows[0]) : null
  const maintainersAll = maintainerRows.filter((r) => String(r.id) !== submitterId)
  const maintainers = maintainersAll.slice(0, MAX_MAINTAINERS).map((r) => ({
    ...person(r),
    langs: String(r.langs || '').split(',').filter(Boolean),
  }))
  const top = mergePlayerLists(rankedRows, recentRows).map(person)
  // 总人数：去重游玩数含游客；但名单里的人一定玩过，计数有缓存延迟时不能比头像还少
  const total = Math.max(Number(plays) || 0, top.length)

  return {
    submitter,
    maintainers,
    players: {
      total,
      /** 头像是不是按分数排行取的（前端据此写「排行」还是「最近」） */
      ranked: rankedRows.length > 0,
      top,
    },
  }
}
