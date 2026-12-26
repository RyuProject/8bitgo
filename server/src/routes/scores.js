import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Router } from 'express'
import { query, queryOne } from '../db.js'
import { optionalUser, requireAbility, requireUser } from '../auth.js'
import { take, takeAnonymous } from '../rateLimit.js'
import { avatarForShow } from '../../../shared/avatar.js'
import { parseCommentScore, upsertScoreEntry } from '../score-entries.js'
import { gameTitlesForUsers } from '../game-titles.js'
import {
  SCORE_PLATFORMS,
  isScoreSha256,
  normalizeScoreProfile,
  parseSubmittedScore,
  powerOfTen,
  scoreEncodingDigits,
  selectScoreProfile,
  serializeScoreProfile,
} from '../../../shared/score-profile.js'

/**
 * 分数排行榜（NES / SNES / GBA / 街机）。
 *
 * 分数布局（读哪几个字节、怎么解码）有两个来源：
 *   1. 后台「分数识别」工作台保存进 game_score_profiles 的行 —— 保存即生效，不用改代码发版；
 *   2. shared/score-profiles.json 里随代码发布的内置布局（只放实机核对过的少数几款）。
 * 数据库优先：管理员纠正了内置布局时，不必等下一次部署。
 *
 * 布局和榜单一起下发给浏览器：浏览器按它从内存里读分，玩家提交的是自己读到的数，
 * 所以这是社区榜，不是防作弊的认证榜（要认证得在服务端重放输入）。
 */

const builtinFile = fileURLToPath(new URL('../../../shared/score-profiles.json', import.meta.url))
const BUILTIN_PROFILES = JSON.parse(readFileSync(builtinFile, 'utf8'))

/** 「这款游戏有没有分数配置」每开一局都会问一次；进程内缓存一分钟，后台改动时立即清掉。 */
const CONFIGURED_TTL_MS = 60_000
const configuredCache = new Map()

export const scoresRouter = Router()
export const adminScoresRouter = Router()

