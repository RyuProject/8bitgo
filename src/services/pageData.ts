/**
 * 按路由取数。
 *
 * v1 是「把整个游戏库拉到浏览器，再用 JS 过滤分页」。上千款游戏时，
 * 光是首屏 HTML 就要塞进整个目录 —— 这一层就是为了终结那种做法。
 *
 * 数据从哪来：
 *   - 首屏：服务端渲染时已经把本页数据写进了 window.__8BITGO__.data，直接用，
 *     不发请求、也不闪一下 loading（而且这样客户端首帧才和服务端 HTML 完全一致，
 *     否则 hydration 会不匹配）。
 *   - 之后的站内跳转：调 /api/page?path=…，服务端仍然走 loadForRoute()，
 *     和 SSR 用的是同一个函数。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Collection, CollectionDetail, CollectionPage, Game, Post } from '@/types'
import type { FriendLink } from './friendLinks'
import type { VisibleSiteNotice } from '../../shared/site-notice.js'
import { api, apiEnabled } from './api'
import { startPageLoad } from './progress'
import { getPageDataCache, peekPageDataCache, setPageDataCache } from './pageDataCache'
import { useNoWasmMode } from './noWasm'
import { webAssemblyAvailable } from '@/emulator/browserSupport'
import { getT } from './i18n'
import { RequestTimeoutError, withRequestTimeout } from './requestTimeout'

/** 页面 JSON 应有界等待：半开连接不能让首屏骨架永远挂住，失败后应出现可点的重试入口。 */
export const PAGE_DATA_TIMEOUT_MS = 20_000

/* ---------------- 各路由的数据形状 ---------------- */

export interface Paged<T> {
  items: T[]
  total: number
  page: number
  pageSize: number
  totalPages: number
}

/** 开发商列表页用来做封面的「代表作」：该开发商游玩次数最高的那款 */
export interface DeveloperTopGame {
  slug: string
  title: string
  titleZh?: string
  titleI18n?: Record<string, string>
  titleLocalized?: Record<string, string>
  icon: string
  cover?: string
  platform: string
}

/** 后台在 /admin/developers 里补的资料。一家都没填过时这些字段全是 undefined。 */
export interface DeveloperProfile {
  /** 自定义 logo：对象存储 key 或完整 URL，语义同 game.cover */
  logo?: string
  description?: string
  descriptionEn?: string
  homepage?: string
}

export interface Facets {
  platforms: Array<{ id: string; count: number }>
  genres: Array<{ id: string; count: number }>
  /** 各个真实站点语言 ROM 槽对应的可玩游戏数；不含通用 ROM。 */
  romLanguages?: Array<{ id: string; count: number }>
  developers: Array<{ name: string; count: number; topGame?: DeveloperTopGame } & DeveloperProfile>
}

/** 首页和综合榜单页使用的已识别分数榜；仅包含该 ROM 版本配置有效的前三名。 */
export interface HomeScoreBoard {
  game: Game
  entries: Array<{
    place: number
    nickname: string
    avatar?: string
    score: string
    updatedAt: string | null
  }>
}

