/**
 * 站内消息（腾讯云即时通信 IM）的客户端。
 *
 * ## 它在整个结构里的位置
 *
 *   顶栏按钮 ChatButton ──> services/im.ts（接缝：开关 + 未读数，零 import）
 *   抽屉 ImPanel ─────────> **本文件** ──动态 import──> @tencentcloud/lite-chat/basic + 两个必需插件
 *                              └──────> services/imSession.ts（状态机 + epoch，零 import）
 *   服务端 /api/im/sig ────────┘（只签发短期 UserSig，密钥不出服务器）
 *
 * ## 为什么 SDK 是动态 import
 *
 * 旧版 `@tencentcloud/chat` 把标准版所有 IM 能力打成约 700 KB 的单文件。本项目只用
 * 文本消息、会话、历史消息和资料：改用 V4 精简核心，再按需装会话 / 历史消息插件，
 * 去掉群组、信令、媒体消息等没用到的代码。SDK 和插件仍只在登录连接阶段动态下载；
 * 顶部那个是 `import type`，编译后整行消失，别改成值导入。
 *
 * ## 2026-09-07 自查修掉的几件事（都不是理论问题）
 *
 * 1. **跨账号冒充（致命）**。第一版用一个裸的 `starting` promise 防重入，既不记它属于谁、
 *    也没有 await 之后的存活检查。A 的连接在飞时登出、B 登录后再连，会**原样拿到 A 那次**
 *    带着 A 的 sig 的连接 —— B 看到 A 的会话、以 A 的身份发消息。
 *    现在交给 imSession.ts 的 epoch 机制，并且**每跨一个 await 都问一次 isStale**。
 * 2. **监听泄漏 / 重复注册**。`TencentCloudChat.create()` 是按 SDKAppID **缓存实例**的
 *    （源码：`if(o&&Fr[o])return Fr[o]`），destroy() 没走完就再 create 会拿到同一个
 *    事件发射器，于是每个事件的处理器**翻倍**且再也解不掉。现在把 handler 存起来，
 *    拆的时候逐个 off()。
 * 3. **未连接时静默假成功**。`sendImText` 原来在 `chat` 为 null 时返回 null，
 *    调用方当成功处理 —— 消息看起来发出去了，其实一个字节都没走。现在一律抛。
 * 4. **profile 每次重连都重写一遍**。SDK_READY 不是一次性的（断网、休眠唤醒都会再来），
 *    每次都写一遍完全相同的昵称。现在只在内容变了才写。
 *
 * ## 后台也要能收到消息
 *
 * 连接不依赖抽屉开着：登录后空闲时就建立，抽屉只是个视图。此外做了两件事：
 *   · **标题未读数**：`(3) 8BitGo — …`。标签页在后台时用户只看得到标题，这是唯一
 *     不需要授权就能提醒的通道（浏览器通知要权限，没经用户同意不该弹）。
 *   · **回到前台自检**：桌面浏览器会限制后台标签页的定时器，移动端更会直接冻结整个页面，
 *     SDK 的心跳可能已经断了而它自己还不知道。切回来时如果状态不是 ready 就重连。
 * ⚠️ 移动端浏览器把后台标签页彻底冻结时，任何前端手段都收不到消息 —— 那需要
 *    离线推送（腾讯的 push 服务 + Service Worker），属于另一个量级的接入，本版没有。
 */
import type TencentCloudChatSDK from '@tencentcloud/lite-chat/basic'
import { api, apiEnabled, ApiError } from './api'
import { getCurrentUser } from './authSession'
import { getImUnread, imUnreadLabel, onImChange, pushImPreview, registerImOpener, registerImRetry, setImStatus, setImUnread } from './im'
import { imState, invalidate, isStale, onImStateChange, setState, setStateIf, startOnce } from './imSession'

// 状态相关的读接口原样透传，让 UI 只认这一个模块
export { imState, imStateDetail, onImStateChange, type ImState } from './imSession'

/** 只有当前 SDK 连接确实属于这个账号且已就绪时，面板才允许读写会话。 */
export function imReadyForUser(userId: string | undefined): boolean {
  return Boolean(userId && chat && TC && boundUserId === userId && imState() === 'ready')
}

/* ---------------- 对外的数据形状 ---------------- */

/** 一条会话（本版只有单聊） */
export interface ImConversation {
  /** 腾讯的 conversationID，形如 C2Cu_0123456789ab */
  id: string
  /** 对方的 userID = 本站的 users.id */
  peerId: string
  /** 对方昵称。对方没登录过 IM 时可能是空的，UI 自己兜底 */
  nick: string
  /** 对方头像。本站的头像是 emoji，所以这里通常是一个字 —— UI 直接当文字画 */
  avatar: string
  lastText: string
  /** 秒级时间戳；拿不到时是 0，UI 据此不显示时间 */
  lastTime: number
  unread: number
}

export interface ImMessage {
  id: string
  mine: boolean
  text: string
  time: number
  status?: 'sending' | 'failed'
}

/** 没连上就调发送/拉取时抛这个。UI 据此提示「未连接」而不是假装成功 */
export class ImNotConnectedError extends Error {
  constructor() {
    super('IM 未连接')
    this.name = 'ImNotConnectedError'
  }
}

/* ---------------- 内部状态 ---------------- */

type ChatNS = typeof TencentCloudChatSDK
type Chat = NonNullable<ReturnType<ChatNS['create']>>

let TC: ChatNS | null = null
let chat: Chat | null = null
/**
 * 当前这条连接属于哪个 userID。
 *
 * ⚠️ 取的是**服务端签发时用的那个 id**（sig.userId，源头是 req.user.id），
 * 不是前端缓存的 user.id —— 后者在 hydrateAuth 落地前可能是 localStorage 里的旧值，
 * 而这个字段正是换账号判断要比对的东西，用错了等于判断失效。
 */
let boundUserId = ''
/** 已注册到 SDK 的事件处理器。拆连接时要逐个 off()，见文件头第 2 条 */
let handlers: Array<[string, (...args: never[]) => void]> = []
let unregisterOpener: (() => void) | null = null
/** 抽屉挂载时把「怎么打开我」交上来 */
let panelOpener: (() => void) | null = null
/** 上一次同步给腾讯的 昵称|头像。相同就不再写 */
let syncedProfile = ''

