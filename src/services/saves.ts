/**
 * 存档：一套接口，两种去处。
 *
 *   已登录  → 云端（服务器上的 saves 表）。**存档跟着账号走**，换电脑、换浏览器都还在。
 *   没登录  → 浏览器里（IndexedDB）。够用，但浏览器清理站点数据时会一起没掉，
 *             所以界面上要提示，并且随时可以导出成文件自己保管。
 *
 * 两种引擎的存档格式完全不同，用 runtime 分开存、互不覆盖：
 *   emulatorjs  内存快照 —— 精确到某一帧
 *   jsdos       DOS 文件系统的变更包 —— 玩家得先在游戏里存盘
 *   html5       接入存档桥的网页游戏自己的存档包（当前是 PvZ ZIP）
 *
 * js-dos 的 fsChanges.pull/push/delete 三个钩子的签名正好和这里对得上，
 * 所以 DOS 那边是「玩家点存档 → 直接落到这里」，不需要中间层。
 */
import { apiBase, apiEnabled, getToken, TOKEN_CHANGED_EVENT } from './api'
import { idbDelete, idbGet, idbKeys, idbMark, idbPut } from '@/lib/idb'
import {
  decodeSaveArchive,
  encodeSaveArchive,
  type SaveArchiveCoordinate,
  type SaveArchiveDetails,
} from '@/emulator/saveEnvelope'
// 落点偏好单独一个无依赖的模块，好在 node 侧直接测；这里透传出去，调用方不用多认一个文件
import { getSaveTarget, setSaveTarget, type SaveTarget } from './saveTarget'
import { RequestTimeoutError, withRequestTimeout } from './requestTimeout'
export { getSaveTarget, setSaveTarget, type SaveTarget }

/** 存档属于哪个引擎。格式不通用，所以必须分开存 */
export type SaveRuntime = 'emulatorjs' | 'jsdos' | 'cloudgame' | 'jsnes' | 'ruffle' | 'webretro' | 'j2me' | 'html5' | 'ppsspp' | 'dolphin'

/** 存档存在哪儿 */
export type SaveWhere = 'cloud' | 'local'

/**
 * 这一次实际该往哪儿存。
 *
 * 没选过、或者选了云端但现在没登录（退出登录 / 令牌过期）→ 回落到本地。
 * **绝不**反过来把没选过的人默认成云端。
 */
export function effectiveSaveTarget(): Exclude<SaveTarget, 'download'> {
  const picked = getSaveTarget()
  if (picked === 'cloud' && cloudSavesEnabled()) return 'cloud'
  return 'local'
}

/**
 * 合法的存档引擎名，和服务端 routes/saves.js 的 RUNTIMES 一字不差。
 *
 * ⚠️ RuntimeId 比这个宽：play 还没有统一存档格式，liveview 看别人直播也没有自己的状态。
 * HTML5 虽然在白名单里，但只有页面主动接入存档桥才会上报能力；普通第三方页面不会触发写入。
 */
const SAVE_RUNTIMES: ReadonlySet<string> = new Set([
  'emulatorjs',
  'jsdos',
  'cloudgame',
  'jsnes',
  'ruffle',
  'webretro',
  'j2me',
  'html5',
  'ppsspp',
  'dolphin',
])

/** 把 RuntimeId 之类的字符串收窄成存档引擎名；不是存档引擎就返回 null */
export function asSaveRuntime(id: string | null | undefined): SaveRuntime | null {
  return id && SAVE_RUNTIMES.has(id) ? (id as SaveRuntime) : null
}

export interface SaveMeta {
  runtime: SaveRuntime
  gameSlug: string
  slot: number
  size: number
  updatedAt: number
  where: SaveWhere
  revision?: string
}

/** 后端配的上限是 4MB；这里先在前端拦一道，省得白传一趟 */
export const MAX_SAVE_BYTES = 4 * 1024 * 1024
/** PSP 的即时状态包含整台掌机内存，浏览器本地允许更大；云端仍守 4MB 的账号配额。 */
export const MAX_LOCAL_PSP_SAVE_BYTES = 96 * 1024 * 1024
/** melonDS 的 NDS 即时状态包含整机内存；本地需要高于云端单档限制，才能正常保存并读回。 */
export const MAX_LOCAL_EMULATORJS_SAVE_BYTES = 64 * 1024 * 1024
/** DOS 文件差异、Sockdrive 扇区或 Windows 游戏目录差异可能超过普通存档的 4MB。 */
export const MAX_LOCAL_JSDOS_SAVE_BYTES = 64 * 1024 * 1024
/** Dolphin 会把整台 GC / Wii 的内存与设备状态写进去；本地要容得下，云端仍守 4MB。 */
export const MAX_LOCAL_DOLPHIN_SAVE_BYTES = 256 * 1024 * 1024

/** 云端半开连接不能让玩家一直卡在保存 / 读档状态；大存档给弱网留更长传输窗口。 */
const CLOUD_READ_TIMEOUT_MS = 30_000
const CLOUD_WRITE_TIMEOUT_MS = 45_000
const CLOUD_META_TIMEOUT_MS = 12_000
const CLOUD_LIST_TIMEOUT_MS = 15_000
/** 自动开局读取只等短窗口，网络不可用时先玩；存档同步不该挡住游戏启动。 */
const CLOUD_BOOT_READ_TIMEOUT_MS = 6_000

/** 复用全站请求时限实现，并把底层英文超时错误翻成云存档界面能直接显示的提示。 */
function withCloudRequestTimeout<T>(
  timeoutMs: number,
  operation: (signal: AbortSignal) => Promise<T>,
  parent?: AbortSignal,
): Promise<T> {
  return withRequestTimeout(timeoutMs, parent, operation).catch((error: unknown) => {
    if (error instanceof RequestTimeoutError) {
      const localized = new Error('云存档请求超时，请检查网络后重试')
      localized.name = 'TimeoutError'
      throw localized
    }
    throw error
  })
}

