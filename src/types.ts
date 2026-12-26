/**
 * 角色定义在 shared/roles.js —— 服务端鉴权和后台导航读的是同一份，
 * 这里只是把类型接出来，别在这条线之外再写一份字面量联合。
 */
import type { UserRole } from '../shared/roles.js'

import type { RomSlotLang } from '@/config/languages'
import type { GameTitleAward } from '@/services/gameTitles'

/** 平台（主机）标识；EmulatorJS 平台还会把其中一部分 id 用作核心映射键。 */
export type PlatformId =
  | 'psx'
  | 'psp'
  | 'ps2'
  | 'gamecube'
  | 'wii'
  | 'arcade'
  | 'n64'
  | 'nes'
  | 'snes'
  | 'nds'
  | 'gba'
  | 'gb'
  | 'gbc'
  | 'segaMD'
  | 'segaMS'
  | 'segaGG'
  | 'segaCD'
  | 'sega32x'
  | 'pce'
  | 'ngp'
  | 'atari2600'
  | 'atari5200'
  | 'atari7800'
  | 'lynx'
  | 'c64'
  | 'amiga'
  | 'dos'
  | 'ws'
  | 'flash'
  | 'html5'
  | 'java'
  | 'symbian'

/** js-dos 可选核心：普通 DOS 用 DOSBox，Windows 客体镜像用 DOSBox-X。 */
export type DosBackend = 'dosbox' | 'dosboxX'

/** Windows 3.x 仍是 Program Manager；Windows 9x 才有开始菜单，两者自启动快捷键不同。 */
export type DosWindowsVersion = '3x' | '9x'

/** Flash 没有统一手柄协议，后台按游戏把屏幕按钮映射到它实际监听的键盘键。 */
export type FlashControlButton = 'up' | 'down' | 'left' | 'right' | 'a' | 'b' | 'select' | 'start'
export type FlashPad = Partial<Record<FlashControlButton, string>>
export interface FlashControls {
  /** 纯鼠标游戏可以只保存显示模式，所以 p1 不能再作为整个对象的必填项。 */
  p1?: FlashPad
  p2?: FlashPad
  /** fit = 按 SWF 原始舞台等比居中；ruffle = 保留引擎原来的整框布局作兼容兜底。 */
  displayMode?: 'fit' | 'ruffle'
}

/** 街机屏幕面板只画游戏真正用到的动作键，避免两键游戏铺满六个无效按钮。 */
export type ArcadeButtonCount = 2 | 4 | 6

/**
 * MAME 街机套件随 ROM 一起需要挂载的只读 CHD。
 *
 * 它不是 BIOS：BIOS 是一块硬件平台上的公共固件，而 CHD 是某个具体游戏的光盘/硬盘媒体。
 * 把两者分开保存，才不会让别的游戏误把《太鼓之达人》的 nm-002 光盘当成主板 ROM 下载。
 */
export interface ArcadeMameDisk {
  /** MAME 驱动名；播放器只会把盘挂到 `/roms/<romset>/`，不接受任意目录。 */
  romset: string
  /** CHD 内核查找的基础文件名，不带 `.chd`。 */
  name: string
  /** R2 对象 key；URL 在播放器侧按当前存储配置解析。 */
  key: string
  /** CHD v5 头中的 MAME SHA-1，用于确认它属于正确的逻辑镜像。 */
  chdSha1: string
  /** CHD v5 头中的原始数据 SHA-1，防止只有同名盘却不是同一版数据。 */
  dataSha1: string
  /** 压缩后的对象字节数；下载前后都用它挡住绑错的大文件和截断文件。 */
  storedBytes: number
  /** CHD 解压后的逻辑容量；用于识别同名但不同版本的媒体。 */
  logicalBytes: number
}

export type GenreId =
  | 'action'
  | 'adventure'
  | 'beat-em-up'
  | 'board'
  | 'card'
  | 'casino'
  | 'casual'
  | 'fighting'
  | 'kids'
  | 'music'
  | 'platformer'
  | 'puzzle'
  | 'racing'
  | 'rpg'
  | 'shooter'
  | 'simulation'
  | 'sports'
  | 'strategy'
  | 'trivia'
  | 'word'