/**
 * peer 昵称 / 头像的会话内缓存（userId -> 资料）。
 *
 * 会话列表每来一条新消息就刷一次，所以**必须**缓存，否则每条消息都要多一次 /api/im/peers。
 * 只查没见过的 id。
 *
 * 代价：对方在这个页面生命周期里改了昵称，这一侧要刷新才更新 —— 可以接受，
 * 任何名字缓存都是这个性质。teardown 时清掉（和 syncedProfile 一起）。
 */
const peerCache = new Map<string, { nickname: string; avatar: string }>()

/**
 * 抽屉此刻开着没有。只用来决定「要不要在顶栏滚一条新消息预览」。
 *
 * 抽屉是 `inset-y-0 right-0 z-[61]`，**把顶栏右侧盖住了** —— 开着的时候那条预览
 * 会滚在抽屉背后，纯粹白跑一趟动画。而且用户正在看聊天，再通知他一遍是多余的。
 */
let panelOpen = false

/** 抽屉汇报自己开着 / 关着。ImPanel 的 open state 变了就调一次 */
export function reportImPanelOpen(open: boolean): void {
  panelOpen = open
}

const convListeners = new Set<() => void>()
const msgListeners = new Set<(conversationId: string) => void>()
const dmListeners = new Set<() => void>()

/** 拷一份再遍历：监听者在回调里退订是常事（React 的 cleanup 就会） */
function emitVoid(set: Set<() => void>) {
  for (const fn of [...set]) {
    try {
      fn()
    } catch {
      /* 一个监听者炸了不该连累其他人 */
    }
  }
}
function emitConv(id: string) {
  for (const fn of [...msgListeners]) {
    try {
      fn(id)
    } catch {
      /* 同上 */
    }
  }
}

export function onImConversationsChange(fn: () => void): () => void {
  convListeners.add(fn)
  return () => convListeners.delete(fn)
}
export function onImMessagesChange(fn: (conversationId: string) => void): () => void {
  msgListeners.add(fn)
  return () => msgListeners.delete(fn)
}
/** 有人请求「打开某个人的私信」时通知。抽屉已经开着时也要能响应，所以单独一路 */
export function onImDmRequest(fn: () => void): () => void {
  dmListeners.add(fn)
  return () => dmListeners.delete(fn)
}

/* ---------------- 抽屉的注册 ---------------- */

/**
 * 抽屉挂载时调这个。返回注销函数。
 *
 * 和 services/im.ts 的 registerImOpener 分两层：那一层是给顶栏按钮看的
 * 「IM 到底接上了没有」，只有真连上才注册；这一层是本文件内部知道「抽屉在哪」。
 * 抽屉一直挂着，连接却是空闲时才建立，两者时机不同。
 */
export function registerImPanel(fn: () => void): () => void {
  panelOpener = fn
  return () => {
    // 严格模式下 effect 会跑两遍（挂、卸、再挂），不判一下会把新的那次注销掉
    if (panelOpener === fn) panelOpener = null
  }
}

function publishOpener() {
  if (unregisterOpener) return
  unregisterOpener = registerImOpener(() => {
    panelOpener?.()
  })
}

/**
 * 收回 opener。
 *
 * ⚠️ **这里不清未读数**（2026-09-12 改）。以前顺手 `setImUnread(0)`，于是被踢下线时
 * 红点一起消失 —— 用户得到的信息是「没有未读消息」，而真相是「你被踢了，还有 5 条没看」。
 * 清零是「换了人」的语义，只该发生在登出和换账号时，那两处各自显式清。
 */
function retractOpener() {
  unregisterOpener?.()
  unregisterOpener = null
}

/* ---------------- 连接 ---------------- */

/**
 * **自动**重连的最小间隔。
 *
 * 两条自动路径原来都是「想连就连」，没有任何节流（2026-09-10 加）：
 *
 *   1. `KICKED_OUT` + `USERSIG_EXPIRED` —— 立刻重新取签名重连。签名要是**当场就过期**
 *      （服务器和客户端的钟差得远、或者 TTL 配了个很小的值），这就是一个死循环：
 *      每一轮一次 `/api/im/sig` + 一次 SDK login，几十毫秒转一圈。
 *   2. `visibilitychange` —— 每次切回前台、状态不是 ready 就重连。后端正在 500 的时候，
 *      用户在标签页之间来回切几下就是几十个请求。
 *
 * `/api/im/sig` 有 30 次/小时的按账号限流，所以这两条最终会撞上 429 ——
 * 也就是说「兜底」是把用户的额度烧光、然后卡在 error 上，那不是兜底。
 *
 * 连上（SDK_READY）就把计时归零：那之后真的掉线该立刻重连，节流只针对**连不上还一直试**。
 */
const AUTO_RETRY_MS = 30_000
let lastAutoRetry = 0

/**
 * 自动路径现在能不能试一次。**手点「重新连接」不走这里** —— 用户明确的动作永远算。
 */
function autoRetryAllowed(): boolean {
  const now = Date.now()
  if (now - lastAutoRetry < AUTO_RETRY_MS) return false
  lastAutoRetry = now
  return true
}

/**
 * 等 `SDK_READY` 的上限：首次登录 20 秒，掉线后的 SDK 自恢复留 60 秒。
 *
 * ⚠️ 这一段以前**没有任何超时**，而 `connecting` 是个**没有出口**的状态：
 * 回到前台的自检刻意跳过它（怕打断 SDK 自己的重连），抽屉里那一分支也只画一句
 * 「正在连接…」。于是弱网下 login 成功、长连接却建不起来时，用户面前是一个
 * 永远转不完的圈，手上没有任何可点的东西，只能刷新页面。
 *
 * 两种超时都转 error —— error 是有出口的：抽屉和顶栏都会给出「重新连接」。
 */
const READY_TIMEOUT_MS = 20_000
/** 网络恢复可能比首次登录慢；留足 SDK 自己重连的时间，但不能让 UI 永久卡在 connecting */
const RECONNECT_TIMEOUT_MS = 60_000
let readyTimer: number | null = null
/** 已排队但无法再取消的旧 timeout 也必须失效，不能误伤同一连接代次里的下一轮重连 */
let readyWatchdogGeneration = 0

function clearReadyWatchdog(): void {
  readyWatchdogGeneration++
  if (readyTimer !== null) clearTimeout(readyTimer)
  readyTimer = null
}

function armReadyWatchdog(epoch: number, timeoutMs = READY_TIMEOUT_MS): void {
  clearReadyWatchdog()
  if (typeof window === 'undefined') return
  const generation = readyWatchdogGeneration
  readyTimer = window.setTimeout(() => {
    if (generation !== readyWatchdogGeneration) return
    readyTimer = null
    // 这一代作废了、或者早就连上了，都不关这个定时器的事
    if (imState() !== 'connecting') return
    // detail 留空：这里不该把英文/中文的内部原因塞给八种语言的用户
    setStateIf(epoch, 'error')
  }, timeoutMs)
}