function safeDate(value) {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function slugParam(req) {
  return String(req.params.gameSlug ?? '').trim().slice(0, 160)
}

async function scoreGame(gameSlug) {
  if (!gameSlug) return null
  const game = await queryOne(
    'SELECT id, slug, platform FROM games WHERE slug = ? AND hidden = 0 LIMIT 1',
    [gameSlug],
  )
  return game && SCORE_PLATFORMS.includes(game.platform) ? game : null
}

function parseJsonColumn(value) {
  if (value && typeof value === 'object' && !Buffer.isBuffer(value)) return value
  try {
    return JSON.parse(Buffer.isBuffer(value) ? value.toString('utf8') : String(value))
  } catch {
    return null
  }
}

/**
 * 数据库行 → 标准布局。slug / 平台 / ROM 指纹一律以行和游戏为准，不信 JSON 里写的：
 * 游戏改了 slug 或平台后，旧 JSON 里的值会对不上，但这一行仍然属于这款游戏。
 */
function storedProfile(row, game) {
  const raw = parseJsonColumn(row.profile)
  if (!raw || typeof raw !== 'object') return null
  return normalizeScoreProfile({
    ...raw,
    gameSlug: game.slug,
    platform: game.platform,
    romSha256: row.rom_sha256 ? row.rom_sha256 : null,
  })
}

let warnedMissingTable = false

/**
 * 部署时漏跑迁移不能把内置布局（超级马力欧）也一起拖成 500：缺表按「后台没配过」处理，打一行提示。
 * 后台保存仍会报错，那里必须让管理员知道要跑迁移。
 */
async function withoutMissingTable(run, fallback) {
  try {
    return await run()
  } catch (error) {
    if (error?.code !== 'ER_NO_SUCH_TABLE') throw error
    if (!warnedMissingTable) {
      warnedMissingTable = true
      console.warn('[scores] game_score_profiles 表不存在，只用内置布局；请执行 cd server && npm run migrate')
    }
    return fallback
  }
}

function storedProfiles(game) {
  return withoutMissingTable(() => query(
    'SELECT rom_sha256, profile, updated_by, updated_at FROM game_score_profiles WHERE game_id = ? ORDER BY id ASC',
    [game.id],
  ), [])
}

function builtinFor(game, builtin = BUILTIN_PROFILES) {
  return builtin.filter((raw) => raw?.gameSlug === game.slug)
    .map((raw) => normalizeScoreProfile(raw))
    .filter((profile) => profile && profile.platform === game.platform)
}

/**
 * 数据库确切指纹 → 数据库通用 → 内置确切指纹 → 内置通用。
 * 数据库里只要有一行能用就不看内置：管理员改过的地址必须压过代码里旧的那份。
 */
export function pickProfile(rows, game, romSha256, builtin = BUILTIN_PROFILES) {
  const stored = rows.map((row) => storedProfile(row, game)).filter(Boolean)
  const options = { gameSlug: game.slug, platform: game.platform, romSha256 }
  return selectScoreProfile(stored, options) ?? selectScoreProfile(builtinFor(game, builtin), options)
}

async function resolveProfile(game, romSha256) {
  return pickProfile(await storedProfiles(game), game, romSha256)
}

async function isConfigured(game) {
  const cached = configuredCache.get(game.id)
  if (cached && cached.expires > Date.now()) return cached.value
  let value = builtinFor(game).length > 0
  if (!value) {
    const row = await withoutMissingTable(() => queryOne('SELECT 1 AS ok FROM game_score_profiles WHERE game_id = ? LIMIT 1', [game.id]), null)
    value = Boolean(row)
  }
  configuredCache.set(game.id, { value, expires: Date.now() + CONFIGURED_TTL_MS })
  return value
}

/**
 * 粗筛明显不可能的提交：位数超出布局能表示的范围、或者不是固定倍率的整数倍。
 * 挡不住有意作弊（本来就是社区榜），但能挡住读错地址、篡改请求时的离谱数字。
 */
export function scoreFitsProfile(value, profile) {
  let big
  try {
    big = BigInt(value)
  } catch {
    return false
  }
  if (big < 0n) return false
  const multiplier = BigInt(profile.scoreMultiplier)
  if (multiplier > 1n && big % multiplier !== 0n) return false
  const width = profile.byteOffsets.length
  const encodedDigits = scoreEncodingDigits(profile.encoding, width)
  let maxDigits
  if (encodedDigits !== null) {
    maxDigits = encodedDigits + (powerOfTen(profile.scoreMultiplier) ?? String(profile.scoreMultiplier).length)
  } else {
    // 二进制：width 字节的最大值 × 倍率
    const max = ((1n << BigInt(width * 8)) - 1n) * multiplier
    return big <= max
  }
  return value.replace(/^0+(?=\d)/, '').length <= maxDigits
}

async function rankingFor(gameId, romSha256, userId = null) {
  const entries = await query(
    `SELECT e.id, e.user_id, e.score, e.score_display, e.updated_at,
            COALESCE(NULLIF(u.nickname, ''), 'Player') AS nickname, u.avatar
       FROM nes_score_entries e
       JOIN users u ON u.id = e.user_id
      WHERE e.game_id = ? AND e.rom_sha256 = ?
      ORDER BY e.score DESC, e.id ASC
      LIMIT 20`,
    [gameId, romSha256],
  )
  let mine = null
  if (userId) {
    const row = await queryOne(
      `SELECT id, score, score_display, updated_at
         FROM nes_score_entries
        WHERE game_id = ? AND rom_sha256 = ? AND user_id = ?
        LIMIT 1`,
      [gameId, romSha256, userId],
    )
    if (row) {
      const place = await queryOne(
        `SELECT COUNT(*) + 1 AS place
           FROM nes_score_entries
          WHERE game_id = ? AND rom_sha256 = ?
            AND (score > ? OR (score = ? AND id < ?))`,
        [gameId, romSha256, row.score, row.score, row.id],
      )
      mine = {
        place: Number(place?.place || 1),
        score: String(row.score_display),
        updatedAt: safeDate(row.updated_at),
      }
    }
  }
  return {
    entries: entries.map((row, index) => ({
      place: index + 1,
      nickname: String(row.nickname),
      avatar: avatarForShow(row.avatar),
      score: String(row.score_display),
      updatedAt: safeDate(row.updated_at),
      mine: Boolean(userId && row.user_id === userId),
    })),
    mine,
  }
}

/**
 * 首页和排行榜页展示有效识别布局对应的 ROM 榜；已有真实成绩的榜排在前面，空榜也保留占位。
 * 每个 ROM 指纹独立排名；同一款游戏有多个版本时，优先选有效榜人数最多的一版，避免混榜。
 */
export async function listPublicScoreBoards({ platforms, gameSlugs, limit = 4 } = {}) {
  const visiblePlatforms = SCORE_PLATFORMS.filter((platform) =>
    !Array.isArray(platforms) || platforms.includes(platform),
  )
  if (!visiblePlatforms.length || (Array.isArray(gameSlugs) && !gameSlugs.length)) return []

  const where = [`g.hidden = 0`, `g.platform IN (${visiblePlatforms.map(() => '?').join(', ')})`]
  const params = [...visiblePlatforms]
  if (Array.isArray(gameSlugs)) {
    where.push(`g.slug IN (${gameSlugs.map(() => '?').join(', ')})`)
    params.push(...gameSlugs.map(String))
  }

  const builtInSlugs = [...new Set(BUILTIN_PROFILES
    .filter((profile) => visiblePlatforms.includes(profile?.platform))
    .map((profile) => String(profile?.gameSlug ?? '').trim())
    .filter(Boolean))]
  const builtInClause = builtInSlugs.length
    ? ` OR g.slug IN (${builtInSlugs.map(() => '?').join(', ')})`
    : ''

  let configuredRows = []
  try {
    configuredRows = await query(
      `SELECT g.id AS game_id, g.slug, g.platform,
              p.rom_sha256, p.profile, p.updated_at AS profile_updated_at
         FROM games g
         LEFT JOIN game_score_profiles p ON p.game_id = g.id
        WHERE ${where.join(' AND ')}
          AND (p.game_id IS NOT NULL${builtInClause})
        ORDER BY p.updated_at DESC, g.id ASC`,
      [...params, ...builtInSlugs],
    )
  } catch (error) {
    if (error?.code !== 'ER_NO_SUCH_TABLE') throw error
    if (!builtInSlugs.length) return []
    // 可选的后台配置表缺失时，仍允许随代码发布的内置识别配置展示。
    configuredRows = await query(
      `SELECT g.id AS game_id, g.slug, g.platform,
              NULL AS rom_sha256, NULL AS profile, NULL AS profile_updated_at
         FROM games g
        WHERE ${where.join(' AND ')}
          AND g.slug IN (${builtInSlugs.map(() => '?').join(', ')})
        ORDER BY g.id ASC`,
      [...params, ...builtInSlugs],
    )
  }

  const rowsByGame = new Map()
  for (const row of configuredRows) {
    const key = String(row.game_id)
    if (!rowsByGame.has(key)) rowsByGame.set(key, { game: { id: row.game_id, slug: row.slug, platform: row.platform }, rows: [] })
    if (row.profile) rowsByGame.get(key).rows.push(row)
  }

  // 配置有效才公开展示；精确 ROM 榜保留其指纹，通用布局则等玩家提交后按实际 ROM 分榜。
  const eligibleByGame = new Map()
  for (const { game, rows } of rowsByGame.values()) {
    const roms = new Set()
    for (const row of rows) {
      const romSha256 = String(row.rom_sha256 || '').trim().toLowerCase() || null
      if (pickProfile(rows, game, romSha256)) roms.add(romSha256)
    }
    for (const profile of builtinFor(game)) {
      if (pickProfile(rows, game, profile.romSha256)) roms.add(profile.romSha256)
    }
    if (roms.size) {
      eligibleByGame.set(String(game.id), {
        ...game,
        rows,
        roms,
        updatedAt: Math.max(0, ...rows.map((row) => new Date(row.profile_updated_at || 0).getTime()).filter(Number.isFinite)),
      })
    }
  }
  if (!eligibleByGame.size) return []

  let scoreCandidates = []
  try {
    scoreCandidates = await query(
      `SELECT e.game_id, g.slug, g.platform, e.rom_sha256,
              COUNT(*) AS entry_count, MAX(e.updated_at) AS last_score_at
         FROM nes_score_entries e
         JOIN games g ON g.id = e.game_id
        WHERE ${where.join(' AND ')}
          AND e.game_id IN (${[...eligibleByGame.keys()].map(() => '?').join(', ')})
        GROUP BY e.game_id, g.slug, g.platform, e.rom_sha256
        ORDER BY entry_count DESC, last_score_at DESC, e.game_id ASC
        LIMIT 400`,
      [...params, ...eligibleByGame.keys()],
    )
  } catch (error) {
    if (error?.code !== 'ER_NO_SUCH_TABLE') throw error
  }

  // 榜上有人时优先展示人数最多的有效 ROM 榜；无成绩的游戏随后按配置更新时间补齐。
  const selectedByGame = new Map()
  for (const row of scoreCandidates) {
    const romSha256 = String(row.rom_sha256 || '').toLowerCase()
    if (!isScoreSha256(romSha256)) continue
    const configured = eligibleByGame.get(String(row.game_id))
    if (!configured || !pickProfile(configured.rows, configured, romSha256)) continue
    if (!selectedByGame.has(String(row.game_id))) {
      selectedByGame.set(String(row.game_id), { ...configured, romSha256, entryCount: Number(row.entry_count) || 0 })
    }
  }
  const emptyBoards = [...eligibleByGame.values()]
    .filter((game) => !selectedByGame.has(String(game.id)))
    .sort((a, b) => b.updatedAt - a.updatedAt || String(a.slug).localeCompare(String(b.slug)))
  for (const game of emptyBoards) {
    const romSha256 = [...game.roms].find(Boolean) ?? null
    selectedByGame.set(String(game.id), { ...game, romSha256, entryCount: 0 })
  }

  const size = Math.max(1, Math.min(20, Math.trunc(Number(limit) || 4)))
  const selected = [...selectedByGame.values()].slice(0, size)
  if (!selected.length) return []

  const rankedGames = selected.filter((game) => game.romSha256)
  let rankingRows = []
  if (rankedGames.length) {
    rankingRows = await query(
      `SELECT ranked.game_id, ranked.rom_sha256, ranked.place, ranked.nickname,
              ranked.avatar, ranked.score_display, ranked.updated_at
         FROM (
           SELECT e.game_id, e.rom_sha256,
                  ROW_NUMBER() OVER (PARTITION BY e.game_id, e.rom_sha256 ORDER BY e.score DESC, e.id ASC) AS place,
                  COALESCE(NULLIF(u.nickname, ''), 'Player') AS nickname,
                  u.avatar, e.score_display, e.updated_at
             FROM nes_score_entries e
             JOIN users u ON u.id = e.user_id
            WHERE ${rankedGames.map(() => '(e.game_id = ? AND e.rom_sha256 = ?)').join(' OR ')}
         ) ranked
        WHERE ranked.place <= 3
        ORDER BY ranked.game_id ASC, ranked.rom_sha256 ASC, ranked.place ASC`,
      rankedGames.flatMap((game) => [game.id, game.romSha256]),
    )
  }
  const entriesByBoard = new Map()
  for (const row of rankingRows) {
    const key = `${row.game_id}:${row.rom_sha256}`
    if (!entriesByBoard.has(key)) entriesByBoard.set(key, [])
    entriesByBoard.get(key).push({
      place: Number(row.place),
      nickname: String(row.nickname),
      avatar: avatarForShow(row.avatar),
      score: String(row.score_display),
      updatedAt: safeDate(row.updated_at),
      mine: false,
    })
  }

  return selected.map((game) => ({
    gameId: game.id,
    gameSlug: game.slug,
    entries: game.romSha256 ? entriesByBoard.get(`${game.id}:${game.romSha256}`) ?? [] : [],
  }))
}

function unsupported(reason) {
  return { supported: false, reason, profile: null, layout: null, entries: [], mine: null }
}

// 评论区按可见作者批量刷新称号，避免每条评论单独请求。
scoresRouter.get('/titles/batch', async (req, res, next) => {
  try {
    const gate = takeAnonymous(req, 'score-titles', { perIp: 180, global: 6000 })
    if (!gate.ok) return res.status(429).json({ error: '请求太频繁，请稍后再试', retryAfter: gate.retryAfter })
    const ids = String(req.query.users ?? '').split(',').filter((id) => /^[A-Za-z0-9_-]{1,40}$/.test(id))
    if (ids.length > 100) return res.status(400).json({ error: '用户数量过多' })
    const titles = await gameTitlesForUsers(query, ids)
    return res.json({ titles: Object.fromEntries(titles) })
  } catch (error) {
    return next(error)
  }
})

/**
 * 不带 romSha256：只回答「这款游戏有没有分数配置」，播放器据此决定画不画奖杯，不用先哈希 ROM。
 * 带 romSha256：返回该 ROM 版本的布局 + 榜单。成绩按玩家实际 ROM 指纹分榜（同一游戏不同语言版
 * 分开排），即使布局是「所有版本通用」的那一份。
 */
scoresRouter.get('/:gameSlug', optionalUser, async (req, res, next) => {
  try {
    const gate = takeAnonymous(req, 'score-read', { perIp: 180, global: 6000 })
    if (!gate.ok) return res.status(429).json({ error: '请求太频繁，请稍后再试', retryAfter: gate.retryAfter })
    const game = await scoreGame(slugParam(req))
    const rawHash = req.query.romSha256
    if (rawHash === undefined) {
      return res.json({ configured: game ? await isConfigured(game) : false })
    }
    if (!game) return res.json(unsupported('unknown-game'))
    const romSha256 = String(rawHash).trim().toLowerCase()
    if (!isScoreSha256(romSha256)) return res.json(unsupported('bad-rom-hash'))
    const profile = await resolveProfile(game, romSha256)
    if (!profile) return res.json(unsupported('unconfigured'))
    const ranking = await rankingFor(game.id, romSha256, req.user?.id ?? null)
    return res.json({ supported: true, profile: profile.version, layout: serializeScoreProfile(profile), ...ranking })
  } catch (error) {
    return next(error)
  }
})

/**
 * 评论携带的读数须匹配当前游戏与 ROM 的布局。无法识别的值不能进入评论快照或榜单。
 * 返回归一化后的十进制字符串，避免大分数经过 JS Number 丢失精度。
 */
export async function resolveCommentScore(gameSlug, raw) {
  const parsed = parseCommentScore(raw)
  if (!parsed) return null
  const { romSha256, score } = parsed
  const game = await scoreGame(gameSlug)
  if (!game) return null
  const profile = await resolveProfile(game, romSha256)
  if (!profile || !scoreFitsProfile(score.value, profile)) return null
  return { gameId: game.id, romSha256, score }
}

/** 每个登录用户对每个 ROM 版本只保留个人最高分。 */
scoresRouter.post('/:gameSlug', requireUser, async (req, res, next) => {
  try {
    const userId = req.user.id
    const game = await scoreGame(slugParam(req))
    if (!game) return res.status(404).json({ error: '游戏不存在或不支持分数榜' })
    const romSha256 = String(req.body?.romSha256 ?? '').trim().toLowerCase()
    if (!isScoreSha256(romSha256)) return res.status(400).json({ error: 'ROM 指纹无效' })
    const profile = await resolveProfile(game, romSha256)
    if (!profile) return res.status(409).json({ error: '这个 ROM 版本还没有配置分数识别' })
    const score = parseSubmittedScore(req.body?.score)
    if (!score || !scoreFitsProfile(score.value, profile)) return res.status(400).json({ error: '分数格式无效' })

    const perUser = take(`score:user:${userId}`, 20, 60_000)
    if (!perUser.ok) return res.status(429).json({ error: '提交太频繁，请稍后再试', retryAfter: perUser.retryAfter })
    const perAddress = takeAnonymous(req, 'score-submit', { perIp: 60, global: 6000 })
    if (!perAddress.ok) return res.status(429).json({ error: '提交太频繁，请稍后再试', retryAfter: perAddress.retryAfter })

    await upsertScoreEntry(query, { gameId: game.id, romSha256, userId, score })
    const ranking = await rankingFor(game.id, romSha256, userId)
    return res.json({ success: true, supported: true, profile: profile.version, layout: serializeScoreProfile(profile), ...ranking })
  } catch (error) {
    return next(error)
  }
})

// ── 后台：分数布局的增删查 ─────────────────────────────────────────────
// 布局决定公开榜单读哪块内存，所以只给管理员（content:edit），志愿者不行。
adminScoresRouter.use(optionalUser, requireAbility('content:edit'))

async function adminView(game) {
  const rows = await storedProfiles(game)
  const entries = await query(
    'SELECT rom_sha256, COUNT(*) AS n FROM nes_score_entries WHERE game_id = ? GROUP BY rom_sha256',
    [game.id],
  )
  return {
    game: { slug: game.slug, platform: game.platform },
    profiles: rows.map((row) => {
      const profile = storedProfile(row, game)
      return {
        romSha256: row.rom_sha256 || null,
        valid: Boolean(profile),
        profile: profile ? serializeScoreProfile(profile) : parseJsonColumn(row.profile),
        updatedBy: row.updated_by ?? null,
        updatedAt: safeDate(row.updated_at),
      }
    }),
    builtin: builtinFor(game).map((profile) => serializeScoreProfile(profile)),
    entryCounts: entries.map((row) => ({ romSha256: row.rom_sha256, count: Number(row.n) })),
  }
}

async function adminGame(req, res) {
  const gameSlug = slugParam(req)
  const game = gameSlug
    ? await queryOne('SELECT id, slug, platform FROM games WHERE slug = ? LIMIT 1', [gameSlug])
    : null
  if (!game) {
    res.status(404).json({ error: '游戏不存在（新游戏先保存一次再配置分数）' })
    return null
  }
  if (!SCORE_PLATFORMS.includes(game.platform)) {
    res.status(400).json({ error: `分数识别只支持 ${SCORE_PLATFORMS.join(' / ')}` })
    return null
  }
  return game
}

adminScoresRouter.get('/:gameSlug', async (req, res, next) => {
  try {
    const game = await adminGame(req, res)
    if (!game) return
    return res.json(await adminView(game))
  } catch (error) {
    return next(error)
  }
})

/**
 * 保存（同一游戏 + 同一 ROM 指纹覆盖旧的）。romSha256 为 null = 所有 ROM 版本通用。
 * clearEntries：换了地址时把这份布局下已有的成绩清掉 —— 之前那些是按旧地址读出来的。
 */
adminScoresRouter.put('/:gameSlug', async (req, res, next) => {
  try {
    const game = await adminGame(req, res)
    if (!game) return
    const raw = req.body?.profile
    if (!raw || typeof raw !== 'object') return res.status(400).json({ error: '缺少 profile' })
    const profile = normalizeScoreProfile({ ...raw, gameSlug: game.slug, platform: game.platform })
    if (!profile) return res.status(400).json({ error: '分数布局无效（地址、编码、区域或倍率不合法）' })
    const romKey = profile.romSha256 ?? ''
    const updatedBy = req.user?.id ? String(req.user.id).slice(0, 40) : (req.staffRole ? String(req.staffRole).slice(0, 40) : null)
    await query(
      `INSERT INTO game_score_profiles (game_id, rom_sha256, profile, updated_by)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE profile = VALUES(profile), updated_by = VALUES(updated_by)`,
      [game.id, romKey, JSON.stringify(serializeScoreProfile(profile)), updatedBy],
    )
    if (req.body?.clearEntries === true) {
      if (romKey) await query('DELETE FROM nes_score_entries WHERE game_id = ? AND rom_sha256 = ?', [game.id, romKey])
      else await query('DELETE FROM nes_score_entries WHERE game_id = ?', [game.id])
    }
    configuredCache.delete(game.id)
    return res.json(await adminView(game))
  } catch (error) {
    if (error?.code === 'ER_NO_SUCH_TABLE') {
      return res.status(503).json({ error: '数据库还没有分数布局表，请先执行 cd server && npm run migrate' })
    }
    return next(error)
  }
})

adminScoresRouter.delete('/:gameSlug', async (req, res, next) => {
  try {
    const game = await adminGame(req, res)
    if (!game) return
    const rawHash = String(req.query.romSha256 ?? '').trim().toLowerCase()
    if (rawHash && !isScoreSha256(rawHash)) return res.status(400).json({ error: 'ROM 指纹无效' })
    await query('DELETE FROM game_score_profiles WHERE game_id = ? AND rom_sha256 = ?', [game.id, rawHash])
    configuredCache.delete(game.id)
    return res.json(await adminView(game))
  } catch (error) {
    return next(error)
  }
})
