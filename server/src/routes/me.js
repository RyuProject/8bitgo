import { Router } from 'express'
import { query, queryOne, withTransaction } from '../db.js'
import {
  requireUser,
  hashPassword,
  verifyPassword,
  signToken,
  tokenVersionOf,
  passwordValidationError,
  signReauthToken,
  reauthTokenValid,
  REAUTH_TTL_SECONDS,
} from '../auth.js'
import { sendEmailChangedNotice } from '../mail.js'
import { userRowToPublic } from '../mappers.js'
import { gameTitlesForUsers } from '../game-titles.js'
import { favIds, recentIds, gameIdBySlug, recordRecent } from '../userdata.js'
// ⚠️ 2026-09-11：这两个在 DELETE /api/me 里用着，但一直没 import ——
// 自助注销会在消费掉验证码之后抛 ReferenceError 变成 500，用户永远注销不了，
// 而且每试一次白费一封验证码邮件。
import { recomputeSql } from '../ratings-repo.js'
import { issueCode, verifyCode, sendCodeError } from '../codes.js'
import { take } from '../rateLimit.js'
import { checkAdultBirthDate } from '../../../shared/age.js'
import { isEmail } from '../../../shared/email.js'
import { normalizeAvatar } from '../../../shared/avatar.js'


export const meRouter = Router()
meRouter.use(requireUser)

meRouter.get('/titles', async (req, res, next) => {
  try {
    const titles = await gameTitlesForUsers(query, [req.user.id])
    return res.json({ titles: titles.get(String(req.user.id)) ?? [] })
  } catch (error) {
    return next(error)
  }
})

/** 选择对外展示的称号。只能选自己现在拥有的。 */
meRouter.put('/title', async (req, res, next) => {
  try {
    const slug = typeof req.body?.gameSlug === 'string' ? req.body.gameSlug : ''
    const titles = (await gameTitlesForUsers(query, [req.user.id])).get(String(req.user.id)) ?? []
    if (!titles.some((award) => award.gameSlug === slug)) return res.status(400).json({ error: '你现在没有这个称号' })
    await query('UPDATE users SET title_slug = ? WHERE id = ?', [slug, req.user.id])
    return res.json({ gameSlug: slug })
  } catch (error) {
    return next(error)
  }
})

async function publicWithData(userRow) {
  const [f, r] = await Promise.all([favIds(userRow.id), recentIds(userRow.id)])
  return userRowToPublic(userRow, f, r)
}

/** 改资料（昵称 / 头像） */
meRouter.patch('/', async (req, res, next) => {
  try {
    const patch = {}
    if (req.body.nickname !== undefined) {
      const n = String(req.body.nickname).trim()
      if (n.length < 2 || n.length > 16) return res.status(400).json({ error: '昵称需要 2–16 个字符' })
      patch.nickname = n
    }
    /*
      头像必须过白名单（shared/avatar.js）。

      原来这里是 `if (req.body.avatar) patch.avatar = String(req.body.avatar)` —— 一个字都不校验，
      于是任何登录用户都能把头像设成任意文本。为什么这是安全问题而不是「界面难看」：
      那个值会被别人的浏览器**渲染**、还会被推给腾讯 IM（updateMyProfile），
      一个 `http://x.gd/abcd`（16 字符，正好塞进 VARCHAR(16)）就是一枚信标 ——
      对方打开消息面板的那一刻，攻击者拿到他的 IP 和「已读时刻」。
      渲染那一侧已经改成纯文本，这里堵源头：腾讯那份数据我们永远校验不到。

      另外 users.avatar 是 VARCHAR(16)，超长的值在严格模式下会让「改昵称」以 500 收场。

      ⚠️ 只在**字段出现时**校验。前端只会送选择器里的值（见 pages/ProfilePage.tsx，
      它的初始值也过白名单），所以正常路径永远不会撞到这个 400。
    */
    if (req.body.avatar !== undefined) {
      const a = normalizeAvatar(req.body.avatar)
      if (!a) return res.status(400).json({ error: '头像不在可选范围内' })
      patch.avatar = a
    }
    if (Object.keys(patch).length) {
      const sets = Object.keys(patch).map((k) => `\`${k}\` = ?`).join(', ')
      await query(`UPDATE users SET ${sets} WHERE id = ?`, [...Object.values(patch), req.user.id])
    }
    const row = await queryOne('SELECT * FROM users WHERE id = ?', [req.user.id])
    res.json(await publicWithData(row))
  } catch (e) {
    next(e)
  }
})