interface SigResponse {
  sdkAppId: number
  userId: string
  userSig: string
  expiresAt: number
}

/**
 * 连上 IM。可以随便重复调用。
 *
 * 返回 false 的几种情况都是「正常地不可用」，不是异常：没登录、纯前端模式、
 * 后端没配（/api/im/sig 回 501）、以及**这次尝试已经被更新的一代作废**。
 * 前几种下顶栏保持占位面板，和接入之前的行为一致。
 */
export function ensureImStarted(options: { auto?: boolean } = {}): Promise<boolean> {
  if (typeof window === 'undefined') return Promise.resolve(false)
  const user = getCurrentUser()
  if (!user || !apiEnabled()) return Promise.resolve(false)
  /*
    正在连的也算「已经在连了」，别拆掉重来（2026-09-12 改）。

    以前只认 ready：空闲那次连接刚 login 完、还在等 SDK_READY 时，用户点一下评论区的
    「私信」就会把那条马上要好的连接 teardown 掉重连 —— 白烧一次 30 次/小时的 sig 额度，
    连接时间翻倍。**boundUserId 的判断必须留着**，那是跨账号冒充的防线。
  */
  const s = imState()
  if (chat && boundUserId === user.id && (s === 'ready' || s === 'connecting')) return Promise.resolve(true)
  /*
    自动路径要过节流，用户明确的动作（点顶栏、点「私信」、点「重新连接」）永远算。

    ⚠️ 这道闸以前只装在**调用方**（visibilitychange、USERSIG_EXPIRED）身上，而
    ImPanel 里那个 `useEffect(..., [user])` 的依赖是 user **对象**：收藏一个游戏、
    开一局游戏都会让 useCurrentUser 返回新引用 → 重新 startImWhenIdle → 直接进这里，
    一次节流都不过。后端 500 时用户随便逛几分钟就能把 30 次/小时烧光。
  */
  if (options.auto && !autoRetryAllowed()) return Promise.resolve(false)

  return startOnce(user.id, async (epoch) => {
    setStateIf(epoch, 'connecting')

    /*
      换账号：先把旧连接彻底收掉，否则会拿着 A 的连接读 B 的会话。
      顺带清未读 —— 上一个账号的数字不能留在下一个人的顶栏上
      （retractOpener 不再做这件事，理由见它那里）。

      ⚠️ 清零这一句写在**前面**，不是随手排的：`if (chat) await teardown()` 之后
      **紧邻的下一行必须是 isStale 守卫**，中间插任何东西 test:im-client 都会红 ——
      那条断言正是为了防住跨账号冒充，别为了少一行把它绕开。
    */
    if (chat) setImUnread(0)
    if (chat) await teardown()
    if (isStale(epoch)) return false

    let sig: SigResponse
    try {
      sig = await api.get<SigResponse>('/api/im/sig')
    } catch (e) {
      if (isStale(epoch)) return false
      // 501 = 后端没配。不是错误，是「功能没开」—— UI 不报红，顶栏继续显示占位面板
      if (e instanceof ApiError && e.status === 501) {
        setStateIf(epoch, 'unavailable')
        return false
      }
      console.warn('[im] 取凭证失败：', e)
      setStateIf(epoch, 'error', e instanceof Error ? e.message : String(e))
      return false
    }
    if (isStale(epoch)) return false

    let created: Chat | null = null
    try {
      const [mod, conversationPlugin, historyPlugin] = await Promise.all([
        import('@tencentcloud/lite-chat/basic'),
        import('@tencentcloud/lite-chat/plugins/conversation'),
        import('@tencentcloud/lite-chat/plugins/history-message'),
      ])
      if (isStale(epoch)) return false
      // UMD 产物经 Vite 的 CJS 互操作后具名导出挂在 default 上；两种形状都兜一下，
      // 免得换成 ESM 产物或升级 Vite 时这里静默拿到 undefined
      TC = ((mod as { default?: ChatNS }).default ?? (mod as unknown as ChatNS)) as ChatNS
      created = TC.create({ SDKAppID: sig.sdkAppId })
      if (!created) throw new Error('TencentCloudChat.create 返回空 —— SDKAppID 不合法？')
      // 精简版不含会话列表 / 历史消息；只注册抽屉实际调用的两个插件，避免把其它能力打进下载块。
      created.use(conversationPlugin.default)
      created.use(historyPlugin.default)
      // 日志等级：默认 0 会往控制台刷大量 SDK 内部日志，而这个站的控制台本来就有模拟器的输出。
      // 1（release）也还会打「SDK is ready」「No upload plugin is detected」这类提示 ——
      // 本站 IM 只发文字，不需要上传插件，这条每次登录都刷是噪音。生产只留告警和错误（2），
      // 开发环境保留 1 便于排查；要看 SDK 全量日志时临时改 0。
      created.setLogLevel(import.meta.env.DEV ? 1 : 2)
      chat = created
      boundUserId = sig.userId
      wireEvents(created, epoch)
      await created.login({ userID: sig.userId, userSig: sig.userSig })
    } catch (e) {
      console.warn('[im] 连接失败：', e)
      await teardownOwn(created)
      setStateIf(epoch, 'error', e instanceof Error ? e.message : String(e))
      return false
    }

    // login 兑现之后这一代可能已经作废了（登出、换账号）。此时**必须把已经建立的连接
    // 拆掉** —— 光把 chat 置空没用：SDK 按 SDKAppID 缓存实例，而它已经登录成功了
    if (isStale(epoch)) {
      await teardownOwn(created)
      return false
    }

    // 注意：login 兑现 ≠ 可以发消息。要等 SDK_READY（见 wireEvents），所以这里
    // **不**把状态改成 ready
    armReadyWatchdog(epoch)
    return true
  })
}

/**
 * 拆掉当前连接：先逐个 off()，再 logout + destroy。
 *
 * off 那一步是必须的，不是洁癖：create() 按 SDKAppID 缓存实例，destroy() 没走完
 * 就再 create 会拿到同一个事件发射器 —— 处理器翻倍，而且没有句柄再也解不掉。
 */
