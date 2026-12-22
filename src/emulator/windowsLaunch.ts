/**
 * Windows 客体的自动启动。
 *
 * js-dos 的 ci-ready 只表示 DOSBox-X 接口建好了，此时 Windows 往往还停在 BIOS、启动
 * Logo 或磁盘检查。过去从 ci-ready 直接倒计时，慢设备会在桌面出现前把 Ctrl+Esc / R
 * 全部吞掉，而且只有一次机会。DOSBox-X 没有“桌面已就绪”事件，但会在 Windows 切进
 * 图形界面时把画面切到至少 640×480；因此把后台配置的等待秒数锚定到这个信号之后。
 */
import { startActiveTimeout } from './activeTimeout'

interface WindowsLaunchEvents {
  onFrameSize: (consumer: (width: number, height: number) => void) => void
}

export interface WindowsLaunchCi {
  screenshot?: () => Promise<ImageData>
  sendKeyEvent: (keyCode: number, pressed: boolean) => void
  events?: () => WindowsLaunchEvents
}

export type WindowsLaunchShell = '3x' | '9x'

/** 极少数自定义镜像不报告画面尺寸，不能让它们永远等不到启动。 */
export const WINDOWS_GRAPHICS_SIGNAL_FALLBACK_MS = 90_000

/** 720×400 / 640×400 都还是 DOS 文本或启动阶段；Win95 桌面会进入 640×480 或更高。 */
export function isWindowsGraphicsMode(width: number, height: number): boolean {
  return width >= 640 && height >= 480
}

export function windowsLaunchDelayMs(waitSeconds = 24): number {
  return Math.max(5, Math.min(120, waitSeconds)) * 1000
}

/**
 * 敲完启动命令之后，最多再花多久确认「客体里真的有反应」。
 *
 * ⚠️ 这是整条 Windows 客体链路上最重要的一道闸，值得说清楚：
 *
 * 以前 `finishLaunch` 是**无条件**在回车后 5 秒调 `onLaunched()`（= markReady）的，
 * 和客体里到底发生了什么完全无关。而 markReady 会顺手把 `readyFallback` 那个超时兜底
 * clearTimeout 掉、把 `ready` 置真 —— 于是启动链上任何一步走岔（开始菜单没开、Run 框没弹、
 * 盘符猜错、EXE 名字不是 8.3、缺 DLL），玩家看到的都是「遮罩撤掉 + 状态运行中 + 记一次游玩」，
 * 而且那唯一一次自动重试也被作废了。**这条链被设计成不可能报失败。**
 *
 * 现在改成拿画面当证据。判据刻意定得**极其保守**：只有在这段时间里画面
 * 几乎一个像素都没动（低于 CHANGE_RATIO）才判失败。理由是两个方向的误判代价差得很远 ——
 *   · 误判成功（今天的行为）= 玩家对着桌面干瞪眼，永远没人告诉他出了什么事
 *   · 误判失败 = 把一局本来能成的游戏拆掉重来，等好几分钟
 * 所以宁可放过一些失败，也不能冤枉一次成功。「敲下去的键全打进了空气」这一类
 * （最常见、也最没救的一类）画面确实纹丝不动，跑不掉。
 */
export const WINDOWS_LAUNCH_VERIFY_MS = 20_000
/** 截图请求卡住时不能让自动启动链一直等到整局超时；正常截图远低于这个上限。 */
export const WINDOWS_SCREENSHOT_TIMEOUT_MS = 10_000
/**
 * 敲完回车之后多久看**第一眼**。
 *
 * 以前是 5 秒。而「Run 框关掉」本身就是一次远超 CHANGE_RATIO 的画面变化 ——
 * 800 毫秒看和 5 秒看得出的是同一个结论，那 4 秒多纯粹是白等。
 * 2026-09-11 实测：热缓存下整条启动链 39.0 秒，这一段就占了 5 秒（13%）。
 *
 * ⚠️ 提前看**不会**让失败判定变松：失败仍然只在累计到 WINDOWS_LAUNCH_VERIFY_MS
 * 还没见过变化时才报，而下面的 elapsed 已经改成按真实时间累计（原来是每轮
 * 硬加一个 VERIFY_POLL_MS，间隔一变那个计数就不再等于真实时间了）。
 */
const VERIFY_FIRST_MS = 800
/** 第一眼之后的复查间隔 */
const VERIFY_POLL_MS = 2_500
/**
 * 画面变了多少才算「有反应」。
 *
 * 2% 是有意留出的分水岭：游戏窗口 / 全屏画面远大于此；而「键打进桌面的 type-ahead、
 * 选中了一个图标」那点高亮只有千分之几，不会被误判成启动成功。
 * 弹出一个「找不到文件」对话框（约 300×150 ≈ 14%）会被算作有反应 —— 那正是上面说的
 * 「宁可放过」：那种情况至少客体是活的，玩家能看见那个框。
 */
const CHANGE_RATIO = 0.02

/** 两帧之间有多少比例的像素不一样。尺寸变了直接算「全变了」 */
export function frameDiffRatio(a: ImageData, b: ImageData): number {
  if (a.width !== b.width || a.height !== b.height) return 1
  const total = a.width * a.height
  if (!total) return 0
  // 抽样：整屏逐像素比在 1024×768 上是三百万次比较，没必要
  const step = Math.max(1, Math.floor(total / 20_000))
  let seen = 0
  let diff = 0
  for (let i = 0; i < total; i += step) {
    const at = i * 4
    seen++
    // 只比 RGB。alpha 在 DOSBox 的帧里恒为 255，比它是白花时间
    if (a.data[at] !== b.data[at] || a.data[at + 1] !== b.data[at + 1] || a.data[at + 2] !== b.data[at + 2]) diff++
  }
  return seen ? diff / seen : 0
}

