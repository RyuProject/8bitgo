/**
 * 云存档。
 *
 * 存档**跟着账号走**：必须登录才有云存档，换台电脑、换个浏览器都还在。
 * 没登录的用户不走这里 —— 前端会把存档落在浏览器里（IndexedDB）或者让他下载成文件，
 * 见 src/services/saves.ts。
 *
 * 两种引擎的存档不是一回事，所以用 runtime 区分、互不覆盖：
 *   emulatorjs  内存快照（整台机器某一帧的状态），NES 约 20KB、GBA 几十 KB
 *   jsdos       DOS 文件系统变更，或 Sockdrive 被改过的磁盘扇区
 *   html5       接入本站存档桥的网页游戏存档包（例如 PvZ 的 userdata ZIP）
 *   dolphin     GC / Wii 整机状态；云端单份上限 10 MiB，超限时安全回落到浏览器 / 文件
 *
 * 存档是二进制的，所以这里用 express.raw 收，不走全局的 express.json。
 */
import { Router } from 'express'
import express from 'express'
import { randomUUID } from 'node:crypto'
import { query, queryOne, withTransaction } from '../db.js'
import { requireUser } from '../auth.js'
import { envNumber } from '../resource-limits.js'

/** 云端单份存档默认 10 MiB；MEDIUMBLOB 只有 16 MiB，应用上限必须低于列的硬上限 */
export const MAX_SAVE_BYTES = envNumber('SAVE_MAX_BYTES', 10 * 1024 * 1024, { min: 1024, max: 10 * 1024 * 1024 })
/** 每人最多存多少份，防止有人拿它当网盘 */
export const MAX_SAVES_PER_USER = envNumber('SAVE_MAX_PER_USER', 200, { max: 1000 })
/**
 * 每人总共能占多少字节。
 *
 * ⚠️ 只数份数是拦不住「拿它当网盘」的：200 份 × 单份 10MB = **一个账号 2GB**，
 * 而账号是邮箱验证码免费注册的。正常存档 20KB～500KB，把每份都撑到 10MB
 * 只有一个目的。份数管的是「别开太多格」，字节数才管得住体积。
 */
export const MAX_TOTAL_BYTES = envNumber('SAVE_MAX_TOTAL_BYTES', 64 * 1024 * 1024, { min: 1024, max: 1024 * 1024 * 1024 })
/** 每个游戏的存档位。0 是普通主存档；Sockdrive 用 1，避免和旧 DOS 文件层变更包混用。 */
const MAX_SLOT = 9

/** 只认已知的引擎名，别让人往库里塞任意字符串 */
const RUNTIMES = new Set(['emulatorjs', 'jsdos', 'cloudgame', 'jsnes', 'jssnes', 'binjgb', 'gbajs2', 'iodinegba', 'eka2l1', 'ruffle', 'awayfl', 'webretro', 'j2me', 'html5', 'ppsspp', 'dolphin', 'play'])
const REVISION_RE = /^[A-Za-z0-9._:-]{1,80}$/

/** null 是旧客户端；新客户端必须同时给“新版本”和“我基于哪个旧版本”。 */
export function saveRevisionHeaders(headers) {
  const revision = String(headers?.['x-save-revision'] || '').trim()
  const parent = String(headers?.['x-save-parent-revision'] || '').trim()
  if (!revision && !parent) return { ok: true, versioned: false, revision: randomUUID(), parent: null }
  if (!REVISION_RE.test(revision) || !REVISION_RE.test(parent) || revision === 'none' || revision === 'legacy' || revision === parent) {
    return { ok: false }
  }
  return { ok: true, versioned: true, revision, parent }
}

/**
 * 删除也要带上列表看到的版本。否则设备 A 打开“我的存档”后，设备 B 保存了新进度，
 * A 再点旧页面的删除会无声删掉 B 的新进度；用户行锁只负责串行，版本头才负责判新旧。
 * 头缺失仍视为旧客户端，避免本次升级让已经发出去的旧前端全部无法清理自己的存档。
 */
export function saveDeleteRevisionHeader(headers) {
  const revision = String(headers?.['x-save-delete-revision'] || '').trim()
  if (!revision) return { ok: true, revision: null }
  if (!REVISION_RE.test(revision)) return { ok: false }
  return { ok: true, revision }
}