async function teardown(): Promise<void> {
  clearReadyWatchdog()
  const c = chat
  const hs = handlers
  chat = null
  handlers = []
  boundUserId = ''
  TC = null
  syncedProfile = ''
  peerCache.clear()
  retractOpener()
  if (!c) return
  for (const [event, fn] of hs) {
    try {
      c.off(event, fn)
    } catch {
      /* 已经 destroy 过时会抛，无所谓 */
    }
  }
  try {
    await c.logout()
  } catch {
    /* 已经掉线时会抛，无所谓 */
  }
  try {
    await c.destroy()
  } catch {
    /* 同上 */
  }
}

/**
 * 拆掉**这一代自己创建的那个实例**。
 *
 * ⚠️⚠️ 这一代作废时**绝不能直接调 `teardown()`**：它拆的是模块级的 `chat`，
 * 而那时候 `chat` 很可能已经是**新一代**的连接了。2026-09-12 查出的致命形状：
 *
 *   A 登录 → login 在飞 → A 登出（teardown 把 A 拆了）→ B 登录并连上（ready）
 *   → 几百毫秒后 A 那次 login 才 reject → catch 里 `await teardown()`
 *   → **把 B 正用着的连接拆了**，而 `setStateIf` 因为 stale 被忽略，状态纹丝不动停在 ready。
 *
 * 结果是 `imState() === 'ready'` 但 `chat === null`：面板显示在线、发消息报未连接、
 * 顶栏退回占位、回到前台的自检因为「已经是 ready」直接跳过 —— 不刷新页面永远回不来。
 */
async function teardownOwn(created: Chat | null): Promise<void> {
  if (!created) return
  // 还是我的：走正常的整套拆除（off 掉处理器、清模块级状态）
  if (chat === created) return teardown()
  // 已经被新的一代顶替了：只把自己那个实例送走，一个字都别碰现在活着的连接
  try {
    await created.logout()
  } catch {
    /* 已经掉线时会抛，无所谓 */
  }
  try {
    await created.destroy()
  } catch {
    /* 同上 */
  }
}

/** 退出登录 / 换账号时调。之后顶栏回到占位面板 */
export async function imStop(): Promise<void> {
  invalidate()
  setState('off')
  await teardown()
  // 换人了，未读数必须清 —— 留着会把上一个账号的数字挂在下一个人的顶栏上
  setImUnread(0)
}

/** 用户点「重新连接」 */
export async function imReconnect(): Promise<boolean> {
  // 用户明确点的：把自动重连的节流清掉，否则「刚才自动试过一次」会让这一下没反应
  lastAutoRetry = 0
  // 必须先 invalidate：不作废的话下面那次 ensureImStarted 会复用正在飞的旧尝试，
  // 而那次的赋值会在 teardown 之后把刚清掉的状态又写回去
  invalidate()
  setState('off')
  await teardown()
  return ensureImStarted()
}

function wireEvents(c: Chat, epoch: number) {
  const T = TC!
  const E = T.EVENT
  const on = (event: string, fn: (...args: never[]) => void) => {
    // SDK 会检查 handler.name：箭头函数当参数传进来是匿名的，每个事件都会刷一条
    // 「Non-anonymous Function recommended」。函数的 name 可以重定义，给它补一个就行
    Object.defineProperty(fn, 'name', { value: `im_${event}`, configurable: true })
    handlers.push([event, fn])
    c.on(event, fn)
  }
  /** 事件回调跑在这一代之外，所以每个都先确认自己还算数 */
  const live = () => !isStale(epoch) && chat === c

  on(E.SDK_READY, () => {
    if (!live()) return
    clearReadyWatchdog()
    // 连上了：自动重连的节流归零，之后真的掉线要能立刻重连（见 AUTO_RETRY_MS）
    lastAutoRetry = 0
    setState('ready')
    publishOpener()
    // 昵称同步不在服务端签发接口里做（见 routes/im.js）。失败不影响聊天，不 await
    void syncProfile()
    // 这里刻意**不**主动拉会话列表：状态变成 ready 会让抽屉自己去拉。
    // 第一版在这儿多拉了一次且把结果扔掉，而且那次 emit 通常发生在抽屉订阅之前，
    // 纯浪费一个请求。
    emitVoid(convListeners)
  })

  on(E.SDK_NOT_READY, () => {
    // 断线重连中间会经过这个状态。不改成 error：SDK 自己会重试，
    // 但重连若一直没有结果，connecting 不能成为无出口的状态；给 SDK 一分钟自行恢复，
    // 超时后显示手动重连入口。短暂断网仍由 SDK 无感恢复，不会立刻打断当前连接。
    if (live() && imState() === 'ready') {
      setState('connecting')
      armReadyWatchdog(epoch, RECONNECT_TIMEOUT_MS)
    }
  })

  /** 未读**总数**由 SDK 报，我们只转发。绝不自己 +1 —— 断线重连后本地累加值一定是错的 */
  on(E.TOTAL_UNREAD_MESSAGE_COUNT_UPDATED, (e: { data: number }) => {
    if (!live()) return
    setImUnread(Number(e.data))
  })

  on(E.CONVERSATION_LIST_UPDATED, () => {
    if (live()) emitVoid(convListeners)
  })

  on(E.MESSAGE_RECEIVED, (e: { data: RawIncoming[] }) => {
    if (!live()) return
    const msgs = e.data ?? []
    const ids = new Set(msgs.map((m) => m.conversationID).filter(Boolean) as string[])
    for (const id of ids) emitConv(id)
    void announce(msgs, T)
  })

  /*
    被踢下线。**这里刻意不自动重连**（除了 sig 过期）。

    腾讯控制台的「Web 端最大在线实例数」默认是 1 —— 同一个账号开第二个标签页就会把
    第一个踢掉。这个站用户开多标签是常态（一个在玩、一个在翻游戏库），如果收到
    KICKED_OUT 就自动重登，两个标签会**互相踢来踢去、无限循环**，每轮一次 login 请求，
    很快撞上腾讯的频率限制。所以进 kicked 状态，让用户决定哪个标签在线。
    ⚠️ 真正的解法是去控制台把那个实例数调大。

    USERSIG_EXPIRED 是另一回事 —— sig 过期，重新取一份就好，可以自动。
  */
  on(E.KICKED_OUT, (e: { data: { type: string } }) => {
    if (!live()) return
    const type = e.data?.type ?? ''
    if (type === T.TYPES.KICKED_OUT_USERSIG_EXPIRED) {
      void (async () => {
        invalidate()
        // 拆完先落在 off 上。节流不放行时就停在这儿 —— 用户还有那颗「重新连接」，
        // 而 30 秒后回到前台的自检也会再试一次（都不是死循环）
        setState('off')
        await teardown()
        await ensureImStarted({ auto: true })
      })()
      return
    }
    void (async () => {
      invalidate()
      // 先改状态再拆：teardown 里的 logout + destroy 是两个网络往返，那段时间里
      // UI 不能还显示 ready —— 否则用户在里面打字，发出去的是静默失败
      setState('kicked', type)
      await teardown()
    })()
  })
}

