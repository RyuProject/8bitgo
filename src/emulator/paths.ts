/**
 * 运行时的**轻量**部分：资源路径、平台↔核心的小对照表、几个纯判断函数。
 *
 * 为什么单独一个文件 —— 这是分包的关键。
 *
 * 这些东西以前散在各个适配器里，然后由 `index.ts` 转导出给页面用
 * （`import { p2pPlayable } from '@/emulator'`）。后果是：**只想要一个常量，
 * 整套模拟器就跟着进了主包**。房间列表页只用 `p2pPlayable` / `cloudPlayable` 两个
 * 布尔判断，却因此下载了 EmulatorJS、js-dos、Ruffle、J2ME、webretro、云联机、
 * 看直播七个适配器的全部实现 —— 看博客、逛首页的人同样中招。
 *
 * 现在这里只放「不需要跑起来就能回答的问题」：路径配了没有、这个平台有没有核心。
 * 真正的实现（mount）留在 adapters/ 里，由 runtimes.ts 按需动态导入；
 * runtimes.ts 只被懒加载的 EmulatorPlayer 引用。
 *
 * ⚠️ 往这里加东西前先问一句：它会不会把某个适配器拖进来？会的话就不该放这儿。
 */
import type { PlatformId } from '@/types'
import { platformMap } from '@/data/platforms'
import { NETPLAY_URL } from '@/services/roomFlags'
import { EJS_CORE_VERSIONS } from './ejsCoreVersionsData'
import { cnEdgeApiBase } from '@/services/cnHost'
import { notifyRuntimeEdgeBad, persistEdgeBad, persistedEdgeBad, type RuntimeEdgeKind } from './runtimeEdgeRoute'
import { hotfixFlags } from '@/services/hotfixFlags'

/** 末尾补上斜杠；空值原样返回（空 = 没配置 = 该引擎不可用） */
const asDir = (raw: string | undefined, fallback = ''): string => {
  const p = raw || fallback
  if (!p) return ''
  return p.endsWith('/') ? p : `${p}/`
}

/**
 * EmulatorJS 资源根路径。**默认是自托管的 /emulatorjs/，不是 CDN。**
 *
 * 默认值必须写死在代码里：曾经默认值是 CDN、真实路径靠 `.env.local` 顶上去，
 * 而 `.env.local` 被 .gitignore 的 `*.local` 挡住 —— 构建机上根本没有这个文件，
 * 于是线上悄悄退回不含 netplay 的 4.2.3，本地怎么试都是好的。
 */
export const EJS_PATH: string = asDir(import.meta.env.VITE_EJS_PATH, '/emulatorjs/')

/**
 * 模拟器运行时（EmulatorJS / Ruffle / js-dos）给 8bitgo.com 上的大陆访客改走 EdgeOne 的
 * `https://cn.<裸域>/_cn/<运行时目录>/`（server/src/cn-edge.js）。
 *
 * 2026-11-08《合金弹头 2》大陆玩家反馈「加载极慢」：ROM 早已走 cn-assets，引擎和核心却还从
 * Cloudflare 洛杉矶取。EmulatorJS 先改，随后 Ruffle（Flash，约 14MB wasm）和 js-dos（DOS，
 * DOSBox-X 约 8MB）照同一套做。
 *
 * 线路怎么定：
 *   - 只有边缘标成大陆访客（coverCdnHint）且不在 cn.8bitgo.com 本身时才考虑加速入口；
 *   - **不再参考 ROM 线路测速**：那是 assets.8bitgo.com（R2）上 64KB 探针的结论，量的是延迟；
 *     8bitgo.com 自己的大文件从大陆走 Cloudflare 是另一回事。2026-11-10 在大陆宽带实测同一个
 *     8MB FBNeo 核心：8bitgo.com（cf HIT）1.5～43KB/s，cn.8bitgo.com/_cn 约 0.8～1MB/s，
 *     assets.8bitgo.com 0.3～0.7MB/s，而 64KB 探针 Cloudflare 反而快（1.4s 对 1.9s）。
 *     以前「测出 Cloudflare 更快就不走 EdgeOne」让这批玩家的核心卡在「下载游戏核心」；
 *   - **每页只定一次**：同一页里预热和正式加载必须是同一个 URL，否则测速结论中途出来会让同一份核心
 *     两边各下一遍。新结论从下一次打开页面起生效；
 *   - 某个运行时开局前出过一次错（mark…EdgeFailed），这页里它就退回同源；EmulatorJS 的「卡住」不算。
 *
 * 可行性（各运行时都核对过）：
 *   - EmulatorJS 的 iframe 是不带 sandbox 的 srcdoc，Ruffle 的 /flash-frame.html 是同源 iframe，
 *     跨域请求都带 `Origin: https://8bitgo.com`，cn-edge 固定回这个 ACAO；
 *   - EmulatorJS 的 7z Worker、js-dos 的 DOSBox Worker 都是先 fetch 再转 blob URL 启动
 *     （emulators.js 的 dosWorker），不受「Worker 必须同源」限制；Ruffle 唯一的 Worker 也是 blob；
 *   - js-dos 官方默认 pathPrefix 本来就是跨域的 v8.js-dos.com，跨域加载是它支持的用法。
 * 只在默认的同源相对目录上做：配了绝对地址（VITE_*_PATH 指向 CDN）的原样用。
 *
 * ⚠️ 引擎的 IndexedDB 核心缓存以 URL 为键：大陆老访客第一次换到这条线路会重下一次核心。
 */
let runtimeEdgeOrigin: string | null = null
const runtimeEdgeFailed = new Set<RuntimeEdgeKind>()
/** 这一页已经读过持久化判坏结论的运行时（每页每种只读一次，见 runtimeEdgeRoute.ts） */
const runtimeEdgePersistRead = new Set<RuntimeEdgeKind>()