/**
 * 导入和本地落盘必须共用同一条上限，不能出现“文件选择时能读进内存、真正保存才报太大”。
 * 云端仍统一由 MAX_SAVE_BYTES 限制；这里描述的是浏览器安全能承受的原始状态大小。
 */
export function localSaveByteLimit(runtime: SaveRuntime): number {
  if (runtime === 'dolphin') return MAX_LOCAL_DOLPHIN_SAVE_BYTES
  if (runtime === 'ppsspp') return MAX_LOCAL_PSP_SAVE_BYTES
  if (runtime === 'jsdos') return MAX_LOCAL_JSDOS_SAVE_BYTES
  if (runtime === 'emulatorjs') return MAX_LOCAL_EMULATORJS_SAVE_BYTES
  return MAX_SAVE_BYTES
}

/**
 * 能不能用云存档。
 * 两个条件缺一不可：配了后端 + 当前已登录 —— 云存档是跟着账号的，游客没有。
 */
export function cloudSavesEnabled(): boolean {
  return apiEnabled() && Boolean(getToken())
}

/**
 * 本地存档的 key。带上引擎名，免得同一个游戏的 DOS 变更包和内存快照互相覆盖。
 * 云端不用这个 —— 它按 (user_id, runtime, game_slug, slot) 做主键。
 */
function localKey(runtime: SaveRuntime, gameSlug: string, slot: number): string {
  return `${runtime}:${gameSlug}:${slot}`
}

function parseLocalKey(key: string): SaveArchiveCoordinate | null {
  const first = key.indexOf(':')
  const last = key.lastIndexOf(':')
  if (first <= 0 || last <= first) return null
  const runtime = asSaveRuntime(key.slice(0, first))
  const slot = Number(key.slice(last + 1))
  if (!runtime || !Number.isInteger(slot) || slot < 0 || slot > 9) return null
  return { runtime, gameSlug: key.slice(first + 1, last), slot }
}

function cloudUrl(runtime: SaveRuntime, gameSlug: string, slot: number, suffix = ''): string {
  return `${apiBase()}/api/saves/${runtime}/${encodeURIComponent(gameSlug)}${suffix}?slot=${slot}`
}

function authHeaders(): Record<string, string> {
  const token = getToken()
  return token ? { Authorization: `Bearer ${token}` } : {}
}

/**
 * JWT 的 uid 只拿来给浏览器本地的待同步档分账号，不当鉴权依据；真正身份仍由服务端验签。
 * 这里宁可解析失败后停掉自动补传，也不能猜错账号，把上一位用户的进度传给下一位。
 */
function currentCloudOwner(): string | null {
  const token = getToken()
  const payload = token.split('.')[1]
  if (!payload || typeof atob !== 'function') return null
  try {
    const padded = payload.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(payload.length / 4) * 4, '=')
    const uid = (JSON.parse(atob(padded)) as { uid?: unknown }).uid
    return typeof uid === 'string' && uid ? uid : null
  } catch {
    return null
  }
}

/** 给模拟器自动存档链使用：避免账号在一局运行中切换后串用另一账号的云端基线。 */
export function cloudSaveOwnerId(): string | null {
  return currentCloudOwner()
}

/** 异步请求跨过账号切换时必须停下，不能用新账号令牌续写旧账号发起的存档操作。 */
function assertCloudOwner(owner: string | null | undefined): asserts owner is string {
  if (!owner || currentCloudOwner() !== owner) throw new Error('cloud account changed during save request')
}