/**
 * 顶栏那条走马灯预览。
 *
 * 四道过滤，每一道都有具体理由：
 *
 *   1. **只要 flow === 'in'**。MESSAGE_RECEIVED 也会推**自己在别的设备上发的**消息，
 *      不判的话你在手机上发一句，电脑顶栏会滚出你自己刚说的话。
 *   2. **只要 C2C**。这一版没有群聊，但事件里将来可能混进来。
 *   3. **抽屉开着就不滚**（见 panelOpen）。
 *   4. **标签页不在前台就不滚**。后台标签的通道是标题里那个 (N)（见 wireTitleBadge）；
 *      在这儿滚一条谁也看不见，等用户切回来时它早停了，反而像丢了消息。
 *
 * 只取**最后一条**：一次事件里可能来好几条（重连后补推），逐条滚会排成一列
 * 谁也读不完，滚最新那条才是通知该有的行为。
 *
 * 昵称走 resolvePeers（我们自己的库，不是腾讯那份 —— 见它的注释）。
 * 命中缓存时是同步的，只有某个人的第一条消息会多一次往返，几十毫秒，对一条
 * 停留几秒的通知无所谓；换来的是**第一条就显示对的名字**。
 */
async function announce(msgs: RawIncoming[], T: ChatNS): Promise<void> {
  if (panelOpen) return
  if (typeof document !== 'undefined' && document.hidden) return
  const inbound = msgs.filter((m) => m.flow === 'in' && m.conversationType === T.TYPES.CONV_C2C)
  const last = inbound[inbound.length - 1]
  if (!last) return

  const from = String(last.from ?? '')
  let nick = ''
  if (from) {
    const named = await resolvePeers([from])
    nick = named.get(from)?.nickname || cleanPeerText(last.nick)
  }
  // 抽屉可能在这次 await 期间被打开了 —— 再判一次，别滚一条盖在抽屉后面的
  if (panelOpen) return
  pushImPreview({ nick, text: textOfMessage(last, T) })
}

/**
 * 一条消息在预览里显示成什么。
 *
 * 和 textOfLast 同一套规矩（文字取 payload.text，其余用 SDK 现成的 messageForShow），
 * 但入参不同 —— 那边拿的是会话上的 lastMessage 摘要，这边是完整的消息对象。
 * 两个都留着，比硬凑一个「什么都能吃」的函数清楚。
 */
function textOfMessage(m: RawIncoming, T: ChatNS): string {
  if (m.type === T.TYPES.MSG_TEXT) return m.payload?.text ?? m.messageForShow ?? ''
  return m.messageForShow ?? ''
}

/**
 * 把本站的昵称和头像同步给腾讯，让对方看到的是人名而不是一串 id。
 *
 * ⚠️ avatar 塞的是**一个 emoji**，不是 URL。腾讯那个字段文档里说是头像地址，但它就是
 * 一个不超过 500 字节的自由字符串，服务端不校验。UI 那边判一下是不是 http 开头，
 * 不是就当文字画 —— 本站的头像本来就是 emoji（users.avatar），没有图片可传。
 *
 * 只在内容变了才写：SDK_READY 不是一次性的，断网、休眠唤醒、切网络都会再来一次，
 * 每次都写一遍完全相同的昵称是在白耗腾讯那边的写频率配额。
 */
async function syncProfile(): Promise<void> {
  const u = getCurrentUser()
  const ownerId = u ? String(u.id) : ''
  const currentChat = chat
  // 账号切换期间旧连接可能还活着；绝不能把新账号的资料写进旧账号的腾讯档案。
  if (!currentChat || !u || boundUserId !== ownerId) return
  const nick = (u.nickname || '').slice(0, 32)
  const avatar = u.avatar || '🕹️'
  const key = `${nick}|${avatar}`
  if (key === syncedProfile) return
  try {
    await currentChat.updateMyProfile({ nick, avatar })
    if (chat !== currentChat || boundUserId !== ownerId) return
    syncedProfile = key
  } catch (e) {
    console.warn('[im] 昵称同步失败（不影响聊天）：', e)
  }
}

/* ---------------- 会话与消息 ---------------- */

/**
 * 对方昵称最多显示多少字。和 users.nickname 的上限（16）留一点余量 ——
 * 这个值可能来自腾讯，而那一份不是我们校验过的。
 */
const PEER_NICK_MAX = 24
/** 控制字符 + 两个会被当成换行的 Unicode 分隔符（同 shared/live-chat.js） */
const CONTROL_CHARS = /[\u0000-\u001f\u007f\u2028\u2029]/g

/**
 * 清洗一段**对方给的**显示文字（昵称）。
 *
 * ⚠️ 腾讯的 userProfile.nick 是对方自己的浏览器 `updateMyProfile` 写进去的，
 * 最长 500 字节、内容腾讯不校验 —— 也就是完全由对方控制。正常路径上我们会用
 * `/api/im/peers`（我们库里的昵称）**覆盖**它，但那一步是装饰性的、允许失败
 * （429 / 离线 / 对方已注销），失败时显示的就是这一份。所以它必须自己先干净：
 *
 *   · **去控制字符**：换行能把会话列表那一行顶成两行，把整个列表挤变形；
 *   · **折叠空白**：一串空格能把昵称推出可视区，看着像个空名字；
 *   · **截断**：一个 500 字节的昵称在聊天窗标题里就是一整块黑条。
 *
 * React 会转义 HTML，所以这里**不是**防 XSS —— 防的是「用显示名把界面弄坏 / 冒名」。
 */
function cleanPeerText(raw: unknown, max = PEER_NICK_MAX): string {
  const s = String(raw ?? '').replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim()
  const points = Array.from(s)
  return points.length <= max ? s : points.slice(0, max).join('')
}

/** C2C 会话 id ↔ 对方 userID */
export const convIdFor = (peerId: string) => `C2C${peerId}`
const peerIdFrom = (convId: string) => (convId.startsWith('C2C') ? convId.slice(3) : '')

/**
 * MESSAGE_RECEIVED 事件里一条消息，只声明我们真的读的字段。
 *
 * 不用 SDK 的 Message 类型：那个类型面很大，而这里只需要五个字段 ——
 * 声明得越窄，SDK 升级时能悄悄改坏我们的地方就越少。
 */