export interface Platform {
  id: PlatformId
  /** 完整名称 */
  name: string
  /** 卡片上的短名 */
  shortName: string
  /** 中文别名 */
  nameZh: string
  manufacturer: string
  year: number
  /**
   * 使用哪个运行时（模拟器）；null 表示暂不支持在线运行。
   * 取值与 src/emulator/types.ts 的 RuntimeId 一致（cloudgame 不在这里选，
   * 它由用户在播放器里切到联机模式时才用）。
   */
  runtime: 'emulatorjs' | 'ruffle' | 'html5' | 'jsnes' | 'j2me' | 'jsdos' | 'webretro' | 'play' | 'dolphin' | 'ppsspp' | 'eka2l1' | null
  /** EmulatorJS 核心名（仅 runtime 为 emulatorjs 时有意义） */
  core: string | null
  /** 接受的 ROM 文件后缀 */
  romExtensions: string[]
  /** 封面主色调 */
  color: string
  /** 没有自制图标时的兜底 emoji */
  icon: string
  /**
   * 平台图标 URL；自定义图标放在 public/ui/，站内固定素材由 PlatformIcon.tsx 映射为内容哈希路径。
   * 填了就用图，没填退回 icon 的 emoji —— 图标可以一个平台一个平台地慢慢补，
   * 不用等全部做完才能上。
   */
  image?: string
  description: string
}

export interface Genre {
  id: GenreId
  name: string
  icon: string
  description: string
}

/**
 * 运行时（模拟器引擎）标识。
 * 与 src/emulator/types.ts 的 RuntimeId 取值一致 —— 刻意不跨模块 import，否则会和
 * emulator/types.ts 反向依赖 @/types 形成循环依赖。新增引擎时两个地方一起改。
 */
export type RuntimeId =
  | 'emulatorjs'
  | 'ruffle'
  | 'awayfl'
  | 'html5'
  | 'jsnes'
  | 'j2me'
  | 'jsdos'
  | 'webretro'
  | 'play'
  | 'ppsspp'
  | 'dolphin'

