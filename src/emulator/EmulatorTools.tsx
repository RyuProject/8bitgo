/**
 * 统一模拟器工具栏：暂停 / 存档 / 音量 / 手柄 / 截屏 / 录像。
 *
 * 各引擎的能力不一样（云联机暂停不了、Flash 只支持游戏自己的进度……），
 * 所以按钮是按运行时上报的 caps 集合动态显示的 —— 支持才亮，不支持直接不画。
 *
 * 录像有硬上限 60 秒，录完当场下载到本地，全程不经过服务器。
 */
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import type { Capability, RuntimeHandle, RuntimeId, ScreenLayoutState } from './types'
import type { PlatformId } from '@/types'
import type { GbaVideoMode } from './gbaVideo'
import { layoutToken, showsTouchScreen } from './dualScreen'
import { canRecord, downloadBlob, mediaFileName, startRecording, MAX_RECORD_MS, type Recorder } from './recorder'
import { useT, fmt } from '@/services/i18n'
import { NesKeyBinder } from './NesKeyBinder'
import { useLang } from '@/services/lang'
import {
  asSaveRuntime,
  cloudSaveLimitLabel,
  cloudSavesEnabled,
  fetchCloudSave,
  pullLocalSave,
  pushSave,
  saveInfo,
  setSaveTarget,
  type SaveTarget,
  type SaveWhere,
  effectiveSaveTarget,
} from '@/services/saves'
import { SaveLoadModal, type SaveLoadCard } from './SaveLoadModal'
import { installHotkeys } from './hotkeyBridge'
import type { HotkeyAction } from '@/services/hotkeys'
import { cx } from '@/lib/format'
import { DOS_MOUSE_SENSITIVITY_DEFAULT, dosMouseSpeedMultiplier } from './dosMouse'
import { decodeSaveArchiveBlob, encodeSaveArchive, encodeSaveArchiveBlob } from './saveEnvelope'
import { saveStateArrayBuffer } from './saveBuffer'
import { analyzeNesRamTrace, nesRamTraceCandidateKey, type NesRamTraceAnalysis, type NesRamTraceCandidate } from './nesRamTraceAnalysis'
import { fetchNesLeaderboard, nesLeaderboardAvailable as nesLeaderboardApiAvailable, submitNesScore, type NesLeaderboardResult } from '@/services/nesLeaderboard'
import { ApiError, getToken } from '@/services/api'
import { openAuthModal } from '@/services/authModal'

interface Props {
  handle: RuntimeHandle | null
  caps: Set<Capability>
  /** 玩家把非 ROM 文件拖到正在运行的画面时，播放器交来的一次性读档请求。 */
  droppedSaveRequest?: { id: number; file: File } | null
  onDroppedSaveFileHandled?: (id: number) => void
  gameName: string
  /** 存档按它归档。没有 slug（玩家自己传的 ROM）就只能导出成文件 */
  gameSlug?: string
  /** 官方目录 slug；本地 ROM 没有时允许采样者在面板中补填。 */
  catalogSlug?: string
  /** 哪个引擎 —— 内存快照和 DOS 变更包不通用，必须分开存 */
  runtimeId?: RuntimeId
  platform?: PlatformId
  /** 只有用户显式添加 ?nesRamTrace=1 且当前运行 NES/FCEUmm 时才打开 RAM 采样工具。 */
  nesRamTrace?: boolean
  /**
   * 双屏机型的屏幕布局，由运行时从**核心自报的选项表**里读出来后经 onScreenLayout 报上来
   * （见 dualScreen.ts）。null / 取值不足两个 = 这一局没有布局可切，整块 UI 不画。
   *
   * ⚠️ 当前值只认这里报上来的那一份，别在组件里另存一个 state ——
   * 适配器是唯一的真相，两边各存一份迟早对不上（「屏幕按键」那个开关踩过一次）。
   */
  screenLayout?: ScreenLayoutState | null
  /**
   * 这款 DOS 游戏自己的存档说明（后台逐游戏填，如「按 F2 存档 / F3 读档」）。
   * 留空就只显示通用的三步说明 —— DOS 游戏的存档键各家不同，通用文案只能给最常见的 ESC / F1。
   */
  dosSaveHint?: string
  /**
   * 播放器那一块 DOM（模拟器 iframe 就在里面）。
   * 快捷键要在**游戏正开着**的时候也能按，而那时焦点在 iframe 里 ——
   * 必须从这一块里找到 iframe、在它的文档上也挂一份监听。见 hotkeyBridge.ts。
   */
  stageRef?: RefObject<HTMLElement | null>
  /**
   * 原地重开这一局（不刷新页面）。**DOS 的「读档」就是它** ——
   * js-dos 只在开机时调一次 fsChanges.pull，存档必须在新的一局开机时才装得回去。
   *
   * 播放器在联机 / 云游戏 / 看直播这三种会话里**不传**（那三种的状态不在本机，
   * 重开等于把房间拆了）。不传时读档按钮退回整页刷新 —— 效果一样，只是慢。
   */
  onRestart?: () => void
  /** 内嵌游戏自己的存档按钮发来的请求号；变化一次就打开一次统一存档面板。 */
  saveRequest?: number
  /** 联机建房、加入或已在房间时不允许本地单边载入状态，以免锁步两端分叉。 */
  manualStateLoadBlocked?: boolean
  className?: string
}

/** 「3 分钟前」。用浏览器自带的本地化，不用为此加一堆文案键 */
function timeAgo(ts: number, lang: string): string {
  const sec = Math.max(1, Math.round((Date.now() - ts) / 1000))
  try {
    const rtf = new Intl.RelativeTimeFormat(lang, { numeric: 'always' })
    if (sec < 60) return rtf.format(-sec, 'second')
    if (sec < 3600) return rtf.format(-Math.round(sec / 60), 'minute')
    if (sec < 86400) return rtf.format(-Math.round(sec / 3600), 'hour')
    return rtf.format(-Math.round(sec / 86400), 'day')
  } catch {
    // 老浏览器没有 Intl.RelativeTimeFormat
    return new Date(ts).toLocaleString()
  }
}

/**
 * 手机上 44px 才是能让拇指稳定命中的尺寸；sm 以上恢复原来的紧凑工具栏。
 * 次要按钮虽然收进「⋯」，弹层里仍然是触控操作，所以也必须共用这一条。
 */
const BTN = 'inline-flex h-11 min-w-11 items-center justify-center gap-1 rounded-md border border-line px-2 text-muted transition-colors hover:border-brand hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-surface disabled:opacity-40 sm:h-8 sm:min-w-8 sm:px-1.5'
const BTN_ON = 'border-brand bg-brand-soft text-brand-hover'
const NES_RAM_TRACE_DURATION_MS = 120_000
const NES_RAM_TRACE_INTERVAL_MS = 250
// 单锚点自动预筛较重，每 16 秒更新一次；手动标记分数仍会立即刷新。
const NES_RAM_TRACE_ANALYSIS_INTERVAL = 64
const NES_RAM_TRACE_MAX_BYTES = 8 * 1024
const NES_RAM_TRACE_MAX_LABELS = 64
const NES_RAM_TRACE_MAX_CAPTURE_BYTES = 7 * 1024 * 1024
const EKA2L1_SAVE_MAX_BYTES = 64 * 1024 * 1024
const SAVE_HEADER_MAX_BYTES = 64 * 1024 + 12

interface NesRamTraceSample {
  atMs: number
  ramHex: string
}

interface NesRamTraceLabel {
  atMs: number
  score: string
  sampleIndex: number
}

function nesRamCandidateAddress(offsets: readonly number[]): string {
  const hex = (offset: number) => `$${offset.toString(16).toUpperCase().padStart(4, '0')}`
  const contiguous = offsets.every((offset, index) => offset === offsets[0] + index)
  return contiguous && offsets.length > 1
    ? `${hex(offsets[0])}–${hex(offsets[offsets.length - 1])}`
    : offsets.map(hex).join(', ')
}

function nesRamEncodingLabel(candidate: NesRamTraceCandidate): string {
  const { encoding } = candidate
  const multiplier = (candidate.scoreMultiplier ?? 1) > 1 ? ` · ×${candidate.scoreMultiplier}` : ''
  if (encoding.kind === 'binary') return `二进制 · ${encoding.byteOrder === 'little' ? '低位在前' : '高位在前'}${multiplier}`
  if (encoding.kind === 'packed-bcd') {
    return `BCD · ${encoding.byteOrder === 'little' ? '低位在前' : '高位在前'} · ${encoding.nibbleOrder === 'high-first' ? '高位数字在前' : '低位数字在前'}${multiplier}`
  }
  if (encoding.kind === 'decimal-digits') return `数字字节 · ${encoding.byteOrder === 'big' ? '正序' : '倒序'}${multiplier}`
  return `ASCII 数字${multiplier}`
}

interface NesRamTraceCapture {
  startedAt: number
  romSha256: string | null
  samples: NesRamTraceSample[]
  labels: NesRamTraceLabel[]
  durationMs: number
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = ''
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0')
  return hex
}

/**
 * 图标字体由浏览器直接从 jsDelivr 获取，避免把字体文件放进本站发布包；
 * 工具栏才会挂载，所以普通页面不会额外请求第三方资源。
 */
const FONT_AWESOME_BASE_CSS = 'https://cdn.jsdelivr.net/npm/@fortawesome/fontawesome-free@7.3.1/css/fontawesome.min.css'
const FONT_AWESOME_SOLID_CSS = 'https://cdn.jsdelivr.net/npm/@fortawesome/fontawesome-free@7.3.1/css/solid.min.css'
let fontAwesomePromise: Promise<boolean> | null = null

function loadExternalStylesheet(id: string, href: string): Promise<boolean> {
  const existing = document.getElementById(id) as HTMLLinkElement | null
  if (existing?.dataset.loadState === 'loaded') return Promise.resolve(true)
  if (existing?.dataset.loadState === 'failed') return Promise.resolve(false)

  const link = existing ?? document.createElement('link')
  if (!existing) {
    link.id = id
    link.rel = 'stylesheet'
    link.href = href
    link.dataset.loadState = 'loading'
  }

  return new Promise((resolve) => {
    let settled = false
    let timeout = 0
    const finish = (loaded: boolean) => {
      if (settled) return
      settled = true
      window.clearTimeout(timeout)
      link.removeEventListener('load', onLoad)
      link.removeEventListener('error', onError)
      link.dataset.loadState = loaded ? 'loaded' : 'failed'
      resolve(loaded)
    }
    const onLoad = () => finish(true)
    const onError = () => finish(false)
    link.addEventListener('load', onLoad)
    link.addEventListener('error', onError)
    timeout = window.setTimeout(() => finish(false), 10000)
    if (!existing) document.head.append(link)
  })
}

function withTimeout<T>(task: Promise<T>, fallback: T, ms: number): Promise<T> {
  return new Promise((resolve) => {
    let settled = false
    const timeout = window.setTimeout(() => {
      settled = true
      resolve(fallback)
    }, ms)
    task.then(
      (value) => {
        if (settled) return
        settled = true
        window.clearTimeout(timeout)
        resolve(value)
      },
      () => {
        if (settled) return
        settled = true
        window.clearTimeout(timeout)
        resolve(fallback)
      },
    )
  })
}

function ensureFontAwesome(): Promise<boolean> {
  if (typeof document === 'undefined') return Promise.resolve(false)
  if (fontAwesomePromise) return fontAwesomePromise

  fontAwesomePromise = (async () => {
    if (!document.getElementById('8bitgo-fontawesome-preconnect')) {
      const preconnect = document.createElement('link')
      preconnect.id = '8bitgo-fontawesome-preconnect'
      preconnect.rel = 'preconnect'
      preconnect.href = 'https://cdn.jsdelivr.net'
      preconnect.crossOrigin = 'anonymous'
      document.head.append(preconnect)
    }

    const stylesLoaded = await Promise.all([
      loadExternalStylesheet('8bitgo-fontawesome-base', FONT_AWESOME_BASE_CSS),
      loadExternalStylesheet('8bitgo-fontawesome-solid', FONT_AWESOME_SOLID_CSS),
    ])
    if (stylesLoaded.some((loaded) => !loaded) || !document.fonts?.load) return false

    try {
      // 等待真正的字形文件就绪，避免 CSS 到了但图标字体还没到时按钮短暂空白。
      const faces = await withTimeout(
        document.fonts.load('900 16px "Font Awesome 7 Free"', '\uf04c'),
        [],
        10000,
      )
      return faces.length > 0
    } catch {
      return false
    }
  })().catch(() => false)

  return fontAwesomePromise
}

type PlayerIconName =
  | 'pause'
  | 'play'
  | 'floppy-disk'
  | 'folder-open'
  | 'volume-xmark'
  | 'volume-high'
  | 'wand-magic-sparkles'
  | 'gamepad'
  | 'camera'
  | 'trophy'
  | 'stop'
  | 'circle'
  | 'ellipsis'

function PlayerIcon({ name, fallback, loaded }: { name: PlayerIconName; fallback: string; loaded: boolean }) {
  return loaded
    ? <i className={cx('fa-solid fa-fw', `fa-${name}`)} aria-hidden="true" />
    : <span aria-hidden="true">{fallback}</span>
}

/**
 * 能力可能晚于游戏画面就绪才上报（HTML5 存档桥就是这样）。
 *
 * 把“还没能力就不画工具栏”的判断留在一个**不使用 Hook 的外壳**里；Ready 组件一旦挂载，
 * 每次渲染都会完整执行同一组 Hook。以前直接在主组件中途 return，后面还有快捷键 useEffect，
 * caps 从空集合变成 saveState 时就会触发 React #310，整个播放器白屏。
 */