function cnRuntimeEdge(): string {
  if (typeof window === 'undefined') return ''
  if (runtimeEdgeOrigin === null) {
    const edge = cnEdgeApiBase()
    runtimeEdgeOrigin = edge || ''
  }
  return runtimeEdgeOrigin
}

function runtimeBase(kind: RuntimeEdgeKind, path: string): string {
  // 本浏览器最近在加速入口上看到过硬证据（失速 / 吞吐极低），2 小时内直接走同源（runtimeEdgeRoute.ts）
  if (!runtimeEdgePersistRead.has(kind)) {
    runtimeEdgePersistRead.add(kind)
    if (typeof window !== 'undefined' && persistedEdgeBad(kind)) runtimeEdgeFailed.add(kind)
  }
  // AI 临时修补 runtime_origin（shared/hotfix.js）：加速入口出了问题时，这款游戏的运行时全部回同源
  if (!path.startsWith('/') || runtimeEdgeFailed.has(kind) || hotfixFlags().runtimeOrigin) return path
  const edge = cnRuntimeEdge()
  return edge ? `${edge}${path}` : path
}

/** 这种运行时在加速入口上的目录（不管现在是否已判坏）；不走加速入口的访客返回空串 */
function runtimeEdgePrefix(path: string): string {
  if (!path.startsWith('/')) return ''
  const edge = cnRuntimeEdge()
  return edge ? `${edge}${path}` : ''
}

/**
 * 有硬证据说明加速入口对这位访客不可用（失速、吞吐极低、入口脚本在加速入口上加载失败 / 超时）：
 * 本页改走同源、记 2 小时（runtimeEdgeRoute.ts），并通知还挂在加速入口上的请求立刻改道。
 * 「开局前报错」这种不一定是线路问题的，仍用各自的 mark…EdgeFailed（只影响本页）。
 */
export function markRuntimeEdgeBad(kind: RuntimeEdgeKind): void {
  const first = !runtimeEdgeFailed.has(kind)
  runtimeEdgeFailed.add(kind)
  runtimeEdgePersistRead.add(kind)
  if (cnRuntimeEdge()) persistEdgeBad(kind)
  if (first) notifyRuntimeEdgeBad(kind)
}

/** 这一局实际用的 EmulatorJS 根 */
export const ejsBase = (): string => runtimeBase('ejs', EJS_PATH)
/** 当前是否在用大陆加速入口取引擎 */
export const ejsUsingEdge = (): boolean => ejsBase() !== EJS_PATH
/** EmulatorJS 加速入口目录；用于只观察该运行时的预热请求并在硬失速后改道 */
export const ejsEdgePrefix = (): string => runtimeEdgePrefix(EJS_PATH)
export function markEjsEdgeFailed(): void {
  runtimeEdgeFailed.add('ejs')
}

/**
 * EmulatorJS 的文件名没有内容哈希，而 CDN 会缓存一个月。每次改自托管引擎或 loader
 * 都要加一代，让浏览器和边缘不再把旧 JS 与新核心拼在一起。
 */
/*
  2026-10-27：引擎打了「7z Worker 用完即关」「缓存键抽样哈希」两组补丁（patch-emulatorjs.mjs），引擎入口必须换代。
  核心从这一版起按内容版本（ejsCoreVersionsData.ts），这次换代不会再让玩家重下核心。
*/
/*
  2026-11-08：引擎入口改由 EdgeOne（cn.<裸域>/_cn/emulatorjs/）发给大陆访客。部署后头十几分钟的响应带着
  `Vary: Origin` 进了 EdgeOne 缓存（没有清缓存通道），换一代绕开；核心按内容版本，两次都是带 Origin 的 fetch，不受影响。
*/
/*
  2026-11-10：引擎下载器补了三处（20 秒无数据中止、缓存读写时限、核心不回落官方 CDN，见 patch-emulatorjs.mjs 第十节），
  入口必须换代，否则边缘继续发旧的 emulator.min.js。核心按内容版本，不受影响。
*/
/*
  2026-11-12：引擎 exit 不再卸载 /data/saves（patch-emulatorjs.mjs 第十三节）——卸载后排队的 autoPersist
  会把所有游戏的电池存档从 IndexedDB 清空。入口必须换代，否则边缘继续发会清库的旧 emulator.min.js。
*/
/*
  2026-11-13：fbneo-lowmem 也必须保留街机 ZIP（patch-emulatorjs.mjs）；引擎文件名不带哈希，
  所以即使已有 fbneolowmem 代号，也要再换一代让边缘与浏览器取到这次更新。
*/
export const EJS_RUNTIME_GENERATION = '20261208-melondsds-94d9596a-psxrange1-corecompat1-stateglue3-mameglue3-ejsperf1-cnedge1-dlguard3-srmkeep1-fbneozip1-memfsown1-fbneolowmem-1548ccb5'
/*
  2026-11-15：引擎入口（emulator.min.js / css、loader.js、extract7z.js、语言包）也按**内容**取版本，
  和核心一张表（ejsCoreVersionsData.ts，`npm run ejspatch` 会自动重新生成）。
  为什么：以前靠人手换 EJS_RUNTIME_GENERATION，忘了就是「补丁已打、玩家还拿旧引擎」（§2.5），
  换了又让没变的 css / 语言包跟着重下。现在只有字节真变了的文件换 URL。
  表里没有的（本地还没生成）退回全局代号，与旧行为一致。

  EJS_ENGINE_URL_EPOCH：内容没变、但要绕开某个边缘上已缓存坏响应时用（例如 2026-11-08 EdgeOne
  缓存了带 `Vary: Origin` 的副本、又没有清缓存通道）。改它只换引擎入口的 URL，不动核心。
*/
export const EJS_ENGINE_URL_EPOCH = 'e1'
/**
 * 核心字节未变、但要绕过边缘上旧的 Range 响应头缓存时换代。
 * EdgeOne 对核心 URL 缓存一年；只改源站头不会刷新已缓存的弱 ETag / CORS 头。
 */