export interface Game {
  slug: string
  title: string
  /** 中文译名（可选） */
  titleZh?: string
  /**
   * 中文译名的繁体版，形状 `{ 'zh-Hant': '合金彈頭 3' }`。
   * **只有这一个自动转换键**；其它语言的人工标题单独放在 `titleLocalized`。
   * 由 `server/scripts/pretranslate.mjs` 用 OpenCC 离线生成；没生成过就是 undefined，
   * gameTitle 会回退到简体译名。
   */
  titleI18n?: Record<string, string>
  /** 人工校对的逐语言游戏名，仅对有对应 ROM 语言的游戏维护。 */
  titleLocalized?: Record<string, string>
  platform: PlatformId
  genres: GenreId[]
  year: number
  developer: string
  /** 好评率（0–100）。按好评票数 / 全部票数计算；没有票时为 0。 */
  rating: number
  ratingCount: number
  /** 玩过这款游戏的人数：玩家把游戏跑起来时由后端累加，同一个人只算一次（POST /api/games/:slug/play） */
  plays: number
  /** 最大玩家数 */
  players: 1 | 2 | 3 | 4
  /** 是否支持联机同玩 */
  multiplayer: boolean
  /**
   * 联机人数从哪来：auto = 按 ROM 推断（街机读 FBNeo 驱动表），on / off = 后台强制。
   * players / multiplayer 已经是服务端算好的生效值，前台只读那两个；这两项给后台表单用。
   */
  netplayMode?: 'auto' | 'on' | 'off'
  /** 按 ROM 推断出的最大玩家数（推断不出时没有这一项） */
  playersInferred?: number
  /** 通关或达成成就可获得的 G 币，0 表示不参与 */
  coinReward: number
  /** 封面上展示的 emoji */
  icon: string
  /** 列表卡片只需要知道有没有 ROM，不应为了一个角标下载全部对象 key。 */
  playable?: boolean
  /** 若有真实封面图可填写：对象存储 key（如 covers/contra.jpg）或完整 URL；留空则用程序生成封面 */
  cover?: string
  /** 卡片视频：对象存储 key（如 videos/contra.mp4）或完整 URL；4:3 横版最佳。有则优先于封面图播放 */
  video?: string
  /**
   * 模拟器核心覆盖。没有这个字段就用平台默认（platforms.ts 的 core）。
   *
   * 街机必须能按游戏覆盖：同一个「街机」平台底下其实是好几套硬件，
   * 拳皇（Neo Geo）走 fbneo，街霸 2（CPS2）走 fbalpha2012_cps2，
   * 更老的板子可能只有 mame2003_plus 跑得动。
   */
  core?: string
  /**
   * 逐游戏覆盖运行时（引擎）。空 = 用自动策略（通常回落平台默认引擎）。
   * NES 会按 iNES mapper 能力自动选择；容器包若已人工验收，可在此固定 jsnes / emulatorjs，
   * 防止同一游戏切换运行时后让隔离存档看起来消失。
   * 合法性由 src/emulator/registry.ts 在解析时校验：覆盖值不可用或不支持本平台时回落默认引擎。
   */
  runtime?: RuntimeId | null
  /**
   * FBNeo RomData：一份 .dat 文本，把一个**不在驱动表里**的 romset 挂到现成的驱动上。
   *
   * 街机核心靠压缩包名认游戏，改版包（汉化、修改版）不在 FBNeo 的驱动表里，
   * 名字取什么都是「Romset is unknown」。RomData 就是官方给这种包留的口子：
   * dat 里写清楚 ZipName（包名）、DrvName（借哪个驱动跑）和整份 ROM 清单，
   * 核心会把该驱动的包名「寄生」成 ZipName，并整个换用 dat 里的清单 ——
   * 于是汉化包里那几个和原版对不上的 GFX ROM 也能按自己的长度和 CRC 加载。
   *
   * 触发方式见 adapters/emulatorjs.ts 的 installFsInjector：ROM 叫 wofcn.zip，
   * 就在虚拟文件系统里放一份同名的 /wofcn.dat，核心自己会找到。
   * 只对走 FBNeo 系核心的街机游戏有意义；留空 = 按普通 romset 处理。
   */
  arcadeRomData?: string
  /**
   * 这款街机游戏需要哪个 **BIOS 系统包**（`neogeo` / `pgm` / `skns` …），
   * 也就是核心要找的那个 set 名，不是地址。地址在后台按系统名绑（platform_bios 的 `bios:<名>`）。
   *
   * 空 = 不需要或还没填，播放器会回落到平台级 BIOS —— 也就是加这个字段之前的行为。
   */
  arcadeBios?: string
  /**
   * MAME 专属的游戏媒体盘（CHD）。仅 mame-current 使用；它绝不是 platform_bios。
   * 游戏 ROM 仍是 ZIP，这个字段只描述额外挂载到同一个 rompath 下的只读盘。
   */
  arcadeMameDisks?: ArcadeMameDisk[]
  /**
   * 服务端推导（不入库、后台不可编辑）：官方 ROM 的文件名都是 FBNeo 驱动表里的已知 romset，
   * 且这些 romset 都不需要 BIOS 包。播放器据此跳过平台级 BIOS（neogeo.zip）的下载。
   * 没有这个字段 = 不知道，沿用平台级 BIOS。
   */
  arcadeNoBios?: boolean
  /**
   * 街机 **DIP 开关**（实机主板上那组拨码）。
   *
   * 最典型的用处是麻将类游戏：核心出厂的默认档是「摇杆」，而麻将游戏要按麻将面板收键，
   * 不拨这一档就是「方向键和碰吃杠全对不上」，界面上还不会报任何错。
   *
   * 写法（详见 src/emulator/dipPlan.ts）：
   *   · `mahjong`             → 自动认「摇杆 / 麻将」那一项并拨到麻将
   *   · `组名=值`（逗号分隔）  → 明确指定，例如 `Controls=Mahjong`
   * 空 = 不干预。只有 FBNeo 系核心把 DIP 做成核心选项，别的核心填了不生效。
   */
  arcadeDip?: string
  /** 街机触屏面板的动作键数量；旧数据留空时按六键兼容。 */
  arcadeButtons?: ArcadeButtonCount
  /** Flash 的画面模式与逐游戏键位；纯鼠标游戏可以只配置画面模式。 */
  flashControls?: FlashControls
  /**
   * 是否依赖外部网络资源 / 服务。null 或 undefined = 尚未核实；
   * true/false 仅为目录提示，不代表运行时会自动拦截或代理外部请求。
   */
  requiresNetwork?: boolean | null
  /**
   * DOS 启动程序：zip 包内的相对路径（如 PARANOID.COM、NFS/TNFS.EXE）。
   * 留空由前端启发式去猜（src/lib/jsdosBundle.ts 的 pickExecutable）——
   * 共享软件时代的包里常混着安装器 / 评估版工具，猜错时在后台填这个字段一锤定音。
   * 只对 platform 为 dos 的游戏有意义。
   */
  dosExecutable?: string
  /** 各语言 ROM 在 ZIP 内的启动路径；未填写的槽继续使用 dosExecutable 或自动猜测。 */
  dosExecutables?: Partial<Record<RomSlotLang, string>>
  /** 各语言 ROM 的启动前命令；播放器先挂 C 盘，再执行这些命令与对应启动文件。 */
  dosStartupCommands?: Partial<Record<RomSlotLang, string>>
  /**
   * 各语言 ROM 的同语言备用地址。播放器只在该语言的主地址失效或暂时不可达时使用，
   * 所以切换后仍沿用同一个语言槽的 DOS 启动入口、存档键和界面语言。
   */
  romBackups?: Partial<Record<RomSlotLang, string>>
  /**
   * DOS 运行核心。留空等同 dosbox；dosboxX 可启动 Windows 3.x / 9x 系统镜像，也支持
   * 纯 DOS 静态 Sockdrive。这里只切换 CPU/虚拟机核心；是否启动 Windows 由 dosSystem 决定。
   */
  dosBackend?: DosBackend
  /**
   * DOS 分类下的 PC-98 镜像游戏。开启后用 DOSBox-X 从 .fdi 软盘或 .hdi 硬盘启动。
   */
  dosPc98?: boolean
  /**
   * Windows 客体系统的共享 .jsdos 镜像（对象 key、站内路径或完整 URL）。
   *
   * 有值时，rom / roms 仍然只放这款游戏自己的 ZIP；播放器会把游戏作为独立 FAT 盘
   * 挂进系统镜像。这样 Windows 镜像可以被多款游戏复用，不必每款复制近百 MB。
   * 留空时保留旧行为：dosboxX 直接把 ROM 当成一份已经装好系统与游戏的完整镜像。
   */
  dosSystem?: string
  /**
   * 大型 DOS / Windows 游戏的静态 Sockdrive 目录（对象 key、站内路径或完整 URL）。
   *
   * 目录里必须直接包含 `sockdrive.metaj` 与转换工具生成的 `*.raw` 分块。有值时，播放器
   * 不下载 rom / roms 里的整包游戏 ZIP，而把这块磁盘作为独立盘按扇区读取；原 ROM 只保留为
   * 管理端可随时清空本字段后回退的完整包。目录内容必须版本化且不可原地覆盖。
   */
  dosSockdrive?: string
  /**
   * 各语言 DOS / Windows 游戏盘的 Sockdrive 目录。它必须和 roms / dosExecutables 使用同一个语言键；
   * 播放器只取当前实际加载 ROM 那一槽，避免中文 ROM 误挂英文流式盘。
   *
   * dosSockdrive 保留给旧的单语言数据与确实共用同一块游戏盘的内容；同一语言同时存在两者时，
   * 这里的逐语言值优先。
   */
  dosSockdrives?: Partial<Record<RomSlotLang, string>>
  /**
   * DOS 附加文件（资料片 / 补丁 / 配置）清单，一行一个。
   *
   * 形状是 `对象key` 或 `对象key|游戏里的路径`（省略后半段 = 落到游戏根目录，
   * 文件名取 key 的最后一段）。播放器加载时把它们并进游戏 ZIP，仓库里的 ROM 不动 ——
   * 加一个资料片不必重打十几 MB 的包，也不用刷全站缓存。见 lib/dosExtras.ts。
   */
  dosExtras?: string[]
  /**
   * 可选附加文件（行首 `?` 的那些）在开始界面上的名字，如「隐秘行动」。
   * 体积由前端现场测，不存这里 —— 换一份文件自动跟着变。
   */
  dosExtrasLabel?: string
  /**
   * 同上的英文名（Covert Operations）。非中文界面用它。
   *
   * 开关那句话本身（「同时加载…」「额外 498 MB」）八种语言都有译文，只有这个
   * 名字是后台填的专有名词 —— 不给英文版的话，英文玩家会在一句英文里看到一个中文名。
   * 和 title / titleZh 一个路数：两个字段，不走按需翻译（专有名词不该被机器翻）。
   */
  dosExtrasLabelEn?: string
  /** 客体 Windows 的桌面代次；留空按旧数据兼容为 9x。 */
  dosWindowsVersion?: DosWindowsVersion
  /**
   * 客体 Windows 切入图形模式后等待多少秒，再自动运行 dosExecutable。
   * 先等图形模式可以避开 BIOS / 启动画面；额外秒数用于等待桌面服务真正可接收快捷键。
   */
  dosLaunchDelay?: number
  /**
   * 这款 DOS 游戏怎么存档（如「按 F2 存档、F3 读档」「主菜单 → Save Game」）。
   *
   * js-dos 存的是盘上被改过的文件，玩家必须先在游戏里存盘，播放器的「保存进度」才有东西可存。
   * 通用说明只能给最常见的 ESC / F1；具体到某一款，只有后台填的这句话说得准。
   * 只对 platform 为 dos 的游戏有意义；留空只显示通用说明。
   */
  dosSaveHint?: string
  /**
   * DOSBox-X 游戏级配置覆盖，只保存允许调整的硬件 / 性能 INI 段。
   * [autoexec]、鼠标捕获模式和动态游戏盘参数由站点统一管理，不能从这里覆盖。
   */
  dosboxConfig?: string
  /**
   * 首页精选位的排序号（数字小的排前面）。没有这个字段就是不上首页。
   * 只要有任意一款设了，首页最上面就多出「大家都在玩」精选栏，只出这些游戏，
   * 并且不挂 #1 #2 的排名角标 —— 手挑的顺序不能顶着「按游玩次数排序」的说法。
   *
   * ⚠️ 它**不顶掉任何东西**。按游玩次数排的那份真榜一直在下面的
   * 「最多人玩的模拟器游戏」那一栏（MostPlayedSection，见 server/src/content.js 的 hottest）。
   * 一款都没设时精选那一栏整个不画，首页第一栏就是真榜。
   *
   * （2026-09-12 之前这两件事是同一栏在「变身」：填了精选，「最多人玩」这个标题就再也
   * 不出现，于是每次都有人来问「我的模块没了」。现在是并排的两栏，各自说各自的话。）
   */
  homeRank?: number
  /** 基准简介。后台写什么语言就是什么语言，其余语言没有译文时也用它兜底 */
  description: string
  /**
   * 英文简介。非中文访客优先看这个 —— 和 title / titleZh 是同一套路数：
   * 一个基准 + 一个译文，而不是给八种语言各开一个字段。
   */
  descriptionEn?: string
  /** 人工校对的逐语言简介。与自动翻译缓存分列，改中文 / 英文基准时不会误删人工 SEO 文案。 */
  descriptionLocalized?: Record<string, string>
  /**
   * 其余六种语言的按需翻译缓存。键是站点语言代码（zh-Hant / es / fr / it / de / ja），
   * 值是已经翻译好的简介。zh-Hans 走 description，en 走 descriptionEn —— 这两个 key 不会
   * 出现在这里。来源是详情页「翻译」按钮（POST /api/games/:slug/translate-description）。
   * 改写 description / descriptionEn 时后端会自动清掉（见 server/src/games-repo.js）。
   */
  descriptionI18n?: Record<string, string>
  tags?: string[]
  /** 上线日期，用于「最新」排序 */
  addedAt: string
  /** 内容最后更新时间（ISO 8601）；供搜索引擎时间因子使用 */
  updatedAt?: string
  /**
   * 最新一条可见评论的时间（ISO 8601）。没人回复过就没有这个字段。
   * 只有详情页接口会带上，列表页不查（见 games-repo.js 的 getGameBySlug）。
   */
  lastCommentAt?: string
  /** 体感控制友好 */
  bodyControl?: boolean
  /** 成人内容：启动游戏前必须通过 18 岁出生日期验证 */
  adult?: boolean
  /** 后台下架：前台不展示 */
  hidden?: boolean
  /** ROM 对象 key 或完整 URL；外站 ZIP 可用 #rom=包内文件名 指定单个成员。留空则按约定路径探测。 */
  rom?: string
  /** 各语言 ROM：按玩家语言自动选用，缺失依次回退英语、日语、中文，再兼容旧版 rom */
  roms?: Partial<Record<RomSlotLang, string>>
  /** Flash 多文件包在同一对象目录中的相对依赖路径；入口文件仍由 roms 指向。 */
  romAssets?: Partial<Record<RomSlotLang, string[]>>
  /** 主 SWF 在多文件包目录中的路径，用于让 Ruffle 的相对 URL 指向正确基准目录。 */
  romBundleEntries?: Partial<Record<RomSlotLang, string>>
}

