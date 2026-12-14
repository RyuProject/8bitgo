import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { cx } from '@/lib/format'
import { useCurrentUser } from '@/services/authSession'
import { openAuthModal } from '@/services/authModal'
import { useShell } from './ShellContext'
import { LanguageSwitcher } from './LanguageSwitcher'
import { Logo } from './Logo'
import { bottomNavFor, exploreNavFor, exploreSubNavFor, mainNavFor, type NavIcon, type NavLinkItem } from './nav'
import { SIDEBAR_SECTION_TITLE } from './sidebarStyles'
import { useT, fmt } from '@/services/i18n'
import chevronDownIcon from '@/assets/ui/sidebar-icons/chevron-down.svg'
import userIcon from '@/assets/ui/sidebar-icons/user.svg'
import { FEATURES } from '@/config/features'
import { useIdleImport } from '@/components/ui/useIdleImport'
import { importWithRetry, lazyChunkFile } from '@/services/moduleLinkRecovery'
import { api, apiEnabled } from '@/services/api'
import { UserRoleRing } from '@/components/UserRole'
import { stripLang } from '@/config/languages'

export const SIDEBAR_WIDTH = 240

/**
 * 左侧导航栏，外观按 2026-12 Figma 新稿（Sidebar - 侧边导航，240×720）。
 *  - lg 及以上：固定在左侧，始终展开（以前的折叠成图标栏已取消）
 *  - lg 以下：作为抽屉从左侧滑出，带遮罩；内容与桌面一致，只多一个关闭按钮
 *
 * 间距都是照稿子量的：导航区上下 12、左右 8；条目 36 高、彼此隔 2；分组之间 12；
 * 分组小标题到第一条 6。改动时先对一遍稿子，别凭感觉调成 Tailwind 的整档。
 */
