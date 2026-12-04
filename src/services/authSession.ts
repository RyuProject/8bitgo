/**
 * 首屏所需的登录态与会话状态。
 *
 * 登录、注册、账号安全等操作只在用户打开对应功能时加载；这里单独保留 SSR 水合和外壳组件
 * 需要的状态，避免首页为未打开的登录表单下载整套账号逻辑。
 */
import { useSyncExternalStore } from 'react'
import type { PublicUser, User } from '@/types'
import { createLocalStore } from './localStore'
import { api, ApiError, apiEnabled, getToken, setToken } from './api'
import { getT } from './i18n'
import { isAdultByBirthDate } from '../../shared/age.js'

export const USERS_KEY = '8bitgo.users'
export const SESSION_KEY = '8bitgo.session'
export const SESSION_USER_KEY = '8bitgo.session.user'
export const WELCOME_COINS = 100

function isUser(x: unknown): x is User {
  const u = x as User
  return (
    typeof u === 'object' &&
    u !== null &&
    typeof u.id === 'string' &&
    typeof u.email === 'string' &&
    typeof u.nickname === 'string' &&
    typeof u.passwordHash === 'string' &&
    Array.isArray(u.favorites)
  )
}

export const usersStore = createLocalStore<User>({
  key: USERS_KEY,
  initial: [],
  getId: (u) => u.id,
  validate: isUser,
})

export function toPublic(u: User): PublicUser {
  const { passwordHash: _h, salt: _s, ...rest } = u
  // hasPassword 而不是哈希本身：界面只需要知道「要不要先问旧密码」
  // adultVerified 按今天现算，和服务端 userRowToPublic 用的是同一份 shared/age.js
  return { ...rest, hasPassword: Boolean(u.passwordHash), adultVerified: isAdultByBirthDate(u.birthDate) }
}

const listeners = new Set<() => void>()
function notify() {
  for (const listener of listeners) listener()
}

let apiUser: PublicUser | null = null
let apiUserLoaded = false

function readCachedApiUser(): PublicUser | null {
  try {
    const raw = localStorage.getItem(SESSION_USER_KEY)
    return raw ? (JSON.parse(raw) as PublicUser) : null
  } catch {
    return null
  }
}

export function setCurrentUser(user: PublicUser | null) {
  apiUser = user
  apiUserLoaded = true
  try {
    if (user) localStorage.setItem(SESSION_USER_KEY, JSON.stringify(user))
    else localStorage.removeItem(SESSION_USER_KEY)
  } catch {
    /* ignore */
  }
  notify()
}

let localCache: { user: User | null; value: PublicUser | null } = { user: null, value: null }

export function readSessionId(): string | null {
  try {
    return localStorage.getItem(SESSION_KEY)
  } catch {
    return null
  }
}

export function writeSessionId(id: string | null) {
  try {
    if (id) localStorage.setItem(SESSION_KEY, id)
    else localStorage.removeItem(SESSION_KEY)
  } catch {
    /* ignore */
  }
  notify()
}

export function getCurrentUser(): PublicUser | null {
  if (apiEnabled()) {
    if (!apiUserLoaded) {
      apiUser = readCachedApiUser()
      apiUserLoaded = true
    }
    return apiUser
  }
  const id = readSessionId()
  const user = id ? (usersStore.find(id) ?? null) : null
  if (!user || user.status === 'banned') {
    localCache = { user: null, value: null }
    return null
  }
  if (localCache.user !== user) localCache = { user, value: toPublic(user) }
  return localCache.value
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  const unsubscribeUsers = usersStore.subscribe(listener)
  const onStorage = (event: StorageEvent) => {
    if (event.key === SESSION_KEY || event.key === USERS_KEY || event.key === SESSION_USER_KEY) {
      if (apiEnabled()) {
        apiUser = readCachedApiUser()
        apiUserLoaded = true
      }
      listener()
    }
  }
  window.addEventListener('storage', onStorage)
  return () => {
    listeners.delete(listener)
    unsubscribeUsers()
    window.removeEventListener('storage', onStorage)
  }
}

