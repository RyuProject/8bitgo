/**
 * 8BitGo 网页游戏静默登录消息的严格校验与授权码判断。
 *
 * 父页只用自己的登录态向 OAuth 服务申请短时 PKCE 授权码；跨域游戏永远拿不到 8BitGo JWT。
 */
export interface Html5LoginRequest {
  requestId: number
  clientId: string
  redirectUri: string
  scope: 'profile'
  state: string
  codeChallenge: string
  codeChallengeMethod: 'S256'
}

export type Html5LoginResult =
  | { status: 'authorized'; code: string; state: string }
  | { status: 'login_required' | 'consent_required' | 'unavailable' }

const CALLBACK_PATH = '/8bitgo-oauth-callback.html'
const BASE64URL_SHA256 = /^[A-Za-z0-9_-]{43}$/

const TRUSTED_HTML5_LOGIN_APPS = new Map([
  ['legend-of-mir-2-html5', {
    clientId: 'app_507e83d33d48eec5a4bb0fdb',
    origins: new Set(['https://mir2.8bitgo.com', 'https://8bitgo-mir2.pages.dev']),
  }],
])

/** 只登记固定游戏、AppID 与精确 HTTPS 来源，避免任意 iframe 借用主站登录态。 */
export function trustedHtml5LoginClient(entry: string, gameSlug: string | undefined): string | null {
  const registration = TRUSTED_HTML5_LOGIN_APPS.get(gameSlug ?? '')
  if (!registration) return null
  try {
    const url = new URL(entry)
    if (url.protocol !== 'https:' || url.username || url.password || !registration.origins.has(url.origin) ||
        (url.pathname !== '/' && url.pathname !== '/index.html')) return null
    return registration.clientId
  } catch {
    return null
  }
}

/** 只接收当前游戏来源下固定回调地址、profile scope 与完整 S256 PKCE 参数。 */
export function parseHtml5LoginRequest(value: unknown, origin: string): Html5LoginRequest | null {
  if (!value || typeof value !== 'object') return null
  const message = value as Record<string, unknown>
  if (!Number.isSafeInteger(message.requestId) || Number(message.requestId) < 1) return null
  if (typeof message.clientId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(message.clientId)) return null
  if (typeof message.redirectUri !== 'string' || message.redirectUri.length > 2048) return null
  if (message.scope !== 'profile' || message.codeChallengeMethod !== 'S256') return null
  if (typeof message.state !== 'string' || !BASE64URL_SHA256.test(message.state)) return null
  if (typeof message.codeChallenge !== 'string' || !BASE64URL_SHA256.test(message.codeChallenge)) return null

  let page: URL
  let callback: URL
  try {
    page = new URL(origin)
    callback = new URL(message.redirectUri)
  } catch {
    return null
  }
  if (page.protocol !== 'https:' || page.origin !== origin || page.username || page.password) return null
  if (callback.protocol !== 'https:' || callback.origin !== origin || callback.pathname !== CALLBACK_PATH ||
      callback.username || callback.password || callback.search || callback.hash) return null

  return {
    requestId: Number(message.requestId),
    clientId: message.clientId,
    redirectUri: callback.href,
    scope: 'profile',
    state: message.state,
    codeChallenge: message.codeChallenge,
    codeChallengeMethod: 'S256',
  }
}

/**
 * 主站 API 只会在用户已同意全部请求权限时静默发码；首次或扩权时继续显示授权页。
 * 调用方提供 request 函数，便于测试决策而不加载浏览器 API 模块。
 */
export async function resolveHtml5LoginCode(
  request: Html5LoginRequest,
  hasSiteSession: boolean,
  authorize: (request: Html5LoginRequest) => Promise<unknown>,
): Promise<Html5LoginResult> {
  if (!hasSiteSession) return { status: 'login_required' }
  try {
    const result = await authorize(request)
    if (!result || typeof result !== 'object') return { status: 'unavailable' }
    const response = result as Record<string, unknown>
    if (response.allowed === false) return { status: 'unavailable' }
    if (response.already_authorized !== true) return { status: 'consent_required' }
    if (typeof response.code !== 'string' || response.code.length < 16 || response.code.length > 512 ||
        response.state !== request.state) return { status: 'unavailable' }
    return { status: 'authorized', code: response.code, state: request.state }
  } catch (error) {
    if (Number((error as { status?: unknown })?.status) === 401) return { status: 'login_required' }
    return { status: 'unavailable' }
  }
}