export function Sidebar() {
  const { mobileOpen, setMobileOpen, immersive, desktop } = useShell()
  const user = useCurrentUser()
  const t = useT()
  const closeRef = useRef<HTMLButtonElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const mobileModal = mobileOpen && !desktop
  const hiddenMobileDrawer = !mobileOpen && !desktop

  /**
   * 移动抽屉是真正的模态导航：打开后把焦点送进去、Tab 不逃到遮罩后的页面，Esc 可关闭，
   * 关闭后把焦点还给汉堡按钮。否则键盘和读屏用户会在看不见的页面控件间迷路。
   */
  useEffect(() => {
    if (!mobileModal) return
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    requestAnimationFrame(() => closeRef.current?.focus())

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setMobileOpen(false)
        return
      }
      if (event.key !== 'Tab') return
      const aside = closeRef.current?.closest('aside')
      const focusable = aside
        ? Array.from(aside.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), select, input, [tabindex]:not([tabindex="-1"])'))
        : []
      if (!focusable.length) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      previousFocusRef.current?.focus()
      previousFocusRef.current = null
    }
  }, [mobileModal, setMobileOpen])

  return (
    <>
      {/* 移动端遮罩 */}
      <div
        aria-hidden
        onClick={() => setMobileOpen(false)}
        className={cx(
          'fixed inset-0 z-40 bg-black/60 backdrop-blur-sm transition-opacity lg:hidden',
          mobileOpen ? 'opacity-100' : 'pointer-events-none opacity-0',
        )}
      />

      <aside
        id="site-sidebar"
        aria-label={t.sidebar.aria}
        aria-hidden={hiddenMobileDrawer || undefined}
        inert={hiddenMobileDrawer}
        className={cx(
          'fixed inset-y-0 left-0 z-50 flex w-60 flex-col border-r border-sidebar-line bg-sidebar transition-transform duration-300 ease-out',
          // 移动端：抽屉；桌面端：常驻；沉浸模式下整体移出
          mobileOpen ? 'translate-x-0' : cx('-translate-x-full', !immersive && 'lg:translate-x-0'),
        )}
      >

        {/* 顶部：Logo 左，（手机抽屉的关闭按钮 +）语言切换器右 */}
        <div className="flex h-16 shrink-0 items-center justify-between gap-1 px-3">
          <Logo tall />

          <div className="flex items-center gap-1">
            <button
              ref={closeRef}
              type="button"
              onClick={() => setMobileOpen(false)}
              aria-label={t.sidebar.closeMenu}
              className="grid h-10 w-10 place-items-center rounded-lg text-icon-muted hover:bg-black/5 hover:text-fg lg:hidden"
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
            <LanguageSwitcher align="right" tone="text-icon-muted" />
          </div>
        </div>

        {/*
          可滚动导航区。新稿去掉了「玩家社区」卡片（Figma 里那一层被隐藏），
          X / Twitter 链接的数据仍留在 nav.ts 的 communityLinks。
        */}
        <nav className="scrollbar-none flex-1 overflow-y-auto px-2 py-3">
          <RandomGameButton />

          {/* 最上面几条不带分组标题 —— 加个「导航」的小标题纯属噪声 */}
          <ul className="flex flex-col gap-0.5">
            {mainNavFor(t).map((item) => (
              <NavItem key={item.to} item={item} trailing={item.to === '/rooms' ? <RoomCount /> : undefined} />
            ))}
          </ul>

          <DeferredSidebarGameBox kind="later" />

          <LibraryGroup />

          <ul className="flex flex-col gap-0.5 pt-3">
            {bottomNavFor(t).map((item) => (
              <NavItem key={item.to} item={item} />
            ))}
          </ul>

          <DeferredSidebarGameBox kind="played" />
        </nav>

        {/*
          底部：用户。副标题行固定 17px 高（稿子的文字框高度，行高仍是 16.5）：
          整块正好 70px，上边线才和稿子一样落在整像素上。
        */}
        <div className="shrink-0 border-t border-sidebar-line p-2">
          {user ? (
            <Link
              to="/me"
              onClick={() => setMobileOpen(false)}
              className="flex items-center gap-3 rounded-xl p-2 transition hover:bg-black/5"
              title={t.sidebar.profile}
            >
              <UserRoleRing
                role={user.role}
                title={user.role === 'admin' ? t.common.roleAdmin : user.role === 'volunteer' ? t.common.roleVolunteer : undefined}
              >
                <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-brand-soft text-sm" aria-hidden>
                  {user.avatar}
                </span>
              </UserRoleRing>
              <span className="min-w-0">
                <span className="block truncate text-sm font-semibold tracking-[-0.15px]">{user.nickname}</span>
                <span className="block h-[17px] truncate text-[11px] leading-[16.5px] tracking-[0.0645px] text-muted">
                  {FEATURES.coins ? fmt(t.common.coinAmount, { n: user.coins.toLocaleString() }) : t.sidebar.viewFavorites}
                </span>
              </span>
            </Link>
          ) : (
            <button
              type="button"
              onClick={() => {
                setMobileOpen(false)
                openAuthModal()
              }}
              className="flex w-full items-center gap-3 rounded-xl p-2 text-left transition hover:bg-black/5"
              title={t.common.loginOrRegister}
            >
              {/* 未登录头像：新稿换成浅灰圆底 + 线性用户图标，不再用 emoji（各系统 emoji 长得不一样） */}
              <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-sidebar-fill" aria-hidden>
                <img src={userIcon} alt="" draggable={false} className="block h-[18px] w-[18px] max-w-none select-none" />
              </span>
              <span className="min-w-0">
                <span className="block truncate text-sm font-semibold tracking-[-0.15px]">{t.common.loginOrRegister}</span>
                <span className="block h-[17px] truncate text-[11px] leading-[16.5px] tracking-[0.0645px] text-muted">
                  {FEATURES.coins ? t.sidebar.coinsHint : t.sidebar.loginToFavorite}
                </span>
              </span>
            </button>
          )}
        </div>
      </aside>
    </>
  )
}

/** 计数依赖较重，仍延后加载；弱网下失败时先就地重试，避免整个会话都没有房间数字。 */
const importCounts = () => import('./SidebarCounts')
const loadCounts = () => importWithRetry(importCounts, lazyChunkFile(importCounts), import.meta.url)

function RoomCountLoading() {
  const t = useT()
  return (
    <span
      role="status"
      aria-label={t.common.loadingMore}
      className="inline-flex h-[18px] min-w-7 items-center justify-center rounded bg-black/5 text-nav-label"
    >
      <span
        aria-hidden
        className="h-3 w-3 animate-spin rounded-full border-2 border-current border-r-transparent motion-reduce:animate-none"
      />
    </span>
  )
}

function RoomCountLoadFailure() {
  return (
    <span
      aria-hidden
      className="inline-flex h-[18px] min-w-7 items-center justify-center rounded bg-black/5 px-1.5 text-[10px] font-bold text-nav-label"
    >
      ?
    </span>
  )
}

function RoomCount() {
  const { desktop, mobileOpen } = useShell()
  const route = stripLang(useLocation().pathname)
  const countsEnabled = !isGameplayRoute(route) && (desktop || mobileOpen)
  const [hydrated, setHydrated] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  useEffect(() => setHydrated(true), [])
  useEffect(() => {
    if (countsEnabled) setLoadFailed(false)
  }, [countsEnabled])
  const onLoadError = useCallback(() => setLoadFailed(true), [])
  // 这只是导航徽标；房间列表和两条轮询接口等首屏后再加载，移动端抽屉关闭或正在玩游戏时不加载。
  const mod = useIdleImport(loadCounts, { delayMs: 3000, enabled: countsEnabled, onError: onLoadError })
  // 服务端和客户端首帧仍输出相同结构；水合后，延后加载期间用转圈提示代替空白。
  return mod
    ? <mod.RoomCount />
    : countsEnabled && hydrated
      ? loadFailed ? <RoomCountLoadFailure /> : <RoomCountLoading />
      : null
}

