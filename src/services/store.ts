/**
 * 游戏数据的写操作与后台读取（schema v2）。
 *
 * v1 在这里维护一份「整个游戏库」的内存 / localStorage 副本，前台后台都从里面读。
 * v2 不再全量加载：
 *   - 前台按路由取数，见 services/pageData.ts
 *   - 后台按页取数，用下面的 fetchAdminGames()
 *   - 「我有几个 slug 要对应的游戏」用 services/gameCache.ts
 *
 * 这里只留写操作，以及后台专用的分页读取。
 */
import type { Game } from '@/types'
import { api, apiEnabled } from './api'
import { saveGameWithVideoReadback } from './gameVideoPersistence'
import type { Paged } from './pageData'
import { normalizeDosStartupCommands } from '../../shared/dos-startup-commands.js'
import { dosWindowsVersionForSystem } from '../../shared/dos-windows-version.js'

export interface AdminGameQuery {
  q?: string
  platform?: string
  /** 'all' | 'visible' | 'hidden'，由服务端筛选，所以 total 和翻页都是全库口径 */
  status?: 'all' | 'visible' | 'hidden'
  /** 'popular' | 'newest' | 'rating' | 'name' | 'home'（home = 按首页排序号；rating = 贝叶斯好评率） */
  sort?: string
  /** 'all' | 'picked'（只看上了首页的）| 'unpicked' */
  home?: 'all' | 'picked' | 'unpicked'
  page?: number
  pageSize?: number
}

/**
 * 后台的游戏列表：管理员拿主库，志愿者拿自己的独立库。
 * `library=mine` 不是客户端授权开关，服务端仍按登录角色决定实际查哪张表。
 * 关键字、平台、上下架状态、排序全部由服务端处理 —— 在前端过滤会让
 * total 和翻页失去意义（「只看下架」变成在当前页的 24 条里挑）。
 */
export async function fetchAdminGames(q: AdminGameQuery = {}, signal?: AbortSignal): Promise<Paged<Game>> {
  if (!apiEnabled()) {
    return { items: [], total: 0, page: 1, pageSize: 24, totalPages: 1 }
  }
  const sp = new URLSearchParams({ all: '1', library: 'mine' })
  if (q.q) sp.set('q', q.q)
  if (q.platform && q.platform !== 'all') sp.set('platform', q.platform)
  if (q.status && q.status !== 'all') sp.set('status', q.status)
  if (q.sort) sp.set('sort', q.sort)
  if (q.home === 'picked') sp.set('home', '1')
  else if (q.home === 'unpicked') sp.set('home', '0')
  if (q.page) sp.set('page', String(q.page))
  if (q.pageSize) sp.set('pageSize', String(q.pageSize))
  sp.set('summary', '1')
  return api.get<Paged<Game>>(`/api/games?${sp.toString()}`, true, signal)
}

/** 后台点编辑时再取完整资料，列表请求不传简介、ROM 附件和运行配置。 */
export async function fetchAdminGame(slug: string): Promise<Game> {
  return api.get<Game>(`/api/games/${encodeURIComponent(slug)}?library=mine`, true)
}

/**
 * 新增 / 整体覆盖一款游戏。返回后端保存后的完整对象。
 *
 * DOS 共享系统镜像是后来才加入的字段。部署时如果只更新了前端静态文件、没有重启
 * Express，旧后端会把不认识的 JSON 字段直接忽略，却仍然返回 200。后台过去会因此显示
 * “已保存”，重新编辑时镜像路径却消失。这里用服务端回包做一次回读校验，让版本错位
 * 当场报清楚，也保留尚未保存的表单内容。
 */
