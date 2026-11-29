import { useEffect, useRef, useState, type RefObject } from 'react'
import { Link } from 'react-router-dom'
import type { Collection, CoverGame } from '@/types'
import { cx } from '@/lib/format'
import { coverImageUrl, coverQualityForSizes, coverSrcSet, gameMediaUrl, reportCoverLoadFailure } from '@/services/roms'
import { GameCover } from './GameCover'
import { useT, fmt } from '@/services/i18n'
import { usePrefersReducedMotion } from '@/lib/motion'

/** 四宫格每隔多久换一格 */
const ROTATE_MS = 4_000
/** 淡入时长，和 index.css 里 --animate-cover-fade-in 的 500ms 对齐；旧图要等它淡完再撤 */
const FADE_MS = 500
/** 四宫格摆几张 */
const SHOWN = 4
/**
 * 每格宽度是合集卡片的一半。lazy 图片优先让浏览器按真实格子宽度选档；
 * 后面的 px 项给 eager 图和不支持 sizes="auto" 的浏览器提供接近各断点的回退值。
 */
const COLLECTION_TILE_IMAGE_SIZES = 'auto, (min-width: 1400px) 160px, (min-width: 640px) 120px, 88px'

interface Props {
  collection: Collection
  className?: string
  /** 首屏范围内的小图立即加载，但不因此把每格都提升成最高网络优先级。 */
  eager?: boolean
  /** 只给首屏最主要的那一格最高下载优先级。 */
  priority?: boolean
  /** 首页下方合集封面靠近视口时才挂载，避免四宫格图片抢首屏连接。 */
  deferCover?: boolean
}

/**
 * 合集卡片：四宫格封面 + 标题 + 描述 + 作者 / 游戏数。
 *
 * 封面是**最新放入的四款游戏**拼的 2×2。为什么不让作者自己传一张封面图：
 * 合集是活的，作者今天加一款明天加一款，自动封面能一直反映最新内容；
 * 而让他传图意味着每次都要记得换，最后满屏都是过期封面。
 *
 * 不足四款时不留空格子 —— 一张就铺满、两张就左右各半、三张是「左边一大 + 右边两小」。
 * 留空格子会让新建的合集看起来像坏了。
 */
export function CollectionCard({ collection, className, eager, priority, deferCover }: Props) {
  const t = useT()
  const pool = collection.covers

  return (
    <Link
      to={`/collections/${collection.id}`}
      className={cx(
        'group card-hover block overflow-hidden rounded-card border border-line bg-surface hover:border-brand/60',
        className,
      )}
    >
      {/*
        整块封面是正方形；里面按张数分格。用 grid 而不是 flex：
        两行两列各占一半是 grid 一句话的事，而 flex 要靠百分比高度层层传下去。
      */}
      <div className="relative aspect-square w-full overflow-hidden bg-surface-2">
        <CoverGrid pool={pool} eager={eager} priority={priority} deferCover={deferCover} emptyLabel={t.collections.emptyCover} />
        <div className="absolute inset-0 bg-black/0 transition duration-300 group-hover:bg-black/15" />
      </div>

      <div className="space-y-1 p-3">
        <h3 className="truncate text-sm font-semibold leading-tight" title={collection.title}>
          {collection.title}
        </h3>
        {/*
          描述为空时仍占一行，但要写成包含标题和游戏数的真实摘要。
          「还没有描述」曾被 Google 抓成首页摘要，既重复又没有搜索含义。
        */}
        <p className={cx('truncate text-[11px]', collection.description ? 'text-muted' : 'text-dim')}>
          {collection.description || fmt(t.seo.collectionDesc, { title: collection.title, n: collection.gameCount })}
        </p>
        <div className="flex items-center justify-between gap-2 pt-0.5 text-[11px] text-muted">
          <span className="flex min-w-0 items-center gap-1.5">
            <span aria-hidden className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-surface-2 text-[11px]">
              {collection.author.avatar}
            </span>
            <span className="truncate">{collection.author.nickname}</span>
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            {/*
              浏览量 0 就不画 —— 一排新建的合集全挂着「👁 0」看着像坏了。
              详情页那处相反（0 也显示，作者需要知道），理由写在那边。
            */}
            {collection.viewCount > 0 && (
              <span title={fmt(t.collections.viewCount, { n: String(collection.viewCount) })}>
                👁 {collection.viewCount}
              </span>
            )}
            <span title={fmt(t.collections.gameCount, { n: String(collection.gameCount) })}>
              🎮 {collection.gameCount}
            </span>
          </span>
        </div>
      </div>
    </Link>
  )
}

