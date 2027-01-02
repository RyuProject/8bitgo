import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { cx } from '@/lib/format'
import { lockBodyScroll } from '@/lib/scrollLock'
import { fmt, useT } from '@/services/i18n'
import { fetchCommentReplies, timeAgo, type CommentReplyNotice } from '@/services/comments'
import { useLang } from '@/services/lang'
import { gameTitle, postTitle } from '@/services/i18nData'
import { GameTitleBadges } from '@/components/GameTitleBadges'
import { useAuthReady, useCurrentUser } from '@/services/authSession'
import { avatarForShow } from '../../../shared/avatar.js'
import { useShell } from '@/components/layout/ShellContext'
import { ImIcon } from './ImIcon'
import { registerImCloser, setImPanelOpen } from '@/services/im'
import {
  convIdFor,
  deleteImConversation,
  ImLookupError,
  ImNotConnectedError,
  imReconnect,
  imReadyForUser,
  imState,
  imStateDetail,
  IM_TEXT_MAX,
  imStop,
  listImConversations,
  listImMessages,
  lookupImUserByEmail,
  markImRead,
  onImConversationsChange,
  onImDmRequest,
  onImMessagesChange,
  onImStateChange,
  registerImPanel,
  reportImPanelOpen,
  sendImText,
  startImWhenIdle,
  syncImProfile,
  takePendingImDm,
  type ImConversation,
  type ImLookupCode,
  type ImMessage,
  type ImPeer,
  type ImState,
} from '@/services/imClient'

const SUPPORT_EMAIL = 'yeahcore@yeah.net'
const SUPPORT_NICK = '8bitgo'
const SUPPORT_DISMISSED_KEY = '8bitgo:im-support-dismissed:v1'

type ConversationListItem = ImConversation & { support?: boolean }

/**
 * 站内消息的右侧抽屉。
 *
 * ## 结构上的几个选择
 *
 * 1. **一直挂着、用 transform 滑出**，照 layout/Sidebar.tsx 的写法。条件渲染
 *    （像 AuthModal 那样 `if (!open) return null`）省内存但没有收起动画 ——
 *    一个从右边划出来的面板，收起时直接消失很突兀。
 *
 * 2. **`role="dialog"` 只在打开时才挂上。**这不是洁癖，是个真坑：
 *    emulator/scrollGuard.ts 用 `document.querySelector('[role="dialog"]')` 判断
 *    「页面上是不是开着模态框」，开着就整套让位（方向键交还给页面）。这个面板一直在
 *    DOM 里，role 常驻会让那个守卫**永久失效** —— 玩游戏按方向键会滚动页面。
 *
 * 3. **收起时加 `inert`。**只有 `aria-hidden` + `pointer-events-none` 是不够的：
 *    那两个都不影响键盘焦点，于是关着的抽屉里那些按钮和输入框**仍然在 Tab 顺序里**，
 *    而读屏又拒绝念它们（axe 的 aria-hidden-focus 违规，也是「焦点凭空消失」的经典成因）。
 *    inert 一次解决焦点、点击和辅助技术三件事。React 19 支持布尔写法。
 *
 * 4. **不锁 body 滚动。**仓库里已经有两份互相冲突的滚动锁（ShellContext 会无条件把
 *    overflow 写回 ''，AuthModal 那份存旧值再还原），再加第三份只会更糟。遮罩已经挡住
 *    了背后的交互。
 *
 * 5. **不做 React.lazy。**SDK 是在 services/imClient.ts 里动态 import 的，主包里只有
 *    这个组件的 UI 代码（几 KB）。再套一层 lazy 只会让点开抽屉多一次网络往返。
 */
