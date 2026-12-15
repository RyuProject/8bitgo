import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { cx } from '@/lib/format'
import { useT } from '@/services/i18n'
import { topbarButton } from './topbarStyles'
import { closeIm, getImStatus, getImUnread, imPanelOpen, imReady, imUnreadLabel, onImChange, onImPreview, openIm, requestImPanelLoad, retryIm, type ImPreview, type ImStatus } from '@/services/im'

/**
 * 顶栏的聊天气泡按钮。**IM 的入口，也是它唯一的落点。**
 *
 * 它替掉了原来那块「头像 + 昵称 + 下拉」的用户菜单。那块能安全拿掉是因为身份和入口
 * 侧边栏底部已经有一份（头像 + 昵称 + G 币 → /me），退出登录在 /me 页面里也有 ——
 * 顶栏那份一直是重复的。
 *
 * 这个组件**对 IM 一无所知**：不认 socket、不认协议、不认消息结构，只跟
 * services/im.ts 打交道。真接 IM 时在那边 registerImOpener + setImUnread，这里不用动。
 *
 * 没接上的时候点它会展开一个状态面板 —— 刻意不做成禁用按钮：
 * 灰掉的按钮看着像坏了，而一颗点了完全没反应的按钮比没有更糟。
 *
 * ## ⚠️ 那块面板必须说真话（2026-09-12）
 *
 * 它原来只有一句「站内消息正在做，很快就能在这儿聊天」，而 IM 早就写完了。
 * 于是**六种状态被压成同一句假话**：正在连、限流 429、腾讯登录失败、卡在连接中、
 * 被踢下线、后端真的没配。用户看到「正在做」就不会再点第二次，也不会来报障 ——
 * 它劝退了唯一能让你发现故障的信号。
 *
 * 现在按 `getImStatus()` 分文案，并且**连不上时给一颗能点的「重试」**
 * （以前「重新连接」只存在于抽屉里，而抽屉恰恰在连不上时打不开）。
 */
/** 走马灯速度（px/秒）。比这快读不完，比这慢像卡住了 */
const MARQUEE_SPEED = 45
/** 开滚之前先停一下，让人读到开头 */
const MARQUEE_DELAY_MS = 900
/** 滚到尾巴之后再停一下，让人读完结尾 */
const MARQUEE_TAIL_MS = 1400
/** 不需要滚（短消息）时整条停留多久 */
const STATIC_HOLD_MS = 4000
/** 走马灯本身的时长上下限：太短像抽风，太长挡着顶栏不走 */
const MARQUEE_MIN_MS = 1200
const MARQUEE_MAX_MS = 8000
/** clip-path 收起动画的时长，要和 index.css 里 .im-preview 的 transition 对上 */
const COLLAPSE_MS = 360

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n))

