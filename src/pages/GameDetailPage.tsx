import playLaterIcon from '@/assets/game-detail/play-later.svg'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { RuntimeHandle } from '@/emulator/types'
import type { ScoreMemoryAccess } from '@/emulator/scoreMemory'
import { useLocation, useParams, useSearchParams } from 'react-router-dom'
import { InternalLink } from '@/components/ui/InternalLink'
import { recordRecent, toggleFavorite, useCurrentUser } from '@/services/auth'
import { api, apiEnabled, getAdminApiToken, getToken } from '@/services/api'
import { openAuthModal } from '@/services/authModal'
import type { RomSlotLang } from '@/config/languages'
import { dosExecutableForRom, dosSockdriveForRom, dosStartupCommandsForRom, romLangsOf, romUrlForKey, useRomUrl } from '@/services/roms'
import { parseDosExtras, type DosExtraSource } from '@/lib/dosExtras'
import { extOf, resolveRuntime, runtimesFor, type Runtime } from '@/emulator'
import { p2pPlayable } from '@/emulator'
import { visitCountsAsPlayed } from '@/emulator/playedScope'
import { requestMatch } from '@/services/matchRequest'
import { requestIpxHost } from '@/services/ipxRequest'
import { usePageData, type GameData } from '@/services/pageData'
import { platformMap, EXPERIMENTAL_PLATFORMS } from '@/data/platforms'
import type { Game, PlatformId } from '@/types'
import { genreMap } from '@/data/genres'
import { isPlatformEnabled } from '@/config/platforms'
import { usePlatformBiosUrl, usePsxBiosUrl } from '@/services/platformBios'
import { detectPsxBiosRegion } from '@/emulator/psxBiosRegion'
import { useSeo, breadcrumbSchema, videoGameSchema, faqSchema } from '@/services/seo'
import { useLang } from '@/services/lang'
import { useT, fmt } from '@/services/i18n'
import { getLang } from '@/services/lang'
import { dosExtrasName, gameDescription, gameSeoLanguagePlan, gameSeoTitle, gameTitle, genreLabel, needsTranslation, platformLabel } from '@/services/i18nData'
import { DetailStagePlaceholder, EmulatorPlayer } from '@/emulator/PlayerChunk'
import { mobileScreenAspect, stageHeightCap } from '@/emulator/screenAspect'
import { IsolatedPlayCard } from '@/components/game/IsolatedPlayCard'
import { GameCover } from '@/components/game/GameCover'
import { GameAgeGuard } from '@/components/game/AgeGate'
import { GameComments } from '@/components/comments/Comments'
import { GameRating } from '@/components/game/GameRating'
import { ShareDialog } from '@/components/game/ShareDialog'
import { AddToCollectionDialog } from '@/components/game/AddToCollectionDialog'
import { KeymapCards } from '@/components/game/KeymapCards'
import { TranslateButton } from '@/components/game/TranslateButton'
import {
  ContributorsSection,
  DETAIL_SEGMENT_BUTTON,
  DetailSectionTitle,
  GameActivity,
  GameCollectionsSection,
  GameDetailHeading,
  GameIntroFacts,
  GameStatsCard,
  GuidesSection,
  RelatedGamesSection,
} from '@/components/game/GameDetailSections'
import { getDefaultKeymap } from '@/lib/emulator'
import { Button, buttonClasses } from '@/components/ui/Button'
import { SkeletonBlock } from '@/components/ui/PageSkeleton'
import { NotFoundPage } from './NotFoundPage'
import { useShell } from '@/components/layout/ShellContext'
import { CONTACT_EMAIL } from '@/components/layout/Logo'
import { cx } from '@/lib/format'
import { FEATURES } from '@/config/features'
import { isolatedEmbedFor } from '../../shared/isolated-embeds.js'
import { isIsolatedRuntimePlatform } from '../../shared/isolated-runtime-platforms.js'
import { isInlineIsolatedPlatform } from '../../shared/inline-isolated-platforms.js'
import { useLeaveIsolatedDocument } from '@/services/leaveIsolatedDocument'
import { newStartupId, recordStartupEvent } from '@/services/startupFunnel'
import { useGameHotfix } from '@/services/hotfixes'
import { isLightgunGame } from '@/emulator/lightgunAim'
import { isMameStateBroken } from '@/lib/mameStateSupport'
import { isMahjongPanelGame } from '@/emulator/mahjongPanel'
import { html5EmbedLoginFor } from '@/emulator/html5EmbedLogin'
import { grindcraftHtml5Entry } from '@/emulator/grindcraftHtml5'
import { builtinWebGameFor } from '../../shared/builtin-web-games.js'

