#!/usr/bin/env node
/**
 * 把第三方 HTML5 游戏缺失的封面路径补进生产 games 表。
 *
 * 先用 `node scripts/apply-third-party-html5-covers.mjs --dry-run` 检查 23 个条目；
 * 正式执行只填写空封面，不覆盖后台后来上传的自定义封面。
 */
import 'dotenv/config'
import assert from 'node:assert/strict'
import { pool, withTransaction } from '../src/db.js'
import { invalidateContent } from '../src/content.js'

const slugs = [
  'animal-crossing-wild-world',
  'brotato-wasm-rip',
  'keep-talking-nobody-explodes-wasm-rip',
  'hill-climb-racing-truffled',
  'chaotic-spin',
  'color-turntable',
  'tamaweb',
  'diablo-1-d07riv-web',
  'super-mario-galaxy-smgwebport',
  'little-fighter-2-online',
  'max-payne-browser-port',
  'murdoku',
  'starcraft-openbw',
  'undertale-turbowarp-project',
  'quake-fteqw-webgl',
  'tsukihime-tsukiweb',
  'red-alert-2-ra2web',
  'ride-tales',
  'roadster-rush',
  'beyond-the-mountain-gate',
  'doodle-shooter',
  'tesana-browser-games',
  'the-legend-of-zelda-breath-of-the-wild-html5-2017',
]
const wanted = new Map(slugs.map((slug) => [slug, `/game-covers/${slug}.svg`]))
const placeholders = slugs.map(() => '?').join(', ')
const dryRun = process.argv.includes('--dry-run')

try {
  const result = await withTransaction(async (run) => {
    const rows = await run(
      `SELECT id, slug, platform, cover FROM games WHERE slug IN (${placeholders}) FOR UPDATE`,
      slugs,
    )
    assert.equal(rows.length, slugs.length, `游戏记录不完整：期望 ${slugs.length} 条，实际 ${rows.length} 条`)
    const bySlug = new Map(rows.map((row) => [row.slug, row]))
    for (const slug of slugs) {
      assert.equal(bySlug.get(slug)?.platform, 'html5', `${slug} 的数据库平台不是 html5`)
    }
    const missing = rows.filter((row) => !String(row.cover ?? '').trim())
    if (!dryRun) {
      for (const row of missing) {
        await run(
          "UPDATE games SET cover = ? WHERE id = ? AND (cover IS NULL OR TRIM(cover) = '')",
          [wanted.get(row.slug), row.id],
        )
      }
    }
    const verified = await run(
      `SELECT slug, platform, cover FROM games WHERE slug IN (${placeholders})`,
      slugs,
    )
    for (const row of verified) {
      assert.equal(row.platform, 'html5', `${row.slug} 的数据库平台不是 html5`)
      if (!dryRun) assert.ok(String(row.cover ?? '').trim(), `${row.slug} 仍然没有封面`)
    }
    return { missing: missing.length, alreadyCovered: slugs.length - missing.length }
  })

  if (!dryRun && result.missing > 0) invalidateContent()
  console.log(`${dryRun ? '检查通过' : '封面更新完成'}：${result.missing} 个待补、${result.alreadyCovered} 个已有封面；共 ${slugs.length} 款。`)
} finally {
  await pool.end()
}
