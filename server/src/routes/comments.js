/**
 * 站内评论 —— 游戏详情页侧栏 + 博客文章详情页右侧栏，两者共用这一套路由和同一张表
 * （game_comments，宿主是 game_id 或 post_id 二选一，见 schema-v2.sql）。
 *
 * 规矩就三条，都在这一层落实，不指望前端自觉：
 *   - 游客也能发表，但写入待审核队列；登录用户正常发表后立即可见。
 *     这样不抬高参与门槛，同时避免匿名内容绕过审核出现在公开页面。
 *   - **删除是软删除**（deleted_at），后台仍然看得到原文。真删除只发生在
 *     删游戏 / 删文章 / 注销账号时，由外键级联完成。
 *   - **隐藏是管理员的动作**（hidden），和作者自己删的分开记 —— 处理举报纠纷时
 *     「谁让它消失的」是要能查的。
 *
 * 宿主（game / post）由 query 的 `?game=` / `?post=`、或 body 的 `gameSlug` / `postSlug`
 * 指定，**恰好给一个**。列名只可能是 'game_id' / 'post_id' 两个字面量（见 resolveTarget），
 * 没有任何用户输入会被拼进 SQL。
 *
 * 国家：取自 Cloudflare 的 CF-IPCountry 请求头，在**发表那一刻**存进这条评论。
 * 不是用户资料的一部分 —— 同一个人换个网络再来，历史评论上的国旗不该跟着变。
 *
 * ⚠️ 这里所有列表接口都**不能**调 publicApi()。评论是随时在变的，
 * 挂上 s-maxage=300 的话，用户发完自己刷新看不到，只会以为发失败了又发一遍。
 * /api 的默认响应头就是 no-store（见 index.js），保持默认即可。
 */
import { Router } from 'express'
import { query, queryOne, withTransaction } from '../db.js'
import { optionalUser, requireUser, requireAbility, hasAbility } from '../auth.js'
import { commentRowToApi, countryOf, dateTimeIso, readI18nMap } from '../mappers.js'
import { take, takeAnonymous, clientKey, isMeaningfulIp } from '../rateLimit.js'
import { applyRating, recomputeSql } from '../ratings-repo.js'
import { resolveCommentScore } from './scores.js'
import { saveCommentScore } from '../score-entries.js'
import { addCommentGameTitles, gameTitlesForUsers } from '../game-titles.js'

export const commentsRouter = Router()

/** 正文长度上限，和 game_comments.content 的 VARCHAR(2000) 对齐 */
const MAX_LEN = 2000
/** 弱网重试沿用此键；服务端用唯一索引保证同一次发表最多落库一条。 */
const CLIENT_REQUEST_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
/** 后台 LIKE 查询有五个候选列，限制输入长度避免管理员误粘超长文本拖慢数据库 */
const MAX_SEARCH_LEN = 120
/**
 * 发表后多久内还能编辑。
 *
 * 给的是「改错别字」的窗口，不是「改主张」的窗口 —— 别人已经引用回复之后
 * 还能随意改原文，引用卡片就会变成栽赃工具。
 */
const EDIT_WINDOW_MS = 5 * 60 * 1000
/** 列表分页 */
const DEFAULT_PAGE_SIZE = 20
const MAX_PAGE_SIZE = 50

/**
 * 客户端所在国家（ISO 3166-1 alpha-2）。
 *
 * CF-IPCountry 是 Cloudflare 在边缘加的，橙云代理下一定有；
 * 拿不到就是 'XX'（前端显示「未知地区」）。Cloudflare 自己对 Tor 出口回 'T1'，
 * 那是个合法的两字母值，照原样存着即可。
 *
 * 没有走 Cloudflare 的部署会全是 'XX' —— 这是预期行为，不是 bug。
 * 想在别的网关上生效，把对应的头名加进下面这张表。
 */
function countryFromRequest(req) {
  const h = req.headers
  return countryOf(h['cf-ipcountry'] || h['x-vercel-ip-country'] || h['x-country-code'] || '')
}

