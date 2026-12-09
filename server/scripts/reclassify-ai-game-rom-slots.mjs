#!/usr/bin/env node
import { pool, withTransaction } from '../src/db.js'
import { canonicalAiImportRomLanguage } from '../src/ai-game-import-language.js'

const applyChanges = process.argv.includes('--apply')
const CHUNK_SIZE = 200

const SELECT_CANDIDATES = `SELECT g.id AS gameId, g.slug, a.language AS assetLanguage, a.region,
    a.original_name AS originalName, current_rom.object_key AS currentKey
  FROM ai_game_import_jobs j
  JOIN ai_game_import_assets a ON a.job_id = j.id AND a.role = 'rom' AND a.language = '*'
  JOIN games g ON g.slug = j.slug
  JOIN game_roms current_rom ON current_rom.game_id = g.id AND current_rom.lang = '*' AND current_rom.object_key = a.final_key
  WHERE j.status IN ('imported', 'published')
  ORDER BY g.id`

function classifyRows(rows) {
  const byGame = new Map()
  const ambiguousGames = new Set()
  const inconsistent = []
  for (const row of rows) {
    const gameId = Number(row.gameId)
    if (ambiguousGames.has(gameId)) continue
    const language = canonicalAiImportRomLanguage(row.assetLanguage, { region: row.region, name: row.originalName })
    if (!language || !['en', 'ja'].includes(language)) {
      inconsistent.push({ slug: row.slug, reason: 'unsupported_target_language' })
      continue
    }
    const previous = byGame.get(gameId)
    if (previous && (previous.language !== language || previous.currentKey !== row.currentKey)) {
      inconsistent.push({ slug: row.slug, reason: 'duplicate_or_conflicting_import_records' })
      byGame.delete(gameId)
      ambiguousGames.add(gameId)
      continue
    }
    byGame.set(gameId, { gameId, slug: row.slug, region: row.region || '(null)', language, currentKey: row.currentKey })
  }
  return { candidates: [...byGame.values()], inconsistent }
}

async function findTargetConflicts(run, candidates, lock = false) {
  const conflicts = new Set()
  const byGame = new Map(candidates.map((candidate) => [candidate.gameId, candidate]))
  for (let offset = 0; offset < candidates.length; offset += CHUNK_SIZE) {
    const ids = candidates.slice(offset, offset + CHUNK_SIZE).map(({ gameId }) => gameId)
    if (!ids.length) continue
    const rows = await run(`SELECT game_id AS gameId, lang FROM game_roms
      WHERE game_id IN (${ids.map(() => '?').join(',')}) AND lang IN ('en', 'ja')${lock ? ' FOR UPDATE' : ''}`, ids)
    for (const row of rows) {
      const candidate = byGame.get(Number(row.gameId))
      if (candidate?.language === row.lang) conflicts.add(Number(row.gameId))
    }
  }
  return conflicts
}

function summarize(candidates, conflicts, inconsistent) {
  const byRegionAndLanguage = {}
  for (const item of candidates) {
    const key = `${item.region} → ${item.language}`
    byRegionAndLanguage[key] = (byRegionAndLanguage[key] || 0) + 1
  }
  return {
    mode: applyChanges ? 'apply' : 'dry-run',
    eligible: candidates.length,
    movable: candidates.filter(({ gameId }) => !conflicts.has(gameId)).length,
    targetConflicts: conflicts.size,
    inconsistentRecords: inconsistent.length,
    byRegionAndLanguage,
    examplesTargetConflicts: candidates.filter(({ gameId }) => conflicts.has(gameId)).slice(0, 10).map(({ slug, language }) => ({ slug, language })),
    examplesSkipped: inconsistent.slice(0, 10),
  }
}

function createRun(connection) {
  return async (sql, params) => {
    const [rows] = await connection.query(sql, params)
    return rows
  }
}

async function readOnlyPlan() {
  const connection = await pool.getConnection()
  let transactionStarted = false
  try {
    await connection.query('START TRANSACTION READ ONLY')
    transactionStarted = true
    const run = createRun(connection)
    const { candidates, inconsistent } = classifyRows(await run(SELECT_CANDIDATES))
    const conflicts = await findTargetConflicts(run, candidates)
    await connection.rollback()
    transactionStarted = false
    return summarize(candidates, conflicts, inconsistent)
  } finally {
    if (transactionStarted) await connection.rollback().catch(() => {})
    connection.release()
  }
}

async function applyPlan() {
  return withTransaction(async (run) => {
    const { candidates, inconsistent } = classifyRows(await run(`${SELECT_CANDIDATES} FOR UPDATE`))
    const conflicts = await findTargetConflicts(run, candidates, true)
    const movable = candidates.filter(({ gameId }) => !conflicts.has(gameId))
    let moved = 0
    for (const language of ['en', 'ja']) {
      const ids = movable.filter((item) => item.language === language).map(({ gameId }) => gameId)
      for (let offset = 0; offset < ids.length; offset += CHUNK_SIZE) {
        const chunk = ids.slice(offset, offset + CHUNK_SIZE)
        const result = await run(`UPDATE game_roms SET lang = ? WHERE lang = '*'
          AND game_id IN (${chunk.map(() => '?').join(',')})`, [language, ...chunk])
        moved += Number(result.affectedRows || 0)
      }
    }
    if (moved !== movable.length) throw new Error(`只更新了 ${moved}/${movable.length} 个语言槽；事务已回滚`)
    return { ...summarize(candidates, conflicts, inconsistent), moved }
  })
}

try {
  const report = applyChanges ? await applyPlan() : await readOnlyPlan()
  console.log(JSON.stringify(report, null, 2))
  if (!applyChanges) console.log('只预览，未写入数据库；确认计划后添加 --apply 才会执行事务更新。')
} finally {
  await pool.end()
}
