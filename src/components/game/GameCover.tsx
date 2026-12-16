import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { preload } from 'react-dom'
import type { CoverGame } from '@/types'
import { platformMap } from '@/data/platforms'
import { gradientFor } from '@/lib/gradients'
import {
  coverImageUrl,
  coverPosterWidth,
  coverSrcSet,
  coverThumbKey,
  gameMediaUrl,
  gameVideoFallbackUrl,
  mediaAssetUrl,
  startCoverCdnSelection,
  subscribeCoverCdnSelection,
  reportCoverLoadFailure,
} from '@/services/gameMedia'
import { cx } from '@/lib/format'
import { whenIdle } from '@/lib/idle'
import { allowsSpeculativePlayerPreload, type NetworkHint } from '@/emulator/preloadPolicy'
import { useT, fmt } from '@/services/i18n'
import { useLang } from '@/services/lang'
import { gameTitle } from '@/services/i18nData'

interface Props {
  /** 完整 Game 或只有封面字段的瘦身版（合集封面就是瘦身版）都行 —— 这里只读画图要用的那几个字段 */
  game: CoverGame
  /** 宽高比：竖版 3/4，4:3 横版，16:9 宽屏，方形 1/1 */
  ratio?: 'portrait' | 'landscape' | 'wide' | 'square'
  className?: string
  /** 是否显示标题（用于没有真实封面的程序化封面） */
  showTitle?: boolean
  iconSize?: 'sm' | 'md' | 'lg'
  /** 是否显示左上角平台角标 */
  showBadge?: boolean
  /** 右下角有其他角标时，为标题预留空间 */
  reserveBottomRight?: boolean
  /**
   * 放在**标题同一行最右边**的东西（榜单卡的游玩次数就挂在这儿）。
   *
   * 和 reserveBottomRight 的分工：那个是「外面另有角标，标题让个位置出来」，
   * 这个是「东西就交给封面画，和标题排成一行」。两者一般不会同时用。
   *
   * ⚠️ 这一层压在深色渐变上，所以文字颜色由**封面这边**定成白色 ——
   * 调用方按自己卡片的主题色传进来的话，浅色主题下就是白底配浅灰，看不见。
   */
  titleRight?: ReactNode
  /**
   * 首屏可见（LCP 候选）。开了就让静态图片 eager + 高优先级下载。
   * 视频故意不跟随这个开关预取：触屏设备把 MP4 当首屏资源时，一张卡就能吃掉数 MB。
   */
  priority?: boolean
  /** 列表缩略图可用更轻的压缩档；详情大图仍保留默认画质。 */
  quality?: 45 | 60 | 75
  /** 游戏卡片使用 hover；非卡片封面保留原有的视口自动预览。 */
  videoMode?: 'hover' | 'visible'
  /** 可选的卡片级悬停状态，使指针移到标题区域时预览仍继续播放。 */
  videoPreviewActive?: boolean
  /**
   * 只用静态封面，不起视频。
   *
   * 给那些**会自己换内容**的位置用（首页 hero 的卡堆每 5 秒抛一张新的）：
   * 那里同时挂着三张卡、每 5 秒换一批，有视频的话就变成不停地新建 <video>、
   * 拉数据、解码、再销毁 —— 解码占住主线程，整页跟着一顿一顿。
   * 何况卡堆里压着的那两张本来只露一个角，播了也没人看得见。
   */
  still?: boolean
  /**
   * 图必须立刻下（不走 lazy），但也不抬 fetchPriority —— 和 priority 的区别就在这儿。
   *
   * 给那些**在视口里被换进来**的位置用（合集卡四宫格轮播）：Safari 对动态换 src 的
   * loading="lazy" 图要等到下一次滚动才真正开始下载，于是换进来的那一格会一直黑着 ——
   * 09-07 线上 KOF 合集「十款游戏只出一张封面、其余三格全黑」就是这么来的。
   */
  eager?: boolean
  /** 图片展示宽度提示，避免窄卡片按整屏宽度下载过大的封面档位。 */
  sizes?: string
  /** 只在媒体条件匹配时提供图片源，避免隐藏的桌面封面在手机上发起请求。 */
  sourceMedia?: string
  /**
   * 很小的封面位置按需取主图的 96px 变换响应，避免下载 300px 原图或保存额外副本。
   * 只给搜索联想、首页类型样例和模糊背景开；普通卡片仍按真实展示宽度挑图。
   * AVIF 暂不能变换时复用已有的历史缩略图，没有历史对象就直接显示原图。
   */
  thumb?: boolean
  /** 只有容器进入视口附近的预取边界后才挂图片 / 视频源，避免原生 lazy 抢首屏带宽。 */
  deferMedia?: boolean
  /** 封面图真正 load 完时调一次（<video> 那一路不会调）。轮播换图要靠它决定何时撤掉过渡层 */
  onImageLoad?: () => void
}