export const EJS_CORE_URL_EPOCH = 'range1'
export const ejsRuntimeAsset = (name: string): string => {
  const hash = EJS_CORE_VERSIONS[name]
  const version = hash ? `${hash}.${EJS_ENGINE_URL_EPOCH}` : EJS_RUNTIME_GENERATION
  return `${ejsBase()}${name}?v=${encodeURIComponent(version)}`
}

/**
 * 核心文件（`cores/*.data`、`cores/metadata/*.json`）按**内容**取版本（ejsCoreVersionsData.ts）。
 *
 * 引擎（emulator.min.js / css / loader）一改就要换 EJS_RUNTIME_GENERATION；以前核心也跟着这个全局代号，
 * 结果每次换代所有玩家都重下、重解压全部核心（mame-current 37MB → 242MB）。内容版本下只有真变了的核心换 URL。
 * 表里没有的文件（新加核心还没跑生成脚本）退回全局代号，行为与旧版一致；check-emulatorjs 会拦住过期的表。
 */
export const ejsCoreAsset = (relativePath: string): string => {
  const contentVersion = EJS_CORE_VERSIONS[decodeURIComponent(relativePath)]
  const isRangeCore = relativePath.startsWith('cores/') && relativePath.endsWith('-wasm.data')
  const version = contentVersion
    ? `${contentVersion}${isRangeCore ? `.${EJS_CORE_URL_EPOCH}` : ''}`
    : EJS_RUNTIME_GENERATION
  return `${ejsBase()}${relativePath}?v=${encodeURIComponent(version)}`
}

/**
 * 交给 EmulatorJS 的固定资源映射。
 *
 * 核心构建报告原本位于 `cores/reports/<core>.json`。部分隐私保护器会按 URL 中的
 * `/reports/` 直接拦截它（线上实测是 `ERR_BLOCKED_BY_CLIENT`），引擎拿不到报告就会
 * 主动禁用 IndexedDB 核心缓存。轻核心会反复下载，KOF97 用的 FBNeo 更会重复下载并
 * 解压约 8MB 的核心，弱网下每次开局都白等一轮。
 * 映射到内容相同的 `cores/metadata/` 避开误杀；键仍必须是 basename，因为上游
 * `EJS_paths` 正是用下载目标的末段文件名查覆盖地址。
 */
/** 引擎解压 7z 核心用的 Worker 脚本（public/emulatorjs/compression/ 下） */
export const EJS_EXTRACT_7Z_FILE = 'extract7z.js'

export function emulatorJsRuntimePaths(core: string, language?: string): Record<string, string> {
  return {
    /*
      界面语言包也给版本化 URL（loader.js 先查 EJS_paths[语言]）。引擎**等语言包回来才继续起核心**：
      不带 ?v 的 localization/zh.json 只有 5 分钟缓存，隔一会再开游戏就要串行回源一次，
      2026-11-06《铁拳》实测这一步 0.8 秒，占热启动的六分之一。英文不加载语言包，不用给。
    */
    ...(language && /^[a-z]{2}$/.test(language) && language !== 'en'
      ? { [language]: ejsRuntimeAsset(`localization/${language}.json`) }
      : {}),
    'emulator.min.js': ejsRuntimeAsset('emulator.min.js'),
    /*
      loader.js 在 emulator.min.js 的动态导入失败后会固定尝试 emulator.js。
      上游默认把它拼成不存在的 src/emulator.js；映射到同一自托管构建的独立 URL，
      让瞬时断流或某个边缘缓存键上的坏响应还有一次重新取回的机会。
      查询参数必须不同：浏览器会缓存失败的动态 import，同一个 URL 再 import 仍会直接拒绝。
    */
    'emulator.js': `${ejsRuntimeAsset('emulator.min.js')}&fallback=1`,
    'emulator.min.css': ejsRuntimeAsset('emulator.min.css'),
    /*
      核心是 7z 包，引擎首次解压前要先取 compression/extract7z.js（274KB）。它是引擎自己拼的地址、
      不带 ?v，只有短缓存，而且排在核心之后串行下载：2026-11-11 大陆 Firefox《圆桌骑士》这一步 1 秒。
      引擎按末段文件名查 EJS_paths（downloadFile 的 filePaths[basename]），给它版本化地址后
      可长期缓存，也能在点开始时与 ROM 并行预热（ejsStartWarm）。
    */
    [EJS_EXTRACT_7Z_FILE]: ejsRuntimeAsset(`compression/${EJS_EXTRACT_7Z_FILE}`),
    [`${core}-wasm.data`]: ejsCoreAsset(`cores/${encodeURIComponent(core)}-wasm.data`),
    // FBNeo 在不满足 SIMD / WebGL 条件的浏览器会选 legacy；线上 KOF97 实际走的就是这一支。
    // 两个变体必须一起换代，否则边缘仍可能把新引擎和缓存一个月的旧 legacy 核心拼在一起。
    [`${core}-legacy-wasm.data`]: ejsCoreAsset(`cores/${encodeURIComponent(core)}-legacy-wasm.data`),
    [`${core}.json`]: ejsCoreAsset(`cores/metadata/${encodeURIComponent(core)}.json`),
  }
}

/**
 * Ruffle 的版本既进入 URL，也由构建检查和 npm 包互相校验。
 * wasm / glue 文件名不是稳定的内容哈希；带本站补丁时另开版本目录，避免 CDN 把旧核心和修复版混用。
 */
