/**
 * 播放器的懒加载壳。详情页只 import 这一个文件；普通单机详情页先画轻量启动界面，
 * 玩家聚焦或按下开始按钮时才取 EmulatorPlayer 本体，适配器再按运行时动态加载。
 */
import { Suspense, useEffect, useRef, useState, type ReactNode } from 'react'
import { lazyNamed } from '@/routes/lazy'
import type { ComponentProps } from 'react'
import type { EmulatorPlayer as EmulatorPlayerType } from './EmulatorPlayer'
import { useT } from '@/services/i18n'
import { allowsSpeculativePlayerPreload, type NetworkHint } from './preloadPolicy'
import { DETAIL_PAGE_STAGE_ASPECT, mobileScreenAspect, stageHeightCap } from './screenAspect'
import { cx } from '@/lib/format'
import { Button, buttonClasses } from '@/components/ui/Button'
import { romLanguageLabel, type RomSlotLang } from '@/config/languages'
import shareIcon from '@/assets/game-detail/share.svg?no-inline'
import downloadIcon from '@/assets/game-detail/download.svg?no-inline'
import type { PlatformId } from '@/types'
import type { StartupEvent, StartupEventName } from '@/services/startupFunnel'

const loadPlayer = () => import('./EmulatorPlayer')
const LazyPlayer = lazyNamed(loadPlayer, 'EmulatorPlayer')

let preloaded = false
/**
 * 玩家按下启动控件或键盘聚焦时，提前拉播放器 chunk（只下载、不挂载）；单纯悬停不下载。
 *
 * 启动壳出现前年龄门已放行；这里把玩家明确开始操作的意图和 chunk 下载并行，
 * 点击时直接复用同一个 ESM 模块 promise。仅浏览页面时不再提前取几十 KB 的播放器代码。
 * 失败不用管：真正挂载时 lazy() 会再试一次，那时才由它报错。
 */
function preloadPlayer(): void {
  if (preloaded) return
  const connection = typeof navigator === 'undefined'
    ? undefined
    : (navigator as Navigator & { connection?: NetworkHint }).connection
  if (!allowsSpeculativePlayerPreload(connection)) return
  preloaded = true
  loadPlayer().catch(() => {
    preloaded = false
  })
}

type PlayerProps = ComponentProps<typeof EmulatorPlayerType>

interface StartupIntent {
  attemptId: string
  startedAt: number
}

/** 在轻量启动壳里造 128 bit id，避免等播放器代码下载完后才开始计时。 */
function newStartupIntentId(): string {
  const cryptoApi = globalThis.crypto
  if (typeof cryptoApi?.randomUUID === 'function') return cryptoApi.randomUUID()
  const bytes = new Uint8Array(16)
  if (typeof cryptoApi?.getRandomValues === 'function') cryptoApi.getRandomValues(bytes)
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256)
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * 详情页（新版设计稿）播放器到货之前的占位：和播放器空闲态**同尺寸、同底图**。
 *
 * 详情页首屏依次会出现三帧：年龄门「确认中」→ 播放器分块下载中 → 播放器空闲态。SSR 首屏画的就是第一帧。
 * 三帧必须是同一个版位，否则每换一帧下面的标题和资料就跳一下（CLS），首屏也会先是一块和设计稿不一样的黑板：
 *   · 桌面 2:1 + 同一条高度上限，手机按平台原生比例（和播放器舞台用同一张表）；
 *   · 同样的模糊封面 + 黑色渐变，中间同一张小封面和标题，只把开始按钮换成转圈；
 *   · 下面那条弹幕栏占位和真实弹幕栏（LiveChatBar variant="page"）等高。
 *
 * 导出给 GameDetailPage 的年龄门「确认中」那一帧复用；成人游戏那边不要传 stagePoster（核实前不露清晰封面）。
 */
