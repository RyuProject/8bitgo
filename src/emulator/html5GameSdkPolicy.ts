export const MIR2_WEB_GAME_SLUG = 'legend-of-mir-2-html5'

const MIR2_GAME_ORIGINS = new Set(['https://mir2.8bitgo.com', 'https://8bitgo-mir2.pages.dev'])

/** Mir2 只有两个正式 HTTPS 根入口可启用统一登录桥，避免同项目其它页面借用站内会话。 */
export function isManagedMir2Entry(
  entry: string | undefined,
  gameSlug: string | undefined,
  baseUrl = 'https://8bitgo.com/',
): boolean {
  if (gameSlug !== MIR2_WEB_GAME_SLUG || !entry) return false
  try {
    const url = new URL(entry, baseUrl)
    return MIR2_GAME_ORIGINS.has(url.origin) && !url.username && !url.password &&
      (url.pathname === '/' || url.pathname === '/index.html')
  } catch {
    return false
  }
}

export const RA2_WEB_GAME_SLUG = 'ommand-conquer-red-alert-2'

/** 只信任登记过的红警 2 Pages 根入口，避免其它外站伪装成带直播桥的游戏。 */
export function isManagedRa2VmEntry(
  entry: string | undefined,
  gameSlug: string | undefined,
  baseUrl = 'https://8bitgo.com/',
): boolean {
  if (gameSlug !== RA2_WEB_GAME_SLUG || !entry) return false
  try {
    const url = new URL(entry, baseUrl)
    return url.origin === 'https://8bitgo-ra2vm.pages.dev' && !url.username && !url.password &&
      (url.pathname === '/' || url.pathname === '/index.html')
  } catch {
    return false
  }
}

/** 红警 2 的静态 iframe 壳先于游戏可玩；自动直播必须等适配器收到明确的 playable 信号。 */
export function shouldWaitForRa2PlayableSignal(
  entry: string | undefined,
  gameSlug: string | undefined,
  playable: boolean,
  baseUrl = 'https://8bitgo.com/',
): boolean {
  return isManagedRa2VmEntry(entry, gameSlug, baseUrl) && !playable
}