/** SSR 与客户端 hydration 都使用未登录快照，避免首帧 HTML 不一致。 */
export function useCurrentUser(): PublicUser | null {
  return useSyncExternalStore(subscribe, getCurrentUser, () => null)
}

let authReady = !apiEnabled()
const readyListeners = new Set<() => void>()

function setAuthReady() {
  if (authReady) return
  authReady = true
  for (const listener of readyListeners) listener()
}

export function useAuthReady(): boolean {
  return useSyncExternalStore(
    (listener) => {
      readyListeners.add(listener)
      return () => readyListeners.delete(listener)
    },
    () => authReady,
    () => false,
  )
}

const AUTH_RETRY_DELAYS = [15_000, 60_000, 300_000]
let authRetryCount = 0
let authRetryTimer: ReturnType<typeof setTimeout> | null = null
let authRetryOnline: (() => void) | null = null

function isSessionRejected(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false
  if (error.status === 401) return true
  return error.status === 403 && typeof (error.data as { error?: unknown } | null)?.error === 'string'
}

function scheduleAuthRetry() {
  if (typeof window === 'undefined' || authRetryTimer || authRetryOnline) return
  if (authRetryCount >= AUTH_RETRY_DELAYS.length) return
  const delay = AUTH_RETRY_DELAYS[authRetryCount++]
  const run = () => {
    if (authRetryTimer) clearTimeout(authRetryTimer)
    if (authRetryOnline) window.removeEventListener('online', authRetryOnline)
    authRetryTimer = null
    authRetryOnline = null
    void retryHydrateAuth()
  }
  authRetryOnline = run
  window.addEventListener('online', run)
  authRetryTimer = setTimeout(run, delay)
}

async function retryHydrateAuth() {
  const token = getToken()
  if (!token) return
  try {
    const user = await api.get<PublicUser>('/api/auth/me')
    if (getToken() === token) setCurrentUser(user)
  } catch (error) {
    if (getToken() !== token) return
    if (isSessionRejected(error)) {
      setToken(null)
      setCurrentUser(null)
    } else {
      scheduleAuthRetry()
    }
  }
}

export const PASSWORD_RESET_KEY = '8bitgo.auth.passwordReset'

export function showPendingPasswordResetNotice(force = false) {
  if (typeof document === 'undefined') return
  let pending = force
  try {
    pending = pending || sessionStorage.getItem(PASSWORD_RESET_KEY) === '1'
    sessionStorage.removeItem(PASSWORD_RESET_KEY)
  } catch {
    /* ignore */
  }
  if (!pending || document.getElementById('auth-password-reset-notice')) return
  const box = document.createElement('div')
  box.id = 'auth-password-reset-notice'
  box.setAttribute('role', 'status')
  box.style.cssText =
    'position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:2147483000;' +
    'max-width:min(480px,calc(100vw - 32px));display:flex;gap:12px;align-items:flex-start;' +
    'padding:12px 14px;border-radius:12px;border:1px solid #ffc800;background:#1d1d24;color:#fff;' +
    'font-size:14px;line-height:1.5;box-shadow:0 8px 24px rgba(0,0,0,.35)'
  const text = document.createElement('span')
  text.textContent = getT().auth.passwordResetNotice
  const close = document.createElement('button')
  close.type = 'button'
  close.textContent = '×'
  close.setAttribute('aria-label', getT().auth.passwordResetDismiss)
  close.style.cssText = 'flex:none;background:none;border:0;color:inherit;font-size:20px;line-height:1;cursor:pointer'
  close.onclick = () => box.remove()
  box.append(text, close)
  document.body.appendChild(box)
}

export async function hydrateAuth(): Promise<void> {
  if (!apiEnabled()) {
    setAuthReady()
    return
  }
  if (!getToken()) {
    setCurrentUser(null)
    setAuthReady()
    return
  }
  showPendingPasswordResetNotice()
  try {
    const user = await api.get<PublicUser>('/api/auth/me')
    setCurrentUser(user)
  } catch (error) {
    if (isSessionRejected(error)) {
      setToken(null)
      setCurrentUser(null)
    } else {
      /* 网络暂时失败时保留缓存用户和令牌，待网络恢复后重试。 */
      scheduleAuthRetry()
    }
  } finally {
    setAuthReady()
  }
}
