/**
 * IM 的**接缝**。现在这里没有任何通信逻辑 —— 它存在的意义是把「顶栏那颗按钮」
 * 和「将来真正的 IM 实现」彻底解耦：顶栏只认这个模块，不认 socket、不认协议、
 * 不认消息结构。真接 IM 的时候只往下面两个口子里插，顶栏一行都不用改。
 *
 * **零 import**，和 services/hotkeys.ts、services/padKeys.ts 同一个理由：
 * 以后要在 node 里测未读数的合并逻辑，直接 import 就行，不需要浏览器。
 *
 * ## 给界面层的口子
 *
 * 1. `registerImOpener(fn)` —— IM 面板挂载时把「怎么打开我」交上来。
 *    没人注册时 `openIm()` 返回 false，顶栏据此显示一个「即将上线」的占位面板，
 *    而不是给一颗点了没反应的按钮（那比没有更糟）。
 * 2. `setImUnread(n)` —— IM 那边收到新消息就报个数，顶栏的红点自己会跟上。
 *    刻意做成「报总数」而不是「+1」：断线重连之后客户端本地的累加值一定是错的，
 *    唯一可靠的做法是让服务端告诉你现在到底有几条未读。
 * 3. `requestImPanelLoad()` —— 用户碰到消息入口时通知 Layout 提前加载抽屉；平时由 Layout 延后挂载，
 *    这样非首屏依赖不会挤进首页请求链，而登录后的 IM 生命周期仍由常驻抽屉接管。
 */

/** 红点上最多显示到几，再多就是 99+。IM 里未读上千是常态，全写出来会把按钮撑坏 */
export const IM_UNREAD_CAP = 99

/* ---------------- 打开面板 ---------------- */

type ImOpener = () => void

let opener: ImOpener | null = null

/* ---------------- 延后抽屉模块，直到用户表达意图 ---------------- */

const imPanelLoadListeners = new Set<() => void>()
let imPanelLoadRequested = false

/** 首次指向消息入口时通知 Layout 提前加载抽屉；事件只记本页生命周期，不写入持久存储。 */
export function requestImPanelLoad(): void {
  if (imPanelLoadRequested) return
  imPanelLoadRequested = true
  for (const listener of [...imPanelLoadListeners]) {
    try {
      listener()
    } catch {
      /* 加载提示不能影响顶栏按钮的状态面板 */
    }
  }
}

/** Layout 挂载时订阅；若首次交互发生在订阅前，立即补发一次请求。 */
export function onImPanelLoadRequest(listener: () => void): () => void {
  imPanelLoadListeners.add(listener)
  if (imPanelLoadRequested) listener()
  return () => imPanelLoadListeners.delete(listener)
}

/**
 * IM 面板注册「怎么打开我」。返回注销函数。
 *
 * 后注册的覆盖先注册的，注销时只有「当前这个就是我」才真的清掉 ——
 * React 严格模式下 effect 会跑两遍（挂、卸、再挂），不判一下会把新的那次注销掉，
 * 表现是开发模式下按钮突然又变回占位面板。
 */
export function registerImOpener(fn: ImOpener): () => void {
  opener = fn
  // ⚠️ 必须广播：顶栏按钮的 aria-haspopup 和「点了会发生什么」全看这个值，
  // 以前它是静默改的，于是连上之后顶栏那一帧不会重渲染 —— 用户点下去还是占位面板
  emit()
  return () => {
    if (opener === fn) {
      opener = null
      emit()
    }
  }
}

/** IM 到底接上了没有。顶栏用它决定是打开面板还是显示占位 */
export function imReady(): boolean {
  return opener !== null
}

/** 打开 IM。返回 false = 还没接上，调用方自己兜底 */
export function openIm(): boolean {
  if (!opener) return false
  try {
    opener()
  } catch {
    // IM 那边炸了不该让顶栏跟着白屏
    return false
  }
  return true
}

/* ---------------- 抽屉开关状态（顶栏按钮据此变成蓝色收起键） ---------------- */
let panelOpen = false
let closer: (() => void) | null = null

/** 抽屉汇报开关状态；值没变时不广播，免得顶栏白重渲染 */
export function setImPanelOpen(open: boolean): void {
  if (panelOpen === open) return
  panelOpen = open
  emit()
}

/** 抽屉此刻是否打开 */
export function imPanelOpen(): boolean {
  return panelOpen
}

/** 注册抽屉的关闭函数，并返回对应的注销函数 */
export function registerImCloser(fn: () => void): () => void {
  closer = fn
  return () => {
    if (closer === fn) closer = null
  }
}

/** 收起抽屉；没有注册关闭函数时返回 false */
export function closeIm(): boolean {
  if (!closer) return false
  try {
    closer()
  } catch {
    return false
  }
  return true
}

/* ---------------- 连接状态（顶栏用来说真话） ---------------- */