export function ImPanel() {
  const t = useT()
  const user = useCurrentUser()
  const authReady = useAuthReady()
  const { immersive } = useShell()
  const userId = user?.id
  const isSupportAccount = String(user?.email ?? '').trim().toLowerCase() === SUPPORT_EMAIL
  const lang = useLang()

  const [open, setOpen] = useState(false)
  /**
   * 打开过没有。**只从 false 变 true，不会变回去。**
   *
   * 抽屉一直挂着，如果内容也一直渲染，「正在连接…」这句会被 SSR 进**每一个页面**的
   * HTML —— 爬虫在每个页面正文里都能读到它，纯噪声。所以首次打开前只渲染空壳；
   * 打开过之后一直留着，这样收起时还有内容跟着滑出去。
   */
  const [mounted, setMounted] = useState(false)
  // 手机上（< sm）抽屉是整屏的，等同模态层：锁住背后页面，否则列表滚到头会带着整页一起滚
  useEffect(() => {
    if (!open || typeof window === 'undefined') return
    if (!window.matchMedia('(max-width: 639.98px)').matches) return
    return lockBodyScroll()
  }, [open])
  const [state, setState] = useState<ImState>(() => imState())
  /** 和 state 一起取：detail 不是 React state，只订阅 state 会让第二个错误显示第一个的细节 */
  const [detail, setDetail] = useState(() => imStateDetail())
  const [convs, setConvs] = useState<ImConversation[]>([])
  const [convsOwnerId, setConvsOwnerId] = useState<string | null>(null)
  const [convError, setConvError] = useState(false)
  const convRequestSeq = useRef(0)
  const [replyNotices, setReplyNotices] = useState<CommentReplyNotice[]>([])
  const [replyNoticeOwner, setReplyNoticeOwner] = useState<string | null>(null)
  const [replyNoticeStatus, setReplyNoticeStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle')
  const replyRequestSeq = useRef(0)
  const replyNoticeOwnerRef = useRef<string | null>(null)
  const replyUserRef = useRef(userId)
  replyUserRef.current = userId
  const userIdRef = useRef(userId)
  userIdRef.current = userId
  const [supportPeer, setSupportPeer] = useState<ImPeer | null>(null)
  const [supportDismissed, setSupportDismissed] = useState(false)
  const [supportBusy, setSupportBusy] = useState(false)
  const [supportError, setSupportError] = useState('')
  const supportLookup = useRef<Promise<ImPeer> | null>(null)
  /** 「按邮箱找人」那一行展开了没有。收起是默认态：绝大多数时候用户是来看会话的 */
  const [composeOpen, setComposeOpen] = useState(false)
  const [emailDraft, setEmailDraft] = useState('')
  const [lookupBusy, setLookupBusy] = useState(false)
  /** 已经本地化好的报错文案。存字符串而不是 code —— 切语言不会重渲染这一句，存 code 反而会留着旧语言 */
  const [lookupError, setLookupError] = useState('')
  const emailRef = useRef<HTMLInputElement>(null)
  const emailHintId = useId()
  const [active, setActive] = useState<{ ownerId: string; id: string; peerId: string; nick: string; avatar: string } | null>(null)
  const activeForUser = active?.ownerId === userId ? active : null
  const readyForUser = imReadyForUser(userId) && state === 'ready'
  const stateForUser: ImState = state === 'ready' && !readyForUser ? 'connecting' : state
  const currentConvs = convsOwnerId === userId ? convs : []
  /** 打开抽屉前焦点在哪。关闭时还回去 —— 不还的话焦点会留在刚被 inert 掉的子树里 */
  const returnFocus = useRef<HTMLElement | null>(null)
  const panelRef = useRef<HTMLElement>(null)

  useEffect(() => {
    if (!userId || typeof window === 'undefined') {
      setSupportDismissed(false)
      return
    }
    try {
      setSupportDismissed(window.localStorage.getItem(`${SUPPORT_DISMISSED_KEY}:${userId}`) === '1')
    } catch {
      // 隐藏状态只影响本地提示；浏览器禁用存储时仍允许照常使用 IM。
      setSupportDismissed(false)
    }
  }, [userId])

  /* ---------------- 注册与生命周期 ---------------- */

  const doOpen = useCallback(() => {
    returnFocus.current = (document.activeElement as HTMLElement) ?? null
    setMounted(true)
    setOpen(true)
  }, [])

  const doClose = useCallback(() => {
    setOpen(false)
    // 关掉时把找人那一行复位。留着的话下次打开会看到一个上次输了一半的邮箱和一句旧报错
    setComposeOpen(false)
    setEmailDraft('')
    setLookupError('')
    setLookupBusy(false)
    // 焦点还给打开它的那颗按钮。inert 生效之后焦点会被浏览器丢到 body 上，
    // 用户再按 Tab 会从头开始 —— 对键盘用户来说等于迷路。
    const el = returnFocus.current
    returnFocus.current = null
    requestAnimationFrame(() => el?.focus?.())
  }, [])

  // 把「怎么打开我」交给 imClient；它连上腾讯之后会再转交给顶栏按钮
  useEffect(() => registerImPanel(doOpen), [doOpen])

  /*
    告诉 imClient 抽屉开着没有，它据此决定要不要在顶栏滚新消息预览。

    这个抽屉是 `inset-y-0 right-0 z-[61]`，**把顶栏右侧盖住了** ——
    开着的时候那条预览会滚在抽屉背后，动画白跑；而且用户正在看聊天，
    再通知一遍是多余的。

    卸载时汇报 false：组件没了就没有开着的抽屉，不还原的话（比如进沉浸模式
    整条顶栏和抽屉一起卸掉）那个标志会永久卡在 true，预览再也不出现。
  */
  useEffect(() => {
    reportImPanelOpen(open)
    setImPanelOpen(open)
    return () => {
      reportImPanelOpen(false)
      setImPanelOpen(false)
    }
  }, [open])

  useEffect(() => registerImCloser(doClose), [doClose])

  useEffect(() => {
    if (!open || typeof document === 'undefined') return
    const root = document.documentElement
    root.dataset.imDrawer = 'open'
    return () => {
      delete root.dataset.imDrawer
    }
  }, [open])

  useEffect(
    () =>
      onImStateChange(() => {
        setState(imState())
        setDetail(imStateDetail())
      }),
    [],
  )

  /*
    登录后空闲时把连接建起来（幂等）。同时这一步会装上标题未读数、回到前台的自检、
    以及顶栏那条状态镜像。

    ⚠️ 依赖是 `user?.id` 不是 `user`：useCurrentUser 每次 notify 都返回**新对象**
    （收藏一个游戏、开一局游戏都会触发），用对象会让这个 effect 跟着乱跑。
    以前那样写的后果不只是空转 —— 它每次都会重新排一次连接尝试，把
    AUTO_RETRY_MS 的节流整个绕过去，后端出错时能把 30 次/小时的 sig 额度烧光。
    （ensureImStarted 那边现在也自己挡了一道，两道都要留着。）
  */
  const myId = user?.id
  useEffect(() => {
    if (myId) startImWhenIdle()
  }, [myId])

  // 账号切换时先隔离组件内存的数据；异步回包还要经过 userId + 序号双重校验。
  const previousUserId = useRef(userId)
  useEffect(() => {
    if (previousUserId.current === userId) return
    previousUserId.current = userId
    convRequestSeq.current += 1
    setConvs([])
    setConvsOwnerId(null)
    setConvError(false)
    setActive(null)
    setComposeOpen(false)
    setEmailDraft('')
    setLookupError('')
    setSupportError('')
    setSupportBusy(false)
  }, [userId])

  /*
    资料改了就把新昵称 / 头像重新推给腾讯。

    为什么需要这一段：imClient 里的 syncProfile 只挂在 SDK_READY 上 ——
    **每次连接推一次**。而用户在「编辑资料」里改昵称时连接早就建好了，
    没有任何东西会再推一次，于是别人看到的一直是他注册时那个自动生成的昵称。
    （真实案例：583476160@qq.com 注册的号昵称被切成 `583476160`，
    改成 `LL` 之后对方的聊天窗标题还是 `583476160`。）

    ⚠️ 依赖数组用 nickname / avatar 两个**值**，不是 user 对象：
    useCurrentUser 每次 notify 都返回新引用（收藏、金币变动都会触发），
    用对象会让这个 effect 空跑很多次。syncProfile 内部还按 `nick|avatar` 去重，
    所以真的没变时它是免费的。
  */
  const myNick = user?.nickname
  const myAvatar = user?.avatar
  useEffect(() => {
    if (myNick) syncImProfile()
  }, [myNick, myAvatar])

  /*
    退出登录：收掉连接、关掉面板。

    ⚠️ 必须等 authReady。useCurrentUser 的 SSR / 首帧快照恒为 null（见 services/auth.ts），
    只判 `!user` 的话每次页面加载都会先当成「已登出」调一次 imStop() ——
    白跑一趟是小事，真正的问题是它会和空闲时那次连接抢，正好落在那个跨账号竞态里。
  */
  useEffect(() => {
    if (!authReady || user) return
    setOpen(false)
    setActive(null)
    setConvs([])
    setConvsOwnerId(null)
    setComposeOpen(false)
    setEmailDraft('')
    setLookupError('')
    void imStop()
  }, [authReady, user])

  // 进沉浸模式时收起：那时顶栏整条都不在了，留一个关不掉的面板很怪
  useEffect(() => {
    if (immersive) setOpen(false)
  }, [immersive])

  // 打开时把焦点移进面板。不移的话键盘用户得从顶栏一路 Tab 穿过整页正文才够得到它
  useEffect(() => {
    if (!open) return
    const el = panelRef.current
    if (!el) return
    const first = el.querySelector<HTMLElement>('textarea, button, [href]')
    requestAnimationFrame(() => (first ?? el).focus?.())
  }, [open, activeForUser])

  // Esc 关闭
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      /*
        输入法组字期间的 Esc 是「取消候选词」，不是「关闭面板」。
        中日文用户每打错一个词都会按它 —— 不判的话 ChatView 会被卸载，
        整条草稿跟着没了（draft 是组件 state，而 key={activeForUser?.id} 会强制重挂）。
        Enter 那边一开始就判了 isComposing，这里最初漏了。
      */
      if (e.isComposing) return
      /*
        逐层退出，和返回键的直觉一致：
        会话 -> 列表 -> 关面板；找人那一行展开时，先收它。

        ⚠️ 找人行只在列表视图里存在，所以它和 activeForUser 天然互斥，
        两个分支的先后顺序其实无所谓 —— 但写成串行的 else if 而不是两个独立 if，
        是为了保证「一次 Esc 只退一层」。
      */
      if (activeForUser) setActive(null)
      else if (composeOpen) setComposeOpen(false)
      else doClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, activeForUser, composeOpen, doClose])

  /* ---------------- 会话列表 ---------------- */

  const reload = useCallback(async () => {
    const ownerId = userId
    if (!ownerId || !imReadyForUser(ownerId)) return
    const requestSeq = ++convRequestSeq.current
    const isCurrent = () => userIdRef.current === ownerId && convRequestSeq.current === requestSeq && imReadyForUser(ownerId)
    try {
      const next = await listImConversations()
      if (!isCurrent()) return
      setConvs(next)
      setConvsOwnerId(ownerId)
      setConvError(false)
    } catch (e) {
      if (!isCurrent()) return
      // 没连上和「一条会话都没有」在界面上是两件事，不能都渲染成空列表
      if (e instanceof ImNotConnectedError) setConvError(true)
      else console.warn('[im] 会话列表拉取失败：', e)
    }
  }, [userId])

  const reloadReplyNotices = useCallback(async (quiet = false) => {
    if (!userId) {
      replyRequestSeq.current += 1
      setReplyNotices([])
      replyNoticeOwnerRef.current = null
      setReplyNoticeOwner(null)
      setReplyNoticeStatus('idle')
      return
    }
    const requestSeq = ++replyRequestSeq.current
    if (!quiet) {
      setReplyNoticeStatus('loading')
      if (replyNoticeOwnerRef.current !== userId) {
        replyNoticeOwnerRef.current = userId
        setReplyNotices([])
        setReplyNoticeOwner(userId)
      }
    }
    try {
      const items = await fetchCommentReplies()
      if (requestSeq !== replyRequestSeq.current || replyUserRef.current !== userId) return
      setReplyNotices(items)
      replyNoticeOwnerRef.current = userId
      setReplyNoticeOwner(userId)
      setReplyNoticeStatus('ready')
    } catch (e) {
      if (requestSeq !== replyRequestSeq.current || replyUserRef.current !== userId) return
      // 轮询失败时保留已有提醒；首次加载或手动重试失败才显示错误态。
      setReplyNoticeStatus((current) => (quiet && current === 'ready' ? 'ready' : 'error'))
      if (!quiet) console.warn('[comments] 回复提醒加载失败：', e)
    }
  }, [userId])

  useEffect(() => {
    if (!open) return
    void reloadReplyNotices()
    if (!userId) return
    // 抽屉保持打开时也能看到新回复；隐藏标签页不轮询，避免白耗请求。
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void reloadReplyNotices(true)
    }, 60_000)
    return () => window.clearInterval(timer)
  }, [open, userId, reloadReplyNotices])

  useEffect(() => {
    if (!readyForUser) return
    void reload()
    return onImConversationsChange(() => void reload())
  }, [readyForUser, reload])

  /**
   * 从评论区点头像进来的：把寄存的目标取走，直接进那条会话。
   *
   * 三个触发源都要接：抽屉刚打开、连接刚就绪、以及**抽屉本来就开着时**又点了一次头像
   * （那种情况 open 和 state 都没变，只靠依赖数组是不会重跑的）。
   */
  const takeDm = useCallback(() => {
    if (!userId || !imReadyForUser(userId)) return
    const p = takePendingImDm()
    if (p) setActive({ ownerId: userId, id: convIdFor(p.peerId), peerId: p.peerId, nick: p.nick, avatar: p.avatar })
  }, [userId])
  useEffect(() => {
    if (open && readyForUser) takeDm()
  }, [open, readyForUser, takeDm])
  useEffect(() => onImDmRequest(takeDm), [takeDm])

  /* ---------------- 按邮箱找人 ---------------- */

  /**
   * code -> 本地文案。**一定要有 default** —— 服务端将来多回一个 code，
   * 这里漏掉的话用户会看到一句空白的红字，比看到「查找失败」还糟。
   */
  const lookupText = useCallback(
    (code: ImLookupCode | string): string => {
      switch (code) {
        case 'bad_email':
          return t.im.emailInvalid
        case 'self':
          return t.im.emailSelf
        case 'not_found':
          return t.im.emailNotFound
        case 'unusable':
          return t.im.emailUnusable
        case 'rate_limited':
          return t.im.emailTooOften
        default:
          return t.im.emailFailed
      }
    },
    [t],
  )

  const resolveSupportPeer = useCallback((): Promise<ImPeer> => {
    if (supportPeer) return Promise.resolve(supportPeer)
    if (!supportLookup.current) {
      supportLookup.current = lookupImUserByEmail(SUPPORT_EMAIL)
        .then((peer) => {
          setSupportPeer(peer)
          setSupportError('')
          return peer
        })
        .catch((e) => {
          supportLookup.current = null
          throw e
        })
    }
    return supportLookup.current
  }, [supportPeer])

  // 只在用户打开消息抽屉时查一次固定反馈账号，避免每个页面加载都消耗邮箱查找额度。
  useEffect(() => {
    if (!open || !readyForUser || !userId || isSupportAccount || supportPeer) return
    const ownerId = userId
    void resolveSupportPeer().catch((e) => {
      if (userIdRef.current !== ownerId) return
      setSupportError(lookupText(e instanceof ImLookupError ? e.code : 'failed'))
      if (!(e instanceof ImLookupError)) console.warn('[im] 反馈联系人查找失败：', e)
    })
  }, [open, readyForUser, userId, isSupportAccount, supportPeer, resolveSupportPeer, lookupText])

  const openSupportChat = useCallback(async () => {
    const ownerId = userId
    if (!ownerId || !imReadyForUser(ownerId)) return
    try {
      const peer = await resolveSupportPeer()
      if (userIdRef.current !== ownerId || !imReadyForUser(ownerId)) return
      setSupportError('')
      setActive({ ownerId, id: convIdFor(peer.id), peerId: peer.id, nick: SUPPORT_NICK, avatar: peer.avatar })
    } catch (e) {
      if (userIdRef.current !== ownerId) return
      setSupportError(lookupText(e instanceof ImLookupError ? e.code : 'failed'))
      if (!(e instanceof ImLookupError)) console.warn('[im] 打开反馈会话失败：', e)
    }
  }, [userId, resolveSupportPeer, lookupText])

  const dismissSupport = useCallback(async () => {
    const ownerId = userId
    if (supportBusy || !ownerId || !imReadyForUser(ownerId)) return
    const isCurrent = () => userIdRef.current === ownerId && imReadyForUser(ownerId)
    setSupportBusy(true)
    setSupportError('')
    try {
      let peer = supportPeer
      if (!peer) {
        // 查找失败时仍可收起默认提示；若会话已经存在，下面会在查到联系人后清理云端记录。
        try {
          peer = await resolveSupportPeer()
        } catch (e) {
          // 暂时查不到账号时也允许隐藏默认入口；失败细节不应跟着一个已隐藏的提示显示。
          if (!(e instanceof ImLookupError)) console.warn('[im] 删除反馈入口时查找联系人失败：', e)
        }
      }
      if (!isCurrent()) return
      const existing = peer ? currentConvs.find((c) => c.peerId === peer.id) : undefined
      if (existing) await deleteImConversation(existing.id)
      if (!isCurrent()) return
      if (existing) {
        setConvs((prev) => prev.filter((c) => c.id !== existing.id))
        setConvsOwnerId(ownerId)
      }
      if (typeof window !== 'undefined') {
        try {
          window.localStorage.setItem(`${SUPPORT_DISMISSED_KEY}:${ownerId}`, '1')
        } catch {
          // 当前页面仍能隐藏；存储不可用时，下次访问会重新显示默认反馈入口。
        }
      }
      setSupportDismissed(true)
      if (existing) await reload()
    } catch (e) {
      if (!isCurrent()) return
      setSupportError(lookupText(e instanceof ImLookupError ? e.code : 'failed'))
      if (!(e instanceof ImLookupError)) console.warn('[im] 删除反馈会话失败：', e)
    } finally {
      if (userIdRef.current === ownerId) setSupportBusy(false)
    }
  }, [supportBusy, supportPeer, resolveSupportPeer, lookupText, currentConvs, userId, reload])

  const supportConversation = supportPeer ? currentConvs.find((c) => c.peerId === supportPeer.id) : undefined
  const supportRow: ConversationListItem = supportConversation
    ? {
        ...supportConversation,
        nick: SUPPORT_NICK,
        avatar: supportConversation.avatar || supportPeer?.avatar || '💬',
        lastText: supportConversation.lastText || t.im.supportHint,
        support: true,
      }
    : {
        id: 'C2C8bitgo-support-contact',
        peerId: supportPeer?.id ?? '',
        nick: SUPPORT_NICK,
        avatar: supportPeer?.avatar || '💬',
        lastText: supportError || t.im.supportHint,
        lastTime: 0,
        unread: 0,
        support: true,
      }
  const visibleConvs: ConversationListItem[] = isSupportAccount
    ? currentConvs
    : supportConversation
      ? [supportRow, ...currentConvs.filter((c) => c.id !== supportConversation.id)]
      : supportDismissed
        ? currentConvs
        : [supportRow, ...currentConvs]

  /**
   * 查到人就直接进会话。
   *
   * 这里**不调 requestImDm** —— 那条路是给「面板还没打开」的场景准备的（评论区点头像），
   * 要先寄存目标再开面板再通知去取。而这一行本来就长在打开着的面板里，
   * 多绕那三步只会多出三处能出错的地方。
   *
   * 也**不预先创建会话**：腾讯的 C2C 会话在发出第一条消息时才真正存在，
   * 直接进一个空会话是正确做法（见 imClient.lookupImUserByEmail 的注释）。
   */
  const startByEmail = useCallback(async () => {
    const ownerId = userId
    const addr = emailDraft.trim()
    if (!ownerId || !imReadyForUser(ownerId) || !addr || lookupBusy) return
    setLookupBusy(true)
    setLookupError('')
    try {
      const peer = await lookupImUserByEmail(addr)
      if (userIdRef.current !== ownerId || !imReadyForUser(ownerId)) return
      setActive({ ownerId, id: convIdFor(peer.id), peerId: peer.id, nick: peer.nickname, avatar: peer.avatar })
      // 成功才清空。失败时把用户输的地址留着 —— 多半只是打错一个字母，
      // 清掉等于逼他重敲一遍整个邮箱
      setEmailDraft('')
      setComposeOpen(false)
    } catch (e) {
      if (userIdRef.current !== ownerId) return
      setLookupError(lookupText(e instanceof ImLookupError ? e.code : 'failed'))
      if (!(e instanceof ImLookupError)) console.warn('[im] 按邮箱找人失败：', e)
    } finally {
      if (userIdRef.current === ownerId) setLookupBusy(false)
    }
  }, [emailDraft, lookupBusy, lookupText, userId])

  /*
    展开时把焦点送进输入框。

    上面那个「打开面板时聚焦第一个可聚焦元素」的 effect 帮不上忙：
    它的依赖是 [open, active]，展开找人行时两个都没变，不会重跑；
    而且它的选择器是 `textarea, button, [href]`，本来也选不到 input。
  */
  useEffect(() => {
    if (!composeOpen) return
    const id = requestAnimationFrame(() => emailRef.current?.focus())
    return () => cancelAnimationFrame(id)
  }, [composeOpen])

  return (
    <>
      <aside
        ref={panelRef}
        tabIndex={-1}
        // 见组件注释第 2 条：role 只在打开时挂
        role={open ? 'dialog' : undefined}
        aria-label={t.im.title}
        // 见第 3 条：inert 一次解决焦点、点击和辅助技术三件事
        inert={!open}
        className={cx(
          'fixed inset-y-0 right-0 z-[61] flex w-full flex-col border-l border-mist bg-surface outline-none transition-transform duration-300 ease-out sm:w-[380px]',
          open ? 'translate-x-0' : 'translate-x-full',
        )}
      >
        {mounted && (
          <>
            {/*
              列表视图的顶栏是上下各 16 的留白（65 高），会话视图固定 56 高：两种高度都是 2026-12 新稿给的，
              会话里头像和名字占了标题位，不需要那么多呼吸感。停靠时左右留白为 16px。
            */}
            <header
              className={cx(
                'flex shrink-0 items-center gap-2 border-b border-mist bg-surface px-3 sm:px-4',
                activeForUser ? 'h-14' : 'py-4',
              )}
            >
              {activeForUser ? (
                <>
                  <button
                    type="button"
                    onClick={() => setActive(null)}
                    aria-label={t.im.back}
                    className="grid h-8 w-8 shrink-0 place-items-center rounded-lg transition hover:bg-mist"
                  >
                    <ImIcon name="back" />
                  </button>
                  <Avatar value={activeForUser.avatar} />
                  <span className="min-w-0 flex-1 truncate text-sm font-semibold">{activeForUser.nick || t.im.unknownUser}</span>
                </>
              ) : (
                <>
                  <ImIcon name="chat" />
                  <span className="min-w-0 flex-1 truncate text-sm font-semibold">{t.im.title}</span>
                  {/*
                    只在 ready 时给这颗按钮。查人本身是一条普通 REST 请求，没连上也能查通 ——
                    但查到之后会一头栽进一个连不上的会话，那比按钮不出现更让人困惑。
                  */}
                  {readyForUser && (
                    <button
                      type="button"
                      onClick={() => {
                        setComposeOpen((v) => !v)
                        setLookupError('')
                      }}
                      aria-label={t.im.newChat}
                      title={t.im.newChat}
                      aria-expanded={composeOpen}
                      className="grid h-8 w-8 shrink-0 place-items-center rounded-lg transition hover:bg-mist"
                    >
                      {/* 展开时的浅灰底块画在图标文件里（稿子就是这么导出的），不再叠一层背景色 */}
                      <ImIcon name={composeOpen ? 'findPersonActive' : 'findPerson'} />
                    </button>
                  )}
                </>
              )}
              <button
                type="button"
                onClick={doClose}
                aria-label={t.im.close}
                className="grid h-8 w-8 shrink-0 place-items-center rounded-lg transition hover:bg-mist"
              >
                <ImIcon name="close" />
              </button>
            </header>

            {/*
              评论回复只在列表视图里出现（2026-12 新稿的「会话」系列都没有这一块）：
              进了某个人的聊天，上面再压一块别人的回复会把聊天区挤掉近一百像素，而且它和眼前这段对话无关。
              数据照常在后台按分钟刷新，退回列表时立即可见。
            */}
            {userId && !activeForUser && (
              <CommentReplyNotices
                items={replyNoticeOwner === userId ? replyNotices : []}
                status={replyNoticeOwner === userId ? replyNoticeStatus : 'loading'}
                lang={lang}
                onRetry={() => void reloadReplyNotices()}
                onNavigate={doClose}
              />
            )}
            {/*
              找人的输入行。放在顶栏和列表之间，收起时整块不渲染 ——
              它不是常驻控件，常驻会让一个「看消息」的面板第一眼像个搜索页。
            */}
            {readyForUser && !activeForUser && composeOpen && (
              /*
                没报错时固定 56 高（稿子里「刚展开」就是这个高度），输入第一个字也不变 ——
                否则下面整张会话列表会在敲第一个字时往上跳 2px。
              */
              <div className={cx('flex shrink-0 flex-col gap-1.5 bg-mist p-2', !lookupError && 'h-14')}>
                <div
                  className={cx(
                    'flex',
                    // 刚展开、还没输入时整条带一层很淡的投影，把它从灰底上托起来；输入后投影只留在输入框上
                    !emailDraft && !lookupError && 'rounded-lg shadow-[0_4px_5px_rgb(0_0_0/0.06)]',
                  )}
                >
                  <label
                    className={cx(
                      '-mr-px flex h-[38px] min-w-0 flex-1 items-center gap-2 rounded-l-lg border bg-surface px-3 transition-colors',
                      lookupError
                        ? 'border-danger'
                        : emailDraft
                          ? 'border-mist-dim shadow-[0_3px_5px_rgb(0_0_0/0.05)]'
                          : 'border-mist',
                    )}
                  >
                    <input
                      ref={emailRef}
                      type="email"
                      value={emailDraft}
                      onChange={(e) => {
                        setEmailDraft(e.target.value)
                        // 一开始改就把上一次的红字撤掉：留着它会像是在说新输的这个也错了
                        if (lookupError) setLookupError('')
                      }}
                      onKeyDown={(e) => {
                        // 和聊天输入框同一条规矩：组字期间的 Enter 是「确认候选词」，不是提交
                        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                          e.preventDefault()
                          void startByEmail()
                        }
                      }}
                      placeholder={t.im.emailPlaceholder}
                      inputMode="email"
                      /*
                        autoComplete="off" 是刻意的：浏览器在这里最想填的是**用户自己的**邮箱，
                        而那恰好是唯一一个填了必然报错的地址。
                        autoCapitalize / spellCheck 关掉是手机键盘的老问题 ——
                        首字母被自动大写、地址被画上红波浪线。
                      */
                      autoComplete="off"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      disabled={lookupBusy}
                      aria-describedby={emailHintId}
                      aria-invalid={lookupError ? true : undefined}
                      className="h-full min-w-0 flex-1 bg-transparent text-sm leading-5 outline-none placeholder:text-mist-dim"
                    />
                    {lookupError && <ImIcon name="warning" />}
                  </label>
                  <button
                    type="button"
                    onClick={() => void startByEmail()}
                    disabled={!emailDraft.trim() || lookupBusy}
                    aria-label={lookupBusy ? t.im.emailSearching : t.im.emailGo}
                    title={lookupBusy ? t.im.emailSearching : t.im.emailGo}
                    className={cx(
                      'grid h-[38px] shrink-0 place-items-center rounded-r-lg border px-3 text-sm font-bold leading-5 transition',
                      lookupBusy
                        ? // 稿子里「查找中」是主按钮蓝叠一层 25% 白（边线、顶边亮线同样提亮），表示按过了、等结果
                          'border-[#4088ec] bg-[#409fff] text-white shadow-[inset_0_2px_0_#6bb1ff]'
                        : lookupError
                          ? 'border-danger-edge bg-danger text-white shadow-[inset_0_2px_0_var(--color-danger-glow)]'
                          : emailDraft.trim()
                            ? 'border-action-edge bg-action text-white shadow-[inset_0_2px_0_var(--color-action-glow)] hover:brightness-105'
                            : 'cursor-not-allowed border-mist-line bg-mist text-mist-dim',
                    )}
                  >
                    {lookupBusy ? <ImIcon name="spinner" className="animate-spin" /> : <ImIcon name="arrowRight" />}
                  </button>
                </div>
                {/* 新稿去掉了这句常驻提示；留给读屏，输入框用 aria-describedby 指过来 */}
                <p id={emailHintId} className="sr-only">
                  {t.im.emailHint}
                </p>
                {lookupError && (
                  // role="alert" 让读屏在原地念出来 —— 焦点还在输入框里，不会自己跑过来读
                  <p role="alert" className="px-1 text-[11px] leading-[18px] text-live">
                    {lookupError}
                  </p>
                )}
              </div>
            )}

            {!readyForUser ? (
              <StatusBody state={stateForUser} detail={detail} />
            ) : activeForUser ? (
              <ChatView key={activeForUser.id} conv={activeForUser} open={open} />
            ) : (
              <ConversationList
                convs={visibleConvs}
                error={convError}
                supportBusy={supportBusy}
                supportError={supportError}
                onPick={(c) => {
                  if (c.support) void openSupportChat()
                  else if (userId) setActive({ ownerId: userId, id: c.id, peerId: c.peerId, nick: c.nick, avatar: c.avatar })
                }}
                onRemoveSupport={() => void dismissSupport()}
                onNew={() => {
                  setComposeOpen(true)
                  setLookupError('')
                }}
              />
            )}
          </>
        )}
      </aside>
    </>
  )
}