/**
 * 封面分格。张数不同排布不同，目的都是「把整块正方形填满，不留空洞」：
 *   4 张 → 2×2
 *   3 张 → 左边一张通高，右边上下两张
 *   2 张 → 左右各半
 *   1 张 → 铺满
 *   0 张 → 一句占位文字（新建还没加游戏的合集）
 *
 * 超过 4 款时四宫格**轮播**：每隔 ROTATE_MS 随机挑一格，换成合集里当前没露出来的另一款，
 * 让访客不点进去也看得出这个合集大概装了什么（用户 09-07 提的）。
 * 只在卡片进入视口、页面在前台、用户没开「减少动态效果」时才转 —— 首页一栏十几张卡，
 * 全在后台空转是白烧电。
 */
function CoverGrid({ pool, eager, priority, deferCover, emptyLabel }: { pool: CoverGame[]; eager?: boolean; priority?: boolean; deferCover?: boolean; emptyLabel: string }) {
  const rootRef = useRef<HTMLDivElement>(null)
  const shown = useCoverRotation(pool, rootRef)
  const rotating = pool.length > SHOWN

  if (!pool.length) {
    return (
      <div className="grid h-full w-full place-items-center px-3 text-center text-[11px] text-dim">{emptyLabel}</div>
    )
  }
  // 每一格自己是正方形的一半，所以给 GameCover 传 square，四张拼起来仍然是正方形。
  // key 用格子的序号而不是游戏：轮播换图时格子不动、里面的图淡入淡出（见 Tile）
  const cell = (i: number, cls?: string) => (
    <div key={i} className={cx('relative overflow-hidden', cls)}>
      <Tile game={pool[shown[i]] ?? pool[i]} eager={eager} priority={priority && i === 0} deferCover={deferCover} still={rotating} />
    </div>
  )
  const n = Math.min(pool.length, SHOWN)
  if (n === 1) return <div className="h-full w-full">{cell(0, 'h-full w-full')}</div>
  if (n === 2) return <div className="grid h-full w-full grid-cols-2">{[cell(0), cell(1)]}</div>
  if (n === 3) {
    return (
      <div className="grid h-full w-full grid-cols-2 grid-rows-2">
        {cell(0, 'row-span-2')}
        {cell(1)}
        {cell(2)}
      </div>
    )
  }
  return (
    <div ref={rootRef} className="grid h-full w-full grid-cols-2 grid-rows-2">
      {[cell(0), cell(1), cell(2), cell(3)]}
    </div>
  )
}

/**
 * 一格封面，换图时交叉淡入。
 *
 * ⚠️ 不能「换 game 然后让新的 GameCover 淡入」—— 09-07 线上就是这么黑的：
 * GameCover 有封面时底色是 #000，里面的 <img> 是 loading=lazy + decoding=async，新元素挂上去之后
 * 图片要再解码一轮才画得出来，而淡入动画一挂上就开始 —— 于是淡入的是一块黑，图片过后才「啪」一下出现。
 * 预加载（new Image()）只能保证字节在缓存里，保证不了新 <img> 第一帧就画出来。
 *
 * 所以这里分三步：
 *   1. 新图先以我们自己的一个透明 <img> 挂在最上层，等它 **load 且 decode 完**（真画得出来了）
 *   2. 再给它淡入动画，压在旧的 GameCover 上
 *   3. 淡完把 cur 换成新游戏，**等 GameCover 那张 <img> 自己报 load** 才撤我们的透明层
 *      （兜底 1.5 秒，视频那一路没有 load 事件）
 * 全程旧图一直在底下，任何一帧都不会露出 #000。
 * 没有真封面（程序化渐变）的游戏不用等，渐变是即时画出来的，直接淡入。
 *
 * ⚠️ 换过图的格子 GameCover 必须 eager（见 GameCover 的 eager 注释）：
 * 09-07 线上 KOF 合集十款游戏只剩一张封面、三格全黑 —— 就是换进来的 lazy <img> 换了 src 之后
 * Safari 不下载（要等下一次滚动），200ms 定时一到透明层撤掉，底下是 #000。
 * 轮播只在卡片进了视口才跑，所以换过图的格子 eager 不会多花一个字节。
 */
