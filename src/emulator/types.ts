/**
 * 运行时（模拟器引擎）抽象。
 *
 * 一个「运行时」负责把某类 ROM 跑起来。播放器只面向这个接口，不关心背后是谁：
 *   EmulatorJS  主机 / 掌机 / 街机 / DOS（RetroArch 核心）
 *   Ruffle      Flash (.swf)
 *   AwayFL      仅供已验证游戏使用的 Flash 纯 JavaScript 回退
 *   HTML5       现代网页 / WebAssembly 游戏（加载受权部署的网页入口）
 *   jsnes       NES (.nes)
 *   binjgb      GB / GBC（无 WebGL 时使用 Canvas 2D）
 *   gbajs2-fix  GBA 纯 JavaScript 核心（低能力浏览器回退与双机电缆联机）
 *   J2ME        Java 手机游戏 (.jar) —— 需自托管，见 adapters/j2me.ts
 *   js-dos      DOS 游戏 —— DOSBox 的浏览器移植，见 adapters/jsdos.ts
 *   webretro    历史备用的 RetroArch WASM 移植（当前不自动接管任何平台）
 *   Play!       PlayStation 2 —— **实验性**，需自托管，见 adapters/play.ts
 *   PPSSPP      PlayStation Portable —— **实验性**，HTTP Range 流式读盘，见 adapters/ppsspp.ts
 *   Dolphin     GameCube / Wii —— **实验性**，需跨源隔离，见 adapters/dolphin.ts
 *   Cloud       云端联机：游戏跑在 cloud-game 服务器上，见 adapters/cloudgame.ts
 *
 * 联机有两条路：默认走 EmulatorJS 自带的 P2P netplay（房主的浏览器跑游戏，零服务器成本），
 * cloud-game 是另一条（游戏跑在服务器上，成本高，留给付费会员）。
 *
 * 新增一个引擎只要三步：
 *   1. 在 adapters/ 下实现 Runtime 接口
 *   2. 在 registry.ts 的 runtimes 里注册
 *   3.（可选）在 src/config/emulators.ts 里把某个扩展名指过去
 */
import type { ArcadeButtonCount, DosBackend, DosWindowsVersion, FlashControls, PlatformId } from '@/types'
import type { ArcadeP2KeyboardHandle } from './arcadeP2Keyboard'
import type { RomRouteClass } from '@/services/romHostConfig'
import type { RomCacheStatus } from '@/services/romCacheStatus'
import type { ScoreMemoryAccess } from './scoreMemory'

/** 已解析成 URL 的 MAME 游戏专属 CHD；对象 key 只该停在页面层，适配器不直接理解 R2 存储规则。 */
export interface MameArcadeDiskSource {
  romset: string
  name: string
  url: string
  chdSha1: string
  dataSha1: string
  storedBytes: number
  logicalBytes: number
}
import type { CloudSession } from './adapters/cloudgame'
import type { NetplaySession } from './adapters/emulatorjs'
import type { LiveSession } from './adapters/liveview'
import type { ChatSendResult } from './chatSend'
import type { MahjongKey } from './mahjongPanel'
import type { SaveArchiveDetails } from './saveEnvelope'

export type RuntimeId = 'emulatorjs' | 'ruffle' | 'awayfl' | 'html5' | 'jsnes' | 'binjgb' | 'gbajs2' | 'j2me' | 'jsdos' | 'webretro' | 'play' | 'ppsspp' | 'dolphin' | 'eka2l1' | 'cloudgame' | 'liveview'

/**
 * jsnes 的 P2P 联机会话参数（见 adapters/jsnes.ts 与 emulator/jsnesNetplay.ts）。
 * 比 EmulatorJS 的 NetplaySession 精简：jsnes 没有「画面推送 / 房主迁移」那一套，
 * 只有「连上、交换输入、按帧同步」三件事。
 */
export interface JsnesNetplaySession {
  /** host = 开新房；join = 进 roomId 指定的房 */
  mode: 'host' | 'join'
  /** join 时必填 */
  roomId?: string
  /** 房间显示名（邀请里用） */
  roomName?: string
  /** 我在房间里的名字 */
  playerName?: string
  /** 输入延迟帧数（默认 2，越大越稳越不跟手） */
  bufferFrames?: number
  /** 进房后回调；房主额外收到只用于关联直播的令牌。 */
  onRoom?: (roomId: string, isHost: boolean, linkToken?: string) => void
  /** 房间人数变化 */
  onPlayers?: (count: number) => void
  /** WebRTC 连接状态 */
  onLinkState?: (state: RTCPeerConnectionState) => void
  /** 对端离开（房主掉线 / 主动退出） */
  onHostLeft?: () => void
  /** 信令、ROM 校验或初始状态同步失败。 */
  onError?: (message: string) => void
}

/** gbajs2-fix 双机电缆联机；每端运行两台核心并同步逐帧输入与双方卡带存档。 */
export interface GbaLinkNetplaySession {
  mode: 'host' | 'join'
  roomId?: string
  bufferFrames?: number
  onRoom?: (roomId: string, isHost: boolean) => void
  onPlayers?: (count: number) => void
  onLinkState?: (state: RTCPeerConnectionState) => void
  onHostLeft?: () => void
  onError?: (message: string) => void
}

