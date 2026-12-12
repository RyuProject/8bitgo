import { BUILTIN_WEB_GAMES } from '../../shared/builtin-web-games.js'

/**
 * 这些 HTML5 游戏通过内置网页入口启动，没有 game_roms 记录也是可玩的。
 * 后台「未绑定 ROM」统计复用这份清单，避免把网页游戏误报成玩家无法启动。
 */
export const BUILTIN_WEB_GAME_SLUGS = Object.freeze(
  Object.entries(BUILTIN_WEB_GAMES)
    .filter(([, game]) => typeof game?.entry === 'string' && game.entry.trim())
    .map(([slug]) => slug),
)

const BUILTIN_WEB_GAME_PLACEHOLDERS = BUILTIN_WEB_GAME_SLUGS.map(() => '?').join(', ')

/** 给固定的 games 表别名生成「不是已配置内置网页游戏」的 SQL 条件。 */
export function excludeBuiltinHtml5Sql(alias = 'g') {
  if (!/^[a-z][a-z0-9_]*$/i.test(alias)) throw new TypeError('不安全的 SQL 表别名')
  return `NOT (${alias}.platform = 'html5' AND ${alias}.slug IN (${BUILTIN_WEB_GAME_PLACEHOLDERS}))`
}
