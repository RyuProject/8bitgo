import { Router } from 'express'
import { withTransaction } from '../db.js'
import { requireAdmin, requireAbility, roleOfRequest } from '../auth.js'
import { ROLE_ABILITIES, isStaff } from '../../../shared/roles.js'
import { postApiToRow, buildUpsert } from '../mappers.js'
import { upsertGamesInTransaction, adminStats } from '../games-repo.js'
import { invalidateContent } from '../content.js'
import { queueGameSearchPush, queuePostSearchPush } from '../search-push.js'
import { startupStats } from '../startup-metrics.js'
import { diagnosticById, diagnosticGroups, diagnosticSamples } from '../startup-diagnostics.js'
import { StartupDiagnosticsApiError, startupDiagnosticsApiData } from '../startup-diagnostics-api.js'
import { validateAdminImportPayload } from '../admin-import.js'
import { getVolcTranslationUsage } from '../translation-usage.js'
import { isTranslateConfigured } from '../translate.js'
import { collectAdminHealth } from '../admin-health.js'
import { issueRomUploadCredential, romUploadSigningSecret } from '../rom-upload-credential.js'
import { recordRomUploadMetric, romUploadStats } from '../rom-upload-metrics.js'

export const adminRouter = Router()

/**
 * 后台上传用的短期 Worker 凭据（见 rom-upload-credential.js）。权限点与「ROM 存储」页同一个 site:manage；
 * 没配签名密钥时回 503 + code，页面据此退回手填口令，而不是让上传在 Worker 那边才 401。
 */
adminRouter.get('/rom-upload-credential', requireAbility('site:manage'), (_req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  const secret = romUploadSigningSecret()
  if (!secret) return res.status(503).json({ error: '服务器未配置 ROM_UPLOAD_SIGNING_SECRET，请手填 Worker 口令', code: 'not_configured' })
  res.json(issueRomUploadCredential({ secret }))
})

/**
 * 后台登录门。只确认「这张凭证能不能进后台」，不为了验证身份顺手查询或泄露业务数据。
 *
 * 从「只放管理员」改成「放所有有权限点的角色」，并且**把角色和权限点一起回给前端** ——
 * 志愿者也要进得来，进来之后导航按这份权限收窄（见 src/admin/AdminLayout.tsx）。
 * 前端拿这份清单只是为了别画出点了会 403 的按钮；真正拦人的是各路由上的 requireAbility。
 */
adminRouter.get('/verify', async (req, res, next) => {
  try {
    const role = await roleOfRequest(req)
    if (!isStaff(role)) return res.status(403).json({ error: '需要后台权限（后台口令、管理员或志愿者账号）' })
    res.setHeader('Cache-Control', 'no-store')
    res.json({ ok: true, role, abilities: ROLE_ABILITIES[role] })
  } catch (e) {
    next(e)
  }
})

/** 管理员可查看已持久化的火山字符用量；不暴露任何翻译密钥。 */
adminRouter.get('/translation-usage', requireAbility('games:edit'), async (_req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-store')
    res.json({
      ...await getVolcTranslationUsage(),
      volcConfigured: isTranslateConfigured(),
    })
  } catch (e) {
    next(e)
  }
})

/**
 * 批量导入内置数据（首次初始化用）：
 *   POST /api/admin/import { games?: Game[], posts?: Post[] }
 * 前端「后台 → 数据」里点「导入到数据库」会调用这里。
 */