export const RUFFLE_VERSION = '0.7.1-8bitgo.1'
export const RUFFLE_PATH: string = asDir(
  import.meta.env.VITE_RUFFLE_PATH,
  `/ruffle/v${RUFFLE_VERSION}/`,
)
/** 这一局实际用的 Ruffle 目录（大陆访客走 EdgeOne，见上面 runtimeBase） */
export const ruffleBase = (): string => runtimeBase('ruffle', RUFFLE_PATH)
export function markRuffleEdgeFailed(): void {
  runtimeEdgeFailed.add('ruffle')
}

/** AwayFL 官方嵌入包版本；宿主页单独版本化，改动时需换 host-vN。 */
export const AWAYFL_VERSION = '0.1.4'
export const AWAYFL_PATH = `/awayfl/v${AWAYFL_VERSION}/`
export const AWAYFL_HOST_PATH = '/awayfl/host-v2/'

/**
 * js-dos 的 JS、DOSBox 和 DOSBox-X wasm 必须来自同一批产物。
 *
 * 这些文件以前全放在固定的 `/jsdos/`：升级 npm 包或本地补丁后，Cloudflare 与浏览器
 * 最多一小时仍可能各自命中旧文件，最坏会拼成「新 js-dos.js + 旧 wasm」，玩家只看到黑屏。
 * 版本进入 URL 后，旧缓存不会再参与新会话；构建检查还会把上游版本和 npm 包逐字核对。
 *
 * 本站会对 js-dos.js 打补丁，而这些文件是一年 immutable：只要补丁会改变产物，
 * JSDOS_ASSET_VERSION 就必须换代。否则代码已部署，玩家却会继续命中上一份 CDN 缓存。
 */
export const JSDOS_VERSION = '8.5.3'
export const JSDOS_ASSET_VERSION = '8.5.3-8bitgo.21'
/** js-dos 主入口脚本的浏览器 SRI；check-jsdos 会与同版本 runtime.json 的摘要逐字核对。 */
export const JSDOS_SCRIPT_INTEGRITY = 'sha256-jpfoFFEsBFN5ku+t57ZwLHxvc6BF3i9UX0xd3GDv5MY='
export const JSDOS_PATH: string = asDir(
  import.meta.env.VITE_JSDOS_PATH,
  `/jsdos/v${JSDOS_ASSET_VERSION}/`,
)
/** 这一局实际用的 js-dos 目录（大陆访客走 EdgeOne，见上面 runtimeBase） */
export const jsdosBase = (): string => runtimeBase('jsdos', JSDOS_PATH)
export function markJsdosEdgeFailed(): void {
  runtimeEdgeFailed.add('jsdos')
}
/** js-dos 在加速入口上的目录（用于识别预热请求、判坏后改道）；不走加速入口时为空串 */
export const jsdosEdgePrefix = (): string => runtimeEdgePrefix(JSDOS_PATH)

/**
 * J2ME 的大文件（freej2me-web.jar、libmidi.wasm、游戏 JAR）走大陆加速入口时的目录，例如
 * `https://cn.8bitgo.com/_cn/j2me/`；不走就返回空串。run.html 本身仍必须同源，所以这里只给预热与
 * /j2me/edge-sw.js 用，不能拿它去拼 iframe 地址（见 adapters/j2me.ts）。
 */
export function j2meEdgeBase(j2mePath: string): string {
  const base = runtimeBase('j2me', j2mePath)
  return base === j2mePath ? '' : base
}
export function markJ2meEdgeFailed(): void {
  runtimeEdgeFailed.add('j2me')
}

/* ---------------- EmulatorJS：平台别名 → 实际核心文件 ---------------- */

/**
 * EmulatorJS 的 `EJS_core` 接受平台别名，但磁盘上的文件使用真实核心名。
 * 例如 `gb` 会由引擎解析成 `gambatte`；预热发生在 loader.js 之前，不能直接请求
 * `gb-wasm.data`，否则每次悬停都会制造一条 404。构建测试会把这张表逐项与自托管引擎核对。
 */
const EJS_DEFAULT_CORE_BY_ALIAS: Readonly<Record<string, string>> = Object.freeze({
  arcade: 'fbneo',
  gb: 'gambatte',
  gba: 'mgba',
  n64: 'mupen64plus_next',
  // 引擎内建别名仍把 nds 指到停更的 melonds；站点在这一层硬切到自构建新核心。
  nds: 'melondsds',
  melonds: 'melondsds',
  // 历史游戏记录里的 melonds 仍归一到新核心；只有崩溃兜底显式带这个内部键才用旧核心。
  'melonds-compat': 'melonds',
  nes: 'fceumm',
  psx: 'pcsx_rearmed',
  segaMD: 'genesis_plus_gx',
  snes: 'snes9x',
  ws: 'mednafen_wswan',
})

/** 旧 melonDS 只在新核心发生确定的 WASM 崩溃后启用，不能作为历史记录的默认核心。 */
export const NDS_COMPAT_CORE = 'melonds-compat'

/** 仅转换站点会用到的平台别名；后台直接选择的具体核心名原样返回。 */
export function emulatorJsCoreFileFor(core: string): string {
  return EJS_DEFAULT_CORE_BY_ALIAS[core] ?? core
}

/**
 * 引擎默认走 WebGL2 版核心（`<core>-wasm.data`）的核心；其余一律下载 `-legacy-wasm.data`。
 *
 * 引擎的选法（emulator.min.js）：核心报告 `options.defaultWebGL2` 为真、或核心在它的
 * requiresWebGL2 名单（ppsspp / azahar / melondsds）里，才用非 legacy 版。FBNeo、snes9x、
 * mame2003 这些报告里 options 为空的核心**实际下载的是 legacy 版**。预热若照抄
 * `<core>-wasm.data`，悬停时白下 8MB 的 FBNeo，点开后引擎再从头下另一份。
 * `npm run test:arcade-runtime` 会把这张表和 public/emulatorjs/cores/metadata/*.json 逐项核对。
 */
