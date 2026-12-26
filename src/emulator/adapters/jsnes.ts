/**
 * jsnes 运行时：只跑 NES (.nes)。
 *
 * jsnes 是纯 JavaScript 的 NES 模拟器（Apache-2.0），比 EmulatorJS 的 RetroArch 核心轻得多
 * —— 不用下载 WebAssembly 核心，打开就能玩。代价是 mapper 覆盖面较窄、精度略低，
 * 冷门卡带可能跑不起来；想换回 EmulatorJS 只要删掉 config/emulators.ts 里的 nes 那行。
 *
 * 这里用 jsnes 自带的高层 Browser 类：它负责 canvas、WebAudio、键盘与手柄，
 * 并提供 destroy() 做彻底清理，正好对上 Runtime.mount 的「返回销毁函数」约定。
 */
import type { Capability, CaptureSources, MountOptions, PadButton, RuntimeHandle } from '../types'
import { canvasToBlob } from '../recorder'
import { getT, fmt } from '@/services/i18n'
import { isRomNetworkFailure } from '../loadProgress'
import { analyzeJsnesCompatibility } from '../nesMapper'
import { installJsnesSafeStart, installJsnesSafeStop, probeJsnesStartup } from '../jsnesCompat'
import { JsnesRomTooLargeError, readJsnesRom } from '../jsnesRom'
import { startGamepadInput, type GamepadInput } from '../gamepadInput'
import { installPadKeyboard } from '../padKeyboard'
import type { PadAction, Seat } from '@/services/padKeys'
import { JsnesNetplay, encodeInput, jsnesRomFingerprint, NETPLAY_ACTIONS, releaseNetplaySeatInputs } from '../jsnesNetplay'
import type { JsnesNetplaySession } from '../types'
import { JsnesStreamNetplay } from '../jsnesStreamNetplay'
import type { NetplaySession } from './emulatorjs'
import { JsnesStateRestoreError, MAX_JSNES_STATE_BYTES, restoreJsnesState, snapshotJsnesState } from '../jsnesState'
import { prepareJsnesBattery, type JsnesBattery, type JsnesBatteryCore, type JsnesBatteryIssue } from '../jsnesBattery'
import { hashBytes, memoizedRomHash } from '../scoreMemory'

/**
 * 手柄键 → jsnes 的按键编号（node_modules/jsnes/src/controller.js 的静态常量）。
 * 抄成字面量而不是 import Controller：那是包的内部模块，路径随版本变，
 * 而这几个数字是 NES 硬件的移位寄存器顺序，二十年不会动。
 */
const NES_BUTTON: Record<PadAction, number> = {
  a: 0,
  b: 1,
  select: 2,
  start: 3,
  up: 4,
  down: 5,
  left: 6,
  right: 7,
  /**
   * 连发。jsnes 内置的（Controller.BUTTON_TURBO_A / _B = 8 / 9）：按住期间它在 clock()
   * 里每帧翻转 A / B 的电平，60fps 下约 30Hz —— 对标 NES Advantage 那种连发手柄的最快档。
   * 只有键盘绑得到 —— 屏幕手柄和物理手柄那两条路走 PadButton，只有八颗真实按键。
   */
  turboA: 8,
  turboB: 9,
}

/** 一次 rAF 最多追几帧。掉出去太多就别硬追了，直接对齐，免得补帧风暴把页面拖死 */
/** 存档文件的身份戳：认出「这是不是本模拟器的存档」，见 loadState */
// 3.0 的周期级核心存档不兼容 2.x；独立标记可在写入核心前拒绝旧云档和导出档。
const STATE_TAG = '8bitgo-jsnes-3'

const MAX_CATCHUP_FRAMES = 4
/** 超过这么久没等到 rAF，就认为浏览器把它停了（页面切到后台 / 窗口最小化） */
const RAF_STALE_MS = 250
/** 音频缓冲垫的目标长度。取 64ms —— 和 RetroArch 的 audio_latency 默认值一样 */
const AUDIO_CUSHION_MS = 64
/** 静音垫最多这么频繁补一次，避免抖动时刷成一串 postMessage */
const CUSHION_REFILL_MS = 250

class JsnesStartupError extends Error {
  readonly scope: 'runtime' | 'content' | 'network'

  constructor(message: string, scope: 'runtime' | 'content' | 'network') {
    super(message)
    this.name = 'JsnesStartupError'
    this.scope = scope
  }
}

/** 把二进制转成 jsnes 需要的「binary string」（每个字符一个字节） */
function toBinaryString(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf)
  let out = ''
  // 分块拼接，避免超大 ROM 触发 apply 的参数上限
  const CHUNK = 0x8000
  for (let i = 0; i < bytes.length; i += CHUNK) {
    out += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  }
  return out
}

/**
 * jsnes 的 Browser 实例，比它的类型声明多不少东西。
 * 下划线开头的是它的实现细节，用之前都做了存在性判断。
 */
interface JsnesNes extends JsnesBatteryCore {
  /** CPU 地址空间；$0000–$07FF 是 2 KiB 工作内存（写镜像地址时 jsnes 会落到这里）。 */
  cpu?: { mem?: Uint8Array }
  toJSON: () => unknown
  fromJSON: (state: unknown) => void
  /** 构造时传进去的选项。papu.reset() 会重新读 sampleRate，所以改这里才能长期生效 */
  opts?: { sampleRate?: number }
  /** 音频处理单元。sampleTimerMax 决定「每多少 CPU 周期产一个采样」 */
  papu?: { sampleRate?: number }
  /** 公开接口，内部就是 papu.setFrameRate(rate) —— 会按当前 sampleRate 重算 sampleTimerMax */
  setFramerate?: (rate: number) => void
  /** 按下 / 松开手柄键。第一个参数是手柄编号（1 / 2），第二个是 NES_BUTTON 里的编号 */
  buttonDown?: (controller: number, button: number) => void
  buttonUp?: (controller: number, button: number) => void
}

/**
 * jsnes 的帧时钟。它有两条驱动源，而**只有 rAF 那条是按真实时间走的**：
 *
 *   1. requestAnimationFrame —— 按 wall clock 算「该跑几帧」，正确
 *   2. 音频欠载回调 —— 缓冲区一空就补两帧，用的是声卡的时钟
 *
 * 两条线都会调 generateFrame()，而 generateFrame() 会把 lastFrameTime 往前推。
 * 见 installClock 与 attachAudio 里对这两条线的处理。
 */
interface JsnesFrameTimer {
  /** 一帧多少毫秒（1000 / 60.098） */
  interval: number
  /** 上一帧对应的时间戳，已对齐到 interval 的整数倍；stop() 会置回 false */
  lastFrameTime: number | false
  /** 跑一帧模拟（nes.frame() + speakers.flush()），不碰帧时钟 */
  onGenerateFrame: () => void
  /** 把上一帧的像素真正画到 canvas 上 */
  onWriteFrame: () => void
  /** rAF 回调。是实例属性，所以可以整个换掉 —— installClock 就是这么修的 */
  onAnimationFrame: (time: number) => void
  requestAnimationFrame: () => void
  start?: () => void
  stop?: () => void
  /** onGenerateFrame() + lastFrameTime += interval */
  generateFrame: () => void
}

/** jsnes 的扬声器。node 是 AudioWorkletNode，能直接往 port 里灌样本 */
interface JsnesSpeakers {
  audioCtx?: AudioContext | null
  node?: AudioWorkletNode | null
  start?: () => Promise<unknown> | unknown
  /** 下面三项是 safe stop 对 jsnes 3.0.0 生命周期的最小镜像，升级包时由 test:jsnes 盯着 */
  stop?: () => void
  _removeResumeListeners?: () => void
  batchPos?: number
  /** worklet 报缓冲区见底时调的回调。构造时装的那个会补两帧模拟，我们要换掉它 */
  onBufferUnderrun?: () => void
}