function GamesCount() {
  const { desktop, mobileOpen } = useShell()
  const route = stripLang(useLocation().pathname)
  const countsEnabled = !isGameplayRoute(route) && (desktop || mobileOpen)
  const mod = useIdleImport(loadCounts, { delayMs: 3000, enabled: countsEnabled })
  return mod ? <mod.GamesCount /> : null
}

/** 游戏页与本地 ROM 页优先给 ROM / 核心带宽，侧栏数字不在开局期间补请求。 */
function isGameplayRoute(route: string): boolean {
  return route.startsWith('/games/') || route.startsWith('/play/') || route === '/play-local'
}

/** 只在侧栏内容可见时加载最近游戏区块；手机菜单关闭或进入沉浸游戏时不下载这段 UI。 */
const loadSidebarGameBoxes = () => import('./SidebarGameBoxes')

function DeferredSidebarGameBox({ kind }: { kind: 'later' | 'played' }) {
  const { desktop, mobileOpen, immersive } = useShell()
  const visible = !immersive && (desktop || mobileOpen)
  const mod = useIdleImport(loadSidebarGameBoxes, {
    enabled: visible,
    // 桌面端让首屏先稳定下来；移动端点开菜单时立即取区块，避免用户看见空抽屉等太久。
    delayMs: mobileOpen ? 0 : 1200,
    timeout: 1800,
    fallbackMs: 200,
  })
  if (!visible || !mod) return null
  return kind === 'later' ? <mod.LaterBox /> : <mod.PlayedBox />
}

/** 随机跳转到一款可在线运行的游戏 */
function RandomGameButton() {
  const t = useT()
  const navigate = useNavigate()
  const location = useLocation()
  const { setMobileOpen } = useShell()

  const [rolling, setRolling] = useState(false)
  // 请求在路上时玩家又点了别的链接：响应回来不能再把他拽到随机游戏去
  const pathRef = useRef(location.pathname)
  useEffect(() => {
    pathRef.current = location.pathname
  }, [location.pathname])

  /**
   * 随机一款游戏。v1 是把整库拉到浏览器再随机取下标，v2 不再全量加载，
   * 改成问后端要一条。取不到（库是空的 / 网络不通）就退到游戏库，
   * 别让按钮点了没反应。
   */
  const play = async () => {
    if (rolling) return
    const current = location.pathname.startsWith('/games/') ? location.pathname.split('/')[2] : undefined
    setMobileOpen(false)
    if (!apiEnabled()) return navigate('/games')
    setRolling(true)
    const startPath = location.pathname
    try {
      const game = await api.get<{ slug: string }>(
        `/api/games/random${current ? `?exclude=${encodeURIComponent(current)}` : ''}`,
      )
      if (pathRef.current !== startPath) return
      navigate(game?.slug ? `/games/${game.slug}` : '/games')
    } catch {
      if (pathRef.current === startPath) navigate('/games')
    } finally {
      setRolling(false)
    }
  }

  return (
    // 外观全在 index.css 的 .sidebar-random-button。下边距 15px：第一条导航离按钮顶正好 59px（稿子的值）。
    <button
      type="button"
      onClick={() => void play()}
      disabled={rolling}
      title={t.sidebar.randomGame}
      className="sidebar-random-button mb-[15px] disabled:pointer-events-none"
    >
      {t.sidebar.randomGame}
    </button>
  )
}

/**
 * 「探索」分组：「全部游戏」带总数和收起箭头，下面三条子分类没有图标、靠空槽缩进。
 * 默认展开（和稿子、和服务端首帧一致）；收起只在本次浏览里记着，不写存储 ——
 * 子分类是主要找游戏的路径，下次打开还藏着反而让人找不到。
 */