interface RawIncoming {
  conversationID?: string
  conversationType?: string
  /** 'in' = 别人发来的；'out' = **自己在别的设备上发的**，这一路必须滤掉 */
  flow?: string
  from?: string
  nick?: string
  type?: string
  messageForShow?: string
  payload?: { text?: string }
}

interface RawConversation {
  conversationID: string
  type: string
  unreadCount?: number
  userProfile?: { userID?: string; nick?: string; avatar?: string }
  lastMessage?: { lastTime?: number; messageForShow?: string; type?: string; payload?: { text?: string } }
}

function textOfLast(lc: RawConversation['lastMessage'], T: ChatNS): string {
  if (!lc) return ''
  if (lc.type === T.TYPES.MSG_TEXT) return lc.payload?.text ?? lc.messageForShow ?? ''
  // 非文字消息本版不渲染内容，只给个摘要。messageForShow 是 SDK 现成的
  return lc.messageForShow ?? ''
}

/**
 * 拉一次会话列表。只保留单聊 —— 本版没有群。
 *
 * 没连上时**抛**而不是返回空数组：那两种情况在 UI 上完全不同（「还没有消息」
 * 和「连接断了」），返回空数组会把断线渲染成一个空空的收件箱。
 */
export async function listImConversations(): Promise<ImConversation[]> {
  if (!chat || !TC) throw new ImNotConnectedError()
  const T = TC
  const res = (await chat.getConversationList()) as { data?: { conversationList?: RawConversation[] } }
  const list = res?.data?.conversationList ?? []
  const convs = list
    .filter((c) => c.type === T.TYPES.CONV_C2C)
    .map((c) => ({
      id: c.conversationID,
      peerId: c.userProfile?.userID || peerIdFrom(c.conversationID),
      // 腾讯那两份是对方自己写的，先清洗再显示（见 cleanPeerText）
      nick: cleanPeerText(c.userProfile?.nick),
      avatar: cleanPeerText(c.userProfile?.avatar, 4),
      lastText: textOfLast(c.lastMessage, T),
      lastTime: Number(c.lastMessage?.lastTime) || 0,
      unread: Number(c.unreadCount) || 0,
    }))
    .sort((a, b) => b.lastTime - a.lastTime)

  /*
    用**我们自己库里**的昵称 / 头像覆盖腾讯那份。

    腾讯的 userProfile 只有在对方自己连上 IM、由他的浏览器 updateMyProfile 时才会写，
    所以它在三种情况下必然是错的：对方从没开过聊天（空）、对方改过昵称（旧值，
    且要等他下次连 IM 才更新）、头像同理。users 表才是权威源。
    详见服务端 POST /api/im/peers 的注释。

    覆盖而不是「腾讯为空时才填」：改过昵称的那种情况腾讯**不是空的**，是旧的 ——
    第一版就想写成兜底，那样 583476160 改成 LL 之后照样显示 583476160。
  */
  const named = await resolvePeers(convs.map((c) => c.peerId))
  return convs.map((c) => {
    const p = named.get(c.peerId)
    if (!p) return c
    return { ...c, nick: p.nickname || c.nick, avatar: p.avatar || c.avatar }
  })
}

/**
 * 解析一批 peer 的昵称 / 头像。命中缓存的不再请求。
 *
 * **不抛异常**：这一步是「把名字变好看」，失败了应该退回腾讯那份（甚至原始 id），
 * 而不是让整个会话列表拉取失败。第一版让它抛，结果后端 429 一次抽屉就整块变成
 * 「连接失败」—— 那是把一个装饰性步骤做成了关键路径。
 */
async function resolvePeers(ids: string[]): Promise<Map<string, { nickname: string; avatar: string }>> {
  const want = [...new Set(ids.filter(Boolean))]
  const out = new Map<string, { nickname: string; avatar: string }>()
  const missing: string[] = []
  for (const id of want) {
    const hit = peerCache.get(id)
    if (hit) out.set(id, hit)
    else missing.push(id)
  }
  if (!missing.length || !apiEnabled()) return out

  try {
    // 服务端一次最多 50 个，超了它自己会截 —— 会话列表到不了这个量级，不在这儿切片
    const res = await api.post<{ peers: ImPeer[] }>('/api/im/peers', { ids: missing })
    for (const p of res?.peers ?? []) {
      if (!p?.id) continue
      const entry = { nickname: p.nickname ?? '', avatar: p.avatar ?? '' }
      peerCache.set(p.id, entry)
      out.set(p.id, entry)
    }
  } catch (e) {
    console.warn('[im] peer 昵称解析失败（退回腾讯那份）：', e)
  }
  return out
}

/**
 * 把当前用户的昵称 / 头像重新推给腾讯。
 *
 * 为什么要单独暴露：syncProfile 只挂在 SDK_READY 上，也就是**每次连接推一次**。
 * 用户在「编辑资料」里改完昵称时连接早就建好了，没有任何东西会再推一次 ——
 * 于是别人（尤其是别的客户端、以及我们这套解析还没覆盖到的地方）看到的一直是旧名字。
 *
 * syncProfile 内部按 `nick|avatar` 去重，所以没改动时调它是免费的。
 */
export function syncImProfile(): void {
  void syncProfile()
}

interface RawMessage {
  ID: string
  flow: string
  type: string
  time: number
  status?: string
  isRevoked?: boolean
  payload?: { text?: string }
  messageForShow?: string
}

/**
 * 拉一页历史消息。
 *
 * 腾讯的翻页是**游标式**的：传上一次返回的 nextReqMessageID 拿更早的一页，不能按页码跳。
 * `done` 为真表示已经到最早那条。
 */
export async function listImMessages(
  conversationId: string,
  cursor?: string,
): Promise<{ items: ImMessage[]; cursor: string; done: boolean }> {
  if (!chat || !TC) throw new ImNotConnectedError()
  const T = TC
  const res = (await chat.getMessageList({ conversationID: conversationId, nextReqMessageID: cursor })) as {
    data?: { messageList?: RawMessage[]; nextReqMessageID?: string; isCompleted?: boolean }
  }
  const raw = res?.data?.messageList ?? []
  const items = raw
    // 撤回的消息 SDK 仍然会给。本版不做「XX 撤回了一条消息」的占位，直接不显示
    .filter((m) => !m.isRevoked)
    .map<ImMessage>((m) => ({
      id: m.ID,
      mine: m.flow === 'out',
      text: m.type === T.TYPES.MSG_TEXT ? (m.payload?.text ?? '') : (m.messageForShow ?? ''),
      time: Number(m.time) || 0,
      status: m.status === 'unSend' ? 'sending' : m.status === 'fail' ? 'failed' : undefined,
    }))
  return { items, cursor: res?.data?.nextReqMessageID ?? '', done: Boolean(res?.data?.isCompleted) }
}