/** 只供本机缓存分账号；不是凭证，外部页面不应拿到原始 uid 或令牌。 */
export function cloudSaveOwnerTag(owner: string | null | undefined): string | null {
  if (!owner) return null
  let h = 0x811c9dc5
  for (let i = 0; i < owner.length; i++) {
    h ^= owner.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return `a${(h >>> 0).toString(36)}-${owner.length.toString(36)}`
}

/** 交给受管理 HTML5 游戏页的账号标签：仅用于隔离「上次同步的指纹」。 */
export function cloudSaveAccountTag(): string | null {
  return cloudSaveOwnerTag(currentCloudOwner())
}

/** 云端待同步档只对原账号可见；普通“只存本地”的档仍然属于这台浏览器。 */
function localVisibleToCurrentAccount(entry: Awaited<ReturnType<typeof idbGet>>): boolean {
  if (!entry) return false
  if (!entry.dirty || !entry.cloudOwner) return true
  return entry.cloudOwner === currentCloudOwner()
}

const NO_CLOUD_REVISION = 'none'
const LEGACY_CLOUD_REVISION = 'legacy'
const cloudRevisions = new Map<string, string>()
const revisionKey = (key: string, owner: string): string => `${owner}\u0000${key}`

function headerOf(res: Response, name: string): string {
  try {
    return res.headers?.get(name)?.trim() || ''
  } catch {
    return ''
  }
}

function rememberCloudRevision(key: string, revision: string | null | undefined, owner: string): string {
  const next = revision?.trim() || LEGACY_CLOUD_REVISION
  cloudRevisions.set(revisionKey(key, owner), next)
  return next
}

/**
 * 第一次写某格前只取元信息；之后靠服务端乐观锁判“这期间是否被另一台设备改过”。
 *
 * ⚠️ `adopted` 表示这台浏览器此前**不知道**云端是哪一版，revision 是刚从服务器现取的。
 * 拿它当 parent 写入，服务端的 409 永远不会触发 —— 等于无条件覆盖。所以只有玩家明确点了
 * 「保存到云端」的手动写入才允许这样用；自动同步 / 待同步补传见到云端已有存档就必须按冲突处理。
 */
async function ensureCloudRevision(
  key: string,
  runtime: SaveRuntime,
  gameSlug: string,
  slot: number,
  owner: string,
  hint?: string,
): Promise<{ revision: string; adopted: boolean }> {
  assertCloudOwner(owner)
  const cacheKey = revisionKey(key, owner)
  const known = cloudRevisions.get(cacheKey) || hint
  if (known) {
    cloudRevisions.set(cacheKey, known)
    return { revision: known, adopted: false }
  }
  const result = await withCloudRequestTimeout(CLOUD_META_TIMEOUT_MS, async (signal) => {
    assertCloudOwner(owner)
    const res = await fetch(cloudUrl(runtime, gameSlug, slot, '/meta'), {
      headers: authHeaders(),
      cache: 'no-store',
      signal,
    })
    assertCloudOwner(owner)
    if (res.status === 204 || res.status === 404) return { revision: NO_CLOUD_REVISION, adopted: false }
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const meta = await res.json().catch(() => ({})) as { revision?: string }
    assertCloudOwner(owner)
    // 只是观察到的云端版本，不代表这台浏览器同步过它；不能写进 cloudRevisions。
    const revision = meta.revision?.trim() || headerOf(res, 'x-save-revision') || LEGACY_CLOUD_REVISION
    return { revision, adopted: true }
  })
  assertCloudOwner(owner)
  if (!result.adopted) {
    cloudRevisions.set(cacheKey, NO_CLOUD_REVISION)
    return result
  }
  // 只是观察到的云端版本，不代表这台浏览器同步过它；不写进 cloudRevisions，
  // 否则下一次自动写入会把它当成「已知基线」而绕过冲突检查。
  return result
}

async function decodeCloudResponse(
  res: Response,
  coordinate: SaveArchiveCoordinate,
  owner: string,
): Promise<{ data: Uint8Array; archive: Uint8Array; updatedAt: number; revision: string; format?: string }> {
  const archive = new Uint8Array(await res.arrayBuffer())
  assertCloudOwner(owner)
  const decoded = await decodeSaveArchive(archive, coordinate)
  assertCloudOwner(owner)
  const key = localKey(coordinate.runtime as SaveRuntime, coordinate.gameSlug, coordinate.slot)
  const revision = rememberCloudRevision(key, headerOf(res, 'x-save-revision'), owner)
  const stamp = Number(headerOf(res, 'x-save-updated-at') || 0)
  return { data: decoded.payload, archive, updatedAt: stamp || Date.now(), revision, format: decoded.header?.format }
}

/**
 * 读云端那一格，并且把「确实没有」和「没读到」分开：
 *   - `null`：云端确认没有这一格（404 / 204）。之后的 pushSave 以「必须还是空的」为前提写入，
 *     期间别的设备先写了就会收到 409，而不是被静默覆盖；
 *   - 抛错：网络断了、5xx、令牌失效……调用方**不能**当成「没有」，否则会拿本地旧档盖掉云端。
 * 读到时同样记下 revision，后续写入都是带条件的。电池存档同步（emulator/batterySync.ts）用它。
 */
export async function fetchCloudSaveStrict(
  runtime: SaveRuntime,
  gameSlug: string,
  slot: number,
  signal?: AbortSignal,
  timeoutMs = CLOUD_READ_TIMEOUT_MS,
): Promise<{ data: Uint8Array; revision: string; updatedAt: number; format?: string } | null> {
  if (!cloudSavesEnabled()) throw new Error('not signed in')
  const owner = currentCloudOwner()
  assertCloudOwner(owner)
  return withCloudRequestTimeout(timeoutMs, async (deadlineSignal) => {
    assertCloudOwner(owner)
    const res = await fetch(cloudUrl(runtime, gameSlug, slot), {
      headers: authHeaders(),
      cache: 'no-store',
      signal: deadlineSignal,
    })
    assertCloudOwner(owner)
    const key = localKey(runtime, gameSlug, slot)
    if (res.status === 404 || res.status === 204) {
      cloudRevisions.set(revisionKey(key, owner), NO_CLOUD_REVISION)
      return null
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const got = await decodeCloudResponse(res, { runtime, gameSlug, slot }, owner)
    assertCloudOwner(owner)
    if (!got.data.length) {
      cloudRevisions.set(revisionKey(key, owner), NO_CLOUD_REVISION)
      return null
    }
    return { data: got.data, revision: got.revision, updatedAt: got.updatedAt, format: got.format }
  }, signal)
}

export interface PulledSave {
  data: Uint8Array
  where: SaveWhere
  updatedAt: number
  /** 云端响应的原始容器；个人页下载要保留文件头，模拟器加载只使用 data。 */
  archive?: Uint8Array
  revision?: string
  /** 这份是本地的、而且还没同步到云端 —— 界面上值得提一句 */
  pending?: boolean
}

/**
 * 读存档。
 *
 * 顺序很讲究，改之前先看这段：
 *
 *   1. 本地那份**带待同步标记**时，它赢。这份是玩家上次玩到的进度，
 *      而云端因为断网 / 超配额 / 令牌过期没收到，云端那份必然更旧。
 *      ⚠️ 以前这里是无条件先问云端 —— 结果是断网存过一次的玩家，
 *      下次进来读到的是旧的云存档，再存一次就把本地那份更新的也覆盖了，
 *      进度真的没了。这是这个文件里最贵的一个 bug，别把顺序改回去。
 *   2. 否则问云端。换台电脑、换个浏览器要能接着玩，就靠这一步。
 *   3. 云端没有（404）或者连不上，退回本地。网络抖一下不该让玩家看到「存档不见了」。
 *
 * 为什么用标记而不是比 updatedAt：本地时间戳来自玩家自己的机器，
 * 时钟差几小时的机器很常见，比出来的结果可能正好是反的。
 */
export async function pullSave(runtime: SaveRuntime, gameSlug: string, slot = 0): Promise<PulledSave | null> {
  const local = await idbGet(localKey(runtime, gameSlug, slot))
  const visibleLocal = localVisibleToCurrentAccount(local) ? local : null

  if (visibleLocal?.dirty) {
    return { data: visibleLocal.data, where: 'local', updatedAt: visibleLocal.updatedAt, pending: true }
  }

  /**
   * 明确选了「只存本地」的人，读档也要先读本地。
   *
   * ⚠️ 这一条是配合落点选择加的，不加会**静默丢进度**：选了本地之后存下来的那份
   * 不带 dirty 标记（它本来就没打算上云），于是下面那段会照旧去问云端，
   * 把一份**更旧的**云端存档读回来 —— 玩家明明刚存过，回来却退回了上次上云的进度。
   *
   * 没选过、或者选的是云端，仍然走「云端优先」：那才是换台电脑接着玩的前提。
   */
  if (getSaveTarget() === 'local' && visibleLocal) {
    return { data: visibleLocal.data, where: 'local', updatedAt: visibleLocal.updatedAt }
  }

  if (cloudSavesEnabled()) {
    try {
      const got = await fetchCloudSaveStrict(runtime, gameSlug, slot, undefined, CLOUD_BOOT_READ_TIMEOUT_MS)
      if (got?.data.length) {
        return { ...got, where: 'cloud' }
      }
      // 404 = 云端确实没有这份存档，继续往下看本地
    } catch {
      /* 网络问题：退回本地 */
    }
  }

  return visibleLocal
    ? { data: visibleLocal.data, where: 'local', updatedAt: visibleLocal.updatedAt }
    : null
}

/**
 * PvZ 自动同步开局时使用的严格读取。
 *
 * 普通 pullSave 会把网络错误当成本地回退；自动同步不能这么做：若把“云端没读到”误判成
 * “云端没有存档”，随后就可能用本地旧档覆盖另一台设备刚写的新档。先保留本站待同步档，
 * 再严格读取云端；遇到冲突 / 配额阻塞时让游戏继续使用自己的 IDBFS，并暂停自动上传。
 */
export async function prepareCloudSaveAutoSync(
  runtime: SaveRuntime,
  gameSlug: string,
  slot = 0,
): Promise<{ enabled: boolean; data: Uint8Array | null; paused: boolean; reason?: string; pending?: boolean }> {
  if (getSaveTarget() !== 'cloud' || !cloudSavesEnabled()) {
    return { enabled: false, data: null, paused: false }
  }

  const local = await idbGet(localKey(runtime, gameSlug, slot))
  const visibleLocal = localVisibleToCurrentAccount(local) ? local : null
  if (visibleLocal?.dirty) {
    if (visibleLocal.syncBlocked) {
      return {
        enabled: true,
        data: null,
        paused: true,
        reason: visibleLocal.syncBlocked,
      }
    }
    // pending：这份是本站待补传的本机快照，不是云端那份；游戏页据此不把它当「另一台设备的进度」。
    return { enabled: true, data: visibleLocal.data, paused: false, pending: true }
  }

  // 404 才能确认云端确实没有存档；网络错误原样抛给调用方，避免把旧本地档推上去覆盖云端。
  const cloud = await fetchCloudSaveStrict(runtime, gameSlug, slot, undefined, CLOUD_BOOT_READ_TIMEOUT_MS)
  return { enabled: true, data: cloud?.data ?? null, paused: false }
}

/**
 * 只取云端那份，取不到就是取不到。
 *
 * 个人页的「我的云存档 → 下载」用这个：那个列表是从服务器拉的，
 * 点下载却给一份浏览器里的存档，等于把不同的东西贴上同一个标签。
 */
/**
 * 只取**这个浏览器里**的那份，取不到就是取不到。
 *
 * 和 pullSave 的分工：那个是「按玩家选的落点决定读哪儿」，给自动读档用；
 * 这个是玩家在存档面板里明确点了「本地存档 · 加载」—— 他要的就是本地那份，
 * 这时候再去问云端等于答非所问。
 */
export async function pullLocalSave(
  runtime: SaveRuntime,
  gameSlug: string,
  slot = 0,
): Promise<{ data: Uint8Array; updatedAt: number } | null> {
  const local = await idbGet(localKey(runtime, gameSlug, slot))
  return localVisibleToCurrentAccount(local) && local?.data?.length
    ? { data: local.data, updatedAt: local.updatedAt }
    : null
}

export async function fetchCloudSave(
  runtime: SaveRuntime,
  gameSlug: string,
  slot = 0,
): Promise<{ data: Uint8Array; archive: Uint8Array; updatedAt: number; revision: string } | null> {
  if (!cloudSavesEnabled()) return null
  const owner = currentCloudOwner()
  assertCloudOwner(owner)
  return withCloudRequestTimeout(CLOUD_READ_TIMEOUT_MS, async (signal) => {
    assertCloudOwner(owner)
    const res = await fetch(cloudUrl(runtime, gameSlug, slot), {
      headers: authHeaders(),
      cache: 'no-store',
      signal,
    })
    assertCloudOwner(owner)
    if (!res.ok) return null
    const got = await decodeCloudResponse(res, { runtime, gameSlug, slot }, owner)
    assertCloudOwner(owner)
    return got.data.length ? got : null
  })
}

export interface PushedSave {
  ok: boolean
  where: SaveWhere | null
  error?: string
  /** 自动同步据此暂停有确定性问题的版本，不能让后续游戏内保存绕过冲突保护。 */
  blocked?: 'conflict' | 'too-large' | 'quota'
  /**
   * 玩家是登录状态、本该进云端，但云端这一路失败了（超配额、令牌过期、断网）。
   * 界面必须把这件事说出来 —— 光说「已存在这个浏览器里」，
   * 一个已登录的玩家会以为存档跟着账号走，其实并没有。
   */
  cloudFailed?: boolean
}

/**
 * 写存档。
 *
 * **本地那份永远先写**，云端在登录时额外写一份 —— 这样即使云端挂了、
 * 或者玩家中途退出登录，他这台机器上的进度也不会丢。
 *
 * 待同步标记的落定顺序是刻意的：先按「待同步」写进本地，云端确认成功之后才清掉。
 * 反过来（先乐观地标成已同步、失败再改回来）的话，PUT 飞在半空中时玩家关掉标签页，
 * 本地就留下一份「以为已经上云」的记录，下次读档会去读更旧的云端那份。
 */
/**
 * 同一个存档位的写入**排队**，不并发。
 *
 * ⚠️ 为什么必须排队，而不是只靠 idbMark 的版本守卫：
 * 守卫能防住「清错标记」，防不住**两个 PUT 到达服务器的顺序反过来**。
 * 服务端是 last-writer-wins（saves.js 的 REPLACE），HTTP/2 多路复用和代理重试
 * 都可能让后发的先到 —— 那样云端最终留下的是更旧的那一份，而且没有任何迹象。
 * 排成一条链之后，「先按的先落地」这件事就由客户端保证了。
 *
 * 链尾会自己从 Map 里摘掉，所以这个 Map 不会随游戏数无界增长。
 */
const pushChains = new Map<string, Promise<void>>()
let revisionSequence = 0
let pendingSyncTimer: number | null = null
let pendingSyncRunning: Promise<PendingSaveSyncResult> | null = null
let pendingSyncDelayMs = 5_000
const MAX_PENDING_SYNC_DELAY_MS = 5 * 60_000

/**
 * 一次本地写入的身份。updatedAt 给人看，revision 才用来判“是不是我上传的那一份”。
 * randomUUID 覆盖正常浏览器；后面的序号 + 随机数是给老 WebView 的兜底。
 */
function newSaveRevision(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  } catch {
    /* 老 WebView 访问 crypto 也可能抛，退回下面的进程内唯一值 */
  }
  revisionSequence = (revisionSequence + 1) >>> 0
  return `${Date.now().toString(36)}-${revisionSequence.toString(36)}-${Math.random().toString(36).slice(2)}`
}

function serializePush<T>(key: string, run: () => Promise<T>): Promise<T> {
  const prev = pushChains.get(key) ?? Promise.resolve()
  // 前一个失败也要继续排下一个 —— 用同一个 run 接住两条分支
  const result = prev.then(run, run)
  const tail = result.then(
    () => {},
    () => {},
  )
  pushChains.set(key, tail)
  void tail.then(() => {
    if (pushChains.get(key) === tail) pushChains.delete(key)
  })
  return result
}

export interface PendingSaveSyncResult {
  attempted: number
  synced: number
  /** 冲突、超限或账号配额需要玩家处理，后台不再盲目重试。 */
  blocked: number
  failed: number
}

/**
 * 把浏览器里标成“待上云”的存档补传。
 *
 * 重试沿用第一次写入生成的 revision，不能每次都换一个：若服务器已经写成功、只是响应在路上丢了，
 * 同一个 revision 才能让服务端把补传认成幂等成功，而不是误判成另一台设备的冲突。
 */
export async function retryPendingSaves(): Promise<PendingSaveSyncResult> {
  if (pendingSyncRunning) return pendingSyncRunning
  const owner = currentCloudOwner()
  if (!cloudSavesEnabled() || !owner) return { attempted: 0, synced: 0, blocked: 0, failed: 0 }

  pendingSyncRunning = (async () => {
    const result: PendingSaveSyncResult = { attempted: 0, synced: 0, blocked: 0, failed: 0 }
    for (const key of await idbKeys()) {
      const coordinate = parseLocalKey(key)
      if (!coordinate) continue
      const first = await idbGet(key)
      if (!first?.dirty) continue
      if (first.cloudOwner !== owner) {
        // 没有 owner 的是升级前遗留档：继续保留在本地，等玩家手动保存一次再绑定当前账号。
        result.blocked++
        continue
      }
      if (first.syncBlocked) {
        result.blocked++
        continue
      }

      result.attempted++
      const pushed = await serializePush(key, async () => {
        let entry = await idbGet(key)
        if (!entry?.dirty || entry.syncBlocked || entry.cloudOwner !== owner) return null

        // 升级前留下的 dirty 记录没有 revision；只补一次，并把它落盘供后续网络重试复用。
        const revision = entry.revision || newSaveRevision()
        if (!entry.revision) {
          const kept = await idbPut(key, entry.data, entry.updatedAt, true, revision, {
            cloudRevision: entry.cloudRevision,
            cloudOwner: entry.cloudOwner,
            saveMetadata: entry.saveMetadata,
          })
          if (!kept) return { ok: false, where: null, error: 'local', cloudFailed: true } satisfies PushedSave
          entry = { ...entry, revision }
        }
        return uploadCloudEntry(
          key,
          coordinate,
          entry.data,
          entry.updatedAt,
          revision,
          entry.saveMetadata,
          owner,
          entry.cloudRevision,
          true,
        )
      })

      if (!pushed) continue
      if (pushed.where === 'cloud' && !pushed.cloudFailed) result.synced++
      else {
        const current = await idbGet(key)
        if (current?.syncBlocked) result.blocked++
        else result.failed++
      }
    }
    return result
  })()

  try {
    const result = await pendingSyncRunning
    if (result.failed === 0) pendingSyncDelayMs = 5_000
    else pendingSyncDelayMs = Math.min(MAX_PENDING_SYNC_DELAY_MS, pendingSyncDelayMs * 2)
    return result
  } finally {
    pendingSyncRunning = null
  }
}

/** 同一轮失败只挂一个退避计时器，避免每个存档各自形成重试风暴。 */
function schedulePendingSaveSync(delayMs = pendingSyncDelayMs): void {
  if (typeof window === 'undefined' || pendingSyncTimer !== null || !cloudSavesEnabled()) return
  pendingSyncTimer = window.setTimeout(() => {
    pendingSyncTimer = null
    void retryPendingSaves().then((result) => {
      if (result.failed > 0) schedulePendingSaveSync()
    })
  }, Math.max(0, delayMs))
}

/**
 * 应用级自动补传：联网、重新登录、切回页面时都试一次。
 * 返回清理函数，React 开发模式重复挂载也不会留下两套监听器和计时器。
 */
export function installSaveAutoSync(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {}
  const wake = () => schedulePendingSaveSync(0)
  let lastOwner = currentCloudOwner()
  const tokenChanged = () => {
    // revision 属于账号；换账号后沿用旧账号缓存只会制造假冲突。
    // ⚠️ 同一账号的令牌轮换（改密码、退出其它设备会换新令牌）不能清：清掉之后
    // 下一次自动写入就不知道基线，只能当冲突停掉同步。
    const owner = currentCloudOwner()
    if (owner !== lastOwner) cloudRevisions.clear()
    lastOwner = owner
    wake()
  }
  const visible = () => {
    if (document.visibilityState === 'visible') wake()
  }
  const storageChanged = (event: StorageEvent) => {
    if (event.key === '8bitgo.token') tokenChanged()
    else wake()
  }
  window.addEventListener('online', wake)
  window.addEventListener('storage', storageChanged)
  window.addEventListener(TOKEN_CHANGED_EVENT, tokenChanged)
  document.addEventListener('visibilitychange', visible)
  wake()
  return () => {
    window.removeEventListener('online', wake)
    window.removeEventListener('storage', storageChanged)
    window.removeEventListener(TOKEN_CHANGED_EVENT, tokenChanged)
    document.removeEventListener('visibilitychange', visible)
    if (pendingSyncTimer !== null) window.clearTimeout(pendingSyncTimer)
    pendingSyncTimer = null
  }
}

function metadataForStorage(details: SaveArchiveDetails | undefined): Record<string, string> | undefined {
  if (!details) return undefined
  const entries = Object.entries(details).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && Boolean(entry[1]))
  return entries.length ? Object.fromEntries(entries) : undefined
}

