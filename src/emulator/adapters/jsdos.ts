/**
 * js-dos 运行时：DOS 游戏（GPL-2.0，自托管在 public/jsdos/）。
 *
 * 相比走 EmulatorJS 的 dosbox_pure 核心，js-dos 是 DOSBox 的原生浏览器移植：
 * 启动更快、DOS 兼容性更好（它本来就是干这个的），而且自带 IPX over WebRTC 的联机能力
 * —— 当年那批 DOS 局域网游戏（毁灭战士、毁灭公爵、魔兽争霸 2）真正能联机就靠它。
 *
 * ⚠️ js-dos 只认「带 .jsdos/dosbox.conf 的 zip」，普通 zip 丢进去是起不来的。
 * 所以本地文件会先经 lib/jsdosBundle.ts 现场重打一个包（不解压，只补一份配置）。
 *
 * 资源默认从 /jsdos/v<version>/ 加载（由 scripts/copy-jsdos.mjs 从 npm 包复制过来）。
 * 想换成官方 CDN 就设 VITE_JSDOS_PATH=https://v8.js-dos.com/latest/
 */
import type { Capability, CaptureSources, LoadProgress, MountOptions, PadButton, RuntimeHandle } from '../types'
import { alternateRomUrls, canonicalRomUrl, retargetSockdriveChanges } from '@/services/romHosts'
import { getT, fmt } from '@/services/i18n'
import {
  hideJsdosConfigForLayer,
  isReadyJsdosBundleBlob,
  makeJsdosConfigBundle,
  makeJsdosBundle,
  makePc98DiskBundle,
  assertPc98HdiImage,
  makeWindowsGameLayer,
  filterWindowsGuestSaveChanges,
  mergeWindowsGuestSaveChanges,
  WINDOWS_GAME_ROOT,
  type ExtraFile,
} from '@/lib/jsdosBundle'
import {
  buildSockdriveWindowsGuestConfig,
  buildWindowsGuestConfig,
  dosSockdriveProgramCommand,
  normalizeSockdriveUrl,
  readWindowsSystemConfig,
  sockdriveVersionedSaveKey,
  windowsGuestLaunchCommand,
  windowsSockdriveExecutableCommand,
  windowsSockdriveRegistryCommand,
  windowsGuestArchiveFingerprint,
  windowsGuestSaveKey,
  type WindowsGuestConfig,
} from '@/lib/windowsGuest'
import { imageDataToBlob } from '../recorder'
import { GP, startGamepadBridge, hasGamepadApi, type GamepadBridge } from '../gamepad'
import {
  cloudSaveOwnerId, deleteSave, getSaveTarget, prepareCloudSaveAutoSync,
  pullLocalSave, pullSave, pushSave, recordAutoSaveConflict,
} from '@/services/saves'
import { loadGameBytes } from '../romLoader'
import { pc98DiskKind } from '../pc98'
import { applyPc98HdiChanges, encodePc98HdiChanges, pc98HdiFingerprint, pc98HdiSaveKey, PC98_HDI_SAVE_HEADER_BYTES } from '../pc98HdiSave'
import { dosLoadLimitsForBrowser } from '../dosLoadLimits'
import { isRomNetworkFailure, markRomNetworkFailure } from '../loadProgress'
import { assertDosExtraResponse } from '@/lib/dosExtras'
import { inspectRemoteRomPack, isRomPackUrl, readBlobRange, ROM_PACK_READ_TIMEOUT_MS } from '@/services/romPack'
import { prepareRemoteDosBundle } from '../dosBundleSource'
import {
  defaultDos71SystemUrl,
  isDos71SystemUrl,
  loadSystemBytes,
  prepareSystemImageSources,
  systemSourcesFor,
} from '../systemSource'
import { armJspi, jspiSupported } from '../jspiFlag'
import { loadJsdosScript } from '../jsdosScriptLoader'
import { warmJsdosCore } from '../prewarm'
import { win3xPatchedSystemLayer } from '../win3xSystemIni'
import { parseEmulatorVariantSaveSlug } from '../romLanguage'
import {
  DOS_PAD_BUTTONS,
  dosPadCustomized,
  dosPadDefault,
  glfwKeyForPress,
  glfwKeyLabel,
  loadDosPadKeys,
  resetDosPadKeys,
  saveDosPadKeys,
  type DosPadKeys,
} from '../dosPad'
import { normalizeDosStartupCommands } from '../../../shared/dos-startup-commands.js'
import { dosWindowsVersionForSystem } from '../../../shared/dos-windows-version.js'
import { fetchWithProgress, STALL_MS, STARTING_MILESTONE, windowsGuestLaunchBudgetMs, windowsGuestStartupBudgetMs } from '../loadProgress'
import { isWindowsGuestStartupWasmTrap } from '../jsdosStartupTrap'
import { createJsdosResourceFailureGate } from '../jsdosStartupGate'
import { startActiveTimeout } from '../activeTimeout'
import {
  assertTypeable,
  scheduleDosGuestLaunch,
  scheduleWindowsLaunch,
  windows3xLaunchCommands,
  type WindowsLaunchCi,
} from '../windowsLaunch'
import { JSDOS_ASSET_VERSION, JSDOS_PATH, JSDOS_SCRIPT_INTEGRITY, jsdosBase, markJsdosEdgeFailed, markRuntimeEdgeBad } from '../paths'
import { onRuntimeEdgeBad } from '../runtimeEdgeRoute'
import { jsdosIceEndpoint, parseIpxAddress } from '../ipxAddress'
import { IpxOperationTimeout, registerIpxAliasWithTimeout, withIpxTimeout } from '../ipxRuntime'
import {
  DOS_MOUSE_SENSITIVITY_DEFAULT,
  dosMouseSpeedMultiplier,
  needsLockedAbsoluteDosMouse,
  needsRelativeWindowsGuestMouse,
  relativeWindowsMouseMovement,
  normalizeDosMouseSensitivity,
} from '../dosMouse'
import { createSockdriveSaveRunner } from '../sockdriveSave'
import {
  advanceLockedAbsolutePointer,
  isMouseEventWithinSurface,
  lockedAbsoluteContentRect,
  lockedAbsolutePointerAtClientPosition,
} from '../lockedAbsoluteMouse'
import {
  windowsGameCompatibilityDosboxConfig,
  windowsGameCompatibilityExtras,
  windowsGameCompatibilityRegistryImport,
  windowsGameNeedsDirectDrawFocusRefresh,
} from '../windowsGameCompatibility'
import {
  dosGameCompatibilityExecutable,
  dosGameCompatibilityExtras,
  dosGameCompatibilityLaunchArguments,
  dosGameCompatibilityStartupCommands,
} from '../dosGameCompatibility'
import {
  parseOptionalSockdrivePreloadJson,
  parseSockdriveWarmPlan,
  planSockdriveWarmFiles,
  sockdriveWarmFileLimit,
  sockdriveWarmBudget,
  sockdriveWarmConcurrency,
  sockdriveWarmDeadlineMs,
  runSockdriveWarmWithinDeadline,
  sockdriveRuntimePreloadMode,
  drainSockdriveWarmResponse,
  readBoundedResponseBytes,
  type SockdriveRuntimePreload,
  type SockdriveWarmFile,
  type SockdriveWarmPlan,
} from '../sockdriveWarm'

/** P2P 模式的撮合服务器。自建的话见 https://github.com/caiiiycuk/WebRTC-NET（Go） */
export const JSDOS_PEER_SERVER: string = import.meta.env.VITE_JSDOS_PEER_SERVER || 'https://net.dos.zone'

/** TURN / STUN 从自家后端拿（和 P2P 联机共用同一个接口） */
async function fetchIceServers(): Promise<RTCIceServer[]> {
  const fallback: RTCIceServer[] = [{ urls: 'stun:stun.l.google.com:19302' }]
  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), 4000)
  try {
    // same-origin 是构建配置值，不可直接拼成 URL；同源 API 必须请求站点自己的 ICE 配置，
    // 否则播放器会拿到空列表，受限 NAT 下的 IPX 房间就会在 WebRTC 握手阶段静默失败。
    const res = await fetch(jsdosIceEndpoint(import.meta.env.VITE_API_URL), {
      cache: 'no-store',
      signal: controller.signal,
    })
    if (!res.ok) return fallback
    const data = (await res.json()) as { iceServers?: RTCIceServer[] }
    return Array.isArray(data.iceServers) && data.iceServers.length ? data.iceServers : fallback
  } catch {
    return fallback
  } finally {
    window.clearTimeout(timer)
  }
}

/* ---------------- 音频探针 ---------------- */

/**
 * 把 js-dos 的声音拿出来给直播 / 录像用。
 *
 * js-dos 没有对外暴露音频节点，但它的声音链在**主线程**上：
 * `new AudioContext({sampleRate})` → `createScriptProcessor` → `GainNode` → `destination`。
 * 所以在它建上下文之前，包一层 `AudioContext` 构造器记下新建的上下文，再包一层
 * `AudioNode.prototype.connect` 记下「最后一个接到 destination 的节点」—— 那就是它的总输出。
 * `captureSources()` 把这个节点和它的上下文交出去，broadcast.ts / recorder 那边会再接一个
 * `createMediaStreamDestination()`，不影响本机播放。
 *
 * 以前这里写的是「音频在 AudioWorklet 里，外面拿不到」—— 不对，`audioWorklet: true` 只是
 * 传给 worker 侧的开关，主线程的输出链一直都是 ScriptProcessor。结果 DOS 直播和录像一直是哑的。
 *
 * 只装一次、装在全局上（js-dos 跑在主页面，不在 iframe 里）。记录用 WeakMap，不拖住上下文。
 */
/**
 * ⚠️ 存 WeakRef，不是强引用。
 *
 * 这个 patch 一装就永不撤，而且装在全局上 —— 此后**页面上任何模块**
 * （EmulatorJS / J2ME / webretro / jsnes）new 出来的 AudioContext 都会被记进来。
 * 以前是强引用数组：被钉住的上下文没法回收，连带它整条音频图
 * （ScriptProcessorNode 及其 onaudioprocess 闭包里捕获的 js-dos 内部对象）一起活着，
 * `destroy()` 也带不走。上限 8 条不是无界泄漏，但代价是最多 8 份「已销毁会话的完整音频链」常驻，
 * 而且浏览器对每文档的 AudioContext 数量是有上限的，撞上了新的一局就没声音。
 * 文件头那句「记录用 WeakMap，不拖住上下文」以前只对 audioOutOf 成立。
 */
const audioCreated: Array<{ ref: WeakRef<AudioContext>; at: number }> = []
const audioOutOf = new WeakMap<BaseAudioContext, AudioNode>()
let audioTapInstalled = false

function installAudioTap() {
  if (audioTapInstalled || typeof window === 'undefined') return
  audioTapInstalled = true
  try {
    const Native = window.AudioContext
    // WeakRef 无法可靠 polyfill；旧 Safari 选择「游戏照常有声、只是直播抓不到 DOS 声音」，
    // 不能为了附加能力把 AudioContext 构造本身变成一次 ReferenceError。
    if (typeof Native === 'function' && typeof WeakRef === 'function') {
      const Tapped = class extends Native {
        constructor(...args: ConstructorParameters<typeof AudioContext>) {
          super(...args)
          audioCreated.push({ ref: new WeakRef(this as AudioContext), at: Date.now() })
          // 只留最近几条：一局游戏就一个上下文，多的都是历史
          while (audioCreated.length > 8) audioCreated.shift()
        }
      }
      window.AudioContext = Tapped
    }
    const proto = AudioNode.prototype as unknown as { connect: (...a: unknown[]) => unknown }
    const nativeConnect = proto.connect
    proto.connect = function (this: AudioNode, ...args: unknown[]) {
      const dest = args[0]
      if (typeof AudioDestinationNode === 'function' && dest instanceof AudioDestinationNode) audioOutOf.set(this.context, this)
      return nativeConnect.apply(this, args)
    }
  } catch {
    // 装不上（老浏览器、被 CSP 冻结的原型）就算了：直播照常只是没声音，和以前一样
  }
}

/** 这一局 js-dos 建出来的声音链：挂载之后新建的、且有节点接到了 destination 的那个上下文 */
function findAudioOut(since: number): { audioNode: AudioNode; audioContext: AudioContext } | null {
  for (let i = audioCreated.length - 1; i >= 0; i--) {
    const { ref, at } = audioCreated[i]
    if (at < since) break
    const ctx = ref.deref()
    // 已经被回收了 —— 那它显然不是这一局正在响的那个
    if (!ctx || ctx.state === 'closed') continue
    const node = audioOutOf.get(ctx)
    if (node) return { audioNode: node, audioContext: ctx }
  }
  return null
}

type DosProps = {
  stop: () => Promise<void> | void
  /**
   * 把盘上的改动固化下来。js-dos v8 的 Player API。
   *
   * ⚠️ 返回值**不是**「存成功了没有」。看 js-dos 的实现：盘上一点改动都没有时
   * （persist() 返回 null），它只弹一句 no_changes_to_save 的提示，然后照样 return true，
   * 而 fsChanges.push 钩子压根不会被调用。只有它自己抛异常才返回 false。
   * 所以「到底存下来了没有」只能看 push 钩子有没有被调过 —— 见 fsSave()。
   */
  save?: () => Promise<boolean>
  setPaused?: (paused: boolean) => void
  setVolume?: (volume: number) => void
  setMouseSensitivity?: (sensitivity: number) => void
}

/** js-dos 的底层接口，ci-ready 事件里给出来 */
interface DosCi extends WindowsLaunchCi {
  pause: () => void
  resume: () => void
  width?: () => number
  height?: () => number
  screenshot: () => Promise<ImageData>
  sendKeyEvent: (keyCode: number, pressed: boolean) => void
  sendBackendEvent?: (payload: unknown) => void
  networkConnect?: (networkType: number, address: string) => Promise<void>
  networkDisconnect?: (networkType: number) => Promise<void>
  cancelNetworkConnect?: () => boolean
  cancelNetworkDisconnect?: () => boolean
  net?: () => DosIpxNet | null
  /** js-dos 补丁接口：只有玩家点开 / 加入 IPX 时才创建 WebRTC-NET。 */
  __8bitgoEnsureIpxNetwork?: () => Promise<DosIpxNet>
  /** 只释放本站按需创建的网络；共享网络由调用方持有。 */
  __8bitgoReleaseIpxNetwork?: () => void
  /** 相对鼠标位移（指针锁定 / 触屏拖动那一路）。js-dos 的界面层在事件发生时调它 */
  sendMouseRelativeMotion?: (x: number, y: number) => void
  /** 0～1 的绝对鼠标坐标；Windows 客体里的 DOSBox-X 集成鼠标驱动消费这一条。 */
  sendMouseMotion?: (x: number, y: number) => void
  /** 0 = 左键，1 = 其它键；适配器接管绝对坐标 DOS 的事件时要和移动包一起自己发送。 */
  sendMouseButton?: (button: number, pressed: boolean) => void
  /**
   * 只取 Sockdrive 写过的扇区（url + 压缩扇区表）；没有 Sockdrive 或没写过时为 null。
   * js-dos 8.5 的 CommandInterfaceOverTransportLayer 实例方法，见 fsSave() 里 Sockdrive 那一段。
   */
  persistSockdrives?: () => Promise<Uint8Array | null>
  /** js-dos 的完整文件层差异包；qcow2 guest 只允许过滤后保存 GAME/ 下的游戏盘改动。 */
  persist?: (onlyChanges?: boolean) => Promise<Uint8Array | null>
  /** HDI 是单个可写磁盘文件，需要通过 js-dos 工作线程读取当前内容。 */
  fsReadFile?: (path: string) => Promise<Uint8Array>
  exit: () => Promise<void>
}

interface DosIpxNet {
  peerId: number
  connected: Set<number>
  registerAlias: (alias: string) => Promise<void>
  unregisterAlias: (alias: string) => void
  queryAliases: (query: string) => Promise<Array<{ peerId: number }>>
  shutdown?: () => void
}

/**
 * 「鼠标上下反转」按游戏记在浏览器里。
 *
 * 为什么按游戏而不是全局：Build 引擎那批 DOS 射击游戏（毁灭公爵 3D、影武者、血祭、Redneck
 * Rampage）出厂默认是飞行摇杆式 —— 鼠标前推 = 低头（DUKE3D.CFG 里 MouseAimingFlipped = 0），
 * 当年得进 SETUP.EXE 才能翻过来，网页里玩家进不了 SETUP；而雷神之锤默认就是正常方向，
 * 毁灭战士压根没有上下视角。一个全局开关会让玩家在两类游戏之间来回切。
 */
const MOUSE_INVERT_KEY = '8bitgo.dos.mouseInvertY'
const MOUSE_SENSITIVITY_KEY = '8bitgo.dos.mouseSensitivity'
const mouseInvertStore = {
  read(game: string): boolean {
    try {
      return localStorage.getItem(`${MOUSE_INVERT_KEY}:${game}`) === '1'
    } catch {
      return false
    }
  },
  write(game: string, on: boolean) {
    try {
      if (on) localStorage.setItem(`${MOUSE_INVERT_KEY}:${game}`, '1')
      else localStorage.removeItem(`${MOUSE_INVERT_KEY}:${game}`)
    } catch {
      /* 隐私模式 / 存储满了：这一局还是反转的，只是下次记不住 */
    }
  },
}

/**
 * js-dos 自带的灵敏度是全站共用 localStorage，而且 kiosk 模式下玩家看不到它的滑块。
 * 不同游戏自己的鼠标驱动 / 内置速度差异很大，因此另存一份逐游戏值，再显式传给引擎。
 */
const mouseSensitivityStore = {
  read(game: string): number {
    try {
      return normalizeDosMouseSensitivity(localStorage.getItem(`${MOUSE_SENSITIVITY_KEY}:${game}`))
    } catch {
      return DOS_MOUSE_SENSITIVITY_DEFAULT
    }
  },
  write(game: string, value: number) {
    try {
      localStorage.setItem(`${MOUSE_SENSITIVITY_KEY}:${game}`, String(normalizeDosMouseSensitivity(value)))
    } catch {
      /* 无痕模式 / 配额异常只影响记忆，当前这一局仍立即生效 */
    }
  },
}

/**
 * 把 js-dos 送进 DOSBox 的相对鼠标位移包一层，按需把上下取负。
 *
 * js-dos 8 的界面层是在每次指针事件里调 `ci.sendMouseRelativeMotion(dx, dy)`（dist 里看过，
 * dx/dy 直接来自 movementX/Y，没有任何取负），而且调的就是 ci-ready 交出来的这个对象 ——
 * 所以在实例上盖一个同名方法就够了，不用碰引擎。`inverted` 是现读的，切开关立刻生效。
 * 绝对坐标那条 `sendMouseMotion` 不碰：反了 Y 光标会镜像，菜单点不准。
 */