/**
 * 记录出生日期（成人内容年龄验证）。
 *
 * 成人游戏必须登录才能玩，出生日期记在账号上，之后不再逐页询问。
 * **填一次就锁定**：UPDATE 只在 birth_date IS NULL 时生效 —— 允许改的话，
 * 未满 18 的人把日期改成成年再进来，这道门就只剩形式了。
 * 填错了由管理员在后台清掉（PATCH /api/users/:id { birthDate: null }）再重填。
 *
 * 用 `affectedRows` 而不是先 SELECT 再 UPDATE：两个标签页同时提交时，
 * 第二个必须被数据库拦下，而不是把第一个覆盖掉。
 *
 * 不回「是否成年」的单独判定 —— 回整个用户对象，前端拿 adultVerified 就够了；
 * 未满 18 的也如实记下（到生日当天自动放行），不在这里拒绝。
 */
meRouter.put('/birth-date', async (req, res, next) => {
  try {
    const birthDate = String(req.body?.birthDate ?? '').trim()
    if (checkAdultBirthDate(birthDate) === 'invalid') {
      return res.status(400).json({ error: '请输入有效且不晚于今天的出生日期' })
    }
    if (req.user.birth_date) return res.status(409).json({ error: '出生日期已经设置过，不能修改' })
    const r = await query('UPDATE users SET birth_date = ? WHERE id = ? AND birth_date IS NULL', [birthDate, req.user.id])
    if (!r?.affectedRows) return res.status(409).json({ error: '出生日期已经设置过，不能修改' })
    const row = await queryOne('SELECT * FROM users WHERE id = ?', [req.user.id])
    res.json(await publicWithData(row))
  } catch (e) {
    next(e)
  }
})

/**
 * 加入 / 移出「稍后玩」（切换），返回最新列表。
 * 路径上仍然用 slug，内部转成 game_id 存 —— 外键保证不会写进不存在的游戏。
 */
meRouter.post('/favorites/:slug', async (req, res, next) => {
  try {
    const { id } = req.user
    const gameId = await gameIdBySlug(req.params.slug)
    if (!gameId) return res.status(404).json({ error: '游戏不存在' })
    /*
      ⚠️ 「先查再写」在这里会真的出故障，不是理论问题。

      favorites 的主键是 (user_id, game_id)。原来是 SELECT → 分支 → 裸 INSERT：
      用户双击一下收藏（或者两个标签页各点一次），两条请求都读到「还没收藏」，
      两条 INSERT 都发出去，第二条 ER_DUP_ENTRY → 500。
      而那时**第一条已经成功了** —— 界面显示「收藏失败」，库里其实有了，
      界面陈述的状态是错的。

      改成「先删，删不到才插」：两条语句各自原子，撞不出异常。
      · 删到了 → 本来是收藏状态，这次是取消
      · 没删到 → 本来没收藏，插进去（INSERT IGNORE 让并发的第二条安静地什么都不做）
      同文件的 recents 用 ON DUPLICATE KEY UPDATE、collections 用 INSERT IGNORE，
      这里是唯一漏掉的一处。
    */
    const removed = await query('DELETE FROM favorites WHERE user_id = ? AND game_id = ?', [id, gameId])
    const favorited = Number(removed?.affectedRows ?? 0) === 0
    if (favorited) {
      await query('INSERT IGNORE INTO favorites (user_id, game_id) VALUES (?, ?)', [id, gameId])
    }
    res.json({ favorited, favorites: await favIds(id) })
  } catch (e) {
    next(e)
  }
})

/** 记录最近游玩，只保留最近 12 条 */
meRouter.post('/recents/:slug', async (req, res, next) => {
  try {
    const { id } = req.user
    if (!(await recordRecent(id, req.params.slug))) return res.status(404).json({ error: '游戏不存在' })
    res.json({ recent: await recentIds(id) })
  } catch (e) {
    next(e)
  }
})

/* ------------------------------------------------------------------ */
/*  游玩统计                                                           */
/* ------------------------------------------------------------------ */

/**
 * 个人中心顶部那几张小卡片。
 *
 * 全部现算，不做缓存也不建汇总表：一个用户的收藏 / 最近 / 存档最多几百行，
 * 而这个接口只在他自己打开个人中心时被调一次。为它加一层缓存的收益是零，
 * 代价是「刚删了存档，统计还显示 3 份」这种对不上。
 */