export function DetailStagePlaceholder({
  backdrop,
  displayTitle,
  stagePoster,
  platformId,
  label,
}: {
  backdrop?: ReactNode
  displayTitle?: string
  stagePoster?: ReactNode
  platformId?: PlatformId
  label: string
}) {
  return (
    <DetailStageFrame backdrop={backdrop} displayTitle={displayTitle} stagePoster={stagePoster} platformId={platformId} busy>
      <div role="status" aria-live="polite" className="flex flex-col items-center gap-3 text-center">
        <span className="h-8 w-8 animate-spin rounded-full border-2 border-white/25 border-t-brand" aria-hidden />
        <span className="text-xs font-medium tracking-wide text-white/70">{label}</span>
      </div>
    </DetailStageFrame>
  )
}

/** 年龄门、播放器分块等待和轻量启动壳共用同一舞台，状态变化时不改变版位几何。 */
function DetailStageFrame({
  backdrop,
  displayTitle,
  stagePoster,
  platformId,
  busy = false,
  children,
}: {
  backdrop?: ReactNode
  displayTitle?: string
  stagePoster?: ReactNode
  platformId?: PlatformId
  busy?: boolean
  children: ReactNode
}) {
  return (
    <div aria-busy={busy || undefined}>
      <div className="overflow-hidden rounded-t-2xl border border-line bg-black">
        <div
          className={cx(
            'relative flex w-full flex-col overflow-hidden bg-black',
            DETAIL_PAGE_STAGE_ASPECT,
            stageHeightCap(false),
          )}
        >
          <div
            className={cx(
              'relative w-full flex-none overflow-hidden bg-black sm:flex-1 sm:aspect-auto',
              platformId ? mobileScreenAspect(platformId) : 'aspect-video',
            )}
          >
            {backdrop && <div className="absolute inset-0 opacity-60 blur-sm">{backdrop}</div>}
            <div className="scanlines absolute inset-0" aria-hidden />
            <div className="absolute inset-0 bg-gradient-to-t from-black via-black/60 to-black/20" />
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 px-6 text-center lg:gap-6">
              {(stagePoster || displayTitle) && (
                <div className="flex max-w-full flex-col items-center gap-3 lg:gap-4">
                  {stagePoster && (
                    <div aria-hidden className="size-[72px] overflow-hidden rounded-[7px] drop-shadow-[0_4px_3.35px_rgba(0,0,0,0.1)] max-sm:hidden lg:size-[111px]">
                      {stagePoster}
                    </div>
                  )}
                  {displayTitle && (
                    <p className="max-w-full truncate text-xl font-extrabold leading-tight tracking-[-0.35px] text-[#f2f4f8] lg:text-[30px] lg:leading-9">
                      {displayTitle}
                    </p>
                  )}
                </div>
              )}
              {children}
            </div>
          </div>
          {/*
            手机端真实播放器把工具栏排在画面比例框之后；占位若只画画面，播放器挂载时会多出约一行高度，
            把详情资料向下推并产生 CLS。真实工具栏手机端是 44px 按钮 + 12px 内边距 + 1px 边线，
            桌面端是 32px 按钮 + 16px 内边距 + 1px 边线；桌面端这行本来就在 2:1 舞台比例内。
          */}
          <div aria-hidden className="h-[57px] shrink-0 border-t border-line bg-surface sm:h-[49px]" />
        </div>
      </div>
      {/* 弹幕栏占位：和 LiveChatBar variant="page" 一样高（py-2 + 40px 输入框 + 底边框） */}
      <div className="h-[57px] rounded-b-2xl border border-t-0 border-[#dce3e8] bg-[#fcfcfc]" aria-hidden />
    </div>
  )
}

/**
 * 播放器 chunk 还在下载时的占位：保持版位，别让内容在到货那一刻跳一下。
 *
 * 外框和 EmulatorPlayer 的外框、年龄门「正在确认」那一帧完全一样（rounded-2xl / border / bg-black /
 * 压暗的封面）—— 这三段是连着出现的，框一变形玩家就觉得页面在抽。以前这里是一块纯黑：
 * 门刚放行、chunk 没到的那几百毫秒里封面消失、变成黑板，看着像播放器坏了。
 */
