import { useEffect, useState } from 'react'
import { BrowserRouter } from 'react-router-dom'
import { AppRoutes } from './AppRoutes'
import { AppErrorBoundary } from '@/components/AppErrorBoundary'
import { apiEnabled, getToken, TOKEN_CHANGED_EVENT } from '@/services/api'
import { useIdleImport } from '@/components/ui/useIdleImport'

/** 首页不读写存档；只有登录用户需要这段后台同步逻辑，避免把 40KB 级别的存档模块放进首屏入口。 */
const loadSaveSync = () => import('@/services/saves')

/**
 * 浏览器端的应用外壳。
 *
 * basename 承载语言前缀：英文页面下 basename='/en'，于是全站现有的
 * <Link to="/games"> 会自动指向 /en/games —— 不需要逐个改链接。
 * 默认语言（简体中文）没有前缀，basename 为 '/'。
 */
export default function App({ basename }: { basename?: string }) {
  const [hasToken, setHasToken] = useState(false)
  const saveSync = useIdleImport(loadSaveSync, {
    enabled: apiEnabled() && hasToken,
    delayMs: 1000,
    timeout: 2000,
    fallbackMs: 300,
  })

  useEffect(() => {
    if (!apiEnabled()) return
    const syncAuth = () => setHasToken(Boolean(getToken()))
    const storageChanged = (event: StorageEvent) => {
      if (event.key === '8bitgo.token') syncAuth()
    }
    syncAuth()
    window.addEventListener(TOKEN_CHANGED_EVENT, syncAuth)
    window.addEventListener('storage', storageChanged)
    return () => {
      window.removeEventListener(TOKEN_CHANGED_EVENT, syncAuth)
      window.removeEventListener('storage', storageChanged)
    }
  }, [])

  useEffect(() => saveSync?.installSaveAutoSync(), [saveSync])

  return (
    <AppErrorBoundary>
      <BrowserRouter basename={basename || '/'}>
        <AppRoutes />
      </BrowserRouter>
    </AppErrorBoundary>
  )
}
