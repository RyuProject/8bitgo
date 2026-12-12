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