export interface MountOptions {
  /** 平台 id（运行时据此选择核心等参数） */
  platform: PlatformId
  /** ROM：本地文件或可跨域访问的 URL */
  game: File | string
  /** 启动期 GBA WASM 越界后的唯一恢复轮：丢弃该远端 ROM 的缓存与续传片，再从网络读取。 */
  forceRomRefresh?: boolean
  /** 本次开局之前的一轮已经强制刷新过 ROM；适配器只据此在陷阱复现时清掉坏缓存，不会再丢缓存重下。 */
  romRefreshed?: boolean
  /** iOS 的 Ruffle WASM 初始化失败后，本局重试使用兼容核心和字节编译。 */
  ruffleCompatibility?: boolean
  /** PSP 在线镜像的读取方式；整包先落 OPFS 再挂成本地盘，默认按需流式读取。 */
  pspLoadMode?: 'stream' | 'download'
  /** 实际在跑的 ROM 是哪个语言槽；本地文件没有。PSP 据此定系统语言。 */
  romLang?: string
  /** 显示名（存档 / 截图命名用） */
  gameName: string
  /**
   * 模拟器核心覆盖。不传就用平台默认（src/data/platforms.ts 的 core）。
   *
   * 街机这类「一个平台底下其实是好几套硬件」的场景必须能按游戏覆盖：
   * 拳皇是 Neo Geo 走 fbneo，街霸 2 是 CPS2 走 fbalpha2012_cps2，
   * 更老的板子可能只有 mame2003_plus 跑得动 —— 一个平台默认值盖不住。
   */
  core?: string
  /** ROM / 内存 / 光盘识别后同步最终核心；已证实没有兼容替代核心时隐藏误导性的手动换核入口。 */
  onCoreResolved?: (core: string, saveSuffix?: string, manualFallbackAllowed?: boolean) => void
  /**
   * FBNeo RomData（.dat 文本）。传了就在虚拟文件系统里和 ROM 并排放一份
   * `<romset>.dat`，让核心把这个包当成挂在别的驱动上的自定义 romset。
   * 仅 emulatorjs 运行时的 FBNeo 系核心会用到。
   */
  arcadeRomData?: string
  /** MAME 游戏专属 CHD；适配器会验证头信息后写到 `/roms/<romset>/<name>.chd`。 */
  arcadeMameDisks?: readonly MameArcadeDiskSource[]
  /**
   * 街机 DIP 开关 —— 实机主板上那组拨码，麻将类游戏靠它决定「按摇杆还是按麻将面板收键」。
   *
   * 写法两种（详见 src/emulator/dipPlan.ts）：
   *   · `mahjong`            → 从核心报上来的选项里认「摇杆 / 麻将」那一项并拨到麻将
   *   · `组名=值`（多条用逗号） → 明确指定，例如 `Controls=Mahjong`、`Test mode=Off`
   * 留空 = 不干预。**只有 FBNeo 系核心把 DIP 做成了核心选项**，别的核心填了不生效
   * （那种情况会往控制台打一条点名这件事的 warning）。
   */
  arcadeDip?: string
  /** 街机虚拟面板只展示这一款真正需要的 2 / 4 / 6 个动作键。 */
  arcadeButtons?: ArcadeButtonCount
  /** Flash 的画面模式与逐游戏键位；纯鼠标游戏可以只配置画面模式。 */
  flashControls?: FlashControls
  /** js-dos 是否用相对鼠标并请求指针锁定；桌面端 DOS 默认开启，Esc 可释放。 */
  mouseCapture?: boolean
  /**
   * BIOS 文件地址（平台级，见 services/platformBios.ts）。
   * Neo Geo 这类平台没有它引擎根本起不来，和 ROM 对不对无关。
   */
  biosUrl?: string
  /**
   * 这款游戏**额外**需要的 BIOS 系统包：`name` 是核心要找的 set 名（neogeo / pgm / skns），
   * `url` 是它的地址。
   *
   * 为什么和 biosUrl 并存：引擎只给一个 BIOS 槽位（`EJS_biosUrl`），而街机一个平台底下
   * 有好几套硬件 —— 平台级那份（通常是 neogeo.zip）填进去了，PGM 的包还是进不来。
   * 这一份由适配器写进虚拟文件系统的根目录 `/`，和 ROM 并排（核心就是在内容同目录找 set 的）。
   * 名字**必须**是 set 名，见 mappers.js 的 arcadeBiosOf。
   */
  biosSet?: { name: string; url: string }
  /**
   * 服务端按 FBNeo romset 索引确认：这款街机的官方 ROM 是已知 romset，且不需要任何 BIOS
   * （见 Game.arcadeNoBios）。为真时 FBNeo 不再下载平台级 BIOS（通常是用不上的 neogeo.zip）。
   */
  arcadeNoBios?: boolean
  /**
   * DOS 启动程序（zip 内相对路径，仅 jsdos 运行时用）。
   * 传了就按它生成 dosbox.conf，压过 pickExecutable 的猜测。
   */
  dosExecutable?: string
  /** DOS 的 [autoexec] 在挂 C 盘后、启动程序前执行的命令。 */
  dosStartupCommands?: string
  /** 选择 DOSBox-X；Windows 客体和纯 DOS Sockdrive 都需要它，普通整包 DOS 留空即可。 */
  dosBackend?: DosBackend
  /**
   * DOS 平台中的 PC-98 模式。接受一张 .fdi 软盘或 .hdi 硬盘，适配器固定 machine=pc98，
   * 不把它伪装成 Windows 客体，也不允许被普通 DOS 的 autoexec 覆盖。
   */
  dosPc98?: boolean
  /** Windows 客体系统的共享 .jsdos 镜像 URL；游戏文件仍由 game 单独提供。 */
  dosSystemUrl?: string
  /** 大型 DOS / Windows 游戏的静态 Sockdrive 目录 URL；有值时按扇区读取，不下载整包 ROM。 */
  dosSockdriveUrl?: string
  /**
   * DOS 附加文件（资料片 / 补丁）：加载时下载下来并进游戏 ZIP，仓库里的 ROM 不动。
   * url 为空表示后台配了 key 但 ROM 存储没配好 —— 那是错误，不是「跳过」。
   */
  dosExtras?: readonly { url: string; path: string }[]
  /** Windows 3.x 用 Program Manager 的 File > Run；9x 用开始菜单的 Run。 */
  dosWindowsVersion?: DosWindowsVersion
  /** 客体系统启动后，等待多少秒再自动运行 dosExecutable。 */
  dosLaunchDelay?: number
  /** 逐游戏 DOSBox-X INI 覆盖；安全解析器会阻止修改 [autoexec] 与站点托管的启动参数。 */
  dosboxConfig?: string
  /**
   * 游戏 slug —— 存档就是按它归档的。
   * 玩家自己上传的 ROM 没有 slug，调用方会给个 `local:文件名`（见 services/saves.ts）。
   * 不传就没有存档能力。
   */
  gameSlug?: string
  /** 目录标识用于 Flash 存档隔离，和本地 ROM 的存档键分开。 */
  catalogSlug?: string
  /**
   * P2P 联机会话（EmulatorJS netplay）：游戏在房主自己的浏览器里跑，
   * 画面经 WebRTC 直推给其他玩家，不经过服务器。这是默认的联机方案（兜底）。
   */
  netplay?: NetplaySession
  /**
   * P2P 联机会话（jsnes netplay）：纯输入锁步，两端各跑一份 jsnes，
   * 不经服务器传画面、只交换每帧手柄输入。和上面的 EmulatorJS 联机是**两条独立**的路，
   * 互不干扰；播放器按当前运行时句柄选择这条链路，不会把 jsnes 房间误交给 EmulatorJS。
   */
  jsnesNetplay?: JsnesNetplaySession
  /** 云端联机会话（cloudgame 运行时）：游戏由服务器运行，此时 game 字段被忽略 */
  cloud?: CloudSession
  /** DOS 联机（jsdos 运行时） */
  ipx?: IpxSession
  /**
   * 观看直播（liveview 运行时）：本机不跑游戏，只收主播推过来的画面和声音。
   * 此时 game 字段被忽略。
   */
  live?: LiveSession
  /**
   * 加载进度。
   *
   * onReady 之前会被调很多次，播放器据此画进度条。**只有拿得到真实字节数的引擎才报数**：
   * 适配器自己 fetch 的（jsnes / jsdos / ruffle 的远程 SWF）有 loaded/total；
   * EmulatorJS 的下载走它 iframe 里的 XHR，包一层同样拿得到；
   * webretro 同源，读它自己那根 <progress> 得到 ratio；其余的只报 phase，
   * ratio 为 undefined 表示「不知道还剩多少」，UI 转不确定态。
   */
  /**
   * 调试模式：把引擎日志、各阶段（解密 / 识别 / 启动）的成败都暴露到界面上，
   * 方便区分「ROM 不行 / 模拟器不支持 / 其它」。仅本地页（玩本地 ROM）开启。
   */
  debug?: boolean
  onProgress?: (progress: LoadProgress) => void
  /** ROM 下载器回传真实请求阶段；不经进度条，避免本机续传字节冒充网络吞吐。 */
  onRomNetworkStage?: (stage: 'start' | 'first-byte' | 'complete', route?: RomRouteClass, cache?: RomCacheStatus) => void
  /** ROM 的真实读取开始时回调；用于把缓存读取、线路探测和首字节等待计入阶段统计，不改变进度条。 */
  onRomLoadStart?: () => void
  /** 引擎内部仍在推进启动阶段时通知播放器，避免外层无进度看门狗误判卡死。 */
  onStartupActivity?: () => void
  /** 只把核心预热阶段回传给播放器，避免把资源 URL 带进启动统计。 */
  onCoreWarmEvent?: (event: 'start' | 'first-byte' | 'complete' | 'cached', coreKey: string) => void
  /** 模拟器真正读取核心数据文件时回传阶段；仅开始事件附带脱敏后的线路类别。 */
  onCoreLoadEvent?: (event: 'start' | 'first-byte' | 'complete', coreKey: string, route?: 'edge' | 'same-origin' | 'remote' | 'unknown') => void
  /**
   * 旧 Flash 游戏的在线存档会话到期时间（毫秒）；0 = 游客模式 / 没拿到会话。
   *
   * 只有接了在线存档的 Flash 游戏会调，而且**每次挂载一定调一次**（拿不到也报 0）。
   * AGI2 可在登录 / 登出时通过 ExternalInterface 原地更新会话；第三个参数区分动态刷新结果，
   * 以便旧版桥或会话服务暂不可用时给玩家明确的恢复提示。
   */
  onFlashSaveSession?: (
    expiresAt: number,
    mode?: 'authenticated' | 'guest' | 'unavailable',
    refreshed?: boolean,
  ) => void
  /**
   * 未登录玩家在游戏内**真的点了**在线存档 / 登录时上报。
   * 只有接了站内桥的 Flash 游戏会调；适配器不能在启动时就弹，
   * 否则 AGI2 那类开局自动查槽的游戏会一进页就被登录框挡住。
   */
  onFlashSaveLoginRequired?: () => void
  /**
   * 内嵌网页游戏请求打开 8BitGo 的统一存档面板。
   *
   * 只表示「玩家点了游戏里的存档入口」，真正导出、上传和登录判断仍由外层完成；
   * 网页游戏不能直接接触站点令牌，否则任何被收录页面都可能拿它冒充玩家。
   */
  onSaveRequested?: () => void
  /** 受管理的 HTML5 游戏开局前从云端 / 待同步队列取回存档；返回 paused 时保留本机进度并停止自动上传。 */
  onHtml5AutoSaveRestore?: (localSave?: { byteLength: number; pausedByUserChoice?: boolean }) => Promise<{
    enabled: boolean
    data: Uint8Array | null
    paused?: boolean
    reason?: string
    revision?: string
  }>
  /** HTML5 游戏的本地存档变更后交给主站落盘并上传；游戏页本身永远拿不到账号令牌。 */
  onHtml5AutoSaveSnapshot?: (data: Uint8Array, revision?: string) => Promise<{
    status: 'saved' | 'queued' | 'conflict' | 'blocked' | 'disabled' | 'failed'
    revision?: string
  }>
  /**
   * 运行时的外壳已经可见，可以撤掉加载遮罩，但这不代表游戏能玩。
   * 当前只给 HTML5 iframe 用：跨域页面没有接就绪桥时，至少不能让整页一直盖着黑幕。
   */
  onSurfaceReady?: () => void
  /** HTML5 iframe 的 document 完成一次导航；只用于诊断，严禁据此计真实游玩。 */
  onIframeLoaded?: () => void
  /** HTML5 iframe 导航后的可观测性；跨源时父页面读不到画布或 DOM，不能当作启动失败。 */
  onReadinessVisibilityChange?: (observable: boolean) => void
  /**
   * 资源齐了、这局可以真正开始玩了。
   *
   * ⚠️ 语义是「玩家可以动手了」，不是「iframe 的 document 加载完了」。
   * 播放器就是靠它把加载遮罩撤掉的，早调一步玩家就会对着黑屏乱按。
   */
  onReady?: () => void
  /** 运行时已经产出首帧 / 真正进入主循环。多数适配器会紧跟 onReady 报这一项。 */
  onStart?: () => void
  /** HTML5 子页面的可信输入事件或运行时桥确认玩家第一次真实操作；iframe 自动聚焦不算。 */
  onFirstInteraction?: () => void
  /** 确认发生于游戏舞台的可信输入；可重复调用，用于记录兜底接棒后的操作。 */
  onStageInteraction?: () => void
  /**
   * scope = runtime 表示播放器外壳 / 引擎本身没起来，不是 ROM 内容坏了。
   * 父层据此禁止切换语言或备用 ROM；换多少份内容都修不好同一个运行时故障。
   */
  /**
   * scope：'runtime' = 运行时设施故障（可原地重试一次，但不许判坏 ROM）；'content' = ROM 本身的问题；
   * 'config' = 后台配置错误（重试 / 换 ROM 都没用，直接报）；'deterministic' = 这份 ROM 必然起不来
   * （如包名不是任何驱动），跳过原地重试、直接试备用 ROM；'network' = ROM 下载在重试和备用线路都用完后
   * 仍是网络层失败（断网 / 连接重置 / 卡死），可原地重试，之后只许切同语言的备用源，不走其它语言。
   */
  onError?: (message: string, scope?: 'runtime' | 'content' | 'config' | 'deterministic' | 'network') => void
  /** 游戏仍可继续时提示存档问题，避免把存储失败当成开局失败。 */
  onSaveWarning?: (message: string) => void
  /** EmulatorJS 核心发生 WASM 陷阱；NDS 用于兼容核心回退，GBA 8BG 用于一次缓存刷新恢复。 */
  onCoreCrash?: (core: string, message: string) => void
  /** NDS 持续掉帧但当前核心没有已验证的运行时降档项时，提示玩家下次开局尝试性能核心。 */
  onNdsPerformanceIssue?: (fps: number, reason: 'no-live-option' | 'frameskip-exhausted') => void
  /** NDS 核心连续多个采样窗口恢复到可玩帧率后清除过期提示。 */
  onNdsPerformanceRecovered?: () => void
  /** NDS 核心回读确认帧跳选项已经生效；只用于告知玩家和诊断，不触发重启。 */
  onNdsPerformanceApplied?: (frameskip: string) => void
  /**
   * 开局前核心分配不出 WASM 内存。返回 true = 播放器已换低内存核心重开（适配器不再报 onError），
   * false / 未提供 = 照常走 onError。见 fbneoLowmem.ts。
   */
  onOutOfMemory?: (core: string, message: string) => boolean
  /**
   * 引擎加载之前的分配预检给不出这个核心的起步内存时，本局能不能**原地**换成低内存核心（不重挂、不重新准备 ROM）。
   * 返回替换核心 = 播放器同意并已记下偏好；null = 不能换（适配器再问 onOutOfMemory，或照实报内存不足）。
   * 只给即时存档档位不变的替换用（PS1 的 pcsx_rearmed-lowmem 与默认 PCSX 共用档位，见 psxLowmem.ts）；
   * FBNeo 低内存版另有档位，必须经 onOutOfMemory 重挂，播放器才能换掉会话的存档档位。
   */
  inPlaceMemoryFallback?: (core: string) => string | null
  /**
   * 「这份 ROM 我跑不了，换个引擎吧」—— 和 onError 是两回事。
   *
   * onError 是**失败**：播放器会报红字，开局前还会原样自动重试几次。
   * 而这里说的是「同一份 ROM 换个引擎就能跑」，重试多少次都没用，
   * 该做的是换引擎重开。目前只有 jsnes 用得上：它只实现了有限 mapper（本站补了 mapper 246），
   * 碰上 Konami VRC 那一族（忍者神龟 3 是 mapper 25）必然失败，
   * 而 EmulatorJS 的 FCEUmm 核心跑得好好的。见 nesMapper.ts。
   *
   * **只在开局前有意义**：已经跑起来了再说不支持，只会白白拆掉玩家的进度。
   * reason 是给控制台看的诊断原文，不用本地化（玩家看到的是播放器自己的提示）。
   */
  onUnsupported?: (reason: string) => void
  /** 引擎加载完、拿到新能力时调用，播放器据此刷新工具栏 */
  onCaps?: (caps: Set<Capability>) => void
  /**
   * 画面的**实测**尺寸（核心 av_info 的几何，也就是画布的 width/height 属性）。
   *
   * 为什么要报出来而不是查表：双屏机型（NDS）的画面比例会随玩家换屏幕布局
   * 在 2:3（上下叠）/ 8:3（并排）/ 4:3（单屏）之间跳，查表给不出；而容器比例
   * 给错的代价是实打实的 —— 容器比画面宽，画面就按高度缩了（见 screenAspect.ts）。
   *
   * ⚠️ 只有真的量到了才报。切完布局核心要下一帧才更新几何，所以适配器是
   * **量到变化才报**、量不到就不报（宁可容器停在上一个正确的比例，
   * 也不要报一个猜的值把画面缩小）。单屏机型一辈子只报一次。
   */
  onGeometry?: (geometry: { width: number; height: number }) => void
  /**
   * 屏幕布局（双屏机型）变了。整份状态一起给，播放器照抄 ——
   * 和 onCaps 一样，**适配器是唯一的真相**，别在组件里另存一份推导值。
   * 不支持布局切换的运行时一次都不调，播放器那块 UI 就整块不画。
   */
  onScreenLayout?: (state: ScreenLayoutState) => void
}

