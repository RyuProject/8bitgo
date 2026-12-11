/**
 * 好评 / 差评投票的读写与聚合维护。
 *
 * 为什么单独一个文件、而不是全塞进 routes/ratings.js：
 * `games` 上那三列聚合（rating_sum / rating_weight / rating_count）不只在「有人投票」时
 * 会变 —— **删账号**也会让它变。users 是 game_ratings 的外键父表，删一个用户，
 * 他投过的票被数据库级联清掉，而聚合列不会自己跟着降。删号的代码在 routes/me.js 和
 * routes/users.js，让它们去 import 一个评分路由文件很别扭，所以把重算抽在这里。
 *
 * 聚合是**全量重算**，不是加减增量。增量看起来更快，但只要有任何一条明细是绕过
 * 应用层消失的（外键级联、后台直接删库、导入脚本），增量就会永久跑偏且没人发现 ——
 * 投票这种「看着不太对但不报错」的数据，一旦偏了根本回不去。
 * 全量重算走的是 (game_id) 索引，一款游戏几千票也就是一次索引区间扫描，
 * 而且每次写入都顺手把这款游戏的数字修回正确值，是自愈的。
 */
import { query, withTransaction } from './db.js'

/** 保留登录票来源权重供历史诊断；展示比例与排序不再使用这项权重。 */
export const WEIGHT_USER = 1.0
/** 保留匿名票来源标记；匿名票仍按一票计入好评率。 */
export const WEIGHT_ANON = 0.5

/** 排序先验用 50% 中性好评率，避免少量单边票把冷门游戏顶到榜首。 */
function finiteEnv(name, fallback, min, max) {
  const raw = process.env[name]
  if (raw == null || raw.trim() === '') return fallback
  const parsed = Number(raw)
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback
}

export const PRIOR_WEIGHT = finiteEnv('RATING_PRIOR_WEIGHT', 10, 0.01, 1_000_000)
const legacyMean = process.env.RATING_PRIOR_MEAN == null ? null : finiteEnv('RATING_PRIOR_MEAN', 3.5, 1, 5)
export const PRIOR_MEAN = finiteEnv(
  'RATING_PRIOR_PERCENT',
  legacyMean == null ? 50 : ((legacyMean - 1) / 4) * 100,
  0,
  100,
)

/**
 * 排序用的贝叶斯好评率表达式（带 g. 前缀，和 games-repo.js 的 orderBy 对齐）。
 * 直接吃 games 上的聚合列，不 join 明细表 —— 列表页每次都 join 一张只会越来越大的
 * 表，是这三列冗余存在的全部理由。
 */
export const BAYES_SCORE_SQL =
  `(g.rating_sum + ${PRIOR_MEAN} * ${PRIOR_WEIGHT}) / (g.rating_weight + ${PRIOR_WEIGHT})`

/**
 * 一款游戏的投票明细汇总。好评率严格按人数计算；weight 只保留作历史来源诊断。
 */
export async function ratingStats(gameId) {
  const rows = await query(
    `SELECT r.vote, COUNT(*) AS n, SUM(r.weight) AS w
       FROM game_ratings r
       JOIN game_comments c ON c.id = r.review_comment_id
      WHERE r.game_id = ? AND c.pending_review = 0 AND c.hidden = 0 AND c.deleted_at IS NULL
      GROUP BY r.vote`,
    [gameId],
  )
  const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }
  let positiveCount = 0
  let negativeCount = 0
  let weight = 0
  for (const r of rows) {
    const vote = Number(r.vote)
    const n = Number(r.n) || 0
    const w = Number(r.w) || 0
    if (vote === 1) positiveCount = n
    else if (vote === 0) negativeCount = n
    weight += w
  }
  const count = positiveCount + negativeCount
  const positivePercent = count > 0 ? Math.round((positiveCount / count) * 100) : null
  // 老客户端仍可读 1–5 的二档兼容均值；新界面只展示 positivePercent。
  const average = positivePercent == null ? null : Math.round((1 + (positivePercent / 100) * 4) * 10) / 10
  distribution[1] = negativeCount
  distribution[5] = positiveCount
  return {
    average,
    count,
    weight: Math.round(weight * 10) / 10,
    positiveCount,
    negativeCount,
    positivePercent,
    distribution,
  }
}

/**
 * 把 games 上的三列聚合按明细重算。
 *
 * @param {Array<number|string>} gameIds 为空数组时直接返回，不发查询
 */
export async function recomputeGameRatings(gameIds) {
  const ids = [...new Set((gameIds ?? []).map(Number).filter(Number.isFinite))]
  if (!ids.length) return 0
  const r = await query(recomputeSql(ids.length), ids)
  return r?.affectedRows ?? 0
}