export function ChatButton() {
  const t = useT()
  const [unread, setUnread] = useState(() => getImUnread())
  /**
   * 正在滚的那条新消息。null = 不画。
   *
   * **不做队列。**连着来五条时排队播会让顶栏被占住几十秒，而且最后一条
   * （最该看的那条）反而最晚出现。新的直接顶掉旧的，这才是通知该有的行为。
   */
  const [preview, setPreview] = useState<ImPreview | null>(null)
  /** 展开状态。和 preview 分开，是因为 clip-path 过渡需要先有一帧「收起」才跑得起来 */
  const [shown, setShown] = useState(false)
  /** overflow-hidden 的那一层，量可视宽度用 */
  const clipRef = useRef<HTMLSpanElement>(null)
  /** 真正被 transform 推走的那一层，量内容宽度用 */
  const trackRef = useRef<HTMLSpanElement>(null)
  /** 状态面板开着没有。连上之后就用不到了（那时走 openIm） */
  const [placeholder, setPlaceholder] = useState(false)
  /** 连接状态。顶栏据此决定面板里说什么，以及要不要给「重试」 */
  const [status, setStatus] = useState<ImStatus>(() => getImStatus())
  /** 抽屉打开时，顶栏按钮变蓝并负责收起它 */
  const [drawerOpen, setDrawerOpen] = useState(() => imPanelOpen())
  const ref = useRef<HTMLDivElement>(null)

  /*
    未读数、连接状态、IM 有没有接上，三者共用 services/im.ts 的同一路订阅。
    ⚠️ `imReady()` 的变化也走这一路 —— 以前 registerImOpener 是静默改全局变量，
    连上之后这个组件不会重渲染，用户点下去还是占位面板。
  */
  useEffect(
    () =>
      onImChange(() => {
        setUnread(getImUnread())
        setStatus(getImStatus())
        setDrawerOpen(imPanelOpen())
      }),
    [],
  )

  /*
    新消息来了就换内容、并且**先回到收起状态** —— 下一个 layout effect 里再展开，
    这样 clip-path 才有起始帧可插值（直接渲染成展开态是不会有过渡的）。
  */
  useEffect(() => onImPreview((p) => {
    setPreview(p)
    setShown(false)
  }), [])

  /**
   * 量溢出、算时长、排收起。
   *
   * 用 useLayoutEffect 而不是 useEffect：要在浏览器绘制**之前**把 --im-span /
   * --im-dur 写进去。晚一帧的话动画会先按默认值（span 0）跑起来，看到的是文字
   * 先不动、然后突然开始滚。
   *
   * 依赖是 preview（整个对象）—— 它带着递增的 seq，所以同样文字的第二条消息
   * 也会让这一段重跑。
   */
  useLayoutEffect(() => {
    if (!preview) return
    const clip = clipRef.current
    const track = trackRef.current
    if (!clip || !track) return

    /*
      减弱动态效果时不滚。**是不动，不是减速** —— 滚动文字对前庭敏感的人是明确的
      触发源。读不全的部分抽屉里有，而且停留时间给长一点。
      CSS 那边也关了一道（@media prefers-reduced-motion），这里关的是**时长计算**：
      不然会按一个根本不会跑的动画去排收起时间，整条在顶栏上多待好几秒。
    */
    const reduced =
      typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches

    // 4px 容差：亚像素误差会让一条刚好放得下的消息也被判成要滚
    const span = Math.max(0, track.scrollWidth - clip.clientWidth)
    let total = reduced ? STATIC_HOLD_MS + MARQUEE_TAIL_MS : STATIC_HOLD_MS

    if (span > 4 && !reduced) {
      const dur = clamp((span / MARQUEE_SPEED) * 1000, MARQUEE_MIN_MS, MARQUEE_MAX_MS)
      track.style.setProperty('--im-span', `${span}px`)
      track.style.setProperty('--im-dur', `${dur}ms`)
      track.style.setProperty('--im-delay', `${MARQUEE_DELAY_MS}ms`)
      // 顺序要紧：变量先写，动画类后加。反过来动画会以默认值 span 0 起跑（见 JSX 那条注释）
      track.classList.add('im-marquee')
      total = MARQUEE_DELAY_MS + dur + MARQUEE_TAIL_MS
    }

    // 展开：等一帧，让「收起」那一帧先落到屏幕上
    const raf = requestAnimationFrame(() => setShown(true))
    const hide = window.setTimeout(() => setShown(false), total)
    // 收完再卸内容，否则 clip-path 的收起动画会因为节点消失而看不到
    const drop = window.setTimeout(() => setPreview(null), total + COLLAPSE_MS)
    return () => {
      cancelAnimationFrame(raf)
      clearTimeout(hide)
      clearTimeout(drop)
    }
  }, [preview])

  // 点外面收起。和原来那个用户菜单同一套写法
  useEffect(() => {
    if (!placeholder) return
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setPlaceholder(false)
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [placeholder])

  const badge = imUnreadLabel(unread)
  const label = drawerOpen ? t.topbar.chatClose : badge ? `${t.topbar.chat} · ${badge}` : t.topbar.chat
  /**
   * 初始化中（首次连接，或断线后的重连）。
   *
   * **只认 'connecting'**，不能拿 `!imReady()` 去判 —— off / error / kicked /
   * unavailable 这四档恰恰要留着那颗**可点的气泡**：点了能看到状态面板，
   * 连不上时面板里还有「重试」。把它们一起画成转圈，等于把唯一的出口也转没了。
   */
  const loading = status === 'connecting'

  return (
    <div ref={ref} className="relative">
      {/*
        新消息预览条。

        ## 为什么是绝对定位，而不是真的把按钮撑长

        顶栏那一组是 `ml-auto flex`（右对齐），这颗按钮是里面**最后一个**。
        让它真的变宽，整组的左边界就会往左挪 —— 搜索、金币、「下载 App」
        每来一条消息全都横向抖一下，而用户可能正要点其中一个。
        绝对定位从气泡左侧展开，文档流里那颗按钮尺寸一动不动，**零重排**。

        代价是它会盖住左边那两三个控件几秒。这个代价是接受的：它自己会收，
        而且锚在它所说明的那颗按钮上 —— 通知类的浮层本来就是这么长的。

        ## pointer-events-none 是刻意的

        它不可点。一个会自己冒出来、又盖在「下载 App」上面的可点区域，
        等于给用户造了一个误点陷阱：手已经往那儿去了，浮层忽然出现接走了这一下。
        真要进聊天，右边那颗气泡一直在原地。

        ## aria-hidden 也是刻意的

        未读数已经在按钮的 aria-label 里（「消息 · 3」），读屏用户拿到的信息
        和这个功能上线之前一致。把私信正文自动念出来，在有人旁听时反而是泄露。
      */}
      {preview && (
        <div
          aria-hidden
          data-open={shown}
          className={cx(
            'im-preview pointer-events-none absolute right-0 top-0 z-0 flex h-9 w-max items-center',
            // pr-11 = 气泡(36px) + 一点余量，保证文字永远不会压在气泡底下
            'max-w-[min(72vw,24rem)] rounded-lg border border-[#dfdfdf] bg-white pl-3 pr-11 shadow-lg shadow-black/20',
          )}
        >
          {/* min-w-0 + overflow-hidden 两个都要：flex 项默认 min-width:auto 会把
              用过的宽度抬回内容宽度，overflow 不是 visible 时那个自动最小尺寸才归零 */}
          <span ref={clipRef} className="im-preview-clip min-w-0 flex-1 overflow-hidden">
            {/*
              key 用 seq。连着两条一样的「哈喽」时 nick 和 text 都没变，
              React 会复用节点、CSS 动画不会重播 —— 用户看不出有新消息。
              seq 变了才会重挂，动画才会重头跑。
            */}
            <span
              key={preview.seq}
              ref={trackRef}
              /*
                ⚠️ 这里**故意不写 im-marquee**。动画类是在下面那个 layout effect 里
                量完、把 --im-span / --im-dur 设好之后才加上的。

                写在这儿的话，动画会在元素第一次算样式时就以默认值（span 0）起跑，
                然后才被改成真值 —— 实测（headless Chromium）那种情况下 transform
                一直停在 0，走马灯根本不动。先设变量再加类，不依赖「layout effect
                抢在首帧之前」这种时序假设。
              */
              className="block whitespace-nowrap text-xs leading-9"
            >
              {preview.nick && <span className="font-semibold text-brand-hover">{preview.nick}</span>}
              {preview.nick && <span className="text-dim">：</span>}
              <span className="text-fg">{preview.text}</span>
            </span>
          </span>
        </div>
      )}

      <button
        type="button"
        onPointerEnter={requestImPanelLoad}
        onFocus={requestImPanelLoad}
        onClick={() => {
          // 抽屉开着时，顶栏按钮负责收起它。
          if (drawerOpen && closeIm()) return
          // IM 接上了就交给它
          if (openIm()) {
            /*
              ⚠️ 必须显式关掉状态面板。以前这里是裸 return：用户在连接中点过一次
              （面板展开），连上之后再点一次 → 抽屉滑出来，而顶栏下面还挂着那块
              「站内消息正在做」。外点关闭的 handler 判的是「点的是不是 ref 里面」，
              而按钮就在 ref 里面，所以它自己关不掉。
            */
            setPlaceholder(false)
            return
          }
          // 首次点击也提前加载抽屉实现；当前按钮仍显示原有连接状态面板，不等待模块下载。
          requestImPanelLoad()
          /*
            还没接上：**点一下就开始连**，别让用户干等 requestIdleCallback 的 8 秒。
            retryIm 在 off / error / kicked / unavailable 下都是「再试一次」，
            实现层自己会去重（见 imClient 的 ensureImStarted）。
          */
          if (status !== 'connecting') retryIm()
          setPlaceholder((v) => !v)
        }}
        title={label}
        aria-label={label}
        aria-haspopup={imReady() ? undefined : 'dialog'}
        aria-expanded={drawerOpen || placeholder || undefined}
        aria-busy={loading || undefined}
        className={cx(
          // 外观照设计稿（39×36，与「下载 App」同一套描边和投影）。
          // z-10：长条是绝对定位的，不抬一手会盖在按钮上面把点击吃掉
          drawerOpen
            ? 'h-9 shrink-0 rounded-lg border border-[#0060e6] bg-[#007fff] text-white shadow-[inset_0_2px_0_0_#4ba0ff,0_1px_3px_0_#0000000d] transition-colors hover:brightness-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#007fff] focus-visible:ring-offset-2'
            : topbarButton,
          'relative z-10 grid w-[39px] place-items-center',
          !drawerOpen && 'text-black',
          // 面板开着、或有新消息滚着时把气泡点亮，让人看出这两块是一体的
          !drawerOpen && (placeholder || preview) && 'border-[#007fff] text-[#007fff]',
        )}
      >
        {/*
          连上之前画一圈会转的加载环，连上（再看这行代码时就是 ready）之后换回气泡。

          尺寸和气泡一致（18px 见方的容器里放 16px 的环），否则两种状态切换时按钮
          里的东西会跳一下。用 border 画环而不是再引一个 spinner 组件 —— 项目里
          AgeGate / PlayerChunk 也是这么画的，不为此多一个依赖。

          `motion-reduce:animate-none`：转圈是纯装饰性的动效，对前庭敏感的人是负担。
          关掉动画后它仍是一颗环，配合按钮上的 aria-busy，语义不丢。
        */}
        {drawerOpen ? (
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M5 12h14M12 5l7 7-7 7" />
          </svg>
        ) : loading ? (
          <span
            aria-hidden
            className="h-4 w-4 animate-spin rounded-full border-2 border-[#dfdfdf] border-t-[#007fff] motion-reduce:animate-none"
          />
        ) : (
          /*
            双气泡，路径取自设计稿（16×14，1.25px 描边）。用 SVG 而不是 emoji：emoji 在各系统上
            大小和基线差得多。viewBox 沿用稿子里的坐标，四周各让出半个描边宽，按钮里正好居中。
          */
          <svg width="17.25" height="15.25" viewBox="13.875 12.375 17.25 15.25" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M26.7255 15.9636H29.6202C29.8535 15.9636 30.0773 16.059 30.2423 16.2287C30.4073 16.3984 30.5 16.6286 30.5 16.8686V24.341C30.5 24.581 30.4073 24.8112 30.2423 24.9809C30.0773 25.1506 29.8535 25.246 29.6202 25.246H27.8913C27.8329 25.246 27.777 25.2698 27.7357 25.3122C27.6945 25.3546 27.6713 25.4122 27.6713 25.4722V26.7685C27.6713 26.8643 27.631 26.9329 27.5503 26.9744C27.4726 27.0143 27.3974 27.0076 27.3249 26.954L24.9119 25.1917C24.8752 25.1645 24.8331 25.1509 24.7854 25.1509H22.7376C22.5042 25.1509 22.2804 25.0556 22.1154 24.8859C21.9504 24.7162 21.8577 24.486 21.8577 24.246V23.8162M15.3798 13H24.0111C24.2445 13 24.4683 13.0953 24.6333 13.265C24.7983 13.4348 24.891 13.6649 24.891 13.9049V21.348C24.891 21.588 24.7983 21.8181 24.6333 21.9879C24.4683 22.1576 24.2445 22.2529 24.0111 22.2529H19.7901C19.7431 22.2529 19.7003 22.2672 19.6614 22.2959L17.2396 24.1035C17.167 24.1585 17.0908 24.1649 17.0109 24.1227C16.9309 24.0812 16.891 24.0137 16.891 23.9202V22.4814C16.891 22.4214 16.8678 22.3639 16.8266 22.3214C16.7853 22.279 16.7294 22.2552 16.671 22.2552H15.3798C15.1465 22.2552 14.9227 22.1598 14.7577 21.9901C14.5927 21.8204 14.5 21.5902 14.5 21.3502V13.9049C14.5 13.6649 14.5927 13.4348 14.7577 13.265C14.9227 13.0953 15.1465 13 15.3798 13Z" />
          </svg>
        )}

        {/*
          未读红点。压在按钮右上角，pointer-events-none —— 它不该把点击从按钮身上抢走。
          aria 那边不用它：数字已经在按钮的 aria-label 里了，读屏读两遍反而啰嗦。
        */}
        {badge && !drawerOpen && (
          <span
            aria-hidden
            className="pointer-events-none absolute -right-1 -top-1 grid h-4 min-w-4 place-items-center rounded-full bg-live px-1 text-[10px] font-bold leading-none text-white"
          >
            {badge}
          </span>
        )}
      </button>

      {placeholder && (
        <div
          role="dialog"
          aria-label={t.topbar.chat}
          className="absolute right-0 top-full z-50 mt-2 w-56 rounded-xl border border-line bg-surface p-3 shadow-2xl shadow-black/60"
        >
          <p className="text-sm font-semibold">{t.topbar.chat}</p>
          {/*
            一句话说清楚现在到底是什么情况。每一条都对应 imClient 里一种真实的终态，
            别再把它们压成同一句「正在做」（理由见组件头）。
          */}
          <p className={cx('mt-1 text-xs leading-relaxed text-muted', status === 'connecting' && 'animate-pulse')}>
            {status === 'connecting' || status === 'off'
              ? t.topbar.chatConnecting
              : status === 'kicked'
                ? t.im.kickedHint
                : status === 'error'
                  ? t.topbar.chatOffline
                  : t.topbar.chatSoon}
          </p>
          {/*
            连不上时给一个能点的出口。`unavailable` 是后端根本没配（501），
            重试一万次也没用，所以那一档不画按钮 —— 给一颗注定失败的按钮
            和给一句假话一样糟。
          */}
          {(status === 'error' || status === 'kicked') && (
            <button
              type="button"
              onClick={() => retryIm()}
              className="mt-2 w-full rounded-lg border border-line px-2 py-1 text-xs font-semibold transition hover:border-brand hover:text-brand-hover"
            >
              {t.topbar.chatRetry}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