/**
 * 屏幕布局的当前状态，由适配器从**核心自报的选项表**里读出来（见 dualScreen.ts）。
 * values 里的字符串原样来自核心，UI 只负责显示和回填，不认识也不解释它们。
 */
export interface ScreenLayoutState {
  /** 核心里那一项的 key（如 melonds_screen_layout1）。调试用 */
  key: string
  /** 核心自报的全部取值，顺序照它给的 */
  values: string[]
  /** 现在生效的那个 */
  current: string
}

/**
 * DOS 联机（js-dos 的 IPX）。当年的 DOS 局域网游戏靠 IPX 协议互相通信，
 * js-dos 把它隧道化了，有两种拓扑：
 *   - 中继：所有人连同一台 IPX 服务器（server/src/ipx.js），穿透性最好，流量过服务器
 *   - P2P：一个人的浏览器当 IPX 服务器，其他人经 WebRTC 直连过去（需要一台撮合服务器）
 * 详见 adapters/jsdos.ts。
 */
export interface IpxSession {
  /** P2P：本机当 IPX 服务器，别人连过来 */
  host?: boolean
  /** P2P：要连的对方（peer id 或别名） */
  connectTo?: string
  /**
   * 显示 js-dos 自带的界面，供手动配置传统 WebSocket 中继时使用。
   * 站内 IPX 面板走 P2P 控制接口，不依赖这套上游设置 UI。
   */
  showUi?: boolean
}