const ratios = {
  portrait: 'aspect-[3/4]',
  landscape: 'aspect-[4/3]',
  wide: 'aspect-video',
  square: 'aspect-square',
}

const iconSizes = {
  sm: 'text-4xl',
  md: 'text-5xl sm:text-6xl',
  lg: 'text-7xl sm:text-8xl',
}

let pageSettled: Promise<void> | null = null

/**
 * 页面 load 之后、浏览器第一次空闲时 resolve；整页只算一次，所有封面视频共用。
 * 站内跳转时 readyState 早已是 complete，只等一次空闲。rIC 的 timeout 保证主线程一直忙也最晚 3 秒放行。
 */
function whenPageSettled(): Promise<void> {
  if (pageSettled) return pageSettled
  pageSettled = new Promise<void>((resolve) => {
    const idle = () => void whenIdle(resolve, { timeout: 3000, fallbackMs: 1500 })
    if (document.readyState === 'complete') idle()
    else window.addEventListener('load', idle, { once: true })
  })
  return pageSettled
}

/** 站长精选只有在网络明显宽裕时才自动拉预览；其他封面只响应玩家悬停。 */
function previewAutoplayAllowed(): boolean {
  const connection = (navigator as Navigator & { connection?: NetworkHint }).connection
  return allowsSpeculativePlayerPreload(connection)
}

/** 触屏设备没有真正的鼠标悬停；避免轻点卡片时触发浏览器合成的鼠标事件下载视频。 */
function canHoverPreview(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(hover: hover) and (pointer: fine)').matches
}

/**
 * 普通游戏卡片显式使用 hover 模式，只在桌面悬停时加载、播放（静音、循环、行内）；
 * 其他封面沿用 visible 模式，在视口内按网络条件自动预览。
 *
 * 触屏设备只显示 poster，不自动拉视频。首页移动端实测曾把一张 1.9MB MP4 选成 LCP，
 * LCP 被拖到 7 秒；而手指滚动时“进入视口”不代表用户想看预览，自动播只会抢游戏封面、
 * 字体和脚本的带宽。没有 poster 时下层的程序化渐变仍在，不会出现黑块。
 *
 * 之所以不直接写 autoPlay 而要用 IntersectionObserver：
 * 首页一屏能排十几张卡，全都 autoPlay 等于同时下载十几个视频、解码十几路画面，
 * 手机上会明显发烫掉帧。只播看得见的那几张，代价就回到可接受范围。
 *
 * visible 模式尊重「减少动态效果」的系统设置；悬停播放是玩家主动操作，不受该设置影响。
 *
 * visible 模式自动拉流还要等页面加载完、浏览器空闲（whenPageSettled），而且只在网络明显宽裕时做。
 * 2026-11-20 首页实测（香港线路）：拳皇 97、恐龙快打两段预览共 3.5MB，水合后 3.3 秒就开始下载，
 * 和 32 张封面抢带宽，最后一张封面拖到 11.9 秒才到。预览只是装饰，封面才是玩家要看的。
 * hover 模式不做自动拉流：玩家自己把鼠标移到卡片才会请求视频。
 */