function Tile({ game, eager, priority, deferCover, still }: { game: CoverGame; eager?: boolean; priority?: boolean; deferCover?: boolean; still: boolean }) {
  const [cur, setCur] = useState(game)
  /** 正在换进来的那一款，以及它走到哪一步了 */
  const [incoming, setIncoming] = useState<{ game: CoverGame; phase: 'loading' | 'fading' | 'settling' } | null>(null)
  /** 这一格换过图没有。换过就说明卡片在视口里，底下那张 GameCover 从此 eager */
  const [swapped, setSwapped] = useState(false)

  useEffect(() => {
    if (game.slug === cur.slug) {
      // 换图中途 pool 又把它换回来了：撤掉半路上的那张
      if (incoming && incoming.game.slug !== game.slug) setIncoming(null)
      return
    }
    if (incoming?.game.slug === game.slug) return
    // 没封面图 → 渐变即时可画，直接进淡入；有封面图 → 等 <img> 自己报 load + decode
    setIncoming({ game, phase: game.cover ? 'loading' : 'fading' })
  }, [game, cur, incoming])

  // 淡入播完 → cur 换成新的，进入 settling：等底下 GameCover 的图真到了再撤透明层
  useEffect(() => {
    if (incoming?.phase !== 'fading') return
    const t1 = window.setTimeout(() => {
      setCur(incoming.game)
      setSwapped(true)
      setIncoming({ game: incoming.game, phase: 'settling' })
    }, FADE_MS + 50)
    return () => window.clearTimeout(t1)
  }, [incoming])
  // settling 的兜底：程序化封面 / 视频没有 load 事件，1.5 秒后无论如何撤层（同 URL 早已解码，正常几帧就到）
  useEffect(() => {
    if (incoming?.phase !== 'settling') return
    const t2 = window.setTimeout(() => setIncoming(null), 1500)
    return () => window.clearTimeout(t2)
  }, [incoming])
  const onCurLoaded = () => setIncoming((v) => (v?.phase === 'settling' ? null : v))

  const incomingSrc = incoming?.game.cover ? gameMediaUrl(incoming.game, 'cover') : ''
  const incomingQuality = coverQualityForSizes(COLLECTION_TILE_IMAGE_SIZES)
  const incomingSrcSet = incomingSrc
    ? coverSrcSet(incomingSrc, undefined, undefined, COLLECTION_TILE_IMAGE_SIZES, incomingQuality)
    : ''
  const incomingDisplaySrc = incomingSrc
    ? coverImageUrl(incomingSrc, 240, undefined, undefined, incomingQuality)
    : ''
  const incomingTransformAvailable = Boolean(incomingSrcSet || (incomingSrc && incomingDisplaySrc !== incomingSrc))

  return (
    <div className="relative h-full w-full">
      <GameCover
        game={cur}
        ratio="square"
        showTitle={false}
        showBadge={false}
        still={still}
        videoMode="hover"
        priority={priority && !incoming}
        eager={(eager && !incoming) || swapped}
        sizes={COLLECTION_TILE_IMAGE_SIZES}
        onImageLoad={onCurLoaded}
        className="h-full w-full"
        deferMedia={deferCover && !priority}
      />
      {incoming && (
        <div
          key={incoming.game.slug}
          className={cx('absolute inset-0', incoming.phase === 'loading' ? 'opacity-0' : incoming.phase === 'fading' ? 'animate-cover-fade-in' : 'opacity-100')}
        >
          {incomingSrc ? (
            <img
              src={incomingDisplaySrc}
              srcSet={incomingSrcSet || undefined}
              sizes={incomingSrcSet ? COLLECTION_TILE_IMAGE_SIZES : undefined}
              alt=""
              aria-hidden
              loading="eager"
              decoding="async"
              className="absolute inset-0 h-full w-full object-cover"
              onLoad={(e) => {
                const img = e.currentTarget
                // decode() 之后这张图才是「真画得出来」；不支持 decode 的浏览器直接放行
                const go = () => setIncoming((v) => (v && v.game.slug === incoming.game.slug && v.phase === 'loading' ? { ...v, phase: 'fading' } : v))
                if (typeof img.decode === 'function') img.decode().then(go, go)
                else go()
              }}
              onError={(event) => {
                const image = event.currentTarget
                // 轮播图也要报告变换故障；否则额度耗尽后每次轮播都会重复请求坏变体。
                reportCoverLoadFailure(image.currentSrc || image.src)
                // 变换额度或 CDN 暂时故障时只退回一次原图，先清 srcset 避免浏览器立刻重选失败变体。
                let original = incomingSrc
                try {
                  // src 可能是同源相对地址；比较解析后的值，避免失败时把同一原图反复重新赋值。
                  original = new URL(incomingSrc, image.ownerDocument.baseURI).href
                } catch {
                  /* 非浏览器测试环境保留原值 */
                }
                if (incomingSrc && incomingTransformAvailable && image.src !== original) {
                  image.removeAttribute('srcset')
                  image.src = incomingSrc
                } else {
                  setIncoming((v) => (v && v.game.slug === incoming.game.slug ? null : v))
                }
              }}
            />
          ) : (
            <GameCover game={incoming.game} ratio="square" showTitle={false} showBadge={false} still className="h-full w-full" />
          )}
        </div>
      )}
    </div>
  )
}