export const EJS_WEBGL2_DEFAULT_CORES: ReadonlySet<string> = new Set([
  'desmume',
  'desmume2015',
  'mame-current',
  'mednafen_psx_hw',
  'melondsds',
  'mupen64plus_next',
  'pcsx_rearmed',
  // 从 pcsx_rearmed 派生，报告照抄 defaultWebGL2（scripts/build-pcsx-lowmem-core.mjs）
  'pcsx_rearmed-lowmem',
  // 引擎 requiresWebGL2 名单（不看报告，强制非 legacy）
  'ppsspp',
  'azahar',
])

/**
 * 只发布了 WebGL2 版（`<core>-wasm.data`）、**没有** `-legacy-wasm.data` 的自建核心。
 * 浏览器建不出 WebGL2 时引擎会去下 legacy 版 → 404 →「Outdated graphics driver」。
 * `npm run test:ejs-cores` 会对着 public/emulatorjs/cores 核对这张表。
 */
export const EJS_WEBGL2_ONLY_CORES: ReadonlySet<string> = new Set(['melondsds'])

/**
 * 判断已经解析成磁盘核心名的核心是否只能用 WebGL2。
 * 这里不能再把核心名翻译一次：NDS 兼容核心解析后叫 `melonds`，而 `melonds` 同时又是
 * 平台别名；二次翻译会误判成 `melondsds`，拒绝本来带 WebGL1 legacy 构建的兼容核心。
 */
export function ejsCoreNeedsWebgl2(core: string): boolean {
  return EJS_WEBGL2_ONLY_CORES.has(core)
}

/**
 * NDS 开局选核心时考虑 WebGL2：新核心没有 legacy 构建，只有 WebGL1 的浏览器改用旧 melonDS
 * （`melonds-compat` → `melonds-legacy-wasm.data`，即时存档单独一档）。旧核心报告必须标成
 * `defaultWebGL2: false`，否则引擎会忽略已有的 legacy 包，仍下载 WebGL2 包并再次失败。
 * 其余情况原样返回。
 */
export function ndsCoreForWebgl2(core: string | null | undefined, hasWebgl2: boolean): string | null {
  if (hasWebgl2) return null
  return emulatorJsCoreForGame('nds', core || 'nds') === 'melondsds' ? NDS_COMPAT_CORE : null
}

/**
 * 引擎在**默认设置**下真正会下载的核心文件名。玩家在引擎菜单里手动改过 WebGL2 开关时
 * 会不同，但那是逐游戏的少数情况；猜错的代价只是一次没用上的预热。
 */
export function emulatorJsCoreDataFile(core: string): string {
  const file = emulatorJsCoreFileFor(core)
  return EJS_WEBGL2_DEFAULT_CORES.has(file) ? `${file}-wasm.data` : `${file}-legacy-wasm.data`
}

/**
 * 游戏表里可能还留着历史值 `nds` / `melonds`，默认仍归一到新版；
 * 旧核心只通过 `melonds-compat` 内部键处理确定的 WASM 崩溃，不能让历史记录直接触发。
 */
/**
 * 平台默认核心在 platformMap 里存的是「平台别名」（`nes` / `segaMD` / `gb` …），
 * 不是 EmulatorJS 真正的核心目录名（`fceumm` / `genesis_plus_gx` / `gambatte` …）。
 * 别名必须过 emulatorJsCoreFileFor 翻译成真名，否则 EJS_core 会被设成 `nes` 这种
 * 不存在的目录名，核心下载 404、开局直接失败，播放器再回落到 jsnes —— 表现就是
 * 「后台选了 EmulatorJS 却自己跳回 jsnes」。prewarm 取核心文件路径时也是这么翻的，
 * 这里不翻就会和预热对不上。
 *
 * ⚠️ 只在「没显式指定核心」或「指定的是别名」时翻译：游戏记录里直接存的真名
 * （`fceumm` / `fbneo` / `mame-current` …）原样返回，避免把已经正确的核心又改坏。
 */
export function emulatorJsCoreForGame(platform: PlatformId, requested?: string | null): string | undefined {
  let core = requested || platformMap[platform]?.core
  if (platform === 'nds' && (core === 'nds' || core === 'melonds')) core = 'melondsds'
  return emulatorJsCoreFileFor(core ?? '') || undefined
}

/** FreeJ2ME 资源路径。**没配置就是空** —— 空 = 该引擎 available() 为 false，解析阶段直接跳过 */
export const J2ME_PATH: string = asDir(import.meta.env.VITE_J2ME_PATH)

/** webretro 资源路径。同上，没配置就当它不存在 */
export const WEBRETRO_PATH: string = asDir(import.meta.env.VITE_WEBRETRO_PATH)

/**
 * Play!（PS2）的自托管目录，里面要有 `Play.js` 和 `Play.wasm`。
 *
 * 运行时从 Play! 官方 Web 部署获取后连同校验信息提交在 public/play/，生产构建用
 * scripts/check-play.mjs 防止只部署 JS 或只部署 wasm。这里仍不设默认值：构建期开关
 * 缺失时应让 PS2 明确显示未部署，而不是让玩家点进去才遇到 404。
 */
export const PLAY_PATH: string = asDir(import.meta.env.VITE_PLAY_PATH)
/** Play! JS/WASM 不带文件哈希；换核心时必须换 URL，避免边缘节点把新旧两件套拼起来。 */
export const PLAY_RUNTIME_GENERATION = '20261026-system2x6-v1'

let playWasmEdgeFailed = false

/** 大陆主站只把 WASM 请求送到 EdgeOne；Play.js 仍同源以满足 pthread Worker 的同源要求。 */
export function playWasmUsingEdge(): boolean {
  return fileUsesCnEdgePlayWasm()
}

function fileUsesCnEdgePlayWasm(): boolean {
  return !playWasmEdgeFailed && !hotfixFlags().runtimeOrigin && PLAY_PATH.startsWith('/') && Boolean(cnEdgeApiBase())
}