/**
 * 重算语句本体。抽成函数是因为**投票写入必须在同一个事务里重算** ——
 * 用 query() 会另开一条连接，读到的是事务外的旧明细，算出来的聚合正好差自己这一票。
 * 路由那边拿 withTransaction 给的 run 来跑它。
 */
export const recomputeSql = (n = 1) => `UPDATE games g SET
       g.rating_sum    = COALESCE((SELECT SUM(r.vote) FROM game_ratings r JOIN game_comments c ON c.id = r.review_comment_id WHERE r.game_id = g.id AND c.pending_review = 0 AND c.hidden = 0 AND c.deleted_at IS NULL), 0),
       g.rating_weight = COALESCE((SELECT COUNT(*) FROM game_ratings r JOIN game_comments c ON c.id = r.review_comment_id WHERE r.game_id = g.id AND c.pending_review = 0 AND c.hidden = 0 AND c.deleted_at IS NULL), 0),
       g.rating_count  = COALESCE((SELECT COUNT(*) FROM game_ratings r JOIN game_comments c ON c.id = r.review_comment_id WHERE r.game_id = g.id AND c.pending_review = 0 AND c.hidden = 0 AND c.deleted_at IS NULL), 0)
     WHERE g.id IN (${Array.from({ length: n }, () => '?').join(', ')})`

/**
 * 这个用户给哪些游戏投过票 —— **删号之前**调，把 id 收好，
 * 级联删完再拿这份 id 去 recomputeGameRatings()。顺序反了就什么都查不到了。
 */
export async function gamesRatedBy(userId) {
  const rows = await query('SELECT DISTINCT game_id FROM game_ratings WHERE user_id = ?', [userId])
  return rows.map((r) => Number(r.game_id))
}

/**
 * 找「某个身份在某款游戏上的那一票」。登录只认 user_id；匿名只认 anon_id。
 *
 * ⚠️ 2026-11-17 起**不再按 anon_ip 兜底认人**。以前同一出口 IP（家庭、宿舍、CGNAT）下的
 * 第二个访客会被当成第一个人：GET 时把 A 的票当成「我的票」显示给 B，提交时直接改掉
 * A 的票并把 anon_id 换成 B 的 —— 等于任何同网的人都能接管别人那一票。
 * IP 现在只用来防刷（见 applyRating 里的 RatingIpTakenError），不再当身份。
 * 第四个参数里的 anonIp 保留只是为了调用方不用改形状，这里刻意不用。
 *
 * @param {(sql: string, params: any[]) => Promise<any[]>} run 事务里传 withTransaction 的 run，事务外直接传 query
 * @param {boolean} lock 事务里要加 FOR UPDATE，否则并发提交会各自读到对方之前的明细
 */
export async function findRating(run, gameId, { userId, anonId }, lock = false) {
  const forUpdate = lock ? ' FOR UPDATE' : ''
  if (userId) {
    return (await run(`SELECT r.*, c.pending_review AS review_pending, c.hidden AS review_hidden, c.deleted_at AS review_deleted_at
                         FROM game_ratings r LEFT JOIN game_comments c ON c.id = r.review_comment_id
                        WHERE r.game_id = ? AND r.user_id = ?${forUpdate}`, [gameId, userId]))[0] ?? null
  }
  if (anonId) {
    return (await run(`SELECT r.*, c.pending_review AS review_pending, c.hidden AS review_hidden, c.deleted_at AS review_deleted_at
                         FROM game_ratings r LEFT JOIN game_comments c ON c.id = r.review_comment_id
                        WHERE r.game_id = ? AND r.anon_id = ?${forUpdate}`, [gameId, anonId]))[0] ?? null
  }
  return null
}

/**
 * 这个 IP 已经有别人（另一个 anon_id）的匿名票了。
 * 路由层翻成 409：同网的第二个人匿名评不了，登录即可（登录票不看 IP）。
 * 不能「顶掉」那一票，那是别人的；也不能另插一行，否则换 anon_id 就能无限刷票。
 */
export class RatingIpTakenError extends Error {
  constructor() {
    super('这个网络下已经有人匿名投过票了，登录后即可投票')
    this.name = 'RatingIpTakenError'
    this.code = 'RATING_IP_TAKEN'
  }
}

/**
 * 写入一条与评论绑定的评分，不碰聚合列 —— 事务和重算都由调用方管。
 *
 * 拆出来是为了能测：去重规则（谁顶掉谁、什么时候是新票）是这套东西里唯一有真实
 * 出错空间的部分，而它全是 SQL。抽成「收一个 run 就干活」的形状之后，
 * 回归测试可以拿一个内存 SQLite 当 run 直接跑**这段真代码**，
 * 不必在测试里再抄一遍同形的语句 —— 抄的那份和真身迟早会分叉。
 * 见 scripts/test-ratings.mjs。
 */