interface JsnesBrowser {
  destroy: () => void
  loadROM: (data: string) => void
  fitInParent?: () => void
  start?: () => void
  stop?: () => void
  nes?: JsnesNes
  /**
   * 它自带的键盘控制器。我们只用来**停掉**它：把 keys 置空，它的 handleKeyDown
   * 就一个键都匹配不上。不用 setKeys() —— 那会把空表写进 localStorage['keys']。
   */
  keyboard?: { keys: Record<number, unknown> }
  _screen?: { canvas?: HTMLCanvasElement }
  _speakers?: JsnesSpeakers
  _frameTimer?: JsnesFrameTimer
  _fpsInterval?: number
}

/**
 * 清掉 jsnes 的手柄配置 —— 注意是「清掉」，不是「配好」。
 *
 * 这里以前写的是一份「标准布局的默认值」，形状是 `[{ buttons: { BUTTON_A: 1, ... } }, ...]`。
 * 而 jsnes 的 GamepadController 要的是
 * `{ playerGamepadId: [...], configs: { '<pad.id>': { buttons: [{type, code, buttonId}] } } }`，
 * 两者对不上，后果不是「映射不对」而是**每帧抛异常**：
 * poll() 里 `this.gamepadConfig.playerGamepadId[0]` 读到 undefined 就 TypeError，
 * 而它的循环是 `this.poll(); requestAnimationFrame(loop)` —— 抛了之后下一拍不再排，
 * 手柄轮询彻底停摆，玩家只看到控制台一条报错。
 *
 * 而且这条路本来就走不通：configs 是按 gamepad.id 逐个记的，玩家插上之前我们不知道
 * 那串 id 长什么样，没法预配。所以物理手柄改成自己轮询（见 gamepadInput.ts），
 * 这里只负责把已经写坏的那份从玩家浏览器里删掉 —— 不删的话，jsnes 自己的循环还是会撞上它。
 *
 * 只删「不是 jsnes 那个形状」的值：万一以后真做了绑定界面，玩家自己配的那份不能动。
 */
const GAMEPAD_CONFIG_KEY = 'gamepadConfig'
function clearBrokenGamepadConfig() {
  try {
    const raw = localStorage.getItem(GAMEPAD_CONFIG_KEY)
    if (!raw) return
    const parsed: unknown = JSON.parse(raw)
    const ok =
      typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) && 'configs' in parsed && 'playerGamepadId' in parsed
    if (!ok) localStorage.removeItem(GAMEPAD_CONFIG_KEY)
  } catch {
    // 读不了（隐私模式）或者存的不是 JSON：不是我们能修的，也不该在这儿抛
    try {
      localStorage.removeItem(GAMEPAD_CONFIG_KEY)
    } catch {
      /* 忽略 */
    }
  }
}