/** 旧行还没有 revision；用稳定哨兵让第一次新版覆盖同样能做条件写。 */
const currentRevision = (row) => row ? String(row.revision || 'legacy') : 'none'

/** 零字节行只记录删除版本，读取列表和配额时忽略，防止迟到的首次保存复活已删除进度。 */
export const isDeletedSave = (row) => Boolean(row && Number(row.size) === 0)
const deletedSaveRevision = () => `deleted:${randomUUID()}`

/** 删除也占用一个版本，直到下次保存覆盖。空行不计入玩家存档数量或空间。 */
export async function markSaveDeleted(run, coordinates, parent) {
  const [userId, runtime, slug, slot] = coordinates
  const revision = deletedSaveRevision()
  await run(
    `INSERT INTO saves (user_id, runtime, game_slug, slot, size, data, revision, parent_revision)
     VALUES (?, ?, ?, ?, 0, ?, ?, ?)
     ON DUPLICATE KEY UPDATE size = 0, data = VALUES(data), revision = VALUES(revision),
                             parent_revision = VALUES(parent_revision), updated_at = CURRENT_TIMESTAMP`,
    [userId, runtime, slug, slot, Buffer.alloc(0), revision, parent],
  )
  return revision
}

/**
 * 同版本重试只有在「父版本也相同、字节也完全相同」时才是幂等重放。
 * 只看 revision 会让请求复用当前版本号却改写内容，或伪造不同父版本后绕过乐观锁。
 */
export function isSaveReplay(existing, revisions, data) {
  return Boolean(
    existing && revisions?.versioned &&
    String(existing.revision || 'legacy') === revisions.revision &&
    String(existing.parent_revision || '') === revisions.parent &&
    Buffer.isBuffer(existing.data) && Buffer.isBuffer(data) && existing.data.equals(data),
  )
}

/**
 * 存档的 key 是 slug；本地文件没有 slug，前端会给个 `local:文件名` 的形式 ——
 * 而文件名完全可能是中文、日文的（`local:超级马里奥.zip`），
 * 所以这里不能限定 ASCII，只挡真正会出问题的字符：
 * 斜杠（会把路由打断）、反斜杠、控制字符。
 *
 * ⚠️ 2026-09-11：原来连**空格**也挡了（`\s`），于是这条路对绝大多数真实 ROM 文件名
 * 直接失效 —— `local:Super Mario Bros (USA).nes` 一律 400「游戏标识不合法」。
 * 玩家自己拖进来的 ROM 因此**永远存不上云**（界面照实报错，不是静默丢数据，
 * 但这个功能等于不存在）。空格在路径段里编码之后完全合法，没有任何理由挡它。
 * 仍然挡掉的是：斜杠 / 反斜杠（打断路由）、控制字符、以及首尾空白
 * （首尾空白会让「看起来一样」的两个 key 指向不同存档，那是另一种坑）。
 */
const SLUG_RE = /^[^/\\\u0000-\u001f\u007f]{1,160}$/u
export const slugOk = (v) => SLUG_RE.test(v) && v === v.trim()

/**
 * 这一次写入放不放行。纯函数，好测（`npm run test:save-quota`）。
 *
 * @param used   {count, bytes} 这个用户当前占用的份数和总字节
 * @param oldSize 要覆盖的那一格原来多大；新开一格传 0
 * @param newSize 这次要写多少字节
 * @returns null = 放行；否则 {status, error}
 *
 * 两条规则：
 *  · 新开一格才查份数 —— 覆盖已有存档不该因为份数满了而失败；
 *  · 体积**只在变大时**才查。玩家玩到一半突然存不上，比拒绝新建难受得多，
 *    所以「存得比原来小或一样大」永远放行 —— 那不会让占用继续涨，
 *    人也不至于被卡在一局里出不来。
 */
export function saveQuotaError(used, oldSize, newSize) {
  const isNew = oldSize === 0
  if (isNew && used.count >= MAX_SAVES_PER_USER) {
    return { status: 409, error: `云存档最多 ${MAX_SAVES_PER_USER} 份，请先删掉一些` }
  }
  if (newSize <= oldSize) return null
  const after = used.bytes - oldSize + newSize
  if (after > MAX_TOTAL_BYTES) {
    const mb = Math.round(MAX_TOTAL_BYTES / 1024 / 1024)
    return { status: 409, error: `云存档总共最多 ${mb}MB，请先删掉一些` }
  }
  return null
}

