const STONE_AGE_LOGIN_SLUG = 'stone-age-online'
const STONE_AGE_LOGIN_ORIGINS = new Set([
  'https://stoneage.8bitgo.com',
  'https://8bitgo-stone-age.pages.dev',
])
const MIR2_LOGIN_SLUG = 'legend-of-mir-2-html5'
const MIR2_LOGIN_ORIGINS = new Set(['https://mir2.8bitgo.com', 'https://8bitgo-mir2.pages.dev'])

/**
 * 石器时代与热血传奇通过 OAuth 弹窗登录；弹窗若继承游戏 iframe 的沙箱，
 * 8BitGo 授权页无法正常读取会话或导航。按游戏 slug 与 HTTPS 源站精确放行，
 * 其它第三方 HTML5 游戏仍保留默认沙箱，避免扩大弹窗权限。
 */
export function html5PopupMayEscapeSandbox(gameSlug: string | undefined, entry: string | null): boolean {
  if (!entry) return false
  try {
    const url = new URL(entry, 'https://8bitgo.com/')
    if (url.username || url.password) return false
    if (gameSlug === STONE_AGE_LOGIN_SLUG) {
      return STONE_AGE_LOGIN_ORIGINS.has(url.origin) && url.pathname === '/'
    }
    if (gameSlug === MIR2_LOGIN_SLUG) {
      return MIR2_LOGIN_ORIGINS.has(url.origin) && (url.pathname === '/' || url.pathname === '/index.html')
    }
    return false
  } catch {
    return false
  }
}
