/**
 * HTML5 网页游戏运行时。
 *
 * 和主机模拟器不同，这类游戏本身就是一个网站：入口可能是 R2 上的 index.html，
 * 也可能是单独部署的完整应用。这里负责把入口放进播放器 iframe，不搬运也不补齐
 * 游戏资源；脚本、WASM、音频等相对路径仍由游戏自己的部署目录提供。
 */
import type { Capability, CaptureSources, MountOptions, RuntimeHandle } from '../types'
import { focusFrame, frameGamepads } from '../frameFocus'
import { installAudioTap, type AudioTap } from '../audioTap'
import { captureCanvasScreenshot } from '../recorder'
import { findHtml5Canvas, html5CanvasCapabilities, html5MediaBridge } from '../html5Media'
import { dispatchHtml5RuntimeSignal, html5CanvasHasFrame, html5RuntimeSignal } from '../html5Lifecycle'
import { isWebglContextLostText } from '../webglSupport'
import { html5PopupMayEscapeSandbox } from '../html5PopupPolicy'
import { gameOAuthAuthorizeUrl, normalizeGameOAuthStart } from '../html5OAuthBridge'
import { api, getToken } from '@/services/api'
import { getT } from '@/services/i18n'
import { diagLog } from '@/services/startupDiagnostics'
import { cloudSaveAccountTag, cloudSaveOwnerId, recordAutoSaveConflict } from '@/services/saves'
import { coverCdnHint, onCnSite } from '@/services/cnHost'
import { hotfixFlags } from '@/services/hotfixFlags'
import { cnEdgeOrigin } from '../../../shared/cover-cdn-hint.js'
import { isManagedMir2GameEntry, isManagedRa2VmEntry } from '../html5GameSdkPolicy'

const SAVE_BRIDGE_SOURCE = '8bitgo-save-bridge'
const SAVE_BRIDGE_VERSION = 1
const SAVE_BRIDGE_TIMEOUT_MS = 15_000
/**
 * 拆播放器前等游戏页交出最后一份自动快照的上限。只等「数据交到主站」（本地 IndexedDB 先落盘、
 * 上云失败也会进待补传队列），不等上传完成；游戏页不回应时到点照样拆，不能卡住换局。
 */
const SAVE_BRIDGE_FINAL_SNAPSHOT_MS = 1_500
const GAME_SDK_SOURCE = '8bitgo-game-sdk'
const GAME_SDK_VERSION = 1
const GAME_SDK_TIMEOUT_MS = 15_000
const MIR2_GAME_OAUTH_APP_ID = 'app_507e83d33d48eec5a4bb0fdb'
const PVZ_SHELL_VERSION = '20261213-html5-data-route-120s-stall'
const UNDERTALE_SHELL_VERSION = '2026-12-19-3'
const FIRST_PARTY_SITE_HOSTS = new Set(['8bitgo.com', 'www.8bitgo.com', 'cn.8bitgo.com', 'tv.8bitgo.com'])
const BROTATO_PAGES_HOST = '8bitgo-brotato.pages.dev'
const SUBWAY_SURFERS_PAGES_HOST = '8bitgo-subway-surfers.pages.dev'
const SUBWAY_SURFERS_CUSTOM_HOST = 'subway-surfers.8bitgo.com'
const STONE_AGE_PAGES_HOST = '8bitgo-stone-age.pages.dev'
const SUBWAY_SURFERS_PATHS = new Set(['/web/subway-surfers', '/web/subway-surfers/index.html'])
const LEGACY_PAGES_ENTRIES = [
  ['/web/PvZ', 'https://pvz.8bitgo.com'],
  ['/web/diablo', 'https://diablo.8bitgo.com'],
  ['/web/Minecraft', 'https://minecraft.8bitgo.com'],
  ['/web/celeste', 'https://celeste.8bitgo.com'],
  ['/web/terraria', 'https://terraria.8bitgo.com'],
  ['/web/cs16', 'https://cs16.8bitgo.com'],
] as const
const MANAGED_SAVE_BRIDGE_HOSTS = new Set([
  'gamblers-table.8bitgo.com',
  'digiverse.8bitgo.com',
  'pvz.8bitgo.com',
  '8bitgo-pvz.pages.dev',
  BROTATO_PAGES_HOST,
])

/**
 * Brotato 仅允许固定 Pages 入口提供云存档与跨域直播帧；限定 HTTPS、精确域名和根路径，
 * 防止同项目上的其它页面或近似域名获得播放器授权。
 */
export function isManagedBrotatoEntry(entry: string, baseUrl = 'https://8bitgo.com/'): boolean {
  try {
    const url = new URL(entry, baseUrl)
    return url.protocol === 'https:' && url.hostname.toLowerCase() === BROTATO_PAGES_HOST &&
      (url.pathname === '/' || url.pathname === '/index.html')
  } catch {
    return false
  }
}

/**
 * Subway Surfers 的独立 Pages 页面带本站 SDK，但跨源画帧只能由明确受信任的游戏页主动提供。
 * 入口既可能保存为 Pages 根地址（随后 302 到游戏目录），也可能已保存成最终入口路径；
 * 这里按 HTTPS + 精确主机 + 精确路径放行，避免相似域名或同项目下其它页面获得采集权限。
 */
export function isManagedSubwayLiveEntry(entry: string, baseUrl = 'https://8bitgo.com/'): boolean {
  try {
    const url = new URL(entry, baseUrl)
    if (url.protocol !== 'https:') return false
    const host = url.hostname.toLowerCase()
    const path = url.pathname.replace(/\/+$/, '') || '/'
    const isSubwayPath = SUBWAY_SURFERS_PATHS.has(path)
    if (host === SUBWAY_SURFERS_PAGES_HOST || host === SUBWAY_SURFERS_CUSTOM_HOST) {
      // Pages 项目和自定义游戏域名的根路径会由 Worker 重定向到 config.entry。
      return path === '/' || isSubwayPath
    }
    return FIRST_PARTY_SITE_HOSTS.has(host) && isSubwayPath
  } catch {
    return false
  }
}

/** 石器时代的统一登录 SDK 仅在固定 Pages 项目的根入口开启，避免其它 pages.dev 页面借用登录桥。 */
export function isManagedStoneAgeEntry(entry: string, baseUrl = 'https://8bitgo.com/'): boolean {
  try {
    const url = new URL(entry, baseUrl)
    return url.protocol === 'https:' && url.hostname.toLowerCase() === STONE_AGE_PAGES_HOST &&
      (url.pathname === '/' || url.pathname === '/index.html')
  } catch {
    return false
  }
}

/**
 * 大陆访客的 Pages 游戏改走 EdgeOne 入口（2026-11-22）。
 *
 * cs16.8bitgo.com 是 Cloudflare Pages：大陆部分线路 16 秒连不上，而同一份运行时源站也在
 * `/web/cs16` 发布，经 cn.8bitgo.com（EdgeOne）约 2～3.5 秒。只登记**逐文件核对过**能从大陆入口
 * 完整取到的游戏（runtime.json 全部 200 且 SHA-256 一致；房间 API 与 WSS 子协议在 EdgeOne 上实测 101）。
 * 加新游戏前要满足三条：源站 /web/<名字> 带生命周期桥（server/src/web-game-html.js 注入）；
 * 运行时不依赖 Pages Worker 独有的同源代理；不使用存档桥（存档桥只认 Pages 精确 origin）。
 * readySelector：同源嵌入时用它确认拿到的是游戏页而不是 EdgeOne 错误页。
 */
const CN_MIRRORED_PAGES_ENTRIES = [
  // PvZ 源站副本自带本地 WASM / 清单，并直接从 download.8bitgo.com 取带 CORS 与 Range 的资源；
  // 不依赖 Pages Worker 的 /pvz-data 代理，因此可在大陆先走 EdgeOne，失败仍退回 Pages。
  { pagesOrigin: 'https://pvz.8bitgo.com', path: '/web/PvZ/cn', readySelector: '#canvas' },
  { pagesOrigin: 'https://pvz.8bitgo.com', path: '/web/PvZ/en', readySelector: '#canvas' },
  { pagesOrigin: 'https://pvz.8bitgo.com', path: '/web/PvZ/de', readySelector: '#canvas' },
  { pagesOrigin: 'https://pvz.8bitgo.com', path: '/web/PvZ/fr', readySelector: '#canvas' },
  { pagesOrigin: 'https://pvz.8bitgo.com', path: '/web/PvZ/es', readySelector: '#canvas' },
  { pagesOrigin: 'https://pvz.8bitgo.com', path: '/web/PvZ/it', readySelector: '#canvas' },
  { pagesOrigin: 'https://cs16.8bitgo.com', path: '/web/cs16', readySelector: '#canvas' },
] as const
/** 大陆入口在这段前台时间内没交出游戏页（生命周期桥 / 同源画布），就退回 Pages 一次 */
export const CN_MIRROR_FALLBACK_MS = 20_000

export interface CnMirrorContext {
  /** 边缘判定的大陆访客（coverCdnHint() === 'cn'，在大陆入口上恒为真） */
  cnVisitor: boolean
  /** 页面本身就由 EdgeOne 发出（cn 子域，或 NS 迁移后带站点标记的主域） */
  onCnSite: boolean
  /** cn.<裸域> 的 origin；本地开发为空 */
  edgeOrigin: string
  /** 当前页面 origin */
  pageOrigin: string
  /** AI 临时修补 runtime_origin：运行时不走大陆加速入口 */
  disabled?: boolean
  /** 主站 origin（VITE_SITE_URL）；页面就在主站上时，非大陆访客可退回同源的源站副本 */
  siteOrigin?: string
}

/**
 * Pages 入口在大陆入口上的镜像地址；不适用时返回 null（非大陆访客、未登记的游戏、本地开发）。
 * 页面已在 EdgeOne 上就用同源路径（同源嵌入，播放器可直接读画布），否则用 cn.<裸域>。
 */
export function cnMirrorHtml5Entry(entry: string, ctx: CnMirrorContext): { url: string; readySelector: string } | null {
  if (!ctx.cnVisitor || ctx.disabled) return null
  try {
    const url = new URL(entry)
    const mirror = CN_MIRRORED_PAGES_ENTRIES.find((item) => url.origin === item.pagesOrigin &&
      (url.pathname === item.path || url.pathname.startsWith(`${item.path}/`)))
    if (!mirror) return null
    const origin = ctx.onCnSite ? ctx.pageOrigin : ctx.edgeOrigin
    if (!origin.startsWith('https://')) return null
    // 源站会把目录尾斜杠 301 掉（normalizeUrl），直接给规范地址省一跳；页面自带 <base href="/web/cs16/">。
    const pathname = url.pathname === `${mirror.path}/` ? mirror.path : url.pathname
    return { url: `${origin}${pathname}${url.search}${url.hash}`, readySelector: mirror.readySelector }
  } catch {
    return null
  }
}