async function uploadCloudEntry(
  key: string,
  coordinate: SaveArchiveCoordinate,
  data: Uint8Array,
  stamp: number,
  revision: string,
  metadata: SaveArchiveDetails | undefined,
  owner: string,
  parentHint?: string,
  automatic = false,
): Promise<PushedSave> {
  const runtime = coordinate.runtime as SaveRuntime
  let parent: string | undefined
  try {
    assertCloudOwner(owner)
    const base = await ensureCloudRevision(key, runtime, coordinate.gameSlug, coordinate.slot, owner, parentHint)
    parent = base.revision
    if (base.adopted && automatic) {
      // 不知道这台浏览器上次同步的是哪一版，而云端已经有存档：可能是另一台设备的新进度。
      // 自动同步不替玩家决定，本地这份留着（dirty），等玩家在存档面板手动处理。
      await idbMark(key, true, stamp, revision, { cloudRevision: parent, syncBlocked: 'conflict' })
      return {
        ok: true,
        where: 'local',
        error: '云存档已有另一份进度，这台浏览器没有同步过它；本地进度已保留',
        cloudFailed: true,
        blocked: 'conflict',
      }
    }
    const archive = await encodeSaveArchive(data, coordinate, metadata, stamp)
    assertCloudOwner(owner)
    if (archive.length > MAX_SAVE_BYTES) {
      await idbMark(key, true, stamp, revision, { cloudRevision: parent, syncBlocked: 'too-large' })
      return { ok: true, where: 'local', error: 'too-large', cloudFailed: true, blocked: 'too-large' }
    }

    const parentRevision = base.revision
    const { res, response } = await withCloudRequestTimeout(CLOUD_WRITE_TIMEOUT_MS, async (signal) => {
      assertCloudOwner(owner)
      const res = await fetch(cloudUrl(runtime, coordinate.gameSlug, coordinate.slot), {
        method: 'PUT',
        headers: {
          ...authHeaders(),
          'content-type': 'application/octet-stream',
          'x-save-revision': revision,
          'x-save-parent-revision': parentRevision,
        },
        body: archive as BodyInit,
        signal,
      })
      const response = await res.json().catch(() => ({})) as {
        code?: string
        error?: string
        revision?: string
        currentRevision?: string
      }
      assertCloudOwner(owner)
      return { res, response }
    })
    assertCloudOwner(owner)
    if (res.ok) {
      const cloudRevision = rememberCloudRevision(
        key,
        response.revision || headerOf(res, 'x-save-revision') || revision,
        owner,
      )
      // 只清「我自己推上去的那一份」的标记，别人的不动。
      await idbMark(key, false, stamp, revision, { cloudRevision, syncBlocked: undefined })
      return { ok: true, where: 'cloud' }
    }

    if (res.status === 409 && response.code === 'save_conflict') {
      const current = rememberCloudRevision(key, response.currentRevision || parent, owner)
      await idbMark(key, true, stamp, revision, { cloudRevision: current, syncBlocked: 'conflict' })
      return { ok: true, where: 'local', error: response.error || 'conflict', cloudFailed: true, blocked: 'conflict' }
    }

    const blocked = res.status === 413
      ? 'too-large'
      : res.status === 409
        ? 'quota'
        : undefined
    if (blocked) await idbMark(key, true, stamp, revision, { cloudRevision: parent, syncBlocked: blocked })
    else schedulePendingSaveSync()
    return {
      ok: true,
      where: 'local',
      error: response.error || `HTTP ${res.status}`,
      cloudFailed: true,
      blocked,
    }
  } catch {
    if (currentCloudOwner() !== owner) {
      // 本地副本已经带着发起时的 cloudOwner 落盘；切号后不调度新账号补传这份旧账号数据。
      return {
        ok: true,
        where: 'local',
        error: '账号已切换；存档保留在原账号的本机待同步队列中',
        cloudFailed: true,
      }
    }
    // 已经拿到基线（手动写入时玩家认可的那一版）就落进本地记录，
    // 否则重载后补传不知道基线，只能按冲突停下。
    if (parent && !automatic) {
      await idbMark(key, true, stamp, revision, { cloudRevision: parent }).catch(() => false)
    }
    schedulePendingSaveSync()
    return {
      ok: true,
      where: 'local',
      error: '云端请求失败或超时；进度已保存在本机，联网后会继续同步',
      cloudFailed: true,
    }
  }
}