function PlayerFallback({
  fill,
  backdrop,
  pagePresentation,
  displayTitle,
  stagePoster,
  platformId,
}: {
  fill?: boolean
  backdrop?: ReactNode
  pagePresentation?: boolean
  displayTitle?: string
  stagePoster?: ReactNode
  platformId?: PlatformId
}) {
  const t = useT()
  const status = (
    <div role="status" aria-live="polite" className="flex flex-col items-center gap-3 text-center">
      <span className="h-8 w-8 animate-spin rounded-full border-2 border-white/25 border-t-brand" aria-hidden />
      <span className="text-xs font-medium tracking-wide text-white/70">{t.player.statusLoading}</span>
    </div>
  )
  if (fill) {
    return (
      <div className="flex h-full w-full items-center justify-center bg-black" aria-busy="true">
        {status}
      </div>
    )
  }
  if (pagePresentation) {
    return (
      <DetailStagePlaceholder
        backdrop={backdrop}
        displayTitle={displayTitle}
        stagePoster={stagePoster}
        platformId={platformId}
        label={t.player.statusLoading}
      />
    )
  }
  return (
    <div className="overflow-hidden rounded-2xl border border-line bg-black" aria-busy="true">
      <div className="relative aspect-video w-full overflow-hidden bg-black">
        {backdrop && <div className="absolute inset-0 opacity-25 blur-sm">{backdrop}</div>}
        <div className="absolute inset-0 bg-black/80" />
        <div className="absolute inset-0 flex items-center justify-center">{status}</div>
      </div>
    </div>
  )
}

type LauncherAction = 'start' | 'download' | 'open'

const PAGE_ICON_BUTTON =
  'inline-grid h-12 place-items-center border-[1.25px] border-line-strong bg-white px-4 shadow-[0_4px_0_0_var(--color-line-strong)] transition-[transform,box-shadow,background-color] duration-100 hover:bg-surface-2 active:translate-y-[3px] active:shadow-none focus-visible:relative focus-visible:z-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-black disabled:pointer-events-none disabled:opacity-65'

function canDeferPagePlayer(props: PlayerProps): boolean {
  // 自动播放、联机、房间面板与异常 ROM 路径依赖播放器在页面初始化时挂载，继续走旧路径。
  if (!props.pagePresentation || props.autoStart || props.fill || props.debug) return false
  if (props.invite || props.cloudInvite || props.watch || props.liveInvite) return false
  if (props.livePanelSlot || props.matchPanelSlot || props.onPageMatchRequest) return false
  if ((props.maxPlayers ?? 1) > 1 || props.platform.id === 'psp') return false
  // 可选 DOS 资料片要在开局前勾选；轻量壳不呈现该选项时必须保留完整播放器入口。
  if (props.dosExtras?.some((extra) => extra.optional)) return false
  // 在线版本缺失或读不到时也先画轻量壳；只有玩家点「选择 ROM」才加载完整播放器与本地文件流程。
  return true
}

