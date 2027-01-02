import { Suspense, useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { fetchMyStats, logout, updateProfile, useAuthReady, useCurrentUser, type MeStats } from '@/services/auth'
import { openAuthModal } from '@/services/authModal'
import { useGamesBySlugs } from '@/services/gameCache'
import { cx } from '@/lib/format'
import { formatBytes } from '@/lib/emulator'
import { useSeo } from '@/services/seo'
import { useT, fmt } from '@/services/i18n'
import { useLang } from '@/services/lang'
import { Button } from '@/components/ui/Button'
import { ProfileGameCard } from '@/components/profile/ProfileGameCard'
import { ProfileTabs } from '@/components/profile/ProfileTabs'
import { FEATURES } from '@/config/features'
import { SkeletonBlock } from '@/components/ui/PageSkeleton'
import { AccountSection } from '@/components/profile/AccountSection'
import { AuthorizedApps } from '@/components/profile/AuthorizedApps'
import { MyGameTitles } from '@/components/profile/MyGameTitles'
import { displayedTitle, fetchMyGameTitles, saveMyGameTitle, type GameTitleAward } from '@/services/gameTitles'
import { CloudSaves } from '@/components/profile/CloudSaves'
import { MyCollections } from '@/components/profile/MyCollections'
import { DangerZone } from '@/components/profile/DangerZone'
import { lazyNamed } from '@/routes/lazy'
import { isStaff } from '../../shared/roles.js'
// 头像选项和服务端校验共用一张表（shared/avatar.js）——
// 各写一份就会出现「界面上能选、存进去被 400 拒掉」
import { AVATARS, normalizeAvatar } from '../../shared/avatar.js'
import { gameTitle } from '@/services/i18nData'
import './ProfilePage.css'
import editIcon from '@/assets/ui/profile/edit.svg'
import adminIcon from '@/assets/ui/profile/admin.svg'
import logoutIcon from '@/assets/ui/profile/logout.svg'
import laterIcon from '@/assets/ui/profile/later.svg'
import recentIcon from '@/assets/ui/profile/recent.svg'
import chevronIcon from '@/assets/ui/profile/title-chevron.svg'

const GameRomSubmissions = lazyNamed(() => import('@/components/profile/GameRomSubmissions'), 'GameRomSubmissions')

type Tab = 'games' | 'titles' | 'collections' | 'saves' | 'submissions' | 'account'

export function ProfilePage() {
  const t = useT()
  const lang = useLang()
  // 个人中心是私人页面，不收录
  useSeo({ title: t.profile.title, noindex: true })
  const user = useCurrentUser()
  const navigate = useNavigate()

  const ready = useAuthReady()
  const [tab, setTab] = useState<Tab>('games')
  const [editing, setEditing] = useState(false)
  const [nickname, setNickname] = useState('')
  const [avatar, setAvatar] = useState('🕹️')
  const [error, setError] = useState<string | null>(null)
  const [stats, setStats] = useState<MeStats | null>(null)
  const [selectedTitle, setSelectedTitle] = useState<{ userId: string; slug: string } | null>(null)
  const [titleError, setTitleError] = useState(false)
  const [awards, setAwards] = useState<{ userId: string; titles: GameTitleAward[] } | null>(null)
  const userId = user?.id

  /**
   * ⚠️ 所有 hook 都必须在下面那两个提前 return 之前调用。
   *
   * 这里以前把 useGamesBySlugs 写在 `if (!user) return …` 后面 —— 登录态一确定下来，
   * 这一帧的 hook 数量就比上一帧多两个，React 直接抛
   * 「Rendered more hooks than during the previous render」，整页白屏。
   * 用户列表为空时传空数组是安全的，所以无条件调用它，不要「优化」回去。
   */
  const favorites = useGamesBySlugs(user?.favorites ?? [])
  const recent = useGamesBySlugs(user?.recent ?? [])

  // 旧版只把选择存在本机，评论里看不到。账号上还没选过时补存一次，之后不再用本机那份。
  useEffect(() => {
    if (!userId || awards?.userId !== userId) return
    const key = '8bitgo.profile.title.v1:' + userId
    let slug: string | null = null
    try { slug = localStorage.getItem(key) } catch { return }
    if (!slug) return
    const forget = () => { try { localStorage.removeItem(key) } catch { /* 存储不可用时无需清理 */ } }
    if (awards.titles.some((award) => award.selected)) { forget(); return }
    if (!awards.titles.some((award) => award.gameSlug === slug)) return
    setSelectedTitle({ userId, slug })
    saveMyGameTitle(slug).then(forget, () => { /* 下次打开个人中心再补存 */ })
  }, [userId, awards])

  // 排名会变化，定时刷新并丢弃切换账号前尚未完成的请求。
  useEffect(() => {
    if (!userId) {
      setAwards(null)
      return
    }
    let active = true
    let pending: AbortController | null = null
    const refresh = async () => {
      if (!active || pending || document.visibilityState === 'hidden') return
      const controller = new AbortController()
      pending = controller
      try {
        const titles = await fetchMyGameTitles(controller.signal)
        if (active) setAwards({ userId, titles })
      } catch {
        // 称号加载失败时保留上一次成功结果，个人中心仍可使用。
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
  }, [userId])

  // 等登录态确定后再弹登录框：hydration 首帧的 user 恒为 null（服务端不知道访客是谁），
  // 不等的话已登录用户刷新 /me 会先被弹一次登录框再自动关掉，页面明显闪一下。
  useEffect(() => {
    if (ready && !user) openAuthModal()
  }, [ready, user])

  useEffect(() => {
    if (user) {
      setNickname(user.nickname)
      /*
        ⚠️ 过一次白名单。库里可能存着历史遗留值（这个字段以前没有任何校验），
        照原样填进来的话，用户只改昵称、没碰头像选择器，提交时也会带上那个非法值
        并被服务端整条 400 拒掉 —— 表现是「改昵称改不了」，而原因在他没动过的字段上。
      */
      setAvatar(normalizeAvatar(user.avatar) || AVATARS[0])
    }
  }, [user])

  // 统计跟着用户走：换绑邮箱、删存档之后 user 对象会变，顺手重算一次
  useEffect(() => {
    if (!user) {
      setStats(null)
      return
    }
    let alive = true
    void fetchMyStats().then((s) => {
      if (alive) setStats(s)
    })
    return () => {
      alive = false
    }
  }, [user])

  if (!ready) return <ProfileSkeleton />

  if (!user)
    return (
      <div className="container-x flex min-h-[60vh] flex-col items-center justify-center py-16 text-center">
        <div className="text-5xl" aria-hidden>
          🎮
        </div>
        <h1 className="mt-4 text-xl font-extrabold">{t.profile.guestTitle}</h1>
        <p className="mt-1.5 text-sm text-muted">{t.profile.guestSubtitle}</p>
        <Button size="lg" className="mt-5" onClick={openAuthModal}>
          {t.common.loginOrRegister}
        </Button>
      </div>
    )

  const save = async () => {
    try {
      await updateProfile({ nickname, avatar })
      setEditing(false)
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : t.profile.saveFailed)
    }
  }

  const TABS: Array<{ id: Tab; label: string }> = [
    { id: 'games', label: t.profile.title },
    { id: 'titles', label: t.profile.titlesTitle },
    { id: 'collections', label: t.collections.mine },
    { id: 'saves', label: t.account.savesTitle },
    { id: 'submissions', label: t.profile.romSubmissions },
    { id: 'account', label: t.account.title },
  ]

  const titles = awards?.userId === user.id ? awards.titles : []
  const currentTitle = titles.find((award) => selectedTitle?.userId === user.id && award.gameSlug === selectedTitle.slug) ?? displayedTitle(titles)

  async function chooseTitle(slug: string) {
    const previous = selectedTitle
    const id = user!.id
    setSelectedTitle({ userId: id, slug })
    setTitleError(false)
    try {
      await saveMyGameTitle(slug)
      try { localStorage.removeItem('8bitgo.profile.title.v1:' + id) } catch { /* 存储不可用时无需清理 */ }
    } catch {
      // 没存上就退回原来的选择，否则页面显示的和评论里的不一致。期间又选了别的则不动。
      setSelectedTitle((current) => (current?.userId === id && current.slug === slug ? previous : current))
      setTitleError(true)
    }
  }

  return (
    <div className="profile-page">
      <section className="profile-hero">
        <span className="profile-avatar" aria-hidden>{editing ? avatar : user.avatar}</span>
        <div className="profile-identity">
          {editing ? (
            <div className="profile-edit-form">
              <input
                value={nickname}
                onChange={(e) => setNickname(e.target.value)}
                maxLength={16}
                className="h-10 w-full max-w-xs rounded-lg border border-line bg-surface-2 px-3 text-sm focus:border-brand focus:outline-none"
                aria-label={t.profile.nickname}
              />
              <div className="flex flex-wrap gap-1.5">
                {AVATARS.map((a) => (
                  <button
                    key={a}
                    type="button"
                    onClick={() => setAvatar(a)}
                    aria-pressed={avatar === a}
                    className={cx('grid h-9 w-9 place-items-center rounded-lg border text-lg transition', avatar === a ? 'border-brand bg-brand-soft' : 'border-line hover:border-line-strong')}
                  >
                    {a}
                  </button>
                ))}
              </div>
              {error && <p className="text-xs text-live">{error}</p>}
              <div className="flex gap-2">
                <Button size="sm" onClick={save}>{t.common.save}</Button>
                <Button size="sm" variant="secondary" onClick={() => { setEditing(false); setError(null) }}>{t.common.cancel}</Button>
              </div>
            </div>
          ) : (
            <>
              <div className="profile-name-row">
                <h1>{user.nickname}</h1>
                {currentTitle && (
                  <label className="profile-title-picker">
                    <span className="profile-title-name">{gameTitle(currentTitle, lang)}</span>
                    <span aria-hidden>{TITLE_MEDALS[currentTitle.place]}</span>
                    <img src={chevronIcon} alt="" />
                    <select
                      aria-label={TITLE_COPY[lang].choose}
                      value={currentTitle.gameSlug}
                      onChange={(event) => void chooseTitle(event.target.value)}
                    >
                      {titles.map((game) => <option key={game.gameSlug} value={game.gameSlug}>{gameTitle(game, lang)}</option>)}
                    </select>
                  </label>
                )}
              </div>
              {titleError && <p role="alert" className="text-xs text-live">{TITLE_COPY[lang].failed}</p>}
              <p className="profile-email">{user.email} · {fmt(t.profile.joined, { date: user.createdAt })}</p>
              <div className="profile-actions">
                <button type="button" className="profile-action" onClick={() => setEditing(true)}>
                  <img src={editIcon} alt="" />{t.profile.edit.replace(/^\S+\s+/u, '')}
                </button>
                {/* 后台入口仅用于导航，实际访问权限仍由服务端判断。 */}
                {isStaff(user.role) && (
                  <Link to="/admin" className="profile-action profile-action-admin">
                    <img src={adminIcon} alt="" />{t.profile.adminPanel.replace(/^\S+\s+/u, '')}
                  </Link>
                )}
                <button type="button" className="profile-action profile-action-logout" onClick={() => { logout(); navigate('/') }}>
                  <img src={logoutIcon} alt="" />{t.common.logout}
                </button>
              </div>
            </>
          )}
        </div>
        {FEATURES.coins && (
          <div className="shrink-0 rounded-xl border border-coin/30 bg-coin-soft px-4 py-3 text-center sm:text-left">
            <p className="text-[11px] text-muted">{t.profile.coins}</p>
            <p className="mt-1 text-xl font-semibold text-coin">🪙 {user.coins}</p>
          </div>
        )}
      </section>

      <dl className="profile-stats">
        <Stat label={t.profile.statsDays} value={stats ? String(stats.days) : '—'} />
        <Stat label={t.profile.favorites} value={String(stats?.favorites ?? favorites.length)} />
        <Stat label={t.profile.recent} value={String(stats?.recent ?? recent.length)} />
        <Stat label={TITLE_COPY[lang].earned} value={String(titles.length)} />
        <Stat
          label={t.profile.statsSaves}
          value={stats?.saves ? String(stats.saves.count) : '—'}
          sub={stats?.saves ? formatBytes(stats.saves.bytes) : undefined}
        />
      </dl>

      <ProfileTabs tabs={TABS} active={tab} label={t.profile.title} onChange={setTab} />

      {tab === 'games' && (
        <div className="profile-game-sections">
          <section>
            <ProfileHeading icon={laterIcon} title={t.profile.favoritesTitle} subtitle={t.profile.favoritesSubtitle} />
            {favorites.length ? (
              <div className="profile-game-grid">
                {favorites.map((g) => <ProfileGameCard key={g.slug} game={g} />)}
              </div>
            ) : <Empty text={t.profile.favoritesEmpty} />}
          </section>
          <section>
            <ProfileHeading icon={recentIcon} title={t.profile.recentTitle} subtitle={t.profile.recentSubtitle} />
            {recent.length ? (
              <div className="profile-game-grid">
                {recent.map((g) => <ProfileGameCard key={g.slug} game={g} />)}
              </div>
            ) : <Empty text={t.profile.recentEmpty} />}
          </section>
        </div>
      )}

      {/* 两个分栏都只在选中时挂载：云存档一挂载就会去拉列表，
          账号那块也没必要在用户压根没点开的时候先渲染出一堆表单 */}
      {tab === 'titles' && <MyGameTitles key={user.id} />}

      {tab === 'collections' && <MyCollections />}

      {tab === 'saves' && <CloudSaves />}

      {tab === 'submissions' && (
        <Suspense fallback={<div className="h-32 animate-pulse rounded-xl bg-surface-2" />}>
          <GameRomSubmissions userId={user.id} />
        </Suspense>
      )}

      {tab === 'account' && (
        <div className="space-y-4">
          <AccountSection user={user} />
          <AuthorizedApps />
          {/* 管理员不能自助注销（服务端也会拒），所以对他们直接不显示这块 */}
          {user.role !== 'admin' && <DangerZone email={user.email} />}
        </div>
      )}

      {stats?.lastPlayedAt && (
        <p className={cx('profile-last-played', tab === 'games' && recent.length > 0 && recent.length <= 6 && 'profile-last-played-single-row')}>
          {t.profile.statsLastPlayed}
          {' · '}
          {new Intl.DateTimeFormat(lang, { dateStyle: 'medium' }).format(new Date(stats.lastPlayedAt))}
        </p>
      )}
    </div>
  )
}

const TITLE_MEDALS = { 1: '🏆', 2: '🥈', 3: '🥉' } as const

const TITLE_COPY = {
  'zh-Hans': { earned: '获得称号', choose: '选择展示称号', failed: '称号没有保存，请重试' },
  'zh-Hant': { earned: '獲得稱號', choose: '選擇展示稱號', failed: '稱號未能儲存，請重試' },
  en: { earned: 'Titles earned', choose: 'Choose displayed title', failed: 'Your title was not saved. Please try again.' },
  ja: { earned: '獲得した称号', choose: '表示する称号を選択', failed: '称号を保存できませんでした。もう一度お試しください' },
  es: { earned: 'Títulos obtenidos', choose: 'Elegir título visible', failed: 'No se guardó el título. Inténtalo de nuevo.' },
  fr: { earned: 'Titres obtenus', choose: 'Choisir le titre affiché', failed: 'Le titre n’a pas été enregistré. Réessayez.' },
  de: { earned: 'Erhaltene Titel', choose: 'Angezeigten Titel wählen', failed: 'Der Titel wurde nicht gespeichert. Bitte erneut versuchen.' },
  it: { earned: 'Titoli ottenuti', choose: 'Scegli il titolo mostrato', failed: 'Il titolo non è stato salvato. Riprova.' },
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="profile-stat">
      <dt>{label}</dt>
      <dd title={value}>{value}</dd>
      {sub && <dd className="profile-stat-sub">{sub}</dd>}
    </div>
  )
}

function ProfileHeading({ icon, title, subtitle }: { icon: string; title: string; subtitle: string }) {
  return (
    <header className="profile-section-heading">
      <h2><img src={icon} alt="" />{title}</h2>
      <p>{subtitle}</p>
    </header>
  )
}

/** 登录态从本地恢复前先占住个人卡和游戏列表，避免已登录用户先看到一帧访客页。 */
function ProfileSkeleton() {
  return (
    <div className="profile-page" aria-busy="true" aria-hidden>
      <section className="profile-hero">
        <SkeletonBlock className="profile-avatar" />
        <div className="min-w-0 flex-1">
          <SkeletonBlock className="h-7 w-40" />
          <SkeletonBlock className="mt-2 h-4 w-64 max-w-full" />
          <SkeletonBlock className="mt-3 h-9 w-32" />
        </div>
      </section>
      <div className="profile-stats">
        {[0, 1, 2, 3, 4].map((i) => <div key={i} className="profile-stat"><SkeletonBlock className="h-3 w-14" /><SkeletonBlock className="mt-2 h-6 w-10" /></div>)}
      </div>
      <div className="profile-tabs-row"><SkeletonBlock className="h-[42px] w-80 max-w-full" /></div>
      <div className="profile-game-sections">
        <SkeletonBlock className="h-12 w-48" />
        <SkeletonBlock className="h-[101px] w-full rounded-2xl" />
      </div>
    </div>
  )
}

function Empty({ text }: { text: string }) {
  const t = useT()
  return (
    <div className="profile-empty">
      {text}，
      <Link to="/games" className="profile-empty-link">
        {t.profile.goLibrary}
      </Link>
    </div>
  )
}