export async function upsertGame(game: Game, options: { createOnly?: boolean } = {}): Promise<Game> {
  // 新增必须让服务端做 INSERT-only；浏览器里的「先查重再保存」存在竞态，会覆盖同名游戏。
  const suffix = options.createOnly ? '?create=1' : ''
  const saved = await saveGameWithVideoReadback(game.video, () =>
    api.put<Game>(`/api/games/${encodeURIComponent(game.slug)}${suffix}`, game, true),
  )
  /*
    DOSBox-X 本身不一定会带 Windows 镜像或流式盘。过去只核对后两项，纯 DOSBox-X
    游戏遇到旧服务端 / 少列部署时会收到 200 并关闭编辑器，管理员重开才发现勾选消失。
    这里按服务端实际回读的值确认，失败时保留当前表单，避免再次填写整份资料。
  */
  const requestedDosBackend = game.dosBackend === 'dosboxX' ? 'dosboxX' : undefined
  const persistedDosBackend = saved.dosBackend === 'dosboxX' ? 'dosboxX' : undefined
  if (requestedDosBackend !== persistedDosBackend) {
    throw new Error(
      '服务端没有保存 DOSBox-X 运行环境。请在服务器运行数据库迁移并重启 8bitgo，然后重新保存。',
    )
  }
  const requestedSystem = game.dosSystem?.trim() || undefined
  const persistedSystem = saved.dosSystem?.trim() || undefined
  if (requestedSystem !== persistedSystem) {
    throw new Error(
      '服务端没有保存 Windows 系统镜像。请在服务器运行数据库迁移并重启 8bitgo-api，然后重新保存。',
    )
  }
  if (Boolean(game.dosPc98) !== Boolean(saved.dosPc98)) {
    throw new Error(
      '服务端没有保存 PC-98 模式。请在服务器运行数据库迁移并重启 8bitgo-api，然后重新保存。',
    )
  }
  const requestedSockdrive = game.dosSockdrive?.trim().replace(/\/+$/, '') || undefined
  const persistedSockdrive = saved.dosSockdrive?.trim().replace(/\/+$/, '') || undefined
  if (requestedSockdrive !== persistedSockdrive) {
    throw new Error(
      '服务端没有保存 Windows 流式游戏盘。请在服务器运行数据库迁移并重启 8bitgo-api，然后重新保存。',
    )
  }
  const sockdriveMap = (value: Game['dosSockdrives']) => Object.fromEntries(
    Object.entries(value ?? {})
      .map(([lang, directory]) => [lang, directory?.trim().replace(/\/+$/, '')] as const)
      .filter(([, directory]) => Boolean(directory))
      .sort(([a], [b]) => a.localeCompare(b)),
  )
  if (JSON.stringify(sockdriveMap(game.dosSockdrives)) !== JSON.stringify(sockdriveMap(saved.dosSockdrives))) {
    throw new Error(
      '服务端没有保存各语言 Windows 流式游戏盘。请在服务器运行数据库迁移并重启 8bitgo-api，然后重新保存。',
    )
  }
  /*
    逐游戏运行时（NES 可在 jsnes 与 emulatorjs 间切换）后加到 game_roms 的字段。
    旧服务端不认识它时仍会给整个 PUT 返回 200，后台随即关闭表单并显示“已保存”，
    重新打开才发现又被打回默认引擎。这里用服务端回包做一次回读校验，让版本错位
    当场报清楚，也保留尚未保存的表单内容。
  */
  const requestedRuntime = game.runtime ?? null
  const persistedRuntime = saved.runtime ?? null
  if (requestedRuntime !== persistedRuntime) {
    throw new Error(
      '服务端没有保存「模拟器引擎」设置。请在服务器运行数据库迁移并重启 8bitgo-api，然后重新保存。',
    )
  }
  for (const [lang, entry] of Object.entries(game.dosExecutables ?? {})) {
    if (entry?.trim() && saved.dosExecutables?.[lang as keyof NonNullable<Game['dosExecutables']>] !== entry.trim()) {
      throw new Error(
        '服务端没有保存 DOS 语言启动文件。请在服务器运行数据库迁移并重启 8bitgo-api，然后重新保存。',
      )
    }
  }
  /*
    启动前命令是后加到 game_roms 的字段。旧服务端不认识它时仍会给整个 PUT 返回 200，
    后台过去随即关闭表单并显示“已保存”，重新打开才发现文本消失。这里比较完整映射，
    连“清空最后一条命令”也能核对；失败时保留弹窗，让管理员不必重填。
  */
  const commandMap = (value: Game['dosStartupCommands']) => Object.fromEntries(
    Object.entries(value ?? {})
      .map(([lang, commands]) => [lang, normalizeDosStartupCommands(commands)] as const)
      .filter(([, commands]) => Boolean(commands))
      .sort(([a], [b]) => a.localeCompare(b)),
  )
  if (JSON.stringify(commandMap(game.dosStartupCommands)) !== JSON.stringify(commandMap(saved.dosStartupCommands))) {
    throw new Error(
      '服务端回包没有保留 DOS 启动前命令。若数据库迁移已显示“最新”，说明 PM2 正在运行旧代码或另一个目录；请检查 pm2 describe 8bitgo-api 的 script path / exec cwd 后重新启动正确入口。',
    )
  }
  for (const [lang, backup] of Object.entries(game.romBackups ?? {})) {
    const savedBackup = saved.romBackups?.[lang as keyof NonNullable<Game['romBackups']>]
    if (backup?.trim() && savedBackup !== backup.trim()) {
      throw new Error(
        '服务端没有保存 ROM 备用地址。请在服务器运行数据库迁移（cd server && npm run migrate）并重启 8bitgo-api，然后重新保存。',
      )
    }
  }
  /*
    附加文件同理，而且它的静默失败最难查：后台一个个传完、点保存、绿字提示「已保存」，
    玩家进去却什么都没多 —— 因为那一列根本不存在，服务端悄悄把它丢了。
    只判「要了却一个都没回来」：服务端会去重 / 截断 / 滤掉非法行，逐条比对会误报。
  */
  if (game.dosExtras?.length && !saved.dosExtras?.length) {
    throw new Error(
      '服务端没有保存附加文件清单。请在服务器运行数据库迁移（cd server && npm run migrate）并重启 8bitgo-api，然后重新保存。',
    )
  }
  /*
    资料片名字是**后加的一列**，所以它可能单独没迁移到 —— 上一轮已经跑过 migrate 的人
    库里有 dos_extras 却没有 dos_extras_label，上面那条守卫放行，名字却悄悄丢了，
    玩家在开始界面看到的是「同时加载「扩展包」」。单独判一次。
  */
  if (
    (game.dosExtrasLabel?.trim() && !saved.dosExtrasLabel?.trim()) ||
    (game.dosExtrasLabelEn?.trim() && !saved.dosExtrasLabelEn?.trim())
  ) {
    throw new Error(
      '服务端没有保存资料片名称。请在服务器再跑一次数据库迁移（cd server && npm run migrate）并重启 8bitgo-api，然后重新保存。',
    )
  }
  // 服务端按系统盘纠正版本，这里用同一规则算，免得把「已纠正」误报成「没保存」
  const requestedWindowsVersion = dosWindowsVersionForSystem(game.dosSystem, game.dosWindowsVersion)
  if (requestedWindowsVersion !== saved.dosWindowsVersion) {
    throw new Error(
      '服务端没有保存 Windows 版本。请在服务器运行数据库迁移并重启 8bitgo-api，然后重新保存。',
    )
  }
  const requestedConfig = game.dosboxConfig?.trim() || undefined
  const persistedConfig = saved.dosboxConfig?.trim() || undefined
  if (requestedConfig !== persistedConfig) {
    throw new Error(
      '服务端没有保存 DOSBox-X 配置。请在服务器运行数据库迁移并重启 8bitgo-api，然后重新保存。',
    )
  }
  const descriptionMap = (value: Game['descriptionLocalized']) => Object.fromEntries(
    Object.entries(value ?? {})
      .map(([language, description]) => [language, description.trim()] as const)
      .filter(([, description]) => Boolean(description))
      .sort(([a], [b]) => a.localeCompare(b)),
  )
  if (JSON.stringify(descriptionMap(game.descriptionLocalized)) !== JSON.stringify(descriptionMap(saved.descriptionLocalized))) {
    throw new Error(
      '服务端没有保存各语言简介。请在服务器运行数据库迁移（cd server && npm run migrate）并重启 8bitgo-api，然后重新保存。',
    )
  }
  return saved
}