export async function pushSave(
  runtime: SaveRuntime,
  gameSlug: string,
  data: Uint8Array,
  slot = 0,
  /**
   * 存到哪儿。不传就按玩家选过的来（`effectiveSaveTarget`）——
   * **没选过就是本地**，不再像以前那样「只要登录了就默认上云」。
   * DOS 那条自动固化的路（adapters/jsdos.ts）没有界面可问，走的就是这个默认。
   */
  target: Exclude<SaveTarget, 'download'> = effectiveSaveTarget(),
  metadata?: SaveArchiveDetails,
  options: { automatic?: boolean } = {},
): Promise<PushedSave> {
  if (data.length === 0) return { ok: false, where: null, error: 'empty' }
  const localLimit = localSaveByteLimit(runtime)
  if (data.length > localLimit) return { ok: false, where: null, error: 'too-large', blocked: 'too-large' }

  const key = localKey(runtime, gameSlug, slot)
  return serializePush(key, () => pushOne(key, runtime, gameSlug, data, slot, target, metadata, options.automatic === true))
}

async function pushOne(
  key: string,
  runtime: SaveRuntime,
  gameSlug: string,
  data: Uint8Array,
  slot: number,
  target: Exclude<SaveTarget, 'download'>,
  metadata?: SaveArchiveDetails,
  automatic = false,
): Promise<PushedSave> {
  // 选了云端但此刻没登录（退出 / 令牌过期）就只能落本地，界面会照实说
  const owner = currentCloudOwner()
  const toCloud = target === 'cloud' && cloudSavesEnabled() && Boolean(owner)
  /**
   * 「待同步」只给**真打算上云**的那一份。
   * 游客、以及明确选了「只存本地」的玩家都不算 —— 他们没打算往云端存，
   * 云端那份（别的设备存的）该正常接管，不该被这份本地存档挡住。
   *
   * ⚠️⚠️ 但「想上云、这次没上成」**也算**。2026-09-11 审出来的丢进度路径：
   *   1. 玩家选了云端（`8bitgo.save.target = 'cloud'` 落进 localStorage），云端存着第 3 关；
   *   2. 某次打开站点时 /api/auth/me 抖了一下 —— hydrateAuth 对**任何**异常都
   *      `setToken(null)`，玩家被静默登出，而那个 localStorage 的落点选择**不会**被清；
   *   3. 他接着玩到第 8 关存档：`toCloud` 为假 → 落本地、不打标记（界面照实说「存在这个浏览器里」，
   *      没骗人）；
   *   4. 重新登录再进游戏，DOS 那条路开机**自动**调 pullSave：`local.dirty` 是 false，
   *      而 `getSaveTarget()` 仍然是 'cloud' → 下面那道「只存本地」的保护也不成立 →
   *      去读云端那份第 3 关盖上来。两小时白玩，全程零提示。
   * 所以这里要问的不是「这次上没上成」，而是「他想不想上」。
   */
  // 调用方明确要上云（电池存档同步、面板里点「云端」）也算：否则这份 dirty 记录没有 owner，
  // retryPendingSaves 永远不补传它，而且对每个登录的账号都可见。
  const wantedCloud = target === 'cloud' || getSaveTarget() === 'cloud'
  // 时间戳给界面显示；revision 才是凭证 —— 两个标签页可能在同一毫秒各存一次。
  const stamp = Date.now()
  const revision = newSaveRevision()
  const previous = await idbGet(key)
  const cloudOwner = wantedCloud ? owner ?? undefined : undefined
  const cloudRevision = (owner ? cloudRevisions.get(revisionKey(key, owner)) : undefined) || (
    previous && previous.cloudOwner === cloudOwner ? previous.cloudRevision : undefined
  )
  const localOk = await idbPut(key, data, stamp, toCloud || wantedCloud, revision, {
    cloudRevision,
    cloudOwner,
    syncBlocked: automatic ? previous?.syncBlocked : undefined,
    saveMetadata: metadataForStorage(metadata),
  })

  // 后台待补传可能刚检测到另一设备更新；后续游戏内存档仍保在本地，但不能趁新 revision
  // 自动越过冲突保护。只有玩家再次手动选择云端保存，才允许确认覆盖。
  if (automatic && previous?.syncBlocked) {
    return {
      ok: localOk,
      where: localOk ? 'local' : null,
      error: previous.syncBlocked === 'conflict'
        ? '云存档在另一台设备上已有更新；本地进度已保留，请在存档面板手动处理'
        : previous.syncBlocked,
      cloudFailed: true,
      blocked: previous.syncBlocked,
    }
  }

  if (!toCloud) {
    if (wantedCloud) schedulePendingSaveSync()
    return { ok: localOk, where: localOk ? 'local' : null }
  }
  if (!localOk) return { ok: false, where: null, error: 'local' }
  return uploadCloudEntry(
    key,
    { runtime, gameSlug, slot },
    data,
    stamp,
    revision,
    metadata,
    owner!,
    cloudRevision,
    automatic,
  )
}

