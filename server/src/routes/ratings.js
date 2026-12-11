/**
 * 游戏评价：每个身份一票，只分好评 / 差评；必须绑定游戏评论，页面百分比按有效评论数计算。
 *
 * 为什么匿名也能评：不要求访客先注册，但游客评论与评分都先进入审核队列。
 * anon_id 让玩家改自己的评价，真实 IP 与速率限制负责防刷；通过审核后匿名票按一人计入比例。
 *
 * ⚠️ 匿名身份是**两层**的，缺一不可：
 *   - anon_id：浏览器本地长期保存的随机串。它的作用是让同一个人**能改自己的票**，
 *     不是防刷 —— 前端存的东西，清一下就换一个。
 *   - anon_ip：真正的去重底线，一个 IP 对一款游戏只留一张匿名票。
 *     ⚠️ 它**只防刷、不认人**（2026-11-17）：以前 anon_id 对不上时按 IP 认领原来那一行，
 *     结果同一出口 IP 下的第二个人能直接改掉第一个人的票、还会在 GET 里看到别人的选择当成自己的。
 *     现在同 IP 已有别人的匿名票时，第二个人的匿名提交回 409（ratings-repo.js 的 RatingIpTakenError）。
 *
 * 副作用是同一个出口 IP 下的第二个人匿名评不了（家庭、宿舍、公司）。
 * 这是明知的取舍：IP 限制是防刷底线，避免伪造 anon_id 无限灌票。
 * 真在意自己那一票的人登录即可 —— 登录票只按 user_id 去重，完全不看 IP。
 *
 * ⚠️ 拿不到真实客户端 IP 时（反代没透传，见 rateLimit.js 的 isMeaningfulIp），
 * anon_ip 必须写 NULL 而不是那个塌缩后的地址 —— 否则全站所有匿名访客都会被认成同一个人，
 * 表现是「第二个人开始谁都投不了票，只能改掉别人的」。UNIQUE 允许多个 NULL，正好合用。
 */
import { Router } from 'express'
import { query, queryOne } from '../db.js'
import { optionalUser } from '../auth.js'
import { take, clientKey, isMeaningfulIp } from '../rateLimit.js'
import { ratingStats, findRating, removeRating } from '../ratings-repo.js'

export const ratingsRouter = Router()

/** anon_id 是前端生成的 32 位随机串（对齐 game_ratings.anon_id 的 CHAR(32)） */
const ANON_ID_RE = /^[A-Za-z0-9]{32}$/

/** 只在 IP 能区分访客时才拿来当身份，否则一律 null（见文件头的警告） */
function anonIpOf(req) {
  const ip = clientKey(req)
  return isMeaningfulIp(ip) ? String(ip).slice(0, 45) : null
}

/** 取请求里的 anon_id：body 优先（POST），其次 query（GET）。不合法一律当没有 */
function anonIdOf(req) {
  const raw = String(req.body?.anonId ?? req.query?.anonId ?? '').trim()
  return ANON_ID_RE.test(raw) ? raw : null
}

/**
 * 封禁账号一律挡掉，不是当成「未登录」放过去。
 *
 * optionalUser 和 requireUser 不同 —— 它不看 status，被封的号手里那张令牌到期之前
 * 仍然解得开。当成匿名放行的话，封号仍能借匿名入口投票；
 * 明确回 403 才和评论那边的行为一致。
 */
function refuseIfBanned(req, res) {
  if (req.user?.status === 'banned') {
    res.status(403).json({ error: '账号已被封禁' })
    return true
  }
  return false
}

/** 按 slug 找游戏。隐藏的游戏也允许投票 —— 隐藏只影响列表曝光，不影响已经拿到链接的人 */
async function gameBySlug(slug) {
  if (!slug) return null
  return (await queryOne('SELECT id FROM games WHERE slug = ?', [slug])) ?? null
}

/** 把一行明细变成对外的 mine 形状 */
function mineOf(row) {
  if (!row) return null
  const vote = Number(row.vote) === 1 ? 'good' : 'bad'
  return {
    vote,
    score: vote === 'good' ? 5 : 1,
    weight: Number(row.weight),
    anonymous: row.user_id == null,
    // 新评分必须挂在一条已公开的游戏评论上；游客待审、被隐藏或已删除时不能计入有效评分。
    pendingReview: !row.review_comment_id || Number(row.review_pending) !== 0 || Number(row.review_hidden) !== 0 || Boolean(row.review_deleted_at),
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at ?? null,
  }
}