export interface FaqItem {
  q: string
  a: string
}

export type SortKey = 'popular' | 'newest' | 'name' | 'rating'

export interface GameQuery {
  q?: string
  platform?: PlatformId
  genre?: GenreId
  /** 最大玩家数精确筛选；只接受当前游戏资料支持的 1–4 人值。 */
  players?: 1 | 2 | 3 | 4
  developer?: string
  multiplayer?: boolean
  coin?: boolean
  sort?: SortKey
  page?: number
  pageSize?: number
}

/* ---------------- 用户 ---------------- */
export type { UserRole }
export type UserStatus = 'active' | 'banned'

export interface User {
  id: string
  email: string
  nickname: string
  /** 头像 emoji */
  avatar: string
  /** SHA-256(salt + password) 的十六进制 */
  passwordHash: string
  salt: string
  coins: number
  role: UserRole
  status: UserStatus
  createdAt: string
  /** 收藏的游戏 slug */
  favorites: string[]
  /** 最近浏览的游戏 slug（最新在前，最多 12 个） */
  recent: string[]
  /**
   * 出生日期 YYYY-MM-DD（成人内容年龄验证）。
   * 首次游玩成人游戏时填写，记在账号上，填一次就锁定；null / 缺省 = 还没填。
   * 可选：老版本缓存在 localStorage 里的会话、以及升级前的本地模式账号都没有这个字段。
   */
  birthDate?: string | null
}