export function markPlayWasmEdgeFailed(): void {
  playWasmEdgeFailed = true
}

export function playRuntimeAsset(file: 'Play.js' | 'Play.wasm', { sameOrigin = false }: { sameOrigin?: boolean } = {}): string {
  // Cloudflare 可按配置忽略 query string，所以代次必须落在实际路径而不只是 ?v 参数里。
  const edge = file === 'Play.wasm' && !sameOrigin && fileUsesCnEdgePlayWasm() ? cnEdgeApiBase() : ''
  return `${edge}${PLAY_PATH}${PLAY_RUNTIME_GENERATION}/${file}`
}

/**
 * PPSSPP 浏览器核心必须使用本站打过 Range 补丁的构建，不能退回上游网页壳：
 * 上游只会把整份 ISO 挂进 WORKERFS，大游戏会在启动前完整下载并复制进内存。
 * 不设默认值是刻意的——二进制没部署时让平台明确显示不可运行，绝不在线上白屏。
 */
export const PPSSPP_VERSION = '0dbfaca'
export const PPSSPP_PATH: string = asDir(import.meta.env.VITE_PPSSPP_PATH)
/**
 * Cloudflare 对这组静态文件的缓存键会忽略查询串，所以 PPSSPP 不能靠 `?r=` 换代。
 * 桥、Wasm 或 data 任一项变化都发布到新的实体目录，保证边缘不会拼出两代运行时。
 */
/*
  2026-11-09 v17：只改桥（host.js），大陆访客的 PPSSPPSDL.wasm / .data 走 EdgeOne（见 ppssppFrameUrl），
  Wasm / data / JS 与 v16 逐字节相同。生成脚本 scripts/refresh-ppsspp-edge-v17.mjs。
  2026-11-10 v18：只换 JS 读盘层，同步 Range 读遇到 status 0 就地退避重试（海外玩家开局后断流整局失败）。
  Wasm / data 与 v17 逐字节相同。生成脚本 scripts/refresh-ppsspp-retry-v18.mjs。
  2026-11-10 v19：超时后的重试把时限翻倍（30 → 60 → 120 秒），慢线路的 2MB 分片能读完。生成脚本 refresh-ppsspp-retry-v19.mjs。
  2026-11-15 v20：现场发现实际 canvas 可随视口扩到 1533×777，且 3G 高延迟设备仍选高性能档；慢网现限制真实绘图缓冲到 480×272，并采集 worker 错误栈。
  2026-11-15 v21：QQ Browser 固定为 480×272 稳定档，运行时崩溃时先等待 IDBFS 冲刷存档（最多 1.5 秒）。
  2026-11-15 v22：移动/弱网/低配设备使用 480×272，普通设备 640×360，明确高配桌面设备最高 720×408。
  2026-11-17 v23：PSP 远程盘 Range 请求在当前线路断流时依次切换已验证的备用 ROM 域名。
  2026-11-28 v29：无测速 API 时先关闭投机预读，真实吞吐低于 1 Mbps 后仅保留一个滚动块；首个实测前 Range 至少留 90 秒，避免 pthread 的虚高 4G 估值反复截断弱网首块。
  2026-11-28 v30：移动浏览器明确打开 PPSSPP 触控键、关闭闲置自动隐藏并设置竖屏布局；手机开局最多一条预读、慢速实测后保持单路，首块与低速分片至少允许 120 秒。
  2026-11-28 v33：Chromium 的 DedicatedWorker 没有 SharedWorker 构造器，而且 BroadcastChannel 不能传 pthread 的 SharedArrayBuffer；页面 Broker 通过 Emscripten load 消息给每个 pthread 分发独立 MessagePort，合并同一 Range。
  2026-12-07 v34：Safari 在 WebGL context 丢失/恢复时可能让 getParameter(VIEWPORT) 返回 null；尺寸探测跳过空值，避免游戏运行中被 resize 回调崩溃。
  2026-12-18 v35：即时槽跟踪原生写入，记忆棒保留其它标签页的更新。
  2027-01-02 v38：远程流式改用 HOST 读盘时序，等网络时游戏照常运行；读盘代理按实测吞吐在多条线路间切换和对冲。
  2027-01-02 v39：前两条线路都慢时继续试第三条，并记住输掉的慢线路。
  2027-01-02 v40：核心脚本加超时、换线重试和 SHA-256 校验（vendor/ppsspp/core-script-loader.js）。
  2027-01-02 v41：读盘代理加热点清单（src/data/pspHotBlocks.ts）和本地盘块缓存。
  2027-01-02 v42：资源包拆开，开机只下 2.4MB；字体 / VFPU 表后台取，核心打开时没到就等（vendor/ppsspp/late-assets.js）。
  2027-01-02 v43：重编核心。按 256KB 要数据、急用的先给；下载在文件系统锁外完成，打开 / 关闭文件不再等网络。
  2027-01-02 v44：后台下载卡在首包时不再堵住正式读盘（浏览器 HTTP 缓存同址排队）；加载模块 / 字体只让发起的线程等。
  2027-01-02 v45：桥接收 PSP 系统语言，跟随所选 ROM（src/emulator/pspLanguage.ts）；核心文件与 v44 相同。
*/
export const PPSSPP_RUNTIME_GENERATION = 'v45'
/** PPSSPP 核心胶水、Wasm、data 与桥同代原子发布，防止弱网重试时混用不同读盘实现。 */
export const PPSSPP_CORE_ASSET_GENERATION = 'v45'
export const PPSSPP_RUNTIME_PATH: string = PPSSPP_PATH
  ? asDir(`${PPSSPP_PATH}${PPSSPP_RUNTIME_GENERATION}`)
  : ''