/**
 * 加载阶段。播放器把它翻成给玩家看的一句话。
 *   engine —— 在下模拟器本体（wasm / 核心 / 运行时脚本）
 *   assets —— 在下引擎的配套资源（字体、着色器、手柄配置这类）
 *   rom    —— 在下这一款游戏本身
 *   starting —— 东西都齐了，引擎正在启动
 */
export type LoadPhase = 'engine' | 'assets' | 'rom' | 'starting'

export interface LoadProgress {
  phase: LoadPhase
  /** 阶段内可见的重活；例如大 8BG 下载完后仍在逐块解密，不能再假装只是“卡在启动”。 */
  detail?: 'rom-pack' | 'rom-pack-unpack-start' | 'rom-pack-unpack-complete'
  /** 0~1。拿不到总量时为 undefined —— UI 会结合已下载字节与阶段计时给出渐进估算。 */
  ratio?: number
  /**
   * `starting` 阶段的里程碑，0~1。**只报确证发生过的事**（见 loadProgress 的
   * STARTING_MILESTONE），别拿它报「我打算开始启动了」。
   *
   * 为什么不复用 ratio：ratio 在 starting 阶段是被刻意忽略的 —— 好几个适配器
   * 资源一读完就报 `starting: 1`，认了它条子会当场冲到顶再原地不动。
   * startup 是另一件事：它对应的是「客体真的到了哪一步」，所以可以放心吃。
   */
  startup?: number
  /** 已下载字节数 */
  loaded?: number
  /** 总字节数。服务器没给 Content-Length、或响应被压缩过时没有 */
  total?: number
  /**
   * 这一帧不代表本局还需要整份 ROM 网络下载；可以是持久缓存、本地文件或按需 Range 光盘占位。
   * 加载遮罩靠它避免把 ROM 容量误写成待下载量。它不能用来推断持久缓存命中，后者单独看 romCacheHit。
   */
  cached?: boolean
  /** 仅本地持久 ROM 缓存校验成功后设置；与 File、本地光盘或流式盘的进度占位区分。 */
  romCacheHit?: boolean
  /**
   * 总量是光盘容量，不是本局必须下载的字节数；运行时会按需读取 Range，且读取位置可能重复。
   * UI 据此禁用“已下载 / 总容量 = 完成度”的错误解释，并明确告诉玩家无需等完整镜像。
   */
  streaming?: boolean
}

/** 解析运行时时能用到的线索 */
export interface ResolveContext {
  platform: PlatformId
  /** 文件扩展名，不带点、小写。来自本地文件名或云端 ROM 的 key */
  ext?: string
  /** DOS 分类下的 PC-98 游戏必须走 js-dos 的 DOSBox-X，不允许旧 runtime 覆盖把它送到 EmulatorJS。 */
  dosPc98?: boolean
  /**
   * 逐游戏的运行时覆盖（来自 GameRecord.runtime）。
   * 设了就优先于自动格式 / mapper 策略和平台默认引擎生效 —— 例如已人工验收的 NES 容器包
   * 可明确固定 jsnes，复杂 mapper 则固定 emulatorjs，避免运行时与存档命名空间漂移。
   * 仅当该运行时确实可用且支持本平台时才采纳，否则回落默认逻辑（避免脏数据让游戏打不开）。
   */
  runtimeOverride?: RuntimeId | null
  /**
   * 这款游戏将用 jsnes 的 P2P 联机（openJsnesNetplay）跑。
   *
   * 设了就强制 NES 走 jsnes —— EmulatorJS 不实现 openJsnesNetplay，
   * 否则带 `?jsnesp2p=` 的邀请链接会落到一个没有联机能力的引擎上，静默连不上
   * （引擎装起来了、但开房按钮根本不显示，进房 effect 在 `handle?.openJsnesNetplay`
   * 这一关就 return 了）。只有 NES 用得上（jsnes 是 NES 专用），其它平台传了也忽略。
   *
   * 比普通格式探测更优先：jsnes 联机需要 jsnes 这个事实压过默认兼容性兜底。
   */
  jsnesNetplay?: boolean
  /** 邀请链接要求使用 gbajs2-fix 的双机电缆协议，不可误落到单机 EmulatorJS。 */
  gbaLinkNetplay?: boolean
  /**
   * 已知 jsnes 能否跑这份 ROM（按 iNES 头里的 mapper 判定，见 nesMapper.ts 的 JSNES_MAPPERS）。
   * 可选：true = mapper 在 jsnes 支持列表内；false = 明确不支持；不传/undefined = 还没探明。
   *
   * true 才默认选择 jsnes；false 或 undefined 都走 EmulatorJS。这样压缩容器、非 iNES 与
   * Range 不可用时不会靠外层大小猜引擎。jsnes 邀请链接仍会优先 jsnes，除非已经明确为 false。
   */
  jsnesCompatible?: boolean
  /**
   * 浏览器没有 WebAssembly（Edge 增强安全性、iOS 锁定模式、关了 JIT 的安卓模拟器，见 browserSupport.ts）。
   * GB/GBC 改走 binjgb 的纯 JavaScript 构建（public/binjgb/binjgb-js.js，scripts/build-binjgb-js.mjs）。
   */
  wasmUnavailable?: boolean
  /** GBA 没有 WebAssembly 时改走纯 JavaScript gbajs2-fix 核心。 */
  gbaWasmUnavailable?: boolean
  /** GBA 浏览器解析不了原样发布的 EmulatorJS 语法时改走 legacy 安全的 gbajs2-fix。 */
  gbaModernSyntaxUnavailable?: boolean
  /** 这个浏览器不能使用 EmulatorJS 所需的画面能力；NES 改走 jsnes，GB/GBC 改走 binjgb。 */
  webglUnavailable?: boolean
  /** GBA 只有无 WebGL 时改走 gbajs2-fix；完整能力浏览器仍用 EmulatorJS。 */
  gbaWebglUnavailable?: boolean
  /**
   * Flash 这一局改用 AwayFL（纯 JavaScript）：没有 WebAssembly 且游戏在验证名单里，或地址带 ?awayfl=1。
   * 由 awayflPolicy.ts 在 effect 里判断后传进来；它比逐游戏的 runtime 覆盖优先（Ruffle 本来就跑不了）。
   */
  flashAwayfl?: boolean
}