export function mount(container: HTMLElement, options: MountOptions): RuntimeHandle {
  const rt = getT().runtime
  let destroyed = false
  /**
   * ROM 下载的取消把手。以前不传 signal：玩家换游戏之后旧会话继续把整个 ROM 拉完，
   * 和新一局抢带宽（webretro 那边早就接了）。destroy 时 abort，catch 里 destroyed 守卫会把 AbortError 吞掉。
   */
  const aborter = new AbortController()
  let browser: JsnesBrowser | null = null
  let battery: JsnesBattery | null = null
  let peerStateApplied = false
  const batteryWarning = (issue: JsnesBatteryIssue) => {
    const messages = {
      storage: rt.jsnesBatteryStorage,
      'local-conflict': rt.jsnesBatteryLocalConflict,
      'cloud-conflict': rt.jsnesBatteryConflict,
      'cloud-unavailable': rt.jsnesBatteryCloud,
      peer: rt.jsnesBatteryPeer,
    }
    options.onSaveWarning?.(messages[issue])
  }
  /** onReady 发过没有 —— 之后的引擎错误不能再拆会话，见 Browser 的 onError */
  let readyFired = false
  /** 摘掉「点一下唤醒声音」那组一次性监听。没挂过就是 null */
  let unlockAudio: (() => void) | null = null

  /* ── jsnes P2P 联机（共用房间可协商逐帧同步）────────────────
   * 两端各跑一份 jsnes，每帧把「本地输入 + 对方输入」一起喂进模拟器，
   * 靠 jsnes 的确定性把两边画面锁在同一条时间线上。详见 jsnesNetplay.ts。 */
  let netplay: JsnesNetplay | null = null
  let netplayActive = false
  let streamNetplay: JsnesStreamNetplay | null = null
  let remoteVideo: HTMLVideoElement | null = null
  let streamGuest = false
  /** 共用房间里双方均为兼容的 jsnes 时，才建立独立的逐帧同步连接。 */
  let hybrid = false
  /** 仅开着等待访客的房间仍是单人游戏；收到访客后立即禁止单机暂停。 */
  let netplayHasPeer = false
  /** 内容指纹在 ROM 解包 / 校验之后计算，防止同名的不同版本静默失步。 */
  let netplayGameId = ''
  let scoreRomBytes: Uint8Array | null = null
  const netplaySession: { current: JsnesNetplaySession | null } = { current: options.jsnesNetplay ?? null }
  /** 本地这一侧当前按下的键，按座位记（netplayActive 时 sendAction 只写这一份） */
  const localInput: Record<number, Record<string, boolean>> = { 0: {}, 1: {} }
  /** 已经施加到模拟器上的按键位掩码（避免每帧重复发 down/up） */
  const appliedSeatBits: Record<number, number> = { 0: -1, 1: -1 }
  /** 同步帧计数器 */
  let applyFrame = 0
  /** 本地输入的环形缓冲，长度 = bufferFrames + 1，用来把本地输入也延迟同样多帧 */
  const localRing: number[] = []
  /** 同一帧因等待远端输入而重试时，本地输入必须钉住；否则两端可能各自采到不同的那一下。 */
  let pendingLocalFrame = -1
  let pendingLocalBits = 0
  let pendingLocalSent = false
  let netplayRaf = 0
  /** 补帧的定时器：暂停和销毁时要一起收掉 */
  const catchupTimers = new Set<number>()
  const clearCatchup = () => {
    for (const id of catchupTimers) window.clearTimeout(id)
    catchupTimers.clear()
  }
  /** 自己插进去的音量节点：jsnes 的 AudioWorklet 是直连 destination 的，中间没有增益 */
  let gain: GainNode | null = null
  /** stop() 要据此判断能不能继续按上游写死的 destination 去 disconnect */
  let audioRerouted = false
  let audioLifecyclePatched = false
  let volume = 1
  let soloClockStopped = false
  let soloPaused = false
  const caps = new Set<Capability>()

  // 容器：jsnes 会把 canvas 塞进来
  const host = document.createElement('div')
  host.style.cssText = 'position:relative;width:100%;height:100%;display:flex;align-items:center;justify-content:center;background:#000'
  container.appendChild(host)

  const onResize = () => browser?.fitInParent?.()

  // 快照里也有 APU 采样率，它属于保存时的设备；读档后按本机声卡重算，
  // 否则从 44.1 kHz 设备读到 48 kHz 设备时会持续欠载或变速。
  const alignAudioRate = () => {
    const nes = browser?.nes
    const rate = browser?._speakers?.audioCtx?.sampleRate ?? nes?.opts?.sampleRate
    if (!nes?.papu || !nes.opts || !rate || !Number.isFinite(rate) || rate <= 0) return
    if (nes.papu.sampleRate !== rate || nes.opts.sampleRate !== rate) {
      nes.opts.sampleRate = rate
      nes.papu.sampleRate = rate
      nes.setFramerate?.(60)
    }
  }

  /**
   * 按键总入口。屏幕手柄（TouchPad）、物理手柄（gamepadInput）、键盘（padKeyboard）
   * 三条路最后都落到这里 —— 一处代码决定「按下去发生什么」。
   *
   * 不去合成键盘事件 —— jsnes 的键盘处理读的是 e.keyCode，合成事件在各浏览器上的
   * 行为都不一样，还会撞上页面上别的监听。
   *
   * seat 0 = 一号手柄，1 = 二号。jsnes 的手柄编号是**从 1 开始**的。
   */
  const sendAction = (action: PadAction, down: boolean, seat: Seat = 0) => {
    // 锁步接管后输入由帧循环发送，串流访客才直接转发手柄。
    if (streamGuest && streamNetplay && !netplayActive) {
      streamNetplay.send(action, down)
      return
    }
    /**
     * 联机时本地键盘 / 手柄 / 触屏的输入**不立即施加**，而是先记进 localInput，
     * 由同步帧循环在每帧统一施加「本地 + 对方」两份输入 —— 这才是锁步同步的正确性来源。
     * 本机玩家永远是「我这个座位」，所以忽略调用方传来的 seat，统一写进 netplay.seat。
     */
    if (netplayActive && netplay) {
      localInput[netplay.seat][action] = down
      return
    }
    const nes = browser?.nes
    const code = NES_BUTTON[action]
    if (!nes || code === undefined) return
    const controller = seat === 1 ? 2 : 1
    if (down) nes.buttonDown?.(controller, code)
    else nes.buttonUp?.(controller, code)
  }

  /**
   * RuntimeHandle.sendButton 那一层。它只认八颗真实按键（PadButton），
   * player 是 0 / 1 —— 转成座位交给 sendAction。
   */
  const sendPad = (button: PadButton, down: boolean, player = 0) => {
    sendAction(button, down, player === 1 ? 1 : 0)
  }

  /** 物理手柄的轮询句柄，destroy 时要停 */
  let gamepad: GamepadInput | null = null
  /** 键盘监听的卸载函数，destroy 时要摘 —— 不摘的话方向键会一直被 preventDefault */
  let padKeyboard: (() => void) | null = null

  /** 启动中途失败时也要收掉 Browser 已经建立的全局监听、轮询和音频上下文。 */
  const cleanupBrowserResources = () => {
    battery?.stop()
    battery = null
    try { unlockAudio?.() } catch { /* 清理一个失效的手势监听不能挡住后续资源释放 */ }
    unlockAudio = null
    window.removeEventListener('resize', onResize)
    try { padKeyboard?.() } catch { /* 继续清理 Browser 自己的键盘监听 */ }
    padKeyboard = null
    try { gamepad?.stop() } catch { /* 轮询停止失败不能留下音频和 DOM */ }
    gamepad = null
    const instance = browser
    browser = null
    try {
      instance?.destroy()
    } catch {
      /* Browser 构造或核心启动失败时，尽力清理但不能盖住原始错误 */
    }
    try {
      gain?.disconnect()
    } catch {
      /* AudioContext 可能已随 Browser.destroy 关闭 */
    }
    gain = null
    audioRerouted = false
    host.remove()
  }

  /** 上一次 rAF 到达的时刻；音频那条线靠它判断 rAF 是不是被浏览器停了 */
  let lastRafAt = 0
  /** 上一次补静音垫的时刻，用来限流 */
  let lastCushionAt = 0

  /**
   * 接管 jsnes 的 rAF 回调 —— 「NES 跑太快」的第二个病根，也是高刷屏上最要命的那个。
   *
   * 原版 frame-timer 的逻辑是：把当前时间对齐到 60fps 的格子上，算出距上一帧过了几帧，
   * 然后跑那么多帧。高刷屏上一拍还没到一帧，算出来是 0，直接 return —— 这一步是对的。
   * 问题在于它**只挡了 `numFrames === 0`**：
   *
   *   if (numFrames === 0) return
   *
   * 而 numFrames 是会变成负数的。音频欠载回调每次补帧都把 lastFrameTime 往前推
   * （见 attachAudio），开局缓冲区是空的，第一个欠载就把帧时钟推到 33ms 之后的未来。
   * 从这一刻起 `now - lastFrameTime` 一直是负的，负数漏过那道判断落到下面，
   * 于是**每个 rAF 都老老实实跑一帧**，而且每跑一帧又把 lastFrameTime 再推 16.6ms，
   * 时钟只会越推越远，再也回不来。结果就是帧率等于显示器刷新率：
   *
   *     60Hz  屏 → 60fps，正常，所以这个 bug 一直没被发现
   *     120Hz 屏（MacBook 的 ProMotion）→ 120fps，**整整两倍速**
   *     144Hz 屏 → 2.4 倍速
   *
   * 这里换成自己的一份：负数不再放行，而是把时钟拉回现在并只补一帧；
   * 追帧也加了上限。配合 attachAudio 里「前台不让音频推帧时钟」，
   * 速度就只由真实时间决定，与刷新率无关。
   */
  const installClock = (ft: JsnesFrameTimer) => {
    lastRafAt = performance.now()
    ft.onAnimationFrame = (time: number) => {
      // 联机接管后这套时钟立即退出：任何残留的回调只返回、不再续链，
      // 避免和同步帧循环抢着喂帧把两边锁步打乱。
      if (netplayActive || streamGuest) return
      // 先续上下一拍，后面无论走哪条分支都不会断链
      ft.requestAnimationFrame()
      lastRafAt = performance.now()

      const interval = ft.interval
      // 对齐到 60fps 的格子上，和原版一致
      const excess = time % interval
      const aligned = time - excess

      if (ft.lastFrameTime === false) {
        ft.lastFrameTime = aligned
        return
      }

      let numFrames = Math.round((aligned - ft.lastFrameTime) / interval)

      if (numFrames === 0) return // 高刷屏上很常见：这一拍还没够一帧
      if (numFrames < 0) {
        // 帧时钟被推到了未来（音频补帧干的）。把它拉回来，这一拍只走一帧。
        ft.lastFrameTime = aligned - interval
        numFrames = 1
      } else if (numFrames > MAX_CATCHUP_FRAMES) {
        // 卡了很久（切后台回来、长时间 GC）。补满历史没有意义，直接对齐。
        ft.lastFrameTime = aligned - MAX_CATCHUP_FRAMES * interval
        numFrames = MAX_CATCHUP_FRAMES
      }

      ft.generateFrame()
      ft.onWriteFrame()

      // 多出来的帧摊到下一拍之前跑完，只算不画（和原版一样）。
      // ⚠️ 定时器 id 必须留着：不收的话，切游戏 / 暂停正好撞上一次卡顿时，
      // 还有最多三帧会打在已经拆掉的实例上（抛异常）或者让暂停后的画面又往前走几帧
      const timeToNextFrame = interval - excess
      for (let i = 1; i < numFrames; i++) {
        const id = window.setTimeout(() => {
          catchupTimers.delete(id)
          if (destroyed) return
          ft.generateFrame()
        }, (i * timeToNextFrame) / numFrames)
        catchupTimers.add(id)
      }
    }
  }

  /** 联机只接管模拟帧时钟；保留本地音频节点，双方各自听到自己的游戏声音。 */
  const stopSoloFrameClock = () => {
    const instance = browser
    if (!instance?._frameTimer) return
    soloClockStopped = true
    instance?._frameTimer?.stop?.()
    if (instance?._fpsInterval !== undefined) {
      window.clearInterval(instance._fpsInterval)
      instance._fpsInterval = undefined
    }
  }

  const resumeSoloFrameClock = () => {
    if (!soloClockStopped) return
    const ft = browser?._frameTimer
    if (!ft) return
    soloClockStopped = false
    installClock(ft)
    ft.start?.()
  }

  /** 锁步联机不能只暂停本地一端；握手期间也隐藏单机暂停按钮，避免制造不同步状态。 */
  const setSoloPauseAvailable = (available: boolean) => {
    if (available) caps.add('pause')
    else caps.delete('pause')
    options.onCaps?.(caps)
  }

  /**
   * 往 worklet 里灌一段静音，把缓冲区垫到 AUDIO_CUSHION_MS。
   *
   * jsnes 的 worklet 缓冲区开局是空的，而生产是「每帧一次、一次约 800 个样本」的脉冲，
   * 消费是「每 2.67ms 拿 128 个」的匀速 —— 占用量常年贴着 0，稍微抖一下就见底。
   * 垫上 64ms 之后欠载基本不再发生，帧时钟也就不会被音频推着走。
   */
  const fillCushion = (sp: JsnesSpeakers) => {
    const ctx = sp.audioCtx
    const node = sp.node
    if (!ctx || !node) return
    const n = Math.round((ctx.sampleRate * AUDIO_CUSHION_MS) / 1000)
    const silence = new Float32Array(n)
    node.port.postMessage({ type: 'samples', left: silence, right: silence })
    lastCushionAt = performance.now()
  }

  /**
   * 等 jsnes 的音频节点就绪，然后做两件事。**两件都不能同步做**：
   * `Speakers.start()` 里 `audioCtx` 是同步建的，但 `node` 要等
   * `await audioWorklet.addModule()` 之后才赋值 —— loadROM() 一返回就去读，必然是 null。
   *
   * 一、把真实采样率补给模拟器核心（「跑太快」的病根之一，另一个在 installClock）
   *
   *   jsnes 的 Browser 在构造 NES 时写的是 `sampleRate: this._speakers.getSampleRate()`，
   *   而那一刻 audioCtx 还没建，getSampleRate() 只能返回兜底值 44100。
   *   等 AudioContext 真起来，用的是声卡的原生采样率，绝大多数机器是 48000。
   *
   *   于是核心按 44100 产样本（每帧约 734 个），worklet 按 48000 消费 ——
   *   永远产不够，缓冲区一直空，worklet 每个渲染块都报 underrun，
   *   而 Browser 对 underrun 的处理是「连跑两帧追音频」。这些补出来的帧会把
   *   FrameTimer.lastFrameTime 往前推，requestAnimationFrame 那条线算出 numFrames === 0
   *   就直接 return —— 画面时钟让位给音频时钟，最后稳定在
   *
   *       60.098 × 48000 / 44100 ≈ 65.4 fps    （快约 9%）
   *
   *   外接 96kHz 的声卡就是 2.18 倍速。有意思的是 jsnes 核心自己的默认值就是 48000，
   *   是 Browser 这层包装把它改坏了。
   *
   * 二、插一个 gain 节点，音量才调得动、录像才有声音
   *
   * 三、把「缓冲区见底」的处理从「补两帧模拟」改成「补一段静音」
   *
   *   jsnes 原来的欠载回调是 generateFrame() 两次，而 generateFrame() 会把帧时钟往前推
   *   —— 等于把模拟速度从「真实时间」交给「声卡采样率」。页面切到后台、rAF 被浏览器
   *   停掉时这么做是对的（不然声音会断），但在前台它只会和 rAF 那条线打架，
   *   还会把 lastFrameTime 推到未来，触发 installClock 里说的那个负数 bug。
   *   所以这里按「rAF 还活着没」分流：活着就只补静音垫，停了才让音频接管。
   *
   * 暂停会把整个 AudioContext 关掉（Speakers.stop()），恢复播放时重建一个新的，
   * 所以恢复之后要再调一次 —— 旧的 gain 挂在已经关闭的 context 上，是死的。
   */
  const attachAudio = () => {
    const speakers = browser?._speakers
    const ctx = speakers?.audioCtx
    const node = speakers?.node
    if (destroyed || !speakers || !ctx || !node) return

    /**
     * AudioContext 得自己叫醒。
     *
     * 这个 context 是 Browser 构造函数里建的，而那是在 `await import('jsnes')` 和 ROM 下载
     * **之后** —— 离玩家点「开始」已经隔了两趟网络。Chrome 靠 sticky activation 还能直接
     * running，Safari / iOS 要求 resume() 发生在手势处理里，于是它一直 suspended：
     * 画面照跑（帧时钟走 rAF，跟音频无关），声音一点没有，玩家也看不出为什么。
     * 顺带还坑录像：captureSources 交出去的 gain 挂在睡着的 context 上，录出来是哑的。
     *
     * 先试着直接 resume；还醒不了就挂一次性的手势监听，玩家按第一个键或点一下就活了。
     */
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {})
      if (ctx.state === 'suspended' && !unlockAudio) {
        const wake = () => {
          void ctx.resume().catch(() => {})
          unlockAudio?.()
          unlockAudio = null
        }
        const events = ['pointerdown', 'touchend', 'keydown'] as const
        for (const ev of events) window.addEventListener(ev, wake, { once: true, passive: true })
        unlockAudio = () => {
          for (const ev of events) window.removeEventListener(ev, wake)
        }
      }
    }

    // 一、采样率
    const nes = browser?.nes
    if (nes?.papu && nes.opts && ctx.sampleRate > 0 && nes.opts.sampleRate !== ctx.sampleRate) {
      nes.opts.sampleRate = ctx.sampleRate // 之后 papu.reset() 会重新读这里
      nes.papu.sampleRate = ctx.sampleRate // 当前实例立即生效
      // 传 60 算出来的正好等于 papu.reset() 里那个公式，不用自己硬写 CPU 频率常量
      nes.setFramerate?.(60)
    }

    // 三、缓冲垫与欠载分流（放在音量之前：先把缓冲区垫起来，别让开局那几拍先欠载）
    fillCushion(speakers)
    speakers.onBufferUnderrun = () => {
      const sp = browser?._speakers
      if (destroyed || !sp) return
      if (netplayActive || soloClockStopped || soloPaused || streamGuest) {
        // 只有交出状态、暂停或锁步期间才限制补帧，等待访客的房主仍按单机方式播放声音。
        if (performance.now() - lastCushionAt > CUSHION_REFILL_MS) fillCushion(sp)
        return
      }
      if (performance.now() - lastRafAt > RAF_STALE_MS) {
        // rAF 真的停了（页面在后台）。这时让音频接管时钟 —— 和 jsnes 原来的行为一致，
        // 否则声音会一直断。回到前台后 installClock 会把帧时钟拉回来。
        const ft = browser?._frameTimer
        ft?.generateFrame()
        ft?.generateFrame()
        return
      }
      // 前台的欠载只是抖动：补静音，不动帧时钟
      if (performance.now() - lastCushionAt > CUSHION_REFILL_MS) fillCushion(sp)
    }

    // 二、音量：把 worklet -> destination 的直连改成 worklet -> gain -> destination
    try {
      gain?.disconnect()
    } catch {
      /* 旧的挂在已关闭的 context 上，断不开也无所谓 */
    }
    gain = null
    audioRerouted = false
    let g: GainNode | null = null
    try {
      g = ctx.createGain()
      g.gain.value = volume
      node.disconnect()
      node.connect(g).connect(ctx.destination)
      gain = g
      audioRerouted = true
      caps.add('volume')
      options.onCaps?.(caps)
    } catch {
      // 改线若只做了一半，尽力恢复上游的直连；否则 safe stop 会误判，声音也会静默。
      try {
        node.disconnect()
        node.connect(ctx.destination)
      } catch {
        /* context 已失效时只能等下一次 start 重建 */
      }
      try {
        g?.disconnect()
      } catch {
        /* ignore */
      }
      gain = null
      audioRerouted = false
    }
  }

  /** 把某个座位的按键位掩码施加到 jsnes（只在变化时发 down/up，避免每帧刷） */
  const applySeat = (seat: number, bits: number) => {
    const nes = browser?.nes
    if (!nes) return
    const prev = appliedSeatBits[seat] ?? -1
    if (prev === bits) return
    const controller = seat === 1 ? 2 : 1
    for (let i = 0; i < NETPLAY_ACTIONS.length; i++) {
      const on = (bits & (1 << i)) !== 0
      const was = (prev & (1 << i)) !== 0
      if (on === was) continue
      const code = NES_BUTTON[NETPLAY_ACTIONS[i]]
      if (code === undefined) continue
      if (on) nes.buttonDown?.(controller, code)
      else nes.buttonUp?.(controller, code)
    }
    appliedSeatBits[seat] = bits
  }

  /**
   * 同步帧循环：每帧把「本地输入（延迟 D 帧）+ 对方输入（同帧号、同样延迟）」施加后推进一帧。
   * 两边延迟一致 → 施加的输入对完全一致 → jsnes 确定性 → 画面同步。
   */
  const startNetplayLoop = (ft: JsnesFrameTimer) => {
    const interval = ft.interval
    const stepOne = (): boolean => {
      if (!netplayActive || !netplay) return false
      const mySeat = netplay.seat
      const other = mySeat === 0 ? 1 : 0
      const D = netplay.bufferFrames
      if (pendingLocalFrame !== applyFrame) {
        pendingLocalFrame = applyFrame
        pendingLocalBits = encodeInput(localInput[mySeat])
        pendingLocalSent = false
      }
      if (!pendingLocalSent) pendingLocalSent = netplay.sendLocal(applyFrame, pendingLocalBits)
      // 数据通道还没真正可用时一帧都不能先跑；否则开头那几帧永远不会发给对端。
      if (!pendingLocalSent) return false
      const idx = applyFrame - D
      const remoteBits = idx < 0 ? 0 : netplay.remoteBitsFor(idx)
      // 旧实现用“上一帧按键”顶缺包并继续跑。网络稍抖一次，两边状态就永久分叉；
      // 可靠通道上正确做法是短暂停住，等这一帧真的到齐再推进。
      if (remoteBits === undefined) return false
      // 本地输入也延迟 D 帧，用定长环形缓冲
      localRing.push(pendingLocalBits)
      while (localRing.length > D + 1) localRing.shift()
      if (idx < 0) {
        applySeat(mySeat, 0)
        applySeat(other, 0)
      } else {
        const lb = localRing[0]
        applySeat(mySeat, lb)
        applySeat(other, remoteBits)
        netplay.pruneRemote(idx - 1)
      }
      ft.generateFrame()
      ft.onWriteFrame()
      applyFrame++
      pendingLocalFrame = -1
      return true
    }
    const tick = (time: number) => {
      if (!netplayActive) return
      // 让音频欠载逻辑以为 rAF 还活着，别来抢帧时钟
      lastRafAt = performance.now()
      const excess = time % interval
      const aligned = time - excess
      if (ft.lastFrameTime === false) {
        ft.lastFrameTime = aligned
        netplayRaf = requestAnimationFrame(tick)
        return
      }
      let num = Math.round((aligned - ft.lastFrameTime) / interval)
      if (num === 0) {
        netplayRaf = requestAnimationFrame(tick)
        return
      }
      if (num < 0) {
        ft.lastFrameTime = aligned - interval
        num = 1
      } else if (num > MAX_CATCHUP_FRAMES) {
        ft.lastFrameTime = aligned - MAX_CATCHUP_FRAMES * interval
        num = MAX_CATCHUP_FRAMES
      }
      if (!stepOne()) {
        // 等网络的时间不是“落后了几帧”；把墙钟对齐到现在，恢复后不能补出一场帧风暴。
        ft.lastFrameTime = aligned
        clearCatchup()
        netplayRaf = requestAnimationFrame(tick)
        return
      }
      const timeToNext = interval - excess
      for (let i = 1; i < num; i++) {
        const id = window.setTimeout(() => {
          catchupTimers.delete(id)
          if (netplayActive && !destroyed) stepOne()
        }, (i * timeToNext) / num)
        catchupTimers.add(id)
      }
      netplayRaf = requestAnimationFrame(tick)
    }
    netplayRaf = requestAnimationFrame(tick)
  }

  const resetNetplayLoop = () => {
    applyFrame = 0
    localRing.length = 0
    pendingLocalFrame = -1
    pendingLocalBits = 0
    pendingLocalSent = false
    appliedSeatBits[0] = -1
    appliedSeatBits[1] = -1
    localInput[0] = {}
    localInput[1] = {}
  }

  /** 连接失败 / 对端离开 / 玩家主动退出都走同一条清理，不能留下幽灵房和 rAF。 */
  const leaveNetplay = (target: JsnesNetplay | null = netplay, resumeSolo = true) => {
    if (!target || (netplay && target !== netplay)) return
    netplayActive = false
    netplayHasPeer = false
    if (netplayRaf) cancelAnimationFrame(netplayRaf)
    netplayRaf = 0
    clearCatchup()
    target.close()
    if (netplay === target) netplay = null
    netplaySession.current = null
    const nes = browser?.nes
    if (nes) {
      releaseNetplaySeatInputs(appliedSeatBits, (seat, action) => {
        const code = NES_BUTTON[action]
        if (code !== undefined) nes.buttonUp?.(seat === 1 ? 2 : 1, code)
      })
    }
    resetNetplayLoop()
    if (!destroyed) setSoloPauseAvailable(true)
    if (!resumeSolo || destroyed || streamGuest) return
    if (peerStateApplied) batteryWarning('peer')
    else battery?.resume()
    // 联机期间音频一直运行；这里只重启被初始状态同步停掉的模拟帧时钟。
    resumeSoloFrameClock()
  }

  /** 开 / 加入 jsnes 联机；返回是否成功发起了连接 */
  const startNetplay = async (): Promise<boolean> => {
    if (netplay || !netplaySession.current || !browser?.nes) return false
    const session = netplaySession.current
    // 等待访客的房主仍可暂停；加入别人的房间前必须先恢复，避免两端帧时钟失步。
    if (soloPaused && session.mode !== 'host') return false
    netplayHasPeer = false
    setSoloPauseAvailable(session.mode === 'host')
    const np = new JsnesNetplay({
      roomId: session.roomId,
      seat: session.mode === 'host' ? 0 : 1,
      bufferFrames: session.bufferFrames ?? 2,
      gameId: netplayGameId,
      captureInitialState: () => {
        // 暂停期间收到访客时不能把静止的一帧交给对端开始锁步。
        if (soloPaused) throw new Error('房主已暂停游戏，请恢复后重试')
        setSoloPauseAvailable(false)
        battery?.suspend()
        const nes = browser?.nes
        if (!nes) throw new Error('模拟器尚未准备好')
        clearCatchup()
        stopSoloFrameClock()
        return snapshotJsnesState(nes)
      },
      applyInitialState: (state) => {
        const nes = browser?.nes
        if (!nes || !state || typeof state !== 'object') throw new Error('房主状态不可用')
        clearCatchup()
        stopSoloFrameClock()
        // 对端的卡带 RAM 不能写回本机自己的卡带档。
        peerStateApplied = Boolean(battery)
        battery?.stop()
        restoreJsnesState(nes, state)
        alignAudioRate()
      },
      onReady: () => {
        if (destroyed || netplay !== np || !browser) return
        if (soloPaused) throw new Error('请先恢复游戏，再开始联机')
        const ft = browser._frameTimer
        if (!ft || !Number.isFinite(ft.interval) || ft.interval <= 0
          || typeof ft.generateFrame !== 'function' || typeof ft.onWriteFrame !== 'function') {
          throw new Error('模拟器帧时钟不可用，无法开始联机')
        }
        if (hybrid) {
          remoteVideo?.remove()
          remoteVideo = null
          streamGuest = false
          streamNetplay?.setLockstep(true)
        }
        netplayActive = true
        stopSoloFrameClock()
        resetNetplayLoop()
        startNetplayLoop(ft)
      },
      onError: (message) => {
        if (netplay === np) leaveNetplay(np)
        session.onError?.(message)
      },
      onState: session.onLinkState,
      onPeerCount: (count) => {
        if (netplay !== np) return
        if (count > 1) {
          netplayHasPeer = true
          setSoloPauseAvailable(false)
          if (soloPaused) {
            // 等待时可能已暂停。尽快结束这次握手，让房主立即拿回恢复按钮。
            // 延后一拍清理，避免打断信令回调内部的状态更新。
            queueMicrotask(() => {
              if (netplay !== np || !soloPaused) return
              leaveNetplay(np)
              session.onError?.('房主已暂停游戏，请恢复后重试')
            })
          }
        }
        session.onPlayers?.(count)
      },
      onRoom: session.onRoom,
      onHostLeft: () => {
        if (netplay === np) leaveNetplay(np)
        session.onHostLeft?.()
      },
    })
    // 必须在第一个 await 之前占住这格：否则玩家连点两次会并发开两条 WebSocket、留下幽灵房。
    netplay = np
    // 房主等人时仍在本机游玩，卡带存档须继续保存到交出初始状态为止。
    if (session.mode === 'join') battery?.suspend()
    try {
      await np.connect()
    } catch (e) {
      console.warn('[jsnes-netplay] 连接失败', e)
      if (netplay === np) leaveNetplay(np)
      session.onError?.(e instanceof Error ? e.message : String(e))
      return false
    }
    return true
  }

  const stopHybrid = (restoreStream: boolean) => {
    if (!hybrid) return
    hybrid = false
    streamNetplay?.setLockstep(false)
    leaveNetplay(netplay, !streamGuest)
    if (restoreStream) streamNetplay?.showRemote()
  }

  const startHybrid = (mode: 'host' | 'join', roomId?: string) => {
    if (hybrid || netplay || !streamNetplay || destroyed || soloPaused) return
    hybrid = true
    netplaySession.current = {
      mode, roomId,
      onRoom: (id, isHost) => { if (isHost && hybrid) streamNetplay?.sendNesRoom(id) },
      onError: () => stopHybrid(true),
      onHostLeft: () => stopHybrid(true),
    }
    void startNetplay()
  }

  /** 共用房间的访客播放房主画面，房主则继续运行本机 jsnes。 */
  const startStreamNetplay = (session: NetplaySession): boolean => {
    if (destroyed || streamNetplay || netplay || !browser?.nes || soloPaused) return false
    // 不同核心的即时存档不能互读，接管时必须明确告知调用方。
    if (session.initialState) {
      session.onConnectionFailed?.('当前核心无法读取房主的即时存档')
      return false
    }
    const release = (seat: number) => {
      for (const code of Object.values(NES_BUTTON)) browser?.nes?.buttonUp?.(seat + 1, code)
    }
    const finish = () => {
      if (streamNetplay !== np) return
      streamNetplay = null
      if (!destroyed) setSoloPauseAvailable(true)
    }
    const np = new JsnesStreamNetplay({
      ...session,
      onConnectionFailed: (message) => { finish(); session.onConnectionFailed?.(message) },
      onHostLeft: () => { finish(); session.onHostLeft?.() },
    }, {
      canvas,
      audio: () => gain ? { node: gain, context: gain.context as AudioContext } : null,
      input: (seat, action, down) => {
        const nes = browser?.nes
        if (!nes) return
        if (down) nes.buttonDown?.(seat + 1, NES_BUTTON[action])
        else nes.buttonUp?.(seat + 1, NES_BUTTON[action])
      },
      release,
      nesId: netplayGameId,
      onNesPeer: () => startHybrid('host'),
      onNesRoom: (id) => startHybrid('join', id),
      onNesPeerLeft: () => stopHybrid(true),
      receive: (stream) => {
        if (!stream) {
          if (hybrid) stopHybrid(false)
          remoteVideo?.remove()
          remoteVideo = null
          streamGuest = false
          if (!destroyed) resumeSoloFrameClock()
          return
        }
        if (netplayActive || !stream.getVideoTracks().length || remoteVideo) return
        // 远端视频就绪才停本机时钟，连接失败时仍可继续单机游玩。
        streamGuest = true
        stopSoloFrameClock()
        release(0)
        release(1)
        const video = document.createElement('video')
        video.autoplay = true
        video.playsInline = true
        video.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:#000'
        video.srcObject = stream
        host.appendChild(video)
        remoteVideo = video
        void video.play().catch(() => {
          // 自动播放声音可能被浏览器拦住，先显示画面，下一次操作再恢复声音。
          video.muted = true
          void video.play().catch(() => {})
          host.addEventListener('pointerdown', () => { video.muted = false }, { once: true })
        })
      },
    })
    streamNetplay = np
    setSoloPauseAvailable(false)
    const connect = async () => {
      // worklet 比画面晚就绪时，等音频节点接好再采集，避免首个访客永远收不到声音。
      for (let i = 0; session.mode === 'host' && !gain && browser?._speakers?.audioCtx && i < 40; i++) {
        await new Promise<void>(resolve => window.setTimeout(resolve, 50))
        if (destroyed || streamNetplay !== np) return
      }
      if (!destroyed && streamNetplay === np) await np.start()
    }
    void connect().catch((error: unknown) => {
      np.close()
      if (streamNetplay === np) streamNetplay = null
      if (!destroyed) setSoloPauseAvailable(true)
      session.onConnectionFailed?.(error instanceof Error ? error.message : '联机连接失败')
    })
    return true
  }

  const closeStreamNetplay = () => {
    stopHybrid(false)
    const np = streamNetplay
    streamNetplay = null
    np?.close()
    if (!destroyed) setSoloPauseAvailable(true)
  }

  /** 引擎起来后若带着联机会话，立刻开房 / 进房 */
  const maybeStartNetplay = () => {
    if (netplaySession.current && !netplay) void startNetplay()
    else if (options.netplay && !streamNetplay) startStreamNetplay(options.netplay)
  }

  void (async () => {
    try {
      options.onProgress?.({ phase: 'engine' })
      const [{ Browser, NES }, buf] = await Promise.all([
        import('jsnes').catch((error: unknown) => {
          throw new JsnesStartupError(error instanceof Error ? error.message : String(error), 'runtime')
        }),
        readJsnesRom(options.game, options.onProgress, aborter.signal, options.onRomLoadStart, options.onRomNetworkStage).catch((error: unknown) => {
          if (error instanceof JsnesRomTooLargeError) throw error
          throw new JsnesStartupError(
            error instanceof Error ? error.message : String(error),
            isRomNetworkFailure(error) ? 'network' : 'content',
          )
        }),
      ])
      options.onProgress?.({ phase: 'starting', ratio: 1 })
      if (destroyed) return

      /*
        mapper 编号只是第一层：jsnes 还会忽略 NES 2.0 的 submapper / 制式 / 主机类型，
        也不会正确装入 trainer。只检查 mapper 会出现“开得起来但板子接线或时钟不对”的
        假成功，往往玩到后面才坏。统一走 nesMapper.ts 的完整静态体检，和页面选引擎
        使用同一套规则；不兼容不是网络或运行故障，直接让给 EmulatorJS。

        ROM 已经进 IndexedDB 缓存（romLoader 的 loadGameBytes），换引擎不会重下。
      */
      const compatibility = analyzeJsnesCompatibility(buf)
      if (!compatibility.compatible) {
        options.onUnsupported?.(compatibility.message)
        return
      }
      netplayGameId = jsnesRomFingerprint(new Uint8Array(buf))
      // 读分 / 排行榜按裸 ROM 指纹分版本；和 FCEUmm 那边哈希的是同一个 .nes 文件。
      scoreRomBytes = new Uint8Array(buf)

      const romData = toBinaryString(buf)
      const startupError = probeJsnesStartup(NES, romData)
      if (startupError) {
        options.onUnsupported?.(`jsnes 开局自检失败：${startupError.message}`)
        return
      }
      try {
        battery = await prepareJsnesBattery(
          new Uint8Array(buf), compatibility.mapper, netplayGameId, options.gameSlug, batteryWarning,
        )
      } catch {
        batteryWarning('storage')
      }
      if (destroyed) {
        battery?.stop()
        battery = null
        return
      }

      // ⚠️ 刻意不传 romData。
      // jsnes 的构造函数是「先把 document 级键盘监听挂上、启动手柄轮询，最后才 loadROM」，
      // 而 loadROM 会对非法 ROM 或不支持的 mapper 抛错。一旦在构造函数里抛出来，
      // 我们拿不到实例，也就调不到 destroy() —— 那三个 keydown/keyup/keypress 监听会永久
      // 留在 document 上，把全站的方向键和 Z/X/A/S 全部 preventDefault 掉：
      // 搜索框打不出字、页面没法用方向键滚动，只能刷新页面。
      // 分两步来，loadROM 抛错时实例已经在手上，可以正常清理干净。
      clearBrokenGamepadConfig()
      browser = new Browser({
        container: host,
        /**
         * 这是**运行期**的错误通道，游戏跑起来之后还会来。播放器把 onReady 之后的 onError
         * 当成「这局完了」直接拆会话（进度全丢），而 jsnes 遇到一个不认识的操作码、
         * 或者销毁时残留的补帧撞上已经拆掉的实例，都会走到这儿 —— 那不该让玩家赔上一小时的进度。
         * 开局前照报（还能自动重试一次），开局后只留痕。
         */
        onError: (err: Error) => {
          if (destroyed) return
          if (readyFired) {
            console.warn('[jsnes] 运行期错误（不拆会话）', err)
            return
          }
          cleanupBrowserResources()
          options.onError?.(fmt(rt.jsnesRunFailed, { msg: err.message }), 'runtime')
        },
      }) as unknown as JsnesBrowser

      if (browser._speakers) {
        installJsnesSafeStop(
          browser._speakers,
          () => audioRerouted,
          () => {
            audioRerouted = false
            try {
              gain?.disconnect()
            } catch {
              /* context 已关时节点可能也已失效 */
            }
            gain = null
          },
        )
        audioLifecyclePatched = installJsnesSafeStart(
          browser._speakers,
          attachAudio,
          (error) => console.warn('[jsnes] 音频初始化失败，继续静音运行', error),
        )
      }

      try {
        browser.loadROM(romData)
      } catch (e) {
        cleanupBrowserResources()
        /**
         * ⚠️ loadROM 失败要换引擎，不能原样重试。
         *
         * 静态体检已经逐位复刻当前 jsnes 的头解析，但未来升级依赖后解析规则可能改变，
         * mapper 实现也可能在构造阶段发现更细的板型限制。开局异常仍然属于“能力不支持”，
         * 交给 onUnsupported 走换引擎；没有下一个引擎时播放器会退回报错，语义不丢。
         */
        if (!readyFired) {
          options.onUnsupported?.(e instanceof Error ? e.message : String(e))
          return
        }
        throw e
      }
      // loadROM 启动的首帧在下一次事件循环；先恢复卡带 RAM，游戏才能读到旧进度。
      battery?.start(() => browser?.nes)

      // 帧时钟要在 loadROM() 之后接管：loadROM() 内部会调 start()，那之前 _frameTimer
      // 还没开始跑。换掉的是实例属性 onAnimationFrame，而 requestAnimationFrame() 每次
      // 都重新读它，所以从下一拍起就走我们这份（原版最多再跑一拍，无害）。
      if (browser._frameTimer) installClock(browser._frameTimer)

      window.addEventListener('resize', onResize)

      for (const c of ['screenshot', 'record', 'gamepad', 'touchpad'] as Capability[]) caps.add(c)
      if (!options.jsnesNetplay) caps.add('pause')

      /*
        停掉 jsnes 自带的键盘映射，换上我们自己那套（services/padKeys.ts + padKeyboard.ts）。

        为什么要换：它读 e.keyCode（跟键盘布局走，AZERTY 上物理位置对不上）、存在裸的
        localStorage['keys'] 里、而且 onButtonDown 被 disableIfGamepadEnabled 包着 ——
        一旦 gamepadConfig 存在就**静默失效**。三条理由都写在 padKeys.ts 开头。
        换成 code 之后还白捡一个：2P 的小键盘不再依赖 NumLock。

        ⚠️ 是直接把 keys 置空，不是调 keyboard.setKeys({}) —— 后者会把空表写进
        localStorage['keys'] 落盘，等于替玩家在一个不属于我们的键上留垃圾。
        置空之后它的 handleKeyDown 一个键都匹配不上，那三个监听就成了空转
        （留着不摘：destroy() 认的是同一批函数引用，摘了它自己反而清理不干净）。
      */
      if (browser.keyboard) browser.keyboard.keys = {}
      padKeyboard = installPadKeyboard(sendAction)

      // 物理手柄：jsnes 自带那套走不通（见 clearBrokenGamepadConfig），改成自己轮询
      gamepad = startGamepadInput(sendPad)
      if (browser.nes) caps.add('saveState')
      options.onCaps?.(caps)

      // 音频要等 AudioWorklet 加载完才能接，不能在这里同步做（见 attachAudio 的说明）
      if (!audioLifecyclePatched) attachAudio()

      readyFired = true
      options.onReady?.()
      options.onStart?.()
      // 带着联机会话挂载时，引擎起来立刻开房 / 进房
      maybeStartNetplay()
    } catch (e) {
      if (destroyed) return
      const msg = e instanceof Error ? e.message : String(e)
      if (!readyFired) cleanupBrowserResources()
      if (e instanceof JsnesRomTooLargeError) {
        options.onUnsupported?.(e.message)
        return
      }
      options.onError?.(fmt(rt.jsnesLoadFailed, { msg }), e instanceof JsnesStartupError ? e.scope : 'runtime')
    }
  })()

  const canvas = () => browser?._screen?.canvas ?? (host.querySelector('canvas') as HTMLCanvasElement | null)
  const scoreRomSha256 = memoizedRomHash(() => scoreRomBytes ? hashBytes(scoreRomBytes) : Promise.resolve(null))

  const importBatterySave = async (data: Uint8Array, format: string | undefined) => {
    if (destroyed || netplay || streamNetplay || netplayActive || !battery || format !== `battery:jsnes/${netplayGameId}.srm`) {
      throw new Error(rt.stateBad)
    }
    const wasPaused = soloPaused
    // 读入卡带档需要重开。先停帧，避免导入期间游戏继续改变正在备份的进度。
    soloPaused = true
    clearCatchup()
    browser?.stop?.()
    gain = null
    if (!(await battery.importSave(data))) {
      if (!destroyed && !wasPaused && !netplay && !netplayActive) {
        soloPaused = false
        browser?.start?.()
      }
      throw new Error(rt.jsnesBatteryStorage)
    }
  }

  return {
    caps,
    volume,
    get saveMetadata() {
      return { core: 'jsnes', build: '3.0.0', format: 'jsnes-state', romFingerprint: netplayGameId ? `jsnes-${netplayGameId}` : undefined }
    },
    // jsnes 的 2 KiB 工作内存与 FCEUmm 的 system RAM 是同一块 $0000–$07FF，分数配置两边通用。
    scoreMemory: {
      platform: 'nes',
      regionIds: ['ram'],
      snapshot() {
        const mem = browser?.nes?.cpu?.mem
        return mem && mem.length >= 0x800 ? { ram: mem.slice(0, 0x800) } : null
      },
      romSha256: scoreRomSha256,
    },
    setPaused: (paused) => {
      // 等待访客的房主可以暂停。访客出现或锁步开始后，暂停一端会让双方失步。
      if (streamNetplay || netplayActive || (netplay && (netplay.seat !== 0 || netplayHasPeer))) return
      if (paused === soloPaused) return
      if (paused) {
        soloPaused = true
        // 补帧的定时器要一起收：否则暂停之后画面还会往前走一两帧
        clearCatchup()
        browser?.stop?.()
        // Speakers.stop() 把 AudioContext 关了，手上这个 gain 已经是死的
        gain = null
        return
      }
      soloPaused = false
      browser?.start?.()
      // 安全启动包装器会在新 worklet ready 后重新接采样率与音量节点。
    },
    setVolume: (v) => {
      volume = Math.max(0, Math.min(1, v))
      if (gain) gain.gain.value = volume
    },
    // 屏幕手柄和物理手柄走同一个入口（见 sendPad）
    sendButton: sendPad,
    // ── jsnes P2P 联机：在已运行的这一局上开 / 加入，不重开（见 startNetplay）──
    openNetplay: (session) => startStreamNetplay(session),
    openJsnesNetplay: (session) => {
      if (netplay || streamNetplay || !browser?.nes) return false
      if (soloPaused && session.mode !== 'host') {
        window.setTimeout(() => session.onError?.('请先恢复游戏，再开始联机'), 0)
        return false
      }
      netplaySession.current = session
      if (readyFired) void startNetplay()
      return true
    },
    closeNetplay: () => {
      closeStreamNetplay()
      leaveNetplay()
    },
    importBatterySave,
    listBatteryBackups: () => battery?.listBackups() ?? Promise.resolve([]),
    restoreBatteryBackup: async (id) => {
      const data = await battery?.readBackup(id)
      if (!data) throw new Error(rt.stateBad)
      await importBatterySave(data, `battery:jsnes/${netplayGameId}.srm`)
    },
    screenshot: async () => {
      const c = canvas()
      return c ? canvasToBlob(c) : null
    },
    saveState: async () => {
      const nes = browser?.nes
      if (!nes) return null
      const state = snapshotJsnesState(nes)
      // toJSON 拿不到东西时 JSON.stringify 返回的是 undefined，new Blob([undefined])
      // 会生成一个 9 字节、内容是「undefined」的文件 —— 工具栏只判 !blob，
      // 那份垃圾会被当成存档推上云端，盖掉玩家上一份好的
      if (!state || typeof state !== 'object') return null
      const json = JSON.stringify({ tag: STATE_TAG, game: options.gameName, romFingerprint: `jsnes-${netplayGameId}`, state })
      if (!json) return null
      return new Blob([json], { type: 'application/json' })
    },
    loadState: async (data) => {
      const nes = browser?.nes
      if (!nes) return
      // 单边读档会把锁步双方的 CPU/PPU 状态分开；任何一侧都必须先离开房间。
      if (netplay || streamNetplay || netplayActive) throw new Error(rt.stateLoadMultiplayerBlocked)
      if (data.byteLength > MAX_JSNES_STATE_BYTES) throw new Error(rt.stateBad)
      let file: unknown
      try {
        file = JSON.parse(new TextDecoder().decode(data))
      } catch {
        throw new Error(rt.stateBad)
      }
      /**
       * 认一遍再喂给 fromJSON。文件选择器什么都收得下，而 fromJSON 是照着自己的
       * 属性表往活着的模拟器里抄 —— 喂一份别的 JSON（Flash 存档、别的模拟器的存档）
       * 进去，等于把 CPU 寄存器和内存写成 undefined：画面变雪花，而工具栏还报「读档完成」，
       * 正在玩的进度当场没了。
       */
      const wrapped = file as { tag?: string; game?: string; romFingerprint?: unknown; state?: unknown } | null
      const state =
        wrapped && wrapped.tag === STATE_TAG
          ? wrapped.state
          : // 老版本存的是裸 state，认一个 jsnes 一定有的字段
            file && typeof file === 'object' && 'cpu' in (file as object)
            ? file
            : null
      if (!state || typeof state !== 'object') throw new Error(rt.stateBad)
      /**
       * 认出「是 jsnes 存档」还不够，还得认「是**这一款**的存档」。
       *
       * saveState 一直把 game 写进文件，却从来没人校验过。文件选择器什么都收得下：
       * 在 A 游戏导出的档，到 B 游戏里点读档就能选中它 —— tag 一样，校验通过，
       * fromJSON 把 A 的 CPU / PPU / 内存抄进正在跑的 B，而 mapper 和 PRG/CHR 还是 B 的：
       * 画面立刻雪花或死机，工具栏却报「读档完成」，B 这局的进度当场没了。
       * 老档没有 game 字段，放行保持兼容。
       */
      const from = wrapped?.tag === STATE_TAG ? wrapped.game : undefined
      const fingerprint = wrapped?.tag === STATE_TAG ? wrapped.romFingerprint : undefined
      if (fingerprint !== undefined && fingerprint !== `jsnes-${netplayGameId}`) throw new Error(rt.stateRomMismatch)
      // 老档只有游戏名；新档按 ROM 内容识别，改名或同名汉化版都不会串档。
      if (fingerprint === undefined && from && options.gameName && from !== options.gameName) {
        throw new Error(fmt(rt.stateForeign, { game: from }))
      }
      try {
        restoreJsnesState(nes, state)
        alignAudioRate()
        battery?.capture()
      } catch (error) {
        if (error instanceof JsnesStateRestoreError) {
          if (error.reason === 'invalid') throw new Error(rt.stateShapeBad)
          if (error.reason === 'restored') throw new Error(rt.stateRestoreFailed)
          throw new Error(rt.stateRollbackFailed)
        }
        throw error
      }
    },
    // 录声音接在自己插的 gain 上：录到的就是玩家听到的
    captureSources: (): CaptureSources => ({
      canvas: canvas(),
      audioNode: gain,
      audioContext: browser?._speakers?.audioCtx ?? null,
    }),
    destroy: () => {
      destroyed = true
      aborter.abort()
      closeStreamNetplay()
      // 旧实现只拆 Browser，WebSocket / PeerConnection 和服务端房间都留到超时才消失。
      leaveNetplay(netplay, false)
      clearCatchup()
      cleanupBrowserResources()
    },
  }
}