export const PPSSPP_CORE_ASSET_PATH: string = PPSSPP_PATH
  ? asDir(`${PPSSPP_PATH}${PPSSPP_CORE_ASSET_GENERATION}`)
  : ''

/**
 * PPSSPP 的 HTML 入口不是内容寻址文件：它只是很小的启动壳，却会决定后续桥接脚本怎样
 * 接收父页消息。曾有浏览器在部署窗口把一个错误响应缓存到版本目录的 index.html；目录
 * 后来补齐后，`immutable` 仍会让该浏览器持续在 iframe 中显示 ERR_BLOCKED_BY_RESPONSE。
 *
 * Cloudflare 对这套运行时忽略查询串，因此核心数据仍复用同一份边缘缓存；这里的查询参数
 * 只用于让浏览器放弃旧的“入口 HTML”缓存。改动入口协议时递增它，不能拿来改 Wasm/data。
 */
export const PPSSPP_FRAME_REVISION = '6'
/*
  大陆访客在 iframe 地址上加 `edge=cn`：桥据此把两份大文件（PPSSPPSDL.wasm 18MB、PPSSPPSDL.data br 后 9MB）
  改从 EdgeOne 取，取不到当场回同源（public/ppsspp/.../v17/host.js）。入口、胶水 JS、各类 Worker 必须同源，
  所以只有这两份能挪；跨源隔离页里的跨源 fetch 靠 /_cn 的 ACAO + CORP cross-origin 放行。
*/
const ppssppEdgeBase = (): string => (PPSSPP_CORE_ASSET_PATH ? runtimeBase('ppsspp', PPSSPP_CORE_ASSET_PATH) : '')
export const ppssppUsingEdge = (): boolean => Boolean(PPSSPP_CORE_ASSET_PATH) && ppssppEdgeBase() !== PPSSPP_CORE_ASSET_PATH
/** PSP 核心资源地址；只有 wasm / data 会给大陆访客换成加速入口，和桥的判断一致 */
export const ppssppAsset = (name: string): string =>
  (name === 'PPSSPPSDL.wasm' || name === 'PPSSPPSDL.data') && ppssppUsingEdge()
    ? `${ppssppEdgeBase()}${name}`
    : `${PPSSPP_CORE_ASSET_PATH}${name}`
export const ppssppFrameUrl = (): string =>
  `${PPSSPP_RUNTIME_PATH}index.html?embed=1&frame=${encodeURIComponent(PPSSPP_FRAME_REVISION)}${ppssppUsingEdge() ? '&edge=cn' : ''}`

/**
 * wasm-dolphin 随仓库发布在版本目录里。目录名就是接入时锁定的上游提交短 SHA：
 * 运行时文件互相用相对路径 import，升级时必须整目录换代，不能让边缘缓存拼出新旧混合物。
 */
export const DOLPHIN_VERSION = '7e38409'
/** 代码仍锁定同一上游提交；r2 是本站 Range Worker 修复的不可变静态资源代次。 */
export const DOLPHIN_RUNTIME_REVISION = 'r2'
const DOLPHIN_BASE_PATH = asDir(import.meta.env.VITE_DOLPHIN_PATH, `/dolphin/v${DOLPHIN_VERSION}`)
export const DOLPHIN_PATH: string = asDir(`${DOLPHIN_BASE_PATH}${DOLPHIN_RUNTIME_REVISION}`)

/** 云联机服务器地址。空 = 云联机整块功能隐藏 */
export const CLOUDGAME_URL: string = (import.meta.env.VITE_CLOUDGAME_URL || '').replace(/\/+$/, '')
export const CLOUDGAME_ZONE: string = import.meta.env.VITE_CLOUDGAME_ZONE || ''

/* ---------------- webretro：平台 → 核心 ---------------- */

const WEBRETRO_PLATFORM_CORES: Partial<Record<PlatformId, string>> = {
  nds: 'melonds',
  n64: 'mupen64plus_next',
  psx: 'mednafen_psx_hw',
  nes: 'nestopia',
  snes: 'snes9x',
  gba: 'mgba',
  gb: 'mgba',
  segaMD: 'genesis_plus_gx',
  ws: 'mednafen_wswan',
}

/**
 * 实际交给 webretro 跑的平台。
 *
 * 上面保留了可用核心映射，但当前集合是空的。NDS 硬切 melonDS DS 之前曾在这里放开，
 * 现在不再参与自动选路。其余平台也不能随手放开：
 * **联机（netplay）是 EmulatorJS 独有的**（房主浏览器跑游戏、画面经 WebRTC 推给访客）。
 * webretro 没有这套东西。把 NES / SNES / GBA 这些平台改判给 webretro，
 * 等于悄无声息地把它们的联机功能关掉。
 *
 * 想放开某个平台，先确认该平台的联机不重要，再把 id 加进这个集合。
 */
// NDS 已硬切到 EmulatorJS 的 melonDS DS；保留适配器代码，但不再让它参与自动选路。
const WEBRETRO_ENABLED = new Set<PlatformId>()

export const webretroCoreFor = (platform: PlatformId): string | undefined =>
  WEBRETRO_ENABLED.has(platform) ? WEBRETRO_PLATFORM_CORES[platform] : undefined

/** 核心名 → 展示名，跟 webretro 的 coreNames 保持一致 */
export const WEBRETRO_CORE_LABELS: Record<string, string> = {
  melonds: 'melonDS',
  melondsds: 'melonDS DS',
  mupen64plus_next: 'Mupen64Plus-Next',
  mednafen_psx_hw: 'Beetle PSX HW',
  nestopia: 'Nestopia UE',
  snes9x: 'Snes9x',
  mgba: 'mGBA',
  genesis_plus_gx: 'Genesis Plus GX',
  mednafen_wswan: 'Beetle WonderSwan',
}

/* ---------------- 云联机：平台 → 核心 ---------------- */