function CoverVideo({ src: primarySrc, fallbackSrc, poster, fallbackPoster, posterSrcSet, posterSizes, priority = false, mode = 'visible', previewActive }: {
  src: string
  fallbackSrc?: string
  poster?: string
  fallbackPoster?: string
  posterSrcSet?: string
  posterSizes?: string
  priority?: boolean
  mode?: 'hover' | 'visible'
  previewActive?: boolean
}) {
  const ref = useRef<HTMLVideoElement>(null)
  // 大陆加速镜像（EdgeOne）取不到时退回主线路，只换一次；换了视频就重新从首选地址开始
  const [failedSrc, setFailedSrc] = useState('')
  const src = failedSrc === primarySrc && fallbackSrc ? fallbackSrc : primarySrc
  const [failedPoster, setFailedPoster] = useState('')
  const posterSrc = failedPoster === poster && fallbackPoster ? fallbackPoster : poster
  // 变换图失败后改走原图；此时必须一并停用变换版 srcset，才能让回退地址真正生效。
  const activePosterSrcSet = posterSrc === poster ? posterSrcSet : ''
  const [hasVideoFrame, setHasVideoFrame] = useState(false)
  const [localPreviewActive, setLocalPreviewActive] = useState(false)
  const isPreviewActive = previewActive ?? localPreviewActive
  // preload=none 并不能阻止所有浏览器探测带 src 的媒体；非精选视频在悬停前不渲染地址。
  const activeSrc = mode === 'visible' || isPreviewActive ? src : undefined

  useEffect(() => setHasVideoFrame(false), [activeSrc])

  useEffect(() => {
    const v = ref.current
    if (!v) return

    /**
     * 循环播放的兜底。
     *
     * <video loop> 是靠「放到末尾就 seek 回 0」实现的 —— 我在 Chromium 里量过：
     * loop 生效时只有一串 seeked 事件，**ended 一次都不触发**。
     * 所以能走进这个回调，就说明浏览器自己那套循环已经失败、退回普通的结束流程了，
     * 表现就是停在最后一帧、看着像「只播了一次」。
     *
     * 什么时候会失败：seek 回不去的时候。响应不支持 Range、或者素材的时长信息
     * 不可靠（录屏和流式封装出来的 MP4 / WebM 常见）都算。历史视频和手填外链没有经过
     * 新上传器的编码规整；而浏览器 MediaRecorder 输出也可能采用不同封装，仍需保留兜底。
     *
     * 兜底代价接近于零：loop 正常时这段代码永远不会执行。
     */
    const onEnded = () => {
      if (mode === 'hover' && !isPreviewActive) return
      try {
        v.currentTime = 0
      } catch {
        /* seekable 为空时设 currentTime 会抛，交给下面的 load() */
      }
      // seek 没生效（不可 seek 的流会静默忽略）就整段重新加载。
      // load() 走 HTTP 缓存，通常不会真的再下一遍，代价只是 poster 闪一下
      if (v.currentTime > 0.05) v.load()
      void v.play().catch(() => {})
    }
    v.addEventListener('ended', onEnded)

    if (mode === 'hover') {
      if (isPreviewActive) {
        // 只有玩家主动悬停才开始请求视频；卡片离开时暂停并恢复静态封面。
        v.preload = 'auto'
        void v.play().catch(() => {})
      } else {
        v.pause()
        v.preload = 'none'
        setHasVideoFrame(false)
      }
      return () => v.removeEventListener('ended', onEnded)
    }

    const reduced =
      typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
    // 不自动播，但悬停播放和上面的循环兜底照常 —— 是玩家自己把鼠标放上去的
    if (reduced) return () => v.removeEventListener('ended', onEnded)

    // 触屏 / 粗指针设备不预加载也不自动播。桌面浏览器才把视频当“悬停预览”资源。
    const hoverCapable =
      typeof matchMedia === 'function' && matchMedia('(hover: hover) and (pointer: fine)').matches
    if (!hoverCapable) return () => v.removeEventListener('ended', onEnded)

    // 不支持 IntersectionObserver 的老浏览器：退回悬停播放，不做自动播
    if (typeof IntersectionObserver !== 'function') return () => v.removeEventListener('ended', onEnded)

    // 省流量、3G 及以下、低于 3Mbps 或 RTT 超过 300ms：只留悬停播放
    if (!previewAutoplayAllowed()) return () => v.removeEventListener('ended', onEnded)

    let visible = false
    let settled = false
    let disposed = false
    const start = () => {
      // 到这一步才允许加载：在视口外时 preload="none"，不占带宽
      if (v.preload === 'none') v.preload = 'auto'
      // 播完停在末尾的那种：play() 会自动从头开始（规范就是这么定的），
      // 所以滚出去再滚回来也能自愈
      void v.play().catch(() => {
        /* 自动播放被拦（比如省电模式）就算了，悬停仍然能播 */
      })
    }
    const io = new IntersectionObserver(
      ([entry]) => {
        if (!entry) return
        visible = entry.isIntersecting
        if (!visible) v.pause()
        else if (settled) start()
      },
      // 一半以上露出来才播，免得横向轮播里边缘那张一闪一闪
      { threshold: 0.5 },
    )
    io.observe(v)
    void whenPageSettled().then(() => {
      if (disposed) return
      settled = true
      if (visible) start()
    })
    return () => {
      disposed = true
      v.removeEventListener('ended', onEnded)
      io.disconnect()
    }
  }, [activeSrc, isPreviewActive, mode])

  return (
    <>
      {posterSrc && (
        <img
          src={posterSrc}
          srcSet={activePosterSrcSet || undefined}
          sizes={activePosterSrcSet ? posterSizes : undefined}
          alt=""
          aria-hidden
          loading={priority ? 'eager' : 'lazy'}
          fetchPriority={priority ? 'high' : 'auto'}
          // PSI 显示优先 poster 下载很快、绘制仍延迟；只让首屏优先图同步解码，普通卡片保持异步。
          decoding={priority ? 'sync' : 'async'}
          onError={(event) => {
            reportCoverLoadFailure(event.currentTarget.currentSrc || event.currentTarget.src)
            if (poster && fallbackPoster && poster !== fallbackPoster && posterSrc === poster) setFailedPoster(poster)
          }}
          className="absolute inset-0 h-full w-full object-cover transition duration-500 group-hover:scale-105"
        />
      )}
      <video
        ref={ref}
        src={activeSrc}
        muted
        loop
        playsInline
        // poster 由可懒加载、可回退的 img 绘制；视频本身只在桌面进入视口 / 悬停后才取帧。
        preload="none"
        onPlaying={() => setHasVideoFrame(true)}
        onError={() => {
          if (fallbackSrc && src === primarySrc) setFailedSrc(primarySrc)
        }}
        className={cx('absolute inset-0 h-full w-full object-cover transition duration-500 group-hover:scale-105', (!hasVideoFrame || (mode === 'hover' && !isPreviewActive)) && 'opacity-0')}
        // 精选区保留原有可见时自动预览；默认模式在悬停后才加载并播放视频。
        onMouseEnter={() => {
          if (mode !== 'hover') {
            void ref.current?.play().catch(() => {})
            return
          }
          if (!canHoverPreview()) return
          setLocalPreviewActive(true)
        }}
        onMouseLeave={() => {
          if (mode === 'hover' && canHoverPreview()) setLocalPreviewActive(false)
        }}
      />
    </>
  )
}