/** 正文清洗：去首尾空白、把三个以上的连续换行压成两个（防止用空行把侧栏刷屏） */
function cleanContent(raw) {
  return String(raw ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** 只收一个 Unicode 词语，归一化大小写后存储，避免同一标签被大小写拆成多组。 */
function cleanGameTag(raw) {
  if (raw == null || raw === '') return null
  if (typeof raw !== 'string') return undefined
  const tag = raw.normalize('NFC').trim().toLowerCase()
  if (!tag) return null
  if ([...tag].length > 24 || !/^[\p{L}\p{M}\p{N}]+$/u.test(tag)) return undefined
  return tag
}

/**
 * 页码要封顶。
 *
 * 不封的话 `?page=1e20` 会算出一个天文数字的 OFFSET 交给 MySQL —— 超出 64 位就直接
 * 报错，玩家看到的是 500 而不是一页空列表。
 *
 * ⚠️ 但**封顶不等于安全**，只看上限不看乘积就会漏掉深翻页这一半：
 * 上限 10000 × 每页 50 = OFFSET 499950。MySQL 的 OFFSET 是「扫到再丢弃」，
 * 它真的一行一行数过这五十万行才给你那 50 条，同一个请求还要再跑一次 COUNT(*)。
 * 一条匿名 curl 就能换来一次几十秒的全表扫 —— 而这个接口是公开无鉴权的。
 * 所以真正的闸门是**最大偏移量**，页码上限只是防溢出的第二道。
 */
const MAX_PAGE = 10_000
/** OFFSET 的硬上限。超过就当「翻不到那么深」，返回空列表而不是去扫全表 */
const MAX_OFFSET = 5_000

function pageParams(req) {
  const size = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.trunc(Number(req.query.pageSize)) || DEFAULT_PAGE_SIZE))
  let page = Math.min(MAX_PAGE, Math.max(1, Math.trunc(Number(req.query.page)) || 1))
  // 深翻页：把页码拉回到闸门之内。**页码跟着一起改** —— 只截 offset 的话
  // page 和 offset 就对不上了，响应里会出现「第 10000 页，但有内容」这种自相矛盾的东西
  if ((page - 1) * size > MAX_OFFSET) page = Math.floor(MAX_OFFSET / size) + 1
  return { page, size, offset: (page - 1) * size }
}

/**
 * 列表查询的公共 SELECT。
 *
 * 前两个 LEFT JOIN 是「引用回复」用的：把父评论和它的作者一起带出来，
 * 前端就能直接画引用卡片，不用为每条回复再打一次请求（N+1）。
 * 只带一层 —— 卡片里要的就是「回复谁、说了什么」这一句，不做整棵树。
 *
 * 第三个是评分：通过 review_comment_id 找这条评论对应的好/差；只给迁移前尚未关联评论的
 * 登录旧评分保留作者回显。review_comment_id 同时让游客评论也能显示自己的待审评分。
 */
const SELECT_COLS = `
  c.*, u.nickname, u.avatar, u.role, u.email, r.score AS rating_score, r.vote AS rating_vote,
  p.user_id AS parent_user_id, p.content AS parent_content, p.hidden AS parent_hidden, p.pending_review AS parent_pending_review,
  p.deleted_at AS parent_deleted_at,
  pu.nickname AS parent_nickname, pu.avatar AS parent_avatar, pu.role AS parent_role`

const FROM_JOINS = `
  FROM game_comments c
  LEFT JOIN users u ON u.id = c.user_id
  LEFT JOIN game_comments p ON p.id = c.parent_id
  LEFT JOIN users pu ON pu.id = p.user_id
  LEFT JOIN game_ratings r ON r.review_comment_id = c.id
    OR (r.review_comment_id IS NULL AND c.user_id IS NOT NULL AND r.game_id = c.game_id AND r.user_id = c.user_id)`

/* ==========================================================
 * 后台
 *
 * ⚠️ 这几条必须注册在下面 /:id 那几条**之前**。Express 按注册顺序匹配，
 * 反过来的话 PATCH /api/comments/admin/12 会先命中 PATCH /:id，
 * id 变成字符串 'admin'，表现是后台点「隐藏」返回 404 而前台一切正常。
 * ========================================================== */

/**
 * 后台评论列表。
 *   ?status=all | visible | hidden | deleted | pending
 *   ?target=game | post        只看某一种宿主
 *   ?q=      在正文 / 昵称 / 邮箱 / 游戏名 / 文章标题里搜
 *   ?game=   只看某款游戏（slug）
 *   ?post=   只看某篇文章（slug）
 *
 * 和前台那条不共用：后台要看到被隐藏和被删除的原文，也要按宿主和用户认人。
 */