export const savesRouter = Router()

// 云存档必须登录 —— 这就是它和「浏览器里的存档」最本质的区别
savesRouter.use(requireUser)

/**
 * 一份存档的坐标校验。**纯函数**，不碰 req / res。
 *
 * 单独拎出来是因为开放平台那条路（`/api/open/v1/saves`）也要用它，
 * 而那边的错误体是 OAuth 形状、和站内不是一套 —— 共用「怎么判」，各写各的「怎么回」。
 * 两边各判一遍的话，哪天加个引擎名只会改其中一处，
 * 而症状是「站内能存，第三方说未知的引擎」。
 *
 * @returns {{ ok: true, runtime, slug, slot } | { ok: false, reason: 'runtime'|'slug'|'slot' }}
 */
export function saveCoords({ runtime, slug, slot }) {
  const rt = String(runtime || '')
  // ⚠️ 这里**不要**再 decodeURIComponent：Express 取路由参数时已经解过一次了。
  // 再解一次的话，名字里带 % 的文件（`local:100%.zip`）会被解坏甚至抛错。
  // 编码本身就坏掉的路径（%zz）Express 会自己按 400 挡掉，轮不到我们。
  const sl = String(slug || '')
  const n = Number(slot ?? 0)
  if (!RUNTIMES.has(rt)) return { ok: false, reason: 'runtime' }
  if (!slugOk(sl)) return { ok: false, reason: 'slug' }
  if (!Number.isInteger(n) || n < 0 || n > MAX_SLOT) return { ok: false, reason: 'slot' }
  return { ok: true, runtime: rt, slug: sl, slot: n }
}

/** 站内那一侧：校验不过就直接回站内形状的错 */
function coords(req, res) {
  const c = saveCoords({ runtime: req.params.runtime, slug: req.params.slug, slot: req.query.slot })
  if (c.ok) return { runtime: c.runtime, slug: c.slug, slot: c.slot }
  const msg = c.reason === 'runtime' ? '未知的引擎' : c.reason === 'slug' ? '游戏标识不合法' : '存档位不合法'
  res.status(400).json({ error: msg })
  return null
}

/** 我的存档清单（只给元信息，不带存档内容 —— 列表页不需要几百 KB 的二进制） */
savesRouter.get('/', async (req, res, next) => {
  try {
    const rows = await query(
      `SELECT runtime, game_slug, slot, size, revision, created_at, updated_at
         FROM saves WHERE user_id = ? AND size > 0 ORDER BY updated_at DESC`,
      [req.user.id],
    )
    res.json(
      rows.map((r) => ({
        runtime: r.runtime,
        gameSlug: r.game_slug,
        slot: r.slot,
        size: r.size,
        revision: r.revision || 'legacy',
        createdAt: new Date(r.created_at).getTime(),
        updatedAt: new Date(r.updated_at).getTime(),
      })),
    )
  } catch (e) {
    next(e)
  }
})

/**
 * 单份存档的元信息。
 * 界面上要显示「云端有存档，3 分钟前」，为这个去下载整份二进制太浪费。
 *
 * 没有存档时回 **204 而不是 404**：这个端点问的是「有没有」，「没有」是一个
 * 正常答案，不是错误。原来回 404 的后果是每个登录玩家打开任何一款没存过档的
 * 游戏，控制台就多一条红色的
 *   GET /api/saves/ruffle/<slug>/meta?slot=0 404 (Not Found)
 * —— 前端本来就把它当「没有」处理（saves.ts 的 saveInfo），功能没坏，但这条红字
 * 会盖在真正的报错上面，也会污染以后接的错误监控。二进制那条 GET 保持 404：
 * 那是「你点了读档但东西不在」，确实是异常。
 */
savesRouter.get('/:runtime/:slug/meta', async (req, res, next) => {
  try {
    const c = coords(req, res)
    if (!c) return
    const row = await queryOne(
      'SELECT size, revision, created_at, updated_at FROM saves WHERE user_id = ? AND runtime = ? AND game_slug = ? AND slot = ?',
      [req.user.id, c.runtime, c.slug, c.slot],
    )
    // 204：问到了，答案是「没有」。别用 404 —— 见上面注释
    if (!row) return res.status(204).end()
    if (isDeletedSave(row)) {
      res.setHeader('x-save-revision', currentRevision(row))
      return res.json({ size: 0, revision: currentRevision(row), deleted: true })
    }
    res.json({
      size: row.size,
      revision: row.revision || 'legacy',
      createdAt: new Date(row.created_at).getTime(),
      updatedAt: new Date(row.updated_at).getTime(),
    })
  } catch (e) {
    next(e)
  }
})