export function GameDetailPage() {
  const { slug = '' } = useParams<{ slug: string }>()
  const [scoreSession, setScoreSession] = useState<{ slug: string; memory: ScoreMemoryAccess } | null>(null)
  // 切换详情页或拆除模拟器时丢弃旧的内存访问器，避免把上一款游戏的分数带进评论。
  const onRuntimeHandleChange = useCallback((handle: RuntimeHandle | null) => {
    setScoreSession((previous) => {
      if (!handle?.scoreMemory) return previous?.slug === slug ? null : previous
      return previous?.slug === slug && previous.memory === handle.scoreMemory
        ? previous : { slug, memory: handle.scoreMemory }
    })
  }, [slug])
  const location = useLocation()
  const routeState = location.state && typeof location.state === 'object'
    ? location.state as { platformId?: unknown; adult?: unknown; runtime?: unknown }
    : null
  // 列表链接提前把平台带进 history state，这样移动端详情占位直接使用真实画面比例。
  const loadingPlatformId = typeof routeState?.platformId === 'string' &&
    Object.prototype.hasOwnProperty.call(platformMap, routeState.platformId)
    ? routeState.platformId as PlatformId
    : undefined
  const [searchParams] = useSearchParams()
  // ?p2p= 是 P2P 邀请链接；?room= 是云端房间（付费通道）
  const invite = searchParams.get('p2p') ?? undefined
  const cloudInvite = searchParams.get('room') ?? undefined
  const jsnesInvite = searchParams.get('jsnesp2p')?.trim() ?? ''
  // 从「直播」进来的：默认只看不玩
  const watchOnly = searchParams.get('watch') === '1'
  // ?live= 是「一人玩多人看」的直播间（和联机房的观众席不是一回事）
  const liveInvite = searchParams.get('live') ?? undefined
  // DOS IPX 邀请是 P2P peer 别名；打开链接后自动启动同一游戏并加入局域网隧道。
  const ipxInvite = searchParams.get('ipx')?.trim() ?? ''
  /*
    ?autoplay=1：进来就自动开一局。目前的来路只有 TV（遥控器回车即播）。
    ⚠️ 不进 canonical —— useSeo 的 canonicalPath 取的是 pathname，不带查询串，
    所以这个参数不会造出第二个可收录地址。
  */
  const autoStart = searchParams.get('autoplay') === '1' || Boolean(ipxInvite) || Boolean(jsnesInvite)
  const t = useT()
  // 详情页要的就是这一款游戏和它的相关推荐，由后端一次给全 ——
  // v1 是把整个游戏库拉进内存再 find(slug)，几千款时光是首屏就得下载整个目录
  const state = usePageData<GameData>(`/games/${encodeURIComponent(slug)}`, undefined, 'game', { keepPreviousData: false })
  // data.game 为 null 表示后端确认没有这款游戏；undefined 是「还没拿到」，两者不能混为一谈
  const [privatePreview, setPrivatePreview] = useState<{ slug: string; game: Game | null; pending: boolean } | null>(null)
  const hasApiCredential = Boolean(getAdminApiToken() || getToken())
  useEffect(() => {
    // /api/page 与 SSR 必须保持匿名缓存，不能把草稿混进公开页面数据；管理员私测单独走有鉴权的详情接口。
    if (state.status !== 'ready' || state.data?.game || !apiEnabled() || !hasApiCredential) return
    let cancelled = false
    setPrivatePreview({ slug, game: null, pending: true })
    api.get<Game>(`/api/games/${encodeURIComponent(slug)}`, true)
      .then((candidate) => {
        // 只有服务端权限检查后返回的隐藏条目能进入私测；不把游客或普通账号的响应当作预览。
        if (!cancelled && candidate.slug === slug && candidate.hidden) {
          setPrivatePreview({ slug, game: candidate, pending: false })
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) {
          setPrivatePreview((current) => current?.slug === slug ? { ...current, pending: false } : current)
        }
      })
    return () => { cancelled = true }
  }, [slug, state.status, state.data?.game, hasApiCredential])
  const currentPrivatePreview = privatePreview?.slug === slug ? privatePreview : null
  const game = state.data?.game ?? currentPrivatePreview?.game ?? undefined
  const related = state.data?.related ?? []
  const developerLogos = state.data?.developerLogos
  /** 每次进入一款游戏只生成一个访问 id；站内切到另一款时必须换，不能把两页串成一条漏斗。 */
  const startupVisitRef = useRef<{ slug: string; id: string } | null>(null)
  if (!startupVisitRef.current || startupVisitRef.current.slug !== slug) {
    startupVisitRef.current = { slug, id: newStartupId() }
  }
  const startupVisitId = startupVisitRef.current.id
  useEffect(() => {
    if (!game?.slug) return
    recordStartupEvent(game.slug, {
      visitId: startupVisitId,
      event: 'detail_view',
      platform: game.platform,
    })
  }, [game?.slug, game?.platform, startupVisitId])
  const { immersive, setImmersive } = useShell()
  /**
   * 播放器那一块的**高度**上限（2026-09-07 从「限宽 + 居中」改过来的，站长拿红线标了要对齐）。
   *
   * 限宽那一版把 16:9 的框两侧缩进、和底下的标题 / 资料区对不齐；限高之后框铺满内容列、
   * 边缘对齐，而画面（object-fit: contain）在框内左右留黑边，**尺寸一模一样**。
   * 完整理由见 screenAspect.ts 的 stageHeightCap。
   *
   * 发给年龄门和跨源入口卡，**落在它们内层那个 16:9 上**（不是外框，外框是 overflow-hidden）。
   * **播放器不用它**：全屏 / 游玩布局那两种铺满视口的形态不能被 max-h 夹住，
   * 所以播放器在自己那个普通分支里挂同一个 stageHeightCap。
   */
  const stageCap = stageHeightCap(immersive)
  /**
   * 看直播或联机玩家才缩成 2:1 两栏：观众端小一圈能减轻视频流的模糊感，联机玩家则要给右侧弹幕留位置。
   * 普通游玩在超宽屏用 9/3，让右侧评论从播放器顶边开始；较窄桌面仍让播放器独占一行，避免评论挤窄。
   *
   * 为什么观众要这一套：观众看到的是一路被编码压过的流，画面越大糊得越明显。
   * 1440 的屏上满宽播放器是 1121 宽，缩回三分之二约 768 —— 小一圈，糊就被压下去了。
   * 站长的原话是「主播推过来的流糊没关系，观众端看起来糊就用小播放器来弥补」。
   *
   * ⚠️ **观看判据是 URL 上的 `?live=`**，不会因短暂断流跳版。
   * 真正上场当联机玩家时由播放器明确回报 matchPlayer，右栏换成玩家弹幕面板；
   * 只换网格类名和 portal 目标，播放器组件保持原位，不会被卸载重建。
   *
   * ⚠️ 沉浸模式优先级更高：那时整个侧栏是收起的（见 aside 的 className），
   * 播放器本来就该吃满 12 列。
   */
  /** 联机玩家进房后把弹幕放到画面右边；观众仍只走上面的观看布局。 */
  const [matchPlayer, setMatchPlayer] = useState(false)
  const watchLayout = Boolean(liveInvite) && !matchPlayer && !immersive
  const matchLayout = matchPlayer && !immersive
  const twoColumn = watchLayout || matchLayout
  /**
   * 右栏那块直播面板的挂载点。播放器通过 portal 把面板画进这个节点。
   *
   * ⚠️ 用 **state + 回调 ref**，不用 useRef：portal 的目标节点必须在渲染时就拿得到，
   * 而 useRef 挂上之后**不会触发重渲染** —— 播放器那边会一直看到 null，面板永远不出现。
   */
  const [livePanelSlot, setLivePanelSlot] = useState<HTMLElement | null>(null)
  const [matchPanelSlot, setMatchPanelSlot] = useState<HTMLElement | null>(null)
  const user = useCurrentUser()
  const [shareOpen, setShareOpen] = useState(false)
  const [addToCollection, setAddToCollection] = useState(false)
  // 用游戏的真实 slug 判断：URL 里的 slug 大小写可能不同，而切换收藏用的是 game.slug，
  // 两边不一致时按钮会显示「未收藏」，一点反而取消收藏。
  const isFav = Boolean(user?.favorites.includes(game?.slug ?? slug))
  // 收藏请求在路上时禁掉按钮：连点两下会发两次切换，最终状态取决于哪个响应后到。
  const [favBusy, setFavBusy] = useState(false)
  const onToggleFavorite = (target: string) => {
    if (favBusy) return
    setFavBusy(true)
    void toggleFavorite(target)
      .catch(() => {})
      .finally(() => setFavBusy(false))
  }
  /**
   * 「反馈问题」：滚到本页评论区并把光标放进输入框 —— 出错的玩家想说话时，评论区就是最近的出口。
   * 以前这颗按钮跳 /blog，玩家到了博客列表页不知道该干什么。
   * 沉浸模式下侧栏（含评论区）是隐藏的，先退出沉浸再滚；评论功能没开或元素不在时退回写邮件。
   */
  const reportProblem = () => {
    const scroll = () => {
      const el = document.getElementById('comments')
      if (!FEATURES.comments || !el) {
        const subject = encodeURIComponent(`[8BitGo] ${slug}`)
        window.location.href = `mailto:${CONTACT_EMAIL}?subject=${subject}`
        return
      }
      el.scrollIntoView({ behavior: 'smooth', block: 'start' })
      window.setTimeout(() => el.querySelector<HTMLTextAreaElement>('textarea')?.focus({ preventScroll: true }), 450)
    }
    if (immersive) {
      setImmersive(false)
      // 等布局把侧栏放出来再滚（下一帧）
      window.setTimeout(scroll, 60)
      return
    }
    scroll()
  }
  /**
   * 玩家手动选的 ROM 语言（null = 跟着站点语言走）。
   * 换游戏时要清掉，否则上一款选的「日本語」会带到下一款上。
   */
  const [romLang, setRomLang] = useState<RomSlotLang | null>(() => searchParams.get('romLang') || null)
  /**
   * 玩家点过翻译按钮之后，覆盖在简介上的译文。
   * - null = 还没翻，按人工简介 / 自动译文 / 中英文基准依次回退
   * - string = 翻译后的文本（已经写到 description_i18n，但前端 state 也保留一份，
   *           这样母语描述改了描述前页面闪一下不奇怪）
   * 不持久化到 localStorage —— 跨页签持久化反而引入「后台改了简介但用户看不到」的隐性 bug，
   * 反正刷新一次页面就重新走 needsTranslation() 判断按钮该不该显示
   */
  // 译文连同「是哪一款、哪种语言」一起存：详情页在相关游戏之间跳转时组件是复用的，
  // 只存文本会把 A 的译文盖到 B 的简介上；翻译请求在跳转之后才返回也一样会错位。
  const [translated, setTranslated] = useState<{ slug: string; lang: string; text: string } | null>(null)
  useEffect(() => setRomLang(searchParams.get('romLang') || null), [slug, searchParams])
  const rom = useRomUrl(game, romLang)
  /** 这款游戏绑了哪几种语言的 ROM；少于两种时播放器不显示切换入口 */
  const romLangs = game ? romLangsOf(game) : []

  /*
    记录最近浏览（侧边栏的「曾经玩过」）。依赖只看 slug：重新取数会得到一个全新的
    game 对象，按对象比较会让同一款游戏被重复记一次。

    ⚠️ **带着 `?live=` 进来的不记** —— 那是来看别人玩的，这台机器一帧都没跑过，
    把它算成「曾经玩过」只会让侧边栏里堆满自己根本没玩过的游戏。
    联机（`?p2p=` / `?room=`）是另一回事：访客真的在操作这一局，照记。

    他要是看完直播自己又开了一局，播放器那边会补记一次（见 EmulatorPlayer 的 onReady）。
  */
  useEffect(() => {
    if (game && visitCountsAsPlayed(liveInvite)) void recordRecent(game.slug)
  }, [game?.slug, liveInvite])

  // SEO：hook 必须在下面的 early return 之前调用，所以「还没取到」和「确实没有」都要在这里各给一套
  const lang = useLang()
  const undertaleLanguageUrls = game?.platform === 'html5'
    ? builtinWebGameFor(game.slug)?.romLanguages
    : undefined
  const undertaleRomLangs: RomSlotLang[] = undertaleLanguageUrls
    ? Object.keys(undertaleLanguageUrls)
    : []
  // 这些独立网页游戏的可选语言由本站入口清单维护，不一定存在数据库 ROM 行；简介和 SEO 要共用玩家实际能选的列表。
  const detailRomLangs = undertaleRomLangs.length ? undertaleRomLangs : romLangs
  // 中文、西班牙语、法语和德语站点优先对应游戏文本；其它站点默认英文，玩家仍可在语言菜单切换。
  const undertaleRomLang = undertaleLanguageUrls
    ? (romLang && undertaleLanguageUrls[romLang]
        ? romLang
        : lang.startsWith('zh') && undertaleLanguageUrls['zh-Hans']
          ? 'zh-Hans'
          : lang === 'es' && undertaleLanguageUrls.es ? 'es'
          : lang === 'fr' && undertaleLanguageUrls.fr ? 'fr'
          : lang === 'de' && undertaleLanguageUrls.de ? 'de' : 'en')
    : undefined
  const undertaleHtml5Url = undertaleRomLang ? undertaleLanguageUrls?.[undertaleRomLang] : undefined
  const translatedDescription =
    translated && game && translated.slug === game.slug && translated.lang === lang ? translated.text : null
  /**
   * 这一款是不是「要整页跨源隔离才跑得起来」的游戏（登记表在 shared/isolated-embeds.js）。
   * 命中的话详情页不内嵌模拟器，改成显示一个跳 /play/<slug> 的入口。
   */
  const isolatedEmbed = isolatedEmbedFor(game?.slug ?? slug)
  // 少数第三方 HTML5 游戏的账号登录只允许在顶层页面完成；它们从详情页直接开新标签，不挂 iframe。
  const externalLaunchUrl = game?.platform === 'html5'
    ? builtinWebGameFor(game.slug)?.externalLaunchUrl
    : undefined
  /**
   * PPSSPP 也需要跨源隔离，但它不再跳到铺满视口的精简页：服务端会直接给 PSP 的
   * 正常详情页加 COOP/COEP，因此播放器、标题、资料与侧栏都可以和其它平台保持一致。
   * PS2 / Dolphin 暂时仍用精简隔离页；它们的兼容性提示和启动形态另行保留。
   */
  // 街机平台默认仍走 EmulatorJS，不应因为 Play! 的例外把所有街机页都改成整页启动。
  // 只有后台明确给这款街机选择 Play! System 2x6 时，才需要独立 COOP/COEP 文档。
  const requiresIsolatedRuntime = game?.platform === 'arcade'
    ? game.runtime === 'play'
    : isIsolatedRuntimePlatform(game?.platform)
  const isolatedRuntimePlatform = game?.platform === 'arcade' && game.runtime === 'play'
    ? 'arcade'
    : game && isIsolatedRuntimePlatform(game.platform) ? game.platform : undefined
  const requiresIsolation = Boolean(isolatedEmbed) || requiresIsolatedRuntime
  const usesIsolatedLaunchCard = requiresIsolation && !isInlineIsolatedPlatform(game?.platform)
  const loadingUsesFixedStage = routeState?.adult === true || Boolean(isolatedEmbed) ||
    Boolean(loadingPlatformId && !isInlineIsolatedPlatform(loadingPlatformId) && isIsolatedRuntimePlatform(loadingPlatformId)) ||
    (loadingPlatformId === 'arcade' && routeState?.runtime === 'play')
  /*
    AI 临时修补（后台「AI 修补」，shared/hotfix.js）：这款游戏在这个浏览器上有没有生效的退路。
    ready 之前把 ROM 当成「检查中」，开始按钮晚一点出现，也不让一局开到一半被换核心。
    拉取和 ROM 探测并行，最多 1.5 秒；看直播的观众不跑模拟器，不需要。
  */
  const hotfix = useGameHotfix(game?.slug, game?.platform, Boolean(game) && !usesIsolatedLaunchCard && !externalLaunchUrl && !liveInvite)
  /**
   * 从游戏列表经 React Router 进入 PSP / 塞班页时，浏览器沿用原文档，不会重新请求 SSR 的隔离头。
   * 自动完整刷新一次，让当前 URL 真正变成带 COOP/COEP 的顶层文档；sessionStorage 与导航类型
   * 双重挡住响应头配置错误时的无限刷新。刷新前先不挂播放器，免得 PPSSPP 在旧文档里白启动一次。
   */
  const pspNeedsDocumentReload = typeof window !== 'undefined'
    && isInlineIsolatedPlatform(game?.platform)
    && !window.crossOriginIsolated
  const [pspIsolationReloadFailed, setPspIsolationReloadFailed] = useState(false)
  // PS1 的共享读盘是可选加速，无法隔离时仍可使用兼容读盘。
  const needsIsolationPage = pspNeedsDocumentReload && !(game?.platform === 'psx' && pspIsolationReloadFailed)
  // 反方向同样要换文档：从 PSP / PS1 / 塞班页点进来时隔离状态还在，不能直接挂播放器（见 useLeaveIsolatedDocument）
  const leavingIsolatedPage = useLeaveIsolatedDocument(game?.platform)
  useEffect(() => {
    if (!isInlineIsolatedPlatform(game?.platform) || typeof window === 'undefined') {
      setPspIsolationReloadFailed(false)
      return
    }
    const isolationKey = game?.platform === 'psx' ? 'psx' : 'psp'
    const reloadKey = `8bitgo:${isolationKey}-isolation:${window.location.pathname}`
    if (window.crossOriginIsolated) {
      try { window.sessionStorage.removeItem(reloadKey) } catch { /* 无痕/禁存储不影响已经隔离的页面 */ }
      setPspIsolationReloadFailed(false)
      return
    }

    try {
      if (window.sessionStorage.getItem(reloadKey) === '1') {
        setPspIsolationReloadFailed(true)
        return
      }
      window.sessionStorage.setItem(reloadKey, '1')
    } catch {
      const navigation = window.performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined
      if (navigation?.type === 'reload') {
        setPspIsolationReloadFailed(true)
        return
      }
    }
    window.location.reload()
  }, [game?.platform, game?.slug])
  const seoTitle = game ? gameTitle(game, lang) : ''
  const seoPlatform = game ? platformMap[game.platform] : undefined
  // `dos` 是运行时分类，也承载 Windows 客体；详情 SEO 信号要显示实际客体版本，不能把 Win95 游戏写成 DOS。
  const dosGuestPlatformName = game?.platform === 'dos'
    ? game.dosWindowsVersion === '9x'
      ? 'Windows 95/98'
      : game.dosWindowsVersion === '3x'
        ? 'Windows 3.x'
        : ''
    : ''
  const seoPlatformName = dosGuestPlatformName || (seoPlatform ? platformLabel(t, seoPlatform.id, seoPlatform.name) : '')
  const seoPlatformVersion = dosGuestPlatformName || (seoPlatform?.shortName ?? '')
  const seoDocumentTitle = game ? gameSeoTitle(seoTitle, seoPlatformVersion, lang) : ''
  // CS1.6 的联机房间由嵌入页自己的浏览器服务器提供，不走站点通用的 4 人 P2P 字段。
  // 生产数据因此仍是 multiplayer=false / players=1；详情页若照抄会把眼前可用的 16 人房宣传成单机。
  const hasEmbeddedCs16Rooms = game?.slug === 'counter-strike-16'
  const effectiveMultiplayer = Boolean(game?.multiplayer) || hasEmbeddedCs16Rooms
  // BIOS hook 必须在下面的 early return 之前调用 —— 每次渲染的 hook 顺序要一致。
  // PS1 优先按光盘序列号 / 明确地区标记选 BIOS；不确定或未绑定地区 BIOS 时沿用平台级绑定。
  const psxRegion = game?.platform === 'psx'
    ? detectPsxBiosRegion({
        slug: game.slug,
        title: game.title,
        primaryIdentifier: rom.key ?? rom.url,
        identifiers: [game.rom, ...Object.values(game.roms ?? {})],
      })
    : undefined
  const platformBiosUrl = usePlatformBiosUrl(seoPlatform?.id)
  const psxBiosUrl = usePsxBiosUrl(psxRegion)
  const biosUrl = game?.platform === 'psx' ? psxBiosUrl : platformBiosUrl
  // SEO 描述也要跟语言走：英文页面挂一段中文 meta description，
  // 搜索结果里就是一串看不懂的字，等于白写
  const seoDesc = game ? plainText(gameDescription(game, lang)) : ''
  const seoLanguages = game ? gameSeoLanguagePlan(game, lang) : undefined
  // 游戏详情页常见问题：用现有翻译 token 拼出随语言走的可见答案，并用 FAQPage 描述它们；
  // Google 目前不向普通游戏站展示 FAQ 富结果，但可见问答仍能补足玩家信息。缺少译文时跳过。
  const faqNs = t.game.faq
  const faqVars = { title: seoTitle, platform: seoPlatformName, year: game?.year ? String(game.year) : '' }
  // 外链游戏的开始按钮已说明会跳到游戏方页面；通用 FAQ 会错误地承诺本站直接运行与存档能力。
  const faqItems = game && faqNs && !externalLaunchUrl
    ? [
        { q: fmt(faqNs.playQ, faqVars), a: fmt(faqNs.playA, faqVars) },
        { q: fmt(faqNs.platformQ, faqVars), a: fmt(faqNs.platformA, faqVars) },
        { q: fmt(faqNs.saveQ, faqVars), a: fmt(faqNs.saveA, faqVars) },
        { q: fmt(faqNs.mobileQ, faqVars), a: fmt(faqNs.mobileA, faqVars) },
      ]
    : []
  useSeo(
    game
      ? {
          title: fmt(t.game.docTitle, { title: seoDocumentTitle }),
          // canonical 钉死数据库里的真 slug：slug 列是 utf8mb4_unicode_ci，大小写 / 重音不同的
          // URL（/games/Metal-Slug-3）也能查到同一款游戏，不钉的话每种写法都自称 canonical
          canonicalPath: `/games/${game.slug}`,
          // 优先用游戏自己的简介，没有再套通用模板
          description: seoDesc || fmt(t.seo.gameDesc, { title: seoTitle, platform: seoPlatformName }),
          // 简介不足 150 码点时先补「在浏览器玩《X》（平台）」这句本页专属的话，再补站点通用说明。
          descriptionContext: [fmt(t.seo.gameMetaContext, { title: seoTitle, platform: seoPlatformName })],
          contentLanguages: seoLanguages?.contentLanguages,
          canonicalLanguage: seoLanguages?.canonicalLanguage,
          image: game.cover,
          publishedTime: game.addedAt,
          updatedTime: game.updatedAt || game.addedAt,
          // 评论功能关掉时前台一条回复都看不见，这时候上报「最新回复时间」是谎报
          replyTime: FEATURES.comments ? game.lastCommentAt : undefined,
          jsonLd: [
            videoGameSchema({
              name: seoTitle,
              // H1 用当前界面语言标题，副标题保留原名；两者都进入实体信息，兼容按原名检索。
              alternateName: game.title,
              slug: game.slug,
              description: seoDesc,
              image: game.cover,
              platform: seoPlatformName,
              genres: game.genres.map((id) => genreLabel(t, id, genreMap[id]?.name ?? id)),
              year: game.year,
              developer: game.developer,
              language: seoLanguages?.canonicalLanguage,
              // URL 的语言由正文 canonical 决定；inLanguage 单独如实声明玩家可直接启动的 ROM 槽。
              // 两者不能混用，否则中文介绍 + 日文 ROM 会被错误地标成日文内容页。
              inLanguage: detailRomLangs,
              multiplayer: effectiveMultiplayer,
            }),
            breadcrumbSchema([
              { name: t.common.home, path: '/' },
              { name: t.common.library, path: '/games' },
              { name: seoTitle, path: `/games/${game.slug}` },
            ], seoLanguages?.canonicalLanguage),
            ...(faqItems.length ? [faqSchema(faqItems)] : []),
          ],
        }
      : state.status === 'ready'
        ? // 后端明确说了没有这款游戏
          { title: t.game.notFoundTitle, noindex: true }
        : // 还在取数：先用站点默认标题，别急着挂 noindex ——
          // 那会让「先渲染骨架、后拿到数据」的爬虫读到一个不该有的 noindex
          {},
  )

  // 数据是异步来的，游戏还没到手不代表它不存在，否则每次进详情页都会先闪一下 404
  if (!game) {
    if (state.status === 'error') return <LoadError message={state.error} onRetry={state.retry} />
    if (state.status === 'loading' || currentPrivatePreview?.pending) return <DetailSkeleton platformId={loadingUsesFixedStage ? undefined : loadingPlatformId} />
    return <NotFoundPage message={t.game.notFoundMsg} />
  }

  // platform 是数据库里存的值：可能是代码不认识的，也可能是还没对外开放的（见 config/platforms）。
  // v1 在取数时就把这两种情况滤掉了，v2 由后端直接按 slug 回，得在这里挡：
  // 不挡的话下面每一处 platform.xxx 都会把整页带崩。
  if (!seoPlatform || !isPlatformEnabled(seoPlatform.id)) return <NotFoundPage message={t.game.notFoundMsg} />
  const platform = seoPlatform
  /*
    GrindCraft 的存量 SWF 会触发 Ruffle 未实现的 Flex TextBlock API，随后 enterFrame 被终止并留下黑帧。
    游戏方公开的 HTML5 页面已实测可进入菜单和实际玩法，因此只在详情播放器上替换运行时与入口。
  */
  const grindcraftHtml5Url = grindcraftHtml5Entry(game.slug)
  const playerPlatform = grindcraftHtml5Url ? platformMap.html5 : platform
  // 操作说明必须跟播放器使用同一套“平台 + 实际 ROM 扩展名 + 逐游戏覆盖”解析。
  // 以前这里只拿平台优先级，NES 页面永远显示 jsnes 键位；现在容器包会稳定走 EmulatorJS，
  // 若说明仍写 F2/F4 和 jsnes 2P 键，玩家会以为按键坏了。直链 `.nes` 的 mapper 要到播放器
  // Range 探测后才知道，这里取安全兜底；后台明确指定的 runtime 始终优先。
  const runtime: Runtime =
    grindcraftHtml5Url
      ? resolveRuntime({ platform: 'html5', ext: 'html', runtimeOverride: 'html5' })!
      : resolveRuntime({
          platform: platform.id,
          ext: rom.status === 'found' ? extOf(rom.url) : undefined,
          dosPc98: Boolean(game.dosPc98),
          runtimeOverride: (hotfix.runtime as typeof game.runtime | undefined) ?? game.runtime,
        }) ?? runtimesFor(platform.id)[0] ?? resolveRuntime(platform.id)!
  /*
    外链 HTML5 游戏自带账号登录只能在顶层页面完成时，给玩家一条「去新标签页登录」的提示。
    地址解析出来前（SSR 与水合首帧都是 checking）先看 game.roms 里登记的入口，
    这样提示随首屏 HTML 一起出来，水合后换成实际选中的那条也不会让版面跳一下。
  */
  const embedLogin = playerPlatform.id === 'html5'
    ? (grindcraftHtml5Url
        ? html5EmbedLoginFor(grindcraftHtml5Url)
        : rom.status === 'found'
          ? html5EmbedLoginFor(rom.url)
          : Object.values(game.roms ?? {}).map((entry) => html5EmbedLoginFor(entry)).find(Boolean) ?? null)
    : null
  /*
    标题下面那一句「电脑、手机和平板」。和页面下方「操作说明」用同一份判断（getDefaultKeymap 的 touch）：
    运行时会在手机上画屏幕按键的才说手机能玩；只有部分游戏有（Flash / AwayFL）就说部分支持；
    其余（PS2 / RetroArch 这类）只写电脑 —— 宁可少说，不能让手机玩家点进来才发现玩不了。
  */
  const touchSupport = getDefaultKeymap(runtime?.id, platform.id).touch
  const devices =
    touchSupport === 'all' ? t.game.devicesAll : touchSupport === 'some' ? t.game.devicesSome : t.game.devicesDesktop
  /**
   * 「本站联机」那一格。CS1.6 的 16 人房由嵌入页自己的服务器提供，数据库里仍是单人（见 hasEmbeddedCs16Rooms）；
   * 其余按「这款游戏真开了联机 + 手柄位 ≥ 2」才显示本站支持人数，和播放器的开房判断一致。
   */
  const playersText = hasEmbeddedCs16Rooms
    ? fmt(t.game.playersUpTo, { n: '16' })
    : game.multiplayer && game.players > 1
      ? fmt(t.game.playersUpTo, { n: String(game.players) })
      : t.game.playersSingle
  const canHostMatch = Boolean(!(game.platform === 'nes' && runtime.id === 'jsnes') && game.multiplayer && (p2pPlayable(game.platform) || game.platform === 'dos'))
  const hostMatch = game.platform === 'dos' ? requestIpxHost : requestMatch
  const localizedTitle = gameTitle(game, lang)
  /*
    舞台背景（糊到底的封面，96×96 缩略图就够）和舞台中间 111px 的小封面（静态图、不起视频，按 111px 选档）。
    年龄门「确认中」、播放器分块下载中、播放器空闲态三帧共用同两张图：同一个 src，浏览器只下一次。
  */
  const stageBackdrop = <GameCover game={game} ratio="wide" showTitle={false} showBadge={false} priority thumb className="h-full w-full" />
  const stagePoster = <GameCover game={game} ratio="square" showTitle={false} showBadge={false} still priority sizes="111px" className="h-full w-full" />

  return (
    <div className={cx('container-x py-6 sm:py-8', immersive ? 'lg:pt-[22px]' : 'md:pt-0 md:-mt-px')}>
      {/*
        ⚠️ 可见的面包屑在 2026-09-07 按站长要求去掉了（这一页的主角是播放器，
        顶上那行小字只是把画面往下推）。

        **但 JSON-LD 的 breadcrumbSchema 留着**（见上面 useSeo 那一段）——
        那是给搜索结果用的结构化数据，不占任何像素，去掉纯亏。
        两者是两回事，别看到「面包屑没了」就把 schema 一起删。

        站内返回路径没丢：标题下面那行平台名是 /platforms/:id 的链接，游戏库在侧边栏里。
      */}

      {/*
        2026-11 新版详情页（Figma「8BitGo 游戏页」）：
          · 普通游玩：播放器 + 弹幕栏一整行；下面左栏是资料与推荐，右栏 341px 放游玩数据、评分、评论、近期动态。
            舞台和弹幕栏合计 621px；桌面行距补偿边框占用的 1px，让下方两栏仍从设计稿 y=728 开始。
            右栏固定 341px（设计稿值）只在 xl 以上分两栏 —— 1024 宽时侧边导航还占着 240px，
            分两栏左边只剩三百来像素，简介四格和卡片网格都排不开，所以 xl 以下上下排。
          · 看直播 / 联机玩家：2:1 两栏、间距 16px，右栏从播放器顶边开始（实时面板要和画面同屏）。

        ⚠️ 两种版面是**同一个网格元素只换类名**：`<EmulatorPlayer>` 只有这一处 JSX，
        版面切换时它不会被卸载 —— 卸载就是直播断流 / 这一局没落盘的进度丢失。
      */}
      <div
        data-game-detail-grid
        className={cx(
          'grid grid-cols-1',
          twoColumn
            ? 'gap-x-4 gap-y-8 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]' : 'gap-x-6 gap-y-5 xl:gap-y-[21px] xl:grid-cols-[minmax(0,1fr)_341px]',
        )}
      >
        <div className={cx('w-full min-w-0', !twoColumn && 'xl:col-span-2')}>
          {hotfix.notice && (
            <p role="status" className={cx('mb-3 rounded-lg border border-coin/50 bg-coin/15 px-3 py-2 text-sm text-fg', stageCap)}>
              {t.game.hotfixNotice[hotfix.notice]}
            </p>
          )}
          {/* 播放器和年龄门沿用正文列的左边距，和顶栏搜索栏保持一致。 */}
          <div className="w-full">
          <GameAgeGuard
                /*
                  门卫拦下来时画的也是个 16:9 的框，得和播放器一样宽 ——
                  只给播放器不给门卫的话，「还在核对年龄」那一下框先宽一截、放行后又跳窄。
                */
                className={stageCap}
                slug={game.slug}
                markedAdult={Boolean(game.adult)}
                // 背景那张是糊到底再压一层黑底的，96×96 完全够用，没必要下 300×300
                backdrop={stageBackdrop}
                /*
                  「确认中」这一帧（SSR 首屏就是它）用和播放器空闲态同版位的占位，确认完换成播放器时不跳。
                  只给接下来真会挂 EmulatorPlayer 的非成人游戏：成人游戏核实前不露清晰封面，
                  隔离入口卡 / PSP 重载那两条路的框还是 16:9，给了反而会多跳一次。
                */
                checkingFallback={!game.adult && !usesIsolatedLaunchCard && !needsIsolationPage && !leavingIsolatedPage ? (
                  <DetailStagePlaceholder
                    backdrop={stageBackdrop}
                    displayTitle={localizedTitle}
                    stagePoster={stagePoster}
                    platformId={platform.id}
                    label={t.player.statusLoading}
                  />
                ) : undefined}
              >
                {/*
                  PSP / 塞班的普通详情页会自动换成隔离顶层文档；其余登记过的游戏与 PS2 / Dolphin
                  暂时仍显示入口卡，再跳到 /play/<slug>。理由见 shared/isolated-embeds.js。
                */}
                {leavingIsolatedPage ? (
                  <div className={cx('flex aspect-video w-full items-center justify-center rounded-2xl border border-line bg-black px-6 text-center text-sm text-muted', stageCap)}>
                    <p>{t.player.loadingEngine}</p>
                  </div>
                ) : needsIsolationPage ? (
                  <div className={cx('flex aspect-video w-full flex-col items-center justify-center gap-4 rounded-2xl border border-line bg-black px-6 text-center text-sm text-muted', stageCap)}>
                    <p>
                      {pspIsolationReloadFailed
                        ? (game.platform === 'symbian' ? t.runtime.eka2l1NeedsIsolation : t.runtime.ppssppNeedsIsolation)
                        : t.player.loadingEngine}
                    </p>
                    {pspIsolationReloadFailed && (
                      <Button
                        onClick={() => {
                          try { window.sessionStorage.removeItem(`8bitgo:${game.platform === 'psx' ? 'psx' : 'psp'}-isolation:${window.location.pathname}`) } catch { /* 仍允许用户手动再试 */ }
                          window.location.reload()
                        }}
                      >
                        {t.common.retry}
                      </Button>
                    )}
                  </div>
                ) : externalLaunchUrl ? (
                  <div className={cx('overflow-hidden rounded-2xl border border-line bg-black', stageCap)}>
                    <div className="relative flex aspect-video w-full items-center justify-center">
                      <div className="absolute inset-0 opacity-60 blur-sm">{stageBackdrop}</div>
                      <div className="scanlines absolute inset-0" aria-hidden />
                      <div className="absolute inset-0 bg-gradient-to-t from-black via-black/60 to-black/20" />
                      <div className="relative flex flex-col items-center gap-4 px-6 text-center">
                        {game.icon && <span className="hidden text-6xl drop-shadow-[0_8px_16px_rgba(0,0,0,0.6)] sm:block sm:text-7xl" aria-hidden>{game.icon}</span>}
                        <a
                          href={externalLaunchUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className={buttonClasses('primary', 'lg')}
                          aria-label={`${t.player.start} · ${localizedTitle}`}
                        >
                          <span aria-hidden>▶</span> {t.player.start} ↗
                        </a>
                        <p className="max-w-sm text-xs text-muted">{t.player.externalGameHint}</p>
                      </div>
                    </div>
                  </div>
                ) : usesIsolatedLaunchCard ? (
                  <IsolatedPlayCard
                    frameClassName={stageCap}
                    slug={game.slug}
                    gameName={game.title}
                    isolatedPlatform={isolatedRuntimePlatform}
                    startupVisitId={startupVisitId}
                    icon={game.icon}
                    // 背景那张是糊到底再压一层黑底的，96×96 完全够用，没必要下 300×300
                backdrop={stageBackdrop}
                  />
                ) : (
                <EmulatorPlayer
                  /*
                    只给满宽。**高度上限由播放器自己**在它那个「普通」分支里挂（stageHeightCap）——
                    全屏时舞台是 fullscreen 元素、游玩布局时是 fixed 铺满视口，
                    从这里挂 max-h 会把那两种形态一起夹住。
                  */
                  className="w-full"
                  key={game.slug}
                  /*
                    详情页新版设计稿的外观（2:1 舞台、封面 + 标题、分享 / 下载、常驻弹幕栏）。
                    只影响外观：gameName 仍是原名（存档 / 直播 / 联机靠它），舞台上的可见标题另走 displayTitle。
                  */
                  pagePresentation
                  displayTitle={localizedTitle}
                  // 舞台中间 111px 的小封面：静态图（不起视频），按 111px 选档，2x 屏也不会下最大那张
                  stagePoster={stagePoster}
                  onShare={() => setShareOpen(true)}
                  onPageMatchRequest={canHostMatch ? hostMatch : undefined}
                  platform={playerPlatform}
                  gameName={game.title}
                  gameSlug={game.slug}
                  runtime={grindcraftHtml5Url ? 'html5' : (hotfix.runtime as typeof game.runtime | undefined) ?? game.runtime}
                  startupVisitId={startupVisitId}
                  maxPlayers={game.multiplayer ? game.players : 1}
                  invite={invite}
                  cloudInvite={cloudInvite}
                  watch={watchOnly}
                  liveInvite={liveInvite}
                  autoStart={autoStart}
                livePanelSlot={watchLayout ? livePanelSlot : null}
                matchPanelSlot={matchLayout ? matchPanelSlot : null}
                onMatchPlayerChange={setMatchPlayer}
                onRuntimeHandleChange={onRuntimeHandleChange}
                  icon={game.icon}
                  // 这一款指定的核心（街机尤其需要），以及平台级 BIOS（Neo Geo 缺了起不来）
                  core={hotfix.core ?? game.core}
                  genres={game.genres}
                  arcadeRomData={game.arcadeRomData}
                  arcadeMameDisks={game.arcadeMameDisks}
                  arcadeBios={game.arcadeBios}
                  arcadeNoBios={game.arcadeNoBios}
                  arcadeDip={game.arcadeDip}
                  arcadeButtons={game.arcadeButtons}
                  flashControls={grindcraftHtml5Url ? undefined : game.flashControls}
                  dosExecutable={dosExecutableForRom(game, rom)}
                  dosStartupCommands={dosStartupCommandsForRom(game, rom)}
                  dosBackend={game.dosBackend}
                  dosPc98={game.dosPc98}
                  dosSystemUrl={game.dosSystem ? romUrlForKey(game.dosSystem) : undefined}
                  dosSockdriveUrl={dosSockdriveForRom(game, rom) ? romUrlForKey(dosSockdriveForRom(game, rom)!) : undefined}
                  dosExtras={dosExtraSources(game.dosExtras)}
                  dosExtrasLabel={dosExtrasName(game, lang)}
                  dosWindowsVersion={game.dosWindowsVersion}
                  dosLaunchDelay={game.dosLaunchDelay}
                  dosboxConfig={game.dosboxConfig}
                  dosSaveHint={game.dosSaveHint}
                  biosUrl={biosUrl || undefined}
                  romUrl={grindcraftHtml5Url ?? undertaleHtml5Url ?? (rom.status === 'found' && hotfix.ready ? rom.url : undefined)}
                  romChecking={!grindcraftHtml5Url && !undertaleHtml5Url && (rom.status === 'checking' || (rom.status === 'found' && !hotfix.ready))}
                  romUnavailable={!grindcraftHtml5Url && !undertaleHtml5Url && rom.status === 'missing'}
                  romUnreachable={!grindcraftHtml5Url && !undertaleHtml5Url && rom.unreachable}
                  onRetryRom={undertaleHtml5Url ? undefined : rom.retry}
                  onRomLoadFailed={undertaleHtml5Url ? undefined : rom.failover}
                  romLangs={grindcraftHtml5Url ? [] : undertaleRomLangs.length ? undertaleRomLangs : romLangs}
                  romLang={grindcraftHtml5Url ? undefined : undertaleRomLang ?? rom.lang}
                  romLangSelection={grindcraftHtml5Url ? undefined : undertaleLanguageUrls ? (romLang ?? undertaleRomLang) : romLang}
                  onRomLangChange={setRomLang}
                  // 背景那张是糊到底再压一层黑底的，96×96 完全够用，没必要下 300×300
                  backdrop={stageBackdrop}
                  onReport={reportProblem}
                />
                )}
          </GameAgeGuard>
          </div>

          {/*
            实验性平台的提示，紧贴在播放器下面。
            必须在玩家点「开始」**之前**就看得到 —— PS2 大多数游戏在浏览器里跑不起来，
            让人先等一分钟加载再看到一句报错，那是把他的时间和对站点的信任一起花掉。

            PSP 已经固定走自建 PPSSPP + Range 流式读盘，这句「实验性 / 可能很慢」
            不再给玩家提供有用信息，反而会让正常运行的游戏看起来不可靠，所以只在这里排除 PSP；
            平台卡片原有的实验标记不受影响。
          */}
          {EXPERIMENTAL_PLATFORMS.has(platform.id) && platform.id !== 'psp' && (
            <p className="mt-3 rounded-xl border border-coin/40 bg-coin-soft px-3 py-2 text-xs text-muted">
              ⚠️ {platform.runtime === 'dolphin'
                ? t.runtime.dolphinExperimental
                : t.runtime.playExperimental}
            </p>
          )}

          {/*
            第三方 HTML5 游戏自带的 Google / Discord 登录在游戏框里一定被对方拒绝（Google 回 403），
            本站拦不住、也代替不了，见 src/emulator/html5EmbedLogin.ts。和上面那条一样，
            要在玩家点游戏里那颗按钮**之前**就看得到，所以不等开局。
          */}
          {embedLogin && !externalLaunchUrl && (
            <p role="note" className="mt-3 rounded-xl border border-coin/40 bg-coin-soft px-3 py-2 text-xs text-muted">
              {fmt(t.game.embedLoginNotice, { providers: embedLogin.providers.join(' / ') })}{' '}
              <a
                href={embedLogin.url}
                target="_blank"
                rel="noopener"
                onClick={(event) => {
                  if (!window.confirm(t.game.embedLoginOpenConfirm)) event.preventDefault()
                }}
                className="font-semibold text-brand-hover underline underline-offset-2 hover:text-fg"
              >
                {t.game.embedLoginOpen} ↗
              </a>
              <span className="mt-1 block">{t.game.embedLoginSaveWarning}</span>
            </p>
          )}
          {slug === 'pokecatch' && (
            <p role="note" className="mt-3 rounded-xl border border-line bg-surface-2 px-3 py-2 text-xs text-muted">
              {lang.startsWith('zh')
                ? '游戏会在新标签页打开，登录由游戏方处理。存档桥扩展可把游戏进度同步到 8BitGo；Safari 和 Android Chrome 可在这里手动导入或导出。登录游戏账号不等于同步到 8BitGo。'
                : 'The game opens in a new tab and handles sign-in itself. The Save Bridge extension can sync its progress to 8BitGo; Safari and Android Chrome can import or export saves here. Signing in to the game does not sync it to 8BitGo.'}
              {' '}
              <InternalLink to="/pokecatch-save-sync" className="font-semibold text-brand-hover underline underline-offset-2 hover:text-fg">
                {lang.startsWith('zh') ? '设置存档同步' : 'Set up save sync'}
              </InternalLink>
            </p>
          )}
        </div>

          <div className={cx('min-w-0 space-y-7', twoColumn ? undefined : immersive ? 'xl:col-span-2' : undefined)}>
            <GameDetailHeading
              game={game}
              title={seoTitle}
              platform={platform}
              devices={devices}
              actions={
                <div className="flex items-center drop-shadow-[0_1px_1.5px_#0000000d]">
                  {/*
                    「稍后玩」留在标题右边（设计稿这里是一块留白）：侧边栏那句「登录后可加入稍后玩」
                    指的就是它，去掉的话整个功能就没有入口了。其余次要动作收进「⋯」。
                  */}
                  {user ? (
                    <button
                      type="button"
                      onClick={() => onToggleFavorite(game.slug)}
                      disabled={favBusy}
                      aria-pressed={isFav}
                      className={cx(DETAIL_SEGMENT_BUTTON, 'rounded-l-lg', isFav && 'text-brand-hover')}
                    >
                      <PlayLaterIcon />
                      {isFav ? t.game.favorited : t.game.favorite}
                    </button>
                  ) : (
                    <button type="button" onClick={openAuthModal} className={cx(DETAIL_SEGMENT_BUTTON, 'rounded-l-lg')}>
                      <PlayLaterIcon />
                      {t.game.favorite}
                    </button>
                  )}
                  <MoreActionsMenu
                    label={t.common.more}
                    items={[
                      { key: 'share', label: t.game.share, onSelect: () => setShareOpen(true) },
                      {
                        key: 'collection',
                        label: `📚 ${t.collections.addTo}`,
                        title: user ? undefined : t.collections.loginToAdd,
                        onSelect: () => (user ? setAddToCollection(true) : openAuthModal()),
                      },
                      /*
                        「创建联机房间」真的开房：喊一声 requestMatch()，播放器接住（见 services/matchRequest.ts）。
                        条件里加 p2pPlayable：光看 game.multiplayer 不够，平台模拟器能不能联机、信令配没配是另一回事，
                        画一个点了没反应的按钮比不画更糟。
                      */
                      ...(canHostMatch
                        ? [{ key: 'match', label: game.platform === 'dos' ? t.game.createIpxRoom : t.game.createRoom, onSelect: hostMatch }]
                        : []),
                      { key: 'report', label: t.game.report, onSelect: reportProblem },
                    ]}
                  />
                </div>
              }
            />

            {/* 简介 */}
            <section aria-labelledby="game-intro">
              <div className="flex items-start justify-between gap-4">
                <h2 id="game-intro" className="text-base font-semibold leading-[21px] tracking-[-0.31px] text-[#40485b]">
                  {t.game.introTitle}
                </h2>
                {/* 「翻译」按钮：当前语言不是 zh-Hans / en 且该语言还没翻译过时挂一个。
                    needsTranslation() 在已翻译的情况下也会返回 false，按钮就不会再出现 */}
                {needsTranslation(game, lang) && (
                  <TranslateButton<{ text: string }>
                    endpoint={`/api/games/${encodeURIComponent(game.slug)}/translate-description`}
                    lang={lang}
                    onTranslated={(r) => setTranslated({ slug: game.slug, lang, text: r.text })}
                  />
                )}
              </div>
              <div className="mt-2">
                <GameIntroFacts game={game} developerLogos={developerLogos} players={playersText} romLangs={detailRomLangs} />
              </div>
              <GameDescription
                // 把译文塞进 key —— 一旦翻译结果改变，子组件全部状态重置，展开 / 收起重新计算
                key={`${game.slug}:${lang}:${translatedDescription ?? ''}`}
                description={translatedDescription ?? gameDescription(game, lang)}
                showMore={t.game.showMore}
                showLess={t.game.showLess}
              />
              {game.tags && game.tags.length > 0 && lang === 'zh-Hans' && (
                <div className="flex flex-wrap gap-2 pt-4">
                  {game.tags.map((tag) => (
                    <InternalLink
                      key={tag}
                      to={`/games?q=${encodeURIComponent(tag)}`}
                      /*
                        站内搜索是无限空间、没有收录价值，所以这里不出 href
                        （nofollow 挡不住发现，见 lib/seoLinks.ts）。
                        可抓的同类入口在上面：/platforms/:id 和 /genres/:id 都已经链过。
                      */
                      className="block h-5 max-w-[120px] truncate rounded bg-[#f2f4f6] px-2 py-0.5 text-xs leading-4 text-[#6a6a6a] transition hover:bg-brand-soft hover:text-fg"
                    >
                      {tag}
                    </InternalLink>
                  ))}
                </div>
              )}
            </section>

            <ContributorsSection contributors={state.data?.contributors} />
            <GuidesSection gameSlug={game.slug} gameTitle={localizedTitle} />
            <RelatedGamesSection key={`related:${game.slug}`} related={related} />
            {/* 换一款游戏时整块重挂：滚动触发的取数要按新游戏重新等一次「滚到附近」 */}
            <GameCollectionsSection key={`collections:${game.slug}`} gameSlug={game.slug} />

            {/* 常见问题：可见问答补足玩家信息，FAQPage 只描述实际显示的内容；
                Google 目前不向普通游戏站展示 FAQ 富结果，不把它当作排名或摘要保证。
                设计稿没画这一节，但 FAQ 结构化数据要求问答在页面上可见，去掉可见部分就得连 schema 一起撤。 */}
            {game && faqItems.length > 0 && (
              <section aria-labelledby="game-faq">
                <DetailSectionTitle id="game-faq" title={t.game.faqTitle} />
                <dl className="mt-4 space-y-4">
                  {faqItems.map((item, i) => (
                    <div key={i}>
                      <dt className="font-semibold">{item.q}</dt>
                      <dd className="mt-1 text-sm leading-relaxed text-muted">{item.a}</dd>
                    </div>
                  ))}
                </dl>
              </section>
            )}

            {/* 操作说明：播放器空闲态不再画按键图（设计稿把位置给了封面），这里就是唯一的键位说明，不能删 */}
            <section aria-labelledby="game-controls">
              <DetailSectionTitle id="game-controls" title={t.game.controls} />
              {/* 通用 ROM 存在 game.rom，不在按语言拆分的 roms 表里；漏掉它会让单 ROM 游戏显示成普通街机键位。 */}
              <KeymapCards
                runtimeId={runtime?.id}
                platform={playerPlatform.id}
                gameSlug={game.slug}
                arcadeButtons={game.arcadeButtons}
                arcadeBios={game.arcadeBios}
                core={game.core}
                players={game.players}
                mahjongPanel={isMahjongPanelGame(playerPlatform.id, game.core, [game.rom, ...Object.values(game.roms ?? {})])}
                lightgun={isLightgunGame(playerPlatform.id, game.core, [game.rom, ...Object.values(game.roms ?? {})])}
                noSaveState={isMameStateBroken(playerPlatform.id, game.core, [game.rom, ...Object.values(game.roms ?? {})])}
              />
            </section>
          </div>

          {/* 侧栏 */}
          <aside
            className={cx(
              'min-w-0',
              /*
                看直播 / 联机：侧栏显式排到第 2 列、第 1 行、跨两行，和播放器顶边齐平。
                不写的话自动排版会把侧栏放到第 2 行（和标题齐平），比画面矮一整行。
              */
              twoColumn
                ? 'lg:col-start-2 lg:row-start-1 lg:row-span-2'
                : 'flex flex-col gap-4',
              immersive && 'hidden',
            )}
          >
            {/*
              看直播时右栏**整块换掉**：游玩数据 / 评分 / 评论对正在看直播的人没有意义，
              站长的原话是「观众端清除最右侧的内容，然后右侧放现在观看的联机+观众，
              下面放弹幕，然后弹幕历史记录」。

              这里只放一个**空容器**，真正的内容由 EmulatorPlayer 通过 portal 挂进来 ——
              面板要的名单 / 人数 / 弹幕 / 发送句柄全在播放器的 state 里（见 LiveWatchPanel 文件头）。

              lg:sticky：左边播放器很高，右栏内容比它短；不 sticky 的话往下滚一点弹幕就出画了。
            */}
            {watchLayout ? (
              <div ref={setLivePanelSlot} className="lg:sticky lg:top-16" />
            ) : matchLayout ? (
              <div ref={setMatchPanelSlot} className="lg:sticky lg:top-20" />
            ) : (
              <>
              {/*
                游玩数据 + 评分是一张卡（设计稿上下拼接）。评分在评论上面：打个分是一秒钟的动作，
                写评论要斟酌半天，成本低的放在先看到的位置。
              */}
              <GameStatsCard game={game}>
                {FEATURES.ratings && <GameRating gameSlug={game.slug} variant="card" />}
              </GameStatsCard>
              {FEATURES.comments && <GameComments gameSlug={game.slug} variant="card" scoreMemory={scoreSession?.slug === game.slug ? scoreSession.memory : null} />}
              <GameActivity game={game} showComments={FEATURES.comments} />

              {FEATURES.coins && (
              <div className="rounded-2xl border border-coin/30 bg-gradient-to-br from-coin/10 to-transparent p-5">
                <p className="text-pixel text-[11px] text-coin">G COIN</p>
                <p className="mt-2 text-sm leading-relaxed text-muted">
                  {game.coinReward > 0
                    ? fmt(t.game.coinReward, {
                        n: game.coinReward,
                        suffix: user ? t.game.coinSuffixIn : t.game.coinSuffixOut,
                      })
                    : t.game.coinNone}
                </p>
                {user ? (
                  <p className="mt-4 text-sm font-semibold text-coin">
                    {fmt(t.game.coinBalance, { n: user.coins.toLocaleString(getLang()) })}
                  </p>
                ) : (
                  <Button onClick={openAuthModal} variant="coin" size="sm" className="mt-4">
                    {t.game.coinLogin}
                  </Button>
                )}
              </div>
              )}
              </>
            )}
          </aside>
      </div>

      {addToCollection && <AddToCollectionDialog gameSlug={game.slug} onClose={() => setAddToCollection(false)} />}

      <ShareDialog
        open={shareOpen}
        onClose={() => setShareOpen(false)}
        slug={game.slug}
        title={seoTitle || game.title}
        isolated={requiresIsolation}
      />
    </div>
  )
}

function PlayLaterIcon() {
  return <img src={playLaterIcon} alt="" width={15} height={15} draggable={false} className="block h-[15.375px] w-[14.68px] shrink-0" />
}

/**
 * 标题右边的「⋯」菜单（分享 / 加入合集 / 创建联机房间 / 反馈问题）。
 *
 * 自己管开合：点外面、按 Esc、选了一项都会收起；按 Esc 收起时焦点回到按钮（键盘用户不迷路）。
 * 不用 <details>：它点外面不会自己关，开着的菜单会一直盖在简介上。
 * 用「展开 / 收起」那套 ARIA（aria-expanded + aria-controls），不标 role="menu"：
 * menu 角色承诺方向键导航，这里只是几颗普通按钮，标了反而让读屏用户按方向键没反应。
 */
function MoreActionsMenu({
  label,
  items,
}: {
  label: string
  items: Array<{ key: string; label: string; title?: string; onSelect: () => void }>
}) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const menuId = useId()

  useEffect(() => {
    if (!open) return
    const onPointer = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setOpen(false)
      buttonRef.current?.focus()
    }
    document.addEventListener('pointerdown', onPointer)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onPointer)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  return (
    <div ref={rootRef} className="relative -ml-px">
      <button
        ref={buttonRef}
        type="button"
        aria-label={label}
        title={label}
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((v) => !v)}
        className={cx(DETAIL_SEGMENT_BUTTON, 'w-[38px] rounded-r-lg px-0 font-bold leading-[15px] text-[#263329]')}
      >
        <span aria-hidden>⋯</span>
      </button>
      {open && (
        <div
          id={menuId}
          className="absolute right-0 top-10 z-30 flex min-w-48 flex-col gap-0.5 rounded-xl border border-line bg-surface p-1.5 shadow-xl"
        >
          {items.map((item) => (
            <button
              key={item.key}
              type="button"
              title={item.title}
              onClick={() => {
                setOpen(false)
                item.onSelect()
              }}
              className="rounded-lg px-3 py-2 text-left text-sm font-semibold text-fg transition hover:bg-surface-2 focus-visible:bg-surface-2 focus-visible:outline-none"
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * 后台的附加文件清单 → 播放器要的 { url, path }。
 *
 * 没配就返回 undefined（不是空数组）：这个值每次渲染都会重算，返回新的空数组只会让
 * 下游多一份没用的新引用。清单本身很短（后台上限 12 条），不值得为它上 useMemo。
 */
function dosExtraSources(list?: string[]): DosExtraSource[] | undefined {
  const refs = parseDosExtras(list)
  return refs.length ? refs.map((e) => ({ ...e, url: romUrlForKey(e.key) })) : undefined
}

function GameDescription({
  description,
  showMore,
  showLess,
}: {
  description: string
  showMore: string
  showLess: string
}) {
  const [expanded, setExpanded] = useState(false)
  const [canToggle, setCanToggle] = useState(false)
  const descriptionId = useId()
  const descriptionRef = useRef<HTMLParagraphElement>(null)

  useEffect(() => {
    const node = descriptionRef.current
    if (!node || expanded) return

    let active = true
    const measure = () => {
      if (active) setCanToggle(node.scrollHeight > node.clientHeight + 1)
    }

    measure()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure)
    observer?.observe(node)
    // 像素字体加载后每行能放下的字数会变化，要再量一次，避免按钮误显或漏显。
    void document.fonts?.ready.then(measure)

    return () => {
      active = false
      observer?.disconnect()
    }
  }, [description, expanded])

  return (
    <div className={cx(!expanded && 'relative')}>
      {/*
       * 这里只做 CSS 视觉裁切，不截短字符串、也不条件渲染正文。
       * 因此 SSR HTML、meta description 和结构化数据里始终保留完整简介，搜索引擎可以正常抓取。
       */}
      <p
        ref={descriptionRef}
        id={descriptionId}
        // 设计稿：14px、行高 19.6px、#40485b，和上面的资料四格隔 16px
        className={cx('mt-4 text-sm leading-[19.6px] tracking-[-0.15px] text-[#40485b]', !expanded && 'line-clamp-4')}
      >
        {description}
      </p>
      {/* 折叠态按钮叠在截断末行上、不参与文档流，避免测量完成后推开下方内容。 */}
      {canToggle && (
        <div className={cx(!expanded && 'absolute bottom-0 right-0')}>
          {!expanded && (
            <span
              aria-hidden
              className="pointer-events-none absolute inset-y-0 right-full w-6 bg-gradient-to-l from-white to-transparent"
            />
          )}
          <button
            type="button"
            className={cx(
              'rounded-sm text-sm font-semibold text-brand-hover underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/60 focus-visible:ring-offset-2 focus-visible:ring-offset-bg',
              expanded ? 'mt-2' : 'relative bg-white pl-1',
            )}
            aria-expanded={expanded}
            aria-controls={descriptionId}
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? showLess : showMore}
          </button>
        </div>
      )}
    </div>
  )
}

/** meta description / 结构化数据里的描述必须是单行纯文本：去掉 Markdown 与 HTML 标记 */
function plainText(source: string): string {
  return source
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]*>/g, '')
    .replace(/[*_`>#]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 取数期间的占位。
 * 布局和真实页面对齐（播放器 + 弹幕栏整行，下面左栏资料、右栏 341px 卡片），数据到位时不会整页跳一下。
 */
function DetailSkeleton({ platformId }: { platformId?: PlatformId }) {
  const mobileAspect = platformId ? mobileScreenAspect(platformId) : 'aspect-video'
  return (
    <div className="container-x py-6 sm:py-8 md:pt-0 md:-mt-px" aria-busy="true">
      {/*
        和真页面同一套版位：播放器整行**铺满内容列**、桌面外框 1144×564、高度到视口就停（同 stageHeightCap），
        下面紧贴一条和弹幕栏等高的占位；资料区与右栏在 xl 以上分两栏。
        骨架和正文错位的话数据一到整页跳一下。骨架不会进沉浸模式，所以只要非沉浸那一档。
      */}
      <div className="grid grid-cols-1 gap-x-6 gap-y-5 xl:gap-y-[21px] xl:grid-cols-[minmax(0,1fr)_341px]">
        <div className="w-full xl:col-span-2">
          <div className="w-full">
            <SkeletonBlock className={cx(mobileAspect, 'rounded-t-2xl border border-line sm:aspect-[2/1] xl:aspect-[286/141] lg:max-h-[calc(100dvh-10rem)]')} />
            <div className="h-[57px] rounded-b-2xl border border-t-0 border-[#dce3e8] bg-[#fcfcfc]" />
          </div>
        </div>
        <div className="min-w-0 space-y-7">
          <div>
            <SkeletonBlock className="h-9 w-2/3" />
            <SkeletonBlock className="mt-2 h-4 w-40" />
            <div className="mt-4 flex gap-2">
              <SkeletonBlock className="h-5 w-14 rounded-md" />
              <SkeletonBlock className="h-5 w-14 rounded-md" />
            </div>
            <SkeletonBlock className="mt-2 h-4 w-52" />
          </div>
          <div>
            <SkeletonBlock className="h-5 w-16" />
            <div className="mt-2 grid grid-cols-2 gap-4 sm:grid-cols-4">
              {[0, 1, 2, 3].map((i) => <SkeletonBlock key={i} className="h-10" />)}
            </div>
            <div className="mt-4 space-y-2">
              <SkeletonBlock className="h-3 w-full" />
              <SkeletonBlock className="h-3 w-11/12" />
              <SkeletonBlock className="h-3 w-3/4" />
            </div>
          </div>
        </div>
        <aside className="flex min-w-0 flex-col gap-4">
          <div className="overflow-hidden rounded-2xl border border-[#dce3e8] bg-white">
            <div className="flex items-center justify-between gap-3 p-6">
              <SkeletonBlock className="h-[55px] w-[110px] rounded-full" />
              <SkeletonBlock className="h-[47px] w-[100px] rounded-full" />
            </div>
            <div className="border-t border-[#dce3e8] p-[18px]">
              <SkeletonBlock className="h-5 w-20" />
              <SkeletonBlock className="mt-4 h-[60px] w-full rounded-[15px]" />
              <SkeletonBlock className="mt-5 h-9 w-full rounded-[10px]" />
            </div>
          </div>
          <div className="rounded-2xl border border-[#dce3e8] bg-white p-[18px]">
            <SkeletonBlock className="h-5 w-12" />
            <SkeletonBlock className="mt-3 h-[105px] w-full rounded-[7px]" />
          </div>
        </aside>
      </div>
    </div>
  )
}

/**
 * 取数失败。和「没有这款游戏」分开：网络挂了不该告诉用户游戏不存在，
 * 那会让人以为游戏被下架了。
 */
function LoadError({ message, onRetry }: { message: string; onRetry?: () => void }) {
  const t = useT()
  return (
    <div className="container-x flex min-h-[60vh] flex-col items-center justify-center py-20 text-center" role="alert">
      <p className="text-4xl" aria-hidden>
        📡
      </p>
      <p className="mt-4 max-w-md text-sm text-muted">{message}</p>
      {/* 取数失败给一个「重试」，别让人去刷新整页（手机上刷新还会把播放器 chunk 再下一遍） */}
      {onRetry && (
        <Button type="button" variant="secondary" size="sm" className="mt-5" onClick={onRetry}>
          {t.common.retry}
        </Button>
      )}
    </div>
  )
}