commentsRouter.get('/admin/list', requireAbility('comments:review'), async (req, res, next) => {
  try {
    const { page: requestedPage, size } = pageParams(req)
    const where = []
    const params = []

    const status = String(req.query.status || 'all')
    if (!['all', 'visible', 'hidden', 'deleted', 'pending'].includes(status)) {
      return res.status(400).json({ error: '评论状态筛选值不合法' })
    }
    if (status === 'visible') where.push('c.pending_review = 0 AND c.hidden = 0 AND c.deleted_at IS NULL')
    else if (status === 'hidden') where.push('c.pending_review = 0 AND c.hidden = 1 AND c.deleted_at IS NULL')
    else if (status === 'deleted') where.push('c.deleted_at IS NOT NULL')
    else if (status === 'pending') where.push('c.pending_review = 1 AND c.deleted_at IS NULL')

    // 宿主筛选：只看游戏评论 / 只看文章评论
    const target = String(req.query.target || '')
    if (!['', 'all', 'game', 'post'].includes(target)) {
      return res.status(400).json({ error: '评论归属筛选值不合法' })
    }
    if (target === 'game') where.push('c.game_id IS NOT NULL')
    else if (target === 'post') where.push('c.post_id IS NOT NULL')

    const gameSlug = typeof req.query.game === 'string' ? req.query.game.trim() : ''
    if (gameSlug.length > 120) return res.status(400).json({ error: '游戏标识不能超过 120 个字符' })
    if (gameSlug) {
      where.push('g.slug = ?')
      params.push(gameSlug)
    }
    const postSlug = typeof req.query.post === 'string' ? req.query.post.trim() : ''
    if (postSlug.length > 120) return res.status(400).json({ error: '文章标识不能超过 120 个字符' })
    if (postSlug) {
      where.push('po.slug = ?')
      params.push(postSlug)
    }

    const q = typeof req.query.q === 'string' ? req.query.q.trim() : ''
    if (q.length > MAX_SEARCH_LEN) {
      return res.status(400).json({ error: `搜索内容不能超过 ${MAX_SEARCH_LEN} 个字符` })
    }
    if (q) {
      where.push('(c.content LIKE ? OR u.nickname LIKE ? OR u.email LIKE ? OR g.title LIKE ? OR po.title LIKE ?)')
      // LIKE 的通配符要转义，否则搜「100%」会退化成「100 开头的一切」
      const like = `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`
      params.push(like, like, like, like, like)
    }

    const clause = where.length ? `WHERE ${where.join(' AND ')}` : ''
    /**
     * ⚠️ 两个宿主都要 **LEFT JOIN**：文章评论的 game_id 是 NULL，
     * 用原来的 INNER JOIN games 会把它们整批过滤掉 —— 后台看起来
     * 「文章评论一条都没有」，其实是查询写错了，最耗时间的那类 bug。
     */
    const joins = `${FROM_JOINS}
  LEFT JOIN games g ON g.id = c.game_id
  LEFT JOIN posts po ON po.id = c.post_id`

    const total = Number(
      (await queryOne(`SELECT COUNT(*) AS n ${joins} ${clause}`, params))?.n ?? 0,
    )
    // 当前页最后一条刚好被永久删除时，夹到真实末页，避免管理后台显示空白的「第 2/2 页」。
    const page = Math.min(requestedPage, Math.max(1, Math.ceil(total / size)))
    const offset = (page - 1) * size
    const rows = await query(
      `SELECT ${SELECT_COLS}, g.slug AS game_slug, g.title AS game_title,
              po.slug AS post_slug, po.title AS post_title ${joins} ${clause}
       ORDER BY c.created_at DESC, c.id DESC
       LIMIT ? OFFSET ?`,
      [...params, size, offset],
    )
    res.json({ total, page, pageSize: size, items: (await addCommentGameTitles(query, rows)).map((r) => commentRowToApi(r, { admin: true })) })
  } catch (e) {
    next(e)
  }
})

/**
 * 隐藏 / 恢复或审核通过一条评论。审核通过会清除待审内容此前设置的隐藏状态。
 *
 * 隐藏不动 deleted_at，恢复也不会把作者自己删掉的评论捞回来 ——
 * 那两件事的主体不同，不能互相覆盖。
 */
commentsRouter.patch('/admin/:id', requireAbility('comments:review'), async (req, res, next) => {
  try {
    const id = Number(req.params.id)
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: '评论 ID 不合法' })
    const hasHidden = typeof req.body?.hidden === 'boolean'
    const hasReview = typeof req.body?.pendingReview === 'boolean'
    if (hasHidden === hasReview) {
      return res.status(400).json({ error: '必须且只能提供 hidden 或 pendingReview 布尔值' })
    }
    const column = hasHidden ? 'hidden' : 'pending_review'
    const value = hasHidden ? req.body.hidden : req.body.pendingReview
    const current = await queryOne('SELECT id, game_id FROM game_comments WHERE id = ?', [id])
    if (!current) return res.status(404).json({ error: '评论不存在' })
    await withTransaction(async (run) => {
      if (hasReview && value === false) {
        await run('UPDATE game_comments SET hidden = IF(pending_review = 1, 0, hidden), pending_review = 0 WHERE id = ?', [id])
      } else {
        await run(`UPDATE game_comments SET ${column} = ? WHERE id = ?`, [value ? 1 : 0, id])
      }
      // 评分是否有效取决于这条评论的公开状态，必须和审核/隐藏更新同事务重算列表聚合。
      if (current.game_id != null) await run(recomputeSql(1), [current.game_id])
    })
    res.json({ ok: true, ...(hasHidden ? { hidden: value } : { pendingReview: value }) })
  } catch (e) {
    next(e)
  }
})

