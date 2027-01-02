import { readI18nMap } from './mappers.js'

/**
 * 榜单按游戏和实际 ROM 指纹分开，成绩相同按记录 id 先后排。
 * 先对完整榜单排名再筛用户，才能在别人超过时立即收回原来的称号。
 */
export async function gameTitlesForUsers(run, userIds) {
  const ids = [...new Set(userIds.filter((id) => id != null && String(id)).map(String))]
  if (!ids.length) return new Map()
  const slots = ids.map(() => '?').join(', ')
  let rows
  try {
    rows = await run(
      `WITH boards AS (
         SELECT DISTINCT game_id, rom_sha256 FROM nes_score_entries WHERE user_id IN (${slots})
       ), ranked AS (
         SELECT e.user_id, e.game_id, e.rom_sha256,
                ROW_NUMBER() OVER (PARTITION BY e.game_id, e.rom_sha256 ORDER BY e.score DESC, e.id ASC) AS place
           FROM nes_score_entries e
           JOIN boards b ON b.game_id = e.game_id AND b.rom_sha256 = e.rom_sha256
           JOIN games g ON g.id = e.game_id AND g.hidden = 0
       )
       SELECT r.user_id, r.rom_sha256, r.place, g.slug, g.title, g.title_zh, g.title_i18n, g.title_localized
         FROM ranked r JOIN games g ON g.id = r.game_id
        WHERE r.place <= 3 AND r.user_id IN (${slots})
        ORDER BY r.user_id, r.place, g.slug, r.rom_sha256`,
      [...ids, ...ids],
    )
  } catch (error) {
    // 老库未迁移分数表时，评论仍须正常显示。
    if (error?.code === 'ER_NO_SUCH_TABLE') return new Map()
    throw error
  }

  const result = new Map()
  const seen = new Map()
  for (const row of rows) {
    const id = String(row.user_id)
    const place = Number(row.place)
    if (![1, 2, 3].includes(place)) continue
    if (!seen.has(id)) seen.set(id, new Set())
    // 同一游戏不同版本可能都进前三，只展示其中最高的一项。
    if (seen.get(id).has(row.slug)) continue
    seen.get(id).add(row.slug)
    if (!result.has(id)) result.set(id, [])
    result.get(id).push({
      gameSlug: row.slug,
      title: row.title,
      titleZh: row.title_zh || undefined,
      titleI18n: readI18nMap(row.title_i18n),
      titleLocalized: readI18nMap(row.title_localized),
      place,
    })
  }
  await markSelectedTitles(run, result)
  return result
}

/**
 * 标出玩家在个人中心选的那个称号（users.title_slug），评论只显示它。
 * 选中的称号被别人超过后不在列表里，前台退回名次最高的一个；重新拿回时选择仍然有效。
 */
async function markSelectedTitles(run, result) {
  const ids = [...result.keys()].filter((id) => result.get(id).length > 1)
  if (!ids.length) return
  let rows
  try {
    rows = await run(
      `SELECT id, title_slug FROM users WHERE title_slug IS NOT NULL AND id IN (${ids.map(() => '?').join(', ')})`,
      ids,
    )
  } catch (error) {
    // 部署时代码先于迁移生效：缺列就当没人选过，评论照常显示。
    if (error?.code === 'ER_BAD_FIELD_ERROR') return
    throw error
  }
  for (const row of rows) {
    const award = result.get(String(row.id))?.find((item) => item.gameSlug === row.title_slug)
    if (award) award.selected = true
  }
}

/** 评论页一次取完作者与引用作者的称号，避免逐条查询。 */
export async function addCommentGameTitles(run, rows) {
  const titles = await gameTitlesForUsers(run, rows.flatMap((row) => [row.user_id, row.parent_user_id]))
  return rows.map((row) => ({
    ...row,
    author_titles: titles.get(String(row.user_id)) ?? [],
    parent_titles: titles.get(String(row.parent_user_id)) ?? [],
  }))
}