/**
 * 受管理的 HTML5 游戏页在开局比较后判定「本地和云端都改过」时调用：
 * 把游戏页本地那份记成本账号的待同步档并标成冲突。云端不动；之后的自动快照被
 * pushOne 的冲突守卫拦住，只有玩家在存档面板手动保存到云端才会覆盖。
 */
export async function recordAutoSaveConflict(
  runtime: SaveRuntime,
  gameSlug: string,
  data: Uint8Array,
  slot = 0,
  metadata?: SaveArchiveDetails,
): Promise<boolean> {
  if (!data.length || data.length > localSaveByteLimit(runtime)) return false
  const owner = currentCloudOwner()
  if (!owner) return false
  const key = localKey(runtime, gameSlug, slot)
  return serializePush(key, async () => {
    const previous = await idbGet(key)
    return idbPut(key, data, Date.now(), true, newSaveRevision(), {
      cloudRevision: cloudRevisions.get(revisionKey(key, owner)) || (previous?.cloudOwner === owner ? previous.cloudRevision : undefined),
      cloudOwner: owner,
      syncBlocked: 'conflict',
      saveMetadata: metadataForStorage(metadata),
    })
  })
}

/** 删存档：两边都删。游戏里「清空存档」用这个 —— 玩家的意思是这份进度不要了 */
export async function deleteSave(runtime: SaveRuntime, gameSlug: string, slot = 0): Promise<void> {
  const key = localKey(runtime, gameSlug, slot)
  const owner = currentCloudOwner()
  return serializePush(key, async () => {
    // 删除和自动存档共用队列：避免空基线的旧 PUT 在删除返回后才写入，复活已清空的云档。
    const removeCloudCopy = cloudSavesEnabled()
    if (removeCloudCopy) await deleteCloudSaveNow(runtime, gameSlug, slot, owner)
    if (!await idbDelete(key)) {
      throw new Error(removeCloudCopy
        ? '云端存档已删除，但本机副本没有删除成功；请刷新后检查本地存档'
        : '本机存档没有删除成功；请刷新后重试')
    }
    if (owner) cloudRevisions.delete(revisionKey(key, owner))
  })
}