export const CLOUD_PLATFORM_CORES: Partial<Record<PlatformId, string>> = {
  nes: 'nestopia',
  snes: 'snes9x',
  gba: 'mgba',
  gb: 'mgba',
  n64: 'mupen64plus_next',
  psx: 'pcsx_rearmed',
  arcade: 'fbneo',
  dos: 'dosbox_pure',
  segaMD: 'genesis_plus_gx',
}

/* ---------------- 光盘平台 ---------------- */

/**
 * 「ROM」其实是一整张盘的平台。
 *
 * 和卡带机的区别不是类型学上的，是**数量级**上的：卡带机 ROM 是几 KB 到几十 MB，
 * 一张 PS1 盘压成 .chd 也有几百 MB，PS2 的 DVD 是几 GB。差三个数量级之后，
 * 「先整个下下来再交给引擎」这件事从无所谓变成了会把手机标签页搞崩，
 * 所以这些平台走单独的一条加载路径（见 adapters/emulatorjs.ts 的 prepareRemoteDiscRom）。
 *
 * ⚠️ 加平台之前先想清楚：进了这个集合，ROM 就不再由引擎自己流式下载，
 * 而是先落成一个 Blob。收益是能缓存、能提前知道体积；代价是引擎失去了边下边解压的机会。
 * 只有几百 MB 以上的平台才值得这么换。
 */
export const DISC_PLATFORMS = new Set<PlatformId>(['psx', 'ps2'])

export const isDiscPlatform = (platform: string): boolean => DISC_PLATFORMS.has(platform as PlatformId)

/**
 * 「ROM 由我们自己下，不交给引擎的 XHR」的平台。
 *
 * 光盘平台全在里面（上面那段说明就是为它们写的），另外多一个 **NDS** ——
 * 它是唯一一个「卡带机」却值得这么做的平台，理由是数量级：GBA 的卡最大 32MB，
 * 而 NDS 的卡到 512MB，常见的大作（宝可梦黑白、雷顿教授）就是 128～256MB。
 * 那段「几十 MB 无所谓」的判断对 GBA 成立，对 NDS 不成立。
 *
 * 交给引擎自己下的三笔代价，在 NDS 上都是真金白银：
 *   1. **下完就扔** —— romCache 覆盖不到引擎内部的 XHR（见 romCache.ts），
 *      第二次进同一款游戏还要再下 128MB。romCache.ts 的文件头点名说要解决
 *      「PSX / NDS 每次进游戏都重下几百 MB」，但这条路一直没接上 NDS。
 *   2. **断了不能续** —— 引擎是一条 XHR 到底，128MB 下到 90% 掉线就从头再来；
 *      我们自己那条是 8MB 一片、每片三次重试，完整片还会暂存在独立 IndexedDB，
 *      刷新页面后按 romv 内容版本只补缺片（见 loadProgress / downloadResume）。
 *   3. **开局前不知道要下多少** —— 接管之后 Content-Length 第一帧就有，
 *      播放器那行「本局需下载 XXX」才出得来。
 *
 * ⚠️ 那段说明里写的代价（「引擎失去了边下边解压的机会」）对这里几乎不成立：
 * EmulatorJS 自己也是**整份下完**再写进虚拟文件系统的，压缩包同样是下完才解。
 * 真实差别只在峰值内存，而我们走的是 Blob（大 Blob 浏览器会落盘），
 * 比它那一整块 ArrayBuffer 还省。
 *
 * ⚠️ 再加平台之前先问一句：这个平台的 ROM 上限是不是真的到了几百 MB。
 * 红白机 / GBA 这些几 MB 的进来只有坏处 —— 多一次 Blob 拷贝，缓存收益微乎其微。
 */
export const SELF_DOWNLOAD_PLATFORMS = new Set<PlatformId>([...DISC_PLATFORMS, 'nds'])

export const isSelfDownloadPlatform = (platform: string): boolean =>
  SELF_DOWNLOAD_PLATFORMS.has(platform as PlatformId)

/**
 * 旧式直链里仍有几十到数百 MB 的文件；只让这些格式在有内容版本时接入续传下载。
 * 小卡带继续交给引擎的单次 XHR，避免为几百 KB 多造一层 Blob 和 IndexedDB 事务。
 */
export function isLargeDirectEjsRom(platform: string, url: string): boolean {
  const name = url.split(/[?#]/)[0].toLowerCase()
  if (platform === 'n64') return /\.(?:z64|n64|v64|zip)$/.test(name)
  if (platform === 'segaCD') return /\.(?:chd|iso|bin|zip)$/.test(name)
  if (platform === 'pce') return /\.(?:chd|zip)$/.test(name)
  if (platform === 'amiga') return /\.hdf$/.test(name)
  return false
}

/* ---------------- 页面用的几个判断 ---------------- */

/**
 * EmulatorJS 覆盖面最广：把所有配了 core 的平台的扩展名收进来。
 * 放在这里而不是适配器里，是因为「这个格式该不该给 EmulatorJS」属于解析阶段的问题，
 * 解析阶段不需要引擎本体。
 */
export const EJS_EXTS: string[] = [
  ...new Set(
    Object.values(platformMap)
      .filter((p) => p.core)
      .flatMap((p) => p.romExtensions ?? []),
  ),
].map((e) => e.replace(/^\./, '').toLowerCase())

/** 该平台能否 P2P 联机：需要 EmulatorJS 能跑（即配了 core）且信令已配置 */
export function p2pPlayable(platform: string): boolean {
  return Boolean(NETPLAY_URL) && Boolean(platformMap[platform as keyof typeof platformMap]?.core)
}

/** 该平台能否云联机：服务器地址配了、且平台有对应核心 */
export function cloudPlayable(platform: PlatformId): boolean {
  return Boolean(CLOUDGAME_URL) && Boolean(CLOUD_PLATFORM_CORES[platform])
}