function PagePlayerLauncher({
  props,
  onStart,
  onDownload,
  onOpenPlayer,
}: {
  props: PlayerProps
  onStart: () => void
  onDownload: () => void
  onOpenPlayer: () => void
}) {
  const t = useT()
  const romReady = Boolean(props.romUrl) && !props.romChecking && !props.romUnavailable
  const romUnavailable = !props.romUrl && !props.romChecking && (props.romUnavailable || props.romUnreachable)

  return (
    <DetailStageFrame
      backdrop={props.backdrop}
      displayTitle={props.displayTitle}
      stagePoster={props.stagePoster}
      platformId={props.platform.id}
      busy={Boolean(props.romChecking)}
    >
      <div className="flex min-h-[30px] items-center justify-center">
        <p
          role={romReady ? 'status' : undefined}
          aria-live={romReady ? 'polite' : undefined}
          aria-hidden={!romReady}
          className={cx(
            'inline-flex items-center gap-2 rounded-full border border-emerald-200/25 bg-emerald-950/55 px-3 py-1.5 text-xs font-semibold text-emerald-50 shadow-sm backdrop-blur',
            !romReady && 'invisible',
          )}
        >
          <span aria-hidden className="size-2 rounded-full bg-brand shadow-[0_0_10px_var(--color-brand)]" />
          {t.player.readyToPlay}
        </p>
      </div>
      <span
        className="inline-flex flex-wrap items-center justify-center gap-4"
      >
        <Button
          size="lg"
          disabled={Boolean(props.romChecking)}
          onPointerDown={preloadPlayer}
          onFocus={preloadPlayer}
          onClick={props.romUrl ? onStart : onOpenPlayer}
        >
          <span aria-hidden>{props.romUrl ? '▶' : '📂'}</span>{' '}{props.romChecking ? t.player.checkingCloud : props.romUrl ? t.player.start : t.player.pickRom}
        </Button>
        {(props.onShare || props.romUrl || props.romChecking) && (
          <span className="inline-flex items-stretch">
            {props.onShare && (
              <button
                type="button"
                onClick={props.onShare}
                aria-label={t.game.share}
                title={t.game.share}
                className={cx(PAGE_ICON_BUTTON, props.romUrl ? '-mr-px rounded-l-2xl' : 'rounded-2xl')}
              >
                <img src={shareIcon} alt="" width={23} height={22} draggable={false} className="block h-[22px] w-[23px] shrink-0" />
              </button>
            )}
            {props.romUrl ? (
              <button
                type="button"
                onClick={onDownload}
                aria-label={t.player.downloadRom}
                title={`${t.player.downloadRom} · ${t.player.downloadRomHint}`}
                className={cx(PAGE_ICON_BUTTON, props.onShare ? 'rounded-r-2xl' : 'rounded-2xl')}
              >
                <img src={downloadIcon} alt="" width={20} height={20} draggable={false} className="block h-5 w-5 shrink-0" />
              </button>
            ) : props.romChecking ? (
              <span aria-hidden className={cx(PAGE_ICON_BUTTON, 'invisible pointer-events-none', props.onShare ? 'rounded-r-2xl' : 'rounded-2xl')}>
                <img src={downloadIcon} alt="" width={20} height={20} draggable={false} className="block h-5 w-5 shrink-0" />
              </span>
            ) : null}
          </span>
        )}
      </span>
      {props.romChecking && !props.romUrl && (
        <Button size="sm" variant="secondary" onClick={onOpenPlayer}>
          {t.player.pickRom}
        </Button>
      )}
      {romUnavailable && (
        <p role="status" className="max-w-md text-xs leading-relaxed text-white/70">
          {props.romUnreachable ? t.player.romUnreachable : t.player.noCurrentLanguageVersion}
          {props.onRetryRom && (
            <>
              {' '}
              <button type="button" onClick={props.onRetryRom} className="underline underline-offset-2 hover:text-white">
                {t.player.retryRom}
              </button>
            </>
          )}
        </p>
      )}
      {props.romLangs && props.romLangs.length > 1 && props.onRomLangChange && (
        <label className="relative" title={t.player.romLangTitle}>
          <span className="sr-only">{t.player.romLang}</span>
          <select
            value={props.romLangSelection ?? props.romLang ?? ''}
            onChange={(event) => props.onRomLangChange?.(event.currentTarget.value as RomSlotLang)}
            className={cx(buttonClasses('secondary', 'sm'), 'cursor-pointer appearance-none pr-7')}
          >
            {!props.romLang && <option value="">{t.player.romLang}</option>}
            {props.romLangs.map((lang) => <option key={lang} value={lang}>{romLanguageLabel(lang)}</option>)}
          </select>
          <span aria-hidden className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[10px] text-muted">▾</span>
        </label>
      )}
      {props.romLangs?.length === 1 && (
        <span title={t.player.romLangTitle} className="inline-flex h-8 items-center rounded-2xl border-2 border-line-strong bg-surface px-3 text-xs font-bold text-fg max-sm:hidden">
          <span className="sr-only">{t.player.romLang}: </span>
          {romLanguageLabel(props.romLangs[0]!)}
        </span>
      )}
    </DetailStageFrame>
  )
}