/** 删除一条会话并清除该用户的聊天记录。清理是用户主动点删除后才发生的。 */
export async function deleteImConversation(conversationId: string): Promise<void> {
  if (!chat) throw new ImNotConnectedError()
  await chat.deleteConversation({ conversationIDList: [conversationId], clearHistoryMessage: true })
}

/**
 * 一条私信最多多少字。
 *
 * ⚠️ 这不是我们想出来的数：腾讯单条文字消息的上限是 **12000 字节**（超了服务端回
 * `ERR_SVR_COMM_BODY_SIZE_LIMIT: 80002`，SDK 源码里那张错误码表就有它），
 * 而 SDK **自己不做任何长度检查** —— 它会老老实实把整段发出去再收一个错误码回来。
 *
 * 没有这道闸时的症状（2026-09-10 修）：粘一篇长文进去 → 气泡显示「发送失败」+ 一颗
 * 「重试」，而重试**永远**失败（内容没变，服务端每次都拒），用户只能猜。
 *
 * 取 1000 而不是贴着 12000：中文一个字 3 字节，1000 字 ≈ 3KB，离上限很远，
 * 而「一条私信」本来就不该是一篇文章。输入框那边用 maxLength=1000（按 UTF-16 码元算，
 * 只会比这个更严）挡在前面，所以这里这一条正常路径永远不会抛。
 */
export const IM_TEXT_MAX = 1000

/** 发一条文字消息。没连上时抛 ImNotConnectedError —— 绝不静默假成功 */
export async function sendImText(peerId: string, text: string): Promise<ImMessage> {
  if (!chat || !TC) throw new ImNotConnectedError()
  const body = text.trim()
  if (!body) throw new Error('消息为空')
  // 超长在这里就拦住，不发出去 —— 发了也只会换回一个 80002，而那条失败是不可重试的
  if (Array.from(body).length > IM_TEXT_MAX) throw new Error(`消息超过 ${IM_TEXT_MAX} 字`)
  const msg = chat.createTextMessage({ to: peerId, conversationType: TC.TYPES.CONV_C2C, payload: { text: body } })
  const res = (await chat.sendMessage(msg)) as { data?: { message?: RawMessage } }
  const m = res?.data?.message
  // 这里**不**手动通知会话列表：SDK 自己会发 CONVERSATION_LIST_UPDATED。
  // 第一版两边都发，于是每发一条消息就拉两次会话列表。
  return {
    id: m?.ID ?? `sent-${Date.now()}`,
    mine: true,
    text: body,
    time: Number(m?.time) || Math.floor(Date.now() / 1000),
  }
}

/** 标记整条会话已读。未读总数由 SDK 通过事件报回来，这里不自己减 */
export async function markImRead(conversationId: string): Promise<void> {
  if (!chat) return
  try {
    await chat.setMessageRead({ conversationID: conversationId })
  } catch (e) {
    console.warn('[im] 标记已读失败：', e)
  }
}

/* ---------------- 从别处发起私信 ---------------- */

let pendingDm: { ownerId: string; peerId: string; nick: string; avatar: string } | null = null

/**
 * 「给这个人发私信」。评论区点头像走这里。
 *
 * 顺序：寄存对方 -> 确保连上 -> 打开抽屉 + 通知抽屉去取。
 * 中间那步可能几百毫秒（拉 sig + 下 SDK + 登录），所以调用方要给 loading。
 */
export async function requestImDm(peer: { peerId: string; nick?: string; avatar?: string }): Promise<boolean> {
  const me = getCurrentUser()
  if (!me || !peer.peerId || peer.peerId === me.id) return false
  const ownerId = String(me.id)
  pendingDm = { ownerId, peerId: peer.peerId, nick: peer.nick ?? '', avatar: peer.avatar ?? '' }
  const ok = await ensureImStarted()
  if (!ok || !panelOpener || String(getCurrentUser()?.id ?? '') !== ownerId || !imReadyForUser(ownerId)) {
    // 连不上就别把目标留在那儿 —— 留着会在下一次打开抽屉时把用户莫名带进一个
    // 几分钟前点过的会话。第一版就是这个毛病，而且还会返回 true。
    pendingDm = null
    return false
  }
  panelOpener()
  // 抽屉可能**本来就开着**，此时 open / state 都没变，光靠 effect 的依赖数组是不会
  // 重跑的。所以单独通知一路，让它去 take。
  emitVoid(dmListeners)
  return true
}

/** 抽屉取走寄存的目标（取一次就清掉） */
export function takePendingImDm(): { peerId: string; nick: string; avatar: string } | null {
  const p = pendingDm
  pendingDm = null
  if (!p || String(getCurrentUser()?.id ?? '') !== p.ownerId || !imReadyForUser(p.ownerId)) return null
  return { peerId: p.peerId, nick: p.nick, avatar: p.avatar }
}

/* ---------------- 按邮箱找人 ---------------- */

/** 找人失败的原因。**用 code 而不是文案**：服务端只会说中文，站里有八种语言 */
export type ImLookupCode = 'bad_email' | 'self' | 'not_found' | 'unusable' | 'rate_limited' | 'disabled' | 'failed'

/**
 * 找人失败。
 *
 * `code` 是给 UI 查文案表用的，`message` 是服务端的中文原话 —— 只进 console，
 * 不直接渲染。第一版曾经把 ApiError.message 直接显示出来，结果一个法语用户
 * 收到了一句中文报错。
 */
export class ImLookupError extends Error {
  readonly code: ImLookupCode
  // message 必须显式标成 string：写成 `message = code` 会让 TS 把形参推成 ImLookupCode，
  // 于是传服务端那句中文原话过不了编译
  constructor(code: ImLookupCode, message: string = code) {
    super(message)
    this.name = 'ImLookupError'
    this.code = code
  }
}

export interface ImPeer {
  id: string
  nickname: string
  avatar: string
}