function hookMouseInvert(c: DosCi, inverted: () => boolean): () => void {
  const raw = c.sendMouseRelativeMotion
  if (typeof raw !== 'function') return () => {}
  const wrapped = (x: number, y: number) => raw.call(c, x, inverted() ? -y : y)
  c.sendMouseRelativeMotion = wrapped
  return () => {
    // ci-ready 理论上只到一次，但后端重连会再到；只拆自己的这一层，避免重复包裹后 Y 轴
    // 反转两次变回正常，也避免未来别的输入扩展装在我们之后时被清理函数误删。
    if (c.sendMouseRelativeMotion === wrapped) c.sendMouseRelativeMotion = raw
  }
}

/**
 * DOS / Windows 3.x / 9x 的画面都是给 4:3 显像管看的，像素本来就不是方的。js-dos 默认
 * `renderAspect: 'AsIs'` 按帧缓冲的像素比例显示：320×200（绝大多数 VGA 游戏、《主题医院》
 * 的教授主菜单）、640×400、720×400 文本模式都会被横向拉宽 20%～35%，圆变椭圆、人物变胖。
 * 2026-11-05 在《主题医院》实测：320×200 主菜单被放成 761×476（1.6:1）。
 * 640×480 / 800×600 / 1024×768 本来就是 4:3，不受影响。
 *
 * ⚠️ 绝对坐标桥（hookCapturedAbsoluteMouse）必须同步按这个比例换算，见那里的 contentRect。
 */
const JSDOS_RENDER_ASPECT = '4/3'
const JSDOS_DISPLAY_ASPECT = { width: 4, height: 3 }

/**
 * Windows 客体与原生 DOS 的绝对坐标游戏不能只在 ci 上“替换相对位移方法”。js-dos 的桌面
 * kiosk 路径会自己负责 Pointer Lock，而 Layers / 触屏路径又有另一套事件层；上游一旦调整
 * effect 的挂载顺序，我们替换的方法可能被旧闭包绕过，结果就是绝对坐标修复看似启用，
 * 游戏里仍只在四角跳。
 *
 * 这里让适配器完整接管这类游戏的指针事件：正常浏览器仍是第一次点击立即锁定，锁定后的相对
 * 位移在本站转换成 0～1；Pointer Lock 被浏览器拒绝时则退回未锁定的绝对坐标，至少保证光标和
 * 点击可用。
 *
 * ⚠️ Windows 客体也必须走这里。Chromium WebView / 内置浏览器会拒绝上游请求的
 * `unadjustedMovement`，随后普通 Pointer Lock 也可能报 UnknownError；上游每次点击都只重试
 * 捕获、不向客体发鼠标键，于是《帝国时代》菜单看得见却一个按钮都点不了。本站自己的请求不带
 * unadjustedMovement，并在拒绝后补发首次点击，既保留能锁定时的体验，也让受限 WebView 可玩。
 */
function hookCapturedDosMouse(
  c: DosCi,
  host: HTMLElement,
  inverted: () => boolean,
  sensitivity: () => number,
  relative: boolean,
): () => void {
  const rawAbsolute = c.sendMouseMotion
  const rawRelative = c.sendMouseRelativeMotion
  const rawButton = c.sendMouseButton
  if (typeof rawButton !== 'function' || typeof (relative ? rawRelative : rawAbsolute) !== 'function') {
    console.warn('[jsdos] 当前运行时缺少所需鼠标接口，已退回引擎输入')
    return hookMouseInvert(c, inverted)
  }

  let lastClient: { x: number; y: number } | null = null
  const sendRelative = (dx: number, dy: number) => {
    const movement = relativeWindowsMouseMovement(dx, dy, sensitivity(), inverted())
    rawRelative!.call(c, movement.x, movement.y)
  }
  let pointer = { x: 0.5, y: 0.5 }
  let captureUnavailable = false
  type CaptureAttempt = {
    button: number
    released: boolean
    startedAt: number
    timeout: number | null
  }
  let pendingCapture: CaptureAttempt | null = null
  const pressed = new Set<number>()
  const releaseTimers = new Set<number>()
  const activeLockedSurface = () => {
    const locked = document.pointerLockElement
    return locked instanceof HTMLElement && host.contains(locked) ? locked : null
  }
  const pointerSurface = (target?: EventTarget | null) => {
    if (target instanceof Element && host.contains(target)) {
      // 游戏覆盖层偶尔会把提示/光标节点放在自己的子树里；closest 让这些节点继续归属于画面，
      // 否则用户一碰到提示框，后续移动与点击会被 host 捕获监听器静默丢弃。
      const candidate = target.closest('canvas, .emulator-mouse-overlay')
      if (candidate instanceof HTMLElement && host.contains(candidate)) return candidate
      const locked = activeLockedSurface()
      return locked && locked.contains(target) ? locked : null
    }
    // 只有摇杆等合成相对位移没有 DOM target，才允许回退到当前锁定层/默认画布；不能把 host
    // 里其它按钮的事件误认成游戏输入。
    if (target != null) return null
    return activeLockedSurface() ?? host.querySelector<HTMLElement>('canvas, .emulator-mouse-overlay')
  }
  // js-dos 按 renderAspect 把 canvas 元素本身缩成显示比例（见 JSDOS_RENDER_ASPECT），帧缓冲再被拉伸
  // 铺满它；所以坐标要以 canvas 的矩形为准，不能再按 ci.width()/height() 的像素比例扣黑边 ——
  // 320×200 帧在 4:3 画布里会被误算成一块 16:10 的内容，上下各丢 10% 的可点区域。覆盖层事件
  // 同样换算到 canvas；canvas 尚未被缩放（首帧前）时按 4:3 在其中居中，结果与之后一致。
  const contentRect = (surface: HTMLElement) => {
    const canvas = surface.tagName === 'CANVAS' ? surface : host.querySelector<HTMLElement>('canvas') ?? surface
    return lockedAbsoluteContentRect(canvas.getBoundingClientRect(), JSDOS_DISPLAY_ASPECT)
  }
  const eventButton = (event: PointerEvent | MouseEvent) => event.button === 0 ? 0 : 1
  const ownsEvent = (event: Event) => {
    const target = event.target
    if (!(target instanceof Node)) return null
    const surface = pointerSurface(target)
    return isMouseEventWithinSurface(target, surface) ? surface : null
  }
  const takeEvent = (event: Event) => {
    // 监听器在 host 的捕获阶段；拦住 js-dos 自己那套相对/绝对处理，避免同一次移动发出两份包。
    event.preventDefault()
    event.stopPropagation()
  }
  const sendClientPosition = (event: PointerEvent | MouseEvent, surface: HTMLElement, moving = false) => {
    if (relative) {
      // WebView 拒绝锁定时仍可拖动；首次进入只记坐标，避免把页面坐标当作位移。
      if (moving && lastClient) sendRelative(event.clientX - lastClient.x, event.clientY - lastClient.y)
      lastClient = { x: event.clientX, y: event.clientY }
      return
    }
    pointer = lockedAbsolutePointerAtClientPosition(event.clientX, event.clientY, contentRect(surface))
    rawAbsolute!.call(c, pointer.x, pointer.y)
  }
  const pressButton = (button: number) => {
    if (pressed.has(button)) return
    pressed.add(button)
    rawButton.call(c, button, true)
  }
  const releaseButton = (button: number) => {
    if (!pressed.delete(button)) return
    rawButton.call(c, button, false)
  }
  const releaseAllButtons = () => {
    for (const button of pressed) releaseButton(button)
  }
  const clearCaptureAttempt = (attempt: CaptureAttempt) => {
    if (attempt.timeout !== null) window.clearTimeout(attempt.timeout)
    attempt.timeout = null
    if (pendingCapture === attempt) pendingCapture = null
  }
  const cancelPendingCapture = () => {
    if (pendingCapture) clearCaptureAttempt(pendingCapture)
  }
  const finishFailedCapture = (attempt: CaptureAttempt) => {
    if (pendingCapture !== attempt) return
    // 旧请求的迟到结果不能把新一轮捕获判成失败；否则后续点击会永久绕过 Pointer Lock。
    captureUnavailable = true
    clearCaptureAttempt(attempt)
    // 拒绝通常同步或在下一微任务到达。太迟才失败就不能补发陈旧点击，避免误触数秒后的菜单。
    if (Date.now() - attempt.startedAt > 1_000) return
    pressButton(attempt.button)
    if (attempt.released) {
      const timer = window.setTimeout(() => {
        releaseTimers.delete(timer)
        releaseButton(attempt.button)
      }, 60)
      releaseTimers.add(timer)
    }
  }
  const beginCapture = (surface: HTMLElement, button: number) => {
    const attempt: CaptureAttempt = {
      button,
      released: false,
      startedAt: Date.now(),
      timeout: null,
    }
    pendingCapture = attempt
    // 老 Safari 的 requestPointerLock 返回 void；另外也有 WebView 会既不 resolve 也不发 error。
    // 先设兜底计时器，确保这两种实现不会把第一下点击永久吃掉。
    attempt.timeout = window.setTimeout(() => finishFailedCapture(attempt), 750)
    try {
      // 不请求 unadjustedMovement：保留玩家系统鼠标加速，与站外桌面手感一致。
      const result = surface.requestPointerLock() as Promise<void> | undefined
      if (result && typeof result.then === 'function') {
        // 个别 WebView 只在显式 catch 时才把 Pointer Lock 拒绝标成已处理；末尾再收一次口，
        // 防止降级过程中任何输入接口异常变成全局 unhandledrejection，污染线上错误监控。
        void result
          .then(() => {
            // 有些 WebView 会先兑现 Promise，却既没进入锁定也不发 pointerlockchange。
            // 只有真正持有锁才算成功；否则保留 750ms 兜底，不能永久吞掉第一次点击。
            if (activeLockedSurface()) clearCaptureAttempt(attempt)
          })
          .catch(() => finishFailedCapture(attempt))
          .catch((error: unknown) => console.warn('[jsdos] 鼠标捕获降级失败', error))
      }
    } catch {
      finishFailedCapture(attempt)
    }
  }
  const onStart = (event: PointerEvent | MouseEvent) => {
    const surface = ownsEvent(event)
    if (!surface) return
    takeEvent(event)
    const locked = activeLockedSurface()
    // Pointer Lock 后 clientX/Y 会冻结在锁定点；再按它校准会让每次点击都把游戏光标拉回旧位置。
    if (!locked) sendClientPosition(event, surface)

    const button = eventButton(event)
    if (!locked && !captureUnavailable) {
      beginCapture(surface, button)
      // 第一下只负责捕获，和 js-dos 原生行为一致，避免点进画面时误按菜单。
      return
    }

    pressButton(button)
  }
  const onMove = (event: PointerEvent | MouseEvent) => {
    const surface = ownsEvent(event)
    if (!surface) return
    takeEvent(event)
    const locked = activeLockedSurface()
    if (locked) {
      if (relative) {
        sendRelative(event.movementX, event.movementY)
        return
      }
      // 与 js-dos 上游一致：先把单帧异常尖峰截到 ±50，再应用逐游戏灵敏度。
      const scale = dosMouseSpeedMultiplier(sensitivity())
      const dx = Math.max(-50, Math.min(50, event.movementX)) * scale
      const dy = Math.max(-50, Math.min(50, event.movementY)) * scale
      // 锁定元素可能是 canvas，但事件被覆盖层接收；用锁定元素的尺寸，不能回退到冻结的 clientX/Y。
      pointer = advanceLockedAbsolutePointer(pointer, dx, dy, contentRect(locked), inverted())
      rawAbsolute!.call(c, pointer.x, pointer.y)
    } else {
      // 浏览器 / WebView 不允许 Pointer Lock 时仍可用画面内的鼠标操作。
      sendClientPosition(event, surface, true)
    }
  }
  const onEnd = (event: PointerEvent | MouseEvent) => {
    const surface = ownsEvent(event)
    // 未锁定时拖出画布再松开，pointerup 会落在 host 外；仍必须放键，不能留下“永久按住”。
    if (surface) takeEvent(event)
    if (event.type === 'pointercancel') {
      cancelPendingCapture()
      releaseAllButtons()
      return
    }
    const button = eventButton(event)
    if (pendingCapture?.button === button) {
      pendingCapture.released = true
      return
    }
    releaseButton(button)
  }
  const onPointerLockChange = () => {
    lastClient = null
    if (activeLockedSurface()) {
      captureUnavailable = false
      cancelPendingCapture()
    } else {
      // Esc、全屏切换或浏览器夺走 Pointer Lock 时，DOM 不保证再补一个 pointerup。
      releaseAllButtons()
    }
  }
  const onPointerLockError = () => {
    if (pendingCapture) finishFailedCapture(pendingCapture)
  }
  const onBlur = () => {
    lastClient = null
    cancelPendingCapture()
    releaseAllButtons()
  }
  const onFullscreenChange = () => {
    // WebView 在普通模式可能禁用 Pointer Lock、进入原生全屏后却允许；切换后给它一次重新探测机会。
    captureUnavailable = false
    cancelPendingCapture()
    releaseAllButtons()
  }

  const pointerEvents = typeof PointerEvent === 'function'
  const startEvent = pointerEvents ? 'pointerdown' : 'mousedown'
  const moveEvent = pointerEvents ? 'pointermove' : 'mousemove'
  const endEvents = pointerEvents ? ['pointerup', 'pointercancel'] : ['mouseup']
  host.addEventListener(startEvent, onStart as EventListener, true)
  host.addEventListener(moveEvent, onMove as EventListener, true)
  const onLeave = () => { lastClient = null }
  host.addEventListener('pointerleave', onLeave)
  // 放键监听在 document：未锁定降级时，拖出画布再松开也能收得到。
  for (const type of endEvents) document.addEventListener(type, onEnd as EventListener, true)
  document.addEventListener('pointerlockchange', onPointerLockChange)
  document.addEventListener('pointerlockerror', onPointerLockError)
  document.addEventListener('fullscreenchange', onFullscreenChange)
  window.addEventListener('blur', onBlur)

  /*
    手柄右摇杆和触屏鼠标板的「相对位移」也要换算成绝对坐标。Windows 客体和大富翁3 这类绝对坐标游戏只认
    绝对位置：原样把相对包送进去，光标只会在四角跳（与 §2.8.5 同一症状）。这里与锁定后的
    真实鼠标共用同一个 pointer，摇杆和鼠标交替使用时光标不会跳回旧位置。
  */
  const relativeInput = (dx: number, dy: number) => {
    if (relative) {
      rawRelative!.call(c, dx, inverted() ? -dy : dy)
      return
    }
    const surface = activeLockedSurface() ?? pointerSurface()
    if (!surface) return
    pointer = advanceLockedAbsolutePointer(pointer, dx, dy, contentRect(surface), inverted())
    rawAbsolute!.call(c, pointer.x, pointer.y)
  }
  c.sendMouseRelativeMotion = relativeInput

  return () => {
    if (c.sendMouseRelativeMotion === relativeInput) c.sendMouseRelativeMotion = rawRelative
    host.removeEventListener(startEvent, onStart as EventListener, true)
    host.removeEventListener(moveEvent, onMove as EventListener, true)
    host.removeEventListener('pointerleave', onLeave)
    for (const type of endEvents) document.removeEventListener(type, onEnd as EventListener, true)
    document.removeEventListener('pointerlockchange', onPointerLockChange)
    document.removeEventListener('pointerlockerror', onPointerLockError)
    document.removeEventListener('fullscreenchange', onFullscreenChange)
    window.removeEventListener('blur', onBlur)
    for (const timer of releaseTimers) window.clearTimeout(timer)
    releaseTimers.clear()
    cancelPendingCapture()
    releaseAllButtons()
    const locked = document.pointerLockElement
    if (locked && host.contains(locked)) document.exitPointerLock()
  }
}

function hookCapturedAbsoluteMouse(c: DosCi, host: HTMLElement, inverted: () => boolean, sensitivity: () => number) {
  return hookCapturedDosMouse(c, host, inverted, sensitivity, false)
}

/** 帝国时代 2 需要原生相对位移，浏览器拒绝锁定时仍保留画面内操作。 */
function hookCapturedRelativeWindowsMouse(c: DosCi, host: HTMLElement, inverted: () => boolean, sensitivity: () => number) {
  return hookCapturedDosMouse(c, host, inverted, sensitivity, true)
}

/**
 * DOSBox 的键码（js-dos 的 KBD_* 常量）。DOS 游戏没有统一的手柄标准，
 * 这里按「方向键 + Ctrl/Alt/空格/回车」这套最通用的键位映射，
 * 大部分 DOS 动作游戏（毁灭战士、波斯王子之类）默认键位都在里面。
 */
const KBD = {
  right: 262,
  left: 263,
  down: 264,
  up: 265,
  esc: 256,
  enter: 257,
  tab: 258,
  space: 32,
  leftShift: 340,
  leftCtrl: 341,
  leftAlt: 342,
} as const

const DOS_PAD_MAP: Record<number, number> = {
  [GP.UP]: KBD.up,
  [GP.DOWN]: KBD.down,
  [GP.LEFT]: KBD.left,
  [GP.RIGHT]: KBD.right,
  [GP.A]: KBD.leftCtrl,
  [GP.B]: KBD.leftAlt,
  [GP.X]: KBD.space,
  [GP.Y]: KBD.leftShift,
  [GP.START]: KBD.enter,
  [GP.SELECT]: KBD.esc,
  [GP.L1]: KBD.tab,
}
/**
 * 手柄的肩键映射成鼠标按键：R1 = 左键（射击类游戏的开火），R2 = 右键。
 *
 * 单独走一条通道，不和上面那张键盘表混：鼠标键得调 `ci.sendMouseButton` 而不是
 * `ci.sendKeyEvent`，所以 gamepad 桥要的是「按键下标 → 鼠标键编号(0/1)」这张表，
 * 由 `mouseButtonSend` 接住。这样射击游戏手柄玩家就能「左摇杆走、右摇杆瞄准、R1 开火」，
 * 不必去碰屏幕键盘。R1/R2 在 DOS_PAD_MAP 里没出现，所以和键盘表不会重叠。
 */
const DOS_PAD_MOUSE_BUTTONS: Record<number, 0 | 1> = {
  [GP.R1]: 0,
  [GP.R2]: 1,
}
/**
 * 屏幕手柄（TouchPad）的键位**不在这里写死** —— 和 DOS_PAD_MAP 不同，它是可以改的
 * （主机模拟器的按钮是 A/B，DOS 的按钮是「键盘上的某个键」，每款游戏都不一样）。
 * 默认表、换算、以及按游戏存取都在 ../dosPad.ts，这里只负责读出来喂给引擎。
 */

type DosFn = (el: HTMLElement, options: Record<string, unknown>) => DosProps