/**
 * 非大陆访客的 Pages 入口在主站上的同源副本（2026-11-30 诊断 #4477：香港 iPad 打开 CS 1.6，cs16.8bitgo.com
 * 120 秒连入口文档都没交出来，iframe 一次 load 都没有）。大陆访客反过来先走 EdgeOne、再退 Pages，见 cnMirrorHtml5Entry。
 * 只在页面本身就在主站上时给（同源嵌入、生命周期桥与存档桥都认）；其它域名（本地开发、pages.dev）不给。
 */
export function originBackupHtml5Entry(entry: string, ctx: CnMirrorContext): { url: string; readySelector: string } | null {
  if (ctx.cnVisitor || !ctx.siteOrigin || ctx.pageOrigin !== ctx.siteOrigin || !ctx.pageOrigin.startsWith('https://')) return null
  try {
    const url = new URL(entry)
    const mirror = CN_MIRRORED_PAGES_ENTRIES.find((item) => url.origin === item.pagesOrigin &&
      (url.pathname === item.path || url.pathname.startsWith(`${item.path}/`)))
    if (!mirror) return null
    const pathname = url.pathname === `${mirror.path}/` ? mirror.path : url.pathname
    return { url: `${ctx.pageOrigin}${pathname}${url.search}${url.hash}`, readySelector: mirror.readySelector }
  } catch {
    return null
  }
}

function siteOriginOf(value: string): string {
  try {
    return value ? new URL(value).origin : ''
  } catch {
    return ''
  }
}

function currentCnMirrorContext(): CnMirrorContext {
  return {
    siteOrigin: siteOriginOf(import.meta.env.VITE_SITE_URL ?? ''),
    cnVisitor: coverCdnHint() === 'cn',
    onCnSite: onCnSite(),
    edgeOrigin: cnEdgeOrigin(import.meta.env.VITE_SITE_URL ?? ''),
    pageOrigin: location.origin,
    disabled: hotfixFlags().runtimeOrigin,
  }
}

/**
 * 存档消息默认仍限同源；只有本站自己管理、专门承载游戏的少数精确域名例外。
 * 不能放宽成 `*.8bitgo.com`：任意一个被接管的旧子域都不该获得读写玩家存档的资格。
 */
export function html5SaveBridgeOrigin(value: string | Blob, base = location.href): string | null {
  try {
    const page = new URL(base)
    if (typeof value !== 'string') return page.origin
    const game = new URL(value, page)
    if (game.origin === page.origin) return game.origin
    // 大陆镜像用本站精确域名承载 PvZ 源站副本；只有固定语言入口能拿存档桥权限。
    if (game.protocol === 'https:' && FIRST_PARTY_SITE_HOSTS.has(game.hostname.toLowerCase()) &&
      /^\/web\/PvZ\/(?:cn|en|de|fr|es|it)\/?$/.test(game.pathname)) return game.origin
    if (game.protocol === 'https:' && game.hostname.toLowerCase() === 'undertale.8bitgo.com' &&
      /^\/web\/undertale(?:\/index\.html)?\/?$/.test(game.pathname)) return game.origin
    if (game.protocol === 'https:' && MANAGED_SAVE_BRIDGE_HOSTS.has(game.hostname.toLowerCase())) return game.origin
  } catch {
    /* 非法入口会在后面的 iframe 导航里按原有错误路径处理；这里只关闭存档能力。 */
  }
  return null
}

/**
 * 数据库里的存量游戏仍可能绑定主站 `/web/...`。入口在播放器最后一跳迁移，才能保证
 * “每款游戏一个 Pages 项目”不依赖逐条改生产数据库；只认主站精确路径，第三方入口不碰。
 *
 * PvZ 的 HTML 外壳是固定文件名，Cloudflare 允许旧副本继续服务一小段时间。
 * 后台游戏详情同样有边缘缓存：即使数据库已经换成带版本号的地址，详情接口仍可能短暂
 * 返回不带查询串的旧地址。播放器在最后一跳补上发布代次，避免新增的存档按钮再次被旧壳吞掉。
 *
 * 只迁移本站登记过的旧 Pages 入口；第三方 HTML5 游戏和 Pages 游戏的资源子路径都保持原样。
 */
export function versionHtml5Entry(value: string, base = location.href): string {
  try {
    const baseUrl = new URL(base)
    const url = new URL(value, baseUrl)
    let migrated = false
    // 数据库旧入口有时是 https://8bitgo.com/... 的绝对地址；大陆 / TV 入口以 cn / tv 子域打开，
    // 只比较 origin 会漏掉这批第一方旧 URL，继续把未注入运行桥的主站副本塞进跨源播放器 iframe。
    const firstParty = url.origin === baseUrl.origin ||
      (url.protocol === 'https:' && FIRST_PARTY_SITE_HOSTS.has(url.hostname.toLowerCase()))
    if (firstParty) {
      const legacy = LEGACY_PAGES_ENTRIES.find(([path]) => url.pathname === path || url.pathname.startsWith(`${path}/`))
      if (legacy) {
        const [path, origin] = legacy
        const suffix = url.pathname.slice(path.length)
        // Minecraft 的旧入口是会再次导航的启动壳；直接进游戏页才能让 SDK 看到主站父页来源。
        const target = path === '/web/Minecraft' && (suffix === '' || suffix === '/')
          ? '/web/Minecraft/eaglercraft/index.html'
          : `${path}${suffix}`
        url.href = `${origin}${target}${url.search}${url.hash}`
        migrated = true
      }
    }
    // 数据库也可能已经写成 Pages 自定义域的旧启动壳；从播放器嵌入时仍要直达游戏文档。
    const managedMinecraftHost = url.protocol === 'https:' &&
      ['minecraft.8bitgo.com', '8bitgo-minecraft.pages.dev'].includes(url.hostname.toLowerCase())
    const minecraftShell = url.pathname === '/' || [
      '/web/Minecraft',
      '/web/Minecraft/',
      '/web/Minecraft/index.html',
    ].includes(url.pathname)
    if (managedMinecraftHost && minecraftShell) {
      url.pathname = '/web/Minecraft/eaglercraft/index.html'
      migrated = true
    }
    // 独立 Pages 的入口也会缓存；换代后旧启动脚本不会继续请求已失效的资源域。
    if (url.protocol === 'https:' && !url.port && !url.username && !url.password &&
      ['undertale.8bitgo.com', '8bitgo-undertale.pages.dev'].includes(url.hostname.toLowerCase()) &&
      /^\/web\/undertale(?:\/index\.html)?\/?$/.test(url.pathname)) {
      // 默认 Pages 域无法读取资源；旧数据库地址也要归一到正式域，存档桥才能连到实际页面。
      url.hostname = 'undertale.8bitgo.com'
      url.searchParams.set('shell', UNDERTALE_SHELL_VERSION)
      return url.href
    }
    const managedPvz = url.protocol === 'https:' && ['pvz.8bitgo.com', '8bitgo-pvz.pages.dev'].includes(url.hostname.toLowerCase())
    if ((url.origin !== baseUrl.origin && !managedPvz) || !/^\/web\/PvZ\/(?:cn|en|de|fr|es|it)\/?$/.test(url.pathname)) return migrated ? url.href : value
    url.searchParams.set('shell', PVZ_SHELL_VERSION)
    return url.href
  } catch {
    return value
  }
}

interface SaveBridgeMessage {
  source?: string
  version?: number
  type?: string
  requestId?: number
  ok?: boolean
  data?: unknown
  error?: string
  enabled?: boolean
  paused?: boolean
  reason?: string
  status?: 'saved' | 'queued' | 'conflict' | 'blocked' | 'disabled' | 'failed'
  localSaveBytes?: number
  pausedByUserChoice?: boolean
}

interface GameSdkMessage {
  source?: string
  version?: number
  type?: string
  token?: string
  requestId?: number
  clientId?: string
  redirectUri?: string
  state?: string
  codeChallenge?: string
  codeChallengeMethod?: string
  responseType?: string
  scope?: string
  code?: string
  error?: string
  errorDescription?: string
  error_description?: string
  operation?: string
  ok?: boolean
  result?: unknown
  sessionId?: string
  frameId?: number
  bitmap?: ImageBitmap
  audioTrack?: MediaStreamTrack
  detail?: {
    capabilities?: { screenshot?: boolean; record?: boolean; live?: boolean }
    width?: number
    height?: number
  }
}