export async function deleteGame(slug: string): Promise<void> {
  await api.del(`/api/games/${encodeURIComponent(slug)}`, true)
}

/**
 * 局部更新（绑定 ROM、上下架…）。
 *
 * 后端按「字段在不在请求里」判断要不要更新，所以 undefined 要显式转成 null
 * （= 清空），否则 JSON.stringify 会把这个键整个丢掉，变成「没提到就不改」。
 */
export async function patchGame(slug: string, patch: Partial<Game>): Promise<Game> {
  const body: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(patch)) body[k] = v === undefined ? null : v
  return api.patch<Game>(`/api/games/${encodeURIComponent(slug)}`, body, true)
}

export async function setGameHidden(slug: string, hidden: boolean): Promise<Game> {
  return patchGame(slug, { hidden })
}

/** 本次页面会话里已经上报过的游戏，省掉重开模拟器时的无谓请求 */
const reportedPlays = new Set<string>()

/**
 * 上报一次真实游玩。在模拟器**真的跑起来**时调用（不是打开详情页）。
 *
 * 故意做成「失败也不管」：这只是一个计数，网络不通、后端没起、被广告拦截器挡掉，
 * 都不该影响玩家正在玩的游戏。
 *
 * 真正的去重在服务端：一个人对一款游戏只算一次，登录了按账号、没登录按 IP，
 * 记录落库、永久有效（见 server/src/playcount.js）。上面那个 Set 只是省请求，
 * 不承担正确性 —— 刷新页面它就空了。
 */