adminRouter.post('/import', requireAdmin, async (req, res, next) => {
  try {
    const { error, gameList, postList } = validateAdminImportPayload(req.body)
    if (error) return res.status(400).json({ error })

    // 游戏、文章和关联表放进同一事务；验证已在第一条写库之前完成。
    await withTransaction(async (run) => {
      await upsertGamesInTransaction(run, gameList)
      for (const p of postList) {
        const row = postApiToRow(p)
        const beforeRows = await run(
          'SELECT id, title, excerpt, content FROM posts WHERE slug = ? FOR UPDATE',
          [p.slug],
        )
        const { sql, values } = buildUpsert('posts', row, 'slug')
        await run(sql, values)
        const [{ id }] = await run('SELECT id FROM posts WHERE slug = ?', [p.slug])
        if (beforeRows.length) {
          const before = beforeRows[0]
          const dirty = []
          if (before.title !== row.title) dirty.push('title_i18n')
          if ((before.excerpt ?? '') !== (row.excerpt ?? '')) dirty.push('excerpt_i18n')
          if ((before.content ?? '') !== (row.content ?? '')) dirty.push('content_i18n')
          if (dirty.length) {
            await run(`UPDATE posts SET ${dirty.map((column) => `\`${column}\` = NULL`).join(', ')} WHERE id = ?`, [id])
          }
        }
        await run('DELETE FROM post_tags WHERE post_id = ?', [id])
        const tags = [...new Set((p.tags ?? []).map((t) => String(t).trim()).filter(Boolean))]
        if (tags.length) {
          await run(
            `INSERT INTO post_tags (post_id, tag) VALUES ${tags.map(() => '(?, ?)').join(', ')}`,
            tags.flatMap((t) => [id, t]),
          )
        }
      }
    })
    const result = { games: gameList.length, posts: postList.length }

    // 批量导入后让 SSR 缓存立即失效，前台不用等 60 秒
    try {
      invalidateContent()
    } catch (error) {
      console.error('[admin/import] 数据已提交，但清理内容缓存失败：', error?.message || error)
    }
    // 一次导入可能有上百款，统一进入队列后由各自的批量接口合并提交。
    // ⚠️ 百度普通收录有每日配额（新站常见 10~100 条），批量导入几乎必然会把它推满；
    // 剩下的靠每日兜底任务（cd server && npm run baidu）按天补交。
    for (const game of gameList) {
      try {
        queueGameSearchPush(game)
      } catch (error) {
        console.error(`[admin/import] ${game.slug} 已导入，但加入游戏搜索推送队列失败：`, error?.message || error)
      }
    }
    // 文章同样要推。这里只推已发布的：导入包里常常混着草稿。
    for (const post of postList) {
      if (post.published !== false) {
        try {
          queuePostSearchPush(post)
        } catch (error) {
          console.error(`[admin/import] ${post.slug} 已导入，但加入文章搜索推送队列失败：`, error?.message || error)
        }
      }
    }
    res.json({ ok: true, ...result })
  } catch (e) {
    next(e)
  }
})

/**
 * 后台概览的全库聚合：游戏总数 / 上下架数 / 已绑定 ROM 数 / 累计游玩 / 文章数。
 *
 * 这些必须在数据库里算。v1 是把全库拉进浏览器再 reduce，上千款游戏时
 * 光是为了首页那几个数字就要下载整个目录。
 */
adminRouter.get('/stats', requireAbility('content:edit'), async (_req, res, next) => {
  try {
    res.json(await adminStats())
  } catch (e) {
    next(e)
  }
})

/** 站点运行情况、后台转换任务与待处理内容；仅站点管理员可见，避免把全站运营数据暴露给协作者。 */
adminRouter.get('/health', requireAbility('site:manage'), async (_req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-store')
    res.json(await collectAdminHealth())
  } catch (e) {
    next(e)
  }
})

/** 启动成功率与 60 秒慢启动告警；按游戏 / 运行时 / 国家分别聚合，避免在浏览器拉原始事件。 */
adminRouter.get('/startup-stats', requireAbility('content:edit'), async (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-store')
    res.json(await startupStats(req.query.days, req.query.q))
  } catch (e) {
    next(e)
  }
})

/** 上传端只发匿名分桶数据；入库前丢弃文件名、ROM key 与精确大小，供后台判断真实瓶颈。 */
adminRouter.post('/rom-upload-metrics', requireAbility('games:edit'), async (req, res, next) => {
  try {
    await recordRomUploadMetric(req.body, req)
    res.status(202).json({ ok: true })
  } catch (error) {
    if (error?.name === 'RomUploadMetricError') return res.status(400).json({ error: error.message })
    next(error)
  }
})

/** ROM 存储页性能基线；只允许站点 ROM 管理员读取，不回传单次上传记录。 */
adminRouter.get('/rom-upload-stats', requireAbility('games:edit'), async (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-store')
    res.json(await romUploadStats(req.query.days))
  } catch (error) {
    if (error?.code === 'ER_NO_SUCH_TABLE') {
      return res.status(503).json({ error: '缺少 rom_upload_metrics 表：cd server && npm run migrate' })
    }
    next(error)
  }
})

/** 启动诊断包：按错误特征归组（见 startup-diagnostics.js）。缺表时回空列表并提示迁移。 */
adminRouter.get('/startup-diagnostics', requireAbility('content:edit'), async (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-store')
    res.json(await diagnosticGroups(req.query.days, req.query.q, req.query.event, req.query.noise))
  } catch (e) {
    if (e?.code === 'ER_NO_SUCH_TABLE') return res.status(503).json({ error: '缺少 game_startup_diagnostics 表：cd server && npm run migrate' })
    next(e)
  }
})

/**
 * 面向脚本与 AI 的只读诊断接口。权限与后台错误诊断页相同；响应只含服务端脱敏后的白名单现场。
 * 两类列表各自带 nextCursor，分页时原样重复筛选参数即可固定在同一快照中读取。
 */
adminRouter.get('/startup-diagnostics/export', requireAbility('content:edit'), async (req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  try {
    res.json(await startupDiagnosticsApiData(req.query))
  } catch (error) {
    if (error instanceof StartupDiagnosticsApiError) {
      return res.status(400).json({
        apiVersion: 1,
        error: { code: error.code, message: error.message, ...(error.field ? { field: error.field } : {}) },
      })
    }
    if (error?.code === 'ER_NO_SUCH_TABLE') {
      return res.status(503).json({
        apiVersion: 1,
        error: { code: 'schema_missing', message: '启动诊断表缺失，请运行 cd server && npm run migrate' },
      })
    }
    next(error)
  }
})

adminRouter.get('/startup-diagnostics/samples', requireAbility('content:edit'), async (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-store')
    res.json({ items: await diagnosticSamples(req.query.signature, req.query.limit) })
  } catch (e) {
    next(e)
  }
})

adminRouter.get('/startup-diagnostics/:id', requireAbility('content:edit'), async (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-store')
    const item = await diagnosticById(req.params.id)
    if (!item) return res.status(404).json({ error: '诊断包不存在或已过期' })
    res.json(item)
  } catch (e) {
    next(e)
  }
})