/** 和服务端 im-lookup.js 里那条保持一致。前端先判一次，省掉一次必然失败的往返和一次限流额度 */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * 按注册邮箱找一个人，用来主动发起会话。
 *
 * ⚠️ 这里**只查人，不建会话**。腾讯的 C2C 会话是「发出第一条消息时才真正存在」的，
 * 所以查到之后前端直接进一个空会话就行 —— 不需要、也没有「创建会话」这个调用。
 * ChatView 首屏拉历史会失败（服务端还没有这条会话），那条路径已经处理过了：
 * 见它 fetchLatest 里 `if (first) setDone(true)` 那段注释。
 *
 * 邮箱在这里就 trim + 转小写，和服务端 normalizeLookupEmail 同一套规则 ——
 * 两边都做，是因为「用户手输的地址」这件事上，任何一边单独可信都不成立。
 */
export async function lookupImUserByEmail(email: string): Promise<ImPeer> {
  const addr = String(email ?? '').trim().toLowerCase()
  if (!EMAIL_RE.test(addr)) throw new ImLookupError('bad_email')
  if (!apiEnabled()) throw new ImLookupError('disabled')

  const me = getCurrentUser()
  // 自己的邮箱在本地就能判掉，不必为此花一次限流额度。
  // 但服务端那条判断**不能因此删掉** —— 这里能改，那里不能。
  if (me?.email && String(me.email).toLowerCase() === addr) throw new ImLookupError('self')

  try {
    const peer = await api.post<ImPeer>('/api/im/lookup', { email: addr })
    if (!peer?.id) throw new ImLookupError('failed', '响应里没有 id')
    return peer
  } catch (e) {
    if (e instanceof ImLookupError) throw e
    if (e instanceof ApiError) {
      const code = (e.data as { code?: string } | null)?.code
      // 认服务端给的 code；没有 code（网关的 502、被兜底成 HTML 的响应）就按状态码兜一下
      throw new ImLookupError((code as ImLookupCode) || (e.status === 404 ? 'not_found' : 'failed'), e.message)
    }
    throw new ImLookupError('failed', e instanceof Error ? e.message : String(e))
  }
}

/* ---------------- 空闲时自动连 + 后台也能收到 ---------------- */

let idleScheduled = false
let ambientWired = false

/**
 * 登录之后在浏览器空闲时把 IM 连起来。
 *
 * 不在登录成功那一刻就连：IM SDK 只在登录后的空闲启动阶段下载，避免和首屏资源抢带宽。
 * requestIdleCallback 等到主线程真空下来；没有它（Safari 长期不支持）就退回一个
 * 3 秒的 setTimeout —— 比首屏抢带宽晚，比用户找到那颗按钮早。
 *
 * 幂等：多次调用只排一次。
 */
export function startImWhenIdle(): void {
  if (typeof window === 'undefined') return
  wireAmbient()
  if (idleScheduled) return
  if (!getCurrentUser() || !apiEnabled()) return
  idleScheduled = true
  const go = () => {
    idleScheduled = false
    void ensureImStarted({ auto: true })
  }
  const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => void })
    .requestIdleCallback
  if (typeof ric === 'function') ric(go, { timeout: 8000 })
  else window.setTimeout(go, 3000)
}

/** 标题上的未读前缀，形如 `(3) `。用它把用户自己看到的标题和我们加的前缀区分开 */
const TITLE_BADGE = /^\(\d+\+?\)\s+/

/**
 * 标签页在后台时，用户唯一看得到的就是**标题**。所以未读数写进 document.title。
 *
 * 为什么要 MutationObserver：services/seo.ts 在每次换页时都会整条重写 document.title，
 * 会把我们加的前缀冲掉。监听 <title> 的变化、发现不是自己写的就重新贴一次 ——
 * 比去改 seo.ts 干净（那边不该知道 IM 的存在）。
 *
 * 死循环的防护是「想写的和现在的一样就不写」：自己那次写入触发的回调会原样退出。
 *
 * 没用浏览器通知（Notification API）：那要先向用户要权限，没经他同意就弹权限框
 * 是最招人烦的一类交互。想要的话应该做成设置里的一个开关。
 */
function wireTitleBadge() {
  if (typeof document === 'undefined') return
  const titleEl = document.querySelector('title')
  let base = document.title.replace(TITLE_BADGE, '')

  const apply = () => {
    const label = imUnreadLabel(getImUnread())
    const want = label ? `(${label}) ${base}` : base
    if (document.title !== want) document.title = want
  }

  onImChange(apply)
  if (titleEl) {
    new MutationObserver(() => {
      const stripped = document.title.replace(TITLE_BADGE, '')
      if (stripped === base) return // 自己写的，忽略
      base = stripped
      apply()
    }).observe(titleEl, { childList: true, characterData: true, subtree: true })
  }
  apply()
}

/**
 * 回到前台时自检一次。
 *
 * 桌面浏览器会节流后台标签页的定时器，移动端更会直接冻结整个页面 —— SDK 的心跳
 * 可能早断了而它自己还没反应过来。切回来时如果不是 ready 就重连一次。
 *
 * ready / connecting 不动：SDK 自己有重连逻辑，插一脚只会打断它。
 * kicked / unavailable 也不动：那两种要用户决定，自动重连正是要避免的事。
 */
function wireVisibility() {
  if (typeof document === 'undefined') return
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return
    if (!getCurrentUser() || !apiEnabled()) return
    const s = imState()
    if (s === 'ready' || s === 'connecting' || s === 'kicked' || s === 'unavailable') return
    // 节流现在统一由 ensureImStarted 的 auto 分支管（见那边的注释），这里不再自己判 ——
    // 两处各判一次会把额度消耗两遍
    void ensureImStarted({ auto: true })
  })
}

/** 标题未读数、前台自检、顶栏接线，只装一次，且不依赖有没有登录 */
function wireAmbient() {
  if (ambientWired) return
  ambientWired = true
  wireTitleBadge()
  wireVisibility()
  /*
    把状态机镜像给顶栏那颗按钮（services/im.ts 是零 import 的接缝，它自己看不到状态机）。

    没有这一行的话，顶栏只知道「opener 有没有」，而 opener 只在 SDK_READY 之后才注册 ——
    连接中、限流、腾讯登录失败、被踢，六种状态在顶栏上长得一模一样，全是那句
    「站内消息正在做」。见 services/im.ts 里 ImStatus 的注释。
  */
  setImStatus(imState())
  onImStateChange(() => setImStatus(imState()))
  /*
    把「重新连接」交给接缝。imReconnect 本来写得很完整（清节流、invalidate、
    teardown、重连），但全站只有一个调用点 —— 在抽屉里，而抽屉恰恰在连不上时打不开。
  */
  registerImRetry(() => {
    void imReconnect()
  })
}