meRouter.get('/stats', async (req, res, next) => {
  try {
    const { id, created_at: createdAt } = req.user

    // 云存档那张表在老库上可能还没建（schema-v2 里漏了，见 scripts/migrate.mjs）。
    // 缺表时统计里少一项，不该让整个接口 500 —— 个人中心会整页打不开。
    const savesStat = async () => {
      try {
        return await queryOne('SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM saves WHERE user_id = ? AND size > 0', [id])
      } catch (e) {
        if (e?.code === 'ER_NO_SUCH_TABLE') return null
        throw e
      }
    }

    const [fav, rec, saves, topPlatform, played] = await Promise.all([
      queryOne('SELECT COUNT(*) AS n FROM favorites WHERE user_id = ?', [id]),
      queryOne('SELECT COUNT(*) AS n FROM recents WHERE user_id = ?', [id]),
      savesStat(),
      // 最近游玩里出现最多的平台。recents 只留 12 条，所以这是「最近常玩」而不是「历史最爱」——
      // 文案上也得这么写，别让人以为是全量统计
      queryOne(
        `SELECT g.platform AS platform, COUNT(*) AS n
           FROM recents r JOIN games g ON g.id = r.game_id
          WHERE r.user_id = ?
          GROUP BY g.platform ORDER BY n DESC, g.platform ASC LIMIT 1`,
        [id],
      ),
      queryOne('SELECT MAX(played_at) AS last FROM recents WHERE user_id = ?', [id]),
    ])

    // 加入天数按 UTC 日期差算。用「毫秒差 / 86400000 再取整」的话，
    // 今天刚注册的用户会看到 0 天，昨天注册的可能也是 0 天（差 23 小时）
    const day = 86_400_000
    const joinedMs = createdAt ? new Date(createdAt).getTime() : Date.now()
    const days = Math.max(1, Math.floor((Date.now() - joinedMs) / day) + 1)

    res.json({
      days,
      favorites: Number(fav?.n ?? 0),
      recent: Number(rec?.n ?? 0),
      // null = 这个库还没有 saves 表，前端据此整块隐藏云存档，而不是显示「0 份」
      saves: saves ? { count: Number(saves.n), bytes: Number(saves.bytes) } : null,
      topPlatform: topPlatform?.platform || null,
      lastPlayedAt: played?.last ? new Date(played.last).getTime() : null,
    })
  } catch (e) {
    next(e)
  }
})

/* ------------------------------------------------------------------ */
/*  账号与安全                                                         */
/* ------------------------------------------------------------------ */

/** 改完密码 / 换绑邮箱 / 主动登出之后，把令牌版本 +1 并给当前设备换一张新令牌 */
async function rotateToken(userId) {
  await query('UPDATE users SET token_version = token_version + 1 WHERE id = ?', [userId])
  const row = await queryOne('SELECT * FROM users WHERE id = ?', [userId])
  return { row, token: signToken(userId, tokenVersionOf(row)) }
}

/* ---------------- 再确认一次是本人（reauth） ---------------- */

/** 往**当前**邮箱发一封 reauth 验证码 */
meRouter.post('/reauth/request-code', async (req, res, next) => {
  try {
    const email = String(req.user.email || '').trim().toLowerCase()
    if (!isEmail(email)) return res.status(400).json({ error: '账号没有可用的邮箱' })
    res.json({ ok: true, ...(await issueCode(req, email, 'reauth', req.user.id)) })
  } catch (e) {
    sendCodeError(res, next, e)
  }
})

/**
 * 报出当前密码或当前邮箱收到的验证码，换一张 10 分钟的 reauth 凭证。
 * 换绑邮箱、首次设置密码都要它（见 auth.js 的 signReauthToken）。
 * 拆成单独一步，是为了让「新邮箱验证码填错」不会顺带把旧邮箱那张码也用掉。
 */
meRouter.post('/reauth', async (req, res, next) => {
  try {
    const gate = take(`me:reauth:${req.user.id}`, 10, 15 * 60_000)
    if (!gate.ok) return res.status(429).json({ error: '尝试次数过多，请稍后再试', retryAfter: gate.retryAfter })
    const password = String(req.body?.currentPassword || '')
    const code = String(req.body?.code || '').trim()
    if (password) {
      if (!req.user.password_hash || !(await verifyPassword(password, req.user.password_hash))) {
        return res.status(401).json({ error: '当前密码不正确' })
      }
    } else if (code) {
      await verifyCode(String(req.user.email).trim().toLowerCase(), 'reauth', code, req.user.id)
    } else {
      return res.status(400).json({ error: '请填写当前密码或邮箱验证码' })
    }
    res.json({ reauthToken: signReauthToken(req.user.id, tokenVersionOf(req.user)), expiresIn: REAUTH_TTL_SECONDS })
  } catch (e) {
    sendCodeError(res, next, e)
  }
})