/** 对外暴露的用户信息（不含密码相关字段） */
export type PublicUser = Omit<User, 'passwordHash' | 'salt'> & {
  /** 后台列表只取聚合数量，不再为了显示一个数字下载全部收藏 / 最近记录。 */
  favoritesCount?: number
  recentCount?: number
  /**
   * 现在能不能玩成人内容 —— 由出生日期按今天现算（shared/age.js），未满 18 的账号到生日当天自动变 true。
   * 服务端给的是登录 / 拉取那一刻的值；真正放行与否以 GET /api/games/:slug/access 的实时结论为准。
   */
  adultVerified?: boolean
  /**
   * 有没有设过登录密码。
   *
   * 个人中心靠它决定「设置密码」还是「修改密码」（后者要先报旧密码）。
   * 回的是布尔值而不是哈希本身 —— 哈希是能离线爆破的，没有任何理由发到前端。
   *
   * 可选：旧版本缓存在 localStorage 里的会话没有这个字段，
   * 而本地演示模式（没配后端）也用同一个类型。
   */
  hasPassword?: boolean
}

/* ---------------- 博客 ---------------- */
export interface Post {
  slug: string
  title: string
  excerpt: string
  /** 正文：支持简化 Markdown（## 标题、- 列表、> 引用、**加粗**、`代码`、[链接](url)） */
  content: string
  /** 封面 emoji */
  icon: string
  tags: string[]
  author: string
  /** YYYY-MM-DD */
  date: string
  /** 内容最后更新时间（ISO 8601）；内置文章没有时回退到 date */
  updatedAt?: string
  published: boolean
  /**
   * 按需翻译缓存（站点八种语言里 zh-Hans 看原文，en / es / fr / it / de / ja 看 i18n[lang]）。
   * 注意 post 没有英文基准列（不像 game 有 description_en），所以 en 界面看到的也是中文原
   * 文，需要翻译按钮把中文翻成英文。没翻译过这几个字段就是 undefined —— 前端 postTitle /
   * postExcerpt / postContent 会自然回退到 title / excerpt / content。
   *
   * ⚠️ titleI18n 是 2026-09-07 加的。加之前标题永远只有中文一份，八种语言的博客列表
   * 标题一字不差 —— 那是 GSC 把 /fr/blog 判成重复页的主因。
   */
  titleI18n?: Record<string, string>
  excerptI18n?: Record<string, string>
  contentI18n?: Record<string, string>
}