/** 单通道超过多少才算「这一格有内容」。真桌面（Win95 默认青绿底、Win3.11 浅灰底）远在它之上，纯黑屏是 0。 */
const BLANK_LUMA_THRESHOLD = 16
/**
 * 有多少比例的像素「有内容」才不把这一帧当黑屏。
 *
 * 2% 定得很松：真桌面哪怕只是深色壁纸加一条任务栏也远超这个数，而纯黑帧是 0%。
 * 宁可放过（黑屏上带一点鼠标残影仍按黑屏算），也不能误杀真桌面 ——
 * 误杀的代价是不能走桌面稳定的快路径，必须继续等画面证据或明确报错。
 */
export const DESKTOP_MIN_LIT_RATIO = 0.02

/**
 * 这一帧是不是「几乎全黑」。
 *
 * ⚠️ 这条是 2026-09-21 修 windepth 时补的，坑值得写清楚：
 * Windows 95 画出桌面**之前**会先进一段静态的黑色图形模式 —— 本站这份
 * `system-win95-v1.jsdos` 连 `LOGO.SYS` 都没有（开机画面也没有），所以那段就是纯黑。
 * 而 `desktopSettled` 原来的判据只有「图形模式 + 画面静止」，一段静止的黑屏**两条都满足**，
 * 于是被当成桌面，`Ctrl+Esc` / `R` 全敲在黑屏上，一个键都没进系统。
 *
 * 更糟的是敲完那道确认也救不回来：黑屏 → 桌面本身是一次远超 `CHANGE_RATIO` 的变化，
 * 于是判「有反应」→ `markReady()` → **既不重试也不报错**。玩家看到的就是「打开之后是回收站」，
 * 而手动双击 `D:\WINDEPTH.EXE` 明明能跑。
 *
 * 所以只在这里挡住「什么时候可以敲键」，**不动** `finishLaunch` 的成败判据 ——
 * 那条按既定策略是宁可放过失败，也不该为抓这种漏网把本来能成的局拆掉重来。
 */
export function frameIsBlank(frame: ImageData): boolean {
  const total = frame.width * frame.height
  if (!total) return true
  const step = Math.max(1, Math.floor(total / 20_000))
  let seen = 0
  let lit = 0
  for (let i = 0; i < total; i += step) {
    const at = i * 4
    seen++
    // 任一通道亮过暗部阈值就算有内容：比做亮度加权便宜，判据也够用
    if (
      frame.data[at] > BLANK_LUMA_THRESHOLD ||
      frame.data[at + 1] > BLANK_LUMA_THRESHOLD ||
      frame.data[at + 2] > BLANK_LUMA_THRESHOLD
    ) {
      lit++
    }
  }
  return seen ? lit / seen < DESKTOP_MIN_LIT_RATIO : true
}

/* ────────────────── 桌面到底画完了没有 ────────────────── */

/**
 * 抽样上限。整屏逐像素统计在 1024×768 上是三百万次，没必要（同 frameDiffRatio 的理由）。
 */
const CONTENT_SAMPLE_MAX = 20_000

/**
 * 这一帧里「画了多少不是背景的东西」：非主色像素占比。
 *
 * 主色 = 出现最多的那个颜色（Win95 默认青绿壁纸、Win3.11 浅灰底——都是**一整片纯色**）。
 * 图标、任务栏、开始按钮、窗口标题栏这些都算「内容」。
 *
 * ── 为什么需要它（2026-09-21 本地复现实测）───────────────
 * `system-win95-v1` 的启动序列是：
 *
 *     DOS 文本 → 静态黑屏 → **纯青绿壁纸（有小箭头光标，没有图标、没有任务栏）** → 真桌面
 *
 * 中间那段壁纸是**壳（Explorer）还没起来**的桌面背景：它又亮又静止，
 * `desktopSettled` 那两条判据（图形模式 + 画面静止）**全部满足**，
 * 于是 Ctrl+Esc / R 敲在一个还没有壳的系统上 —— 一个键都进不去。
 * 然后图标和任务栏画出来（远超 CHANGE_RATIO）→ 判「有反应」→ markReady，
 * **既不重试也不报错**，玩家看到的就是「打开之后停在桌面」。
 *
 * 实测（本地复现，system-win95-v1，640×480）：
 *
 *     纯青绿壁纸（壳没起来）   0.0004 ～ 0.0010
 *     真桌面（图标+任务栏）    0.0707
 *
 * 差 70 倍，所以阈值取 **3%**：两边都留着几十倍余量，
 * 换成别的壁纸 / 别的窗口管理器也不会擦边。
 *
 * ⚠️ 这道闸只影响「什么时候可以敲键」，**不参与成败判定**：已经看到桌面内容但
 * 动画导致画面不静止时，等满 `waitSeconds` 仍会敲；若连桌面内容都没有，不能硬敲进黑屏。
 */
export function desktopContentRatio(frame: ImageData): number {
  const total = frame.width * frame.height
  if (!total) return 0
  const step = Math.max(1, Math.floor(total / CONTENT_SAMPLE_MAX))
  const counts = new Map<number, number>()
  let seen = 0
  for (let i = 0; i < total; i += step) {
    const at = i * 4
    // 只算 RGB：alpha 在 DOSBox 的帧里恒为 255，带上它会把颜色种类翻一倍
    const key = (frame.data[at] << 16) | (frame.data[at + 1] << 8) | frame.data[at + 2]
    counts.set(key, (counts.get(key) ?? 0) + 1)
    seen++
  }
  let top = 0
  for (const n of counts.values()) if (n > top) top = n
  return seen ? (seen - top) / seen : 0
}

/** 有多少比例的像素是「非背景内容」才认为壳已经画出来了（实测壁纸 0.1% / 真桌面 7%） */
export const DESKTOP_MIN_CONTENT_RATIO = 0.03
/** Win95 启动时的大型系统对话框也有很多非背景像素，不能把它当成桌面。 */
export const DESKTOP_MAX_9X_CONTENT_RATIO = 0.2

