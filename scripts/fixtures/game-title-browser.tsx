import { useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { loadLocale } from '@/locales'
import { MyGameTitles } from '@/components/profile/MyGameTitles'
import { GameTitleBadges } from '@/components/GameTitleBadges'
import { useLiveGameTitles } from '@/services/gameTitles'

async function until(check: () => boolean) {
  const deadline = Date.now() + 8000
  while (!check()) {
    if (Date.now() > deadline) throw new Error('称号更新超时：' + document.body.innerText)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

function Fixture() {
  const titles = useLiveGameTitles(['u_test'])
  useEffect(() => {
    const run = async () => {
      for (const medal of ['🏆', '🥈', '🥉']) {
        await until(() => ['#titles', '#profile'].every((selector) => document.querySelector(selector)?.textContent?.includes('超级玛丽 ' + medal)))
        await fetch('/__titles_step', { method: 'POST' })
        window.dispatchEvent(new Event('focus'))
      }
      await until(() => document.querySelector('#titles')?.textContent === '' && !document.querySelector('#profile a'))
      await fetch('/__titles_result', { method: 'POST', body: JSON.stringify({ ok: true }) })
    }
    void run().catch((error: Error) => fetch('/__titles_result', {
      method: 'POST', body: JSON.stringify({ ok: false, error: error.message }),
    }))
  }, [])
  return <><div id="titles"><GameTitleBadges titles={titles?.u_test ?? []} /></div><div id="profile"><MyGameTitles /></div></>
}

await loadLocale('zh-Hans')
createRoot(document.getElementById('root')!).render(<MemoryRouter><Fixture /></MemoryRouter>)