/* ---------------- 游戏评论 ---------------- */

/** 评论作者。前台拿不到邮箱（评论区是公开的），只有后台那条接口会带上。 */
export interface CommentAuthor {
  titles?: GameTitleAward[]
  /** 游客没有站内账号；空 ID 同时确保头像不会伪装成私信入口 */
  id: string | null
  nickname: string
  /** 头像 emoji，和 users.avatar 同一个字段 */
  avatar: string
  role?: UserRole
  email?: string
}

/**
 * 被引用的那条评论（平铺列表里的引用卡片）。
 * 只有一层 —— 卡片要的就是「回复谁、说了什么」，不是整棵回复树。
 */
export interface CommentQuote {
  id: string
  authorId?: string | null
  titles?: GameTitleAward[]
  nickname: string
  avatar: string
  role?: UserRole
  /** 已被隐藏 / 删除时为空串，前台显示占位文案 */
  content: string
  deleted: boolean
}

export interface GameComment {
  id: string
  /** 正文。待审、隐藏或删除时后端不向公开接口下发内容（只有后台视角能拿到） */
  content: string
  /**
   * 发表那一刻的国家（ISO 3166-1 alpha-2，大写）。'XX' = 未知。
   * 是快照而不是用户资料：换个网络再来，历史评论上的国旗不会变。
   */
  country: string
  /** 被管理员隐藏 */
  hidden: boolean
  /** 游客评论等待后台审核；审核前不会进入公开列表 */
  pendingReview: boolean
  /** 已删除（作者自己删或管理员清理，都是软删除） */
  deleted: boolean
  /** 编辑过的时间；没编辑过就没有这个字段 */
  editedAt?: string
  createdAt: string
  /** 作者当前给这款游戏的好/差票。 */
  vote?: RatingVote
  /** 兼容旧版评论响应的数字字段。 */
  score?: number
  /** 发表时识别到的游戏分数，以字符串保留大整数精度。 */
  gameScore?: string
  /** 用户为游戏评论添加的一个词语标签；文章评论不会有此字段。 */
  tag?: string
  author: CommentAuthor
  quote?: CommentQuote
  /** 后台列表才有：这条评论挂在哪款游戏下 */
  gameSlug?: string
  gameTitle?: string
  /** 后台列表才有：这条评论挂在哪篇文章下 */
  postSlug?: string
  postTitle?: string
}