/**
 * 普通 DOS 包：引擎壳起来以后再给 DOSBox 多少**前台**时间建好命令接口。
 * 要覆盖弱网下载 1.4MB wasm、几百 MB 预制包在 worker 里解压和低端机编译；这只是失败判定，
 * 正常会话 ci-ready 一到就立即放行，不会因此多等。
 */
const PLAIN_DOS_CI_BUDGET_MS = 180_000
const PLAIN_DOS_ENGINE_BUDGET_MS = 60_000
/**
 * 自动检查点：定期把游戏盘差异落到浏览器，离开 / 切后台 / 拆会话时再补一次。
 * 最早只给 Windows 客体（内存盘不能靠关页保存）；2026-11-15 起普通 DOS 和纯 DOS 流式盘也一样，
 * 以前它们只能靠玩家先在游戏里存盘、再点工具栏「保存进度」，漏了第二步就丢进度。
 */
const DOS_AUTOSAVE_INTERVAL_MS = 60_000

/** js-dos 是全局脚本，整页只加载一次 */
let loading: Promise<DosFn> | null = null
/** 加速入口上的 js-dos.js 约 320KB；25 秒无响应就尽早切回源站。 */
export const JSDOS_EDGE_SCRIPT_TIMEOUT_MS = 25_000
/** 源站没有可用的第三条线路，给较慢但仍能传输的弱网多留时间，同时早于播放器 120 秒看门狗。 */
export const JSDOS_ENTRY_TIMEOUT_MS = 60_000
function loadJsDos(): Promise<DosFn> {
  if (loading) return loading
  const win = window as unknown as { Dos?: DosFn }
  if (win.Dos) return Promise.resolve(win.Dos)

  /*
    ⚠️ 必须在 <script> 插进去**之前**：js-dos 的 store 在模块求值时就把 jspi 开关
    从 localStorage 读死了，之后没有任何 Dos() 参数能改它。见 ../jspiFlag.ts。
  */
  // 这里还没选本局的后端；JSPI 只对 DOSBox-X 生效，不能把普通 DOS 局误报成 Windows 客体。
  armJspi()

  const loadFrom = async (root: string): Promise<DosFn> => {
    const css = document.createElement('link')
    css.rel = 'stylesheet'
    css.href = `${root}js-dos.css`
    document.head.appendChild(css)

    // 预热链先判出加速入口失速时，取消正在等的脚本请求，不必再耗满入口时限。
    const controller = root !== JSDOS_PATH ? new AbortController() : undefined
    const stopEdgeWatch = controller
      ? onRuntimeEdgeBad('jsdos', () => {
          console.warn(`[jsdos] 加速入口已判坏，${root}js-dos.js 不再等待`)
          controller.abort(new Error('js-dos 加速入口已判坏'))
        })
      : () => {}
    try {
      return await loadJsdosScript(document, `${root}js-dos.js`, () => win.Dos, {
        timeoutMs: root === JSDOS_PATH ? JSDOS_ENTRY_TIMEOUT_MS : JSDOS_EDGE_SCRIPT_TIMEOUT_MS,
        signal: controller?.signal,
        // 自托管固定版本在同一次下载中做浏览器原生 SRI；自定义 latest CDN 没有本站可信摘要。
        integrity: rootHasPinnedJsdosVersion(root) ? JSDOS_SCRIPT_INTEGRITY : undefined,
      })
    } catch (error) {
      css.remove()
      throw error
    } finally {
      stopEdgeWatch()
    }
  }

  const root = jsdosBase()
  loading = loadFrom(root).catch(async (error) => {
    if (root === JSDOS_PATH) throw error
    console.warn(`[jsdos] ${root}js-dos.js 加载失败或超时，改走同源 ${JSDOS_PATH}`, error)
    // 入口脚本自身失败是线路的硬证据；只在这时持久化坏线状态两小时。
    markRuntimeEdgeBad('jsdos')
    return loadFrom(JSDOS_PATH)
  }).catch((e) => {
    loading = null // 允许下次重试
    throw e
  })
  return loading
}

function rootHasPinnedJsdosVersion(root: string): boolean {
  try {
    const path = new URL(root, window.location.href).pathname
    return path.split('/').includes(`v${JSDOS_ASSET_VERSION}`)
  } catch {
    return false
  }
}

async function readRom(
  game: File | string,
  onProgress?: (p: LoadProgress) => void,
  signal?: AbortSignal,
  windowsGuest = false,
  preferReadyBundleBlob = false,
  onRomLoadStart?: () => void,
  onRomNetworkStage?: (stage: 'start' | 'first-byte' | 'complete') => void,
): Promise<
  | { name: string; buf: ArrayBuffer; bundleBlob?: undefined }
  | { name: string; bundleBlob: Blob; buf?: undefined }
> {
  onRomLoadStart?.()
  const loadLimits = dosLoadLimitsForBrowser()
  const arrayBufferLimit = loadLimits.arrayBufferBytes
  const bundleBlobLimit = loadLimits.bundleBlobBytes
  const bundleUnpackedLimit = loadLimits.bundleUnpackedBytes
  if ((!preferReadyBundleBlob || windowsGuest) && typeof game === 'string' && isRomPackUrl(game)) {
    const header = await inspectRemoteRomPack(game, signal)
    if (header && header.originalSize > arrayBufferLimit) {
      const mib = (header.originalSize / 1024 ** 2).toFixed(0)
      const limitMib = (arrayBufferLimit / 1024 ** 2).toFixed(0)
      throw new Error(windowsGuest
        ? `这款大型 Windows 游戏解包后约 ${mib} MiB，超过此设备的安全内存载入上限（${limitMib} MiB）；已停止下载，请先发布并绑定 Sockdrive。`
        : `这款 DOS 游戏解包后约 ${mib} MiB，超过此设备的安全内存载入上限（${limitMib} MiB）；请移除附加文件或使用内存更大的设备。`)
    }
  }

  /*
    已经带 .jsdos/dosbox.conf 的普通 DOS 包不需要重打。远端大包必须在这里、也就是
    `loadGameBytes()` 申请完整 ArrayBuffer **之前**分流；先走旧路再“优化”已经来不及了。
    本地文件同样只读 ZIP 尾部判断，503MB 拖进页面也不再先复制成一整块内存。
  */
  if (preferReadyBundleBlob) {
    if (typeof game === 'string') {
      const loaded = await prepareRemoteDosBundle(
        game,
        onProgress,
        signal ?? new AbortController().signal,
        bundleBlobLimit,
        bundleUnpackedLimit,
        onRomNetworkStage,
      )
      if (loaded.ready) return { name: loaded.name, bundleBlob: loaded.blob }
      if (loaded.blob.size > arrayBufferLimit) {
        throw new Error(`大型 DOS 包缺少 .jsdos/dosbox.conf，超过此设备的安全内存载入上限（${(arrayBufferLimit / 1024 ** 2).toFixed(0)} MiB）；请重新打包或使用内存更大的设备`)
      }
      // 非预制 bundle 必须转成连续字节才能补配置；切换游戏时不应继续读取数百 MB 的 Blob。
      return {
        name: loaded.name,
        buf: await readBlobRange(loaded.blob, 0, loaded.blob.size, ROM_PACK_READ_TIMEOUT_MS, signal),
      }
    }

    if (game.size > bundleBlobLimit) {
      throw new Error(`DOS 游戏包超过此设备的安全载入上限（${(bundleBlobLimit / 1024 ** 2).toFixed(0)} MiB）；大型游戏请使用 Sockdrive 或更高内存设备`)
    }
    const magic = new Uint8Array(await readBlobRange(game, 0, 4, 10_000, signal))
    if (magic[0] === 0x50 && magic[1] === 0x4b) {
      if (await isReadyJsdosBundleBlob(game, 30_000, signal, bundleUnpackedLimit)) {
        onProgress?.({ phase: 'rom', loaded: game.size, total: game.size, ratio: 1, cached: true })
        return { name: game.name, bundleBlob: game }
      }
    }
  }
  // 需要 ArrayBuffer 重打包的 DOS 路径按设备限量；大包先走 Blob 透传，不能让手机标签页被连续分配杀掉。
  const limits = { maxBytes: arrayBufferLimit, maxUnpackedBytes: arrayBufferLimit }
  const loaded = await loadGameBytes(game, onProgress, signal, limits, undefined, onRomNetworkStage)
  return { name: loaded.name, buf: loaded.data }
}

/**
 * 取回后台配的附加文件（资料片 / 补丁），见 lib/dosExtras.ts。
 *
 * ⚠️ 取不到就**抛错**，不静默跳过。这份清单是后台一条条配上去的：少一条要么是 key 填错
 * （永远不会自己好），要么这一局本来就跑不成预期的样子。静默继续的结果是玩家进游戏找不到
 * 资料片关卡，回来说「你们这个扩展包是假的」，而日志里干干净净什么都没有。
 * 真·网络抖动那一路本来也会先把游戏 ROM 本身打掉，不会单独卡在这里。
 *
 * 最多三路并行。资料片已不全是几 MB（有的接近 500MB），完全串行会把开局时间直接相加；
 * 全部一起开又会抢系统镜像的连接和内存。每条仍单独包装错误，所以后台能看到准确文件名。
 * 下载走共用的失速保护，避免一个永远不结束的 fetch 把加载遮罩永久钉住。
 */
async function loadExtras(
  list: readonly { url: string; path: string }[] | undefined,
  signal: AbortSignal,
): Promise<ExtraFile[]> {
  if (!list?.length) return []
  const limits = dosLoadLimitsForBrowser()
  const out: ExtraFile[] = []
  let cursor = 0
  let completedBytes = 0
  let reservedBytes = 0
  const worker = async () => {
    for (;;) {
      const index = cursor++
      if (index >= list.length) return
      const { url, path } = list[index]
      if (!url) throw new Error(`附加文件「${path}」没有可用地址（ROM 存储没配好？）`)
      const remainingBudget = limits.extraTotalBytes - completedBytes - reservedBytes
      const maxBytes = Math.min(limits.extraFileBytes, remainingBudget)
      if (maxBytes <= 0) throw new Error(`附加文件「${path}」超过此设备的 DOS 附加文件总载入上限`)
      reservedBytes += maxBytes
      let buf: ArrayBuffer
      try {
        buf = await fetchWithProgress(url, {
          signal,
          phase: 'assets',
          maxBytes,
          preallocateKnownLength: true,
          alternateUrls: alternateRomUrls(url),
          check: assertDosExtraResponse,
        })
      } catch (e) {
        const failure = new Error(`附加文件「${path}」下载失败（${e instanceof Error ? e.message : String(e)}）`, { cause: e })
        if (isRomNetworkFailure(e)) markRomNetworkFailure(failure)
        throw failure
      } finally {
        reservedBytes -= maxBytes
      }
      if (!buf.byteLength) throw new Error(`附加文件「${path}」是空的`)
      completedBytes += buf.byteLength
      if (completedBytes > limits.extraTotalBytes) throw new Error(`附加文件总量超过此设备的 DOS 安全载入上限`)
      out[index] = { path, data: new Uint8Array(buf) }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limits.extraConcurrency, list.length) }, worker))
  return out
}

const SOCKDRIVE_METADATA_LIMIT = 1024 * 1024
/*
 * 2026-10-18 之前 Worker 的 Cache API 会在 HIT 时丢掉 Content-Encoding、却保留 Brotli 原字节。
 * 浏览器又把那份坏响应按 immutable 存一年，单修 Worker 也救不回已经中招的设备。每个版本目录
 * 成功强制重取一次元数据、热点清单和启动块后记住代次；以后仍走长缓存，不让修复变成永久重下。
 */
const SOCKDRIVE_HTTP_CACHE_REPAIR = 'content-encoding-v2'
const sockdriveCacheRepaired = new Set<string>()

function sockdriveCacheRepairKey(url: string): string {
  const hash = (seed: number) => {
    let value = seed >>> 0
    for (let i = 0; i < url.length; i++) value = Math.imul(value ^ url.charCodeAt(i), 0x01000193) >>> 0
    return value.toString(16).padStart(8, '0')
  }
  return `8bitgo.sockdrive.http-cache.${hash(0x811c9dc5)}${hash(0x9e3779b9)}`
}

function sockdriveCacheMode(url: string): RequestCache {
  if (sockdriveCacheRepaired.has(url)) return 'force-cache'
  try {
    if (localStorage.getItem(sockdriveCacheRepairKey(url)) === SOCKDRIVE_HTTP_CACHE_REPAIR) {
      sockdriveCacheRepaired.add(url)
      return 'force-cache'
    }
  } catch {
    /* 隐私模式拿不到 localStorage 时，每次新页面重验一次；正确性优先于这十几 MB 的热点缓存。 */
  }
  return 'reload'
}

function rememberSockdriveCacheRepair(url: string): void {
  sockdriveCacheRepaired.add(url)
  try { localStorage.setItem(sockdriveCacheRepairKey(url), SOCKDRIVE_HTTP_CACHE_REPAIR) } catch {
    /* 当前页面的 Set 已避免重复下载；存储不可用不影响开局。 */
  }
}

function markSockdriveNetworkError<T>(error: T): T {
  const message = String((error as { message?: unknown } | null)?.message ?? error ?? '')
  if (isRomNetworkFailure(error) || /(?:HTTP (?:408|425|429|5\d\d)\b|秒没有收到(?:数据|响应))/i.test(message)) {
    return markRomNetworkFailure(error)
  }
  return error
}

async function readSockdrivePreloadProfile(
  url: string,
  plan: SockdriveWarmPlan,
  signal: AbortSignal,
  cache: RequestCache,
): Promise<number[] | null> {
  const controller = new AbortController()
  const relayAbort = () => controller.abort(signal.reason)
  if (signal.aborted) relayAbort()
  else signal.addEventListener('abort', relayAbort, { once: true })
  const timer = window.setTimeout(() => controller.abort(), 12_000)
  const cleanup = () => {
    window.clearTimeout(timer)
    signal.removeEventListener('abort', relayAbort)
  }
  let response: Response
  try {
    response = await fetch(`${url}/preload_ranges.metaj`, {
      signal: controller.signal,
      cache,
    })
  } catch (error) {
    cleanup()
    if (signal.aborted) throw error
    // 本站仍按主清单做受限预热，但不再让上游重试：它会把 Worker 的 JSON 错误体误当成数组。
    console.warn('[jsdos] Sockdrive 热点清单读取失败，退回主清单的受限预热', error)
    return null
  }
  if (response.status === 404) {
    void response.body?.cancel().catch(() => {})
    cleanup()
    return null
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {})
    cleanup()
    console.warn(`[jsdos] Sockdrive 热点清单返回 HTTP ${response.status}，退回主清单的受限预热`)
    return null
  }
  let bytes: Uint8Array
  try {
    bytes = await readBoundedResponseBytes(response, SOCKDRIVE_METADATA_LIMIT)
  } catch (error) {
    if (signal.aborted) throw error
    console.warn('[jsdos] Sockdrive 热点清单正文读取失败，退回主清单的受限预热', error)
    return null
  } finally {
    cleanup()
  }
  const parsed = parseOptionalSockdrivePreloadJson(new TextDecoder().decode(bytes), plan.rangeCount, plan.dropped)
  if (parsed.ranges === null) {
    console.warn(`[jsdos] Sockdrive 热点清单无效（${parsed.error ?? '未知错误'}），退回主清单的受限预热`)
  }
  return parsed.ranges
}

async function warmSockdriveFile(
  url: string,
  file: SockdriveWarmFile,
  signal: AbortSignal,
  cache: RequestCache,
  onActivity?: () => void,
): Promise<void> {
  let failure: unknown = null
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      /*
        热点只需要完整读进 HTTP 缓存，字节本身不会交给适配器。以前走 fetchWithProgress 会先保留
        所有 chunk、再分配一块连续 ArrayBuffer 复制一次，8MB 预热就平白制造约 16MB 峰值和一次
        主线程大拷贝。这里边读边计数后立即释放 chunk，官方 runtime 随后从缓存搬进 OPFS。
      */
      const controller = new AbortController()
      const relayAbort = () => controller.abort(signal.reason)
      if (signal.aborted) relayAbort()
      else signal.addEventListener('abort', relayAbort, { once: true })
      let timer = 0
      let stalled = false
      const armIdle = () => {
        window.clearTimeout(timer)
        timer = window.setTimeout(() => {
          stalled = true
          controller.abort()
        }, STALL_MS)
      }
      armIdle()
      try {
        const response = await fetch(`${url}/${file.name}`, {
          signal: controller.signal,
          cache,
        })
        if (!response.ok) {
          void response.body?.cancel().catch(() => {})
          throw new Error(`HTTP ${response.status}`)
        }
        const loaded = await drainSockdriveWarmResponse(response, file.expectedBytes, () => {
          armIdle()
          onActivity?.()
        })
        if (loaded !== file.expectedBytes) throw new Error(`长度 ${loaded}，应为 ${file.expectedBytes}`)
      } catch (error) {
        if (stalled && !signal.aborted) throw new Error(`${Math.round(STALL_MS / 1000)} 秒没有收到数据`)
        throw error
      } finally {
        window.clearTimeout(timer)
        signal.removeEventListener('abort', relayAbort)
      }
      return
    } catch (error) {
      failure = error
      if (signal.aborted || attempt > 0) break
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          window.clearTimeout(timer)
          reject(signal.reason)
        }
        const timer = window.setTimeout(() => {
          signal.removeEventListener('abort', onAbort)
          resolve()
        }, 250)
        signal.addEventListener('abort', onAbort, { once: true })
      })
    }
  }
  throw markSockdriveNetworkError(
    new Error(`Sockdrive 启动分块 ${file.name} 读取失败（${failure instanceof Error ? failure.message : String(failure)}）`, { cause: failure }),
  )
}

