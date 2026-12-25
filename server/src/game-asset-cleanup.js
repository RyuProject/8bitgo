/** 游戏删除与 R2 不属于同一事务，清理任务先随游戏删除一起写入数据库。 */
import { randomUUID } from 'node:crypto'
import { query, withTransaction } from './db.js'
import { gameSubmissionWorkerConfig } from './game-submission-cleanup.js'
import { assetIndex, assetKey, assetProtected, cleanupCandidates, gameAssetRefs, isCleanupDirectory, mergeAssetRefs, payloadAssetRefs } from './game-asset-refs.js'

let running = false
let timer

async function liveReferences() {
  // 同一快照读取主表和关联表，避免跨查询时的修改让引用暂时消失。
  const [games, roms, bios, developers, links, apps, oauth, volunteers, submissions, imports, pspJobs, sockJobs] =
    await withTransaction(async run => {
      const rows = []
      for (const sql of [
        'SELECT id, cover, video, dos_system, dos_sockdrive, dos_extras, arcade_mame_disks FROM games',
        'SELECT game_id, object_key, backup_key, dos_sockdrive, bundle_assets, bundle_entry FROM game_roms',
        'SELECT object_key FROM platform_bios',
        'SELECT logo FROM developers',
        'SELECT image FROM friend_links',
        'SELECT download_url, icon FROM apps',
        'SELECT logo FROM oauth_apps',
        'SELECT payload FROM volunteer_games',
        `SELECT f.object_key FROM game_rom_submission_files f JOIN game_rom_submissions s ON s.id = f.submission_id
          WHERE s.status IN ('uploading', 'pending', 'approved')`,
        `SELECT a.final_key FROM ai_game_import_assets a JOIN ai_game_import_jobs j ON j.id = a.job_id
          WHERE j.status IN ('draft', 'uploading', 'validating', 'needs_review', 'ready', 'publishing')`,
        `SELECT source_key, target_key, expected_current_key FROM psp_conversion_jobs
          WHERE status NOT IN ('completed', 'failed')`,
        `SELECT source_key, target_object_key, expected_object_key, target_prefix, expected_sockdrive FROM sockdrive_conversion_jobs
          WHERE status NOT IN ('completed', 'failed')`,
      ]) rows.push(await run(sql))
      return rows
    })
  const byGame = new Map()
  for (const rom of roms) {
    const id = String(rom.game_id)
    if (!byGame.has(id)) byGame.set(id, [])
    byGame.get(id).push(rom)
  }
  const other = [...bios.map(r => r.object_key), ...developers.map(r => r.logo), ...links.map(r => r.image),
    ...apps.flatMap(r => [r.download_url, r.icon]), ...oauth.map(r => r.logo), ...submissions.map(r => r.object_key),
    ...imports.map(r => r.final_key), ...pspJobs.flatMap(r => [r.source_key, r.target_key, r.expected_current_key]),
    ...sockJobs.flatMap(r => [r.source_key, r.target_object_key, r.expected_object_key])].map(assetKey).filter(Boolean)
  const prefixes = sockJobs.flatMap(r => [r.target_prefix, r.expected_sockdrive]).map(assetKey).filter(Boolean).map(k => `${k}/`)
  const protectedKeys = other.flatMap(k => [k, k.endsWith('.8bg') ? k.slice(0, -4) : `${k}.8bg`])
  return assetIndex(mergeAssetRefs([{ keys: protectedKeys, prefixes },
    ...games.map(g => gameAssetRefs(g, byGame.get(String(g.id)) ?? [])),
    ...volunteers.map(r => payloadAssetRefs(r.payload))]))
}

async function worker(path, options = {}) {
  const { url, token } = gameSubmissionWorkerConfig()
  if (!url || !token) throw new Error('R2 清理服务未配置')
  const response = await fetch(`${url}${path}`, { ...options, cache: 'no-store', signal: AbortSignal.timeout(30_000),
    headers: { Authorization: `Bearer ${token}`, ...options.headers } })
  if (!response.ok) throw new Error(`R2 清理请求失败（${response.status}）`)
  return response.json()
}

async function expandPrefixes(prefixes) {
  const keys = new Set()
  for (const prefix of prefixes) {
    let cursor = ''
    const seen = new Set()
    for (let pageNo = 0; pageNo < 10000; pageNo++) {
      const params = new URLSearchParams({ prefix, ...(cursor ? { cursor } : {}) })
      const page = await worker(`/list?${params}`)
      if (!Array.isArray(page.objects)) throw new Error('R2 文件清单格式不正确')
      for (const object of page.objects) {
        if (object.key?.startsWith(prefix) && assetKey(object.key)) keys.add(object.key)
      }
      if (!page.truncated) break
      cursor = page.cursor
      if (!cursor || seen.has(cursor)) throw new Error('R2 文件清单分页未完成')
      seen.add(cursor)
      if (pageNo === 9999) throw new Error('R2 文件清单超过分页上限')
    }
  }
  return [...keys]
}

