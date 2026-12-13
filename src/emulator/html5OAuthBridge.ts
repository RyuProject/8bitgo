const OAUTH_SITE_ORIGIN = 'https://8bitgo.com'
const OAUTH_SITE_HOSTS = new Set(['8bitgo.com', 'www.8bitgo.com', 'cn.8bitgo.com', 'tv.8bitgo.com'])

export interface GameOAuthStart {
  requestId: number
  clientId: string
  redirectUri: string
  state: string
  codeChallenge: string
  silent: boolean
}

/** 只接受当前受信任游戏源的同源回调地址，避免播放器替游戏扩大跳转范围。 */
export function normalizeGameOAuthStart(value: unknown, gameOrigin: string): GameOAuthStart | null {
  if (!value || typeof value !== 'object') return null
  const message = value as Record<string, unknown>
  const requestId = message.requestId
  const clientId = typeof message.clientId === 'string' ? message.clientId.trim() : ''
  const redirectUri = typeof message.redirectUri === 'string' ? message.redirectUri : ''
  const state = typeof message.state === 'string' ? message.state : ''
  const codeChallenge = typeof message.codeChallenge === 'string' ? message.codeChallenge : ''
  if (!Number.isSafeInteger(requestId) || Number(requestId) < 1) return null
  if (!/^[A-Za-z0-9_-]{4,128}$/.test(clientId)) return null
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(state)) return null
  if (!/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)) return null
  try {
    const callback = new URL(redirectUri)
    const game = new URL(gameOrigin)
    if (game.protocol !== 'https:' || callback.protocol !== 'https:' || callback.origin !== game.origin ||
      callback.username || callback.password || callback.search || callback.hash) return null
  } catch {
    return null
  }
  return { requestId: Number(requestId), clientId, redirectUri, state, codeChallenge, silent: message.silent === true }
}

/** OAuth 参数由播放器组装；游戏不能改 scope，也不能把令牌放进回调 URL。 */
export function gameOAuthAuthorizeUrl(request: GameOAuthStart, siteOrigin = OAUTH_SITE_ORIGIN): string {
  let trustedOrigin: URL
  try {
    trustedOrigin = new URL(siteOrigin)
  } catch {
    throw new TypeError('当前站点不支持 8BitGo OAuth 登录')
  }
  if (trustedOrigin.protocol !== 'https:' || trustedOrigin.origin !== siteOrigin ||
    trustedOrigin.username || trustedOrigin.password || !OAUTH_SITE_HOSTS.has(trustedOrigin.hostname.toLowerCase())) {
    throw new TypeError('当前站点不支持 8BitGo OAuth 登录')
  }
  const url = new URL('/open/authorize', trustedOrigin)
  url.searchParams.set('client_id', request.clientId)
  url.searchParams.set('redirect_uri', request.redirectUri)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('scope', 'profile')
  url.searchParams.set('state', request.state)
  url.searchParams.set('code_challenge', request.codeChallenge)
  url.searchParams.set('code_challenge_method', 'S256')
  return url.href
}