/** 运行时能提供的能力。播放器按这个集合决定显示哪些按钮 —— 支持才亮，不支持不显示 */
/**
 * 运行时能提供的能力。播放器按这个集合决定显示哪些按钮 —— 支持才亮，不支持不显示。
 *
 * 存档为什么是两种能力：
 *   saveState  内存快照 —— 精确到某一帧，随时能存能读，还能导出成文件（EmulatorJS / 云联机）
 *   fsSave     文件系统持久化 —— 存的是盘上被改过的文件，玩家得**先在游戏里存盘**，
 *              点了只是把这些改动固化下来，没有「某一帧」这个概念（js-dos）
 * 混在一起会误导玩家：他在关卡中间点存档，回来却退回上一个存盘点。
 */
/*
 * touchpad 和 enginePad 的区别（都只影响触屏设备）：
 *   touchpad      引擎自己不带屏幕按键，**由播放器画**一套浮层（TouchPad.tsx），按下走 sendButton
 *   enginePad     引擎自带屏幕按键，而且适配器**确认它真的画出来了**（EmulatorJS）
 *   enginePointer 画面本身能戳 —— 机器自己就是触屏（NDS 下屏），手指直接点画面就是操作
 *   remapKeys     键盘键位可以改。红白机不算在内 —— 那一路是我们自己实现的
 *                 （services/padKeys.ts + NesKeyBinder），有自己的界面
 * 前者决定「画不画我们那套」，后者只是告诉播放器「屏幕上确实有能按的东西」，
 * 好让开局提示知道该不该出现 —— 两个都不声明的引擎（Ruffle / html5）手机上是真没按键，
 * 提示里说「手柄在下面」只会让玩家白找一圈。
 */
/** 播放器告诉运行时的「场合」，见 RuntimeHandle.setStageMode */
export type StageMode = 'play' | 'monitor' | 'free'

export type Capability =
  | 'pause'
  | 'saveState'
  | 'fsSave'
  /** 存档能导出成文件 / 从文件导入（DOS 那条路的兜底，见 fsExport） */
  | 'fsFile'
  | 'volume'
  | 'gamepad'
  | 'screenshot'
  | 'record'
  | 'touchpad'
  | 'enginePad'
  | 'enginePointer'
  | 'remapKeys'
  /** M3U 多盘游戏可由站内工具栏选盘，不必打开模拟器菜单。 */
  | 'discControl'
  /**
   * MAME 麻将机（mahjongPanel.ts）：触屏上画麻将面板（MahjongPad），按下走 mahjongPress。
   * 和 touchpad 互斥 —— 十字键 + A/B 在麻将机上一张牌都打不出去。
   */
  | 'mahjongPad'
  /** 光枪街机（lightgunAim.ts）：直接点画面瞄准开枪，开局提示不能再教十字键 */
  | 'lightgun'

/**
 * 屏幕手柄能按的键。取 NES/FC 的键位作最小公约数 —— 手机屏上再多按键也放不下，
 * 别的机型多出来的键（L/R、C 之类）以后由各适配器自己扩。
 */
export type PadButton = 'up' | 'down' | 'left' | 'right' | 'a' | 'b' | 'select' | 'start'

/** 玩家在改键面板里按下的那一下。两个字段都带上，实现自己挑认得出来的那个。 */
export interface PadKeyPress {
  /** KeyboardEvent.code —— 物理键位，桌面浏览器上最准 */
  code: string
  /** KeyboardEvent.key —— 手机虚拟键盘常常不给 code，只能靠这个字符 */
  key: string
}

/**
 * 屏幕手柄的键位可以改（**目前只有 DOS 这一路**提供）。
 *
 * 为什么是这样一个接口而不是直接给一张键位表：各运行时的键码空间完全不同
 * （DOS 走 GLFW 键码，红白机走自己那套 PadAction），把「哪个数对应哪个键」
 * 泄露给播放器，就等于让播放器认识六种引擎的内部编号。所以这里只交换
 * **显示标签**和**原始按键**两样东西，换算留在适配器那一侧。
 *
 * 播放器（TouchPad）看到它就多画一颗「按键映射」：点开是小输入框，
 * 点框弹手机键盘，按一个键、保存。
 */
export interface PadRemapApi {
  /** 每颗按钮当前的显示标签（'↑' / 'W' / 'Ctrl' …）。永远返回完整的八颗 */
  labels(): Record<PadButton, string>
  /** 把一次按键换成显示标签，认不出来返回 null（面板据此说「这个键不支持」） */
  preview(press: PadKeyPress): string | null
  /** 写入一颗按钮的键位。只有玩家点了「保存」才会调到这里 */
  bind(button: PadButton, press: PadKeyPress): void
  /** 恢复出厂键位 */
  reset(): void
  /** 改过没有（决定显示不显示「恢复默认」） */
  customized(): boolean
}

/** 录制 / 截屏要用到的画面与声音来源，由各适配器提供 */
export interface CaptureSources {
  canvas?: HTMLCanvasElement | null
  stream?: MediaStream | null
  audioNode?: AudioNode | null
  audioContext?: AudioContext | null
}

/**
 * mount() 的返回值。
 *
 * 以前只返回一个销毁函数，引擎明明有暂停 / 存档 / 截屏的接口也传不到 UI。
 * 现在返回一个句柄：能力是异步就绪的（引擎要先加载），所以 caps 是可变集合，
 * 拿到新能力时调 MountOptions.onCaps 通知播放器重新渲染。
 */
/** 本机卡带备份只在创建它的账号和游戏内列出。 */
export interface BatterySaveBackup {
  id: string
  createdAt: number
}