export function EmulatorTools(props: Props) {
  if (!props.handle || props.caps.size === 0) return null
  return <ReadyEmulatorTools {...props} handle={props.handle} />
}

type ReadyProps = Omit<Props, 'handle'> & { handle: RuntimeHandle }

function ReadyEmulatorTools({ handle, caps, droppedSaveRequest, onDroppedSaveFileHandled, gameName, gameSlug, catalogSlug,
  runtimeId, platform, nesRamTrace, dosSaveHint, screenLayout, stageRef, onRestart, saveRequest = 0,
  manualStateLoadBlocked = false, className }: ReadyProps) {
  const t = useT()
  const lang = useLang()
  const tt = t.player.tools
  const [fontAwesomeLoaded, setFontAwesomeLoaded] = useState(false)

  useEffect(() => {
    let mounted = true
    void ensureFontAwesome().then((loaded) => {
      if (mounted) setFontAwesomeLoaded(loaded)
    })
    return () => {
      mounted = false
    }
  }, [])

  /**
   * 可选的屏幕布局。**少于两个就等于没有** —— 只有一个取值的选择器没有意义，
   * 引擎自己建设置菜单时也是这么判的（`values.length <= 1` 直接不画那一行）。
   */
  const layoutValues = screenLayout?.values ?? []
  /**
   * 取值 → 中文名。查不到就原样返回核心给的英文（见 dualScreen.layoutToken 的理由）。
   * 写成一张显式表而不是 `tt['layout' + token]`：那种拼键取字符串在 TS 里要么得 any、
   * 要么得给 locale 加索引签名，两条都会把「文案键写错了」从编译错误降级成线上空白。
   */
  const layoutLabel = (value: string): string => {
    switch (layoutToken(value)) {
      case 'StackTop':
        return tt.layoutStackTop
      case 'StackBottom':
        return tt.layoutStackBottom
      case 'SideLeft':
        return tt.layoutSideLeft
      case 'SideRight':
        return tt.layoutSideRight
      case 'TopOnly':
        return tt.layoutTopOnly
      case 'BottomOnly':
        return tt.layoutBottomOnly
      case 'HybridTop':
        return tt.layoutHybridTop
      case 'HybridBottom':
        return tt.layoutHybridBottom
      case 'LargeTop':
        return tt.layoutLargeTop
      case 'LargeBottom':
        return tt.layoutLargeBottom
      case 'FlippedLargeTop':
        return tt.layoutFlippedLargeTop
      case 'FlippedLargeBottom':
        return tt.layoutFlippedLargeBottom
      case 'FlippedHybridTop':
        return tt.layoutFlippedHybridTop
      case 'FlippedHybridBottom':
        return tt.layoutFlippedHybridBottom
      case 'RotateLeft':
        return tt.layoutRotateLeft
      case 'RotateRight':
        return tt.layoutRotateRight
      case 'Rotate180':
        return tt.layoutRotate180
      default:
        return value
    }
  }
  const [paused, setPaused] = useState(false)
  const [volume, setVolume] = useState(handle?.volume ?? 1)
  const [muted, setMuted] = useState(false)
  const [panel, setPanel] = useState<'volume' | 'gamepad' | 'gbaVideo' | 'fsSave' | 'fsLoad' | 'nesRamTrace' | 'nesLeaderboard' | null>(null)
  /**
   * handle 走 ref 给快捷键那个 effect 用。
   *
   * 那个 effect 的依赖列表里**没有** handle（下面有 eslint-disable），
   * 直接在回调里引用会把挂载那一刻的 handle 闭包捕获死 —— 换游戏之后
   * 「引擎开着弹窗吗」问的还是上一局那个引擎。
   */
  const handleRef = useRef(handle)
  handleRef.current = handle
  /** 存档面板（三张卡：云端 / 这个浏览器 / 文件）。见 SaveLoadModal.tsx */
  const [saveModal, setSaveModal] = useState(false)
  const seenSaveRequest = useRef(saveRequest)
  /** DOS「固化存档」正在飞：按钮压住，别让连点把 lastPush 判断搞反（见 doFsSave） */
  /** 正在存 / 正在读。防连点用，见 doSave 里的注释 */
  const [saving, setSaving] = useState(false)
  /** state 更新要等下一次渲染；ref 才能挡住同一事件循环里连着进来的两次快捷键。 */
  const saveBusyRef = useRef(false)
  /** 云端读档 / 文件解码期间房间状态可能变化；异步完成后仍要重新检查。 */
  const manualStateLoadBlockedRef = useRef(manualStateLoadBlocked)
  manualStateLoadBlockedRef.current = manualStateLoadBlocked
  const [fsSaving, setFsSaving] = useState(false)
  /** 刚导入过一份存档，面板上要把「重开这一局」那个按钮亮出来 */
  const [fsImported, setFsImported] = useState(false)
  const fsFileRef = useRef<HTMLInputElement | null>(null)
  /**
   * 读档面板自己的那个 <input type=file>。
   * ⚠️ 不能和上面那个共用：两个面板互斥渲染，panel === 'fsLoad' 时 💾 面板整块不在 DOM 里，
   * fsFileRef.current 是 null —— 共用的结果是点「从文件读档」什么都不会发生。
   */
  const fsLoadFileRef = useRef<HTMLInputElement | null>(null)
  /**
   * 移动端：次要按钮（音量 / 手柄 / 另存 / 截屏 / 录像）收进「⋯」里。
   * 桌面端这个 state 不起作用 —— 那一组在 sm: 断点上无条件常驻（见 return 里的 secondaryCls）。
   */
  const [more, setMore] = useState(false)
  const [msg, setMsg] = useState('')
  const [pads, setPads] = useState<string[]>([])
  /** 鼠标上下反转（DOS 射击游戏）。初值从句柄读，之后本地维护 —— 和音量一样的做法 */
  const [mouseInv, setMouseInv] = useState(Boolean(handle?.mouseInverted))
  /** DOS 鼠标速度按游戏记忆；0.5 是上游算法的 1×，不是 50% 速度。 */
  const [mouseSensitivity, setMouseSensitivity] = useState(
    handle.mouseSensitivity ?? DOS_MOUSE_SENSITIVITY_DEFAULT,
  )
  /** GBA 画质只在运行时真正提供切换方法时使用；其它平台永远不画这个入口。 */
  const [gbaVideoMode, setGbaVideoMode] = useState<GbaVideoMode>(handle.gbaVideoMode ?? 'pixel')
  const [recording, setRecording] = useState(false)
  const [elapsed, setElapsed] = useState(0)
  const recRef = useRef<Recorder | null>(null)
  const remoteRecordingRef = useRef(false)
  const remoteRecordStartedAt = useRef(0)
  const recordStartPending = useRef(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const msgTimer = useRef(0)
  /** 现有存档的落点和时间，用来在读档按钮上显示「云端 · 3 分钟前」 */
  const [archived, setArchived] = useState<{ where: SaveWhere; updatedAt: number; pending?: boolean } | null>(null)
  /**
   * 上一次「保存进度」空手而归（玩家还没在游戏里存盘）。
   * 这个状态只用来把说明面板里的第 ① 步标红 —— toast 4 秒就没了，
   * 而这恰恰是玩家最需要盯着看的一句。
   */
  const [fsSaveFailed, setFsSaveFailed] = useState(false)
  const [nesRamTraceActive, setNesRamTraceActive] = useState(false)
  const [nesRamTraceStarting, setNesRamTraceStarting] = useState(false)
  const [nesRamTraceScore, setNesRamTraceScore] = useState('')
  const [nesRamTraceSlug, setNesRamTraceSlug] = useState(catalogSlug ?? '')
  const [nesRamTraceCounts, setNesRamTraceCounts] = useState({ samples: 0, labels: 0 })
  const [nesRamTraceDownloaded, setNesRamTraceDownloaded] = useState(false)
  const [nesRamTraceAnalysis, setNesRamTraceAnalysis] = useState<NesRamTraceAnalysis | null>(null)
  const [nesRamTraceSelectedCandidateKey, setNesRamTraceSelectedCandidateKey] = useState('')
  const nesRamTraceRef = useRef<NesRamTraceCapture | null>(null)
  const nesRamTraceTimerRef = useRef<number | null>(null)
  const nesRamTraceAvailable = Boolean(nesRamTrace && runtimeId === 'emulatorjs' && handle.readSystemRam)
  const nesRamTraceAvailableRef = useRef(nesRamTraceAvailable)
  nesRamTraceAvailableRef.current = nesRamTraceAvailable
  const nesLeaderboardEnabled = Boolean(
    platform === 'nes' && runtimeId === 'emulatorjs' && catalogSlug &&
    handle.readNesScore && handle.readNesRomSha256,
  )
  const [nesLeaderboardRomHash, setNesLeaderboardRomHash] = useState<string | null>(null)
  const [nesLeaderboardScore, setNesLeaderboardScore] = useState<string | null>(null)
  const [nesLeaderboardData, setNesLeaderboardData] = useState<NesLeaderboardResult | null>(null)
  const [nesLeaderboardLoading, setNesLeaderboardLoading] = useState(false)
  const [nesLeaderboardSubmitting, setNesLeaderboardSubmitting] = useState(false)
  const [nesLeaderboardError, setNesLeaderboardError] = useState('')
  const [nesLeaderboardNotice, setNesLeaderboardNotice] = useState('')

  // 存档归档需要「哪个引擎 + 哪个游戏」两个坐标；缺一个就只能走文件导入导出。
  // ⚠️ 必须过 asSaveRuntime 白名单，不能直接把 RuntimeId 断言成 SaveRuntime ——
  // HTML5 只有页面明确接入存档桥之后才会上报 saveState；普通第三方页面仍然没有按钮。
  // liveview（在看别人直播，没有自己的机器状态）绝不能混进来，否则会发一个注定 400 的查询。
  const saveRuntime = asSaveRuntime(runtimeId)
  const remoteOnly = handle.saveMode === 'remote'
  const archiveSlot = handle.saveSlot ?? 0
  const isWindowsGuestSave = handle.saveMetadata?.format === 'windows-game-directory-changes'
  const archiveGameKey = handle.saveArchiveKey ?? gameSlug
  const archivable = Boolean(!remoteOnly && saveRuntime && archiveGameKey && caps.has('saveState'))
  const hasArchivedSlot = Boolean(
    saveRuntime && archiveGameKey && ((!remoteOnly && caps.has('saveState')) || caps.has('fsFile')),
  )
  const toCloud = cloudSavesEnabled()

  /** 存档文件没有应用层体积上限；只拒绝空文件和无法安全表示大小的异常输入。 */
  const assertImportFileSize = (file: File) => {
    if (!Number.isSafeInteger(file.size) || file.size <= 0) {
      throw new Error('存档文件为空或大小无效')
    }
    // EKA2L1 会同时展开归档和回滚副本，先用文件元信息挡住异常大包，避免手机 OOM。
    if (handle.saveMetadata?.format === 'eka2l1-game-files-v1' && file.size > EKA2L1_SAVE_MAX_BYTES + SAVE_HEADER_MAX_BYTES) {
      throw new Error('EKA2L1 存档超过 64 MiB 安全上限')
    }
  }

  const say = useCallback((text: string) => {
    setMsg(text)
    window.clearTimeout(msgTimer.current)
    msgTimer.current = window.setTimeout(() => setMsg(''), 4000)
  }, [])

  const clearNesRamTraceTimer = () => {
    if (nesRamTraceTimerRef.current !== null) window.clearInterval(nesRamTraceTimerRef.current)
    nesRamTraceTimerRef.current = null
  }

  const captureNesRamSnapshot = (): number | null => {
    const capture = nesRamTraceRef.current
    const ram = handle.readSystemRam?.()
    if (!capture || !ram || ram.length < 1 || ram.length > NES_RAM_TRACE_MAX_BYTES) return null
    const atMs = Math.max(0, Math.round(performance.now() - capture.startedAt))
    capture.samples.push({ atMs, ramHex: bytesToHex(ram) })
    return capture.samples.length - 1
  }

  const refreshNesRamTraceAnalysis = (capture: NesRamTraceCapture) => {
    const result = analyzeNesRamTrace(capture.labels, capture.samples)
    const exactCandidates = result.candidates.filter((candidate) => candidate.matchedLabels === candidate.totalLabels)
    setNesRamTraceAnalysis(result)
    setNesRamTraceSelectedCandidateKey((current) => (
      exactCandidates.some((candidate) => nesRamTraceCandidateKey(candidate) === current)
        ? current
        : exactCandidates[0] ? nesRamTraceCandidateKey(exactCandidates[0]) : ''
    ))
  }

  const finishNesRamTrace = (automatic = false) => {
    clearNesRamTraceTimer()
    setNesRamTraceActive(false)
    const capture = nesRamTraceRef.current
    if (capture) {
      capture.durationMs = Math.min(NES_RAM_TRACE_DURATION_MS, Math.max(0, Math.round(performance.now() - capture.startedAt)))
      setNesRamTraceCounts({ samples: capture.samples.length, labels: capture.labels.length })
      if (capture.labels.length) refreshNesRamTraceAnalysis(capture)
    }
    if (automatic) say(tt.nesRamTraceDone)
  }

  const startNesRamTrace = async () => {
    if (!nesRamTraceAvailable || nesRamTraceStarting || nesRamTraceActive ||
        (nesRamTraceRef.current?.samples.length && !nesRamTraceDownloaded)) return
    setNesRamTraceStarting(true)
    try {
      // ROM 指纹只在用户显式启动采样时计算，不给普通玩家增加开局读盘或哈希开销。
      const romSha256 = await handle.readNesRomSha256?.(true).catch(() => null) ?? null
      if (handleRef.current !== handle || !nesRamTraceAvailableRef.current) return
      const capture: NesRamTraceCapture = {
        startedAt: performance.now(),
        romSha256,
        samples: [],
        labels: [],
        durationMs: 0,
      }
      nesRamTraceRef.current = capture
      setNesRamTraceDownloaded(false)
      setNesRamTraceAnalysis(null)
      setNesRamTraceSelectedCandidateKey('')
      if (captureNesRamSnapshot() === null) {
        nesRamTraceRef.current = null
        say(tt.nesRamTraceReadFail)
        return
      }
      const initialScore = nesRamTraceScore.trim()
      if (initialScore) capture.labels.push({ atMs: capture.samples[0].atMs, score: initialScore, sampleIndex: 0 })
      refreshNesRamTraceAnalysis(capture)
      setNesRamTraceCounts({ samples: 1, labels: capture.labels.length })
      setNesRamTraceActive(true)
      nesRamTraceTimerRef.current = window.setInterval(() => {
        const current = nesRamTraceRef.current
        if (!current) return finishNesRamTrace()
        const elapsed = performance.now() - current.startedAt
        const ramBytes = (current.samples[0]?.ramHex.length ?? 0) / 2
        const capturedBytes = current.samples.length * ramBytes
        if (elapsed >= NES_RAM_TRACE_DURATION_MS || capturedBytes >= NES_RAM_TRACE_MAX_CAPTURE_BYTES) {
          return finishNesRamTrace(true)
        }
        if (captureNesRamSnapshot() !== null) {
          if (current.samples.length % 4 === 0) {
            setNesRamTraceCounts({ samples: current.samples.length, labels: current.labels.length })
          }
          const scoreAnchors = new Set(current.labels.map((label) =>
            label.score.trim().replace(/[\s,._]/g, '').replace(/^0+(?=\d)/, ''),
          ))
          if (scoreAnchors.size === 1 && current.samples.length % NES_RAM_TRACE_ANALYSIS_INTERVAL === 0) {
            refreshNesRamTraceAnalysis(current)
          }
        }
      }, NES_RAM_TRACE_INTERVAL_MS)
    } catch {
      say(tt.nesRamTraceReadFail)
    } finally {
      setNesRamTraceStarting(false)
    }
  }

  const markNesRamTraceScore = () => {
    const capture = nesRamTraceRef.current
    const score = nesRamTraceScore.trim()
    if (!capture || !score) return
    if (capture.labels.length >= NES_RAM_TRACE_MAX_LABELS) {
      say(tt.nesRamTraceLabelLimit)
      return
    }
    const sampleIndex = captureNesRamSnapshot()
    if (sampleIndex === null) {
      say(tt.nesRamTraceReadFail)
      return
    }
    capture.labels.push({ atMs: capture.samples[sampleIndex].atMs, score, sampleIndex })
    capture.durationMs = Math.max(capture.durationMs, capture.samples[sampleIndex].atMs)
    setNesRamTraceDownloaded(false)
    refreshNesRamTraceAnalysis(capture)
    setNesRamTraceCounts({ samples: capture.samples.length, labels: capture.labels.length })
    setNesRamTraceScore('')
  }

  const downloadNesRamTrace = () => {
    const capture = nesRamTraceRef.current
    if (!capture || !capture.samples.length) return
    const selectedCandidate = nesRamTraceAnalysis?.candidates.find((candidate) => (
      candidate.matchedLabels === candidate.totalLabels && nesRamTraceCandidateKey(candidate) === nesRamTraceSelectedCandidateKey
    ))
    const payload = {
      schema: '8bitgo.nes-ram-trace.v1',
      createdAt: new Date().toISOString(),
      gameName,
      catalogSlug: nesRamTraceSlug.trim() || null,
      runtime: 'emulatorjs',
      platform: 'nes',
      core: 'fceumm',
      romSha256: capture.romSha256,
      ramBytes: capture.samples[0].ramHex.length / 2,
      sampleIntervalMs: NES_RAM_TRACE_INTERVAL_MS,
      durationMs: capture.durationMs,
      labels: capture.labels,
      samples: capture.samples,
      candidateScan: nesRamTraceAnalysis ?? analyzeNesRamTrace(capture.labels, capture.samples),
      selectedCandidateKey: selectedCandidate ? nesRamTraceCandidateKey(selectedCandidate) : null,
    }
    downloadBlob(new Blob([JSON.stringify(payload)], { type: 'application/json' }), mediaFileName(gameName, 'nes-ram-trace.json'))
    // 下载后保留快照以便补记；只有再次下载最新版本，才能开始新一轮覆盖它。
    setNesRamTraceDownloaded(true)
  }

  const submitCurrentNesScore = async () => {
    if (!catalogSlug || !nesLeaderboardRomHash || !nesLeaderboardScore || !nesLeaderboardData?.supported || nesLeaderboardSubmitting) return
    if (!getToken()) {
      setNesLeaderboardError(tt.nesLeaderboardLogin)
      openAuthModal()
      return
    }
    setNesLeaderboardError('')
    setNesLeaderboardNotice('')
    setNesLeaderboardSubmitting(true)
    try {
      const result = await submitNesScore(catalogSlug, nesLeaderboardRomHash, nesLeaderboardScore)
      setNesLeaderboardData(result)
      setNesLeaderboardNotice(tt.nesLeaderboardSubmitted)
    } catch (error) {
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
        setNesLeaderboardError(tt.nesLeaderboardLogin)
        openAuthModal()
      } else {
        setNesLeaderboardError(error instanceof ApiError && error.status === 429
          ? tt.nesLeaderboardRateLimited
          : error instanceof ApiError && error.status === 409
            ? tt.nesLeaderboardUnsupported
            : tt.nesLeaderboardUnavailable)
      }
    } finally {
      setNesLeaderboardSubmitting(false)
    }
  }

  useEffect(() => {
    if (panel !== 'nesLeaderboard' || !nesLeaderboardEnabled || !catalogSlug) return
    const controller = new AbortController()
    let active = true
    setNesLeaderboardRomHash(null)
    setNesLeaderboardData(null)
    setNesLeaderboardError('')
    setNesLeaderboardNotice('')
    setNesLeaderboardLoading(true)
    const refreshScore = () => setNesLeaderboardScore(handle.readNesScore?.() ?? null)
    refreshScore()
    const timer = window.setInterval(refreshScore, 1000)
    void (async () => {
      const hash = await handle.readNesRomSha256?.() ?? null
      if (!active) return
      setNesLeaderboardRomHash(hash)
      if (!hash) {
        setNesLeaderboardError(tt.nesLeaderboardUnsupported)
        setNesLeaderboardLoading(false)
        return
      }
      if (!nesLeaderboardApiAvailable()) {
        setNesLeaderboardError(tt.nesLeaderboardUnavailable)
        setNesLeaderboardLoading(false)
        return
      }
      const result = await fetchNesLeaderboard(catalogSlug, hash, controller.signal)
      if (active) setNesLeaderboardData(result)
    })().catch((error) => {
      if (active && !controller.signal.aborted) {
        setNesLeaderboardError(error instanceof ApiError && error.status === 429
          ? tt.nesLeaderboardRateLimited
          : tt.nesLeaderboardUnavailable)
      }
    }).finally(() => {
      if (active) setNesLeaderboardLoading(false)
    })
    return () => {
      active = false
      controller.abort()
      window.clearInterval(timer)
    }
  }, [panel, handle, catalogSlug, nesLeaderboardEnabled, tt.nesLeaderboardUnavailable, tt.nesLeaderboardUnsupported, tt.nesLeaderboardRateLimited])

  // 换游戏 / 卸载时把状态清干净，别让上一局的「暂停中」留在界面上
  useEffect(() => {
    setPaused(false)
    setPanel(null)
    setMore(false)
    setMsg('')
    setFsSaveFailed(false)
    setMuted(false)
    setVolume(handle?.volume ?? 1)
    setMouseInv(Boolean(handle?.mouseInverted))
    setMouseSensitivity(handle.mouseSensitivity ?? DOS_MOUSE_SENSITIVITY_DEFAULT)
    setGbaVideoMode(handle.gbaVideoMode ?? 'pixel')
    setNesRamTraceActive(false)
    setNesRamTraceStarting(false)
    setNesRamTraceDownloaded(false)
    setNesRamTraceAnalysis(null)
    setNesRamTraceSelectedCandidateKey('')
    setNesRamTraceCounts({ samples: 0, labels: 0 })
    return () => {
      clearNesRamTraceTimer()
      nesRamTraceRef.current = null
      recRef.current?.cancel()
      recRef.current = null
      if (remoteRecordingRef.current) {
        const stopping = handle?.stopRemoteRecording?.()
        if (stopping) void stopping.catch(() => {})
      }
      remoteRecordingRef.current = false
      recordStartPending.current = false
      setRecording(false)
      window.clearTimeout(msgTimer.current)
    }
  }, [handle])

  useEffect(() => {
    setNesRamTraceSlug(catalogSlug ?? '')
  }, [catalogSlug])

  useEffect(() => {
    if (nesRamTraceAvailable) return
    clearNesRamTraceTimer()
    nesRamTraceRef.current = null
    setNesRamTraceActive(false)
    setNesRamTraceStarting(false)
    setNesRamTraceDownloaded(false)
    setNesRamTraceAnalysis(null)
    setNesRamTraceSelectedCandidateKey('')
    setNesRamTraceCounts({ samples: 0, labels: 0 })
  }, [nesRamTraceAvailable])

  useEffect(() => {
    // 采样页主工作区在右侧；开局后自动展开，免得还要从工具栏找入口。
    if (nesRamTraceAvailable) setPanel('nesRamTrace')
  }, [nesRamTraceAvailable, handle])

  // 进游戏时问一次「这个游戏有没有存档」，读档按钮上要显示
  useEffect(() => {
    let alive = true
    setArchived(null)
    if (!hasArchivedSlot || !saveRuntime || !archiveGameKey) return
    void saveInfo(saveRuntime, archiveGameKey, archiveSlot).then((info) => {
      if (alive && info) setArchived({ where: info.where, updatedAt: info.updatedAt, pending: info.pending })
    })
    return () => {
      alive = false
    }
  }, [hasArchivedSlot, saveRuntime, archiveGameKey, archiveSlot, handle])

  /*
    手柄面板开着的时候才轮询，平时不占 CPU。

    ⚠️ 不能只读外层的 navigator.getGamepads()。手柄对每个文档是**分别**可见的
    （规范里的 [[hasGamepadGesture]]：玩家按下手柄按键那一刻，只有当时有焦点的文档
    才拿得到手柄）。EmulatorJS 这类跑在 iframe 里的运行时，我们开局后会把焦点交给
    iframe（见 frameFocus.ts）—— 于是手柄只对 iframe 可见，外层这边读到的是空的。
    照那样显示，就会出现「手柄明明能操作游戏，面板却说没检测到」。
    所以两边取**并集**：运行时那侧报上来的（handle.gamepads）加外层自己看到的。
  */
  useEffect(() => {
    if (panel !== 'gamepad') return
    const scan = () => {
      const outer = navigator.getGamepads ? navigator.getGamepads() : []
      const ids = new Set<string>(handle?.gamepads?.() ?? [])
      for (const pad of Array.from(outer)) if (pad?.connected) ids.add(pad.id)
      setPads([...ids])
    }
    scan()
    const timer = window.setInterval(scan, 1000)
    return () => window.clearInterval(timer)
  }, [panel, handle])

  /*
    面板一关就把焦点还给运行时。玩家点 🎮 那一下焦点就落到了外层的按钮上，
    iframe 里的引擎从这一刻起收不到键盘、也读不到手柄 —— 关面板正是还回去的时机。
  */
  /**
   * 点完把焦点还给运行时。
   *
   * ⚠️ **不开面板的按钮全都要走这个。** 下面那个 `prevPanel` 的 effect 只覆盖了
   * 「面板从开到关」那一下，而 ⏸ / 📷 / ⏺ / ⋯ 这几颗**根本不开面板** ——
   * 点完焦点就停在外层 `<button>` 上，而引擎跑在 iframe 里，从这一刻起收不到 keydown、
   * iframe 侧的 `getGamepads()` 也全是 null（见 frameFocus.ts 的文件头，当时只修了面板那一半）。
   *
   * 街机上这个 bug 特别难看：Start 正好是 `Enter`，而 `Enter` 又是 `<button>` 的激活键 ——
   * 玩家打完一局按 Start 想再来，实际是**又截了一张图**，游戏一点反应都没有。
   */
  const refocus = (fn: () => void) => () => {
    fn()
    handle?.focus?.()
  }

  const prevPanel = useRef(panel)
  useEffect(() => {
    const was = prevPanel.current
    prevPanel.current = panel
    // 只在「开着 → 关上」那一下还，不是每次 render 都抢一把：
    // 播放器自己也在开局时给过一次，重复抢焦点会把玩家正在用的别的控件顶掉
    if (panel === null && was !== null) handle?.focus?.()
  }, [panel, handle])

  // 录像计时（同时也是 60 秒上限的进度显示）
  useEffect(() => {
    if (!recording) return
    const timer = window.setInterval(() => {
      const current = recRef.current?.elapsed() ?? (remoteRecordingRef.current ? performance.now() - remoteRecordStartedAt.current : 0)
      setElapsed(current)
      if (current >= MAX_RECORD_MS) void finishRecording(tt.recAuto)
    }, 200)
    return () => window.clearInterval(timer)
  }, [recording, tt.recAuto])

  const applyVolume = (v: number, mute: boolean) => {
    setVolume(v)
    setMuted(mute)
    handle.setVolume?.(mute ? 0 : v)
  }

  const applyMouseSensitivity = (value: number) => {
    setMouseSensitivity(value)
    handle.setMouseSensitivity?.(value)
  }

  const togglePause = () => {
    const next = !paused
    setPaused(next)
    handle.setPaused?.(next)
  }

  const whereLabel = (w: SaveWhere, pending?: boolean) =>
    w === 'cloud' ? tt.whereCloud : pending ? tt.whereLocalPending : tt.whereLocal

  /**
   * 存到哪儿了，用同一套话说清楚 —— 玩家最关心的就是「换台电脑还在不在」。
   *
   * cloudError 有值 = 玩家是登录状态、本该进云端，但云端那一路失败了。
   * 这句必须说出来：只回一句「已存在这个浏览器里」的话，一个已登录的玩家
   * 会以为存档跟着账号走了，而撞上配额或者令牌过期之后其实一直没有。
   */
  const sayStored = (where: SaveWhere, cloudError?: string, blocked?: string) => {
    setArchived({ where, updatedAt: Date.now(), pending: Boolean(cloudError) })
    /*
      NDS（melonDS）即时状态约 19.7MB，超过云端单份 10MB：进度其实已安全落在本机，
      以前却把内部代码原样拼成「同步失败（too-large）」，玩家读成「存不了档」
      （2026-12-09《宝可梦 魂银》西语玩家反馈）。说清楚只是没上云。
    */
    if (blocked === 'too-large') {
      say(fmt(tt.saveCloudTooLarge, { max: cloudSaveLimitLabel() }))
      return
    }
    if (cloudError) {
      say(fmt(tt.saveCloudFailed, { msg: cloudError }))
      return
    }
    say(where === 'cloud' ? tt.saveCloudOk : tt.saveLocalOk)
  }

  /**
   * 存档（内存快照式的引擎）。
   * 登录了进云端跟着账号走；没登录就落在这个浏览器里，随时能再导出成文件。
   */
  const doSave = async (target: SaveTarget) => {
    /*
      ⚠️ 防连点不是体验问题，是**丢档**问题的上游。
      N64 / PSX 的快照推云端要好几秒，玩家看不到反馈就会再按一次；而快捷键那条路
      （F2 / Shift+F2，hotkeyBridge 只挡了 e.repeat）两次独立按键会开两条并发的 pushSave。
      并发本身已经在 services/saves.ts 里排队了，但让玩家多存一份没用的、还要多等一轮，
      没有任何好处。SaveLoadModal 早就声明了 busy 这个 prop，只是一直没人传 —— 现在传上了。
    */
    if (saveBusyRef.current) return
    saveBusyRef.current = true
    setSaving(true)
    setPanel(null)
    /*
      ⚠️ 弹窗也要关，和 loadFrom 对齐。
      不关的话，唯一的反馈 say() 画在工具栏上、被弹窗那层 `inset-0 bg-black/50` 的遮罩
      整个盖住 —— 而 N64 / PSX 的快照推云端要好几秒，这几秒里面板一动不动、没有任何提示。
      玩家判定「没反应」就会连点，于是对同一个档位并发好几次 saveState + pushSave，
      最终落盘的可能是较早那一份。
    */
    setSaveModal(false)
    try {
      const blob = await handle.saveState?.()
      if (handle.saveMode === 'remote') {
        say(tt.saveRemote)
        return
      }
      if (!blob) {
        say(tt.saveFail)
        return
      }
      // 「下载」不是存到哪儿，是不存、直接给他文件
      if (target === 'download') {
        handle.setCloudAutoSaveMode?.(false)
        const downloadable = saveRuntime && archiveGameKey
          ? await encodeSaveArchiveBlob(
              blob,
              { runtime: saveRuntime, gameSlug: archiveGameKey, slot: archiveSlot },
              handle.saveMetadata,
            )
          : blob
        downloadBlob(downloadable, mediaFileName(gameName, handle.saveExt ?? 'state'))
        say(tt.saveOk)
        return
      }
      const bytes = new Uint8Array(await blob.arrayBuffer())
      if (archivable && saveRuntime && archiveGameKey) {
        const r = await pushSave(
          saveRuntime,
          archiveGameKey,
          bytes,
          archiveSlot,
          target,
          handle.saveMetadata,
        )
        // 接入自动快照协议的 HTML5 页面监测自己的 IDBFS；只有玩家明确选过云端后才开自动同步。
        // 手动上传成功或进入待补传队列后，用刚导出的这份存档作为去重基线，避免重复写云端。
        if (target === 'local') {
          handle.setCloudAutoSaveMode?.(false)
        } else if (target === 'cloud') {
          const canContinue = Boolean(r.where === 'cloud' || (r.where === 'local' && r.cloudFailed && !r.blocked))
          handle.setCloudAutoSaveMode?.(canContinue, Boolean(r.blocked || !canContinue), canContinue)
        }
        if (r.ok && r.where) {
          sayStored(r.where, r.cloudFailed ? r.error : undefined, r.blocked)
          return
        }
        // 云端和浏览器都写不进去（超配额、太大、无痕模式）：
        // 退回下载成文件，总之不能让玩家的进度就这么没了
        // 只有走到兜底下载时才编码容器；平时上传成功不需要额外复制和校验一份大型快照。
        const downloadable = await encodeSaveArchiveBlob(
          blob,
          { runtime: saveRuntime, gameSlug: archiveGameKey, slot: archiveSlot },
          handle.saveMetadata,
        )
        downloadBlob(downloadable, mediaFileName(gameName, handle.saveExt ?? 'state'))
        say(fmt(tt.saveFellBack, { msg: r.error ?? '' }))
        return
      }
      downloadBlob(blob, mediaFileName(gameName, handle.saveExt ?? 'state'))
      say(tt.saveOk)
    } catch (e) {
      say(e instanceof Error && e.message ? e.message : tt.saveFail)
    } finally {
      saveBusyRef.current = false
      setSaving(false)
    }
  }

  /**
   * 外层播放器也能请求打开存档入口。远程云游戏没有可下载的文件与读档卡，直接发服务器存档；
   * 普通模拟器才打开三落点面板。把这段放在 doSave 后面，保证调用的是本次渲染的句柄。
   */
  useEffect(() => {
    if (saveRequest === seenSaveRequest.current) return
    seenSaveRequest.current = saveRequest
    if (!caps.has('saveState')) return
    if (remoteOnly) void doSave('local')
    else setSaveModal(true)
    // doSave 每次渲染都会重建，但触发条件只该是外层计数变化；seenSaveRequest 负责去重。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saveRequest, caps, remoteOnly])

  /** DOS 存档的文件名。扩展名自定，重要的是让人一眼看出这是哪款游戏的存档 */
  const dosSaveFileName = () => mediaFileName(gameName, 'dossave')

  const wrapFileSave = async (bytes: Uint8Array): Promise<Uint8Array> => {
    if (!saveRuntime || !archiveGameKey) return bytes
    return encodeSaveArchive(
      bytes,
      { runtime: saveRuntime, gameSlug: archiveGameKey, slot: archiveSlot },
      handle.saveMetadata,
    )
  }

  /**
   * 导出成文件 —— 没有云端时这是玩家唯一能把进度带走的办法。
   * 存储失败也照样给文件（见 adapters/jsdos.ts 的 fsExport）。
   */
  const doFsExport = async () => {
    if (fsSaving) return
    setFsSaving(true)
    try {
      const r = await handle.fsExport?.()
      if (!r?.ok || !r.blob) {
        if (!r || r.reason === 'nothing') {
          setFsSaveFailed(true)
          setPanel('fsSave')
          say(tt.fsSaveNothing)
          return
        }
        say(r.error ? fmt(tt.fsSaveFailed, { msg: r.error }) : tt.saveFail)
        return
      }
      const bytes = new Uint8Array(await r.blob.arrayBuffer())
      const archive = await wrapFileSave(bytes)
      downloadBlob(new Blob([archive as BlobPart], { type: 'application/octet-stream' }), dosSaveFileName())
      setFsSaveFailed(false)
      say(tt.saveOk)
    } catch (e) {
      say(e instanceof Error && e.message ? e.message : tt.saveFail)
    } finally {
      setFsSaving(false)
    }
  }

  /**
   * 读档 —— **重开这一局**。
   *
   * DOS 没有「把一份快照灌回正在跑的机器」这种操作：js-dos 存的是盘上被改过的文件，
   * 而它只在**开机时**调一次 fsChanges.pull。所以读档只能是「重来一局，让引擎开机时
   * 把存档装回盘上」，然后玩家在游戏自己的读档菜单里接着玩。
   *
   * 播放器给了 onRestart 就原地重开（拆掉引擎、换一个新的 session 号再挂一次，
   * 页面不刷新、云端 ROM 也走缓存）；没给（联机 / 云游戏 / 看直播）就退回整页刷新，
   * 这也是这颗按钮从前唯一的行为。
   */
  const restartNow = () => {
    if (manualStateLoadBlockedRef.current) {
      say(tt.stateLoadMultiplayerBlocked)
      return
    }
    setPanel(null)
    setFsImported(false)
    if (onRestart) onRestart()
    else window.location.reload()
  }

  /**
   * 从文件导入。
   *
   * ⚠️ js-dos 只在**开机时**调一次 fsChanges.pull，所以写完不会立刻生效。
   * 这里必须把「要重开这一局」说出来，否则玩家会以为已经读上了、接着玩下去，
   * 然后在下一次存档时把刚导入的那份覆盖掉。
   */
  const doFsImport = async (file: File | null | undefined, andRestart = false) => {
    if (!file || fsSaving || (andRestart && manualStateLoadBlockedRef.current)) return
    setFsSaving(true)
    try {
      assertImportFileSize(file)
      const decoded = await decodeSaveArchiveBlob(
        file,
        saveRuntime && archiveGameKey
          ? { runtime: saveRuntime, gameSlug: archiveGameKey, slot: archiveSlot }
          : undefined,
        handle.saveMetadata,
      )
      if (andRestart && manualStateLoadBlockedRef.current) {
        say(tt.stateLoadMultiplayerBlocked)
        return
      }
      const r = await handle.fsImport?.(decoded.payload)
      if (!r?.ok) {
        say(fmt(tt.fsImportFailed, { msg: r?.error ?? '' }))
        return
      }
      /*
        「从文件读档」那一路是一次完整的读档动作，导完就该直接重开 ——
        中间再拦一步「现在重开吗？」是多问的：玩家点的是读档，不是「把文件放进存储里」。
        💾 面板里那颗「从文件导入」仍然只导不重开（那儿的语境是管理存档文件）。

        ⚠️ 这一支**不报成功**：重开会把整条工具栏卸掉（status 变成 loading，
        EmulatorTools 就不渲染了），toast 连一帧都显示不出来。真正的反馈是画面重开本身；
        失败那条路不重开，所以那句提示照常看得见。
      */
      if (andRestart) {
        restartNow()
        return
      }
      setFsImported(true)
      setPanel('fsSave')
      say(fmt(tt.fsImportOk, { where: whereLabel(r.where ?? effectiveSaveTarget()) }))
    } catch (e) {
      say(fmt(tt.fsImportFailed, { msg: e instanceof Error ? e.message : String(e) }))
    } finally {
      setFsSaving(false)
    }
  }

  useEffect(() => {
    if (!droppedSaveRequest) return
    const { id, file } = droppedSaveRequest
    const finish = () => onDroppedSaveFileHandled?.(id)

    if (manualStateLoadBlockedRef.current) {
      say(tt.stateLoadMultiplayerBlocked)
      finish()
      return
    }

    // DOS 的磁盘文件要先写回游戏盘再重开；快照式运行时则能直接把状态交给核心。
    const isDosSave = file.name.toLowerCase().endsWith('.dossave')
    if (handle.fsImport && (isDosSave || !handle.loadState)) {
      void doFsImport(file, true).finally(finish)
      return
    }
    if (handle.loadState) {
      void doLoadFile(file).finally(finish)
      return
    }

    finish()
    // 这是播放器送来的一次性事件；只在 request 变化时消费，避免工具栏的状态更新重放文件。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [droppedSaveRequest])

  /**
   * 保存进度（DOS）。
   * 和上面不是一回事：它固化的是**盘上被改过的文件**，
   * 所以玩家必须先在游戏里用游戏自己的存档功能存过盘，这里才有东西可存。
   *
   * ⚠️ 这一步只在玩家看过说明面板、点了「我已经在游戏里存过盘了」之后才执行 ——
   * 直接点按钮就存的老行为，最常见的结局是存下一个空包，玩家却以为进度已经保住了。
   */
  const doFsSave = async () => {
    try {
      const r = await handle.fsSave?.()
      if (!r?.ok) {
        // reason 'nothing' = 盘上没有新写出的文件，游戏里还没存过。面板留着并把
        // 第 ① 步标红，比一条 4 秒就消失的 toast 更能让人看懂下一步要做什么。
        if (!r || r.reason === 'nothing') {
          setFsSaveFailed(true)
          setPanel('fsSave')
          say(tt.fsSaveNothing)
          return
        }
        /*
          'failed' = 引擎或者两边的存储都没成功。这是真的错误，不该让玩家
          去游戏里反复存盘 —— 那不是他的问题。

          ⚠️ 只要还拿得到字节，就**退回下载成文件**，和快照引擎那条路（doSave）对齐。
          以前这里只说一句「保存进度失败」，而那一包正是玩家进度在这个世界上
          唯一的副本（无痕模式、超配额、令牌过期都会走到这里）—— 说完就丢掉了。
        */
        if (r?.bytes?.length) {
          const archive = await wrapFileSave(r.bytes)
          downloadBlob(new Blob([archive as BlobPart], { type: 'application/octet-stream' }), dosSaveFileName())
          say(fmt(tt.saveFellBack, { msg: r.error ?? '' }))
          return
        }
        say(r.error ? fmt(tt.fsSaveFailed, { msg: r.error }) : tt.saveFail)
        return
      }
      setFsSaveFailed(false)
      setPanel(null)
      /**
       * where 说不出来就别替它编。以前这里退回 `toCloud ? 'cloud' : 'local'` —— 而 toCloud
       * 只是「这个部署开了云存档」这个全局开关，**不代表这一次真的写进了云端**。
       * 没登录的玩家存 DOS 游戏，东西只落在本机，界面却说「已存到云端」，
       * 他换台设备就发现进度不见了，而我们明明告诉过他相反的话。
       */
      if (!r.where) {
        say(tt.saveFail)
        return
      }
      sayStored(r.where, r.error)
    } catch (e) {
      say(e instanceof Error && e.message ? e.message : tt.saveFail)
    } finally {
      setFsSaving(false)
    }
  }

  /** 从文件读档 */
  const doLoadFile = async (file: File | null | undefined) => {
    if (manualStateLoadBlockedRef.current || !file || !handle.loadState || saveBusyRef.current) return
    saveBusyRef.current = true
    // 大型 NDS 状态需要读入并校验近 20 MB；先清掉旧提示，避免玩家以为点了没反应。
    window.clearTimeout(msgTimer.current)
    setMsg(tt.stateLoadInProgress)
    setSaving(true)
    try {
      assertImportFileSize(file)
      const decoded = await decodeSaveArchiveBlob(
        file,
        saveRuntime && archiveGameKey
          ? { runtime: saveRuntime, gameSlug: archiveGameKey, slot: archiveSlot }
          : undefined,
        handle.saveMetadata,
      )
      if (manualStateLoadBlockedRef.current) {
        say(tt.stateLoadMultiplayerBlocked)
        return
      }
      // payload 若是云端归档中的视图，只精确复制一次；随后把独占 buffer 交给运行时。
      const note = await handle.loadState(saveStateArrayBuffer(decoded.payload))
      if (handle.saveRequiresRestartOnLoad) {
        restartNow()
        return
      }
      say(typeof note === 'string' && note ? note : tt.loadOk)
    } catch (e) {
      say(fmt(tt.loadFail, { msg: e instanceof Error ? e.message : String(e) }))
    } finally {
      saveBusyRef.current = false
      setSaving(false)
    }
  }


  /**
   * 从指定的地方读档。玩家在面板里点了某一张卡的「读档」—— 他要的就是**那儿**的那份，
   * 这时候再去别处找等于答非所问。空了就直说，别悄悄读了别的地方的。
   *
   * （2026-09-08 之前旁边还有一颗「读现有的最好那份」的快捷读档按钮，
   * 那是重复入口，已经删掉。）
   */
  const loadFrom = async (from: 'cloud' | 'local') => {
    if (manualStateLoadBlockedRef.current || !archivable || !saveRuntime || !archiveGameKey || !handle.loadState || saveBusyRef.current) return
    saveBusyRef.current = true
    setSaving(true)
    setSaveModal(false)
    try {
      const got = from === 'cloud'
        ? await fetchCloudSave(saveRuntime, archiveGameKey, archiveSlot)
        : await pullLocalSave(saveRuntime, archiveGameKey, archiveSlot)
      if (!got) {
        say(tt.saveLoadNothing)
        return
      }
      if (manualStateLoadBlockedRef.current) {
        say(tt.stateLoadMultiplayerBlocked)
        return
      }
      // HTML5 页面读本地档后会重载 iframe；重载阶段暂停自动云端回填，避免刚选的本地档被云端盖回去。
      // 手动读云端则清掉这个一次性暂停标记，重启后仍可正常自动同步。
      if (from === 'local') handle.setCloudAutoSaveMode?.(false, true)
      else handle.setCloudAutoSaveMode?.(false, false, true)
      // 云端响应可能是归档正文的视图；交接前整理成精确、独占的 buffer，避免适配器再复制一次。
      const note = await handle.loadState(saveStateArrayBuffer(got.data))
      if (handle.saveRequiresRestartOnLoad) {
        restartNow()
        return
      }
      setArchived({ where: from, updatedAt: got.updatedAt })
      say(typeof note === 'string' && note ? note : fmt(tt.loadFrom, { where: whereLabel(from) }))
    } catch (e) {
      say(fmt(tt.loadFail, { msg: e instanceof Error ? e.message : String(e) }))
    } finally {
      saveBusyRef.current = false
      setSaving(false)
    }
  }

  const recoverLegacyFlashSave = async () => {
    if (saving || !handle.recoverLegacyFlashSave || !window.confirm(t.runtime.flashLegacyConfirm)) return
    setSaving(true)
    setSaveModal(false)
    try {
      say((await handle.recoverLegacyFlashSave()) || t.runtime.flashSaveImported)
    } catch (e) {
      say(fmt(tt.loadFail, { msg: e instanceof Error ? e.message : String(e) }))
    } finally {
      setSaving(false)
    }
  }

  /**
   * 面板上那三张卡。
   *
   * 云存档排第一 —— 它是唯一「换台设备还在」的选项。没登录时整张卡压暗、
   * 标题旁边写「需要登录」：灰一个按钮却不说为什么，玩家只会以为是坏了。
   *
   * 每次点「保存」都把这次的选择记下来（setSaveTarget）：DOS 那条自动固化存档的路
   * 没有界面可问，走的就是这个记忆；没记过就落本地，不会偷偷上云。
   */
  const saveCards: SaveLoadCard[] = [
    {
      id: 'cloud',
      saveKey: 'save:cloud',
      loadKey: 'load:cloud',
      title: tt.saveCardCloud,
      desc: tt.saveCardCloudDesc,
      disabled: !toCloud || !archivable,
      disabledNote: toCloud ? undefined : tt.saveNeedLogin,
      canLoad: Boolean(handle.loadState) && !manualStateLoadBlocked,
      loadDisabledNote: manualStateLoadBlocked ? tt.stateLoadMultiplayerBlocked : undefined,
      onSave: () => {
        setSaveTarget('cloud')
        void doSave('cloud')
      },
      onLoad: () => void loadFrom('cloud'),
    },
    {
      id: 'local',
      saveKey: 'save:local',
      loadKey: 'load:local',
      title: tt.saveCardLocal,
      desc: tt.saveCardLocalDesc,
      disabled: !archivable,
      canLoad: Boolean(handle.loadState) && !manualStateLoadBlocked,
      loadDisabledNote: manualStateLoadBlocked ? tt.stateLoadMultiplayerBlocked : undefined,
      onSave: () => {
        setSaveTarget('local')
        void doSave('local')
      },
      onLoad: () => void loadFrom('local'),
    },
    {
      id: 'download',
      saveKey: 'save:file',
      loadKey: 'load:file',
      // 文件这一路不需要 archivable：没有 slug 的本地 ROM 也能把存档下载下来带走
      title: tt.saveCardFile,
      desc: tt.saveCardFileDesc,
      canLoad: Boolean(handle.loadState) && !manualStateLoadBlocked,
      loadDisabledNote: manualStateLoadBlocked ? tt.stateLoadMultiplayerBlocked : undefined,
      onSave: () => {
        setSaveTarget('download')
        void doSave('download')
      },
      onLoad: () => {
        setSaveModal(false)
        fileRef.current?.click()
      },
    },
  ]

  /**
   * 装上存 / 读档的快捷键。
   *
   * 依赖里带 saveCards 是因为每张卡的动作闭包着 handle / gameSlug；
   * 换了游戏、换了引擎都要重挂一遍，否则快捷键还在对上一局操作。
   */
  useEffect(() => {
    if (!caps.has('saveState')) return
    if (remoteOnly) {
      // 云游戏只支持服务器侧保存，没有能下载/上传的状态文件，也没有客户端读档 API。
      return installHotkeys(
        stageRef?.current ?? null,
        (action) => {
          if (action === 'save:local') void doSave('local')
        },
        () => handleRef.current?.popupOpen?.() === true,
      )
    }
    const byAction: Record<HotkeyAction, (() => void) | undefined> = {
      'save:cloud': saveCards[0].disabled ? undefined : saveCards[0].onSave,
      'load:cloud': saveCards[0].disabled || saveCards[0].canLoad === false ? undefined : saveCards[0].onLoad,
      'save:local': saveCards[1].disabled ? undefined : saveCards[1].onSave,
      'load:local': saveCards[1].disabled || saveCards[1].canLoad === false ? undefined : saveCards[1].onLoad,
      'save:file': saveCards[2].onSave,
      'load:file': saveCards[2].canLoad === false ? undefined : saveCards[2].onLoad,
    }
    return installHotkeys(
      stageRef?.current ?? null,
      (action) => byAction[action]?.(),
      // 引擎自己开着弹窗（改键面板等按键、金手指、联机）时让开，见 hotkeyBridge 里那段注释
      () => handleRef.current?.popupOpen?.() === true,
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [caps, saveCards, stageRef, remoteOnly])


  const doShot = async () => {
    try {
      const blob = await handle.screenshot?.()
      if (!blob) {
        say(tt.shotFail)
        return
      }
      downloadBlob(blob, mediaFileName(gameName, 'png'))
      say(tt.shotOk)
    } catch {
      say(tt.shotFail)
    }
  }

  const finishRecording = async (prefix?: string) => {
    if (remoteRecordingRef.current) {
      remoteRecordingRef.current = false
      setRecording(false)
      setElapsed(0)
      try {
        const blob = await handle.stopRemoteRecording?.()
        if (!blob || blob.size === 0) {
          say(tt.recFail)
          return
        }
        downloadBlob(blob, mediaFileName(gameName, blob.type.includes('mp4') ? 'mp4' : 'webm'))
        say(prefix ? `${prefix} · ${tt.recOk}` : tt.recOk)
      } catch {
        say(tt.recFail)
      }
      return
    }
    const rec = recRef.current
    recRef.current = null
    setRecording(false)
    setElapsed(0)
    if (!rec) return
    let out
    try {
      out = await rec.stop()
    } catch {
      say(tt.recFail)
      return
    }
    if (!out) {
      say(tt.recFail)
      return
    }
    downloadBlob(out.blob, mediaFileName(gameName, out.blob.type.includes('mp4') ? 'mp4' : 'webm'))
    say(prefix ? `${prefix} · ${tt.recOk}` : tt.recOk)
  }

  const toggleRecord = async () => {
    if (recRef.current || remoteRecordingRef.current) {
      void finishRecording()
      return
    }
    if (recordStartPending.current) return
    recordStartPending.current = true
    try {
      if (handle.startRemoteRecording && await handle.startRemoteRecording()) {
        remoteRecordingRef.current = true
        remoteRecordStartedAt.current = performance.now()
        setElapsed(0)
        setRecording(true)
        say(tt.recHint)
        return
      }
    } catch {
      // 跨源 SDK 失败时继续试本页原有采集路径；其余游戏没有这个远程方法。
    } finally {
      recordStartPending.current = false
    }
    const sources = handle.captureSources?.()
    if (!sources || !canRecord(sources)) {
      say(tt.recFail)
      return
    }
    const rec = startRecording(sources, {
      maxMs: MAX_RECORD_MS,
      // 录满自动停：这里同样走下载流程，玩家不会白录一场
      onAutoStop: () => void finishRecording(tt.recAuto),
    })
    if (!rec) {
      say(tt.recFail)
      return
    }
    recRef.current = rec
    setElapsed(0)
    setRecording(true)
    say(tt.recHint)
  }

  const seconds = Math.min(60, Math.floor(elapsed / 1000))
  const nesRamTraceExactCandidates = nesRamTraceAnalysis?.candidates.filter((candidate) => (
    candidate.matchedLabels === candidate.totalLabels
  )) ?? []
  const selectedNesRamTraceCandidate = nesRamTraceExactCandidates.find((candidate) => (
    nesRamTraceCandidateKey(candidate) === nesRamTraceSelectedCandidateKey
  ))

  /**
   * 这一局到底有没有「次要按钮」。
   * 全都不支持时（比如 html5 的第三方游戏页）就别画那个「⋯」—— 点开是空的。
   */
  const hasSecondary =
    caps.has('volume') ||
    caps.has('gamepad') ||
    caps.has('screenshot') ||
    caps.has('record') ||
    nesRamTraceAvailable ||
    nesLeaderboardEnabled ||
    Boolean(handle.setMouseInvert) ||
    Boolean(handle.setMouseSensitivity) ||
    Boolean(handle.setGbaVideoMode)

  return (
    <div className={cx('relative flex flex-wrap items-center gap-1.5', className)}>
      {caps.has('pause') && (
        <button type="button" className={cx(BTN, paused && BTN_ON)} onClick={refocus(togglePause)} title={paused ? tt.resume : tt.pause} aria-label={paused ? tt.resume : tt.pause} aria-pressed={paused}>
          <PlayerIcon name={paused ? 'play' : 'pause'} fallback={paused ? '▶' : '⏸'} loaded={fontAwesomeLoaded} />
        </button>
      )}

      {/* DOS：存的是盘上被改过的文件，不是某一帧的快照。
          点它先开说明面板而不是直接存 —— 见下面 panel === 'fsSave' 那段 */}
      {caps.has('fsSave') && (
        <button
          type="button"
          className={cx(BTN, panel === 'fsSave' && BTN_ON)}
          onClick={() => {
            setFsSaveFailed(false)
            setPanel(panel === 'fsSave' ? null : 'fsSave')
          }}
          title={`${tt.fsSave} · ${tt.fsSaveHint}`}
          aria-label={tt.fsSave}
          aria-expanded={panel === 'fsSave'}
        >
          <PlayerIcon name="floppy-disk" fallback="💾" loaded={fontAwesomeLoaded} />
        </button>
      )}

      {/*
        DOS 读档。

        这颗按钮以前是没有的，理由写在原来那条注释里：「下次进游戏时引擎会自己把改动装回去，
        所以不需要读档按钮」。这句话只对**跨会话**成立 —— 玩家真正需要读档的时刻恰恰在会话内：
        刚被怪打死、想回到五分钟前那个存档点。那时候他唯一的出路是自己去刷新整个页面，
        而界面上没有任何地方说过这件事。

        动作本身就是「重开这一局」，所以必须先把「会丢掉没存的进度」摆在面板里说清楚，
        不能点一下就重开 —— 和 💾 那边先开说明面板是同一个道理。
      */}
      {caps.has('fsFile') && (
        <button
          type="button"
          className={cx(BTN, panel === 'fsLoad' && BTN_ON)}
          disabled={manualStateLoadBlocked}
          onClick={() => setPanel(panel === 'fsLoad' ? null : 'fsLoad')}
          title={
            manualStateLoadBlocked
              ? tt.stateLoadMultiplayerBlocked
              : archived
              ? `${tt.fsLoad} · ${fmt(tt.fsLoadHave, {
                  where: whereLabel(archived.where, archived.pending),
                  when: timeAgo(archived.updatedAt, lang),
                })}`
              : tt.fsLoad
          }
          aria-label={tt.fsLoad}
          aria-expanded={panel === 'fsLoad'}
        >
          <PlayerIcon name="folder-open" fallback="📂" loaded={fontAwesomeLoaded} />
        </button>
      )}

      {caps.has('saveState') && (
        <>
          {/*
            存档 / 读档都进这一个面板。

            以前点一下就存，而且登录用户一律「本地 + 顺手上云」—— 玩家从没被问过。
            存档是他自己的东西，存在哪儿该他说了算，所以现在点开是三张卡：
            云端 / 这个浏览器 / 文件，每张自己带「读」和「存」。
          */}
          {/*
            2026-09-08 把旁边那颗「📂 快捷读档」删了 —— 面板里三张卡各自都带「读」，
            那颗按钮是重复入口。但它 title 上那句「上次存在云端 · 3 分钟前」是**独有信息**，
            删按钮不该把信息一起删掉，所以并到这颗上来。
          */}
          <button
            type="button"
            className={BTN}
            disabled={saving}
            onClick={() => {
              if (remoteOnly) void doSave('local')
              else setSaveModal(true)
            }}
            title={
              remoteOnly
                ? tt.save
                : archived
                ? `${tt.saveLoadTitle} · ${fmt(tt.loadTitle, {
                    where: whereLabel(archived.where, archived.pending),
                    when: timeAgo(archived.updatedAt, lang),
                  })}`
                : tt.saveLoadTitle
            }
            aria-label={remoteOnly ? tt.save : tt.saveLoadTitle}
          >
            <PlayerIcon name="floppy-disk" fallback="💾" loaded={fontAwesomeLoaded} />
          </button>
          <input
            ref={fileRef}
            type="file"
            className="hidden"
            onChange={(e) => {
              void doLoadFile(e.target.files?.[0])
              e.target.value = ''
            }}
          />
        </>
      )}

      {/*
        次要按钮组。手机上收进「⋯」，桌面端常驻。

        为什么不在移动端和桌面端各画一份：那样每个按钮都有两个实例，
        录像中的那个一旦被 CSS 藏掉，另一份的 recRef 状态是对不上的。
        所以只画一份，靠同一个容器换定位方式 —— 手机上是弹出层（absolute + hidden），
        到 sm: 断点全部改回普通的行内一段（static + flex）。
      */}
      <div
        data-testid="emulator-tools-more"
        className={cx(
          'items-center gap-1.5',
          more
            ? 'absolute bottom-full left-0 z-30 mb-2 flex max-w-[calc(100vw-2rem)] flex-wrap rounded-lg border border-line bg-surface px-2 py-2 shadow-lg'
            : 'hidden',
          'sm:static sm:z-auto sm:mb-0 sm:flex sm:max-w-none sm:flex-wrap sm:rounded-none sm:border-0 sm:bg-transparent sm:p-0 sm:shadow-none',
        )}
      >
        {caps.has('volume') && (
          <button
            type="button"
            className={cx(BTN, panel === 'volume' && BTN_ON)}
            onClick={() => {
              setPanel(panel === 'volume' ? null : 'volume')
              setMore(false)
            }}
            title={tt.volume}
            aria-label={tt.volume}
            aria-expanded={panel === 'volume'}
          >
            <PlayerIcon
              name={muted || volume === 0 ? 'volume-xmark' : 'volume-high'}
              fallback={muted || volume === 0 ? '🔇' : '🔊'}
              loaded={fontAwesomeLoaded}
            />
          </button>
        )}

        {handle.setGbaVideoMode && (
          <button
            type="button"
            className={cx(BTN, panel === 'gbaVideo' && BTN_ON)}
            onClick={() => {
              setPanel(panel === 'gbaVideo' ? null : 'gbaVideo')
              setMore(false)
            }}
            title={tt.gbaVideo}
            aria-label={tt.gbaVideo}
            aria-expanded={panel === 'gbaVideo'}
          >
            <PlayerIcon name="wand-magic-sparkles" fallback="✨" loaded={fontAwesomeLoaded} />
          </button>
        )}

        {(caps.has('gamepad') || Boolean(handle.setMouseSensitivity)) && (
          <button
            type="button"
            className={cx(BTN, panel === 'gamepad' && BTN_ON)}
            onClick={() => {
              setPanel(panel === 'gamepad' ? null : 'gamepad')
              setMore(false)
            }}
            title={tt.gamepad}
            aria-label={tt.gamepad}
            aria-expanded={panel === 'gamepad'}
          >
            <PlayerIcon name="gamepad" fallback="🎮" loaded={fontAwesomeLoaded} />
          </button>
        )}

        {caps.has('screenshot') && (
          <button type="button" className={BTN} onClick={refocus(() => void doShot())} title={tt.shot} aria-label={tt.shot}>
            <PlayerIcon name="camera" fallback="📷" loaded={fontAwesomeLoaded} />
          </button>
        )}

        {nesRamTraceAvailable && (
          <button
            type="button"
            className={cx(BTN, panel === 'nesRamTrace' && BTN_ON, nesRamTraceActive && 'border-live text-live')}
            onClick={() => {
              setPanel('nesRamTrace')
              setMore(false)
            }}
            title={tt.nesRamTrace}
            aria-label={tt.nesRamTrace}
            aria-expanded="true"
          >
            <span aria-hidden="true">RAM</span>
          </button>
        )}

        {nesLeaderboardEnabled && (
          <button
            type="button"
            className={cx(BTN, panel === 'nesLeaderboard' && BTN_ON)}
            onClick={() => {
              setPanel(panel === 'nesLeaderboard' ? null : 'nesLeaderboard')
              setMore(false)
            }}
            title={tt.nesLeaderboard}
            aria-label={tt.nesLeaderboard}
            aria-expanded={panel === 'nesLeaderboard'}
          >
            <PlayerIcon name="trophy" fallback="🏆" loaded={fontAwesomeLoaded} />
          </button>
        )}

        {caps.has('record') && (
          <button
            type="button"
            className={cx(BTN, recording && 'border-live bg-live/15 text-live')}
            onClick={refocus(toggleRecord)}
            title={recording ? fmt(tt.recStop, { s: String(seconds) }) : tt.rec}
            aria-label={recording ? fmt(tt.recStop, { s: String(seconds) }) : tt.rec}
            aria-pressed={recording}
          >
            {recording
              ? <span className="tabular-nums"><PlayerIcon name="stop" fallback="⏹" loaded={fontAwesomeLoaded} /> {seconds}s</span>
              : <PlayerIcon name="circle" fallback="⏺" loaded={fontAwesomeLoaded} />}
          </button>
        )}
      </div>

      {/* 「⋯」只在手机上出现，也只在这一组真有东西可收的时候出现 */}
      {hasSecondary && (
        <button
          type="button"
          className={cx(BTN, more && BTN_ON, 'sm:hidden')}
          onClick={refocus(() => {
            setMore((v) => !v)
            setPanel(null)
          })}
          title={tt.more}
          aria-label={tt.more}
          aria-expanded={more}
        >
          <PlayerIcon name="ellipsis" fallback="⋯" loaded={fontAwesomeLoaded} />
        </button>
      )}

      {msg && <span role="status" aria-live="polite" className="max-w-[16rem] truncate text-muted">{msg}</span>}

      {panel === 'volume' && (
        <div className="absolute bottom-full left-0 z-20 mb-2 flex items-center gap-2 rounded-lg border border-line bg-surface px-3 py-2 shadow-lg">
          <button type="button" className={BTN} onClick={refocus(() => applyVolume(volume, !muted))} title={muted ? tt.unmute : tt.mute} aria-label={muted ? tt.unmute : tt.mute}>
            <PlayerIcon name={muted ? 'volume-xmark' : 'volume-high'} fallback={muted ? '🔇' : '🔊'} loaded={fontAwesomeLoaded} />
          </button>
          <input
            type="range"
            min={0}
            max={100}
            value={Math.round(volume * 100)}
            onChange={(e) => applyVolume(Number(e.target.value) / 100, false)}
            className="w-32 accent-brand"
            aria-label={tt.volume}
          />
          <span className="w-8 tabular-nums text-muted">{Math.round((muted ? 0 : volume) * 100)}</span>
        </div>
      )}

      {panel === 'nesRamTrace' && nesRamTraceAvailable && (
        <div className={cx(
          'grid content-start gap-3 rounded-lg border border-line bg-surface p-3 text-sm shadow-lg',
          nesRamTrace
            ? 'max-lg:static max-lg:order-last max-lg:mt-2 max-lg:basis-full max-lg:w-full max-lg:max-w-none max-lg:max-h-[70dvh] max-lg:overflow-y-auto lg:fixed lg:top-20 lg:bottom-4 lg:right-4 lg:z-[70] lg:w-[min(26rem,32vw)] lg:overflow-y-auto'
            : 'absolute bottom-full left-0 z-20 mb-2 w-80 max-w-[calc(100vw-2rem)]',
        )}>
          <div>
            <p className="font-semibold text-fg">{tt.nesRamTraceTitle}</p>
            <p className="mt-1 text-muted">{tt.nesRamTraceHint}</p>
          </div>
          {!catalogSlug && (
            <label className="grid gap-1 text-muted">
              <span>{tt.nesRamTraceSlug}</span>
              <input
                value={nesRamTraceSlug}
                onChange={(event) => setNesRamTraceSlug(event.target.value)}
                disabled={nesRamTraceActive || nesRamTraceStarting}
                className="h-9 rounded border border-line bg-surface px-2 text-fg"
                autoComplete="off"
                spellCheck={false}
              />
            </label>
          )}
          <label className="grid gap-1 text-muted">
            <span>{tt.nesRamTraceScore}</span>
            <input
              value={nesRamTraceScore}
              onChange={(event) => setNesRamTraceScore(event.target.value)}
              disabled={nesRamTraceStarting}
              inputMode="numeric"
              placeholder="001600"
              aria-label={tt.nesRamTraceScore}
              className="h-9 rounded border border-line bg-surface px-2 text-fg"
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <div className="grid grid-cols-2 gap-2">
            {nesRamTraceActive ? (
              <button type="button" className={cx(BTN, 'w-full justify-center text-live')} onClick={() => finishNesRamTrace()}>
                {tt.nesRamTraceStop}
              </button>
            ) : (
              <button
                type="button"
                className={cx(BTN, 'w-full justify-center')}
                disabled={nesRamTraceStarting || Boolean(nesRamTraceRef.current?.samples.length && !nesRamTraceDownloaded)}
                onClick={() => void startNesRamTrace()}
              >
                {nesRamTraceStarting
                  ? tt.nesRamTraceStarting
                  : nesRamTraceRef.current?.samples.length && !nesRamTraceDownloaded
                    ? tt.nesRamTraceDownloadBeforeRestart
                    : tt.nesRamTraceStart}
              </button>
            )}
            <button
              type="button"
              className={cx(BTN, 'w-full justify-center')}
              disabled={!nesRamTraceRef.current || !nesRamTraceScore.trim()}
              onClick={markNesRamTraceScore}
            >
              {tt.nesRamTraceMark}
            </button>
            <button
              type="button"
              className={BTN}
              disabled={nesRamTraceActive || !nesRamTraceCounts.samples}
              onClick={downloadNesRamTrace}
            >
              {tt.nesRamTraceDownload}
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs text-muted">
              {nesRamTraceActive ? tt.nesRamTraceActive : tt.nesRamTraceStopped}
            </span>
            <p className="break-all text-xs text-muted">
              {fmt(tt.nesRamTraceProgress, {
              samples: String(nesRamTraceCounts.samples),
              labels: String(nesRamTraceCounts.labels),
            })}
            {nesRamTraceRef.current && (
              nesRamTraceRef.current.romSha256
                ? <span title={nesRamTraceRef.current.romSha256}>
                    {' · '}{tt.nesRamTraceRom}: {nesRamTraceRef.current.romSha256.slice(0, 12)}…
                  </span>
                : <span className="text-brand-hover">{' · '}{tt.nesRamTraceHashMissing}</span>
              )}
            </p>
          </div>
          <section className="min-h-32 rounded-lg border border-line bg-surface-2 p-3" aria-live="polite">
            <div className="flex items-start justify-between gap-2">
              <div>
                <p className="font-semibold text-fg">{tt.nesRamTraceCandidateHeading}</p>
                <p className="mt-1 text-xs leading-5 text-muted">
                  {nesRamTraceAnalysis?.provisional
                    ? fmt(tt.nesRamTraceCandidateAutoSummary, {
                        candidates: String(nesRamTraceAnalysis.exactCandidateCount),
                        frames: String(nesRamTraceAnalysis.observationFrames ?? 0),
                      })
                    : fmt(tt.nesRamTraceCandidateSummary, {
                        candidates: String(nesRamTraceAnalysis?.exactCandidateCount ?? 0),
                        labels: String(nesRamTraceCounts.labels),
                        scores: String(nesRamTraceAnalysis?.distinctScores ?? 0),
                      })}
                </p>
              </div>
              {selectedNesRamTraceCandidate && (
                <span className="shrink-0 rounded-full bg-brand/10 px-2 py-1 font-mono text-[11px] text-brand-hover">
                  {nesRamCandidateAddress(selectedNesRamTraceCandidate.byteOffsets)}
                </span>
              )}
            </div>
            {!nesRamTraceRef.current?.labels.length ? (
              <p className="mt-3 text-xs leading-5 text-muted">{tt.nesRamTraceCandidateStart}</p>
            ) : nesRamTraceAnalysis?.status === 'insufficient-labels' ? (
              <p className="mt-3 rounded-md bg-amber-500/10 p-2 text-xs leading-5 text-amber-200">
                {fmt(tt.nesRamTraceCandidateNeedMore, { scores: String(nesRamTraceAnalysis.distinctScores) })}
              </p>
            ) : nesRamTraceAnalysis?.status !== 'scanned' ? (
              <p className="mt-3 rounded-md bg-amber-500/10 p-2 text-xs leading-5 text-amber-200">{tt.nesRamTraceCandidateNone}</p>
            ) : nesRamTraceExactCandidates.length === 0 ? (
              <p className="mt-3 rounded-md bg-amber-500/10 p-2 text-xs leading-5 text-amber-200">{tt.nesRamTraceCandidateNone}</p>
            ) : (
              <>
                {nesRamTraceAnalysis.provisional ? (
                  <p className="mt-2 rounded-md bg-amber-500/10 p-2 text-xs leading-5 text-amber-200">
                    {tt.nesRamTraceCandidateAutoHint}
                    {nesRamTraceExactCandidates.some((candidate) => candidate.multiplierAmbiguous) && ` ${tt.nesRamTraceCandidateAutoZero}`}
                  </p>
                ) : (
                  <p className="mt-2 text-xs leading-5 text-muted">
                    {nesRamTraceAnalysis.exactCandidateCount === 1
                      ? tt.nesRamTraceCandidateUniqueHint
                      : tt.nesRamTraceCandidateManyHint}
                  </p>
                )}
                <div className="mt-2 grid gap-2">
                  {nesRamTraceExactCandidates.map((candidate) => {
                    const key = nesRamTraceCandidateKey(candidate)
                    const selected = key === nesRamTraceSelectedCandidateKey
                    return (
                      <label key={key} className={cx(
                        'cursor-pointer rounded-lg border p-2.5 transition',
                        selected ? 'border-brand bg-brand/10' : 'border-line bg-surface hover:border-line-strong',
                      )}>
                        <span className="flex items-start gap-2">
                          <input
                            type="radio"
                            name="nes-ram-trace-candidate"
                            checked={selected}
                            onChange={() => setNesRamTraceSelectedCandidateKey(key)}
                            className="mt-1 accent-brand"
                          />
                          <span className="min-w-0 flex-1">
                            <span className="flex flex-wrap items-center justify-between gap-1">
                              <span className="font-mono font-semibold text-fg">{nesRamCandidateAddress(candidate.byteOffsets)}</span>
                              <span className="text-[10px] text-muted">{nesRamEncodingLabel(candidate)}</span>
                            </span>
                            <span className="mt-1 block break-words font-mono text-[10px] leading-4 text-dim">
                              {candidate.rawBytesByLabel.map((bytes, index) => (
                                `${nesRamTraceRef.current?.labels[index]?.score ?? '?'} → [${bytes}] → ${candidate.decodedScores[index] ?? '?'}`
                              )).join(' · ')}
                            </span>
                            {candidate.trend && (
                              <span className="mt-1 block text-[10px] leading-4 text-muted">
                                {tt.nesRamTraceCandidateTrend.replace('{score}', String(candidate.trend.score)).replace('{increases}', String(candidate.trend.increases)).replace('{stable}', String(Math.round(candidate.trend.stableRatio * 100)))}
                                {candidate.equivalentLayouts && candidate.equivalentLayouts > 1
                                  ? ` · ${tt.nesRamTraceCandidateEquivalent.replace('{count}', String(candidate.equivalentLayouts))}`
                                  : ''}
                              </span>
                            )}
                          </span>
                        </span>
                      </label>
                    )
                  })}
                </div>
                {nesRamTraceAnalysis.exactCandidatesTruncated && (
                  <p className="mt-2 text-[11px] leading-4 text-dim">{tt.nesRamTraceCandidateTruncated}</p>
                )}
              </>
            )}
          </section>
        </div>
      )}

      {panel === 'nesLeaderboard' && nesLeaderboardEnabled && (
        <section
          className="absolute bottom-full left-0 z-20 mb-2 grid w-80 max-w-[calc(100vw-2rem)] gap-2 rounded-lg border border-line bg-surface p-3 text-sm shadow-lg"
          aria-label={tt.nesLeaderboardTitle}
        >
          <div>
            <p className="font-semibold text-fg">{tt.nesLeaderboardTitle}</p>
            <p className="mt-1 text-xs text-muted">{tt.nesLeaderboardHint}</p>
          </div>
          <div className="flex items-center justify-between rounded-md bg-surface-2 px-2.5 py-2">
            <span className="text-muted">{tt.nesLeaderboardCurrent}</span>
            <strong className="tabular-nums text-fg">{nesLeaderboardScore ?? '—'}</strong>
          </div>
          {nesLeaderboardLoading && <p className="text-muted" aria-live="polite">{tt.nesLeaderboardLoading}</p>}
          {nesLeaderboardError && <p className="text-red-400" role="status">{nesLeaderboardError}</p>}
          {!nesLeaderboardLoading && !nesLeaderboardError && nesLeaderboardData && !nesLeaderboardData.supported && (
            <p className="text-muted">{tt.nesLeaderboardUnsupported}</p>
          )}
          {nesLeaderboardData?.supported && (
            <>
              {!nesLeaderboardScore && <p className="text-muted">{tt.nesLeaderboardNoScore}</p>}
              <ol className="grid max-h-56 gap-1 overflow-y-auto" aria-label={tt.nesLeaderboardTitle}>
                {nesLeaderboardData.entries.map((entry) => (
                  <li key={`${entry.place}-${entry.nickname}`} className={cx('flex items-center gap-2 rounded px-2 py-1.5', entry.mine && 'bg-brand-soft')}>
                    <span className="w-7 shrink-0 text-right tabular-nums text-muted">{entry.place}.</span>
                    <span className="min-w-0 flex-1 truncate text-fg">{entry.nickname}</span>
                    <strong className="shrink-0 tabular-nums text-fg">{entry.score}</strong>
                  </li>
                ))}
              </ol>
              {!nesLeaderboardData.entries.length && <p className="text-muted">{tt.nesLeaderboardEmpty}</p>}
              {nesLeaderboardData.mine && !nesLeaderboardData.entries.some((entry) => entry.mine) && (
                <p className="rounded bg-brand-soft px-2 py-1.5 text-fg">
                  {tt.nesLeaderboardMine}: #{nesLeaderboardData.mine.place} · {nesLeaderboardData.mine.score}
                </p>
              )}
              {nesLeaderboardNotice && <p className="text-live" role="status">{nesLeaderboardNotice}</p>}
              <button
                type="button"
                className={BTN}
                disabled={!nesLeaderboardScore || nesLeaderboardLoading || nesLeaderboardSubmitting}
                onClick={() => void submitCurrentNesScore()}
              >
                {nesLeaderboardSubmitting ? tt.nesLeaderboardLoading : tt.nesLeaderboardSubmit}
              </button>
            </>
          )}
          {nesLeaderboardRomHash && (
            <p className="truncate text-[10px] text-muted" title={nesLeaderboardRomHash}>
              SHA-256: {nesLeaderboardRomHash}
            </p>
          )}
        </section>
      )}

      {panel === 'gbaVideo' && handle.setGbaVideoMode && (
        <div className="absolute bottom-full left-0 z-20 mb-2 w-72 max-w-[calc(100vw-2rem)] rounded-lg border border-line bg-surface px-3 py-2 shadow-lg">
          <p className="font-semibold text-fg">{tt.gbaVideo}</p>
          <p className="mt-1 text-muted">{tt.gbaVideoHint}</p>
          <div className="mt-2 grid gap-1.5">
            {([
              { mode: 'pixel', label: tt.gbaVideoPixel, desc: tt.gbaVideoPixelDesc },
              { mode: 'smooth', label: tt.gbaVideoSmooth, desc: tt.gbaVideoSmoothDesc },
              { mode: 'lcd', label: tt.gbaVideoLcd, desc: tt.gbaVideoLcdDesc },
            ] satisfies { mode: GbaVideoMode; label: string; desc: string }[]).map((item) => (
              <button
                key={item.mode}
                type="button"
                aria-pressed={gbaVideoMode === item.mode}
                onClick={() => {
                  handle.setGbaVideoMode?.(item.mode)
                  setGbaVideoMode(item.mode)
                }}
                className={cx(
                  'rounded-md border px-2 py-1.5 text-left transition-colors',
                  gbaVideoMode === item.mode
                    ? 'border-brand bg-brand-soft text-brand-hover'
                    : 'border-line text-fg hover:border-brand',
                )}
              >
                <span className="block font-semibold">{item.label}</span>
                <span className="block text-muted">{item.desc}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {panel === 'gamepad' && (
        <div
          className={cx(
            'absolute bottom-full left-0 z-20 mb-2 max-w-[calc(100vw-2rem)] overflow-y-auto rounded-lg border border-line bg-surface px-3 py-2 shadow-lg',
            // 红白机那一路多一整块改键表格，w-64 摆不下两列；
            // 双屏布局那一排是八个中文选项，同样要宽一点，并且要能滚
            runtimeId === 'jsnes' || layoutValues.length > 1 || handle.setMouseSensitivity
              ? 'max-h-[70vh] w-72'
              : 'w-64',
          )}
        >
          {caps.has('gamepad') && (
            <>
              <p className={cx('font-semibold', pads.length ? 'text-online' : 'text-muted')}>
                {pads.length ? fmt(tt.gamepadOn, { n: String(pads.length) }) : tt.gamepadOff}
              </p>
              {pads.map((id) => (
                <p key={id} className="mt-1 truncate text-muted" title={id}>
                  · {id}
                </p>
              ))}
              {/* 红白机的映射是我们自己实现的（见 gamepadInput.ts），所以能把具体键位说清楚；
                  别的引擎是引擎自带的映射，只能给一句笼统的 */}
              <p className="mt-2 border-t border-line pt-2 text-muted">
                {runtimeId === 'jsnes' ? tt.gamepadHintNes : tt.gamepadHint}
              </p>
            </>
          )}

          {/* DOS 鼠标是输入设备设置，收进 🎮 面板后不再额外占玩家工具栏。 */}
          {handle.setMouseSensitivity && (
            <div className={cx(caps.has('gamepad') && 'mt-2 border-t border-line pt-2')}>
              <div className="flex items-center justify-between gap-3">
                <p className="font-semibold text-fg">{tt.mouseSpeed}</p>
                <span className="tabular-nums text-muted">
                  {Math.round(dosMouseSpeedMultiplier(mouseSensitivity) * 100)}%
                </span>
              </div>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={mouseSensitivity}
                onChange={(e) => applyMouseSensitivity(Number(e.target.value))}
                className="mt-2 w-full accent-brand"
                aria-label={tt.mouseSpeed}
              />
              <p className="mt-1 text-muted">{tt.mouseCaptureHint}</p>
              {handle.setMouseInvert && (
                <button
                  type="button"
                  className={cx('mt-2 w-full rounded-md border px-2 py-1.5 text-left transition-colors',
                    mouseInv ? 'border-brand bg-brand-soft text-brand-hover' : 'border-line text-fg hover:border-brand')}
                  onClick={() => {
                    const next = !mouseInv
                    handle.setMouseInvert?.(next)
                    setMouseInv(next)
                    say(next ? tt.mouseYOn : tt.mouseYOff)
                  }}
                  aria-pressed={mouseInv}
                >
                  <span className="block font-semibold">{tt.mouseY}</span>
                  <span className="block text-muted">{mouseInv ? tt.mouseYInverted : tt.mouseYNormal}</span>
                </button>
              )}
            </div>
          )}

          {/*
            键盘改键分两路：
              红白机（jsnes）—— 映射是我们自己实现的，界面就在这儿（NesKeyBinder）；
              EmulatorJS  —— 引擎自带一套更全的（1P~4P、键盘+手柄、清空/恢复默认、
                             自己持久化、按钮清单跟着平台变），我们只补一个入口。
                             它的面板挂在播放器根元素上，不在被我们藏掉的那条底栏里，
                             所以一句 controlMenu.style.display='' 就弹得出来
                             （见 adapters/emulatorjs.ts 的 openControls）。
              DOS / Flash / J2ME —— 键盘直通给游戏，我们确实插不上手。

            为什么值得有：按钮名是 libretro 那套（A/B/X/Y/L/R/L2/R2），而游戏把什么
            动作绑在哪个按钮上是**游戏自己**定的 —— 比如有些赛车游戏油门在 R2，
            默认键盘映射下就是 `R` 键，玩家看着键位表也想不到那是油门。能改就够了。
          */}
          {runtimeId === 'jsnes' && <NesKeyBinder />}
          {caps.has('remapKeys') && handle?.openControls && (
            <div className="mt-2 border-t border-line pt-2">
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    handle.openControls?.()
                    // 面板弹在播放器里、和这个下拉不在一层，留着这个下拉只会挡住它
                    setPanel(null)
                  }}
                  className="rounded-md border border-line px-2 py-0.5 font-semibold text-fg hover:border-brand hover:text-brand-hover"
                >
                  {tt.remapKeys}
                </button>
                {handle.resetControls && (
                  <button
                    type="button"
                    onClick={() => handle.resetControls?.()}
                    className="rounded-md border border-line px-2 py-0.5 font-semibold text-muted hover:border-brand hover:text-brand-hover"
                  >
                    {tt.padReset}
                  </button>
                )}
              </div>
              <p className="mt-1 text-muted">{tt.remapKeysHint}</p>
            </div>
          )}

          {/*
            双屏布局（NDS）。取值一律用核心自报的原样字符串回填，我们只把它翻成中文
            （见 dualScreen.ts 的 layoutToken）—— 认不出的取值就原样显示英文，
            **不猜一个中文名**：换核心之后同一个词可能是别的意思，硬翻会把玩家骗到。

            为什么摆在这个面板里：NDS 的触摸屏就是下面那块屏，换布局直接决定
            「画面还能不能戳」，跟紧接着那个「屏幕按键」开关是同一件事的两半。
          */}
          {layoutValues.length > 1 && screenLayout && (
            <div className="mt-2 border-t border-line pt-2">
              <p className="font-semibold text-fg">{tt.screenLayout}</p>
              <div className="mt-1 flex flex-wrap gap-1">
                {layoutValues.map((value) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={value === screenLayout.current}
                    onClick={() => handle.setScreenLayout?.(value)}
                    className={cx(
                      'rounded-md border px-2 py-0.5',
                      value === screenLayout.current
                        ? 'border-brand bg-brand-soft font-semibold text-brand-hover'
                        : 'border-line text-fg hover:border-brand hover:text-brand-hover',
                    )}
                  >
                    {layoutLabel(value)}
                  </button>
                ))}
              </div>
              {/*
                当前布局把触摸屏藏起来了 —— 说清楚，别让玩家以为是坏了。
                适配器这时已经把屏幕按键补上了（见 adapters/emulatorjs.ts 的 syncLayoutInput），
                这句话是把那个「自动」讲明白，不是一句纯警告。
              */}
              {!showsTouchScreen(screenLayout.current) && (
                <p className="mt-1 text-live">{tt.layoutNoTouchWarn}</p>
              )}
              <p className="mt-1 text-muted">{tt.layoutHint}</p>
            </div>
          )}

          {/*
            引擎自带那套屏幕按键的开关。只在触屏设备上出现 —— 桌面端两个能力都不会声明。

            NDS 这类「机器本身就是触屏」的平台默认是收起的：那套按键压在画面下半部分，
            而下屏就是触摸屏（见 adapters/emulatorjs.ts 的 POINTER_FIRST）。
            可马力欧赛车 DS 这种还是要实体按键的，得让玩家自己调回来。

            当前状态直接读 caps —— 适配器每次切换都会重新 onCaps，是同一份真相，
            不在这里另存一个 state，免得两边对不上。
          */}
          {handle.setEnginePad && (caps.has('enginePad') || caps.has('enginePointer')) && (
            <div className="mt-2 flex items-center justify-between gap-2 border-t border-line pt-2">
              <span className="text-muted">{tt.screenPad}</span>
              <button
                type="button"
                onClick={() => handle.setEnginePad?.(!caps.has('enginePad'))}
                className="shrink-0 rounded-md border border-line px-2 py-0.5 font-semibold text-fg hover:border-brand hover:text-brand-hover"
              >
                {caps.has('enginePad') ? tt.screenPadHide : tt.screenPadShow}
              </button>
            </div>
          )}
        </div>
      )}

      {saveModal && !remoteOnly && (
        <SaveLoadModal
          cards={saveCards}
          busy={saving}
          hint={runtimeId === 'ruffle' ? t.runtime.flashSaveHint : undefined}
          legacyRecovery={handle.hasLegacyFlashSave?.() ? {
            description: t.runtime.flashLegacyRecovery,
            button: t.runtime.flashLegacyRecover,
            onRecover: () => void recoverLegacyFlashSave(),
          } : undefined}
          onClose={() => {
            setSaveModal(false)
            // 弹窗开的时候抢过焦点，关了要还 —— 否则读完档键盘手柄全是死的
            handle?.focus?.()
          }}
        />
      )}

      {/*
        DOS 存档说明。
        为什么要拦这一下：js-dos 存的是**盘上被改过的文件**，不是内存快照 ——
        玩家不先在游戏里存盘，点多少次都只是把一个没有变化的盘固化一遍。
        原来这句话只在按钮的 title 里，手机上根本没有 hover，等于没说。
      */}
      {panel === 'fsSave' && (
        <div className="absolute bottom-full left-0 z-20 mb-2 w-72 max-w-[calc(100vw-2rem)] rounded-lg border border-line bg-surface px-3 py-2 shadow-lg">
          <p className="font-semibold text-fg">{tt.fsSave}</p>
          <p className="mt-1 text-muted">{isWindowsGuestSave ? tt.fsWindowsGuestAutoSave : tt.fsSaveWhy}</p>
          <ol className="mt-2 space-y-1">
            {/* 空手而归时把第 ① 步标出来：问题百分之百出在这一步 */}
            <li className={fsSaveFailed ? 'font-semibold text-live' : 'text-muted'}>{tt.fsSaveStep1}</li>
            {/*
              ⚠️ 落点要读玩家**真正生效**的那个选择（effectiveSaveTarget），不能拿
              `toCloud` 猜 —— 那只是「这个部署开了云存档」这个全局开关。doFsSave 的注释
              早就写明「where 说不出来就别替它编」，可事前这句说明一直在编：
              DOS 会话根本进不去存档落点面板（那个面板要 caps.has('saveState')，
              而 DOS 只有 fsSave），所以对每个 DOS 玩家实际落点恒为本地，
              而这句话恒告诉他「存到云端」—— 他会照着它决定「我存好了，可以换台电脑了」。
            */}
            <li className="text-muted">{fmt(tt.fsSaveStep2, { where: whereLabel(effectiveSaveTarget()) })}</li>
            <li className="text-muted">{tt.fsSaveStep3}</li>
          </ol>
          {/* 后台给这款游戏填了具体按键就顶上来 —— 比通用的「ESC 或 F1」有用得多 */}
          {dosSaveHint && (
            <p className="mt-2 rounded-md bg-brand-soft px-2 py-1 text-brand-hover">
              {fmt(tt.fsSaveGameHint, { hint: dosSaveHint })}
            </p>
          )}
          <div className="mt-2 flex flex-wrap gap-2 border-t border-line pt-2">
            <button
              type="button"
              disabled={fsSaving}
              className={cx(BTN, 'px-2 border-brand text-brand-hover', fsSaving && 'opacity-60')}
              onClick={() => void doFsSave()}
            >
              💾 {fsSaving ? '…' : tt.fsSaveConfirm}
            </button>
            <button type="button" className={cx(BTN, 'px-2')} onClick={() => setPanel(null)}>
              {tt.fsSaveCancel}
            </button>
          </div>

          {/*
            存档文件这一路：**没有云端时玩家唯一能把进度带走的办法**。
            以前 DOS 只有云端和 IndexedDB 两个落点 —— 没登录 + 清一次浏览器数据 = 进度全没，
            而且事前毫无征兆。快照式引擎早就有「另存为文件」，这里补齐。
          */}
          {caps.has('fsFile') && (
            <div className="mt-2 border-t border-line pt-2">
              <p className="text-[11px] text-dim">{tt.fsFileWhy}</p>
              <div className="mt-2 flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={fsSaving}
                  className={cx(BTN, 'px-2', fsSaving && 'opacity-60')}
                  onClick={() => void doFsExport()}
                >
                  ⬇ {tt.fsExport}
                </button>
                <button
                  type="button"
                  disabled={fsSaving}
                  className={cx(BTN, 'px-2', fsSaving && 'opacity-60')}
                  onClick={() => fsFileRef.current?.click()}
                >
                  ⬆ {tt.fsImport}
                </button>
                {/*
                  导入之后**必须重开这一局**才会生效：js-dos 只在开机时调一次 fsChanges.pull。
                  不把这个按钮亮出来的话，玩家会以为已经读上了、接着玩，
                  然后在下一次存档时把刚导入的那份覆盖掉。
                */}
                {fsImported && (
                  <button
                    type="button"
                    className={cx(BTN, 'px-2 border-brand text-brand-hover')}
                    onClick={restartNow}
                  >
                    ↻ {tt.fsImportReload}
                  </button>
                )}
              </div>
              <input
                ref={fsFileRef}
                type="file"
                className="hidden"
                onChange={(e) => {
                  void doFsImport(e.target.files?.[0])
                  // 同一个文件连选两次也要能触发 change
                  e.target.value = ''
                }}
              />
            </div>
          )}
        </div>
      )}

      {/*
        DOS 读档面板。

        读档在 DOS 这边**就是重开这一局** —— js-dos 只在开机时调一次 fsChanges.pull，
        没有「把存档灌回正在跑的机器」这种操作（见 restartNow 的注释）。
        所以这个面板要说三件事，缺一件玩家就会踩坑：
          · 它会重开（否则以为是即时读档，重开时的黑屏会被当成崩溃）
          · 现在有没有存档、存在哪儿、什么时候存的（决定要不要点下去）
          · 没存过的进度会丢（这是唯一不可逆的部分）
      */}
      {panel === 'fsLoad' && (
        <div className="absolute bottom-full left-0 z-20 mb-2 w-72 max-w-[calc(100vw-2rem)] rounded-lg border border-line bg-surface px-3 py-2 shadow-lg">
          <p className="font-semibold text-fg">{tt.fsLoad}</p>
          <p className="mt-1 text-muted">{tt.fsLoadWhy}</p>
          {manualStateLoadBlocked && (
            <p className="mt-2 rounded-md bg-amber-950/50 px-2 py-1 text-amber-100">{tt.stateLoadMultiplayerBlocked}</p>
          )}
          {/*
            有存档就把落点和时间摆出来（和 💾 那颗按钮 title 上的是同一份信息）；
            没有就直说，并且标出来 —— 这时候点「读档并重开」只会白白丢掉手上的进度。

            ⚠️ 查不到**不等于**真没有（saveInfo 在云端请求失败、本地又没有副本时同样返回 null），
            所以按钮不禁用，只把话说清楚：真正说了算的是开机时那次 pull。
          */}
          <p className={archived ? 'mt-2 text-muted' : 'mt-2 font-semibold text-live'}>
            {archived
              ? fmt(tt.fsLoadHave, {
                  where: whereLabel(archived.where, archived.pending),
                  when: timeAgo(archived.updatedAt, lang),
                })
              : tt.fsLoadNone}
          </p>
          <p className="mt-2 rounded-md bg-brand-soft px-2 py-1 text-brand-hover">⚠️ {tt.fsLoadWarn}</p>
          <div className="mt-2 flex flex-wrap gap-2 border-t border-line pt-2">
            <button
              type="button"
              disabled={fsSaving || manualStateLoadBlocked}
              className={cx(BTN, 'px-2 border-brand text-brand-hover', fsSaving && 'opacity-60')}
              onClick={restartNow}
            >
              ↻ {tt.fsLoadConfirm}
            </button>
            {/*
              从文件读档 = 导入 + 重开，一次做完（doFsImport 的第二个参数）。
              💾 面板里那颗「从文件导入」只导不重开，那儿的语境是管理存档文件。
            */}
            <button
              type="button"
              disabled={fsSaving || manualStateLoadBlocked}
              className={cx(BTN, 'px-2', fsSaving && 'opacity-60')}
              onClick={() => fsLoadFileRef.current?.click()}
            >
              ⬆ {fsSaving ? '…' : tt.fsLoadFile}
            </button>
            <button type="button" className={cx(BTN, 'px-2')} onClick={() => setPanel(null)}>
              {tt.saveLoadClose}
            </button>
          </div>
          <input
            ref={fsLoadFileRef}
            type="file"
            className="hidden"
            onChange={(e) => {
              void doFsImport(e.target.files?.[0], true)
              // 同一个文件连选两次也要能触发 change
              e.target.value = ''
            }}
          />
        </div>
      )}
    </div>
  )
}