function requireReauth(req, res) {
  if (reauthTokenValid(String(req.body?.reauthToken || ''), req.user)) return true
  res.status(403).json({ error: '请先确认是你本人操作', code: 'reauth_required' })
  return false
}

/**
 * 换绑邮箱第一步：往**新**邮箱发验证码。
 *
 * 码是发给新地址的，收得到才说明那个邮箱真是他的 —— 发给旧地址等于没验证新地址，
 * 填错一个字母就把账号绑到一个永远收不到信的地方，之后再也登不进来。
 * 验证码绑定了当前用户 id（见 codes.js 的 userId 参数）：
 * 不绑的话，A 拿自己那封「换绑到 x@y」的码就能去把 B 的账号也换绑成 x@y。
 */
meRouter.post('/email/request-code', async (req, res, next) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase()
    if (!isEmail(email)) return res.status(400).json({ error: '邮箱格式不正确' })
    if (email === String(req.user.email).toLowerCase()) {
      return res.status(400).json({ error: '这已经是你当前的邮箱了' })
    }
    /*
      ⚠️ 这里**不再**先查占用并回 409（2026-11-17）：那样任何登录用户都能拿这条接口
      逐个探测「某个邮箱有没有在本站注册」—— 而注册账号是免费的。
      现在一律照发；「已被占用」留到第二步、他证明了自己收得到这个邮箱之后再说，
      那时这句话只说给邮箱的主人听。代价是占用的情况下要多等一封信，可以接受。
    */
    res.json({ ok: true, ...(await issueCode(req, email, 'bind', req.user.id)) })
  } catch (e) {
    sendCodeError(res, next, e)
  }
})

/**
 * 换绑邮箱第二步：验码并落库。
 *
 * 会顺带把其它设备踢下线（token_version +1）：邮箱就是这个站的登录凭证，
 * 换了邮箱还留着旧会话的话，「我怀疑号被盗了所以换邮箱」这个动作等于没做。
 * 当前设备直接换一张新令牌，用户自己不会被踢。
 */
meRouter.post('/email', async (req, res, next) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase()
    if (!isEmail(email)) return res.status(400).json({ error: '邮箱格式不正确' })
    // 只证明了能收新邮箱还不够：偷到令牌的人收得到他自己的邮箱。必须先证明拥有旧邮箱或密码。
    if (!requireReauth(req, res)) return
    await verifyCode(email, 'bind', String(req.body.code || ''), req.user.id)

    // 验码这十分钟里可能有别人注册了同一个邮箱，所以这里必须再查一次。
    // 唯一索引 uniq_email 是最后一道，但撞上时报的是 ER_DUP_ENTRY，
    // 兜底处理器会翻成「服务器内部错误」—— 用户完全看不懂。
    const taken = await queryOne('SELECT id FROM users WHERE email = ?', [email])
    if (taken && taken.id !== req.user.id) return res.status(409).json({ error: '这个邮箱已经注册过了' })

    const oldEmail = String(req.user.email || '').trim().toLowerCase()
    try {
      await query('UPDATE users SET email = ? WHERE id = ?', [email, req.user.id])
    } catch (e) {
      // 上面查过没人占，到这里之间被另一条路（注册 / 验证码登录建号）抢先了：撞 uniq_email 不是 500
      if (e?.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: '这个邮箱已经注册过了' })
      throw e
    }
    // 新邮箱刚验过码，归属已证明；清密码那套只针对 NULL 的老号（见 routes/auth.js 的 markEmailVerified），
    // 这里是本人在换绑，密码保留
    try {
      await query('UPDATE users SET email_verified_at = NOW() WHERE id = ?', [req.user.id])
    } catch (e) {
      if (e?.code !== 'ER_BAD_FIELD_ERROR') throw e
    }
    const { row, token } = await rotateToken(req.user.id)
    if (isEmail(oldEmail) && oldEmail !== email) {
      sendEmailChangedNotice(oldEmail, email).catch((e) => console.error('[me] 换绑通知旧邮箱失败：', e?.message))
    }
    res.json({ token, user: await publicWithData(row) })
  } catch (e) {
    sendCodeError(res, next, e)
  }
})

/**
 * 设置 / 修改登录密码。
 *
 * 验证码登录的账号 password_hash 是空串：首次设置要先拿一张 reauth 凭证
 * （当前邮箱验证码），只凭登录令牌不够 —— 令牌可能是偷来的。
 * 已经有密码的则必须报出旧密码：只凭一张令牌就能改密码的话，
 * 一台没锁屏的电脑就足够让别人把账号彻底接管过去。
 */