/** 后台彻底删除。会连带把引用它的回复上的引用关系断开（外键 ON DELETE SET NULL），不删回复本身。 */
commentsRouter.delete('/admin/:id', requireAbility('comments:review'), async (req, res, next) => {
  try {
    const id = Number(req.params.id)
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: '评论 ID 不合法' })
    const current = await queryOne('SELECT id, game_id FROM game_comments WHERE id = ?', [id])
    if (!current) return res.status(404).json({ error: '评论不存在' })
    await withTransaction(async (run) => {
      await run('DELETE FROM game_comments WHERE id = ?', [id])
      if (current.game_id != null) await run(recomputeSql(1), [current.game_id])
    })
    res.json({ ok: true })
  } catch (e) {
    next(e)
  }
})

/* ==========================================================
 * 前台
 * ========================================================== */

/**
 * 把宿主（游戏 / 文章）的 slug 解析成 `{ col, id }`。
 *
 * `col` 只会是 'game_id' / 'post_id' 两个字面量，调用方拿它拼进 SQL 是安全的 ——
 * 这是「为什么列名可以直接拼」的全部理由，改这段前先确认这一点还成立。
 *
 * 缺两个、或两个都给，都算参数错误。返回 `{ status, error }` 让调用方自己 res。
 */
async function resolveTarget(gameSlug, postSlug) {
  if (gameSlug && postSlug) return { status: 400, error: 'game 和 post 只能给一个' }
  if (gameSlug && gameSlug.length > 120) return { status: 400, error: '游戏标识不能超过 120 个字符' }
  if (postSlug && postSlug.length > 120) return { status: 400, error: '文章标识不能超过 120 个字符' }
  if (gameSlug) {
    const row = await queryOne('SELECT id FROM games WHERE slug = ?', [gameSlug])
    if (!row) return { status: 404, error: '游戏不存在' }
    return { col: 'game_id', id: row.id }
  }
  if (postSlug) {
    // 只认已发布的文章：草稿的评论区不该对外可见（slug 也当探针用，统一回 404）
    const row = await queryOne('SELECT id, published FROM posts WHERE slug = ?', [postSlug])
    if (!row || !row.published) return { status: 404, error: '文章不存在' }
    return { col: 'post_id', id: row.id }
  }
  return { status: 400, error: '缺少 game 或 post 参数' }
}

/**
 * 当前用户收到的评论回复提醒。只返回公开可见、由别人发表的回复，避免把待审 / 隐藏内容
 * 从消息抽屉这条旁路泄露出来。父评论可以后来被隐藏或删除；回复仍然可见时仍保留提醒。
 */
commentsRouter.get('/replies', requireUser, async (req, res, next) => {
  try {
    const rows = await query(
      `SELECT c.id, c.content, c.created_at, c.user_id, u.nickname, u.avatar,
              g.slug AS game_slug, g.title AS game_title, g.title_zh AS game_title_zh,
              g.title_i18n AS game_title_i18n, g.title_localized AS game_title_localized,
              po.slug AS post_slug, po.title AS post_title, po.title_i18n AS post_title_i18n
       FROM game_comments p
       JOIN game_comments c ON c.parent_id = p.id
       LEFT JOIN users u ON u.id = c.user_id
       LEFT JOIN games g ON g.id = c.game_id
       LEFT JOIN posts po ON po.id = c.post_id
       WHERE p.user_id = ?
         AND c.user_id IS NOT NULL AND c.user_id <> p.user_id
         AND c.pending_review = 0 AND c.hidden = 0 AND c.deleted_at IS NULL
         AND (
           (c.game_id IS NOT NULL AND c.game_id = p.game_id AND g.id IS NOT NULL)
           OR
           (c.post_id IS NOT NULL AND c.post_id = p.post_id AND po.id IS NOT NULL AND po.published = 1)
         )
       ORDER BY c.created_at DESC, c.id DESC
       LIMIT 20`,
      [req.user.id],
    )
    const titles = await gameTitlesForUsers(query, rows.map((row) => row.user_id))
    res.json({
      items: rows.map((row) => {
        const isGame = row.game_slug != null
        return {
          id: String(row.id),
          content: String(row.content ?? ''),
          createdAt: dateTimeIso(row.created_at),
          author: {
            nickname: row.nickname ?? '',
            avatar: row.avatar || '🕹️',
            titles: titles.get(String(row.user_id)) ?? [],
          },
          target: isGame
            ? {
                kind: 'game',
                slug: row.game_slug,
                title: row.game_title ?? row.game_slug,
                titleZh: row.game_title_zh ?? undefined,
                titleI18n: readI18nMap(row.game_title_i18n),
                titleLocalized: readI18nMap(row.game_title_localized),
              }
            : {
                kind: 'post',
                slug: row.post_slug,
                title: row.post_title ?? row.post_slug,
                titleI18n: readI18nMap(row.post_title_i18n),
              },
        }
      }),
    })
  } catch (e) {
    next(e)
  }
})