export interface HomeData {
  route: 'home'
  /** 首页第一栏。后台钦点过就是那几款，没钦点过就是按游玩次数排的 */
  popular: Game[]
  /** 顶部横幅从全部公开游戏中随机抽取的卡片，与站长精选列表独立 */
  heroGames?: Game[]
  /** 上面那一栏是不是后台手挑的。是的话前台要换标题、去掉排名角标 */
  popularCurated?: boolean
  /**
   * 「最热门」那一栏（榜单网格）。**始终**是按累计游玩次数排出来的真榜，
   * 不受「站长精选」影响 —— 精选一开，popular 那栏就不是榜了，这一栏补的就是它。
   * 老服务端没有这个字段，所以是可选的：拿不到时那一栏整块不画。
   */
  hottest?: Game[]
  newest: Game[]
  multiplayer: Game[]
  /** 只列有真实成绩且识别布局有效的游戏；旧服务端缺字段时整区不显示。 */
  scoreBoards?: HomeScoreBoard[]
  /** 分类网格下方各栏的样例，键是 genreId。一款游戏都没有的类型服务端不会建键，所以取值可能是 undefined */
  genreSamples: Record<string, Game[]>
  facets: Facets
  /** 首页那一栏的合集（最近有动静的几个）。表还没迁移时是空数组，不会让首页挂掉 */
  collections: Collection[]
  /** SSR 首屏使用的高信息合集 ID，避免在 JSON 里重复发送合集和封面数据 */
  initialCollectionIds?: number[]
  /** 首页特别鸣谢。image 为空是文字友链，有值则按 88×31 图片展示 */
  friendLinks: FriendLink[]
  /**
   * 公告条（搜索框与横幅之间那一条）。后台控制，没配 / 关掉时是 null。
   *
   * 可选：老服务端还没有这个字段，拿不到时就是不画这一条 —— 和 hottest 一样的道理。
   */
  notice?: VisibleSiteNotice | null
  total: number
}
export interface GamesData { route: 'games'; list: Paged<Game>; facets: Facets }
export interface LeaderboardsData { route: 'leaderboards'; popular: Game[]; rating: Game[]; scoreBoards?: HomeScoreBoard[] }
export interface GameData {
  route: 'game'
  game: Game | null
  related?: Game[]
  /** 开发商名 → 后台「开发公司」页填的 logo 对象 key（只有填过的才有；见 content.js 的 loadDeveloperLogos） */
  developerLogos?: Record<string, string>
  /** 详情页「贡献者」（见 server/src/game-contributors.js）；老服务端没有这个字段 */
  contributors?: GameContributors
}
/** 公开的贡献者名片：只有昵称和 emoji 头像，不含 id / 邮箱 */
export interface ContributorPerson {
  nickname: string
  avatar: string
}
export interface GameContributors {
  submitter: ContributorPerson | null
  maintainers: Array<ContributorPerson & { langs: string[] }>
  players: {
    /** 去重游玩人数（含游客） */
    total: number
    /** 头像是否按分数排行取的；false = 按最近游玩 */
    ranked: boolean
    top: ContributorPerson[]
  }
}
export interface PlatformsData { route: 'platforms'; facets: Facets }
export interface PlatformData { route: 'platform'; id: string; list: Paged<Game> }
export interface GenresData { route: 'genres'; facets: Facets }
export interface GenreData { route: 'genre'; id: string; list: Paged<Game> }
export interface RomLanguageData { route: 'rom-language'; language: string; list: Paged<Game> }
export interface DevelopersData { route: 'developers'; facets: Facets }
export interface CollectionsData { route: 'collections'; list: CollectionPage }
export interface CollectionData { route: 'collection'; detail: CollectionDetail | null }
export interface BlogData { route: 'blog'; posts: Post[] }
export interface OtherData { route: 'other'; facets: Facets }

export type PageData =
  | HomeData | GamesData | LeaderboardsData | GameData | PlatformsData | PlatformData
  | GenresData | GenreData | RomLanguageData | DevelopersData | CollectionsData | CollectionData
  | BlogData | OtherData

/* ---------------- 首屏数据 ---------------- */

interface Bootstrap {
  data?: PageData
  lang?: string
}

/**
 * 服务端注入的首屏数据。**只给第一次提交用** —— 提交之后就清空，
 * 否则站内跳到别的页面时会把上一页的数据当成本页的直接渲染出来。
 *
 * ⚠️ 读和清必须分开（2026-10-25 线上 React #418）：
 * 以前在 useState 初始化函数里 takeBootstrap() 读完即清。可 hydrateRoot 是并发渲染，
 * 这一遍渲染**没提交就可能被丢掉重来**（子树挂起、水合途中来了更高优先级的更新、
 * 慢网首访时 chunk 还没到……），重来时初始化函数会再跑一次，此时数据已经被上一遍
 * 清掉，页面退回 loading：首页横幅标题从服务端的「拳皇97」变成兜底品牌语，React 报
 * 「Hydration failed … text」并把整棵树推倒重建（首屏闪一下、图片重新解码）。
 *
 * 所以渲染期间只 peek（可以重复读、读多少遍结果都一样），等组件真正提交后再在
 * effect 里 release。
 */