function LibraryGroup() {
  const t = useT()
  const [open, setOpen] = useState(true)
  const subId = useId()
  return (
    <div className="pt-3">
      <p className={SIDEBAR_SECTION_TITLE}>{t.sidebar.groupLibrary}</p>
      {/* flex + gap 而不是 space-y：收起时被 hidden 的那一项不会再留下 2px 间距 */}
      <ul className="flex flex-col gap-0.5 pt-1.5">
        <NavItem
          item={exploreNavFor(t)}
          trailing={<GamesCount />}
          toggle={{ open, controls: subId, label: t.sidebar.libraryToggle, onToggle: () => setOpen((v) => !v) }}
        />
        <li id={subId} hidden={!open} className="relative">
          {/* 子分类沿着父项图标列缩进；浅灰竖线把三条链接连成一组，避免展开后像散开的普通导航。 */}
          <span className="pointer-events-none absolute bottom-1.5 left-5 top-1.5 w-px rounded-full bg-sidebar-line" aria-hidden />
          <ul className="flex flex-col gap-0.5">
            {exploreSubNavFor(t).map((item) => (
              <NavItem key={item.to} item={item} />
            ))}
          </ul>
        </li>
      </ul>
    </div>
  )
}

/**
 * 导航图标照 SVG 原尺寸放进 24px 槽里居中（见 nav.ts 的 NavIcon）。
 * 图标颜色写在 SVG 文件里，悬停 / 当前页只改底色和字重，不换图标颜色 —— 稿子只给了这一种。
 */
function NavIconSlot({ icon }: { icon?: NavIcon }) {
  return (
    <span className="grid h-6 w-6 shrink-0 place-items-center" aria-hidden>
      {icon && (
        <img
          src={icon.src}
          alt=""
          draggable={false}
          className="block max-w-none select-none"
          style={{ width: icon.width, height: icon.height }}
        />
      )}
    </span>
  )
}

interface NavToggle {
  open: boolean
  /** 被收起 / 展开那一块的 id，给 aria-controls */
  controls: string
  label: string
  onToggle: () => void
}

function NavItem({
  item,
  trailing,
  toggle,
}: {
  item: NavLinkItem
  trailing?: ReactNode
  /** 行尾的收起箭头；它是独立按钮，不能塞进链接里（链接里嵌按钮是无效 HTML） */
  toggle?: NavToggle
}) {
  const t = useT()
  const location = useLocation()
  const { setMobileOpen } = useShell()

  const [path, search] = item.to.split('?')
  const isHash = item.to.includes('#')
  const active = item.external || item.disabled
    ? false
    : item.exact
      ? location.pathname === path && (search ? location.search === `?${search}` : location.search === '') && !isHash
      : !isHash && location.pathname.startsWith(path) && path !== '/'

  /*
    悬停底色挂在整行（li 的 group）上：带收起箭头的那一行，指针移到箭头按钮上时链接本身不算 hover，
    挂在链接上整行会闪一下。pr-7 给箭头让位：徽标停在离右缘 28px 处，和稿子一致。
  */
  const className = cx(
    'relative flex h-9 items-center gap-3 rounded-lg px-2 text-sm tracking-[-0.15px] text-nav-fg transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-hover focus-visible:ring-offset-2 focus-visible:ring-offset-bg',
    toggle && 'pr-7',
    item.disabled
      ? 'cursor-not-allowed opacity-60'
      : active
        ? 'bg-sidebar-fill font-semibold'
        : 'group-hover/row:bg-black/5',
  )

  const content = (
    <>
      <NavIconSlot icon={item.icon} />
      <span className="min-w-0 flex-1 truncate">{item.label}</span>
      {item.badge && (
        <span
          className={cx(
            'whitespace-nowrap rounded px-1 py-0.5 text-[9px] font-bold uppercase leading-none',
            item.disabled ? 'border border-line-strong text-dim' : 'bg-live text-white',
          )}
        >
          {item.badge}
        </span>
      )}
      {trailing}
    </>
  )

  return (
    <li className={cx('group/row', toggle && 'relative')}>
      {item.disabled ? (
        <span className={className} aria-disabled="true" title={t.common.comingSoon}>
          {content}
        </span>
      ) : item.external ? (
        <a href={item.to} target="_blank" rel="noreferrer" className={className}>
          {content}
        </a>
      ) : (
        <Link to={item.to} className={className} onClick={() => setMobileOpen(false)} aria-current={active ? 'page' : undefined}>
          {content}
        </Link>
      )}
      {toggle && (
        <button
          type="button"
          onClick={toggle.onToggle}
          aria-expanded={toggle.open}
          aria-controls={toggle.controls}
          aria-label={toggle.label}
          title={toggle.label}
          // 24px 宽、贴右缘：箭头中心正好落在稿子的 x=211（行宽 223，右内边距 8，箭头宽 8）
          className="absolute right-0 top-0 grid h-9 w-6 place-items-center rounded-r-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-hover"
        >
          <img
            src={chevronDownIcon}
            alt=""
            draggable={false}
            className={cx('block max-w-none select-none transition-transform duration-200 motion-reduce:transition-none', !toggle.open && '-rotate-90')}
            style={{ width: 9.25, height: 5.25 }}
          />
        </button>
      )}
    </li>
  )
}