/** 取存档（二进制） */
savesRouter.get('/:runtime/:slug', async (req, res, next) => {
  try {
    const c = coords(req, res)
    if (!c) return
    const row = await queryOne(
      'SELECT data, size, revision, updated_at FROM saves WHERE user_id = ? AND runtime = ? AND game_slug = ? AND slot = ?',
      [req.user.id, c.runtime, c.slug, c.slot],
    )
    if (!row || isDeletedSave(row)) {
      if (row) res.setHeader('x-save-revision', currentRevision(row))
      return res.status(404).json({ error: '没有存档', revision: row ? currentRevision(row) : 'none' })
    }
    res.setHeader('content-type', 'application/octet-stream')
    res.setHeader('x-save-updated-at', String(new Date(row.updated_at).getTime()))
    res.setHeader('x-save-revision', row.revision || 'legacy')
    res.send(row.data)
  } catch (e) {
    next(e)
  }
})

/** 存档（二进制，覆盖同一格） */
/**
 * 收二进制的存档体。
 *
 * express.raw 超限时抛的是 PayloadTooLargeError，直接交给全局错误处理器会变成 500 ——
 * 玩家看到「服务器错误」，完全不知道是自己的存档太大。这里翻译成 413 和一句人话。
 */
const rawSaveBody = express.raw({ type: () => true, limit: MAX_SAVE_BYTES })
function readSaveBody(req, res, next) {
  rawSaveBody(req, res, (err) => {
    if (!err) return next()
    if (err.type === 'entity.too.large' || err.status === 413) {
      return res.status(413).json({ error: '存档太大' })
    }
    next(err)
  })
}

