import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { listenMediaQuery } from '@/lib/mediaQuery'
import { openAuthModal } from '@/services/authModal'
import { PixelButton } from '@/components/ui/PixelButton'
import { GameCover } from '@/components/game/GameCover'
import { useGamesBySlugs } from '@/services/gameCache'
import { coverSrcSet, gameMediaUrl, gameVideoFallbackUrl } from '@/services/gameMedia'
import { cx } from '@/lib/format'
import { useCurrentUser } from '@/services/authSession'
import { FEATURES } from '@/config/features'
import { useT, fmt } from '@/services/i18n'
import { useLang } from '@/services/lang'
import { gameTitle } from '@/services/i18nData'
import { allowsSpeculativePlayerPreload, type NetworkHint } from '@/emulator/preloadPolicy'
import type { Game } from '@/types'
import type { Translation } from '@/locales'
import { usePrefersReducedMotion } from '@/lib/motion'
import { gameListed, useNoWasmMode } from '@/services/noWasm'
import runMyRomIcon from '@/assets/ui/run-my-rom.svg'

/**
 * 首页随机样本还没到货时先顶上的几款。取不到的（不存在 / 已下架）自动跳过，
 * 所以这串写多了也不会在页面上留空位。
 */
const HERO_FALLBACK = ['the-king-of-fighters-97', 'super-mario-world', 'pokemon-emerald']
/** 随机样本到货后就不用再为兜底那几款发请求了。模块级常量，免得每次渲染都换个新数组 */
const NO_SLUGS: string[] = []

/**
 * 多久换一款。
 *
 * 3 秒：卡片的抛入动画是 500ms，所以真正停住让人看清的时间约 2.5 秒 ——
 * 再短就变成走马灯了（读完一个游戏名都来不及），别往下调。
 */
const ROTATE_MS = 3000
/** 卡堆最多同时摞几张 */
const STACK_MAX = 3
/** 卡堆轮换池上限。首页只需少量随机候选，避免把整份游戏目录塞进首屏数据 */
const POOL_MAX = 8

/**
 * 卡堆里第 n 层的位置、角度、缩放和透明度。
 * 写成常量表而不是按 index 算，是因为这几个角度是调出来的 ——
 * 公式生成的等差角度看着像贴纸，手挑的才像随手扔的一摞卡。
 *
 * x / y 是**百分比**（相对卡片自身宽高），不是像素：卡片尺寸按断点变（见下面的
 * CARD / STACK_BOX），写死像素的话大屏上那点偏移会被缩成一条边，卡堆就摊平了。
 * 这几个数是原来给 112px 卡调出来的偏移换算过来的（-18/112 ≈ -16%，以此类推）。
 */
const DEPTH = [
  { x: 0, y: 0, rotate: -4, scale: 1, opacity: 1 },
  { x: -16, y: 12.5, rotate: 7, scale: 0.93, opacity: 0.78 },
  { x: -30, y: 24, rotate: -12, scale: 0.86, opacity: 0.5 },
]

/**
 * 卡堆的占位框与卡片宽度。
 *
 * 框只负责在这一行里占位（卡片是绝对定位的，超出去也不会被框裁掉），
 * 所以框比卡片大一圈：卡片最多旋转 12°、还要往左下错开 30%，
 * 大约要 1.5 倍卡宽才不至于压到左边的文案。
 * 卡片用容器宽度的百分比，改框的尺寸就够了，不用两处一起调。
 */
// md / lg 上这一行还要塞下左边的标题和文案，所以先小一档，宽屏（xl）才放到最大
const STACK_BOX = 'h-56 w-64 lg:h-64 lg:w-72 xl:h-80 xl:w-96'
const CARD = 'w-[55%]'
/** 和 STACK_BOX × CARD 一致，预热与实际卡片必须挑同一档缩放封面。 */
const HERO_COVER_SIZES = '(min-width: 2048px) 352px, (min-width: 1280px) 211px, (min-width: 1024px) 158px, 141px'
const HERO_STACK_QUERY = '(min-width: 768px)'

/** 小屏上卡堆本身隐藏，因此也停掉只服务卡堆的标题轮换和封面预取。 */
function useHeroStackVisible() {
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    const media = window.matchMedia(HERO_STACK_QUERY)
    const update = () => setVisible(media.matches)
    update()
    return listenMediaQuery(media, update)
  }, [])

  return visible
}