function CommentReplyNotices({
  items,
  status,
  lang,
  onRetry,
  onNavigate,
}: {
  items: CommentReplyNotice[]
  status: 'idle' | 'loading' | 'ready' | 'error'
  lang: ReturnType<typeof useLang>
  onRetry: () => void
  onNavigate: () => void
}) {
  const t = useT()

  return (
    <section aria-label={t.im.replyNoticeTitle} className="shrink-0 border-b border-mist-line bg-mist/10">
      <header className="flex items-center justify-between px-3 pb-1.5 pt-2.5">
        <h2 className="text-xs font-bold text-ink">{t.im.replyNoticeTitle}</h2>
        {items.length > 0 && (
          <span className="rounded bg-tally px-1.5 py-0.5 text-[10px] font-semibold leading-[15px] text-nav-label">
            {items.length}
          </span>
        )}
      </header>

      {status === 'loading' && items.length === 0 ? (
        <p className="px-3 pb-2.5 text-xs leading-5 text-dim">{t.im.replyNoticeLoading}</p>
      ) : status === 'error' && items.length === 0 ? (
        <div className="flex items-center justify-between gap-2 px-3 pb-2.5 text-xs">
          <span className="text-muted">{t.im.replyNoticeFailed}</span>
          <button type="button" onClick={onRetry} className="flex shrink-0 items-center gap-1.5 font-semibold text-alert hover:underline">
            <ImIcon name="retry" />
            {t.im.retry}
          </button>
        </div>
      ) : items.length === 0 ? (
        <p className="px-3 pb-2.5 text-xs leading-5 text-dim">{t.im.replyNoticeEmpty}</p>
      ) : (
        <ul className="flex max-h-44 flex-col gap-1 overflow-y-auto px-2 pb-2">
          {items.map((notice) => {
            const targetTitle = notice.target.kind === 'game'
              ? gameTitle(notice.target, lang)
              : postTitle(notice.target, lang)
            const targetLabel = notice.target.kind === 'game' ? t.im.replyNoticeGame : t.im.replyNoticePost
            const targetPath = notice.target.kind === 'game' ? 'games' : 'blog'

            /*
              2026-12 新稿把每条提醒收成两行（谁回复了 + 回复内容的第一行），去掉了头像和「游戏 · 标题」那一行，
              好让抽屉开着时下面的会话列表多露出一屏。回复在哪个游戏 / 文章下仍放进 title，
              悬停能看到，读屏也会念。
            */
            return (
              <li key={notice.id}>
                <Link
                  to={`/${targetPath}/${encodeURIComponent(notice.target.slug)}#comments`}
                  onClick={onNavigate}
                  title={`${targetLabel} · ${targetTitle}`}
                  className="flex flex-col gap-0.5 rounded-lg p-1.5 transition hover:bg-mist"
                >
                  <span className="flex items-baseline gap-2">
                    <span className="min-w-0 flex-1 truncate text-xs font-semibold text-ink">
                      {fmt(t.im.replyNoticeBy, { name: notice.author.nickname || t.comments.guestAuthor })}
                    </span>
                    <time className="shrink-0 text-[10px] leading-[15px] text-mist-dim">{timeAgo(notice.createdAt)}</time>
                  </span>
                  <span className="block truncate text-[11px] leading-[17px] text-mist-text">{notice.content}</span>
                  {!!notice.author.titles?.length && <GameTitleBadges titles={notice.author.titles} single />}
                </Link>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}

/**
 * 头像。**只当文字画，永不当图片。**
 *
 * ⚠️ 这里原来会把 `http(s)://` 开头的值渲染成 `<img src>`，理由是「腾讯那个字段
 * 语义上是 URL」。那是个**信标漏洞**，2026-09-10 拆掉：
 *
 *   · 这个值的来源有两个，**两个都由对方控制**：我们库里的 users.avatar
 *     （PATCH /api/me 当时一个字都不校验），以及腾讯的 userProfile.avatar
 *     （对方自己的浏览器 updateMyProfile 写的，最长 500 字节，腾讯不校验内容）。
 *   · 于是攻击者把头像设成一个自己的地址，再给谁发一条私信 —— 对方一打开消息面板，
 *     浏览器就去请求它：攻击者拿到**对方的 IP、UA，以及「他在这一刻读了我的消息」**。
 *     一个不需要任何交互的已读回执 + IP 探针。
 *   · 而且本站的头像**本来就只有 emoji**（shared/avatar.js 那 12 个），
 *     URL 分支在正常路径上一次都不会走到 —— 它是纯负债。
 *
 * 源头也堵了（服务端白名单，见 shared/avatar.js），但腾讯那份数据我们**永远校验不到**，
 * 所以这一层必须自己安全：不管值是什么，都是文字。
 * 想支持图片头像的话，唯一可接受的做法是只放行我们自己的图床域名。
 */
function Avatar({ value, size = 'sm', className }: { value: string; size?: 'sm' | 'md'; className?: string }) {
  const box = size === 'md' ? 'h-9 w-9 text-lg' : 'h-8 w-8 text-base'
  return (
    <span className={cx('grid shrink-0 place-items-center overflow-hidden rounded-full bg-surface-2', box, className)} aria-hidden>
      {/* 一个 emoji 就是一个字；万一存进来的是别的东西，也只是显示一段字，不发任何请求 */}
      <span className="truncate px-0.5">{avatarForShow(value)}</span>
    </span>
  )
}

/**
 * 连接中 / 没连上 / 被踢 / 出错 / 未开放 共用这一块。
 *
 * ## ⚠️ 每一种状态都必须有出口（2026-09-12）
 *
 * 以前 `connecting | off | unavailable` 三种共用一句「正在连接…」，**连按钮都没有**。
 * 于是这条路是能走通的：sig 过期被踢 → `setState('off')` → 自动重连被 30 秒节流挡住
 * → **状态永远停在 off**，用户面前是一个转不完的圈，只能刷新页面。
 * `connecting` 更常见（弱网下 SDK_READY 可能永远不来，回到前台的自检还刻意跳过它），
 * 现在由 imClient 的 READY_TIMEOUT_MS 看门狗兜底转成 error。
 *
 * 分档的理由：
 *   · `connecting` —— SDK 自己在跑，插一脚只会打断它，所以只报进度不给按钮（有看门狗兜底）
 *   · `off` / `error` / `kicked` —— 都给「重新连接」
 *
 * ⚠️ 这里仍然**没有** `unavailable` 分支，而且不要加：`unavailable` 意味着
 * /api/im/sig 回了 501，那种情况下从来没有 publishOpener、requestImDm 也返回 false，
 * 抽屉根本打不开 —— 写了就是死代码（test:im-client 有一条盯着它）。
 * 那一档由**顶栏**负责说清楚（见 ChatButton 的 chatSoon 分支）。
 */
/** 空态和连接状态里那颗白底描边小按钮（「重新连接」「按邮箱找人」共用） */
const IM_OUTLINE_BUTTON =
  'mt-1 rounded-lg border border-mist-line bg-surface px-3 py-1.5 text-xs font-semibold text-ink shadow-[0_4px_10px_rgb(0_0_0/0.05)] transition hover:border-mist-dim disabled:opacity-50'

function StatusBody({ state, detail }: { state: ImState; detail: string }) {
  const t = useT()
  const [busy, setBusy] = useState(false)

  if (state === 'connecting') {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted">
        <span className="animate-pulse">{t.im.connecting}</span>
      </div>
    )
  }

  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
      <span className="text-3xl" aria-hidden>
        {state === 'kicked' ? '👋' : '⚠️'}
      </span>
      <p className="text-sm font-semibold text-black">{state === 'kicked' ? t.im.kicked : t.im.error}</p>
      {state === 'kicked' && <p className="max-w-[16rem] text-xs leading-relaxed text-mist-text">{t.im.kickedHint}</p>}
      {state === 'error' && detail && <p className="max-w-[16rem] break-all text-xs text-mist-text">{detail}</p>}
      <button
        type="button"
        onClick={async () => {
          setBusy(true)
          try {
            await imReconnect()
          } finally {
            setBusy(false)
          }
        }}
        disabled={busy}
        className={IM_OUTLINE_BUTTON}
      >
        {t.im.reconnect}
      </button>
    </div>
  )
}

function ConversationList({
  convs,
  error,
  supportBusy,
  supportError,
  onPick,
  onRemoveSupport,
  onNew,
}: {
  convs: ConversationListItem[]
  error: boolean
  supportBusy: boolean
  supportError: string
  onPick: (c: ConversationListItem) => void
  onRemoveSupport: () => void
  /** 打开顶栏那一行「按邮箱找人」。空列表时这里是唯一的入口 */
  onNew: () => void
}) {
  const t = useT()

  if (error) return <StatusBody state="error" detail="" />

  if (!convs.length) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
        <span className="text-3xl" aria-hidden>
          💬
        </span>
        <p className="text-sm font-semibold text-black">{t.im.empty}</p>
        <p className="max-w-[16rem] text-xs leading-relaxed text-mist-text">{t.im.emptyHint}</p>
        {/*
          一条会话都没有的时候，顶栏那颗找人按钮是整块面板里唯一能做的事，
          而它在角落里、只有 32 见方。这里再给一个说得出话的入口 ——
          空状态本来就该告诉用户「下一步按什么」，而不只是「这里没东西」。
        */}
        <button type="button" onClick={onNew} className={IM_OUTLINE_BUTTON}>
          {t.im.newChat}
        </button>
      </div>
    )
  }

  return (
    <div className="flex-1 overflow-y-auto overscroll-contain">
      {supportError && <p role="alert" className="px-3 pt-2 text-xs text-live">{supportError}</p>}
      <ul>
      {convs.map((c) => (
        <li key={c.id} className="group relative">
          {/*
            2026-12 新稿：普通会话的最后一条消息装在一块左上直角的浅灰小气泡里（像对方刚说的话），
            头像和名字顶对齐；反馈入口没有消息气泡，只有一行灰字，所以上下居中。
          */}
          <button
            type="button"
            onClick={() => onPick(c)}
            className={cx(
              'flex w-full gap-3 py-2.5 pl-3 pr-10 text-left transition hover:bg-mist',
              c.support ? 'items-center' : 'items-start',
            )}
          >
            <Avatar value={c.avatar} size="md" className="transition group-hover:bg-surface" />
            <span className={cx('flex min-w-0 flex-1 flex-col', c.support ? 'gap-0.5' : 'gap-1')}>
              <span className="flex items-baseline gap-2">
                <span className={cx('min-w-0 flex-1 truncate text-sm font-semibold', c.support && 'text-ink')}>
                  {c.nick || c.peerId}
                  {c.support && <span className="font-normal text-mist-text"> ({SUPPORT_EMAIL})</span>}
                </span>
                {c.lastTime > 0 && (
                  <span className="shrink-0 text-[10px] leading-[15px] text-dim">{timeAgo(new Date(c.lastTime * 1000).toISOString())}</span>
                )}
              </span>
              {c.support ? (
                <span className="truncate text-xs text-mist-dim">{c.lastText}</span>
              ) : (
                <span className="flex items-center justify-between gap-2">
                  {c.lastText && (
                    <span className="min-w-0 truncate rounded-[0_8px_8px_8px] bg-mist px-2 py-[5px] text-xs text-mist-text transition group-hover:bg-mist-line">
                      {c.lastText}
                    </span>
                  )}
                  {c.unread > 0 && (
                    <span className="ml-auto grid h-4 min-w-4 shrink-0 place-items-center rounded bg-live px-1 text-[10px] font-bold leading-none text-white">
                      {c.unread > 99 ? '99+' : c.unread}
                    </span>
                  )}
                </span>
              )}
            </span>
          </button>
          {c.support && (
            <button
              type="button"
              aria-label={t.im.removeSupport}
              title={t.im.removeSupport}
              disabled={supportBusy}
              onClick={(event) => {
                event.stopPropagation()
                onRemoveSupport()
              }}
              className="absolute right-2 top-1/2 grid h-7 w-7 -translate-y-1/2 place-items-center rounded-full bg-surface-2 opacity-70 transition hover:brightness-95 disabled:opacity-40 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-visible:opacity-100"
            >
              <ImIcon name="remove" />
            </button>
          )}
        </li>
      ))}
      </ul>
    </div>
  )
}

/**
 * 只往后追加没见过的消息。
 *
 * ⚠️ 这个函数是修一个**严重 bug** 的：第一版收到新消息时直接 `setItems(page.items)`，
 * 把整个数组换成第一页 —— 用户翻了五页历史（75 条），对方发一条，60 条**当场消失**，
 * 游标回退，视口在脚下塌陷。
 *
 * 用「追加没见过的」而不是「按时间合并重排」：腾讯的 time 是**秒级**，同一秒里的
 * 多条消息排序会被打乱；而新消息一定比手上所有消息都新，追加到末尾天然有序。
 * 没有新东西就原样返回 prev —— 让 React 跳过这次重渲染。
 */
function appendNew(prev: ImMessage[], incoming: ImMessage[]): ImMessage[] {
  if (!prev.length) return incoming
  const have = new Set(prev.map((m) => m.id))
  const add = incoming.filter((m) => !have.has(m.id))
  return add.length ? [...prev, ...add] : prev
}

function ChatView({
  conv,
  open,
}: {
  conv: { id: string; peerId: string; nick: string; avatar: string }
  open: boolean
}) {
  const t = useT()
  /** 服务端已知的消息。**只追加、只前置，永不整体替换**（见 appendNew） */
  const [items, setItems] = useState<ImMessage[]>([])
  /**
   * 正在发/发失败的消息，**和 items 分开存**。
   *
   * 第一版把乐观消息塞进 items，于是发送在飞时对方回一条 -> 刷新把整个数组换掉 ->
   * 乐观条目被冲掉 -> 发送兑现后那个 `map` 匹配不到任何东西，**消息已经送达但界面上
   * 永远没有**。分开存之后，刷新动不到它。
   */
  const [pending, setPending] = useState<ImMessage[]>([])
  const [cursor, setCursor] = useState('')
  const [done, setDone] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState(false)
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  /** 有没有新消息到过。只用它触发已读上报，不参与渲染 */
  const [incoming, setIncoming] = useState(0)

  const scroller = useRef<HTMLDivElement>(null)
  /** 上一次是不是贴在底部。决定来新消息要不要跟着滚 */
  const stick = useRef(true)
  /** 翻历史时记下的锚点：加载前的 scrollHeight 和 scrollTop */
  const anchor = useRef<{ h: number; top: number } | null>(null)
  /** 请求序号。并发的刷新只让最后一次生效，否则旧快照会盖掉新数据 */
  const seq = useRef(0)

  /** 拉最新一页。first=true 时才动游标（翻过的历史不能被它重置） */
  const fetchLatest = useCallback(
    async (first: boolean) => {
      const my = ++seq.current
      if (first) setLoading(true)
      try {
        const page = await listImMessages(conv.id)
        if (my !== seq.current) return
        setItems((prev) => (prev.length ? appendNew(prev, page.items) : page.items))
        if (first) {
          setCursor(page.cursor)
          setDone(page.done)
        }
        setLoadError(false)
      } catch (e) {
        if (my !== seq.current) return
        if (e instanceof ImNotConnectedError) setLoadError(true)
        else console.warn('[im] 历史消息拉取失败：', e)
        /*
          首屏就失败时把 done 置真。不置的话会留下一颗「看更早的消息」按钮，
          按下去每次都失败、永远消失不了 —— 从评论区点开一条**还不存在**的会话
          （C2C<peerId> 服务端还没有）就正好是这个情形。
        */
        if (first) setDone(true)
      } finally {
        if (my === seq.current) setLoading(false)
      }
    },
    [conv.id],
  )

  // 首屏，以及每次重新打开抽屉时补一次最新的（appendNew 保证不会毁掉翻过的历史）
  useEffect(() => {
    if (!open) return
    void fetchLatest(items.length === 0)
    // items.length 故意不进依赖数组：它变一次就重拉一次会变成死循环
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, fetchLatest])

  // 新消息到达：只在抽屉开着时拉。关着的时候红点由 SDK 的未读总数负责，
  // 在这儿刷一个看不见的面板是纯浪费
  useEffect(() => {
    if (!open) return
    return onImMessagesChange((id) => {
      if (id !== conv.id) return
      setIncoming((n) => n + 1)
      void fetchLatest(false)
    })
  }, [open, conv.id, fetchLatest])

  /*
    标记已读。依赖里是 incoming 而不是 items.length ——
    第一版用后者，于是每发一条、每翻一页、每收一条都要上报一次，
    一次正常会话大约 40 多次网络写，而实际需要两三次。
  */
  useEffect(() => {
    if (open) void markImRead(conv.id)
  }, [open, conv.id, incoming])

  /*
    滚动定位。用 useLayoutEffect 而不是 useEffect + rAF：

    · effect 在浏览器绘制**之后**跑，会先画出停在原处的一帧再跳，肉眼能看到闪一下；
    · 第一版翻历史时用 rAF 还原位置，那和 React 的提交是**竞态** —— rAF 抢在提交
      之前跑的话，读到的 scrollHeight 还没包含新插入的节点，差值算成 0，
      于是把用户甩到最顶上。

    锚点分支优先：翻历史时不管 stick 是什么都按锚点还原
    （第一版这里也有坑 —— stick 初值 true 且不滚动就不会变，
      点「看更早的消息」会被甩到底部）。
  */
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    const a = anchor.current
    if (a) {
      anchor.current = null
      // 加上 a.top：只算 scrollHeight 差值的话，只有原本停在最顶端时才对
      el.scrollTop = el.scrollHeight - a.h + a.top
      return
    }
    if (stick.current) el.scrollTop = el.scrollHeight
  }, [items, pending])

  const onScroll = () => {
    const el = scroller.current
    if (!el) return
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
  }

  const loadMore = async () => {
    const el = scroller.current
    if (done || loading || !el) return
    anchor.current = { h: el.scrollHeight, top: el.scrollTop }
    setLoading(true)
    try {
      const page = await listImMessages(conv.id, cursor)
      setItems((prev) => {
        const have = new Set(prev.map((m) => m.id))
        const add = page.items.filter((m) => !have.has(m.id))
        return add.length ? [...add, ...prev] : prev
      })
      setCursor(page.cursor)
      setDone(page.done)
    } catch (e) {
      anchor.current = null
      if (e instanceof ImNotConnectedError) setLoadError(true)
      else console.warn('[im] 翻页失败：', e)
    } finally {
      setLoading(false)
    }
  }

  /** 真正把一条消息送出去。发送和重试共用 */
  const deliver = useCallback(
    async (text: string, localId: string) => {
      setSending(true)
      // 重试时先把那条红气泡换回「发送中…」：不换的话，点了重试之后整整一个往返它还挂着「重试」，
      // 看起来像没点上，用户会连点
      setPending((p) => p.map((m) => (m.id === localId && m.status === 'failed' ? { ...m, status: 'sending' } : m)))
      try {
        const real = await sendImText(conv.peerId, text)
        setPending((p) => p.filter((m) => m.id !== localId))
        // 本地发出的消息 SDK **不会**推 MESSAGE_RECEIVED（只有同账号其他端发的才会），
        // 所以这里要自己把它并进 items
        setItems((prev) => appendNew(prev, [real]))
        // 发出去了就说明连接已经回来，输入栏不该再挂着断线的红框
        setLoadError(false)
      } catch (e) {
        const notConnected = e instanceof ImNotConnectedError
        if (!notConnected) console.warn('[im] 发送失败：', e)
        setPending((p) => p.map((m) => (m.id === localId ? { ...m, status: 'failed' } : m)))
        setLoadError(notConnected)
      } finally {
        setSending(false)
      }
    },
    [conv.peerId],
  )

  const send = () => {
    const body = draft.trim()
    if (!body || sending) return
    const localId = `local-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    /*
      乐观渲染：先把消息画出来。200ms 的往返里输入框空了但消息不出现，
      用户会以为没发出去，于是再点一次。

      失败时**不把文本还给输入框** —— 第一版那么做，而输入框在发送期间并没有禁用，
      于是三秒后失败会用旧文本覆盖用户新打的字，且不可恢复。
      现在失败的气泡自己带一颗「重试」。
    */
    setPending((p) => [...p, { id: localId, mine: true, text: body, time: Math.floor(Date.now() / 1000), status: 'sending' }])
    setDraft('')
    stick.current = true
    void deliver(body, localId)
  }

  /**
   * 断线时输入栏右侧那颗红色「重试」。新稿把断线提示从输入栏上方那行红字挪成了这颗按钮 +
   * 输入框里的警示图标，所以它要真能把卡住的东西推一下：有草稿就发草稿；否则重发最早一条
   * 没发出去的；都没有（断线发生在拉历史时）就重拉一次最新消息。成功后 loadError 自己会清。
   */
  const retryStuck = () => {
    if (sending) return
    if (draft.trim()) {
      send()
      return
    }
    const failed = pending.find((m) => m.status === 'failed')
    if (failed) void deliver(failed.text, failed.id)
    else void fetchLatest(items.length === 0)
  }

  /*
    输入框跟着内容长高，最多 112（五行左右），再多就在框里滚。
    新稿去掉了右下角的拖拽手柄（resize-y），所以高度只能由内容决定；用 layout effect 是为了
    在绘制前量好，不让多出来的那一行先闪一下再撑开。快到字数上限时整个输入区换成 92 高的大框，
    那时交给 CSS 撑满，这里把内联高度清掉。
  */
  const textarea = useRef<HTMLTextAreaElement>(null)
  const nearLimit = draft.length > IM_TEXT_MAX - 100
  useLayoutEffect(() => {
    const el = textarea.current
    if (!el) return
    if (nearLimit) {
      el.style.height = ''
      return
    }
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 112)}px`
  }, [draft, nearLimit])

  const shown = pending.length ? [...items, ...pending] : items
  const hasDraft = !!draft.trim()

  return (
    <>
      <div ref={scroller} onScroll={onScroll} className="flex-1 overflow-y-auto overscroll-contain p-3">
        {/*
          消息不多时贴着底部排（稿子里第一屏就是这样，像普通聊天软件）。不能直接给滚动容器
          justify-end —— 内容超出一屏后顶上那截会滚不到；所以里面再套一层 min-h-full 的列，
          由它把内容推到底。还一条消息都没有（首屏正在拉）时不推：那颗「正在加载…」留在顶上，
          和稿子「会话 · 加载中」一致，也离用户刚点的位置近。
        */}
        <div className={cx('flex min-h-full flex-col', shown.length > 0 && 'justify-end')}>
          {!done && (
            <div className="flex justify-center pb-3">
              <button
                type="button"
                onClick={() => void loadMore()}
                disabled={loading}
                className={cx(
                  'rounded-full px-3 py-1 text-[11px] leading-[17px] transition',
                  loading ? 'border border-line text-muted opacity-50' : 'text-faint hover:text-muted',
                )}
              >
                {loading ? t.common.loadingMore : t.im.loadMore}
              </button>
            </div>
          )}
          <ul className="flex flex-col gap-2">
            {shown.map((m) => (
              <li key={m.id} className={cx('flex', m.mine ? 'justify-end' : 'justify-start')}>
                {/*
                  气泡靠说话人那一侧的上角是直角，像从那边「说」出来的。
                  行高写 23 / 17 而不是稿子标注的 22.75 / 16.25：Figma 的文字框高度按整像素向上取，
                  稿子里一个单行气泡实际是 60 高；照标注写会每个气泡矮 1px，一屏下来对不齐。
                  本抽屉里别处的 17 / 18 / 20 行高也是同一个原因。
                */}
                <div
                  className={cx(
                    'flex max-w-[80%] flex-col gap-1 rounded-xl px-3 py-2 text-sm leading-[23px]',
                    m.mine ? 'rounded-tr-none text-white' : 'rounded-tl-none bg-bubble-theirs text-fg',
                    m.mine && (m.status === 'failed' ? 'bg-live opacity-70' : 'bg-bubble-mine'),
                  )}
                >
                  {/* whitespace-pre-wrap：消息里的换行要留住，同时长串字符要能断行 */}
                  <p className="whitespace-pre-wrap break-words">{m.text}</p>
                  <p className={cx('flex items-center text-[10px] leading-[17px]', m.mine ? 'text-white/60' : 'text-faint')}>
                    {m.status === 'sending' ? (
                      t.im.sending
                    ) : m.status === 'failed' ? (
                      // 新稿只留一个「重试」，那句「没发出去，再试一次」改给读屏和悬停提示
                      <button
                        type="button"
                        onClick={() => void deliver(m.text, m.id)}
                        disabled={sending}
                        aria-label={t.im.sendFailed}
                        title={t.im.sendFailed}
                        className="underline disabled:opacity-50"
                      >
                        {t.im.retry}
                      </button>
                    ) : (
                      // time 为 0 表示 SDK 没给时间。渲染出来会变成「1970年1月1日」
                      m.time > 0 && timeAgo(new Date(m.time * 1000).toISOString())
                    )}
                  </p>
                </div>
              </li>
            ))}
          </ul>
        </div>
      </div>

      <div className="shrink-0 bg-surface p-2">
        {loadError && (
          <p role="alert" className="sr-only">
            {t.im.notConnected}
          </p>
        )}
        <div className={cx('flex', nearLimit ? 'flex-col items-end gap-2' : 'items-end')}>
          {/*
            输入框和发送按钮拼成一体：框的右边线压在按钮左边线下面（-mr-px），中间只剩一条线。
            边线颜色就是状态：空着是最浅的灰，有字加深并带一点投影，断线变红并在框里放一颗警示。
          */}
          <div
            className={cx(
              'flex min-h-9 items-center gap-2 border bg-surface px-3 py-2 transition-colors',
              nearLimit ? 'h-[92px] w-full items-start rounded-lg shadow-[0_3px_10px_rgb(0_0_0/0.05)]' : '-mr-px flex-1 rounded-l-lg',
              loadError
                ? 'border-danger'
                : nearLimit || hasDraft
                  ? cx('border-mist-dim', !nearLimit && 'shadow-[0_3px_5px_rgb(0_0_0/0.05)]')
                  : 'border-mist',
            )}
          >
            <textarea
              ref={textarea}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              /*
                ⚠️ 必须有上限。腾讯单条文字上限 12000 字节，而 SDK 不做长度检查 ——
                粘一篇长文进去的结果是「发送失败 + 一颗永远失败的重试」（见 sendImText 的 IM_TEXT_MAX）。
                maxLength 按 UTF-16 码元算，只会比码点上限更严，所以两边不会打架；
                浏览器也会按它截断粘贴内容。
              */
              maxLength={IM_TEXT_MAX}
              onKeyDown={(e) => {
                // Enter 发送、Shift+Enter 换行。输入法组字期间的 Enter 是「确认候选词」，
                // 不能当发送 —— 中日文用户每打一个词都会误发一条
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  send()
                }
              }}
              rows={1}
              placeholder={t.im.placeholder}
              aria-invalid={loadError || undefined}
              className={cx(
                'block min-w-0 flex-1 resize-none bg-transparent text-sm leading-5 outline-none placeholder:text-mist-dim',
                nearLimit ? 'h-full self-stretch' : 'max-h-28',
              )}
            />
            {loadError && !nearLimit && <ImIcon name="warning" className="self-center" />}
          </div>
          <div className="flex shrink-0 items-end gap-2">
            {/* 快到上限了才显示「已写 / 上限」。平时不占位置 —— 和弹幕输入框同一套做法 */}
            {nearLimit && (
              <span className="flex h-[38px] items-center text-[11px] leading-[17px] tabular-nums">
                <span className="text-ink">{draft.length}</span>
                {/* whitespace-pre：外层是 flex，这个 span 开头的空格会被当成行首空白吞掉，变成「917/ 1000」 */}
                <span className="whitespace-pre text-mist-dim"> / {IM_TEXT_MAX}</span>
              </span>
            )}
            <button
              type="button"
              onClick={loadError ? retryStuck : send}
              disabled={loadError ? sending : !hasDraft || sending}
              className={cx(
                'flex h-[38px] shrink-0 items-center border pl-2 pr-3 text-sm font-bold leading-5 transition',
                nearLimit ? 'rounded-lg' : 'rounded-r-lg',
                loadError
                  ? // 另一条正在发送时它是 disabled，但不变淡：稿子「发送失败」那一帧正是这个时刻，
                    // 上面的气泡已经写着「发送中…」，按钮再变灰反而像连接又出了别的问题
                    'border-danger-edge bg-danger text-white shadow-[inset_0_2px_0_var(--color-danger-glow)] disabled:cursor-wait'
                  : hasDraft && !sending
                    ? 'border-action-edge bg-action text-white shadow-[inset_0_2px_0_var(--color-action-glow)] hover:brightness-105'
                    : 'cursor-not-allowed border-mist-line bg-mist text-mist-dim',
              )}
            >
              {/* 稿子里是把「→」转成朝上，这样箭头和右边的字同一种笔画粗细（字形见 ImIcon 的说明） */}
              <ImIcon name="arrowUp" />
              {loadError ? t.im.retry : t.im.send}
            </button>
          </div>
        </div>
      </div>
    </>
  )
}