/**
 * 某个宿主（游戏 / 文章）的评论：
 *   GET /api/comments?game=<slug>&page=1&pageSize=20
 *   GET /api/comments?post=<slug>&page=1&pageSize=20
 *
 * 只回可见的。被隐藏 / 被删除的那些不进列表，但如果有人引用过它们，
 * 引用卡片会显示成「该评论已删除」—— 直接抹掉引用会让回复变得莫名其妙。
 */
commentsRouter.get('/', async (req, res, next) => {
  try {
    // 评论列表每次会触发宿主查询、总数查询和带引用信息的列表查询；公开读接口也必须限速。
    const gate = takeAnonymous(req, 'comments-list', { perIp: 120, global: 3000 })
    if (!gate.ok) return res.status(429).json({ error: '评论读取太频繁，请稍后再试', retryAfter: gate.retryAfter })

    const target = await resolveTarget(
      typeof req.query.game === 'string' ? req.query.game.trim() : '',
      typeof req.query.post === 'string' ? req.query.post.trim() : '',
    )
    if (target.error) return res.status(target.status).json({ error: target.error })

    const { page, size, offset } = pageParams(req)
    const visible = `WHERE c.${target.col} = ? AND c.pending_review = 0 AND c.hidden = 0 AND c.deleted_at IS NULL`
    // 总数只需要主表，不必带上那两个为了引用卡片而做的 JOIN。
    // 总数与本页互不依赖（分页参数在查总数之前就定了），并行查：每个详情页都会请求这条
    const [countRow, rows] = await Promise.all([
      queryOne(`SELECT COUNT(*) AS n FROM game_comments c ${visible}`, [target.id]),
      query(
        `SELECT ${SELECT_COLS} ${FROM_JOINS} ${visible}
         ORDER BY c.created_at DESC, c.id DESC
         LIMIT ? OFFSET ?`,
        [target.id, size, offset],
      ),
    ])
    const total = Number(countRow?.n ?? 0)
    res.json({ total, page, pageSize: size, items: (await addCommentGameTitles(query, rows)).map((r) => commentRowToApi(r)) })
  } catch (e) {
    next(e)
  }
})

/** 按 id 取一条（含 join），发表 / 编辑后回给前端用，保证和列表里的结构完全一致 */
async function loadOne(id, opts) {
  const row = await queryOne(`SELECT ${SELECT_COLS} ${FROM_JOINS} WHERE c.id = ?`, [id])
  return row ? commentRowToApi((await addCommentGameTitles(query, [row]))[0], opts) : null
}

/**
 * 发表：POST /api/comments { gameSlug | postSlug, content, parentId?, tag? }
 *
 * 宿主二选一：游戏详情页传 gameSlug，博客文章页传 postSlug。
 *
 * 顶层游戏评论同时提交好评 / 差评；评论与评分共用事务，游客审核通过前不计入评分。
 * 回复和文章评论不属于游戏评分。游戏评论可以附标签，标签跟随评论审核状态公开。
 *
 * 登录用户按用户和 IP 限流并立即公开；游客按 IP 和全站总量限流，写入待审核队列。
 * IP 那道只在拿得到真实 IP 时才算 —— 反代没透传时所有人都塌缩成同一个值，
 * 按 IP 限流会退化成「整站每分钟只能有 10 条评论」（见 rateLimit.js 的 isMeaningfulIp）。
 */