/**
 * 只删云端那份，浏览器里的不动。
 *
 * 个人页「我的云存档 → 删除」用这个。那个确认框写的是「浏览器里的那份不受影响」，
 * 以前调的却是两边都删的 deleteSave —— 说一套做一套，而且删掉的是玩家
 * 在这台机器上唯一的进度备份。
 */
export async function deleteCloudSave(
  runtime: SaveRuntime,
  gameSlug: string,
  slot = 0,
  expectedRevision?: string,
): Promise<void> {
  const key = localKey(runtime, gameSlug, slot)
  const owner = currentCloudOwner()
  return serializePush(key, () => deleteCloudSaveNow(runtime, gameSlug, slot, owner, expectedRevision))
}

async function deleteCloudSaveNow(
  runtime: SaveRuntime,
  gameSlug: string,
  slot: number,
  expectedOwner: string | null,
  expectedRevision?: string,
): Promise<void> {
  if (!cloudSavesEnabled()) throw new Error('请先登录后再删除云端存档')
  const owner = expectedOwner
  assertCloudOwner(owner)
  const key = localKey(runtime, gameSlug, slot)
  const knownRevision = expectedRevision || cloudRevisions.get(revisionKey(key, owner))
  const headers = authHeaders()
  // 老存档 / 没打开过列表的会话没有 revision，保留旧客户端的无条件删除兼容；
  // 正常管理页与已读取过的游戏都会带这一头，避免过期页面删除另一台设备的新进度。
  if (knownRevision && knownRevision !== NO_CLOUD_REVISION) {
    headers['x-save-delete-revision'] = knownRevision
  }
  await withCloudRequestTimeout(CLOUD_WRITE_TIMEOUT_MS, async (signal) => {
    assertCloudOwner(owner)
    const res = await fetch(cloudUrl(runtime, gameSlug, slot), { method: 'DELETE', headers, signal })
    assertCloudOwner(owner)
    // 删除是幂等操作：另一台设备已经删掉同一格时，当前目的也已达成。
    if (res.status !== 404 && !res.ok) {
      const body = await res.json().catch(() => ({})) as { error?: string }
      throw new Error(body.error || `HTTP ${res.status}`)
    }
  })
  assertCloudOwner(owner)
  cloudRevisions.set(revisionKey(key, owner), NO_CLOUD_REVISION)
}