/**
 * 轮播状态：四个格子各自摆的是 pool 里第几款。超过 4 款才转，否则就是 [0,1,2,3] 不动。
 *
 * 每一拍：随机挑一格（不挑上一拍刚换过的那格，免得同一格连着跳）、随机挑一款当前没露出来的，
 * **先把它的封面图预加载好再换** —— 不预加载的话换进来的是一格底色、图片再慢慢出现，
 * 那不是淡入，是闪屏。图加载失败这一拍就跳过。
 * 各张卡片的起拍时间随机错开：首页一栏十几张卡若同一秒一起换，看起来像整页在抽搐。
 */
function useCoverRotation(pool: CoverGame[], rootRef: RefObject<HTMLDivElement | null>): number[] {
  const [shown, setShown] = useState<number[]>(() => Array.from({ length: SHOWN }, (_, i) => i))
  /** 最新 shown 的镜像：tick 里要读它，而 tick 是定时器回调，闭包里的 state 会过时 */
  const shownRef = useRef(shown)
  shownRef.current = shown
  const inView = useInView(rootRef)
  const reduced = usePrefersReducedMotion()
  const lastTile = useRef(-1)
  /** pool 变了（列表刷新、同一张卡换了合集）就从头来。首次挂载不算「变了」 */
  const poolKey = pool.map((g) => g.slug).join('|')
  const seenKey = useRef(poolKey)
  useEffect(() => {
    if (seenKey.current === poolKey) return
    seenKey.current = poolKey
    setShown(Array.from({ length: SHOWN }, (_, i) => i))
    lastTile.current = -1
  }, [poolKey])

  useEffect(() => {
    if (pool.length <= SHOWN || !inView || reduced) return
    let timer = 0
    let cancelled = false

    const tick = () => {
      if (cancelled) return
      // 切到别的标签页就不换：换了也没人看，回来时再接着转
      if (document.visibilityState === 'hidden') return schedule(ROTATE_MS)
      const cur = shownRef.current
      const hidden = pool.map((_, i) => i).filter((i) => !cur.includes(i))
      if (hidden.length) {
        let tile = Math.floor(Math.random() * SHOWN)
        if (tile === lastTile.current) tile = (tile + 1) % SHOWN
        const next = hidden[Math.floor(Math.random() * hidden.length)]
        const game = pool[next]
        const swap = () => {
          if (cancelled) return
          lastTile.current = tile
          setShown((latest) => {
            // 预加载期间这一款已经在格子里了（理论上不会，守一下）：这一拍作废
            if (latest.includes(next)) return latest
            const copy = latest.slice()
            copy[tile] = next
            return copy
          })
        }
        const originalUrl = game.cover ? gameMediaUrl(game, 'cover') : ''
        const quality = coverQualityForSizes(COLLECTION_TILE_IMAGE_SIZES)
        const srcSet = originalUrl
          ? coverSrcSet(originalUrl, undefined, undefined, COLLECTION_TILE_IMAGE_SIZES, quality)
          : ''
        const url = originalUrl ? coverImageUrl(originalUrl, 240, undefined, undefined, quality) : ''
        if (url) {
          // 先把字节**和解码**都做完再换：Tile 那边还会再等一次 load+decode 兜底（见 Tile 注释），
          // 这里先做完，那一步就几乎是瞬时的
          const img = new Image()
          let fellBackToOriginal = false
          img.sizes = COLLECTION_TILE_IMAGE_SIZES
          if (srcSet) img.srcset = srcSet
          img.onload = () => {
            if (typeof img.decode === 'function') img.decode().then(swap, swap)
            else swap()
          }
          // 变换失败时退回原图；两条都失败才跳过，避免 CDN 暂时故障卡住整张合集轮播。
          img.onerror = () => {
            // 离屏预载路径绕过 GameCover 的错误处理，也必须参与页面级熔断。
            reportCoverLoadFailure(img.currentSrc || img.src)
            if (originalUrl && !fellBackToOriginal && (srcSet || url !== originalUrl)) {
              fellBackToOriginal = true
              img.srcset = ''
              img.src = originalUrl
            }
          }
          img.src = url
        } else {
          // 没有真封面的游戏：程序化封面不用加载，直接换
          swap()
        }
      }
      schedule(ROTATE_MS)
    }
    const schedule = (ms: number) => {
      window.clearTimeout(timer)
      timer = window.setTimeout(tick, ms)
    }
    // 起拍随机错开，别让一排卡片同一秒一起换
    schedule(ROTATE_MS / 2 + Math.random() * ROTATE_MS)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [pool, inView, reduced])

  return shown
}

/** 元素在不在视口里（进过一次就算，卡片滚出去再滚回来不用重新等） */
function useInView(ref: RefObject<HTMLElement | null>): boolean {
  const [inView, setInView] = useState(false)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    if (typeof IntersectionObserver === 'undefined') {
      setInView(true)
      return
    }
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) setInView(e.isIntersecting)
      },
      { rootMargin: '10% 0px' },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [ref])
  return inView
}