export async function applyRating(run, { gameId, userId = null, anonId = null, anonIp = null, vote, country = 'XX', reviewCommentId = null }) {
  if (!reviewCommentId) throw new Error('评分必须关联一条游戏评论')
  /**
   * 登录用户如果之前在同一个浏览器里匿名评过，把那张匿名票撤掉 ——
   * 不撤的话同一个人在同一款游戏上占着 1.0 + 0.5 两票。
   * 只按 anon_id 撤，**绝不按 anon_ip**：IP 是共用的，按 IP 撤等于顺手删掉室友的票。
   */
  if (userId && anonId) {
    await run('DELETE FROM game_ratings WHERE game_id = ? AND anon_id = ? AND user_id IS NULL', [gameId, anonId])
  }

  const existing = await findRating(run, gameId, { userId, anonId }, true)
  const weight = userId ? WEIGHT_USER : WEIGHT_ANON
  const score = vote === 1 ? 5 : 1

  /*
    匿名的**新**票：这个 IP 上已经有另一个 anon_id 的票时拒绝（IP 只防刷，不认人）。
    已经有自己那一票（按 anon_id 找到了）的人换到别的网络改票不受影响，走下面的「让出 IP」。
  */
  if (!userId && !existing && anonIp) {
    const other = (await run('SELECT id FROM game_ratings WHERE game_id = ? AND anon_ip = ? FOR UPDATE', [gameId, anonIp]))[0]
    if (other) throw new RatingIpTakenError()
  }

  /**
   * 匿名票要换 IP 之前，先把这个 IP 从**别人**那一行上摘掉。
   *
   * 不做这一步会撞 uniq_rating_ip，而且是个死循环：某人在家评过一次（anon_id=A、IP=甲），
   * 换到咖啡馆再改票，而这家咖啡馆的 IP（乙）上已经有另一行匿名票。
   * 我们按 anon_id 找到的是他自己那行，把它的 anon_ip 改成乙 —— 正好和那一行撞。
   * 用户看到的是「投票提交失败」，而且重试多少次都一样。
   *
   * 处理办法是「最近这次投票的人占住这个 IP」：把旧的那一行的 anon_ip 置空。
   * 它的票还在（不能删，那是另一个人的），只是不再参与 IP 去重。
   * 不会给刷分放水 —— 每留下一行本来就已经消耗掉一个真实 IP 了。
   */
  if (!userId && anonIp) {
    await run('UPDATE game_ratings SET anon_ip = NULL WHERE game_id = ? AND anon_ip = ? AND id <> ?', [
      gameId,
      anonIp,
      existing?.id ?? 0,
    ])
  }

  if (existing) {
    // 匿名行顺手把 anon_id / anon_ip 刷成这次的值：换浏览器或换网络之后，
    // 下次还能凭新的标识找回同一张票，而不是又插一张
    await run('UPDATE game_ratings SET score = ?, vote = ?, weight = ?, anon_id = ?, anon_ip = ?, country = ?, review_comment_id = ? WHERE id = ?', [
      score,
      vote,
      weight,
      userId ? null : anonId,
      userId ? null : anonIp,
      country,
      reviewCommentId,
      existing.id,
    ])
  } else {
    await run(
      'INSERT INTO game_ratings (game_id, user_id, anon_id, anon_ip, score, vote, weight, country, review_comment_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [gameId, userId, userId ? null : anonId, userId ? null : anonIp, score, vote, weight, country, reviewCommentId],
    )
  }
  return { created: !existing }
}

/** 撤销一票。没有这一票时什么都不做，返回 false */
export async function removeRating({ gameId, userId = null, anonId = null, anonIp = null }) {
  return withTransaction(async (run) => {
    // 撤票只认确切身份（user_id / anon_id），不走 anon_ip 兜底：同一出口 IP（CGNAT、校园网）
    // 下的另一个人随手伪造一个 anonId，就能删掉别人的那一票。
    void anonIp
    const existing = await findRating(run, gameId, { userId, anonId }, true)
    if (!existing) return false
    // 评分与评论成对存在；撤分时也软删除关联评论，不能留下没有评分的「评价」正文。
    if (existing.review_comment_id) {
      await run('UPDATE game_comments SET deleted_at = CURRENT_TIMESTAMP(3) WHERE id = ? AND deleted_at IS NULL', [existing.review_comment_id])
    }
    await run('DELETE FROM game_ratings WHERE id = ?', [existing.id])
    await run(recomputeSql(1), [gameId])
    return true
  })
}
