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
import { Button } from '@/components/ui/Button'
import { romLanguageLabel, type RomSlotLang } from '@/config/languages'
import startGamepadIcon from '@/assets/ui/player-controls/start-gamepad.svg?no-inline'
import shareIcon from '@/assets/ui/player-controls/share.svg?no-inline'
import downloadIcon from '@/assets/ui/player-controls/download-rom.svg?no-inline'
import languageDeviceIcon from '@/assets/ui/player-controls/language-device.svg?no-inline'
import immersionIcon from '@/assets/ui/player-controls/immersion.svg?no-inline'
import fullscreenIcon from '@/assets/ui/player-controls/fullscreen.svg?no-inline'
import toolbarChevronIcon from '@/assets/ui/player-controls/chevron.svg?no-inline'
import toolbarPlayIcon from '@/assets/ui/player-controls/pause-play.svg?no-inline'
import toolbarVolumeIcon from '@/assets/ui/player-controls/volume.svg?no-inline'
import toolbarGamepadIcon from '@/assets/ui/player-controls/gamepad.svg?no-inline'
import toolbarSaveIcon from '@/assets/ui/player-controls/save.svg?no-inline'
import toolbarScreenshotIcon from '@/assets/ui/player-controls/screenshot.svg?no-inline'
import toolbarRecordIcon from '@/assets/ui/player-controls/record.svg?no-inline'
import chatClockIcon from '@/assets/game-detail/clock.svg?no-inline'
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
  toolbar,
  children,
}: {
  backdrop?: ReactNode
  displayTitle?: string
  stagePoster?: ReactNode
  platformId?: PlatformId
  busy?: boolean
  toolbar?: ReactNode
  children: ReactNode
}) {
  const t = useT()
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
          {/* 年龄门和分块等待仍只保留等高占位；详情页轻量壳会传入新版工具栏。 */}
          {toolbar ?? <div aria-hidden className="h-[57px] shrink-0 border-t border-line bg-surface sm:h-[58px]" />}
        </div>
      </div>
      {/* 轻量壳不连接弹幕逻辑，但保留与新版弹幕栏相同的禁用输入框外观和尺寸。 */}
      <div aria-hidden className="min-h-[52px] rounded-b-2xl border border-t-0 border-[#dce3e8] bg-[#fcfcfc] sm:min-h-[60px]">
        <div className="flex items-center gap-2 px-2 py-2 sm:gap-3 sm:px-4 sm:py-3">
          <div className="relative flex min-w-0 flex-1 items-center sm:max-w-[465px]">
            <img src={chatClockIcon} alt="" width="14" height="14" draggable={false} className="pointer-events-none absolute left-[13px] z-10 opacity-80" />
            <input
              disabled
              placeholder={t.player.tools.chatPlaceholderPage}
              className="h-9 min-w-0 flex-1 rounded-l-lg border border-r-0 border-[#dfdfdf] bg-white pl-10 pr-2 text-sm tracking-[-0.15px] text-fg placeholder:text-[#a1a1a1] shadow-[0_2px_10px_0_#0000001a]"
            />
            <button
              type="button"
              disabled
              className="z-[1] inline-flex h-9 w-10 shrink-0 items-center justify-center rounded-r-lg border border-[#0060e6] bg-[#007fff] text-sm font-bold leading-none text-white shadow-[inset_0_2px_0_0_#4ba0ff] opacity-50"
            >
              →
            </button>
          </div>
        </div>
      </div>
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
  'relative inline-grid h-11 w-12 shrink-0 place-items-center bg-transparent p-0 transition-[filter,transform] duration-100 hover:brightness-105 active:scale-[0.98] focus-visible:relative focus-visible:z-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-black disabled:pointer-events-none disabled:opacity-65'

const STANDBY_CONTROL_ICONS = [
  toolbarPlayIcon,
  toolbarVolumeIcon,
  toolbarGamepadIcon,
  toolbarSaveIcon,
  toolbarScreenshotIcon,
  toolbarRecordIcon,
]

function toolbarText(label: string): string {
  const [glyph, ...rest] = label.split(' ')
  const text = rest.length > 0 && glyph.length <= 2 ? rest.join(' ') : label
  return text.replace(/模式$/, '')
}

function DetailStageToolbar({
  t,
  canStart,
  onStart,
  romLangs,
  romLang,
  romLangSelection,
  onRomLangChange,
}: {
  t: ReturnType<typeof useT>
  canStart: boolean
  onStart: () => void
  romLangs?: RomSlotLang[]
  romLang?: RomSlotLang | null
  romLangSelection?: RomSlotLang | null
  onRomLangChange?: (lang: RomSlotLang) => void
}) {
  const labels = [t.player.start, t.player.tools.volume, t.player.tools.gamepad, t.player.tools.saveLoadTitle, t.player.tools.shot, t.player.tools.rec]
  return (
    <div
      data-testid="emulator-toolbar"
      className="player-figma-toolbar relative z-20 flex w-full shrink-0 flex-wrap items-center gap-2 border-t border-[#6b6b6e] bg-black px-2 py-2 text-xs sm:h-[58px] sm:flex-nowrap sm:gap-3 sm:px-3 sm:py-[11px]"
    >
      <span
        data-player-status=""
        title={t.player.statusIdle}
        aria-label={t.player.statusIdle}
        className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md bg-white/5 px-2 text-xs leading-4 text-white/80"
      >
        <span className="size-1.5 rounded-full bg-white/80" aria-hidden />
        <span className="max-sm:hidden">{t.player.statusIdle}</span>
      </span>

      <div className="player-tools-figma ml-auto flex shrink-0 items-center" aria-label="播放器控制">
        {STANDBY_CONTROL_ICONS.map((icon, index) => (
          <button
            key={labels[index]}
            type="button"
            disabled={index !== 0 || !canStart}
            onClick={index === 0 ? onStart : undefined}
            data-player-control={['pause', 'volume', 'gamepad', 'save', 'screenshot', 'record'][index]}
            title={labels[index]}
            aria-label={labels[index]}
            className="player-figma-placeholder-control relative grid size-11 shrink-0 place-items-center border border-[#6b6b6e] bg-transparent p-0 sm:size-10"
          >
            <img src={icon} alt="" aria-hidden draggable={false} width="46" height="42" className="player-figma-control-art pointer-events-none" />
          </button>
        ))}
      </div>

      <div className="player-toolbar-actions ml-auto flex shrink-0 items-center gap-1.5 sm:gap-3">
        {romLangs && romLangs.length > 1 && onRomLangChange && (
          <label className="player-toolbar-language relative" title={t.player.romLangTitle}>
            <span className="sr-only">{t.player.romLang}</span>
            <img src={languageDeviceIcon} alt="" aria-hidden draggable={false} className="player-toolbar-language-icon hidden sm:block" />
            <select
              data-player-language=""
              value={romLangSelection ?? romLang ?? ''}
              onChange={(event) => onRomLangChange(event.currentTarget.value as RomSlotLang)}
              className="h-9 max-w-[140px] cursor-pointer appearance-none rounded-lg border border-[#6b6b6e] bg-transparent px-2 text-sm text-white sm:h-[36px] sm:max-w-none sm:px-8"
            >
              {!romLang && <option value="">{t.player.romLang}</option>}
              {romLangs.map((lang) => <option key={lang} value={lang}>{romLanguageLabel(lang)}</option>)}
            </select>
            <img src={toolbarChevronIcon} alt="" aria-hidden draggable={false} className="player-toolbar-language-chevron hidden sm:block" />
          </label>
        )}
        <div className="player-toolbar-segments flex shrink-0 items-center gap-1.5 sm:gap-0">
          <button
            type="button"
            disabled
            aria-label={t.player.enterImmersive}
            title={t.player.immersiveTitle}
            className="player-toolbar-segment player-toolbar-segment-first inline-flex h-9 items-center gap-1.5 rounded-lg border border-[#6b6b6e] px-2 text-sm text-white sm:rounded-none sm:px-3"
          >
            <img src={immersionIcon} alt="" aria-hidden draggable={false} className="hidden sm:block" />
            <span className="sm:hidden" aria-hidden>{t.player.enterImmersive.slice(0, 1)}</span>
            <span className="hidden sm:inline">{toolbarText(t.player.enterImmersive)}</span>
          </button>
          <button
            type="button"
            disabled
            aria-label={t.player.fullscreen}
            title={t.player.fullscreenTitle}
            className="player-toolbar-segment player-toolbar-segment-last inline-flex h-9 items-center gap-1.5 rounded-lg border border-[#6b6b6e] px-2 text-sm text-white sm:rounded-none sm:px-3"
          >
            <img src={fullscreenIcon} alt="" aria-hidden draggable={false} className="hidden sm:block" />
            <span className="sm:hidden" aria-hidden>{t.player.fullscreen.slice(0, 1)}</span>
            <span className="hidden sm:inline">{toolbarText(t.player.fullscreen)}</span>
          </button>
        </div>
      </div>
    </div>
  )
}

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
      toolbar={(
        <DetailStageToolbar
          t={t}
          canStart={romReady}
          onStart={props.romUrl ? onStart : onOpenPlayer}
          romLangs={props.romLangs}
          romLang={props.romLang}
          romLangSelection={props.romLangSelection}
          onRomLangChange={props.onRomLangChange}
        />
      )}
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
          data-player-start=""
          disabled={Boolean(props.romChecking)}
          onPointerDown={preloadPlayer}
          onFocus={preloadPlayer}
          onClick={props.romUrl ? onStart : onOpenPlayer}
        >
          <span aria-hidden className="player-figma-start-icon">
            {props.romUrl
              ? <img src={startGamepadIcon} alt="" width="16" height="16" draggable={false} />
              : '📂'}
          </span>{' '}{props.romChecking ? t.player.checkingCloud : props.romUrl ? t.player.start : t.player.pickRom}
        </Button>
        {(props.onShare || props.romUrl || props.romChecking) && (
          <span className="inline-flex items-stretch">
            {props.romUrl ? (
              <button
                type="button"
                onClick={onDownload}
                aria-label={t.player.downloadRom}
                title={`${t.player.downloadRom} · ${t.player.downloadRomHint}`}
                className={cx(PAGE_ICON_BUTTON, props.onShare && '-mr-px')}
              >
                <img src={downloadIcon} alt="" width="54" height="50" draggable={false} className="pointer-events-none absolute -left-[3px] -top-0.5 max-w-none" />
              </button>
            ) : props.romChecking ? (
              <span aria-hidden className={cx(PAGE_ICON_BUTTON, 'invisible pointer-events-none', props.onShare && '-mr-px')}>
                <img src={downloadIcon} alt="" width="54" height="50" draggable={false} className="pointer-events-none absolute -left-[3px] -top-0.5 max-w-none" />
              </span>
            ) : null}
            {props.onShare && (
              <button
                type="button"
                onClick={props.onShare}
                aria-label={t.game.share}
                title={t.game.share}
                className={PAGE_ICON_BUTTON}
              >
                <img src={shareIcon} alt="" width="54" height="50" draggable={false} className="pointer-events-none absolute -left-[3px] -top-0.5 max-w-none" />
              </button>
            )}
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