/**
 * 游戏封面。优先级：视频 > 封面图 > 程序化渐变 + emoji。
 * 媒体（图片 / 视频）以 object-cover 填满封面框，保持封面框现有高度与比例（4:3 横版素材最佳）。
 * cover / video 可以是对象存储 key（自动拼成公开地址）或完整 URL。
 */
export function GameCover({
  game,
  ratio = 'portrait',
  className,
  showTitle = true,
  iconSize = 'md',
  showBadge = true,
  reserveBottomRight = false,
  titleRight,
  priority = false,
  quality = 75,
  videoMode = 'visible',
  videoPreviewActive,
  still = false,
  eager = false,
  sizes,
  sourceMedia,
  thumb = false,
  deferMedia = false,
  onImageLoad,
}: Props) {
  const t = useT()
  const lang = useLang()
  // 封面上的字、alt、aria-label 都得跟界面同一种语言
  const title = gameTitle(game, lang)
  const platform = platformMap[game.platform]
  // 测速结果变更后重算 URL；其它封面组件共享同一轮探测，不各自重复下载探针图。
  const [coverCdnRevision, setCoverCdnRevision] = useState(0)
  const coverImageRef = useRef<HTMLImageElement>(null)
  const mediaContainerRef = useRef<HTMLDivElement>(null)
  const [mediaVisible, setMediaVisible] = useState(!deferMedia)
  useEffect(() => {
    if (!deferMedia) {
      if (!mediaVisible) setMediaVisible(true)
      return
    }
    if (mediaVisible) return
    const node = mediaContainerRef.current
    if (!node || typeof IntersectionObserver !== 'function') {
      // 老浏览器仍显示封面；只在支持视口观察时推迟非关键媒体。
      setMediaVisible(true)
      return
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return
      setMediaVisible(true)
      observer.disconnect()
    }, { rootMargin: '280px' })
    observer.observe(node)
    return () => observer.disconnect()
  }, [deferMedia, mediaVisible])
  const mediaDeferred = deferMedia && !mediaVisible
  const coverSrc = useMemo(
    () => gameMediaUrl(game, 'cover'),
    [game.slug, game.cover, coverCdnRevision],
  )
  const videoSrc = useMemo(
    () => (still ? '' : gameMediaUrl(game, 'video')),
    [still, game.slug, game.video],
  )
  useEffect(() => {
    if (mediaDeferred) return
    const unsubscribe = subscribeCoverCdnSelection(() => {
      // 已完整加载的封面不再切源，避免首访测速完成时整页重复下载；未完成的图切到胜出域。
      const image = coverImageRef.current
      if (videoSrc || (image?.complete && image.naturalWidth > 0)) return
      setCoverCdnRevision((revision) => revision + 1)
    })
    startCoverCdnSelection(game.cover || '')
    return unsubscribe
  }, [game.cover, videoSrc, mediaDeferred])
  // 标准封面小图直接从主图变换；AVIF 暂不能走 CDN 变换，只复用历史缩略图。
  const legacyAvifThumbKey = thumb && game.cover && /\.avif$/i.test(game.cover) ? coverThumbKey(game.cover) : ''
  const legacyAvifThumbSrc = legacyAvifThumbKey ? mediaAssetUrl(legacyAvifThumbKey) : ''
  const coverSizes = sizes || (thumb ? '96px' : '')
  // PSI 列表图审计提示多张封面还能省字节；卡片使用 60 档，优先图仍用 45，详情大图保留 75。
  const coverQuality = priority ? 45 : quality
  // 只有 AVIF 需要沿用旧 -96 对象；其它格式只发一个 96px 主图变换请求。
  const [legacyThumbFailed, setLegacyThumbFailed] = useState(false)
  useEffect(() => setLegacyThumbFailed(false), [legacyAvifThumbSrc])
  const useLegacyAvifThumb = Boolean(legacyAvifThumbSrc && !legacyThumbFailed)
  /**
   * 缩放转码版本。变换失败（额度用完、源图格式不认）时 Cloudflare 回的是错误而不是原图，
   * 所以和缩略图一样要记状态退回原图，不能让卡片停在渐变上。
   */
  const [transformFailed, setTransformFailed] = useState(false)
  useEffect(() => setTransformFailed(false), [coverSrc])
  const [coverFailed, setCoverFailed] = useState(false)
  useEffect(() => setCoverFailed(false), [coverSrc])
  const imgSrc = useLegacyAvifThumb ? legacyAvifThumbSrc : thumb && !transformFailed ? coverImageUrl(coverSrc, 96) : coverSrc
  // 小图只有 96px 一个候选；卡片图才按布局宽度发 srcset。
  const srcSet = !thumb && !useLegacyAvifThumb && !transformFailed ? coverSrcSet(coverSrc, undefined, undefined, coverSizes, coverQuality) : ''
  const transformFallbackAvailable = !useLegacyAvifThumb && !transformFailed && (Boolean(srcSet) || imgSrc !== coverSrc)
  // 视频 poster 也按卡片实际宽度挑图；否则手机首屏会按默认卡片宽度取图，多传一截。
  const posterSrcSet = videoSrc && coverSrc && !thumb
    ? (transformFailed ? '' : imgSrc === coverSrc ? srcSet : coverSrcSet(coverSrc, undefined, undefined, coverSizes, coverQuality))
    : ''
  const posterSizes = coverSizes || (priority || eager ? '100vw' : 'auto, 100vw')

  const posterSrc = coverSrc
    ? useLegacyAvifThumb ? legacyAvifThumbSrc : coverImageUrl(coverSrc, thumb ? 96 : coverPosterWidth(coverSizes), undefined, undefined, coverQuality)
    : ''
  // preload 与 img 用同一组 srcset / sizes，避免先预载大档再额外下载更合适的小档。
  if (!mediaDeferred && priority && videoSrc && coverSrc) {
    preload(posterSrc, {
      as: 'image',
      fetchPriority: 'high',
      ...(posterSrcSet ? { imageSrcSet: posterSrcSet, imageSizes: posterSizes } : {}),
    })
  }
  if (!mediaDeferred && priority && !videoSrc && coverSrc && !sourceMedia) {
    // 普通图片在 SSR 正文里才会被发现；React 把 preload 提到 head 后，可与 CSS / 脚本并行下载。
    preload(imgSrc, {
      as: 'image',
      fetchPriority: 'high',
      ...(srcSet ? { imageSrcSet: srcSet, imageSizes: coverSizes || (priority || eager ? '100vw' : 'auto, 100vw') } : {}),
    })
  }

  return (
    <div
      ref={mediaContainerRef}
      className={cx('relative overflow-hidden', ratios[ratio], className)}
      /*
        图片到位之前，这层背景就是玩家真正看到的东西。

        ⚠️ 一律用程序化渐变，**不要**因为「有封面图」就涂黑。封面是懒加载的，
        在它下载下来之前那几百毫秒（弱网上是几秒）里，黑格子和「坏了」没有任何区别 ——
        平台页一屏就是二十几张卡一起黑着，看起来像整页没加载出来。
        渐变和无封面游戏那类卡片是同一套配色，等图片就位自己盖上去即可。
      */
      style={{ background: gradientFor(game.slug) }}
      role="img"
      aria-label={fmt(t.common.coverAlt, { title })}
    >
      {/* 背景层：视频 / 封面图 / 程序化封面 */}
      {videoSrc && !mediaDeferred ? (
        <CoverVideo
          src={videoSrc}
          fallbackSrc={gameVideoFallbackUrl(game, videoSrc) || undefined}
          poster={posterSrc || undefined}
          fallbackPoster={coverSrc || undefined}
          posterSrcSet={posterSrcSet}
          posterSizes={posterSizes}
          priority={priority}
          mode={videoMode}
          previewActive={videoPreviewActive}
        />
      ) : coverSrc && !coverFailed && !mediaDeferred ? (
        <picture>
          {sourceMedia && (
            <source
              media={sourceMedia}
              srcSet={srcSet || imgSrc}
              sizes={srcSet ? coverSizes || (priority || eager || deferMedia ? '100vw' : 'auto, 100vw') : undefined}
            />
          )}
          <img
            ref={coverImageRef}
            src={sourceMedia ? undefined : imgSrc}
            srcSet={sourceMedia ? undefined : srcSet || undefined}
            /*
              懒加载图用 sizes="auto" 让浏览器按真实布局宽度挑档；不认 auto 的浏览器和首屏 eager 图
              默认退回 100vw。已知尺寸的卡片由调用方显式传 sizes，避免窄图误取大档。
            */
            sizes={srcSet && !sourceMedia ? coverSizes || (priority || eager || deferMedia ? '100vw' : 'auto, 100vw') : undefined}
            alt={title}
            // 首屏那几张必须 eager：对着 LCP 图片加 loading="lazy"，
            // 等于让浏览器先跳过它、发现完别的资源再回头下，LCP 反而更慢
            // deferMedia 已由视口观察器控制到预取范围；放行后若再套原生 lazy，会形成双重延迟，部分浏览器还要等下一次滚动才请求。
            loading={priority || eager || deferMedia ? 'eager' : 'lazy'}
            fetchPriority={priority ? 'high' : 'auto'}
            // PSI 的 LCP 细分显示首屏图片主要耗在元素渲染延迟；仅优先图同步解码，普通封面保持异步。
            decoding={priority ? 'sync' : 'async'}
            onLoad={onImageLoad}
            // 变换图失败先退回源图；源图也失败时再显示程序化渐变背景
            onError={(event) => {
              reportCoverLoadFailure(event.currentTarget.currentSrc || event.currentTarget.src)
              if (useLegacyAvifThumb && !legacyThumbFailed) setLegacyThumbFailed(true)
              else if (transformFallbackAvailable) setTransformFailed(true)
              else setCoverFailed(true)
            }}
            className="absolute inset-0 h-full w-full object-cover transition duration-500 group-hover:scale-105"
          />
        </picture>
      ) : (
        <>
          <div className="pixel-grid absolute inset-0 opacity-70" aria-hidden />
          <div className="absolute inset-0 bg-[radial-gradient(circle_at_30%_20%,rgba(255,255,255,0.35),transparent_55%)]" aria-hidden />
          <div
            className={cx(
              'absolute inset-0 flex items-center justify-center drop-shadow-[0_6px_12px_rgba(0,0,0,0.45)] transition duration-500 group-hover:scale-110',
              iconSizes[iconSize],
              showTitle && ratio === 'portrait' && '-translate-y-3',
            )}
            aria-hidden
          >
            {game.icon}
          </div>
        </>
      )}

      {/* 标题遮罩 */}
      {showTitle && (
        <div
          className={cx(
            'absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/85 via-black/50 to-transparent px-3 pb-2.5 pt-8',
            reserveBottomRight && 'pr-14',
          )}
        >
          {/*
            标题和右边那个数排成一行。没传 titleRight 时这一行只有标题一个 flex-1 的孩子，
            渲染结果和改之前一模一样（这个组件到处都在用，不能因为加插槽就动了别处的版式）。
            items-end：标题占两行时，右边那个数和**最后一行**对齐，不会飘在半空。
          */}
          <div className="flex items-end justify-between gap-2">
            <p className="line-clamp-2 min-w-0 flex-1 text-[13px] font-bold leading-tight text-white drop-shadow">
              {title}
            </p>
            {titleRight !== undefined && (
              <span className="shrink-0 text-[11px] font-semibold leading-tight text-white/90 drop-shadow">
                {titleRight}
              </span>
            )}
          </div>
        </div>
      )}

      {/* 平台角标 */}
      {showBadge && (
        <span
          className="text-pixel absolute left-2 top-2 rounded bg-black/55 px-1.5 py-1 text-[10px] text-white backdrop-blur"
          style={{ borderLeft: `3px solid ${platform.color}` }}
        >
          {platform.shortName}
        </span>
      )}
    </div>
  )
}