export type RatingVote = 'good' | 'bad'

/** 一款游戏的好评/差评汇总（GET /api/ratings?game=<slug>） */
export interface RatingSummary {
  /** 兼容旧版客户端的 1–5 均值；新界面使用 positivePercent。 */
  average: number | null
  /** 好评与差评总票数。 */
  count: number
  /** 历史票来源权重合计，仅用于诊断；不参与展示比例或排序。 */
  weight: number
  positiveCount: number
  negativeCount: number
  positivePercent: number | null
  /** 兼容旧版客户端：1 为差评，5 为好评。 */
  distribution: Record<string, number>
  /** 已公开的游戏评论标签及出现次数。 */
  tags: Array<{ tag: string; count: number }>
  /** 我这一票。没投过是 null */
  mine: MyRating | null
}

export interface MyRating {
  vote: RatingVote
  /** 兼容旧版客户端：1 为差评，5 为好评。 */
  score: number
  weight: number
  /** true = 这票是匿名投的。登录后再投会顶掉匿名票 */
  anonymous: boolean
  /** 游客评论待审、评论隐藏 / 删除或尚未关联评论时为 true。 */
  pendingReview?: boolean
  updatedAt?: string | null
}

/** 评论列表接口的响应 */
export interface CommentPage {
  total: number
  page: number
  pageSize: number
  items: GameComment[]
}