async function headSockdriveFile(
  url: string,
  sample: string,
  signal: AbortSignal,
  cache: RequestCache,
): Promise<void> {
  const controller = new AbortController()
  const relayAbort = () => controller.abort(signal.reason)
  if (signal.aborted) relayAbort()
  else signal.addEventListener('abort', relayAbort, { once: true })
  const timer = window.setTimeout(() => controller.abort(), 15_000)
  try {
    const response = await fetch(`${url}/${sample}`, {
      method: 'HEAD',
      signal: controller.signal,
      cache,
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
  } catch (error) {
    const reason = controller.signal.aborted && !signal.aborted
      ? '15 秒没有收到响应'
      : error instanceof Error ? error.message : String(error)
    throw markSockdriveNetworkError(new Error(`Sockdrive 分块 ${sample} 读取失败（${reason}）`, { cause: error }))
  } finally {
    window.clearTimeout(timer)
    signal.removeEventListener('abort', relayAbort)
  }
}

function sockdriveProbeFile(
  plan: SockdriveWarmPlan,
  profile: readonly number[] | null,
): SockdriveWarmFile | null {
  const preferred = profile ?? plan.preload
  // 优先探测独立分块：preload.raw 会把全部 small range 拼在一起，极端稀疏磁盘上可能远超
  // 省流量模式能承受的大小。独立分块仍是启动路径上的真实对象，也足够发现 404 / 编码损坏。
  let firstRange = preferred.find((range) => !plan.dropped.has(range) && !plan.small.has(range))
  // 不用 Array.from(rangeCount)：损坏清单可把数量伪造成极大整数，探活本身不能制造内存崩溃。
  for (let range = 0; firstRange === undefined && range < plan.rangeCount; range++) {
    if (!plan.dropped.has(range) && !plan.small.has(range)) firstRange = range
  }
  if (firstRange !== undefined) {
    return {
      name: `${firstRange}.raw`,
      expectedBytes: Math.min(plan.aheadRead, plan.sizeBytes - firstRange * plan.aheadRead),
    }
  }
  if (!plan.small.size) return null
  return { name: 'preload.raw', expectedBytes: plan.small.size * plan.aheadRead }
}

/**
 * 在下载共享系统镜像时并行验证磁盘，并把真正的启动热点送入浏览器缓存。
 * js-dos 自己遇到缺块通常只会持续等盘，所以这里必须把发布残缺还原成明确错误。
 */
async function verifySockdriveMetadata(
  url: string,
  signal: AbortSignal,
  sharesLargeDownload: boolean,
  onActivity?: () => void,
): Promise<SockdriveRuntimePreload> {
  const cache = sockdriveCacheMode(url)
  let bytes: ArrayBuffer
  try {
    bytes = await fetchWithProgress(`${url}/sockdrive.metaj`, {
      signal,
      // 发布器强制版本化且 immutable；复用清单缓存可省掉每次开局的一次跨域往返。
      cache,
      phase: 'assets',
      onProgress: () => onActivity?.(),
      // 正常清单只有几 KB；上限也能挡住错误配置返回整页 HTML / 大文件时的内存浪费。
      maxBytes: SOCKDRIVE_METADATA_LIMIT,
    })
  } catch (error) {
    const wrapped = new Error(`Sockdrive 元数据读取失败（${error instanceof Error ? error.message : String(error)}）`, { cause: error })
    if (isRomNetworkFailure(error)) markRomNetworkFailure(wrapped)
    throw wrapped
  }
  let metadata: unknown
  try {
    metadata = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    throw new Error('Sockdrive 元数据不是有效 JSON（可能被站点回退页替换）')
  }
  const plan = parseSockdriveWarmPlan(metadata)
  const connection = (navigator as Navigator & {
    connection?: { saveData?: boolean; effectiveType?: string }
  }).connection
  const warmBudget = sockdriveWarmBudget(connection?.effectiveType, Boolean(connection?.saveData))
  // 2G / 省流量模式本局不会下载热点正文；连可选热点清单的跨域 RTT 也省掉，只保留真实分块 HEAD 探活。
  const profile = warmBudget > 0
    ? await readSockdrivePreloadProfile(url, plan, signal, cache)
    : null
  const warmFileLimit = sockdriveWarmFileLimit((profile ?? plan.preload).length)
  const warmFiles = planSockdriveWarmFiles(
    plan,
    profile,
    warmBudget,
    warmFileLimit,
  )
  const concurrency = sockdriveWarmConcurrency(
    connection?.effectiveType,
    Boolean(connection?.saveData),
    sharesLargeDownload,
  )
  // 预热是可选加速：弱网持续滴流时也必须在有限时间内让 DOSBox-X 开始读取磁盘。
  const warmedFiles: SockdriveWarmFile[] = []
  const warmResult = warmFiles.length
    ? await runSockdriveWarmWithinDeadline(
        signal,
        sockdriveWarmDeadlineMs(connection?.effectiveType, sharesLargeDownload),
        async (warmSignal) => {
          let cursor = 0
          const worker = async () => {
            for (;;) {
              const file = warmFiles[cursor++]
              if (!file) return
              await warmSockdriveFile(url, file, warmSignal, cache, onActivity)
              warmedFiles.push(file)
            }
          }
          await Promise.all(Array.from({ length: Math.min(concurrency, warmFiles.length) }, worker))
        },
      )
    : 'complete'
  if (warmResult === 'timeout') {
    console.warn('[jsdos] Sockdrive 热点预热超出启动时限，已停止预热并改由客体按需读取')
  }

  // 空清单也不能把省流量会话误判成“已全量预热”：worker 的顺序预读以此开关为底线。
  const runtimePreload = warmBudget === 0 || warmResult === 'timeout'
    ? 'none'
    : sockdriveRuntimePreloadMode(plan, profile, warmedFiles)

  /*
    清单存在不代表分块齐全：手工发布、对象被误删或“先传元数据后传数据”都会让玩家在启动中途
    黑屏。挑一个真实会读到的文件做 HEAD 探活，不下载 256KB 正文，也能提前暴露 404 / CORS。
  */
  if (!warmFiles.length) {
    const sample = sockdriveProbeFile(plan, profile)
    if (sample) {
      /*
        cache=reload 说明这个浏览器可能留着旧 Worker 生成的坏正文。HEAD 只刷新响应头，不会替换
        同 URL 的 GET 缓存；首次修复必须完整读取一个真实分块。修复代次完成后，2G / 省流量
        会恢复成仅 HEAD 探活，不把一次事故处置永久变成额外下载。
      */
      if (cache === 'reload') await warmSockdriveFile(url, sample, signal, cache)
      else await headSockdriveFile(url, sample.name, signal, cache)
    }
  }
  rememberSockdriveCacheRepair(url)
  return runtimePreload
}

/**
 * 玩家把鼠标移到“开始游戏”后就先跑热点校验与预热；正式挂载会复用这一个 Promise。
 *
 * 不能只调用一组普通的 fire-and-forget fetch：按钮 focus 与 click 在触屏上几乎同时发生，
 * 浏览器不保证把两个在途跨域请求合并，结果可能是热点被下载两遍，反而让真正的挂盘更慢。
 * URL 已被版本目录钉住，同一页面内成功结果可以安全复用到后续重试。
 */
interface SockdrivePrewarmTask {
  controller: AbortController
  task: Promise<SockdriveRuntimePreload>
  onActivity?: () => void
  /** 开始游戏后预热已成为启动工作，播放器离开时由启动自己的 signal 收尾。 */
  claimed: boolean
  /** 悬停者逐个离开；只撤销最后一个仍有效的投机使用者。 */
  permanent: boolean
  leases: Map<AbortSignal, () => void>
}

const sockdrivePrewarmTasks = new Map<string, SockdrivePrewarmTask>()

function normalizedSockdrivePrewarmUrl(value: string): string {
  return normalizeSockdriveUrl(new URL(value, window.location.href).toString())
}

export function prewarmSockdriveCache(value: string, sharesLargeDownload: boolean, signal?: AbortSignal): void {
  if (!value || typeof window === 'undefined' || signal?.aborted) return
  let url: string
  try {
    url = normalizedSockdrivePrewarmUrl(value)
  } catch {
    // 悬停预热不能抢走正式启动的错误提示；点击后仍会由 mount 给出具体配置错误。
    return
  }
  const existing = sockdrivePrewarmTasks.get(url)
  if (existing) {
    if (!signal) existing.permanent = true
    else addSockdrivePrewarmLease(url, existing, signal)
    return
  }
  const controller = new AbortController()
  const entry: SockdrivePrewarmTask = {
    controller,
    task: Promise.resolve<SockdriveRuntimePreload>('none'),
    claimed: false,
    permanent: !signal,
    leases: new Map(),
  }
  let task: Promise<SockdriveRuntimePreload>
  task = verifySockdriveMetadata(url, controller.signal, sharesLargeDownload, () => entry.onActivity?.()).catch((error) => {
    // 网络刚好抖了一下时不能把失败缓存整页；正式点击或下一次悬停应当可以重新尝试。
    if (sockdrivePrewarmTasks.get(url)?.task === task) sockdrivePrewarmTasks.delete(url)
    throw error
  })
  entry.task = task
  sockdrivePrewarmTasks.set(url, entry)
  if (signal) addSockdrivePrewarmLease(url, entry, signal)
  void task.then(() => releaseSockdrivePrewarmLeases(entry), () => releaseSockdrivePrewarmLeases(entry))
  // 预热是投机任务，错误留给正式启动重试并展示，不能制造全局 unhandled rejection。
  void task.catch(() => {})
}

function releaseSockdrivePrewarmLeases(entry: SockdrivePrewarmTask): void {
  for (const release of entry.leases.values()) release()
  entry.leases.clear()
}

function addSockdrivePrewarmLease(url: string, entry: SockdrivePrewarmTask, signal: AbortSignal): void {
  if (signal.aborted || entry.leases.has(signal)) return
  const release = () => {
    signal.removeEventListener('abort', onAbort)
    entry.leases.delete(signal)
  }
  const onAbort = () => {
    release()
    if (!entry.permanent && !entry.claimed && entry.leases.size === 0 && sockdrivePrewarmTasks.get(url) === entry) {
      sockdrivePrewarmTasks.delete(url)
      entry.controller.abort(new DOMException('Sockdrive 悬停预热已取消', 'AbortError'))
    }
  }
  entry.leases.set(signal, release)
  signal.addEventListener('abort', onAbort, { once: true })
  if (signal.aborted) onAbort()
}

/** 页面切换时停止尚未被开局接管的投机下载，避免旧游戏继续占用移动网络。 */
export function cancelSockdrivePrewarm(value: string): void {
  if (!value || typeof window === 'undefined') return
  let url: string
  try {
    url = normalizedSockdrivePrewarmUrl(value)
  } catch {
    return
  }
  const entry = sockdrivePrewarmTasks.get(url)
  if (!entry || entry.claimed) return
  sockdrivePrewarmTasks.delete(url)
  releaseSockdrivePrewarmLeases(entry)
  entry.controller.abort(new DOMException('Sockdrive 预热已取消', 'AbortError'))
}

function awaitSockdrivePrewarm<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    void promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

async function verifySockdriveForLaunch(
  url: string,
  signal: AbortSignal,
  sharesLargeDownload: boolean,
  onActivity?: () => void,
): Promise<SockdriveRuntimePreload> {
  const prewarmed = sockdrivePrewarmTasks.get(url)
  if (!prewarmed) return verifySockdriveMetadata(url, signal, sharesLargeDownload, onActivity)
  prewarmed.claimed = true
  prewarmed.permanent = true
  releaseSockdrivePrewarmLeases(prewarmed)
  prewarmed.onActivity = onActivity
  try {
    return await awaitSockdrivePrewarm(prewarmed.task, signal)
  } catch (error) {
    if (signal.aborted) throw error
    // 悬停阶段的瞬时失败不能让点击也直接失败；正式启动用自己的失速保护再试一次。
    return verifySockdriveMetadata(url, signal, sharesLargeDownload, onActivity)
  } finally {
    prewarmed.onActivity = undefined
    // 开局接管后离页时 await 已经退出，但预热 fetch 仍有自己的 controller；一起停掉免得后台续烧流量。
    if (signal.aborted) prewarmed.controller.abort(signal.reason)
    if (sockdrivePrewarmTasks.get(url) === prewarmed) sockdrivePrewarmTasks.delete(url)
  }
}

export function mount(container: HTMLElement, options: MountOptions): RuntimeHandle {
  const rt = getT().runtime
  const pc98 = Boolean(options.dosPc98)
  const streamingGame = Boolean(options.dosSockdriveUrl)
  /*
    Sockdrive 是 BIOS 硬盘，不是 DOSBox-X 内置 DOS 的 mount 盘。纯 DOS 流式游戏若没有显式系统盘，
    自动叠一块 10MB DOS 7.1 启动盘：C: 启动系统、D: 按需读取游戏。以前直接 `imgmount 2`
    后再执行 `c:`，分块都下载成功却只得到 “Drive C does not exist”。
  */
  const systemUrl = options.dosSystemUrl?.trim() || (streamingGame ? defaultDos71SystemUrl() : '')
  const dosSystemGuest = streamingGame && isDos71SystemUrl(systemUrl)
  // 以系统盘为准：后台把 Win3.11 配成 9x 时会一直找不到「开始菜单」，遮罩干等几分钟
  const windowsVersion = dosWindowsVersionForSystem(systemUrl, options.dosWindowsVersion) ?? '9x'
  const fullWindowsGuest = Boolean(systemUrl && !streamingGame)
  // 槽 0 留给普通 DOS 文件差异；槽 1 是 Sockdrive 扇区差异；槽 2 是整包 Windows 的 GAME/ 差异。
  const saveSlot = streamingGame ? 1 : fullWindowsGuest ? 2 : 0
  /**
   * 这一局用哪种自动检查点。
   * - windows：只取 GAME/ 的文件差异并合并（见 persistWindowsGuestCheckpoint）；
   * - files：普通 DOS，`ci.persist(true)` 与「保存进度」按钮取的是同一包（js-dos 的 save 就是它 + push 钩子）。
   *   开局回放的旧存档层解在基础包之后、mtime 晚于 fsCreatedAt，所以每次都会被带上，不会盖掉旧进度；
   * - sockdrive：纯 DOS 流式盘的扇区差异，同 fsSave 的 persistSockdrives。
   * Windows 流式盘（Win9x on Sockdrive）不自动做：js-dos 自己提示 Win9x 运行中途存扇区不安全，
   * 那一类仍只在玩家手动保存时固化。
   */
  const autoCheckpointKind: 'windows' | 'files' | 'sockdrive' | null = fullWindowsGuest
    ? 'windows'
    : streamingGame
      ? (dosSystemGuest ? 'sockdrive' : null)
      : 'files'
  /*
    逐游戏兼容修正（凯撒 3 的 c3.inf、星际的注册表、辐射的 CPU、大富翁3 / 天之痕的鼠标、
    DirectDraw 刷新、匕首雨的 EXE……）认的是**目录里的游戏 slug**。播放器传进来的
    `gameSlug` 是存档键：第二个及以后的语言版会带 `~rom-<语言>` 后缀，直接拿去比对的话
    这些修正在换语言后全部静默失效。存档 / 键位仍按原值隔离，只有兼容表用去掉后缀的 slug。
  */
  const compatSlug = options.gameSlug ? parseEmulatorVariantSaveSlug(options.gameSlug).gameSlug : undefined
  let saveMetadata: { core: string; build: string; format: string; romFingerprint?: string } = {
    core: pc98 || options.dosBackend === 'dosboxX' || systemUrl ? 'dosbox-x' : 'dosbox',
    build: JSDOS_ASSET_VERSION,
    format: streamingGame
      ? 'sockdrive-sector-changes'
      : fullWindowsGuest
        ? 'windows-game-directory-changes'
        : 'jsdos-fs-changes',
  }
  // 必须先于 js-dos 建 AudioContext；它是在挂载之后的某个 effect 里建的，这里来得及
  installAudioTap()
  const mountedAt = Date.now()
  let destroyed = false
  let props: DosProps | null = null
  let ci: DosCi | null = null
  let ipxAlias: string | null = null
  let ipxActive = false
  let pad: GamepadBridge | null = null
  const objectUrls: string[] = []
  let cancelWindowsLaunch: (() => void) | null = null
  let cancelGuestStartupTimeout: (() => void) | null = null
  let cancelMouseHook: (() => void) | null = null
  let volume = 1
  let paused = false
  /** onReady 的延时兜底定时器，销毁时要清掉 */
  let readyFallback = 0
  let readySent = false
  /** 这一局开始时是否走大陆加速入口（paths.ts 的 jsdosBase） */
  const usedJsdosEdge = jsdosBase() !== JSDOS_PATH
  let autoSaveTimer = 0
  let windowsGuestCheckpointInFlight: Promise<{
    ok: boolean
    where?: 'cloud' | 'local'
    reason?: 'nothing' | 'failed'
    error?: string
    bytes?: Uint8Array
  }> | null = null
  let windowsGuestSaveArchive: Uint8Array | null = null
  const onAutoSaveHidden = () => {
    if (document.visibilityState === 'hidden') void persistAutoCheckpoint()
  }
  const onAutoSavePageHide = () => void persistAutoCheckpoint()
  let autoCheckpointInFlight: Promise<void> | null = null
  /** 一次失败就是终态；否则迟到的 ci-ready / 兜底定时器会把错误会话重新标成“运行中”。 */
  let terminalErrorSent = false
  /** 玩家切走时把还在下的系统镜像 / ROM 掐掉：近百 MB 的镜像不该在后台继续吞流量、写缓存 */
  const abort = new AbortController()
  /** emu-ready 到过没有（引擎壳起来了）；ci-ready 才是 DOSBox 真的在跑 */
  let engineUp = false
  let plainDosWaitingForEngine = false
  /** 存档按 slug 归档；见下面 fsChanges 那段的说明 */
  let saveKey = ''
  /** 鼠标上下反转（见 hookMouseInvert）。按游戏记忆，本地文件退回显示名 */
  const mouseKey = options.gameSlug || `local:${options.gameName}`
  let mouseInverted = options.mouseCapture ? mouseInvertStore.read(mouseKey) : false
  let mouseSensitivity = options.mouseCapture
    ? mouseSensitivityStore.read(mouseKey)
    : DOS_MOUSE_SENSITIVITY_DEFAULT
  /**
   * 屏幕手柄的键位，按游戏记（见 ../dosPad.ts）。归档键和鼠标反转共用同一个口径：
   * 「同一个游戏」的判定在两处不一致会让人莫名其妙（这里改了那儿没改）。
   * 读一次缓着用：sendButton 在按下那一刻被调用，不能每次都去碰 localStorage。
   */
  const padKey = options.gameSlug || `local:${options.gameName}`
  let padKeys: DosPadKeys = loadDosPadKeys(padKey)
  /** 最近一次存档落到哪儿了（云端 / 浏览器），给界面显示用 */
  let lastPush: { ok: boolean; where: 'cloud' | 'local' | null; error?: string } | null = null
  /** 最近一次固化出来的字节；导出成文件和「存不进去时退回下载」都用它 */
  let lastBytes: Uint8Array | null = null
  let pc98HdiBase: Uint8Array | null = null
  let pc98HdiHash = ''
  let pc98HdiImported = false
  let pc98HdiCloudOwner: string | null = null
  let pc98HdiCloudRevision: string | undefined
  let pc98HdiCheckpoint: Promise<{ ok: boolean; where?: 'cloud' | 'local'; reason?: 'nothing' | 'failed'; error?: string; bytes?: Uint8Array }> | null = null
  /**
   * 经函数读，别直接读变量。
   * 直接读的话 TypeScript 会顺着 `lastPush = null` 一路把类型收窄成 never ——
   * 它看不出中间那个 await 期间 push 回调把值改掉了。
   */
  const readLastPush = () => lastPush
  /**
   * 把一包盘面改动写进存储并记下结果。js-dos 的 fsChanges.push 钩子和 Sockdrive 自己的保存共用。
   * 字节先留一份（lastBytes），存储两边都失败时工具栏还能退回「下载成文件」。
   */
  const storeChanges = async (data: Uint8Array, target?: 'cloud' | 'local') => {
    lastBytes = new Uint8Array(data)
    const owner = pc98HdiBase ? cloudSaveOwnerId() : null
    try {
      const r = await pushSave('jsdos', saveKey, data, saveSlot, target, saveMetadata)
      lastPush = { ok: r.ok, where: r.where, error: r.cloudFailed ? r.error : undefined }
      if (pc98HdiBase && r.where === 'cloud' && r.revision && owner === cloudSaveOwnerId()) {
        pc98HdiCloudOwner = owner
        pc98HdiCloudRevision = r.revision
      }
    } catch (e) {
      lastPush = { ok: false, where: null, error: e instanceof Error ? e.message : String(e) }
    }
  }
  const saveAgeOfEmpiresSockdrive = createSockdriveSaveRunner(
    async () => {
      const current = ci
      if (!current || !saveKey || typeof current.persistSockdrives !== 'function') {
        throw new Error('游戏磁盘存档接口不可用')
      }
      return current.persistSockdrives()
    },
    async (bytes) => {
      await storeChanges(bytes)
      const done = readLastPush()
      return done?.ok
        ? { ok: true, where: done.where ?? undefined, error: done.error, bytes: lastBytes ?? undefined }
        : { ok: false, reason: 'failed' as const, error: done?.error, bytes: lastBytes ?? undefined }
    },
  )
  const sameBytes = (a: Uint8Array | null, b: Uint8Array) =>
    Boolean(a && a.length === b.length && a.every((byte, i) => byte === b[i]))
  const persistPc98Hdi = (target?: 'cloud' | 'local') => {
    if (pc98HdiCheckpoint) return pc98HdiCheckpoint
    const current = ci
    const base = pc98HdiBase
    if (!current?.fsReadFile || !base || !saveKey || pc98HdiImported) {
      return Promise.resolve({ ok: false, reason: 'failed' as const })
    }
    const task = (async () => {
      try {
        let timer: number | undefined
        const disk = await Promise.race([
          current.fsReadFile!('8BITGO.HDI'),
          new Promise<never>((_, reject) => {
            timer = window.setTimeout(() => reject(new Error('读取 HDI 磁盘超时')), 30_000)
          }),
        ]).finally(() => window.clearTimeout(timer))
        const changes = encodePc98HdiChanges(base, disk, pc98HdiHash)
        if (changes.length === PC98_HDI_SAVE_HEADER_BYTES && !lastBytes) return { ok: false, reason: 'nothing' as const }
        const wantedWhere = target === 'local' && getSaveTarget() !== 'cloud' ? 'local' : undefined
        if (lastPush?.ok && (!wantedWhere || lastPush.where === wantedWhere) &&
            (target === 'local' || getSaveTarget() !== 'cloud' || lastPush.where === 'cloud') &&
            sameBytes(lastBytes, changes)) {
          return { ok: true, where: lastPush.where ?? undefined, error: lastPush.error, bytes: changes }
        }
        if (pc98HdiCloudOwner !== cloudSaveOwnerId()) {
          // 游戏运行期间换了账号，旧会话的进度不能写到新账号下，仍可导出文件。
          lastBytes = new Uint8Array(changes)
          return { ok: false, reason: 'failed' as const, error: '账号已切换，请导出当前进度', bytes: changes }
        }
        if (target === 'local' && getSaveTarget() === 'cloud' && pc98HdiCloudOwner && pc98HdiCloudRevision === undefined) {
          // 开局没有确认云端版本时保留本地进度，阻止后台将未知版本覆盖到云端。
          lastBytes = new Uint8Array(changes)
          const ok = await recordAutoSaveConflict('jsdos', saveKey, changes, saveSlot, saveMetadata)
          lastPush = { ok, where: ok ? 'local' : null }
        } else if (target === 'local' && pc98HdiCloudRevision !== undefined && pc98HdiCloudOwner === cloudSaveOwnerId()) {
          lastBytes = new Uint8Array(changes)
          // 上云成功后必须取得新的版本号，下一次检查点才能安全地继续写入。
          // 存储层会先写本地，网络失败时保留待同步副本。
          const destination = getSaveTarget() === 'cloud' && pc98HdiCloudOwner ? 'cloud' : 'local'
          const r = await pushSave('jsdos', saveKey, changes, saveSlot, destination, saveMetadata, {
            automatic: true, expectedCloudRevision: pc98HdiCloudRevision,
          })
          lastPush = { ok: r.ok, where: r.where, error: r.cloudFailed ? r.error : undefined }
          if (r.where === 'cloud' && r.revision) pc98HdiCloudRevision = r.revision
        } else {
          await storeChanges(changes, target)
        }
        const done = readLastPush()
        return done?.ok
          ? { ok: true, where: done.where ?? undefined, error: done.error, bytes: changes }
          : { ok: false, reason: 'failed' as const, error: done?.error, bytes: changes }
      } catch (error) {
        return { ok: false, reason: 'failed' as const, error: error instanceof Error ? error.message : String(error) }
      }
    })()
    pc98HdiCheckpoint = task.finally(() => { pc98HdiCheckpoint = null })
    return pc98HdiCheckpoint
  }
  const storeWindowsGuestChanges = async (
    changes: Uint8Array,
    target?: 'cloud' | 'local',
  ): Promise<{
    ok: boolean
    where?: 'cloud' | 'local'
    reason?: 'nothing' | 'failed'
    error?: string
    bytes?: Uint8Array
  }> => {
    const merged = mergeWindowsGuestSaveChanges(windowsGuestSaveArchive, changes)
    if (!merged) {
      return windowsGuestSaveArchive && lastPush?.ok
        ? { ok: true, where: lastPush.where ?? undefined, bytes: new Uint8Array(windowsGuestSaveArchive) }
        : { ok: false, reason: 'nothing' }
    }
    if (sameBytes(windowsGuestSaveArchive, merged)) {
      if (lastPush?.ok) {
        return { ok: true, where: lastPush.where ?? undefined, error: lastPush.error, bytes: new Uint8Array(merged) }
      }
      // 一次 IndexedDB / 网络失败不能让后续检查点误以为“内容没变”而永远不重试。
      await storeChanges(merged, target)
      const retried = readLastPush()
      return retried?.ok
        ? { ok: true, where: retried.where ?? undefined, error: retried.error, bytes: new Uint8Array(merged) }
        : { ok: false, reason: 'failed', error: retried?.error, bytes: new Uint8Array(merged) }
    }
    // 内存里也先保留合并结果：若 IndexedDB / 网络失败，下一轮检查点还能接着合并或导出。
    windowsGuestSaveArchive = new Uint8Array(merged)
    await storeChanges(merged, target)
    const done = readLastPush()
    if (!done?.ok) {
      return { ok: false, reason: 'failed', error: done?.error, bytes: new Uint8Array(merged) }
    }
    return { ok: true, where: done.where ?? undefined, error: done.error, bytes: new Uint8Array(merged) }
  }
  /** 只持久化 GAME/ 下的文件层差异；系统 qcow2 和 Windows 用户配置始终留在基础镜像。 */
  const persistWindowsGuestCheckpoint = (
    target?: 'cloud' | 'local',
  ): Promise<{
    ok: boolean
    where?: 'cloud' | 'local'
    reason?: 'nothing' | 'failed'
    error?: string
    bytes?: Uint8Array
  }> => {
    if (!fullWindowsGuest || !ci || typeof ci.persist !== 'function' || !saveKey) {
      return Promise.resolve({ ok: false, reason: 'failed' })
    }
    if (windowsGuestCheckpointInFlight) return windowsGuestCheckpointInFlight
    const currentCi = ci
    const run = async () => {
      try {
        const changes = await currentCi.persist!(true)
        if (!changes) {
          return windowsGuestSaveArchive && lastPush?.ok
            ? { ok: true, where: lastPush.where ?? undefined, bytes: new Uint8Array(windowsGuestSaveArchive) }
            : { ok: false, reason: 'nothing' as const }
        }
        return await storeWindowsGuestChanges(changes, target)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        console.warn('[jsdos] Windows 游戏目录自动存档失败', error)
        return { ok: false, reason: 'failed' as const, error: message, bytes: lastBytes ?? undefined }
      }
    }
    const task = run()
    windowsGuestCheckpointInFlight = task.finally(() => {
      windowsGuestCheckpointInFlight = null
    })
    return windowsGuestCheckpointInFlight
  }
  /**
   * 自动检查点只写浏览器（'local'）：选了云存档的玩家会被标成待同步，由 saves.ts 排队上传，
   * 不必每分钟同步等一次网络。失败只记日志 —— 自动保存不能打断正在玩的游戏，也不弹提示。
   */
  const persistAutoCheckpoint = (): Promise<void> => {
    if (pc98HdiBase) return pc98HdiImported ? Promise.resolve() : persistPc98Hdi('local').then(() => undefined)
    if (autoCheckpointKind === 'windows') return persistWindowsGuestCheckpoint('local').then(() => undefined)
    if (!autoCheckpointKind || !ci || !saveKey) return Promise.resolve()
    if (autoCheckpointInFlight) return autoCheckpointInFlight
    const currentCi = ci
    const run = async () => {
      try {
        const changes = autoCheckpointKind === 'sockdrive'
          ? (typeof currentCi.persistSockdrives === 'function' ? await currentCi.persistSockdrives() : null)
          : (typeof currentCi.persist === 'function' ? await currentCi.persist(true) : null)
        if (!changes || changes.length === 0) return
        // 和上一次存下的一字不差就不再写；上一次没写成功时照样重试
        if (lastPush?.ok && sameBytes(lastBytes, changes)) return
        await storeChanges(changes, 'local')
      } catch (error) {
        console.warn('[jsdos] DOS 自动存档失败', error)
      }
    }
    autoCheckpointInFlight = run().finally(() => {
      autoCheckpointInFlight = null
    })
    return autoCheckpointInFlight
  }
  let windowsLaunchStage: 'ci' | 'boot' | 'desktop' | 'launched' = 'ci'
  let guestStartupWasmErrorListener: ((event: ErrorEvent) => void) | null = null
  /*
    适配器自己负责判死的启动阶段（Windows 客体建盘 / 自动启动、普通 DOS 等 ci-ready）。
    这些阶段的前台预算是按慢设备定的（建盘 4 分钟兜底，见 loadProgress 的 windowsGuestStartupBudgetMs），
    期间 js-dos worker 在解 qcow2、DOSBox-X 在开机，外层看不到任何字节进度。播放器的启动看门狗却是
    「连续 120 秒没有活动」：2026-11-14～17《帝国时代》《暴力摩托》（诊断包 #2501 / #2575 / #2231）
    都是游戏包早已到手、卡在建盘 / 开机这一段被记成 timeout，而适配器自己的预算还没用完。
    所以在自有预算计时期间按前台定时给看门狗报活；预算用完时由适配器自己报出带阶段的错误。
    只在页面可见时报，后台节流期间不报（播放器看门狗本来也暂停）。
  */
  const ADAPTER_OWNED_HEARTBEAT_MS = 15_000
  const startAdapterOwnedTimeout = (budgetMs: number, onTimeout: () => void): (() => void) => {
    const cancelTimeout = startActiveTimeout(budgetMs, () => document.visibilityState !== 'hidden', () => {
      window.clearInterval(heartbeat)
      onTimeout()
    })
    const heartbeat = window.setInterval(() => {
      if (destroyed || readySent || terminalErrorSent) return
      if (document.visibilityState !== 'hidden') options.onStartupActivity?.()
    }, ADAPTER_OWNED_HEARTBEAT_MS)
    return () => {
      window.clearInterval(heartbeat)
      cancelTimeout()
    }
  }
  const armGuestStartupTimeout = (stage: 'ci' | 'boot', budgetMs: number) => {
    cancelGuestStartupTimeout?.()
    windowsLaunchStage = stage
    cancelGuestStartupTimeout = startAdapterOwnedTimeout(
      budgetMs,
      () => {
        const stageLabel = windowsLaunchStage === 'desktop'
          ? '打开游戏程序'
          : windowsLaunchStage === 'launched'
            ? '等待游戏画面'
            : '等待 Win95 桌面'
        const message = dosSystemGuest
          ? windowsLaunchStage === 'ci'
            ? 'DOS 流式游戏盘初始化超时：DOSBox-X 命令接口尚未建立，请检查系统盘与网络后重试'
            : 'DOS 流式游戏自动启动超时；请保持游戏页在前台后重试'
          : windowsLaunchStage === 'ci'
            ? 'Windows 客体建盘超时：DOSBox-X 命令接口尚未建立，请检查浏览器可用内存后重试'
            : `Windows 客体自动启动超时（${stageLabel}）；请保持游戏页在前台后重试`
        failLoad(fmt(rt.jsdosRunFailed, { msg: message }))
      },
    )
  }
  const failLoad = (message: string, scope: 'runtime' | 'content' | 'config' | 'network' = 'runtime') => {
    if (destroyed || terminalErrorSent) return
    terminalErrorSent = true
    // 开局前失败可能是加速入口造成的：自动重试改走同源（paths.ts 的 jsdosBase）
    if (usedJsdosEdge && !readySent) markJsdosEdgeFailed()
    window.clearTimeout(readyFallback)
    cancelGuestStartupTimeout?.()
    cancelGuestStartupTimeout = null
    cancelWindowsLaunch?.()
    cancelWindowsLaunch = null
    if (!abort.signal.aborted) abort.abort(new Error(message))
    options.onError?.(message, scope)
  }
  const onGuestStartupWasmError = (event: ErrorEvent) => {
    if (destroyed || readySent || terminalErrorSent || !isWindowsGuestStartupWasmTrap(event, fullWindowsGuest, windowsLaunchStage)) return
    const detail = 'DOSBox-X WebAssembly RuntimeError: unreachable before the Windows guest command interface was ready'
    // WASM 陷阱已经终止当前执行栈；等完整建盘预算只会把明确崩溃误报成启动超时。
    // 仍允许播放器进行一次有上限的运行时重试，给浏览器回收瞬时资源的机会。
    failLoad(fmt(rt.jsdosRunFailed, { msg: detail }), 'runtime')
  }
  const markReady = () => {
    if (destroyed || readySent || terminalErrorSent) return
    readySent = true
    window.clearTimeout(readyFallback)
    cancelGuestStartupTimeout?.()
    cancelGuestStartupTimeout = null
    options.onReady?.()
  }
  const armPlainDosCiTimeout = () => {
    cancelGuestStartupTimeout?.()
    plainDosWaitingForEngine = false
    cancelGuestStartupTimeout = startAdapterOwnedTimeout(
      PLAIN_DOS_CI_BUDGET_MS,
      () => failLoad(fmt(rt.jsdosRunFailed, { msg: 'DOSBox did not start' })),
    )
  }

  const caps = new Set<Capability>(['pause', 'volume', 'screenshot', 'record'])
  if (hasGamepadApi()) caps.add('gamepad')

  const host = document.createElement('div')
  host.style.cssText = 'width:100%;height:100%;background:#000'
  container.appendChild(host)

  void (async () => {
    let startupPhase: 'config' | 'resources' | 'runtime' = 'config'
    let concurrentFailure: unknown = null
    let concurrentFailureScope: 'runtime' | 'content' | 'network' = 'runtime'
    const resourceFailureGate = createJsdosResourceFailureGate()
    try {
      if (pc98 && streamingGame) {
        throw new Error('PC-98 镜像模式不能同时使用 Sockdrive；请上传单个 .fdi 或 .hdi 镜像')
      }
      if (pc98 && systemUrl) {
        throw new Error('PC-98 镜像模式不能配置 Windows 系统镜像')
      }
      if (pc98 && !jspiSupported()) {
        throw new Error('当前浏览器不支持 PC-98 游戏所需的运行方式，请升级到最新版 Chrome 或 Edge 后重试。')
      }
      if (options.dosSockdriveUrl && options.dosBackend !== 'dosboxX') {
        throw new Error('静态 Sockdrive 需要 DOSBox-X；普通 DOSBox 不支持远程磁盘按需读取')
      }
      const sockdriveUrl = streamingGame
        ? normalizeSockdriveUrl(new URL(options.dosSockdriveUrl!, window.location.href).toString())
        : ''
      /*
        只有完全不需要改包时才能把 Blob 直接交给 js-dos。后台覆盖配置、指定 EXE、语言挂盘命令
        和附加文件都会改变最终 ZIP；漏掉任何一项都会制造“设置保存了但运行时没生效”的假象。
      */
      const dosExecutable = dosGameCompatibilityExecutable(compatSlug, options.dosExecutable)
      const launchArguments = dosGameCompatibilityLaunchArguments(compatSlug, options.dosExecutable)
      const dosboxConfig = windowsGameCompatibilityDosboxConfig(
        compatSlug,
        dosExecutable,
        options.dosboxConfig,
      )
      const startupCommands = normalizeDosStartupCommands(
        dosGameCompatibilityStartupCommands(compatSlug, options.dosStartupCommands),
      )
      const preferReadyBundleBlob = !pc98
        && !systemUrl
        && !dosExecutable?.trim()
        && !dosboxConfig?.trim()
        && !startupCommands
        && !launchArguments.length
        && !options.dosExtras?.length
      // js-dos 入口脚本由 loadJsDos() 用 <script> 拉，没有字节进度，只能先报核心阶段；
      // 系统镜像和 ROM 是我们自己 fetch 的，后两段都有真实进度。
      options.onProgress?.({ phase: 'engine' })
      startupPhase = 'resources'
      let engineDone = false
      let systemDone = !systemUrl
      let latestSystemProgress: LoadProgress | undefined
      let latestRomProgress: LoadProgress | undefined
      const settled = <T,>(
        promise: Promise<T>,
        scopeForError: (error: unknown) => 'runtime' | 'content' | 'network' = () => 'runtime',
      ) => promise.then(
        (value) => ({ value, error: null as unknown }),
        (error: unknown) => {
          if (concurrentFailure === null) {
            concurrentFailure = error
            concurrentFailureScope = scopeForError(error)
            resourceFailureGate.fail(error)
          }
          // ROM / 资料片已经确定失败时，系统镜像继续下载没有任何价值；让错误立刻出现在界面上。
          if (!abort.signal.aborted) abort.abort(error)
          return { value: null as T | null, error }
        },
      )
      /*
        引擎脚本、系统镜像、游戏包和附加文件互不依赖，必须从同一刻开始取。
        以前虽然后三项并行，最前面仍先 await js-dos.js：弱网下核心 4 秒 + ROM 12 秒就是 16 秒，
        而不是两者较慢的 12 秒。普通 DOS 没有系统镜像，这段串行尤其显眼。

        ROM 的进度在引擎 / 系统镜像完成前先缓住，避免小 ROM 提前跑满自己的区域后又长时间不动；
        两者完成后立刻补发最新一帧。这样总耗时取各路最大值，进度仍按核心→镜像→ROM 前进。
        settled 立即接住拒绝，防止某一路先失败、另一条还在下载时出现未处理的 Promise rejection。
      */
      const engineTask = loadJsDos()
      /*
        DOSBox 核心（DOSBox-X 7.7MB / DOSBox 1.4MB）要等 `Dos()` 才被 js-dos 请求，而 `Dos()` 在
        系统盘与游戏包都下完之后。玩家已经点了开始，这里与那几路下载**同时**把同一套核心送进
        HTTP 缓存；后端判断必须与下面 `Dos({ backend })` 完全一致，否则等于白下另一份核心。
      */
      warmJsdosCore(
        pc98 || systemUrl || options.dosBackend === 'dosboxX' ? 'dosboxX' : 'dosbox',
        undefined,
        pc98,
      )
      const romTask = settled(streamingGame
        ? Promise.resolve(null)
        : readRom(
            options.game,
            (progress) => {
              latestRomProgress = progress
              if (engineDone && systemDone) options.onProgress?.(progress)
              // 进度条先缓住，但字节确实在走：照样给看门狗报活。否则 js-dos.js 迟迟没到、系统镜像
              // 还在下的那几十秒里看门狗什么都看不到（#1666《经典食人花》155 秒才开局，第 120 秒被记成 timeout）。
              else options.onStartupActivity?.()
            },
            abort.signal,
            Boolean(systemUrl),
            preferReadyBundleBlob,
            options.onRomLoadStart,
            options.onRomNetworkStage,
          ),
        (error) => isRomNetworkFailure(error) ? 'network' : 'content',
      )
      const extrasTask = settled(streamingGame
        ? options.dosExtras?.length
          ? Promise.reject(new Error('流式游戏盘不能现场合并 DOS 附加文件，请重新生成 Sockdrive'))
          : Promise.resolve([])
        : loadExtras(options.dosExtras, abort.signal),
      (error) => isRomNetworkFailure(error) ? 'network' : 'content',
      )
      const sockdriveTask = settled(streamingGame
        ? verifySockdriveForLaunch(sockdriveUrl, abort.signal, Boolean(systemUrl), () => options.onStartupActivity?.())
        : Promise.resolve<SockdriveRuntimePreload>('none'),
      (error) => isRomNetworkFailure(error) ? 'network' : 'content')
      /*
        系统镜像走**多源测速与兜底**（见 ../systemSource）：先读后台已校验的副本，
        再对候选源的首块做小范围并行测速；固定的同源 R2 代理始终留作兜底。它是 Win9x/Win3.x 游戏的硬前提 ——
        拿不到就什么都做不了，而玩家看到的只是一个永远不动的进度条。
      */
      const systemTask = settled(systemUrl
        ? prepareSystemImageSources(abort.signal).then(() => loadSystemBytes(
            systemSourcesFor(systemUrl),
            (progress) => {
              latestSystemProgress = { ...progress, phase: 'assets' }
              if (engineDone) options.onProgress?.(latestSystemProgress)
              else options.onStartupActivity?.()
            },
            abort.signal,
          ))
        : Promise.resolve(null))

      let Dos: DosFn
      try {
        Dos = await resourceFailureGate.race(engineTask)
      } catch (e) {
        if (concurrentFailure === null) {
          concurrentFailure = e
          concurrentFailureScope = 'runtime'
          startupPhase = 'runtime'
        }
        // 核心脚本失败时把三路下载一起停掉；settled 会把它们的拒绝接住，避免控制台再冒未处理异常。
        abort.abort(e)
        await Promise.all([romTask, extrasTask, sockdriveTask, systemTask])
        throw concurrentFailure ?? e
      }
      engineDone = true
      options.onProgress?.({ phase: 'engine', ratio: 1 })
      if (latestSystemProgress) options.onProgress?.(latestSystemProgress)
      if (systemDone && latestRomProgress) options.onProgress?.(latestRomProgress)

      const sockdriveResult = await sockdriveTask
      if (sockdriveResult.error) throw concurrentFailure ?? sockdriveResult.error
      const sockdrivePreload = sockdriveResult.value ?? 'none'

      const systemResult = await systemTask
      // 并发资源先失败时，AbortError 只是连带结果；玩家真正需要的是最先发生的原始错误。
      if (systemResult.error) throw concurrentFailure ?? systemResult.error
      const loadedSystem = systemResult.value
      // 走了备用源就喊一声：这说明主源出问题了，而玩家那边是完全无感的
      if (loadedSystem?.usedFallback) {
        console.warn(`[jsdos] 主源取不到系统镜像，已改用${loadedSystem.label}`, loadedSystem.url)
      }
      systemDone = true
      options.onProgress?.({ phase: 'assets', ratio: 1 })
      if (latestRomProgress) options.onProgress?.(latestRomProgress)
      const romResult = await romTask
      if (romResult.error) throw romResult.error
      const rom = romResult.value
      const extrasResult = await extrasTask
      if (extrasResult.error) throw extrasResult.error
      const extras = extrasResult.value ?? []
      if (streamingGame) options.onProgress?.({ phase: 'rom', ratio: 1 })
      startupPhase = 'runtime'
      options.onProgress?.({ phase: 'starting' })
      if (destroyed) return
      let primaryUrl = ''
      let guest: WindowsGuestConfig | null = null
      let guestLaunchCommand = ''
      let initFs: unknown[] | undefined
      if (loadedSystem) {
        if (!options.dosExecutable) throw new Error('DOS / Windows 客体游戏没有配置自启动程序')
        const systemConfig = await readWindowsSystemConfig(loadedSystem.data)
        let gameLayerBytes: Uint8Array<ArrayBuffer> | null = null
        let gameExecutable = options.dosExecutable
        let narrowedToExeDir = false
        const registryImport = dosSystemGuest
          ? undefined
          : windowsGameCompatibilityRegistryImport(compatSlug, options.dosExecutable)
        if (streamingGame) {
          /*
            目录地址可能是站内 `/sockdrives/...`；DOSBox-X 的 Sockdrive 只接受 HTTP(S)，
            所以在浏览器当前 origin 上补成绝对地址。游戏 ZIP、兼容补丁和附加文件都不能再
            现场改这块远程磁盘：这些内容必须在 sockify 之前烘进去，否则会制造“后台已配、
            玩家却永远读不到”的假象。
          */
          guest = buildSockdriveWindowsGuestConfig(systemConfig, sockdriveUrl, dosboxConfig)
          guest.launchPrepareCommand = registryImport
            ? windowsSockdriveRegistryCommand(registryImport, guest.gameDrive)
            : ''
          /*
            致命细节：直接传 `dosboxConf + initFs` 时，js-dos 的 loadBundleFromConfig 会把
            bundleChangesUrl 固定成 null，之后 props.save() 永远返回 false，所以必须走 URL 入口。
            但 URL 入口只从主 bundle 读取运行配置，不会把 initFs 末层的 dosboxConf 当作主配置；
            若这里只放占位配置，DOSBox-X 就停在 Z:\\>，自动启动键反而被敲进 DOS 提示符。
            因此这个极小 bundle 必须携带最终配置；共享系统盘的包内配置仍在下面改名隐藏。
          */
          const bootstrap = makeJsdosConfigBundle(guest.dosboxConf)
          primaryUrl = URL.createObjectURL(bootstrap)
          objectUrls.push(primaryUrl)
        } else {
          if (!rom?.buf) throw new Error('Windows 客体游戏没有可用的游戏 ZIP')
          // 兼容补丁直接写入最终游戏层，避免为几百字节的 c3.inf 再复制整份 82MB 游戏 ZIP。
          const compatibleExtras = await windowsGameCompatibilityExtras(
            compatSlug,
            options.dosExecutable,
            rom.buf,
            extras,
          )
          guest = buildWindowsGuestConfig(systemConfig, dosboxConfig)
          const gameLayer = makeWindowsGameLayer(
            rom.buf, options.dosExecutable, guest.gameDrive, registryImport, compatibleExtras,
            dosLoadLimitsForBrowser().bundleUnpackedBytes,
          )
          if (!gameLayer.executable) throw new Error('Windows 游戏层没有可启动的 EXE')
          gameExecutable = gameLayer.executable
          narrowedToExeDir = gameLayer.singleDir !== false
          if (windowsVersion === '3x') {
            const slash = gameLayer.executable.lastIndexOf('/')
            const executableDir = slash >= 0 ? gameLayer.executable.slice(0, slash) : ''
            /*
              File Manager 只需切到游戏盘根目录，因此让盘根直接对应 EXE 的父目录。
              ⚠️ 但只在**包里所有东西都在那一层**时这么干；否则兄弟目录和根上的 INI 会消失。
            */
            const gameRoot =
              executableDir && gameLayer.singleDir ? `${WINDOWS_GAME_ROOT}/${executableDir}` : WINDOWS_GAME_ROOT
            guest = buildWindowsGuestConfig(systemConfig, dosboxConfig, gameRoot)
          }
          gameLayerBytes = gameLayer.bytes
        }
        guestLaunchCommand = streamingGame
          ? dosSystemGuest
            ? dosSockdriveProgramCommand(gameExecutable, guest.gameDrive)
            : windowsSockdriveExecutableCommand(gameExecutable, guest.gameDrive)
          : windowsGuestLaunchCommand(
              guest,
              gameExecutable,
              windowsVersion,
              narrowedToExeDir,
            )
        guest.refreshDirectDrawAfterLaunch = !dosSystemGuest && windowsGameNeedsDirectDrawFocusRefresh(
          compatSlug,
          gameExecutable,
          systemUrl,
        )
        // 现在就验：以前这两处是在 ci-ready 的回调 / 定时器里才抛，没人接得住，
        // Windows 在屏幕上跑着、遮罩却盖到四分钟超时才报一句不相干的话
        assertTypeable(guestLaunchCommand)
        if (guest.launchPrepareCommand) assertTypeable(guest.launchPrepareCommand)
        if (!dosSystemGuest && windowsVersion === '3x') {
          windows3xLaunchCommands(guestLaunchCommand)
        }
        /*
          系统包自己的 conf 必须先改名：它作为后续文件层解开时会覆盖 Dos() 的直接配置。
          改名只动 ZIP 头里的 36 个 ASCII 字节，不复制那一大块 qcow2 数据。

          ⚠️ 走网络来的那份**必须先复制**。hideJsdosConfigForLayer 是原地改字节的
          （把 `.jsdos/dosbox.conf` 改成同样长度的备份名），而 loadSystemBytes 拿到字节之后
          会**不 await 地**往 IndexedDB 写同一块 ArrayBuffer —— 不复制的话存进缓存的就是
          改过名的那份，下次命中直接找不到 conf，客体永远起不来，而且缓存不清不会自愈。

          这一行 09-11 上午被删过一次：当时系统镜像的地址没有 `?romv=`，romCacheKey 恒返回
          空串，那份缓存从来没生效过，于是这个 slice 每次都在白白复制一整个镜像。
          当天下午给系统镜像补上 ETag 缓存（见 systemSource.ts 的 systemCacheUrl）之后，
          前提重新成立，所以又加了回来。缓存命中的那份是 IndexedDB 新给的副本，不用再复制。
        */
        const hiddenSystemLayer = hideJsdosConfigForLayer(
          loadedSystem.fromCache ? loadedSystem.data : loadedSystem.data.slice(0),
        )
        /*
          Win3.x：开机前给 SYSTEM.INI 补 `[mciseq.drv] disablewarning=true`（理由见 win3xSystemIni.ts）。
          没有它，《经典食人花》这类一启动就播 MIDI 的游戏会被压在主窗口下面的 MCI 警告框卡住，
          玩家只看到一扇纯白窗口。改好的 qcow2 直接替换系统包里那一项（系统包在 wc-run 时才由
          worker 解开，DOS 开机时已是新内容）。线上镜像实测解压 + 改写约 50ms；任何意外都放行。
        */
        const win3xSystemLayer = !dosSystemGuest && windowsVersion === '3x'
          ? await win3xPatchedSystemLayer(hiddenSystemLayer).catch((e: unknown) => {
              console.warn('[jsdos] Win3.x SYSTEM.INI 预处理已跳过，按原镜像启动：', e)
              return null
            })
          : null
        if (destroyed) {
          for (const url of objectUrls.splice(0)) URL.revokeObjectURL(url)
          return
        }
        const systemLayer = win3xSystemLayer ?? hiddenSystemLayer
        // 最终配置再放一次到最后，未来 js-dos 即使调整直接配置与 initFs 的合并顺序也不会倒退。
        initFs = [
          systemLayer,
          ...(gameLayerBytes ? [gameLayerBytes] : (initFs ?? [])),
          { dosboxConf: guest.dosboxConf, jsdosConf: { version: '8' } },
        ]
      } else {
        if (!rom) throw new Error('DOS 游戏没有可用的游戏文件')
        if (pc98) {
          if (!rom.buf) throw new Error('PC-98 镜像必须先完整载入')
          let image = rom.buf
          if (pc98DiskKind(rom.name) === 'hdi') {
            assertPc98HdiImage(image)
            pc98HdiBase = new Uint8Array(image)
            pc98HdiHash = await pc98HdiFingerprint(image)
            saveKey = pc98HdiSaveKey(options.gameSlug || `local:${rom.name}`, pc98HdiHash)
            saveMetadata = { ...saveMetadata, format: 'pc98-hdi-blocks-v1', romFingerprint: pc98HdiHash }
            let saved: { data: Uint8Array; where: 'cloud' | 'local' } | null
            pc98HdiCloudOwner = cloudSaveOwnerId()
            try {
              const sync = await prepareCloudSaveAutoSync('jsdos', saveKey, saveSlot)
              if (sync.enabled) {
                if (!sync.paused && sync.revision) pc98HdiCloudRevision = sync.revision
                if (sync.paused) {
                  // 冲突暂停时仍恢复本地进度，避免从原盘开始覆盖唯一的待同步存档。
                  const local = await pullLocalSave('jsdos', saveKey, saveSlot, saveMetadata)
                  saved = local ? { data: local.data, where: 'local' } : null
                } else {
                  saved = sync.data ? { data: sync.data, where: sync.pending ? 'local' : 'cloud' } : null
                }
              } else {
                // 未选择云端时优先恢复本地档，避免旧云档盖过刚导入的文件。
                const local = await pullLocalSave('jsdos', saveKey, saveSlot, saveMetadata)
                saved = local ? { data: local.data, where: 'local' } : await pullSave('jsdos', saveKey, saveSlot)
              }
            } catch (error) {
              // 网络不可用时仍可读取本地，自动保存不得把未知云端版本当成空档。
              console.warn('[jsdos] HDI 云存档读取失败，使用本地存档', error)
              const local = await pullLocalSave('jsdos', saveKey, saveSlot, saveMetadata)
              saved = local ? { data: local.data, where: 'local' } : null
            }
            if (saved?.data) {
              image = applyPc98HdiChanges(pc98HdiBase, saved.data, pc98HdiHash).buffer
              lastBytes = new Uint8Array(saved.data)
              lastPush = { ok: true, where: saved.where }
            }
          }
          const bundle = makePc98DiskBundle(rom.name, image, dosboxConfig)
          primaryUrl = URL.createObjectURL(bundle.blob)
        } else if (rom.bundleBlob) {
          // 《辐射》这类已完成打包的大 ZIP 直接透传：不再制造第二份 503MB ArrayBuffer/Blob。
          primaryUrl = URL.createObjectURL(rom.bundleBlob)
        } else {
          // 普通 zip / exe 现场打成 bundle；后台指定了启动程序就按它生成 conf。
          const compatibleExtras = await dosGameCompatibilityExtras(compatSlug, rom.buf, extras)
          const bundle = await makeJsdosBundle(
            rom.name,
            rom.buf,
            undefined,
            dosboxConfig,
            dosExecutable,
            startupCommands,
            // 直接并进最终 bundle，避免「整包复制一次 → 再解析并重打」的双倍峰值内存。
            compatibleExtras,
            launchArguments,
            dosLoadLimitsForBrowser().bundleUnpackedBytes,
          )
          primaryUrl = URL.createObjectURL(bundle.blob)
        }
        objectUrls.push(primaryUrl)
      }

      /**
       * 存档的归档键。
       *
       * ⚠️ 这一步是必须的：js-dos 默认拿 `url + '.changes'` 当键，而我们传进去的 url 是
       * blob URL —— 每次进游戏都重新生成一个。用默认键的话每局都是全新存档，
       * 存了也永远读不回来。所以这里换成稳定的 slug（本地文件退回文件名）。
       */
      const baseSaveKey = options.gameSlug || `local:${rom?.name ?? options.gameName}`
      // HDI 版本键在读取存档之前已确定，不能退回不带指纹的普通 DOS 键。
      if (!pc98HdiBase && streamingGame) {
        // 键按主域写法算：同一块盘走主域还是 EdgeOne 镜像都是同一份存档（romHosts.ts）
        saveKey = sockdriveVersionedSaveKey(baseSaveKey, canonicalRomUrl(sockdriveUrl))
      } else if (!pc98HdiBase && fullWindowsGuest && rom?.buf) {
        const fingerprint = windowsGuestArchiveFingerprint(rom.buf)
        saveKey = windowsGuestSaveKey(baseSaveKey, fingerprint)
        saveMetadata = { ...saveMetadata, romFingerprint: fingerprint }
      } else if (!pc98HdiBase) {
        saveKey = baseSaveKey
      }
      if (destroyed) {
        for (const url of objectUrls) URL.revokeObjectURL(url)
        return
      }

      const ipx = options.ipx
      const relativeWindowsMouse = Boolean(
        guest && needsRelativeWindowsGuestMouse(compatSlug, options.dosExecutable, systemUrl),
      )
      const adapterOwnsAbsoluteMouse = Boolean(
        options.mouseCapture
          && ((guest && !relativeWindowsMouse) || needsLockedAbsoluteDosMouse(compatSlug)),
      )
      const adapterOwnsRelativeMouse = Boolean(
        options.mouseCapture && relativeWindowsMouse && compatSlug === 'age-of-empires-ii-dos',
      )
      // 建盘和 Win95 自动启动是两个阶段；建盘仍保留原来的完整兜底时长，不能让已慢到极限的
      // 设备因拆段计时反而提前失败。收到 ci-ready 后重置为仅用于自动启动的预算。
      // 后台标签页的定时器被节流时也不计入前台预算，避免回到页面先收到一条假超时。
      /*
        DOS 7.1 + Sockdrive 也走同一套前台计时：以前它是 Dos() 起算的 90 秒墙钟定时器，冷启动要先
        下载 7.7MB DOSBox-X、再等后台配置的开机延迟（最多 120 秒），配了 ≥80 秒延迟的游戏必然失败，
        切到后台再回来也会收到假超时。
      */
      if (guest) {
        armGuestStartupTimeout('ci', windowsGuestStartupBudgetMs(options.dosLaunchDelay ?? (dosSystemGuest ? 8 : 24)))
      }
      /*
        emulators.js 整页只注入一次，wasm / Worker 的地址取它首次加载时记下的 pathPrefix。
        上一局在加速入口失败、这一局换回同源时，已加载的全局对象还指着旧地址，这里同步过去。
      */
      const emulatorsPrefix = `${jsdosBase()}emulators/`
      const emulatorsGlobal = (window as unknown as { emulators?: { pathPrefix?: string } }).emulators
      if (emulatorsGlobal && emulatorsGlobal.pathPrefix !== emulatorsPrefix) emulatorsGlobal.pathPrefix = emulatorsPrefix
      if (fullWindowsGuest && !guestStartupWasmErrorListener) {
        guestStartupWasmErrorListener = onGuestStartupWasmError
        window.addEventListener('error', guestStartupWasmErrorListener)
      }
      props = Dos(host, {
        ...(streamingGame
          ? { url: primaryUrl, initFs }
          : guest
          ? { dosboxConf: guest.dosboxConf, jsdosConf: { version: '8' }, initFs }
          : { url: primaryUrl }),
        // 自托管的 wasm / worker 都在这个目录下（大陆访客是 EdgeOne 上的同一份，见 jsdosBase）
        pathPrefix: emulatorsPrefix,
        // Windows 3.x / 9x 仍是装在磁盘镜像里的客体系统；这里切的是能启动该镜像的 DOSBox-X 核心。
        // 新模式把系统 bundle 与游戏 ZIP 分开叠加；没配系统 bundle 时仍兼容旧的完整 .jsdos 包。
        backend: pc98 || guest || options.dosBackend === 'dosboxX' ? 'dosboxX' : 'dosbox',
        // 只让 PC-98 这局选择 JSPI；js-dos 的普通 DOSBox-X 游戏仍沿用已验证的 Asyncify。
        __8bitgoJspi: pc98,
        // 播放器外壳是我们自己的，平时隐藏 js-dos 那套 UI；
        // 中继联机时必须放出来，玩家要在它的设置面板里填 IPX 服务器和房间
        kiosk: !ipx?.showUi,
        autoStart: true,
        /*
          桌面端 DOS 统一点击画面锁定。Windows 客体与《大富翁3》这类绝对坐标游戏把上游开关
          关掉：捕获由 hookCapturedAbsoluteMouse 完成，避免上游在 Pointer Lock 被拒绝后反复
          吞点击；普通相对鼠标游戏仍由 js-dos 自己处理。《天之痕》的 DirectInput 与绝对驱动
          冲突，配套系统盘已换回标准鼠标，因此它故意和普通相对游戏走同一路。
        */
        mouseCapture: Boolean(options.mouseCapture && !adapterOwnsAbsoluteMouse && !adapterOwnsRelativeMouse),
        // 0.5 = 1×。逐游戏保存，避免一款老游戏的高灵敏度把下一款也带偏。
        mouseSensitivity,
        // DOS 游戏会自己绘制软件光标。系统光标叠在上面会出现两只不同步的鼠标。
        noCursor: true,
        // P2P 联机：一方开服，另一方按 peer id 连过去
        startIpxServer: Boolean(ipx?.host),
        connectIpxAddress: ipx?.connectTo ?? null,
        net: {
          peerServer: JSDOS_PEER_SERVER,
          // 打不通洞时要走中继，凭据由我们后端签发
          iceServers: fetchIceServers,
        },
        imageRendering: 'pixelated',
        // 按 CRT 的 4:3 显示，不按帧缓冲像素比例（320×200 会被拉宽 20%）。见 JSDOS_RENDER_ASPECT。
        renderAspect: JSDOS_RENDER_ASPECT,
        // Windows 开机最耗时；第一次键盘输入会自动退出倍速，所以不会把游戏本体也加速。
        ...(guest ? { fastForwardOnBoot: 5 } : {}),
        /*
          js-dos 的 default 不认识我们的网络预算，会把外置热点清单四路全拉。清单已完整预热时
          让它把 HTTP 缓存搬进 OPFS；预算截断时用 none，剩余分块只在客体真正读取时下载。
        */
        ...(streamingGame ? { sockdrivePreload } : {}),
        /**
         * 存档。普通 DOS 存文件层变更；Sockdrive 存被写过的磁盘扇区，都不是内存快照。
         * 玩家仍要先在游戏里存盘，播放器的按钮只是把已经发生的磁盘改动固化下来。
         *
         * 三个钩子指向 services/saves.ts：登录了进云端跟着账号走，
         * 没登录就落在浏览器里。pull 会在开机时被自动调用，所以读档是无感的。
         */
        /*
          整包 qcow2 客体现在只接经过 GAME/ 过滤的专用差异包；不接普通 DOS 槽位，避免旧文件层
          覆盖系统盘。Sockdrive 仍保存自己的扇区差异。普通客体之外的存档流程保持原样。
        */
        ...(guest && !streamingGame && !fullWindowsGuest
          ? {}
          : {
              fsChanges: {
                local: true,
                urlToKey: async () => saveKey,
                /*
                  ⚠️ 三个钩子都必须**自己吞掉异常**。
                  它们的拒绝会顺着 js-dos 的包层变成 bnd-error → onError，而那时 ready 早已为真
                  （玩家正在玩），播放器收到 onError 就是拆会话、进度全丢 —— 玩家只是想存个档。
                  存档失败该走的是 fsSave() 里那套「提示一句、不动会话」的分支。
                */
                pull: async () => {
                  // HDI 差异已经在打包前合并到磁盘，不能再叠加旧的文件层存档。
                  if (pc98HdiBase) return null
                  try {
                    const saved = await pullSave('jsdos', saveKey, saveSlot)
                    if (!saved?.data) return null
                    // 扇区差异包里写着存档时那块盘的 URL，js-dos 只认完全相同的地址；换过线路就改成当前地址
                    if (streamingGame && sockdriveUrl) {
                      let mounted = sockdriveUrl
                      try { mounted = normalizeSockdriveUrl(sockdriveUrl) } catch { /* 下面挂盘时会报具体错误 */ }
                      return retargetSockdriveChanges(new Uint8Array(saved.data), mounted)
                    }
                    if (!fullWindowsGuest) return saved.data
                    const safe = filterWindowsGuestSaveChanges(saved.data)
                    if (!safe) return null
                    windowsGuestSaveArchive = new Uint8Array(safe)
                    lastBytes = new Uint8Array(safe)
                    lastPush = { ok: true, where: saved.where }
                    return safe
                  } catch (e) {
                    console.warn('[jsdos] 读取存档失败，按没有存档处理', e)
                    return null
                  }
                },
                push: async (_key: string, data: Uint8Array) => {
                  if (pc98HdiBase) return
                  // 记下这次落到哪儿了，fsSave() 要拿它告诉玩家「存到云端」还是「存在浏览器里」。
                  // 这个钩子被调到过本身就是「盘上真有改动」的唯一证据，fsSave() 也靠它判断。
                  /*
                    ⚠️ 字节要**先留一份**，而且和存储成功与否无关。
                    两边都写不进去（无痕模式、超配额、令牌过期）时，这一包就是玩家进度
                    在这个世界上唯一的副本 —— 工具栏拿它退回「下载成文件」。
                    以前这里失败就只剩一句「存档失败」，字节当场丢掉。
                  */
                  if (fullWindowsGuest) {
                    try {
                      await storeWindowsGuestChanges(data)
                    } catch (e) {
                      console.warn('[jsdos] Windows 游戏目录存档回调失败', e)
                    }
                  } else {
                    await storeChanges(data)
                  }
                },
                delete: async () => {
                  try {
                    await deleteSave('jsdos', saveKey, saveSlot)
                    if (fullWindowsGuest) {
                      windowsGuestSaveArchive = null
                      lastBytes = null
                      lastPush = null
                    }
                  } catch (e) {
                    console.warn('[jsdos] 删除存档失败', e)
                  }
                },
              },
            }),
        onEvent: (event: string, arg?: unknown) => {
          if (destroyed || terminalErrorSent) return
          if (event === 'emu-ready') {
            // 只是模拟器壳起来了：包还没解、DOSBox 还没跑。以前这里就 markReady，第二局起
            // js-dos 已经在内存里，emu-ready 在 Dos() 里同步就到 —— 遮罩当场撤掉，玩家对着黑屏
            // 等大包解压；之后包加载失败的 onError 也落在 ready 之后，直接拆会话而不是自动重试
            engineUp = true
            // 加速线路上的 emulators.js 可能在八秒后才到，壳就绪时才开始计算 DOSBox 的预算。
            if (!guest && plainDosWaitingForEngine && !readySent) armPlainDosCiTimeout()
          }
          else if (event === 'bnd-play' || event === 'ci-ready') {
            if (event === 'ci-ready' && arg) {
              const previousCi = ci
              ci = arg as DosCi
              if ((fullWindowsGuest && typeof ci.persist === 'function') ||
                  (pc98HdiBase && typeof ci.fsReadFile === 'function')) {
                caps.add('fsSave')
                caps.add('fsFile')
                options.onCaps?.(caps)
              }
              if (autoCheckpointKind && saveKey && !autoSaveTimer) {
                // 每分钟最多打一次差异包；切后台/离开页面时再立即做本地检查点。
                autoSaveTimer = window.setInterval(() => {
                  if (document.visibilityState !== 'hidden') void persistAutoCheckpoint()
                }, DOS_AUTOSAVE_INTERVAL_MS)
                document.addEventListener('visibilitychange', onAutoSaveHidden)
                window.addEventListener('pagehide', onAutoSavePageHide)
              }
              /*
                命令接口建好 = 启动数据早已交给 worker：js-dos 在 ws-ready 后把 initFs 每层按 4MB
                **复制**成分片发过去，再 wc-run，最后才有 ci。可主线程上的原件还挂在 js-dos 保存的
                `options.initFs`（就是这个数组）和本页的 blob URL 上，整局都不会释放：
                帝国时代是 34MB 系统盘 + 重打的游戏层，辐射式预制包则是整个 Blob。
                js-dos 在首次加载时就把 bundle / initFs 置空，后端重连也不会再读它们，所以这里放手。
              */
              if (initFs) initFs.length = 0
              for (const url of objectUrls.splice(0)) URL.revokeObjectURL(url)
              if (guest && !readySent && cancelWindowsLaunch && previousCi && previousCi !== ci) {
                // 后端重连会重新发 ci-ready。旧 CI 上的截图与按键任务必须停掉，否则两条
                // 自动启动链会同时向新旧客体敲键，最后表现为随机桌面或莫名超时。
                cancelWindowsLaunch()
                cancelWindowsLaunch = null
              }
              /*
                进度条的第一个真实里程碑。
                ci-ready = DOSBox-X 的命令接口建好了，也就是 qcow2 挂载 / 建盘那一段
                （冷启动实测 ~72 秒，整条链上最慢的一段）已经过去了。
                在此之前启动区域没有任何真实信号，条子全靠计时器瞎爬。

                ⚠️ 只有客体那条路报。普通 DOS 游戏 ci-ready 的下一句就是 markReady，
                报了不但没用，还会把播放器切进「按里程碑分段」的模式 ——
                而那套分段的前提是后面还有 desktop / launched 两个里程碑会来，
                普通 DOS 一个都不会来。
              */
              if (guest) options.onProgress?.({ phase: 'starting', startup: STARTING_MILESTONE.ci })
              // Windows 客体与原生绝对坐标 DOS 都由适配器独占事件，避免 js-dos 捕获失败后吞点击。
              if (options.mouseCapture) {
                cancelMouseHook?.()
                cancelMouseHook = adapterOwnsAbsoluteMouse
                  ? hookCapturedAbsoluteMouse(
                      ci,
                      host,
                      () => mouseInverted,
                      () => mouseSensitivity,
                    )
                  : adapterOwnsRelativeMouse
                    ? hookCapturedRelativeWindowsMouse(ci, host, () => mouseInverted, () => mouseSensitivity)
                    : hookMouseInvert(ci, () => mouseInverted)
              }
              // DOSBox 真的在跑、命令接口也有了，这才是「玩家可以动手」。Windows 客体另算（等自启动）
              if (!guest) markReady()
              if (guest && !cancelWindowsLaunch) {
                armGuestStartupTimeout('boot', windowsGuestLaunchBudgetMs(options.dosLaunchDelay ?? (dosSystemGuest ? 8 : 24)))
                const progressMilestone = (step: 'desktop' | 'launched') => {
                  if (destroyed) return
                  windowsLaunchStage = step
                  options.onProgress?.({
                    phase: 'starting',
                    startup: step === 'desktop' ? STARTING_MILESTONE.desktop : STARTING_MILESTONE.launched,
                  })
                }
                cancelWindowsLaunch = dosSystemGuest
                  ? scheduleDosGuestLaunch(
                      ci,
                      guestLaunchCommand,
                      options.dosLaunchDelay ?? 8,
                      () => destroyed || terminalErrorSent,
                      markReady,
                      progressMilestone,
                    )
                  : scheduleWindowsLaunch(
                      ci,
                      guestLaunchCommand,
                      options.dosLaunchDelay ?? 24,
                      // 失败时即使已有截图 Promise 在途，回来后也不能继续给旧客体敲键。
                      () => destroyed || terminalErrorSent,
                      markReady,
                      windowsVersion,
                      // 确认不了「客体里有反应」。这一定发生在 markReady 之前，
                      // 所以播放器还能自动重试一次；以前这条链根本没有失败出口
                      (msg) => {
                        if (!destroyed && !readySent) failLoad(fmt(rt.jsdosRunFailed, { msg }))
                      },
                      // 另外两个里程碑：桌面画完了 / 启动命令敲完了。只推进度条，不参与成败判定
                      progressMilestone,
                      guest.launchPrepareCommand,
                      guest.refreshDirectDrawAfterLaunch,
                      compatSlug === 'age-of-empires-ii-dos',
                    )
              }
              // DOS 游戏只认键盘，手柄在这里翻译成按键
              if (caps.has('gamepad') && !pad) {
                pad = startGamepadBridge(DOS_PAD_MAP, (key, pressed) => ci?.sendKeyEvent(key, pressed), {
                  /**
                   * 右摇杆 → 相对鼠标位移（FPS 瞄准）。DOS 游戏只认键盘 + 鼠标，
                   * 手柄右摇杆没有现成语义，正好用来当「看向」：推多少转多少。
                   * 相对游戏（毁灭战士）直接喂 sendMouseRelativeMotion；绝对坐标游戏
                   * （大富翁3 / Windows 客体）适配器已把这条接口包成「相对→绝对」，
                   * 这里调的是同一个 ci 方法，所以两类游戏都能动光标。
                   */
                  mouseMove: (dx, dy) => ci?.sendMouseRelativeMotion?.(dx, dy),
                  /**
                   * R1 / R2 → 鼠标按键（0=左键开火，1=右键）。射击游戏手柄玩家的开火键。
                   * 绝对坐标游戏里适配器保留了原始的 sendMouseButton，这里调它一样生效。
                   */
                  mouseButtons: DOS_PAD_MOUSE_BUTTONS,
                  mouseButtonSend: (button, pressed) => ci?.sendMouseButton?.(button, pressed),
                })
              }
              // 屏幕手柄同理 —— 有了 ci 才有地方送键，所以能力等到这一刻才声明
              caps.add('touchpad')
              options.onCaps?.(caps)
            }
            options.onStart?.()
          }
          else if (event === 'emu-error' || event === 'bnd-error') {
            failLoad(fmt(rt.jsdosRunFailed, { msg: String(arg ?? '') }))
          }
        },
      }) as DosProps
      // 挂载前玩家可能已经调过音量/暂停，补一次
      props.setVolume?.(volume)
      if (paused) props.setPaused?.(true)
      // 存档要等 js-dos 起来才有 props.save()，所以能力在这里才补上
      // 整包 qcow2 不可保存；Sockdrive 只固化改过的扇区，因此可以安全开放同一套能力。
      if (props.save && saveKey && (!guest || streamingGame)) {
        caps.add('fsSave')
        // 导出/导入是 fsSave 的兜底，条件完全一样
        caps.add('fsFile')
      }
      options.onCaps?.(caps)
      /**
       * 兜底：万一 kiosk 模式下不触发 emu-ready，也别让转圈一直转。
       *
       * ⚠️ 不能像原来那样在这里**立刻**调 —— Dos() 一返回 DOSBox 其实还在启动，
       * 立刻调的结果是播放器马上显示「运行中」、加载提示消失，玩家对着黑屏
       * 等好几秒还以为卡死了。改成延时兜底：正常情况下 emu-ready 早就先到了。
       */
      if (!guest) {
        readyFallback = window.setTimeout(() => {
          if (readySent || terminalErrorSent) return
          if (ci) {
            markReady()
            return
          }
          // 慢网下 emulators.js 可能仍在下载，八秒就报错会中止正常加载并反复重下。
          if (!engineUp) {
            plainDosWaitingForEngine = true
            cancelGuestStartupTimeout = startAdapterOwnedTimeout(
              PLAIN_DOS_ENGINE_BUDGET_MS - 8_000,
              () => failLoad(fmt(rt.jsdosRunFailed, { msg: 'DOSBox engine did not load' })),
            )
            return
          }
          /*
            ⚠️ 壳起来了（emu-ready）不等于 DOSBox 在跑。emu-ready 在 emulators.js 一加载完就到，
            之后 js-dos 才取包、在 worker 里解压、下载并编译 wasm。以前 8 秒一到就 markReady：
            大包或弱网下遮罩提前撤掉、玩家对着黑屏，之后真正的 bnd-error / emu-error 又落在
            ready 之后，播放器既不自动重试也不换语言 ROM。现在继续等 ci-ready，按前台时间计时。
          */
          armPlainDosCiTimeout()
        }, 8000)
      }
    } catch (e) {
      if (destroyed) return
      const failure = concurrentFailure ?? e
      const scope = concurrentFailure !== null
        ? concurrentFailureScope
        : startupPhase === 'config'
          ? 'config'
          : 'runtime'
      failLoad(fmt(rt.jsdosLoadFailed, { msg: failure instanceof Error ? failure.message : String(failure) }), scope)
    }
  })()

  const closeIpxSession = async () => {
    const current = ci
    const alias = ipxAlias
    ipxAlias = null
    const wasActive = ipxActive
    ipxActive = false
    if (alias) {
      try {
        current?.net?.()?.unregisterAlias(alias)
      } catch {
        /* 房间已断开或信令暂不可用时，释放别名失败不应阻止游戏继续运行。 */
      }
    }
    if (wasActive && current?.networkDisconnect) {
      try {
        await withIpxTimeout(current.networkDisconnect(0), 'IPX disconnect timed out', 3_000)
      } catch {
        /* js-dos 在底层连接已经断开时可能拒绝；会话状态仍应回到可重试。 */
        current.cancelNetworkDisconnect?.()
      }
    }
    current?.__8bitgoReleaseIpxNetwork?.()
  }

  const ensureIpxNetwork = async (current: DosCi): Promise<DosIpxNet> => {
    const existing = current.net?.()
    if (existing) return existing
    if (!current.__8bitgoEnsureIpxNetwork) throw new Error('当前 js-dos 运行时不支持按需 IPX，请刷新页面后重试')
    const network = await withIpxTimeout(current.__8bitgoEnsureIpxNetwork(), 'IPX 网络初始化超时，请检查网络后重试')
    if (destroyed || ci !== current) {
      current.__8bitgoReleaseIpxNetwork?.()
      throw new Error('游戏已关闭，取消 IPX 初始化')
    }
    return network
  }

  options.onCaps?.(caps)

  return {
    caps,
    saveSlot,
    async finishBeforeLeave() {
      if (!pc98HdiBase || !ci || pc98HdiImported) return
      // 本地写入优先，但云端弱网不能让已确认离开的玩家等待整次上传超时。
      let timer: number | undefined
      await Promise.race([
        persistPc98Hdi('local'),
        new Promise<void>((resolve) => { timer = window.setTimeout(resolve, 5_000) }),
      ]).finally(() => window.clearTimeout(timer))
    },
    // HDI 导入后需要重新挂盘，正在运行的核心不会重新读取镜像。
    get saveRequiresRestartOnLoad() { return Boolean(pc98HdiBase) },
    get saveMetadata() {
      return saveMetadata
    },
    /** getter 让工具栏在异步解析完规范 URL 后读到版本化键，而不是 mount 当下的空字符串。 */
    get saveArchiveKey() {
      return saveKey || undefined
    },
    volume,
    async openIpxHost(rawAlias: string) {
      const alias = parseIpxAddress(rawAlias)
      const current = ci
      if (!alias || alias.kind !== 'alias') throw new Error('IPX 房间号格式不正确')
      if (destroyed || !current || !current.sendBackendEvent) {
        throw new Error('当前 js-dos 会话尚未准备好 IPX 网络')
      }
      if (ipxActive) throw new Error('当前游戏已经加入 IPX 房间')

      const net = await ensureIpxNetwork(current)
      let aliasRegistered = false
      try {
        await registerIpxAliasWithTimeout(net, alias.alias)
        aliasRegistered = true
        if (destroyed || ci !== current) throw new Error('游戏已关闭，取消 IPX 开房')
        // 复用 js-dos 自带 IPX 主机事件；自建 alias 只负责把访客引到这台 peer。
        current.sendBackendEvent({ type: 'wc-trigger-event', event: 'hand_ipx_startserver' })
        ipxAlias = alias.alias
        ipxActive = true
      } catch (error) {
        // 注册 helper 已处理同步失败与超时；这里只撤销成功后遇到的关闭 / 事件派发失败。
        if (aliasRegistered) try { net.unregisterAlias(alias.alias) } catch { /* 网络已断开时释放别名无副作用 */ }
        current.__8bitgoReleaseIpxNetwork?.()
        throw error
      }
    },
    async joinIpx(rawAddress: string) {
      const address = parseIpxAddress(rawAddress)
      const current = ci
      if (!address) throw new Error('IPX 房间号或 peer id 格式不正确')
      if (destroyed || !current || !current.networkConnect) {
        throw new Error('当前 js-dos 会话尚未准备好 IPX 网络')
      }
      if (ipxActive) throw new Error('当前游戏已经加入 IPX 房间')

      const net = await ensureIpxNetwork(current)
      try {
        let peerId: number
        if (address.kind === 'peer') {
          peerId = address.peerId
        } else {
          const peers = await withIpxTimeout(net.queryAliases(`=${address.alias}`), 'IPX 房间查询超时，请检查网络后重试')
          const peer = peers.find((candidate) => candidate.peerId !== net.peerId)
          if (!peer) throw new Error('没有找到这个 IPX 房间，请确认链接仍有效')
          peerId = peer.peerId
        }
        if (destroyed || ci !== current) throw new Error('游戏已关闭，取消 IPX 加入')
        if (peerId === net.peerId) throw new Error('不能加入自己创建的 IPX 房间')
        try {
          await withIpxTimeout(current.networkConnect(0, String(peerId)), 'IPX 连接超时，请确认房主在线后重试')
        } catch (error) {
          if (error instanceof IpxOperationTimeout) current.cancelNetworkConnect?.()
          throw error
        }
        if (destroyed || ci !== current) throw new Error('游戏已关闭，取消 IPX 加入')
        ipxActive = true
      } catch (error) {
        current.__8bitgoReleaseIpxNetwork?.()
        throw error
      }
    },
    async closeIpx() {
      await closeIpxSession()
    },
    ipxStatus() {
      const net = ci?.net?.()
      if (!net) return null
      return { peerId: net.peerId, peers: net.connected.size, active: ipxActive }
    },
    /** 鼠标上下当前反转了没有。写成 getter：工具栏读到的永远是现值，不是挂载时的快照 */
    get mouseInverted() {
      return mouseInverted
    },
    get mouseSensitivity() {
      return mouseSensitivity
    },
    // 只有相对鼠标会话才提供速度 / 反转设置；触屏端引擎会自行降级，不请求 Pointer Lock。
    ...(options.mouseCapture
      ? {
          setMouseInvert(on: boolean) {
            mouseInverted = on
            mouseInvertStore.write(mouseKey, on)
          },
          setMouseSensitivity(value: number) {
            mouseSensitivity = normalizeDosMouseSensitivity(value)
            mouseSensitivityStore.write(mouseKey, mouseSensitivity)
            props?.setMouseSensitivity?.(mouseSensitivity)
          },
        }
      : {}),
    /**
     * 屏幕手柄按下 / 松开。播放器在触屏设备上画那一套浮层，按下就走这里
     * （声明了 'touchpad' 能力才画，见 types.ts 的 Capability）。
     *
     * 送的是**玩家自己绑的键**（没绑过就是默认那套，见 ../dosPad.ts）。
     * 直接送 GLFW 键码，不合成 KeyboardEvent —— js-dos 的键盘处理在它自己的
     * canvas 上，合成事件的 keyCode 在各浏览器上对不齐，而且会撞上页面别的监听。
     */
    sendButton(button, down) {
      const key = padKeys[button]
      if (key === undefined) return
      try {
        ci?.sendKeyEvent(key, down)
      } catch {
        /* 引擎已经拆了就忽略 */
      }
    },
    /**
     * 屏幕键盘：发一个 GLFW 键码。手机上没有实体键盘，而 DOS 游戏读的是键盘 ——
     * 打字、按数字选单位、F1–F12 这类光靠八颗屏幕按键够不着的操作，靠它补全。
     * 走 `ci.sendKeyEvent`（和 sendButton 同一个接口），不合成 KeyboardEvent。
     */
    sendKey(glfw, down) {
      try {
        ci?.sendKeyEvent(glfw, down)
      } catch {
        /* 引擎已经拆了就忽略 */
      }
    },
    /** 触屏鼠标模式：设绝对坐标（0~1）。点选类 DOS 游戏的拖动手柄。 */
    sendMouseMove(x, y) {
      try {
        ci?.sendMouseMotion?.(x, y)
      } catch {
        /* 引擎已经拆了就忽略 */
      }
    },
    /** 触屏鼠标模式 / 手柄右摇杆：发相对位移（FPS 瞄准）。 */
    sendMouseRelative(dx, dy) {
      try {
        ci?.sendMouseRelativeMotion?.(dx, dy)
      } catch {
        /* 引擎已经拆了就忽略 */
      }
    },
    /** 触屏鼠标模式：左 / 右键（0 = 左，1 = 右）。 */
    sendMouseButton(button, down) {
      try {
        ci?.sendMouseButton?.(button, down)
      } catch {
        /* 引擎已经拆了就忽略 */
      }
    },
    /**
     * 屏幕手柄的键位可以改（见 ../dosPad.ts）。
     *
     * 换算和存储都留在这一侧：键码是 js-dos 的 GLFW 编号，播放器不该认识它。
     * 播放器只交换两样东西 —— 「这颗按钮现在显示什么」和「玩家刚按了哪个键」。
     */
    padRemap: {
      labels() {
        const out = {} as Record<PadButton, string>
        for (const b of DOS_PAD_BUTTONS) out[b] = glfwKeyLabel(padKeys[b])
        return out
      },
      preview(press) {
        const key = glfwKeyForPress(press)
        return key === null ? null : glfwKeyLabel(key)
      },
      bind(button, press) {
        const key = glfwKeyForPress(press)
        if (key === null) return
        padKeys = { ...padKeys, [button]: key }
        saveDosPadKeys(padKey, padKeys)
      },
      reset() {
        // 落到「预设感知的默认」而不是写死的 DOS_PAD_DEFAULT：命中预设的游戏恢复后
        // 仍保留预设键位，玩家才会觉得「恢复默认」名副其实。
        padKeys = dosPadDefault(padKey)
        resetDosPadKeys(padKey)
      },
      customized: () => dosPadCustomized(padKey),
    },
    destroy() {
      // 关游戏 / 换游戏时最后补一次；拿不到 ci（还没开机）就没有可存的东西
      const finalGuestCheckpoint = autoCheckpointKind && ci && saveKey
        ? persistAutoCheckpoint()
        : null
      const stoppedProps = props
      destroyed = true
      window.clearTimeout(readyFallback)
      window.clearInterval(autoSaveTimer)
      autoSaveTimer = 0
      document.removeEventListener('visibilitychange', onAutoSaveHidden)
      window.removeEventListener('pagehide', onAutoSavePageHide)
      if (guestStartupWasmErrorListener) {
        window.removeEventListener('error', guestStartupWasmErrorListener)
        guestStartupWasmErrorListener = null
      }
      cancelGuestStartupTimeout?.()
      cancelGuestStartupTimeout = null
      abort.abort()
      void closeIpxSession()
      try {
        if (document.pointerLockElement && host.contains(document.pointerLockElement)) document.exitPointerLock()
      } catch {
        /* 页面正在切换或浏览器不支持时不用再补救 */
      }
      cancelWindowsLaunch?.()
      cancelWindowsLaunch = null
      cancelMouseHook?.()
      cancelMouseHook = null
      pad?.stop()
      pad = null
      let runtimeStopped = false
      const stopRuntime = () => {
        if (runtimeStopped) return
        runtimeStopped = true
        try {
          // stop() 返回 Promise，同步的 try/catch 接不住它的 reject
          Promise.resolve(stoppedProps?.stop()).catch(() => {})
        } catch {
          /* 已经停了就忽略 */
        }
      }
      if (finalGuestCheckpoint) {
        // destroy() 是同步接口：给工作线程一个短暂收尾窗口，超时仍然关机，不能把旧游戏挂在后台。
        const stopTimer = window.setTimeout(stopRuntime, 10_000)
        void finalGuestCheckpoint.finally(() => {
          window.clearTimeout(stopTimer)
          stopRuntime()
        })
      } else {
        stopRuntime()
      }
      props = null
      ci = null
      for (const url of objectUrls) URL.revokeObjectURL(url)
      host.remove()
    },
    setPaused(next: boolean) {
      paused = next
      // 优先用 js-dos 自己的暂停（会连带停掉声音和渲染），拿不到就退回底层接口
      if (props?.setPaused) props.setPaused(next)
      else if (next) ci?.pause()
      else ci?.resume()
    },
    setVolume(next: number) {
      volume = Math.max(0, Math.min(1, next))
      props?.setVolume?.(volume)
    },
    /**
     * 「保存进度」：让 js-dos 把盘上的改动写出去，走上面 fsChanges.push 那条路。
     * 注意这不是即时存档 —— 玩家得先在游戏里用它自己的存档功能存过盘，这里才有东西可存。
     */
    /**
     * 导出成文件：先固化一次（拿到最新的盘面），再把那一包交出去。
     *
     * ⚠️ **存储失败也照样给文件** —— 兜底的全部意义就在这儿。
     */
    async fsExport() {
      const r = await this.fsSave!()
      const bytes = r.bytes ?? lastBytes
      if (!bytes || bytes.length === 0) {
        return { ok: false, reason: (r.reason ?? 'nothing') as 'nothing' | 'failed', error: r.error }
      }
      return { ok: true, blob: new Blob([bytes as BlobPart], { type: 'application/octet-stream' }), error: r.error }
    },

    /**
     * 从文件导入：写进存储。
     *
     * ⚠️ **不会立刻生效**：js-dos 只在开机时调一次 fsChanges.pull。
     * 所以这里只负责把它放对地方，「要重开这一局」那句话由工具栏去说。
     */
    async fsImport(data: Uint8Array) {
      if (!saveKey) return { ok: false, error: 'no-slug' }
      if (!data || data.length === 0) return { ok: false, error: 'empty' }
      const wasImported = pc98HdiImported
      try {
        let payload = data
        if (pc98HdiBase) {
          // 导入先核对镜像版本及块边界，随后禁止旧会话的自动保存覆盖新档。
          applyPc98HdiChanges(pc98HdiBase, data, pc98HdiHash)
          if (pc98HdiCheckpoint) await pc98HdiCheckpoint
          pc98HdiImported = true
        }
        if (fullWindowsGuest) {
          const safe = filterWindowsGuestSaveChanges(data)
          if (!safe) return { ok: false, error: '存档文件里没有 GAME/ 游戏目录数据' }
          payload = safe
          windowsGuestSaveArchive = new Uint8Array(safe)
          lastBytes = new Uint8Array(safe)
        }
        const r = await pushSave('jsdos', saveKey, payload, saveSlot, undefined, saveMetadata)
        lastPush = { ok: r.ok, where: r.where, error: r.cloudFailed ? r.error : undefined }
        if (!r.ok) {
          pc98HdiImported = wasImported
          return { ok: false, error: r.error ?? '保存失败' }
        }
        return { ok: r.ok, where: r.where ?? undefined, error: r.cloudFailed ? r.error : undefined }
      } catch (e) {
        pc98HdiImported = wasImported
        return { ok: false, error: e instanceof Error ? e.message : String(e) }
      }
    },

    async fsSave() {
      if (pc98HdiBase) return persistPc98Hdi()
      if (fullWindowsGuest) return persistWindowsGuestCheckpoint()
      /*
        ⚠️ Sockdrive 会话不能走 props.save()。js-dos 看到配置里有 `.qcow2` 就把 canSave 置 false
        （它无法只保存 qcow2 的改动），而我们的流式盘一定带 qcow2：Windows 客体的 C: 是系统盘，
        纯 DOS 的 C: 是 DOS 7.1 启动盘。于是 props.save() 永远返回 false，「保存进度」按钮
        一直报失败、玩家离开就丢进度。游戏写盘全落在 Sockdrive（D:）上，这里只取它的扇区差异，
        直接走同一个存储钩子；开机时 js-dos 照常经 fsChanges.pull 把这包交给 Sockdrive 回放。
        `persist(true)` 不能用：没有扇区改动时它会退回把整个文件系统（含系统 qcow2）打成 ZIP。
      */
      if (streamingGame && compatSlug === 'age-of-empires-ii-dos') {
        try {
          return await saveAgeOfEmpiresSockdrive() ?? { ok: false, reason: 'nothing' as const }
        } catch (error) {
          return { ok: false, reason: 'failed' as const, error: error instanceof Error ? error.message : String(error), bytes: lastBytes ?? undefined }
        }
      }
      if (streamingGame) {
        const c = ci
        if (!c || !saveKey || typeof c.persistSockdrives !== 'function') return { ok: false, reason: 'failed' as const }
        try {
          lastPush = null
          const bytes = await c.persistSockdrives()
          if (!bytes || bytes.length === 0) return { ok: false, reason: 'nothing' as const }
          await storeChanges(bytes)
          const done = readLastPush()
          if (!done?.ok) {
            return { ok: false, reason: 'failed' as const, error: done?.error, bytes: lastBytes ?? undefined }
          }
          return { ok: true, where: done.where ?? undefined, error: done.error, bytes: lastBytes ?? undefined }
        } catch {
          return { ok: false, reason: 'failed' as const }
        }
      }
      if (!props?.save) return { ok: false, reason: 'failed' as const }
      try {
        lastPush = null
        const ok = await props.save()
        // false 只在 js-dos 内部抛异常、或者压根不能存（canSave=false）时出现
        if (!ok) return { ok: false, reason: 'failed' as const }

        const done = readLastPush()
        /**
         * push 钩子没被调过 = 盘上没有新写出的文件 = 玩家还没在游戏里存盘。
         *
         * ⚠️ 这里以前是 `done?.ok ?? true` —— 于是「什么都没存」被当成成功，
         * 界面回一句「已存到云端 · 换台设备也能接着玩」。玩家没存盘却以为存住了,
         * 而代码里为这个场景专门写的「请先在游戏里存盘 + 第①步标红」永远不会出现。
         */
        if (!done) return { ok: false, reason: 'nothing' as const }

        // 云端和浏览器都没写进去 —— 把字节交出去，工具栏会退回「下载成文件」
        if (!done.ok) return { ok: false, reason: 'failed' as const, error: done.error, bytes: lastBytes ?? undefined }

        // 写进去了。error 有值 = 本地成了、云端没成（部分成功），要一并说出来
        return { ok: true, where: done.where ?? undefined, error: done.error, bytes: lastBytes ?? undefined }
      } catch {
        return { ok: false, reason: 'failed' as const }
      }
    },
    async screenshot() {
      // js-dos 走 WebGL，直接读画布是空白的，得用它自己的截图接口
      if (!ci) return null
      try {
        // 与画面同样按 4:3 输出；不然 320×200 的游戏截图会比玩家看到的宽 20%
        return await imageDataToBlob(
          await ci.screenshot(),
          'image/png',
          JSDOS_DISPLAY_ASPECT.width / JSDOS_DISPLAY_ASPECT.height,
        )
      } catch {
        return null
      }
    },
    captureSources(): CaptureSources | null {
      const canvas = host.querySelector('canvas')
      if (!canvas) return null
      // 声音走上面的探针（见 installAudioTap）。探针没抓到就只有画面，和以前一样
      const audio = findAudioOut(mountedAt)
      return audio ? { canvas, ...audio } : { canvas }
    },
  }
}