export function recordPlay(slug: string): void {
  if (!slug || !apiEnabled() || reportedPlays.has(slug)) return
  reportedPlays.add(slug)
  void api.post(`/api/games/${encodeURIComponent(slug)}/play`).catch(() => {
    reportedPlays.delete(slug)
  })
}

/** 后台概览的全库聚合（在数据库里算，不把全库拉下来 reduce） */
export interface AdminStats {
  games: { total: number; visible: number; hidden: number; visibleWithoutRomBinding: number; withRom: number; visibleWithRom: number }
  plays: number
  posts: { total: number; published: number; draft: number }
  users: { total: number; banned: number }
}

export async function fetchAdminStats(): Promise<AdminStats> {
  return api.get<AdminStats>('/api/admin/stats', true)
}

export interface StartupAggregate {
  detailViews: number
  starts: number
  downloads: number
  iframeLoads: number
  firstFrames: number
  playable: number
  interactions: number
  failures: number
  timeouts: number
  slowStarts: number
  interruptions: number
  readinessUnobservable: number
  /** 自动兼容回退链路数、首帧数、真正可玩数与最终失败数。 */
  fallbackAttempts: number
  fallbackFirstFrames: number
  /** 兜底后首次舞台输入的次数；兼容旧客户端首次输入晚于兜底的样本。没有输入属于未知，不归类为失败。 */
  fallbackInteractions: number
  fallbackSuccesses: number
  fallbackFailures: number
  avgPlayableMs: number | null
  maxPlayableMs: number | null
  /** 点击开始到下载完成/资源就绪的平均耗时，以及有效配对数。 */
  avgResourceMs: number | null
  resourceSamples: number
  /** 下载完成到首帧的平均启动耗时，以及有效配对数。 */
  avgResourceToFirstFrameMs: number | null
  resourceToFirstFrameSamples: number
  /** 首帧到可玩状态的平均耗时，以及有效配对数。 */
  avgFirstFrameToPlayableMs: number | null
  firstFrameToPlayableSamples: number
  /** ROM 可观测获取阶段的均值与样本数；流式光盘不把按需读取误算为整盘下载完成。 */
  avgRomLoadMs: number | null
  romLoadSamples: number
  /** ROM 获取阶段的最近秩 P50 / P90；后台只在样本不少于 20 时展示。 */
  romLoadP50Ms: number | null
  romLoadP90Ms: number | null
  /** 播放器明确标记为本机缓存完成的 ROM 次数；不包含浏览器 HTTP 缓存命中。 */
  romCacheHits: number
  /** 从 ROM 读取开始到首次真实网络请求前的缓存索引 / 本地校验时间。 */
  avgRomCacheLookupMs: number | null
  romCacheLookupSamples: number
  /** 本机 ROM 缓存命中后，读取并校验到可交给运行时的平均时间。 */
  avgRomCacheHitMs: number | null
  romCacheHitSamples: number
  /** 真实 ROM 网络请求开始到首个正文数据块的等待时间。 */
  avgRomNetworkFirstByteMs: number | null
  romNetworkFirstByteSamples: number
  romNetworkFirstByteP50Ms: number | null
  romNetworkFirstByteP90Ms: number | null
  /** 同一启动内首字节至 ROM 下载器取回完整内容；只能用首字节与完成事件都存在的配对样本。 */
  avgRomNetworkBodyMs: number | null
  romNetworkBodySamples: number
  romNetworkBodyP50Ms: number | null
  romNetworkBodyP90Ms: number | null
  /** 真实 ROM 网络下载阶段的均值与样本数；包含该次下载中的重试与线路切换。 */
  avgRomNetworkTransferMs: number | null
  romNetworkTransferSamples: number
  romNetworkTransferP50Ms: number | null
  romNetworkTransferP90Ms: number | null
  /** 8BG 解密 / 解包成功耗时与有效样本数；未完成的尝试不进入均值。 */
  avgRomUnpackMs: number | null
  romUnpackSamples: number
  romUnpackP50Ms: number | null
  romUnpackP90Ms: number | null
  /** EmulatorJS 核心预热的均值与样本数；缓存命中单独计数。 */
  avgCoreWarmMs: number | null
  coreWarmSamples: number
  coreWarmP50Ms: number | null
  coreWarmP90Ms: number | null
  /** EmulatorJS 核心预热开始到首块字节的等待，以及有效样本数。 */
  avgCoreFirstByteMs: number | null
  coreFirstByteSamples: number
  coreFirstByteP50Ms: number | null
  coreFirstByteP90Ms: number | null
  /** 模拟器实际读取核心数据文件的完整时间与有效样本数；包含浏览器 HTTP 缓存命中。 */
  avgCoreLoadMs: number | null
  coreLoadSamples: number
  coreLoadP50Ms: number | null
  coreLoadP90Ms: number | null
  /** 实际核心请求开始到首块数据交给引擎的等待时间。 */
  avgCoreLoadFirstByteMs: number | null
  coreLoadFirstByteSamples: number
  coreLoadFirstByteP50Ms: number | null
  coreLoadFirstByteP90Ms: number | null
  coreCacheHits: number
  /** 可配对的核心预热与实际加载样本，以及核心文件不一致的次数。 */
  coreWarmMatchSamples: number
  coreWarmMismatches: number
  /** 同核心、同运行时的配对样本在实际加载开始时的预热状态。 */
  coreWarmReadyAtLoadSamples: number
  coreWarmPendingAtLoadSamples: number
  coreWarmLateAtLoadSamples: number
  /** 资源边界到运行时 onReady 的耗时，以及有效配对数。 */
  avgResourceToRuntimeReadyMs: number | null
  resourceToRuntimeReadySamples: number
  /** 0～100 的百分数，不是 0～1。 */
  playableRate: number
}