meRouter.put('/password', async (req, res, next) => {
  try {
    const password = String(req.body.password || '')
    const passwordError = passwordValidationError(password)
    if (passwordError) return res.status(400).json({ error: passwordError })

    // bcrypt 是纯 JS、会占住事件循环；也防止拿着偷来的令牌无限猜当前密码。
    const gate = take(`me:password:${req.user.id}`, 10, 3600_000)
    if (!gate.ok) return res.status(429).json({ error: '操作过于频繁，请稍后再试', retryAfter: gate.retryAfter })

    const hasPassword = Boolean(req.user.password_hash)
    // 第一次设密码同样要先确认本人：否则偷到令牌的人先设个密码，再拿密码去换绑邮箱，
    // 换绑那一道 reauth 就被绕过去了。
    if (!hasPassword && !requireReauth(req, res)) return
    if (hasPassword) {
      const current = String(req.body.currentPassword || '')
      if (!current) return res.status(400).json({ error: '请先填写当前密码' })
      if (!(await verifyPassword(current, req.user.password_hash))) {
        return res.status(401).json({ error: '当前密码不正确' })
      }
    }

    await query('UPDATE users SET password_hash = ? WHERE id = ?', [await hashPassword(password), req.user.id])
    // 改密码就该把其它设备踢下线，否则「密码被人知道了所以改密码」这个动作是白做的
    const { row, token } = await rotateToken(req.user.id)
    res.json({ token, user: await publicWithData(row), hadPassword: hasPassword })
  } catch (e) {
    next(e)
  }
})

/**
 * 退出所有设备。
 *
 * JWT 是无状态的，我们手里没有「已签发令牌」的名单，所以没法逐个删。
 * 做法是把 users.token_version +1，所有带旧版本号的令牌在 requireUser 那里当场作废
 * （见 server/src/auth.js 的注释）。当前设备换一张新的，不用重新登录。
 */
meRouter.post('/logout-all', async (req, res, next) => {
  try {
    const { row, token } = await rotateToken(req.user.id)
    res.json({ token, user: await publicWithData(row) })
  } catch (e) {
    next(e)
  }
})

/* ------------------------------------------------------------------ */
/*  注销账号                                                           */
/* ------------------------------------------------------------------ */

/** 管理员不给自己删。删完了就没人能进后台了，而这事从个人中心一键触发太容易误操作 */
function refuseIfAdmin(req, res) {
  if (req.user.role === 'admin') {
    res.status(403).json({ error: '管理员账号不能自助注销，请先把角色改回普通用户' })
    return true
  }
  return false
}

/** 注销第一步：往当前邮箱发一封确认码 */
meRouter.post('/delete/request-code', async (req, res, next) => {
  try {
    if (refuseIfAdmin(req, res)) return
    const email = String(req.user.email).trim().toLowerCase()
    res.json({ ok: true, ...(await issueCode(req, email, 'delete', req.user.id)) })
  } catch (e) {
    sendCodeError(res, next, e)
  }
})

/**
 * 注销第二步：验码并删号。
 *
 * 为什么要一封邮件而不是只弹个「确定吗」：删号不可逆，而个人中心是登录态下的页面 ——
 * 一台没锁屏的电脑、一个借出去的浏览器都能点到这里。要求收信等于再确认一次「人还在」。
 *
 * 收藏 / 最近 / 云存档都挂在 users.id 的外键上（ON DELETE CASCADE），
 * 删这一行数据库会自己把它们清干净，不需要应用层再逐张表删。
 */
meRouter.delete('/', async (req, res, next) => {
  try {
    if (refuseIfAdmin(req, res)) return
    const email = String(req.user.email).trim().toLowerCase()
    await verifyCode(email, 'delete', String(req.body?.code || ''), req.user.id)
    // 评分聚合是 games 上的冗余列，级联删明细时数据库不会替我们降 ——
    // 先记下他投过哪些游戏，删完再重算（见 ratings-repo.js）
    await withTransaction(async (run) => {
      const ratedRows = await run('SELECT DISTINCT game_id FROM game_ratings WHERE user_id = ?', [req.user.id])
      const rated = [...new Set(ratedRows.map((row) => Number(row.game_id)).filter(Number.isFinite))]
      await run('DELETE FROM users WHERE id = ?', [req.user.id])
      if (rated.length) await run(recomputeSql(rated.length), rated)
    })
    res.json({ ok: true })
  } catch (e) {
    sendCodeError(res, next, e)
  }
})