/** 这一帧是不是「已经画了图标/任务栏」的桌面，而不是一片纯色背景 */
export function frameHasDesktopContent(frame: ImageData, shell: WindowsLaunchShell = '9x'): boolean {
  const ratio = desktopContentRatio(frame)
  // 本机复现的 Win95「System File Error / Warning」弹窗非背景像素约 46%，旧判据会
  // 认为桌面已就绪并把 Ctrl+Esc、R 和启动路径都打在弹窗上。真桌面约 7%，所以 9x
  // 只接受稀疏的桌面内容；3.x 的 Program Manager 本身有窗口，继续沿用原判据。
  return ratio >= DESKTOP_MIN_CONTENT_RATIO
    && (shell !== '9x' || ratio <= DESKTOP_MAX_9X_CONTENT_RATIO)
}

/**
 * 以前这里是 `later(windowsLaunchDelayMs(waitSeconds), launch)` —— 见到图形信号之后
 * **无条件干等 24 秒**再敲键。2026-09-11 实测（zeek-the-geek / Win3.11，热缓存）：
 *
 *     引擎+镜像+ROM 0.4s │ DOSBox-X 起来 + Win3.11 开机到桌面 2.0s │ 干等 22.4s │
 *     按键链 9.0s │ 首次画面确认 5.0s   ＝ 39.0 秒，三次跑出来误差不到 0.2 秒
 *
 * 也就是说 Windows 两秒就到桌面了，我们还要站在那儿等二十二秒，而且这 39 秒和机器
 * 快慢、网速完全无关 —— 它整条就是几个写死的 setTimeout。
 *
 * 现在改成**拿画面当证据**：进入图形模式之后每 DESKTOP_SETTLE_POLL_MS 抓一帧，
 * 连续 DESKTOP_SETTLE_STREAK 次「几乎没变」就认为 Program Manager 画完了、可以敲键。
 * `waitSeconds` 从「一定要等这么久」变成「看见桌面后的最长静止观察时间」：
 * 桌面有动画时等满仍启动，快设备能省二十秒；一直没见到桌面内容则继续等待。
 *
 * ⚠️ 这一改顺手修掉了另一个 bug：`armed` 是一次性闩锁，而实测 canvas 尺寸序列是
 * `300x150 → 640x480(0.8s) → 720x400(1.8s) → 640x480(2.4s)` —— **真桌面是第二个
 * 640x480**，第一个是 DOSBox-X 自己的启动画面，`sawTextMode` 那道守卫没拦住它。
 * 于是那 24 秒其实是从「Windows 还没开机」开始数的。改成盯画面之后，
 * 假信号只会让我们早几百毫秒开始盯：中间那次 720x400 与前后尺寸不同，
 * frameDiffRatio 直接返回 1，压根凑不满 streak，真桌面稳下来才会放行。
 */
export const DESKTOP_SETTLE_POLL_MS = 500
/**
 * 两帧之间变化低于多少算「没在画了」。
 *
 * 0.5% 远低于 CHANGE_RATIO(2%)：那个判的是「有没有反应」，这个判的是「还在不在动」，
 * 方向相反，阈值必须更严。Win3.1 的桌面静止时是逐像素完全相同的，留 0.5% 只是为了
 * 容忍鼠标指针那几十个像素。
 */
export const DESKTOP_SETTLE_RATIO = 0.005
/** 连续几次「没变」才算稳。一次容易撞上桌面绘制中间的停顿（画完图标、等磁盘） */
export const DESKTOP_SETTLE_STREAK = 2
/**
 * 进入图形模式后最少也要等这么久再敲键。
 *
 * Program Manager 的窗口画完 ≠ 它已经能收键盘：还有组文件要读、驱动要初始化。
 * 这条下限刻意留得比实测值宽 —— 省二十秒和省二十二秒对玩家没差别，
 * 而早敲一下的代价是整局重来。
 */
export const DESKTOP_SETTLE_FLOOR_MS = 2000

/** 这一帧相比上一帧，算不算「桌面已经停下来了」 */
export function desktopSettled(prev: ImageData | null, frame: ImageData, shell: WindowsLaunchShell = '9x'): boolean {
  if (!prev) return false
  // 还在文本模式 / 尺寸在变 = 还在开机，不管画面动不动都不能敲
  if (!isWindowsGraphicsMode(frame.width, frame.height)) return false
  // ⚠️ 全黑静止的那一段不是桌面，是 Win95 还没画出来（详见 frameIsBlank 的注释）
  if (frameIsBlank(frame)) return false
  /*
    ⚠️ 纯色壁纸静止的那一段同样不是桌面：壳还没起来，敲键一个都进不去。
    壁纸是**亮的**，所以上面那条黑屏判据拦不住它 —— 必须再要一个「壳已经画出来了」的正向证据。
    详见 desktopContentRatio 的注释（实测 0.001 vs 0.071）。
  */
  if (!frameHasDesktopContent(frame, shell)) return false
  return frameDiffRatio(prev, frame) < DESKTOP_SETTLE_RATIO
}

/** 启动链上的里程碑。只用来推进加载进度条，不参与任何成败判定 */
export type WindowsLaunchMilestone = 'desktop' | 'launched'

/** File Manager 要先完成切盘和目录初始化，随后 File > Run 才会继承正确工作目录。 */
export const WINDOWS_3X_FILE_MANAGER_READY_MS = 4000
export const WINDOWS_3X_DRIVE_READY_MS = 1500

export interface Windows3xLaunchCommands {
  fileManager: string
  drive: string
  executable: string
}

/**
 * Windows 3.x 的 Program Manager 直接运行完整路径时不会把工作目录切到 EXE 旁边。
 * 游戏层会把 EXE 父目录挂成独立盘；这里拆出盘符和文件名，交给 File Manager 切盘。
 */