export function EmulatorPlayer(props: PlayerProps) {
  const [deferredAction, setDeferredAction] = useState<LauncherAction | null>(null)
  const [startupIntent, setStartupIntent] = useState<StartupIntent | null>(null)
  const clickPrewarmRef = useRef<AbortController | null>(null)
  useEffect(() => () => {
    clickPrewarmRef.current?.abort()
    clickPrewarmRef.current = null
  }, [])
  if (canDeferPagePlayer(props) && deferredAction === null) {
    return (
      <PagePlayerLauncher
        props={props}
        onStart={() => {
          const intent = { attemptId: newStartupIntentId(), startedAt: Date.now() }
          if (props.startupVisitId) setStartupIntent(intent)
          setDeferredAction('start')
          if ((props.runtime ?? props.platform.runtime) !== 'emulatorjs') return
          clickPrewarmRef.current?.abort()
          const clickWarmController = new AbortController()
          clickPrewarmRef.current = clickWarmController
          // 轻量启动壳在完整播放器到货前并行预热本局可确定的核心；ROM 仍由播放器按原流程启动。
          const warmEvents: StartupEvent[] = []
          void import('./prewarm')
            .then(async ({ prewarmEjsCoreAfterExplicitStart }) => {
              const warmTask = prewarmEjsCoreAfterExplicitStart({
                platform: props.platform.id,
                platformRuntime: props.platform.runtime,
                runtime: props.runtime,
                platformCore: props.platform.core,
                core: props.core,
                arcadeRomData: props.arcadeRomData,
              }, (event, coreKey) => {
                if (!props.gameSlug || !props.startupVisitId) return
                const name: StartupEventName = event === 'start'
                  ? 'core_warm_start'
                  : event === 'first-byte'
                    ? 'core_warm_first_byte'
                    : event === 'complete'
                      ? 'core_warm_complete'
                      : 'core_cache_hit'
                warmEvents.push({
                  visitId: props.startupVisitId,
                  attemptId: intent.attemptId,
                  event: name,
                  runtime: 'emulatorjs',
                  platform: props.platform.id,
                  elapsedMs: Math.max(0, Date.now() - intent.startedAt),
                  detail: coreKey,
                })
              }, clickWarmController.signal)
              if (warmTask) await warmTask
            })
            .catch(() => {})
            .finally(() => {
              if (!warmEvents.length) return
              // 启动壳不为预热遥测增加静态依赖；结果出来后再复用页面已加载的统计模块。
              void import('@/services/startupFunnel')
                .then(({ recordStartupEvents }) => recordStartupEvents(props.gameSlug, warmEvents))
                .catch(() => {})
            })
        }}
        onDownload={() => setDeferredAction('download')}
        onOpenPlayer={() => setDeferredAction('open')}
      />
    )
  }

  return (
    <Suspense
      fallback={
        <PlayerFallback
          fill={props.fill}
          backdrop={props.backdrop}
          pagePresentation={props.pagePresentation}
          displayTitle={props.displayTitle}
          stagePoster={props.stagePoster}
          platformId={props.platform?.id}
        />
      }
    >
      <LazyPlayer
        {...props}
        autoStart={Boolean(props.autoStart || deferredAction === 'start')}
        initialAction={deferredAction === 'download' ? 'download' : undefined}
        initialStartupAttemptId={startupIntent?.attemptId ?? props.initialStartupAttemptId}
        initialStartupStartedAt={startupIntent?.startedAt ?? props.initialStartupStartedAt}
        initialStartupClickPending={Boolean(startupIntent) || Boolean(props.initialStartupClickPending)}
      />
    </Suspense>
  )
}
