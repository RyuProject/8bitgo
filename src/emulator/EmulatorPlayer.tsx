import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react'
import { importFailureNeedsDocumentReload, importWithRetry, lazyChunkFile, lazyFailure, onOriginAssetsPage, originAssetsUrl, tagLazyFailure } from '@/services/moduleLinkRecovery'
import { isRuntimeModuleTimeout } from './moduleLoadDeadline'
import { useNavigate } from 'react-router-dom'
import type { ArcadeButtonCount, DosBackend, DosWindowsVersion, FlashControls, Game, GenreId, Platform, PlatformId } from '@/types'
import { platformMap } from '@/data/platforms'
import { coreOptionsFor } from '@/config/emulators'
import { formatBytes, formatSpeed, isRomFileAccepted } from '@/lib/emulator'
import { detectRom, describeDetection, type RomDetection } from './detect'
import { isPc98DiskFileName } from './pc98'
import { jsnesCanRun } from './nesMapper'
import { probeNesRomHeader } from './nesRomProbe'
import { resolveRuntime, runtimesFor, extOf } from './registry'
import { canAutoFallbackRuntime } from './runtimeFallback'
import { isDeterministicStartupFailure } from './startupRetryPolicy'
import { canCreateWebgl, canCreateWebgl2 } from './webglSupport'
import { whenIdle } from '@/lib/idle'
import { canUseFbneoJs } from './fbneoJs'
import { emulatorJsCoreRequiresWasmSimd, modernRuntimeSyntaxSupported, runtimeNeedsModernBrowser, runtimeRunsWithoutWasm, webAssemblyAvailable, webAssemblySimdAvailable } from './browserSupport'
import { awayflForcedByUrl, useAwayflChoice } from './awayflPolicy'
import { romArchiveRef } from '@/lib/romArchiveUrl'
import { romUrlForKey } from '@/services/romUrl'
import { MAX_CLOUD_SAVE_BYTES, cloudSaveLimitLabel, cloudSavesEnabled, getSaveTarget, prepareCloudSaveAutoSync, pushSave } from '@/services/saves'
import { failoverSockdriveUrl, pinnedSockdriveUrl, routeRomAssetUrl } from '@/services/romHosts'
import { coverCdnHint } from '@/services/cnHost'
import { isRomPackBytes, unpackRomPackBlob } from '@/services/romPack'
import { isRomPackUrl } from '../../shared/rom-pack-format.js'
import { SCORE_PLATFORMS, type ScorePlatform } from '../../shared/score-profile.js'
import type { Capability, Runtime, RuntimeHandle, RuntimeId, ScreenLayoutState, StageMode } from './types'
import {
  loadProgressPlan,
  loadProgressRange,
} from './loadProgress'
import { useLoadProgress } from './useLoadProgress'
import { isTyping } from './hotkeyBridge'
import { observeFrameDocs } from './frameDocs'
import { installScrollGuard } from './scrollGuard'
import { shouldCaptureMouse } from './mouseCapture'
import { planBiosFiles } from './biosPlan'

import { biosSetUrlSync, platformBiosUrlSync, resolvePlatformBiosForStartup } from '@/services/platformBios'
import { downloadBlob } from './recorder'
import { PadDiagram } from './PadDiagram'
import { isLightgunGame } from './lightgunAim'
import { isMahjongPanelGame } from './mahjongPanel'
import { isManagedRa2VmEntry, shouldWaitForRa2PlayableSignal } from './html5GameSdkPolicy'
import { LiveControls, type LiveControlsHandle } from './LiveControls'
import { createPortal } from 'react-dom'
import { connectLive, liveEnabled, useLiveRooms, type LiveChatMessage, type LiveSocket, type LiveViewerEntry } from '@/services/live'
import { LiveChatBar, LiveChatLane, useLiveChat } from './LiveChat'
import type { Presence } from '@/services/presence'
import { MatchChatPanel } from './MatchChatPanel'
import { sendChatWithAck } from './chatSend'
import { SEAT_TTL_MS } from './coopSeat'
import type { Broadcast } from './broadcast'
import { matchLocalArcadeHack, type ArcadeHackMatch } from './arcadeHack'
import { arcadeCoreForRomData } from './arcadeCore'
import { romScopedHackForData } from '@/data/arcadeHacks'
import type { DosExtraSource } from '@/lib/dosExtras'
import type { LiveSession } from './adapters/liveview'
import type { NetplaySession, SeatEvent } from './adapters/emulatorjs'
import { createVisibilityTimeout, type VisibilityTimeout } from './visibilityTimeout'
import { cleanPageRetryUrl, isMemoryPressureMessage, takeCleanPageRetry } from './memoryRecovery'
import type { CloudSession, CloudState } from './adapters/cloudgame'
import { p2pPlayable, cloudPlayable, emulatorJsCoreDataFile, emulatorJsCoreFileFor, emulatorJsCoreForGame, NDS_COMPAT_CORE, ndsCoreForWebgl2, RUFFLE_VERSION } from './paths'
import { FBNEO_LOWMEM_CORE, fbneoLowmemSaveSlug, fbneoMemoryFallbackCore, prefersFbneoLowmem, rememberFbneoMemoryFailure } from './fbneoLowmem'
import { fbneoWofcnSaveSlug, FBNEO_WOFCN_CORE } from './wofcnCore'
import { prefersPsxLowmem, psxLowmemCoreFor, psxMemoryFallbackCore, rememberPsxMemoryFailure } from './psxLowmem'
import { ndsCrashFallbackCore, shouldRememberNdsCoreFailure } from './ndsCrash'
import { rememberNdsCoreFailure, rememberedNdsCore } from './ndsCorePreference'
import {
  clearRememberedNdsPerformanceCore,
  NDS_ADAPTIVE_PERFORMANCE_CORE,
  NDS_ADAPTIVE_PERFORMANCE_SAVE_SUFFIX,
  rememberedNdsPerformanceCore,
  rememberNdsPerformanceCore,
} from './ndsAdaptivePerformance'
import { psxChdSaveSlug, psxCoreForTransfer } from './psxChd'
import { observeEjsCoreLoadEvent, observeEjsCoreWarmEvent } from './ejsStartWarm'
import { defaultDos71SystemUrl } from './systemImageDefaults'
import { canRestartInPlace } from './sessionRestart'
import {
  forgetRuffleCompatibility, prefersRuffleCompatibility, rememberRuffleCompatibility,
  shouldRetryRuffleWithCompatibility, type RuffleCompatibilityContext,
} from './ruffleCompatibility'
import {
  canTryManualCoreRecovery,
  coreResolvedForSession,
  manualCoreOptionsForFailure,
  manualFallbackAllowedForSession,
  nextManualCoreOption,
} from './manualCoreRecovery'
import { AdSenseSlot } from '@/components/ads/AdSenseSlot'
import { LoadingProgressOverlay } from './LoadingProgressOverlay'
import { copyText } from '@/lib/clipboard'
import { listenMediaQuery } from '@/lib/mediaQuery'
import { sessionCountsAsPlayed } from './playedScope'
import { cloudGameMeta, emulatorJsMeta, liveViewMeta } from './runtimeMeta'
import { isStreamingDiscPlatform } from '../../shared/streaming-disc-platforms.js'
/**
 * 挂载实现。runtimes.ts 按选中的运行时动态导入对应适配器；本组件由页面懒加载，
 * 所以没选中的引擎代码不会随播放器一起下载。「该用哪个引擎」仍走轻量 registry + runtimeMeta。
 */
import { loadMountOf } from './runtimes'
import { cx } from '@/lib/format'
import { Button, buttonClasses } from '@/components/ui/Button'
import { useShell } from '@/components/layout/ShellContext'
import { useT, fmt } from '@/services/i18n'
import { platformLabel } from '@/services/i18nData'
import { romLanguageLabel, type RomSlotLang } from '@/config/languages'
import {
  canResumeRomLanguageSwitch,
  emulatorVariantSaveSlug,
  ndsVariantSaveSlug,
  nextRomLanguageRestart,
  pspVariantSaveSlug,
} from './romLanguage'
import { FEATURES } from '@/config/features'
import { desktopScreenAspect, detailPageScreenAspect, liveStageStyle, mobileScreenAspect, stableLiveGeometry, stageHeightCap } from './screenAspect'
import { recordPlay } from '@/services/store'
import { newStartupId, playerFailureEvent, recordStartupEvent, recordStartupEvents, shouldReportFallbackRoute, startupRomSizeBucket, type StartupEvent, type StartupEventName } from '@/services/startupFunnel'
import { diagLog, registerDiagnosticSnapshot } from '@/services/startupDiagnostics'
import { createStartupProgressTrace } from './startupProgressTrace'
import { sameLiveControls, sameRuntimeCaps, sameRuntimeGeometry, sameRuntimeScreenLayout } from './playerRuntimeState'
import { openAuthModal } from '@/services/authModal'
import { markGameStarting } from '@/services/gameStarting'
import { onMatchRequest } from '@/services/matchRequest'
import { onIpxHostRequest } from '@/services/ipxRequest'
import {
  claimRoom,
  downloadState,
  gameIdFor,
  inviteLink,
  migrateRoom,
  probeNetplayRoom,
  netplayEnabled,
  playerName,
  refreshNetplayRooms,
  setRoomRole,
  requestSeat,
  decideSeat,
  useNetplayRooms,
  watchNetplayRoom,
  type NetplayRoom,
  type RoomRole,
} from '@/services/netplay'
import { freePlayerIndex, keepAlive, roomLink, roomsEnabled, useRoom, MAX_PLAYERS } from '@/services/rooms'
// 播放器按钮使用 Figma 原稿导出的图标；独立文件可长期缓存，也不把 SVG 塞进播放器分块。
import startGamepadIcon from '@/assets/ui/player-controls/start-gamepad.svg?no-inline'
import shareIcon from '@/assets/ui/player-controls/share.svg?no-inline'
import downloadIcon from '@/assets/ui/player-controls/download-rom.svg?no-inline'
import languageDeviceIcon from '@/assets/ui/player-controls/language-device.svg?no-inline'
import { standaloneDiscNames } from './psxDiscBoot'
import immersionIcon from '@/assets/ui/player-controls/immersion.svg?no-inline'
import fullscreenIcon from '@/assets/ui/player-controls/fullscreen.svg?no-inline'
import toolbarChevronIcon from '@/assets/ui/player-controls/chevron.svg?no-inline'

/**
 * 分享 / 下载按钮以 48×44 为命中框，边线和阴影由 Figma 导出的 SVG 原件绘制，避免浏览器重画造成边缘偏差。
 */
const PAGE_ICON_BUTTON =
  'relative inline-grid h-11 w-12 shrink-0 place-items-center bg-transparent p-0 transition-[filter,transform] duration-100 hover:brightness-105 active:scale-[0.98] focus-visible:relative focus-visible:z-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-black disabled:pointer-events-none disabled:opacity-65'

type Status = 'idle' | 'loading' | 'running' | 'error'
type Mode = 'local' | 'online'
/** 联机走哪条路：p2p = 房主浏览器直推（默认）；cloud = 游戏跑在服务器上（付费） */
type Channel = 'p2p' | 'cloud'

// 只有看直播的人用得到：静态引入会把国旗等依赖塞进每一局游戏的启动链
const loadLiveWatchPanel = () => import('./LiveWatchPanel')
const liveWatchPanelChunk = lazyChunkFile(loadLiveWatchPanel)
const LazyLiveWatchPanel = lazy(() => importWithRetry(loadLiveWatchPanel, liveWatchPanelChunk, import.meta.url)
  .catch((error: unknown) => {
    tagLazyFailure(error, liveWatchPanelChunk, 'LiveWatchPanel')
    throw error
  })
  .then(({ LiveWatchPanel }) => ({ default: LiveWatchPanel })))

/**
 * 触屏手柄只给少数「触屏设备 + 运行时声明 touchpad」的会话使用。
 * 桌面端以及 EmulatorJS 自带触控的游戏不应为它下载一整套按键/改键 UI。
 */
const loadTouchPad = () => import('./TouchPad')
// 和路由 chunk 一样就地重试、失败时点名文件（2026-11-17 诊断包 #761 复查：触屏会话正是移动端微信 / Safari，
// 这个 chunk 取不下来时以前直接抛进错误边界，既不重试、兜底页也不知道该核对哪个文件）。
// 不走 lazyNamed：那会顺带拨动顶部的页面加载进度条，而这里只是播放器里的一块控件。
const touchPadChunk = lazyChunkFile(loadTouchPad)
const LazyTouchPad = lazy(() => importWithRetry(loadTouchPad, touchPadChunk, import.meta.url)
  .catch((error: unknown) => {
    tagLazyFailure(error, touchPadChunk, 'TouchPad')
    throw error
  })
  .then(({ TouchPad }) => ({ default: TouchPad })))

/** 麻将机的屏幕面板（mahjongPanel.ts）。只有触屏 + 适配器声明了 'mahjongPad' 才下载 */
const loadMahjongPad = () => import('./MahjongPad')
const mahjongPadChunk = lazyChunkFile(loadMahjongPad)
const LazyMahjongPad = lazy(() => importWithRetry(loadMahjongPad, mahjongPadChunk, import.meta.url)
  .catch((error: unknown) => {
    tagLazyFailure(error, mahjongPadChunk, 'MahjongPad')
    throw error
  })
  .then(({ MahjongPad }) => ({ default: MahjongPad })))

/** 游戏启动后才用到的工具栏及联机面板独立成块，避免详情页首屏先下载整套交互代码。 */
const loadEmulatorTools = () => import('./EmulatorTools')
const emulatorToolsChunk = lazyChunkFile(loadEmulatorTools)
const LazyEmulatorTools = lazy(() => importWithRetry(loadEmulatorTools, emulatorToolsChunk, import.meta.url)
  .catch((error: unknown) => {
    tagLazyFailure(error, emulatorToolsChunk, 'EmulatorTools')
    throw error
  })
  .then(({ EmulatorTools }) => ({ default: EmulatorTools })))

const loadJsnesNetplayPanel = () => import('./JsnesNetplayPanel')
const jsnesNetplayPanelChunk = lazyChunkFile(loadJsnesNetplayPanel)
const LazyJsnesNetplayPanel = lazy(() => importWithRetry(loadJsnesNetplayPanel, jsnesNetplayPanelChunk, import.meta.url)
  .catch((error: unknown) => {
    tagLazyFailure(error, jsnesNetplayPanelChunk, 'JsnesNetplayPanel')
    throw error
  })
  .then(({ JsnesNetplayPanel }) => ({ default: JsnesNetplayPanel })))

const loadGbaLinkNetplayPanel = () => import('./GbaLinkNetplayPanel')
const gbaLinkNetplayPanelChunk = lazyChunkFile(loadGbaLinkNetplayPanel)
const LazyGbaLinkNetplayPanel = lazy(() => importWithRetry(loadGbaLinkNetplayPanel, gbaLinkNetplayPanelChunk, import.meta.url)
  .catch((error: unknown) => {
    tagLazyFailure(error, gbaLinkNetplayPanelChunk, 'GbaLinkNetplayPanel')
    throw error
  })
  .then(({ GbaLinkNetplayPanel }) => ({ default: GbaLinkNetplayPanel })))

const loadIpxPanel = () => import('./IpxPanel')
const ipxPanelChunk = lazyChunkFile(loadIpxPanel)
const LazyIpxPanel = lazy(() => importWithRetry(loadIpxPanel, ipxPanelChunk, import.meta.url)
  .catch((error: unknown) => {
    tagLazyFailure(error, ipxPanelChunk, 'IpxPanel')
    throw error
  })
  .then(({ IpxPanel }) => ({ default: IpxPanel })))

/**
 * 大到值得在加载界面上专门说一句「本局需下载 XXX」的门槛。
 *
 * 64MB：GBA 之前的卡带机 ROM 全在这条线以下（GBA 的卡最大 32MB），光盘镜像全在以上。
 *
 * ⚠️ 原来这里写的是「NDS 也就几十 MB」—— **不对**。NDS 的卡到 512MB，
 * 宝可梦黑白、雷顿教授这类就是 128～256MB。不过结论不变：那些游戏确实该出这行字。
 * 真正需要改的是另一件事 —— 得有人报出 total，见 SELF_DOWNLOAD_PLATFORMS。
 */
const DISC_NOTICE_BYTES = 64 * 1024 * 1024
/** 自动重试只做一次：网络抖动能自愈，坏 ROM 也不会陷入无限刷新。 */
const AUTO_RETRY_LIMIT = 1
/**
 * 同一次开局（同一个 startupAttemptId）里原地重试的总预算。换核心（内存不足 → 低内存版、NDS 崩溃 → 兼容核心）
 * 会把 retryAttempt 清零、给新核心一次重试，但不能让「每换一次核心再多一次重试」无限叠加：
 * 每次重试都可能重下几十到几百 MB 的 ROM。换核心本身各自仍只允许一次（由各自的判定保证）。
 */
const AUTO_RETRY_TOTAL_LIMIT = 2
/** 连续两分钟没有任何启动活动，漏斗记一次 watchdog 结果；运行时自己的重试/错误处理照常继续。 */
const STARTUP_TIMEOUT_MS = 120_000
const STARTUP_SLOW_MS = 60_000
/**
 * 在线存档会话还剩多久就开始提示玩家。
 * 给足时间让他找机会重进一局（过关/读档空档），而不是等到存不上才发现。
 */
const FLASH_SAVE_EXPIRY_WARN_MS = 10 * 60_000
/** 叠加工具栏：指针停多久后收起。EmulatorJS 自带底栏是 3 秒，视频播放器多在 2–3 秒 */
const BAR_IDLE_MS = 2500
/**
 * 指针离画面底边多近才算「想找工具栏」。
 *
 * 2026-09-08 加的。原来是**画面上任何指针移动**都把工具栏召出来，学的是视频播放器。
 * 但视频播放器底下没有可点的东西，游戏有：点击式冒险（《Fran Bow》那种）的抽屉把手、
 * 对话选项就长在画面最底下，而这类游戏鼠标一直在动 —— 工具栏于是常年亮着压在上面。
 *
 * 09-28 起收窄：原来取「15% 或 72px 取大」，72px 是为了让热区至少盖住工具栏自身
 * （pt-7 + 按钮 + pb-2 ≈ 64px），从按钮上方往下移动时指针压在渐变带上也能把工具栏唤出来。
 * 但用户反馈这条带太大，玩到画面下半部就误唤出工具栏压住画面。现在改成**最底边约 10px** 窄带 ——
 * 只有把指针贴到画面最下沿才亮，平时不挡。和收起态那两条 10px 感应条（见下方 ~4403 的 h-2.5）对齐：
 * ratio 归 0、纯按固定像素，不再随画面高度放大成一条大热区。
 */
const BAR_HOT_ZONE_RATIO = 0
const BAR_HOT_ZONE_MIN = 10

/** 清理下载文件名，去掉 URL 或包内名称中的目录和系统不允许的字符。 */
function safeRomDownloadFilename(name: string): string {
  const basename = name.replace(/\\/g, '/').split('/').pop() || 'game.rom'
  const safe = basename.replace(/[:*?"<>|\u0000-\u001f]/g, '_').trim()
  return safe || 'game.rom'
}

/** 从当前 ROM 地址取文件名；8BG 包下载时会优先使用包内原名。 */
function romDownloadFilename(url: string, fallback: string): string {
  let name = fallback || 'game.rom'
  try {
    const pathName = new URL(url, window.location.href).pathname.split('/').pop()
    if (pathName) name = decodeURIComponent(pathName)
  } catch {
    /* URL 不可解析时用游戏名 */
  }
  return safeRomDownloadFilename(name)
}

type StartupFallbackKind = 'runtime' | 'core'

interface StartupFallback {
  kind: StartupFallbackKind
  from: string
  to: string
  reason: string
}

interface ActiveSession {
  id: number
  game: File | string
  pspLoadMode?: 'stream' | 'download'
  /** 实际运行的平台（本地文件被识别为其他平台时可能与页面平台不同） */
  platform: PlatformId
  runtime: Runtime
  /** 会话创建时冻结的存档身份；PSP 多语言版本必须各用各的档位。 */
  saveSlug?: string
  /** 同一次点击的自动重试 / 换核心共用一个 id，避免把一次失败膨胀成多次启动。 */
  startupAttemptId: string
  /** 从玩家点击开始算，不因适配器自动重挂而归零。 */
  startedAt: number
  /** P2P 联机会话（游戏在房主浏览器里跑） */
  netplay?: NetplaySession
  /** 云端联机会话（游戏在服务器上跑） */
  cloud?: CloudSession
  /** 看直播：本机不跑游戏，画面来自主播的浏览器 */
  live?: LiveSession
  /** 当前这次加载已经自动重试了几次；只在启动失败时递增。换核心时清零。 */
  retryAttempt?: number
  /** 仅本局的 iOS Ruffle 兼容重试，不改变其它游戏的默认核心。 */
  ruffleCompatibility?: boolean
  /** 同一次开局里一共原地重试 / 刷新重开了几次；换核心也不清零（AUTO_RETRY_TOTAL_LIMIT）。 */
  totalRetries?: number
  /** 只属于这一局的核心覆盖；崩溃兜底不能改后台配置或污染下一次主动启动。 */
  coreOverride?: string
  /** 当前核心可能是运行时解析结果；单独记录是否由调用方固定，避免默认核心被误当成手动覆盖。 */
  coreOverridePinned?: boolean
  /** 同一次开局里发生的自动运行时 / 核心切换，用来衡量兜底实际是否跑到首帧。 */
  fallbacks?: StartupFallback[]
  /**
   * 一次性动作：**这一局**挂载时丢弃远端 ROM 的缓存与续传片、从网络重新下载。
   * 只由请求刷新的那一次重开带上；之后的原地重试 / 换核心 / 换引擎都不再携带，
   * 否则每一轮都会把刚下好的 ROM 扔掉重下（大 NDS / 街机包就是几十上百 MB 白下）。
   */
  forceRomRefresh?: boolean
  /**
   * 持久标记：本次开局已经强制刷新过一次 ROM（GBA 启动陷阱恢复）。跟着后续所有重开走，
   * 只用来防止同一坏输入再触发第二次刷新，不会让适配器再丢缓存。
   */
  romRefreshed?: boolean
  /**
   * 这一局已经试过、并且自己说「跑不了这份 ROM」的引擎（见 RuntimeHandle 那侧的 onUnsupported）。
   * 换引擎时要把它们排除掉，否则两个引擎可以来回踢皮球，永远转圈。
   */
  ruledOut?: RuntimeId[]
  /** 玩家手动切换核心的恢复链；跨原地重试保留，避免按钮来回推荐已经失败的核心。 */
  manualTriedCores?: string[]
  /** 适配器按 ROM 指纹确认只有当前核心有该驱动时，不展示必然无法启动的换核选项。 */
  manualCoreFallbackAllowed?: boolean
}

/** 失败页的手动重试沿用最后一次实际启动配置，避免重新回到已失败的默认路径。 */
type FailedLaunchContext = Pick<ActiveSession,
  'game' | 'platform' | 'runtime' | 'coreOverride' | 'coreOverridePinned' | 'ruledOut' | 'romRefreshed' | 'fallbacks' | 'manualTriedCores' | 'manualCoreFallbackAllowed'
> & {
  recoveryCause: 'core' | 'runtime' | 'content' | 'deterministic' | 'network' | 'config'
  /** 浏览器已把静态依赖失败记进本页模块表；同页再开必然复用失败，只能由玩家点重试刷新文档。 */
  requiresDocumentReload?: boolean
}

/**
 * 调试诊断：把「从拖进文件到出首帧」拆成几个阶段，每个阶段记一笔成败。
 * 出问题时据此判断卡在哪一步 —— 是 8BG 解不开、平台识别不出、还是引擎起不来。
 */
type DiagStage = '8bg' | 'detect' | 'runtime' | 'launch' | 'content' | 'engine'
type DiagStatus = 'ok' | 'fail' | 'skip'
interface DiagEntry {
  stage: DiagStage
  label: string
  status: DiagStatus
  detail?: string
}
/** 失败归因：rom=文件本身问题，runtime=模拟器不支持，other=引擎/网络/环境。 */
type DiagCause = 'rom' | 'runtime' | 'other'

interface Props {
  platform: Platform
  gameName: string
  /**
   * 游戏 slug。联机需要它：房间按 slug 分组，邀请链接也用它。
   * 不传（玩本地 ROM 页）就没有联机入口。
   */
  gameSlug?: string
  /** 详情页生成的本次访问 id；本地 ROM 页不传，也就不会被算进线上游戏漏斗。 */
  startupVisitId?: string
  /** 轻量启动壳或隔离页跨导航继承的那次点击；只供第一次 begin 消费，自动重试走 session 自己的值。 */
  initialStartupAttemptId?: string
  initialStartupStartedAt?: number
  /** 轻量壳已经创建真实点击时间；首次挂载时补记 start_click，后续阶段都从点击计时。 */
  initialStartupClickPending?: boolean
  /** 该游戏支持的最大玩家数（决定房间容量）。> 1 时默认走联机 */
  maxPlayers?: number
  /**
   * 外面已经把整块高度交给播放器了（嵌入页 /embed/:slug 就是这样：h-dvh 的列里给了
   * flex-1）。窄屏上据此按游玩布局排 —— 画面吃满高度、引擎按键叠在下面 ——
   * 而不是套一个按平台比例的小框，那个框在手机上装不下引擎自带的整套按键。
   *
   * 不自己 fixed 铺满：嵌入页底下还有一条必须留着的品牌栏，盖掉就违约了。
   * 配套要给 className 一个 max-sm:h-full，高度链才连得上（见 EmbedPage）。
   */
  fill?: boolean
  /**
   * 进页面就自动开一局，不用玩家再点一次「开始游戏」（详情页 ?autoplay=1）。
   * 目前的来路只有 TV：遥控器上回车即播，再要求按一次「开始」是多余的一步。
   *
   * 只在**有云端 ROM、且这个平台有可用运行时**时才真的开得起来；
   * 要玩家自己选本地 ROM 的那一路它什么都不做（也不会把「自动开过了」这个标记消耗掉）。
   */
  autoStart?: boolean
  /** 轻量详情页启动壳收到下载点击后，播放器 chunk 到货即执行 ROM 下载。 */
  initialAction?: 'download'
  /** 调试模式（玩本地 ROM 页开启）：在界面上展示解密/识别/启动各阶段的成败与模拟器日志。 */
  debug?: boolean
  /** 邀请链接带进来的 P2P 房间 id（详情页 ?p2p=） */
  invite?: string
  /** 邀请链接带进来的云端房间 id（详情页 ?room=，付费通道） */
  cloudInvite?: string
  /** 从「直播」入口进来（详情页 ?watch=1）：默认以观众身份加入，只看不玩 */
  watch?: boolean
  /**
   * 观看链接带进来的直播间 id（详情页 ?live=）。
   * 和 ?watch= 不是一回事：那个是联机房里的观众席，这个是「一人玩多人看」的直播。
   */
  liveInvite?: string
  /**
   * 观众看直播时，右栏那块直播面板要挂进去的**真实 DOM 节点**（详情页给的）。
   *
   * 为什么走 portal 而不是让详情页自己画：面板要的四样东西（观众名单、人数、弹幕、
   * 发送句柄）全在这个组件的 state 里，提上去等于重构整个播放器。portal 只搬 DOM 位置、
   * 不动组件树 —— 播放器一个像素都不会被卸载重建，而在直播场景下重建就是断流。
   *
   * null / undefined = 不画（主播端、或者详情页没给位置）。
   */
  livePanelSlot?: HTMLElement | null
  /** 联机玩家右栏的挂载点；观众仍只用 livePanelSlot。 */
  matchPanelSlot?: HTMLElement | null
  onMatchPlayerChange?: (active: boolean) => void
  /** 后台分数识别工作台读取当前运行时句柄（能读分数内存时才给）；其他页面不订阅时没有额外工作。 */
  onRuntimeHandleChange?: (handle: RuntimeHandle | null) => void
  /** 空闲态背景（例如封面） */
  backdrop?: ReactNode
  /**
   * 游戏详情页的展示形态（2026-11 新版详情页设计稿）。只改**外观**：
   *   - 桌面端舞台 2:1（原来 16:9），空闲态中间是封面 + 标题 + 开始 / 分享 / 下载；
   *   - 弹幕栏在空闲态也常驻，和画面拼成一张卡（画面圆角只留上边）。
   * 启动参数、ROM 名、存档身份、运行时选择一律不受它影响 —— 嵌入页 / TV 不传，保持原样。
   */
  pagePresentation?: boolean
  /** 详情页舞台上的可见标题（随界面语言）；gameName 仍是模拟器与直播要用的原名，两者不能混用。 */
  displayTitle?: string
  /** 详情页舞台中间那张小封面（详情页传 GameCover，和背景复用同一张图）。 */
  stagePoster?: ReactNode
  /** 详情页空闲态「分享」按钮。不传就不画。 */
  onShare?: () => void
  /**
   * 详情页空闲态弹幕栏里的「联机」：游戏还没开时点它，走详情页原有的开房请求
   * （requestMatch / requestIpxHost，播放器在挂载时已经订阅了它们）。不传 = 这款不能联机，不画。
   */
  onPageMatchRequest?: () => void
  /**
   * 出错时红字旁边那个「反馈这个问题」点了做什么。详情页传「滚到评论区并聚焦输入框」；
   * 不传就不画 —— 嵌入页没有评论区。
   */
  onReport?: () => void
  /** 空闲态显示的图标 */
  icon?: string
  className?: string
  /** 若有可直接访问的 ROM URL（对象存储 / 自制开源游戏），可跳过上传 */
  romUrl?: string
  /** 这一款游戏指定的模拟器核心。不传就用平台默认 */
  core?: string
  /** 逐游戏的运行时覆盖（来自 GameRecord.runtime）；NES 可在 jsnes 与 emulatorjs 间切换 */
  runtime?: RuntimeId | null
  /** 游戏类别；DOS 射击游戏据此启用相对鼠标锁定。 */
  genres?: readonly GenreId[]
  /** FBNeo RomData（.dat 文本）；街机改版包靠它挂到现成驱动上运行。 */
  arcadeRomData?: string
  /** MAME 游戏专属 CHD（不是 BIOS）；对象 key 到这里才按当前 R2 配置解析成 URL。 */
  arcadeMameDisks?: Game['arcadeMameDisks']
  /**
   * 这款街机游戏需要哪个 BIOS **系统包**（neogeo / pgm / …，见 Game.arcadeBios）。
   * 地址由播放器按名字查绑定表，父组件不用管。
   */
  arcadeBios?: string
  /** 服务端确认官方街机 ROM 不需要任何 BIOS（见 Game.arcadeNoBios）；只作用于官方远端 ROM。 */
  arcadeNoBios?: boolean
  /**
   * 街机 **DIP 开关**（见 Game.arcadeDip）：麻将类游戏要拨到麻将面板那一档。
   *
   * 原样往下传，解析交给适配器 —— 它得拿核心当场报上来的选项表才认得出是哪一项
   * （键名里带驱动名，后台写不死，见 src/emulator/dipPlan.ts）。
   */
  arcadeDip?: string
  /** 街机触屏面板只显示这一款真正使用的动作键。 */
  arcadeButtons?: ArcadeButtonCount
  /** Flash 屏幕手柄与实体手柄共用的逐游戏键位。 */
  flashControls?: FlashControls
  /** DOS 启动程序覆盖（zip 内相对路径），jsdos 运行时用 */
  dosExecutable?: string
  /** 当前 ROM 语言的启动前命令；只在新 DOS 会话挂载时读取。 */
  dosStartupCommands?: string
  /** DOS 运行核心：Windows 客体的完整 .jsdos 镜像必须走 DOSBox-X */
  dosBackend?: DosBackend
  /** 普通 DOS 分类里的 PC-98 镜像开关。 */
  dosPc98?: boolean
  /** 可复用的 Windows 系统 .jsdos；游戏 ROM 仍单独加载。 */
  dosSystemUrl?: string
  /** 大型 DOS / Windows 游戏的静态 Sockdrive 目录；有值时不会下载整包游戏 ROM。 */
  dosSockdriveUrl?: string
  /**
   * DOS 附加文件（资料片 / 补丁）：加载时并进游戏 ZIP，见 lib/dosExtras.ts。
   * 带 optional 的那些由玩家在开始界面上自己决定要不要下。
   */
  dosExtras?: readonly DosExtraSource[]
  /** 可选附加文件在开关上的名字（「隐秘行动」）。留空退回一句通用的「扩展包」。 */
  dosExtrasLabel?: string
  /** Windows 3.x 与 9x 的“运行”入口不同；旧数据留空时按 9x 处理。 */
  dosWindowsVersion?: DosWindowsVersion
  /** 客体 Windows 切入图形模式后，等待多少秒再执行 dosExecutable。 */
  dosLaunchDelay?: number
  /** 逐游戏 DOSBox-X 启动配置覆盖；由后台高级编辑器维护。 */
  dosboxConfig?: string
  /** 这款 DOS 游戏的存档按键说明；显示在工具栏「保存进度」的说明面板里。 */
  dosSaveHint?: string
  /** 平台级 BIOS 的地址（见 services/platformBios.ts）。Neo Geo 这类平台缺了就起不来 */
  biosUrl?: string
  /** 正在探测云端 ROM 是否存在 */
  romChecking?: boolean
  /**
   * 「读不到」而不是「没有」：自动重试也没救回来（见 services/roms.ts 的 useRomUrl）。
   * 只影响那一句文案 —— 两种情况玩家该做的事不一样：真没有就去挑别的语言或本地文件，
   * 读不到只是这会儿的事，等一等或换个网就好。
   */
  romUnreachable?: boolean
  /** 当前语言及英语、日语、中文回退均没有可用 ROM */
  romUnavailable?: boolean
  /**
   * 重新探测云端 ROM（会先清掉这款游戏的探测缓存）。
   *
   * 「探不到」不一定等于「真没有」：一次网络抖动或 HEAD 超时也会走到这个状态，
   * 而玩家看到的只是「选择 ROM 开始游戏」，会以为站上压根没这个游戏。
   * 给一个按钮，比让人去刷新整页强。
   */
  onRetryRom?: () => void
  /**
   * HEAD 能确认文件存在、但真实下载/解密/启动失败时，让父层跳到备用 ROM。
   * 返回 true 表示父层已经开始解析下一个地址，播放器不再展示当前文件的终态错误。
   */
  onRomLoadFailed?: (reason: string, scope?: 'content' | 'network') => boolean
  /**
   * 这款游戏绑了哪几种语言的 ROM。少于两种时不显示切换入口 ——
   * 只有一份 ROM 的话「切换语言」是个假选项。
   */
  romLangs?: RomSlotLang[]
  /** 当前用的是哪一种（由 useRomUrl 反查出来） */
  romLang?: RomSlotLang
  /** 玩家最后一次明确选择；探测失败时仍保留，不能让下拉框假装切回了别的版本。 */
  romLangSelection?: RomSlotLang | null
  /** 玩家选了别的语言。父组件据此换 romUrl，换完这边会自动重开这一局 */
  onRomLangChange?: (lang: RomSlotLang) => void
  /**
   * 本地文件识别出的平台与页面平台不一致时如何处理：
   *   'switch' —— 用识别出的平台运行（玩本地 ROM 页）
   *   'warn'   —— 提示但仍按页面平台运行（游戏详情页）
   */
  onDetectMismatch?: 'switch' | 'warn'
  /** 平台切换回调（onDetectMismatch = 'switch' 时触发） */
  onPlatformChange?: (platform: PlatformId) => void
  /** 本地文件最终选中的运行时；本地页据此同步键位与状态文案，不能只显示平台默认值。 */
  onRuntimeChange?: (runtime: Runtime, platform: PlatformId) => void
  /**
   * 自动识别没能可靠判定平台时触发。
   *
   * 「玩本地 ROM」页去掉了常驻的平台选择器，靠这个回调在识别失败或遇到跨平台容器时
   * 让用户手动指定 —— 否则一个内含单个 .bin 的 zip，或者一张 PS2 CHD，都会拿默认
   * NES / 被硬猜出来的 PS1 去跑，必然失败而且用户没有任何出路。
   *
   * 返回 true 表示页面已经接管（不再显示默认的「格式不支持」错误）。
   */
  onDetectFailed?: (file: File, detection: RomDetection) => boolean | void
  /** 用户选了另一份本地文件；页面可借此收起上一份文件留下的手动选择。 */
  onLocalFileSelected?: () => void
  /**
   * 外部要求重新运行某个本地文件。每次传入**新对象**都会重新开始一次
   * （用对象包一层而不是直接传 File，是为了同一个文件也能重试第二次）。
   */
  retryRequest?: { file: File; confirmedPlatform?: boolean } | null
}

/**
 * 通用播放器：根据平台从运行时注册表选择模拟器（EmulatorJS / Ruffle …）。
 *  idle    —— 显示封面与「选择 ROM 开始游戏」，支持拖拽
 *  loading —— 已选择文件，运行时资源加载中
 *  running —— 运行时已就绪（运行在独立 iframe 内）
 *
 * 联机模式（online）默认走 **P2P**：游戏在房主自己的浏览器里跑，画面经 WebRTC 直推给
 * 加入的人，不经过服务器。房间自动出现在侧边栏「联机玩」，朋友打开邀请链接即可加入。
 * cloud-game（游戏跑在服务器上）是另一条通道，成本高，由 FEATURES.cloudGame 控制，留给付费会员。
 */
/**
 * 没到 sm 断点（Tailwind 的 sm 是 min-width:640px）。
 * 写成 max-width:639.98px 而不是 639px：中间那 1px 的小数宽度（缩放、分屏）
 * 两个查询都不命中的话，CSS 的 sm: 类名和这里的判断就会各说各话。
 */
const NARROW_MQ = '(max-width: 639.98px)'
/**
 * 矮视口（手机横屏那一档）。手机横过来宽度到了 850+，NARROW_MQ 不再命中，
 * 但 330pt 左右的高度放不下详情页里那个 16:9 的框，同样得用铺满视口的游玩布局。
 * 单看高度会把窄小的桌面窗口也算进去，所以用它的地方都再叠一个 touchDevice。
 */
const SHORT_MQ = '(max-height: 499.98px)'
/** 粗指针（手指）。和 touchDevice 那个 state 用的是同一条查询，跳变时现场再问一次用 */
const COARSE_MQ = '(any-pointer:coarse)'
/** 「这是台要用游玩布局的手机」的现场判断：窄屏一律算，横屏靠「矮 + 触屏」认 */
const isCompactViewport = () =>
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  (window.matchMedia(NARROW_MQ).matches || (window.matchMedia(COARSE_MQ).matches && window.matchMedia(SHORT_MQ).matches))

/** 「手柄在这儿」的开局提示看过了没。按浏览器记 —— 教一次就够 */
const PAD_HINT_KEY = '8bitgo.padhint.seen'

/**
 * 「◧ 沉浸模式」→「◧」：手机上按钮只留前面那个符号。
 *
 * 八种语言的这几条文案都是「符号 + 空格 + 文字」的形状，省掉文字部分能让工具栏
 * 在 320pt 宽的屏幕上也保持一行（实测带文字会换行，一行 34pt 是从画面高度里扣的）。
 * 万一哪天某个语言的文案不是这个形状（开头那段里含字母或数字），就原样返回 ——
 * 宁可多占点宽度，也不能给玩家显示一个被截断的词。
 */
function glyphOnly(label: string): string {
  const [head, ...rest] = label.split(' ')
  return rest.length > 0 && head.length <= 2 && !/[\p{L}\p{N}]/u.test(head) ? head : label
}

/** 桌面稿里图标与短文案分开画，保留完整动作名称给无障碍标签和提示。 */
function textWithoutGlyph(label: string): string {
  const [head, ...rest] = label.split(' ')
  const text = rest.length > 0 && head.length <= 2 && !/[\p{L}\p{N}]/u.test(head) ? rest.join(' ') : label
  return text.replace(/模式$/, '')
}

/* ---------------- 可选附加文件（资料片） ---------------- */

/** 没有可选附加文件时共用同一个空数组：每次渲染都 new 一个会让下面那个 effect 白跑 */
const EMPTY_EXTRAS: readonly DosExtraSource[] = []

const EXTRAS_CHOICE_KEY = '8bitgo.dos.extras'

/**
 * 玩家上次选了加不加载资料片。按游戏记在浏览器里 —— 勾过一次的人下次进来直接就有，
 * 不用每次重新勾；而没勾过的人永远不会被动下那几百 MB。
 */
function readExtrasChoice(slug?: string): boolean {
  if (!slug) return false
  try {
    return localStorage.getItem(`${EXTRAS_CHOICE_KEY}:${slug}`) === '1'
  } catch {
    return false
  }
}

function writeExtrasChoice(slug: string | undefined, on: boolean) {
  if (!slug) return
  try {
    if (on) localStorage.setItem(`${EXTRAS_CHOICE_KEY}:${slug}`, '1')
    else localStorage.removeItem(`${EXTRAS_CHOICE_KEY}:${slug}`)
  } catch {
    /* 隐私模式 / 存储满了：这一局还是按勾的来，只是下次记不住 */
  }
}

/**
 * 量一下可选附加文件一共多大，给开关上那句「额外 498 MB」用。
 *
 * ⚠️ 只发 HEAD，绝不 GET。这一步的**全部意义**就是让玩家在下之前知道要下多少，
 * 为了显示体积先把 500MB 拉下来是纯粹的自相矛盾。
 * ⚠️ 任何一份量不到就整个返回 null，宁可不显示体积 —— 写「额外 300 MB」
 * 而实际要下 500MB，比不写还糟：玩家是按那个数字做的决定。
 */
async function probeExtrasBytes(list: readonly DosExtraSource[]): Promise<number | null> {
  try {
    const sizes = await Promise.all(
      list.map(async (e) => {
        if (!e.url) return null
        const res = await fetch(e.url, { method: 'HEAD' })
        if (!res.ok) return null
        const len = Number(res.headers.get('content-length'))
        return Number.isFinite(len) && len > 0 ? len : null
      }),
    )
    let total = 0
    for (const n of sizes) {
      if (n === null) return null
      total += n
    }
    return total
  } catch {
    return null
  }
}

function rufflePreferenceContext(slug: string | undefined): RuffleCompatibilityContext | null {
  if (!slug || typeof navigator === 'undefined') return null
  return {
    slug, version: RUFFLE_VERSION, userAgent: navigator.userAgent,
    platform: navigator.platform, touchPoints: navigator.maxTouchPoints,
  }
}

export function EmulatorPlayer({
  platform,
  gameName,
  gameSlug,
  startupVisitId,
  initialStartupAttemptId,
  initialStartupStartedAt,
  initialStartupClickPending = false,
  maxPlayers = 2,
  fill = false,
  invite,
  cloudInvite,
  watch = false,
  liveInvite,
  livePanelSlot = null,
  matchPanelSlot = null,
  onMatchPlayerChange,
  onRuntimeHandleChange,
  backdrop,
  pagePresentation = false,
  displayTitle,
  stagePoster,
  onShare,
  onPageMatchRequest,
  onReport,
  className,
  romUrl,
  core,
  /** 逐游戏的运行时覆盖（来自 GameRecord.runtime），NES 可在 jsnes / emulatorjs 间切换 */
  runtime,
  genres,
  arcadeRomData,
  arcadeMameDisks,
  arcadeBios,
  arcadeNoBios,
  arcadeDip,
  arcadeButtons,
  flashControls,
  dosExecutable,
  dosStartupCommands,
  dosBackend,
  dosPc98,
  dosSystemUrl: rawDosSystemUrl,
  dosSockdriveUrl: rawDosSockdriveUrl,
  dosExtras,
  dosExtrasLabel,
  dosWindowsVersion,
  dosLaunchDelay,
  dosboxConfig,
  dosSaveHint,
  biosUrl,
  romChecking,
  romUnavailable,
  romUnreachable,
  onRetryRom,
  onRomLoadFailed,
  romLangs,
  romLang,
  romLangSelection,
  onRomLangChange,
  onDetectMismatch = 'warn',
  onPlatformChange,
  onRuntimeChange,
  onDetectFailed,
  onLocalFileSelected,
  retryRequest,
  autoStart,
  initialAction,
  debug = false,
}: Props) {
  const navigate = useNavigate()
  /*
    系统盘和 Sockdrive 也跟 ROM 一样走测好的线路（主域 / EdgeOne 镜像，见 services/romHosts.ts）。
    系统盘的 IndexedDB 缓存键已按主域写法归一，换线路不会重下；Sockdrive 每块盘在本浏览器里钉死一条线路，
    免得 js-dos 的 OPFS 扇区缓存按两个 URL 各存一份。还没测出线路时，大陆访客默认镜像、其他人默认主域。
  */
  const hostFallback = coverCdnHint() === 'cn' ? 'mirror' : 'primary'
  const [sockdriveRouteRevision, setSockdriveRouteRevision] = useState(0)
  const dosSystemUrl = useMemo(
    () => (rawDosSystemUrl ? routeRomAssetUrl(rawDosSystemUrl, hostFallback) : rawDosSystemUrl),
    [rawDosSystemUrl, hostFallback],
  )
  const dosSockdriveUrl = useMemo(
    () => (rawDosSockdriveUrl ? pinnedSockdriveUrl(rawDosSockdriveUrl, hostFallback) : rawDosSockdriveUrl),
    [rawDosSockdriveUrl, hostFallback, sockdriveRouteRevision],
  )
  // 静态 Sockdrive 是 BIOS 硬盘；纯 DOS 游戏也要先启动真实 DOS 7.1，才能把游戏盘读成 D:。
  const effectiveDosSystemUrl = dosSystemUrl || (dosSockdriveUrl ? routeRomAssetUrl(defaultDos71SystemUrl(), hostFallback) : undefined)
  const [status, setStatus] = useState<Status>('idle')
  const [file, setFile] = useState<File | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [runtimeModuleError, setRuntimeModuleError] = useState<Error | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const ndsPerformanceNoticeRef = useRef<string | null>(null)
  const [romDownloadBusy, setRomDownloadBusy] = useState(false)
  const [romDownloadError, setRomDownloadError] = useState(false)
  const romDownloadBusyRef = useRef(false)
  const [ndsPerformanceSuggestion, setNdsPerformanceSuggestion] = useState<{ fps: number; game: File | string } | null>(null)
  const [dragging, setDragging] = useState(false)
  /** 正在运行时拖入的存档先交给工具栏读档，不能再送进 ROM 开局流程。 */
  const [dropSaveRequest, setDropSaveRequest] = useState<{ id: number; file: File } | null>(null)
  const dropSaveRequestIdRef = useRef(0)
  const finishDropSaveRequest = useCallback((id: number) => {
    setDropSaveRequest((current) => current?.id === id ? null : current)
  }, [])
  const [session, setSession] = useState<ActiveSession | null>(null)
  const [explicitPlayableSignal, setExplicitPlayableSignal] = useState(false)
  /** 首次联机失败后让这局仍按本地游戏显示；换会话时由 begin() 清掉。 */
  const [p2pConnectionFailed, setP2pConnectionFailed] = useState(false)
  const [pspLoadMode, setPspLoadMode] = useState<'stream' | 'download'>('stream')
  const pspLoadModeRef = useRef(pspLoadMode)
  pspLoadModeRef.current = pspLoadMode
  /** 切语言时旧会话已拆掉，仍要记住新地址到货后自动重开的意图。 */
  const restartWithLangRef = useRef<RomSlotLang | null>(null)
  /** 当前 ROM 实际加载失败后，父层切到备用地址时保持“继续开这一局”的用户意图。 */
  const restartAfterRomFailureRef = useRef(false)
  const failedLaunchRef = useRef<FailedLaunchContext | null>(null)
  /**
   * start() 的调用序号。本地文件要先读头、解 8BG、认街机改版、嗅探类型，全是 await；
   * 这期间玩家又拖进另一个文件、或点了停止，旧的那次探测完成后不能再 begin() 把新会话顶掉。
   */
  const startSeqRef = useRef(0)
  /** 指针离开时撤销尚未被开局接管的资源预热。 */
  const speculativePrewarmRef = useRef<AbortController | null>(null)
  /** 已由开局接手的预热在离页或卸载时也要随本局一起结束。 */
  const promotedPrewarmRef = useRef<AbortController | null>(null)
  /**
   * 从玩家上传的包里认出来的 RomData（见 arcadeHack.ts）。
   * 入库游戏由后台配 arcadeRomData，「玩本地 ROM」这一路只能靠现场识别。
   */
  const [localRomData, setLocalRomData] = useState<string | undefined>(undefined)

  const cancelSpeculativePrewarm = useCallback(() => {
    const controller = speculativePrewarmRef.current
    speculativePrewarmRef.current = null
    controller?.abort()
  }, [])
  const promoteSpeculativePrewarm = useCallback(() => {
    // 点击开始后让本局继续复用预热；离页 / 卸载仍会由对应清理器结束它。
    const controller = speculativePrewarmRef.current
    speculativePrewarmRef.current = null
    if (promotedPrewarmRef.current && promotedPrewarmRef.current !== controller) {
      promotedPrewarmRef.current.abort()
    }
    promotedPrewarmRef.current = controller
  }, [])
  useEffect(() => () => {
    speculativePrewarmRef.current?.abort()
    promotedPrewarmRef.current?.abort()
    speculativePrewarmRef.current = null
    promotedPrewarmRef.current = null
  }, [])

  const t = useT()
  const awayflChoice = useAwayflChoice(platform.id, gameSlug)
  const { immersive, setImmersive, toggleImmersive, available: shellAvailable } = useShell()
  /** 明文只在浏览器生成，继续让云端 ROM 对象保持 8BG 加密，不新增公开明文接口。 */
  const downloadCurrentRom = useCallback(async () => {
    cancelSpeculativePrewarm()
    if (!romUrl || romDownloadBusyRef.current) return
    romDownloadBusyRef.current = true
    setRomDownloadBusy(true)
    setRomDownloadError(false)
    try {
      const response = await fetch(romUrl, { cache: 'no-store' })
      if (!response.ok) throw new Error(`ROM download failed (${response.status})`)
      const source = await response.blob()
      const magic = await source.slice(0, 4).arrayBuffer()
      if (isRomPackBytes(magic)) {
        const unpacked = await unpackRomPackBlob(source)
        downloadBlob(unpacked.blob, safeRomDownloadFilename(unpacked.name))
      } else {
        downloadBlob(source, romDownloadFilename(romUrl, gameName))
      }
    } catch {
      setRomDownloadError(true)
    } finally {
      romDownloadBusyRef.current = false
      setRomDownloadBusy(false)
    }
  }, [cancelSpeculativePrewarm, gameName, romUrl])

  const initialActionHandledRef = useRef(false)
  useEffect(() => {
    if (initialAction !== 'download' || initialActionHandledRef.current || !romUrl) return
    initialActionHandledRef.current = true
    void downloadCurrentRom()
  }, [downloadCurrentRom, initialAction, romUrl])

  /* ---------------- 联机 ---------------- */
  // 联机需要云端 ROM：房主和访客都得能拿到同一个 ROM
  const slots = Math.max(1, Math.min(MAX_PLAYERS, maxPlayers))
  /**
   * 单人游戏（后台 players < 2 或没开「支持联机」）没有联机可言：服务端开房 / 云端心跳都会回
   * `game does not support multiplayer`。以前这里只看平台，于是「改为联机」和运行中的
   * 「联机匹配」照样画出来，玩家一点就在已经跑起来的游戏上报错（2026-11-13 诊断：
   * 《铁拳》players=2 但未开联机、《JOJO》《火红》一人游戏，open-room 全被拒）。
   * 调用方负责把「未开联机」压成 maxPlayers=1（见 GameDetailPage / TvPlay / EmbedPage）。
   */
  const hostable = slots > 1
  const p2pOk = hostable && Boolean(gameSlug) && Boolean(romUrl) && p2pPlayable(platform.id)
  // 云端房间由服务器取 ROM，不会执行玩家浏览器里的 ZIP 解包；这类外链只开放本地/P2P。
  const cloudOk = hostable && FEATURES.cloudGame && Boolean(gameSlug) && !romArchiveRef(romUrl ?? '') && cloudPlayable(platform.id)
  const onlineOk = p2pOk || cloudOk
  /** 优先 P2P；P2P 不可用而云端可用时才走云端 */
  const channel: Channel = p2pOk ? 'p2p' : 'cloud'

  const [ignoreInvite, setIgnoreInvite] = useState(false)
  /**
   * 邀请链接里的房间 id 顺着别名解析成当前真正的 id。
   *
   * 换过房主的房间在列表里是新 id，而链接里带的是旧 id —— 以前直接拿旧 id 去列表里找，
   * 找不到就判成「房间已关闭」把按钮禁掉。服务器辛辛苦苦做的别名（老链接继续有效）
   * 在前端这一步被整个废掉了。单房间接口会顺着别名走并给出 migratedTo，先问它一次。
   */
  const [resolvedInvite, setResolvedInvite] = useState<string | undefined>(undefined)
  useEffect(() => {
    setResolvedInvite(undefined)
    if (!invite || ignoreInvite || !netplayEnabled()) return
    let stop = false
    const resolve = async () => {
      if (stop) return
      const result = await probeNetplayRoom(invite)
      if (stop) return
      if (result.kind === 'unreachable') {
        // 旧邀请链接要靠这一步跟随新房号；一次 502 时退回旧 id 会被列表误判成「已关闭」。
        window.setTimeout(() => void resolve(), 2000)
        return
      }
      setResolvedInvite(result.kind === 'room' ? result.room.migratedTo || result.room.roomId : invite)
    }
    void resolve()
    return () => {
      stop = true
    }
  }, [invite, ignoreInvite])
  /** 还在解析别名：这段时间别急着说「房间已关闭」 */
  const inviteResolving = Boolean(invite) && !ignoreInvite && netplayEnabled() && resolvedInvite === undefined
  const inviteId = ignoreInvite ? undefined : (resolvedInvite ?? invite)
  const cloudInviteId = ignoreInvite ? undefined : cloudInvite
  const joining = Boolean(inviteId) || Boolean(cloudInviteId)

  /**
   * 默认是否走联机：**只有点邀请链接进来的人**。
   *
   * 以前多人游戏一进来就自动建房，玩家还没决定要不要跟人玩，房间已经挂在大厅里了。
   * 现在所有人都先自己开着玩（自动开播，见 LiveControls），想让人进来再点「联机匹配」——
   * 那一下不重开游戏，直接在跑着的这一局上开房（handle.openNetplay）。
   */
  const onlineByDefault = onlineOk && joining
  const [mode, setMode] = useState<Mode>(onlineByDefault ? 'online' : 'local')
  const online = mode === 'online' && onlineOk

  const [roomId, setRoomId] = useState<string | null>(null)
  const [players, setPlayers] = useState(1)
  /**
   * 「联机匹配」开出来的房间。
   *
   * 和 session.netplay 那一路的区别：那是带着联机会话挂载起来的（点邀请链接进来的人），
   * 这一路是在**已经跑着的本机会话**上后开的房，session 里没有 netplay ——
   * 所以房间状态得自己记一格，否则工具栏认不出「我正开着房」。
   */
  const [hosting, setHosting] = useState(false)
  const [matchBusy, setMatchBusy] = useState(false)
  const netplayActive = Boolean(session?.netplay) && !p2pConnectionFailed
  /** NES/jsnes 联机房只跟直播开关走，不再提供单独的开房模式。 */
  const [jsnesNetplayRoom, setJsnesNetplayRoom] = useState<{ roomId: string; isHost: boolean; linkToken?: string } | null>(null)
  const jsnesNetplayRoomRef = useRef<{ roomId: string; isHost: boolean; linkToken?: string } | null>(null)
  const autoLiveNetplayHandleRef = useRef<RuntimeHandle | null>(null)
  const autoLiveNetplayRestartRef = useRef<(() => void) | null>(null)
  /** jsnes 联机面板开关（与 EmulatorJS 的 MatchControls 平行，互不干扰） */
  const [jsnesNetplayOpen, setJsnesNetplayOpen] = useState(false)
  /** 通用“创建联机房间”落到 jsnes 时，面板打开后要自动执行一次开房。 */
  const [jsnesNetplayAutoHost, setJsnesNetplayAutoHost] = useState(false)
  const [gbaLinkNetplayOpen, setGbaLinkNetplayOpen] = useState(false)
  const [gbaLinkNetplayAutoHost, setGbaLinkNetplayAutoHost] = useState(false)
  const [gbaLinkPendingRoomId, setGbaLinkPendingRoomId] = useState('')
  /** DOS IPX 房间使用独立的面板与 peer 信令，不混入锁步联机房。 */
  const [ipxPanelOpen, setIpxPanelOpen] = useState(false)
  const [ipxAutoHost, setIpxAutoHost] = useState(false)
  const [ignoreIpxInvite, setIgnoreIpxInvite] = useState(false)
  /**
   * 远端直链 `.nes` 的格式 / mapper 探测结果必须和 URL 绑在一起。
   * 只存一个裸 boolean 会在切语言的那一帧把上一份 ROM 的结果套到新地址上，
   * autoplay 随即用错引擎；对象里的 url 是防止这类竞态的身份闸。
   */
  const [nesProbe, setNesProbe] = useState<{
    url: string
    ready: boolean
    compatible?: boolean
  }>({ url: '', ready: false })
  /** 当前运行时句柄 + 它上报的能力集合（决定工具栏画哪些按钮）。
   *  必须在引用它的 ?jsnesp2p effect 之前声明：该 effect 的依赖数组在渲染期访问 handle，
   *  若声明在它之后会触发 TDZ（TS2448/2454 + 运行时 ReferenceError）。 */
  const [handle, setHandle] = useState<RuntimeHandle | null>(null)
  const [discMenuOpen, setDiscMenuOpen] = useState(false)
  const [discSnapshot, setDiscSnapshot] = useState<{ count: number; current: number; labels: readonly string[] } | null>(null)
  const discControlRef = useRef<HTMLDivElement>(null)
  const [discBooting, setDiscBooting] = useState(false)
  /** 调试模式下的诊断时间线：每个阶段一笔成败，出问题时据此定位卡点。 */
  const [diag, setDiag] = useState<DiagEntry[]>([])
  const [diagCause, setDiagCause] = useState<DiagCause | null>(null)
  /** 引擎日志（适配器从 iframe console 接出来的缓冲区），调试面板里展示。 */
  const [engineLines, setEngineLines] = useState<string[]>([])
  // debug 是 prop，但 begin 的深层回调闭包可能拿到旧值；用 ref 读最新的，避免切了开关不生效。
  const debugRef = useRef(debug)
  debugRef.current = debug
  useEffect(() => {
    // 只有后台分数识别工作台订阅；它需要能读内存的句柄（任何运行时），其余时候给 null。
    const observableHandle = handle?.scoreMemory ? handle : null
    onRuntimeHandleChange?.(observableHandle)
    return () => onRuntimeHandleChange?.(null)
  }, [handle, onRuntimeHandleChange, session])
  // 调试模式下定期把引擎日志抓出来，让诊断面板能看到核心原文（街机缺件、BIOS 对不上都在这儿）。
  useEffect(() => {
    if (!debug || !handle?.engineLog) return
    const sync = () => setEngineLines(handle.engineLog?.() ?? [])
    sync()
    const id = window.setInterval(sync, 600)
    return () => window.clearInterval(id)
  }, [debug, handle])

  const standaloneDiscs = discSnapshot ? standaloneDiscNames(gameSlug, discSnapshot.count) : undefined
  /** 换盘并从所选光盘重启；核心要等光驱合盖，期间画面暂停。 */
  const bootDisc = async (index: number) => {
    const control = handle?.discControl
    if (!control?.boot || discBooting) return
    setDiscMenuOpen(false)
    setDiscBooting(true)
    setNotice(fmt(t.player.discBooting, { n: String(index + 1) }))
    const booted = await control.boot(index)
    setDiscBooting(false)
    setNotice(booted ? null : t.player.discSwitchFailed)
    setDiscSnapshot(control.getState())
    if (booted) handle?.focus?.()
  }

  useEffect(() => {
    if (!discMenuOpen) return
    const onPointerDown = (event: PointerEvent) => {
      if (!discControlRef.current?.contains(event.target as Node)) setDiscMenuOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setDiscMenuOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [discMenuOpen])

  useEffect(() => {
    if (status === 'running' && handle?.caps.has('discControl')) return
    setDiscMenuOpen(false)
    setDiscSnapshot(null)
  }, [status, handle])

  const jsnesInviteCode = typeof window !== 'undefined'
    ? (new URLSearchParams(window.location.search).get('jsnesp2p')?.trim().toLowerCase() ?? '')
    : ''
  const gbaLinkInviteCode = typeof window !== 'undefined'
    ? (new URLSearchParams(window.location.search).get('gbap2p')?.trim().toLowerCase() ?? '')
    : ''
  const ipxInviteCode = typeof window !== 'undefined'
    ? (new URLSearchParams(window.location.search).get('ipx')?.trim() ?? '')
    : ''
  // 带 ?jsnesp2p=CODE 时打开面板，由面板自己自动进房。
  // 连接也放在面板里做，信令/ROM/状态回调才会更新玩家眼前的这一张界面。
  useEffect(() => {
    if (!jsnesInviteCode || status !== 'running' || !handle?.openJsnesNetplay) return
    setJsnesNetplayAutoHost(false)
    setJsnesNetplayOpen(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, handle, jsnesInviteCode])
  // GBA 电缆邀请固定使用带串口桥的 gbajs2-fix；连接与存档交换由本面板显示。
  useEffect(() => {
    if (!gbaLinkInviteCode || status !== 'running' || !handle?.openGbaLinkNetplay) return
    setGbaLinkNetplayAutoHost(false)
    setGbaLinkNetplayOpen(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, handle, gbaLinkInviteCode])
  // DOS IPX 邀请链接带着同一游戏 slug；ROM 开始运行后再建立 IPX 数据通道。
  useEffect(() => {
    if (ignoreIpxInvite || !ipxInviteCode || status !== 'running' || !handle?.joinIpx) return
    setIpxAutoHost(false)
    setIpxPanelOpen(true)
  }, [status, handle, ipxInviteCode, ignoreIpxInvite])
  /** netplay 给我们分配的身份 id，服务器用它判断「谁该接手」 */
  const myIdRef = useRef<string>('')
  /** 正在接手的旧房间 id：新房间开好后要调 /migrate 把两者接上 */
  const migrateFromRef = useRef<string>('')
  /** 认领令牌（/claim 发的）：/migrate 靠它证明「我是被选中的那个人」 */
  const claimTokenRef = useRef<string>('')
  /** 新房间号先到还是新令牌先到说不准，两样都齐了才能 /migrate —— 记下已开好的新房间号 */
  const migrateToRef = useRef<string>('')
  /** 访客网络抖一下自动重进一次；连续失败就别循环了 */
  const rejoinedRef = useRef(false)
  /** 服务端下发的房间令牌：取存档、接手房主、切身份都要用它证明自己是房间成员 */
  const roomTokenRef = useRef<string>('')
  /** 我在房间里的身份。观众只收画面和声音，按键不生效 */
  const [role, setRole] = useState<RoomRole>('player')
  /** 独立弹幕连接用房间令牌验成员身份；ref 仍供其它联机操作即时读取。 */
  const [roomChatToken, setRoomChatToken] = useState('')
  /**
   * 我正在看的这个直播间，主播有没有同时开着联机房（有就是房号）。
   * 来源：liveview 的 onNetplay —— 进房时的 ack 带一次，主播中途点「联机」再推一次。
   */
  const [liveNetplayRoom, setLiveNetplayRoom] = useState<string | null>(null)
  const [liveNetplayKind, setLiveNetplayKind] = useState<'emulatorjs' | 'jsnes' | null>(null)
  /**
   * 我是从哪个直播间点「加入联机」进来的（空 = 不是从直播间来的）。
   *
   * 联机这边散了的时候用它退回去接着看：主播结束联机之后直播是不停的，
   * 那条流还在，没道理把人扔到错误页上。
   */
  const liveReturnRef = useRef('')
  /** 我是不是房主（房主的机器在跑游戏，不能退到观众席） */
  const [isHost, setIsHost] = useState(false)
  /** 适配器交出来的「切身份」函数：不用断线重连就能上场 / 退下 */
  const roleSwitchRef = useRef<((spectator: boolean) => void) | null>(null)
  /**
   * 观众上场要房主同意（server/src/netplay.js 的 seat-*）。
   * 房主侧：还没答复的申请（先到先显示），到点自动收起；
   * 观众侧：申请挂到什么时候（0 = 没在等）。
   */
  const [seatAsks, setSeatAsks] = useState<{ userid: string; name: string; expiresAt: number }[]>([])
  const [seatAskingUntil, setSeatAskingUntil] = useState(0)
  /** 适配器的回调在挂载那一刻就定了，经 ref 转到最新的处理函数，免得闭包里拿到旧的 t / 状态 */
  const seatEventRef = useRef<(e: SeatEvent) => void>(() => {})
  /** 直播观众点「申请当玩家」：进房拿到令牌后自动递申请 */
  const autoSeatRef = useRef(false)
  const [copied, setCopied] = useState(false)

  // P2P：从房间列表里找要加入的那个房间（判断满没满、还在不在）
  const p2pRooms = useNetplayRooms(Boolean(inviteId || netplayActive || hosting || liveNetplayRoom))
  const liveRooms = useLiveRooms(Boolean(roomId && (netplayActive || hosting)))
  const inviteRoom = inviteId ? p2pRooms.find((r) => r.roomId === inviteId) : undefined
  const inviteGone = Boolean(inviteId) && status === 'idle' && !inviteResolving && p2pRooms.length > 0 && !inviteRoom
  /** 房主掉线、正在换人：这时进去会被拒（room is changing host），先别让人点 */
  const inviteChanging = Boolean(inviteRoom?.awaitingHost)
  const inviteFull = Boolean(inviteRoom && inviteRoom.players >= inviteRoom.max)
  /**
   * 手柄位满了还有没有观众席。
   * 老服务端不下发 maxSpectators，这里会算成 0 —— 行为退回原来的「房间已满」，不会出错。
   */
  const spectatorSeatFree = Boolean(
    inviteRoom && (inviteRoom.spectators ?? 0) < (inviteRoom.maxSpectators ?? 0),
  )
  /** 能不能以观众身份进这个房间（只有 P2P 房间是一路直播） */
  const canWatch = p2pOk && Boolean(inviteRoom) && spectatorSeatFree
  /**
   * 这次进房会不会是观众：从「直播」入口点进来的（?watch=1），
   * 或者手柄位已经坐满了。按钮文案和下面的说明都跟着它走，
   * 免得写着「加入房间」结果进去发现动不了。
   */
  const willWatch = canWatch && (watch || inviteFull)
  /** 正在看的人数（自己所在的房间） */
  const myNetRoom = (netplayActive || hosting) && roomId ? p2pRooms.find((r) => r.roomId === roomId) : undefined
  const viewers = myNetRoom?.spectators ?? 0
  /** 直播与联机配对关系变化时让玩家重进弹幕通道，避免两边各聊各的。 */
  const pairedLiveRoomId = liveRooms.find((r) => r.netplayRoomId === roomId)?.roomId ?? null

  // 云端：连接状态与手柄位
  const [cloudState, setCloudState] = useState<CloudState | null>(null)
  const [slotIndex, setSlotIndex] = useState(0)
  const cloudJoinRoom = useRoom(cloudOk && status === 'idle' ? cloudInviteId : undefined)
  const cloudJoinPending = Boolean(cloudInviteId) && roomsEnabled() && cloudJoinRoom === undefined
  const myCloudRoom = useRoom(session?.cloud ? (roomId ?? undefined) : undefined)

  // 运行时配置 ref 放在 hook 前：进度状态机需要读取当前一局的 DOS 启动策略，
  // 但后台设置变化不能重建已经开始的模拟器会话。
  const dosBackendRef = useRef(dosBackend)
  dosBackendRef.current = dosBackend
  const dosSystemUrlRef = useRef(effectiveDosSystemUrl)
  dosSystemUrlRef.current = effectiveDosSystemUrl
  const dosLaunchDelayRef = useRef(dosLaunchDelay)
  dosLaunchDelayRef.current = dosLaunchDelay
  const loadProgress = useLoadProgress({
    status,
    sessionId: session?.id,
    dosBackendRef,
    dosSystemUrlRef,
    dosLaunchDelayRef,
  })
  const {
    ratio: loadRatio,
    setRatio: setLoadRatio,
    speed: loadSpeed,
    phase: loadPhase,
    detail: loadDetail,
    streaming: loadStreaming,
    discSize,
    planRef: progressPlan,
  } = loadProgress
  const [caps, setCaps] = useState<Set<Capability>>(() => new Set())
  /** 内嵌网页游戏点了自己的存档入口；用递增号保证连续两次点击都能触发面板。 */
  const [saveRequest, setSaveRequest] = useState(0)
  /**
   * 画面的**实测**尺寸（核心 av_info 的几何）。容器比例靠它，见 screenAspect.ts。
   * null = 还没量到 —— 那时一律按平台查表，别自己编一个值。
   */
  const [geometry, setGeometry] = useState<{ width: number; height: number } | null>(null)
  /** 双屏机型的屏幕布局。null = 这一局没有布局可切（见 dualScreen.ts） */
  const [screenLayout, setScreenLayout] = useState<ScreenLayoutState | null>(null)

  /**
   * 弹幕。主播和观众收消息的入口不是同一个（前者 LiveControls → Broadcast.onChat，
   * 后者 liveview 的 LiveSession.onChat），但显示的是同一份流，所以状态放在这一层。
   */
  const chat = useLiveChat()
  /** 我自己的推流会话。有它说明我是主播，发弹幕走它 */
  const [liveSession, setLiveSession] = useState<Broadcast | null>(null)
  const liveBroadcastOn = Boolean(liveSession)
  const [matchChatSocket, setMatchChatSocket] = useState<LiveSocket | null>(null)

  /**
   * 这一局有没有「直播间」这回事：我在推（liveSession）或者我在看（session.live）。
   * 两种身份看到的是同一个房间、同一条消息流，只是收发的句柄不同。
   */
  /**
   * 直播开关。2026-09-08 从工具栏挪到了弹幕框旁边，所以 LiveControls 只管推流、
   * 把开关交上来（chromeless），按钮由 LiveChatBar 画。
   */
  const [liveCtl, setLiveCtl] = useState<LiveControlsHandle | null>(null)
  /** 内容没变就保留旧引用：LiveControls 的 effect 每轮都会交一份新对象上来（React #185 的那条循环，见 sameLiveControls） */
  const acceptLiveCtl = useCallback((next: LiveControlsHandle | null) => {
    setLiveCtl((current) => sameLiveControls(current, next) ? current : next)
  }, [])
  /**
   * 详情页弹幕栏上那颗直播按钮在**开局前**的选择：true = 这一局开起来后不公开。
   *
   * 开局时作为 LiveControls 的 initialHidden 交下去（只能当 useState 初值读，理由见那边的注释）；
   * 开局后玩家在按钮上改了主意，下面那个 effect 把最新的选择同步回来，出错重开时沿用。
   * 默认 false：新游戏默认开播（AGENTS.md §2.23.1）。播放器按 game.slug 作 key 挂载，
   * 换一款游戏这个 state 跟着整个组件重建，不会把上一款的「不公开」带过去。
   */
  const [liveOptOut, setLiveOptOut] = useState(() => {
    // 静态模块依赖失败后只能整页重载；把开局前的「不公开」带过这一次导航，避免 autoplay 重开时意外开播。
    const key = '8bitgo.player.reload-hidden'
    try {
      const raw = sessionStorage.getItem(key)
      if (!raw) return false
      const pending = JSON.parse(raw) as { slug?: unknown; hidden?: unknown; expires?: unknown }
      return pending.slug === gameSlug && pending.hidden === true && typeof pending.expires === 'number' && pending.expires > Date.now()
    } catch {
      return false
    }
  })
  useEffect(() => {
    // 状态初始化必须保持纯读取：React 开发期可能调用两次；提交后再消费一次性导航标记。
    try { sessionStorage.removeItem('8bitgo.player.reload-hidden') } catch { /* 禁用存储时不影响游戏 */ }
  }, [])
  useEffect(() => {
    if (liveCtl) setLiveOptOut(liveCtl.phase === 'hidden')
  }, [liveCtl])
  /* ---------------- 观众侧的「上场当 2P」（见 coopSeat.ts） ---------------- */
  /** 主播这一局给不给 2P 位。**由主播说**（通道一开他会发 hello），不能靠猜 */
  const [coopOffered, setCoopOffered] = useState(false)
  /** 我请求过、还没等到答复 */
  const [coopAsking, setCoopAsking] = useState(false)
  /** 我现在是 2P */
  const [coopSeated, setCoopSeated] = useState(false)
  /**
   * 刚被收回 2P 位（几秒后自己消失）。
   *
   * 为什么要专门说一声：座位一没，屏幕手柄跟着消失、按键也不再有反应 ——
   * 不说的话访客只会以为「卡了」或者「我的网断了」，而实际是房主收回了座位。
   */
  const [coopLost, setCoopLost] = useState(false)
  /**
   * 旧 Flash 游戏在线存档会话的到期时间（0 = 游客态 / 没拿到会话）。
   * 由运行时上报，播放器据此在临期前提示一次 —— 见 onFlashSaveSession。
   */
  const [flashSaveExpiry, setFlashSaveExpiry] = useState(0)

  const liveChatOn = Boolean(liveSession) || Boolean(session?.live) ||
    ((netplayActive || hosting) && role === 'player')

  useEffect(() => {
    const active = status === 'running' && Boolean(netplayActive || hosting) && role === 'player'
    onMatchPlayerChange?.(active)
  }, [status, netplayActive, hosting, role, onMatchPlayerChange])

  useEffect(() => () => onMatchPlayerChange?.(false), [onMatchPlayerChange])

  // 开局加载期间让侧栏计数这类装饰性请求先等着；出画面、失败或卸载就放行。
  useEffect(() => (status === 'loading' ? markGameStarting() : undefined), [status])

  /**
   * 联机玩家只接弹幕，不加入直播观众席：既不占观看人数，也不让房主多推一条视频。
   * 房主已经有 Broadcast socket 时复用它；没有同步直播时走独立的联机弹幕房。
   */
  useEffect(() => {
    if (!roomId || !roomChatToken || status !== 'running' ||
        !(netplayActive || hosting) || role !== 'player' || liveSession) {
      setMatchChatSocket(null)
      return
    }
    let stopped = false
    let socket: LiveSocket | null = null
    setMatchChatSocket(null)
    void connectLive().then((connected) => {
      if (stopped) {
        connected.close()
        return
      }
      socket = connected
      const join = () => {
        connected.emit('join-match-chat', { netplayRoomId: roomId, token: roomChatToken },
          (err: unknown, result?: { chat?: LiveChatMessage[] }) => {
            if (stopped) return
            if (err) {
              setMatchChatSocket(null)
              return
            }
            setMatchChatSocket(connected)
            chat.clear()
            for (const msg of result?.chat ?? []) chat.push({ ...msg, history: true })
          })
      }
      connected.on('chat', chat.push as (...args: never[]) => void)
      connected.on('connect', join)
      connected.on('match-chat-moved', join)
      connected.on('live-ended', join)
      join()
    }).catch(() => {
      if (!stopped) setMatchChatSocket(null)
    })
    return () => {
      stopped = true
      socket?.close()
    }
  }, [session?.id, hosting, roomId, roomChatToken, role, status, liveSession, pairedLiveRoomId, chat.push, chat.clear])


  /**
   * 换一局就把弹幕清空。
   *
   * 不清的话，从一场直播切到另一场（或者切回自己玩）时，上一场的话还挂在下面那段列表里，
   * 看着像新房间里已经有人在聊 —— 而那些人根本不在这儿。
   * 按 session.id 走：它每开一局就自增，是「这是不是同一局」的唯一判据。
   */
  useEffect(() => {
    chat.clear()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.id])

  const hostRef = useRef<HTMLDivElement>(null)
  /**
   * 这台设备有没有「粗指针」（手指）。桌面鼠标是 fine，不画屏幕按键。
   * 放进 state 而不是直接算：这个组件会被 SSR，服务端没有 matchMedia，
   * 直接算会让首屏 HTML 和 hydrate 结果对不上。
   */
  const [touchDevice, setTouchDevice] = useState(false)
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    setTouchDevice(window.matchMedia(COARSE_MQ).matches)
  }, [])
  useEffect(() => {
    // 在核心确认能力后、首帧可交互之前并行加载；桌面端和使用引擎内置手柄的游戏不下这块代码。
    if (!touchDevice || !caps.has('touchpad')) return
    void loadTouchPad().catch(() => {
      // 预载失败不阻断游戏启动；实际显示手柄时懒加载器会再请求一次。
    })
  }, [touchDevice, caps])

  useEffect(() => {
    // 工具栏首屏不需要；等玩家开始游戏后与 ROM / 核心并行预热，避免工具栏晚于首帧出现。
    if (status !== 'loading') return
    void loadEmulatorTools().catch(() => {
      // 预热失败不阻断开局；首次渲染仍会通过懒加载重试并报告具体 chunk。
    })
  }, [status])
  /**
   * 窄屏（手机竖屏那一档）。布局要用它决定虚拟手柄摆哪儿，所以必须**订阅**而不是只算一次 ——
   * 玩家横过屏幕、或者在平板上分屏，这个值会变，手柄得跟着从「画面下面一条」换成「浮层」。
   * 同样放进 state：服务端没有 matchMedia，直接算会让首屏 HTML 和 hydrate 结果对不上。
   */
  const [narrow, setNarrow] = useState(false)
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia(NARROW_MQ)
    const sync = () => setNarrow(mq.matches)
    sync()
    return listenMediaQuery(mq, sync)
  }, [])
  /** 矮视口（见 SHORT_MQ）。同样要订阅：手机转个方向它就变 */
  const [shortViewport, setShortViewport] = useState(false)
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia(SHORT_MQ)
    const sync = () => setShortViewport(mq.matches)
    sync()
    return listenMediaQuery(mq, sync)
  }, [])
  /**
   * 看直播时把画面限在**流的原生分辨率的几倍**以内（2026-09-11，站长报「大播放器 → 串流很糊」）。
   *
   * 只在「观众 + 桌面 + 普通分支」这三条同时成立时生效：
   *   · 观众（`session.live`）—— **主播端一个像素都不动**，他看的是本地画布，不存在放大问题；
   *   · 桌面（`!narrow`）—— 手机上舞台是 auto 高度的三段（画面 / 手柄 / 工具栏），
   *     给它 aspectRatio 会把后两段挤出去；而 390 宽的屏幕对 NES 只有 1.5 倍，压根不糊；
   *   · 普通分支（非全屏、非游玩布局）—— 那两种形态是玩家主动要求铺满视口的。
   *
   * `geometry` 来自 liveview 上报的 `video.videoWidth/Height`（09-11 才补的），
   * 但观众只保留本局见过的最大有效尺寸：WebRTC 网络降档会把解码尺寸缩小，
   * 不能让播放器跟着缩。注意**这是流的尺寸，不是游戏的原生尺寸**：主播推出去的画面是
   * 他自己画布的大小（384×224 的街机实测推的是 2079×1098），所以第一版只按
   * 「流宽 × 3」限大小的那条上限在线上是空转的。现在是两条上限取小：
   * 流宽 × LIVE_MAX_SCALE，和一条不看流的绝对宽度 LIVE_MAX_WIDTH_PX。
   * 还没收到第一帧时 liveStageStyle 返回 undefined —— **不猜**，照走类名那一套。
   * 完整推导见 screenAspect.ts 的 LIVE_MAX_SCALE。
   *
   * ⚠️ 这个 `geometry` 和交给 LiveControls 的 `nativeGeometry` 是**同一个 state、
   * 两种含义**：观众这边是流尺寸，主播那边是核心上报的 av_info 几何。
   * 两者不会串，因为观众根本不挂 LiveControls（见下面那个 `!session?.live`）。
   */
  const watchingLiveStage = Boolean(session?.live) && !narrow
  /**
   * 右栏那块直播面板开着没有 —— 也就是「我是观众 **且** 详情页给了位置」。
   *
   * 它同时是「画面下方那条弹幕输入框要不要画」的开关：面板里已经有一个输入框了，
   * 两个同时在页面上是明确的 bug（同一件事两个入口，还都能打字）。
   */
  const watchPanelOn = Boolean(livePanelSlot) && Boolean(session?.live)
  /** 手机没有右栏；输入框仍留在播放器下方，避免藏到资料区后面。 */
  const [wideLayout, setWideLayout] = useState(false)
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)')
    const sync = () => setWideLayout(mq.matches)
    sync()
    return listenMediaQuery(mq, sync)
  }, [])
  const matchPanelOn = wideLayout && Boolean(matchPanelSlot) && status === 'running' &&
    Boolean(netplayActive || hosting) && role === 'player'
  const liveCap = watchingLiveStage ? liveStageStyle(geometry, immersive) : undefined
  /**
   * 是不是正处在原生全屏里。
   *
   * 需要单独记一份，因为布局要按它切：全屏时画面应该吃掉除工具栏以外的全部高度
   * （flex-1），而非全屏时移动端要给画面一个按原生比例的框。光靠 CSS 的 :fullscreen
   * 也能写，但那要用嵌套的任意变体去改子元素，读起来远不如这里一个布尔清楚。
   *
   * 监听 fullscreenchange 而不是在 toggleFullscreen 里自己置位：用户按 Esc、
   * 或者浏览器自己退出全屏时不会经过我们的按钮。
   */
  const [fullscreen, setFullscreen] = useState(false)
  useEffect(() => {
    const sync = () => setFullscreen(document.fullscreenElement === hostRef.current)
    document.addEventListener('fullscreenchange', sync)
    return () => document.removeEventListener('fullscreenchange', sync)
  }, [])
  /**
   * 这台浏览器有没有元素级的 Fullscreen API。iPhone 的 Safari 没有（只给 <video>），
   * 「⛶ 全屏」点了什么都不会发生 —— 那种设备上干脆不画这颗按钮，沉浸模式就是它的全屏。
   * 放 state：SSR 没有 document，首屏 HTML 和 hydrate 结果得对上。
   */
  const [fullscreenApi, setFullscreenApi] = useState(true)
  useEffect(() => {
    setFullscreenApi(
      document.fullscreenEnabled !== false && typeof document.documentElement.requestFullscreen === 'function',
    )
  }, [])

  /**
   * 手机（含横屏）。窄屏一律算；横屏时靠「矮 + 触屏」认（见 SHORT_MQ）。
   * 和 isCompactViewport() 是同一条判断，这份是订阅着的、给渲染用。
   */
  const compact = narrow || (touchDevice && shortViewport)
  const figmaDesktop = pagePresentation && !compact && !touchDevice
  /**
   * 游玩布局：手机上的沉浸模式不再只是「隐藏顶栏」，而是把舞台 position:fixed 铺满整个视口 ——
   * 画面在上、按键在下、工具栏压底，页面的其余部分全在它底下。
   *
   * 为什么要这一层：iPhone 的 Safari 不给网页元素 Fullscreen API，「全屏」在手机上本来就
   * 不存在；而页面里那个按平台比例的小框（4:3 → 290pt 高）放不下引擎自带的整套按键
   * （230px 起），按键只能压在画面上，用户实测「根本玩不了」。铺满视口之后，画面 + 按键
   * 有 600pt 以上可用，两者各占一头（竖屏的 iframe 里画布给按键让位，见
   * adapters/emulatorjs.ts 的 FRAME_HTML）；横屏时画面占满高度、按键落在两侧黑边里。
   *
   * 原生全屏（安卓 Chrome 能进）时浏览器自己把舞台撑满了，这一层让位（!fullscreen）。
   * 舞台 DOM 结构在三种布局下完全一样，只换 className —— iframe 一旦被重新挂载游戏就重开了。
   */
  const playMode = immersive && compact && !fullscreen
  /** 全屏时右栏在画面背后，不能留下看不见却能被 Tab 聚焦的输入框。 */
  const matchPanelVisible = matchPanelOn && !fullscreen && !playMode
  /**
   * 叠加工具栏（09-07 用户拿 EmulatorJS 自带底栏当参考）：桌面端（鼠标）和全屏下，
   * 工具栏不再占框里的一行，而是压在画面底部的半透明条，玩着的时候自动收起、鼠标一动就出来 ——
   * 画面因此吃满整个 16:9 框。触屏一律不叠：手机的游玩布局画面本来就小，平板上浮层手柄也贴在底部，
   * 叠上去会撞；那两种场合保留原来「框里最后一行」的做法。
   */
  const overlayBar = !touchDevice && (fullscreen || !compact)
  /**
   * 竖屏玩的时候 ROM 语言只留一颗 44px 的 🌐，原生下拉透明盖在上面，点开还是系统那个选单。
   * 「简体中文」四个字要占 111px，375 宽的手机正好因此折成两行，画面少掉 48px 高。
   */
  const compactRomLang = narrow && (playMode || fullscreen)
  /**
   * 手机横屏玩游戏时的工具栏：平时整条收起，左上角留一颗「⋯」，点开才压在画面底部。
   *
   * 横屏一共只有 320～400px 高，常驻一行工具栏要吃掉 60px；按钮一多折成两行就是 113px，
   * 剩下的高度连引擎的屏幕按键都放不下 —— GBA 的 L / R 被顶到 iframe 上边界外面，根本按不到。
   * 不复用 overlayBar 的「指针一动就出来」：触屏上手指一直在动，那条规则会让工具栏一直盖着按键。
   */
  const landscapeBar = touchDevice && shortViewport && !narrow && (playMode || fullscreen)
  const [landscapeBarOpen, setLandscapeBarOpen] = useState(false)
  useEffect(() => {
    if (!landscapeBar || status !== 'running') setLandscapeBarOpen(false)
  }, [landscapeBar, status])
  // 点画面任何地方就收起：玩家要么在玩，要么想回去玩。工具栏自己和那颗「⋯」除外
  useEffect(() => {
    if (!landscapeBarOpen) return
    const host = hostRef.current
    return observeFrameDocs(host, (doc) => {
      const onDown = (event: Event) => {
        if (doc === document) {
          const target = event.target
          if (!(target instanceof Element) || !host?.contains(target)) return
          if (target.closest('[data-testid=emulator-toolbar], [data-landscape-tools]')) return
        }
        setLandscapeBarOpen(false)
      }
      doc.addEventListener('pointerdown', onDown, true)
      return () => doc.removeEventListener('pointerdown', onDown, true)
    })
  }, [landscapeBarOpen])
  /** 叠加工具栏此刻是否收起。只有 overlayBar && running 时会为 true */
  const [barHidden, setBarHidden] = useState(false)
  /** 工具栏里的提示（存档 / 读档进度和结果）。工具栏收起时改为浮在画面上 */
  const [toolMessage, setToolMessage] = useState('')
  /** 指针在工具栏上 / 焦点在工具栏里：钉住不收（音量条、手柄面板、存档弹窗都在它的 DOM 里） */
  const barPinned = useRef(false)
  /** 「有人动了」：显示并重新计时。由下面的 effect 填，工具栏自己的 enter/leave 也调它 */
  const barPoke = useRef<(() => void) | null>(null)
  useEffect(() => {
    if (!overlayBar || status !== 'running') {
      setBarHidden(false)
      barPoke.current = null
      return
    }
    const host = hostRef.current
    let timer = 0
    const arm = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        if (!barPinned.current) setBarHidden(true)
      }, BAR_IDLE_MS)
    }
    const poke = () => {
      setBarHidden(false)
      arm()
    }
    barPoke.current = poke
    /*
      指针动静从哪儿来：
        · 外层文档 —— 只认落在播放器里的（页面其它地方晃鼠标不该把它叫出来）
        · iframe 文档 —— EmulatorJS / Ruffle / j2me 都跑在同源 iframe 里，鼠标在画面上动，
          事件只发给 iframe 的文档，外层一个都收不到（和键盘一样，见 hotkeyBridge.ts 开头），
          所以要挂到每个 iframe 文档上。observeFrameDocs 会盯着引擎换 src / 换 iframe 元素，
          并且**把 document 自己也算一个** —— js-dos 的画布是直接长在页面里的，走的是这一路。
          跨源的第三方 HTML5 页装不上监听 —— 那种情形靠下面左右两角的感应条把工具栏叫回来。
      只认指针，不认键盘：玩家按方向键是在玩，不是想看工具栏（EmulatorJS 自带的底栏也是这么做的）。

      ⚠️ 而且**只认底部热区里的指针**（见 BAR_HOT_ZONE_*）。判据要在「指针所在那个文档自己的
      坐标系」里算，两路各算各的：
        · iframe：`clientY` 是相对 iframe 视口的，直接和 `innerHeight` 比。叠加形态下画面区是
          flex-1、工具栏是绝对定位不占流，所以 iframe 的底边就是舞台底边，不用换算。
        · 外层：`clientY` 是视口坐标，要和舞台的 `getBoundingClientRect().bottom` 比。
      这个 rect **每次移动都现读、刻意不缓存**：缓存下来之后进/出沉浸模式、全屏、页面滚动都会让它
      过期，而过期的后果是热区整体偏移几十像素 —— 那比一次单元素的 layout 读贵得多。
    */
    const nearBottom = (edge: number, height: number, y: number) =>
      y >= edge - Math.max(BAR_HOT_ZONE_MIN, height * BAR_HOT_ZONE_RATIO)

    const onOuter = (e: Event) => {
      if (!host || !(e.target instanceof Node) || !host.contains(e.target)) return
      const r = host.getBoundingClientRect()
      if (nearBottom(r.bottom, r.height, (e as PointerEvent).clientY)) poke()
    }
    const stop = observeFrameDocs(host, (doc) => {
      const onFrame = (e: Event) => {
        const h = doc.defaultView?.innerHeight || doc.documentElement.clientHeight
        if (nearBottom(h, h, (e as PointerEvent).clientY)) poke()
      }
      const handler = doc === document ? onOuter : onFrame
      doc.addEventListener('pointermove', handler, true)
      doc.addEventListener('pointerdown', handler, true)
      return () => {
        doc.removeEventListener('pointermove', handler, true)
        doc.removeEventListener('pointerdown', handler, true)
      }
    })
    arm()
    return () => {
      stop()
      window.clearTimeout(timer)
      barPoke.current = null
    }
  }, [overlayBar, status])
  /**
   * 嵌入页（`/embed/<slug>`）里画面吃满整个框：舞台 `relative h-full`，不套比例框。
   *
   * ⚠️ **2026-09-08 去掉了 `&& narrow` 这个条件**，那是个 0.02px 的错。
   * `narrow` 是 `(max-width: 639.98px)`，而分享面板给出去的三个预设是 **640 / 800 / 960**
   * ——一个都不命中。于是所有真实嵌入都掉进「普通分支」，舞台被强制成 `sm:aspect-video`：
   *
   * | 预设 | 可用区 | 改之前的画面 | 改之后 | 面积 |
   * |---|---|---|---|---|
   * | 640×480 | 640×451 | 舞台 640×360、画面 **480×360** | 601×451 | **+57%** |
   * | 800×600 | 800×571 | 舞台 800×450、画面 600×450 | 761×571 | +61% |
   * | 960×720 | 960×691 | 舞台 960×540、画面 720×540 | 921×691 | +64% |
   *
   * 三个预设**都是 4:3**（多数复古平台是 4:3，分享面板刻意这么给的），而 4:3 的内容被塞进
   * 16:9 的舞台、再放进 4:3 的框 —— **letterbox 了两次**，品牌条上方还空掉 90px 的死黑。
   *
   * 现在只看 `fill`：嵌入页的 iframe **就是**那一页的视口，框的比例是贴代码的人选的，
   * 播放器不该再往里塞一个自己的比例。高度链靠 EmbedPage 传的 `h-full`
   * （原来是 `max-sm:h-full`，跟着这条一起去掉了断点），两者必须严格对齐。
   *
   * 顺带确认过没有牵连：`stageMode` 变成 `'play'` 在适配器里只多一条
   * `.ejs_parent { touch-action: none }`（挡 iOS 的手势链，桌面尺寸的嵌入里无害）；
   * `monitor` 本来就要 `compact && touchDevice`，嵌入里关掉是对的（那是「手机退出沉浸后的小框」，
   * 嵌入页没有沉浸这回事）；`enginePadStacked` 仍然自己判 `narrow`，窄嵌入的行为一个字没变。
   */
  const embedFill = fill
  /**
   * 「监视器」态：手机上游戏在跑、但不在游玩布局里（玩家点了退出沉浸，回详情页看简介）。
   * 画面缩在小框里，引擎自带的按键压在里面既按不到也挡画面 —— 让适配器先把它整套收起来，
   * 画面完整露出，整块画面变成「点一下回去玩」的按钮；回到游玩布局再放出来。
   * 见 RuntimeHandle.setStageMode 的 'monitor'。
   *
   * ⚠️ 必须先看 shellAvailable。嵌入页没有 ShellProvider，那儿的 setImmersive 是个空函数 ——
   * 不判这一条的话，嵌入页在手机上会进监视器态：按键被收起来、盖上一张「点按回去玩」，
   * 而那一点根本回不去，游戏直接变成没法操作的动图。
   */
  const monitor = shellAvailable && compact && touchDevice && !playMode && !embedFill && !fullscreen

  /**
   * 游玩布局期间锁住页面滚动，并且退出时把播放器滚回视口。
   *
   * 舞台 fixed 铺满视口之后，手指落在 iframe 里不会滚页面（引擎那边 touch-action:none），
   * 但工具栏这一条还在外层文档里，iOS 上在它上面一划、底下的详情页就跟着走，
   * 退出时不知道滚到了哪儿。锁在 <html> 上而不是 body：ShellContext 的抽屉用的是
   * body.style.overflow，两边别互相覆盖。overscroll-behavior 顺手一起关，
   * 安卓 Chrome 在页面顶上往下一拽是「下拉刷新」—— 十字键往下推一下游戏就没了。
   *
   * 退出时滚一下：舞台从 fixed 回到文档流，它 fixed 期间页面塌掉了一截，滚动位置对不上，
   * 玩家看到的可能是简介的中段而不是刚才那局。放 rAF 里等重排落定再滚。
   *
   * scrollbar-gutter 也要一起放开。index.css 给 html 设了 `scrollbar-gutter: stable`
   * （为了让长短页面的顶栏按钮不左右跳），它会**从视口里切掉**一条滚动条宽的位置，而
   * fixed inset-0 铺的是切剩下的那块 —— probe 实测 393 的视口上舞台只有 378 宽，
   * 右边留一条 15px 的白边。手机浏览器是覆盖式滚动条，这条规则本来就不生效，看不出来；
   * 但把桌面窗口拖窄到 640 以下同样会进游玩布局，那儿就是一道白杠。
   * 反正这时页面已经不滚了，槽留着没有任何意义。
   */
  const wasPlayModeRef = useRef(false)
  useEffect(() => {
    const root = document.documentElement
    if (playMode) {
      wasPlayModeRef.current = true
      const prevOverflow = root.style.overflow
      const prevOverscroll = root.style.overscrollBehavior
      const prevGutter = root.style.scrollbarGutter
      const prevBackground = root.style.backgroundColor
      root.style.overflow = 'hidden'
      root.style.overscrollBehavior = 'none'
      root.style.scrollbarGutter = 'auto'
      // iPhone 横屏时 Safari 在刘海 / 圆角两侧留出安全区（页面没开 viewport-fit=cover），
      // 那两条用的是 html 的底色 —— 浅色主题下黑色舞台两边会夹着两道白条。游玩期间涂黑。
      root.style.backgroundColor = '#000'
      return () => {
        root.style.overflow = prevOverflow
        root.style.overscrollBehavior = prevOverscroll
        root.style.scrollbarGutter = prevGutter
        root.style.backgroundColor = prevBackground
      }
    }
    if (!wasPlayModeRef.current) return
    wasPlayModeRef.current = false
    const raf = requestAnimationFrame(() => hostRef.current?.scrollIntoView({ block: 'start' }))
    return () => cancelAnimationFrame(raf)
  }, [playMode])

  /**
   * 手机开局时马上进入游玩布局，避免核心下载完成后才把整页突然切到全屏。
   * 这一步由 begin / 直播入口在启动动作里执行；状态变成 running 可能晚十几秒，
   * 那时再切会产生大幅布局位移。玩家已经手动开启沉浸时不认领，停止 / 失败时只恢复我们开启的状态。
   */
  const immersiveRef = useRef(immersive)
  immersiveRef.current = immersive
  /** 这一局的沉浸是我们自动开的（而不是玩家手动开的），只有这种才由我们负责关掉 */
  const autoImmersiveRef = useRef(false)
  const enterAutoImmersive = useCallback(() => {
    if (!shellAvailable || !isCompactViewport() || immersiveRef.current) return
    autoImmersiveRef.current = true
    // 同步 ref，后续 status effect 不能再把同一布局延迟切换一次。
    immersiveRef.current = true
    setImmersive(true)
  }, [shellAvailable, setImmersive])
  useEffect(() => {
    if (
      autoImmersiveRef.current &&
      (status === 'error' || status === 'idle')
    ) {
      autoImmersiveRef.current = false
      immersiveRef.current = false
      setImmersive(false)
    }
  }, [status, setImmersive])
  // 离开页面（切路由、切游戏）时把自动开的沉浸模式还回去
  useEffect(
    () => () => {
      if (autoImmersiveRef.current) {
        autoImmersiveRef.current = false
        setImmersive(false)
      }
    },
    [setImmersive],
  )
  /**
   * 把「场合」报给运行时（见 RuntimeHandle.setStageMode）：游玩布局 / 监视器 / 其余。
   * 只有 EmulatorJS 实现了它 —— 别的运行时没这回事，可选链跳过。
   */
  const stageMode: StageMode = playMode || embedFill ? 'play' : monitor ? 'monitor' : 'free'
  useEffect(() => {
    if (status !== 'running') return
    handle?.setStageMode?.(stageMode)
  }, [handle, status, stageMode])
  /**
   * 玩着的时候关标签页 / 刷新 / 在地址栏输了别的网址：让浏览器弹一次「确定离开？」。
   * 模拟器的进度全在内存里，一个误触的 Cmd+R 就是半小时白玩 —— 这是模拟器站的标配保护。
   * 只在 running 时挂；看直播的观众没有进度可丢，不拦。
   * 站内点链接那种 SPA 跳转走不到 beforeunload，由下面那个 click 守卫单独拦。
   */
  const watchingLive = Boolean(session?.live)
  /** 普通 <a> 会触发 beforeunload；站内确认已经问过一次，那次卸载不能再问第二遍。 */
  const allowConfirmedUnloadRef = useRef(false)
  const confirmedUnloadTimerRef = useRef(0)
  useEffect(() => {
    if (status !== 'running' || watchingLive) return
    const guard = (e: BeforeUnloadEvent) => {
      if (allowConfirmedUnloadRef.current) {
        allowConfirmedUnloadRef.current = false
        window.clearTimeout(confirmedUnloadTimerRef.current)
        confirmedUnloadTimerRef.current = 0
        return
      }
      e.preventDefault()
      // 老一点的浏览器要 returnValue 非空才弹；现代浏览器不显示自定义文字，给空串即可
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', guard)
    return () => window.removeEventListener('beforeunload', guard)
  }, [status, watchingLive])
  /**
   * 站内链接的守卫。播放器正下方就是 8 张「你可能也喜欢」、面包屑、平台 / 类型标签 ——
   * 玩到一半误点一下，路由一换播放器整个卸载、handle.destroy()，半小时进度当场没了，连个确认都没有。
   *
   * 在 document 的**捕获阶段**拦 click，避免 React Router 先换页并拆掉正在运行的模拟器。
   * 确认后对站内 Link 直接调用 navigate；合成 anchor.click() 在部分浏览器里不会可靠触发路由。
   * 只拦「会离开本页的同源左键点击」：新标签（target=_blank / 修饰键）、下载、外站、同页锚点都放过 ——
   * 这些不会拆掉正在跑的游戏。
   * 管不到的：地址栏 / 前进后退（那是 beforeunload 和 popstate 的事，后者拦不住）、代码里直接 navigate() 的少数路径。
   */
  useEffect(() => {
    if (status !== 'running' || watchingLive) return
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
      const node = e.target as Node | null
      const el = node instanceof Element ? node : node?.parentElement
      const a = el?.closest('a[href]') as HTMLAnchorElement | null
      if (!a || a.target === '_blank' || a.hasAttribute('download')) return
      let url: URL
      try {
        url = new URL(a.href, location.href)
      } catch {
        return
      }
      if (url.origin !== location.origin) return
      if (url.pathname === location.pathname && url.search === location.search) return
      e.preventDefault()
      e.stopPropagation()
      if (!window.confirm(t.player.leaveConfirm)) return

      void (async () => {
        // MAME 需要在 iframe 尚未拆除时写出原生存档。
        try { await handle?.finishBeforeLeave?.() } catch { /* 仍允许玩家离开。 */ }
        if (!a.isConnected) return
        const destination = `${url.pathname}${url.search}${url.hash}`
        if (a.hasAttribute('data-discover')) {
          navigate(destination)
          return
        }

        // 裸同源链接仍按整页跳转；只放行这次已确认的 unload，随后恢复刷新保护。
        allowConfirmedUnloadRef.current = true
        window.clearTimeout(confirmedUnloadTimerRef.current)
        confirmedUnloadTimerRef.current = window.setTimeout(() => {
          allowConfirmedUnloadRef.current = false
          confirmedUnloadTimerRef.current = 0
        }, 1500)
        window.location.assign(url.href)
      })()
    }
    document.addEventListener('click', onClick, true)
    return () => {
      document.removeEventListener('click', onClick, true)
      allowConfirmedUnloadRef.current = false
      window.clearTimeout(confirmedUnloadTimerRef.current)
      confirmedUnloadTimerRef.current = 0
    }
  }, [status, watchingLive, t, navigate, handle])

  /**
   * 屏幕常亮：用手柄玩、或者看别人直播时手指不碰屏幕，手机一分钟就暗屏锁屏，游戏跟着挂起。
   * Screen Wake Lock 只在页面可见时拿得到（切后台浏览器自己会释放），回前台再申请一次。
   * 拿不到（不支持、低电量模式拒绝）就算了，静默 —— 这是锦上添花，不能变成一条报错。
   */
  useEffect(() => {
    if (status !== 'running') return
    if (typeof navigator === 'undefined' || !('wakeLock' in navigator)) return
    let sentinel: WakeLockSentinel | null = null
    let gone = false
    const acquire = async () => {
      if (gone || document.visibilityState !== 'visible' || sentinel) return
      try {
        const s = await navigator.wakeLock.request('screen')
        if (gone) {
          void s.release().catch(() => {})
          return
        }
        sentinel = s
        // 系统自己收回去了（切后台 / 低电量）：把引用清掉，回前台好重新申请
        s.addEventListener('release', () => {
          if (sentinel === s) sentinel = null
        })
      } catch {
        /* 拒绝就拒绝 */
      }
    }
    const onVis = () => {
      if (document.visibilityState === 'visible') void acquire()
    }
    void acquire()
    document.addEventListener('visibilitychange', onVis)
    return () => {
      gone = true
      document.removeEventListener('visibilitychange', onVis)
      void sentinel?.release().catch(() => {})
      sentinel = null
    }
  }, [status])

  /** 从监视器态点画面回到游玩布局。算作「我们开的」：游戏一停就还回去，和自动进沉浸那条一致 */
  const enterPlayMode = useCallback(() => {
    autoImmersiveRef.current = true
    setImmersive(true)
  }, [setImmersive])
  const frameRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const sessionCounter = useRef(0)
  /** 独立观察兜底切换后的操作，避免本局更早的首次操作占掉唯一事件。 */
  const fallbackInteractionSignalRef = useRef<(() => void) | null>(null)
  /** 适配器可能在 ROM / CHD / 内存预检后换核；失败回调闭包仍持有旧 session，故按 session id 单独记录最终核心。 */
  const resolvedCoreRef = useRef<{ sessionId: number; core: string; manualFallbackAllowed?: boolean } | null>(null)
  /** 启动漏斗按 attempt/event 唯一；事件仍需按核心身份配对，不能把回退核心完成时间接到旧核心上。 */
  const coreWarmObservationRef = useRef<{
    attemptId: string
    coreKey: string
    firstByte: boolean
    complete: boolean
  } | null>(null)
  const coreLoadObservationRef = useRef<{
    attemptId: string
    coreKey: string
    firstByte: boolean
    complete: boolean
  } | null>(null)
  const inheritedStartupRef = useRef(
    initialStartupAttemptId && initialStartupStartedAt
      ? { id: initialStartupAttemptId, startedAt: initialStartupStartedAt, consumed: false }
      : null,
  )
  // gameName 只用于存档 / 截图命名，放进 effect 依赖会导致「切换语言就把正在跑的游戏重启」
  const gameNameRef = useRef(gameName)
  gameNameRef.current = gameName
  // 同理：游玩计数只在 onReady 里读一次，不该让它把正在跑的会话重建
  const gameSlugRef = useRef(gameSlug)
  gameSlugRef.current = gameSlug
  // PSP 多语言版的即时状态不能共用基础 slug；在 begin() 那一刻把实际解析到的语言冻结进会话。
  const romLangRef = useRef(romLang)
  romLangRef.current = romLang
  const romLangCountRef = useRef(romLangs?.length ?? 0)
  romLangCountRef.current = romLangs?.length ?? 0
  const romLangsRef = useRef(romLangs)
  romLangsRef.current = romLangs
  // 核心与 BIOS 也走 ref：BIOS 是异步取回来的，进依赖的话它一到货就会把
  // 正在跑的游戏重启一遍；这两个值只在挂载引擎那一刻读一次就够了
  const coreRef = useRef(core)
  coreRef.current = core
  // 分类只在新会话挂载时决定鼠标模式；后台热改分类不该中断玩家当前这一局。
  const genresRef = useRef(genres)
  genresRef.current = genres

  const arcadeRomDataRef = useRef(arcadeRomData)
  // 后台配的那份最权威（管理员可能手工调过），识别出来的只作兜底
  arcadeRomDataRef.current = arcadeRomData || localRomData
  const arcadeMameDisksRef = useRef(arcadeMameDisks)
  arcadeMameDisksRef.current = arcadeMameDisks
  /**
   * 要哪个 BIOS 系统包。和 arcadeRomData 一样只在挂载那一刻读一次 ——
   * 让它进 effect 依赖的话，「绑定表异步到货」会把正在玩的那一局重启一遍。
   */
  const arcadeBiosRef = useRef(arcadeBios)
  arcadeBiosRef.current = arcadeBios
  const arcadeNoBiosRef = useRef(arcadeNoBios)
  arcadeNoBiosRef.current = arcadeNoBios
  /**
   * DIP 开关同 arcadeBios：只在挂载那一刻读一次。
   * 它是**开局时**拨的（核心在 retro_load_game 之后才认得出来），
   * 中途改它要把这一局重启一遍才有意义，不该进 effect 依赖。
   */
  const arcadeDipRef = useRef(arcadeDip)
  arcadeDipRef.current = arcadeDip
  const arcadeButtonsRef = useRef(arcadeButtons)
  arcadeButtonsRef.current = arcadeButtons
  const flashControlsRef = useRef(flashControls)
  flashControlsRef.current = flashControls
  const biosUrlRef = useRef(biosUrl)
  biosUrlRef.current = biosUrl
  /**
   * 滚动守卫（长在 document 上、只装一次）要能**现判**这两件事：
   * 当前是哪种运行时、观众此刻有没有 2P 座位。见 scrollGuard 的 consumes。
   */
  const sessionRef = useRef(session)
  sessionRef.current = session
  const coopSeatedRef = useRef(coopSeated)
  coopSeatedRef.current = coopSeated
  // 同 core：只在挂载那一刻读一次，进依赖会把正在跑的游戏重启
  const dosExecutableRef = useRef(dosExecutable)
  dosExecutableRef.current = dosExecutable
  const dosStartupCommandsRef = useRef(dosStartupCommands)
  dosStartupCommandsRef.current = dosStartupCommands
  // 和启动程序一样，只在真正挂载 js-dos 时读取，后台配置变化不该打断已经开始的游戏
  const dosPc98Ref = useRef(dosPc98)
  dosPc98Ref.current = dosPc98
  // 系统镜像与等待时间也只在新会话挂载时读取；后台热改配置不应中断玩家当前这一局。
  const dosSockdriveUrlRef = useRef(dosSockdriveUrl)
  dosSockdriveUrlRef.current = dosSockdriveUrl
  /**
   * 可选附加文件（资料片）的开关。
   *
   * 站长 2026-09-11：《命令与征服》的隐秘行动资料片 500MB。默认全量注入等于让
   * **每个路过点开的人**先下这 500MB，而绝大多数人只是想玩本体 —— 于是默认关，
   * 想玩资料片的自己勾一下。补丁那种「不打就是另一个游戏」的不进这个开关（optional=false）。
   */
  const optionalExtras = dosExtras?.filter((e) => e.optional) ?? EMPTY_EXTRAS
  const [wantExtras, setWantExtras] = useState(() => readExtrasChoice(gameSlug))
  /** 可选那几份加起来多少字节。null = 还没测出来（HEAD 失败也停在 null，只是不显示体积） */
  const [extrasBytes, setExtrasBytes] = useState<number | null>(null)
  useEffect(() => {
    if (!optionalExtras.length) {
      setExtrasBytes(null)
      return
    }
    let live = true
    void probeExtrasBytes(optionalExtras).then((n) => {
      if (live) setExtrasBytes(n)
    })
    return () => {
      live = false
    }
    // 地址变了才重测；数组每次渲染都是新引用，所以按地址串比
  }, [optionalExtras.map((e) => e.url).join('\n')]) // eslint-disable-line react-hooks/exhaustive-deps

  /*
    真正交给运行时的那一份：强制的永远在，可选的看开关。
    ⚠️ 这里是**挂载那一刻**读的（下面 dosExtrasRef），所以玩家先勾再点「开始游戏」才算数；
    已经跑起来之后再改开关不会有任何效果 —— 但那时遮罩早就没了，玩家也点不到。
  */
  const activeExtras = dosExtras?.filter((e) => !e.optional || wantExtras)
  const dosExtrasRef = useRef(activeExtras)
  dosExtrasRef.current = activeExtras
  const dosWindowsVersionRef = useRef(dosWindowsVersion)
  dosWindowsVersionRef.current = dosWindowsVersion
  const dosboxConfigRef = useRef(dosboxConfig)
  dosboxConfigRef.current = dosboxConfig
  /** 云端联机是否真的跑起来过（用于区分「没连上」和「玩到一半断了」） */
  const cloudPlayedRef = useRef(false)
  /** 同一次开局即使切换 NDS 核心，也只能计作一次真正的游玩。 */
  const countedPlayAttemptRef = useRef<string | null>(null)
  /**
   * 这次是不是带着 `?live=` 进来的。
   * 挂载 effect 里要读它，而那个 effect 的依赖只有 session —— 直接闭包捕获会捕到旧值。
   */
  const liveInviteRef = useRef(liveInvite)
  liveInviteRef.current = liveInvite
  /** 看直播：观众人数与直播标题 */
  const [liveViewers, setLiveViewers] = useState(0)
  /**
   * 观众名单（服务端派生的署名，2026-09-11 加的协议，在此之前只有人数）。
   * 每次 `viewers` 事件都是**全量**，所以直接整份换掉，不做增量合并。
   */
  const [liveRoster, setLiveRoster] = useState<LiveViewerEntry[]>([])
  /** 主播叫什么。`notice` 里那句是给提示条用的拼接串，面板要的是干净的名字 */
  const [liveHostName, setLiveHostName] = useState<string | null>(null)
  /** 主播的设备 / 地区 / 网络，观看面板的 1P 座位用 */
  const [liveHostPresence, setLiveHostPresence] = useState<Presence | undefined>()
  /**
   * 主播切到后台了 —— 画面是**冻结**不是断开。
   * 浏览器不给后台标签页出帧，这是浏览器行为；观众这侧把这一帧冻着，
   * 用一层模糊的遮罩盖住（见播放器里的 liveHostPaused 浮层），比直接黑屏友好。
   */
  const [liveFrozen, setLiveFrozen] = useState(false)

  // 带 ?jsnesp2p=CODE 的邀请链接进来要直接进 jsnes 联机房：这条链接只在引擎是 jsnes 时进得去
  // （EmulatorJS 不实现 openJsnesNetplay），所以开局前必须把 NES 钉在 jsnes 上，否则会静默连不上。
  const jsnesNetplay = Boolean(jsnesInviteCode)
  const gbaLinkNetplay = Boolean(gbaLinkInviteCode)

  /**
   * 只有“未指定运行时的远端直链 `.nes`”值得做 16 字节 Range 探测。
   * `.8bg` 虽然 extOf 能还原出内层 `.nes`，开头却是容器头；ZIP / 归档地址也同理，
   * 误探会把 `8BG1` 当未知 ROM。容器默认交给 EmulatorJS，后台可按游戏明确指定 jsnes。
   */
  const shouldProbeNes = platform.id === 'nes'
    && !runtime
    && !jsnesNetplay
    && Boolean(romUrl)
    && extOf(romUrl) === 'nes'
    && !isRomPackUrl(romUrl)
    && !romArchiveRef(romUrl ?? '')
  const shouldProbeNoWebgl = platform.id === 'nes' || platform.id === 'gb' || platform.id === 'gbc' || platform.id === 'gba'

  useEffect(() => {
    if (!shouldProbeNes || !romUrl) return
    const probeUrl = romUrl
    const controller = new AbortController()
    setNesProbe({ url: probeUrl, ready: false })
    void probeNesRomHeader(probeUrl, { signal: controller.signal })
      .then((probe) => {
        if (controller.signal.aborted) return
        setNesProbe({
          url: probeUrl,
          ready: true,
          compatible: probe ? jsnesCanRun(probe.header, probe.totalBytes) : undefined,
        })
      })
      .catch(() => {
        if (!controller.signal.aborted) setNesProbe({ url: probeUrl, ready: true })
      })
    return () => controller.abort()
  }, [romUrl, shouldProbeNes])

  /*
    开局前检查运行时能力：NES 改走 jsnes，GB/GBC 改走 binjgb；GBA 缺少 WebGL / WebAssembly 或新版语法时改走 gbajs2-fix。
    放在 effect 里而不是渲染时算：SSR 没有 document，渲染时算会让首屏和水合选出不同的引擎。
  */
  const [webglProbe, setWebglProbe] = useState<{ platform: PlatformId; ready: boolean; unavailable: boolean }>(
    () => ({ platform: platform.id, ready: false, unavailable: false }),
  )
  const webglProbeReady = !shouldProbeNoWebgl || (webglProbe.platform === platform.id && webglProbe.ready)
  const webglUnavailable = webglProbe.platform === platform.id && webglProbe.unavailable
  useEffect(() => {
    if (!shouldProbeNoWebgl) return
    // NES 在太旧的浏览器上也改走 jsnes：EmulatorJS 的引擎和核心语法都跑不动（browserSupport.ts）
    const noWebgl = !canCreateWebgl()
    const modernSyntaxUnavailable = !modernRuntimeSyntaxSupported()
    // NES：太旧或没有 WebAssembly 都改走 jsnes；GB/GBC：没有 WebAssembly改走 binjgb；GBA 记录缺失能力，运行时再区分两种退路。
    const noModernRuntime = platform.id === 'nes'
      ? modernSyntaxUnavailable || !webAssemblyAvailable()
      : !webAssemblyAvailable()
    const gbaNeedsLegacyRuntime = platform.id === 'gba' && modernSyntaxUnavailable
    const missing = platform.id === 'gba'
      ? noWebgl || !webAssemblyAvailable() || gbaNeedsLegacyRuntime
      : noWebgl || noModernRuntime
    if (missing) {
      const fallback = platform.id === 'nes'
        ? 'jsnes'
        : platform.id === 'gba'
          ? 'gbajs2-fix（Canvas 2D）'
          : !webAssemblyAvailable() ? 'binjgb（纯 JavaScript 构建）' : 'binjgb'
      const why = noWebgl ? '建不出 WebGL' : !webAssemblyAvailable() ? '没有 WebAssembly' : '不支持运行时所需的逻辑赋值语法'
      console.warn(`[8bitgo/runtime] 这个浏览器${why}，${platform.id.toUpperCase()} 改用 ${fallback}`)
    }
    // 这个字段只代表 WebGL 本身是否可用；WebAssembly / 新语法缺失由各自的回退条件处理。
    setWebglProbe({ platform: platform.id, ready: true, unavailable: noWebgl })
  }, [platform.id, runtime, shouldProbeNoWebgl])

  const currentNesProbe = nesProbe.url === romUrl ? nesProbe : undefined
  const jsnesCompatible = shouldProbeNes ? currentNesProbe?.compatible : undefined

  // 直链 `.nes` 的头还没回来前故意不定引擎：autoplay / 切语言重开都必须等当前 URL 的结果，
  // 不能先拿上一份 ROM 的 mapper 开局。容器包不用等 mapper，但 NES 仍须等 WebGL 预检再开局。
  const pageRuntime = useMemo(() => {
    if (shouldProbeNes && !currentNesProbe?.ready) return undefined
    if (!awayflChoice.ready) return undefined
    return resolveRuntime({
      platform: platform.id,
      ext: extOf(romUrl),
      dosPc98,
      runtimeOverride: runtime,
      jsnesNetplay,
      gbaLinkNetplay,
      jsnesCompatible,
      webglUnavailable,
      gbaWasmUnavailable: platform.id === 'gba' && !webAssemblyAvailable(),
      gbaModernSyntaxUnavailable: platform.id === 'gba' && !modernRuntimeSyntaxSupported(),
      gbaWebglUnavailable: platform.id === 'gba' && webglUnavailable,
      flashAwayfl: awayflChoice.use,
    })
  }, [platform.id, runtime, romUrl, shouldProbeNes, currentNesProbe?.ready, jsnesNetplay, gbaLinkNetplay, jsnesCompatible, webglUnavailable, awayflChoice.ready, awayflChoice.use])

  useEffect(() => {
    if (pageRuntime?.id !== 'jsdos' || !dosSockdriveUrl) return
    const prewarmUrl = dosSockdriveUrl
    return () => {
      // 页面切换时停止尚未交给开局流程的投机下载，避免旧游戏继续占用移动网络。
      void import('./adapters/jsdos')
        .then(({ cancelSockdrivePrewarm }) => cancelSockdrivePrewarm(prewarmUrl))
        .catch(() => {})
    }
  }, [dosSockdriveUrl, pageRuntime?.id])

  /**
   * 确定玩家即将启动的运行时。不要在详情页一打开就导入它：只是浏览时解析适配器会占主线程；
   * 鼠标悬停 / 聚焦操作区时再预取，真正开局仍由 loadMountOf 兜底并复用同一在途 Promise。
   */
  const runtimeToPreload = liveInvite
    ? liveViewMeta
    : cloudInviteId && cloudOk
      ? cloudGameMeta
      : pageRuntime

  /** NES 的 mapper 与 NES / GB / GBC 的 WebGL 结论都确定后再开放启动，避免自动播放抢先挂载错误引擎。 */
  const engineReady = (!shouldProbeNes || Boolean(currentNesProbe?.ready)) &&
    webglProbeReady && awayflChoice.ready
  const supported = Boolean(pageRuntime) || onlineOk
  /** js-dos 预热必须知道最终后端，否则会把普通 DOS 的 1.4 MB 核心当成 Win95 的 7.5 MB 核心。 */
  const requestedPrewarmCore = core ?? platform.core
  const psxSimdUnsupported = emulatorJsCoreRequiresWasmSimd(platform.id, runtimeToPreload?.id ?? '') && !webAssemblySimdAvailable()
  // 单 ROM 汉化包不能把整款游戏的预热核心改成 FBNeo；玩家选中并识别该包后再单独切核。
  const prewarmRomData = romScopedHackForData(arcadeRomDataRef.current) ? undefined : arcadeRomDataRef.current
  const prewarmCore = psxSimdUnsupported
    ? null
    : pageRuntime?.id === 'jsdos' && (dosPc98 || effectiveDosSystemUrl || dosBackend === 'dosboxX')
      ? 'dosboxX'
      : platform.id === 'arcade' && requestedPrewarmCore
        // RomData 只有 FBNeo 会读；悬停时也必须用最终核心，否则会白下 mame-current 的 35MB。
        ? arcadeCoreForRomData(requestedPrewarmCore, prewarmRomData)
        : requestedPrewarmCore
  // 云端联机连不上时的本地兜底（用 ref，避免挂载 effect 捕获到旧值）
  const localFallbackRef = useRef<{ url?: string; runtime?: Runtime }>({})
  localFallbackRef.current = { url: romUrl, runtime: pageRuntime }

  const begin = (
    game: File | string,
    targetPlatform: PlatformId,
    runtime: Runtime,
    extra?: {
      netplay?: NetplaySession
      cloud?: CloudSession
      retryAttempt?: number
      ruffleCompatibility?: boolean
      totalRetries?: number
      coreOverride?: string
      coreOverridePinned?: boolean
      fallbacks?: StartupFallback[]
      forceRomRefresh?: boolean
      romRefreshed?: boolean
      ruledOut?: RuntimeId[]
      manualTriedCores?: string[]
      startupAttemptId?: string
      startedAt?: number
      /** 初次点击已在按钮路径创建 attempt，用于把点击期核心预热配进同一条启动时间线。 */
      recordStartClick?: boolean
    },
  ) => {
    failedLaunchRef.current = null
    // PPSSPP 与 Play! 没有 Canvas 2D 后备；在创建 iframe、拉 ROM 或初始化大核心前先结束，免得弱设备白等。
    if ((runtime.id === 'ppsspp' || runtime.id === 'play') && !canCreateWebgl()) {
      console.warn(`[8bitgo/runtime] 浏览器不能创建 WebGL，${runtime.id} 无法运行`)
      setError(t.runtime.ejsWebglUnavailable)
      setStatus('error')
      return
    }
    /*
      模拟器运行时是原样发布的第三方产物，最低要 Chrome 85 / Safari 14 / Firefox 79（browserSupport.ts）。
      更老的浏览器页面能打开，点开始后会在 iframe / Worker 里静默语法错误、等满看门狗才报超时：
      开局前就说清楚，不白下几十 MB 的核心和 ROM。NES 已在选运行时那一步改走 jsnes。
    */
    /*
      没有 WebAssembly（Edge 增强安全性、iOS 锁定模式、关了 JIT 的安卓模拟器）：核心和 8BG 解码器都跑不了，
      开局前说清楚原因，不下载也不进必然失败的引擎（browserSupport.ts）。
    */
    const arcadeJs = runtime.id === 'emulatorjs' && canUseFbneoJs(targetPlatform, extra?.coreOverride ?? coreRef.current)
    if (!webAssemblyAvailable() && !arcadeJs && !runtimeRunsWithoutWasm(runtime.id, game)) {
      console.warn(`[8bitgo/runtime] 浏览器没有 WebAssembly，${runtime.id} 无法运行`)
      setError(t.player.browserNoWasm)
      setStatus('error')
      return
    }
    if (emulatorJsCoreRequiresWasmSimd(targetPlatform, runtime.id) && !webAssemblySimdAvailable()) {
      const reason = 'WebAssembly SIMD unsupported for the current PS1 cores'
      console.warn(`[8bitgo/runtime] ${reason}`)
      const inherited = !extra?.startupAttemptId && inheritedStartupRef.current && !inheritedStartupRef.current.consumed
        ? inheritedStartupRef.current
        : null
      if (inherited) inherited.consumed = true
      const attemptId = extra?.startupAttemptId ?? inherited?.id ?? newStartupId()
      const startedAt = extra?.startedAt ?? inherited?.startedAt ?? Date.now()
      // 失败在开局预检阶段，仍写入安全漏斗摘要，不能让它变成后台看不到的静默失败。
      if (startupVisitId && gameSlugRef.current) {
        recordStartupEvent(gameSlugRef.current, {
          visitId: startupVisitId,
          attemptId,
          event: 'failed',
          runtime: runtime.id,
          platform: targetPlatform,
          elapsedMs: Math.max(0, Date.now() - startedAt),
          detail: reason,
        })
      }
      setError(t.player.browserNoWasmSimd)
      setStatus('error')
      return
    }
    if (runtimeNeedsModernBrowser(runtime.id) && !modernRuntimeSyntaxSupported()) {
      console.warn(`[8bitgo/runtime] 浏览器不支持 ${runtime.id} 需要的语法（类字段 / 可选链 / 逻辑赋值），不开局`)
      setError(t.player.browserTooOld)
      setStatus('error')
      return
    }
    const inherited = !extra?.startupAttemptId && inheritedStartupRef.current && !inheritedStartupRef.current.consumed
      ? inheritedStartupRef.current
      : null
    if (inherited) inherited.consumed = true
    const startupAttemptId = extra?.startupAttemptId ?? inherited?.id ?? newStartupId()
    const startedAt = extra?.startedAt ?? inherited?.startedAt ?? Date.now()
    const baseSaveSlug = typeof game !== 'string'
      ? `local:${game.name}`
      : runtime.id === 'ppsspp' && gameSlugRef.current
        ? pspVariantSaveSlug(gameSlugRef.current, romLangRef.current, romLangCountRef.current)
        : targetPlatform === 'nds' && gameSlugRef.current
          ? ndsVariantSaveSlug(gameSlugRef.current, romLangRef.current, romLangsRef.current ?? [])
          : (runtime.id === 'emulatorjs' || runtime.id === 'jsnes' || runtime.id === 'binjgb' || runtime.id === 'gbajs2' || runtime.id === 'jsdos' || runtime.id === 'dolphin') && gameSlugRef.current
            ? emulatorVariantSaveSlug(gameSlugRef.current, romLangRef.current, romLangsRef.current ?? [])
          : gameSlugRef.current
    // 未固定的运行时解析结果仅用于显示 / 恢复上下文；重开时让当前设备重新应用记忆中的安全核心。
    const requestedCoreOverride = extra?.coreOverridePinned === false ? undefined : extra?.coreOverride
    // 同一版新核心已对这份 ROM 发生过 WASM 陷阱时，下一局直接进兼容核心，
    // 免去每次先下载、初始化新版再崩溃；本局显式覆盖和联机不受这一记忆影响。
    const rememberedCore = !requestedCoreOverride && targetPlatform === 'nds' && runtime.id === 'emulatorjs' &&
      canRestartInPlace(extra ?? {}) && emulatorJsCoreFileFor(coreRef.current ?? 'nds') === 'melondsds'
      ? rememberedNdsCore(game)
      : null
    // 这个浏览器默认 FBNeo 分配不出 WASM 内存过：街机直接用低内存核心，省掉一轮必然失败的开局
    const rememberedArcadeCore = !requestedCoreOverride && targetPlatform === 'arcade' && runtime.id === 'emulatorjs' &&
      canRestartInPlace(extra ?? {}) && emulatorJsCoreForGame('arcade', coreRef.current) === 'fbneo' && prefersFbneoLowmem()
      ? FBNEO_LOWMEM_CORE
      : null
    // 同理：这个浏览器默认 PCSX 的 512 MiB 起步内存给不出来过，PS1 直接用低内存版（与默认核心共用存档档位）
    const rememberedPsxCore = !requestedCoreOverride && targetPlatform === 'psx' && runtime.id === 'emulatorjs' &&
      canRestartInPlace(extra ?? {})
      ? psxLowmemCoreFor(emulatorJsCoreForGame('psx', coreRef.current), prefersPsxLowmem())
      : null
    /*
      新版 melonDS DS 只有 WebGL2 构建：只建得出 WebGL1 的浏览器里引擎去下不存在的 legacy 版，
      报「显卡驱动已过时」（2026-11-14 大陆 Chrome 149，下完 ROM 才失败、又换语言 ROM 白下三遍）。
      开局前问一次，改用有 legacy 构建的旧 melonDS；两版即时存档各存一档（下面的 saveSlug）。
    */
    const webgl2Core = !requestedCoreOverride && targetPlatform === 'nds' && runtime.id === 'emulatorjs'
      ? ndsCoreForWebgl2(coreRef.current, canCreateWebgl2())
      : null
    if (webgl2Core) console.warn('[8bitgo/nds] 浏览器建不出 WebGL2，新版 melonDS DS 没有 WebGL1 构建，改用兼容核心')
    // 只有玩家在掉帧提示上主动选择「下次尝试」时，才把下一局一次性改用 DeSmuME。
    // 确定性崩溃记忆优先；DeSmuME 自带 legacy 包，因此可由玩家明确选择来覆盖 WebGL2 兼容核心。
    const rememberedPerformanceCore = !requestedCoreOverride && !rememberedCore &&
      targetPlatform === 'nds' && runtime.id === 'emulatorjs' && canRestartInPlace(extra ?? {}) &&
      emulatorJsCoreForGame('nds', coreRef.current ?? 'nds') === 'melondsds'
      ? rememberedNdsPerformanceCore(game)
      : null
    const coreOverride = requestedCoreOverride ?? rememberedCore ?? rememberedPerformanceCore ?? webgl2Core ?? rememberedArcadeCore ?? rememberedPsxCore ?? undefined
    // `coreOverride` 也会保存运行时最终解析出的核心；重开时传回该值不算固定，但新选出的记忆回退核心要固定。
    const coreOverridePinned = requestedCoreOverride !== undefined
      ? extra?.coreOverridePinned ?? true
      : Boolean(coreOverride)
    const rememberedFallback: StartupFallback | null = requestedCoreOverride ? null
      : rememberedCore
        ? { kind: 'core', from: 'melondsds', to: rememberedCore, reason: 'remembered-crash' }
        : rememberedPerformanceCore
          ? { kind: 'core', from: 'melondsds', to: rememberedPerformanceCore, reason: 'remembered-performance-choice' }
          : webgl2Core
            ? { kind: 'core', from: 'melondsds', to: webgl2Core, reason: 'webgl2-unavailable' }
            : rememberedArcadeCore
              ? { kind: 'core', from: 'fbneo', to: rememberedArcadeCore, reason: 'remembered-memory-limit' }
              : rememberedPsxCore
                ? { kind: 'core', from: 'pcsx_rearmed', to: rememberedPsxCore, reason: 'remembered-memory-limit' }
                : null
    const browserRuntimeFallback: StartupFallback | null = requestedCoreOverride ? null
      : targetPlatform === 'nes' && runtime.id === 'jsnes' && webglUnavailable
        ? { kind: 'runtime', from: 'emulatorjs', to: 'jsnes', reason: 'webgl-unavailable' }
        : (targetPlatform === 'gb' || targetPlatform === 'gbc') && runtime.id === 'binjgb' &&
          (webglUnavailable || !webAssemblyAvailable())
          ? { kind: 'runtime', from: 'emulatorjs', to: 'binjgb', reason: 'browser-capability' }
          : targetPlatform === 'gba' && runtime.id === 'gbajs2' &&
            (webglUnavailable || !webAssemblyAvailable() || !modernRuntimeSyntaxSupported())
            ? { kind: 'runtime', from: 'emulatorjs', to: 'gbajs2', reason: 'browser-capability' }
            : targetPlatform === 'flash' && runtime.id === 'awayfl' && awayflChoice.use
              ? { kind: 'runtime', from: 'ruffle', to: 'awayfl', reason: 'wasm-unavailable' }
              : null
    const initialFallback = rememberedFallback ?? browserRuntimeFallback
    const fallbacks = extra?.fallbacks ?? (initialFallback ? [initialFallback] : undefined)
    // 新旧 melonDS 的即时存档 ABI 不能假定兼容；兼容核心必须用独立档位，
    // 否则自动切换后可能把旧核心的快照写回原档，造成无法恢复的覆盖。
    const coreSaveSlug = targetPlatform === 'psx' && runtime.id === 'emulatorjs' && typeof game === 'string' && baseSaveSlug
      ? psxChdSaveSlug(baseSaveSlug, game)
      : baseSaveSlug
    const saveSlug = coreOverride === NDS_COMPAT_CORE && coreSaveSlug
      ? `${coreSaveSlug}:melonds-compat`
      : coreOverride === NDS_ADAPTIVE_PERFORMANCE_CORE && coreSaveSlug
        ? `${coreSaveSlug}${NDS_ADAPTIVE_PERFORMANCE_SAVE_SUFFIX}`
      : coreOverride === FBNEO_LOWMEM_CORE && coreSaveSlug
        ? fbneoLowmemSaveSlug(coreSaveSlug)
      : coreOverride === FBNEO_WOFCN_CORE && coreSaveSlug
        ? fbneoWofcnSaveSlug(coreSaveSlug)
        : coreSaveSlug
    const plan = loadProgressPlan({
      runtime: runtime.id,
      platform: targetPlatform,
      windowsGuest: runtime.id === 'jsdos' && Boolean(dosSystemUrlRef.current),
      streaming: runtime.id === 'jsdos' && Boolean(dosSockdriveUrlRef.current),
      mameMedia: runtime.id === 'emulatorjs' && targetPlatform === 'arcade' && Boolean(arcadeMameDisksRef.current?.length),
      core: coreOverride ?? coreRef.current,
      localFile: typeof game !== 'string',
    })
    // 在切到 loading 和挂载运行时之前响应开局动作；等核心下载完再切会制造 CLS。
    enterAutoImmersive()
    sessionCounter.current += 1
    const sessionId = sessionCounter.current
    resolvedCoreRef.current = null
    setExplicitPlayableSignal(false)
    const rufflePreference = runtime.id === 'ruffle' && typeof game === 'string'
      ? rufflePreferenceContext(gameSlugRef.current) : null
    const ruffleCompatibility = extra?.ruffleCompatibility ??
      Boolean(rufflePreference && prefersRuffleCompatibility(rufflePreference))
    setSession({ id: sessionId, game, platform: targetPlatform, runtime, saveSlug,
      pspLoadMode: runtime.id === 'ppsspp' ? pspLoadModeRef.current : undefined,
      ...extra, ruffleCompatibility, fallbacks, coreOverride, coreOverridePinned, startupAttemptId, startedAt })
    setNdsPerformanceSuggestion(null)
    const previousNdsPerformanceNotice = ndsPerformanceNoticeRef.current
    ndsPerformanceNoticeRef.current = null
    if (previousNdsPerformanceNotice) {
      setNotice((current) => current === previousNdsPerformanceNotice ? null : current)
    }
    setP2pConnectionFailed(false)
    if ((!extra?.startupAttemptId || extra.recordStartClick) && (!inherited || initialStartupClickPending) && runtime.id !== 'liveview' && startupVisitId) {
      recordStartupEvent(gameSlugRef.current, {
        visitId: startupVisitId,
        attemptId: startupAttemptId,
        event: 'start_click',
        runtime: runtime.id,
        platform: targetPlatform,
        // 轻量壳在真正点击时已保存 startedAt；模块到货后补记事件仍以真实点击为 0 点。
        elapsedMs: 0,
      })
    }
    // 自动重试与换引擎属于同一次开局：保留已显示进度，并由状态机把新一轮映射到剩余区间。
    const carryOver = Boolean(extra?.retryAttempt) || Boolean(extra?.ruledOut?.length) || Boolean(extra?.coreOverride) || Boolean(extra?.forceRomRefresh)
    loadProgress.reset(plan, { carryOver })
    // jsnes 邀请只能由 jsnes 接入；换到其他运行时虽可保住单人游戏，也必须说明邀请房没有加入。
    if (targetPlatform === 'nes' && jsnesNetplay && runtime.id !== 'jsnes') {
      setNotice(fmt(t.player.jsnesInviteNotJoined, { runtime: runtime.name }))
    }
    setStatus('loading')
  }
  // 会话变化时挂载 / 卸载运行时
  useEffect(() => {
    const host = frameRef.current
    if (!session || !host) return
    // 点击期预热和本局共享；会话重试、停止或卸载时撤掉父播放器持有的租约。
    const sessionPrewarm = promotedPrewarmRef.current
    /**
     * 本次挂载对应的会话号。
     *
     * 引擎都是异步初始化的：玩家连着换两个 ROM 时，上一个引擎的回调完全可能在
     * 新会话已经跑起来之后才到。不判断的话，正在玩的画面会被上一个的报错顶掉 ——
     * 表现是「画面突然没了，只剩一条红字，但声音还在响」。
     * 在这里统一挡一道，比在每个适配器里各写一遍 destroyed 判断可靠。
     */
    const mountedId = session.id
    const isCurrent = () => sessionCounter.current === mountedId
    /** 已经进入游戏后再报错属于运行期故障，不能按“加载失败”自动重启，免得吞掉玩家进度。 */
    let ready = false
    let crashed = false
    let startupEnded = false
    let playableConfirmed = false
    let startupInterruptedReported = false
    let romLoadStarted = false
    let romLoadCompleted = false
    let romLoadStreaming = false
    let romLargestObservedObjectBytes = 0
    let romCacheHitReported = false
    let romUnpackStarted = false
    let romUnpackCompleted = false
    const isStreamingDosSession = session.runtime.id === 'jsdos' && Boolean(dosSockdriveUrlRef.current)
    let fallbackTrail = [...(session.fallbacks ?? [])]
    let fallbackStartedReported = false
    let reportedFallbackRoute = ''
    let fallbackFirstFrameReported = false
    let fallbackInteractionReported = false
    let fallbackOutcomeReported = false
    const batchedStartupPhases = new Set<StartupEventName>([
      'rom_load_start', 'rom_load_complete', 'rom_cache_hit',
      'rom_network_start', 'rom_network_first_byte', 'rom_network_complete', 'rom_unpack_start', 'rom_unpack_complete',
      'core_warm_start', 'core_warm_first_byte', 'core_warm_complete', 'core_cache_hit',
      'core_load_start', 'core_load_first_byte', 'core_load_complete', 'runtime_ready',
      'fallback_first_frame', 'fallback_playable',
    ])
    let pendingStartupEvents: StartupEvent[] = []
    let startupBatchTimer: number | undefined
    let playableTimer: number | undefined
    let rufflePreferenceTimer: number | undefined
    const mountedAt = typeof performance !== 'undefined' ? performance.now() : Date.now()
    const startupSlug = gameSlugRef.current
    const flushStartupEvents = (include?: StartupEvent) => {
      if (startupBatchTimer !== undefined) {
        window.clearTimeout(startupBatchTimer)
        startupBatchTimer = undefined
      }
      const events = pendingStartupEvents
      pendingStartupEvents = []
      if (include) events.push(include)
      if (events.length === 1) recordStartupEvent(startupSlug, events[0])
      else if (events.length > 1) recordStartupEvents(startupSlug, events)
    }
    const reportStartup = (event: StartupEventName, detail?: string) => {
      if (!startupVisitId || !startupSlug || session.runtime.id === 'liveview') return
      const payload: StartupEvent = {
        visitId: startupVisitId,
        attemptId: session.startupAttemptId,
        event,
        runtime: session.runtime.id,
        platform: session.platform,
        elapsedMs: Math.max(0, Date.now() - session.startedAt),
        detail,
      }
      if (batchedStartupPhases.has(event)) {
        if (!pendingStartupEvents.some((pending) => pending.event === event)) pendingStartupEvents.push(payload)
        if (startupBatchTimer !== undefined) window.clearTimeout(startupBatchTimer)
        // 慢启动不能一直等首帧才落阶段；正常游戏则会在首帧时和阶段一起发出。
        startupBatchTimer = window.setTimeout(() => flushStartupEvents(), 15_000)
        return
      }
      if ((event === 'download_complete' || event === 'first_frame' || event === 'game_playable') && pendingStartupEvents.length) {
        flushStartupEvents(payload)
        return
      }
      if (event === 'startup_interrupted' && pendingStartupEvents.length) {
        flushStartupEvents(payload)
        return
      }
      if (pendingStartupEvents.length && ['failed', 'timeout', 'slow_start', 'readiness_unobservable', 'recovered', 'runtime_failed'].includes(event)) {
        flushStartupEvents()
      }
      recordStartupEvent(startupSlug, payload)
    }
    const reportFallbackOutcome = (event: 'fallback_started' | 'fallback_first_frame' | 'fallback_playable' | 'fallback_failed') => {
      if (!fallbackTrail.length || !startupVisitId || !startupSlug || session.runtime.id === 'liveview') return
      const detail = fallbackTrail
        .map(({ kind, from, to, reason }) => `${kind}:${from}>${to}:${reason}`)
        .join(';')
      if (event === 'fallback_started') {
        if (!shouldReportFallbackRoute(reportedFallbackRoute, detail)) return
        fallbackStartedReported = true
        reportedFallbackRoute = detail
      } else if (event === 'fallback_first_frame') {
        if (!fallbackStartedReported || fallbackFirstFrameReported) return
        fallbackFirstFrameReported = true
      } else {
        if (!fallbackStartedReported || fallbackOutcomeReported) return
        fallbackOutcomeReported = true
      }
      reportStartup(event, detail)
    }
    const reportFallbackInteraction = () => {
      if (!fallbackStartedReported || !fallbackTrail.length || fallbackInteractionReported) return
      fallbackInteractionReported = true
      reportStartup('fallback_interaction')
    }
    fallbackInteractionSignalRef.current = reportFallbackInteraction
    reportFallbackOutcome('fallback_started')
    const reportPlayerFailure = (reason: string) => {
      const event = playerFailureEvent(playableConfirmed, reason)
      if (event === 'runtime_failed') {
        // 游戏已经可玩，运行中断流 / 崩溃仍留诊断，不能再写启动失败或兜底失败。
        reportStartup(event, reason)
        return
      }
      startupEnded = true
      stopStartupWatchdog()
      reportFallbackOutcome('fallback_failed')
      reportStartup(event, reason)
    }
    let readinessState: 'unknown' | 'observable' | 'unobservable' = session.runtime.id === 'html5' ? 'unknown' : 'observable'
    let startupTimedOut = false
    let lastStartupActivityAt = Date.now()
    let startupWatchdog: VisibilityTimeout | null = null
    let slowTimer: VisibilityTimeout | null = null
    let slowStartupReported = false
    // 慢启动 / 超时诊断包要看得出「还在下载」还是「下载完卡在启动」，见 startupProgressTrace.ts
    const progressTrace = createStartupProgressTrace(session.startedAt)
    const stopProgressSnapshot = registerDiagnosticSnapshot(() => (isCurrent() && !ready ? progressTrace.snapshot() : null))
    const reportStartupInterrupted = () => {
      if (!isCurrent() || startupEnded || startupInterruptedReported || !startupVisitId || !startupSlug ||
        session.runtime.id === 'liveview' || countedPlayAttemptRef.current === session.startupAttemptId) return
      startupInterruptedReported = true
      reportStartup('startup_interrupted', progressTrace.phaseNote() || '页面离开时本局尚未可玩')
    }
    const onStartupPageHide = (event: PageTransitionEvent) => {
      // BFCache 只是暂存页面，返回后启动仍会继续，不能记成玩家放弃。
      if (!event.persisted) reportStartupInterrupted()
    }
    window.addEventListener('pagehide', onStartupPageHide)
    const stopSlowStartupTimer = () => {
      slowTimer?.dispose()
      slowTimer = null
    }
    const armSlowStartupTimer = () => {
      if (!isCurrent() || ready || startupEnded || slowStartupReported || readinessState !== 'observable' || slowTimer) return
      // 慢启动诊断与启动看门狗使用相同口径，只累计玩家看得见页面的时间。
      slowTimer = createVisibilityTimeout(STARTUP_SLOW_MS, () => {
        slowTimer = null
        if (!isCurrent() || ready || startupEnded || slowStartupReported || readinessState !== 'observable') return
        slowStartupReported = true
        reportStartup('slow_start', `前台累计等待 game_playable 已超过 ${STARTUP_SLOW_MS / 1000} 秒${progressTrace.phaseNote()}`)
      })
    }
    const stopStartupWatchdog = () => {
      startupWatchdog?.dispose()
      startupWatchdog = null
      stopSlowStartupTimer()
    }
    const armStartupWatchdog = () => {
      if (!isCurrent() || ready || crashed || startupEnded || startupTimedOut) {
        stopStartupWatchdog()
        return
      }
      if (!startupWatchdog) {
        startupWatchdog = createVisibilityTimeout(STARTUP_TIMEOUT_MS, () => {
          startupWatchdog = null
          if (!isCurrent() || ready || crashed || startupEnded || startupTimedOut) return
          startupTimedOut = true
          if (readinessState === 'unobservable') {
            reportStartup('readiness_unobservable', '跨域 HTML5 页面无法由父页面确认游戏是否已就绪')
          } else {
            // 看门狗只证明这段时间没有进度，不证明启动已终止；慢设备 / 弱网可能稍后仍成功。
            // 兜底路线暂留「未确认」，最终错误才记失败，避免同一次启动被同时算成成功和失败。
            reportStartup('timeout', '连续 120 秒没有启动进度或可玩信号')
          }
        })
      } else {
        // visibilityTimeout 会暂停后台时间，并丢弃已排队的旧回调；有新进度时才重新给足时限。
        startupWatchdog.reset()
      }
    }
    const noteStartupActivity = () => {
      const now = Date.now()
      // 进度流可能每帧回调；每秒最多重置一次 watchdog，避免下载期间反复创建/清除定时器。
      if (now - lastStartupActivityAt < 1_000) return
      lastStartupActivityAt = now
      armStartupWatchdog()
    }
    const markRomLoadStarted = () => {
      if (!isCurrent() || isStreamingDosSession || romLoadStarted) return
      romLoadStarted = true
      noteStartupActivity()
      reportStartup('rom_load_start')
    }
    const confirmPlayable = () => {
      if (!isCurrent() || crashed || session.runtime.id === 'liveview') return
      playableConfirmed = true
      startupEnded = true
      stopStartupWatchdog()
      if (countedPlayAttemptRef.current === session.startupAttemptId) return
      countedPlayAttemptRef.current = session.startupAttemptId
      // 只有运行时确认已经可玩才算兜底成功；首帧单独统计，避免黑屏后偶然闪帧被算作恢复。
      reportFallbackOutcome('fallback_playable')
      reportStartup('game_playable')
      if (gameSlugRef.current && sessionCountsAsPlayed(session)) {
        recordPlay(gameSlugRef.current)
        // 从直播退出后自己开局，仍需补进「曾经玩过」；看直播本身不计数。
        if (liveInviteRef.current) {
          // 最近游玩写入不是开局前置条件；按需载入账号操作，避免每个模拟器平台都静态依赖整份 auth chunk。
          const slug = gameSlugRef.current
          void import('@/services/auth')
            .then(({ recordRecent }) => recordRecent(slug))
            .catch(() => {})
        }
      }
    }
    armStartupWatchdog()
    armSlowStartupTimer()
    let handle: RuntimeHandle | null = null
    let mountCancelled = false
    void (async () => {
      try {
        diagLog('stage', 'info', `${session.runtime.id} 运行时模块加载开始`)
        noteStartupActivity()
        let mount: Awaited<ReturnType<typeof loadMountOf>>
        try {
          mount = await loadMountOf(session.runtime.id)
        } catch (error) {
          if (lazyFailure(error)) {
            stopStartupWatchdog()
            stopProgressSnapshot()
            window.clearTimeout(playableTimer)
            setRuntimeModuleError(error instanceof Error ? error : new Error(String(error)))
            return
          }
          throw error
        }
        if (mountCancelled || !isCurrent()) return
        diagLog('stage', 'info', `${session.runtime.id} 运行时模块加载完成`)
        noteStartupActivity()
        // 街机的 BIOS 映射由页面异步读取；玩家很快点击开局时，同步查表可能还没拿到
        // bios:pgm 等系统包地址，FBNeo 随后只会报一个看似 ROM 损坏的 required 文件错误。
        // 已确认无需 BIOS 的 romset 不等这张表，避免给 CPS 等游戏增加启动延迟。
        const needsArcadeBiosMap = session.runtime.id === 'emulatorjs' &&
          session.platform === 'arcade' &&
          (!arcadeNoBiosRef.current || Boolean(arcadeBiosRef.current))
        if (needsArcadeBiosMap) {
          diagLog('stage', 'info', '开局前确认街机 BIOS 绑定表')
          const biosMap = await resolvePlatformBiosForStartup('arcade')
          if (mountCancelled || !isCurrent()) return
          noteStartupActivity()
          if (!biosMap.mapLoaded) {
            diagLog('adapter', 'warn', '街机 BIOS 绑定表仍未读取成功；本次开局将保留当前可用的 BIOS 地址')
          } else {
            const biosName = arcadeBiosRef.current?.trim().toLowerCase()
            if (biosName) {
              // 平台级 arcade 槽若已绑定同名 neogeo.zip，EJS_biosUrl 就能提供它；预检必须复用注入规划，免得把有效覆盖报成缺失。
              const biosPlan = planBiosFiles(platformBiosUrlSync('arcade'), {
                name: biosName,
                url: biosSetUrlSync(biosName),
              })
              if (biosPlan.warning) diagLog('adapter', 'warn', biosPlan.warning)
            }
          }
        }
        handle = mount(host, {
      platform: session.platform,
      game: session.game,
      pspLoadMode: session.pspLoadMode,
      romLang: typeof session.game === 'string' ? romLangRef.current : undefined,
      gameName: gameNameRef.current,
      // 按游戏覆盖核心 / 平台级 BIOS：都用 ref 读当前值，
      // 放进 effect 依赖会让「BIOS 异步到货」把正在跑的游戏重启一遍
      core: session.coreOverride ?? coreRef.current,
      onCoreResolved: (resolvedCore, saveSuffix, manualFallbackAllowed) => {
        if (!isCurrent()) return
        const priorReport = resolvedCoreRef.current
        resolvedCoreRef.current = {
          sessionId: session.id,
          core: resolvedCore,
          manualFallbackAllowed: manualFallbackAllowed === false ||
            (priorReport?.sessionId === session.id && priorReport.manualFallbackAllowed === false)
            ? false
            : undefined,
        }
        setSession((current) => current?.id === session.id ? {
          ...current,
          coreOverride: resolvedCore,
          saveSlug: saveSuffix && current.saveSlug ? fbneoWofcnSaveSlug(current.saveSlug) : current.saveSlug,
          manualCoreFallbackAllowed: manualFallbackAllowed === false ? false : current.manualCoreFallbackAllowed,
        } : current)
      },
      forceRomRefresh: session.forceRomRefresh,
      romRefreshed: session.romRefreshed,
      ruffleCompatibility: session.ruffleCompatibility,
      mouseCapture: shouldCaptureMouse(session.platform, genresRef.current),
      arcadeRomData: arcadeRomDataRef.current,
      arcadeMameDisks: arcadeMameDisksRef.current?.map((disk) => ({
        ...disk,
        url: romUrlForKey(disk.key),
      })).filter((disk) => Boolean(disk.url)),
      /*
        这个 ROM 要哪个 BIOS 系统包，以及它绑在哪。

        名字在这里定死（后台填的 / 识别出来的），地址**同步**查一次绑定表 ——
        「玩本地 ROM」页和详情页的差别在这儿：详情页的 biosUrl 是父组件按平台算好传下来的，
        而系统包这一层没有父组件参与，挂载这一刻查到什么就是什么（绑定表早在进页面时拉好了）。

        查不到地址也照样把名字传下去：适配器会打一条明确的日志，比核心那句
        「missing files」好查得多。那个 URL 要等核心去找，我们不能替它猜。
      */
      biosSet: arcadeBiosRef.current
        ? { name: arcadeBiosRef.current.trim().toLowerCase(), url: biosSetUrlSync(arcadeBiosRef.current.trim().toLowerCase()) }
        : undefined,
      // 只对官方远端 ROM 成立：玩家自己拖进来的包可能是任何 romset（包括 Neo Geo）。
      arcadeNoBios: Boolean(arcadeNoBiosRef.current && session.platform === 'arcade' && typeof session.game === 'string'),
      // 后台配的 DIP 开关（原样传；认哪一项、取值是什么都由适配器从核心选项表里当场定）
      arcadeDip: arcadeDipRef.current,
      arcadeButtons: arcadeButtonsRef.current,
      flashControls: flashControlsRef.current,
      dosExecutable: dosExecutableRef.current,
      dosStartupCommands: dosStartupCommandsRef.current,
      dosBackend: dosBackendRef.current,
      // 本地页没有后台开关，按镜像扩展名选择启动方式；线上游戏仍使用后台配置。
      dosPc98: Boolean(dosPc98Ref.current || (session.platform === 'dos' && typeof session.game !== 'string' && isPc98DiskFileName(session.game.name))),
      dosSystemUrl: dosSystemUrlRef.current,
      dosSockdriveUrl: dosSockdriveUrlRef.current,
      dosExtras: dosExtrasRef.current,
      dosWindowsVersion: dosWindowsVersionRef.current,
      dosLaunchDelay: dosLaunchDelayRef.current,
      dosboxConfig: dosboxConfigRef.current,
      /**
       * BIOS 按**本次会话真正的平台**取，父组件传下来的只作首选。
       *
       * 「玩本地 ROM」页的平台是拖进文件才识别出来的（detect -> onPlatformChange），
       * 父组件那边的 biosUrl 还停留在识别前的默认平台上；等它算出新值，
       * 引擎已经挂载完了，而这里刻意不会为了 BIOS 迟到去重启游戏。
       * 所以再按 session.platform 同步兜一次 —— 缓存早在进页面时就拉好了。
       */
      biosUrl: biosUrlRef.current || platformBiosUrlSync(session.platform),
      // 存档按 slug 归档。玩家自己拖进来的 ROM 不能用页面的 slug ——
      // 那会把他那份存档写到本页官方 ROM 的档位上（见 saveSlugOf）
      gameSlug: saveSlugOf(session),
      catalogSlug: session.platform === 'flash' && typeof session.game === 'string' ? gameSlugRef.current : undefined,
      netplay: session.netplay,
      cloud: session.cloud,
      live: session.live,
      // 调试模式：开启后让适配器把引擎日志级别拉满，并把各阶段诊断暴露到界面
      debug: debugRef.current,
      // 有些引擎要等核心起来才知道自己支持什么，这里允许它后补
      onCaps: (next) => {
        if (!isCurrent()) return
        // 有些适配器会在启动的多个阶段重复报告能力；相同集合保留旧引用，不让空更新重渲染整棵播放器。
        const snapshot = new Set(next)
        setCaps((current) => sameRuntimeCaps(current, snapshot) ? current : snapshot)
      },
      onGeometry: (next) => {
        if (!isCurrent()) return
        const snapshot = { width: next.width, height: next.height }
        setGeometry((current) => {
          const geometry = session.live ? stableLiveGeometry(current, snapshot) : snapshot
          return sameRuntimeGeometry(current, geometry) ? current : geometry
        })
      },
      onScreenLayout: (next) => {
        if (!isCurrent()) return
        const snapshot = { key: next.key, current: next.current, values: [...next.values] }
        setScreenLayout((current) => sameRuntimeScreenLayout(current, snapshot) ? current : snapshot)
      },
      /**
       * Flash 游戏在线存档会话状态。AGI2 登录后可原地启用，不必重启游戏；
       * 每次挂载都会报一次，所以换局时不会留着上一局的到期时间。
       */
      onFlashSaveSession: (expiresAt, mode, refreshed) => {
        if (!isCurrent()) return
        setFlashSaveExpiry(expiresAt)
        if (mode === 'unavailable') setNotice(t.player.flashSaveSessionUnavailable)
        else if (mode === 'authenticated' && refreshed === true) setNotice(t.player.flashSaveEnabled)
        else if (mode === 'authenticated' && refreshed === false) setNotice(t.player.flashSaveLoginRequired)
        else if (mode === 'guest' && refreshed === true) setNotice(null)
      },
      /**
       * 桥只在游客真正点了「在线存档 / 登录」时上报，不在开局时拦路。
       * AGI2 会在登录成功后尝试原地更新短期会话；只有兼容路径失败时才提示重新进入，
       * 绝不偷偷重开游戏，以免丢掉玩家当前进度。
       */
      onFlashSaveLoginRequired: () => {
        if (!isCurrent()) return
        setNotice(t.player.flashSaveLoginRequired)
        // 浏览器全屏只会渲染全屏元素的子树，全局登录框留在页面根部时会被完全遮住。
        // 先请求退出全屏再打开弹窗；即使浏览器拒绝退出，也不能吞掉玩家的登录意图。
        if (document.fullscreenElement) void document.exitFullscreen().catch(() => {})
        openAuthModal()
      },
      onSaveRequested: () => {
        if (!isCurrent()) return
        setSaveRequest((current) => current + 1)
      },
      onHtml5AutoSaveRestore: async (localSave) => {
        const saveGameSlug = saveSlugOf(session)
        if (!saveGameSlug || session.runtime.id !== 'html5' || !['plants-vs-zombies', 'gamblers-table', 'undertale'].includes(saveGameSlug) ||
          getSaveTarget() !== 'cloud' || !cloudSavesEnabled()) {
          return { enabled: false, data: null }
        }
        if (localSave?.pausedByUserChoice) {
          const reason = '你上次选择了本地存档；云端自动同步已暂停，请在存档面板加载云端存档或手动云端保存后恢复'
          if (isCurrent()) setNotice(fmt(t.player.tools.saveCloudFailed, { msg: reason }))
          return { enabled: false, data: null, paused: true, reason }
        }
        if ((localSave?.byteLength ?? 0) > MAX_CLOUD_SAVE_BYTES) {
          const reason = `本机游戏存档超过云端单份 ${cloudSaveLimitLabel()} 上限；已保留本机进度并暂停自动上传`
          if (isCurrent()) setNotice(fmt(t.player.tools.saveCloudFailed, { msg: reason }))
          return { enabled: false, data: null, paused: true, reason }
        }
        try {
          const result = await prepareCloudSaveAutoSync('html5', saveGameSlug, 0)
          // 云端主动删除后，旧浏览器的本地副本仍可游玩。自动上传会把旧档复活，须让玩家手动决定。
          if (result.revision?.startsWith('deleted:') && (localSave?.byteLength ?? 0) > 0) {
            if (isCurrent()) setNotice(fmt(t.player.tools.saveCloudFailed, { msg: '云端存档已删除，本地进度已保留，请在存档面板手动处理' }))
            return { ...result, paused: true, reason: 'conflict' }
          }
          if (result.paused && isCurrent()) {
            const reason = result.reason === 'conflict'
              ? '云存档在另一台设备上已有更新；本地进度已保留，请在存档面板手动处理'
              : '云存档同步受限（' + (result.reason || 'blocked') + '）；本地进度已保留'
            setNotice(fmt(t.player.tools.saveCloudFailed, { msg: reason }))
          }
          return result
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          if (isCurrent()) setNotice(fmt(t.player.tools.saveCloudFailed, { msg: reason }))
          return { enabled: false, data: null, paused: true, reason }
        }
      },
      onHtml5AutoSaveSnapshot: async (data, revision) => {
        const saveGameSlug = saveSlugOf(session)
        /*
          不看 isCurrent()：换局 / 拆播放器时适配器会请旧 iframe 交最后一份快照，那一刻会话代次已经前进；
          这份快照属于被拆掉的那一局（session 是闭包里的旧会话、slug 下面还会核对），丢掉就是丢进度。
          只有提示文字要看 isCurrent()，免得盖到新一局的界面上。
        */
        if (!saveGameSlug || session.runtime.id !== 'html5' || !['plants-vs-zombies', 'gamblers-table', 'undertale'].includes(saveGameSlug) ||
          getSaveTarget() !== 'cloud' || !cloudSavesEnabled()) {
          return { status: 'disabled' }
        }
        try {
          const result = await pushSave(
            'html5',
            saveGameSlug,
            data,
            0,
            'cloud',
            {
              core: 'html5-bridge',
              format: saveGameSlug === 'undertale'
                ? '8bitgo-undertale-opfs-v1'
                : saveGameSlug === 'gamblers-table' ? '8bitgo-gamblers-table-idbfs-v1' : 'pvzsave.zip',
            },
            { automatic: true, expectedCloudRevision: revision },
          )
          if (result.where === 'cloud' && !result.cloudFailed) return { status: 'saved', revision: result.revision }
          if (result.blocked === 'conflict') {
            const reason = result.error || '云存档在另一台设备上已有更新；本地进度已保留'
            if (isCurrent()) setNotice(fmt(t.player.tools.saveCloudFailed, { msg: reason }))
            return { status: 'conflict' }
          }
          if (result.blocked) {
            if (isCurrent()) setNotice(fmt(t.player.tools.saveCloudFailed, { msg: result.error || result.blocked }))
            return { status: 'blocked' }
          }
          if (result.ok && result.where === 'local' && result.cloudFailed) {
            if (isCurrent()) setNotice(fmt(t.player.tools.saveCloudFailed, { msg: result.error || '网络暂不可用，已加入待同步队列' }))
            return { status: 'queued' }
          }
          if (isCurrent()) setNotice(fmt(t.player.tools.saveCloudFailed, { msg: result.error || '存档无法写入' }))
          return { status: 'failed' }
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          if (isCurrent()) setNotice(fmt(t.player.tools.saveCloudFailed, { msg: reason }))
          return { status: 'failed' }
        }
      },
      onIframeLoaded: () => {
        if (!isCurrent()) return
        noteStartupActivity()
        reportStartup('iframe_loaded')
        // HTML5 的脚本/WASM由子页面自己下载，父层看不到字节；document load 是这一路唯一的资源边界。
        reportStartup('download_complete')
      },
      onSurfaceReady: () => {
        if (!isCurrent()) return
        noteStartupActivity()
        // iframe 壳已显示就撤掉外层遮罩，但不设 ready、不计游玩；后续仍等真正的 game_playable。
        setLoadRatio(null)
        setStatus('running')
      },
      onReadinessVisibilityChange: (observable) => {
        if (!isCurrent()) return
        readinessState = observable ? 'observable' : 'unobservable'
        if (!observable) {
          // HTML5 的慢启动统计要求可判断 playable；跨源又没有 ready bridge 时不能制造慢启动假数据。
          stopSlowStartupTimer()
        } else {
          // 可观测性恢复后重新累计前台观察窗口，不把未知阶段算成启动停滞。
          armSlowStartupTimer()
        }
      },
      onFirstInteraction: () => {
        if (!isCurrent()) return
        noteStartupActivity()
        reportStartup('first_interaction')
      },
      onStageInteraction: () => {
        if (!isCurrent()) return
        reportFallbackInteraction()
      },
      onProgress: (next) => {
        if (!isCurrent()) return
        noteStartupActivity()
        if (next.phase === 'rom') {
          const total = Number(next.total)
          if (Number.isSafeInteger(total) && total > romLargestObservedObjectBytes) romLargestObservedObjectBytes = total
        }
        if (next.phase === 'rom' && next.romCacheHit && !romCacheHitReported) {
          romCacheHitReported = true
          reportStartup('rom_cache_hit', `rom-size:${startupRomSizeBucket(romLargestObservedObjectBytes)}`)
        }
        if (next.detail === 'rom-pack-unpack-start' && !romUnpackStarted) {
          romUnpackStarted = true
          reportStartup('rom_unpack_start')
        } else if (next.detail === 'rom-pack-unpack-complete' && !romUnpackCompleted) {
          romUnpackCompleted = true
          reportStartup('rom_unpack_complete')
        }
        const isRomPackProgress = next.detail?.startsWith('rom-pack') ?? false
        // Sockdrive 不整包下载 ROM；适配器在系统镜像和热点都就绪后发的 rom=100% 只是启动占位，不能倒写成“刚开始下载”。
        if (next.phase === 'rom' && !isStreamingDosSession) {
          markRomLoadStarted()
          romLoadStreaming ||= Boolean(next.streaming)
          const hasByteCompletion = Number.isFinite(next.total) && Number(next.total) > 0 &&
            Number.isFinite(next.loaded) && Number(next.loaded) >= Number(next.total)
          const hasRatioCompletion = Number.isFinite(next.ratio) && Number(next.ratio) >= 1
          if (!romLoadStreaming && !next.streaming && !isRomPackProgress && !romLoadCompleted && (hasByteCompletion || hasRatioCompletion)) {
            romLoadCompleted = true
            reportStartup('rom_load_complete')
          }
        } else if (next.phase === 'starting' && !isRomPackProgress && romLoadStarted && !romLoadStreaming && !romLoadCompleted) {
          // 8BG ROM 进入逐块解包时 ratio 已是 1；等引擎确认资源齐全后才结束 ROM 阶段。
          romLoadCompleted = true
          reportStartup('rom_load_complete')
        }
        progressTrace.accept(next)
        loadProgress.updateDiscSize(next, DISC_NOTICE_BYTES)
        loadProgress.accept(next)
        if (
          session.runtime.id !== 'html5' &&
          (next.phase === 'starting' || (next.phase === 'rom' && !next.streaming && Boolean(next.total) && Number(next.loaded) >= Number(next.total)))
        ) {
          reportStartup('download_complete')
        }
        // accept() 会在真实进度跑满阶段时推进状态机；此处只负责记录开局漏斗事件。
      },
      onRomLoadStart: markRomLoadStarted,
      onRomNetworkStage: (stage, route, cache) => {
        if (stage === 'start') reportStartup('rom_network_start')
        else if (stage === 'first-byte') reportStartup('rom_network_first_byte')
        else reportStartup(
          'rom_network_complete',
          `rom-size:${startupRomSizeBucket(romLargestObservedObjectBytes)}|route:${route ?? 'unknown'}|cf-cache:${cache?.cloudflare ?? 'unknown'}|edge-cache:${cache?.worker ?? 'unknown'}|eo-cache:${cache?.edgeOne ?? 'unknown'}`,
        )
      },
      // EmulatorJS 的阶段文字变化 / 内部网络活动不会总带来新的字节进度；这些活动仍应刷新外层启动超时。
      onStartupActivity: () => {
        if (!isCurrent()) return
        noteStartupActivity()
      },
      onCoreWarmEvent: (event, coreKey) => {
        if (!isCurrent() || mountCancelled) return
        const result = observeEjsCoreWarmEvent(
          coreWarmObservationRef.current,
          session.startupAttemptId,
          coreKey,
          event,
        )
        coreWarmObservationRef.current = result.observation
        if (result.metric) reportStartup(result.metric, coreKey)
      },
      onCoreLoadEvent: (event, coreKey, route) => {
        if (!isCurrent() || mountCancelled) return
        const result = observeEjsCoreLoadEvent(
          coreLoadObservationRef.current,
          session.startupAttemptId,
          coreKey,
          event,
        )
        coreLoadObservationRef.current = result.observation
        if (result.metric) {
          // 只在开始事件附带低基数线路类别；不把核心 URL、主机名或路径写入遥测。
          const detail = result.metric === 'core_load_start' && route ? `${coreKey}|${route}` : coreKey
          reportStartup(result.metric, detail)
        }
      },
      onReady: () => {
        if (!isCurrent() || ready) return
        ready = true
        // 元数据就绪后仍可能立刻崩溃；稳定运行一小段时间才记住兼容核心。
        if (session.runtime.id === 'ruffle' && session.ruffleCompatibility && session.retryAttempt &&
            typeof session.game === 'string') {
          const preference = rufflePreferenceContext(gameSlugRef.current)
          if (preference) rufflePreferenceTimer = window.setTimeout(() => {
            if (isCurrent() && !crashed && playableConfirmed) rememberRuffleCompatibility(preference)
          }, 5_000)
        }
        setExplicitPlayableSignal(true)
        if (
          session.platform === 'nds' && session.runtime.id === 'emulatorjs' &&
          session.coreOverride === NDS_ADAPTIVE_PERFORMANCE_CORE &&
          rememberedNdsPerformanceCore(session.game)
        ) {
          clearRememberedNdsPerformanceCore(session.game)
          setNotice(t.player.ndsPerformanceCoreStarted)
        }
        // 调试：运行时挂载成功、ROM 已被核心读取 —— 这两步都过了，卡点就在「出首帧」之后了
        if (debugRef.current) {
          setDiag((d) => d.map((e) => (e.stage === 'launch' ? { ...e, status: 'ok', detail: '运行时已挂载' } : e)))
          setDiag((d) => d.map((e) => (e.stage === 'content' ? { ...e, status: 'ok', detail: 'ROM 已被核心读取' } : e)))
        }
        stopStartupWatchdog()
        // 拿不到完整下载阶段的运行时在这里兜底；同一事件客户端与数据库都会去重。
        reportStartup('download_complete')
        const resolvedEjsCore = session.runtime.id === 'emulatorjs'
          ? coreResolvedForSession(resolvedCoreRef.current, session.id, session.coreOverride ?? coreRef.current)
          : undefined
        reportStartup('runtime_ready', resolvedEjsCore ? emulatorJsCoreDataFile(resolvedEjsCore) : undefined)
        // 新版 melonDS 会在 onReady 之后才 trap；立即计数会把白屏误报成可玩。
        // 留一个短观察窗，崩溃时清掉；兼容核心接棒后再确认这次开局。
        if (session.platform === 'nds' && session.runtime.id === 'emulatorjs' &&
          emulatorJsCoreFileFor(session.coreOverride ?? coreRef.current ?? 'nds') === 'melondsds') {
          playableTimer = window.setTimeout(confirmPlayable, 5_000)
        } else {
          confirmPlayable()
        }
        const elapsed = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - mountedAt)
        // 详细对象仍只留在本机控制台；上面的第一方漏斗只上传阶段、耗时和运行时，不碰 ROM 地址 / UA / IP。
        // 排查“街机慢还是 Ruffle 慢”时因此有统一口径，也没有接入任何第三方分析脚本。
        console.info('[8bitgo/runtime-metric]', { runtime: session.runtime.id, platform: session.platform, readyMs: elapsed })
        setLoadRatio(null)
        setStatus('running')
      },
      onStart: () => {
        if (!isCurrent()) return
        // 调试：核心已经产出首帧，游戏真的跑起来了
        if (debugRef.current) setDiag((d) => [...d, { stage: 'engine', label: '引擎出首帧', status: 'ok', detail: '游戏已开始运行' }])
        reportStartup('first_frame')
        reportFallbackOutcome('fallback_first_frame')
      },
      onNdsPerformanceIssue: (fps, reason) => {
        if (!isCurrent() || session.platform !== 'nds') return
        if (reason === 'no-live-option') {
          setNdsPerformanceSuggestion({ fps: Math.round(fps), game: session.game })
        } else {
          const message = fmt(t.player.ndsPerformanceExhausted, { fps: String(Math.round(fps)) })
          ndsPerformanceNoticeRef.current = message
          setNotice(message)
        }
      },
      onNdsPerformanceRecovered: () => {
        if (!isCurrent() || session.platform !== 'nds') return
        setNdsPerformanceSuggestion(null)
        const message = ndsPerformanceNoticeRef.current
        ndsPerformanceNoticeRef.current = null
        if (message) setNotice((current) => current === message ? null : current)
      },
      onNdsPerformanceApplied: (frameskip) => {
        if (!isCurrent() || session.platform !== 'nds') return
        setNotice(fmt(t.player.ndsFrameskipApplied, { value: frameskip }))
      },
      /*
        引擎说「这份 ROM 得换个人跑」（目前只有 jsnes 会说：格式 / 板型能力不兼容）。

        和 onError 分开处理，因为该做的事正好相反：onError 会原样自动重试几次，
        而这里重试一万次也一样，得换引擎。ROM 字节已经在 IndexedDB 缓存里，换了不重下。
      */
      onUnsupported: (reason: string) => {
        if (!isCurrent()) return
        // 已经跑起来了就不管了：这时候换引擎等于把玩家的进度扔掉，而游戏明明在跑
        if (ready) return
        const ruledOut = [...(session.ruledOut ?? []), session.runtime.id]
        const gbaEmulatorJsUnavailable = session.platform === 'gba' &&
          (webglUnavailable || !webAssemblyAvailable() || !modernRuntimeSyntaxSupported())
        // NES / GBA 的 EmulatorJS 需要 WebGL，GBA 还需要 WebAssembly 与新版语法。
        // 纯 JS 核心拒绝 ROM 后若 EJS 条件不满足，就不把玩家切回注定失败的引擎。
        const next = runtimesFor(session.platform).find((r) =>
          canAutoFallbackRuntime(session.platform, extOf(session.game), r, ruledOut) &&
          !(session.platform === 'nes' && webglUnavailable && r.id === 'emulatorjs') &&
          !(gbaEmulatorJsUnavailable && r.id === 'emulatorjs'),
        )
        console.warn(
          `[8bitgo/runtime] ${session.runtime.id} 跑不了这份 ROM（${reason}）` +
            (next ? `，换 ${next.id} 重来` : '，而且没有别的引擎可用了'),
        )
        if (!next) {
          // 调试：引擎明确说「这份 ROM 我跑不了」（如 jsnes 不支持该 mapper / submapper）→ 模拟器不支持
          if (debugRef.current) {
            setDiagCause('runtime')
            setDiag((d) => d.map((e) => (e.stage === 'launch' ? { ...e, status: 'fail', detail: reason } : e)))
            setEngineLines(handle?.engineLog?.() ?? [])
          }
          reportPlayerFailure(reason)
          rememberFailedLaunch(session, 'runtime')
          endSession()
          setError(session.platform === 'nes' && webglUnavailable ? t.runtime.ejsWebglUnavailable : reason)
          setStatus('error')
          return
        }
        setError(null)
        setNotice(fmt(t.player.runtimeFellBack, { runtime: next.name }))
        begin(session.game, session.platform, next, {
          fallbacks: [...fallbackTrail, { kind: 'runtime', from: session.runtime.id, to: next.id, reason: 'unsupported-rom' }],
          ruledOut,
          totalRetries: session.totalRetries,
          romRefreshed: session.romRefreshed || session.forceRomRefresh,
          manualTriedCores: session.manualTriedCores,
          startupAttemptId: session.startupAttemptId,
          startedAt: session.startedAt,
        })
      },
      onCoreCrash: (crashedCore: string, reason: string) => {
        if (!isCurrent()) return
        crashed = true
        window.clearTimeout(playableTimer)
        const gbaRomTrap = !ready && session.platform === 'gba' && session.runtime.id === 'emulatorjs' &&
          /table index is out of bounds/i.test(reason) && typeof session.game === 'string' &&
          isRomPackUrl(session.game) && !session.forceRomRefresh && !session.romRefreshed && canRestartInPlace(session)
        if (gbaRomTrap) {
          // 普通重试会再次使用同一份已解包 ROM；这类现场之后曾在新访问重下 ROM 后恢复，因此清缓存并重取一次。
          console.warn(`[8bitgo/gba] ${crashedCore} 启动时发生 WASM table trap，刷新 8BG ROM 后重开一次：${reason}`)
          setError(null)
          // 保留本局的核心覆盖 / 已排除引擎：只是重取 ROM，不能顺手把兜底核心换回默认核心
          begin(session.game, session.platform, session.runtime, {
            retryAttempt: (session.retryAttempt ?? 0) + 1,
            totalRetries: (session.totalRetries ?? 0) + 1,
            coreOverride: session.coreOverride,
            coreOverridePinned: session.coreOverridePinned,
            fallbacks: fallbackTrail,
            ruledOut: session.ruledOut,
            // 只有这一次重开真的丢缓存重下；romRefreshed 跟着后续重开走，防止再刷第二次
            forceRomRefresh: true,
            romRefreshed: true,
            manualTriedCores: session.manualTriedCores,
            startupAttemptId: session.startupAttemptId,
            startedAt: session.startedAt,
          })
          return
        }
        const nextCore = session.platform === 'nds' && session.runtime.id === 'emulatorjs'
          ? ndsCrashFallbackCore(crashedCore, canRestartInPlace(session), Boolean(session.coreOverridePinned))
          : null
        if (nextCore === NDS_COMPAT_CORE) {
          // 当前 WASM 已经 trap，继续留在“运行中”只会是一张不会再更新的白屏。
          // 同一份 ROM 的旧 melonDS 兼容核心已实测能播放片头；换核心只重建本机引擎，
          // 不改游戏的默认核心，也不会在旧核心再次失败时来回循环。
          console.warn(`[8bitgo/nds] ${crashedCore} WASM 崩溃，切换兼容核心：${reason}`)
          // 裸 Aborted() 没有说明是新版核心缺陷还是内存分配失败；旧核心也可能同样失败，不能把它记成 ROM 的长期核心偏好。
          if (shouldRememberNdsCoreFailure(reason)) rememberNdsCoreFailure(session.game)
          setError(null)
          setNotice(t.player.ndsCoreFellBack)
          // 换核心给新核心一次原地重试（retryAttempt 清零），但总预算跟着这次开局走
          begin(session.game, session.platform, session.runtime, {
            coreOverride: nextCore,
            fallbacks: [...fallbackTrail, { kind: 'core', from: crashedCore, to: nextCore, reason: 'wasm-crash' }],
            totalRetries: session.totalRetries,
            ruledOut: session.ruledOut,
            romRefreshed: session.romRefreshed || session.forceRomRefresh,
            manualTriedCores: session.manualTriedCores,
            startupAttemptId: session.startupAttemptId,
            startedAt: session.startedAt,
          })
          return
        }
        // 备用核心也崩溃、或联机会话不能擅自重建时，明确结束失败状态，不能假装还在玩。
        if (debugRef.current) setEngineLines(handle?.engineLog?.() ?? [])
        /*
          已经出过画面再崩（2026-11-21《黄金太阳》mGBA，开局 96 秒出画面、913 秒报 Aborted(undefined)）不是启动失败：
          原样上报会和「核心起不来」混成同一组，AI 分诊还可能据此给能正常开局的游戏换核心。保留上报（中途崩溃也要看得见），
          已可玩后用运行中故障事件上报，保留现场并与启动失败分开。
        */
        reportPlayerFailure(playableConfirmed ? `运行中崩溃（已出画面）：${reason}` : reason)
        rememberFailedLaunch(session, 'core', crashedCore)
        endSession()
        setError(session.platform === 'nds'
          ? fmt(t.player.ndsCoreFailed, { reason })
          : fmt(t.runtime.ejsEngineError, { msg: reason }))
        setStatus('error')
      },
      /*
        默认 FBNeo 起步要一整块 128 MiB，32 位 / 地址空间吃紧的浏览器给不出来（fbneoLowmem.ts）。
        原地重试同一个核心、换线路、换 ROM 都是同一个错误；换起步 72 MiB 的低内存核心重开一次。
      */
      onOutOfMemory: (failedCore: string, reason: string) => {
        if (!isCurrent() || ready) return false
        const restartable = canRestartInPlace(session) && !session.coreOverridePinned
        const fbneoCore = session.runtime.id === 'emulatorjs'
          ? fbneoMemoryFallbackCore(session.platform, failedCore, restartable)
          : null
        // PS1 默认 PCSX 起步写死 512 MiB（psxLowmem.ts）；实例化才报内存不足时引擎已加载，只能重挂换低内存版
        const psxCore = !fbneoCore && session.runtime.id === 'emulatorjs'
          ? psxMemoryFallbackCore(session.platform, failedCore, restartable)
          : null
        const nextCore = fbneoCore ?? psxCore
        if (!nextCore) return false
        console.warn(`[8bitgo/${session.platform}] ${failedCore} 分配不出 WASM 内存，改用 ${nextCore} 重开：${reason}`)
        if (fbneoCore) rememberFbneoMemoryFailure()
        else rememberPsxMemoryFailure()
        setError(null)
        // 同 NDS 换核心：retryAttempt 清零，totalRetries 保留
        begin(session.game, session.platform, session.runtime, {
          coreOverride: nextCore,
          fallbacks: [...fallbackTrail, { kind: 'core', from: failedCore, to: nextCore, reason: 'out-of-memory' }],
          totalRetries: session.totalRetries,
          ruledOut: session.ruledOut,
          romRefreshed: session.romRefreshed || session.forceRomRefresh,
          manualTriedCores: session.manualTriedCores,
          startupAttemptId: session.startupAttemptId,
          startedAt: session.startedAt,
        })
        return true
      },
      /*
        引擎加载前的分配预检给不出默认 PCSX 的 512 MiB 时，本局原地换低内存版：ROM 已经下好、解好，
        重挂会让内存下载模式下的玩家把几百 MB 再下一遍。存档档位相同，所以不必换会话（psxLowmem.ts）。
      */
      inPlaceMemoryFallback: (failedCore: string) => {
        if (!isCurrent() || ready || session.runtime.id !== 'emulatorjs') return null
        const nextCore = psxMemoryFallbackCore(session.platform, failedCore, canRestartInPlace(session) && !session.coreOverridePinned)
        if (!nextCore) return null
        console.warn(`[8bitgo/psx] ${failedCore} 起步内存预检失败，本局改用 ${nextCore}`)
        fallbackTrail = [...fallbackTrail, { kind: 'core', from: failedCore, to: nextCore, reason: 'preflight-memory-limit' }]
        reportFallbackOutcome('fallback_started')
        rememberPsxMemoryFailure()
        return nextCore
      },
      onSaveWarning: (message) => {
        if (isCurrent()) setNotice(message)
      },
      onError: (message: string, errorScope?: 'runtime' | 'content' | 'config' | 'deterministic' | 'network') => {
        if (!isCurrent()) return
        window.clearTimeout(rufflePreferenceTimer)
        const attempt = session.retryAttempt ?? 0
        // 同一局第一次遇到 Sockdrive 资源错误时，钉到另一条同对象线路；直接更新 ref，确保同步发起的原地重试也拿到新 URL。
        if (session.runtime.id === 'jsdos' && dosSockdriveUrlRef.current && attempt === 0 &&
            (errorScope === 'network' || errorScope === 'content' || errorScope === 'deterministic')) {
          const nextUrl = failoverSockdriveUrl(dosSockdriveUrlRef.current)
          if (nextUrl !== dosSockdriveUrlRef.current) {
            dosSockdriveUrlRef.current = nextUrl
            setSockdriveRouteRevision((revision) => revision + 1)
          }
        }
        // 信令层偶尔只给空错误；直播又不会自动重挂，空串会让错误状态只剩黑框。
        // 同时把具体原因留在本机控制台，光有 failedMs 无法区分「房间已散」和「网络没通」。
        const failureReason = session.runtime.id === 'liveview' ? message.trim() || t.runtime.liveTimeout : message
        if (!ready) {
          const elapsed = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - mountedAt)
          console.warn('[8bitgo/runtime-metric]', {
            runtime: session.runtime.id,
            platform: session.platform,
            failedMs: elapsed,
            ...(session.runtime.id === 'liveview' ? { reason: failureReason } : {}),
          })
        }
        const cloud = session.cloud

        // 只重试普通的本机加载。联机、云游戏和直播都带外部会话状态，擅自重建会造成重复房间；
        // 游戏已经运行后再出错也不能重启，否则玩家这一局的进度会直接丢掉。
        //
        // ⚠️ 「哪些会话不能重挂」和读档那边是**同一个**判断，所以共用 canRestartInPlace ——
        // 以前这里手写了一遍，两份分叉的表现只会在联机时出现，而且不报错。
        /*
          网络层失败（下载器的重试和备用线路都用完）只许切同语言槽的备用源：换别的语言走同一条网络，
          只会把整条语言链逐个白下一遍（AGENTS §2.35）。父层的 failover 按 scope 收窄候选。
        */
        const canFailoverRom = () =>
          !ready &&
          (errorScope === 'content' || errorScope === 'network' || errorScope === 'deterministic') &&
          typeof session.game === 'string' &&
          canRestartInPlace(session) &&
          Boolean(onRomLoadFailed?.(message, errorScope === 'network' ? 'network' : 'content'))

        /*
          运行时基础设施故障（例如 Ruffle 播放壳没有初始化）与 ROM 无关。旧逻辑在同一份
          引擎故障上先重试，再把英语、中文等候选 ROM 挨个判坏：一次 iframe 竞态最终放大成
          二十多次启动和整条语言链误切。runtime 仍保留一次原地重试用于网络抖动，但绝不污染
          ROM 失败集；只有适配器明确标成 content / deterministic（可换任意候选）或 network（只换同语言备用源）
          时才允许 failover，不带 scope 的错误一律不换 ROM。
        */

        // 完整性/密钥/codec 错误是确定性的，同一个包再下载一次不会变好。直接切数据库里保留的
        // 旧 ROM 备用地址，避免迁移期玩家先白等一轮自动重试。
        const deterministicPackFailure = isDeterministicStartupFailure(errorScope, message)
        if (deterministicPackFailure && canFailoverRom()) {
          restartAfterRomFailureRef.current = true
          endSession()
          setError(null)
          setStatus('idle')
          return
        }
        // 后台配置错误 / 必然失败的包：原地重来一遍只会让玩家再等一轮（mame-current 还要重新解压编译 242MB）。
        // CheerpJ 的 runtime 错误也不重试：同一个官方 CDN / 浏览器环境再走一遍只会重复数分钟等待。
        const retryUseless = errorScope === 'config' || errorScope === 'deterministic' ||
          (session.runtime.id === 'j2me' && errorScope === 'runtime')
        const totalRetries = session.totalRetries ?? 0
        const ruffleWasmFailure = session.runtime.id === 'ruffle' && shouldRetryRuffleWithCompatibility(
          message, navigator.userAgent, navigator.platform, navigator.maxTouchPoints,
        )
        if (!ready && ruffleWasmFailure && session.ruffleCompatibility && typeof session.game === 'string') {
          // 已记住的兼容核心也失败时撤销偏好，留一次机会让默认核心恢复。
          const preference = rufflePreferenceContext(gameSlugRef.current)
          if (preference) forgetRuffleCompatibility(preference)
        }
        if (!ready && !retryUseless && canRestartInPlace(session) && attempt < AUTO_RETRY_LIMIT &&
            totalRetries < AUTO_RETRY_TOTAL_LIMIT) {
          setError(null)
          // 原地重试沿用本局上下文：已排除的引擎、核心覆盖、GBA 已强制刷新过 ROM（防同一坏输入循环重下）
          begin(session.game, session.platform, session.runtime, {
            retryAttempt: attempt + 1,
            // WebView 可能通过能力探针却无法初始化增强核心；新播放框改走自带的兼容核心。
            ruffleCompatibility: ruffleWasmFailure ? !session.ruffleCompatibility : session.ruffleCompatibility,
            totalRetries: totalRetries + 1,
            coreOverride: session.coreOverride,
            coreOverridePinned: session.coreOverridePinned,
            fallbacks: fallbackTrail,
            ruledOut: session.ruledOut,
            romRefreshed: session.romRefreshed || session.forceRomRefresh,
            manualTriedCores: session.manualTriedCores,
            startupAttemptId: session.startupAttemptId,
            startedAt: session.startedAt,
          })
          return
        }

        /*
          内容错误（坏包、404、格式不对）原地重试一次后仍失败，就交给父层试下一个 ROM 候选（含其它语言）；
          这是有意的：另一种语言的包可能是好的。网络层失败（scope 'network'）同样先原地重试，
          但 failover 只切同语言的备用源，不再拿别的语言重下 —— 网络不通时换内容修不好（AGENTS §2.35）。
          runtime / config 不进这里（见 canFailoverRom）。
        */
        if (canFailoverRom()) {
          restartAfterRomFailureRef.current = true
          endSession()
          setError(null)
          setStatus('idle')
          return
        }

        // 出错后必须把会话拆掉：否则运行时会在隐藏的挂载点里继续活着
        endSession()

        // 云端自己开房没开成（服务器满了 / 连不上），而这游戏本来就能在浏览器里跑：
        // 直接退回本地运行，别让人因为服务器容量问题玩不了。
        const fb = localFallbackRef.current
        if (cloud && !cloud.roomId && !cloudPlayedRef.current && fb.url && fb.runtime) {
          setMode('local')
          setError(null)
          setNotice(fmt(t.player.cloudFellBack, { msg: message }))
          begin(fb.url, platform.id, fb.runtime, {
            fallbacks: [...fallbackTrail, { kind: 'runtime', from: session.runtime.id, to: fb.runtime.id, reason: 'cloud-room-unavailable' }],
            startupAttemptId: session.startupAttemptId,
            startedAt: session.startedAt,
          })
          return
        }

        // 调试：按 scope 归因，并标记启动阶段失败，让人一眼看出是「文件坏」还是「引擎/环境」问题
        if (debugRef.current) {
          const cause: DiagCause =
            errorScope === 'content' ? 'rom' : errorScope === 'runtime' ? 'runtime' : 'other'
          setDiagCause(cause)
          setDiag((d) => d.map((e) => (e.stage === 'launch' || e.stage === 'content' ? { ...e, status: 'fail', detail: failureReason } : e)))
          // 出错时立刻把引擎日志定格：再往下 endSession 会拆掉 iframe，轮询就停了
          setEngineLines(handle?.engineLog?.() ?? [])
        }
        /*
          低内存核心也分配不出 WASM 内存：换一个干净的文档重开一次（整页导航带 ?autoplay=1）。
          旧文档里的引擎 iframe、ROM 副本、编译产物随之释放，被占碎的地址空间有机会腾出来
          （memoryRecovery.ts）。每款游戏十分钟内只自动做一次，第二次照常报错；只在详情页做。
        */
        // WebGL 上下文一建好就丢（html5 适配器）同样要靠释放旧页面的显存，走同一条恢复路径
        const webglContextLost = failureReason === t.runtime.webglContextLost
        if (!ready && (webglContextLost || isMemoryPressureMessage(failureReason)) && typeof window !== 'undefined') {
          const target = cleanPageRetryUrl(window.location.href)
          if (target && takeCleanPageRetry(gameSlug ?? '')) {
            reportPlayerFailure(`${failureReason}（换干净页面重开一次）`)
            setError(null)
            setNotice(webglContextLost ? t.runtime.webglCleanRetry : t.runtime.memoryCleanRetry)
            setStatus('loading')
            // 让启动漏斗的 keepalive 请求先发出去
            window.setTimeout(() => window.location.assign(target), 300)
            return
          }
        }
        setError(failureReason)
        const recoveryCause: FailedLaunchContext['recoveryCause'] =
          isMemoryPressureMessage(failureReason) ? 'core' : errorScope ?? 'runtime'
        rememberFailedLaunch(session, recoveryCause)
        reportPlayerFailure(failureReason)
        setStatus('error')
      },
        })
      } catch (error) {
        if (mountCancelled || !isCurrent()) return
        stopStartupWatchdog()
        stopProgressSnapshot()
        window.clearTimeout(playableTimer)
        const message = error instanceof Error ? error.message : String(error)
        diagLog('stage', 'error', `${session.runtime.id} 运行时模块加载或挂载失败`, error)
        /*
          运行时模块本身在大陆加速入口上超时（2026-11-21 #2756 / #2758）：chunk 按相对引用方解析，
          同一个文档里重试永远还走 EdgeOne，只有带 __assets=origin 整页重载才换得掉线路（§2.39）。
          已经是主站资源那一份就不再跳，照常报错，不会循环。
        */
        if (isRuntimeModuleTimeout(error) && (error as { assetsOnCnEdge?: boolean }).assetsOnCnEdge && !onOriginAssetsPage() && typeof window !== 'undefined') {
          reportPlayerFailure(`${message}（改用主站资源整页重开）`)
          setError(null)
          setNotice(t.runtime.originAssetsRetry)
          setStatus('loading')
          window.setTimeout(() => window.location.replace(originAssetsUrl(window.location)), 300)
          return
        }
        reportPlayerFailure(message)
        rememberFailedLaunch(session)
        if (typeof session.game === 'string' && importFailureNeedsDocumentReload(error) && failedLaunchRef.current) {
          failedLaunchRef.current = { ...failedLaunchRef.current, requiresDocumentReload: true }
        }
        setError(message)
        setStatus('error')
        return
      }
      if (!handle || mountCancelled || !isCurrent()) {
        handle?.destroy()
        return
      }
      setHandle(handle)
      setCaps(new Set(handle.caps))
      /*
        几何和布局都是**这一局**的属性，换游戏/换引擎必须清掉。
        不清的话下一局开头会拿上一局的比例去定容器：从 NDS 换到红白机，
        那个 2:3 的竖框会一直挂到新引擎报出几何为止（而红白机根本不报）。
      */
      setGeometry(null)
      setScreenLayout(null)
    })()
    return () => {
      reportStartupInterrupted()
      if (fallbackInteractionSignalRef.current === reportFallbackInteraction) fallbackInteractionSignalRef.current = null
      window.removeEventListener('pagehide', onStartupPageHide)
      mountCancelled = true
      stopStartupWatchdog()
      stopProgressSnapshot()
      flushStartupEvents()
      window.clearTimeout(playableTimer)
      window.clearTimeout(rufflePreferenceTimer)
      setHandle(null)
      setCaps(new Set())
      setGeometry(null)
      setScreenLayout(null)
      // 这里在 React 的卸载阶段：某个运行时收尾抛错会让整页崩到兜底页，只记录、不外抛
      try {
        handle?.destroy()
      } catch (error) {
        console.error('[player] 关闭运行时出错', error)
      }
      if (sessionPrewarm && promotedPrewarmRef.current === sessionPrewarm) {
        sessionPrewarm.abort()
        promotedPrewarmRef.current = null
      }
    }
  // 同一会话只会在适配器按 ROM CRC 确认专用核心后补写 coreOverride / saveSlug；
  // 这时不能拆掉正在启动的 iframe。真正换局仍会分配新 id 并重新挂载。
  }, [session?.id])

  // 云端联机期间向本站后端心跳（P2P 不需要：信令服务器本来就知道房间）
  useEffect(() => {
    if (!session?.cloud || !roomId || !gameSlug) return
    return keepAlive({
      roomId,
      gameSlug,
      // 服务器分的座位号（onPlayerIndex -> slotIndex），不是我们本地猜的那个：
      // 两个人同时点同一条邀请链接会猜到同一个空位，房间列表里就出现两个人占一格
      playerIndex: slotIndex,
      host: !session.cloud.roomId,
    })
  }, [session, roomId, gameSlug, slotIndex])

  /**
   * 在 P2P 房间里时盯着房间状态：
   *   - 房主掉线且服务器选中了我 → 取存档、接手，游戏接着跑
   *   - 房间已经换了房主 → 跟到新房间
   *   - 房间没了 → 提示这局结束
   * 服务器保留 60 秒宽限期，2.5 秒一轮足够。
   */
  useEffect(() => {
    if (!netplayActive || !roomId || status === 'error') return
    const watchedRoomId = roomId
    /**
     * ⚠️ 房主不订阅这条。
     *
     * 这个 effect 是给**访客**等房主用的：房主掉线了要么接手、要么跟去新房间、要么散场。
     * 而房主自己的游戏是跑在他本机的引擎里的，房间在服务器上什么样都不影响他能不能玩。
     * 之前没分这一档，于是 `!room` 那一支会把房主**自己正在玩的这一局**拆掉，
     * 红字告诉他「房主已离开」—— 他就是房主。同一文件里 onHostLeft 早就特意分了
     * （`if (!join)` 只提示不报错），这里漏了。
     */
    if (isHost) return
    let stopped = false
    /** 只由 cleanup 写。`stopped` 被接手逻辑当业务标志用了，两者必须分开 */
    let cancelled = false
    let claimRequest: AbortController | null = null
    let claimRetryTimer = 0
    const retryClaim = () => {
      if (claimRetryTimer || cancelled) return
      claimRetryTimer = window.setTimeout(() => {
        claimRetryTimer = 0
        if (cancelled) return
        stopped = false
        void tick()
      }, 2000)
    }
    /**
     * 房间「查不到」不等于房间「没了」。
     *
     * SSE 的 room-gone 再用 HTTP 404 确认一次；网络抖动 / 502 会由
     * probeNetplayRoom 标成 unreachable，绝不当成散场。
     */
    let missCount = 0
    /** 处理一次房间快照（首次 fetch 与后续 SSE 推送共用同一段逻辑） */
    const handle = async (room: NetplayRoom | null) => {
      if (stopped || cancelled) return
      if (!room) {
        missCount += 1
        if (missCount < 2) {
          // 第一次可能只是网络抖了一下，隔 2.5 秒再问一遍再下结论
          window.setTimeout(() => {
            if (!stopped && !cancelled) void tick()
          }, 2500)
          return
        }
        // 房间彻底消失（宽限期内没人接手）
        endSession()
        setStatus('error')
        setError(t.player.hostLeft)
        return
      }
      missCount = 0
      if (room.migratedTo && room.migratedTo !== roomId) {
        setNotice(t.player.hostChanged)
        startP2p(room.migratedTo)
        return
      }
      if (room.awaitingHost && !room.claimed && room.nextHostUserId && room.nextHostUserId === myIdRef.current && !claimTokenRef.current) {
        stopped = true
        setNotice(t.player.takingOver)
        // 先认领再重挂引擎：重挂会断掉旧连接，不先认领的话服务器看到唯一的访客断了
        // 就把房间散掉（老邀请链接跟着死）；多人房则 8 秒后轮给下一位，两个人抢着接
        const request = new AbortController()
        claimRequest = request
        const claim = await claimRoom(roomId, roomTokenRef.current, { signal: request.signal })
        // ⚠️ 认领和取存档加起来可能要十几秒（存档快照几 MB）。这期间玩家完全可能已经
        // 点了「离开房间」或者切了 ROM 语言 —— 再把他硬拽回一个他刚明确退出的房间，
        // 等于当着他的面把新开的那一局黑屏重启。cancelled 只由 cleanup 写，可信。
        if (cancelled) {
          request.abort()
          if (claimRequest === request) claimRequest = null
          return
        }
        if (!claim) {
          if (claimRequest === request) claimRequest = null
          // SSE 可能在 stopped 期间收到并丢弃了唯一一条更新；失败后必须主动重查，
          // 否则候选人会永远停在「正在接手」，尤其是服务端已认领但响应包丢失时。
          retryClaim()
          return
        }
        claimTokenRef.current = claim
        const state = room.hasState
          ? await downloadState(roomId, claim, { signal: request.signal })
          : null
        if (claimRequest === request) claimRequest = null
        if (cancelled) return
        if (room.hasState && (!state || state.byteLength === 0)) {
          // 不能把「取存档失败」降级成空进度开新房；那会在几秒后上传初始状态，
          // 覆盖服务端唯一留存的旧进度。清掉本地令牌后等服务端认领窗口结束，
          // 不能趁窗口仍有效立刻重试下载大存档；窗口结束后才按新一轮候选重新接手。
          setNotice(t.player.takeoverStateFailed)
          claimTokenRef.current = ''
          stopped = false
          return
        }
        startP2p(undefined, { from: roomId, state })
      }
    }

    async function tick() {
      const result = await probeNetplayRoom(watchedRoomId)
      if (result.kind === 'unreachable') return
      await handle(result.kind === 'room' ? result.room : null)
    }
    // 首次立刻对一次，之后交给 SSE 推送（服务端有变化才发）。
    // 以前是每 2.5 秒轮询一次自己的房间，纯粹为了等「房主掉线」这个几乎不发生的事件；
    // 换成推送之后平时零请求，房主一掉线也是立刻知道，接手更快。
    void tick()
    const stop = watchNetplayRoom(roomId, {
      onRoom: (room) => {
        if (stopped) return
        void handle(room)
      },
      onGone: () => {
        if (stopped || cancelled) return
        // 和上面同一个道理：SSE 说「没了」也可能只是这条链路自己断了，再确认一次
        void handle(null)
      },
    })
    return () => {
      stopped = true
      cancelled = true
      claimRequest?.abort()
      claimRequest = null
      if (claimRetryTimer) window.clearTimeout(claimRetryTimer)
      stop()
    }
  }, [session, netplayActive, roomId, status, isHost])

  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 2000)
    return () => window.clearTimeout(timer)
  }, [copied])

  /**
   * P2P：开房间（join 为空）、加入房间，或接手别人掉线后的房间（带 initialState）。
   */
  const startP2p = (
    join?: string,
    takeOver?: { from: string; state: Uint8Array | null },
    asRole: RoomRole = 'player',
  ) => {
    if (!gameSlug || !romUrl) return
    /**
     * 这一轮联机对应的会话号。
     *
     * ⚠️ netplay 的回调（onRoom / onHostLeft / …）是在**挂载 effect 之外**定义的，
     * 那道 `isCurrent()` 总闸管不到它们。而 onHostLeft 里还挂着一次房间查询，
     * 慢网上要几秒才落地 —— 这几秒里玩家完全可能已经点了「离开房间」、自己开了单机局。
     * 没有守卫的话，那个迟到的 promise 会把他**正在玩的另一局**拆掉重挂成联机访客，
     * 或者直接 endSession() + 红字「房主已离开」。begin() 之后会话号就是它。
     */
    const p2pGen = sessionCounter.current + 1
    const p2pStale = () => sessionCounter.current !== p2pGen
    setError(null)
    if (!takeOver) setNotice(null)
    setRoomId(join ?? null)
    setPlayers(1)
    setRole(asRole)
    setIsHost(!join)
    roleSwitchRef.current = null
    setSeatAsks([])
    setSeatAskingUntil(0)
    migrateFromRef.current = takeOver?.from ?? ''
    migrateToRef.current = ''
    if (!takeOver) claimTokenRef.current = ''
    // 上个房间的令牌对新房间没用；清掉，免得 /migrate 拿着旧令牌去证明新房间是我开的
    roomTokenRef.current = ''
    setRoomChatToken('')
    /**
     * 接手的最后一步：新房间号（轮询到 extra.sessionid）和新房间的令牌（room-token 事件）
     * 谁先到说不准 —— 房间号往往在服务器 ack 之前就能看到。两样齐了才发 /migrate。
     */
    let migrationInFlight = false
    let migrationStartedAt = 0
    const tryMigrate = () => {
      if (p2pStale() || migrationInFlight) return
      const from = migrateFromRef.current
      const to = migrateToRef.current
      const claim = claimTokenRef.current
      const tk = roomTokenRef.current
      if (!from || !to || !claim || !tk || from === to) return
      if (!migrationStartedAt) migrationStartedAt = Date.now()
      migrationInFlight = true
      void migrateRoom(from, to, claim, tk).then((okDone) => {
        migrationInFlight = false
        if (p2pStale()) return
        if (okDone) {
          migrateFromRef.current = ''
          claimTokenRef.current = ''
          setNotice(t.player.tookOver)
          refreshNetplayRooms()
          return
        }
        // /migrate 是接手的最后一跳：一次 502 或断网就丢掉两张令牌的话，
        // 新房仍在玩，旧邀请链接却会在认领窗口结束时死掉。窗口内继续试，
        // 会话号一变（玩家主动离房 / 换游戏）就自动停止，不能把旧局接进新局。
        if (Date.now() - migrationStartedAt < 45_000) {
          window.setTimeout(tryMigrate, 2000)
        } else {
          setNotice(t.player.matchFailed)
          refreshNetplayRooms()
        }
      })
    }
    begin(romUrl, platform.id, emulatorJsMeta, {
      netplay: {
        gameId: gameIdFor(gameSlug),
        roomName: gameName,
        playerName: playerName(),
        maxPlayers: slots,
        mode: join ? 'join' : 'host',
        role: asRole,
        onSpectatorControl: (fn) => (roleSwitchRef.current = fn),
        onSeatEvent: (e) => {
          if (!p2pStale()) seatEventRef.current(e)
        },
        roomId: join,
        initialState: takeOver?.state ?? undefined,
        onIdentity: (id) => (myIdRef.current = id),
        onConnectionFailed: (message) => {
          if (p2pStale()) return
          // 游戏画面已经正常运行；仅退出失败的联机尝试，保留本地游玩与当前进度。
          setP2pConnectionFailed(true)
          setRoomId(null)
          setPlayers(1)
          setRole('player')
          setIsHost(false)
          setHosting(false)
          setMatchBusy(false)
          roomTokenRef.current = ''
          claimTokenRef.current = ''
          migrateFromRef.current = ''
          migrateToRef.current = ''
          setRoomChatToken('')
          setError(null)
          setNotice(message)
          refreshNetplayRooms()
        },
        onToken: (tk) => {
          if (p2pStale()) return
          roomTokenRef.current = tk
          setRoomChatToken(tk)
          tryMigrate()
          if (autoSeatRef.current && join) {
            autoSeatRef.current = false
            void askForSeat(join, tk)
          }
        },
        onRoom: (id, host) => {
          if (p2pStale()) return
          setRoomId(id)
          setIsHost(host)
          rejoinedRef.current = false
          // 接手房主之后自然就不是观众了
          if (host) setRole('player')
          // 接手成功：把新房间和旧房间接上，老邀请链接才能继续用
          if (host && migrateFromRef.current) {
            migrateToRef.current = id
            tryMigrate()
          }
          refreshNetplayRooms()
        },
        onPlayers: (n) => {
          if (p2pStale()) return
          setPlayers(n)
        },
        onHostLeft: () => {
          if (p2pStale()) return
          /**
           * 信令断了，引擎已经自己退了房。分三种情况：
           *   我是房主   → 服务器那边开始换房主，游戏在我这儿还在跑。不报错，只提示一句
           *   房间还在   → 多半是我自己的网抖了一下，自动重进一次（EmulatorJS 不会自己重连）
           *   房间没了 / 正在换房主 / 已经重进过 → 这局对我来说结束了
           */
          // join 为空 = 这是接手后开的房，我是房主（别读 isHost：闭包里的是过期值）
          if (!join) {
            setNotice(t.player.hostLinkLost)
            setRoomId(null)
            return
          }
          const wanted = join ?? ''
          const lostAt = Date.now()
          const checkRoom = async () => {
            const result = await probeNetplayRoom(wanted)
            // 这几秒里玩家可能已经退出去开了别的局 —— 那这条迟到的消息与他无关了
            if (p2pStale()) return
            if (result.kind === 'unreachable' && Date.now() - lostAt < 90_000) {
              // Socket 断开和查询 502 往往是同一次网络抖动。等网络恢复再决定是否重进；
              // 一次查不到就拆掉访客的游戏，用户连恢复连接的机会都没有。
              setNotice(t.player.rejoining)
              window.setTimeout(() => void checkRoom(), 2000)
              return
            }
            const room = result.kind === 'room' ? result.room : null
            if (room?.migratedTo && room.migratedTo !== wanted) {
              // 信令断开的同时房主可能已经接完：旧链接仍指向新房，不能把访客当成散场踢掉。
              setNotice(t.player.hostChanged)
              startP2p(room.migratedTo, undefined, asRole)
              return
            }
            if (room?.awaitingHost && Date.now() - lostAt < 90_000) {
              // 我已从旧 socket 成员表里移除，不能认领；等接班人开好房后沿旧链接跟过去。
              setNotice(t.player.hostChanged)
              window.setTimeout(() => void checkRoom(), 2000)
              return
            }
            const alive = room && !room.awaitingHost && !room.migratedTo
            if (alive && !rejoinedRef.current) {
              rejoinedRef.current = true
              setNotice(t.player.rejoining)
              startP2p(wanted, undefined, asRole)
              return
            }
            /**
             * 这局联机对我结束了 —— 但**如果我本来是从直播间点进来的，主播多半还在播**。
             * 他只是点了「结束联机」（closeMatch 之后直播照推，见 LiveControls 的 active），
             * 这时候把人扔到一张「房主已离开」的错误页上是死路：他明明还能接着看。
             * 退回去继续看，比报错有用得多。
             */
            const back = liveReturnRef.current
            if (back) {
              liveReturnRef.current = ''
              setNotice(t.player.backToWatching)
              startWatchLive(back)
              return
            }
            endSession()
            setStatus('error')
            setError(t.player.hostLeft)
          }
          void checkRoom()
        },
      },
    })
  }

  /**
   * 联机匹配：在**正在跑的这一局**上开房，让别人能加进来。
   *
   * 和 startP2p() 的分工：那个是「从头开一局联机的」，会重新挂载引擎；
   * 这个是玩到一半才想联机的路径，重开等于把玩家已经打的进度扔掉，所以走
   * handle.openNetplay() —— 引擎实例不动，只是把 netplay 接上去（见 adapters/emulatorjs.ts）。
   */
  const openMatch = () => {
    if (!gameSlug || !handle?.openNetplay || hosting || matchBusy) return
    setMatchBusy(true)
    setError(null)
    setNotice(null)
    setRoomId(null)
    setPlayers(1)
    setRole('player')
    setIsHost(true)
    roleSwitchRef.current = null
    setSeatAsks([])
    setSeatAskingUntil(0)
    setRoomChatToken('')
    const ok = handle.openNetplay({
      gameId: gameIdFor(gameSlug),
      roomName: gameName,
      playerName: playerName(),
      maxPlayers: slots,
      mode: 'host',
      role: 'player',
      onSpectatorControl: (fn) => (roleSwitchRef.current = fn),
      onSeatEvent: (e) => seatEventRef.current(e),
      onIdentity: (id) => (myIdRef.current = id),
      onToken: (tk) => {
        roomTokenRef.current = tk
        setRoomChatToken(tk)
      },
      onRoom: (id, host) => {
        setRoomId(id)
        setIsHost(host)
        refreshNetplayRooms()
      },
      onPlayers: (n) => setPlayers(n),
      onHostLeft: () => {
        // 信令断了、引擎已经退房。房间在服务器那边开始换房主，游戏在这儿继续自己玩；
        // 界面得跟上，不能挂着一个已经不存在的房间
        setHosting(false)
        setRoomId(null)
        setPlayers(1)
        setNotice(t.player.matchLost)
        refreshNetplayRooms()
      },
    })
    if (!ok) {
      setMatchBusy(false)
      setNotice(t.player.matchFailed)
      setIsHost(false)
      return
    }
    setHosting(true)
    // openNetplay 是同步返回的，但房间号要等 netplay 轮询到才有（约 1 秒）。
    // 按钮一直显示「正在开房…」直到房间号到手，玩家才不会对着一个没有邀请链接的房间发愣。
  }

  /** 其它平台继续保留自己的开房流程；NES/jsnes 房间由直播开关管理。 */
  const openMatchForCurrentRuntime = (): boolean => {
    // GBA 的双打依赖两份本地核心和串口桥；EmulatorJS 的通用房间方法不能代替它。
    // 因此通用“创建联机房间”也必须走 gbajs2-fix 电缆面板。
    if (platform.id === 'gba') {
      setGbaLinkNetplayAutoHost(true)
      setGbaLinkNetplayOpen(true)
      return true
    }
    if (handle?.openNetplay) {
      openMatch()
      return true
    }
    if (platform.id === 'nes' && (session?.runtime.id ?? pageRuntime?.id) === 'jsnes') return false
    if (handle?.openGbaLinkNetplay) {
      setGbaLinkNetplayAutoHost(true)
      setGbaLinkNetplayOpen(true)
      return true
    }
    return false
  }

  /** 房间号到手（或者等太久了）就把「正在开房…」收掉 */
  useEffect(() => {
    if (!matchBusy) return
    if (roomId) {
      setMatchBusy(false)
      return
    }
    const timer = window.setTimeout(() => setMatchBusy(false), 8000)
    return () => window.clearTimeout(timer)
  }, [matchBusy, roomId])

  /**
   * 详情页那个「👥 创建联机房间」按下来了。
   *
   * 它以前是个跳转链接（`to="/games?multiplayer=1"`），点了只是去游戏库筛多人游戏 ——
   * 按钮叫「创建联机房间」，却什么房也不创建。现在它喊一声，由这里真的去开。
   *
   * 游戏还没跑起来的话先跑起来：开房必须在**已经挂载的引擎**上做
   * （openNetplay 的前提），所以记一个「跑起来就开房」的标记，
   * 等 status 变成 running 再补上那一步。
  */
  const wantMatchRef = useRef(false)
  const wantIpxHostRef = useRef(false)
  useEffect(() => {
    if (!wantIpxHostRef.current) return
    // 和普通联机意图一样，启动失败或玩家停掉游戏时作废这次请求，不能污染下一局。
    if (status === 'error' || status === 'idle') {
      wantIpxHostRef.current = false
      return
    }
    if (status !== 'running') return
    wantIpxHostRef.current = false
    setIpxAutoHost(true)
    setIpxPanelOpen(true)
  }, [status, handle])

  // 游戏跑起来了，而且是因为「想开房」才跑的 —— 把那一步补上
  useEffect(() => {
    if (!wantMatchRef.current) return
    /**
     * 开局失败、或者玩家把这一局停了：这一次「想开房」的意图就此作废。
     * 不清的话它会活到下一次开局，在玩家没点任何东西的情况下自己开个房出来。
     */
    if (status === 'error' || status === 'idle') {
      wantMatchRef.current = false
      return
    }
    if (status !== 'running') return
    // 这个引擎 / 平台开不了房：别把标记一直挂着；同时给出反馈，不能再静默吞掉点击。
    wantMatchRef.current = false
    if (!openMatchForCurrentRuntime()) setNotice(t.player.matchFailed)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, handle])

  /** 结束联机，回到一个人玩。游戏不重开，自动开播会接着上（见 LiveControls） */
  const closeMatch = () => {
    if (!hosting) return
    handle?.closeNetplay?.()
    setHosting(false)
    setRoomId(null)
    setPlayers(1)
    setIsHost(false)
    setRole('player')
    roleSwitchRef.current = null
    setRoomChatToken('')
    // 让大厅立刻把房间卡片撤掉，不用等下一轮轮询
    refreshNetplayRooms()
  }

  /** NES/jsnes 房间跟随直播生命周期：开播建房，停播或离开时退房。 */
  useEffect(() => {
    const liveHandle = handle
    if (!liveBroadcastOn || !liveHandle?.openJsnesNetplay || netplayActive || session?.cloud
      || !session || session.platform !== 'nes' || session.runtime.id !== 'jsnes') return

    const openJsnesNetplay = liveHandle.openJsnesNetplay
    if (!hostable || !p2pPlayable(session.platform)) {
      setNotice('当前游戏没有可用的联机房间，直播仍会继续。')
      return
    }
    if (!netplayEnabled()) {
      setNotice('当前未启用联机服务，直播仍会继续。')
      return
    }

    let cancelled = false
    let retryTimer = 0
    let retryCount = 0
    let startRoom = () => {}
    const clearRoom = () => {
      jsnesNetplayRoomRef.current = null
      setJsnesNetplayRoom(null)
    }
    const scheduleRetry = (message: string) => {
      if (cancelled || retryTimer) return
      clearRoom()
      setNotice(`${message}，正在重新开启`)
      const delay = Math.min(30_000, 1_000 * 2 ** Math.min(retryCount++, 5))
      retryTimer = window.setTimeout(() => {
        retryTimer = 0
        startRoom()
      }, delay)
    }
    const onJsnesRoom = (roomId: string, isHost: boolean, linkToken?: string) => {
      if (cancelled) return
      retryCount = 0
      const room = { roomId, isHost, linkToken }
      jsnesNetplayRoomRef.current = room
      setJsnesNetplayRoom(room)
      if (isHost) setNotice(`直播联机已开启：${roomId}`)
    }
    startRoom = () => {
      if (cancelled || jsnesNetplayRoomRef.current?.isHost) return
      if (jsnesNetplayRoomRef.current) {
        liveHandle.closeNetplay?.()
        clearRoom()
      }
      autoLiveNetplayHandleRef.current = liveHandle
      const opened = openJsnesNetplay.call(liveHandle, {
        mode: 'host',
        roomName: gameNameRef.current,
        playerName: playerName(),
        onRoom: onJsnesRoom,
        onHostLeft: () => scheduleRetry('直播联机已断开'),
        onError: (message) => scheduleRetry(`直播联机暂时断开：${message}`),
      })
      if (!opened) scheduleRetry('当前游戏暂时无法创建联机房')
    }

    autoLiveNetplayHandleRef.current = liveHandle
    autoLiveNetplayRestartRef.current = () => scheduleRetry('直播联机已断开')
    startRoom()
    return () => {
      cancelled = true
      window.clearTimeout(retryTimer)
      retryTimer = 0
      autoLiveNetplayRestartRef.current = null
      if (autoLiveNetplayHandleRef.current === liveHandle) {
        autoLiveNetplayHandleRef.current = null
        clearRoom()
        liveHandle.closeNetplay?.()
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveBroadcastOn, handle, netplayActive, session?.cloud, session?.platform, session?.runtime.id, hostable])

  /** 云端：创建房间（join 为空）或加入房间 */
  const startCloud = (join?: string) => {
    if (!gameSlug) return
    setError(null)
    setNotice(null)
    setRoomId(join ?? null)
    setCloudState('connecting')
    const playerIndex = join ? (cloudJoinRoom ? freePlayerIndex(cloudJoinRoom, slots) : Math.min(1, slots - 1)) : 0
    setSlotIndex(playerIndex)
    cloudPlayedRef.current = false
    begin(romUrl ?? '', platform.id, cloudGameMeta, {
      cloud: {
        gameId: gameSlug,
        roomId: join,
        playerIndex,
        onRoom: (id) => setRoomId(id),
        onPlayerIndex: (i) => setSlotIndex(i),
        onState: (s) => {
          if (s === 'playing') cloudPlayedRef.current = true
          setCloudState(s)
        },
      },
    })
  }

  /**
   * 看直播：本机什么都不跑，只收主播推过来的画面和声音。
   * 走的是独立的 liveview 运行时，和联机那两条路互不相干。
   */
  const startWatchLive = useCallback(
    (roomId: string) => {
      enterAutoImmersive()
      setError(null)
      setNotice(null)
      setLiveViewers(0)
      setLiveFrozen(false)
      // 换一间看：上一间的联机房号跟这一间无关，不清的话「加入联机」会指向别人的房间
      setLiveNetplayRoom(null)
      setLiveNetplayKind(null)
      const plan = loadProgressPlan({ runtime: 'liveview', platform: platform.id })
      // 看直播也是一轮新加载：完整重置视觉进度与测速窗口，不能继承上一局的阶段或速度。
      loadProgress.reset(plan)
      sessionCounter.current += 1
      setSession({
        id: sessionCounter.current,
        game: '',
        platform: platform.id,
        runtime: liveViewMeta,
        // 直播不进启动漏斗，但 ActiveSession 保持完整形状，避免后续生命周期出现特殊空值分支。
        startupAttemptId: newStartupId(),
        startedAt: Date.now(),
        live: {
          roomId,
          onViewers: setLiveViewers,
          // 名单和人数分开报：徽章只要那个数，面板要名字（见 LiveWatchPanel）
          onRoster: setLiveRoster,
          onInfo: (info) => {
            setNotice(info.hostName ? `${info.title} · ${info.hostName}` : info.title)
            // 面板要的是干净的名字，不是上面那句拼好的提示
            setLiveHostName(info.hostName ?? null)
            setLiveHostPresence(info.presence)
          },
          onNetplay: (id, kind) => {
            setLiveNetplayRoom(id)
            setLiveNetplayKind(id ? (kind ?? 'emulatorjs') : null)
          },
          onChat: chat.push,
          onFrozen: setLiveFrozen,
          onCoop: (available) => {
            setCoopOffered(available)
            // 主播换了游戏 / 这一局没有 2P 位了：把「等答复」的状态收掉，别一直转
            if (!available) {
              setCoopAsking(false)
              setCoopSeated(false)
            }
          },
          onSeat: (on) => {
            setCoopSeated((was) => {
              // 从「有座」掉到「没座」才提示；一开始就没有的不算
              if (was && !on) setCoopLost(true)
              return on
            })
            setCoopAsking(false)
          },
        },
      })
      setStatus('loading')
    },
    [enterAutoImmersive, platform.id],
  )

  // 观看链接进来就直接开看，不用再点一次。
  // ignoreInvite 是「玩家自己离开过」的闸：没有它的话，看直播时切一次 ROM 语言（reset()）
  // 就会立刻被这个 effect 拉回直播间，出不去
  useEffect(() => {
    if (liveInvite && !ignoreInvite && !session && status === 'idle') startWatchLive(liveInvite)
  }, [liveInvite, ignoreInvite, session, status, startWatchLive])

  const startOnline = () => {
    if (cloudInviteId && cloudOk) return startCloud(cloudInviteId)
    if (inviteId && p2pOk) return startP2p(inviteId, undefined, willWatch ? 'spectator' : 'player')
    if (channel === 'p2p') return startP2p()
    return startCloud()
  }

  const start = useCallback(
    async (
      picked: File | null,
      confirmedPlatform = false,
      clickAttempt?: { startupAttemptId: string; startedAt: number },
    ) => {
      // 自动播放等入口也可能在预检完成前触发；远端 NES ROM 必须等最终运行时选好再挂载。
      if (!picked && !engineReady) return
      // 玩家在语言探测失败后改选本地文件，说明他已经放弃那次自动重开；旧请求日后恢复
      // 也不能突然盖掉正在玩的本地会话。
      if (picked) {
        restartWithLangRef.current = null
        onLocalFileSelected?.()
      }
      const seq = ++startSeqRef.current
      failedLaunchRef.current = null
      const superseded = () => startSeqRef.current !== seq
      setError(null)
      setNotice(null)
      // 每次重开都清空上一次的诊断时间线，免得旧条目误导这次的判断
      setDiag([])
      setDiagCause(null)
      setEngineLines([])

      // 云端 ROM
      if (!picked) {
        /*
          地址还没探到。UI 上走不到这里 —— romChecking 期间主按钮是禁用的，
          探完没找到又会换成「选择本地 ROM」那一路。留着纯粹是兜底。
        */
        if (!romUrl) return
        /*
          有地址、却没有引擎。这一条以前是和上面那句并在一起的裸 return —— 点了
          「开始游戏」什么都不发生，连控制台都不响。

          什么时候会撞上：supported 是 `Boolean(pageRuntime) || onlineOk`，所以只要
          联机可用（平台有 EmulatorJS 核心 + 配了 NETPLAY_URL / CLOUDGAME_URL），
          即使本地引擎不可用（比如 EmulatorJS 没自托管）按钮照样渲染出来；玩家在
          联机提示里点一下「本地运行」切回 local，就到这里了。

          本地选文件那一路（下面 detectRom 之后）早就会 setError(noRuntime)，
          云端这一路一直没有。补齐，两条路说同一句话。
        */
        if (!pageRuntime) {
          // 远端直链 NES 还在探格式 / mapper：不是“没有引擎”，静默等当前 URL 的结果。
          if (!engineReady) return
          setError(fmt(t.player.noRuntime, { platform: platformLabel(t, platform.id, platform.name) }))
          return
        }
        begin(romUrl, platform.id, pageRuntime, clickAttempt ? {
          startupAttemptId: clickAttempt.startupAttemptId,
          startedAt: clickAttempt.startedAt,
          recordStartClick: true,
        } : undefined)
        return
      }

      /*
        本地 `.8bg` 要先还原文件名和内容，再走原有的类型识别/运行时选择。只在各适配器里
        补解密还不够：播放器会先看到外层 `.8bg`，在挂载适配器之前就以“格式不支持”拒绝。
        File 包住 Blob 不会复制整份大 ROM，PS1/NDS 这类文件仍可由后面的 Blob 路径处理。
      */
      const packHead = await picked.slice(0, 4).arrayBuffer()
      if (superseded()) return
      if (isRomPackBytes(packHead)) {
        if (debugRef.current) setDiag((d) => [...d, { stage: '8bg', label: '解密 / 解包 8BG', status: 'skip', detail: '检测到 8BG 加密包，开始解密解压…' }])
        try {
          const unpacked = await unpackRomPackBlob(picked)
          if (superseded()) return
          picked = new File([unpacked.blob], unpacked.name, {
            type: 'application/octet-stream',
            lastModified: picked.lastModified,
          })
          if (debugRef.current) {
            setDiag((d) => d.map((e) => (e.stage === '8bg' ? { ...e, status: 'ok', detail: `已还原为明文 ${unpacked.name}` } : e)))
          }
        } catch (err) {
          if (superseded()) return
          const msg = err instanceof Error ? err.message : '8BG ROM 包无法解开'
          if (debugRef.current) {
            setDiag((d) => d.map((e) => (e.stage === '8bg' ? { ...e, status: 'fail', detail: msg } : e)))
            setDiagCause('rom')
          }
          setError(msg)
          return
        }
      }

      // 本地文件：先嗅探类型，决定运行时
      const detection = await detectRom(picked)
      if (superseded()) return
      if (debugRef.current) {
        setDiag((d) => [...d, {
          stage: 'detect',
          label: '识别平台',
          status: detection.platform ? 'ok' : 'skip',
          detail: detection.platform
            ? `${detection.platform}（置信度 ${detection.confidence}）：${detection.reason}`
            : `${detection.candidates?.length ? `需要确认平台（${detection.candidates.join(' / ')}）` : '未能从文件头 / 扩展名识别平台'}：${detection.reason}`,
        }])
      }
      // 7z 与孤立 CUE 的失败不是「选错平台」：前者没有浏览器解包器，后者缺少本机路径
      // 上的 BIN / 音轨。继续给平台按钮只会把问题伪装成核心启动失败。
      if (detection.unsupported || detection.requiresCompanion) {
        setError(detection.reason)
        return
      }
      let targetPlatform: PlatformId = platform.id
      if (detection.platform && detection.platform !== platform.id && detection.confidence !== 'low') {
        if (onDetectMismatch === 'switch') {
          targetPlatform = detection.platform
          onPlatformChange?.(detection.platform)
          setNotice(describeDetection(detection))
        } else if (!isRomFileAccepted(picked, platform.romExtensions)) {
          // 页面平台不接受这种文件，但识别出了别的平台：直接用识别结果运行
          targetPlatform = detection.platform
          setNotice(fmt(t.player.detectUse, { reason: describeDetection(detection) }))
        } else {
          setNotice(
            fmt(t.player.detectKeep, {
              reason: describeDetection(detection),
              platform: platformLabel(t, platform.id, platform.name),
            }),
          )
        }
      }

      /*
        「低置信度」不是「按当前平台凑合跑」。本地页初始平台是 NES，而且 NES 接受 .zip：
        旧逻辑下一个装着 .chd / .cue 的压缩包会绕过 badFormat，直接送进 NES 核心，
        用户只看到一次莫名其妙的加载失败。跨平台盘容器也同理。

        用户从本页的候选按钮确认过后才允许继续；这时刻意跳过扩展名白名单，因为一些
        老机器 dump 会用 .rom / .bin 这种泛后缀，用户已经明确提供了真正的平台。
      */
      const needsPlatformConfirmation = !confirmedPlatform && onDetectMismatch === 'switch' &&
        (!detection.platform || detection.confidence === 'low')
      if (needsPlatformConfirmation) {
        if (onDetectFailed?.(picked, detection)) return
        setError(detection.reason)
        return
      }
      if (!confirmedPlatform && !isRomFileAccepted(picked, platform.romExtensions)) {
        // 没识别出平台，当前平台也不接受这个文件。先问页面要不要接管
        // （玩本地 ROM 页会弹出手动选择），页面不接管才报默认错误。
        if (onDetectFailed?.(picked, detection)) return
        setError(
          fmt(t.player.badFormat, {
            platform: platformLabel(t, platform.id, platform.name),
            exts: platform.romExtensions.join(t.player.extSep),
          }),
        )
        return
      }

      /*
        街机改版包必须在**已经识别出 arcade 之后**再查指纹。

        本地页以前默认是 NES，这一步却在 detectRom 之前按当前页面平台判断；拖进来的
        街机汉化包虽然后来识别成 arcade，RomData 与正确 zip 名已经错过，最终必然报
        Romset is unknown。把它放到 targetPlatform 之后，自动切平台与手工确认两条路都
        能拿到同一份加载方案。
      */
      if (targetPlatform === 'arcade') {
        let matched: ArcadeHackMatch | null
        try {
          matched = await matchLocalArcadeHack(picked)
        } catch (error) {
          if (superseded()) return
          setLocalRomData(undefined)
          const reason = error instanceof Error ? error.message : String(error)
          setError(fmt(t.runtime.ejsArcadeRomInvalid, { name: reason }))
          return
        }
        if (superseded()) return
        if (matched) picked = matched.file
        if (matched?.hack?.romData) {
          setLocalRomData(matched.hack.romData)
          setNotice(fmt(t.player.arcadeHackFound, { title: matched.hack.title, driver: matched.hack.driver }))
        } else {
          // 普通包或没有方案的改版都不能带着上一局的 dat 继续开，避免串包。
          setLocalRomData(undefined)
          if (matched?.hack) {
            setError(fmt(t.player.arcadeHackNoPlan, { title: matched.hack.title }))
            return
          }
        }
      }

      // 按「平台 + 文件扩展名」选引擎：.swf 走 Ruffle；NES 则按 iNES 格式与 mapper 能力决定。
      // 带 ?jsnesp2p= 进来的本地 ROM 同样要钉在 jsnes 上，才能进 jsnes 联机房
      // 本地文件头已在手，顺手用前 16 字节预判：只有 jsnes 真正支持的 iNES mapper 才走它；
      // UNIF / FDS / 其它未知格式和不支持的 mapper 直接走 EmulatorJS，不先做一次必败尝试。
      const nesHead = targetPlatform === 'nes' ? await picked.slice(0, 16).arrayBuffer() : null
      if (superseded()) return
      const localJsnesCompatible: boolean | undefined = nesHead ? jsnesCanRun(nesHead, picked.size) : undefined
      const runtime = resolveRuntime({
        platform: targetPlatform,
        ext: extOf(picked),
        jsnesNetplay,
        gbaLinkNetplay,
        jsnesCompatible: localJsnesCompatible,
        // 本地 ROM 不以详情页 slug 作为验证依据；只有显式调试参数能强制它走 AwayFL。
        flashAwayfl: targetPlatform === 'flash' && awayflForcedByUrl(),
        webglUnavailable: ((targetPlatform === 'nes' || targetPlatform === 'gb' || targetPlatform === 'gbc' || targetPlatform === 'gba') && !canCreateWebgl()) ||
          (targetPlatform === 'nes' && (!modernRuntimeSyntaxSupported() || !webAssemblyAvailable())),
        wasmUnavailable: (targetPlatform === 'gb' || targetPlatform === 'gbc') && !webAssemblyAvailable(),
        gbaWasmUnavailable: targetPlatform === 'gba' && !webAssemblyAvailable(),
        gbaModernSyntaxUnavailable: targetPlatform === 'gba' && !modernRuntimeSyntaxSupported(),
        gbaWebglUnavailable: targetPlatform === 'gba' && !canCreateWebgl(),
      })
      if (!runtime) {
        if (debugRef.current) {
          setDiag((d) => [...d, { stage: 'runtime', label: '选择运行时', status: 'fail', detail: `该平台（${targetPlatform}）没有可用模拟器` }])
          setDiagCause('runtime')
        }
        setError(
          fmt(t.player.noRuntime, {
            platform: platformLabel(t, targetPlatform, platformMap[targetPlatform]?.name ?? targetPlatform),
          }),
        )
        return
      }
      if (debugRef.current) {
        setDiag((d) => [...d, { stage: 'runtime', label: '选择运行时', status: 'ok', detail: `使用 ${runtime.name}` }])
        // launch / content / engine 在 begin 的回调里继续标记；先占位让时间线按序出现
        setDiag((d) => [...d,
          { stage: 'launch', label: '挂载运行时', status: 'skip', detail: '正在创建模拟器实例…' },
          { stage: 'content', label: '载入 ROM 到核心', status: 'skip', detail: '等待核心读取 ROM…' },
        ])
      }
      onRuntimeChange?.(runtime, targetPlatform)
      setFile(picked)
      begin(picked, targetPlatform, runtime)
    },
    [platform, romUrl, pageRuntime, engineReady, jsnesNetplay, gbaLinkNetplay, onDetectMismatch, onPlatformChange, onRuntimeChange, onDetectFailed, onLocalFileSelected, t],
  )

  useEffect(
    () =>
      onMatchRequest(() => {
        if (platform.id === 'nes' && (session?.runtime.id ?? pageRuntime?.id) === 'jsnes') return
        if (hosting || matchBusy) return
        // 已经在跑：立刻开，用不着留标记
        if (status === 'running') {
          if (!openMatchForCurrentRuntime()) setNotice(t.player.matchFailed)
          return
        }
        /**
         * 还没跑：先跑起来，running 之后由下面那个 effect 补上开房。
         *
         * ⚠️ 标记只在**确定这一次真能开起来**时才留。
         * 以前是无条件先 `wantMatchRef.current = true` 再看情况 —— 于是
         * 「没有 ROM / 这个平台没有可用运行时」这类点了没反应的情况，标记会一直挂着，
         * 等玩家过一会儿自己传个本地 ROM 开始玩，冷不丁就被开了个房。
         * 而且设 ref 不触发渲染，指望后面的 effect 去兜底是兜不住的（可能根本不再渲染）。
         */
        if (status === 'idle' && romUrl && pageRuntime && engineReady) {
          wantMatchRef.current = true
          void start(null)
        } else if (status === 'loading') {
          // ROM 正在下：等它跑起来
          wantMatchRef.current = true
        }
      }),
    // start 在此处已经声明；订阅随开局回调更新，避免从旧闭包启动过期 ROM。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [status, hosting, matchBusy, romUrl, pageRuntime, engineReady, handle, start, platform.id, session?.runtime.id],
  )

  useEffect(
    () => onIpxHostRequest(() => {
      if (status === 'running' && handle?.openIpxHost) {
        setIpxAutoHost(true)
        setIpxPanelOpen(true)
        return
      }
      if ((status === 'idle' || status === 'loading') && pageRuntime?.id === 'jsdos' && romUrl) {
        wantIpxHostRef.current = true
        if (status === 'idle') void start(null)
        return
      }
      setNotice(t.player.ipxFailed)
    }),
    // 详情页命令可在播放器仍加载时到达；订阅更新时带上当前 ROM、运行时和启动回调。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [status, handle, pageRuntime, romUrl, start],
  )

  /*
    autoStart：?autoplay=1 进来的（TV 端回车直接开玩），不用再点一次「开始游戏」。

    ⚠️ 只自动开**一次**，用 ref 记住。条件里只写 `status === 'idle'` 的话，玩家自己把这一局
    停掉、或者切一次 ROM 语言（两者都会 reset() 回 idle），马上就会被这个 effect 重新拉起来 ——
    玩家永远退不出这一局。上面 liveInvite 那个 ignoreInvite 闸是同一个教训。

    条件和「想开房」那一路一致（见 wantMatchRef 那段）：`romUrl` 是异步探出来的，
    没探到之前 start(null) 什么都不会发生，这时候**不能**把标记消耗掉，等地址回来再开。
  */
  const autoStartedRef = useRef(false)
  useEffect(() => {
    if (!autoStart || autoStartedRef.current) return
    if (status !== 'idle' || session) return
    if (!romUrl || !pageRuntime || !engineReady) return
    autoStartedRef.current = true
    void start(null)
  }, [autoStart, status, session, romUrl, pageRuntime, engineReady, start])

  /**
   * 外部重试：用户在识别失败后手动选了平台，页面把同一个文件递回来重跑一次。
   * 用 ref 记住处理过的请求对象，避免 StrictMode 下的重复挂载跑两遍。
   */
  const handledRetryRef = useRef<unknown>(null)
  useEffect(() => {
    if (!retryRequest || handledRetryRef.current === retryRequest) return
    handledRetryRef.current = retryRequest
    void start(retryRequest.file, Boolean(retryRequest.confirmedPlatform))
  }, [retryRequest, start])

  /**
   * 切完 ROM 语言之后要接着开的那一局。
   * ROM 换了就是另一份程序，没法热切 —— 只能把会话拆掉、
   * 等父组件把新地址传下来再重开（见下面那个 effect）。
   */
  /**
   * 收掉当前这一局。
   *
   * **必须**同时把 sessionCounter 往前推一格：mount effect 里那个 isCurrent() 就是拿它
   * 和自己挂载时的 id 比对，用来挡住「已经拆掉的引擎迟到的回调」。而计数器以前只在
   * begin() / startWatchLive() 里加 —— 也就是说「拆掉但没有下一局」的那些路径（reset、
   * 报错收尾、房间没了）过后，isCurrent() 依然为真：一个迟到的 onReady 能把状态推回
   * 「运行中」，而 session 和 handle 都已经是 null，界面停在一块什么都没有的黑框上，
   * 除了刷新页面没有别的出路。
   */
  const endSession = () => {
    sessionCounter.current += 1
    setSession(null)
  }

  const rememberFailedLaunch = (
    failed: ActiveSession,
    recoveryCause: FailedLaunchContext['recoveryCause'] = 'runtime',
    failedCore?: string,
  ) => {
    if (!canRestartInPlace(failed)) {
      failedLaunchRef.current = null
      return
    }
    const manualTriedCores = new Set(failed.manualTriedCores ?? [])
    const coreReport = failed.runtime.id === 'emulatorjs' && resolvedCoreRef.current?.sessionId === failed.id
      ? resolvedCoreRef.current
      : null
    const reportedCore = coreResolvedForSession(coreReport, failed.id, failed.coreOverride)
    if (failed.coreOverride) manualTriedCores.add(failed.coreOverride)
    const currentCore = failed.runtime.id === 'emulatorjs'
      ? emulatorJsCoreForGame(failed.platform, reportedCore ?? coreRef.current)
      : undefined
    if (currentCore) manualTriedCores.add(currentCore)
    if (failedCore) manualTriedCores.add(failedCore)
    for (const fallback of failed.fallbacks ?? []) {
      if (fallback.kind === 'core') {
        manualTriedCores.add(fallback.from)
        manualTriedCores.add(fallback.to)
      }
    }
    failedLaunchRef.current = {
      game: failed.game,
      platform: failed.platform,
      runtime: failed.runtime,
      coreOverride: failed.runtime.id === 'emulatorjs' ? currentCore ?? failed.coreOverride : failed.coreOverride,
      ruledOut: failed.ruledOut ? [...failed.ruledOut] : undefined,
      romRefreshed: failed.romRefreshed || failed.forceRomRefresh,
      fallbacks: failed.fallbacks ? [...failed.fallbacks] : undefined,
      manualTriedCores: [...manualTriedCores],
      coreOverridePinned: failed.coreOverridePinned,
      manualCoreFallbackAllowed: manualFallbackAllowedForSession(
        coreReport,
        failed.id,
        failed.manualCoreFallbackAllowed,
      ) ? undefined : false,
      recoveryCause,
    }
  }

  const nextManualCoreForFailedLaunch = (failed = failedLaunchRef.current): string | null => {
    if (!failed || !canTryManualCoreRecovery(
      failed.runtime.id,
      failed.platform,
      failed.recoveryCause,
      failed.manualCoreFallbackAllowed,
    )) return null
    // RomData 是 FBNeo 专属；给这类街机包推荐 MAME 会造成确定性的错误开局。
    if (failed.platform === 'arcade' && arcadeRomDataRef.current) return null
    const psxDiscSet = failed.platform === 'psx' && ['chd', 'm3u'].includes(extOf(failed.game) ?? '')
    const options = manualCoreOptionsForFailure(
      coreOptionsFor(failed.platform).filter((option) => !(psxDiscSet && option.id === 'mednafen_psx_hw')),
      failed.platform,
      failed.recoveryCause,
      failed.manualTriedCores ?? [],
    )
    return nextManualCoreOption(
      options,
      failed.manualTriedCores ?? [],
      (id) => emulatorJsCoreForGame(failed.platform, id),
    )
  }

  /**
   * 这一局的存档归档键。
   *
   * `types.ts` 早就定好了「玩家自己上传的 ROM 用 `local:文件名`」，但一直没人真的这么传 ——
   * 播放器把页面的 slug 原样递下去，于是在 /games/contra 里拖进自己的魔改 ROM 存一次档，
   * 就把官方 Contra 的云存档盖掉了；反过来读档时又会把一份不兼容的快照喂给另一个二进制。
   * 各适配器里那句 `options.gameSlug || 'local:'+name` 的兜底因此从来没生效过。
   */
  const saveSlugOf = (s: ActiveSession | null): string | undefined => {
    if (!s) return gameSlugRef.current
    return s.saveSlug ?? gameSlugRef.current
  }
  /** 工具栏用的那一份（存档 / 读档 / 归档都按它走） */
  const saveSlug = saveSlugOf(session)

  /**
   * 原地重开这一局：拆掉当前引擎，用同样的 ROM / 平台 / 运行时再挂一次。
   *
   * **这是 DOS「读档」的实现**。js-dos 存的是盘上被改过的文件，而它只在**开机时**
   * 调一次 fsChanges.pull —— 也就是说存档只能在「新的一局」开机那一刻装回盘上。
   * 工具栏从前唯一的出路是 window.location.reload()：整页重来，React、引擎壳、
   * 系统镜像、ROM 全部重新走一遍，Windows 客体那种要几十秒。
   * 而 begin() 只是换一个新的 session 号 —— mount effect 的 cleanup 把旧 handle destroy 掉，
   * 紧接着按新 id 挂一个新的，页面不动，js-dos 和镜像都还在内存/IndexedDB 里。
   *
   * ⚠️ 哪些会话**不给**这个能力由 canRestartInPlace 说了算（联机 / 云游戏 / 看直播 ——
   * 那三种的游戏状态都不在本机这一份引擎里，重开只会把房间拆掉或者断掉那一路）。
   * 工具栏拿不到它就退回整页刷新（和从前一样），不会出现按钮点了没反应。
   *
   * 不走 useCallback：begin() 本身就没被 memo，包一层只会把依赖列表写错的风险搬过来；
   * EmulatorTools 那边也没有对这个 prop 做引用比较。
   */
  const restartSession =
    session && canRestartInPlace(session)
      ? () => begin(session.game, session.platform, session.runtime, {
          coreOverride: session.coreOverride,
          coreOverridePinned: session.coreOverridePinned,
          manualTriedCores: session.manualTriedCores,
        })
      : undefined

  const reset = () => {
    // 玩家主动停掉 / 更换本地 ROM 时，不能让一次尚未完成的语言探测日后把他重新拉进云端 ROM。
    restartWithLangRef.current = null
    failedLaunchRef.current = null
    // 同理：还在探测中的本地文件，探测完也不能再自己开起来
    startSeqRef.current += 1
    // 主动离开房间后，URL 里的 ?p2p= / ?room= 就不该再把人拉回同一个房间
    // 直播也算：离开之后别被上面那个自动开看的 effect 又拽回去
    if (netplayActive || session?.cloud || session?.live || joining) setIgnoreInvite(true)
    endSession()
    setStatus('idle')
    setFile(null)
    setError(null)
    setNotice(null)
    ndsPerformanceNoticeRef.current = null
    setNdsPerformanceSuggestion(null)
    setRoomId(null)
    setPlayers(1)
    setHosting(false)
    setMatchBusy(false)
    setCloudState(null)
    // 身份跟着房间一起清掉，不然下次开自己的房还会被当成观众
    setRole('player')
    setIsHost(false)
    roleSwitchRef.current = null
    if (inputRef.current) inputRef.current.value = ''
  }

  /**
   * 换 ROM 语言。
   *
   * ROM 换了就是另一份程序，存档、内存布局都不通用，没法热切。所以正在玩的话
   * 只能重开这一局：先把会话拆掉，把想要的语言记在 ref 上，等父组件按新语言
   * 解析出 romUrl 传下来，下面那个 effect 再自动开起来 —— 玩家看到的就是
   * 「黑一下，然后是另一个语言的同一款游戏」，不用自己再点一次开始。
   */
  const switchRomLang = (next: RomSlotLang) => {
    if (!next || next === (romLangSelection ?? romLang)) return
    const restartTarget = nextRomLanguageRestart(restartWithLangRef.current, Boolean(session), next)
    // 有会话在跑才需要重开；空闲状态直接换地址就行，玩家还没开始
    if (session) {
      reset()
    }
    // 连点时 session 已经被第一下拆掉，但重开意图仍在；后一次选择必须覆盖前一次。
    restartWithLangRef.current = restartTarget
    onRomLangChange?.(next)
  }

  // 同一 ZIP 可以按语言运行不同 BAT；URL 没变也要等语言槽解析完成后重开。
  useEffect(() => {
    const pending = restartWithLangRef.current
    if (!pending || !canResumeRomLanguageSwitch({
      pending,
      selected: romLangSelection ?? pending,
      resolved: romLang,
      romUrl,
      checking: romChecking,
    })) return
    // 直链 `.nes` 换语言后还要等“当前 URL”的 mapper 探测；现在就消费意图，start() 会
    // 因 pageRuntime 未定而静默返回，结果玩家只看到旧会话被关掉、新语言永远不开。
    if (!engineReady || !pageRuntime) return
    restartWithLangRef.current = null
    void start(null)
    // start() 里会先清掉提示，所以这句要放它后面
    setNotice(fmt(t.player.romLangSwitched, { lang: romLanguageLabel(pending) }))
    // 同 key 切换只变 romLang / checking；直链 NES 还要在 pageRuntime 定下来时再检查一次。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [romUrl, romLang, romLangSelection, romChecking, engineReady, pageRuntime])

  useEffect(() => {
    if (!restartAfterRomFailureRef.current || romChecking) return
    // 后续候选也都不存在：留在正常的“没有在线版本”界面，不把自动开局意图挂到未来。
    if (romUnavailable) {
      restartAfterRomFailureRef.current = false
      return
    }
    if (!romUrl || !pageRuntime) return
    restartAfterRomFailureRef.current = false
    void start(null)
  }, [romUrl, romChecking, romUnavailable, pageRuntime, start])

  const copyInvite = async () => {
    if (!gameSlug || !roomId) return
    const link = session?.cloud ? roomLink(gameSlug, roomId) : inviteLink(gameSlug, roomId)
    try {
      if (await copyText(link)) setCopied(true)
    } catch {
      /* 剪贴板不可用时忽略 */
    }
  }

  const onDrop = (e: DragEvent) => {
    e.preventDefault()
    setDragging(false)
    const dropped = e.dataTransfer.files?.[0]
    if (!dropped) return

    /*
      舞台平时接收 ROM；存档误走 start() 会被当成另一款游戏启动，播放器可能一直留在加载态。
      只按当前运行时导出时使用的后缀识别存档，未知 ROM 格式仍交给原来的自动识别流程。
    */
    const knownRom = Object.values(platformMap).some((candidate) =>
      isRomFileAccepted(dropped, candidate.romExtensions),
    )
    const saveExtension = (handle?.saveExt ?? 'state').replace(/^\.+/, '').toLowerCase()
    const fileName = dropped.name.toLowerCase()
    const matchesStateFile = Boolean(handle?.loadState && fileName.endsWith(`.${saveExtension}`))
    const matchesDiskFile = Boolean(handle?.fsImport && fileName.endsWith('.dossave'))
    if (
      status === 'running' &&
      !knownRom &&
      (matchesStateFile || matchesDiskFile)
    ) {
      setDropSaveRequest({ id: ++dropSaveRequestIdRef.current, file: dropped })
      return
    }

    void start(dropped)
  }

  const toggleFullscreen = () => {
    const el = hostRef.current
    if (!el) return
    if (document.fullscreenElement) void document.exitFullscreen()
    else void el.requestFullscreen?.()
  }

  /*
    弹幕框旁边那两个主播开关。2026-09-08 从工具栏挪过来的（工具栏那排图标在 360pt 上
    已经要折行，而这两个是主播才用的东西）。

    ⚠️ 联机这道判断是从原来的 MatchControls 里原样搬过来的，一条都不能少：
    引擎得能在**运行中**开房（openNetplay），否则给出的是一个点了会把游戏重开的假入口；
    平台和信令要具备 P2P 条件；单人游戏没有联机可言。
  */
  const canMatch =
    status === 'running' &&
    !(platform.id === 'nes' && (session?.runtime.id ?? pageRuntime?.id) === 'jsnes') &&
    !session?.live &&
    !netplayActive &&
    !session?.cloud &&
    Boolean(handle?.openNetplay) &&
    p2pOk &&
    slots > 1

  const matchCtl = canMatch
    ? {
        on: hosting,
        busy: matchBusy,
        label: matchBusy ? t.player.matchOpening : hosting ? t.player.matchStop : t.player.match,
        hint: hosting ? t.player.matchStopHint : fmt(t.player.matchHint, { max: String(slots) }),
        toggle: hosting ? closeMatch : openMatch,
      }
    : null

  /*
    观众侧的「上场当 2P」（见 coopSeat.ts）。

    只在**主播明说这一局有 2P 位**时出现（onCoop）—— 同屏双打的 Flash 游戏才有。
    主播那一颗按钮走的是 liveCtl.coop（LiveControls 算好交上来的），两边不会同时出现：
    一个人要么在播、要么在看。
  */
  const coopCtl =
    coopOffered && handle?.requestSeat
      ? {
          on: coopSeated,
          busy: coopAsking,
          label: coopSeated ? t.player.coopLeave : coopAsking ? t.player.coopAsking : t.player.coopJoin,
          hint: coopSeated ? t.player.coopLeaveHint : t.player.coopJoinHint,
          toggle: () => {
            if (coopSeated) {
              handle?.leaveSeat?.()
              return
            }
            // 乐观地只标「在等」，**不**标自己是 2P —— 座位由主播说了算
            setCoopAsking(true)
            handle?.requestSeat?.()
          },
        }
      : null

  /*
    弹幕框什么时候画。

    以前是 `liveChatOn`（有直播会话才画）。开关挪进来之后那样是个**死胡同**：
    主播一关直播 -> liveSession 变 null -> 整条弹幕框消失 -> 那颗「重新开播」的按钮
    跟着一起没了，再也开不回来。所以只要主播手上有开关就得画，
    输入框那边本来就会因为 onSend 为 null 而自己禁用。
  */
  const chatBarOn = liveChatOn || Boolean(liveCtl) || Boolean(matchCtl) || Boolean(coopCtl)
  /*
    详情页新版设计稿：弹幕栏和画面拼成一张卡，空闲态也常驻（不然开局那一下整页往下跳一截）。
    其余宿主（嵌入页 / TV）照旧只在有直播 / 联机开关时才画。
    观众右栏、联机右栏、全屏、手机游玩布局下一律不画 —— 理由见下面那条注释，两种形态共用同一组排除条件。
  */
  /*
    ⚠️ 来看直播的（详情页给了 livePanelSlot）不走常驻：观众的弹幕输入在右栏面板里，
    画面下这条只会在「流还没连上」那几秒出现、连上后又被 watchPanelOn 收掉，整页跟着跳一下。
  */
  const pageChatBar = pagePresentation && !livePanelSlot
  const chatBarVisible = pageChatBar
    ? !fullscreen && !playMode && !watchPanelOn && !matchPanelVisible
    : chatBarOn && !fullscreen && !playMode && !watchPanelOn && !matchPanelVisible
  /**
   * 详情页开局前（含加载中）那两颗按钮。开局后由 liveCtl / matchCtl 接手。
   *
   * 直播：玩就是播（AGENTS.md §2.23.1），开局前就让玩家看到「开局会自动公开」，并能先点成「不公开」——
   * 选择存在 liveOptOut，开局时作为 LiveControls 的初值读，保证一帧都不推。
   * 只在这一局真的会自动开播时才画：全站直播关了、进的是别人的联机房 / 云端房、来看直播的、选了联机开局，
   * 这几种情况 LiveControls 根本不会挂（见它的 active 条件），画一颗按钮就是在许诺做不到的事。
   *
   * 联机：沿用详情页原来的开房请求（requestMatch / requestIpxHost），播放器会先开局再开房。
   *
   * 普通 HTML5 网页游戏不预告：跨源 iframe 要到开局后才能判断是否交出画面；红警 2 与其它受信任 SDK 游戏例外。
   * Undertale 也已接入本站游戏 SDK，开局后能自动交出画面；开局前提示只对白名单入口显示，避免把手动分享误说成自动直播。
   */
  const ra2WaitingForPlayable = pageRuntime?.id === 'html5' &&
    shouldWaitForRa2PlayableSignal(romUrl, gameSlug, explicitPlayableSignal)
  const pageStandby = pageChatBar && (status !== 'running' || ra2WaitingForPlayable)
  const standbyLive = pageStandby && liveEnabled() && Boolean(gameSlug) && !joining && !jsnesInviteCode && !liveInvite && !watch && !online && supported &&
    (pageRuntime?.id !== 'html5' || gameSlug === 'undertale' || isManagedRa2VmEntry(romUrl, gameSlug))
    ? {
        on: !liveOptOut,
        label: liveOptOut ? t.player.tools.liveHidden : t.player.tools.autoLivePending,
        hint: liveOptOut ? t.player.tools.autoLiveOffHint : t.player.tools.autoLiveOnHint,
        toggle: () => setLiveOptOut((v) => !v),
        standby: true,
      }
    : null
  const standbyMatch = pageStandby && !(platform.id === 'nes' && pageRuntime?.id === 'jsnes') && onPageMatchRequest && !joining && !liveInvite && !watch && supported
    ? {
        on: false,
        label: t.player.match,
        hint: fmt(t.player.matchHint, { max: String(slots) }),
        toggle: onPageMatchRequest,
      }
    : null
  const liveViewSend = handle?.liveChat
  const chatSend = liveSession
    ? (text: string) => liveSession.sendChat(text)
    : matchChatSocket
      ? (text: string) => sendChatWithAck(matchChatSocket, text)
      : liveViewSend
        ? (text: string) => liveViewSend(text)
        : null

  const busy = status === 'loading' || status === 'running'
  /** 「在房间里」：挂载时就联机的，或者玩到一半点「联机匹配」开出来的 */
  const inRoom = Boolean(netplayActive || session?.cloud || hosting || jsnesNetplayRoom)
  /** 这个房间是 P2P 那一路（工具栏的观众数、观众席、身份切换只对它有意义） */
  const netplayOn = netplayActive || hosting || Boolean(jsnesNetplayRoom?.isHost)
  const activeRuntime =
    session?.runtime ?? (online ? (channel === 'p2p' ? emulatorJsMeta : cloudGameMeta) : pageRuntime)
  const cloudStateLabel = cloudState ? t.player.cloudState[cloudState] : ''

  // 进度条加载期间最多走到 99%，真正启动后遮罩才消失
  const ratio = loadRatio ?? 0
  // 用细分隔线把本运行时真正存在的阶段画出来；零长度阶段不占假位置。
  const progressBoundaries = progressPlan.current.order
    .slice(0, -1)
    .map((phase) => loadProgressRange(progressPlan.current, phase)[1])
    .filter((value) => value > 0 && value < 1)
  // 速度为 0 时是空串，上面据此整格不画（见加载遮罩里的说明）
  const speedText = formatSpeed(loadSpeed)
  /**
   * 开局前那张按键图画不画（桌面端）。
   *
   * 🎮 那条提示只给触屏，而桌面玩家的键位表在页面下面 —— 播放器现在占满一屏，
   * 不滚根本看不到；结果就是按 ▶ 之后对着键盘乱试。
   *
   * ⚠️ 这里以前是一行**文字摘要**，而且必须截断（街机九行摆不下），
   * 截断又不能伤到「投币」和「Start」—— 那两个是唯一「不知道就开不了始」的键，
   * 街机不投币按 Start 什么都不会发生，玩家会以为站坏了。
   * 现在交给 PadDiagram 画，没有截断，那个取舍连同它的风险一起没了（详见那个文件的头）。
   * 键盘直通的运行时（DOS / Flash）键位表是空的，PadDiagram 自己返回 null。
   */
  /*
    详情页新版设计稿把这块位置给了封面 + 标题，按键图改由页面下方「操作说明」那一节承担
    （KeymapCards，同一套键位数据）。嵌入页 / TV 没有那一节，照旧在这里画。
  */
  const showKeymap = !pagePresentation && !busy && !online && !touchDevice && Boolean(romUrl)
  const loadingLabel =
    loadDetail === 'rom-pack'
      ? t.player.loadingRomPack
      : loadPhase === 'starting'
        ? t.player.loadingStarting
        : loadPhase === 'rom'
          ? (loadStreaming ? t.player.loadingRomStream : t.player.loadingRom)
          : loadPhase === 'assets'
            ? t.player.loadingAssets
            : t.player.loadingEngine
  /**
   * 「本局需下载 XXX」那行字。
   *
   * 只有超过门槛（DISC_NOTICE_BYTES）的那一局会出现 —— 红白机 / GBA 的 ROM 就几 MB，
   * 挂一行「需下载 3 MB」纯属噪音；而几百 MB 的盘不说一句，玩家看着一个爬得极慢的
   * 百分比，根本判断不出该不该等下去。这是「网页游戏怎么这么卡」的一大半来源。
   *
   * 能不能出这行字，取决于**有没有人报出 total**：只有我们自己接管下载的平台才有
   * （见 paths.ts 的 SELF_DOWNLOAD_PLATFORMS）。引擎自己那条 XHR 也报 total，
   * 但那时候 loader.js 早就开始下了，这行字的意义（让玩家决定要不要等）已经过去。
   * 2026-09-07 把 NDS 也接管过来之后，128MB 的 NDS 卡终于也会说这一句。
   */
  const discText = discSize
    ? discSize.cached
      ? t.runtime.discCached
      : discSize.streaming
        ? fmt(t.runtime.discStreamed, { size: formatBytes(discSize.bytes) })
        : fmt(t.runtime.discDownloadProgress, {
            total: formatBytes(discSize.bytes),
            loaded: formatBytes(discSize.loaded),
          })
    : ''
  /** 大 ROM 的速度和字节数放在同一行；其它阶段仍把速度留在标题旁，避免第二行忽隐忽现。 */
  const speedInDiscText = Boolean(speedText && discSize && !discSize.cached && !discSize.streaming)
  // 服务端的 players 不含观众，比本地 onPlayers 更准；拿不到时退回本地计数
  const roomPlayers = session?.cloud ? (myCloudRoom?.players ?? 1) : (myNetRoom?.players ?? players)
  const joinBlocked = online && ((inviteFull && !canWatch) || inviteGone || inviteChanging || inviteResolving || cloudJoinPending)

  /**
   * 上场 / 退到观众席。
   * 服务端那边记账（手柄位够不够由它说了算），本地那边掐断或恢复输入转发 ——
   * 真正管用的是本地这一下，因为按键是走 WebRTC 直接到房主的，不经过服务器。
   */
  /**
   * 观众 →「加入联机」。
   *
   * 这是「看着看着就能上场」那条路的最后一步：主播点了联机，直播没停，
   * 正在看的人这里多出一个按钮，点一下就从「看直播」切成「进这个联机房」。
   *
   * 手柄位满了就以观众身份进（服务端 join-room 本来也是这么判的：
   * playerCount >= maxPlayers 就自动收成 spectator）—— 进去之后 1P/2P 谁掉线退出，
   * 工具栏那个「上场」按钮就能用了，不用退出去重来。
   *
   * 房间列表还没到货（p2pRooms 是空的）时按玩家进：服务端会兜住，
   * 宁可让它把我们收成观众，也不要因为前端一时不知道人数就自降身份。
   */
  const joinLiveNetplay = () => {
    const target = liveNetplayRoom
    if (!target) return
    if (liveNetplayKind === 'jsnes') {
      if (!gameSlug) return
      const invite = new URL(window.location.href)
      const gamePath = invite.pathname.match(/^(.*\/games\/)[^/]+\/?$/)
      invite.pathname = gamePath ? `${gamePath[1]}${encodeURIComponent(gameSlug)}` : `/games/${encodeURIComponent(gameSlug)}`
      invite.search = ''
      invite.searchParams.set('autoplay', '1')
      if (romLangRef.current) invite.searchParams.set('romLang', romLangRef.current)
      invite.searchParams.set('jsnesp2p', target)
      invite.hash = ''
      window.open(invite.toString(), '_blank', 'noopener,noreferrer')
      return
    }
    const room = p2pRooms.find((r) => r.roomId === target)
    /*
      直播观众一律先以观众身份进房（2026-11-14）：上场要房主点头。手柄位还空着就在拿到令牌后
      自动递申请，房主那边弹 15 秒的卡片；满了就只是进去看，等有人下场再点「上场玩」。
    */
    const asRole: RoomRole = 'spectator'
    autoSeatRef.current = !(room && room.players >= room.max)
    /**
     * 不在这里把 liveNetplayRoom 清掉。
     *
     * startP2p 开头有 `if (!gameSlug || !romUrl) return` —— 先清了再调，万一它直接返回，
     * 观众就眼看着按钮消失、什么也没发生，而且**再也点不了第二次**。
     * 顺利的话 session 会换成 netplay，按钮的渲染条件（session?.live）自然就不成立了，
     * 根本不需要手动清。真正该清的地方是换一个直播间去看的时候（见 startWatchLive）。
     */
    liveReturnRef.current = session?.live?.roomId ?? ''
    startP2p(target, undefined, asRole)
  }

  /** 上场：游戏真的读这一位的按键 */
  const takeSeatNow = () => {
    roleSwitchRef.current?.(false)
    setRole('player')
    setSeatAskingUntil(0)
    refreshNetplayRooms()
  }
  /** 观众递上场申请：服务端挂着等房主答复，结果经 seat-decision 回来（见 seatEventRef） */
  const askForSeat = async (room: string, token: string) => {
    const result = await requestSeat(room, token)
    switch (result.kind) {
      case 'pending':
        setSeatAskingUntil(Date.now() + result.expiresIn)
        setNotice(t.player.seatRequested)
        return
      case 'granted':
        // 老服务端：不需要同意，直接上场
        takeSeatNow()
        setNotice(null)
        return
      case 'cooldown':
        setNotice(fmt(t.player.seatCooldown, { s: String(result.retryAfter) }))
        return
      default:
        setNotice(t.player.roleFailed)
    }
  }
  seatEventRef.current = (e) => {
    if (e.type === 'request') {
      if (!isHost) return
      const expiresAt = Date.now() + e.expiresIn
      setSeatAsks((list) => [...list.filter((a) => a.userid !== e.userid), { userid: e.userid, name: e.name, expiresAt }])
      return
    }
    if (e.type === 'cancel') {
      setSeatAsks((list) => list.filter((a) => a.userid !== e.userid))
      return
    }
    setSeatAskingUntil(0)
    if (e.approved) {
      takeSeatNow()
      setNotice(t.player.seatApproved)
    } else {
      setNotice(e.reason === 'timeout' ? t.player.seatTimeout : t.player.seatRejected)
    }
  }
  /** 房主点了接受 / 拒绝。卡片先收起，别让人连点；结果服务端会再发 cancel，重复收起无害 */
  const answerSeat = (userid: string, approve: boolean) => {
    setSeatAsks((list) => list.filter((a) => a.userid !== userid))
    if (!roomId) return
    void decideSeat(roomId, roomTokenRef.current, userid, approve).then(() => refreshNetplayRooms())
  }

  const toggleRole = async () => {
    if (!roomId || isHost) return
    if (role === 'spectator') {
      if (seatAskingUntil > Date.now()) return
      await askForSeat(roomId, roomTokenRef.current)
      return
    }
    const next: RoomRole = 'spectator'
    const ok = await setRoomRole(roomId, roomTokenRef.current, next)
    if (!ok) {
      setNotice(t.player.roleFailed)
      return
    }
    roleSwitchRef.current?.(next === 'spectator')
    setRole(next)
    setNotice(null)
    refreshNetplayRooms()
  }

  /*
    上场申请的倒计时：房主卡片到点收起（服务端也会发 cancel，这里是丢包兜底），
    观众这边到点退回可再点。每秒刷一次，卡片上的剩余秒数靠它走。
  */
  const [seatNow, setSeatNow] = useState(() => Date.now())
  const seatTicking = seatAsks.length > 0 || seatAskingUntil > 0
  useEffect(() => {
    if (!seatTicking) return
    const timer = window.setInterval(() => {
      const now = Date.now()
      setSeatNow(now)
      setSeatAsks((list) => (list.some((a) => a.expiresAt <= now) ? list.filter((a) => a.expiresAt > now) : list))
      setSeatAskingUntil((until) => (until && until <= now ? 0 : until))
    }, 1000)
    setSeatNow(Date.now())
    return () => window.clearInterval(timer)
  }, [seatTicking])
  // 离开房间 / 不再是房主：挂着的申请都作废
  useEffect(() => {
    if (!roomId || !isHost) setSeatAsks([])
    if (!roomId) setSeatAskingUntil(0)
  }, [roomId, isHost])
  const seatAsk = seatAsks[0]
  const seatAskLeft = seatAsk ? Math.max(0, Math.ceil((seatAsk.expiresAt - seatNow) / 1000)) : 0
  const seatAskingLeft = seatAskingUntil ? Math.max(0, Math.ceil((seatAskingUntil - seatNow) / 1000)) : 0

  // 「2P 位被收回」那句话几秒后自己撤掉，别一直挂在画面上
  useEffect(() => {
    if (!coopLost) return
    const timer = window.setTimeout(() => setCoopLost(false), 6000)
    return () => window.clearTimeout(timer)
  }, [coopLost])
  /*
    「等房主同意…」不能永远挂着：主播那边的请求 SEAT_TTL_MS 就过期了（见 coopSeat.ts），
    他可能压根没看见。到点把按钮退回「上场当 2P」，观众想再试就再点一次 ——
    否则两边一个以为没声音就是没人来，一个以为卡死了，谁也不会想到是「过期了」。
  */
  useEffect(() => {
    if (!coopAsking) return
    const timer = window.setTimeout(() => setCoopAsking(false), SEAT_TTL_MS)
    return () => window.clearTimeout(timer)
  }, [coopAsking])
  /*
    Flash 在线存档会话临期提示。

    AGI2 登录时能通过 ExternalInterface 原地更新会话；这个临期提示仍作为桥版本过旧、
    重新登录失败或网络中断时的兜底，避免玩家看到游戏照常运行，却不知道云端写入已经失效。
  */
  useEffect(() => {
    // 只有 ruffle 会报这个值：从 Flash 局切到别的运行时后没人来清零，
    // 不加这道判断就会在别的游戏里弹一句「Flash 在线存档要过期了」
    if (!flashSaveExpiry || session?.runtime.id !== 'ruffle') return
    const delay = flashSaveExpiry - Date.now() - FLASH_SAVE_EXPIRY_WARN_MS
    if (delay <= 0) return
    const timer = window.setTimeout(() => setNotice(t.player.flashSaveExpiringSoon), delay)
    return () => window.clearTimeout(timer)
  }, [flashSaveExpiry, session?.runtime.id, t])

  /** 状态文案。徽章的 title 和可见文字共用一份，别在两处各写一遍三元 */
  /**
   * 该不该画屏幕手柄。三个条件缺一不可：
   *  · 游戏真的在跑（没跑的时候画面上是开始按钮，手柄挡着它）
   *  · 这是台触屏设备（鼠标玩家有键盘，浮层只会挡视野）
   *  · 运行时声明了 'touchpad'（EmulatorJS 自带手柄，不声明这个能力）
   */
  const showPad = status === 'running' && touchDevice && caps.has('touchpad')
  /** 麻将机：十字键手柄换成麻将面板（MahjongPad）。适配器保证两种能力不会同时声明 */
  const showMahjongPad = status === 'running' && touchDevice && caps.has('mahjongPad')
  /** 手机竖屏且不在全屏里 —— 这时手柄放画面下面，别压着画面 */
  const padInline = narrow && !fullscreen
  /**
   * 屏幕上到底有没有能按的东西。开局提示只在这个为真时才该出现。
   *
   * 两种都算数：我们自己画的那套（touchpad），以及 EmulatorJS 自带、并且适配器
   * **确认真的画出来了**的那套（enginePad，见 adapters/emulatorjs.ts 的
   * showVirtualGamepad）。两个都没有的引擎（Flash / html5）在手机上是真没有按键 ——
   * 那种情况下说一句「手柄在下面」只会让玩家白找一圈，宁可不说。
   * 麻将机也不算：它没有十字键和 A / B，这条提示说的键位对它是错的。
   */
  const hasOnscreenPad =
    status === 'running' && touchDevice &&
    (caps.has('touchpad') || caps.has('enginePad') || caps.has('enginePointer'))
  /**
   * 这台机器本身就是戳屏幕玩的（NDS 下屏）。
   * 提示要说的话完全不一样 —— 不是「按键在哪儿」，而是「画面就能点」。
   */
  const touchScreenConsole = caps.has('enginePointer')
  /**
   * 手柄画在画面**下面**还是**画面上**。
   * 只有我们那套的 inline 摆法在下面；浮层和 EmulatorJS 自带的都压在画面里。
   * 提示气泡要靠它决定贴上边还是贴下边 —— 贴错的话，气泡正好盖住要指的那排按键。
   */
  const padBelow = showPad && padInline
  /**
   * 引擎自带的按键这时是不是也在画面**下面**：手机竖屏的游玩布局 / 竖屏的原生全屏里
   * iframe 是竖着的，画布给按键让位、按键贴底（见 adapters/emulatorjs.ts 的 FRAME_HTML）。
   * 气泡照旧贴上沿（贴下沿会盖住按键），但文案要说「在下方 👇」而不是「就在画面上」。
   */
  const enginePadStacked = caps.has('enginePad') && narrow && (playMode || embedFill || fullscreen)

  /**
   * 开局提示：告诉玩家「怎么玩、手柄在哪儿」。
   *
   * 为什么需要：手机上手柄在画面**下面**，而玩家点完开始之后眼睛盯着画面 ——
   * 不往下看就以为这游戏没法操作。桌面端玩家有键盘（提示文案在按钮 title 里），
   * 手机上没有任何地方能顺手说这句话。
   *
   * 什么时候不再出现：
   *  · 玩家真的按了一下屏幕手柄（onInput）—— 手都摸到了，教完了，记进 localStorage
   *  · 玩家点了「知道了」—— 同上
   *  · 9 秒自动淡出，但**不记**已看过：他可能压根没注意到，下一局还该提醒
   */
  const [padHint, setPadHint] = useState(false)
  const padHintTimer = useRef(0)
  const dismissPadHint = useCallback(() => {
    window.clearTimeout(padHintTimer.current)
    setPadHint(false)
    try {
      localStorage.setItem(PAD_HINT_KEY, '1')
    } catch {
      /* 隐私模式下记不住，那就每局都提醒一次 */
    }
  }, [])
  useEffect(() => {
    if (!hasOnscreenPad) return
    let seen = false
    try {
      seen = localStorage.getItem(PAD_HINT_KEY) === '1'
    } catch {
      /* 读不了就当没看过 */
    }
    if (seen) return
    setPadHint(true)
    padHintTimer.current = window.setTimeout(() => setPadHint(false), 9000)
    return () => {
      window.clearTimeout(padHintTimer.current)
      setPadHint(false)
    }
  }, [hasOnscreenPad])
  /*
    引擎自带的按键画在 iframe 里，没有 TouchPad 的 onInput 可用。玩家真按到了就算学会了，
    提示立刻收起 —— 它贴在画面上沿，多留几秒就多挡几秒分数。
  */
  useEffect(() => {
    if (!padHint || !caps.has('enginePad')) return
    return observeFrameDocs(frameRef.current, (doc) => {
      if (doc === document) return
      const onDown = (event: Event) => {
        // iframe 有自己的 Element 构造函数，跨 realm 的 instanceof 恒为 false，只能按能力判断
        const target = event.target as Element | null
        if (target?.closest?.('.ejs_virtualGamepad_parent')) dismissPadHint()
      }
      doc.addEventListener('pointerdown', onDown, true)
      return () => doc.removeEventListener('pointerdown', onDown, true)
    })
  }, [padHint, caps, dismissPadHint])

  /**
   * 把键盘 / 手柄的焦点交给运行时。
   *
   * 玩家点的「▶ 开始」在外层页面上，而 EmulatorJS / Flash / html5 / J2ME / webretro
   * 都跑在 iframe 里 —— 不主动交焦点的话，引擎在里面既收不到 keydown，也读不到手柄
   * （手柄只对「按下那一刻有焦点的文档」可见）。玩家的说法是「插了手柄没反应」
   * 「不先点一下画面键盘是死的」。原理和实测见 frameFocus.ts。
   *
   * 三个时机：
   *  · 刚跑起来 —— 排在 rAF 里，等自动沉浸那次重排落定，别和它抢
   *  · 进出全屏 / 游玩布局 —— 玩家是点我们的按钮进去的，焦点跟着落在按钮上，得还回去
   *  · 手柄接上 —— gamepadconnected 打在**外层**恰恰说明焦点在外层，正是该还回去的时候
  */
  useEffect(() => {
    if (status !== 'running' || !handle?.focus) return
    /*
      HTML5 也在这里自动接键盘 / 手柄。
      跨源 iframe 的内部事件父页看不见，所以「首次真实操作」仍靠玩家点进 iframe
      （适配器 iframe 的 focus 监听 + 运行时桥的 first-interaction 信号）来识别，不被这里的
      自动聚焦污染；但键盘焦点可以、也应该主动给 —— 否则同源的本站网页游戏
      （CS / HL / PvZ / Terraria 都部署在自家域名下）打开后必须先用鼠标点一下画面键盘才活，
      玩家感受就是「按了没反应」。音频仍须真实手势解锁，自动聚焦不影响这一点。
    */
    /**
     * ⚠️ 玩家正在输入框里打字时不能抢。
     *
     * 「gamepadconnected 打在外层说明焦点在外层」这个推理只覆盖了「焦点落在我们自己的
     * ▶ 开始按钮上」，没覆盖「焦点在页面的搜索框 / 评论框里」。蓝牙手柄从待机中唤醒重连、
     * 或者 USB 手柄被拔插一次，都会在玩家打字打到一半时触发 —— 光标当场消失，
     * 后面敲的字全被模拟器当游戏输入吃掉（DOS 游戏里就是往命令行乱敲）。
     */
    const give = () => {
      if (isTyping(document.activeElement)) return
      handle.focus?.()
    }
    const raf = requestAnimationFrame(give)
    window.addEventListener('gamepadconnected', give)
    return () => {
      cancelAnimationFrame(raf)
      window.removeEventListener('gamepadconnected', give)
    }
  }, [status, handle, fullscreen, playMode, session?.id])

  /**
   * 游戏跑着的时候，不让方向键 / 空格滚页面。
   *
   * 玩家的说法是「玩着游戏按下键，网页自己往下滚了」。原因不是焦点跑掉了 ——
   * 焦点好好在 iframe 里、引擎也收到了键，但**滚动会跨 iframe 边界冒到父页面**
   * （实测数据在 scrollGuard.ts 顶上）。所以拦的地方必须同时覆盖外层文档和
   * iframe 里那个文档，装一处、九个运行时全生效。
   *
   * 只在 running 装：没在玩的时候方向键本来就该滚页面。
   *
   * ⚠️ **观众看直播、又还没上场当 2P 时，这里不拦。** 那条路上没有任何东西消费方向键
   * （拿到 2P 座位之后才有：`liveview` 把方向键当手柄键发回房主），拦住只会让访客
   * 滚不动页面 —— 而看直播时页面本来就要滚（弹幕记录、下面的推荐位）。
   * 判据传函数进守卫：座位随时会变，守卫却长在 document 上，不该为它重装一遍监听。
   */
  useEffect(() => {
    if (status !== 'running') return
    return installScrollGuard(hostRef.current, {
      consumes: () => sessionRef.current?.runtime.id !== 'liveview' || coopSeatedRef.current,
    })
  }, [status])

  /**
   * 首次操作必须在真正的游戏舞台里发生：点工具栏、评论框或「开始游戏」本身都不算。
   * 同源 iframe 的事件不会冒泡到父页，所以沿用 observeFrameDocs 在每个 document 各装一次；
   * 跨域 HTML5 则由适配器的 iframe focus / 运行时桥补上。
   */
  useEffect(() => {
    if (status !== 'running' || !session || !startupVisitId || !gameSlug || session.runtime.id === 'liveview') return
    const host = frameRef.current
    let done = false
    const mark = () => {
      // 首次操作仍只报一次；兜底信号独立观察，因此早于兜底的操作不会占掉它。
      if (!done) {
        done = true
        recordStartupEvent(gameSlug, {
          visitId: startupVisitId,
          attemptId: session.startupAttemptId,
          event: 'first_interaction',
          runtime: session.runtime.id,
          platform: session.platform,
          elapsedMs: Math.max(0, Date.now() - session.startedAt),
        })
      }
      fallbackInteractionSignalRef.current?.()
    }
    const stop = observeFrameDocs(host, (doc) => {
      const insideStage = (target: EventTarget | null) => {
        if (doc !== document) return true
        return Boolean(host && target instanceof Node && host.contains(target))
      }
      const onPointer = (event: Event) => {
        if (insideStage(event.target)) mark()
      }
      const onKey = (event: Event) => {
        if (!isTyping(event.target) && insideStage(event.target)) mark()
      }
      doc.addEventListener('pointerdown', onPointer, true)
      doc.addEventListener('keydown', onKey, true)
      return () => {
        doc.removeEventListener('pointerdown', onPointer, true)
        doc.removeEventListener('keydown', onKey, true)
      }
    })
    const gamepadTimer = window.setInterval(() => {
      try {
        if (navigator.getGamepads?.().some((pad) => pad?.buttons.some((button) => button.pressed))) mark()
      } catch {
        /* 浏览器禁用 Gamepad API 时只少一条输入信号，不影响游戏 */
      }
    }, 250)
    return () => {
      stop()
      window.clearInterval(gamepadTimer)
    }
  }, [status, session?.id, startupVisitId, gameSlug])

  const statusLabel =
    watchingLive && status === 'running'
      ? t.player.statusLive
      : status === 'running'
        ? t.player.statusRunning
        : status === 'loading'
          ? t.player.statusLoading
          : status === 'error'
            ? t.player.statusError
            : t.player.statusIdle

  const manualCoreRetryAvailable = status === 'error' && nextManualCoreForFailedLaunch() !== null

  const retryLastFailedLaunch = () => {
    const failed = failedLaunchRef.current
    // 页面 ROM / 平台可能已切换；此时应由 start() 按新选择重新探测，不能拿旧地址开局。
    if (!failed || typeof failed.game !== 'string' || failed.game !== romUrl || failed.platform !== platform.id) return false
    if (failed.requiresDocumentReload) {
      // 原地重新 import 会命中当前文档记住的失败依赖；整页导航建立新的模块表后才能重新请求。
      try {
        if (liveOptOut) {
          sessionStorage.setItem('8bitgo.player.reload-hidden', JSON.stringify({
            slug: gameSlug,
            hidden: true,
            expires: Date.now() + 60_000,
          }))
        }
      } catch { /* 存储不可用时也允许玩家重载；不阻止恢复游戏 */ }
      const target = cleanPageRetryUrl(window.location.href)
      if (target) window.location.replace(target)
      else window.location.reload()
      return true
    }
    failedLaunchRef.current = null
    startSeqRef.current += 1
    setError(null)
    setNotice(null)
    setDiag([])
    setDiagCause(null)
    setEngineLines([])
    // 重新给手动尝试完整的自动重试预算，但继续跳过本次已判定不支持的运行时。
    begin(failed.game, failed.platform, failed.runtime, {
      coreOverride: failed.coreOverride,
      coreOverridePinned: failed.coreOverridePinned,
      ruledOut: failed.ruledOut,
      romRefreshed: failed.romRefreshed,
      manualTriedCores: failed.manualTriedCores,
    })
    return true
  }

  const retryWithAnotherCore = () => {
    const failed = failedLaunchRef.current
    const nextCore = nextManualCoreForFailedLaunch(failed)
    if (!failed || !nextCore) return false
    const manualTriedCores = new Set(failed.manualTriedCores ?? [])
    if (failed.coreOverride) manualTriedCores.add(failed.coreOverride)
    const currentCore = emulatorJsCoreForGame(failed.platform, failed.coreOverride ?? coreRef.current)
    if (currentCore) manualTriedCores.add(currentCore)
    manualTriedCores.add(nextCore)
    const resolvedNextCore = emulatorJsCoreForGame(failed.platform, nextCore)
    if (resolvedNextCore) manualTriedCores.add(resolvedNextCore)
    failedLaunchRef.current = null
    startSeqRef.current += 1
    setError(null)
    setNotice(null)
    setDiag([])
    setDiagCause(null)
    setEngineLines([])
    begin(failed.game, failed.platform, failed.runtime, {
      coreOverride: nextCore,
      coreOverridePinned: true,
      ruledOut: failed.ruledOut,
      romRefreshed: failed.romRefreshed,
      manualTriedCores: [...manualTriedCores],
    })
    return true
  }

  /** 空闲态主按钮 */
  const primaryAction = (event: { detail: number }) => {
    if (online) {
      cancelSpeculativePrewarm()
      return startOnline()
    }
    if (status === 'error') {
      promoteSpeculativePrewarm()
      if (retryLastFailedLaunch()) return
    }
    if (romUrl) {
      promoteSpeculativePrewarm()
      const hoverPrewarmAvailable = typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(hover: hover) and (pointer: fine)').matches
      const needsClickPrewarm = !hoverPrewarmAvailable || event.detail === 0
      if (pageRuntime?.id === 'emulatorjs' && engineReady && needsClickPrewarm) {
        const clickAttempt = { startupAttemptId: newStartupId(), startedAt: Date.now() }
        let warmController = promotedPrewarmRef.current
        if (!warmController || warmController.signal.aborted) {
          warmController = new AbortController()
          promotedPrewarmRef.current = warmController
        }
        // 先建立本局 attempt，再在同一点击任务里启动预热；两个请求异步并行，不挡住 ROM 开始下载。
        void start(null, false, clickAttempt)
        prewarmPrimaryAction(true, clickAttempt, warmController.signal)
      } else {
        void start(null)
      }
    } else {
      cancelSpeculativePrewarm()
      inputRef.current?.click()
    }
  }

  /*
    PSP 首次开局最长的一段是下核心（约 7.2MB）。详情页加载完、空闲后就先取进 HTTP 缓存，玩家看简介的时间正好用上。
    其它平台不这么做：PSP 游戏少，打开这页的人意图明确。点了开始不中止（正式请求会接上同一份下载），只有离开页面才停。
  */
  const idlePspCore = !online && Boolean(romUrl) && pageRuntime?.id === 'ppsspp'
  useEffect(() => {
    if (!idlePspCore) return
    const controller = new AbortController()
    let cancelIdle = () => {}
    const schedule = () => {
      cancelIdle = whenIdle(() => {
        if (controller.signal.aborted || !canCreateWebgl()) return
        void import('./prewarm').then(({ prewarmPspCoreOnIdle }) => prewarmPspCoreOnIdle(controller.signal)).catch(() => {})
      }, { timeout: 3000, fallbackMs: 1500 })
    }
    if (document.readyState === 'complete') schedule()
    else window.addEventListener('load', schedule, { once: true })
    return () => {
      window.removeEventListener('load', schedule)
      cancelIdle()
      controller.abort()
    }
  }, [idlePspCore])

  /**
   * “检查在线版本”期间按钮是 disabled，CSS 会把它的 pointer-events 关掉，原来绑在按钮上的
   * hover 预热因此永远不触发。把意图监听放到外层；适配器和核心都等到玩家靠近开局入口才预取，
   * 不让只是浏览详情页的人先执行整份模拟器逻辑。开局路径仍会按需加载并复用在途模块。
   */
  const prewarmPrimaryAction = (
    aggressive: boolean,
    clickAttempt?: { startupAttemptId: string; startedAt: number },
    signal?: AbortSignal,
  ) => {
    // 播放中或失败界面不再接受“开始”悬停意图，避免重进按钮时另开一份投机下载。
    if (status !== 'idle') return
    if (runtimeToPreload) void loadMountOf(runtimeToPreload.id).catch(() => {})
    if (online) return
    // 这两个独立运行时没有无 WebGL 后备；不为无法启动的局提前下载几十 MB 核心。
    if ((pageRuntime?.id === 'ppsspp' || pageRuntime?.id === 'play') && !canCreateWebgl()) return
    // 预热与真正开局必须选同一个核心，否则玩家悬停时会白下载已知会崩溃的新版 WASM。
    const selectedCore = platform.id === 'nds' && pageRuntime?.id === 'emulatorjs' && romUrl &&
      emulatorJsCoreForGame('nds', prewarmCore ?? 'nds') === 'melondsds'
      ? rememberedNdsCore(romUrl) ?? rememberedNdsPerformanceCore(romUrl) ??
        ndsCoreForWebgl2(prewarmCore, canCreateWebgl2()) ?? prewarmCore
      // 开局会直接用低内存 PCSX 的浏览器，悬停时也只预拉它（psxLowmem.ts）
      : platform.id === 'psx' && pageRuntime?.id === 'emulatorjs'
        ? psxLowmemCoreFor(emulatorJsCoreForGame('psx', prewarmCore ?? 'psx'), prefersPsxLowmem()) ?? prewarmCore
        : prewarmCore
    // CHD 开局会改用 Beetle；悬停时若还预拉默认 PCSX，就白下另一份大核心。
    const warmCore = pageRuntime?.id === 'emulatorjs' && romUrl
      ? psxCoreForTransfer(platform.id, selectedCore, romUrl)
      : selectedCore
    // 预热只改善“已经靠近开局”的体验；把缓存与各引擎预热代码留到这个意图点，避免详情页空闲时下载。
    const clickWarmEvents: StartupEvent[] = []
    const clickWarmSlug = clickAttempt ? gameSlugRef.current : undefined
    const clickWarmVisit = clickAttempt ? startupVisitId : undefined
    void import('./prewarm').then(async ({ prewarmMameChdMediaOnHover, prewarmRuntime }) => {
      const warmTask = prewarmRuntime(pageRuntime?.id, warmCore, aggressive, {
        userInitiated: Boolean(clickAttempt),
        waitForCoreWarm: Boolean(clickAttempt),
        signal,
        onEjsCoreWarmEvent: clickAttempt && clickWarmSlug && clickWarmVisit
          ? (event, coreKey) => {
              const eventName: StartupEventName = event === 'start'
                ? 'core_warm_start'
                : event === 'first-byte'
                  ? 'core_warm_first_byte'
                  : event === 'complete'
                    ? 'core_warm_complete'
                    : 'core_cache_hit'
              clickWarmEvents.push({
                visitId: clickWarmVisit,
                attemptId: clickAttempt.startupAttemptId,
                event: eventName,
                runtime: 'emulatorjs',
                platform: platform.id,
                elapsedMs: Math.max(0, Date.now() - clickAttempt.startedAt),
                detail: coreKey,
              })
            }
          : undefined,
      })
      if (aggressive && platform.id === 'arcade' && pageRuntime?.id === 'emulatorjs') {
        // 只在已经走到“开始游戏”这个明确意图点才碰媒体盘；列表浏览、触屏 focus 和成人门之前
        // 都不会提前下载。URL 来自已绑定的内容寻址对象，热区片可由正式开局安全续传。
        prewarmMameChdMediaOnHover((arcadeMameDisksRef.current ?? [])
          .map((disk) => ({ ...disk, url: romUrlForKey(disk.key) }))
          .filter((disk) => Boolean(disk.url)), signal)
      }
      if (clickAttempt && clickWarmSlug) {
        try {
          await warmTask
        } catch {
          // 预热失败不能影响开局；已经采到的阶段仍可用于诊断。
        } finally {
          if (clickWarmEvents.length) recordStartupEvents(clickWarmSlug, clickWarmEvents)
        }
      }
    }).catch(() => {})
    if (pageRuntime?.id === 'jsdos' && effectiveDosSystemUrl) {
      void import('./systemSource')
        .then(({ prewarmSystemCache }) => prewarmSystemCache(effectiveDosSystemUrl, signal))
        .catch(() => {})
    }
    if (pageRuntime?.id === 'jsdos' && dosSockdriveUrl && (aggressive || clickAttempt)) {
      // 不要为了 DOS 的悬停预热静态引入整份适配器；选中 js-dos 时适配器已并行预取。
      void import('./adapters/jsdos')
        .then(({ prewarmSockdriveCache }) => prewarmSockdriveCache(dosSockdriveUrl, Boolean(effectiveDosSystemUrl), signal))
        .catch(() => {})
    }
  }

  /*
    ⚠️ 返回的是**两个兄弟节点**（fragment），不是一个盒子 —— 弹幕输入框刻意在播放器盒子
    **外面**。别为了「看起来整齐」把它塞回去。

    起因（2026-09-07）：详情页给播放器套了一层按**视口高度**限宽的包装
    （GameDetailPage 的 `lg:max-w-[calc((100dvh-10rem)*16/9)]`，为的是矮屏上 16:9 的画面
    不超过视口高度）。弹幕条原来是这个根 div 的子节点，于是跟着白挨了那个限宽 ——
    比底下的标题和资料区窄一截，看着像没对齐。

    而那个限宽的**理由只对 16:9 的东西成立**：画面是 16:9，年龄门那两个框也是 16:9，
    一行输入框不是。所以现在限宽由调用方通过 `className` 交给下面这个播放器盒子，
    弹幕条作为兄弟节点落在包装层的原始宽度上，跟内容列对齐。
  */
  // 动态运行时模块加载失败必须交给外层 AppErrorBoundary：它会核对依赖图并执行有上限的缓存修复 / 刷新。
  if (runtimeModuleError) throw runtimeModuleError

  return (
    <>
    <div
      data-testid="emulator-player"
      className={cx(
        'overflow-hidden rounded-2xl border border-line bg-black',
        figmaDesktop && 'player-figma-shell',
        pagePresentation && chatBarVisible && 'player-figma-shell-joined',
        // 详情页：下面紧贴着弹幕栏，两块拼成一张卡 —— 画面只留上圆角（设计稿 rounded-t-16）
        pagePresentation && chatBarVisible && 'rounded-b-none',
        className,
      )}
    >
      {/*
        桌面端：播放器整体固定 16:9，工具栏是框里的最后一行 —— 它在普通模式和全屏模式里
        都属于模拟器，不会额外撑高详情页；画面区让出工具栏的实际高度，也不会盖住
        EmulatorJS 自己的底部菜单。

        移动端：这套不成立。390pt 宽的屏幕上 16:9 只有 200pt 高，工具栏（三行图标）一占
        就剩不到 80pt 给画面，红白机的游戏窗口小到几乎看不见。所以手机上改成
        「画面自己占一个按平台原生比例的框（见 screenAspect.ts），工具栏排在框下面」——
        页面因此多长几十 pt，手机上滑一下就过去了，换来的是画面高度翻两倍多。

        工具栏本身在手机上也收紧过：状态徽章只留圆点（文字进 title）、间距减半，
        次要按钮（音量 / 手柄 / 另存 / 截屏 / 录像）收进「⋯」弹出层（见 EmulatorTools.tsx），
        于是留在行内的只剩暂停 + 存读档 + ⋯ + 沉浸 + 全屏，三行变一行。

        手机上真正**玩**的时候走的是第三种：游玩布局（playMode）。上面那个小框只是详情页里的
        预览 —— 引擎自带的整套按键（230px 起）塞不进 290pt 高的画面框，只能压在画面上，
        用户实测「按键挡住了，根本玩不了」。所以游戏一跑起来（或玩家点沉浸），舞台自己
        fixed 铺满视口：画面在上、按键在下、这条工具栏压底。退出沉浸回到小框时按键整套收起
        （monitor），点画面回来。DOM 结构三种布局完全一样，只换 className —— iframe 不能重挂。
      */}
      <div
        ref={hostRef}
        data-testid="emulator-stage"
        className={cx(
          'flex w-full flex-col bg-black',
          // 全屏：浏览器已经把它撑满视口，画面吃掉工具栏以外的高度
          // 游玩布局（手机上的沉浸模式，见 playMode）：自己 fixed 铺满视口，压在页面上；
          //         z-[60] 要高过 Layout 那颗 z-50 的「退出沉浸」浮钮（它会盖住画面右上角），
          //         又要低于登录弹窗的 z-[80]
          // 非全屏：桌面端仍是整体 16:9（工具栏在框内，不额外撑高详情页）；
          //         移动端不给整体比例 —— 高度 = 画面的原生比例框 + 工具栏
          // 桌面端那个 16:9 的框：双屏机型选了上下叠时会放宽一档，
          // 其余一切照旧（desktopScreenAspect 默认就返回 sm:aspect-video）。
          // ⚠️ 要用它**顶掉**写死的类名，不能两个一起挂 —— 同为 aspect-ratio 的
          // 两条规则谁赢取决于 Tailwind 生成的先后，那是碰运气
          fullscreen
            ? 'relative h-full'
            : playMode
              ? // touch-none：手指落在画面两侧的黑边上时，双击放大 / 拖动页面都不该发生
                cx('fixed inset-0 z-[60]', 'touch-none')
              : embedFill
                ? 'relative h-full'
                : /*
                    普通分支（详情页里那个框）：16:9 + **高度上限**。
                    上限只挂在这一支 —— 全屏那支舞台自己是 fullscreen 元素、
                    游玩布局那支是 fixed 铺满视口，都不能被 max-h 夹住。
                    为什么是限高不是限宽，见 screenAspect.ts 的 stageHeightCap。

                    ⚠️ 看直播时（liveCap 非空）比例和两个上限**全部由 inline style 给**：
                    比例要按流的实际尺寸算、上限的数字来自流的分辨率，两样都不可能写成
                    Tailwind 的字面量类名。所以这一支把 aspect / max-h 两个类名一起让出去，
                    避免「一个类名 + 一条 inline 规则」同时描述同一件事（谁赢要去想优先级）。
                    mx-auto：框窄了之后居中，否则它会贴在内容列左边。
                  */
                  liveCap
                    ? 'relative mx-auto'
                    : cx(
                        'relative',
                        // 详情页新版设计稿是 2:1；嵌入页 / TV 等其它宿主保持原来的 16:9
                        pagePresentation ? detailPageScreenAspect(platform.id, geometry) : desktopScreenAspect(platform.id, geometry),
                        stageHeightCap(immersive),
                      ),
          dragging && 'ring-2 ring-brand ring-inset',
        )}
        onDragOver={(e) => {
          e.preventDefault()
          if (!busy) setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
        /* 看直播时的比例 + 两个上限。见上面那段注释和 screenAspect.ts 的 liveStageStyle */
        style={liveCap}
      >
        <div
          className={cx(
            'relative min-h-0',
            // 全屏和游玩布局都是「吃掉工具栏以外的全部高度」；iframe 竖着的话，
            // EmulatorJS 那边画布会给按键让位（见 adapters/emulatorjs.ts 的 FRAME_HTML）
            fullscreen || playMode || embedFill
              ? 'flex-1'
              : cx(
                  // 移动端：自己占一个按平台原生比例的框。flex-none 是必须的 ——
                  // 外层此时是 auto 高度，带着 flex-1（flex-basis:0）会被算成 0 高，画面整块消失
                  'flex-none sm:flex-1 sm:aspect-auto',
                  mobileScreenAspect(platform.id, geometry),
                  // 极矮的屏幕上兜一道，别让竖屏平台（NDS / J2ME）把整页顶开
                  'max-h-[72dvh] sm:max-h-none',
                ),
          )}
        >
          {/* 运行时挂载点：iframe 由运行时注入，React 不管理其子节点 */}
          <div ref={frameRef} className={cx('absolute inset-0', busy ? 'block' : 'hidden')} />

          {/*
            弹幕层。压在画面上，pointer-events-none —— 它绝不能挡住游戏的触摸和点击。
            2026-09-16 起改成**永远在最顶层**：z-index 写在组件里（LiveChat.tsx 的 z-40）。
            原先是靠 DOM 顺序排在浮层**之前**，结果「主播暂时离开」那张蒙版把弹幕整层糊住。
            之所以敢放最上面，还是因为 pointer-events-none —— 盖得住，也照样点得到。
          */}
          {liveChatOn && <LiveChatLane messages={chat.messages} />}

          {/*
            监视器态（见 monitor）的「点一下回去玩」。手机上退出沉浸后游戏还在这个小框里跑，
            但这儿是按不了的：引擎的按键已经收起，我们那套行内手柄也不在这儿。
            整块画面做成一个按钮，点哪儿都回到游玩布局，底下压一行字说明白。
            只在跑起来之后画 —— 加载中画面上是进度条，空闲时是开始按钮，都不该被盖住。
          */}
          {monitor && status === 'running' && (
            <button
              type="button"
              onClick={enterPlayMode}
              aria-label={t.player.tapToPlay}
              className="absolute inset-0 z-30 flex items-end justify-center bg-transparent pb-3"
            >
              <span className="rounded-full border border-white/25 bg-black/70 px-3 py-1.5 text-[11px] font-semibold text-white/90 shadow-lg backdrop-blur">
                ◧ {t.player.tapToPlay}
              </span>
            </button>
          )}

          {/*
            触屏手柄（浮层那一路）。只对声明了 'touchpad' 能力的运行时出现 ——
            EmulatorJS 自带虚拟手柄（见 adapters/emulatorjs.ts 的 showVirtualGamepad），
            两套不能同时冒出来。

            手机竖屏时不走这里，改成画面下面单独一条（见下面 padInline 那块）：
            画面框只有 291pt 高，浮层的十字键要压掉四成。
          */}
          {showPad && !padInline && (
            <Suspense fallback={null}>
              <LazyTouchPad handle={handle} onInput={dismissPadHint} highlight={padHint} />
            </Suspense>
          )}

          {/* 横屏工具栏的把手（见 landscapeBar）。往右让开 4rem：矮屏上 GBA / SNES 的 L 键会升到左上角 */}
          {landscapeBar && status === 'running' && (
            <button
              type="button"
              data-landscape-tools=""
              onClick={() => setLandscapeBarOpen((open) => !open)}
              aria-label={t.player.tools.more}
              title={t.player.tools.more}
              aria-expanded={landscapeBarOpen}
              className="absolute left-[calc(max(0.5rem,env(safe-area-inset-left))+4rem)] top-1 z-30 inline-flex size-11 touch-manipulation items-center justify-center rounded-lg border border-white/20 bg-black/40 text-lg font-bold leading-none text-white/75 backdrop-blur-sm"
            >
              <span aria-hidden>⋯</span>
            </button>
          )}

          {/*
            开局提示气泡。玩家的视线在画面里，所以提示画在画面里，然后把他引到按键那儿去。

            贴哪一边由 padBelow 决定，这一格不能搞错：
              手柄在画面**下面**（我们那套 inline）→ 贴画面下沿，紧挨着它，箭头往下指
              手柄压在画面**上**（我们的浮层 / EmulatorJS 自带的那套）→ 必须贴**上**沿，
              贴下沿的话气泡正好盖住要指的那排按键 —— 教人按键的东西把按键挡了。
            两种情况都用 👇：手柄要么在下面，要么在画面靠下的位置，方向是一致的。
          */}
          {hasOnscreenPad && padHint && (
            <div
              className={cx(
                'pointer-events-none absolute inset-x-0 z-30 flex justify-center px-2',
                padBelow ? 'bottom-0 pb-2' : 'top-0 pt-2',
              )}
            >
              <div className="pointer-events-auto flex items-start gap-2 rounded-xl border border-white/20 bg-black/80 px-3 py-2 text-left text-[11px] leading-snug text-white/90 shadow-lg backdrop-blur">
                <span aria-hidden className="text-base leading-none">
                  🎮
                </span>
                <span>
                  <span className="block font-semibold text-white">
                    {touchScreenConsole
                      ? t.player.padHintTouch
                      : padBelow || enginePadStacked
                        ? t.player.padHintBelow
                        : t.player.padHintOverlay}
                  </span>
                  {/*
                    第二行按机型分三套：
                      触屏机型（NDS）—— 按键默认是收起的，得告诉他去哪儿调出来
                      DOS —— 键位和主机完全不是一回事（A=Ctrl 开火、B=Alt、START=回车）
                      其余 —— 主机那套十字键 + A/B
                  */}
                  {touchScreenConsole
                    ? t.player.padHintTouchKeys
                    : activeRuntime?.id === 'jsdos'
                      ? t.player.padHintKeysDos
                      : (session?.platform ?? platform.id) === 'arcade'
                        ? caps.has('lightgun') ? t.player.padHintLightgun : t.player.padHintKeysArcade
                        : t.player.padHintKeys}
                </span>
                <button
                  type="button"
                  onClick={dismissPadHint}
                  className="ml-1 shrink-0 rounded-md border border-white/25 px-2 py-1 font-semibold text-white/80 hover:border-white/50 hover:text-white"
                >
                  {t.player.padHintGot}
                </button>
              </div>
            </div>
          )}

          {/*
            「上场当 2P」的画面内浮层（见 emulator/coopSeat.ts）。

            ⚠️ 为什么不能只靠弹幕框那颗 👥：那一行在**全屏和沉浸式游玩时根本不画**
            （`chatBarOn && !fullscreen && !playMode`），而这两种恰恰是玩同屏双打游戏
            最常见的姿势。只有按钮的话，观众的请求会一声不响地掉在地上 ——
            房主既看不见也点不到，观众那边只干等着「等房主同意…」。
            所以画在画面里：贴上沿（下沿留给手柄和开局提示），三种布局都在。

            两侧共用这一块，但同时只可能出现一条：
              房主 —— 有人在等答复 → 带「让 TA 上场 / 忽略」两颗按钮
              房主 —— 没人申请就点了「让人上场」→ 一句解释（nudge，几秒后自己消失）
              访客 —— 座位刚被收回 → 只是一句话，几秒后自己消失
          */}
          {/*
            联机房：观众申请上场。不挡操作 —— 只占画面上沿一小条，点不点都不影响游戏，
            15 秒（SEAT_REQUEST_TTL_MS）到点自己收起，等于拒绝。
          */}
          {seatAsk && isHost && (
            <div className="pointer-events-none absolute inset-x-0 top-0 z-30 flex justify-center px-2 pt-2">
              <div
                role="status"
                className="pointer-events-auto flex max-w-full items-center gap-2 rounded-xl border border-white/20 bg-black/80 px-3 py-2 text-left text-[11px] leading-snug text-white/90 shadow-lg backdrop-blur"
              >
                <span aria-hidden className="text-base leading-none">
                  🎮
                </span>
                <span className="min-w-0 truncate font-semibold text-white">
                  {seatAsk.name ? fmt(t.player.seatAskFrom, { name: seatAsk.name }) : t.player.seatAskTitle}
                </span>
                <span className="shrink-0 tabular-nums text-white/60">{seatAskLeft}s</span>
                <button
                  type="button"
                  onClick={() => answerSeat(seatAsk.userid, true)}
                  className="shrink-0 rounded-md border border-live/60 bg-live/15 px-2 py-1 font-semibold text-live hover:bg-live/25"
                >
                  {t.player.seatAccept}
                </button>
                <button
                  type="button"
                  onClick={() => answerSeat(seatAsk.userid, false)}
                  className="shrink-0 rounded-md border border-white/25 px-2 py-1 font-semibold text-white/80 hover:border-white/50 hover:text-white"
                >
                  {t.player.seatReject}
                </button>
              </div>
            </div>
          )}
          {!(seatAsk && isHost) && (liveCtl?.coop?.pending || liveCtl?.coop?.nudge || coopLost) && (
            <div className="pointer-events-none absolute inset-x-0 top-0 z-30 flex justify-center px-2 pt-2">
              <div className="pointer-events-auto flex items-center gap-2 rounded-xl border border-white/20 bg-black/80 px-3 py-2 text-left text-[11px] leading-snug text-white/90 shadow-lg backdrop-blur">
                <span aria-hidden className="text-base leading-none">
                  👥
                </span>
                {liveCtl?.coop?.pending ? (
                  <>
                    <span className="font-semibold text-white">
                      {liveCtl.coop.who ? fmt(t.player.coopAskFrom, { name: liveCtl.coop.who }) : t.player.coopAskTitle}
                    </span>
                    <button
                      type="button"
                      onClick={liveCtl.coop.accept}
                      className="shrink-0 rounded-md border border-live/60 bg-live/15 px-2 py-1 font-semibold text-live hover:bg-live/25"
                    >
                      {t.player.coopLet}
                    </button>
                    <button
                      type="button"
                      onClick={liveCtl.coop.dismiss}
                      className="shrink-0 rounded-md border border-white/25 px-2 py-1 font-semibold text-white/80 hover:border-white/50 hover:text-white"
                    >
                      {t.player.coopIgnore}
                    </button>
                  </>
                ) : liveCtl?.coop?.nudge ? (
                  // 没人申请就点了「让人上场」：这颗按钮是个应答器，得把流程说清楚
                  <span className="font-semibold text-white">{t.player.coopNudge}</span>
                ) : (
                  <span className="font-semibold text-white">{t.player.coopLost}</span>
                )}
              </div>
            </div>
          )}

          {/*
            主播切到后台 / 暂时离开：画面被浏览器冻住不是断开。盖一层轻微模糊的遮罩，
            中间告诉观众「主播暂时离开」，别让冻结的最后一帧孤零零地晾着。
            只在真的在看（已连上、在跑）时出现；连接中 / 出错那两个态各有自己的遮罩。
            模糊交给 backdrop-blur —— 它直接糊住背后的冻结帧，比再叠一张图省事。
          */}
          {watchingLive && status === 'running' && liveFrozen && (
            <div className="absolute inset-0 z-30 flex items-center justify-center backdrop-blur-sm">
              <div className="absolute inset-0 bg-black/40" aria-hidden />
              {/*
                等主播回来的这段空档放广告位（原来是 🚪 图标）。
                这是「等」的状态不是「玩」的状态：画面本来就被冻住了，广告不挡任何操作。

                ⚠️ 内层容器必须自己带 w-full + max-w-*。外层是 flex items-center，
                flex 子项的宽度由内容决定，而空的 <ins> 没有内容 —— 不给宽度就退回 0，
                AdSense 直接不填（和空闲态那个坑一模一样）。
                horizontal：只占一条横幅，下面「主播暂时离开」那行字照旧露在视线里。
              */}
              <div className="relative flex w-full max-w-md flex-col items-center gap-3 px-6 text-center">
                <AdSenseSlot slot="9386967599" format="horizontal" responsive={false} />
                <span className="text-base font-semibold text-white/90 sm:text-lg">{t.runtime.liveHostLeft}</span>
              </div>
            </div>
          )}

          {!busy && (
            <div className="absolute inset-0">
              <div className="absolute inset-0 opacity-60 blur-sm">{backdrop}</div>
              <div className="scanlines absolute inset-0" aria-hidden />
              <div className="absolute inset-0 bg-gradient-to-t from-black via-black/60 to-black/20" />

              {/*
                内容容器。两条约束都是「手机上按钮不能被挤没」：

                1. **overflow-y-auto + 内层 m-auto，不用 justify-center。**
                   justify-center 在内容超高时会把**两端一起**剪掉，而剪掉的那部分够不着
                   （flex 的居中溢出不可滚动）—— 2026-09-17 线上就是这样：手机上画面框
                   只有三百多像素高，广告一长，「开始游戏」整个消失，也没法滚出来。
                   m-auto 有空间时同样居中，没空间时自己塌成 0 并允许滚动，按钮永远够得到。
                2. 广告用 horizontal，理由见下面那一格。
              */}
              <div className="absolute inset-0 flex flex-col items-center overflow-x-hidden overflow-y-auto overscroll-contain px-6 py-3 text-center">
                {/*
                  手机端锁定这一组的外框高度：ROM 探测结束会补上就绪提示和下载入口，内容变高时若只设 min-height，
                  m-auto 会重新居中并把整组控件往上推（PageSpeed 的 CLS 诊断实际命中这里）。溢出仍由外层舞台滚动容器承接；
                  桌面端舞台本身有固定比例，保留 min-height 让较多的控制项完整展开。
                */}
              <div className={cx('m-auto flex w-full flex-col items-center gap-4', pagePresentation && 'h-48 sm:h-auto sm:min-h-48')}>
              {!engineReady ? (
                <>
                  {pagePresentation && status === 'idle' && !joining && (stagePoster || displayTitle) && (
                    <div className="flex max-w-full flex-col items-center gap-3 lg:mb-2 lg:gap-4">
                      {stagePoster && (
                        <div
                          aria-hidden
                          className="game-stage-poster size-[72px] overflow-hidden rounded-[7px] drop-shadow-[0_4px_3.35px_rgba(0,0,0,0.1)] max-sm:hidden lg:size-[111px]"
                        >
                          {stagePoster}
                        </div>
                      )}
                      {displayTitle && (
                        <p className="max-w-full truncate text-xl font-extrabold leading-tight tracking-[-0.35px] text-[#f2f4f8] lg:text-[30px] lg:leading-9">
                          {displayTitle}
                        </p>
                      )}
                    </div>
                  )}
                  {pagePresentation && !online && status === 'idle' && (
                    <div className="flex min-h-[30px] items-center justify-center">
                      <p aria-hidden className="invisible inline-flex items-center gap-2 rounded-full border border-emerald-200/25 bg-emerald-950/55 px-3 py-1.5 text-xs font-semibold text-emerald-50 shadow-sm backdrop-blur">
                        <span aria-hidden className="size-2 rounded-full bg-brand shadow-[0_0_10px_var(--color-brand)]" />
                        {t.player.readyToPlay}
                      </p>
                    </div>
                  )}
                  <span className={cx('inline-flex flex-wrap items-center justify-center', pagePresentation ? 'gap-4' : 'gap-2')}>
                    <Button size="lg" disabled>
                      {t.player.loadingEngine}
                    </Button>
                    {pagePresentation && (onShare || (!online && (romUrl || romChecking))) && (
                      <span className="inline-flex items-stretch" aria-hidden>
                        {onShare && (
                          <span className={cx(PAGE_ICON_BUTTON, !online && romUrl ? '-mr-px rounded-l-2xl' : 'rounded-2xl', 'invisible pointer-events-none')}>
                            <img src={shareIcon} alt="" width={23} height={22} draggable={false} className="block h-[22px] w-[23px] shrink-0" />
                          </span>
                        )}
                        {!online && (romUrl || romChecking) && (
                          <span className={cx(PAGE_ICON_BUTTON, onShare ? 'rounded-r-2xl' : 'rounded-2xl', 'invisible pointer-events-none')}>
                            <img src={downloadIcon} alt="" width={20} height={20} draggable={false} className="block h-5 w-5 shrink-0" />
                          </span>
                        )}
                      </span>
                    )}
                  </span>
                </>
              ) : supported ? (
                <>
                  {/*
                    详情页新版设计稿：封面 + 标题压在开始按钮上方（设计稿 111px 封面、30px 标题）。
                    只在普通空闲态画：出错时要把位置让给错误提示，进邀请链接时下面有一段说明文字。
                    窄屏不画封面 —— 手机上画面框只有三百来像素高，开始按钮必须在第一屏里。
                    标题用 <p> 不用标题标签：页面的 <h1> 在播放器下面，这里只是同名的装饰，
                    再来一个 <h2> 会让文档大纲在 <h1> 之前多出一个同名标题。
                  */}
                  {pagePresentation && status === 'idle' && !joining && (stagePoster || displayTitle) && (
                    <div className="flex max-w-full flex-col items-center gap-3 lg:mb-2 lg:gap-4">
                      {stagePoster && (
                        <div
                          aria-hidden
                          className="game-stage-poster size-[72px] overflow-hidden rounded-[7px] drop-shadow-[0_4px_3.35px_rgba(0,0,0,0.1)] max-sm:hidden lg:size-[111px]"
                        >
                          {stagePoster}
                        </div>
                      )}
                      {displayTitle && (
                        <p className="max-w-full truncate text-xl font-extrabold leading-tight tracking-[-0.35px] text-[#f2f4f8] lg:text-[30px] lg:leading-9">
                          {displayTitle}
                        </p>
                      )}
                    </div>
                  )}
                  {/*
                    桌面端按键图仍放在开始按钮上方；窄屏必须直接收掉。
                    触屏玩家开局后会看到屏幕手柄提示；把广告放到操作入口之后，按钮不再被广告挤出首屏。
                  */}
                  {showKeymap && (
                    <PadDiagram
                      runtimeId={(session?.runtime.id ?? pageRuntime?.id) as string | undefined}
                      platform={platform.id}
                      gameSlug={gameSlug}
                      arcadeButtons={arcadeButtons}
                      arcadeBios={arcadeBios}
                      core={session?.coreOverride ?? core}
                      mahjongPanel={isMahjongPanelGame(platform.id, session?.coreOverride ?? core, [romUrl])}
                      lightgun={isLightgunGame(platform.id, session?.coreOverride ?? core, [romUrl])}
                      className="mb-1 max-sm:hidden"
                    />
                  )}
                  {/* 即使 ROM 还没探完或不可用，也保留提示槽；否则下面的开始按钮会随状态上下跳。 */}
                  {pagePresentation && !online && status === 'idle' && (
                    <div className="flex min-h-[30px] items-center justify-center">
                      <p
                        role={romUrl && !romChecking && !romUnavailable ? 'status' : undefined}
                        aria-live={romUrl && !romChecking && !romUnavailable ? 'polite' : undefined}
                        aria-hidden={!romUrl || romChecking || romUnavailable}
                        className={cx(
                          'inline-flex items-center gap-2 rounded-full border border-emerald-200/25 bg-emerald-950/55 px-3 py-1.5 text-xs font-semibold text-emerald-50 shadow-sm backdrop-blur',
                          (!romUrl || romChecking || romUnavailable) && 'invisible',
                        )}
                      >
                        <span aria-hidden className="size-2 rounded-full bg-brand shadow-[0_0_10px_var(--color-brand)]" />
                        {t.player.readyToPlay}
                      </p>
                    </div>
                  )}
                  <span
                    className={cx('inline-flex flex-wrap items-center justify-center', pagePresentation ? 'gap-4' : 'gap-2')}
                    onPointerEnter={() => {
                      if (!speculativePrewarmRef.current || speculativePrewarmRef.current.signal.aborted) {
                        speculativePrewarmRef.current = new AbortController()
                      }
                      prewarmPrimaryAction(true, undefined, speculativePrewarmRef.current.signal)
                    }}
                    onPointerLeave={cancelSpeculativePrewarm}
                    onFocusCapture={() => prewarmPrimaryAction(false)}
                  >
                    <Button
                      size="lg"
                      data-player-start={figmaDesktop ? '' : undefined}
                      disabled={(!online && romChecking) || joinBlocked}
                      onClick={primaryAction}
                    >
                      <span aria-hidden className={cx(figmaDesktop && !online && status !== 'error' && 'player-figma-start-icon')}>
                        {online
                          ? (willWatch ? '👀' : '👥')
                          : status === 'error' && romUrl
                            ? '↻'
                            : figmaDesktop
                              ? <img src={startGamepadIcon} alt="" width="16" height="16" draggable={false} />
                              : '▶'}
                      </span>{' '}
                      {joining && online
                        ? willWatch
                          ? t.player.watchRoom
                          : inviteFull
                            ? t.player.roomFull
                            : inviteGone
                              ? t.player.roomGoneShort
                              : t.player.joinRoom
                        : online
                          ? t.player.onlineStart
                          : romChecking
                            ? t.player.checkingCloud
                            : romUrl
                              ? status === 'error'
                                ? t.player.retryStart
                                : t.player.start
                              : t.player.pickRom}
                    </Button>
                    {/*
                      详情页设计稿：开始按钮右侧一组「分享 | 下载」图标按钮（白底、1.25px 描边、底部 4px 实心阴影）。
                      下载仍是原来那颗「下载 ROM」的同一个动作（downloadCurrentRom），只是从下面那个说明框挪上来；
                      联机模式下没有本机 ROM 可下，不画。两颗都在时左右拼成一块，中间描边重叠 1px。
                    */}
                    {/* 下载入口出现前先占住同宽位置，防止分享按钮组被重新居中。 */}
                    {pagePresentation && (onShare || (!online && (romUrl || romChecking))) && (
                      // 手机上检查在线版本时主按钮文字更长，这组会折到第二行，把「选择 ROM」顶出画面框
                      <span className={cx('inline-flex items-stretch', !online && romChecking && !romUrl && 'max-sm:hidden')}>
                        {!online && romUrl ? (
                          <button
                            type="button"
                            disabled={romDownloadBusy}
                            aria-busy={romDownloadBusy}
                            onClick={() => void downloadCurrentRom()}
                            aria-label={romDownloadBusy ? t.player.downloadingRom : t.player.downloadRom}
                            title={romDownloadBusy ? t.player.downloadingRom : `${t.player.downloadRom} · ${t.player.downloadRomHint}`}
                            className={cx(PAGE_ICON_BUTTON, onShare && '-mr-px', romDownloadBusy && 'cursor-wait')}
                          >
                            <img src={downloadIcon} alt="" width="54" height="50" draggable={false} className={cx('pointer-events-none absolute -left-[3px] -top-0.5 max-w-none', romDownloadBusy && 'animate-pulse')} />
                          </button>
                        ) : !online && romChecking ? (
                          <span aria-hidden className={cx(PAGE_ICON_BUTTON, 'invisible pointer-events-none', onShare && '-mr-px')}>
                            <img src={downloadIcon} alt="" width="54" height="50" draggable={false} className="pointer-events-none absolute -left-[3px] -top-0.5 max-w-none" />
                          </span>
                        ) : null}
                        {onShare && (
                          <button
                            type="button"
                            onClick={() => {
                              cancelSpeculativePrewarm()
                              onShare()
                            }}
                            aria-label={t.game.share}
                            title={t.game.share}
                            className={PAGE_ICON_BUTTON}
                          >
                            <img src={shareIcon} alt="" width="54" height="50" draggable={false} className="pointer-events-none absolute -left-[3px] -top-0.5 max-w-none" />
                          </button>
                        )}
                      </span>
                    )}
                    {!online && romUrl && pageRuntime?.id === 'ppsspp' && (
                      <select
                        aria-label={t.player.pspLoadMode}
                        title={t.player.pspLoadMode}
                        value={pspLoadMode}
                        onChange={(event) => setPspLoadMode(event.target.value as 'stream' | 'download')}
                        className="h-11 max-w-full rounded-xl border border-white/30 bg-black/75 px-3 text-sm font-semibold text-white outline-none focus-visible:ring-2 focus-visible:ring-primary"
                      >
                        <option value="stream">{t.player.pspStream}</option>
                        <option value="download">{t.player.pspDownload}</option>
                      </select>
                    )}
                  </span>
                  {!online && romChecking && status === 'idle' && (
                    /*
                      云端预检遇到弱网时可能要跨三轮确认。不要让这段等待封死唯一的开局入口：
                      本地 ROM 不依赖云端 HEAD，玩家点一下就可以选文件继续；按钮放在预热热区外，
                      避免“想选本地文件”却先并行拉下一份大核心。真实点击也保留 iOS 文件选择器所需的用户手势。
                    */
                    <button
                      type="button"
                      onClick={() => inputRef.current?.click()}
                      className="inline-flex min-h-11 items-center justify-center rounded-xl border border-white/35 bg-black/45 px-4 text-sm font-semibold text-white transition hover:border-white/55 hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-black"
                    >
                      {t.player.pickRom}
                    </button>
                  )}
                  {!online && romUrl && pageRuntime?.id === 'ppsspp' && pspLoadMode === 'download' && (
                    <p className="max-w-md text-[11px] leading-relaxed text-white/70 sm:text-xs">
                      {t.player.pspDownloadHint}
                    </p>
                  )}
                  {/* empty:hidden：详情页这一格常常什么都不放，空的 flex 子项也会吃掉一道 gap，把按钮组顶偏 */}
                  <div className="w-full max-w-xl text-xs leading-relaxed text-white/80 empty:hidden sm:text-sm">
                    {joining && online ? (
                      <>
                        {inviteGone
                          ? t.player.roomGone
                          : inviteChanging
                            ? t.player.hostChanged
                            : willWatch
                            ? inviteFull
                              ? t.player.watchHint
                              : t.player.watchHintPick
                            : inviteRoom
                              ? fmt(t.player.joinHint, {
                                  host: inviteRoom.host?.nickname ?? '—',
                                  players: String(inviteRoom.players),
                                  max: String(inviteRoom.max),
                                  slot: String(Math.min(inviteRoom.players + 1, inviteRoom.max)),
                                })
                              : t.player.roomLookup}
                        <br />
                        {/* 位子还空着，但只想看别人玩 */}
                        {canWatch && !willWatch && inviteId && (
                          <button
                            type="button"
                            className="mx-1 underline underline-offset-2 hover:text-white"
                            onClick={() => startP2p(inviteId, undefined, 'spectator')}
                          >
                            {t.player.watchInstead}
                          </button>
                        )}
                        <button
                          type="button"
                          className="mx-1 underline underline-offset-2 hover:text-white"
                          onClick={() => setIgnoreInvite(true)}
                        >
                          {t.player.createOwnRoom}
                        </button>
                      </>
                    ) : online ? (
                      <>
                        {fmt(channel === 'p2p' ? t.player.p2pHint : t.player.onlineHint, { max: String(slots) })}
                        <br />
                        <span className="mr-1">{t.player.alsoCan}</span>
                        <button type="button" className="mx-1 inline-flex min-h-10 items-center rounded-lg border border-white/30 bg-black/45 px-3 font-semibold text-white transition hover:border-white/60 hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-black" onClick={() => setMode('local')}>
                          {t.player.localInstead}
                        </button>
                        {pageRuntime ? fmt(t.player.localInsteadHint, { runtime: pageRuntime.name }) : ''}
                      </>
                    ) : romUrl && pagePresentation ? (
                      /*
                        详情页：下载已经是开始按钮旁那颗图标，这里不再重复一整块说明框（设计稿没有这块）。
                        下载失败的提示和「改成联机玩」的入口仍要留着 —— 前者不说的话点了没反应，
                        后者是这一路唯一的联机开局入口。
                      */
                      (romDownloadError || onlineOk) ? (
                        <div className="flex flex-col items-center gap-2">
                          {romDownloadError && (
                            <p role="alert" className="text-xs text-red-200">{t.player.downloadRomFailed}</p>
                          )}
                          {onlineOk && (
                            <button
                              type="button"
                              className="min-h-10 rounded-lg px-3 text-xs font-semibold text-white/70 underline-offset-4 transition hover:text-white hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-black"
                              onClick={() => setMode('online')}
                            >
                              {t.player.onlineInstead}
                            </button>
                          )}
                        </div>
                      ) : null
                    ) : romUrl ? (
                      <div className="flex flex-col items-center gap-2.5">
                        <div className="w-full rounded-2xl border border-white/25 bg-black/45 px-4 py-3 text-center backdrop-blur">
                          <p className="mb-2 text-[11px] font-semibold tracking-wide text-white/65">
                            {t.player.alsoCan.trim()}
                          </p>
                          <button
                            type="button"
                            disabled={romDownloadBusy}
                            aria-busy={romDownloadBusy}
                            className="inline-flex min-h-11 max-w-full items-center justify-center rounded-xl border border-white/30 bg-white/10 px-4 py-2 text-center font-semibold text-white transition hover:border-white/55 hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-black disabled:cursor-wait disabled:opacity-65"
                            onClick={() => void downloadCurrentRom()}
                          >
                            {romDownloadBusy ? t.player.downloadingRom : t.player.downloadRom}
                          </button>
                          <p className="mt-2 text-xs text-white/70">{t.player.downloadRomHint}</p>
                          {romDownloadError && (
                            <p role="alert" className="mt-2 text-xs text-red-200">{t.player.downloadRomFailed}</p>
                          )}
                        </div>
                        {onlineOk && (
                          <button
                            type="button"
                            className="min-h-10 rounded-lg px-3 text-xs font-semibold text-white/70 underline-offset-4 transition hover:text-white hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-black"
                            onClick={() => setMode('online')}
                          >
                            {t.player.onlineInstead}
                          </button>
                        )}
                      </div>
                    ) : romChecking ? (
                      <>{t.player.checkingHint}</>
                    ) : (
                      <>
                        {romUnavailable && (
                          <>
                            {/* 探不到 ≠ 真没有。现在这两种情况在 useRomUrl 里已经分开了：
                                「没问出来」会自动退避重试三次、网络恢复时还会再来一轮，
                                都救不回来才落到这里 —— 那就照实说是读不到，别赖在语言版本上。
                                手动的「重新检查」两种情况都留着：真没有的那一路，
                                场景往往是管理员刚把 ROM 传上去。 */}
                            <span className="font-semibold text-white">
                              {romUnreachable ? t.player.romUnreachable : t.player.noCurrentLanguageVersion}
                            </span>
                            {onRetryRom && (
                              <>
                                {' '}
                                <button
                                  type="button"
                                  onClick={onRetryRom}
                                  className="underline underline-offset-2 hover:text-white"
                                >
                                  {t.player.retryRom}
                                </button>
                              </>
                            )}
                            <br />
                          </>
                        )}
                        {fmt(t.player.dropHint, { platform: platformLabel(t, platform.id, platform.name) })}
                        <br />
                        {fmt(t.player.formats, {
                          exts: platform.romExtensions.join(' '),
                          runtime: pageRuntime?.name ?? '',
                        })}
                      </>
                    )}
                  </div>
                  {/* 玩家进入页面的第一目标是开局；广告排在开始与备用入口之后，避免先占视线或挤压小屏按钮。 */}
                  <AdSenseSlot slot="9386967599" format="horizontal" responsive={false} className="max-w-xl" />
                  {/*
                    资料片开关。只在**本机开局**这条路上出现：联机由房主的机器跑，
                    观战根本不跑游戏，这两种情况下勾它没有任何意义，反而会让人以为
                    自己下的那份会生效。
                  */}
                  {optionalExtras.length > 0 && !online && !willWatch && (
                    <label className="flex max-w-md cursor-pointer items-center gap-2 rounded-lg border border-white/20 bg-black/50 px-3 py-2 text-[11px] leading-relaxed text-white/80 backdrop-blur hover:border-white/40 hover:text-white sm:text-xs">
                      <input
                        type="checkbox"
                        className="size-4 shrink-0 accent-brand"
                        checked={wantExtras}
                        onChange={(e) => {
                          setWantExtras(e.target.checked)
                          writeExtrasChoice(gameSlug, e.target.checked)
                        }}
                      />
                      <span>
                        {fmt(extrasBytes === null ? t.player.extrasToggle : t.player.extrasToggleSized, {
                          name: dosExtrasLabel?.trim() || t.player.extrasFallbackName,
                          size: extrasBytes === null ? '' : formatBytes(extrasBytes),
                        })}
                      </span>
                    </label>
                  )}
                </>
              ) : (
                <div className="max-w-md rounded-xl border border-line bg-black/60 p-4 text-sm text-white/80 backdrop-blur">
                  <p className="font-semibold text-white">{t.player.unsupportedTitle}</p>
                  <p className="mt-1 text-xs leading-relaxed">
                    {fmt(t.player.unsupportedBody, { platform: platformLabel(t, platform.id, platform.name) })}
                  </p>
                </div>
              )}
              {error && (
                <p role="alert" className="max-w-md rounded-lg bg-live/20 px-3 py-2 text-xs text-red-200">
                  {error}
                  {/*
                    看直播这条路出错（连不上 / 中断 / 超时）之后播放器不会自动重试，而 ▶ 是「自己开一局」——
                    以前观众想再看一次只能刷新页面。这里给一个直接重连的入口；
                    ignoreInvite 是玩家自己离开过直播间的标记，那时候不该再把他往回拉。
                  */}
                  {liveInvite && !ignoreInvite && status === 'error' && (
                    <>
                      {' '}
                      <button
                        type="button"
                        className="underline underline-offset-2 hover:text-white"
                        onClick={() => startWatchLive(liveInvite)}
                      >
                        {t.player.rewatchLive}
                      </button>
                    </>
                  )}
                  {manualCoreRetryAvailable && (
                    <>
                      {' '}
                      <button
                        type="button"
                        className="underline underline-offset-2 hover:text-white"
                        onClick={retryWithAnotherCore}
                      >
                        {t.player.tryAnotherCore}
                      </button>
                    </>
                  )}
                  {/* 出错的人最需要一个出口：直接去评论区留一句，slug / 引擎由页面那边带上 */}
                  {onReport && (
                    <>
                      {' '}
                      <button type="button" onClick={onReport} className="underline underline-offset-2 hover:text-white">
                        {t.player.reportProblem}
                      </button>
                    </>
                  )}
                </p>
              )}
              {debug && (diag.length > 0 || diagCause) && (
                <div className="mt-2 max-w-md rounded-lg border border-white/15 bg-black/40 p-3 text-[11px] leading-relaxed text-white/80">
                  <div className="mb-1 font-semibold text-white">调试诊断</div>
                  {diagCause && (
                    <div
                      className={cx(
                        'mb-2 rounded px-2 py-1',
                        diagCause === 'rom' ? 'bg-red-500/20 text-red-200' : diagCause === 'runtime' ? 'bg-amber-500/20 text-amber-200' : 'bg-white/10 text-white',
                      )}
                    >
                      判断：
                      {diagCause === 'rom'
                        ? 'ROM 本身的问题（文件损坏 / 不被识别 / 核心读不了）'
                        : diagCause === 'runtime'
                          ? '模拟器不支持这份 ROM（换引擎也跑不了）'
                          : '其它（引擎 / 网络 / 浏览器环境）'}
                    </div>
                  )}
                  <ol className="space-y-0.5">
                    {diag.map((e) => (
                      <li key={e.stage} className="flex gap-2">
                        <span className={cx('shrink-0 font-mono', e.status === 'ok' ? 'text-green-400' : e.status === 'fail' ? 'text-red-400' : 'text-white/40')}>
                          {e.status === 'ok' ? '✓' : e.status === 'fail' ? '✗' : '·'}
                        </span>
                        <span>
                          <span className="text-white/90">{e.label}</span>
                          {e.detail ? ` — ${e.detail}` : ''}
                        </span>
                      </li>
                    ))}
                  </ol>
                  {engineLines.length > 0 && (
                    <details className="mt-2">
                      <summary className="cursor-pointer text-white/70 hover:text-white">模拟器日志（{engineLines.length} 行）</summary>
                      <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-[10px] text-white/70">{engineLines.join('\n')}</pre>
                    </details>
                  )}
                </div>
              )}
              </div>
              </div>
            </div>
          )}

          {status === 'loading' && (
          /*
           * 加载遮罩：只有「少女祈祷中....」和一个只进不退的百分比。
           *
           * 「一种状态」是刻意的：适配器报的是每个阶段各自的 0~1，四个阶段直接画上去，
           * 玩家一局加载里会看到条子涨满又归零好几次，像坏了。合成在 loadProgress.ts 里做。
           *
           * 两层意思。一是不遮不行 —— 资源没下完就让玩家点下去，按键喂给一个还没起来的
           * 引擎，表现是「怎么按都没反应」，比等一会儿更让人困惑，所以这里故意不加
           * pointer-events-none。二是必须盖住引擎**自己**的加载界面：EmulatorJS 会用
           * 它自己的语言包弹「下载游戏数据 16%」那一套文案，CheerpJ 也有自己的加载框
           * —— 不盖住的话这些字照样会露出来。
           *
           * 盖住不等于丢掉进度：EmulatorJS 那边的真实字节数被适配器接了出来
           * （包一层 iframe 里的 XHR，见 adapters/emulatorjs.ts 的 installProgressTap），
           * 照样走这根条 —— 玩家看到的是进度，而不是引擎自己那行中文字。
           *
           * 没有真实字节数时也会在当前运行时的阶段区间里缓慢前进；Flash、HTML5、光盘流式、
           * DOS / Windows 客体各有自己的比例。这样静默阶段不再像页面卡死，真正成功仍只认 onReady。
           */
          <LoadingProgressOverlay
            loadingLabel={loadingLabel}
            ratio={ratio}
            speedText={speedText}
            discText={discText}
            speedInDiscText={speedInDiscText}
            progressBoundaries={progressBoundaries}
          />
          )}

          <input
            ref={inputRef}
            type="file"
            accept={
              onDetectMismatch === 'switch'
                ? undefined
                : [...platform.romExtensions, ...(isStreamingDiscPlatform(platform.id) || platform.id === 'html5' ? [] : ['.8bg'])].join(',')
            }
            className="hidden"
            onChange={(e) => void start(e.target.files?.[0] ?? null)}
          />
        </div>

        {/*
          触屏手柄（行内那一路）。手机竖屏专用：排在画面框和工具栏之间，谁也不压谁。
          整条的边框、底色和收起状态都在 TouchPad 里，收起来只剩一颗 🎮 的高度。
        */}
        {showPad && padInline && (
          <Suspense fallback={null}>
            <LazyTouchPad handle={handle} layout="inline" onInput={dismissPadHint} highlight={padHint} />
          </Suspense>
        )}
        {/* 麻将面板在所有布局里都排在画面下面：手牌画在画面底部，浮层会盖住它们 */}
        {showMahjongPad && (
          <Suspense fallback={null}>
            <LazyMahjongPad handle={handle} wide={!narrow} />
          </Suspense>
        )}

        {/* 工具栏放进播放器框体底部，而不是作为详情页里的下一块内容 */}
        <div
          data-testid="emulator-toolbar"
          data-overlay={
            overlayBar
              ? (barHidden ? 'hidden' : 'shown')
              : landscapeBar
                ? (status === 'running' && !landscapeBarOpen ? 'hidden' : 'shown')
                : undefined
          }
          className={cx(
            figmaDesktop && 'player-figma-toolbar',
            /*
              详情页手机端的 SSR 占位只留一行 57px；若仍在文档流里的工具栏折到第二行，会把弹幕栏和正文整块往下推。
              只在这一路、且工具栏还在文档流时改为横向滚动；游戏运行后工具栏浮在画面上，继续允许换行以免裁掉弹出菜单。
            */
            pagePresentation && !playMode && !overlayBar && 'max-sm:flex-nowrap max-sm:overflow-x-auto max-sm:scrollbar-none',
            // 其他播放器窄屏 gap-1：320pt 上七道间隙省下 14px，正好是「一行」和「两行」的差别
            'z-20 flex shrink-0 flex-wrap items-center gap-1 px-2 text-xs sm:gap-2 sm:px-3',
            overlayBar
              ? cx(
                  /*
                    叠加形态（见 overlayBar）：绝对定位贴在画面底部，上面拖一段渐变让按钮压在画面上也看得清；
                    player-overlay-bar 把这一块的设计令牌换成深色（index.css），里面的按钮 / 徽章 / 弹出面板全跟着变。
                    收起 = 透明 + 下沉 2px + 不接指针；元素留在 DOM 里，Tab 到里面的按钮时靠 onFocus 再钉出来。
                  */
                  cx(
                    'player-overlay-bar absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/70 via-black/35 to-black/0 transition-[opacity,transform] duration-200',
                    figmaDesktop ? 'player-figma-overlay' : 'pb-1.5 pt-3',
                  ),
                  barHidden && 'pointer-events-none translate-y-0.5 opacity-0',
                )
              : landscapeBar
                ? cx(
                    // z-30 盖过 z-20 的屏幕手柄：点开的时候玩家是来用工具栏的。
                    // 收起用 invisible 而不是只变透明，读屏和 Tab 才不会走进看不见的按钮。
                    'player-overlay-bar absolute inset-x-0 bottom-0 z-30 bg-black/85 py-1.5',
                    status === 'running' && !landscapeBarOpen && 'pointer-events-none invisible',
                  )
                : cx(
                    'relative py-1.5 sm:py-2',
                    // 手机上玩的时候上面整块是黑的，白色工具栏在暗处很刺眼；换成叠加工具栏那套深色令牌
                    playMode || (fullscreen && touchDevice) ? 'player-overlay-bar bg-black' : 'bg-surface',
                    status === 'running' && 'border-t border-line',
                  ),
            // 游玩布局：这一条压在视口最底下 —— 手指在上面一划不能把底下的页面滚走（touch-none），
            // 底边让出 iPhone 的 Home 指示条（safe-area），没有的设备上 max() 取回原来的 py
            playMode &&
              'touch-none pb-[max(0.375rem,env(safe-area-inset-bottom))] pl-[max(0.5rem,env(safe-area-inset-left))] pr-[max(0.5rem,env(safe-area-inset-right))]',
          )}
          onPointerEnter={() => {
            barPinned.current = true
            barPoke.current?.()
          }}
          onPointerLeave={(e) => {
            /*
              原生 select 的选项弹窗不属于页面 DOM：打开时指针会离开工具栏，但焦点仍可能留在 select 上。
              若这里无条件解除钉住，2.5 秒后工具栏会连同正在操作的下拉框一起淡出。
            */
            barPinned.current = e.currentTarget.contains(document.activeElement)
            barPoke.current?.()
          }}
          onFocus={() => {
            barPinned.current = true
            barPoke.current?.()
          }}
          onBlur={(e) => {
            const next = e.relatedTarget
            if (
              (next instanceof Node && e.currentTarget.contains(next)) ||
              e.currentTarget.contains(document.activeElement)
            ) return
            barPinned.current = false
            barPoke.current?.()
          }}
        >
        {/*
          手机上文字部分收起来，只留那个圆点。
          原因是宽度：390pt 的屏幕上「● 运行中」加上工具栏那排图标按钮排不下，
          状态徽章会被挤成独立的一行 —— 为一句话多占 34pt，而颜色本身已经把
          「在跑 / 在加载 / 出错」说清楚了。文字进 title 和 aria-label，读屏照样能读到。
        */}
        <span
          data-player-status={figmaDesktop ? '' : undefined}
          title={statusLabel}
          aria-label={statusLabel}
          className={cx(
            /*
              窄屏上整颗徽章都不画（原本只是把文字收进 title，留一颗圆点）。
              圆点在手机上说不出任何新东西：跑起来了画面自己在动、加载中画面里有进度条、
              出错了有红字。而它连着间距要占 26px —— 360pt 上工具栏正好差这一点排不下，
              折出来的第二行是从画面高度里扣的（probe 实测 360/320 都因此变成两行）。

              ⚠️ 用 max-sm:hidden 这个**变体**，不是在 inline-flex 后面追一个裸 hidden：
              两个都是 display 工具类、同层同特异性，谁赢由 Tailwind 生成的先后顺序决定
              （inline-flex 排在后面），裸 hidden 根本不生效 —— 第一版就是这么写的，
              probe 量出来徽章照样占着 22px。带变体的规则生成在后面，才盖得住。
            */
            'inline-flex items-center gap-1.5 rounded-md px-2 py-1 font-semibold max-sm:hidden',
            status === 'running'
              ? watchingLive
                ? 'bg-live/15 text-live'
                : 'bg-online/15 text-online'
              : status === 'loading'
                ? 'bg-brand-soft text-brand-hover'
                : status === 'error'
                  ? 'bg-live/15 text-live'
                  : 'bg-white/5 text-muted',
          )}
        >
          <span
            className={cx(
              'h-1.5 w-1.5 rounded-full',
              status === 'running' ? (watchingLive ? 'bg-live' : 'bg-online') : 'bg-current',
            )}
          />
          <span className="hidden sm:inline">{statusLabel}</span>
        </span>

        {inRoom ? (
          <>
            {/* 房间人数和传输方式留给联机面板，工具栏只保留观众与座位等实际操作信息。 */}
            {netplayOn && viewers > 0 && (
              <span className="inline-flex items-center gap-1 rounded-md bg-white/5 px-2 py-1 font-semibold text-muted">
                👀 {fmt(t.player.viewers, { n: String(viewers) })}
              </span>
            )}
            {netplayActive && role === 'spectator' && (
              <span className="inline-flex items-center gap-1 rounded-md bg-live/15 px-2 py-1 font-semibold text-live">
                {t.player.spectatorTag}
              </span>
            )}
            {netplayActive && roomId && !isHost && (
              <button
                type="button"
                onClick={() => void toggleRole()}
                /*
                  位子满了就先禁掉，别让人点了才看到一句「操作失败」——
                  观众等的就是 1P/2P 走人，按钮能不能按本身就是那个信号。
                  房间信息还没到货（myNetRoom 为空）时不禁：宁可点了服务端拒，
                  也不要因为列表慢一拍把唯一的入口锁死。
                */
                disabled={(role === 'spectator' && Boolean(myNetRoom) && roomPlayers >= slots) || seatAskingLeft > 0}
                title={
                  role === 'spectator' && Boolean(myNetRoom) && roomPlayers >= slots
                    ? t.player.seatsFull
                    : undefined
                }
                className="rounded-md border border-line px-2 py-1 text-muted transition-colors hover:text-fg disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:text-muted"
              >
                {role === 'spectator'
                  ? seatAskingLeft > 0
                    ? fmt(t.player.seatWaiting, { s: String(seatAskingLeft) })
                    : t.player.takeSeat
                  : t.player.goWatch}
              </button>
            )}
            {roomId && (
              <button type="button" onClick={() => void copyInvite()} className="rounded-md border border-line px-2 py-1 text-muted hover:text-fg">
                {copied ? t.player.copied : t.player.copyInvite}
              </button>
            )}
            {session?.cloud && status === 'running' && cloudState && cloudState !== 'playing' && (
              <span className="text-live">{cloudStateLabel}</span>
            )}
          </>
        ) : null}

        {status === 'running' && handle?.openIpxHost && handle.joinIpx && (
          <button
            type="button"
            onClick={() => {
              setIpxAutoHost(false)
              setIpxPanelOpen(true)
            }}
            className="rounded-md border border-line px-2 py-1 text-muted transition-colors hover:text-fg"
          >
            {t.player.ipxTitle}
          </button>
        )}

        {/*
          可变长度的说明文字（文件名、没有运行时、检测/回退提示）**全部收进这一块**，
          而且整条工具栏里只有它能被压缩。

          ## 为什么原来会折行 —— truncate 在 flex-wrap 里是不生效的

          这三段以前是工具栏里三个平级的 span，各自挂着 truncate。但工具栏是 flex-wrap，
          而 **flex 的换行判定用的是「压缩前」的尺寸**（hypothetical main size）：
          压缩只在换完行、在每一行内部才发生。所以一个长文件名根本走不到 truncate ——
          它先把自己顶到第二行去了。

          /play-local 上正好撞满这个条件：`📄 rusty-lake-hotel.swf · 21.1 MB` 加上一句
          `识别为 Flash 网页游戏（文件头为 SWF 标识）`，把「更换 ROM / 沉浸模式 / 全屏」
          挤成了第二行。而桌面端这条工具栏是**绝对定位压在画面底部**的（见 overlayBar），
          多出来的那一行是直接盖在游戏画面上的。

          ## 现在的做法

          `flex-1` 展开是 `flex: 1 1 0%` —— 关键在 **basis 0**：换行判定时这一块算 0 宽，
          于是它永远不会把后面的按钮挤下去，只会去吃同一行剩下的空隙，超了就打省略号。

          这比把工具栏改成 flex-nowrap 好：nowrap 会让联机 + 直播 + 观众那几个
          固定宽度的徽章同时出现时横向溢出（那些徽章是纯文字，压不动），
          而 flex-wrap 在那种极端情况下仍然能折一行兜住。换行这条退路留着，
          只是不再由一段文字来触发。

          min-w-0 和 overflow-hidden 两个都要：flex 项默认 `min-width: auto` 会把用过的
          尺寸抬回内容的最小宽度，而 overflow 不是 visible 时那个自动最小尺寸才归零。
        */}
        <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden text-muted">
          {!inRoom && file && (
            <span className="truncate" title={file.name}>
              📄 {file.name} · {formatBytes(file.size)}
            </span>
          )}
          {/* 运行时·核心标签（EmulatorJS · gba 之类）不再常驻展示 —— 对玩家是噪音。
              只有真没有可用运行时（这游戏压根跑不了）才提示一句 */}
          {!activeRuntime && (
            <span className="shrink-0 whitespace-nowrap" title={t.player.runtimeCore}>
              {t.player.noRuntimeShort}
            </span>
          )}
          {/* title 带全文：这一句被截断之后，鼠标悬停仍然读得到完整的识别理由 */}
          {notice && (
            <span data-testid="detect-notice" className="truncate text-brand-hover" title={notice}>
              {notice}
            </span>
          )}
          {ndsPerformanceSuggestion && (
            <div role="status" className="flex min-w-0 items-center gap-1.5 text-brand-hover">
              <span className="truncate" title={fmt(t.player.ndsPerformanceSlow, { fps: String(ndsPerformanceSuggestion.fps) })}>
                {fmt(t.player.ndsPerformanceSlow, { fps: String(ndsPerformanceSuggestion.fps) })}
              </span>
              <button
                type="button"
                className="shrink-0 rounded-md border border-line px-2 py-1 text-xs hover:text-fg"
                onClick={() => {
                  const saved = rememberNdsPerformanceCore(ndsPerformanceSuggestion.game)
                  setNdsPerformanceSuggestion(null)
                  setNotice(saved ? t.player.ndsPerformanceSaved : t.player.ndsPerformanceRememberFailed)
                }}
              >
                {t.player.ndsPerformanceNextLaunch}
              </button>
              <button
                type="button"
                aria-label={t.common.close}
                title={t.common.close}
                className="shrink-0 rounded px-1 text-muted hover:text-fg"
                onClick={() => setNdsPerformanceSuggestion(null)}
              >
                ×
              </button>
            </div>
          )}
        </div>

        {/* 本地 ROM 与联机房需要离开入口；放在模拟器控制组前，玩家能先找到更换 ROM。 */}
        {(busy || status === 'error') && (online || file) && (
          <Button data-player-change-rom variant="ghost" size="sm" onClick={reset}>
            {online ? t.player.leaveRoom : t.player.changeRom}
          </Button>
        )}

        {status === 'running' ? (
          <Suspense fallback={null}>
            <LazyEmulatorTools
              handle={handle}
              caps={caps}
              droppedSaveRequest={dropSaveRequest}
              onDroppedSaveFileHandled={finishDropSaveRequest}
              gameName={gameName}
              gameSlug={saveSlug}
              catalogSlug={session && SCORE_PLATFORMS.includes(session.platform as ScorePlatform) && typeof session.game === 'string' ? gameSlugRef.current : undefined}
              runtimeId={session?.runtime.id ?? activeRuntime?.id}
              platform={session?.platform}
              dosSaveHint={dosSaveHint}
              screenLayout={screenLayout}
              saveRequest={saveRequest}
              // 快捷键要能在游戏开着时按 —— 得从这一块里找到模拟器的 iframe。见 hotkeyBridge.ts
              stageRef={hostRef}
              // DOS 读档 = 原地重开这一局（见 restartSession）
              onRestart={restartSession}
              onMessage={setToolMessage}
              className={figmaDesktop ? 'player-tools-figma' : undefined}
              manualStateLoadBlocked={Boolean(
                netplayOn || session?.cloud || joining || matchBusy || jsnesNetplayOpen || gbaLinkNetplayOpen || ipxPanelOpen
              )}
            />
          </Suspense>
        ) : null}

        {/*
          主播把这一局开成了联机房 —— 正在看的人这里就能上场。
          放在观众席徽章旁边而不是藏进菜单：这是个**限时**的邀请（手柄位会被别人坐掉），
          藏起来就等于没有。房间满了照样让点，进去当观众，等位子空出来再上。
        */}
        {session?.live && liveNetplayRoom && romUrl && (
          <button
            type="button"
            onClick={joinLiveNetplay}
            className="inline-flex items-center gap-1 rounded-md border border-brand bg-brand-soft px-2 py-1 font-semibold text-brand-hover transition-colors hover:bg-brand/20"
          >
            <span aria-hidden>👋</span>
            {t.player.seatJoinLive}
          </button>
        )}

        {/*
          自动开播。玩就是播 —— 不用玩家点，画面推出去的是录像用的那份副本，
          本机这一局不受影响。想安静玩的人在按钮上点一下「不公开」，只影响当前这局。
          联机房里的房主不重复推：房间本身就带观众席，再推一路是白占上行。
        */}
        {status === 'running' && !ra2WaitingForPlayable && !session?.live && (
          <LiveControls
            key={gameSlug}
            handle={handle}
            gameName={gameName}
            gameSlug={gameSlug}
            platform={session?.platform ?? platform.id}
            /*
              只有「我是别人房里的客人」才停播 —— 画面本来就是房主推过来的。
              **自己开的联机房不停**：以前这里是 `!inRoom`，把自己开的房也算进去了，
              于是点一下「联机」正在看的人当场断流。现在直播照推，把房号报上去，
              大厅把直播卡和联机卡合成一张（见 services/allRooms.ts）。
            */
            active={!netplayActive && !session?.cloud && !jsnesInviteCode}
            netplayRoomId={hosting ? roomId : jsnesNetplayRoom?.isHost ? jsnesNetplayRoom.roomId : null}
            netplayToken={hosting ? roomChatToken : jsnesNetplayRoom?.isHost ? jsnesNetplayRoom.linkToken ?? '' : ''}
            netplayKind={hosting ? 'emulatorjs' : jsnesNetplayRoom?.isHost ? 'jsnes' : 'emulatorjs'}
            captureRef={hostRef}
            /*
              原生几何 → 推流前缩回原生分辨率（见 videoTuning 的 encodeScaleFor）。
              这里的 geometry 一定是**核心上报的**那一份：观众（session.live）根本不挂
              这个组件（上面那条 `!session?.live`），所以不会混进 liveview 上报的流尺寸。
            */
            nativeGeometry={geometry}
            chromeless
            /* 开局前在详情页弹幕栏点了「不公开」：作为初值交下去，第一帧起就不推（见 liveOptOut） */
            initialHidden={liveOptOut}
            onControls={acceptLiveCtl}
            onChat={chat.push}
            onSession={setLiveSession}
          />
        )}

          {/*
            ml-auto 现在其实是多余的（上面那块 flex-1 已经把空隙吃掉了），留着是为了
            「没有文件、没有提示」时也照样贴右。

            shrink-0 是必须的：这一组里有个 <select>（ROM 语言），
            表单控件在 flex 里**是会被压缩的**，而这几颗是主控件，宁可折行也不能被挤扁。
          */}
          <div className={cx('ml-auto flex shrink-0 items-center gap-1.5', figmaDesktop && 'player-toolbar-actions')}>
          {/*
            ROM 语言切换。三个前提：
              1. 这款游戏确实有两种以上语言的 ROM —— 只有一种时什么都不显示：一颗点不动、
                 长得像按钮的语言标签只会让人以为能切（2026-11-19 去掉了单语言时的那个标签）
              2. 不在联机房里 —— 房主和访客必须跑同一份 ROM，中途换语言这局就废了
              3. **不是在看直播** —— 游戏跑在主播的浏览器里，这台机器一帧都没跑过。
                 切了会怎样：switchRomLang 把会话拆掉、按新语言的 ROM 自己开一局，
                 观众当场从直播间掉出去，而他以为自己只是换了个语言。
                 （`inRoom` 拦不住这条：它只认 netplay / cloud / 自己开播。）
          */}
          {romLangs && romLangs.length > 1 && onRomLangChange && !inRoom && !session?.live && (
            <label
              className={cx(
                'relative',
                figmaDesktop && 'player-toolbar-language',
                compactRomLang && 'inline-flex size-11 items-center justify-center rounded-md border border-line text-base focus-within:ring-2 focus-within:ring-brand',
              )}
              title={t.player.romLangTitle}
            >
              <span className="sr-only">{t.player.romLang}</span>
              {compactRomLang && <span aria-hidden>🌐</span>}
              {figmaDesktop && <img src={languageDeviceIcon} alt="" aria-hidden draggable={false} className="player-toolbar-language-icon" />}
              <select
                data-player-language={figmaDesktop ? '' : undefined}
                value={romLangSelection ?? romLang ?? ''}
                onChange={(e) => switchRomLang(e.target.value)}
                className={compactRomLang
                  ? 'absolute inset-0 size-full cursor-pointer appearance-none opacity-0'
                  : cx(buttonClasses('secondary', 'sm'), 'cursor-pointer appearance-none pr-7', figmaDesktop && 'player-toolbar-language-select')}
              >
                {/* 当前用的是通用 rom（不属于任何语言槽）时，给个占位项，
                    免得 select 自作主张显示成第一个语言，看起来像已经选了它 */}
                {!romLang && <option value="">{t.player.romLang}</option>}
                {romLangs.map((l) => (
                  <option key={l} value={l}>
                    {romLanguageLabel(l)}
                  </option>
                ))}
              </select>
              {figmaDesktop
                ? <img src={toolbarChevronIcon} alt="" aria-hidden draggable={false} className="player-toolbar-language-chevron" />
                : !compactRomLang && <span aria-hidden className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[10px] text-muted">▾</span>}
            </label>
          )}
          {status === 'running' && handle?.caps.has('discControl') && handle.discControl && !inRoom && !session?.live && (
            <div ref={discControlRef} className="relative">
              <Button
                variant={discMenuOpen ? 'primary' : 'secondary'}
                size="sm"
                className="max-sm:h-11 max-sm:px-2"
                title={t.player.discSwapTitle}
                disabled={discBooting}
                aria-haspopup="menu"
                aria-expanded={discMenuOpen}
                onClick={() => {
                  const snapshot = handle.discControl?.getState()
                  if (!snapshot) {
                    setDiscMenuOpen(false)
                    setDiscSnapshot(null)
                    setNotice(t.player.discSwitchFailed)
                    return
                  }
                  setDiscSnapshot(snapshot)
                  setDiscMenuOpen((open) => !open)
                }}
              >
                <span aria-hidden>💿</span>
                <span>{t.player.discSwap}</span>
                {discSnapshot && <span className="text-muted">{discSnapshot.current + 1}/{discSnapshot.count}</span>}
              </Button>
              {discMenuOpen && discSnapshot && (
                <div role="menu" aria-label={t.player.discSwapTitle} className="absolute bottom-full right-0 z-50 mb-2 w-64 max-w-[calc(100vw-2rem)] rounded-xl border border-line bg-surface p-2 shadow-xl">
                  <p className="px-2 pb-2 text-xs text-muted">{standaloneDiscs ? t.player.discBootHelp : t.player.discSwapHelp}</p>
                  <div className="grid gap-1">
                    {Array.from({ length: discSnapshot.count }, (_, index) => {
                      const current = discSnapshot.current === index
                      const label = standaloneDiscs ? t.player[standaloneDiscs[index]] : discSnapshot.labels[index]?.trim()
                      return (
                        <div key={index} className="flex min-w-0 items-center gap-1">
                          <button
                            type="button"
                            role="menuitemradio"
                            aria-checked={current}
                            disabled={current}
                            className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-2 text-left text-sm transition hover:bg-surface-2 disabled:bg-brand/10 disabled:text-brand disabled:opacity-100"
                            onClick={() => {
                              if (standaloneDiscs) {
                                void bootDisc(index)
                                return
                              }
                              const changed = handle.discControl?.select(index) ?? false
                              if (!changed) {
                                setNotice(t.player.discSwitchFailed)
                                return
                              }
                              setDiscSnapshot((previous) => previous ? { ...previous, current: index } : previous)
                              setDiscMenuOpen(false)
                              setNotice(fmt(t.player.discSwitched, { n: String(index + 1) }))
                            }}
                          >
                            <span className="shrink-0">{current ? '●' : '○'}</span>
                            <span className="shrink-0">{fmt(t.player.discNumber, { n: String(index + 1) })}</span>
                            {label && <span className="min-w-0 flex-1 truncate text-muted" title={label}>{label}</span>}
                            {current && <span className="ml-auto shrink-0 text-xs">{t.player.discCurrent}</span>}
                          </button>
                          {!standaloneDiscs && !current && handle.discControl?.boot && (
                            <button
                              type="button"
                              role="menuitem"
                              className="shrink-0 rounded-lg px-2 py-2 text-xs text-brand transition hover:bg-surface-2"
                              title={t.player.discBootTitle}
                              onClick={() => void bootDisc(index)}
                            >
                              {t.player.discBoot}
                            </button>
                          )}
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}
            </div>
          )}
          {/*
            云端 ROM 加载中的「取消」。上面那颗按钮在默认路径（站点 ROM、单机）两个条件都不成立，
            于是误点了一张 600MB 的光盘只能等它下完或者关页面。reset() 拆会话 → 适配器 destroy →
            ROM 下载的 AbortSignal 跟着断，不会在后台继续白拉。跑起来之后就不画了（那时是「玩」不是「等」）。
          */}
          {status === 'loading' && !online && !file && (
            <Button variant="ghost" size="sm" onClick={reset}>
              {t.player.cancelLoad}
            </Button>
          )}
          {/*
            沉浸 / 全屏这两个按钮在手机上只留前面那个符号（见 glyphOnly）。
            带上文字的话，320pt 宽的屏幕上工具栏正好差几个像素排不下，
            为两个词多占一整行 —— 而这一行是从画面高度里扣的。
          */}
          {engineReady && supported && (
            <div className={cx('flex items-center gap-1.5', figmaDesktop && 'player-toolbar-segments')}>
              {/* 嵌入页没有 ShellProvider，toggleImmersive 是空函数 —— 别画一颗点了没反应的按钮 */}
              {shellAvailable && (
              <Button
                data-player-immersion={figmaDesktop ? '' : undefined}
                // 手机游玩布局里它是「退出」：绿色主按钮紧挨着暂停 / 存档，容易被当成主操作误点
                variant={immersive && !playMode ? 'primary' : 'secondary'}
                size="sm"
                /* 图标可以只留一个，命中区不能跟着缩；44px 才能在移动中稳定点中。 */
                className={cx('max-sm:h-11 max-sm:min-w-11 max-sm:px-2', figmaDesktop && 'player-toolbar-segment player-toolbar-segment-first')}
                onClick={toggleImmersive}
                title={t.player.immersiveTitle}
                aria-label={immersive ? t.player.exitImmersive : t.player.enterImmersive}
                aria-pressed={immersive}
              >
                {figmaDesktop && <img src={immersionIcon} alt="" aria-hidden draggable={false} className="hidden sm:block" />}
                <span className="sm:hidden" aria-hidden>
                  {glyphOnly(immersive ? t.player.exitImmersive : t.player.enterImmersive)}
                </span>
                {/* 横屏玩的时候这颗是出口：写「沉浸」看不出点了会退出；各语言的「退出沉浸」又太长会折行，所以只画 ✕ */}
                <span className="hidden sm:inline">{playMode ? glyphOnly(t.player.exitImmersive) : textWithoutGlyph(t.player.enterImmersive)}</span>
              </Button>
              )}
              {/* 没有 Fullscreen API 的浏览器（iPhone Safari）不画：点了什么都不发生的按钮比没有更糟 */}
              {fullscreenApi && (
                <Button
                  data-player-fullscreen={figmaDesktop ? '' : undefined}
                  variant="secondary"
                  size="sm"
                  className={cx('max-sm:h-11 max-sm:min-w-11 max-sm:px-2', figmaDesktop && 'player-toolbar-segment player-toolbar-segment-last')}
                  onClick={toggleFullscreen}
                  title={t.player.fullscreenTitle}
                  aria-label={t.player.fullscreen}
                >
                  {figmaDesktop && <img src={fullscreenIcon} alt="" aria-hidden draggable={false} className="hidden sm:block" />}
                  <span className="sm:hidden" aria-hidden>
                    {glyphOnly(t.player.fullscreen)}
                  </span>
                  <span className="hidden sm:inline">{textWithoutGlyph(t.player.fullscreen)}</span>
                </Button>
              )}
            </div>
          )}
          {status === 'running' && netplayEnabled() && platform.id === 'gba' && (
            <Button
              variant="secondary"
              size="sm"
              className="max-sm:h-11 max-sm:min-w-11 max-sm:px-2"
              onClick={() => {
                setGbaLinkNetplayAutoHost(false)
                setGbaLinkNetplayOpen(true)
              }}
              title="GBA 双机电缆联机（必要时会切换到 gbajs2-fix 并重启游戏）"
            >
              <span className="hidden sm:inline">GBA 联机</span>
              <span className="sm:hidden" aria-hidden>联机</span>
            </Button>
          )}
          </div>
        </div>
        {/*
          叠加工具栏收起之后的感应条：指针碰一下就把工具栏叫回来。
          同源 iframe 里的鼠标动静上面已经监听了，这条主要兜跨源的第三方 HTML5 页；
          也是「把鼠标挪到底边」这个所有视频播放器都教过玩家的动作。收起时才有。

          ⚠️ **只贴左右两角，不横跨整宽**（2026-09-08 改）。原来是 `inset-x-0`，
          于是画面底边那 10px 常年是死区 —— 点击式冒险游戏的抽屉把手、对话选项就长在那儿，
          而它是个完全透明的 div，玩家和我们都看不出有东西挡着。
          两角正好压在左右两组按钮的上方，是玩家真要去摸工具栏时手会经过的地方；
          中间那一大片还给游戏。
          宽度是 `w-1/3` **配上** `max-w-64 / max-w-56` 两头都夹住：光给 rem 的话，
          640 宽的嵌入框里 256+224 就吃掉 75% 的底边，中间只剩 160px；光给百分比的话，
          超宽屏上又白占一大截（按钮组宽度不随视口缩放）。
        */}
        {overlayBar && barHidden && (
          <>
            <div aria-hidden className="absolute bottom-0 left-0 z-20 h-2.5 w-1/3 max-w-64" onPointerEnter={() => barPoke.current?.()} />
            <div aria-hidden className="absolute bottom-0 right-0 z-20 h-2.5 w-1/3 max-w-56" onPointerEnter={() => barPoke.current?.()} />
          </>
        )}
        {toolMessage && ((overlayBar && barHidden) || (landscapeBar && !landscapeBarOpen)) && (
          // 读屏由工具栏里那条 role=status 负责，这里只给眼睛看
          <div aria-hidden data-testid="tool-message" className="pointer-events-none absolute inset-x-0 bottom-4 z-30 flex justify-center px-4">
            <span className="max-w-full truncate rounded-lg bg-black/80 px-3 py-1.5 text-sm font-semibold text-white">{toolMessage}</span>
          </div>
        )}
      </div>

      {/*
        弹幕输入框。摆在播放器**下面**：压在画面上会挡住游戏，而这一行是要打字的，
        手机上还会顶出输入法。
        沉浸 / 全屏时不画 —— 那两种形态下播放器是 fixed 铺满视口的，
        这一行会落在它后面，成了一个看不见但能被 Tab 到的输入框。
      */}
    </div>
    {/*
      观众端和联机玩家在宽屏已有各自的右栏输入框，这里不能再画第二个入口。
    */}
    {chatBarVisible && (
      <LiveChatBar
        className={pagePresentation ? undefined : 'mt-2'}
        variant={pagePresentation ? 'page' : 'default'}
        /*
          主播走自己的推流会话，观众走 liveview 那一路的 handle。
          两个都没有 = 还没连上或者已经散场，传 null 让输入框禁用 ——
          让人打完一段字再告诉他发不出去是最差的一种。
        */
        onSend={chatSend}
        /*
          这两个只有主播有；观众那一路 liveCtl / matchCtl 都是 null，按钮不画。
          详情页开局前（pageStandby）换成「开局后要不要公开」与「开局并开联机房」两颗，
          开局后自动交还给 LiveControls / matchCtl，同一个位置、同一种样子。
        */
        live={liveCtl
          ? { on: liveCtl.on, label: liveCtl.label, hint: liveCtl.hint, toggle: liveCtl.toggle, quality: liveCtl.quality, phase: liveCtl.phase, viewers: liveCtl.viewers, network: liveCtl.network }
          : standbyLive}
        match={matchCtl ?? standbyMatch}
        /* 主播那一颗从 LiveControls 上来，观众那一颗是本地算的；一个人只可能占一边 */
        coop={liveCtl?.coop ?? coopCtl}
        /*
          弹幕历史那颗按钮。传的就是飘幕用的同一个数组，不另存一份。
          ⚠️ 上面那个 `!watchPanelOn` 的条件保证了这里不会和观众端右栏那段常驻列表打架：
          右栏在的时候这一行整块不画。
        */
        history={chat.messages}
        historyHint={netplayOn && role === 'player' ? t.player.tools.watchHistory : undefined}
      />
    )}
    {jsnesNetplayOpen && handle?.openJsnesNetplay && (
      <Suspense fallback={null}>
        <LazyJsnesNetplayPanel
          handle={handle}
          gameSlug={gameSlug}
          gameName={gameName}
          initialRoomId={jsnesInviteCode}
          autoHost={jsnesNetplayAutoHost}
          onRoom={(roomId, isHost, linkToken) => {
            const room = roomId ? { roomId, isHost, linkToken } : null
            jsnesNetplayRoomRef.current = room
            setJsnesNetplayRoom(room)
          }}
          onRoomLost={() => {
            jsnesNetplayRoomRef.current = null
            setJsnesNetplayRoom(null)
          }}
          onClose={() => {
            jsnesNetplayRoomRef.current = null
            setJsnesNetplayRoom(null)
            setJsnesNetplayOpen(false)
            setJsnesNetplayAutoHost(false)
          }}
        />
      </Suspense>
    )}
    {gbaLinkNetplayOpen && (
      <Suspense fallback={null}>
        <LazyGbaLinkNetplayPanel
          handle={handle}
          gameSlug={gameSlug}
          gameName={gameName}
          initialRoomId={gbaLinkInviteCode || gbaLinkPendingRoomId}
          autoHost={gbaLinkNetplayAutoHost}
          playerStatus={status}
          onSwitchRuntime={(mode, roomId, bufferFrames) => {
            const linkRuntime = resolveRuntime({ platform: 'gba', gbaLinkNetplay: true })
            if (!linkRuntime || !session || session.platform !== 'gba') {
              setError('当前游戏无法切换到 GBA 电缆联机核心')
              setGbaLinkNetplayOpen(false)
              return
            }
            // 正在看直播（或云游戏没有地址）时会话里的 game 是空串：拿它开局会把当前网页当 ROM 下载，
            // 报「ROM 地址返回了网页」。这时改用本页这款游戏自己的 ROM。
            const linkGame = session.game || romUrl
            if (!linkGame) {
              setNotice(t.player.matchFailed)
              setGbaLinkNetplayOpen(false)
              return
            }
            setGbaLinkPendingRoomId(mode === 'join' ? roomId : '')
            setGbaLinkNetplayAutoHost(mode === 'host')
            begin(linkGame, session.platform, linkRuntime)
            // 面板仍挂在当前播放器上，自己的网络延迟状态会随运行时替换保留。
            void bufferFrames
          }}
          onClose={() => {
            setGbaLinkNetplayOpen(false)
            setGbaLinkNetplayAutoHost(false)
            setGbaLinkPendingRoomId('')
            if (gbaLinkInviteCode) {
              const url = new URL(window.location.href)
              url.searchParams.delete('gbap2p')
              window.history.replaceState(window.history.state, '', url)
            }
          }}
        />
      </Suspense>
    )}
    {ipxPanelOpen && handle?.openIpxHost && handle.joinIpx && (
      <Suspense fallback={null}>
        <LazyIpxPanel
          handle={handle}
          gameSlug={gameSlug}
          initialAddress={ignoreIpxInvite ? '' : ipxInviteCode}
          autoHost={ipxAutoHost}
          onClose={() => {
            setIpxPanelOpen(false)
            setIpxAutoHost(false)
            setIgnoreIpxInvite(true)
            // 退出后移除自动加入参数；否则刷新或再次打开面板会悄悄重新连回原房间。
            if (ipxInviteCode) {
              const url = new URL(window.location.href)
              url.searchParams.delete('ipx')
              window.history.replaceState(window.history.state, '', url)
            }
          }}
        />
      </Suspense>
    )}
    {/*
      观众端右栏的直播面板。portal 进详情页给的那个节点 —— 只搬 DOM 位置、不动组件树，
      播放器不会被卸载重建（重建 = 断流）。详见 LiveWatchPanel 的文件头和 livePanelSlot 那条注释。
    */}
    {watchPanelOn && livePanelSlot
      ? createPortal(
          <Suspense fallback={null}>
            <LazyLiveWatchPanel
              hostName={liveHostName}
              hostPresence={liveHostPresence}
              viewers={liveViewers}
              roster={liveRoster}
              netplayRoomId={liveNetplayRoom}
              messages={chat.messages}
              /* 观众发弹幕走 liveview 那一路的 handle；拿不到就传 null 让输入框禁用 */
              onSend={handle?.liveChat ? (text) => handle.liveChat?.(text) : null}
              coop={coopCtl}
            />
          </Suspense>,
          livePanelSlot,
        )
      : null}
    {matchPanelVisible && matchPanelSlot
      ? createPortal(
          <MatchChatPanel
            room={myNetRoom}
            messages={chat.messages}
            onSend={chatSend}
            live={liveCtl && { on: liveCtl.on, label: liveCtl.label, hint: liveCtl.hint, toggle: liveCtl.toggle, quality: liveCtl.quality }}
            match={matchCtl}
          />,
          matchPanelSlot,
        )
      : null}
    </>
  )
}