savesRouter.put(
  '/:runtime/:slug',
  readSaveBody,
  async (req, res, next) => {
    try {
      const c = coords(req, res)
      if (!c) return
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        return res.status(400).json({ error: '存档是空的' })
      }
      if (req.body.length > MAX_SAVE_BYTES) {
        return res.status(413).json({ error: '存档太大' })
      }
      const revisions = saveRevisionHeaders(req.headers)
      if (!revisions.ok) return res.status(400).json({ error: '存档版本头不合法' })

      /*
        ⚠️ 配额的「查」和「写」必须在**同一个事务、同一把锁**下面。

        原来这里是三条各自取连接的语句：查这一格原来多大 → 查这个人一共占了多少 →
        判定 → 写。中间没有事务也没有锁，于是并发 PUT **不同档位**（不同 slot 不撞主键）
        时，每一条读到的都是同一个旧的 SUM(size)，全部通过 `after > MAX_TOTAL_BYTES`
        那一关。单账号可以稳定超出 64MB 上限，撑的是数据库磁盘（存档是 BLOB）。
        而这条路由**一道限流都没有**，所以没有别的东西能兜住它。

        锁的是 users 那一行而不是 saves 的行：新开一格时 saves 里根本没有行可锁，
        FOR UPDATE 锁不住不存在的行（间隙锁的行为还取决于隔离级别和索引，不能押在上面）。
        users 行一定存在，锁它等于把「这个人的存档写入」串行化 ——
        代价只落在同一个账号自己并发存档的时候，那本来就该排队。
      */
      const result = await withTransaction(async (run) => {
        // 这一行只为拿锁，取什么列不重要
        await run('SELECT id FROM users WHERE id = ? FOR UPDATE', [req.user.id])

        // 份数 + 总字节一起查，判定交给 saveQuotaError（纯函数，规则写在它头上）
        const existing = (await run(
          'SELECT size, revision, parent_revision FROM saves WHERE user_id = ? AND runtime = ? AND game_slug = ? AND slot = ?',
          [req.user.id, c.runtime, c.slug, c.slot],
        ))[0]
        const current = currentRevision(existing)
        if (revisions.versioned) {
          // 响应丢失后的同版本重试必须幂等；否则客户端会把“其实已经成功”误报成冲突。
          if (existing && current === revisions.revision && String(existing.parent_revision || '') === revisions.parent) {
            // 普通覆盖只读元信息；仅疑似重放时取出旧二进制比较，减少每次存档的数据库传输。
            const rows = await run(
              'SELECT data FROM saves WHERE user_id = ? AND runtime = ? AND game_slug = ? AND slot = ?',
              [req.user.id, c.runtime, c.slug, c.slot],
            )
            if (isSaveReplay({ ...existing, data: rows[0]?.data }, revisions, req.body)) {
              return { denied: null, revision: current, idempotent: true, size: Number(existing.size) }
            }
          }
          if (revisions.parent !== current) {
            return { denied: null, conflict: true, revision: current }
          }
        }
        const used = (await run(
          'SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM saves WHERE user_id = ? AND size > 0',
          [req.user.id],
        ))[0]
        const denied = saveQuotaError(
          { count: Number(used?.n ?? 0), bytes: Number(used?.bytes ?? 0) },
          Number(existing?.size ?? 0),
          req.body.length,
        )
        if (denied) return { denied }

        /**
         * ⚠️ updated_at 必须显式写，不能指望列上的 ON UPDATE CURRENT_TIMESTAMP。
         *
         * MySQL 在「所有列的新值和旧值都一样」时不会真的更新这一行，
         * ON UPDATE CURRENT_TIMESTAMP 也就不触发。玩家在同一帧反复存档
         * （或者 DOS 的变更包一个字节没变），时间戳就永远停在第一次那一下，
         * 界面上的「最后存档时间」跟着一起卡住。
         */
        await run(
          `INSERT INTO saves (user_id, runtime, game_slug, slot, size, data, revision, parent_revision)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE size = VALUES(size), data = VALUES(data),
                                   revision = VALUES(revision),
                                   parent_revision = VALUES(parent_revision),
                                   updated_at = CURRENT_TIMESTAMP`,
          [req.user.id, c.runtime, c.slug, c.slot, req.body.length, req.body, revisions.revision, revisions.parent],
        )
        return { denied: null, revision: revisions.revision, size: req.body.length }
      })
      if (result.denied) return res.status(result.denied.status).json({ error: result.denied.error })
      if (result.conflict) {
        return res.status(409).json({
          code: 'save_conflict',
          error: '云存档在另一台设备上已有更新；本地进度已保留，再次手动保存可确认覆盖',
          currentRevision: result.revision,
        })
      }
      res.setHeader('x-save-revision', result.revision)
      res.json({ ok: true, size: result.size, revision: result.revision, updatedAt: Date.now() })
    } catch (e) {
      next(e)
    }
  },
)

/** 删存档 */
savesRouter.delete('/:runtime/:slug', async (req, res, next) => {
  try {
    const c = coords(req, res)
    if (!c) return
    const expected = saveDeleteRevisionHeader(req.headers)
    if (!expected.ok) return res.status(400).json({ error: '存档删除版本头不合法' })
    const result = await withTransaction(async (run) => {
      // 与 PUT 共用 users 行锁：不让“查版本 → 删除”穿过另一台设备的保存事务。
      await run('SELECT id FROM users WHERE id = ? FOR UPDATE', [req.user.id])
      const existing = (await run(
        'SELECT size, revision FROM saves WHERE user_id = ? AND runtime = ? AND game_slug = ? AND slot = ?',
        [req.user.id, c.runtime, c.slug, c.slot],
      ))[0]
      const current = currentRevision(existing)
      if (isDeletedSave(existing)) return { conflict: false, revision: current }
      if (expected.revision && expected.revision !== current) {
        return { conflict: true, revision: current }
      }
      // 即使槽尚未创建，也要记录删除，阻止在途的首次保存随后复活它。
      const revision = await markSaveDeleted(run, [req.user.id, c.runtime, c.slug, c.slot], current)
      return { conflict: false, revision }
    })
    if (result.conflict) {
      return res.status(409).json({
        code: 'save_conflict',
        error: '云存档在另一台设备上已有更新，未删除；请刷新后确认',
        currentRevision: result.revision,
      })
    }
    res.setHeader('x-save-revision', result.revision)
    res.json({ ok: true, revision: result.revision })
  } catch (e) {
    next(e)
  }
})