export interface StartupGroup extends StartupAggregate {
  id: string
  label: string
}

export interface StartupStats {
  days: number
  slowThresholdMs: number
  summary: StartupAggregate
  byGame: StartupGroup[]
  byRuntime: StartupGroup[]
  byCountry: StartupGroup[]
  /** EmulatorJS 核心读取按匿名线路类别与国家聚合；不含核心文件名或请求地址。 */
  coreRoutes: Array<{
    route: 'edge' | 'same-origin' | 'remote' | 'unknown'
    country: string
    coreLoadSamples: number
    avgCoreLoadMs: number | null
    coreLoadFirstByteSamples: number
    avgCoreLoadFirstByteMs: number | null
  }>
  /** ROM 网络耗时按粗略对象大小与国家聚合；不含精确文件大小、URL 或主机名。 */
  romNetworkSizes: Array<{
    sizeBucket: 'le8MiB' | '8to64MiB' | 'gt64MiB' | 'unknown'
    route: 'download' | 'mirror' | 'primary' | 'same-origin' | 'external' | 'mixed' | 'unknown'
    cloudflareCache: 'hit' | 'miss' | 'other' | 'unknown' | 'mixed' | 'partial'
    workerCache: 'hit' | 'miss' | 'other' | 'unknown' | 'mixed' | 'partial'
    edgeOneCache: 'hit' | 'miss' | 'other' | 'unknown' | 'mixed' | 'partial'
    country: string
    networkSamples: number
    avgNetworkMs: number | null
    networkP50Ms: number | null
    networkP90Ms: number | null
    firstByteSamples: number
    avgFirstByteMs: number | null
    firstByteP50Ms: number | null
    firstByteP90Ms: number | null
    afterFirstByteSamples: number
    avgAfterFirstByteMs: number | null
    afterFirstByteP50Ms: number | null
    afterFirstByteP90Ms: number | null
  }>
  /** ROM 本机缓存从读取开始到验证和运行时准备完成，按粗略对象大小与国家聚合。 */
  romCacheSizes: Array<{
    sizeBucket: 'le8MiB' | '8to64MiB' | 'gt64MiB' | 'unknown'
    country: string
    samples: number
    avgPrepareMs: number | null
    prepareP50Ms: number | null
    prepareP90Ms: number | null
  }>
  /** 按一次启动归并后的自动兜底路线表现。 */
  fallbackRoutes: Array<{
    route: string
    runtime: string
    attempts: number
    firstFrames: number
    playable: number
    interactions: number
    failures: number
    unresolved: number
  }>
  recentSlow: Array<{
    slug: string
    title: string
    runtime: string
    country: string
    elapsedMs: number
    createdAt: string
  }>
  recentFailures: Array<{
    id: string
    slug: string
    title: string
    platform: string
    runtime: string
    country: string
    event: 'failed' | 'timeout'
    elapsedMs: number | null
    detail: string | null
    createdAt: string
  }>
}

