/** 侧边栏 / 抽屉共用的导航配置（标题随语言变化，所以做成取 t 的函数） */
import { FEATURES } from '@/config/features'
import type { Translation } from '@/locales'
/*
  图标是 2026-12 Figma 新稿导出的原文件（src/assets/ui/sidebar-icons），不要手改路径或颜色。
  都不到 2KB，Vite 会内联成 data URI，不多发请求，首屏也不会因图标晚到而跳动。
*/
import discoverIcon from '@/assets/ui/sidebar-icons/discover.svg'
import playTogetherIcon from '@/assets/ui/sidebar-icons/play-together.svg'
import collectionsIcon from '@/assets/ui/sidebar-icons/collections.svg'
import rankingIcon from '@/assets/ui/sidebar-icons/ranking.svg'
import allGamesIcon from '@/assets/ui/sidebar-icons/all-games.svg'
import blogIcon from '@/assets/ui/sidebar-icons/blog.svg'

/**
 * 导航图标。宽高照抄 SVG 根节点：设计稿里图标框比描边路径略小，描边溢出那一点
 * 要靠原尺寸放进 24px 槽里居中才能和稿子对齐，别统一拉成 24×24。
 */
export interface NavIcon {
  src: string
  width: number
  height: number
}

export interface NavLinkItem {
  label: string
  to: string
  /** 不传时只留一个 24px 的空槽：探索下的子分类靠它和「全部游戏」的文字对齐 */
  icon?: NavIcon
  /** 精确匹配 pathname + search；不设置时按 pathname 前缀匹配 */
  exact?: boolean
  external?: boolean
  badge?: string
  /** 功能尚未开放：置灰、不可点击，并显示 coming soon 标签 */
  disabled?: boolean
}

export interface NavGroup {
  title: string
  items: NavLinkItem[]
}

/** 排行榜独立页，侧栏当前态据此匹配。 */
export const RANKING_PATH = '/leaderboards'

/**
 * 侧边栏最上面那几条，不带分组标题。
 * 博客挪到了最底部；「一起玩」保留在主导航，直播入口不在这里单独占位。
 *
 * 合集从「探索」挪上来：那一组是按平台 / 类型 / 开发商这些**属性**切游戏库，
 * 而合集是玩家自己攒的清单，跟「一起玩」一样属于社区那一路，不是一种筛选维度。
 * 排行榜是 2026-12 Figma 新稿加的入口。
 */
export function mainNavFor(t: Translation): NavLinkItem[] {
  return [
    { label: t.nav.discover, to: '/', icon: { src: discoverIcon, width: 24, height: 24 }, exact: true },
    { label: t.nav.playOnline, to: '/rooms', icon: { src: playTogetherIcon, width: 24, height: 17.25 }, exact: true },
    { label: t.collections.title, to: '/collections', icon: { src: collectionsIcon, width: 24, height: 17.25 }, exact: true },
    { label: t.nav.ranking, to: RANKING_PATH, icon: { src: rankingIcon, width: 24, height: 15.25 } },
  ]
}

/** 「探索」分组的总入口；下面的子分类见 exploreSubNavFor */
export function exploreNavFor(t: Translation): NavLinkItem {
  return { label: t.nav.allGames, to: '/games', icon: { src: allGamesIcon, width: 24, height: 12.25 }, exact: true }
}

/**
 * 「全部游戏」下面按游戏自身属性切游戏库的三条（合集不在这儿，见 mainNavFor）。
 * 新稿里它们没有图标，只靠空槽缩进成「全部游戏」的子项，可以用右侧箭头收起。
 */
export function exploreSubNavFor(t: Translation): NavLinkItem[] {
  return [
    { label: t.nav.platforms, to: '/platforms' },
    { label: t.nav.genres, to: '/genres' },
    { label: t.nav.developers, to: '/developers' },
  ]
}

/**
 * 侧边栏最底下的零散入口。博客从上面挪到这儿，免得跟浏览游戏的几条混在一起。
 *
 * 「提交游戏」已经挪去页脚（见 footerLinksFor）：侧边栏是玩家找游戏的主路径，
 * 而投稿是少数人偶尔做一次的事，占一格常驻位置不划算。
 */
export function bottomNavFor(t: Translation): NavLinkItem[] {
  return [
    { label: t.nav.blog, to: '/blog', icon: { src: blogIcon, width: 24, height: 16.5 } },
  ]
}

export interface CommunityLink {
  id: 'discord' | 'x' | 'youtube' | 'instagram' | 'facebook'
  label: string
  href: string
}

/**
 * 只放真实账号。以前五个图标都指向平台首页，爬虫和玩家都会把它们当成
 * 8BitGo 的官方账号；这种全站重复的错误外链比少几个社交图标更伤可信度。
 *
 * 2026-12 Figma 新稿把侧栏的「玩家社区」卡片隐藏了，目前没有地方渲染它；
 * 保留这份数据和 SocialIcon，等确定新位置（比如页脚）时直接复用。
 */
export const communityLinks: CommunityLink[] = [
  { id: 'x', label: 'X / Twitter', href: 'https://x.com/sohash_moledao' },
]

/**
 * 页脚一条链接。写成**联合类型**而不是「to / href 都可有可无」：
 * 后者会让 Footer 里的 `to={l.to}` 变成 `string | undefined`，编译器再也查不出
 * 「两个都没写」这种错（那个节点点了哪儿也不会去）。`'href' in l` 现在能正确收窄。
 */
export type FooterLink = { label: string; to: string } | { label: string; href: string; external: true }

export function footerLinksFor(t: Translation): FooterLink[] {
  return [
    { label: t.nav.about, to: '/about' },
    // 两份正文是独立页面；只给一个指向条款的入口会让隐私政策在页脚找不到。
    { label: t.nav.terms, to: '/terms' },
    { label: t.nav.privacy, to: '/privacy' },
    /*
      「提交游戏」走的是飞书多维表格的公开表单（投稿收集），不在站内路由里 ——
      external: true 时 Footer 渲染成 <a target="_blank">，别把它塞进 react-router 的 Link。
      文案本地化（表单本身只有中文一份，但链接文字用访客的语言更友好）。
    */
    {
      label: t.nav.submitGame,
      href: 'https://cjpx75sqmptg.jp.larksuite.com/share/base/form/shrjpBzaQuvuhQdxKGJDfvgNqKC',
      external: true,
    },
    /*
      开放平台的开发者入口。放页脚是合适的位置：它面向的是少数人、偶尔来一次。
      链接文字本地化；它指向的 /open 文档页仍是中文一份，但入口文字用访客语言更友好。
    */
    { label: t.apps.openPlatform, to: '/open' },
    ...(FEATURES.live ? [{ label: '8BitGo TV', to: '/tv' }] : []),
    { label: t.nav.playLocal, to: '/play-local' },
  ]
}