/**
 * Fisher-Yates，返回打乱后的下标表。
 *
 * 只在挂载之后跑（见 Banner 里 order 的注释），所以直接用 Math.random 就行，
 * 不需要可复现的种子。
 */
function shuffledIndexes(n: number): number[] {
  const out = Array.from({ length: n }, (_, i) => i)
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    const tmp = out[i]
    out[i] = out[j]
    out[j] = tmp
  }
  return out
}


/**
 * 首页 banner 位：位于标题 + 类型快捷入口之下。
 * 开启 G 币时左侧主横幅 + 右侧「每日任务」；关闭时主横幅占满整行。
 */
export function HomeBanner({ games }: { games?: Game[] }) {
  const t = useT()
  if (!FEATURES.coins) {
    return (
      <section className="container-x" aria-label={t.home.bannerAria}>
        <Banner games={games} />
      </section>
    )
  }
  return (
    <section className="container-x" aria-label={t.home.bannerAria}>
      <div className="grid gap-4 xl:grid-cols-12">
        <Banner games={games} className="xl:col-span-8" />
        <DailyTasks className="xl:col-span-4" />
      </div>
    </section>
  )
}

function Banner({ className, games }: { className?: string; games?: Game[] }) {
  const t = useT()
  const lang = useLang()
  const reduced = usePrefersReducedMotion()
  const heroStackVisible = useHeroStackVisible()

  /**
   * 轮换名单。
   *
   * games 是服务端从全部公开游戏中随机抽出的样本，和「站长精选」名单分开。
   * HomeBanner 比首页数据更早渲染，所以数据到货前先用写死的 slug 顶着（走 gameCache 按需取），
   * 首屏不会空着一块；样本一到就停止为兜底游戏发请求。
   */
  // 小屏完全隐藏卡堆，缺少首页数据时也不要为不可见内容额外请求兜底游戏。
  const fallback = useGamesBySlugs(games?.length || !heroStackVisible ? NO_SLUGS : HERO_FALLBACK)
  // 浏览器没有 WebAssembly 时只轮换能跑的平台（services/noWasm.ts）
  const noWasm = useNoWasmMode()
  const base = useMemo(
    () => (games?.length ? games : fallback).filter((g) => gameListed(noWasm, g.platform, g.slug)).slice(0, POOL_MAX),
    [games, fallback, noWasm],
  )

  /**
   * 顺序**每次进首页都重新打乱**。
   *
   * 以前是热门榜原样切前 8 款、seq 从 0 起，于是不管谁什么时候打开首页，
   * 头一款永远是榜首那个（拳皇 97），后面的顺序也分毫不差 ——
   * 这一栏本来是想「让人看见库里还有什么」，结果成了一张固定海报。
   *
   * 打乱**放在挂载之后**，理由和上面 usePrefersReducedMotion 一样：
   * 服务端渲染时也会执行这段，两边随机数对不上就是 hydration 不匹配。
   * 代价是刚进页面那一下会换一次牌，而换牌本来就有抛入动画兜着，看不出来。
   */
  const [order, setOrder] = useState<number[] | null>(null)
  useEffect(() => {
    if (!heroStackVisible) return
    setOrder(base.length > 1 ? shuffledIndexes(base.length) : null)
  }, [base.length, heroStackVisible])

  const pool = useMemo(
    () => (order && order.length === base.length ? order.map((i) => base[i]) : base),
    [base, order],
  )

  /** 轮换序号，只增不减。取模拿当前那款，减去层数就是卡堆里压着的那几款 */
  const [seq, setSeq] = useState(0)
  const [pointerOver, setPointerOver] = useState(false)
  const [focusWithin, setFocusWithin] = useState(false)
  const paused = pointerOver || focusWithin

  useEffect(() => {
    // 只有一款可转的时候别起定时器：动画会原地重放，看着像闪
    if (!heroStackVisible || reduced || paused || pool.length < 2) return
    const timer = window.setInterval(() => {
      // 后台标签页不推进。不挡的话切回来会一次性补上十几轮，卡堆直接跳到不知道哪一款
      if (document.hidden) return
      setSeq((v) => v + 1)
    }, ROTATE_MS)
    return () => window.clearInterval(timer)
  }, [heroStackVisible, reduced, paused, pool.length])

  /**
   * 把**下一张**封面提前拉下来。
   *
   * 不预取的话，每一轮抛出来的那张是「先空着一个框、图到了再填」，
   * 而它同时正在跑 560ms 的抛入动画 —— 图片一到就是一次解码加重绘，
   * 正好压在动画中间，看着就是卡一下。提前一轮拉好，切换时只是换个 src，直接命中缓存。
   */
  useEffect(() => {
    // 首次随机顺序还没落定时不预热；否则先下载旧顺序的下一张，再下载随机后的下一张。
    if (!heroStackVisible || pool.length < 2 || (base.length > 1 && (!order || order.length !== base.length))) return
    const connection = (navigator as Navigator & { connection?: NetworkHint }).connection
    // 预热只是为了轮换动画顺滑，不应在不轮换、后台或弱网时占用玩家当前资源。
    if (reduced || paused || document.hidden || !allowsSpeculativePlayerPreload(connection)) return
    const next = pool[(seq + 1) % pool.length]
    const src = next ? gameMediaUrl(next, 'cover') : ''
    if (!src) return
    const srcSet = coverSrcSet(src, undefined, undefined, HERO_COVER_SIZES)
    const img = new Image()
    img.sizes = HERO_COVER_SIZES
    if (srcSet) img.srcset = srcSet
    img.src = src
  }, [base.length, order, pool, seq, reduced, paused, heroStackVisible])

  const current = pool.length ? pool[seq % pool.length] : null
  // 名单还没到的时候保留原来那句品牌语，别让标题空着或者闪一下
  const headline = current ? gameTitle(current, lang) : t.home.headline2

  /**
   * 卡堆：第 0 层是当前这款，往下依次是前几轮的。
   * key 用 seq 而不是 slug —— 只有 key 变了 React 才会重新挂载，抛卡动画才会重放；
   * 名单只有一两款时同一个 slug 会连着出现，用 slug 当 key 就永远不动了。
   */
  const stack = useMemo(() => {
    if (!pool.length) return []
    const out: { game: Game; key: number; depth: number }[] = []
    for (let depth = 0; depth < Math.min(STACK_MAX, pool.length); depth++) {
      const n = seq - depth
      if (n < 0) break
      out.push({ game: pool[n % pool.length], key: n, depth })
    }
    return out
  }, [pool, seq])

  return (
    <div
      className={cx(
        // isolate：卡堆是绝对定位 + z-index 的，而顶栏是 sticky z-30。两者原本同在根层叠
        // 上下文里，z-index 打平时按 DOM 顺序决定谁压谁 —— 正文在 <Topbar> 之后，于是往下滚
        // 的时候整摞封面盖在顶栏上（右上角的用户菜单被压住）。isolation:isolate 让这里自成
        // 一个层叠上下文，里面的 z-index 只在卡堆内部比大小，整块横幅再作为 z-auto 去和顶栏比。
        'relative isolate overflow-hidden rounded-card border border-line bg-gradient-to-br from-brand/25 via-surface to-cyan-500/10',
        className,
      )}
      // 指针移上来或者键盘焦点进来就停下。自动轮换的内容必须能停，
      // 否则读到一半标题就换了 —— 想点那张封面时它也正好被抛走
      onMouseEnter={() => setPointerOver(true)}
      onMouseLeave={() => setPointerOver(false)}
      onFocusCapture={() => setFocusWithin(true)}
      onBlurCapture={(event) => {
        /*
          悬停和键盘焦点是两种独立的暂停理由。焦点从卡片里的一个链接移到另一个时，
          不能因为先收到 blur 就恢复轮换，否则正在操作的卡片会自己换走。
        */
        const next = event.relatedTarget
        if (
          (next instanceof Node && event.currentTarget.contains(next)) ||
          event.currentTarget.contains(document.activeElement)
        ) return
        setFocusWithin(false)
      }}
    >
      {current?.video && !reduced && <HeroBackgroundVideo key={`${current.slug}:${current.video}`} game={current} />}
      {current?.video && !reduced && (
        <div
          className="pointer-events-none absolute inset-0 z-[1] bg-gradient-to-r from-surface/70 via-surface/50 to-surface/35"
          aria-hidden
        />
      )}
      <div className="pixel-grid absolute inset-0 z-[2] opacity-40 [mask-image:linear-gradient(to_right,black,transparent)]" aria-hidden />

      <div className="home-banner-content relative z-10 flex min-h-[220px] items-center justify-between gap-6 p-6 sm:p-8">
        <div className="max-w-lg">
          <span className="inline-flex items-center gap-2 rounded-full border border-brand/40 bg-brand-soft px-3 py-1 text-[11px] font-semibold text-brand-hover">
            <span aria-hidden>🕹️</span> {t.home.pill}
          </span>
          <h2 className="mt-3 text-2xl font-extrabold leading-tight tracking-tight sm:text-3xl lg:text-4xl">
            {t.home.headline1}
            <br />
            {/* 标题每 3 秒轮换，长名字换行会把下方整页推走；桌面卡堆只兜横幅最小高度，
                不足以兜住超长游戏名。所有尺寸固定两行并截断，首屏和每次轮换都占同样高度。 */}
            <span className="block min-h-[2.5em]">
              <span
                key={seq}
                className="hero-title animate-hero-title block line-clamp-2 bg-gradient-to-r from-brand-hover via-sky-400 to-cyan-300 bg-clip-text text-transparent"
              >
                {headline}
              </span>
            </span>
          </h2>
          <p className="mt-2 max-w-md text-sm leading-relaxed text-muted">
            {t.home.subcopy}
          </p>
          <div className="mt-5 flex flex-wrap gap-2">
            <PixelButton to="/games" tone="green">
              <span aria-hidden>▶</span>
              <span>{t.home.ctaPlay}</span>
            </PixelButton>
            <PixelButton to="/play-local">
              <img src={runMyRomIcon} alt="" className="h-5 w-5 object-contain [image-rendering:pixelated]" aria-hidden />
              <span>{t.home.ctaUpload}</span>
            </PixelButton>
          </div>
        </div>

        {/* 抛上来的封面堆。每张都是通往那款游戏的链接，不是装饰，所以不能 aria-hidden */}
        <div className={cx('relative hidden shrink-0 md:block', STACK_BOX)}>
          {/* 倒着渲染：DOM 里后出现的压在上面，和 z-index 说的是同一件事，
              这样即使 z-index 失效（比如某个祖先建了新的层叠上下文）叠放顺序也还是对的 */}
          {[...stack].reverse().map(({ game, key, depth }) => {
            const d = DEPTH[Math.min(depth, DEPTH.length - 1)]
            return (
              <div
                key={key}
                className={cx('hero-card absolute left-1/2 top-1/2 transition-[transform,opacity] duration-500 ease-out', CARD)}
                style={{
                  // 居中 + 该层的偏移一起写在这儿；抛入动画放在里层，两者互不覆盖
                  transform: `translate(-50%, -50%) translate(${d.x}%, ${d.y}%) rotate(${d.rotate}deg) scale(${d.scale})`,
                  opacity: d.opacity,
                  // 只在上面那个 isolate 出来的层叠上下文里排先后，不跟顶栏之类的全局层级同场竞技
                  zIndex: DEPTH.length - depth,
                }}
              >
                <div className={depth === 0 ? 'hero-toss animate-hero-toss' : undefined}>
                  <Link
                    to={`/games/${game.slug}`}
                    state={{ platformId: game.platform, adult: game.adult, runtime: game.runtime }}
                    aria-label={fmt(t.home.heroPlay, { name: gameTitle(game, lang) })}
                    className="block overflow-hidden rounded-xl border border-black/10 shadow-xl shadow-black/25 outline-offset-4 transition-transform hover:scale-[1.04] focus-visible:outline-2 focus-visible:outline-brand"
                  >
                    {/* 只给第一张 priority：它是首屏 LCP 的候选，后面每 5 秒新抛的那些
                        再标高优先级就等于没分优先级了。
                        still：这一摞每 5 秒换一批，带视频封面的话就是不停地新建 <video>
                        + 解码 + 销毁，主线程被占住，整页跟着一顿一顿（见 GameCover 的 still） */}
                    <GameCover game={game} ratio="square" iconSize="md" showTitle={false} priority={key === 0} sizes={HERO_COVER_SIZES} sourceMedia={HERO_STACK_QUERY} still />
                  </Link>
                </div>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}

/**
 * 只为当前轮换游戏挂一条静音视频，避免卡堆里的其它视频同时下载和解码。
 * object-cover 保持视频比例并铺满横幅，比例不同时裁掉多余画面，不把视频拉伸变形。
 */
function HeroBackgroundVideo({ game }: { game: Game }) {
  const primarySrc = gameMediaUrl(game, 'video')
  const fallbackSrc = gameVideoFallbackUrl(game, primarySrc)
  const [useFallback, setUseFallback] = useState(false)
  const src = useFallback && fallbackSrc ? fallbackSrc : primarySrc

  if (!primarySrc) return null

  return (
    <video
      src={src}
      poster={game.cover ? gameMediaUrl(game, 'cover') : undefined}
      autoPlay
      muted
      loop
      playsInline
      preload="auto"
      onError={() => {
        if (!useFallback && fallbackSrc) setUseFallback(true)
      }}
      className="pointer-events-none absolute inset-0 z-0 h-full w-full object-cover opacity-60"
      aria-hidden
      tabIndex={-1}
    />
  )
}

interface Task {
  icon: string
  title: string
  reward: number
  done: number
  total: number
}

/** 演示用任务列表；任务结算功能尚未接入 */
function tasksFor(t: Translation): Task[] {
  return [
    { icon: '🎮', title: t.tasks.t1, reward: 10, done: 0, total: 1 },
    { icon: '🏁', title: t.tasks.t2, reward: 50, done: 0, total: 1 },
    { icon: '👥', title: t.tasks.t3, reward: 30, done: 0, total: 2 },
    { icon: '🧭', title: t.tasks.t4, reward: 20, done: 0, total: 1 },
  ]
}

function DailyTasks({ className }: { className?: string }) {
  const t = useT()
  const user = useCurrentUser()
  const tasks = tasksFor(t)
  const total = tasks.reduce((s, task) => s + task.reward, 0)
  const earned = tasks.filter((task) => task.done >= task.total).reduce((s, task) => s + task.reward, 0)
  const pct = Math.round((earned / total) * 100)

  return (
    <div className={cx('flex flex-col rounded-card border border-line bg-surface p-5', className)}>
      <div className="flex items-center justify-between">
        <h2 className="flex items-center gap-2 text-base font-bold">
          <span aria-hidden>📋</span> {t.tasks.title}
        </h2>
        <span className="text-xs text-muted">{t.tasks.refresh}</span>
      </div>

      <ul className="mt-4 flex-1 space-y-2">
        {tasks.map((task) => (
          <li key={task.title} className="flex items-center gap-3 rounded-xl border border-line bg-surface-2 px-3 py-2">
            <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-brand-soft" aria-hidden>
              {task.icon}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium">{task.title}</span>
              <span className="block text-[11px] text-muted">
                {fmt(t.tasks.progress, { done: task.done, total: task.total })}
              </span>
            </span>
            <span className="shrink-0 whitespace-nowrap rounded-md bg-coin-soft px-1.5 py-0.5 text-[11px] font-semibold text-coin">
              +{task.reward}
            </span>
          </li>
        ))}
      </ul>

      <div className="mt-4">
        <div className="flex items-center justify-between text-xs">
          <span className="text-muted">{t.tasks.earnedToday}</span>
          <span className="font-semibold text-coin">
            {fmt(t.tasks.earnedAmount, { earned, total })}
          </span>
        </div>
        <div
          className="mt-2 h-2 overflow-hidden rounded-full bg-coin/15"
          role="progressbar"
          aria-valuenow={pct}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={t.tasks.progressAria}
        >
          <div className="h-full rounded-full bg-coin transition-[width]" style={{ width: `${Math.max(pct, 2)}%` }} />
        </div>
        {user ? (
          <p className="mt-3 text-[11px] text-muted">
            {fmt(t.tasks.loggedIn, { avatar: user.avatar, nickname: user.nickname, coins: user.coins })}
          </p>
        ) : (
          <p className="mt-3 text-[11px] text-muted">
            <button type="button" onClick={openAuthModal} className="font-semibold text-brand-hover hover:underline">
              {t.common.login}
            </button>{' '}
            {t.tasks.guestSuffix}
          </p>
        )}
      </div>
    </div>
  )
}
