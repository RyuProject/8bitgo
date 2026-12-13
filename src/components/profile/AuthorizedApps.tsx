import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/Button'
import { ApiError } from '@/services/api'
import { myAuthorizations, revokeMyAuthorization, type UserAuthorization } from '@/services/openApps'
import { fmt, useT } from '@/services/i18n'

/** 显示用户长期同意过的第三方应用，并允许撤销后续静默授权。 */
export function AuthorizedApps() {
  const t = useT()
  const [items, setItems] = useState<UserAuthorization[]>([])
  const [loading, setLoading] = useState(true)
  const [busyApp, setBusyApp] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    void myAuthorizations()
      .then((result) => {
        if (active) setItems(result.items)
      })
      .catch((cause) => {
        if (active) setError(cause instanceof ApiError ? cause.message : t.account.authorizedAppsLoadFailed)
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [t.account.authorizedAppsLoadFailed])

  const revoke = async (app: UserAuthorization) => {
    if (!window.confirm(fmt(t.account.authorizedAppsRevokeConfirm, { name: app.name }))) return
    setBusyApp(app.appId)
    setError('')
    try {
      await revokeMyAuthorization(app.appId)
      setItems((current) => current.filter((item) => item.appId !== app.appId))
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : t.account.authorizedAppsRevokeFailed)
    } finally {
      setBusyApp('')
    }
  }

  return (
    <section className="rounded-card border border-line bg-surface p-5">
      <h2 className="text-base font-bold">{t.account.authorizedAppsTitle}</h2>
      <p className="mt-1 text-sm text-muted">{t.account.authorizedAppsDesc}</p>

      {error && <p role="alert" className="mt-3 text-sm text-live">{error}</p>}
      {loading ? (
        <p className="mt-4 text-sm text-dim">{t.account.authorizedAppsLoading}</p>
      ) : items.length ? (
        <ul className="mt-4 divide-y divide-line">
          {items.map((app) => (
            <li key={app.appId} className="flex flex-col gap-3 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold text-fg">{app.name}</p>
                <p className="mt-1 text-xs text-muted">{app.scopes.map((scope) => scope.desc).join('、')}</p>
              </div>
              <Button
                size="sm"
                variant="secondary"
                disabled={busyApp === app.appId}
                onClick={() => void revoke(app)}
              >
                {busyApp === app.appId ? '…' : t.account.authorizedAppsRevoke}
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-4 text-sm text-dim">{t.account.authorizedAppsEmpty}</p>
      )}
    </section>
  )
}
