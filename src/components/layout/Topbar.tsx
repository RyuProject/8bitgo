import { useEffect, useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { cx } from '@/lib/format'
import { useCurrentUser } from '@/services/authSession'
import { useShell } from './ShellContext'
import { useT, fmt } from '@/services/i18n'
import { Logo } from './Logo'
import { FEATURES } from '@/config/features'
import { SearchBox, SearchIcon } from './SearchBox'
import { ChatButton } from './ChatButton'
import { topbarButton } from './topbarStyles'

/**
 * 顶栏：移动端菜单按钮 + 搜索 + 快捷操作（玩本地 ROM / G 币 / 通知 / 登录）
 */
export function Topbar() {
  const t = useT()
  const { mobileOpen, setMobileOpen, immersive } = useShell()
  const [searchOpen, setSearchOpen] = useState(false)
  /*
    移动端搜索行展开动画（grid-rows 0fr → 1fr）需要 overflow-hidden 才有「拉开」的效果，
    但建议下拉是 absolute 挂在这一行下面的 —— 一直 hidden 的话下拉被整个裁掉，
    手机上输入后永远看不到建议 / 最近搜索。动画结束（300ms）后再放开裁剪，收起时立刻收回。
    用定时器而不是 transitionend：开了「减少动态效果」时过渡不触发 transitionend。
  */
  const [searchSettled, setSearchSettled] = useState(false)
  useEffect(() => {
    if (!searchOpen) {
      setSearchSettled(false)
      return
    }
    const timer = window.setTimeout(() => setSearchSettled(true), 320)
    return () => window.clearTimeout(timer)
  }, [searchOpen])
  const user = useCurrentUser()
  const location = useLocation()
  const loginTo = `/login?next=${encodeURIComponent(location.pathname + location.search)}`

  if (immersive) return null

  return (
    /*
      顶栏照 Figma（Moledao Website 5779:561）：90% 白底 + 24px 背景模糊，64px 高，四周 16px、元素间距 12px。
      搜索框外圈的灰框是 46px 高，在 64px 里垂直居中，与右侧 36px 的按钮同一条中线。
    */
    <header className="sticky top-0 z-30 bg-white/90 backdrop-blur-xl">
      <div className="layout-frame flex h-16 items-center gap-3">
        {/* 移动端：菜单 + Logo */}
        <button
          type="button"
          onClick={() => setMobileOpen(true)}
          aria-label={t.topbar.openMenu}
          aria-controls="site-sidebar"
          aria-expanded={mobileOpen}
          className="grid h-10 w-10 shrink-0 place-items-center rounded-lg text-fg hover:bg-black/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-hover focus-visible:ring-offset-2 focus-visible:ring-offset-bg lg:hidden"
        >
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
            <path d="M4 7h16M4 12h16M4 17h16" />
          </svg>
        </button>
        <Logo className="lg:hidden" />

        {/* 搜索 */}
        {/* 稿子里外圈灰框宽 577px（白色输入框 566px），窄屏时随 flex-1 收缩 */}
        <SearchBox className="hidden flex-1 md:block md:max-w-[577px]" />

        <div className="ml-auto flex items-center gap-2">
          <button
            type="button"
            onClick={() => setSearchOpen((v) => !v)}
            aria-label={t.topbar.search}
            aria-expanded={searchOpen}
            aria-controls="mobile-search-panel"
            className={cx(topbarButton, 'grid w-[39px] place-items-center md:hidden')}
          >
            <SearchIcon />
          </button>

          {/* 下载 App：白底 + #dfdfdf 描边 + 8px 圆角 + 0 1px 3px 投影，36px 高、左右 12px，图标与文字间隔 6px */}
          <Link
            to="/apps"
            className={cx(topbarButton, 'hidden items-center gap-1.5 px-3 text-sm tracking-[-0.1504px] text-[#171717] sm:inline-flex')}
          >
            <PhoneIcon />
            {t.topbar.downloadApp}
          </Link>

          {FEATURES.coins && (
            <Link
              to={user ? '/me' : loginTo}
              title={user ? t.topbar.coinBalance : t.topbar.coinBalanceGuest}
              className="hidden h-9 items-center gap-1.5 rounded-lg border border-coin/30 bg-coin-soft px-3 text-xs font-semibold text-coin transition hover:border-coin/60 sm:inline-flex"
            >
              <span aria-hidden>🪙</span> {fmt(t.topbar.coinChip, { n: user ? user.coins.toLocaleString() : 0 })}
            </Link>
          )}

          {/*
            登录入口保留在侧边栏；顶栏只在已登录时显示聊天入口。
            原来这儿是「头像 + 昵称 + 下拉」的用户菜单，拿掉了 —— 身份和入口侧边栏底部
            已经有一份（头像 + 昵称 + G 币 → /me），退出登录在 /me 页面里也有。
          */}
          {user && <ChatButton />}
        </div>
      </div>

      {/* 移动端展开的搜索行 */}
      <div
        id="mobile-search-panel"
        aria-hidden={!searchOpen}
        inert={!searchOpen}
        className={cx(
          'grid transition-[grid-template-rows] duration-300 md:hidden',
          searchOpen && searchSettled ? 'overflow-visible' : 'overflow-hidden',
          searchOpen ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]',
        )}
      >
        <div className="min-h-0">
          <div className="layout-frame border-t border-line py-3">
            <SearchBox full onSubmitted={() => setSearchOpen(false)} />
          </div>
        </div>
      </div>
    </header>
  )
}

/** 手机图标，路径取自设计稿（13×16，1.25px 描边） */
function PhoneIcon() {
  return (
    <svg width="13" height="16" viewBox="0 0 13 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" className="shrink-0 text-black" aria-hidden>
      <path d="M5.125 11.973H7.875M2.375 1H10.625C10.9897 1 11.3394 1.15946 11.5973 1.4433C11.8551 1.72714 12 2.1121 12 2.51351V13.4865C12 13.8879 11.8551 14.2729 11.5973 14.5567C11.3394 14.8405 10.9897 15 10.625 15H2.375C2.01033 15 1.66059 14.8405 1.40273 14.5567C1.14487 14.2729 1 13.8879 1 13.4865V2.51351C1 2.1121 1.14487 1.72714 1.40273 1.4433C1.66059 1.15946 2.01033 1 2.375 1Z" />
    </svg>
  )
}