export interface RuntimeHandle {
  destroy: () => void
  /** 当前可用的能力 */
  caps: Set<Capability>
  /**
   * 读分用的内存快照（NES / SNES / GBA / 街机）。按 shared/score-profile.js 的区域命名，
   * 每次都是复制品；运行时不支持或没就绪时为空 / 返回 null。分数怎么解由服务端下发的 profile 决定。
   */
  scoreMemory?: ScoreMemoryAccess
  /** 暂停 / 继续 */
  setPaused?: (paused: boolean) => void
  /** 多盘游戏的站内换盘入口：select 只切换当前盘；boot 换盘并重启游戏，从所选光盘启动。 */
  discControl?: {
    getState: () => { count: number; current: number; labels: readonly string[] } | null
    select: (index: number) => boolean
    boot?: (index: number) => Promise<boolean>
  }
  /**
   * 游戏真正输出的逻辑画面尺寸（不是画布尺寸）。直播靠它把编码分辨率缩回有效舞台；
   * 画布按「容器 × dpr」建的运行时（EmulatorJS / Ruffle）必须实现，否则缩放永远不生效。
   */
  nativeVideoSize?: () => { width: number; height: number } | null
  /** 源为矢量 / 文字等细节型内容；弱网时应先减帧，不能把有效舞台继续缩小 */
  preserveVideoResolution?: boolean
  /**
   * 有直播观众时后台标签页也必须继续出帧；最后一个观众离开后恢复自动暂停。
   * 这比让每个运行时自行读取直播模块可靠，因为直播是在游戏启动之后才可能开启。
   */
  setBackgroundPlaybackRequired?: (required: boolean) => void
  /** 存档：返回一个可下载的文件；读档：吃回同样的文件 */
  /**
   * 'local'：saveState() 返回存档文件，由播放器下载到本地；
   * 'remote'：存档在服务器上（云联机），saveState() 只表示成功与否。
   */
  saveMode?: 'local' | 'remote'
  /** 存档文件的扩展名（默认 state）。Flash 导出的是一个 json 包，就写成 flashsave.json */
  saveExt?: string
  /** 这套运行时实际使用的归档槽；默认 0。Sockdrive 用 1 与旧文件层存档隔离。 */
  saveSlot?: number
  /** 运行时实际使用的存档键；Sockdrive 把磁盘版本指纹写进去，避免跨版本套用扇区差异。 */
  saveArchiveKey?: string
  /** 旧版 Flash 单个档位，仅用于明确的迁移操作。 */
  legacySaveArchiveKey?: string
  /** 街机核心更新后仍可按游戏与核心查找旧构建的档位。 */
  legacySaveArchiveKeys?: string[]
  saveArchiveFamilyPrefix?: string
  saveArchiveLegacyFamilyPrefix?: string
  saveFileImportLimit?: number
  /** 无法稳定识别本地影片时，读档前提示玩家确认。 */
  saveIdentityUncertain?: boolean
  /** 写进通用存档文件头，供兼容性排查；需要硬隔离的运行时还应把构建写进 saveArchiveKey。 */
  saveMetadata?: SaveArchiveDetails
  /** 这份游戏目录存档写入磁盘后需要重启模拟器，游戏才会重新读取。 */
  saveRequiresRestartOnLoad?: boolean
  /** 已确认离开时，等待核心写出原生存档。 */
  finishBeforeLeave?: () => Promise<void>
  saveState?: () => Promise<Blob | null>
  /** 玩家在统一面板选了云端 / 本地后，通知接入自动快照协议的 HTML5 iframe 开启或关闭后续同步。 */
  setCloudAutoSaveMode?: (enabled: boolean, paused?: boolean, clearPaused?: boolean, revision?: string) => void
  /** 旧 srcdoc 路径的 Flash 存档无法自动辨认游戏，只在玩家明确选择时恢复。 */
  hasLegacyFlashSave?: () => boolean
  recoverLegacyFlashSave?: () => Promise<string | void>
  /**
   * 文件系统式存档（DOS）：把盘上的改动固化下来，成功返回 true。
   * 没有可下载的文件，也没有对应的「读档」—— 下次进游戏时引擎会自动把改动装回去。
   */
  /**
   * 固化盘上被改动的文件。
   *
   * reason 区分两种失败，界面上说的话完全不同：
   *   'nothing' —— 盘上没有新写出的存档文件，玩家还没在游戏里存盘。要引导他回去存盘。
   *   'failed'  —— 引擎那边就没成功。是真的错误。
   * error 是云端那一路的失败原因（本地写成功了才会出现，属于部分成功）。
   */
  fsSave?: () => Promise<{
    ok: boolean
    where?: 'cloud' | 'local'
    reason?: 'nothing' | 'failed'
    error?: string
    /**
     * 这一次固化出来的字节。**存哪儿失败了也会有**（那正是它最有用的时候）——
     * 工具栏拿它退回「下载成文件」，不让玩家的进度就这么没了。
     */
    bytes?: Uint8Array
  }>
  /**
   * 把当前进度导出成一个文件（DOS 那条路的兜底）。
   *
   * ⚠️ 为什么 DOS 非要单独有这个：快照式引擎（EmulatorJS 等）本来就能
   * `saveState()` 拿到 Blob 直接下载，而 DOS 的存档是「盘上被改过的文件」这一包，
   * 以前**只有**云端和 IndexedDB 两个落点、没有任何带走的办法 ——
   * 没登录 + 清一次浏览器数据 = 进度全没，而且事前毫无征兆。
   */
  fsExport?: () => Promise<{ ok: boolean; blob?: Blob; reason?: 'nothing' | 'failed'; error?: string }>
  /**
   * 把一个导出过的存档文件写回存储。
   *
   * ⚠️ **写完不会立刻生效** —— js-dos 只在开机时调一次 fsChanges.pull，
   * 所以要重开这一局才装得进去。界面必须把这句话说出来，别让玩家以为已经读上了。
   */
  fsImport?: (data: Uint8Array) => Promise<{ ok: boolean; where?: 'cloud' | 'local'; error?: string }>
  /**
   * 返回一句话时，工具栏用它代替默认的「读档完成」（比如 Flash 要说明游戏被重载了）。
   * data 是这次读档专用的独占 buffer；适配器可转移给 iframe，调用方不会再读取它。
   */
  loadState?: (data: ArrayBuffer) => Promise<string | void>
  /** 游戏内电池档需要在下一次开局时装入，导入成功后调用方应立即重开。 */
  importBatterySave?: (data: Uint8Array, format: string | undefined) => Promise<void>
  listBatteryBackups?: () => Promise<BatterySaveBackup[]>
  restoreBatteryBackup?: (id: string) => Promise<void>
  /** 音量 0~1 */
  /** 引擎当前音量（0~1），工具栏用它初始化滑块，避免显示 100% 实际却是 60% */
  volume?: number
  /**
   * 按下 / 松开一个手柄键，给屏幕手柄用。
   *
   * 手机上没有键盘，而 jsnes / js-dos / Ruffle 这些引擎自己不带屏幕按键，
   * 于是播放器在触屏设备上画一套浮层，按下时调这里。声明了 'touchpad' 能力才会画。
   * EmulatorJS 不走这条路 —— 它自带虚拟手柄（见 emulatorjs.ts 的 finishStart）。
   */
  /**
   * 按下 / 松开一个屏幕手柄按钮。
   *
   * player 是座位号（0 = 1P，默认；1 = 2P）。同屏双打的 Flash 游戏两个人读的是
   * 两组不同的键，把观众提成 2P 时就是靠它区分 —— 本机的屏幕手柄永远是 0。
   * 引擎只有一套输入的（js-dos / jsnes）忽略这个参数即可。
   */
  sendButton?: (button: PadButton, down: boolean, player?: number) => void
  /**
   * 发一个 GLFW 键码（按下 / 松开）。给屏幕键盘用，目前只有 DOS 提供 ——
   * 手机上没有实体键盘，而 DOS 游戏读的是键盘，光靠八颗屏幕按键覆盖不了打字 / 功能键
   * （冒险游戏输名字、策略游戏按数字选单位、F1–F12 热键等）。
   */
  sendKey?: (glfw: number, down: boolean) => void
  /**
   * 麻将面板上的一颗键（手牌 A–N、吃碰杠听胡、押注 / 得分 / 比倍 / 大小 …）。
   * 只有声明了 'mahjongPad' 能力的会话才有意义，见 mahjongPanel.ts。
   */
  mahjongPress?: (key: MahjongKey, down: boolean) => void
  /** 设置绝对鼠标坐标（0~1）。给触屏鼠标模式用，专门服务《主题医院》这类点选 DOS 游戏。 */
  sendMouseMove?: (x: number, y: number) => void
  /** 发相对鼠标位移（用于 FPS 瞄准）。触屏鼠标模式 / 手柄右摇杆都会用到。 */
  sendMouseRelative?: (dx: number, dy: number) => void
  /** 鼠标按键：0 = 左键，1 = 右键。给触屏鼠标模式用。 */
  sendMouseButton?: (button: number, down: boolean) => void
  /**
   * 发一条弹幕。只有 liveview（看直播）这一路实现 —— 别的运行时下面根本没有直播间。
   * 主播那一侧不走这里，走 Broadcast.sendChat（他手里握着的是推流会话，不是观看会话）。
   *
   * 兑现值 = 服务端的答复：null 表示发出去了，'too-fast' / 'dropped' 要给用户一句提示。
   * **不是 void**：弹幕不做本地回显，静静丢掉的那条用户根本看不出来（见 chatSend.ts）。
   */
  liveChat?: (text: string) => Promise<ChatSendResult>
  /**
   * 这一局实际用得上的按钮。不给就是「八个键都有」（主机模拟器都是这样）。
   *
   * Flash 每款游戏读的键不一样（见 flashKeys.ts），给了这个，屏幕手柄就只画这几颗。
   * 画一颗按下去没反应的按钮，比不画更让人困惑。
   */
  padButtons?: PadButton[]
  /**
   * 屏幕手柄的键位可以改。给了它，TouchPad 上就多一颗「按键映射」；
   * 不给就是一套写死的键位（红白机 / Flash 这些）。
   *
   * 目前只有 DOS 提供 —— 那里的按键是玩家在键盘上会按什么就是什么，没有统一标准。
   */
  padRemap?: PadRemapApi
  /**
   * 这一局的 **2P 位**读哪几颗键（同屏双打的 Flash 游戏才有，见 flashKeys.ts 的 `keys.p2`）。
   *
   * 空数组 / 不实现 = 这一局没有第二个座位。直播那边靠它决定要不要把
   * 「让观众上场」这条路开出来（见 coopSeat.ts）—— 报错了就是画一个点了没反应的入口。
   */
  coopButtons?: PadButton[]
  /**
   * 「我想上场当 2P」。只有 liveview（看直播）这一路实现：请求发给房主，
   * **同意与否由房主定**，所以调用方别乐观地把自己当成 2P，等 LiveSession.onSeat。
   */
  requestSeat?: () => void
  /** 「我不玩了」。不给这一条的话访客只能关页面下场，房主要等通道断掉才察觉 */
  leaveSeat?: () => void
  setVolume?: (volume: number) => void
  /** 截屏 */
  screenshot?: () => Promise<Blob | null>
  /** 录制用的画面 / 声音来源 */
  captureSources?: () => CaptureSources | null
  /** 跨源网页游戏由游戏页内的 8BitGo SDK 在本地录制；媒体 Blob 只回传给当前播放器。 */
  startRemoteRecording?: () => Promise<boolean>
  stopRemoteRecording?: () => Promise<Blob | null>
  /** SDK 录制器可能在用户点击停止前因解码器或直播轨道结束；播放器据此及时收尾。 */
  remoteRecordingState?: () => 'unknown' | 'recording' | 'stopped' | 'failed'
  /** 受信任的跨源 Pages 游戏由 8BitGo SDK 按需转移画帧；null 表示 SDK 仍在初始化，false 表示当前浏览器不支持。 */
  startRemoteLiveCapture?: () => Promise<boolean | null>
  stopRemoteLiveCapture?: () => Promise<void>
  /**
   * 画面**永远**抓不到（比如跨源的 iframe，浏览器不让读里面的东西）。
   * 直播那边靠它少等九秒：captureSources 返回 null 分两种 —— 「还没有第一帧」和「永远不会有」，
   * 只有运行时自己分得清。不实现或返回 false 都当「再等等」。
   */
  captureBlocked?: () => boolean
  /**
   * 在**正在跑的这一局**上开 / 加入联机房间，不重开游戏。
   *
   * 玩家是先自己玩着，想联机了才点按钮的 —— 如果开房要重新挂载引擎，
   * 这一局的进度就没了。支持的引擎（目前只有 EmulatorJS）在这里原地开房。
   * 返回 false 表示这局开不了（引擎还没起来、或已经在房间里）。
   */
  openNetplay?: (session: NetplaySession) => boolean
  /**
   * 在**正在跑的这一局**上开 / 加入 jsnes 联机（与 EmulatorJS 的 openNetplay 平行、互不影响）。
   * 当前运行时是 jsnes 时，NES 也能中途点“联机”；播放器会与 openNetplay 按能力分派。
   * 返回 false 表示这局开不了（引擎还没起来、或已经在房间里）。
   */
  openJsnesNetplay?: (session: JsnesNetplaySession) => boolean
  /** 在 gbajs2-fix 当前局上开启普通 8/32 位或 Multi-Pak 双机锁步联机。 */
  openGbaLinkNetplay?: (session: GbaLinkNetplaySession) => boolean
  /** 退出联机房间，回到一个人玩；游戏继续跑，不重开 */
  closeNetplay?: () => void
  /** js-dos：在当前游戏里启动 IPX 主机并注册可分享的别名，不重启游戏。 */
  openIpxHost?: (alias: string) => Promise<void>
  /** js-dos：按 peer id 或邀请别名加入 IPX 对端，不重启游戏。 */
  joinIpx?: (address: string) => Promise<void>
  /** js-dos：断开当前 IPX 网络并释放主机别名。 */
  closeIpx?: () => Promise<void>
  /** js-dos：用于 UI 显示的本地 peer id 与已连接对端数量。 */
  ipxStatus?: () => { peerId: number; peers: number; active: boolean } | null
  /**
   * 引擎自己打出来的最近若干行日志（错误 / 警告）。
   *
   * 街机 ROM 出问题时，「缺哪个文件、哪个 CRC 对不上」这句话只在引擎的 console 里，
   * 而它跑在 iframe 内部，外面拿不到。适配器把它接出来存在这儿，
   * 排查时在浏览器控制台里读得到，将来也可以做成界面上的「详细信息」。
   */
  engineLog?: () => string[]
  /**
   * 把键盘 / 手柄的焦点交给运行时。
   *
   * 浏览器只把键盘和手柄输入交给**有焦点的那个文档**，而 EmulatorJS / Ruffle /
   * html5 / webretro / J2ME 全跑在 iframe 里。玩家点的「▶ 开始」在外层页面上，
   * 焦点从头到尾没进过 iframe：引擎在 iframe 里读 navigator.getGamepads() 只能读到
   * 一串 null（规范里手柄只对「按键那一刻有焦点」的文档可见），键盘监听也收不到
   * 任何 keydown。玩家看到的就是「插了手柄没反应」「不先点一下画面键盘是死的」。
   *
   * 2026-09-03 用 Playwright 实测过：点完外层按钮后 iframe 内 document.hasFocus()
   * 仍是 false，只有 iframe.focus() 或玩家点进画面才翻成 true。
   *
   * 跑在主文档里的引擎（jsnes / js-dos）不用实现 —— 它们本来就在焦点里。
   */
  focus?: () => void
  /**
   * 运行时那一侧看得到的手柄名字。
   *
   * 不能只用外层的 navigator.getGamepads()：手柄对每个文档是**分别**可见的
   * （规范里的 [[hasGamepadGesture]]，按下按键那一刻哪个文档有焦点就给哪个）。
   * 焦点在 iframe 里的时候外层读到的是空的 —— 手柄明明能用，工具栏却显示
   * 「没检测到手柄」。iframe 同源，适配器把它那份 navigator 的结果报上来即可。
   */
  gamepads?: () => string[]
  /**
   * 打开引擎自带的改键面板。
   *
   * 为什么是「打开引擎的」而不是我们自己画一张表：EmulatorJS 里那套是全的 ——
   * 1P~4P、键盘和手柄一起绑、清空 / 恢复默认、自己持久化，而且按钮清单会跟着平台变
   * （`getControlScheme()`，GB 只给 A/B/Select/Start，PS1 才有 L2/R2）。
   * 自己重做一份就得对齐它的存储格式（`controls` + `setupKeys()` + `saveSettings()`，
   * 键名还是 `"x"` / `"enter"` 这种小写名，和站里 hotkeys / padKeys 的
   * `KeyboardEvent.code` 又是两套），升级引擎时容易悄悄漂。
   *
   * ⚠️ 那个面板挂在**播放器根元素**上（引擎 `createPopup()` 里
   * `this.elements.parent.appendChild(...)`），**不在 `.ejs_menu_bar` 里** ——
   * 所以 emulatorjs.ts 里那句把整条底栏 `display:none` 的 CSS 吃不到它，
   * 藏了底栏之后这个面板仍然能正常弹出来，只是没了入口。这条就是那个入口。
   */
  openControls?: () => void
  /**
   * 恢复运行时的默认按键。EmulatorJS 会同时持久化并回传新映射，
   * 让开始页和详情页的操作说明立即跟上。
   */
  resetControls?: () => void
  /** 普通街机的 2P 键盘设置；麻将面板走独立输入，不提供此入口。 */
  arcadeP2Keyboard?: ArcadeP2KeyboardHandle
  /**
   * 引擎自己正开着弹窗吗（改键 / 金手指 / 联机 / 输入框）。
   *
   * 给 hotkeyBridge 用：它在**iframe 文档的捕获阶段**监听并且
   * `preventDefault + stopPropagation`，所以引擎那个「Press Keyboard」等按键的时候，
   * 凡是撞上站内快捷键的键（F2 / F4 存读档）会被我们**先吃掉** ——
   * 玩家绑不上那个键，还会顺手存一次档。开着弹窗时我们就该让开。
   */
  popupOpen?: () => boolean
  /**
   * 显示 / 隐藏引擎自带的那套屏幕按键（目前只有 EmulatorJS 有）。
   *
   * 为什么要做成开关而不是一直开着：那套按键是 `position:absolute; bottom:50px`，
   * 压在画面下半部分。NDS 的触摸屏正好就是下面那块，压上去等于把游戏废了，
   * 所以指针优先的平台默认收起（见 adapters/emulatorjs.ts 的 POINTER_FIRST）；
   * 而马力欧赛车 DS 这类要实体按键的游戏，玩家得能自己把它调回来。
   *
   * 当前状态不另外给 getter —— 看 caps 里有没有 'enginePad' 就行，它是同一份真相。
   */
  setEnginePad?: (show: boolean) => void
  /**
   * 换屏幕布局（双屏机型）。传核心自报取值里的**原样字符串**，见 dualScreen.ts。
   *
   * 只有真的在核心选项表里认出那一项时才有这个方法 —— 认不出就是 undefined，
   * 播放器据此整块不画 UI。**别给一颗按了没反应的按钮**：EmulatorJS 的
   * changeSettingOption 碰上认不出的 key 只是往 allSettings 里塞一格，
   * 不报错、不生效，玩家点了只会以为是自己看错了。
   *
   * 当前值不从这里读，看 onScreenLayout 报上来的那份状态。
   */
  setScreenLayout?: (value: string) => void
  /**
   * 告诉运行时「这块画面现在是什么场合」。目前只有 EmulatorJS 实现（它的按键和画布都在
   * 自己的 iframe 里，外层 CSS 够不着）；不实现就等于「这引擎没这回事」，播放器跳过这一步。
   *
   *  · 'play'    手机上的游玩布局（EmulatorPlayer 的 playMode）：舞台 fixed 铺满视口，画面在上、
   *              按键在下。引擎容器加 touch-action:none —— iOS 会把非滚动 iframe 里的滑动手势
   *              链到外层文档去，手指在画面上一划底下的详情页就跟着走了。竖屏时画布给按键让位
   *              那条不靠这个模式，它看 iframe 自己的朝向就够了（见 adapters/emulatorjs.ts）。
   *  · 'monitor' 手机上退出沉浸之后，游戏还在详情页那个 4:3 小框里跑。引擎的按键是
   *              `position:absolute; bottom:50px` 贴着容器底部画的，小框只有画面那么高，
   *              十字键 / ABXY / 选择开始全压在画面上 —— 既按不到（框太小）又把画面挡了
   *              （用户截图里那种「拳皇 99 被按键糊满」）。这时这块画面只是个**监视器**，
   *              整套按键收起、画面完整露出；玩家点画面回 'play' 再放出来。
   *              为什么不复用 setEnginePad(false)：那会改写玩家的偏好并连带 caps 里的 enginePad，
   *              回来时得猜「原来到底开着没有」—— NDS 默认收起、玩家在 🎮 里关过的也要尊重，
   *              猜不准。这是独立的一层，偏好原样保留。
   *  · 'free'    其余场合（桌面、原生全屏）：引擎默认行为。
   */
  setStageMode?: (mode: StageMode) => void
  /**
   * 反转鼠标的上下方向。只影响**相对**鼠标（指针锁定那一路），不碰绝对坐标。
   *
   * Build 引擎那批 DOS 射击游戏（毁灭公爵 3D、影武者、血祭…）出厂默认是飞行摇杆式：
   * 鼠标前推 = 低头（DUKE3D.CFG 的 MouseAimingFlipped = 0）。当年要进 SETUP.EXE 才翻得过来，
   * 网页里玩家进不了 SETUP，所以由运行时在送进引擎之前把 Y 取负（见 adapters/jsdos.ts）。
   * 只有用相对鼠标的运行时才实现 —— 没实现就是「这局没有这个开关」，工具栏不画按钮。
   * 状态按游戏记在浏览器里，下次进同一款游戏自动生效。
   */
  setMouseInvert?: (on: boolean) => void
  /** 鼠标上下当前是否反转（setMouseInvert 的现值），工具栏用它决定按钮亮不亮 */
  mouseInverted?: boolean
  /** js-dos 鼠标速度（0~1，中点 0.5 = 1×）；按游戏记忆。 */
  setMouseSensitivity?: (sensitivity: number) => void
  mouseSensitivity?: number
}