let bootstrapped: PageData | null = null

/** 渲染期间读首屏数据：不清空，被丢掉的渲染重来时还能拿到同一份 */
export function peekBootstrap(): PageData | null {
  return bootstrapped
}

/** 提交之后调用：首屏数据已经落到组件 state 里，不再需要全局这一份 */
export function releaseBootstrap(): void {
  bootstrapped = null
}

/** 读完即清。只适合不在 React 渲染期间调用的地方（渲染期间请用 peek + release） */
export function takeBootstrap(): PageData | null {
  const d = bootstrapped
  bootstrapped = null
  return d
}

export function setBootstrap(data: PageData | null) {
  bootstrapped = data
}

if (typeof window !== 'undefined') {
  const boot = (window as unknown as { __8BITGO__?: Bootstrap }).__8BITGO__
  if (boot?.data) bootstrapped = boot.data
}

/** 服务端渲染时由 entry-server 灌进来 */
let ssrData: PageData | null = null
export function setSsrData(data: PageData | null) {
  ssrData = data
}

/* ---------------- 取数 ---------------- */

/** 把当前路由拼成 /api/page 的查询串 */
function pageUrl(path: string, params?: Record<string, string | number | undefined>): string {
  const sp = new URLSearchParams({ path })
  for (const [k, v] of Object.entries(params ?? {})) {
    if (v !== undefined && v !== '' && v !== null) sp.set(k, String(v))
  }
  return `/api/page?${sp.toString()}`
}

async function requestPageData<T extends PageData>(url: string, parent?: AbortSignal): Promise<T> {
  try {
    return await withRequestTimeout(PAGE_DATA_TIMEOUT_MS, parent, (signal) => api.get<T>(url, false, signal))
  } catch (error) {
    if (error instanceof RequestTimeoutError) throw new Error(getT().errors.pageDataTimeout)
    throw error
  }
}

export function fetchPageData(path: string, params?: Record<string, string | number | undefined>, signal?: AbortSignal) {
  // 只在浏览器事件 / effect 里调用（无限滚动续页），直接读当前浏览器的结论，和 usePageData 的 key 保持一致
  const noWasm = typeof window !== 'undefined' && !webAssemblyAvailable()
  return requestPageData<PageData>(pageUrl(path, noWasm ? { ...params, nowasm: 1 } : params), signal)
}

export type PageState<T> =
  | { status: 'ready'; data: T }
  | { status: 'loading'; data: T | null }
  /** retry：再拉一次同一个 key。取数失败的页面要给玩家一个按钮，而不是让他刷新整页 */
  | { status: 'error'; data: T | null; error: string; retry?: () => void }

/**
 * 取当前路由的数据。
 *
 * @param path   站内路径（不带语言前缀），如 '/games'
 * @param params 额外查询条件，如 { platform: 'nes', page: 2 }
 * @param expect 期望的 route 标识；服务端注入的数据对不上时会重新拉，
 *               避免把上一页的数据错当本页用
 * @param options 详情页切换游戏时关闭旧数据保留，避免取数完成前仍显示上一款游戏
 */