/**
 * 有没有存档、是什么时候的。
 * 界面上要显示「云端有存档 · 3 分钟前」，为这个下载整份二进制太浪费，所以走 /meta。
 */
export async function saveInfo(
  runtime: SaveRuntime,
  gameSlug: string,
  slot = 0,
): Promise<{ where: SaveWhere; updatedAt: number; size: number; pending?: boolean } | null> {
  // 优先级和 pullSave 完全一致 —— 否则按钮上写「云端 · 3 分钟前」，
  // 点下去读到的却是本地那份，玩家会以为读错了档
  const local = await idbGet(localKey(runtime, gameSlug, slot))
  const visibleLocal = localVisibleToCurrentAccount(local) ? local : null
  if (visibleLocal?.dirty) {
    return { where: 'local', updatedAt: visibleLocal.updatedAt, size: visibleLocal.data.length, pending: true }
  }

  // 和 pullSave 的显式本地优先保持一致。否则按钮写“云端”，点下去却按玩家选择读本地。
  if (getSaveTarget() === 'local' && visibleLocal) {
    return { where: 'local', updatedAt: visibleLocal.updatedAt, size: visibleLocal.data.length }
  }

  if (cloudSavesEnabled()) {
    try {
      const owner = currentCloudOwner()
      assertCloudOwner(owner)
      const cloud = await withCloudRequestTimeout(CLOUD_META_TIMEOUT_MS, async (signal) => {
        assertCloudOwner(owner)
        const res = await fetch(cloudUrl(runtime, gameSlug, slot, '/meta'), {
          headers: authHeaders(),
          cache: 'no-store',
          signal,
        })
        assertCloudOwner(owner)
        // 204 = 云端明确说「这一格没有存档」；它不是错误，也没有响应体可解析。
        if (res.status === 204 || !res.ok) return null
        const j = (await res.json()) as { size: number; updatedAt: number; revision?: string }
        assertCloudOwner(owner)
        return { meta: j, revision: j.revision || headerOf(res, 'x-save-revision') }
      })
      assertCloudOwner(owner)
      if (cloud) {
        rememberCloudRevision(localKey(runtime, gameSlug, slot), cloud.revision, owner)
        return { where: 'cloud', updatedAt: cloud.meta.updatedAt, size: cloud.meta.size }
      }
    } catch {
      /* 往下看本地 */
    }
  }

  return visibleLocal
    ? { where: 'local', updatedAt: visibleLocal.updatedAt, size: visibleLocal.data.length }
    : null
}

/** 我的云存档清单（个人页要用；没登录时返回空） */
export async function listCloudSaves(): Promise<SaveMeta[]> {
  if (!cloudSavesEnabled()) return []
  const owner = currentCloudOwner()
  assertCloudOwner(owner)
  return withCloudRequestTimeout(CLOUD_LIST_TIMEOUT_MS, async (signal) => {
    assertCloudOwner(owner)
    const res = await fetch(`${apiBase()}/api/saves`, {
      headers: authHeaders(),
      cache: 'no-store',
      signal,
    })
    assertCloudOwner(owner)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const rows = await res.json() as Array<Omit<SaveMeta, 'where'>>
    assertCloudOwner(owner)
    if (!Array.isArray(rows)) throw new Error('云存档清单格式不正确')
    return rows.map((r) => ({ ...r, where: 'cloud' as const }))
  })
}