export async function fetchStartupStats(days = 7, query = ''): Promise<StartupStats> {
  const params = new URLSearchParams({ days: String(Math.max(1, Math.min(90, Math.round(days)))) })
  if (query.trim()) params.set('q', query.trim())
  return api.get<StartupStats>(`/api/admin/startup-stats?${params}`, true)
}

export interface RomUploadMetricGroup {
  sizeBand: 'lt8m' | '8to24m' | '24to128m' | '128to512m' | 'gte512m'
  mode: 'single' | 'multipart'
  region: 'CN' | 'OTHER' | 'UNKNOWN'
  device: 'mobile' | 'tablet' | 'desktop' | 'unknown'
  network: 'slow-2g' | '2g' | '3g' | '4g' | 'unknown'
  attempts: number
  successful: number
  successDurationSamples: number
  successSpeedSamples: number
  failed: number
  cancelled: number
  failureClasses: {
    network: number
    storage: number
    integrity: number
    configuration: number
    cancelled: number
    other: number
  }
  successRate: number
  avgDurationMs: number | null
  avgPrepareMs: number | null
  avgFirstPartMs: number | null
  avgTransferMs: number | null
  avgFinalizeMs: number | null
  avgMeasuredMbps: number | null
  p50SuccessDurationMs: number | null
  p90SuccessDurationMs: number | null
  p50SuccessMbps: number | null
  p90SuccessMbps: number | null
  avgPeakConcurrency: number | null
  avgServerWaitMs: number | null
  avgHashWaitMs: number | null
  resumeRate: number
}

export interface RomUploadStats {
  days: number
  groups: RomUploadMetricGroup[]
}

export async function fetchRomUploadStats(days = 7, signal?: AbortSignal): Promise<RomUploadStats> {
  const safeDays = Math.max(1, Math.min(30, Math.round(days)))
  return api.get<RomUploadStats>(`/api/admin/rom-upload-stats?days=${safeDays}`, true, signal)
}