export interface Runtime {
  id: RuntimeId
  /** 展示名 */
  name: string
  /** 一句话说明 */
  description: string

  /** 该运行时能跑的扩展名（不带点、小写）。用于「按格式选引擎」 */
  extensions: string[]
  /**
   * 多个引擎都能处理同一格式时，数字大的先被选中。
   * 例：多数重叠格式靠这个和 config/emulators.ts 的覆盖表决定；NES 另按 mapper 能力选择。
   */
  priority: number

  /**
   * 引擎当前是否可用。
   * 需要自托管资源的引擎（如 J2ME）在没配置路径时返回 false，
   * 这样解析阶段就会跳过它，而不是等到挂载时才报错。
   */
  available: () => boolean

  /** 该运行时是否能跑这个平台 */
  supports: (platform: PlatformId) => boolean
  /** 该平台下用于显示的「核心 / 引擎」名 */
  engineLabel: (platform: PlatformId) => string
}

/**
 * 在容器内挂载并开始运行，返回控制句柄（含销毁函数与能力集合）。
 *
 * ⚠️ 它**不在** `Runtime` 里 —— 这是分包的关键。`Runtime` 现在只剩元数据
 * （见 runtimeMeta.ts），任何页面拿它做「该用哪个引擎」的判断都不会把引擎实现拖进来。
 * 真正的实现由 `runtimes.ts` 的 `loadMountOf(id)` 按需加载；播放器 chunk 本身也由页面懒加载。
 */
export type RuntimeMount = (container: HTMLElement, options: MountOptions) => RuntimeHandle