export function windows3xLaunchCommands(command: string): Windows3xLaunchCommands {
  const normalized = command.replace(/\//g, '\\')
  if (!/^[a-z]:\\/i.test(normalized)) throw new Error('Windows 3.x 自启动程序必须是带盘符的完整路径')
  const slash = normalized.lastIndexOf('\\')
  if (slash < 2 || slash === normalized.length - 1) throw new Error('Windows 3.x 自启动程序路径不完整')
  const directory = slash === 2 ? normalized.slice(0, 3) : normalized.slice(0, slash)
  return {
    fileManager: 'WINFILE.EXE',
    drive: directory[0].toUpperCase(),
    executable: normalized.slice(slash + 1),
  }
}

/** js-dos / Emscripten 使用 GLFW 键码；这里只列打开 Windows“运行”框需要的按键。 */
const WIN_KEY = {
  enter: 257,
  esc: 256,
  leftShift: 340,
  leftCtrl: 341,
  leftAlt: 342,
  d: 68,
  f: 70,
  r: 82,
  s: 83,
  space: 32,
  minus: 45,
  slash: 47,
  quote: 39,
  tab: 258,
  semicolon: 59,
} as const

/**
 * DOSBox-X 会把同一个 JavaScript tick 里的按下/抬起压进同一轮客体输入扫描。
 * 普通字母通常没事，但 Ctrl+Esc / Alt+F 这类组合键可能在 Windows 看来从未真正同时按住。
 * 每段保留约五帧，既跨过 Win95 的键盘轮询，也不会让自动启动肉眼可见地变慢。
 */
export const WINDOWS_CHORD_STEP_MS = 80
/** 开始菜单出现后再按 R；太早会把 R 留给桌面，最后的 Enter 就会打开回收站。 */
export const WINDOWS_START_MENU_READY_MS = 350
/** 选择 Run 后给对话框创建输入框的时间；过早打字会把路径吞掉开头几位。 */
export const WINDOWS_RUN_DIALOG_READY_MS = 450
/**
 * Ctrl+Esc 最多试几次。2026-11-29 / 12-02 两位玩家（Windows Chrome 132 / 158，4 核）的《帝国时代 2》
 * 每局约 24 秒报「开始菜单没有响应」：桌面画出来了，但 Explorer 还在忙（光标是沙漏），早到的 Ctrl+Esc
 * 被压着、开始菜单晚一两秒才弹，旧逻辑 350ms 只看一眼、两次就停手。同一游戏在快机器上直接启动成功。
 * 现在每次按下后在 WINDOWS_START_MENU_WATCH_MS 内持续看（晚弹出的菜单也认得出），两次之间按
 * WINDOWS_START_MENU_BACKOFF_MS 等 Explorer 空下来；任何一次都只在画面真的变了之后才按 R。
 */
export const WINDOWS_START_MENU_ATTEMPTS = 4
/** 按下 Ctrl+Esc 后最多盯多久等开始菜单出现（从 WINDOWS_START_MENU_READY_MS 起，每 WINDOWS_START_MENU_POLL_MS 看一次）。 */
export const WINDOWS_START_MENU_WATCH_MS = 3_000
export const WINDOWS_START_MENU_POLL_MS = 600
/** 第 n 次没打开后再等多久重按（下标 = 已失败次数 - 1）。 */
export const WINDOWS_START_MENU_BACKOFF_MS = [1_500, 3_000, 5_000] as const

/**
 * 进入客体图形模式后打开系统自己的“运行”对话框，再输入启动命令。
 *
 * Windows 95/98 从开始菜单的 Run 输入完整命令；流式盘会先静默导入兼容注册表，再运行真实 EXE。
 * Windows 3.x 的 DOS 会话无法启动 Windows 图形 EXE，而 Program Manager 直接运行又不会切换
 * 工作目录，所以先启动 File Manager 打开父目录，再从它的 File > Run 执行 EXE。
 */
/** 自动输入只会敲这些字符；别的字符在 DOS 8.3 文件名里也合法（~ ! $ # 之类），但这里敲不出来 */
const TYPEABLE = /^[a-z0-9:\\/. \-_"]*$/i

/**
 * 启动前先验一遍能不能敲出来。
 * 以前是敲到那个字符时在 setTimeout 里抛 —— 没人接得住：整条启动链停在半路，Windows 明明
 * 已经在屏幕上跑着，遮罩却一直盖着，四分多钟后才报一句「初始化超时」，重试一次再来一遍。
 */
export function assertTypeable(command: string): void {
  const bad = command.split('').find((ch) => !TYPEABLE.test(ch))
  if (bad !== undefined) throw new Error(`Windows 自动启动路径含无法输入的字符：${bad}`)
}

/**
 * 把 D:\\DIR\\GAME.EXE 拆成 DOS 提示符里的三步：切盘、进入目录、执行文件。
 * 不能直接从 C: 输入完整路径：DOS/4GW 等 stub 会按“当前目录”找运行库，Fallout 因此能找到
 * FALLOUT.EXE 却找不到同盘根目录的 DOS4GW.EXE。显式切盘也让游戏后续的相对数据路径正确。
 */
export function dosGuestCommandSequence(command: string): string[] {
  const match = /^([d-z]):\\(.+)$/i.exec(command)
  if (!match) throw new Error('纯 DOS 自动启动命令必须是 D: 之后磁盘上的绝对路径')
  const parts = match[2].split('\\')
  const executable = parts.pop()
  if (!executable || parts.some((part) => !part)) {
    throw new Error('纯 DOS 自动启动命令包含无效路径')
  }
  const commands = [`${match[1].toUpperCase()}:`]
  if (parts.length) commands.push(`cd \\${parts.join('\\')}`)
  commands.push(executable)
  return commands
}

/**
 * DOS 7.1 启动盘没有 Windows“运行”对话框；开机后在真实 DOS 提示符依次切盘、切目录、启动。
 * Sockdrive 必须作为 BIOS 第二硬盘存在，只有启动真实 DOS 后它才会成为可访问的 D:，所以不能
 * 复用内置 DOS 的 `c:` 切盘，也不能复用下面那套 Ctrl+Esc / Run 自动启动链。
 */
export function scheduleDosGuestLaunch(
  ci: WindowsLaunchCi,
  command: string,
  waitSeconds: number,
  stopped: () => boolean,
  onLaunched: () => void,
  onMilestone?: (step: WindowsLaunchMilestone) => void,
): () => void {
  const commands = dosGuestCommandSequence(command)
  for (const line of commands) assertTypeable(line)
  const timers = new Set<number>()
  const later = (ms: number, fn: () => void) => {
    const id = window.setTimeout(() => {
      timers.delete(id)
      if (!stopped()) fn()
    }, ms)
    timers.add(id)
  }
  const tap = (key: number, shift = false) => {
    if (shift) ci.sendKeyEvent(WIN_KEY.leftShift, true)
    ci.sendKeyEvent(key, true)
    ci.sendKeyEvent(key, false)
    if (shift) ci.sendKeyEvent(WIN_KEY.leftShift, false)
  }
  const typeLine = (lineIndex: number, at: number) => {
    const chars = commands[lineIndex].toLowerCase().split('')
    if (at >= chars.length) {
      tap(WIN_KEY.enter)
      if (lineIndex + 1 < commands.length) {
        // COMMAND.COM 切盘 / 切目录很快，但仍要等它画出下一次提示符再输入下一行。
        later(250, () => typeLine(lineIndex + 1, 0))
      } else {
        onMilestone?.('launched')
        // 回车交给客体后再撤遮罩；这样 DOS 提示符不会在加载游戏的第一帧闪给玩家。
        later(1_200, onLaunched)
      }
      return
    }
    const ch = chars[at]
    if (/[a-z0-9]/.test(ch)) tap(ch.toUpperCase().charCodeAt(0))
    else if (ch === ':') tap(WIN_KEY.semicolon, true)
    else if (ch === '\\') tap(92)
    else if (ch === '.') tap(46)
    else if (ch === ' ') tap(WIN_KEY.space)
    else if (ch === '-') tap(WIN_KEY.minus)
    else if (ch === '_') tap(WIN_KEY.minus, true)
    else if (ch === '/') tap(WIN_KEY.slash)
    else if (ch === '"') tap(WIN_KEY.quote, true)
    later(35, () => typeLine(lineIndex, at + 1))
  }
  // fastForwardOnBoot 会让 10MB 的 DOS 盘很快到提示符；仍留 8 秒默认值给慢设备与首次分块读取。
  later(Math.max(3, Math.min(120, waitSeconds)) * 1000, () => typeLine(0, 0))
  return () => {
    for (const id of timers) window.clearTimeout(id)
    timers.clear()
  }
}

export function scheduleWindowsLaunch(
  ci: WindowsLaunchCi,
  command: string,
  waitSeconds: number,
  stopped: () => boolean,
  onLaunched: () => void,
  shell: WindowsLaunchShell = '9x',
  /** 确认不了「客体里有反应」时调它。**必须在 onLaunched 之前**，那样播放器还能自动重试一次 */
  onFailed?: (message: string) => void,
  /**
   * 启动链上的里程碑，只用来推进加载进度条（见 loadProgress 的 STARTING_MILESTONE）。
   * 刻意只在**确证发生**时才报：桌面稳下来了才报 desktop，等满上限硬敲的那条路不报。
   */
  onMilestone?: (step: WindowsLaunchMilestone) => void,
  /** 先在 Win95“运行”框执行的静默准备命令；当前用于导入流式盘里的注册表文件。 */
  prepareCommand?: string,
  /** 老 DirectDraw 切换片头与菜单时可能留下黑色主表面；只给实测命中的游戏做一次焦点刷新。 */
  refreshDirectDrawAfterLaunch = false,
  /** 帝国时代 2 首次运行有条款对话框，黑屏可能在玩家读完后才出现。 */
  waitForLateDirectDraw = false,
): () => void {
  const timers = new Set<number>()
  const activeTimers = new Set<() => void>()
  const pendingCaptures = new Set<(reason: Error) => void>()
  const pageActive = () => typeof document === 'undefined' || document.visibilityState !== 'hidden'
  let canceled = false
  let failed = false
  const inactive = () => canceled || failed || stopped()
  const reportFailure = (message: string) => {
    if (inactive() || !onFailed) return
    failed = true
    onFailed(message)
  }
  let armed = false
  const win3x = shell === '3x' ? windows3xLaunchCommands(command) : null
  const later = (ms: number, fn: () => void) => {
    const id = window.setTimeout(() => {
      timers.delete(id)
      if (inactive()) return
      // 隐藏标签页里的客体键盘也被节流；恢复前台前不继续敲命令，避免丢字母后
      // 截图碰巧变化，又把一局停在桌面的失败误报成“游戏运行中”。
      if (!pageActive()) {
        later(250, fn)
        return
      }
      fn()
    }, ms)
    timers.add(id)
  }
  const laterActive = (ms: number, fn: () => void) => {
    const cancel = startActiveTimeout(ms, pageActive, () => {
      activeTimers.delete(cancel)
      if (!inactive()) fn()
    })
    activeTimers.add(cancel)
  }
  const tap = (key: number, shift = false) => {
    if (shift) ci.sendKeyEvent(WIN_KEY.leftShift, true)
    ci.sendKeyEvent(key, true)
    ci.sendKeyEvent(key, false)
    if (shift) ci.sendKeyEvent(WIN_KEY.leftShift, false)
  }

  const captureFrame = (): Promise<ImageData> => new Promise((resolve, reject) => {
    const shot = ci.screenshot
    if (typeof shot !== 'function') {
      reject(new Error('Windows 画面接口不可用'))
      return
    }
    let settled = false
    let cancelTimeout = () => {}
    const finish = (frame?: ImageData, error?: Error) => {
      if (settled) return
      settled = true
      cancelTimeout()
      pendingCaptures.delete(cancelCapture)
      if (error) reject(error)
      else resolve(frame!)
    }
    const cancelCapture = (reason: Error) => finish(undefined, reason)
    cancelTimeout = startActiveTimeout(WINDOWS_SCREENSHOT_TIMEOUT_MS, pageActive, () => {
      finish(undefined, new Error('Windows 画面读取超时'))
    })
    pendingCaptures.add(cancelCapture)
    try {
      void Promise.resolve(shot.call(ci)).then((frame) => finish(frame), (error: unknown) => {
        finish(undefined, error instanceof Error ? error : new Error(String(error)))
      })
    } catch (error) {
      finish(undefined, error instanceof Error ? error : new Error(String(error)))
    }
  })
  const captureCriticalFrame = async (): Promise<ImageData> => {
    try {
      return await captureFrame()
    } catch (error) {
      // 命令接口偶发拒绝一帧时立刻再试一次；真正无响应则由前台 10 秒预算快速报错。
      if (inactive() || (error instanceof Error && error.message === 'Windows 画面读取超时')) throw error
      return captureFrame()
    }
  }

  const failScreenshot = (error: unknown) => {
    if (inactive()) return
    reportFailure(`Windows 客体画面无法读取，自动启动已停止（${error instanceof Error ? error.message : String(error)}）。请重试。`)
  }

  const chord = (modifier: number, key: number, onReleased: () => void) => {
    ci.sendKeyEvent(modifier, true)
    later(WINDOWS_CHORD_STEP_MS, () => {
      ci.sendKeyEvent(key, true)
      later(WINDOWS_CHORD_STEP_MS, () => {
        ci.sendKeyEvent(key, false)
        later(WINDOWS_CHORD_STEP_MS, () => {
          ci.sendKeyEvent(modifier, false)
          onReleased()
        })
      })
    })
  }

  /** 开始打字前的那一帧，finishLaunch 拿它当基准 */
  let baselineFrame: ImageData | null = null

  const typeCommand = (value: string, onSubmitted: () => void) => {
    /*
      抓基准。异步落地，打字本来就要几百毫秒，来得及。
      ⚠️ 每次都覆盖，不是「只记第一次」：3.x 那条路会调两次 typeCommand
      （先敲 WINFILE，再敲游戏），基准必须是**最后那条命令**敲下去之前的画面，
      否则「文件管理器开起来了」这个变化会被算成「游戏起来了」。
    */
    const chars = value.toLowerCase().split('')
    const typeAt = (at: number) => {
      if (at >= chars.length) {
        tap(WIN_KEY.enter)
        onSubmitted()
        return
      }
      const ch = chars[at]
      if (/[a-z0-9]/.test(ch)) tap(ch.toUpperCase().charCodeAt(0))
      else if (ch === ':') tap(WIN_KEY.semicolon, true)
      else if (ch === '\\') tap(92)
      else if (ch === '.') tap(46)
      else if (ch === ' ') tap(WIN_KEY.space)
      else if (ch === '-') tap(WIN_KEY.minus)
      else if (ch === '_') tap(WIN_KEY.minus, true)
      else if (ch === '/') tap(WIN_KEY.slash)
      else if (ch === '"') tap(WIN_KEY.quote, true)
      // 敲不出来的字符 assertTypeable 早就拦了；万一漏网也别在定时器里抛（没人接），跳过它
      later(35, () => typeAt(at + 1))
    }
    if (typeof ci.screenshot !== 'function') {
      baselineFrame = null
      typeAt(0)
      return
    }
    // 必须等基准帧真正截完才输入；慢设备上若截图晚于回车，确认步骤会把游戏画面
    // 当成「启动前」的画面，最后误报没有响应。
    void captureCriticalFrame().then((frame) => {
      if (inactive()) return
      baselineFrame = frame
      typeAt(0)
    }).catch(failScreenshot)
  }

  const openFileRun = (onOpened: () => void) => {
    chord(WIN_KEY.leftAlt, WIN_KEY.f, () => {
      later(WINDOWS_START_MENU_READY_MS, () => tap(WIN_KEY.r))
      later(WINDOWS_START_MENU_READY_MS + WINDOWS_RUN_DIALOG_READY_MS, onOpened)
    })
  }

  const openStartRun = (onOpened: () => void) => {
    // DOSBox-X 不会把浏览器的 Meta / Super 键可靠地交给 Win95；Win+R 会退化成桌面上的
    // 普通字母 R。Ctrl+Esc 是 Windows 95 原生的“打开开始菜单”，随后 R 触发 Run。
    let before: ImageData | null = null

    const attempt = (number: number) => {
      chord(WIN_KEY.leftCtrl, WIN_KEY.esc, () => {
        const continueToRun = () => {
          tap(WIN_KEY.r)
          later(WINDOWS_RUN_DIALOG_READY_MS, onOpened)
        }
        const giveUpOrRetry = () => {
          if (number + 1 < WINDOWS_START_MENU_ATTEMPTS) {
            // 没有看到开始菜单：不要把 R 送给桌面（windepth 的 Recycle Bin 就是这样被打开的），等一会再按。
            const wait = WINDOWS_START_MENU_BACKOFF_MS[Math.min(number, WINDOWS_START_MENU_BACKOFF_MS.length - 1)]
            later(wait, () => attempt(number + 1))
            return
          }
          if (onFailed) {
            reportFailure('Windows 开始菜单没有响应 Ctrl+Esc；已停止自动输入，避免误打开桌面图标。')
            return
          }
          continueToRun()
        }
        // 菜单可能晚弹：在观察窗内反复看，任何一张和按键前明显不同就继续。
        const look = (waited: number) => {
          const shot = ci.screenshot
          if (!before || typeof shot !== 'function') return continueToRun()
          void captureCriticalFrame()
            .then((frame) => {
              if (inactive()) return
              if (frameDiffRatio(before!, frame) >= CHANGE_RATIO) return continueToRun()
              const next = waited + WINDOWS_START_MENU_POLL_MS
              if (next <= WINDOWS_START_MENU_WATCH_MS) {
                later(WINDOWS_START_MENU_POLL_MS, () => look(next))
                return
              }
              giveUpOrRetry()
            })
            .catch(failScreenshot)
        }
        later(WINDOWS_START_MENU_READY_MS, () => look(WINDOWS_START_MENU_READY_MS))
      })
    }

    const shot = ci.screenshot
    if (typeof shot !== 'function') {
      attempt(0)
      return
    }
    /*
      先等基准帧真正落地再按 Ctrl+Esc。若一边截图一边立刻发键，慢设备上基准帧可能反而
      截到已经打开的开始菜单，后面的对比就会把成功误判成失败；更糟的是基准还没回来时
      会走“没有截图”的兼容分支，重新留下 R 落到桌面的窗口。
    */
    void captureCriticalFrame()
      .then((frame) => {
        if (inactive()) return
        before = frame
        attempt(0)
      })
      .catch(failScreenshot)
  }

  const refreshDirectDrawWhenBlack = () => {
    const shot = ci.screenshot
    if (!refreshDirectDrawAfterLaunch || typeof shot !== 'function') return
    let elapsed = 0
    let blankFor = 0
    const poll = () => {
      if (inactive()) return
      elapsed += 1_500
      // 带时限的截图避免客体线程无响应时让后续观察永久挂起。
      const frameTask = waitForLateDirectDraw ? captureFrame() : shot.call(ci)
      void frameTask
        .then((frame) => {
          if (inactive()) return
          const limit = waitForLateDirectDraw ? 300_000 : 60_000
          blankFor = frameIsBlank(frame) ? blankFor + 1_500 : 0
          // 条款窗口之后可能才出现黑屏；连续黑帧才能触发，避免短暂过场中切换焦点。
          if (!blankFor || (waitForLateDirectDraw && blankFor < 12_000)) {
            if (elapsed < limit) later(1_500, poll)
            return
          }
          /*
            StarCraft 1.16.1 在 Win95 + DOSBox-X 里能正常画 Blizzard / Brood War 片头，
            进入主菜单时却偶发保留一张全黑的 DirectDraw 主表面。实机验证 Ctrl+Esc 让游戏
            失焦、再 Alt+Tab 回去会重建调色板并立刻显示菜单。这里等片头至少八秒后才探测，
            只在真的全黑时做一次，正常游戏和其它 Windows 客体都不会收到额外按键。
          */
          chord(WIN_KEY.leftCtrl, WIN_KEY.esc, () => later(500, () => {
            tap(WIN_KEY.esc)
            later(350, () => {
              chord(WIN_KEY.leftAlt, WIN_KEY.tab, () => {})
            })
          }))
        })
        .catch(() => {
          blankFor = 0
          if (!inactive() && elapsed < (waitForLateDirectDraw ? 300_000 : 60_000)) later(1_500, poll)
        })
    }
    later(8_000, poll)
  }

  /**
   * 敲完了。接下来盯着画面确认客体里真的有反应（见 WINDOWS_LAUNCH_VERIFY_MS）。
   *
   * `baseline` 是**开始打字之前**那一帧：那时我们认为 Run 框已经开着。
   * 拿它当基准，「键全打进了空气、桌面纹丝不动」这一类就能被认出来。
   */
  const finishLaunch = () => {
    onMilestone?.('launched')
    refreshDirectDrawWhenBlack()
    const shot = ci.screenshot
    if (typeof shot !== 'function' || !onFailed) {
      // 拿不到画面（旧版 js-dos / 调用方不接失败）：只能沿用老行为，蒙一个 5 秒
      later(5000, onLaunched)
      return
    }
    // 同样按排过的定时器累计，不读 Date.now()（理由见 arm 里那段注释）
    let elapsed = 0
    let waited = VERIFY_FIRST_MS
    const poll = () => {
      if (inactive()) return
      elapsed += waited
      waited = VERIFY_POLL_MS
      void captureCriticalFrame()
        .then((frame) => {
          if (inactive()) return
          const base = baselineFrame
          // 基准没拿到就别判失败：证据不足时一律按成功走
          if (!base || frameDiffRatio(base, frame) >= CHANGE_RATIO) return onLaunched()
          if (elapsed >= WINDOWS_LAUNCH_VERIFY_MS) {
            reportFailure(
              'Windows 客体没有响应自动启动命令（画面始终没有变化）。' +
                '多半是开始菜单/运行框没能打开，或者启动路径在客体里不存在。',
            )
            return
          }
          later(VERIFY_POLL_MS, poll)
        })
        .catch(failScreenshot)
    }
    later(VERIFY_FIRST_MS, poll)
  }

  const launch = () => {
    if (win3x) {
      // Windows 3.x 没有开始菜单，Ctrl+Esc 打开的是 Task List，随后按 R 什么也不会运行。
      // File Manager 的 Run 会继承当前盘根目录；游戏层已把 EXE 父目录挂成这个盘。
      openFileRun(() => typeCommand(win3x.fileManager, () => {
        later(WINDOWS_3X_FILE_MANAGER_READY_MS, () => {
          ci.sendKeyEvent(WIN_KEY.leftAlt, true)
          tap(WIN_KEY.d)
          ci.sendKeyEvent(WIN_KEY.leftAlt, false)
          later(350, () => tap(WIN_KEY.s))
          later(800, () => {
            tap(win3x.drive.charCodeAt(0))
            later(350, () => {
              tap(WIN_KEY.enter)
              later(WINDOWS_3X_DRIVE_READY_MS, () => {
                openFileRun(() => typeCommand(win3x.executable, finishLaunch))
              })
            })
          })
        })
      }))
      return
    }

    if (prepareCommand) {
      /*
        REGEDIT /S 没有可等待的窗口；给老机器留出落盘时间后再开一次 Run 启动游戏。
        两条命令必须分开：Win95 的 COMMAND.COM 不可靠支持 `&&`，拼成一行会让部分镜像失效。
      */
      openStartRun(() => typeCommand(prepareCommand, () => {
        later(2_000, () => openStartRun(() => typeCommand(command, finishLaunch)))
      }))
      return
    }
    openStartRun(() => typeCommand(command, finishLaunch))
  }
  const arm = () => {
    if (armed || inactive()) return
    armed = true
    const capMs = windowsLaunchDelayMs(waitSeconds)
    const shot = ci.screenshot
    // 拿不到画面（旧版 js-dos）：只能沿用老行为，干等满
    if (typeof shot !== 'function') {
      later(capMs, launch)
      return
    }
    /*
      ⚠️ 时间一律按**实际排过的定时器**累计，不读 Date.now()。
      两个理由：一是这条链整个活在 setTimeout 上，玩家切走标签页时浏览器会把定时器
      节流到每秒一次 —— 那时墙上时间跑得比链条快得多，拿 Date.now() 当预算会在
      客体其实没走几步的时候就把下限当成已经满足；二是这样才测得了（见 test:dos-bundle）。
    */
    let watched = 0
    let prev: ImageData | null = null
    let streak = 0
    let fired = false
    let sawDesktopContent = false
    let capReached = false
    let screenshotFailures = 0
    const go = (settled: boolean) => {
      if (fired || inactive()) return
      fired = true
      if (settled) onMilestone?.('desktop')
      launch()
    }
    /*
      静止观察的上限。动画桌面、闪烁光标始终不静止时仍要启动；但图形模式里的
      开机黑屏或纯壁纸不代表 Windows 壳已就绪，不能因为计时到点就盲打。
    */
    laterActive(capMs, () => {
      capReached = true
      // 图形信号可能只是开机黑屏或纯壁纸；等满配置的秒数也不能把按键敲进 BIOS。
      // 动画桌面虽未静止，只要确实画出任务栏/图标，仍沿用固定等待的兼容路径。
      if (sawDesktopContent) go(false)
    })
    const tick = () => {
      if (fired || inactive()) return
      if (!pageActive()) {
        later(DESKTOP_SETTLE_POLL_MS, tick)
        return
      }
      void captureFrame()
        .then((frame) => {
          if (fired || inactive()) return
          screenshotFailures = 0
          watched += DESKTOP_SETTLE_POLL_MS
          sawDesktopContent = isWindowsGraphicsMode(frame.width, frame.height)
            && !frameIsBlank(frame) && frameHasDesktopContent(frame, shell)
          streak = desktopSettled(prev, frame, shell) ? streak + 1 : 0
          prev = frame
          if (streak >= DESKTOP_SETTLE_STREAK && watched >= DESKTOP_SETTLE_FLOOR_MS) return go(true)
          if (capReached && sawDesktopContent) return go(false)
          later(DESKTOP_SETTLE_POLL_MS, tick)
        })
        .catch(() => {
          if (fired || inactive()) return
          // 偶发一次失败可继续盯；三次连续失败说明命令接口失联，不能再假装桌面会出现。
          if (++screenshotFailures >= 3 && onFailed) {
            reportFailure('Windows 客体连续无法读取画面，可能是 DOSBox-X 已停止响应；请重试。')
            return
          }
          later(DESKTOP_SETTLE_POLL_MS, tick)
        })
    }
    later(DESKTOP_SETTLE_POLL_MS, tick)
  }
  /**
   * 见过一次「不是图形模式」的尺寸没有。
   *
   * ⚠️ 这个信号的两个误判方向代价差得很远：
   *   · 偏晚（真桌面没被认出来）→ 90 秒兜底接住，只是慢一点
   *   · 偏早（把还没进桌面的画面当成桌面）→ `armed` 是一次性闩锁，再也不会重来，
   *     整套「锚定到图形信号」退化成「ci-ready 起倒计时」，而那正是这个文件要修掉的老 bug。
   *     后果是按键全打在 BIOS / 启动阶段，然后 5 秒后 markReady，**完全静默**。
   * 所以要求先见过一次非图形尺寸再接受图形尺寸：镜像一启动就报 ≥640×480
   * （比如镜像自带 `[render] aspect=true`，720×400 文本模式校正后输出 720×540）不可信。
   * 真的一直没见过文本模式也不会永远无动作 —— 90 秒后开始抓画面，仍要看见桌面内容才敲键。
   */
  let sawTextMode = false
  const observeSize = (width: number, height: number) => {
    if (!isWindowsGraphicsMode(width, height)) {
      sawTextMode = true
      return
    }
    if (sawTextMode) arm()
  }

  try {
    const events = ci.events?.()
    if (events) {
      events.onFrameSize(observeSize)
      // 注册监听前若已切过画面模式，补读当前帧，避免永远只等兜底。
      void ci.screenshot?.().then((frame) => observeSize(frame.width, frame.height)).catch(() => {})
    } else {
      // 兼容没有 events() 的旧版 js-dos；这种情况下只能保留原来的倒计时行为。
      arm()
    }
  } catch {
    arm()
  }
  laterActive(WINDOWS_GRAPHICS_SIGNAL_FALLBACK_MS, arm)

  return () => {
    canceled = true
    for (const timer of timers) window.clearTimeout(timer)
    timers.clear()
    for (const cancelActive of activeTimers) cancelActive()
    activeTimers.clear()
    for (const cancelCapture of pendingCaptures) cancelCapture(new Error('Windows 启动流程已取消'))
    pendingCaptures.clear()
  }
}