/** 合集的作者（只取展示要用的几格，不暴露邮箱之类） */
export interface CollectionAuthor {
  id: string
  nickname: string
  /** 表情头像（users.avatar 存的就是一个 emoji，不是图片地址） */
  avatar: string
}

/** 用户自建的游戏合集 */
/**
 * 画一张封面需要的最少字段。GameCover 只认这几个，所以完整的 Game 和这个瘦身版都能喂它。
 * 合集封面、以后任何「只要图不要资料」的列表都用它，别为了画张图把整个 Game 传下来。
 */
export type CoverGame = Pick<Game, 'slug' | 'title' | 'titleZh' | 'titleI18n' | 'titleLocalized' | 'platform' | 'icon' | 'cover' | 'video'>

export interface Collection {
  id: number
  title: string
  /**
   * 作者自己填的「类型」，可以是任意一行字（「系列」「通关向」「小时候的暑假」都行）。
   * 不是枚举 —— 产品上这一格就叫「可自定义」。没填时是空串。
   */
  kind: string
  description: string
  /** 里面一共多少款游戏（不是 covers 的长度） */
  gameCount: number
  /**
   * **多少人看过**（去重），不是累计打开次数 —— 站长 2026-09-07 拍板的语义。
   * 服务端按「登录看账号 / 未登录看 IP 的 HMAC 摘要」判重，复用游戏游玩量那一套
   * （见 server/src/playcount.js）；**作者本人的浏览不计**。
   * 表还没迁移时服务端容错返回 0，所以这个字段不会缺，只可能是 0。
   */
  viewCount: number
  /**
   * 最新放入的游戏，最新的在最前，**最多 12 款**（服务端 COVER_POOL）。
   * 前 4 张拼封面四宫格；其余给卡片轮播用 —— 每隔几秒把一格换成合集里的另一款，
   * 访客不点进去也看得出这个合集大概装了什么。不足四款时就是实际数量。
   * 是瘦身版（CoverGame），不是完整 Game：首页那一栏十几个合集 × 12 张，带简介的话几百 KB。
   */
  covers: CoverGame[]
  author: CollectionAuthor
  /** 被管理员下架了。普通访客根本看不到这种合集，只有作者和审核者拿得到 */
  hidden: boolean
  updatedAt: string
  createdAt: string
  /** 当前登录的人就是作者。没登录 / 不是本人时不带这个字段 */
  mine?: boolean
}

/** 合集列表接口的响应 */
export interface CollectionPage {
  items: Collection[]
  total: number
  page: number
  pageSize: number
}

/** 合集详情接口的响应 */
export interface CollectionDetail {
  collection: Collection
  /** 合集里的全部游戏。作者排过的按他排的顺序在前；没排过的垫后、最新放入的在前 */
  games: Game[]
  /** 当前访客有没有审核权（能下架 / 删别人的合集） */
  canReview: boolean
}