/** 用户标签只统计已公开、未隐藏、未删除的游戏评论；游客待审标签不提前泄露。 */
async function gameTags(gameId) {
  return query(
    `SELECT game_tag AS tag, COUNT(*) AS tag_count
       FROM game_comments
      WHERE game_id = ? AND game_tag IS NOT NULL AND pending_review = 0 AND hidden = 0 AND deleted_at IS NULL
      GROUP BY game_tag
      ORDER BY tag_count DESC, game_tag ASC
      LIMIT 40`,
    [gameId],
  ).then((rows) => rows.map((row) => ({ tag: String(row.tag), count: Number(row.tag_count) || 0 })))
}

async function ratingResponse(gameId, mine) {
  const [stats, tags] = await Promise.all([ratingStats(gameId), gameTags(gameId)])
  return { ...stats, tags, mine: mineOf(mine) }
}

/**
 * 汇总：GET /api/ratings?game=<slug>&anonId=<32位>
 *
 * 回的好评率 / 票数是**按明细现算**的，不读 games 上那三列缓存 ——
 * 详情页上的数字必须永远是对的，列表排序才用得起缓存列。
 */
ratingsRouter.get('/', optionalUser, async (req, res, next) => {
  try {
    const slug = typeof req.query.game === 'string' ? req.query.game.trim() : ''
    if (!slug) return res.status(400).json({ error: '缺少 game 参数' })
    const game = await gameBySlug(slug)
    if (!game) return res.status(404).json({ error: '游戏不存在' })

    const identity = { userId: req.user?.id ?? null, anonId: anonIdOf(req), anonIp: anonIpOf(req) }
    // 完全没身份（未登录且没带 anon_id、IP 也不可信）时不查 mine，省一次查询。
    // 汇总与「我的票」只依赖 game.id，并行查（每个详情页都会请求这条）
    const [stats, mine] = await Promise.all([
      ratingResponse(game.id, null),
      identity.userId || identity.anonId ? findRating(query, game.id, identity) : null,
    ])
    res.json({ ...stats, mine: mineOf(mine) })
  } catch (e) {
    next(e)
  }
})

/**
 * 不再接受脱离评论的单独评分。
 * 新评分由 POST /api/comments 连同评论正文在一个事务内写入，避免先有分、后补评论期间
 * 分数已经进入公开统计；游客评论通过后台审核时，关联评分才一起生效。
 */
ratingsRouter.post('/', optionalUser, async (req, res, next) => {
  try {
    if (refuseIfBanned(req, res)) return
    res.status(400).json({ error: '评分必须和游戏评论一起提交' })
  } catch (e) {
    next(e)
  }
})

/**
 * 撤销自己的评价：DELETE /api/ratings?game=<slug>&anonId=<32位>
 *
 * 评分和评论成对存在，所以撤分时会同时软删除关联评论，避免留下没有评分的评价正文。
 */
ratingsRouter.delete('/', optionalUser, async (req, res, next) => {
  try {
    if (refuseIfBanned(req, res)) return
    const slug = typeof req.query.game === 'string' ? req.query.game.trim() : ''
    if (!slug) return res.status(400).json({ error: '缺少 game 参数' })
    const game = await gameBySlug(slug)
    if (!game) return res.status(404).json({ error: '游戏不存在' })

    const identity = { userId: req.user?.id ?? null, anonId: anonIdOf(req), anonIp: anonIpOf(req) }
    if (!identity.userId && !identity.anonId) return res.status(400).json({ error: '缺少 anonId' })
    // 撤票每次都是一个事务 + 聚合重算，以前完全没限流
    const gate = take(`rating:delete:${identity.userId || identity.anonIp || identity.anonId}`, 20, 60_000)
    if (!gate.ok) return res.status(429).json({ error: '操作太频繁，请稍后再试', retryAfter: gate.retryAfter })

    await removeRating({ gameId: game.id, ...identity })

    res.json(await ratingResponse(game.id, null))
  } catch (e) {
    next(e)
  }
})