commentsRouter.post('/', optionalUser, async (req, res, next) => {
  try {
    // optionalUser 不查封禁状态；封禁中的旧令牌不能借游客入口发布，更不能拿到免审核直显。
    if (req.user?.status === 'banned') return res.status(403).json({ error: '账号已被封禁' })
    const gameSlug = String(req.body?.gameSlug ?? '').trim()
    const postSlug = String(req.body?.postSlug ?? '').trim()
    const content = cleanContent(req.body?.content)
    const tag = cleanGameTag(req.body?.tag)
    const rawRequestId = req.body?.clientRequestId
    const clientRequestId = rawRequestId == null || rawRequestId === '' ? null : String(rawRequestId).trim().toLowerCase()
    // 宿主参数先做纯字符串校验，别让「参数都不对」的请求也消耗限流额度
    if (!gameSlug && !postSlug) return res.status(400).json({ error: '缺少 gameSlug 或 postSlug' })
    if (gameSlug && postSlug) return res.status(400).json({ error: 'gameSlug 和 postSlug 只能给一个' })
    if (tag === undefined) return res.status(400).json({ error: '标签只能是一个不超过 24 个字符的词语' })
    if (postSlug && tag) return res.status(400).json({ error: '文章评论不支持游戏标签' })
    if (!content) return res.status(400).json({ error: '评论内容不能为空' })
    if (content.length > MAX_LEN) return res.status(400).json({ error: `评论不能超过 ${MAX_LEN} 字` })
    if (clientRequestId && !CLIENT_REQUEST_ID_RE.test(clientRequestId)) {
      return res.status(400).json({ error: '评论请求标识不合法' })
    }

    if (req.user) {
      const perUser = take(`comment:user:${req.user.id}`, 5, 60_000)
      if (!perUser.ok) return res.status(429).json({ error: '发言太频繁，请稍后再试', retryAfter: perUser.retryAfter })
      const perHour = take(`comment:user:hour:${req.user.id}`, 60, 3_600_000)
      if (!perHour.ok) return res.status(429).json({ error: '今天发得有点多，请稍后再试', retryAfter: perHour.retryAfter })
      const ip = clientKey(req)
      if (isMeaningfulIp(ip)) {
        const perIp = take(`comment:ip:${ip}`, 20, 60_000)
        if (!perIp.ok) return res.status(429).json({ error: '发言太频繁，请稍后再试', retryAfter: perIp.retryAfter })
      }
    } else {
      // 游客只进入审核队列，但写请求仍会占用数据库；按 IP 和全站双限流，避免匿名刷库。
      const gate = takeAnonymous(req, 'comment:guest', { perIp: 3, global: 600 })
      if (!gate.ok) return res.status(429).json({ error: '游客发言太频繁，请稍后再试', retryAfter: gate.retryAfter })
    }

    const target = await resolveTarget(gameSlug, postSlug)
    if (target.error) return res.status(target.status).json({ error: target.error })

    /**
     * 引用的那条必须属于**同一个宿主**，而且当下是可见的。
     * 不校验的话，随手传一个别的游戏 / 别的文章的 id 就能让引用卡片显示另一个页面的内容 ——
     * 拼出一段「某人在某处说过某句话」的假上下文，代价是零。
     */
    let parentId = null
    if (req.body?.parentId !== undefined && req.body?.parentId !== null && req.body?.parentId !== '') {
      const pid = Number(req.body.parentId)
      if (!Number.isInteger(pid) || pid <= 0) return res.status(400).json({ error: 'parentId 不合法' })
      const parent = await queryOne(
        `SELECT id FROM game_comments WHERE id = ? AND ${target.col} = ? AND pending_review = 0 AND hidden = 0 AND deleted_at IS NULL`,
        [pid, target.id],
      )
      if (!parent) return res.status(400).json({ error: '被回复的评论不存在或已被删除' })
      parentId = parent.id
    }

    const rawVote = req.body?.vote
    const isGameReview = target.col === 'game_id' && parentId === null
    const vote = rawVote === 'good' ? 1 : rawVote === 'bad' ? 0 : null
    if (isGameReview && vote === null) return res.status(400).json({ error: '游戏评论必须选择好评或差评' })
    if (!isGameReview && rawVote != null) return res.status(400).json({ error: '只有游戏评价可以附带评分' })

    const anonIdRaw = String(req.body?.anonId ?? '').trim()
    const anonId = /^[A-Za-z0-9]{32}$/.test(anonIdRaw) ? anonIdRaw : null
    if (isGameReview && !req.user && !anonId) return res.status(400).json({ error: '缺少评分身份标识，请刷新页面后重试' })

    const country = countryFromRequest(req)
    let playedScore = null
    if (req.body?.gameScore != null) {
      if (!isGameReview) return res.status(400).json({ error: '只有游戏主评论可以记录游戏分数' })
      playedScore = await resolveCommentScore(gameSlug, req.body.gameScore)
      if (!playedScore || String(playedScore.gameId) !== String(target.id)) {
        return res.status(409).json({ error: '当前游戏分数无法识别，请重新开局后重试' })
      }
    }

    // target.col 只可能是 'game_id' / 'post_id'，另一个宿主列留 NULL
    const pendingReview = !req.user
    let r
    try {
      r = await withTransaction(async (run) => {
        const inserted = await run(
          `INSERT INTO game_comments (${target.col}, user_id, parent_id, content, game_tag, country, pending_review, client_request_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [target.id, req.user?.id ?? null, parentId, content, tag, country, pendingReview ? 1 : 0, clientRequestId],
        )
        if (playedScore) {
          // 评论、分数快照和个人最高分同事务写入，避免评论成功后榜单漏记。
          await saveCommentScore(run, { ...playedScore, commentId: inserted.insertId, userId: req.user?.id ?? null })
        }
        if (isGameReview) {
          const requestIp = clientKey(req)
          const anonIp = isMeaningfulIp(requestIp) ? String(requestIp).slice(0, 45) : null
          const identity = { userId: req.user?.id ?? null, anonId, anonIp }
          await applyRating(run, {
            gameId: target.id,
            ...identity,
            vote,
            country,
            reviewCommentId: inserted.insertId,
          })
          await run(recomputeSql(1), [target.id])
        }
        return inserted
      })
    } catch (e) {
      if (e?.code === 'RATING_IP_TAKEN') {
        return res.status(409).json({ error: e.message, code: 'rating_ip_taken' })
      }
      if (e?.code !== 'ER_DUP_ENTRY') throw e
      if (!clientRequestId) return res.status(409).json({ error: '评分正在处理，请重试' })
      // INSERT 成功但响应丢失后，重试会撞唯一键。只有完全相同的作者、宿主、正文和引用
      // 才返回原结果；复用请求键发另一条内容只回冲突，不能覆盖或泄漏已有评论。
      const existing = await queryOne(
        `SELECT c.id, c.${target.col}, c.user_id, c.parent_id, c.content, c.game_tag, c.game_score, c.score_rom_sha256, c.hidden, c.deleted_at,
                r.vote AS review_vote
           FROM game_comments c
           LEFT JOIN game_ratings r ON r.review_comment_id = c.id
          WHERE c.client_request_id = ?`,
        [clientRequestId],
      )
      // 可能是同一个评分身份的并发唯一键冲突（而非评论请求键），让前端重试即可。
      if (!existing) return res.status(409).json({ error: '评分正在处理，请重试' })
      const sameRequest =
        String(existing[target.col]) === String(target.id) &&
        String(existing.user_id ?? '') === String(req.user?.id ?? '') &&
        String(existing.parent_id ?? '') === String(parentId ?? '') &&
        String(existing.content) === content &&
        String(existing.game_tag ?? '') === String(tag ?? '') &&
        String(existing.game_score ?? '') === String(playedScore?.score.value ?? '') &&
        String(existing.score_rom_sha256 ?? '') === String(playedScore?.romSha256 ?? '') &&
        String(existing.review_vote ?? '') === String(isGameReview ? vote : '')
      if (!sameRequest) return res.status(409).json({ error: '评论请求已被使用，请重新提交' })
      if (Number(existing.hidden ?? 0) !== 0 || existing.deleted_at) return res.status(409).json({ error: '评论状态已变化，请刷新后重试' })
      const repeated = await loadOne(existing.id)
      if (!repeated) return res.status(409).json({ error: '评论状态已变化，请刷新后重试' })
      return res.status(200).json(repeated)
    }
    const created = await loadOne(r.insertId)
    // 管理员可能在 INSERT 与回读之间彻底清理该评论；不能返回 201 + null 让前端误判成功。
    if (!created) return res.status(409).json({ error: '评论状态已变化，请刷新后重试' })
    res.status(201).json(created)
  } catch (e) {
    next(e)
  }
})

/**
 * 编辑自己的评论：PATCH /api/comments/:id { content }
 *
 * 只有作者本人、只在 EDIT_WINDOW_MS 之内、且这条还没被隐藏或删除时才行。
 * 管理员**不能**从这里改别人的正文 —— 后台的动作是隐藏和删除，
 * 悄悄替人改一句话是另一个性质的权力，不该顺手给出去。
 */
commentsRouter.patch('/:id', requireUser, async (req, res, next) => {
  try {
    const id = Number(req.params.id)
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: '评论 ID 不合法' })
    const content = cleanContent(req.body?.content)
    if (!content) return res.status(400).json({ error: '评论内容不能为空' })
    if (content.length > MAX_LEN) return res.status(400).json({ error: `评论不能超过 ${MAX_LEN} 字` })

    const row = await queryOne('SELECT id, user_id, hidden, deleted_at, created_at FROM game_comments WHERE id = ?', [id])
    if (!row) return res.status(404).json({ error: '评论不存在' })
    if (row.user_id !== req.user.id) return res.status(403).json({ error: '只能编辑自己的评论' })
    if (row.deleted_at) return res.status(410).json({ error: '这条评论已删除' })
    if (row.hidden) return res.status(403).json({ error: '这条评论已被管理员隐藏，不能编辑' })
    const age = Date.now() - new Date(row.created_at).getTime()
    if (age > EDIT_WINDOW_MS) {
      return res.status(403).json({ error: `发表超过 ${Math.round(EDIT_WINDOW_MS / 60000)} 分钟的评论不能再编辑` })
    }

    const updated = await query(
      `UPDATE game_comments
       SET content = ?, edited_at = CURRENT_TIMESTAMP(3)
       WHERE id = ? AND user_id = ? AND hidden = 0 AND deleted_at IS NULL
         AND created_at >= CURRENT_TIMESTAMP(3) - INTERVAL 5 MINUTE`,
      [content, id, req.user.id],
    )
    if (!updated.affectedRows) {
      // 隐藏 / 删除 / 编辑窗口到期可能发生在上面的权限检查之后，重新读状态后给出准确反馈。
      const current = await queryOne('SELECT id, user_id, hidden, deleted_at, created_at, content FROM game_comments WHERE id = ?', [id])
      if (!current) return res.status(404).json({ error: '评论不存在' })
      if (current.user_id !== req.user.id) return res.status(403).json({ error: '只能编辑自己的评论' })
      if (current.deleted_at) return res.status(410).json({ error: '这条评论已删除' })
      if (current.hidden) return res.status(403).json({ error: '这条评论已被管理员隐藏，不能编辑' })
      if (current.content === content && Date.now() - new Date(current.created_at).getTime() <= EDIT_WINDOW_MS) {
        // 内容相同且同一毫秒重复保存时，MySQL 可能报告 0 个 changed rows；仍按幂等成功处理。
        const unchanged = await loadOne(id)
        if (unchanged) return res.json(unchanged)
      }
      return res.status(403).json({ error: `发表超过 ${Math.round(EDIT_WINDOW_MS / 60000)} 分钟的评论不能再编辑` })
    }
    const next = await loadOne(id)
    if (!next) return res.status(409).json({ error: '评论状态已变化，请刷新后重试' })
    res.json(next)
  } catch (e) {
    next(e)
  }
})

/**
 * 删除：DELETE /api/comments/:id
 *
 * 作者本人或管理员都可以，做的都是软删除 —— 前台立刻消失，后台还留着原文。
 * 需要彻底抹掉的走后台那条 DELETE /admin/:id。
 */
commentsRouter.delete('/:id', requireUser, async (req, res, next) => {
  try {
    const id = Number(req.params.id)
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: '评论 ID 不合法' })
    const row = await queryOne('SELECT id, game_id, user_id, deleted_at FROM game_comments WHERE id = ?', [id])
    if (!row) return res.status(404).json({ error: '评论不存在' })
    // requireUser 已经放进来了，这里再问一次「有没有审核权限」是为了让管理员和志愿者
    // 也能从前台直接清理，不必先进后台
    const mine = row.user_id === req.user.id
    if (!mine && !(await hasAbility(req, 'comments:review'))) {
      return res.status(403).json({ error: '只能删除自己的评论' })
    }
    // 已经删过就当成功：用户连点两次删除不该看到一个 404
    if (!row.deleted_at) {
      await withTransaction(async (run) => {
        await run('UPDATE game_comments SET deleted_at = CURRENT_TIMESTAMP(3) WHERE id = ?', [id])
        if (row.game_id != null) await run(recomputeSql(1), [row.game_id])
      })
    }
    res.json({ ok: true })
  } catch (e) {
    next(e)
  }
})

/** 前端要显示「N 字以内」和编辑窗口，从服务端拿，避免两边各写一份对不上 */
commentsRouter.get('/config', (_req, res) => {
  res.json({ maxLength: MAX_LEN, editWindowMs: EDIT_WINDOW_MS, pageSize: DEFAULT_PAGE_SIZE })
})