/** 每次重试重新读取引用。先固定目录清单，再删除，避免重试时扩大删除范围。 */
export async function processGameAssetJob(job, lease, deps = {}) {
  const readLive = deps.liveReferences ?? liveReferences
  const db = deps.query ?? query
  const request = deps.worker ?? worker
  const expand = deps.expandPrefixes ?? expandPrefixes
  let assets = typeof job.assets === 'string' ? JSON.parse(job.assets) : job.assets
  const live = await readLive()
  if (!assets.groups) {
    const groups = []
    for (const prefix of assets.prefixes) {
      if (isCleanupDirectory(prefix) && !assetProtected(prefix, live, true)) groups.push({ prefix, keys: await expand([prefix]) })
    }
    const skipped = assets.prefixes.filter(p => !groups.some(g => g.prefix === p))
    assets = { keys: assets.keys.filter(k => !skipped.some(p => k.startsWith(p))), prefixes: [], groups }
    // 清单固定后再删除，重试时不会把后来上传的新文件纳入旧任务。
    const saved = await db('UPDATE game_asset_cleanup SET assets = ? WHERE id = ? AND lease = ?',
      [JSON.stringify(assets), job.id, lease])
    if (!saved.affectedRows) throw new Error('清理任务已失去处理权')
  }
  const prefixes = assets.groups.map(g => g.prefix)
  const plan = cleanupCandidates({ keys: assets.keys, prefixes }, live)
  const allowed = new Set(plan.prefixes)
  const keys = [...new Set([...plan.keys, ...assets.groups.filter(g => allowed.has(g.prefix)).flatMap(g => g.keys)])]
    .filter(k => !assetProtected(k, live))
  for (let i = 0; i < keys.length; i += 1000) {
    const renewed = await db(`UPDATE game_asset_cleanup SET lease_until = DATE_ADD(NOW(), INTERVAL 1 HOUR)
      WHERE id = ? AND lease = ?`, [job.id, lease])
    if (!renewed.affectedRows) throw new Error('清理任务已失去处理权')
    // 处理大目录可能耗时较长，删除前再读取一次当前引用。
    const current = await readLive()
    const currentPlan = cleanupCandidates({ keys: [], prefixes }, current)
    const blocked = prefixes.filter(p => !currentPlan.prefixes.includes(p))
    const batch = keys.slice(i, i + 1000).filter(k => !assetProtected(k, current) && !blocked.some(p => k.startsWith(p)))
    if (!batch.length) continue
    const result = await request('/bulk', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keys: batch }) })
    if (result.ok !== true || !Array.isArray(result.deleted) || batch.some(k => !result.deleted.includes(k))) {
      throw new Error('R2 文件删除未全部确认')
    }
  }
  await db('DELETE FROM game_asset_cleanup WHERE id = ? AND lease = ?', [job.id, lease])
}

export async function runGameAssetCleanup() {
  if (running) return
  running = true
  try {
    const jobs = await query(`SELECT id, assets FROM game_asset_cleanup WHERE next_attempt <= NOW()
      AND (lease_until IS NULL OR lease_until < NOW()) ORDER BY id LIMIT 20`)
    for (const job of jobs) {
      const lease = randomUUID()
      const claim = await query(`UPDATE game_asset_cleanup SET lease = ?, lease_until = DATE_ADD(NOW(), INTERVAL 1 HOUR)
        WHERE id = ? AND (lease_until IS NULL OR lease_until < NOW())`, [lease, job.id])
      if (!claim.affectedRows) continue
      try { await processGameAssetJob(job, lease) } catch (error) {
        console.warn('[game-assets] 清理失败，将重试：', error?.message || error)
        await query(`UPDATE game_asset_cleanup SET lease = NULL, lease_until = NULL, attempts = attempts + 1,
          next_attempt = DATE_ADD(NOW(), INTERVAL 5 MINUTE) WHERE id = ? AND lease = ?`, [job.id, lease])
      }
    }
  } finally { running = false }
}

export function startGameAssetCleanup() {
  if (timer) return
  const run = () => runGameAssetCleanup().catch(error => console.warn('[game-assets] 清理队列失败：', error?.message || error))
  void run()
  timer = setInterval(run, 60_000)
  timer.unref?.()
}
