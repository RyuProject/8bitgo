import { useEffect, useState } from 'react'
import { GameTitleBadges } from '@/components/GameTitleBadges'
import { fetchMyGameTitles, type GameTitleAward } from '@/services/gameTitles'
import { useT } from '@/services/i18n'
import { Panel } from './shared'

export function MyGameTitles() {
  const t = useT()
  const [titles, setTitles] = useState<GameTitleAward[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let active = true
    let pending: AbortController | null = null
    const refresh = async () => {
      if (!active || pending || document.visibilityState === 'hidden') return
      const controller = new AbortController()
      pending = controller
      try {
        const result = await fetchMyGameTitles(controller.signal)
        if (active) { setTitles(result); setFailed(false) }
      } catch {
        if (active) setFailed(true)
      } finally {
        if (pending === controller) pending = null
      }
    }
    void refresh()
    const timer = window.setInterval(() => void refresh(), 60_000)
    const onVisible = () => { if (document.visibilityState === 'visible') void refresh() }
    window.addEventListener('focus', onVisible)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      active = false
      pending?.abort()
      window.clearInterval(timer)
      window.removeEventListener('focus', onVisible)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [attempt])

  return (
    <Panel title={t.profile.titlesTitle} desc={t.profile.titlesSubtitle}>
      {failed ? (
        <p role="alert" className="text-sm text-muted">
          {t.profile.titlesLoadFailed}{' '}
          <button type="button" className="font-semibold text-brand-hover" onClick={() => setAttempt((n) => n + 1)}>{t.common.retry}</button>
        </p>
      ) : titles === null ? <p className="text-sm text-muted" role="status">{t.comments.loading}</p>
        : titles.length ? <GameTitleBadges titles={titles} linked />
          : <p className="text-sm text-muted">{t.profile.titlesEmpty}</p>}
    </Panel>
  )
}
