const STONE_AGE_LOGIN_SLUG = 'stone-age-online'
const STONE_AGE_ORIGIN = 'https://stoneage.8bitgo.com'

/**
 * 石器时代通过 OAuth 弹窗登录；弹窗若继承游戏 iframe 的沙箱，会以不透明来源打开，
 * 8BitGo 授权页读取自身会话存储时就会抛 SecurityError。只给这款固定 HTTPS 入口开例外，
 * 其它第三方 HTML5 游戏仍保留默认沙箱，避免扩大弹窗权限。
 */
export function html5PopupMayEscapeSandbox(gameSlug: string | undefined, entry: string | null): boolean {
  if (gameSlug !== STONE_AGE_LOGIN_SLUG || !entry) return false
  try {
    const url = new URL(entry, 'https://8bitgo.com/')
    return url.origin === STONE_AGE_ORIGIN && url.pathname === '/' && !url.username && !url.password
  } catch {
    return false
  }
}