export function usePageData<T extends PageData>(
  path: string,
  params?: Record<string, string | number | undefined>,
  expect?: T['route'],
  options?: { keepPreviousData?: boolean },
): PageState<T> {
  // 服务端渲染：直接用 entry-server 灌进来的那份，不发请求
  if (typeof window === 'undefined') {
    const d = ssrData as T | null
    return d && (!expect || d.route === expect)
      ? { status: 'ready', data: d }
      : { status: 'loading', data: null }
  }

  // 浏览器没有 WebAssembly：所有列表让服务端只给能跑的平台（见 services/noWasm.ts）。
  // 水合那一遍它是 false，用的是服务端注入的那份；水合后 key 变了，下面的 effect 再取精简版。
  const noWasm = useNoWasmMode()
  const key = pageUrl(path, noWasm ? { ...params, nowasm: 1 } : params)
  const keepPreviousData = options?.keepPreviousData !== false
  // 首帧：如果服务端注入的数据正是本页的，直接同步用掉，不闪 loading
  // 注意是 peek 不是 take：这一遍渲染可能被丢掉重来，见 bootstrapped 的注释
  const [state, setState] = useState<PageState<T>>(() => {
    const boot = peekBootstrap()
    if (boot && (!expect || boot.route === expect)) return { status: 'ready', data: boot as T }
    const cached = peekPageDataCache<T>(key)
    if (cached && (!expect || cached.route === expect)) return { status: 'ready', data: cached }
    return { status: 'loading', data: null }
  })
  // 记录当前 state 属于哪个 URL key；详情页不保留旧游戏时，渲染期就能切骨架，不等 effect。
  const [stateKey, setStateKey] = useState(key)
  // 记住上一次真正取过的 key：路由或筛选条件变了才重新拉
  const loadedKey = useRef<string | null>(state.status === 'ready' ? key : null)
  // 提交后缓存这次首屏数据，再释放 bootstrap；渲染期间不消费全局数据，避免 hydration 重试时丢失。
  useEffect(() => {
    if (state.status === 'ready' && loadedKey.current === key) setPageDataCache(key, state.data)
    releaseBootstrap()
  }, [])
  // 失败后玩家点「重试」：只加一下计数让 effect 再跑一遍（失败时 loadedKey 已经清掉了）
  const [attempt, setAttempt] = useState(0)
  const retry = useCallback(() => setAttempt((n) => n + 1), [])

  useEffect(() => {
    if (loadedKey.current === key) return
    const cached = getPageDataCache<T>(key)
    if (cached && (!expect || cached.route === expect)) {
      loadedKey.current = key
      setState({ status: 'ready', data: cached })
      setStateKey(key)
      return
    }
    if (!apiEnabled()) {
      setState({ status: 'error', data: null, error: '未配置后端（VITE_API_URL）' })
      setStateKey(key)
      return
    }
    let cancelled = false
    const controller = new AbortController()
    loadedKey.current = key
    setState((prev) => ({ status: 'loading', data: keepPreviousData ? prev.data : null }))
    setStateKey(key)
    // 顶部进度条：这一下就是站内跳转真正花时间的地方。
    // 注意 done 必须走 finally —— 只挂在 then 上的话，一次失败就会把计数永远留在 1，
    // 那根条会一直卡在 90% 不下来
    const done = startPageLoad()
    requestPageData<T>(key, controller.signal)
      .then((data) => {
        if (!cancelled) {
          setPageDataCache(key, data)
          setState({ status: 'ready', data })
        }
      })
      .catch((e: unknown) => {
        if (cancelled) return
        // 失败要把 loadedKey 清掉，否则同一个页面再也不会重试
        loadedKey.current = null
        setState({ status: 'error', data: null, error: e instanceof Error ? e.message : '加载失败', retry })
      })
      .finally(done)
    return () => {
      cancelled = true
      /*
        cancelled 只挡 React 落状态，不会停止浏览器下载，也不会让服务端尽早放弃工作。
        真正 abort 后，快速翻页时上一页的 JSON 不再和当前页争带宽；后端也能及时看到断连。
      */
      controller.abort()
      /*
        React StrictMode 在开发环境会故意执行「effect → cleanup → effect」来找副作用。
        第一轮已经把 loadedKey 标成完成、请求回来后却因 cancelled 不落状态；第二轮若还看见
        这个 key 就直接跳过，于是本地游戏页永久停在骨架屏，真实鼠标链路也没法验收。

        只清掉仍属于本 effect 的 key：路由已经切走、下一轮已经登记新 key 时不能反过来抹掉它。
        生产环境正常卸载也会走这里，但 ref 随组件一起销毁，不会增加额外请求。
      */
      if (loadedKey.current === key) loadedKey.current = null
    }
  }, [key, attempt, retry, keepPreviousData])

  if (stateKey === key || keepPreviousData) return state
  const cachedForKey = peekPageDataCache<T>(key)
  return cachedForKey && (!expect || cachedForKey.route === expect)
    ? { status: 'ready', data: cachedForKey }
    : { status: 'loading', data: null }
}