/**
 * 顶栏能看到的连接状态。取值和 imSession 的 ImState 一致，但**这里不 import 它** ——
 * 本模块零 import 是刻意的（见文件头）。imClient 负责把状态镜像过来。
 *
 * ## 为什么要有这一层
 *
 * 2026-09-12 之前，顶栏只知道「opener 有没有注册」，而 opener 只在 SDK_READY 之后才注册。
 * 于是**六种状态被压成了一句「站内消息正在做，很快就能在这儿聊天」**：
 * 没配密钥、限流 429、腾讯登录失败、卡在连接中、被踢下线、正在连 —— 全都长一个样，
 * 而且那句话对一个已登录、功能其实早就上线的用户来说是**假话**。
 * 用户看到「正在做」就不会再点第二次，也不会来报障 —— 它劝退了唯一能让你发现故障的信号。
 */
export type ImStatus = 'off' | 'connecting' | 'ready' | 'error' | 'kicked' | 'unavailable'

let status: ImStatus = 'off'

export function getImStatus(): ImStatus {
  return status
}

/** imClient 在状态机变化时调这个。其它人别调 */
export function setImStatus(next: ImStatus): void {
  if (next === status) return
  status = next
  emit()
}

/* ---------------- 重试（让「重新连接」不必躲在抽屉里） ---------------- */

type ImRetry = () => unknown

let retry: ImRetry | null = null

/**
 * IM 实现层把「怎么（重新）连」交上来。
 *
 * 有了它，顶栏那颗按钮在连不上 / 被踢时就能自己给出一个可点的出口 ——
 * 以前「重新连接」只存在于抽屉里，而抽屉恰恰在连不上时**打不开**，
 * 那颗按钮等于不存在。
 */
export function registerImRetry(fn: ImRetry): () => void {
  retry = fn
  return () => {
    if (retry === fn) retry = null
  }
}

/** 让 IM 再试一次。返回 false = 实现层还没接上 */
export function retryIm(): boolean {
  if (!retry) return false
  try {
    retry()
  } catch {
    return false
  }
  return true
}

/* ---------------- 未读数 ---------------- */

let unread = 0
const listeners = new Set<() => void>()

/**
 * 订阅**顶栏关心的一切**变化：未读数、连接状态、IM 有没有接上。
 *
 * 三者共用一个监听者集合是有意的 —— 顶栏那颗按钮的样子由它们共同决定，
 * 分成三路订阅只会让调用方写三遍一样的 useSyncExternalStore。
 */
export function onImChange(fn: () => void): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

/** 通知所有订阅者。拷一份再遍历：监听者在回调里退订是常事（React 的 cleanup 就会） */
function emit(): void {
  for (const fn of [...listeners]) {
    try {
      fn()
    } catch {
      /* 一个监听者炸了不该连累其他人 */
    }
  }
}

export function getImUnread(): number {
  return unread
}

/**
 * 报当前未读**总数**（不是增量）。非法值一律当 0，别让一个 NaN 把红点变成「NaN」。
 */
export function setImUnread(next: number): void {
  const n = Number.isFinite(next) ? Math.max(0, Math.floor(next)) : 0
  if (n === unread) return
  unread = n
  emit()
}

/** 红点上显示的文字。0 返回空串（调用方据此决定不画） */
export function imUnreadLabel(n: number = unread): string {
  if (n <= 0) return ''
  return n > IM_UNREAD_CAP ? `${IM_UNREAD_CAP}+` : String(n)
}

/* ---------------- 新消息预览（顶栏气泡上的走马灯） ---------------- */

/** 预览里最多带多少字。一条 2000 字的消息不该产出一个两分钟的走马灯 */
export const IM_PREVIEW_MAX = 140

export interface ImPreview {
  /**
   * 递增序号。**这是给 React 当 key 用的，不是装饰。**
   *
   * 连着收到两条一样的「哈喽」时，nick 和 text 都没变，React 会复用同一个节点 ——
   * CSS 动画不会重新播，用户看不出来有新消息。序号变了才会重挂、动画才会重头跑。
   */
  seq: number
  /** 发件人昵称。解析不出来时是空串，调用方自己兜底文案 */
  nick: string
  text: string
}

let previewSeq = 0
const previewListeners = new Set<(p: ImPreview) => void>()

/** 订阅新消息预览。返回退订函数 */
export function onImPreview(fn: (p: ImPreview) => void): () => void {
  previewListeners.add(fn)
  return () => {
    previewListeners.delete(fn)
  }
}

/**
 * 广播一条新消息预览。
 *
 * **不留状态**：这是个事件，不是可读取的当前值。存下来的话，用户切个页面
 * 顶栏重挂就会把几分钟前那条消息又滚一遍 —— 那不是通知，是骚扰。
 * 没有监听者时（顶栏不在，比如沉浸模式）这一条就是丢掉，也是对的。
 *
 * 空文本直接忽略：非文字消息 messageForShow 可能是空的，滚一条空白毫无意义。
 */
export function pushImPreview(input: { nick?: string; text?: string }): void {
  const text = String(input.text ?? '').replace(/\s+/g, ' ').trim().slice(0, IM_PREVIEW_MAX)
  if (!text) return
  previewSeq += 1
  const p: ImPreview = { seq: previewSeq, nick: String(input.nick ?? '').trim(), text }
  // 拷一份再遍历，同 setImUnread
  for (const fn of [...previewListeners]) {
    try {
      fn(p)
    } catch {
      /* 一个监听者炸了不该连累其他人 */
    }
  }
}