export function mount(container: HTMLElement, options: MountOptions): RuntimeHandle {
  const caps = new Set<Capability>()
  // PvZ 返回 ZIP；Digiverse 直接交换它原生的 JSON，扩展名和 MIME 不能再冒充 ZIP。
  const saveFormat = options.gameSlug === 'brotato'
    ? { ext: 'brotato.json', mime: 'application/json' }
    : options.gameSlug === 'gamblers-table'
      ? { ext: 'gamblers.json', mime: 'application/json' }
      : options.gameSlug === 'undertale'
        ? { ext: 'undertale.json', mime: 'application/json' }
        : { ext: 'pvzsave.zip', mime: 'application/zip' }
  const saveFormatId = options.gameSlug === 'brotato'
    ? '8bitgo-brotato-idbfs-v1'
    : options.gameSlug === 'gamblers-table'
      ? '8bitgo-gamblers-table-idbfs-v1'
      : options.gameSlug === 'undertale'
        ? '8bitgo-undertale-opfs-v1'
        : saveFormat.ext
  let destroyed = false
  /**
   * 存档桥比其它消息通道晚关：destroy 之后还要收最后一份自动快照（游戏页 pagehide / 收尾请求）。
   * 它单独一个开关，免得为了这一路把整个适配器的 destroyed 判断都推迟。
   */
  let saveBridgeClosed = false
  /** 收尾阶段：只接自动快照与收尾回执，不再接读档、开局恢复等会改游戏状态的消息。 */
  let saveBridgeFinalizing = false
  let finalSnapshotDone: (() => void) | null = null
  /**
   * 存档桥所在的那个 window。iframe 被 React 先摘出 DOM 时 contentWindow 立刻变成 null，
   * 而游戏页的 pagehide 快照正是这时候发出来；只比 contentWindow 会把这最后一份丢掉。
   */
  let saveBridgeWindow: Window | null = null
  let objectUrl = ''
  let saveBridgeReady = false
  let autoCloudRevision: string | undefined
  let autoCloudOwner: string | null = null
  // 必须先迁移入口再确定消息来源；否则旧的同源 PvZ 入口会被导航到 Pages，
  // 但存档桥仍只接受主站 origin，表现为游戏能玩却永远没有云存档按钮。
  const pagesEntry = typeof options.game === 'string' ? versionHtml5Entry(options.game) : null
  // 大陆访客先走 EdgeOne 镜像；失败（错误页 / 超时）时 fallbackToPages 把 frameEntry 换回 Pages 入口。
  const mirrorContext = currentCnMirrorContext()
  const cnMirror = pagesEntry ? cnMirrorHtml5Entry(pagesEntry, mirrorContext) : null
  // 非大陆访客反过来：先走 Pages，入口文档 20 秒没到就退回主站上的同源副本
  const originBackup = !cnMirror && pagesEntry ? originBackupHtml5Entry(pagesEntry, mirrorContext) : null
  /** 首选入口没交出游戏页时退回的那一个（每局最多一次） */
  const backupEntry = cnMirror ? pagesEntry : originBackup?.url ?? null
  let frameEntry = cnMirror?.url ?? pagesEntry
  let saveBridgeOrigin = html5SaveBridgeOrigin(frameEntry ?? options.game)
  let gameSdkOrigin = ''
  try {
    if (frameEntry) gameSdkOrigin = new URL(frameEntry, location.href).origin
  } catch {
    // 非法地址继续沿用 iframe 原有错误路径，不给它开放消息桥。
  }
  let saveRequestId = 0
  let gameSdkRequestId = 0
  let gameSdkReady = false
  let gameSdkLiveCapable = false
  let gameSdkToken = ''
  let lastSilentLoginRequestId = 0
  let remoteRecordingState: 'unknown' | 'recording' | 'stopped' | 'failed' = 'unknown'
  /** 首选入口还没被确认是游戏页；确认或已退回备用入口后为 false（每局最多退回一次） */
  let mirrorPending = Boolean(cnMirror || originBackup)
  let mirrorTimer = 0
  const clearMirrorTimer = () => {
    if (mirrorTimer) window.clearTimeout(mirrorTimer)
    mirrorTimer = 0
  }
  const confirmMirror = () => {
    if (!mirrorPending) return
    mirrorPending = false
    clearMirrorTimer()
    console.info('[html5] 首选入口已交出游戏页', { entry: frameEntry })
  }
  const fallbackToPages = (reason: string): boolean => {
    if (!mirrorPending || destroyed || !backupEntry) return false
    mirrorPending = false
    clearMirrorTimer()
    console.warn(cnMirror ? '[html5] 大陆入口未能交出游戏页，改用 Pages 入口' : '[html5] Pages 入口未能交出游戏页，改用主站副本',
      { reason, from: frameEntry, to: backupEntry })
    frameEntry = backupEntry
    saveBridgeOrigin = html5SaveBridgeOrigin(frameEntry ?? options.game)
    try {
      gameSdkOrigin = new URL(backupEntry, location.href).origin
    } catch {
      gameSdkOrigin = ''
    }
    gameSdkReady = false
    gameSdkToken = ''
    lastSilentLoginRequestId = 0
    remoteRecordingState = 'unknown'
    iframe.src = backupEntry
    return true
  }
  /** 只数前台时间：后台标签页里浏览器会节流加载，不能因此误判镜像失败 */
  const armMirrorTimer = (remaining = CN_MIRROR_FALLBACK_MS) => {
    if (!mirrorPending || destroyed) return
    clearMirrorTimer()
    mirrorTimer = window.setTimeout(() => {
      mirrorTimer = 0
      if (!mirrorPending || destroyed) return
      if (document.hidden) {
        // 后台期间不判死；回到前台后至少再给 5 秒（加载被节流过，切回来常常马上就到）
        armMirrorTimer(5_000)
        return
      }
      fallbackToPages(`${CN_MIRROR_FALLBACK_MS / 1000} 秒内没有收到游戏页的${cnMirror ? '生命周期信号' : '入口文档'}`)
    }, remaining)
  }
  let remoteLiveSession = ''
  let remoteLiveCanvas: HTMLCanvasElement | null = null
  let remoteLiveContext: CanvasRenderingContext2D | null = null
  let remoteLiveAudioTrack: MediaStreamTrack | null = null
  let remoteLiveStream: MediaStream | null = null
  let remoteLiveFrameId = 0
  let remoteLiveFirstFrameLogged = false
  const pendingGameSdkRequests = new Map<number, {
    operation: string
    resolve: (value: unknown) => void
    reject: (error: Error) => void
    timer: number
  }>()
  const pendingGameOAuthRequests = new Map<number, {
    state: string
    origin: string
    authorizeOrigin: string
    token: string
    frame: HTMLIFrameElement
    dialog: HTMLDialogElement
    timer: number
  }>()
  let mediaObserver: MutationObserver | null = null
  let mediaPollTimer = 0
  let firstFrame = false
  let playable = false
  let firstInteractionReported = false
  let canvasProbeScheduled = false
  let interactionDocument: Document | null = null
  const mediaTaps = new WeakMap<Window, AudioTap>()
  const liveMediaTaps = new Set<AudioTap>()
  const pendingSaveRequests = new Map<number, {
    resolve: (value: unknown) => void
    reject: (error: Error) => void
    timer: number
  }>()

  const iframe = document.createElement('iframe')
  iframe.title = `${options.gameName} · HTML5`
  iframe.style.cssText = 'width:100%;height:100%;border:0;display:block;background:#000'
  iframe.referrerPolicy = 'strict-origin-when-cross-origin'
  /**
   * 全屏只声明在 allow 里。再写一个 allowfullscreen 属性会让 Chrome 报
   * 「Allow attribute will take precedence over 'allowfullscreen'」—— 两者并存时
   * 现代浏览器只读 allow，老属性纯属噪音。其余 adapter（ruffle / j2me /
   * emulatorjs / webretro）本来就只写 allow，这里跟它们保持一致。
   */
  /**
   * cross-origin-isolated 是给「游戏要 SharedArrayBuffer」那类构建准备的（reVC、
   * Unity 的多线程构建等）：这个权限策略默认只给 self，**跨源子框架不会自动继承**，
   * 不在这里授出去，iframe 里就永远拿不到 SharedArrayBuffer。
   *
   * ⚠️ 光授权不够。SharedArrayBuffer 还要求**顶层文档**发
   * COOP: same-origin + COEP: require-corp，且整条祖先链都隔离 —— 详情页做不到这件事
   * （require-corp 会掐掉没有 CORP 头的跨源资源：收录脚本、跨源封面图）。所以这类游戏走
   * server/src/routes/play.js 那条独立整页路由，登记表在 shared/isolated-embeds.js。
   * 这里授权只是把该给的给到位，让那条路径能用同一个运行时。
   */
  iframe.setAttribute('allow', 'fullscreen; autoplay; gamepad; cross-origin-isolated; clipboard-read; clipboard-write')
  /**
   * 游戏需要脚本、存储、手柄和全屏，但不应借嵌入页直接改写 8BitGo 顶层窗口。
   * 不给 allow-top-navigation；这样第三方页面即使被攻破，也不能把玩家整页带走。
   */
  const sandboxFlags = [
    'allow-scripts', 'allow-same-origin', 'allow-forms', 'allow-modals', 'allow-pointer-lock', 'allow-popups', 'allow-downloads',
  ]
  if (html5PopupMayEscapeSandbox(options.gameSlug, frameEntry)) sandboxFlags.push('allow-popups-to-escape-sandbox')
  iframe.setAttribute('sandbox', sandboxFlags.join(' '))

  /**
   * 网页游戏只交换存档二进制，不碰登录令牌和 API 地址。
   *
   * 消息同时校验 source 和精确 origin：第三方跨源 HTML5 游戏即使伪造同名消息也接不进来；
   * 只有本站同源页面或上面白名单里的 Pages 项目才会获得 saveState 能力。
   */
  const onSaveBridgeMessage = (event: MessageEvent) => {
    const replyOrigin = saveBridgeOrigin
    if (saveBridgeClosed || !replyOrigin || event.origin !== replyOrigin) return
    const live = iframe.contentWindow
    if (!event.source || (event.source !== live && event.source !== saveBridgeWindow)) return
    const message = event.data as SaveBridgeMessage | null
    if (!message || message.source !== SAVE_BRIDGE_SOURCE || message.version !== SAVE_BRIDGE_VERSION) return
    const replyTo = event.source as Window
    const reply = (payload: Record<string, unknown>, transfer: Transferable[] = []) => {
      try {
        replyTo.postMessage({ source: SAVE_BRIDGE_SOURCE, version: SAVE_BRIDGE_VERSION, ...payload }, replyOrigin, transfer)
      } catch {
        /* 游戏页已经卸载：数据早已交到主站，回执丢了不影响落盘 */
      }
    }

    if (message.type === 'auto-final-done') {
      finalSnapshotDone?.()
      return
    }
    // 收尾阶段只放行自动快照：开局恢复、读档、能力上报都属于已经拆掉的这一局。
    if ((destroyed || saveBridgeFinalizing) && message.type !== 'auto-snapshot-request') return

    if (message.type === 'ready') {
      saveBridgeWindow = replyTo
      saveBridgeReady = true
      if (!caps.has('saveState')) {
        caps.add('saveState')
        options.onCaps?.(caps)
      }
      return
    }
    // 保存和读取共用外层的三卡面板；区分消息名只是让游戏里的两个按钮语义明确。
    if (message.type === 'request-save' || message.type === 'request-load') {
      if (saveBridgeReady) options.onSaveRequested?.()
      return
    }
    if (message.type === 'auto-restore-request' && Number.isInteger(message.requestId)) {
      if (!saveBridgeReady || !isManagedAutoSaveEntry()) return
      void (async () => {
        const owner = cloudSaveOwnerId()
        try {
          const localSaveBytes = Number.isSafeInteger(message.localSaveBytes) &&
            Number(message.localSaveBytes) >= 0 && Number(message.localSaveBytes) <= 256 * 1024 * 1024
            ? Number(message.localSaveBytes)
            : undefined
          const result = await options.onHtml5AutoSaveRestore?.({
            byteLength: localSaveBytes ?? 0,
            pausedByUserChoice: message.pausedByUserChoice === true,
          }) ?? { enabled: false, data: null }
          if (destroyed || saveBridgeFinalizing) return
          if (owner !== cloudSaveOwnerId()) throw new Error('恢复存档期间账号已切换')
          autoCloudOwner = result.enabled ? owner : null
          autoCloudRevision = result.revision
          const data = result.data
          let buffer: ArrayBuffer | null = null
          if (data instanceof Uint8Array) {
            buffer = new ArrayBuffer(data.byteLength)
            new Uint8Array(buffer).set(data)
          }
          reply({
            type: 'auto-restore-response',
            requestId: message.requestId,
            enabled: result.enabled,
            paused: Boolean(result.paused),
            reason: result.reason,
            data: buffer,
            /*
              游戏页按账号记「上次同步的内容指纹」，据此判断是用云端、保留本地还是冲突；
              pending 表示 data 是本站待补传的本机快照而不是云端那份。账号只给摘要标签，不给令牌。
            */
            account: result.enabled ? cloudSaveAccountTag() : null,
            pending: Boolean((result as { pending?: boolean }).pending),
          }, buffer ? [buffer] : [])
        } catch (error) {
          if (destroyed || saveBridgeFinalizing) return
          reply({
            type: 'auto-restore-response',
            requestId: message.requestId,
            enabled: false,
            paused: true,
            reason: error instanceof Error ? error.message : String(error),
          })
        }
      })()
      return
    }
    if (message.type === 'auto-snapshot-request' && Number.isInteger(message.requestId)) {
      if (!saveBridgeReady || !isManagedAutoSaveEntry()) return
      void (async () => {
        let status: NonNullable<SaveBridgeMessage['status']> = 'disabled'
        try {
          if (!(message.data instanceof ArrayBuffer) || message.data.byteLength === 0) {
            status = 'blocked'
          } else if (options.onHtml5AutoSaveSnapshot) {
            if (!autoCloudOwner || autoCloudOwner !== cloudSaveOwnerId()) {
              status = 'disabled'
            } else {
              const owner = autoCloudOwner
              const result = await options.onHtml5AutoSaveSnapshot(new Uint8Array(message.data), autoCloudRevision)
              status = result.status
              if (owner === autoCloudOwner && owner === cloudSaveOwnerId() && result.revision) autoCloudRevision = result.revision
            }
          }
        } catch (error) {
          console.warn('[html5] HTML5 自动云存档失败', error)
          status = 'failed'
        }
        // 收尾阶段也要回执：游戏页等到回执才会报 auto-final-done，拆播放器的等待才能提前结束。
        if (saveBridgeClosed) return
        reply({ type: 'auto-snapshot-response', requestId: message.requestId, status })
      })()
      return
    }
    /*
      游戏页开局比较后发现本地与云端都改过：本地进度留在游戏页，云端不动。
      这里把本地那份记成本账号的冲突待同步档，再走一遍自动快照通道 —— pushSave 的冲突守卫不会上传，
      只把「云存档在另一台设备上已有更新」的提示交给播放器，和运行中撞上 409 的处理一致。
    */
    if (message.type === 'auto-conflict' && Number.isInteger(message.requestId)) {
      if (!saveBridgeReady || !isManagedAutoSaveEntry()) return
      void (async () => {
        let status: NonNullable<SaveBridgeMessage['status']> = 'conflict'
        try {
          if (message.data instanceof ArrayBuffer && message.data.byteLength > 0 &&
            options.gameSlug) {
            const bytes = new Uint8Array(message.data)
            await recordAutoSaveConflict('html5', options.gameSlug, bytes, 0, { core: 'html5-bridge', format: saveFormatId })
            // 冲突已单独记为待处理，不再作为自动快照上传。
          }
        } catch (error) {
          console.warn('[html5] 记录 HTML5 云存档冲突失败', error)
        }
        if (destroyed || saveBridgeFinalizing) return
        reply({ type: 'auto-snapshot-response', requestId: message.requestId, status })
      })()
      return
    }
    if (message.type !== 'response' || !Number.isInteger(message.requestId)) return
    const pending = pendingSaveRequests.get(message.requestId as number)
    if (!pending) return
    pendingSaveRequests.delete(message.requestId as number)
    window.clearTimeout(pending.timer)
    if (message.ok) pending.resolve(message.data)
    else pending.reject(new Error(message.error || '网页游戏存档失败'))
  }
  window.addEventListener('message', onSaveBridgeMessage)

  const frameDocument = (): Document | null => {
    try {
      return iframe.contentDocument
    } catch {
      return null
    }
  }

  const currentCanvas = (): HTMLCanvasElement | null => findHtml5Canvas(frameDocument())

  const markFirstFrame = (explicitRuntimeSignal = false) => {
    // 红警 2 在资源选择页之前就创建 800×600 画布；只有游戏应用的生命周期信号才代表真实首帧。
    if (isManagedRa2VmEntryPoint() && !explicitRuntimeSignal) return
    if (destroyed || firstFrame) return
    firstFrame = true
    options.onStart?.()
  }

  const markPlayable = (explicitRuntimeSignal = false) => {
    // 这个入口的空白待机画布尺寸有效，不能用通用画布探针或点击来提前开放自动直播。
    if (destroyed || (isManagedRa2VmEntryPoint() && !explicitRuntimeSignal)) return
    markFirstFrame(explicitRuntimeSignal)
    if (playable) return
    playable = true
    options.onReady?.()
  }

  const reportFirstInteraction = () => {
    if (destroyed || firstInteractionReported) return
    firstInteractionReported = true
    options.onFirstInteraction?.()
  }

  const stopFirstInteractionMonitoring = () => {
    if (!interactionDocument) return
    interactionDocument.removeEventListener('pointerdown', onGameInput, true)
    interactionDocument.removeEventListener('touchstart', onGameInput, true)
    interactionDocument.removeEventListener('keydown', onGameInput, true)
    interactionDocument = null
  }

  const onGameInput = (event: Event) => {
    // 只认浏览器实际派发给游戏文档的输入；iframe.focus() 只给焦点，不代表玩家操作过游戏。
    if (!event.isTrusted) return
    options.onStageInteraction?.()
    if (!options.onStageInteraction) stopFirstInteractionMonitoring()
    reportFirstInteraction()
    if (playable) return
    // 纯 DOM 游戏没有 Canvas 或运行桥；玩家能向已加载的同源文档输入，说明页面已经可操作。
    playable = true
    options.onReady?.()
  }

  const startFirstInteractionMonitoring = (doc: Document) => {
    stopFirstInteractionMonitoring()
    interactionDocument = doc
    doc.addEventListener('pointerdown', onGameInput, true)
    doc.addEventListener('touchstart', onGameInput, true)
    doc.addEventListener('keydown', onGameInput, true)
  }

  const onFramePointerInput = (event: Event) => {
    // 父页读不到跨源文档的输入，只能记 iframe 收到的可信指针操作；它不单独证明游戏已就绪。
    if (event.isTrusted) {
      options.onStageInteraction?.()
      reportFirstInteraction()
    }
  }

  /**
   * 跨域网页不能读 DOM，所以给愿意配合的游戏一条极小的 postMessage 协议。
   * 不校验 origin 是有意的：入口可能部署在独立域；event.source 已经把消息锁死到当前 iframe，
   * 它最多能给自己的这一局报就绪，碰不到令牌、存档或其它页面。
   */
  const onRuntimeBridgeMessage = (event: MessageEvent) => {
    if (destroyed || event.source !== iframe.contentWindow) return
    const signal = html5RuntimeSignal(event.data)
    if (!signal) return
    if (mirrorPending) {
      // 生命周期桥只装在真游戏页里；收到它说明大陆入口交出了正确文档。桥自己报失败则换 Pages 再试。
      if (signal.type === 'failed' && fallbackToPages('生命周期桥报告失败')) return
      confirmMirror()
    }
    dispatchHtml5RuntimeSignal(signal, {
      hasPlayableState: () => playable,
      // 子页还在下载 / 写盘：喂播放器的启动看门狗（starting 阶段的 ratio 不推动进度条，只证明还活着）
      progress: (ratio) => {
        if (!playable) options.onProgress?.({ phase: 'starting', ...(ratio === undefined ? {} : { ratio }) })
      },
      firstFrame: () => markFirstFrame(true),
      playable: () => markPlayable(true),
      firstInteraction: reportFirstInteraction,
      failed: (detail) => {
        if (!isWebglContextLostText(detail)) {
          options.onError?.(detail, 'runtime')
          return
        }
        // 原文留给诊断包；玩家看到的是能照着做的提示。'config' = 不在这张页面里原地重试
        diagLog('html5', 'error', `WebGL 上下文创建后已丢失：${detail}`)
        options.onError?.(getT().runtime.webglContextLost, 'config')
      },
    })
  }
  window.addEventListener('message', onRuntimeBridgeMessage)

  const isManagedPvzEntry = () => {
    if (!frameEntry) return false
    try {
      const url = new URL(frameEntry, location.href)
      const host = url.hostname.toLowerCase()
      const managedHost = ['pvz.8bitgo.com', '8bitgo-pvz.pages.dev'].includes(host) || FIRST_PARTY_SITE_HOSTS.has(host)
      return url.protocol === 'https:' && managedHost && /^\/web\/PvZ\/(?:cn|en|de|fr|es|it)\/?$/.test(url.pathname)
    } catch {
      return false
    }
  }

  const isManagedGamblersTableEntry = () => {
    if (!frameEntry) return false
    try {
      const url = new URL(frameEntry, location.href)
      const host = url.hostname.toLowerCase()
      const managedHost = ['gamblers-table.8bitgo.com', 'digiverse.8bitgo.com'].includes(host)
      const mainSite = ['8bitgo.com', 'www.8bitgo.com', 'cn.8bitgo.com', 'tv.8bitgo.com'].includes(host)
      return url.protocol === 'https:' && /^\/web\/gamblers-table\/?$/.test(url.pathname) && (managedHost || mainSite)
    } catch {
      return false
    }
  }

  const isManagedUndertaleEntry = () => {
    if (options.gameSlug !== 'undertale' || !frameEntry) return false
    try {
      const url = new URL(frameEntry, location.href)
      const host = url.hostname.toLowerCase()
      const managedHost = host === 'undertale.8bitgo.com' || FIRST_PARTY_SITE_HOSTS.has(host)
      return url.protocol === 'https:' && managedHost && /^\/web\/undertale(?:\/index\.html)?\/?$/.test(url.pathname)
    } catch {
      return false
    }
  }

  const isManagedBrotatoGameEntry = () => options.gameSlug === 'brotato' && isManagedBrotatoEntry(frameEntry ?? '')

  const isManagedAutoSaveEntry = () =>
    isManagedPvzEntry() || isManagedGamblersTableEntry() || isManagedBrotatoGameEntry() || isManagedUndertaleEntry()

  const isManagedMinecraftEntry = () => {
    if (!frameEntry) return false
    try {
      const url = new URL(frameEntry, location.href)
      const managedHost = ['minecraft.8bitgo.com', '8bitgo-minecraft.pages.dev'].includes(url.hostname.toLowerCase())
      return managedHost && /^\/web\/Minecraft\/eaglercraft(?:\/index\.html)?\/?$/.test(url.pathname)
    } catch {
      return false
    }
  }

  const isManagedCs16Entry = () => {
    if (!frameEntry) return false
    try {
      const url = new URL(frameEntry, location.href)
      const host = url.hostname.toLowerCase()
      // 大陆访客的镜像入口在 cn / 主域的 /web/cs16（同一份运行时，源站注入了同样的 SDK）。
      const managedHost = host === 'cs16.8bitgo.com' || FIRST_PARTY_SITE_HOSTS.has(host)
      return url.protocol === 'https:' && managedHost && /^\/web\/cs16\/?$/.test(url.pathname)
    } catch {
      return false
    }
  }

  const isManagedSubwayEntry = () => isManagedSubwayLiveEntry(frameEntry ?? '')
  const isManagedStoneAgeGameEntry = () => options.gameSlug === 'stone-age-online' && isManagedStoneAgeEntry(frameEntry ?? '')
  const isManagedMir2Game = () => isManagedMir2GameEntry(frameEntry ?? undefined, options.gameSlug, location.href)

  const isManagedRa2VmEntryPoint = () => isManagedRa2VmEntry(frameEntry ?? '', options.gameSlug)

  const isManagedGameSdkEntry = () =>
    isManagedPvzEntry() || isManagedMinecraftEntry() || isManagedCs16Entry() || isManagedGamblersTableEntry() || isManagedSubwayEntry() ||
    isManagedBrotatoGameEntry() || isManagedRa2VmEntryPoint() || isManagedStoneAgeGameEntry() || isManagedMir2Game()
    || isManagedUndertaleEntry()

  const clearRemoteLiveCanvas = () => {
    remoteLiveSession = ''
    remoteLiveFrameId = 0
    remoteLiveContext = null
    const tracks = remoteLiveStream?.getTracks() ?? []
    if (remoteLiveAudioTrack && !tracks.includes(remoteLiveAudioTrack)) tracks.push(remoteLiveAudioTrack)
    for (const track of tracks) {
      try { track.stop() } catch { /* 播放器已释放这条轨 */ }
    }
    remoteLiveStream = null
    remoteLiveAudioTrack = null
    if (remoteLiveCanvas) {
      // 释放 backing store；主播停播或页面换代后不该让 800×600 画布继续占显存。
      remoteLiveCanvas.width = 0
      remoteLiveCanvas.height = 0
    }
  }

  const acknowledgeRemoteLiveFrame = (message: GameSdkMessage): void => {
    if (!gameSdkToken || message.sessionId !== remoteLiveSession || !Number.isInteger(message.frameId) || !iframe.contentWindow) return
    try {
      // 父页处理完当前画面再回 ACK，游戏页才继续抓帧，避免跨源消息队列持有一串大位图。
      iframe.contentWindow.postMessage({
        source: '8bitgo-host',
        version: GAME_SDK_VERSION,
        type: 'live-frame-ack',
        token: gameSdkToken,
        sessionId: message.sessionId,
        frameId: message.frameId,
      }, gameSdkOrigin)
    } catch {
      // 超时会在游戏页停止采集；不能因收尾确认失败中断模拟器。
    }
  }

  const sendGameSdkInit = (): void => {
    if (!gameSdkOrigin || !iframe.contentWindow) return
    if (!gameSdkToken) gameSdkToken = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
    try {
      iframe.contentWindow.postMessage({
        source: '8bitgo-host',
        version: GAME_SDK_VERSION,
        type: 'init',
        token: gameSdkToken,
        oauthBridge: isManagedGameSdkEntry(),
      }, gameSdkOrigin)
    } catch {
      // 页面还在跨域导航时先不发；新文档的 hello 会再次触发初始化。
    }
  }

  const completeGameOAuth = (
    requestId: number,
    result: { code?: string; error?: string; errorDescription?: string },
  ): void => {
    const pending = pendingGameOAuthRequests.get(requestId)
    if (!pending) return
    pendingGameOAuthRequests.delete(requestId)
    window.clearTimeout(pending.timer)
    try { pending.dialog.close() } catch { /* 对话框可能尚未打开 */ }
    pending.dialog.remove()
    try {
      iframe.contentWindow?.postMessage({
        source: '8bitgo-host',
        version: GAME_SDK_VERSION,
        type: 'oauth-login-result',
        token: pending.token,
        requestId,
        state: pending.state,
        ...(result.code ? { code: result.code } : {}),
        ...(result.error ? { error: result.error } : {}),
        ...(result.errorDescription ? { errorDescription: result.errorDescription.slice(0, 240) } : {}),
      }, pending.origin)
    } catch {
      /* 游戏页离开时授权结果不再有接收方。 */
    }
  }

  const startGameOAuth = (message: GameSdkMessage): void => {
    const requestId = Number(message.requestId)
    if (!Number.isSafeInteger(requestId) || requestId < 1 || !gameSdkOrigin || !gameSdkToken) return
    if (!isManagedGameSdkEntry()) {
      iframe.contentWindow?.postMessage({
        source: '8bitgo-host', version: GAME_SDK_VERSION, type: 'oauth-login-result',
        token: gameSdkToken, requestId, state: message.state, error: 'unmanaged_game',
        errorDescription: '此游戏暂未启用 8BitGo 站内登录',
      }, gameSdkOrigin)
      return
    }
    const request = normalizeGameOAuthStart(message, gameSdkOrigin)
    if (!request) {
      iframe.contentWindow?.postMessage({
        source: '8bitgo-host', version: GAME_SDK_VERSION, type: 'oauth-login-result',
        token: gameSdkToken, requestId, state: message.state, error: 'invalid_request',
        errorDescription: '登录请求无效，请刷新游戏后重试',
      }, gameSdkOrigin)
      return
    }
    if (isManagedMir2Game() && request.clientId !== MIR2_GAME_OAUTH_APP_ID) {
      iframe.contentWindow?.postMessage({
        source: '8bitgo-host', version: GAME_SDK_VERSION, type: 'oauth-login-result',
        token: gameSdkToken, requestId, state: request.state, error: 'invalid_client',
        errorDescription: '热血传奇登录应用配置无效，请刷新后重试',
      }, gameSdkOrigin)
      return
    }
    if (pendingGameOAuthRequests.size > 0) {
      iframe.contentWindow?.postMessage({
        source: '8bitgo-host', version: GAME_SDK_VERSION, type: 'oauth-login-result',
        token: gameSdkToken, requestId, state: request.state, error: 'authorization_in_progress',
        errorDescription: '已有一个 8BitGo 授权窗口正在处理',
      }, gameSdkOrigin)
      return
    }

    const dialog = document.createElement('dialog')
    dialog.setAttribute('aria-modal', 'true')
    dialog.setAttribute('aria-label', '连接 8BitGo 账号')
    dialog.style.cssText = 'width:min(520px,calc(100vw - 24px));height:min(760px,calc(100vh - 24px));max-width:none;max-height:none;padding:0;border:1px solid rgba(255,255,255,.16);border-radius:16px;overflow:hidden;background:#0b1020;color:#f5f7fb;box-shadow:0 24px 80px rgba(0,0,0,.55)'
    const heading = document.createElement('div')
    heading.style.cssText = 'height:56px;box-sizing:border-box;display:flex;align-items:center;justify-content:space-between;gap:16px;padding:0 16px;border-bottom:1px solid rgba(255,255,255,.12);font:600 15px system-ui,sans-serif'
    const title = document.createElement('span')
    title.textContent = '连接 8BitGo 账号'
    const close = document.createElement('button')
    close.type = 'button'
    close.textContent = '关闭'
    close.setAttribute('aria-label', '关闭 8BitGo 授权窗口')
    close.style.cssText = 'border:0;border-radius:8px;padding:7px 11px;background:rgba(255,255,255,.1);color:inherit;font:inherit;cursor:pointer'
    const authFrame = document.createElement('iframe')
    authFrame.title = '8BitGo 账号授权'
    authFrame.referrerPolicy = 'strict-origin'
    const authorizeOrigin = window.location.origin
    authFrame.src = gameOAuthAuthorizeUrl(request, authorizeOrigin)
    authFrame.style.cssText = 'display:block;width:100%;height:calc(100% - 56px);border:0;background:#fff'
    heading.append(title, close)
    dialog.append(heading, authFrame)
    const timer = window.setTimeout(() => completeGameOAuth(requestId, {
      error: 'login_timeout', errorDescription: '8BitGo 登录超时，请重试',
    }), 15 * 60 * 1000)
    pendingGameOAuthRequests.set(requestId, {
      state: request.state, origin: gameSdkOrigin, authorizeOrigin, token: gameSdkToken,
      frame: authFrame, dialog, timer,
    })
    close.addEventListener('click', () => completeGameOAuth(requestId, {
      error: 'access_denied', errorDescription: '你关闭了 8BitGo 授权窗口',
    }))
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault()
      completeGameOAuth(requestId, { error: 'access_denied', errorDescription: '你关闭了 8BitGo 授权窗口' })
    })
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) completeGameOAuth(requestId, {
        error: 'access_denied', errorDescription: '你关闭了 8BitGo 授权窗口',
      })
    })
    document.body.append(dialog)
    try {
      if (typeof dialog.showModal === 'function') dialog.showModal()
      else dialog.setAttribute('open', '')
    } catch {
      completeGameOAuth(requestId, { error: 'authorization_unavailable', errorDescription: '无法打开 8BitGo 授权窗口' })
    }
  }

  const onGameOAuthMessage = (event: MessageEvent) => {
    if (destroyed) return
    const message = event.data as GameSdkMessage | null
    if (!message || message.source !== '8bitgo-oauth-callback' || typeof message.state !== 'string') return
    for (const [requestId, pending] of pendingGameOAuthRequests) {
      // 8BitGo 授权页通常在本源直接回传；浏览器若落到游戏同源回调页，也接受它的受限回传。
      if (event.source !== pending.frame.contentWindow ||
        (event.origin !== pending.authorizeOrigin && event.origin !== pending.origin) || message.state !== pending.state) continue
      if (message.error) {
        completeGameOAuth(requestId, {
          error: String(message.error).slice(0, 120),
          errorDescription: String(message.errorDescription || message.error_description || message.error).slice(0, 240),
        })
      } else if (typeof message.code === 'string' && message.code.length >= 16 && message.code.length <= 512) {
        completeGameOAuth(requestId, { code: message.code })
      }
      return
    }
  }
  window.addEventListener('message', onGameOAuthMessage)

  const drawRemoteLiveFrame = (message: GameSdkMessage): void => {
    const bitmap = message.bitmap
    const width = Number(bitmap?.width) || 0
    const height = Number(bitmap?.height) || 0
    if (!remoteLiveSession || message.sessionId !== remoteLiveSession || !bitmap || !Number.isInteger(message.frameId) || (message.frameId as number) <= remoteLiveFrameId) {
      bitmap?.close?.()
      acknowledgeRemoteLiveFrame(message)
      return
    }
    if (width < 16 || height < 16 || width > 8192 || height > 8192 || width * height > 16_777_216) {
      bitmap.close?.()
      void stopRemoteLiveCapture()
      return
    }
    try {
      if (message.audioTrack?.kind === 'audio' && message.audioTrack.readyState !== 'ended') {
        if (remoteLiveAudioTrack && remoteLiveAudioTrack !== message.audioTrack) remoteLiveAudioTrack.stop()
        remoteLiveAudioTrack = message.audioTrack
        if (remoteLiveStream && !remoteLiveStream.getTracks().includes(remoteLiveAudioTrack)) remoteLiveStream.addTrack(remoteLiveAudioTrack)
      }
      if (!remoteLiveCanvas) remoteLiveCanvas = document.createElement('canvas')
      if (!remoteLiveContext) {
        remoteLiveContext = remoteLiveCanvas.getContext('2d', { alpha: false, desynchronized: true })
          ?? remoteLiveCanvas.getContext('2d')
      }
      if (!remoteLiveContext) throw new Error('浏览器无法创建直播画布')
      if (remoteLiveCanvas.width !== width || remoteLiveCanvas.height !== height) {
        remoteLiveCanvas.width = width
        remoteLiveCanvas.height = height
        // 改 Canvas 尺寸会结束旧的 captureStream 轨；重建流时要把 SDK 送来的音轨接回去。
        remoteLiveStream?.getVideoTracks().forEach((track) => track.stop())
        remoteLiveStream = null
      }
      remoteLiveContext.drawImage(bitmap, 0, 0, width, height)
      remoteLiveFrameId = message.frameId as number
      if (!remoteLiveFirstFrameLogged) {
        remoteLiveFirstFrameLogged = true
        console.info('[live][html5-sdk] 播放器已收到游戏画面', { width, height })
      }
    } catch {
      void stopRemoteLiveCapture()
    } finally {
      bitmap.close?.()
      acknowledgeRemoteLiveFrame(message)
    }
  }

  /**
   * 跨源游戏的画布不能由父页直接读取。只有游戏页主动加载 8BitGo SDK 后，
   * 才允许它在自己的 origin 内截图 / 录制，再把有限大小的 Blob 回给当前 iframe。
   * 每条消息同时核对 frame、精确 origin、协议版本和请求编号，避免其它窗口伪造结果。
   */
  const onGameSdkMessage = (event: MessageEvent) => {
    if (destroyed || !gameSdkOrigin || event.source !== iframe.contentWindow) return
    const message = event.data as GameSdkMessage | null
    if (event.origin !== gameSdkOrigin) {
      if (message?.source === GAME_SDK_SOURCE) {
        console.warn('[live][html5-sdk] 忽略 SDK 消息：来源不匹配', { expected: gameSdkOrigin, received: event.origin })
      }
      return
    }
    if (!message || message.source !== GAME_SDK_SOURCE) return
    if (message.version !== GAME_SDK_VERSION) {
      console.warn('[live][html5-sdk] 忽略 SDK 消息：协议不匹配', { source: message?.source, version: message?.version, type: message?.type })
      return
    }
    if (message.type === 'hello') {
      console.info('[live][html5-sdk] 收到游戏页握手')
      lastSilentLoginRequestId = 0
      sendGameSdkInit()
      return
    }
    if (!gameSdkToken || message.token !== gameSdkToken) {
      if (isManagedPvzEntry()) {
        console.warn('[live][html5-sdk] 忽略 SDK 消息：握手令牌不匹配', {
          type: message.type,
          hostTokenReady: Boolean(gameSdkToken),
          messageTokenReady: typeof message.token === 'string' && Boolean(message.token),
        })
      }
      return
    }
    if (message.type === 'oauth-login-start') {
      startGameOAuth(message)
      return
    }
    if (message.type === 'silent-login-request') {
      const requestId = Number(message.requestId)
      const state = typeof message.state === 'string' ? message.state : ''
      const respond = (ok: boolean, result: { code?: string; state?: string } = {}) => {
        try {
          iframe.contentWindow?.postMessage({
            source: '8bitgo-host', version: GAME_SDK_VERSION, type: 'silent-login-response',
            token: gameSdkToken, requestId, ok, state, ...result,
          }, gameSdkOrigin)
        } catch {
          // iframe 已导航时，让 SDK 的有限时等待自然结束；下次握手会重置请求序号。
        }
      }
      if (!Number.isSafeInteger(requestId) || requestId <= lastSilentLoginRequestId || !isManagedMir2Game()) return
      lastSilentLoginRequestId = requestId
      const request = normalizeGameOAuthStart(message, gameSdkOrigin)
      if (!getToken() || !request || request.clientId !== MIR2_GAME_OAUTH_APP_ID ||
        message.responseType !== 'code' || message.scope !== 'profile' || message.codeChallengeMethod !== 'S256') {
        respond(false)
        return
      }
      void api.post<{ code?: string; state?: string }>('/api/oauth/authorize/silent', {
        client_id: request.clientId,
        redirect_uri: request.redirectUri,
        response_type: 'code',
        scope: 'profile',
        state: request.state,
        code_challenge: request.codeChallenge,
        code_challenge_method: 'S256',
      }, false, GAME_SDK_TIMEOUT_MS).then((authorization) => {
        if (authorization.state !== request.state || typeof authorization.code !== 'string' ||
          authorization.code.length < 16 || authorization.code.length > 512) {
          respond(false)
          return
        }
        // 仅转交短时、PKCE 绑定的一次性 code；站内登录 JWT 不离开 8BitGo 页面。
        respond(true, { code: authorization.code, state: request.state })
      }).catch(() => respond(false))
      return
    }
    if (message.type === 'unready') {
      void stopRemoteLiveCapture()
      gameSdkReady = false
      gameSdkLiveCapable = false
      if (remoteRecordingState === 'recording') remoteRecordingState = 'failed'
      const removedShot = setMediaCapability('screenshot', false)
      const removedRecord = setMediaCapability('record', false)
      if (removedShot || removedRecord) options.onCaps?.(caps)
      return
    }
    if (message.type === 'ready') {
      gameSdkReady = true
      const capabilities = message.detail?.capabilities
      let changed = false
      const width = Number(message.detail?.width)
      const height = Number(message.detail?.height)
      const usable = Number.isFinite(width) && Number.isFinite(height) && width >= 16 && height >= 16 && width * height <= 16_777_216
      // 截图/录制由同源播放器自行验证；直播可用本站受信任的 SDK 能力，避免 iframe 文档访问状态干扰。
      const sameOrigin = Boolean(frameDocument())
      if (!sameOrigin) {
        changed = setMediaCapability('screenshot', usable && Boolean(capabilities?.screenshot)) || changed
        changed = setMediaCapability('record', usable && Boolean(capabilities?.record)) || changed
      }
      if (!sameOrigin || isManagedGameSdkEntry()) gameSdkLiveCapable = usable && Boolean(capabilities?.live)
      console.info('[live][html5-sdk] 游戏页已就绪', {
        width,
        height,
        usable,
        live: Boolean(capabilities?.live),
        enabled: gameSdkLiveCapable,
      })
      if (changed) options.onCaps?.(caps)
      return
    }
    if (message.type === 'live-frame') {
      drawRemoteLiveFrame(message)
      return
    }
    if (message.type === 'recording-ended') {
      remoteRecordingState = 'stopped'
      return
    }
    if (message.type === 'recording-error') {
      remoteRecordingState = 'failed'
      return
    }
    if (message.type !== 'response' || !Number.isInteger(message.requestId)) return
    const pending = pendingGameSdkRequests.get(message.requestId as number)
    if (!pending) return
    if (message.operation !== pending.operation) return
    pendingGameSdkRequests.delete(message.requestId as number)
    window.clearTimeout(pending.timer)
    if (message.ok) pending.resolve(message.result)
    else pending.reject(new Error(typeof message.result === 'string' ? message.result : '网页游戏 SDK 请求失败'))
  }
  window.addEventListener('message', onGameSdkMessage)

  const requestGameSdk = (
    type: 'request-screenshot' | 'record-start' | 'record-stop' | 'live-start' | 'live-stop',
    options?: Record<string, unknown>,
  ): Promise<unknown> => {
    if (destroyed || !gameSdkReady || !gameSdkOrigin || !iframe.contentWindow) {
      return Promise.reject(new Error('网页游戏没有接入 8BitGo SDK'))
    }
    const requestId = ++gameSdkRequestId
    const operation = type === 'request-screenshot' ? 'screenshot' : type
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        pendingGameSdkRequests.delete(requestId)
        reject(new Error('网页游戏 SDK 响应超时'))
      }, GAME_SDK_TIMEOUT_MS)
      pendingGameSdkRequests.set(requestId, { operation, resolve, reject, timer })
      try {
        iframe.contentWindow?.postMessage({
          source: '8bitgo-host',
          version: GAME_SDK_VERSION,
          type,
          token: gameSdkToken,
          requestId,
          options,
        }, gameSdkOrigin)
      } catch (error) {
        pendingGameSdkRequests.delete(requestId)
        window.clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  async function stopRemoteLiveCapture(): Promise<void> {
    const sessionId = remoteLiveSession
    if (!sessionId) return
    clearRemoteLiveCanvas()
    if (!gameSdkReady) return
    try {
      await requestGameSdk('live-stop', { sessionId })
    } catch {
      // 页面已跳转或关闭时，浏览器会随文档一起回收它的帧循环。
    }
  }

  /**
   * 没接公开桥的普通同源页面也尽量补一个探针。
   *
   * load 之后装对「已经建好的 AudioContext」来不及，但很多游戏要等玩家第一次点击才建声音，
   * 这条兜底仍能覆盖它们。Unity 想保证从第一声开始就能录，需在 loader 之前引入
   * `/html5-api/8bitgo-media-bridge.js`；它和这里使用相同的探针键，不会被重复包两层。
   */
  const tapFor = (win: Window | null): AudioTap | null => {
    if (!win) return null
    const known = mediaTaps.get(win)
    if (known) return known
    let tap: AudioTap
    try {
      tap = installAudioTap(win as Window & Record<string, unknown>)
    } catch {
      // 第三方页面可能冻结内建构造函数；音频拿不到也不能阻止页面 ready 或画面录制。
      return null
    }
    mediaTaps.set(win, tap)
    liveMediaTaps.add(tap)
    return tap
  }

  const setMediaCapability = (name: 'screenshot' | 'record', enabled: boolean): boolean => {
    if (enabled === caps.has(name)) return false
    if (enabled) caps.add(name)
    else caps.delete(name)
    return true
  }

  const refreshMediaCapabilities = (allowRemove = false) => {
    if (destroyed) return
    const canvas = currentCanvas()
    const found = html5CanvasCapabilities(canvas)
    let changed = false
    if (found.screenshot || allowRemove) changed = setMediaCapability('screenshot', found.screenshot) || changed
    if (found.record || allowRemove) changed = setMediaCapability('record', found.record) || changed
    if (changed) options.onCaps?.(caps)
    if (!playable && html5CanvasHasFrame(canvas) && !canvasProbeScheduled) {
      canvasProbeScheduled = true
      // 连过两次绘制机会再确认，避免只创建了默认 300×150 空画布就被立即当成可玩。
      requestAnimationFrame(() => requestAnimationFrame(() => {
        canvasProbeScheduled = false
        if (html5CanvasHasFrame(currentCanvas())) markPlayable()
      }))
    }
  }

  const stopMediaMonitoring = (removeCapabilities = false) => {
    mediaObserver?.disconnect()
    mediaObserver = null
    stopFirstInteractionMonitoring()
    if (mediaPollTimer) window.clearTimeout(mediaPollTimer)
    mediaPollTimer = 0
    if (removeCapabilities) refreshMediaCapabilities(true)
  }

  /**
   * Canvas 常常等 WASM 下载完才出现，所以不能只在 iframe load 那一刻查一次。
   * MutationObserver 接住正常的创建/换尺寸；两分钟的低频轮询接住引擎只改 JS width 属性、
   * 或把真画面藏在后来完成导航的同源子 iframe 这两类观察不到的变化。
   */
  const startMediaMonitoring = () => {
    stopMediaMonitoring(false)
    const doc = frameDocument()
    const win = iframe.contentWindow
    if (!doc || !win) {
      refreshMediaCapabilities(true)
      return
    }

    startFirstInteractionMonitoring(doc)
    // 页面自己预先加载了媒体桥时，installAudioTap 会拿回同一个探针；没有就装迟到兜底。
    tapFor(win)
    refreshMediaCapabilities(true)
    if (doc.documentElement && typeof MutationObserver !== 'undefined') {
      mediaObserver = new MutationObserver(() => refreshMediaCapabilities())
      mediaObserver.observe(doc.documentElement, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['width', 'height'],
      })
    }

    const deadline = Date.now() + 120_000
    const poll = () => {
      if (destroyed) return
      refreshMediaCapabilities()
      // Canvas 一旦可用，后续即使引擎重建它，句柄每次都会现查，不必继续扫描整个 DOM。
      if (caps.has('screenshot') || Date.now() >= deadline) return
      mediaPollTimer = window.setTimeout(poll, 250)
    }
    poll()
  }

  function requestSaveBridge(type: 'export' | 'import', data?: ArrayBuffer): Promise<unknown> {
    const targetOrigin = saveBridgeOrigin
    if (!saveBridgeReady || !targetOrigin || !iframe.contentWindow) return Promise.reject(new Error('网页游戏存档尚未就绪'))
    const requestId = ++saveRequestId
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        pendingSaveRequests.delete(requestId)
        reject(new Error('网页游戏存档响应超时'))
      }, SAVE_BRIDGE_TIMEOUT_MS)
      pendingSaveRequests.set(requestId, { resolve, reject, timer })
      const message = { source: SAVE_BRIDGE_SOURCE, version: SAVE_BRIDGE_VERSION, type, requestId, data }
      try {
        iframe.contentWindow?.postMessage(message, targetOrigin, data ? [data] : [])
      } catch (error) {
        pendingSaveRequests.delete(requestId)
        window.clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  let loaded = false
  const isInitialBlankLoad = (): boolean => {
    // 入口从来不是 about:blank；文档还是 about:blank 就是初始空文档（有的浏览器在设 src 后才异步派发）。
    // 跨源页面读 location 会抛错，那一定是已经导航到的真实入口。
    if (iframe.getAttribute('src') === 'about:blank') return false
    try {
      return iframe.contentWindow?.location.href === 'about:blank'
    } catch {
      return false
    }
  }
  iframe.addEventListener('load', () => {
    if (destroyed) return
    /*
      Chromium 在 iframe 还没设 src 就插进 DOM 时，会为初始 about:blank 同步派发一次 load。
      下面先 appendChild、后设 src，于是每局开头都有一次假 load：当成「入口文档到了」会立即撤遮罩、
      把 about:blank 当成同源可观测页面、并记下 0～100ms 的 iframe_loaded / download_complete ——
      2026-11-16～20《割绳子》《CS 1.6》《PvZ》的诊断包（#1704 / #1943 / #2326 / #1940）都是这样，
      真正的入口页（跨源、慢线路）还没到，诊断却显示「5ms 就加载完了」。只认真正导航到的文档。
    */
    if (isInitialBlankLoad()) return
    if (mirrorPending && cnMirror) {
      // 同源嵌入（页面本身在 EdgeOne 上）能直接看文档：没有游戏画布就是错误页，立即退回 Pages。
      const doc = frameDocument()
      if (doc) {
        let isGame = false
        try { isGame = Boolean(doc.querySelector(cnMirror.readySelector)) } catch { /* 选择器写死，不会抛 */ }
        if (isGame) confirmMirror()
        else if (fallbackToPages('大陆入口返回的不是游戏页')) return
      }
    } else if (mirrorPending && originBackup) {
      // Pages 入口文档已经到了（跨源，看不到内容）：之后的就绪交给游戏页的生命周期桥，不再换线
      confirmMirror()
    }
    if (isManagedPvzEntry()) console.info('[live][html5-sdk] 游戏 iframe 加载完成', { repeated: loaded })
    // 门户页跳进真正游戏页也会再次 load；就绪只报一次，媒体来源却必须跟着换到新文档。
    startMediaMonitoring()
    if (loaded) {
      // 游戏页整页跳转时废弃旧文档的能力令牌与未完成请求，迟到消息不能冒充新一局。
      for (const requestId of pendingGameOAuthRequests.keys()) {
        completeGameOAuth(requestId, { error: 'game_navigated', errorDescription: '游戏页面已跳转，请重新登录' })
      }
      gameSdkReady = false
      gameSdkLiveCapable = false
      gameSdkToken = ''
      if (remoteRecordingState === 'recording') remoteRecordingState = 'failed'
      clearRemoteLiveCanvas()
      const removedShot = setMediaCapability('screenshot', false)
      const removedRecord = setMediaCapability('record', false)
      if (removedShot || removedRecord) options.onCaps?.(caps)
      for (const pending of pendingGameSdkRequests.values()) {
        window.clearTimeout(pending.timer)
        pending.reject(new Error('网页游戏页面已跳转'))
      }
      pendingGameSdkRequests.clear()
      // 子页会在脚本执行时先发 hello，load 随后才到。令牌刚建立就清掉会让它的 ready 被丢弃；
      // 在新文档 load 后立即发新令牌，让 SDK 就绪后再报告一次画布与能力。
      sendGameSdkInit()
    }
    /**
     * 只认第一次 load。
     *
     * 门户式的 HTML5 游戏会在自己的 iframe 里做整页跳转（菜单页 → 游戏页、关卡之间
     * location.href）。每跳一次就再触发一次 load：以前会再报一次 onReady ——
     * 播放器那边等于**再记一次游玩**（游玩次数虚高），还会把焦点从玩家正在打字的
     * 评论框里抢进 iframe，后面敲的字全打进游戏里。
     */
    options.onIframeLoaded?.()
    // 跨源页面的 load 只能证明入口文档到达，父页读不到画布与加载错误；把这种限制告知漏斗，
    // 后续由播放器将 watchdog 结果记为“无法观测”，而不是错误地认定游戏失败。
    options.onReadinessVisibilityChange?.(Boolean(frameDocument()))
    if (loaded) return
    loaded = true
    // 这里只撤加载遮罩。真实成功必须等运行时桥或同源 canvas 探针，不能再拿 load 冒充。
    options.onSurfaceReady?.()
  })
  iframe.addEventListener('pointerdown', onFramePointerInput)
  iframe.addEventListener('touchstart', onFramePointerInput)
  iframe.addEventListener('error', () => {
    if (destroyed) return
    if (fallbackToPages('iframe 加载错误')) return
    options.onError?.('HTML5 游戏页面加载失败。请检查入口地址，以及目标站点是否允许被 iframe 嵌入。', 'runtime')
  })

  options.onCaps?.(caps)
  options.onProgress?.({ phase: 'starting' })
  // replaceChildren 到 Safari 13.1 才有；播放器容器本来就应该只剩这一项。
  container.textContent = ''
  container.appendChild(iframe)

  if (typeof options.game === 'string') {
    iframe.src = frameEntry as string
    if (cnMirror || originBackup) armMirrorTimer()
  } else {
    // 单文件 HTML 可以直接运行；需要其它素材的项目应部署完整目录并绑定 index.html。
    objectUrl = URL.createObjectURL(options.game)
    iframe.src = objectUrl
  }

  return {
    caps,
    saveExt: saveFormat.ext,
    saveMetadata: { core: 'html5-bridge', format: saveFormatId },
    async saveState() {
      const data = await requestSaveBridge('export')
      if (!(data instanceof ArrayBuffer) || data.byteLength === 0) throw new Error('网页游戏返回了空存档')
      return new Blob([data], { type: saveFormat.mime })
    },
    setCloudAutoSaveMode(enabled, paused = false, clearPaused = false, revision) {
      if (!isManagedAutoSaveEntry() || !saveBridgeReady || !saveBridgeOrigin || !iframe.contentWindow) return
      autoCloudOwner = enabled ? cloudSaveOwnerId() : null
      autoCloudRevision = enabled ? revision : undefined
      iframe.contentWindow.postMessage({
        source: SAVE_BRIDGE_SOURCE,
        version: SAVE_BRIDGE_VERSION,
        type: 'auto-mode',
        enabled,
        paused,
        clearPaused,
        // 游戏页据此给「上次同步的指纹」分账号；只是摘要标签，不是凭证。
        account: enabled ? cloudSaveAccountTag() : null,
      }, saveBridgeOrigin)
    },
    async loadState(data: ArrayBuffer) {
      // RuntimeHandle.loadState 交付的是独占 buffer；转移后由游戏页接管，避免大型 ZIP 再复制一份。
      await requestSaveBridge('import', data)
      saveBridgeReady = false
      caps.delete('saveState')
      options.onCaps?.(caps)
      // PvZ、Digiverse 和 Godot 页面都在启动时读取本地存档；导入后原地重载才会使用新进度。
      iframe.contentWindow?.location.reload()
    },
    /**
     * 直播 / 录像的画面来源。
     *
     * HTML5 游戏跑在 iframe 里，能不能抓到画面完全取决于**同不同源**：
     *
     *   同源（游戏部署在自家域名下，或走 server/src/routes/play.js 那条整页路由）
     *     → 能读到 iframe 的文档，把里面的 <canvas> 拿出来交给上层 captureStream，
     *       和别的引擎走的是同一条路。
     *   跨源（游戏是独立部署的）
     *     → 浏览器不让读 contentDocument。明确接入 SDK 的 Pages 游戏会在开播时以限帧 ImageBitmap
     *       把画面交给本页；其它跨源游戏仍返回 null，保留分享标签页兜底。
     *
     * **跨源 SDK 优先转移可用音轨**：已接入的 Pages 游戏会在运行前装媒体桥；浏览器不支持
     * MediaStreamTrack 转移时只推画面，不能让音频能力拖垮游戏或整个直播。
     *
     * 纯 DOM/CSS 做的游戏（压根没有 canvas）同样抓不到 —— 这类占比很小，
     * 不值得为它上 html2canvas 那种逐帧重绘的方案。
     */
    focus: () => focusFrame(iframe),
    gamepads: () => frameGamepads(iframe),
    /**
     * 跨源就是永远抓不到，没必要让直播那边再等九秒：加载完之后 contentDocument 读不出来
     * （null 或者直接抛）就是跨源。加载完之前先说「不知道」，别误判。
     */
    captureBlocked(): boolean {
      if (destroyed || !loaded) return false
      try {
        return iframe.contentDocument === null
      } catch {
        return true
      }
    },
    captureSources(): CaptureSources | null {
      if (destroyed) return null
      if (remoteLiveCanvas && remoteLiveCanvas.width >= 16 && remoteLiveCanvas.height >= 16) {
        if (!remoteLiveStream && typeof remoteLiveCanvas.captureStream === 'function') {
          try {
            remoteLiveStream = remoteLiveCanvas.captureStream(30)
            if (remoteLiveAudioTrack?.readyState === 'live') remoteLiveStream.addTrack(remoteLiveAudioTrack)
          } catch {
            remoteLiveStream = null
          }
        }
        return remoteLiveStream ? { stream: remoteLiveStream } : { canvas: remoteLiveCanvas }
      }
      const canvas = currentCanvas()
      if (!html5CanvasCapabilities(canvas).screenshot || !canvas) return null

      const sourceWindow = canvas.ownerDocument.defaultView
      const bridge = html5MediaBridge(sourceWindow)
      let bridged: CaptureSources | null = null
      try {
        bridged = bridge?.captureSources?.() ?? null
      } catch {
        /* 游戏桥坏了只降级成外层自动发现，不能让录制/直播一起挂 */
      }
      const tap = tapFor(sourceWindow)
      return {
        canvas,
        audioNode: bridged?.audioNode ?? tap?.node ?? null,
        audioContext: bridged?.audioContext ?? tap?.ctx ?? null,
      }
    },
    async screenshot() {
      const canvas = currentCanvas()
      if (!canvas) {
        if (!gameSdkReady) return null
        const remote = await requestGameSdk('request-screenshot')
        return remote && typeof remote === 'object' && Number((remote as Blob).size) > 0 && Number((remote as Blob).size) <= 24 * 1024 * 1024 && typeof (remote as Blob).arrayBuffer === 'function'
          ? remote as Blob
          : null
      }
      if (!html5CanvasCapabilities(canvas).screenshot) return null

      const bridge = html5MediaBridge(canvas.ownerDocument.defaultView)
      if (bridge?.screenshot) {
        try {
          const shot = await bridge.screenshot()
          // Blob 来自子 iframe 的 realm，不能用父窗口的 instanceof Blob 判断。
          if (shot && typeof shot.size === 'number' && shot.size > 0 && typeof shot.arrayBuffer === 'function') {
            return new Blob([await shot.arrayBuffer()], { type: shot.type || 'image/png' })
          }
        } catch {
          /* 自定义截图失败就走下面的 Canvas 合成帧，不让扩展点拖垮通用能力 */
        }
      }
      return captureCanvasScreenshot(canvas)
    },
    async startRemoteRecording() {
      // 同源游戏优先继续使用播放器原有的采集 / 录制链路。
      if (frameDocument() || !gameSdkReady) return false
      const started = (await requestGameSdk('record-start')) === true
      remoteRecordingState = started ? 'recording' : 'unknown'
      return started
    },
    async stopRemoteRecording() {
      if (!gameSdkReady) {
        remoteRecordingState = 'failed'
        return null
      }
      try {
        const result = await requestGameSdk('record-stop')
        remoteRecordingState = 'stopped'
        if (!result || typeof result !== 'object' || Number((result as Blob).size) <= 0 || Number((result as Blob).size) > 96 * 1024 * 1024 || typeof (result as Blob).arrayBuffer !== 'function') return null
        return result as Blob
      } catch (error) {
        remoteRecordingState = 'failed'
        throw error
      }
    },
    remoteRecordingState: () => remoteRecordingState,
    async startRemoteLiveCapture() {
      if (!isManagedGameSdkEntry()) return false
      if (remoteLiveSession && remoteLiveCanvas && remoteLiveCanvas.width >= 16) return true
      if (!gameSdkReady) return null
      if (!gameSdkLiveCapable) {
        console.warn('[live][html5-sdk] SDK 已就绪但未报告直播能力')
        return false
      }
      const sessionId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
      clearRemoteLiveCanvas()
      remoteLiveFirstFrameLogged = false
      remoteLiveSession = sessionId
      let started = false
      try {
        started = await requestGameSdk('live-start', { sessionId, fps: 30 }) === true
      } catch {
        started = false
      }
      console.info('[live][html5-sdk] 游戏页直播请求结束', {
        started,
        receivedFrame: Boolean(remoteLiveCanvas && remoteLiveCanvas.width >= 16),
      })
      if (!started || remoteLiveSession !== sessionId || !remoteLiveCanvas || remoteLiveCanvas.width < 16) {
        if (remoteLiveSession === sessionId) clearRemoteLiveCanvas()
        return false
      }
      return true
    },
    stopRemoteLiveCapture,
    destroy() {
      if (remoteLiveSession && gameSdkReady && gameSdkOrigin) {
        try {
          iframe.contentWindow?.postMessage({
            source: '8bitgo-host',
            version: GAME_SDK_VERSION,
            type: 'live-stop',
            token: gameSdkToken,
            requestId: ++gameSdkRequestId,
            options: { sessionId: remoteLiveSession },
          }, gameSdkOrigin)
        } catch {
          /* iframe 随后会导航，失败时浏览器也会回收该文档 */
        }
      }
      clearRemoteLiveCanvas()
      destroyed = true
      clearMirrorTimer()
      stopMediaMonitoring(false)
      window.removeEventListener('message', onRuntimeBridgeMessage)
      window.removeEventListener('message', onGameSdkMessage)
      window.removeEventListener('message', onGameOAuthMessage)
      iframe.removeEventListener('pointerdown', onFramePointerInput)
      iframe.removeEventListener('touchstart', onFramePointerInput)
      for (const requestId of pendingGameOAuthRequests.keys()) {
        completeGameOAuth(requestId, { error: 'game_closed', errorDescription: '游戏页面已关闭' })
      }
      for (const pending of pendingGameSdkRequests.values()) {
        window.clearTimeout(pending.timer)
        pending.reject(new Error('网页游戏已关闭'))
      }
      pendingGameSdkRequests.clear()
      for (const pending of pendingSaveRequests.values()) {
        window.clearTimeout(pending.timer)
        pending.reject(new Error('网页游戏已关闭'))
      }
      pendingSaveRequests.clear()

      let tornDown = false
      const teardownFrame = () => {
        if (tornDown) return
        tornDown = true
        finalSnapshotDone = null
        try {
          iframe.src = 'about:blank'
        } catch {
          /* ignore */
        }
        // 页面正常导航会自己关；异常启动时再兜一次，避免 WebAudio 线程留到 GC 才释放。
        for (const tap of liveMediaTaps) {
          const ctx = tap.ctx
          if (ctx && ctx.state !== 'closed') void ctx.close().catch(() => {})
        }
        liveMediaTaps.clear()
        iframe.remove()
        if (objectUrl) URL.revokeObjectURL(objectUrl)
        /*
          置空 iframe 会触发游戏页的 pagehide，它可能再发一份快照；存档桥多留同样的时长收它，
          之后才真正摘掉监听。指纹没变的快照游戏页自己就不会发。
        */
        window.setTimeout(() => {
          saveBridgeClosed = true
          window.removeEventListener('message', onSaveBridgeMessage)
        }, SAVE_BRIDGE_FINAL_SNAPSHOT_MS)
      }

      /*
        以前这里先摘存档桥监听再置空 iframe，游戏页 pagehide 时发出的最后一份自动快照全被丢掉，
        玩家最后几十秒的进度只留在游戏页本地，云端拿不到。现在先请游戏页交出最后一份，
        收到 auto-final-done（快照已交到主站并拿到回执）或超时后再拆。
      */
      const target = iframe.isConnected ? iframe.contentWindow : null
      if (saveBridgeReady && saveBridgeOrigin && target && isManagedAutoSaveEntry()) {
        saveBridgeFinalizing = true
        finalSnapshotDone = teardownFrame
        // 收尾这一小段不占位置：换局时新一局的 iframe 会挂进同一个容器。display:none 不会卸载文档，
        // 游戏页照样能读 IDBFS、发消息。
        iframe.style.display = 'none'
        window.setTimeout(teardownFrame, SAVE_BRIDGE_FINAL_SNAPSHOT_MS)
        try {
          target.postMessage({ source: SAVE_BRIDGE_SOURCE, version: SAVE_BRIDGE_VERSION, type: 'auto-final-snapshot' }, saveBridgeOrigin)
        } catch {
          teardownFrame()
        }
      } else {
        saveBridgeFinalizing = true
        teardownFrame()
      }
    },
  }
}
