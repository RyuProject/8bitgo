/**
 * EmulatorJS 运行时：主机 / 掌机 / 街机 / DOS，以及 **P2P 联机**。
 *
 * EmulatorJS 通过全局 window.EJS_* 读取配置，并在顶层声明 `class EmulatorJS`，
 * 不能在同一页面反复注入，因此放进独立的 srcdoc iframe 里运行：切换游戏直接销毁 iframe，
 * 画面、声音与 WebAssembly 内存随之释放；React StrictMode 二次挂载也不会重复实例化。
 *
 * 资源**默认自托管**：public/emulatorjs/（已随仓库提交，构建时被 Vite 原样拷进 dist/client/）。
 * 想切回官方 CDN 设 VITE_EJS_PATH=https://cdn.emulatorjs.org/stable/data/ —— 但街机别切，见下。
 *
 * ── 关于联机 ─────────────────────────────────────────────
 * EmulatorJS 4.3.0-pre 起自带 netplay（data/src/netplay.js）：房主的浏览器正常跑游戏，
 * 用 captureStream 把画面 / 声音经 WebRTC 直推给访客，访客的按键走 DataChannel 回来，
 * 房主调 simulateInput 注入到对应手柄位。**画面不经过我们的服务器**，只有握手信息经过信令。
 *
 * 需要三样东西：
 *   1. 全局的 io()  —— socket.io 客户端，EmulatorJS 自己不加载，得我们注入进 iframe
 *   2. EJS_netplayUrl —— 信令地址（server/src/netplay.js）。⚠️ 必须是绝对地址：iframe 是 srcdoc，
 *      location 是 about:srcdoc，socket.io 拿相对地址会拼成 http://about:80/…（见 netplayUrlForFrame）
 *   3. EJS_gameId     —— 必须是数字，用来给房间分组（见 services/netplay.ts 的 gameIdFor）
 *
 * ⚠️ 官方 CDN 的 stable / nightly 目前都是 4.2.3，**不含 netplay**。
 *    要用联机必须自建 EmulatorJS 构建，见 docs 或 README。
 */
import type { ArcadeButtonCount, PlatformId } from '@/types'
import { arcadeButtonIdsFor, EJS_ARCADE_DEFAULT_CONTROLS, EJS_DEFAULT_CONTROLS, EJS_P2_KEYS } from '@/lib/keymapData'
import { getHotkeys } from '@/services/hotkeys'
import {
  engineKeyLookup,
  ARCADE_P2_IDS, ARCADE_PAIRED_KEYS, arcadeCodeForCombo, arcadeControlCode, checkArcadeP2Keys, checkArcadePairedKeys, loadArcadeP2Preference,
  hasArcadeP2GameOverride, loadArcadeP2ManagedKeys, readArcadeP2Keys, readArcadeSeatKeys, sameArcadeP2Keys,
  saveArcadeP2Preference, setArcadeP2GameOverride, setArcadeP2ManagedKeys,
  type ArcadeKeyResult, type ArcadeP2Keys,
} from '../arcadeP2Keyboard'
import type { Capability, CaptureSources, LoadPhase, LoadProgress, MameArcadeDiskSource, MountOptions, RuntimeHandle, StageMode } from '../types'
import { canCreateWebgl, canCreateWebgl2 } from '../webglSupport'
import { webAssemblyAvailable } from '../browserSupport'
import { canUseFbneoJs, FBNEO_JS_ASSET } from '../fbneoJs'
import { cancelBlobChunkWarm, fetchBlobWithProgress, fetchWithProgress, isRomNetworkFailure, throttleProgress, withResumeTimeout } from '../loadProgress'
import { emulatorJsDownloadPhase, isCriticalEmulatorJsDownload, isHttpEmulatorJsRequest } from '../emulatorjsDownload'
import { downloadResumeStore, mameChdResumeStore } from '../downloadResume'
import {
  romCacheDelete,
  romCacheGetBlob,
  romCacheGetBlobRecord,
  romCacheIntegrityIsFresh,
  romCacheKey,
  romCacheMarkIntegrityVerified,
  romCachePutBlob,
} from '../romCache'
import { focusFrame, frameGamepads } from '../frameFocus'
import { restoreEjsState } from '../ejsStateRestore'
import { installAudioTap, type AudioTap } from '../audioTap'
import { getT, fmt } from '@/services/i18n'
import { onCnSite } from '@/services/cnHost'
import { alternateRomUrls, reachableRomAssetUrl } from '@/services/romHosts'
import { rankRomRoutes, recordRomRouteFailure, recordRomRouteTransfer, ROUTE_MIN_SAMPLE_BYTES } from '@/services/romRouteHealth'
import { isMatchingContinuation, isMatchingFullReplacement, keepAbortLinkedUntilBodySettles, rescueSlowBody } from '../slowBodyRescue'
import { ROM_RANGE_MAX_BYTES, streamRomRangeContinuation } from '../romRangeContinuation'
import { fetchRomRouteAttempt, formatRomRouteDiagnostics, isRetryableRomFetchFailure, type RomRouteDiagnostic } from '../romFetchRetry'
import { classifyRomRoute } from '@/services/romHostConfig'
import { romCacheStatusFromHeaders } from '@/services/romCacheStatus'
import { getLang } from '@/services/lang'
import type { Lang } from '@/config/languages'
import { guardPreConnectDisconnect, installIoHook, withSignalTimeout } from '../netplaySocketHook'
import { ICE_SERVERS, NETPLAY_URL, fetchIceConfig, gameIdFor, netplayUrlForFrame, socketIoScriptUrl, uploadState } from '@/services/netplay'
import { guardInputChannel } from '../netplayGuard'
import { createEjsHostDisconnectRecovery } from '../ejsHostDisconnectRecovery'
import { normalizeHostSync } from '../netplaySyncGuard'
import { createNetplayStateUploadQueue, netplayStateFingerprint } from '../netplayStateUpload'
import { fetchRomIntegrityManifest, preserveResponseUrl, romBlobIntegrityManifest, romBlobIntegrityTag, romIntegrityKey, romIntegrityManifestForUrl, romIntegrityManifestTag, verifyRomBlob, verifyRomResponse } from '@/services/romIntegrity'
import { restoreNetplayState } from '../netplayStateRestore'
import { assertValidZipBlob, type ZipFileEntry } from '@/lib/unzip'
import { prepareArcadeArchive } from '@/lib/arcadeArchive'
import { romArchiveRef } from '@/lib/romArchiveUrl'
import { loadRemoteArchiveRom } from '../remoteArchive'
import { matchArcadeHack, romScopedHackForData, romScopedHackForName, type ArcadeHack } from '@/data/arcadeHacks'
import { deriveArcadeHackBytes } from '../arcadeHack'
import { biosNameOfUrl, planBiosFiles } from '../biosPlan'
import { ensureParentDir } from '../fsWrite'
import { canonicalMameRomset } from '../mameRomset'
import { fastForwardBoot, mameBootFastForwardFrames } from '../mameBootSkip'
import { ejsInputDefaultOptions, nesVirtualPad, repairEjsSeats, restoredButtonIds } from '../ejsSeats'
import { hashRomInFs, memoizedRomHash, patchStateRegion, regionsFromState, STATE_SCORE_REGIONS, stateScoreCoreSupported, writeBytes, type ScoreMemoryAccess } from '../scoreMemory'
import type { ScorePlatform } from '../../../shared/score-profile.js'
import { identifyKnownMameArcadeMedia, mameDiskSatisfies, readMameChdHeader, type MameArcadeDiskProfile } from '@/lib/mameArcadeMedia'
import { identifyNamcoMameSet, type NamcoMameMatch } from '@/lib/namcoMameSets'
import {
  identifyMameCatalogSets,
  loadMameSetCatalog,
  mayContainMameCatalogSet,
  pickMameCatalogSetForPlayback,
  type MameCatalogMatch,
} from '@/lib/mameSetCatalog'
import { combinedRomProgress, gateProgressUntilRomComplete } from '../romProgress'
import { chdCompressors, psxCoreForPreparedName, psxCoreForTransfer, PSX_CHD_AUDIO_LATENCY_MS, PSX_CHD_COMPAT_CORE, PSX_CHD_CORE } from '../psxChd'
import { canStreamPsxChd, preparePsxRangeDisc, preparePsxRangePlaylist, type PsxRangeMedia, type PsxRangeFs } from '../psxRangeDisc'
import { isPsxM3uUrl } from '../psxM3u'
import { bootPsxDisc } from '../psxDiscBoot'
import { MAME_CHD_MAX_BYTES, mameChdCacheKey } from '../mameChdWarm'
import { emulatorJsCoreDataKey, emulatorJsCoreRoute, warmEmulatorJsStart } from '../ejsStartWarm'
import { usesBuiltInGbaHleBios } from '../gbaFallback'
import { writeFsInjections, type FsInjection } from '../fsInjection'
import { arcadeCoreForRomData, isFbneoCore, supportsFbneoRomData } from '../arcadeCore'
import { arcadeLegacyCore, prepareLegacyArcadeArchive } from '../../lib/arcadeLegacyCore'
import { arcadeBiosFingerprint, arcadeCoreAssetFromLog, arcadeCoreBuild, arcadeRomFingerprint, arcadeSaveBuildPrefix, arcadeSaveContextFingerprint, arcadeSaveKeyForCore, legacyArcadeBuildPrefix, legacyArcadeSaveKey, legacyArcadeSaveKeys, parseArcadeSaveKey } from '../arcadeSaveKey'
import { arcadeBatteryConflictWarning, arcadeBatteryDirectory, arcadeBatteryMigrationPrompt, arcadeBatteryStorageWarning, prepareArcadeBatteryStorage } from '../arcadeBatteryStorage'
import { createArcadeSavePersistFilter } from '../arcadeSavePersist'
import { finalizeMameNativeSave, persistMameNativeSave } from '../mameNativeSave'
import { EJS_CORE_VERSIONS } from '../ejsCoreVersionsData'
import { placeMameContent } from '../mameContentPath'
import { fbneoWofcnSaveSlug, FBNEO_WOFCN_CORE } from '../wofcnCore'
import { MAME_AUDIO_LATENCY_MS, RETROARCH_CFG_PATH, raiseAudioLatency } from '../mameAudio'
import { ndsAudioLatencyMs } from '../ndsAudio'
import { disposeNdsWfcRuntime, installNdsWfcRuntime, isWorldAtWarNdsRomHeader, loadNdsWfcSettings, ndsWfcMacAddress, prepareNdsWfcSession, saveNdsWfcSettings } from '../ndsWfc'
import { FBNEO_LOWMEM_CORE } from '../fbneoLowmem'
import { installWasmInstantiateRetry, LAST_CORE_RETRY_DELAYS_MS, REPLACEABLE_CORE_RETRY_DELAYS_MS } from '../wasmInstantiateRetry'
import { PSX_LOWMEM_CORE } from '../psxLowmem'
import { createSystemRamReader } from '../libretroMemory'
import { canAllocateWasmMemory, preflightPagesFor, WASM_PAGE_BYTES } from '../ejsCoreMemory'
import { downloadEjsRomWithXhrFallback } from '../ejsRomXhrFallback'
import {
  NDS_PERFORMANCE_SAMPLE_MS,
  NDS_PERFORMANCE_SLOW_FPS,
  NDS_PERFORMANCE_SLOW_WINDOWS,
} from '../ndsAdaptivePerformance'
import { observeNdsPerformanceRecovery } from '../ndsPerformanceRecovery'
import { guardFrameGamepads, readGamepadsSafe } from '../gamepadAccess'
import { engineScriptName, engineScriptSyntaxError, type EngineScriptError } from '../engineScriptErrors'
import { isTyping } from '../hotkeyBridge'
import { installMahjongKeyboard, startMahjongGamepad, type MahjongGamepad, type MahjongKeyboard, type MahjongTileKey } from '../mahjongPanel'
import { isMameStateBroken } from '@/lib/mameStateSupport'
import { installLightgunAim, isLightgunGame, LIGHTGUN_CORE_OPTIONS, lightgunTriggerCfg, lightgunVirtualPad, type LightgunAim } from '../lightgunAim'
import { isMahjongPanelDipRomset, isMahjongPanelRomset, mahjongPanelDipDefault } from '../../../shared/mahjong-panel-sets.js'
import { isLowMemoryAbort, isLowmemOomMessage, lowmemOomMessage, probeWasmMemoryCeilingMB, vendorBrowserName } from '../memoryRecovery'
import { isNdsBareAbort, isNdsWasmCrash, isWasmRuntimeCrash } from '../ndsCrash'
import {
  arcadePerformanceDefaultOptions,
  effectiveArcadeButtons,
  FBNEO_ARCADE_AUDIO_BUFFER_BYTES_48K,
  FBNEO_ARCADE_AUDIO_LATENCY_MS,
  isLightArcadeCore,
} from '../arcadePerformance'
import { configureGbaVideo } from '../gbaVideo'
import {
  NDS_CORE_OPTIONS_PATH,
  NDS_SYSTEM_DIRECTORY,
  NDS_WFC_MAC_PATH,
  NDS_WFC_SETTINGS_PATH,
  NDS_WFC_SETTINGS_SIZE,
  configureNdsCoreOptions,
  configureNdsSystemDirectory,
  installNdsCoreOptionsGuard,
  type NdsCoreOptionsFs,
} from '../ndsStartup'
import {
  inspectRomPackBlob, isBlobReadError, isRomPackBytes, isRomPackUrl, memoryRomBlob, memoryRomOf, prewarmRomPackDecoder,
  readBlobRange, RomBlobStorageError, unpackRomPackBlob, unpackRomPackToMemory,
} from '@/services/romPack'
import { assertNdsRomBlob, MAX_NDS_ROM_BYTES } from '@/lib/romValidation'
import {
  EJS_P2_KEY_OFFSET,
  emulatorJsKeyLabel,
  emulatorJsRelevantKeyIds,
  publishEmulatorJsKeymap,
  repairLegacyArcadeKeyCollisions,
  shouldMigrateEmulatorJsDefaults,
} from '@/services/emulatorjsKeymap'

/**
 * EmulatorJS 资源根路径。**默认是自托管的 /emulatorjs/，不是 CDN。**
 *
 * 这个默认值是被坑出来的，别随手改回 CDN：
 *
 *   1. CDN 的 stable 至今是 **4.2.3**，不含 `dontExtractIfCore`。没有它，加载 BIOS 时
 *      EmulatorJS 看见 `neogeo.zip` 是个压缩包就先解压再喂给核心，FBNeo 拿到的是一堆散
 *      文件，于是报「四个 Neo Geo BIOS 成员缺失」——街机（拳皇 97 之类）直接起不来。
 *      main 分支有这个判断，`public/emulatorjs/` 就是从 main 构建出来的。
 *      （注意 main 的 version.json 仍然写着 4.2.3，别拿版本号当验收标准，
 *        验收看 `grep -c dontExtractIfCore public/emulatorjs/emulator.min.js` = 1。）
 *   2. 曾经默认值是 CDN、真实路径靠 `.env.local` 里的 VITE_EJS_PATH 顶上去，而
 *      `.env.local` 被 .gitignore 的 `*.local` 挡住 —— 构建机上根本没有这个文件，
 *      于是线上悄悄退回 4.2.3，本地怎么试都是好的。默认值写死才治得了这个。
 *
 * 核心（cores/*.data）**也自托管**，和运行时一起提交在 public/emulatorjs/ 里，
 * git pull 即得；升级见 scripts/copy-ejs-cores.mjs 头注释。
 * 千万别指望引擎的 CDN 回落 —— 这个 main 构建自称 4.3.0-pre，回落地址是
 * cdn.emulatorjs.org/4.3.0-pre/，实测取回来的核心初始化不出 EJS_Runtime，
 * 玩家看到的就是「Error loading EmulatorJS runtime」。本地有核心，这条路不会走。
 */
export { EJS_PATH } from '../paths'
import { coreDownloadFailureCause, isMameArchiveWorkerAbortText, normalizeEngineText } from '../ejsEngineErrors'
import { EJS_PATH, EJS_RUNTIME_GENERATION, ejsBase, ejsCoreAsset, ejsUsingEdge, markEjsEdgeFailed, markRuntimeEdgeBad, ejsRuntimeAsset, EJS_EXTRACT_7Z_FILE, emulatorJsCoreDataFile, emulatorJsCoreFileFor, emulatorJsCoreForGame, ejsCoreNeedsWebgl2, emulatorJsRuntimePaths, isDiscPlatform, isLargeDirectEjsRom, isSelfDownloadPlatform } from '../paths'
import { watchEjsEdge } from '../runtimeEdgeWatch'
import { applyTuning, sizeOfTrack, tuningFor, usableVideoSize } from '../videoTuning'
import {
  flatValues,
  findLayoutOption,
  findTouchModeOption,
  isDualScreen,
  isWideBox,
  parseCoreOptionsText,
  preferredLayout,
  showsTouchScreen,
  type LayoutOption,
  type TouchModeOption,
  type CoreOption,
} from '../dualScreen'
/*
  街机 DIP 开关（后台「DIP 开关」那一栏）。
  决策全在 dipPlan.ts 那个纯函数里，这里只负责读核心选项、写值、回读核对。
*/
import { dipNameOf, findDipOptions, isMahjongControlsSelected, planDipChanges, type DipPlan } from '../dipPlan'
import { diagLog, watchFramePerformance } from '@/services/startupDiagnostics'
import { browserBitness, probeBrowserBitness } from '../browserBitness'
import { createBatterySync, type BatteryFs, type BatterySync } from '../batterySync'
import { copyEjsManagerState, createArcadeLoadPlayback, createArcadeStateLoader, hasEjsManagerState, matchesArcadeStateSize, MAX_ARCADE_SAVE_FILE_BYTES, snapshotEjsManagerState } from '../ejsState'
import { installKeyCodeNormalizer, normalizeStoredKeyCodes } from '../firefoxKeyCodes'
import { guardEngineAutoUnload, isPlannedEngineExitAbort } from '../ejsUnloadGuard'
import { batterySaveGameName, copyEngineSettingsToSystem, describeBootState, guardIdbfsPersist, migrateEngineSettingsKey, migrateLegacyBatterySaves, type IdbfsLike, type IdbfsPersistFilter, type SaveFsLike } from '../ejsSaveFs'
import { hotfixFlags } from '@/services/hotfixFlags'



/**
 * 站点语言 → EmulatorJS 自带的界面语言包（data/localization/*.json）。
 *
 * 写死 'zh-CN' 的年代，英文站的玩家一点开模拟器自己的设置菜单，看到的是一水儿的
 * 简体中文，引擎报错原文也是中文（那句话现在会被我们接出来显示在播放器上，更得对语言）。
 *
 * **码必须和我们自建构建里的文件名一字不差**（zh.json / fr.json 这样的两字码）。
 * 别想依赖 loader.js 的「404 就砍掉破折号重试」兜底 —— 那个兜底只认 HTTP 错误状态，
 * 而 Vite dev 对不存在的路径回的是 **200 + index.html**，loader 拿去 JSON.parse
 * 炸出 "Unexpected token '<'" 后直接把语言包整个扔了，界面退回英文，开发时中文
 * 全没了还以为是构建坏了。写成第一发就命中，两个环境都不吃这套。
 *
 * 两个坑，改之前先看清楚：
 *
 *   1. 这些两字码只在**我们自建的 main 构建**里存在。官方 CDN 4.2.3 用的是
 *      zh-CN.json / af-FR.json 那套老名字 —— 但反正 CDN 版会把街机 BIOS 解压，
 *      早就不能切回去了（见 EJS_PATH 的注释），不用为它留后路。
 *   2. **没有繁体**。构建里只有简体，繁体退到简体是矮子里拔将军 —— 至少还是中文。
 *      真要繁体得自己托管一份 JSON，再用 EJS_paths 指过去（见 loader.js 的语言加载）。
 *
 * 语言码填错或者文件不存在都不会把游戏搞挂：loader.js 那边 try/catch 兜着，
 * 退回英文而已。写成 Record<Lang, string> 则是为了以后站点加语言时编译期就报错，
 * 而不是让新语言悄没声地退回英文。
 */
const EJS_LANG: Record<Lang, string> = {
  'zh-Hans': 'zh',
  'zh-Hant': 'zh',
  en: 'en',
  es: 'es',
  fr: 'fr',
  it: 'it',
  de: 'de',
  ja: 'ja',
}

/**
 * 一次性清掉 EmulatorJS 的 IndexedDB 工件缓存（库名 EmulatorJS-Cache）。
 *
 * 为什么：引擎会把下载完（且解压完）的核心按**文件名**缓存进 IndexedDB，下次直接用，
 * 连网都不上。在「核心还没自托管」的那段时间里，引擎从 cdn.emulatorjs.org/4.3.0-pre/
 * 回落拉核心，拉回来的东西初始化不出 EJS_Runtime —— 而这份坏数据**被缓存了**。
 * 之后就算本地 cores/ 已经齐了，控制台也只会看到
 *   [EJS Core] Data is already decompressed cache item
 *   EJS_Runtime is not defined!
 * 它压根不再下载，清浏览器 HTTP 缓存、硬刷新都无济于事 —— 毒在 IndexedDB 里。
 *
 * 所以按「代次」清一次：GENERATION 变了才清，确认删除成功后才在 localStorage 记账，
 * 每个访客只清一回，正常人感知不到（下一局重新下载一次核心而已，还有 HTTP 缓存兜着）。
 * 引擎构建再出现不兼容的更换时，把 GENERATION +1。
 *
 * ⚠️ `deleteDatabase` 遇到其它标签页仍占着数据库时会触发 `blocked`。以前这里把
 * blocked / 超时也当成成功并写入代次，结果数据库根本没删，浏览器却永远不再重试，
 * 同一份正确 ROM 就会时好时坏。现在失败只放行本次开局，不记账；下次启动继续删。
 *
 * 里面只有可重新下载的工件（核心/ROM/BIOS 的副本），删了不丢任何用户数据；
 * 存档在另一个库（EmulatorJS-states）和我们自己的云存档里，不碰。
 */
// 2026-12-07：同时清掉旧版遗留的无对象仓库空库，否则引擎缓存每局都报 NotFoundError。
const EJS_CACHE_GENERATION = '2026-12-07.ejs-empty-cache-db-repair.melondsds-core-94d9596a'
// 浏览器实测已能按片读取，但现有 Beetle WASM 在该样本的完整下载路径也会崩溃；未确认可玩前不能让生产自动进入实验链路。
const PSX_RANGE_ENABLED = import.meta.env.VITE_PSX_RANGE_ENABLED === '1'
const EJS_CACHE_PURGED_KEY = '8bitgo.ejs.cachePurged'
/**
 * 引擎缓存的 IndexedDB 在这个浏览器里挂死过（`npm run ejspatch` 第十一节写入的时间戳）。
 * 2026-11-11 萨尔瓦多 macOS Safari：库坏了以后每局都先等满两次缓存查询，停在「下载游戏核心」被判卡住，
 * 重试也一样。记下来之后几天内直接关掉引擎缓存开局：多下一次核心，换一局能开。
 * 键带 2：旧键 `8bitgo.ejs.idbStall` 由没清定时器的第十一节写入，开局超过 15 秒就会误判（第十二节），全部作废。
 */
export const EJS_IDB_STALL_KEY = '8bitgo.ejs.idbStall2'
const EJS_IDB_STALL_TTL_MS = 3 * 24 * 3600_000

export function engineCacheStalledRecently(raw: string | null, now = Date.now()): boolean {
  const at = Number(raw)
  return Number.isFinite(at) && at > 0 && now - at >= 0 && now - at < EJS_IDB_STALL_TTL_MS
}

function readEngineCacheStall(): boolean {
  // AI 临时修补 disable_engine_cache（shared/hotfix.js）：和「库挂死过」走同一条关缓存的路
  if (hotfixFlags().disableEngineCache) return true
  try {
    return engineCacheStalledRecently(localStorage.getItem(EJS_IDB_STALL_KEY))
  } catch {
    return false
  }
}

/** 这一局开局前会不会清掉引擎缓存（预热据此决定要不要信库里的「已缓存」） */
function engineCachePurgePending(): boolean {
  try {
    return localStorage.getItem(EJS_CACHE_PURGED_KEY) !== EJS_CACHE_GENERATION
  } catch {
    return true
  }
}

async function purgePoisonedEngineCache(): Promise<boolean> {
  // 缓存已整局停用：库本来就打不开，再去清只会多等几秒
  if (readEngineCacheStall()) return true
  try {
    if (localStorage.getItem(EJS_CACHE_PURGED_KEY) === EJS_CACHE_GENERATION) return true
  } catch {
    /* localStorage 不可用就每次都清，代价只是核心重新下载 */
  }
  const markDone = () => {
    try {
      localStorage.setItem(EJS_CACHE_PURGED_KEY, EJS_CACHE_GENERATION)
    } catch {
      /* ignore */
    }
  }
  const DB = 'EmulatorJS-Cache'

  /**
   * 优先「开库、把每个表清空」而不是 deleteDatabase。
   *
   * deleteDatabase 要等**所有**连接关掉才会执行；另一个标签页正开着 EmulatorJS 的话它一直 blocked，
   * 而按规范同名库上后来的 open() 都排在这个删除请求后面 —— 本页引擎的 open() 就再也不 resolve，
   * 30 秒后被卡死检测报成「卡住了」。清表只要一个 readwrite 事务，不用别人关连接。
   * 库不存在时不能用 open()（会凭空建一个版本 1 的空库，引擎再开就对不上），所以先用
   * indexedDB.databases() 确认；没有这个 API 的浏览器退回 deleteDatabase。
  */
  try {
    // databases() 在 IndexedDB 挂死的 Safari 上永不 resolve；3 秒拿不到就走 deleteDatabase 那条。
    const list = typeof indexedDB.databases === 'function'
      ? await withTimeout(indexedDB.databases(), 3000)
      : null
    if (list) {
      if (!list.some((d) => d.name === DB)) {
        markDone() // 本来就没有，没什么可清
        return true
      }
      const cleared = await new Promise<boolean>((resolve) => {
        let settled = false
        let timer: ReturnType<typeof setTimeout> | undefined
        const done = (ok: boolean) => {
          if (settled) return
          settled = true
          if (timer !== undefined) clearTimeout(timer)
          resolve(ok)
        }
        const req = indexedDB.open(DB)
        req.onerror = () => done(false)
        req.onblocked = () => done(false)
        req.onsuccess = () => {
          const db = req.result
          try {
            const names = Array.from(db.objectStoreNames)
            if (!names.length) {
              db.close()
              // 旧的预热代码曾留下过没有 cache 表的空 v1 库。只把它当作“清干净”会
              // 让后续 open(DB, 1) 永远不触发 onupgradeneeded，引擎每局都无法读写核心缓存。
              let deletion: IDBOpenDBRequest
              try { deletion = indexedDB.deleteDatabase(DB) }
              catch { return done(false) }
              deletion.onsuccess = () => {
                // 即使本页已因超时放行，迟到的删除成功仍要记账，避免下次再清一次。
                markDone()
                done(true)
              }
              deletion.onerror = deletion.onblocked = () => done(false)
              return
            }
            const tx = db.transaction(names, 'readwrite')
            for (const n of names) tx.objectStore(n).clear()
            tx.oncomplete = () => {
              db.close()
              done(true)
            }
            tx.onerror = tx.onabort = () => {
              db.close()
              done(false)
            }
          } catch {
            db.close()
            done(false)
          }
        }
        timer = setTimeout(() => done(false), 4000)
      })
      if (cleared) markDone()
      return cleared
    }
  } catch {
    /* 走下面的老路 */
  }

  const deleted = await new Promise<boolean>((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const done = (ok: boolean) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      resolve(ok)
    }
    try {
      const req = indexedDB.deleteDatabase(DB)
      // 就算已经因为超时放行了本局，删除真的完成时也要记下来 —— 否则删得慢的机器上每次开局都会再删一遍
      req.onsuccess = () => {
        markDone()
        done(true)
      }
      req.onerror = () => done(false)
      // 有别的标签页开着数据库就先放行本局，但绝不能写「清理完成」；下次启动再试。
      req.onblocked = () => done(false)
      // 浏览器实现异常时也不能把开局一直卡住；超时同样保持未完成状态。
      timer = setTimeout(() => done(false), 2000)
    } catch {
      done(false)
    }
  })
  if (deleted) markDone()
  return deleted
}

/** 联机会话参数（MountOptions.netplay） */
export interface NetplaySession {
  /** 由游戏 slug 派生的数字 id，房间按它分组 */
  gameId: number
  /** 房间显示名 */
  roomName: string
  /** 我在房间里的名字 */
  playerName: string
  maxPlayers: number
  /** host = 开新房间；join = 加入 roomId 指定的房间 */
  mode: 'host' | 'join'
  /**
   * 以什么身份加入：
   *   player    占一个手柄位，能操作（默认）
   *   spectator 只看不操作 —— 这就是「直播观众」
   *
   * 观众这一侧我们会把 netplay 的输入转发函数换成空实现，
   * 所以他按键盘不会影响房主那边的游戏。手柄位的分配在服务端，见 server/src/netplay.js。
   */
  role?: 'player' | 'spectator'
  /**
   * 进房后把「切身份」的函数交给调用方，观众想上场时不用断线重连。
   * 传 true 掐断输入（观众），传 false 恢复（玩家）。
   */
  onSpectatorControl?: (setSpectator: (on: boolean) => void) => void
  roomId?: string
  password?: string
  /**
   * 接手别人的房间时用：先把这份存档载进模拟器再开房，游戏就能接着玩。
   * 房主迁移时由播放器从信令服务器取来（见 services/netplay.ts 的 downloadState）。
   */
  initialState?: Uint8Array
  /** 进入房间后回调，带房间 id（host 模式下是客户端生成的） */
  onRoom?: (roomId: string, isHost: boolean) => void
  /** 游戏已启动、但最初的联机握手失败时调用；单机模拟器继续运行。 */
  onConnectionFailed?: (message: string) => void
  /** netplay 内部给我们分配的身份 id —— 服务器就是用它来判断「谁该接手」 */
  onIdentity?: (playerId: string) => void
  /** 房间人数变化 */
  onPlayers?: (count: number) => void
  /**
   * 信令断了、引擎已经自己退了房（EmulatorJS 的 socket 一 disconnect 就 leaveRoom）。
   * 访客收到它多半是自己网络抖了一下 —— 房间很可能还在，可以重新加入；
   * 房主收到它则是房间没了（服务器那边已经开始换房主），游戏本身还在跑。
   * 到底是哪种，调用方自己查一下房间状态再决定。
   */
  onHostLeft?: () => void
  /** 服务端下发的房间令牌：上传存档、接手房主都要用它证明身份 */
  onToken?: (token: string) => void
  /**
   * 观众申请上场（房主收到）/ 申请人走了或超时（房主收起卡片）/ 房主的答复（申请人收到）。
   * 走的是引擎那条信令 socket，服务端按 socket.id 单独投递，见 server/src/netplay.js 的 seat-*。
   */
  onSeatEvent?: (event: SeatEvent) => void
  /**
   * WebRTC 连接状态（'connecting' | 'connected' | 'failed' | 'disconnected'）。
   * 用来在界面上区分「还在连」和「连不通」——以前连不通时界面上什么都不显示，
   * 玩家只看到一片黑，不知道是在加载还是已经失败了。
   */
  onLinkState?: (state: RTCPeerConnectionState) => void
  /** 没有 TURN 兜底时为 false，可据此提示「部分网络可能连不上」 */
  onIceReady?: (hasTurn: boolean) => void
}

export type SeatEvent =
  | { type: 'request'; userid: string; name: string; expiresIn: number }
  | { type: 'cancel'; userid: string }
  | { type: 'decision'; approved: boolean; reason?: string }

/** 把服务端的 seat-* 三条消息翻成 SeatEvent。消息来自服务端，但形状照样核一遍 */
function hookSeatEvents(sock: { on?: (ev: string, cb: (d: unknown) => void) => void } | undefined, emit: (e: SeatEvent) => void) {
  if (typeof sock?.on !== 'function') return
  // 诞生钩子和兜底轮询可能挂到同一条 socket 上：只挂一次，否则房主一条申请弹两张卡
  const marked = sock as { __8bgSeatHooked?: boolean }
  if (marked.__8bgSeatHooked) return
  marked.__8bgSeatHooked = true
  const obj = (d: unknown) => (d && typeof d === 'object' ? (d as Record<string, unknown>) : {})
  sock.on('seat-request', (d) => {
    const m = obj(d)
    if (typeof m.userid !== 'string' || !m.userid) return
    emit({
      type: 'request',
      userid: m.userid,
      name: typeof m.name === 'string' ? m.name.slice(0, 40) : '',
      expiresIn: typeof m.expiresIn === 'number' && m.expiresIn > 0 ? Math.min(m.expiresIn, 60_000) : 15_000,
    })
  })
  sock.on('seat-request-cancel', (d) => {
    const m = obj(d)
    if (typeof m.userid === 'string' && m.userid) emit({ type: 'cancel', userid: m.userid })
  })
  sock.on('seat-decision', (d) => {
    const m = obj(d)
    emit({ type: 'decision', approved: m.approved === true, ...(typeof m.reason === 'string' ? { reason: m.reason } : {}) })
  })
}

/**
 * 视频发送参数。
 *
 * captureStream 出来的轨道，浏览器默认会为了保住分辨率而牺牲帧率
 * （degradationPreference 默认偏向 maintain-resolution）。老游戏本来就是
 * 256×240 这种分辨率，糊一点没人在意，卡顿却直接影响能不能玩 ——
 * 所以明确要求「优先保帧率」，并给一个够用的码率上限，避免把房主的上行占满
 * （上行一满，存档上传和按键回传都会跟着变卡）。
 */
/**
 * 联机的码率**下限**（不是固定值）。真正的码率由 videoTuning 按画面大小算，
 * 算出来低于这个数时按这个走。
 *
 * 给得比直播（1Mbps）宽：联机是 1 对 3，上行压力小得多，而访客的操作手感
 * 直接受画质影响 —— 看不清子弹和看不清像素是两回事。
 */
const NETPLAY_MIN_BITRATE = Number(import.meta.env.VITE_NETPLAY_MAX_BITRATE) || 2_000_000
const VIDEO_MAX_FPS = 60

/**
 * 房主每隔多久把存档传给信令服务器（掉线时交给新房主）。
 *
 * 从 25 秒降到 10 秒：接手的人是从这份存档接着玩的，间隔多长就意味着最多丢多少进度，
 * 25 秒足够打完一条命。之所以敢降，是因为下面加了「内容没变就不传」——
 * 暂停、看菜单、挂机时一个字节都不会发，真正上传的只有进度确实在推进的时候。
 */
const STATE_UPLOAD_MS = 10_000
/**
 * 连着几轮拿不到房间令牌才报警。
 * 第一轮在开局后 3 秒，之后每 STATE_UPLOAD_MS 一轮 —— 3 轮 ≈ 23 秒，
 * 足够熬过一次慢握手，又不至于让真的失败埋太久。
 */
const MISS_BEFORE_WARN = 3
/**
 * 开房 / 进房最多等多久。信令握手 + open-room 的 ack 正常一两秒；移动网络、跨洋线路慢一些也就几秒。
 * 以前是 1 秒后看到 socket 没连上就按「房主断线」处理 —— 握手慢一点的正常用户开房就被拆掉。
 */
const JOIN_TIMEOUT_MS = 30_000
/**
 * 信令单次握手的超时（socket.io 默认 20 秒，等于以前的整体等待，一次卡住就没有第二次机会）。
 * 缩到 8 秒后，30 秒里能自动重试两三轮。
 */
const SIGNAL_CONNECT_TIMEOUT_MS = 8_000
/** 多久把 EJS_netplayICEServers 续一次。TURN 凭证默认 1 小时过期，10 分钟一次很宽裕 */
const ICE_REFRESH_MS = 10 * 60_000
/** 信令报过 connect_error 且这么久还没连上，就不用等满 JOIN_TIMEOUT_MS 了（Mixed Content、服务器挂了） */
const SIGNAL_FAIL_MS = 6_000
/** 至少这么多次 connect_error 才算「连不上」：一次握手超时只是要重试 */
const SIGNAL_FAIL_ERRORS = 3
/**
 * 电池存档（SRAM）主动落盘的间隔。
 *
 * 玩家在 RPG 里按的「保存」写的是 SRAM，不是快照存档 —— 这才是他们真正会心疼的东西。
 * 引擎给核心的 retroarch.cfg 里写死 `autosave_interval = 60`（而 retroarchOpts 是从
 * core.json 读的，我们改不了），也就是说核心每 60 秒才把 .srm 落到 /data/saves 一次。
 * /data/saves 是 IDBFS + autoPersist，落到那儿之后会自动同步进 IndexedDB。
 *
 * 缺口在最后那 60 秒：引擎只在 `exit`（iframe 的 beforeunload）里补刷一次，而
 * autoPersist 的同步是 `setTimeout(0)` + 异步 IndexedDB 事务，iframe 在同一个同步块里
 * 就被拆了 —— 那一刀基本落不下去。所以我们自己按这个节奏补刷，把最坏窗口砍掉一半。
 */
const SAVE_FLUSH_MS = 30_000

/**
 * 多久没动静就认定「卡死了」。
 *
 * 「动静」= 有网络进度、引擎状态文字变化，或核心仍在输出常规启动日志（WASM / 图形
 * 初始化阶段可能长时间没有网络请求，也不一定更新状态文字）。这些都停下来这么久，
 * 基本可以断定它不会自己好了：
 * EmulatorJS 有好几处 promise 断在半路就再也不 resolve（见 installNetTap 的说明），
 * 没有这道闸，玩家就只能对着一根不动的进度条一直等下去。
 *
 * 30 秒用于一般核心；街机核心完成下载后还要解压、写虚拟盘并编译 wasm，低端设备上这段
 * 可能明显更长。街机与 mame-current 共用 120 秒空闲上限，避免“核心下载 100%”后的冷初始化
 * 被误判卡死并自动重下 ROM / 核心。
 */
const STALL_MS = 30_000

/** 截屏每一步最多等这么久。引擎的 RetroArch 截图是死循环轮询文件，核心不出图时不会自己结束 */
const SCREENSHOT_TIMEOUT_MS = 4000

/** 给一个可能永远不结束的 Promise 套上时限；超时以 reject 结束，调用方走下一条路 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

/**
 * 在 iframe 的 requestAnimationFrame 里把 WebGL 画布拷进 2D 画布再出 PNG。
 *
 * 只有在 rAF 里拷才拷得到东西：核心在同一轮 rAF 里刚画完，浏览器还没合成、缓冲区还没被清。
 * 抽样确认不是整张透明 / 纯黑 —— 拷早了或拷晚了都是空帧，空帧当成功交出去就是又一张「白图」。
 */
async function captureCanvasFrame(canvas: HTMLCanvasElement, win: Window | null): Promise<Blob | null> {
  const raf = win?.requestAnimationFrame?.bind(win) ?? requestAnimationFrame
  const doc = canvas.ownerDocument
  const copy = await withTimeout(new Promise<HTMLCanvasElement | null>((resolve) => {
    raf(() => {
      try {
        const out = doc.createElement('canvas')
        out.width = canvas.width
        out.height = canvas.height
        const ctx = out.getContext('2d', { alpha: false })
        if (!ctx || !out.width || !out.height) return resolve(null)
        ctx.drawImage(canvas, 0, 0)
        const data = ctx.getImageData(0, 0, out.width, out.height).data
        let lit = 0
        // 抽样约 2000 个像素；alpha:false 的画布透明处读出来是纯黑，所以看亮度而不是 alpha
        const step = Math.max(4, Math.floor(data.length / 4 / 2000) * 4)
        for (let i = 0; i < data.length; i += step) if (data[i] + data[i + 1] + data[i + 2] > 24) lit++
        resolve(lit > 0 ? out : null)
      } catch {
        resolve(null)
      }
    })
  }), SCREENSHOT_TIMEOUT_MS).catch(() => null)
  if (!copy) return null
  return await new Promise<Blob | null>((resolve) => copy.toBlob(resolve, 'image/png'))
}
/**
 * mame-current 的 wasm 解压后约 242MB：7z 解压、写 IndexedDB、编译这三步都没有网络进度，
 * 那行状态文字也常常不变；低端手机上一步就能超过 30 秒，误报「卡住」后还会触发一次整局重来。
 */
const MAME_CURRENT_STALL_MS = 120_000
/** FBNeo 等街机核心下载完成后仍需解压和冷编译，防止低端设备在初始化时被错误重启。 */
const ARCADE_CORE_START_STALL_MS = 120_000

const FRAME_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  html, body { margin: 0; height: 100%; background: #0b0b0f; overflow: hidden; }
  /*
    长按虚拟手柄会选中字符：iOS 把「按住不动」当成开始选字，安卓会弹出选区手柄。
    引擎自己的样式只给按钮设了 user-select:none，选区却是从 body 上起的，
    而且没关 -webkit-touch-callout（iOS 长按弹出的那条菜单）。这里在根上一起关掉；
    引擎的聊天输入框自己带 user-select:text!important，不受影响。
  */
  html, body {
    -webkit-user-select: none; user-select: none;
    -webkit-touch-callout: none;
    -webkit-tap-highlight-color: transparent;
  }
  .ejs_virtualGamepad_parent, .ejs_virtualGamepad_parent * { touch-action: none; -webkit-touch-callout: none; }
  #game { width: 100%; height: 100%; }
  /*
    手机竖屏的游玩布局：容器竖着（比宽还高）时，画面缩到屏幕按键**上面**，两者不再互相压。

    引擎的画布是 width/height:100% + object-fit:contain + object-position:top ——
    「铺满容器、按比例缩、贴顶」；虚拟手柄则是 position:absolute; bottom:50px，贴着容器
    底部画。容器够高时两者本来就各占一头，只是引擎从不保证「够高」：手机竖屏里画面按 4:3
    是 290px 上下，手柄整套要 230px 以上（SNES/GBA 带 L/R 要 330px），容器不够高，
    手柄就整个压到画面上 —— 用户截图里拳皇 99 被按键糊满就是这样来的。
    这里把画布的高度扣掉手柄的实际高度（--pad-h，由适配器量出来写在 <html> 上，
    见 refreshPadMetrics），object-fit 会把画面缩进剩下的那块里，仍然贴顶、水平居中。

    只在竖着的容器里生效：横屏（手机横过来 / 桌面 / 横屏全屏）容器是宽的，画面本来就
    占满高度、手柄落在两侧黑边里，再扣高度只会把画面压成一条。
    !important 是为了盖住联机观众那张画布的行内样式（引擎给它写了 object-position:center）。
  */
  @media (orientation: portrait) {
    .ejs_canvas {
      height: calc(100% - var(--pad-h, 0px)) !important;
      object-position: top center !important;
    }
    /*
      SNES / GBA / 土星这几套把 L、R 挂在左右分区的 top:-100px（引擎写在行内样式里，所以要
      !important）—— 那是给横屏设计的：让肩键靠近屏幕上角。竖着叠放时它们只是把手柄整体
      拔高了 100px，画面就得再缩 100px（iPhone SE 上超任的画面只剩 200px 宽）。
      收到 -45px：刚好落在 X 键（分区顶上那颗）上方 14px，手柄矮了 55px，画面等比长回来。
      N64 的 L/R/Z 在 .ejs_virtualGamepad_top 里，不在这条规则内。
    */
    .ejs_virtualGamepad_left > .b_l,
    .ejs_virtualGamepad_right > .b_r {
      top: -45px !important;
    }
  }
  /*
    场合（RuntimeHandle.setStageMode，播放器写在 <html> 的 data-stage 上）：
      monitor —— 手机上退出沉浸后的小框：整套按键收起，画面完整露出。用属性 + !important
                 而不是去改引擎的 style.display，那一格是引擎自己的开关在写，我们再去写就分不清
                 「谁关的」，放开时也不知道该恢复成什么。
      play    —— 手机上的游玩布局：引擎容器 touch-action:none。iOS 会把非滚动 iframe 里的滑动
                 手势链到外层文档，手指在画面上一划、底下的详情页就跟着走。引擎自己那些能滚的
                 面板（设置菜单、联机弹窗）是各自的滚动容器，手势在它们那儿就被接住了，不受影响。
  */
  html[data-stage="monitor"] .ejs_virtualGamepad_parent { display: none !important; }
  html[data-stage="play"] .ejs_parent { touch-action: none; }
  /*
    引擎自带的底栏（播放 / 存读档 / 金手指 / 设置 / 音量 / 全屏…）整条藏掉（09-07 用户拍板）。
    播放器自己的工具栏现在叠在画面底部、自动隐藏，两条叠在同一个位置会撞在一起。
    代价：EJS 设置菜单里的画面滤镜 / 加速 / 存档槽位、重启、金手指暂时没有入口 —— 后续按需补到
    EmulatorTools 里。只藏不删：引擎内部还引用着这些元素（elements.menu），删了会抛。

    ⚠️ 别以为这条把引擎所有面板都吃掉了：那些弹窗是 createPopup() 建的，而它内部是
    this.elements.parent.appendChild(...) —— **挂在播放器根元素上，不是这条栏的后代**。
    所以藏了栏之后面板本身照样弹得出来，缺的只是入口。改键那个入口已经补回来了
    （openControls 把 controlMenu 的 display 置空，露在 EmulatorTools 的 🎮 面板里）；
    上面列的那几个要补也是同一个套路，不用去改这条 CSS。

    （这段注释里刻意不写反引号 —— 它在 srcdoc 那个模板字符串里面，一个反引号就把它截断了。）
  */
  .ejs_menu_bar { display: none !important; }
  /* 右上角那颗「☰」只负责开关上面这条栏：栏藏了它就是死按钮，还压着街机的分数，一起收掉 */
  .ejs_virtualGamepad_open { display: none !important; }
  /*
    投币 / 开始 / 选择 / 快 / 慢画出来只有 31px 高，拇指很难一次点中。外观和位置不动，
    用伪元素把命中区上下各撑 7px（31 + 14 ≈ 45px）；伪元素上的触摸算在按钮自己头上。
  */
  .ejs_virtualGamepad_bottom > .ejs_virtualGamepad_button::after {
    content: ""; position: absolute; inset: -7px 0;
  }
  /*
    手机横屏：引擎把选择 / 开始摆在画面正中靠下，正好压住人物和血条。挪到左右两侧拇指下方的空档，
    那里是画面外的黑边。left 以居中容器（宽 124、margin-left -62）为原点换算到屏幕两端；
    竖着的容器、平板和桌面触屏（高于 500px）不动。
  */
  @media (orientation: landscape) and (max-height: 500px) {
    .ejs_virtualGamepad_bottom { bottom: -28px; }
    .ejs_virtualGamepad_bottom > .ejs_virtualGamepad_button { top: 0 !important; }
    .ejs_virtualGamepad_bottom > .b_select, .ejs_virtualGamepad_bottom > .b_arc_coin { left: calc(78px - 50vw) !important; }
    .ejs_virtualGamepad_bottom > .b_speed_fast { left: calc(138px - 50vw) !important; }
    .ejs_virtualGamepad_bottom > .b_start, .ejs_virtualGamepad_bottom > .b_arc_start { left: calc(50vw - 4px) !important; }
    .ejs_virtualGamepad_bottom > .b_speed_slow { left: calc(50vw - 64px) !important; }
  }
</style>
</head>
<body><div id="game"></div></body>
</html>`

/** EmulatorJS 内部对象（只声明我们会用到的部分） */
interface EjsNetplay {
  name: string | null
  owner: boolean
  playerID?: string
  players: Record<string, unknown>
  openRoom: (roomName: string, maxPlayers: number, password: string) => void
  joinRoom: (roomId: string, roomName: string, maxPlayers: number, password: string | null) => void
  leaveRoom?: () => void
  /** 把访客的按键转发给房主；观众这一侧会被换成空实现 */
  simulateInput?: (player: number, index: number, value: number) => void
  socket?: { connected?: boolean } | null
  /** socketId → 和那个人的连接。房主这边靠它认出一条 DataChannel 对面坐的是谁（见 guardInputChannel） */
  peerConnections?: Record<string, { pc?: RTCPeerConnection | null; dataChannel?: RTCDataChannel | null } | undefined>
  /** 引擎在房主端自动重建断开的访客连接；这里补齐它漏掉的长期 disconnected 状态。 */
  createPeerConnection?: (peerId: string) => RTCPeerConnection
  emu?: { isNetplay?: boolean }
  /** Socket.IO 消息入口是动态调用的，房主可在这里修正访客冻结后的旧帧号。 */
  dataMessage?: (message: unknown) => void
  currentFrame?: number
}
interface EjsGameManager {
  simulateInput?: (player: number, index: number, value: number) => void
  getState: () => Uint8Array
  /** EmulatorJS 的光盘控制封装；M3U 多盘游戏可在运行中切换当前盘。 */
  getDiskCount?: () => number
  getCurrentDisk?: () => number
  setCurrentDisk?: (index: number) => void
  /** RetroArch 帧计数（cwrap get_current_frame_count） */
  getFrameNum?: () => number
  toggleFastForward?: (on: number) => void
  setFastForwardRatio?: (ratio: number) => void
  clearEJSResetTimer?: () => void
  /** 旧版核心的 load_state 会原样返回第二个参数，见 ejsState.ts。 */
  functions?: {
    loadState?: (path: string, returnValue: number) => number
    saveStateInfo?: () => string
  }

  loadState: (state: Uint8Array) => unknown
  /**
   * 让 RetroArch 往 /screenshot.png 写一张**核心原生像素**的截图。当前引擎返回 Promise（轮询那个文件，
   * 文件一直不出现就一直等）；更老的版本直接返回字节。见 handle.screenshot 为什么只拿它兜底。
   */
  screenshot?: () => Uint8Array | Promise<Uint8Array>
  /** 核心当前输出的几何（cwrap get_video_dimensions）：'width' / 'height' / 'aspect'，取不到是 -1 */
  getVideoDimensions?: (what: string) => number
  /** 核心自报支不支持快照存档（cwrap supports_states）；街机的一些驱动就是不支持 */
  supportsStates?: () => boolean
  /** 把电池存档（SRAM）从核心刷进 /data/saves（cwrap cmd_savefiles）*/
  saveSaveFiles?: () => void
  /** 核心当前这份电池存档的完整路径（cwrap save_file_path），如 /data/saves/mGBA/x.srm */
  getSaveFilePath?: () => string
  /** Emscripten 的虚拟文件系统。RomData / BIOS 要往里塞文件，见 installFsInjector */
  FS?: {
    writeFile: (path: string, data: string | Uint8Array, options?: { canOwn?: boolean }) => void
    unlink?: (path: string) => void
    mkdir?: (path: string) => void
    rename?: (oldPath: string, newPath: string) => void
    readFile?: (path: string) => Uint8Array
    open?: (path: string, flags: string | number, ...args: unknown[]) => unknown
    syncfs?: (populate: boolean, callback: (error?: unknown) => void) => void
  }
  /**
   * RetroArch 胶水层在核心初始化时通过这个回调生成 `.opt`。它发生在 callMain 内，
   * 比 startGame 前置钩子更晚；NDS 安全选项必须包住它才能避免被最终写入覆盖。
   */
  Module?: {
    HEAPU8?: Uint8Array
    EmulatorJSGetState?: unknown
    EmulatorJSGetMemoryData?: (region: string) => Uint8Array | undefined
    EmscriptenSendCommand?: (command: string) => void
    cwrap?: (
      name: string,
      returnType: string,
      argumentTypes: string[],
    ) => (...args: number[]) => number
    callbacks?: {
      setupCoreSettingFile?: (path: string) => void
    }
  }
  /**
   * 核心自报的选项表（就是核心的 retro_core_options_v2），新版本才有 ——
   * 引擎自己的设置菜单就是拿它建的。屏幕布局那一项从这里认（见 dualScreen.ts）。
   * 拿不到时返回 null；老一点的构建连这个 cwrap 都没有，所以调用前要判空。
   */
  getCoreOptionsJSON?: () => { options?: unknown[] } | null
  /** 老格式：一行一项的字符串（`key|default; a|b|c`）。只在 JSON 那个拿不到时兜底 */
  getCoreOptions?: () => string
  /**
   * 直接写一个核心选项（cwrap `ejs_set_variable`）。
   *
   * 引擎自己的设置菜单改一行时走的就是它。我们只拿它当**兜底**：
   * DIP 开关是核心在 `retro_load_game` 里才注册成选项的，而设置菜单可能在那之前就建好了 ——
   * 那一行不在菜单里时，`changeSettingOption` 只是往 allSettings 塞一格、转发不到核心
   * （和 lockMouse 那个坑同源，见 releaseMouseLock）。见 applyArcadeDipDefault。
   */
  setVariable?: (key: string, value: string) => void
  /**
   * 重启这一局（cwrap `system_restart` → 核心的 `retro_reset()`）。引擎工具栏那个重启按钮
   * 走的就是它。DIP 拨完要用一次 —— 那一档大多是被游戏在开机时读一次就定死的，
   * 见 applyArcadeDipDefault 的第 6 条。
   */
  restart?: () => void
}
/**
 * 「这台机器本身就是靠戳屏幕玩的」—— 画布必须收得到指针事件，
 * 而且引擎那套压在画面下半部分的虚拟按键默认要收起来（见 applyTouchInput）。
 *
 * 现在只有 NDS：下屏是电阻触摸屏，《瓦力欧制造 触摸版》《应援团》这类游戏
 * 除了戳屏幕没有别的输入。以后接 3DS / Wii U 之类再往里加。
 *
 * ⚠️ 别把 PSX、土星这些「有鼠标外设但基本没人用」的平台加进来：
 * 放开画布指针事件本身没坏处，但顺带把屏幕按键收起来就是净损失了。
 */
const POINTER_FIRST = new Set<PlatformId>(['nds'])

interface EjsEmulator {
  netplay?: EjsNetplay
  gameManager?: EjsGameManager
  /** 引擎实例真正交给 callMain 的 ROM 路径；文件系统本身属于 gameManager。 */
  fileName?: string
  downloadType?: { rom?: unknown }
  download?: (url: string, type: unknown) => Promise<unknown>
  /**
   * loader.js 在开局前拼好的配置。这里只声明我们会碰的那一个字段：
   * gameId —— 开房时会被写进房间的 game_id，大厅靠它认出房间属于哪款游戏。
   * 中途开房（openNetplay）时引擎的 config 早就定死了，得补写这一格。
   */
  config?: { gameId?: number }
  /**
   * 引擎真正把 ROM 交给核心的那一步；installFsInjector 包在它外面。
   * 返回值写成 unknown：注入器那层是 async（要等 BIOS 字节到货），引擎不看返回值。
   */
  startGame?: () => unknown
  /** 核心工厂在这里被调用；WFC 的 socket 配置必须赶在 SOCKFS 初始化前注入。 */
  initModule?: (...args: unknown[]) => unknown
  isNetplay?: boolean
  /** startGame() 一路跑完才置 true —— 兜底轮询靠它判断「到底开局了没有」 */
  started?: boolean
  /** 下面这些是给统一工具栏用的，各版本 EmulatorJS 不一定都有，调用前都要判空 */
  pause?: () => void
  play?: () => void
  paused?: boolean
  volume?: number
  setVolume?: (v: number) => void
  canvas?: HTMLCanvasElement
  elements?: { parent?: HTMLElement }
  /**
   * 引擎自带的改键面板（`.ejs_popup_container`）。
   *
   * 它是 `createPopup(..., true)` 建出来的、一开始就 `display:none`，
   * 而 `createPopup` 内部是 `this.elements.parent.appendChild(...)` ——
   * **挂在播放器根元素上，不在 `.ejs_menu_bar` 里**，所以下面那句把整条底栏
   * `display:none !important` 的 CSS 吃不到它。引擎自己的底栏按钮做的也就是
   * `controlMenu.style.display = ""`（emulator.min.js 里 buttonOpts.gamepad 那一处），
   * 我们照抄这一句就把入口补回来了。
   */
  controlMenu?: HTMLElement
  /**
   * 玩家 0~3 的真实控制映射。setupKeys 后 value 是 KeyboardEvent.keyCode；value2 是手柄键，
   * 本次同步只读 / 改 value，绝不碰玩家的手柄配置。
   */
  controls?: Record<number, Record<number, { value?: number | string; value2?: unknown; [key: string]: unknown }>>
  defaultControllers?: Record<number, Record<number, { value?: number | string; value2?: unknown; [key: string]: unknown }>>
  keyMap?: Record<number, string>
  /** 引擎的键名 → keyCode（认不得返回 -1）。ejsSeats 拿它判断补的键会不会和已绑的撞 */
  keyLookup?: (key: string | number) => string | number
  getLocalStorageKey?: () => string
  setupKeys?: () => void
  checkGamepadInputs?: () => void
  saveSettings?: () => unknown
  stopAllAutofire?: () => void
  stopAutofire?: (seat: number, id: number) => void
  /** 引擎自己有没有开着弹窗（改键 / 金手指 / 联机 / 输入框）。给 hotkeyBridge 让路用 */
  isPopupOpen?: () => boolean
  /**
   * 引擎自己的截图（底部栏那颗相机用的就是它）。source 'canvas' 在 requestAnimationFrame 里、核心刚画完
   * 这一帧时把 WebGL 画布拷进 2D 画布，并按核心报的宽高比裁掉两侧黑边；upscale 1 = 按画布原尺寸。
   */
  takeScreenshot?: (source?: string, format?: string, upscale?: number) => Promise<{ screenshot: Uint8Array; format: string }>
  /**
   * 引擎判断「要不要显示虚拟手柄」用的标志。只有玩家用手指点了「开始游戏」按钮才置 true
   * —— 我们设了 EJS_startOnLoaded，那个按钮根本不由玩家点。见 showVirtualGamepad。
   */
  touch?: boolean
  /** 引擎自己算的触屏判断，比我们细（UA + maxTouchPoints + any-pointer:coarse） */
  isMobile?: boolean
  hasTouchScreen?: boolean
  /** 显示 / 隐藏虚拟手柄。是实例上的闭包，setVirtualGamepad() 里装的 */
  toggleVirtualGamepad?: (show: boolean) => void
  /** 虚拟手柄那个容器。要它是为了**确认按键真的画出来了**，见 showVirtualGamepad */
  virtualGamepad?: HTMLElement
  /** 读一项设置的当前值（玩家自己关掉虚拟手柄时是 'disabled'） */
  getSettingValue?: (key: string) => string | undefined
  /**
   * **玩家自己存下来的**那份设置。和 getSettingValue 不是一回事：
   * `getSettingValue(k)` 读的是 `allSettings[k] || settings[k]`，而 allSettings 里
   * 混着「引擎按 EJS_defaultOptions 套上去的默认」—— 两者分不开。
   * 而这一格只有走过 changeSettingOption(k, v) （第三参不为 true）才会写，
   * 也正是 saveSettings() 落进 localStorage 的那一份，所以它等于
   * **「玩家在这款游戏上明确选过什么」**。屏幕布局要靠它区分「玩家选的」和
   * 「我们按容器方向给的默认」，见 setupScreenLayout。
   */
  settings?: Record<string, string>
  /**
   * 改一项设置。第三个参数是关键：
   *   `changeSettingOption(k, v)`       → 写 settings，会被 saveSettings 持久化 = 玩家的选择
   *   `changeSettingOption(k, v, true)` → 只写 allSettings，**不持久化** = 一个默认值
   * 两条都会通知菜单里那一行 → menuOptionChanged → gameManager.setVariable(k, v)，
   * 也就是说两条都立刻对核心生效，区别只在「下一局还算不算数」。
   */
  changeSettingOption?: (key: string, value: string, isDefault?: boolean) => void
  /** changeSettingOption 只改值；真正切 shader 的公开方法由 menuOptionChanged 间接调用。 */
  enableShader?: (shader: string) => void
  /**
   * 引擎的「点画布就锁定鼠标指针」开关（设置菜单里的 Lock Mouse，出厂是开的）。
   * 走 changeSettingOption('lockMouse', …) 时引擎自己会经 handleSpecialOptions 改它；
   * 这里声明出来是为了在那条路走不通时直接写标志兜底，见 releaseMouseLock。
   */
  enableMouseLock?: boolean
}

/**
 * 在 iframe 里装一个音频探针，供录像取声音用。
 *
 * EmulatorJS 的声音走 iframe 内部自己的 AudioContext，外面既拿不到节点也接不上
 * MediaRecorder。办法是趁 loader.js 还没跑，先把 AudioContext 换成一个子类
 * （记下第一个实例并建一个 GainNode），再劫持 AudioNode.prototype.connect：
 * 谁连到 ctx.destination，就顺手也连一份到我们的探针上。
 * 这样声音照常播放，我们只是多接了一路旁路。
 */
/**
 * 把 iframe 里引擎自己打出来的错误接出来。
 *
 * 为什么非要这一层：街机 ROM 出问题时，核心报的是「缺哪个文件、哪个 CRC 对不上」，
 * 这句话只出现在 iframe 内部的 console 里。外面只能看到「加载失败」四个字，
 * 而街机 romset 版本极其挑剔，看不到这句原文基本没法排查 ——
 * 这是街机比卡带机麻烦得多的地方。
 *
 * 只在**像致命错误**时才往上报（见 FATAL_PHRASES）：核心启动时会打一堆无关紧要的
 * warning，全报上去等于没报。其余的都留在缓冲区里，由 engineLog() 取。
 */
const LOG_LIMIT = 60
/** 命中这些词才认为是「这局跑不起来了」，而不是普通噪音 */
/**
 * 街机专用的屏幕手柄布局。
 *
 * **为什么必须自己给一份**：引擎的 `setVirtualGamepad()` 是按 `getControlScheme()` 分支的，
 * 而那张表里**根本没有 arcade / mame 这两档** —— 街机落进最后那个 else，拿到的是一套
 * SNES 布局：`Y X B A` 四颗 + nipplejs 摇杆 + Start + Select。于是：
 *
 *   ① **按键 5 / 6（libretro R=11、L=10）在屏幕上根本不存在。** 手机上打街霸 II、
 *      恐龙快打这类 CPS 六键格斗，**重拳和重脚永远出不来**，大招全废 —— 而页面底下
 *      那张键位表明写着「按键 5 / 按键 6」。拳皇是 Neo Geo 四键（A/B/C/D = 按键 1~4），
 *      刚好够用，所以**只测拳皇是发现不了这个 bug 的**。
 *   ② 方向用的是 `type:"zone"`（nipplejs）。它对没命中的方向不是立刻置 0，而是排一个
 *      30ms 的定时器去松开，**而且从不 clearTimeout**：手指从 ↓ 滚到 ↘，30ms 后那个
 *      旧定时器把「右」松掉，握住对角线只剩一个方向 —— 波动拳、蹲防全搓不出来。
 *      `type:"dpad"` 那条路每次 touchmove 把四个方向**同步全量**重写一遍，没有定时器，
 *      对角线是干净的；街机本来就是八向微动摇杆，方格判定也更贴近实机。
 *   ③ 投币键屏幕上标的是 `localization("Select")` = **「选择」**。引擎只在键盘改键面板里
 *      对 arcade/mame 把它改名成 INSERT COIN，虚拟手柄那条路没有这段。**街机不投币
 *      按 START 什么都不会发生**，而唯一能救玩家的那颗按钮上写着「选择」。
 *
 * 几何照抄引擎自带的世嘉土星布局（同样是两排三颗的六键排法，是它自己发出来、
 * 验证过的坐标），只换 text / id / input_value。
 *
 * **按键的摆位有讲究**：编号来自 `ARCADE_GENERIC_BUTTONS = [0, 8, 1, 9, 11, 10]`
 * （按键 1..6 → libretro B A Y X R L），但摆的时候按**三拳三脚**那套排：
 *
 *     上排  按键3(Y) 按键4(X) 按键6(L)   ← 轻拳 中拳 重拳
 *     下排  按键1(B) 按键2(A) 按键5(R)   ← 轻脚 中脚 重脚
 *
 * 这样六键格斗的拳脚各占一排，和真机一致；而 Neo Geo 只用按键 1~4 时，它们正好
 * 落成左边一个干净的 2×2 方块（1 2 在下、3 4 在上），也是 KOF 在手柄上的通行摆法。
 * 按数字顺序 1 2 3 / 4 5 6 摆反而会把拳和脚打散（实测：拳会落到左上、右下、右中）。
 */
function arcadeVirtualPad(count: ArcadeButtonCount = 6, core?: string): readonly Record<string, unknown>[] {
  // 按键 n 落到哪个 libretro 下标由核心决定：mame-current 的 5 / 6 是 L / R，FBNeo 是 R / L
  const ids = arcadeButtonIdsFor(core)
  const id = (n: number) => ids[n - 1]
  const actionButtons = count === 2
    ? [
        { type: 'button', text: '1', id: 'arc_1', location: 'right', right: 75, top: 35, bold: true, input_value: id(1) },
        { type: 'button', text: '2', id: 'arc_2', location: 'right', right: 5, top: 35, bold: true, input_value: id(2) },
      ]
    : count === 4
      ? [
          { type: 'button', text: '3', id: 'arc_3', location: 'right', right: 75, top: 0, bold: true, input_value: id(3) },
          { type: 'button', text: '4', id: 'arc_4', location: 'right', right: 5, top: 0, bold: true, input_value: id(4) },
          { type: 'button', text: '1', id: 'arc_1', location: 'right', right: 75, top: 70, bold: true, input_value: id(1) },
          { type: 'button', text: '2', id: 'arc_2', location: 'right', right: 5, top: 70, bold: true, input_value: id(2) },
        ]
      : [
          // 上排：轻拳 中拳 重拳
          { type: 'button', text: '3', id: 'arc_3', location: 'right', right: 145, top: 0, bold: true, input_value: id(3) },
          { type: 'button', text: '4', id: 'arc_4', location: 'right', right: 75, top: 0, bold: true, input_value: id(4) },
          { type: 'button', text: '6', id: 'arc_6', location: 'right', right: 5, top: 0, bold: true, input_value: id(6) },
          // 下排：轻脚 中脚 重脚
          { type: 'button', text: '1', id: 'arc_1', location: 'right', right: 145, top: 70, bold: true, input_value: id(1) },
          { type: 'button', text: '2', id: 'arc_2', location: 'right', right: 75, top: 70, bold: true, input_value: id(2) },
          { type: 'button', text: '5', id: 'arc_5', location: 'right', right: 5, top: 70, bold: true, input_value: id(5) },
        ]
  return [
    ...actionButtons,
  // 八向摇杆走 dpad，别用 zone（理由见上面第 ② 条）
  { type: 'dpad', id: 'dpad', location: 'left', left: '50%', right: '50%', joystickInput: false, inputValues: [4, 5, 6, 7] },
  // 文案交给引擎的 localization()：zh.json 里 'INSERT COIN' → 「投币」
  { type: 'button', text: 'INSERT COIN', id: 'arc_coin', location: 'center', left: -5, fontSize: 13, block: true, input_value: 2 },
  { type: 'button', text: 'Start', id: 'arc_start', location: 'center', left: 60, fontSize: 15, block: true, input_value: 3 },
  ]
}

/**
 * 确定致命的**整句**。命中就当这一局起不来了。
 *
 * ⚠️ **这张表是 2026-09-11 收紧过的，别再往回放宽。**
 *
 * 原来它是一串单词：`missing` / `not found` / `romset` / `crc` / `bios` …
 * 当时那么写没出事，纯粹是因为**核心的 stderr 根本出不来** —— 引擎把 Emscripten 的
 * `printErr` 写成了 `t=>{this.debug&&console.log(t)}`，而 `this.debug` 来自从没设过的
 * `EJS_DEBUG_XX`，所以那九个词一个都命不中，整套分流是死代码。
 *
 * 09-11 在 `scripts/patch-emulatorjs.mjs` 里把 `printErr` 改成无条件 `console.warn` 打通之后，
 * 核心原文第一次真的流进来了 —— 而 **MAME 2003 / 2003-Plus 在「能跑但有缺件」时照样会打
 * `NOT FOUND`、`INCORRECT CHECKSUM`、`WARNING: the game might not run correctly`**。
 * 按老那张表，这些会在游戏本来能正常启动的情况下直接 onError 把这一局毙掉。
 *
 * 所以现在只认少数确定致命的整句，宁可漏判：漏判的代价是玩家多等几秒看到引擎自己的报错，
 * 误杀的代价是一款本来能玩的游戏永远打不开。其余原文一律只进 `engineLog()` 供排查。
 */
const FATAL_PHRASES = [
  // FBNeo：认不出这个 romset，必然起不来
  'romset is unknown',
  // FBNeo 缺 ROM：retro_load_game 走 goto end（libretro.cpp），画面里只剩一段英文错误；
  // 以前只认 romset is unknown，这两句被当成「已开始」，不重试、也不切备用 ROM
  '[fbneo] rom at index',
  'none of those archives was found',
  // mame-current：包名不是任何驱动（libretro-mame retro_init.cpp），随后只剩 RetroArch 空菜单
  'driver not found:',
  // Beetle PS1：CHD / CUE 打不开（常见是 CHD 用了核心没编进来的压缩器），随后只剩 RetroArch 的空菜单
  'track numbers bad',
  // MAME：缺件已经到了跑不了的程度（区别于它那些 NOT FOUND 警告）
  'required files are missing',
  // 引擎自己：运行时没加载上 / startGame 抛了
  'error loading emulatorjs',
  // loader.js 的 minified 与未压缩入口都失败后只写 console.error；不接管会等满 120 秒看门狗。
  'emulatorjs failed to load',
  // loader.js 先尝试压缩入口、再尝试本站备用入口；前两句只记录，不立即终止回退。
  'failed to load emulator.min.js',
  'failed to load emulator.js',
  'emulatorjs failed to load. check for missing files',
  'failed to start game',
  // melonDS DS：这几句之后核心只会退回 RetroArch 的 No Items，不会再给 ready/error 事件。
  'loaded an empty file as content, please load a valid nintendo ds rom',
  'failed to load the content data, the frontend may have a bug',
  'failed to create melonds ds system subdirectory',
  'failed to get system directory',
  // mame-current：内容不在子目录时核心会进系统菜单，却仍可能把前端标成 started。
  // 这三句必须在“假成功”撤掉加载遮罩之前拦住，否则玩家只会看到 No Driver Loaded 菜单。
  'error parsing system name',
  'error parsing parent path',
  'no driver loaded',
]

/**
 * 开局失败的性质：决定播放器要不要原地重试、要不要换备用 ROM（见 EmulatorPlayer 的 onError）。
 * 'network' = ROM 下载重试与备用线路都用完的网络层失败：原地重试一次后只许切同语言备用源。
 */
type LoadErrorScope = 'runtime' | 'content' | 'config' | 'deterministic' | 'network'

/**
 * FATAL_PHRASES 里指向「这份内容 / 这个包」的那几句：换一份 ROM（备用源、别的语言）可能就好了。
 * 其余致命行（「Error loading EmulatorJS runtime」、核心目录建不出、引擎界面自己的报错等）是引擎设施故障，
 * 换多少份 ROM 都一样：以前不带 scope，播放器按内容错误把整条语言链逐个重下一遍。
 */
const CONTENT_FATAL_PHRASES = [
  'romset is unknown',
  '[fbneo] rom at index',
  'none of those archives was found',
  'driver not found:',
  'track numbers bad',
  'required files are missing',
  'failed to start game',
  'loaded an empty file as content, please load a valid nintendo ds rom',
  'failed to load the content data, the frontend may have a bug',
  'error parsing system name',
  'error parsing parent path',
  'no driver loaded',
]

/**
 * ROM 预下载 / 解包失败的性质：下载器认定的网络层失败（重试和备用线路都用完）标 'network'，
 * 播放器只切同语言备用源；其余（坏包、404、格式不对）明确归为内容错误。
 */
function romFailureScope(error: unknown): LoadErrorScope {
  return isRomNetworkFailure(error) ? 'network' : 'content'
}

/** 引擎致命行的性质：内容相关的保持默认（可换 ROM），其余按运行时故障（不换 ROM）。 */
export function engineErrorScope(line: string): LoadErrorScope {
  // 引擎界面是本地化的（「启动游戏失败」）：先换回英文原句，中英文界面拿到同一种恢复策略（ejsEngineErrors.ts）
  const low = normalizeEngineText(line).toLowerCase()
  return CONTENT_FATAL_PHRASES.some((phrase) => low.includes(phrase)) ? 'content' : 'runtime'
}

/**
 * 街机致命行的分类。`unknown-set` 是包名 / 驱动对不上 —— 同一个文件重下一万遍也一样；
 * `missing-files` 可能是 BIOS 那一趟网络失败，保留一次重试。
 */
export function arcadeFatalKind(line: string): 'unknown-set' | 'missing-files' | null {
  const low = line.toLowerCase()
  if (low.includes('romset is unknown') || low.includes('driver not found:') || low.includes('no driver loaded')) return 'unknown-set'
  if (low.includes('[fbneo] rom at index') || low.includes('none of those archives was found') || low.includes('required files are missing')) {
    return 'missing-files'
  }
  return null
}

/*
  写文件前的建目录逻辑在 fsWrite.ts —— 那段是独立的纯工具，有单测
  （`npm run test:fs-write`）。这里只留一句必须写在调用点的事实：

  ⚠️ Emscripten 的 writeFile 不会建父目录（实测抛 ENOENT）。注入现在由
  fsInjection.ts 逐文件 try/catch：一份 RomData 或 BIOS 坏掉只报它自己，后面的
  必需 BIOS 仍然会继续写，避免一个可选文件把整个板子的启动链一起拆掉。
*/

/**
 * 把文件塞进模拟器的虚拟文件系统（ROM 之外的那些：RomData、BIOS 包、MAME CHD）。
 *
 * ── 为什么要有这东西 ─────────────────────────────────────────
 * 引擎只认「ROM 一个地址 + BIOS 一个地址」，其余文件它插不进去，而 FBNeo 偏偏有两类
 * 需求都得靠「和 ROM 并排的文件」满足：
 *
 *   1. **RomData（.dat）**：街机核心靠压缩包名认游戏（见 AGENTS.md §2.8）。汉化版、
 *      修改版这类包不在 FBNeo 驱动表里，叫什么名字都是「Romset is unknown」。
 *      FBNeo 给这种包留了 RomData：一份 .dat 写明 ZipName（包名）、DrvName（借哪个驱动跑）
 *      和整份 ROM 清单，核心把该驱动的包名「寄生」成 ZipName 并改用 dat 里的清单，
 *      于是和原版对不上的那几个 ROM 也能按自己的长度、CRC 加载。
 *
 *   2. **额外的 BIOS 系统包**：引擎只有一个 BIOS 槽位（`EJS_biosUrl`），而街机一个平台
 *      底下其实是好几套硬件 —— Neo Geo 要 `neogeo.zip`、IGS 的 PGM 板子要 `pgm.zip`。
 *      平台级那份照旧走 `EJS_biosUrl`，**这款游戏额外需要的那份**由这里写进去。
 *
 *   3. **MAME 游戏专属 CHD**：它不是主板 BIOS，标准路径还是 `/roms/<romset>/<disk>.chd`。
 *      缺盘时 MAME 常静默回菜单，因此这类注入会显式标为 required，不能按可选文件降级。
 *
 * ── 为什么放在 ROM 旁边而不是别处 ──────────────────────────────
 * 核心的 retro_dat_romset_path() 在内容名查不到驱动时，**先找和内容同目录的
 * `<basename>.dat`**，找不到才去 `<system>/fbneo/romdata/`；BIOS 也是按 set 名在
 * 内容目录里找。EmulatorJS 把 ROM 写在文件系统根目录（`callMain(["/" + fileName])`），
 * 所以 /wofcn.zip 对应 /wofcn.dat，/kov.zip 对应和它并排的 /pgm.zip。
 * 走这条路还有两个好处：不必打开 fbneo-allow-patched-romsets，也不用先加载一遍
 * 原版 romset 再去核心选项里勾 —— 那是 RetroArch 那套交互，网页上没法要求玩家做。
 *
 * ── 为什么劫持 startGame ─────────────────────────────────────
 * 文件必须在 gameManager（也就是 Emscripten 的 FS）建好之后、callMain 之前写进去。
 * 引擎在这两步之间没有可挂的事件，而 startGame() 正好是最后一道门：
 * downloadFiles() → initializeGameManager() → 下载各类文件 → startGameFromDownload()
 * → **startGame()** → callMain。所以在 loader.js 之前给 window.EJS_emulator 装一个
 * setter，实例一挂上来就用自有属性盖掉原型上的 startGame。
 *
 * ⚠️ **所有要写文件的地方共用这一个 setter。** `Object.defineProperty` 只能留一个
 * setter —— 谁后定义谁生效，另一个的 wrap 永远不会被调用，而症状是「文件没写进去」
 * 这种毫无线索的失败。原来是 RomData 一个人占着；要加 BIOS 时把这条通道抽成通用的一层，
 * 而不是再写第二个注入器。
 *
 * 普通写失败不拦着开局：那样至少还能按原始 romset / 平台级 BIOS 试一把，比直接黑屏强，
 * 玩家会收到一条说明，日志里也留得下线索。只有标记为 required 的游戏专属媒体会阻止开局。
 */
function installFsInjector(
  win: Window & Record<string, unknown>,
  injections: FsInjection[],
  onFail: (path: string, msg: string) => void,
  beforeStart?: (emu: EjsEmulator) => void,
  shouldContinue: () => boolean = () => true,
  beforeInit?: (emu: EjsEmulator) => void,
  psxRange?: PsxRangeMedia,
  onRequiredFailure?: (path: string, message: string) => void,
  onPsxRangeFailure?: (message: string) => void,
  /** beforeStart 之后、callMain 之前要等的异步步骤（电池存档云同步）。失败不拦开局 */
  beforeStartAsync?: (emu: EjsEmulator) => Promise<unknown>,
): void {
  let emu: EjsEmulator | undefined
  let wrapped = false

  const wrap = (next: EjsEmulator | undefined) => {
    if (!next || wrapped) return
    const original = next.startGame
    if (typeof original !== 'function') return
    wrapped = true
    if (psxRange && typeof next.download === 'function') {
      const originalDownload = next.download
      next.download = function (this: EjsEmulator, url: string, type: unknown) {
        if (!next.downloadType || type !== next.downloadType.rom || url !== psxRange.url) return originalDownload.call(this, url, type)
        try {
          const fs = next.gameManager?.FS as PsxRangeFs | undefined
          if (!fs?.lookupPath) throw new Error('虚拟文件系统尚未准备好')
          // 用主页面的 XHR：iframe 是 sandbox srcdoc 的不透明源，Origin: null 不一定被 R2 CORS 放行。
          psxRange.install(fs, window.XMLHttpRequest)
          console.info(`[emulatorjs] PS1 ${psxRange.multiDisc ? '多盘 Range' : 'CHD Range'} 已挂载：${psxRange.name}（${psxRange.size} 字节）`)
          return Promise.resolve({ files: [{ filename: psxRange.name.split('/').pop() }] })
        } catch (error) {
          if (psxRange.multiDisc) {
            const message = `PS1 多盘组挂载失败：${error instanceof Error ? error.message : String(error)}`
            onPsxRangeFailure?.(message)
            return Promise.reject(new Error(message))
          }
          // 挂载失败时交回引擎完整下载，不能让一张已绑定的光盘直接变成黑屏。
          console.warn('[emulatorjs] PS1 CHD Range 挂载失败，回退完整下载：', error)
          return originalDownload.call(this, url, type)
        }
      }
    }
    if (beforeInit && typeof next.initModule === 'function') {
      const originalInit = next.initModule
      next.initModule = function (this: unknown, ...args: unknown[]) {
        try { beforeInit(next) } catch (error) { console.warn('[emulatorjs] NDS WFC 初始化失败，按离线模式继续：', error) }
        return originalInit.apply(this, args)
      }
    }
    /**
     * async 是有意的：BIOS 包的字节可能还在路上，等它到了再叫 original。
     * 引擎不 await 这个返回值（`startGameFromDownload` 里是裸调用），
     * 所以这里多出的一个微任务只影响「callMain 晚一丁点」，不会打乱引擎的状态机。
     */
    next.startGame = async function (this: unknown) {
      const fs = next.gameManager?.FS
      if (!fs) {
        const message = 'gameManager.FS 还没建好'
        onFail('', message)
        if (injections.some((item) => item.required)) {
          onRequiredFailure?.('', message)
          return
        }
      }
      else {
        const failures = await writeFsInjections(fs, injections, onFail)
        const required = failures.find((failure) => failure.required)
        if (required) {
          onRequiredFailure?.(required.path, required.message)
          return
        }
      }
      /*
        玩家可能在等 BIOS 时退出。AbortController 会让下载很快返回 null，
        但若还继续 original.startGame()，已从 DOM 移除的 iframe 仍会启动 WASM，
        白占数百 MB 内存和 CPU。文件写完后再判一次会话是否存活，才能真正停住。
      */
      if (!shouldContinue()) return
      // 引擎时序类的修正（如 mame-current 的内容目录搬迁）同样要赶在 callMain 之前。
      // 失败同样不拦开局：拦了只会把「能按老路径试一把」的机会也丢掉。
      try {
        beforeStart?.(next)
      } catch (e) {
        console.warn('[emulatorjs] startGame 前置修正失败，按引擎默认路径继续：', e)
      }
      if (beforeStartAsync) {
        try {
          await beforeStartAsync(next)
        } catch (e) {
          console.warn('[emulatorjs] startGame 前置异步步骤失败，按本地状态继续：', e)
        }
        if (!shouldContinue()) return
      }
      return original.call(this)
    }
  }

  Object.defineProperty(win, 'EJS_emulator', {
    configurable: true,
    get: () => emu,
    set: (next: EjsEmulator | undefined) => {
      emu = next
      wrap(next)
    },
  })
}

/** BIOS 包体积上限。一份 BIOS 通常 1–3 MB，绑错 key 指到一个大文件时在这里挡住 */
const BIOS_MAX_BYTES = 64 * 1024 * 1024

/**
 * 拉一个 BIOS 包的字节。
 *
 * ⚠️ **必须走 fetchWithProgress，不能用裸 fetch。** 两个原因，第一个是真的会出 BUG：
 *
 *   1. **卡死检测看不见它。** `STALL_MS` 是「30 秒没有任何网络动静就报卡住」，而那个心跳
 *      （installNetTap 的 onBeat）挂在**引擎自己的** XHR / fetch 上 —— 我们这条下载它看不见。
 *      于是慢网上下 1.5 MB 的 pgm.zip 超过 30 秒时，玩家会先看到「卡住了」，
 *      而游戏其实照常在遮罩后面起来（`startGame` 只是被我们 await 住）。
 *      走 fetchWithProgress 之后每读一块就拍一次心跳，这个假警报就没有了。
 *   2. 顺带让进度条动起来：阶段报 `assets`（界面上是「正在下载引擎资源…」）——
 *      BIOS 属于引擎侧的必需文件，不是游戏本体，别报成 `rom`。
 *
 * 失败返回 null 而不是抛：BIOS 拉不到时该由核心报「缺哪个文件」（它报得比我们准），
 * 而不是让整个开局流程在这里断掉。
 */
function fetchBiosBytes(
  url: string,
  onBeat: () => void,
  onProgress: ((p: LoadProgress) => void) | undefined,
  signal: AbortSignal,
): Promise<Uint8Array | null> {
  const emit = throttleProgress(onProgress)
  return fetchWithProgress(url, {
    phase: 'assets',
    maxBytes: BIOS_MAX_BYTES,
    // BIOS 最终也要整块交给核心；已知长度时直接写最终缓冲，避免分片后再复制。
    preallocateKnownLength: true,
    preallocateMaxBytes: BIOS_MAX_BYTES,
    signal,
    alternateUrls: alternateRomUrls(url),
    onProgress: (p) => {
      onBeat()
      emit(p)
    },
  })
    // fetchWithProgress 在标记为必校验的 Worker 响应交付前统一做 SHA-256 校验。
    .then((buf) => new Uint8Array(buf))
    .catch((e: unknown) => {
      // 玩家退出 / 换游戏就立刻停止 BIOS 下载，这是正常取消，不应写成故障日志。
      if (signal.aborted || (e instanceof DOMException && e.name === 'AbortError')) return null
      console.warn(`[emulatorjs] BIOS 包下载失败（游戏仍会尝试按原配置启动）：${url}`, e)
      return null
    })
}

function mameDiskPath(disk: Pick<MameArcadeDiskSource, 'romset' | 'name'>): string {
  // 服务端已经做过形状校验；运行时再收一次，避免本地调用/旧缓存绕过后台时出现路径穿越。
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(disk.romset) || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(disk.name)) {
    throw new Error('MAME 媒体盘的 romset 或文件名不合法')
  }
  return `/roms/${disk.romset}/${disk.name}.chd`
}

/**
 * 下载并核对 MAME 专属 CHD。
 *
 * 这里只验证 CHD 固定头的两组内部 SHA-1、逻辑容量和压缩对象大小；浏览器没有增量 CHD
 * 解码器，不能把“文件头正确”宣传成完整扇区校验。MAME 随后的真实读取仍会校验数据块。
 * 与 BIOS 不同，CHD 缺失后 MAME 往往安静地回到菜单，因而此函数故意抛错并由 required 注入阻止开局。
 */
function fetchMameDiskBytes(
  disk: MameArcadeDiskSource,
  onBeat: () => void,
  onProgress: MountOptions['onProgress'],
  signal: AbortSignal,
  onRomLoadStart?: MountOptions['onRomLoadStart'],
): Promise<Blob> {
  onRomLoadStart?.()
  if (!disk.url) return Promise.reject(new Error('媒体盘没有可访问的下载地址'))
  if (!Number.isSafeInteger(disk.storedBytes) || disk.storedBytes < 124 || disk.storedBytes > MAME_CHD_MAX_BYTES) {
    return Promise.reject(new Error('媒体盘声明的压缩容量不合法'))
  }
  const emit = throttleProgress(onProgress)
  const cacheKey = mameChdCacheKey(disk)
  // 点击开局后先停悬停 Range，再查完整缓存；否则慢 IDB 查询期间预热仍可能抢先发网。
  cancelBlobChunkWarm(cacheKey)
  /*
    校验后**仍返回 Blob**：以前这里立刻 blob.arrayBuffer() 变成 160MB 的 JS 内存，而此刻正是
    mame-current 解压 / 编译 242MB wasm 的内存峰值；这份字节还被 startGame 的闭包一直引用到关页。
    Blob 可以留在磁盘侧，到真正写进 MEMFS 时才物化一次，并把所有权交给 MEMFS（canOwn）。
  */
  const verify = async (blob: Blob): Promise<Blob> => {
    if (blob.size !== disk.storedBytes) {
      throw new Error(`媒体盘下载不完整：应为 ${disk.storedBytes} 字节，实际为 ${blob.size} 字节`)
    }
    const header = readMameChdHeader(await blob.slice(0, 124).arrayBuffer())
    if (header.chdSha1 !== disk.chdSha1 || header.dataSha1 !== disk.dataSha1 || header.logicalBytes !== disk.logicalBytes) {
      throw new Error('媒体盘 CHD 身份不符（SHA-1 或逻辑容量不匹配）')
    }
    return blob
  }
  return romCacheGetBlob(cacheKey).then(async (cached) => {
    if (cached) {
      try {
        const bytes = await verify(cached)
        onBeat()
        emit({ phase: 'rom', loaded: cached.size, total: cached.size, ratio: 1, cached: true, romCacheHit: true })
        return bytes
      } catch {
        // 内容寻址的缓存理论上不会串版本；真损坏时删掉再回源，不能把旧损坏条目永久钉住。
        await romCacheDelete(cacheKey).catch(() => {})
      }
    }
    const blob = await fetchBlobWithProgress(disk.url, {
      phase: 'rom',
    alternateUrls: alternateRomUrls(disk.url),
      maxBytes: Math.min(MAME_CHD_MAX_BYTES, disk.storedBytes),
      signal,
      // 内容寻址（两组 SHA-1 + 字节数），是全站最安全的断点续传键：断网 / 卡死后只补缺片，不再从 0 重下 160MB
      resumeKey: cacheKey,
      // CHD 分片优先放 OPFS（避免 IDB 大 Blob 克隆）；不支持的浏览器自动沿用 IndexedDB。
      resumeStore: mameChdResumeStore,
      // ROM 要先到（loader / 核心都在等它），CHD 到 startGame 才用得上：少开几路，别和 ROM 抢带宽
      maxConcurrency: 2,
      onProgress: (progress) => {
        onBeat()
        emit(progress)
      },
      check: (response) => {
        const type = response.headers.get('content-type') ?? ''
        if (/text\/html|application\/xhtml/i.test(type)) throw new Error('媒体盘地址返回了网页而不是 CHD')
      },
    })
    const bytes = await verify(blob)
    // cache key 是 CHD 头的双 SHA-1 + 字节数，不依赖可变 URL，R2 原地换文件也不会混用。
    void romCachePutBlob(cacheKey, blob).catch(() => {})
    return bytes
  })
}

/**
 * 引擎取预下载 ROM 的 blob: 地址时，直接用 Blob 本体回应，不经浏览器的 blob URL 加载。
 *
 * 2026-11-13 爱尔兰 Safari 18（iPad，UA 报 macOS）《宝可梦 白 2》：256MB 的 ROM 已在外层解包成 Blob，
 * 引擎 `fetch(blobUrl)` 读了约 3 秒后报「TypeError: Load failed」，原地重试、换语言 ROM 一共 6 局全是这样；
 * 同一流程在桌面 Chrome 能过片头。WebKit 读 blob URL 走另一套加载路径（URL 由外层页面建、在 iframe 里取），
 * 而 `new Response(blob)` 直接读 Blob 本体。若仍失败，引擎日志里的原文就不再是笼统的 Load failed，
 * 而是读 Blob 时的真实错误（多半是内存），下一份现场就能分清两种原因。
 * 只拦这一个地址，其余请求原样交给原生 fetch。
 *
 * 回应体分两种（见 streamRomToEngine）：WebKit 与内存 ROM 用 4MB 分块流；其余浏览器直接 `new Response(blob)`。
 */
/**
 * 引擎取预下载 ROM 时要不要用分块流回应（否则直接 `new Response(blob)`）。
 *
 * 只有两种情况需要流：
 *   · WebKit（Safari、iPad 报 macOS 的 Safari、iOS 上所有浏览器）：跨上下文的大 Blob 在 response.arrayBuffer()
 *     时报 TypeError: Load failed（2026-11-13 爱尔兰 Safari 18《宝可梦 白 2》）；
 *   · 内存 ROM（Blob 存储坏掉后的替身）：根本没有真 Blob 可交。
 *
 * ⚠️ Chromium 不能用流：流没有已知长度，response.arrayBuffer() 只能边收边扩容缓冲区，峰值是 ROM 的两倍多、
 * 还要一块连续大内存。2026-11-13 大陆 Chrome 132 / Windows《生化危机 3》352MB PS1 镜像，一页里连开 9 局，
 * 每局「ROM 按块流给引擎」两秒后（约读到 300MB）引擎报 `Failed to fetch non-http URL: TypeError: Failed to fetch`，
 * 而我们自己的分块读取一次都没出错。`new Response(blob)` 知道总长，Chrome 一次分配到位（本机 352MB 约 0.3 秒）。
 */
export function streamRomToEngine(userAgent: string, memory: boolean): boolean {
  if (memory) return true
  return /AppleWebKit\//.test(userAgent) && !/(?:Chrome|Chromium|Edg|OPR|Firefox)\//.test(userAgent)
}

function installBlobFetchShortcut(win: Window, url: string, blob: Blob, onBlobReadError?: (error: unknown) => void): void {
  const frame = win as Window & { fetch: typeof fetch; Response: typeof Response; ReadableStream: typeof ReadableStream; navigator?: Navigator }
  const native = frame.fetch?.bind(frame)
  if (typeof native !== 'function' || typeof frame.Response !== 'function') return
  frame.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const target = typeof input === 'string' ? input : input instanceof URL ? input.href : ''
    if (target === url && (!init?.method || init.method.toUpperCase() === 'GET')) {
      const headers = { 'Content-Type': blob.type || 'application/octet-stream', 'Content-Length': String(blob.size) }
      const memory = memoryRomOf(blob)
      if (!streamRomToEngine(frame.navigator?.userAgent ?? '', Boolean(memory))) {
        diagLog('adapter', 'info', `ROM 以 Blob 交给引擎（${Math.round(blob.size / 1048576)}MB）`)
        return Promise.resolve(new frame.Response(blob, { headers }))
      }
      // 不把外层 Blob 直接当 iframe Response 的 body：Safari 18 对 256MB 跨上下文 Blob
      // 在 response.arrayBuffer() 时会报 TypeError: Load failed。4MB 一片由外层读取，
      // 再交给 iframe 自己的 ReadableStream；避免 WebKit 的 blob: URL / 跨 realm Blob 路径，
      // 同时不在交接时额外复制整份 ROM。
      diagLog('adapter', 'info', `ROM 按块流给引擎（${Math.round(blob.size / 1048576)}MB${memory ? '，内存回退' : ''}）`)
      const Stream = typeof frame.ReadableStream === 'function' ? frame.ReadableStream : ReadableStream
      const CHUNK_BYTES = 4 * 1024 * 1024
      let offset = 0
      let partIndex = 0
      let cancelled = false
      const body = new Stream<Uint8Array>({
        async pull(controller) {
          if (cancelled) return
          if (memory) {
            const part = memory.parts[partIndex]
            if (partIndex >= memory.parts.length || !part) {
              controller.close()
              return
            }
            memory.parts[partIndex++] = null
            controller.enqueue(part)
            if (partIndex >= memory.parts.length) controller.close()
            return
          }
          if (offset >= blob.size) {
            controller.close()
            return
          }
          const end = Math.min(blob.size, offset + CHUNK_BYTES)
          try {
            const chunk = new Uint8Array(await blob.slice(offset, end).arrayBuffer())
            if (cancelled) return
            offset = end
            controller.enqueue(chunk)
            if (offset >= blob.size) controller.close()
          } catch (error) {
            // 同一页之后的 8BG 重试改用内存输出，避免对坏掉的浏览器 Blob 存储反复走同一路径。
            markRomBlobStorageBroken('引擎分块读取')
            diagLog('adapter', 'warn', `ROM Blob 分块读取失败：${safeStr(error)}`)
            controller.error(error)
            onBlobReadError?.(error)
          }
        },
        cancel() {
          cancelled = true
          // 内存回退 ROM 只供本次请求使用；取消后立即放掉尚未交给引擎的块。
          if (memory) memory.parts.fill(null)
        },
      })
      return Promise.resolve(new frame.Response(body, { headers }))
    }
    return native(input as RequestInfo, init)
  }) as typeof fetch
}

function installErrorTap(
  win: Window & Record<string, unknown>,
  onFatal: (line: string) => void,
  onCoreCrash?: (line: string, details?: string) => void,
  onStartupActivity?: () => void,
  onScriptSyntaxError?: (error: EngineScriptError) => void,
  mameCurrentCore = false,
  onStateLoadLog?: (line: string) => void,
): { lines: string[] } {
  const lines: string[] = []
  const push = (level: string, text: string, error?: unknown, context = '') => {
    try { onStateLoadLog?.(text) } catch { /* 读档提示不能打断核心日志。 */ }
    const line = `[${level}] ${text}`.slice(0, 500)
    lines.push(line)
    if (lines.length > LOG_LIMIT) lines.shift()
    // 同一行也进启动诊断包（失败 / 超时时随漏斗上报，后台「错误诊断」页可看）
    diagLog('ejs', level === 'error' || level === 'warn' ? level : 'log', text)
    const low = text.toLowerCase()
    // WASM 主循环的异常发生在 EJS_onGameStart 之后；普通 FATAL 表在这时会被忽略。
    // 只对接入了有界恢复的核心（当前 NDS / GBA）确定陷阱另开通道，普通游戏日志不能触发重开。
    // ⚠️ 开局阶段的陷阱（retro_load_game 里 trap）被引擎 catch 后是 `console.warn('Failed to start game', e)`，
    // 不是 error 级。warn 只认**真正的 RuntimeError 对象**（error 参数），核心 stderr 打出的文字不算。
    const trap = level === 'error'
      ? isWasmRuntimeCrash(text, error)
      : level === 'warn' && error !== undefined && isWasmRuntimeCrash('', error)
    if (trap && onCoreCrash) {
      const details = error && typeof error === 'object' && typeof (error as { stack?: unknown }).stack === 'string'
        ? (error as { stack: string }).stack.slice(0, 1600)
        : undefined
      onCoreCrash(error !== undefined ? safeStr(error) : text.trim() || 'RuntimeError: unreachable', details)
    }
    /*
      内存不足也按致命处理：2026-11-12 2GB 安卓平板《太鼓达人 2》（mame-current，172MB ROM + CHD），
      解 35MB 核心的 7z Worker 报「DataCloneError … out of memory」后引擎永远停在「下载游戏核心」，
      直到 120 秒看门狗判超时。错误级才算（核心 stdout 里偶尔也会出现这几个词）。
    */
    const mameArchiveAbort = mameCurrentCore && level === 'error' && isMameArchiveWorkerAbortText(`${text}\n${context}`)
    if (level !== 'log' && (FATAL_PHRASES.some((h) => low.includes(h)) || (level === 'error' && isOutOfMemoryText(text)) || mameArchiveAbort)) {
      onFatal((mameArchiveAbort ? `${text}\n${context}` : text).trim())
    }
  }

  /**
   * ⚠️ `log` 也要接，但**只进缓冲区、不参与 FATAL 判定**（上面那句 `level !== 'log'` 守着）。
   *
   * 引擎自己的 `startGameError()` 是用 `console.log` 打的，核心的 stdout 也走这一路 ——
   * 不接的话 `engineLog()` 里连「引擎当时到底说了什么」都没有，排查街机起不来只能靠猜。
   */
  const c = win.console as Console | undefined
  // 三个原生方法先全部拿到手：例行行要转给原生 log，调已经包过的 c.log 会把同一行再记一遍
  const natives = { error: c?.error, warn: c?.warn, log: c?.log }
  for (const level of ['error', 'warn', 'log'] as const) {
    const native = natives[level]
    if (typeof native !== 'function' || !c) continue
    c[level] = (...args: unknown[]) => {
      let forward = native
      try {
        const text = args.map((a) => (typeof a === 'string' ? a : safeStr(a))).join(' ')
        const stack = mameCurrentCore
          ? args.map((a) => a && typeof a === 'object' ? (a as { stack?: unknown }).stack : undefined).find((value): value is string => typeof value === 'string')
          : undefined
        push(level, text, args.find((a) => isNdsWasmCrash('', a)), stack)
        // 街机核心启动时会连续输出 RetroArch / WebGL 初始化日志；这段没有网络或状态文案变化，
        // 但仍是引擎活着的证据。只让已知常规行刷新启动看门狗，避免普通噪声掩盖真正卡死。
        if (isRoutineCoreLine(text)) onStartupActivity?.()
        // 只改交给浏览器控制台的级别；上面的诊断缓冲与 FATAL 判定照旧按 warn 收
        if (level === 'warn' && typeof natives.log === 'function' && isRoutineCoreLine(text) &&
          !FATAL_PHRASES.some((h) => text.toLowerCase().includes(h))) {
          forward = natives.log
        }
      } catch {
        /* 记日志本身不能把游戏搞挂 */
      }
      forward.apply(c, args as [])
    }
  }
  win.addEventListener('error', (e) => {
    const event = e as ErrorEvent
    const stack = mameCurrentCore && event.error && typeof event.error === 'object'
      ? (event.error as { stack?: unknown }).stack
      : undefined
    const context = [mameCurrentCore ? event.filename : '', typeof stack === 'string' ? stack : ''].filter(Boolean).join('\n')
    push('error', event.message || 'script error', event.error, context)
    // 本站引擎脚本解析失败：整份没执行，不会再有进展；不等 120 秒看门狗（engineScriptErrors.ts，诊断包 #1331 / #1334 / #1343）
    const scriptError = onScriptSyntaxError ? engineScriptSyntaxError(event, window.location.origin) : null
    if (scriptError) onScriptSyntaxError?.(scriptError)
  })
  win.addEventListener('unhandledrejection', (e) => {
    const r = (e as PromiseRejectionEvent).reason
    /*
      RetroArch 胶水（PlatformEmscriptenDoSetWakeLock）把 navigator.wakeLock.request() 的 Promise
      存起来却从不 catch：低电量模式、浏览器拒绝或权限策略不允许时，每局都多一条
      「Uncaught (in promise) NotAllowedError」。屏幕常亮由外层播放器自己申请并静默降级，
      这条拒绝没有任何后果，别让它进错误日志、也别干扰真正的故障排查。
    */
    // 鸭子类型：DOMException 来自 iframe 的 realm，外层的 instanceof Error 永远为假。
    const rejected = r && typeof r === 'object' ? r as { name?: unknown; message?: unknown } : null
    if (rejected?.name === 'NotAllowedError' && /wake ?lock/i.test(String(rejected.message ?? ''))) {
      e.preventDefault()
      return
    }
    push('error', r instanceof Error ? `${r.name}: ${r.message}` : safeStr(r), r)
  })
  return { lines }
}

/**
 * 把信令服务端的拒绝原因（server/src/netplay.js 里 ack 的那些字符串）翻成玩家能做点什么的话。
 * final = 重试同一个房间不会有结果（房间没了、满员、密码错、单人游戏），播放器不要自动重试。
 */
export function netplayRejection(reason: string): { message: string; final: boolean } {
  const rt = getT().runtime
  const r = reason.trim().toLowerCase()
  if (r === 'room not found' || r.startsWith('room belongs to another')) return { message: rt.netplayRoomGone, final: true }
  if (r === 'room is full') return { message: rt.netplayRoomFull, final: true }
  if (r === 'game does not support multiplayer') return { message: rt.netplayNoMultiplayer, final: true }
  if (r === 'wrong password') return { message: rt.netplayWrongPassword, final: true }
  return { message: fmt(rt.netplayRoomRejected, { reason: reason.trim().slice(0, 80) }), final: false }
}

/**
 * 核心建不出 WebGL 上下文时的说法。RetroArch 胶水 `GL.makeContextCurrent` 拿到的上下文是 undefined，
 * 下一句读 `.GLctx` 抛 TypeError —— 2026-11-11 美国 Linux Chrome 156《魂斗罗》开局 0.4 秒就报，
 * 播放器原地重试、再换三种语言的 ROM，一共试了 5 遍，每遍都一样：浏览器关了硬件加速 / WebGL。
 */
export function isWebglUnavailableText(text: string): boolean {
  // GLctx 只出现在 Emscripten 的 GL 胶水里；三家措辞：Chrome「(reading 'GLctx')」、
  // Firefox「can't access property "GLctx", e is undefined」、Safari「evaluating 'GL.currentContext.GLctx'」
  return /\bGLctx\b|webgl (?:is )?not supported|could not create (?:a )?webgl context|failed to create webgl context/i.test(text)
}

export { canCreateWebgl }

/**
 * 引擎的 `startGameError(localization("Outdated graphics driver"))`：核心要 WebGL2 而浏览器没有，
 * 或者没 WebGL2 时核心下载失败。和 ROM 无关，换语言版本、原地重试都是同一个结果。
 * 站点用到的语言包里只有 zh / fr / es 翻了这句，de / it / ja 回落英文。
 */
export function isOutdatedGraphicsDriverText(text: string): boolean {
  return /outdated graphics driver|显卡驱动已过时|pilote graphique obsolète|controlador de gráficos obsoleto/i.test(text)
}

/**
 * 核心 stderr 里的例行输出：交给浏览器控制台时降成普通 `console.log`。
 *
 * `scripts/patch-emulatorjs.mjs` 把 printErr 改成了无条件 `console.warn`（FATAL 判定要靠它拿到核心原文），
 * 副作用是 RetroArch 每局两百来行 `[INFO]` 全成了黄色警告、每行再挂一整串调用栈。
 * 2026-11-18《西游释厄传 Super》（olds，FBNeo）玩家把整页控制台当成报错发来，游戏其实已经正常开机。
 *
 * 降级只影响浏览器控制台：`installErrorTap` 的诊断缓冲、engineLog、FATAL 判定照旧按 warn 收。
 * 例外清单只放网页版 RetroArch 每局都会打、和游戏能不能跑无关的几句（那局正常开机时全部出现）；
 * 核心自己的 `[libretro WARN]` / `[libretro ERROR]` 不在里面，照样是警告。
 */
export function isRoutineCoreLine(text: string): boolean {
  if (/^\s*\[(?:libretro )?(?:INFO|DEBUG)\]/.test(text)) return true
  const low = text.toLowerCase()
  return [
    'cannot push null or empty core path into the playlist',
    'shader not supported, falling back to stock glsl',
    '[emscripten]: could not get screen dimensions',
    'gles implementation does not have bgra8888 extension',
    '[gl]: 32-bit path will require conversion',
    'stock glsl shaders will be used',
  ].some((line) => low.includes(line))
}

/** 浏览器分配不出 WASM / ArrayBuffer 内存时各家的说法 */
export function isOutOfMemoryText(text: string): boolean {
  return /out of memory|could not allocate memory|cannot allocate wasm memory|array buffer allocation failed|webassembly\.memory\(\): could not/i.test(text)
}

/** 诊断日志只写主机名，不写 ROM 路径（诊断包里 ROM 名本来也会被抹掉） */
function safeHost(url: string): string {
  try { return new URL(url).host } catch { return '?' }
}

function safeStr(v: unknown): string {
  /*
    ⚠️ 不能用 `instanceof Error`：引擎跑在 iframe 里，它抛的 Error / RuntimeError / RangeError 属于
    另一个 realm，instanceof 恒为 false，下面的 JSON.stringify 又只认自有可枚举属性 ——
    以前所有引擎异常都被记成「Failed to start game {}」，真正的原因（内存不足、WASM 陷阱……）一个字都没留下。
  */
  if (v && typeof v === 'object' && typeof (v as { message?: unknown }).message === 'string') {
    const { name, message, status } = v as { name?: unknown; message: string; status?: unknown }
    const label = typeof name === 'string' && name ? `${name}: ${message}` : message
    // Emscripten 的 ExitStatus 带退出码，核心 retro_load_game 失败时就是它
    return typeof status === 'number' ? `${label} (status ${status})` : label
  }
  try {
    return typeof v === 'object' ? JSON.stringify(v) : String(v)
  } catch {
    return String(v)
  }
}

/** 只保留短栈供启动诊断定位 WASM trap；不把任意对象序列化进日志。 */
function wasmCrashStack(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  const stack = (error as { stack?: unknown }).stack
  return typeof stack === 'string' ? stack.slice(0, 1600) : undefined
}

/**
 * 包一层 iframe 里的 XMLHttpRequest —— EmulatorJS 的下载全走它（见 emulator.js 的
 * downloadFile），所以这一层能同时干三件事：报进度、逮住下载失败、给卡死检测拍心跳。
 *
 * ── 为什么要报进度 ──
 *
 * 它自己**是**有真实百分比的，但只往 iframe 里的 .ejs_loading_text 写一行字
 * （「下载游戏数据 16%」），既没有事件也没有回调。而播放器的加载遮罩是块不透明黑底，
 * 正好把那行字盖住 —— 于是两头不讨好：遮罩在，玩家看着一根永远转不完的不确定条；
 * 遮罩撤早了，露出来的就是引擎自己那行文字（GBA 上看到的就是这个）。
 * 包一层 XHR 就能拿到 loaded / total，再按 URL 分辨这一趟在下什么，
 * 不改它一行代码，也不依赖它的任何文案。
 *
 * ── 为什么要逮失败 ──
 * EmulatorJS 接不住 4xx / 5xx：downloadFile 遇到它们回调的是数字 -1，而
 * downloadRom / downloadGameFile 拿到 -1 之后直接读 `res.headers["content-length"]`，
 * 抛 TypeError；这个异常发生在 `new Promise(async …)` 的执行体里，被 promise 吞掉，
 * 于是那个 promise **永远不 resolve**：不报错、不重试，downloadFiles() 的 await 就此卡住，
 * startGame() 再也不会被调用。表现就是加载遮罩一直挂着、进度条停在某个数字上不动。
 *
 * ⚠️ 只在开局前上报：netplay 的 socket.io 走 XHR 轮询，一秒好几趟，
 *    开局之后还接着报只会让播放器白白重渲染。
 */
function installNetTap(
  win: Window & Record<string, unknown>,
  ctx: {
    gameUrl: string
    biosUrl?: string
    live: () => boolean
    onProgress?: (p: LoadProgress) => void
    onRomLoadStart?: MountOptions['onRomLoadStart']
    onRomNetworkStage?: MountOptions['onRomNetworkStage']
    onCoreLoadEvent?: MountOptions['onCoreLoadEvent']
    /** 有任何网络动静就拍一下，卡死检测靠它判断「引擎还有没有在动」 */
    onBeat: () => void
    /** 引擎内置下载器的 XHR 失速重试也要随这一局销毁，不能继续占网和内存。 */
    signal: AbortSignal
    /** 开不了局的 ROM / BIOS / 核心请求失败（HTTP 响应或网络请求被拒绝） */
    onFailed: (status: number, url: string, phase: LoadPhase, detail?: string, failureKind?: 'network' | 'content') => void
  },
) {
  const emit = throttleProgress(ctx.onProgress)
  const URL_KEY = '__8bitgoUrl'
  let romNetworkStarted = false
  let romNetworkFirstByteReported = false
  let romNetworkCompleteReported = false
  const isHttpRequest = (url: string) => {
    return isHttpEmulatorJsRequest(url, [win.document.baseURI, ctx.gameUrl])
  }
  const reportRomNetworkStage = (url: string, stage: 'start' | 'first-byte' | 'complete', responseUrl = url, cache?: ReturnType<typeof romCacheStatusFromHeaders>) => {
    if (!ctx.live() || emulatorJsDownloadPhase(url, ctx.gameUrl) !== 'rom' || !isHttpRequest(url)) return
    if (stage === 'start') {
      if (romNetworkStarted) return
      romNetworkStarted = true
    } else if (stage === 'first-byte') {
      if (romNetworkFirstByteReported) return
      romNetworkFirstByteReported = true
    } else {
      if (romNetworkCompleteReported) return
      romNetworkCompleteReported = true
    }
    try { ctx.onRomNetworkStage?.(stage, stage === 'complete' ? classifyRomRoute(responseUrl) : undefined, cache) }
    catch { /* 观测回调不能改变 ROM 下载结果 */ }
  }
  const integrityTasks = new Map<string, ReturnType<typeof fetchRomIntegrityManifest>>()
  const startIntegrityTask = (url: string) => {
    const key = romIntegrityKey(url)
    if (!key) return undefined
    const old = integrityTasks.get(key)
    if (old) return old
    const task = fetchRomIntegrityManifest(url)
    task.catch(() => {})
    integrityTasks.set(key, task)
    return task
  }
  /**
   * 这一趟是不是「没有它就开不了局」。
   *
   * ROM、BIOS 与核心都认。核心以前被刻意放行给官方 CDN 兜底，但本站自建引擎的回落地址
   * 是已验证不兼容的 4.3.0-pre：不但救不回来，还会多下一个大核心并把坏结果写进 IndexedDB。
   * socket.io 之类仍不算致命，断了不影响单机。
   */
  const critical = (url: string): boolean =>
    isCriticalEmulatorJsDownload(url, ctx.gameUrl, ctx.biosUrl)
  const describeFetchFailure = (failure: unknown): string => {
    const value = failure && typeof failure === 'object'
      ? failure as { name?: unknown; message?: unknown; status?: unknown }
      : null
    const status = Number(value?.status)
    if (Number.isFinite(status) && status > 0) return `HTTP ${status}`
    const name = typeof value?.name === 'string' && value.name ? `${value.name}: ` : ''
    // 浏览器异常可能把签名地址带进 message；诊断保留错误原因但剥掉 URL 和长文本。
    const message = String(value?.message ?? failure ?? '未知错误')
      .replace(/https?:\/\/[^\s)'"<>]+/gi, '[URL]')
      .replace(/\s+/g, ' ')
      .slice(0, 120)
    return `${name}${message}`
  }

  /** 按 URL 认这一趟在下什么。认不出来的（socket.io 之类）一律算配套资源 */
  const phaseOf = (url: string): LoadPhase => emulatorJsDownloadPhase(url, ctx.gameUrl)

  /* ---------------- fetch（引擎真正在用的那条） ---------------- */

  /**
   * ⚠️ **主路必须包 fetch，不能只包 XHR。**
   *
   * 这整个探针本来只包了 `XMLHttpRequest.prototype`，而自建的 `emulator.min.js` 里
   * `XMLHttpRequest` 只出现 4 次、**全部属于内嵌的 socket.io（engine.io polling）**；
   * 引擎自己的 `downloadFile` 和 `loader.js` 早就改用 `fetch` 了。也就是说核心、
   * `*-wasm.data`、ROM、BIOS **没有一趟走 XHR**，下面那段 XHR 代码线上一次都不会执行。
   *
   * 三个后果（都实测得出来）：
   *   · `onFailed` / `critical()` 是死代码。BIOS 的 objectKey 配错 → 引擎自己 catch 成
   *     `startGameError("Network Error")` 且那个 promise **永不 resolve** ——
   *     玩家看到「引擎报错：Network Error」，管理员分不清是断网、没绑 BIOS 还是 key 打错。
   *   · 卡死检测失去唯一的网络心跳，只剩 `.ejs_loading_text` 的文案变化；而那行字
   *     **只有响应带 Content-Length 时才逐帧更新**（静态层用 chunked / 动态 gzip 就没有），
   *     于是核心明明在正常下载，30 秒后却报「加载在 Download Game Core 这一步停住了」。
   *   · 街机后半程（核心 8~40MB）没有任何真实进度，条子靠合成计时器爬到 99% 然后钉死。
   *
   * 实现上用 `TransformStream` 直通计数，**不用 `tee()`** —— tee 出来的两路读速不一致时
   * 快的那路会把数据缓冲在内存里，而这里下的正是几十上百 MB 的东西。
   */
  const origFetch = win.fetch as typeof fetch | undefined
  /** 引擎先 abort 主线路、再收到备用响应时，后续正文救援不能把那次超时当成用户取消。 */
  const recoveredAfterEngineTimeout = new WeakSet<Response>()
  /** HTTP 备用线路耗尽后仍把原响应交给下游截错；用弱映射保留逐线路结果，避免提前报两次。 */
  const failedRouteResponseDetails = new WeakMap<Response, string>()
  // 引擎的 XHR 重取绕过 fetch 拦截器；把受信任备用地址和同一套限时 / 取消逻辑接回去。
  Object.defineProperty(win, '__8bgRomXhrFallback', {
    configurable: true,
    value: (
      url: string,
      alternateUrls: string[],
      headers: HeadersInit | undefined,
      minBytes: number,
      expectedBytes: number,
      encoded: boolean,
      reportProgress: ((phase: string, ratio: number, loaded: number, total: number) => void) | null,
      preferAlternate: boolean,
    ) => downloadEjsRomWithXhrFallback({
      url,
      alternateUrls,
      headers,
      minBytes,
      expectedBytes,
      encoded,
      preferAlternate,
      signal: ctx.signal,
      isLive: ctx.live,
      document: win.document,
      xhrFactory: () => new (win as unknown as { XMLHttpRequest: typeof XMLHttpRequest }).XMLHttpRequest(),
      onProgress: (loaded, total) => reportProgress?.('downloading', total > 0 ? Math.min(99, Math.floor(loaded / total * 100)) : 0, loaded, total),
      onRouteFailure: (route, reason) => {
        try { recordRomRouteFailure(route, reason) } catch { /* 记分失败不能中断开局 */ }
      },
      onRouteTransfer: (route, bytes, elapsedMs) => {
        try { recordRomRouteTransfer(route, bytes, elapsedMs) } catch { /* 同上 */ }
      },
      onRouteChange: (route) => diagLog('adapter', 'warn', `[download] EmulatorJS XHR 失速重取改走 ${safeHost(route)}`),
    }),
  })
  /**
   * 小卡带（NES / GB / GBA）与 BIOS 由引擎直取，旧逻辑一条线路连接失败就整局失败，播放器原地重试三次都打同一个域名。
   * 2026-11-30～12-01 香港 iOS（rom.8bitgo.com，Load failed）与澳洲 Edge（cn-assets，Failed to fetch）各连失败数次，
   * 2026-12-07 中国大陆 GBA / 街机现场又显示引擎自己的 30 秒无响应头超时会 abort fetch。网络断开、开局期间的这类超时、
   * 以及 408 / 425 / 429 / 5xx 都按 alternateRomUrls 换同一对象；
   * 404 等 4xx 仍不换：那是对象本身的结论。路径与 romv 相同，SHA-256 清单按路径取，校验照旧。
   */
  const romFailoverUrls = (url: string, init: RequestInit | undefined, failure: unknown): string[] => {
    const method = (init?.method || 'GET').toUpperCase()
    const retryable = isRetryableRomFetchFailure(failure, {
      signalAborted: Boolean(init?.signal?.aborted),
      live: ctx.live(),
      method,
      hasBody: Boolean(init?.body),
      critical: critical(url),
      http: isHttpRequest(url),
    })
    if (!retryable) return []
    let absolute: string
    try { absolute = new URL(url, win.document.baseURI).href } catch { return [] }
    const failureName = (failure as { name?: unknown } | null)?.name
    const status = Number((failure as { status?: unknown } | null)?.status)
    const failureKind = status === 408 || status === 425 || status === 429 || status >= 500 ? 'server' : failureName === 'AbortError' || failureName === 'TimeoutError' ? 'timeout' : 'network'
    try { recordRomRouteFailure(absolute, failureKind) } catch { /* 记分板只影响后续排序 */ }
    return rankRomRoutes(alternateRomUrls(absolute))
  }
  const fetchRomFailover = async (url: string, candidates: string[], init: RequestInit | undefined, firstError: unknown): Promise<Response> => {
    let lastError = firstError
    let primaryUrl = url
    try { primaryUrl = new URL(url, win.document.baseURI).href } catch { /* 诊断仍保留传入地址 */ }
    const attempts: RomRouteDiagnostic[] = []
    const firstStatus = Number((firstError as { status?: unknown } | null)?.status)
    attempts.push(firstStatus ? { url: primaryUrl, status: firstStatus } : { url: primaryUrl, error: firstError })
    const firstName = (firstError as { name?: unknown } | null)?.name
    const recoveringEngineTimeout = (firstName === 'AbortError' || firstName === 'TimeoutError') && Boolean(init?.signal?.aborted) && ctx.live()
    const firstFailureText = firstStatus === 408 || firstStatus === 425 || firstStatus === 429 || firstStatus >= 500
      ? `HTTP ${firstStatus}`
      : firstName === 'AbortError' || firstName === 'TimeoutError'
        ? '当前线路等待响应头超时'
        : '网络连接失败'
    for (const candidate of candidates) {
      if (!ctx.live()) break
      try {
        const res = await fetchRomRouteAttempt(
          (target, requestInit) => origFetch!.call(win, target, requestInit),
          candidate,
          init,
          () => ctx.live(),
        )
        if (res.status >= 400) {
          attempts.push({ url: res.url || candidate, status: res.status, note: '备用线路返回错误' })
          void res.body?.cancel().catch(() => {})
          if (res.status === 408 || res.status === 425 || res.status === 429 || res.status >= 500) {
            try { recordRomRouteFailure(candidate, 'server') } catch { /* 线路分数不能影响开局 */ }
          }
          lastError = Object.assign(new TypeError(`备用线路 HTTP ${res.status}`), { status: res.status })
          continue
        }
        attempts.push({ url: res.url || candidate, status: res.status, note: '备用线路请求成功' })
        if (init?.signal?.aborted && ctx.live()) recoveredAfterEngineTimeout.add(res)
        diagLog('adapter', 'warn', `[download] ${safeHost(primaryUrl)} ${firstFailureText}，引擎直取改走 ${safeHost(candidate)}`)
        return res
      } catch (error) {
        lastError = error
        attempts.push({ url: candidate, error })
        const name = (error as { name?: unknown } | null)?.name
        if (!ctx.live() || !['TypeError', 'AbortError', 'TimeoutError'].includes(String(name))) break
        // 新的超时 signal 已和原请求分离；若原请求在一次普通 TypeError / HTTP 故障后才被取消，
        // 那是调用方停止了这局，不能顺势再开下一条线路。只有引擎自己先超时才继续恢复。
        if (init?.signal?.aborted && !recoveringEngineTimeout) break
        try { recordRomRouteFailure(candidate, name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network') } catch { /* 同上 */ }
      }
    }
    const diagnostic = formatRomRouteDiagnostics(attempts)
    throw Object.assign(new Error(diagnostic), { name: 'RomRouteFailure', cause: lastError, routeDiagnostics: diagnostic })
  }
  /**
   * 引擎直取会把瞬时 HTTP 错误当作最终响应，而不是抛异常；换线耗尽时保留原响应并先报出各线路结果。
   */
  const fetchRomWithFailover = async (
    input: RequestInfo | URL,
    url: string,
    init: RequestInit | undefined,
    coreDataKey: string | null,
  ): Promise<Response> => {
    let res: Response
    try {
      res = await origFetch!.call(win, input as RequestInfo, init)
    } catch (error) {
      const candidates = ctx.live() && !coreDataKey ? romFailoverUrls(url, init, error) : []
      if (!candidates.length) {
        // 引擎会把 fetch rejection 压成笼统的 Network Error；在它接手前保留真实主机与失败类型。
        if (critical(url) && ctx.live()) {
          const routeUrl = (() => { try { return new URL(url, win.document.baseURI).href } catch { return url } })()
          ctx.onFailed(0, url, phaseOf(url), formatRomRouteDiagnostics([{ url: routeUrl, error }]), 'network')
        }
        throw error
      }
      try {
        return await fetchRomFailover(url, candidates, init, error)
      } catch (retryError) {
        const detail = safeStr(retryError)
        diagLog('adapter', 'error', `[download] ROM 全线路失败：${detail}`)
        if (critical(url) && ctx.live()) ctx.onFailed(0, url, phaseOf(url), detail, 'network')
        throw retryError
      }
    }

    if (!isRetryableRomFetchFailure(res, {
      signalAborted: Boolean(init?.signal?.aborted),
      live: ctx.live(),
      method: (init?.method || 'GET').toUpperCase(),
      hasBody: Boolean(init?.body),
      critical: critical(url),
      http: isHttpRequest(url),
    })) return res
    const candidates = ctx.live() && !coreDataKey ? romFailoverUrls(url, init, res) : []
    if (!candidates.length) return res
    try {
      const fallback = await fetchRomFailover(url, candidates, init, res)
      try { void res.body?.cancel().catch(() => {}) } catch { /* 错误响应若不能取消，也不能丢掉已经拿到的有效备用响应 */ }
      return fallback
    } catch (error) {
      const detail = safeStr(error)
      diagLog('adapter', 'error', `[download] ROM 全线路失败：${detail}`)
      failedRouteResponseDetails.set(res, detail)
      return res
    }
  }
  const W = win as unknown as {
    Response?: typeof Response
    TransformStream?: typeof TransformStream
  }
  /**
   * 正文持续滴流时，从同一对象的另一条线路用 Range 接着下（见 slowBodyRescue.ts，2026-11-30《拳皇 2003》neogeo.zip 23KB/s）。
   * 引擎直取的 ROM / BIOS 正文中断时优先用 Range 接续；接续不了也把线路和状态报告给玩家。
   */
  const withSlowBodyRescue = (
    url: string,
    res: Response,
    init: RequestInit | undefined,
    engineTimeoutRecovered = false,
    integrityTask?: ReturnType<typeof fetchRomIntegrityManifest>,
  ): Response => {
    if (!res.body || res.status !== 200 || !critical(url) || !isHttpRequest(url)) return res
    if ((init?.method || 'GET').toUpperCase() !== 'GET' || init?.body) return res
    const requestHeaders = new Headers(init?.headers ?? undefined)
    if (requestHeaders.has('range')) return res
    const contentEncoded = Boolean(res.headers.get('content-encoding'))
    const contentLength = Number(res.headers.get('content-length') || 0)
    const total = !contentEncoded && Number.isSafeInteger(contentLength) && contentLength > 0 ? contentLength : 0
    let absolute: string
    try { absolute = new URL(res.url || url, win.document.baseURI).href } catch { return res }
    const candidates = !contentEncoded ? rankRomRoutes(alternateRomUrls(absolute)) : []
    const ReadableStreamCtor = (win as unknown as { ReadableStream?: typeof ReadableStream }).ReadableStream
    if (typeof ReadableStreamCtor !== 'function') return res
    const routeAttempts: RomRouteDiagnostic[] = [{ url: absolute, status: res.status, note: '正文传输中' }]
    let switchedRoute = ''
    const body = rescueSlowBody(res.body, {
      total,
      etag: res.headers.get('etag'),
      expected: integrityTask ? async () => {
        const manifest = await integrityTask
        return manifest ? { total: manifest.size, etag: manifest.etag } : undefined
      } : undefined,
      ReadableStreamCtor,
      onSlow: (loaded, elapsedMs) => {
        try {
          if (loaded >= ROUTE_MIN_SAMPLE_BYTES) recordRomRouteTransfer(absolute, loaded, elapsedMs)
          else recordRomRouteFailure(absolute, 'stall')
        } catch { /* 记分板只影响后续排序 */ }
      },
      onReadFailure: (error, loaded) => {
        const reason = String((error as { message?: unknown } | null)?.message ?? '')
        try { recordRomRouteFailure(absolute, /截断|stall/i.test(reason) ? 'stall' : 'network') } catch { /* 记分板只影响后续排序 */ }
        routeAttempts[0] = { url: absolute, status: res.status, note: `正文中断，已收 ${loaded}${total > 0 ? ` / ${total}` : ''} 字节` }
      },
      onSwitch: (offset, elapsedMs, reason) => {
        const cause = reason === 'slow' ? `${Math.round(elapsedMs / 1000)} 秒仅收到 ${offset} 字节` : reason === 'truncated' ? `正文提前结束（${offset} / ${total} 字节）` : `正文读流失败（已收 ${offset} 字节）`
        diagLog('adapter', 'warn', `[download] ${safeHost(absolute)} ${cause}，已从 ${safeHost(switchedRoute)} 接续`)
      },
      onUnrecovered: (error, loaded, expected) => {
        if (!ctx.live() || (init?.signal?.aborted && !engineTimeoutRecovered)) return
        const errorName = String((error as { name?: unknown } | null)?.name ?? '')
        const failureLabel = errorName === 'TimeoutError' || errorName === 'AbortError' ? '正文读取超时' : errorName === 'TypeError' ? '正文网络读取失败' : '正文读取失败'
        const detail = `${formatRomRouteDiagnostics(routeAttempts)}；已收 ${loaded}${expected > 0 ? ` / ${expected}` : ''} 字节；${failureLabel}`
        diagLog('adapter', 'error', `[download] ROM 正文所有线路均失败：${detail}`)
        ctx.onFailed(0, absolute, phaseOf(url), detail, 'network')
      },
      openAlternate: async (offset, signal, expected) => {
        for (const candidate of candidates) {
          if (!ctx.live() || signal.aborted || (init?.signal?.aborted && !engineTimeoutRecovered)) return null
          const controller = new AbortController()
          const stop = () => controller.abort()
          if (signal.aborted || (!engineTimeoutRecovered && init?.signal?.aborted)) controller.abort()
          else {
            signal.addEventListener('abort', stop, { once: true })
            if (!engineTimeoutRecovered) init?.signal?.addEventListener('abort', stop, { once: true })
          }
          const cleanup = () => {
            // 取消 / 读完整条合成流时同时停掉当前 Range 请求，避免播放器已离开仍在后台拉下一段。
            controller.abort()
            signal.removeEventListener('abort', stop)
            if (!engineTimeoutRecovered) init?.signal?.removeEventListener('abort', stop)
          }
          let linked = false
          try {
            const knownTotal = expected?.total ?? total
            const knownEtag = expected?.etag ?? res.headers.get('etag')
            const fetchRange = async (start: number, end: number, rangeEtag = knownEtag) => {
              const timer = setTimeout(stop, 6_000)
              try {
                const headers = knownTotal > 0
                  ? { Range: `bytes=${start}-${end}`, ...(rangeEtag ? { 'If-Range': rangeEtag } : {}) }
                  : undefined
                const response = await origFetch!.call(win, candidate, {
                  cache: init?.cache,
                  credentials: init?.credentials,
                  mode: init?.mode,
                  headers,
                  signal: controller.signal,
                })
                const note = knownTotal > 0 ? `Range ${start}-${end}` : '整份替代'
                routeAttempts.push({ url: candidate, status: response.status, note })
                if (response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500) {
                  try { recordRomRouteFailure(candidate, 'server') } catch { /* 记分板只影响后续排序 */ }
                }
                return response
              } catch (error) {
                routeAttempts.push({ url: candidate, error, note: knownTotal > 0 ? `Range ${start}-${end}` : '整份替代' })
                throw error
              } finally {
                // 每段只给响应头设时限；正文时限和取消由流消费者管理。
                clearTimeout(timer)
              }
            }

            const firstEnd = knownTotal > 0
              ? Math.min(knownTotal - 1, offset + ROM_RANGE_MAX_BYTES - 1)
              : 0
            const response = await fetchRange(offset, firstEnd)
            if (knownTotal > 0 && response.status !== 206) {
              void response.body?.cancel().catch(() => {})
              continue
            }
            const stitched = knownTotal > 0
              ? streamRomRangeContinuation(
                response,
                offset,
                knownTotal,
                knownEtag,
                fetchRange,
                ReadableStreamCtor,
                W.Response!,
              )
              : response
            // 只把超时用于等每段响应头；玩家离页或本局取消的信号继续绑定到整条备用正文读完。
            const alt = keepAbortLinkedUntilBodySettles(stitched, cleanup, ReadableStreamCtor, W.Response!)
            linked = true
            const matches = knownTotal > 0
              ? isMatchingContinuation(alt, offset, knownTotal, knownEtag)
              : offset === 0 && isMatchingFullReplacement(alt, knownEtag)
            if (matches) {
              switchedRoute = candidate
              return alt
            }
            routeAttempts.push({ url: candidate, status: alt.status, note: alt.status === 206 ? 'Content-Range / ETag 不匹配' : 'Range 接续要求 HTTP 206' })
            void alt.body?.cancel().catch(() => {})
          } catch (error) {
            routeAttempts.push({ url: candidate, error })
            try { recordRomRouteFailure(candidate, 'network') } catch { /* 同上 */ }
          } finally {
            if (!linked) cleanup()
          }
        }
        return null
      },
    })
    return preserveResponseUrl(new (W.Response!)(body, { status: res.status, statusText: res.statusText, headers: res.headers }), res.url || absolute)
  }

  if (typeof origFetch === 'function' && typeof W.Response === 'function' && typeof W.TransformStream === 'function') {
    win.fetch = async function (input: RequestInfo | URL, init?: RequestInit) {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.href : ((input as Request)?.url ?? String(input))
      const phase = phaseOf(url)
      const coreDataKey = emulatorJsCoreDataKey(url)
      if (coreDataKey && ctx.live()) {
        try { ctx.onCoreLoadEvent?.('start', coreDataKey, emulatorJsCoreRoute(url, win.location.origin, onCnSite())) } catch { /* 观测回调不能中断核心下载 */ }
      }
      if (phase === 'rom' && ctx.live()) ctx.onRomLoadStart?.()
      reportRomNetworkStage(url, 'start')
      let res: Response
      try {
        res = await fetchRomWithFailover(input, url, init, coreDataKey)
      } catch (error) {
        const errorName = (error as { name?: unknown } | null)?.name
        if (ctx.live() && critical(url) && isHttpRequest(url) && !init?.signal?.aborted && errorName !== 'AbortError') {
          // 引擎会吞掉核心 fetch rejection，最后只剩 120 秒看门狗；ROM、BIOS、核心都要立即交给播放器切线重试。
          const rawDetail = describeFetchFailure(error)
          const detail = rawDetail.includes('ROM 请求在所有可用线路均失败')
            ? rawDetail
            : `${classifyRomRoute(url)}: ${rawDetail}；请求没有成功恢复`
          diagLog('adapter', 'error', `[${phase}-fetch] 关键资源请求失败；线路与结果：${detail}`)
          ctx.onFailed(0, url, phase, detail, 'network')
        }
        throw error
      }
      let responseUrl = res.url || url
      if (!res.url && url) {
        // 相对地址按 iframe 文档解析成绝对地址；srcdoc 的 base 是外层游戏页，空串或相对串都会被 XHR 兜底误取成那一页。
        try { responseUrl = new URL(url, win.document.baseURI).href } catch { /* 保留原串 */ }
      }
      if (!ctx.live() || !url) return res
      ctx.onBeat()

      // 4xx / 5xx 必须在这里截住 —— 交给 EmulatorJS 的话它会死锁，见 critical() 的说明
      if (res.status >= 400) {
        if (critical(url)) {
          const networkFailure = res.status === 408 || res.status === 425 || res.status === 429 || res.status >= 500
          const detail = failedRouteResponseDetails.get(res) || formatRomRouteDiagnostics([{ url: responseUrl, status: res.status }])
          ctx.onFailed(res.status, url, phaseOf(url), detail, networkFailure ? 'network' : 'content')
        }
        return res
      }
      const integrityRequired = res.headers.get('X-8BitGo-Integrity-Required') === 'sha256-v1'
      const integrityTask = integrityRequired ? startIntegrityTask(url) : undefined
      if (!coreDataKey) {
        try { res = withSlowBodyRescue(url, res, init, recoveredAfterEngineTimeout.has(res), integrityTask) } catch { /* 包不上就照常读原线路 */ }
      }
      // 先在原始响应流上记首字节；必校验响应会先被校验器完整读取，放在后面的进度流里会误记成“首字节”。
      if (phase === 'rom' && isHttpRequest(url) && res.body) {
        try {
          const body = res.body.pipeThrough(new W.TransformStream!<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
              if (chunk.byteLength > 0) reportRomNetworkStage(url, 'first-byte')
              controller.enqueue(chunk)
            },
          }))
          res = preserveResponseUrl(new W.Response!(body, { status: res.status, statusText: res.statusText, headers: res.headers }), responseUrl)
        } catch {
          // 浏览器无法包裹原始流时，原有 ROM 加载继续；这里只少一条观测样本。
        }
      }
      if (integrityRequired) {
        const requiredIntegrityTask = integrityTask ?? startIntegrityTask(url)
        /*
          校验器要整份读完才把字节交给引擎；读的过程中也要给看门狗心跳、给条子真实进度。
          2026-11-30《拳皇 2003》：neogeo.zip 以 23KB/s 读了两分钟，期间一个进度事件都没有，120 秒看门狗先判了超时。
        */
        if (res.body) {
          try {
            const verifyTotal = Number(res.headers.get('content-length') || 0) || undefined
            let verifyLoaded = 0
            const beating = res.body.pipeThrough(new W.TransformStream!<Uint8Array, Uint8Array>({
              transform(chunk, controller) {
                verifyLoaded += chunk.byteLength
                if (ctx.live()) {
                  ctx.onBeat()
                  const known = verifyTotal !== undefined && verifyLoaded <= verifyTotal ? verifyTotal : undefined
                  emit({ phase, loaded: verifyLoaded, total: known, ratio: known ? Math.min(verifyLoaded / known, 1) : undefined })
                }
                controller.enqueue(chunk)
              },
            }))
            res = preserveResponseUrl(new W.Response!(beating, { status: res.status, statusText: res.statusText, headers: res.headers }), responseUrl)
          } catch {
            // 包不上只少一份进度，校验照常
          }
        }
        try {
          res = await verifyRomResponse(url, res, undefined, requiredIntegrityTask)
          res = preserveResponseUrl(res, responseUrl)
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          console.error('[emulatorjs] ROM / BIOS SHA-256 校验失败，已阻止加载：', url, error)
          if (critical(url)) ctx.onFailed(422, url, phaseOf(url), detail)
          return new (W.Response!)('', { status: 422, statusText: 'Integrity Check Failed' })
        }
      }
      // 没有 body（HEAD、204、opaque）就没什么可数的
      if (!res.body) return res
      /*
        核心 wasm（引擎从 IndexedDB / 7z 解出后包成 blob: 再交给 Emscripten 流式编译）不经过计数管道：
        mame-current 有 242MB，套一层 TransformStream 就是主线程上几千次回调，还让编译拿到的
        不再是原生 Response。它没有任何可报的网络进度（字节早就在本地了）。
      */
      if (/^application\/wasm\b/i.test(res.headers.get('content-type') || '') && /^blob:/i.test(url)) return res

      const len = Number(res.headers.get('content-length') || 0)
      /*
       * 压缩过的响应里 Content-Length 是**压缩后**的大小，而读出来的是解压后的字节，
       * 比例会冲过 100%。冲过就转成不确定态，和 loadProgress.ts 的处理保持一致。
       */
      let total: number | undefined = len > 0 ? len : undefined
      let loaded = 0
      let coreFirstByteReported = false
      try {
        const counting = res.body.pipeThrough(
          new W.TransformStream!<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
              loaded += chunk.byteLength
              if (total !== undefined && loaded > total) total = undefined
              if (ctx.live()) {
                ctx.onBeat()
                if (coreDataKey && !coreFirstByteReported && chunk.byteLength > 0) {
                  coreFirstByteReported = true
                  try { ctx.onCoreLoadEvent?.('first-byte', coreDataKey) } catch { /* 观测回调不能中断核心下载 */ }
                }
                emit({ phase, loaded, total, ratio: total ? Math.min(loaded / total, 1) : undefined })
              }
              controller.enqueue(chunk)
            },
            flush() {
              // 下完这一趟就把条推满，别停在 97% 上等解压
              if (loaded > 0 && ctx.live()) {
                if (coreDataKey) {
                  try { ctx.onCoreLoadEvent?.('complete', coreDataKey) } catch { /* 观测回调不能中断核心下载 */ }
                }
                if (phase === 'rom') reportRomNetworkStage(url, 'complete', responseUrl, romCacheStatusFromHeaders(res.headers))
                emit({ phase, loaded, total: loaded, ratio: 1 }, true)
              }
            },
          }),
        )
        // 必须带回原地址：引擎 XHR 兜底用 response.url 重取，空串会去取当前游戏页 HTML（见 preserveResponseUrl）。
        const response = preserveResponseUrl(new W.Response!(counting, { status: res.status, statusText: res.statusText, headers: res.headers }), responseUrl)
        if (!coreDataKey && critical(url)) {
          const candidates = rankRomRoutes(alternateRomUrls(responseUrl))
          if (candidates.length) {
            try { Object.defineProperty(response, '__8bgFallbackUrls', { configurable: true, value: candidates }) }
            catch { /* 不支持扩展 Response 时仍保留引擎原有 XHR 兜底 */ }
          }
        }
        return response
      } catch {
        // 包不上就原样放行 —— 少一层进度，总好过把下载弄断
        return res
      }
    } as typeof fetch
  }

  /* ---------------- XHR（socket.io 那一路，留着兜底） ---------------- */

  const proto = (win.XMLHttpRequest as typeof XMLHttpRequest | undefined)?.prototype
  if (!proto) return

  const open = proto.open
  proto.open = function (this: Record<string, unknown>, method: string, url: string | URL, ...rest: unknown[]) {
    this[URL_KEY] = String(url)
    return (open as (...a: unknown[]) => unknown).call(this, method, url, ...rest)
  } as XMLHttpRequest['open']

  const send = proto.send
  proto.send = function (this: XMLHttpRequest & Record<string, unknown>, ...args: unknown[]) {
    const url = String(this[URL_KEY] ?? '')
    const phase = phaseOf(url)
    if (phase === 'rom' && ctx.live()) ctx.onRomLoadStart?.()
    reportRomNetworkStage(url, 'start')
    let seen = 0
    this.addEventListener('progress', (e: ProgressEvent) => {
      if (!ctx.live()) return
      ctx.onBeat()
      seen = e.loaded
      if (seen > 0) reportRomNetworkStage(url, 'first-byte')
      /*
       * 响应被 gzip / br 压缩过时，Content-Length 是**压缩后**的大小，而读出来的
       * 是解压后的字节，比例会冲过 100%。与其显示 120%，不如转成不确定态
       * —— 跟 loadProgress.ts 里 fetchWithProgress 的处理保持一致。
       */
      let total = e.lengthComputable && e.total > 0 ? e.total : undefined
      if (total !== undefined && e.loaded > total) total = undefined
      emit({ phase, loaded: e.loaded, total, ratio: total ? Math.min(e.loaded / total, 1) : undefined })
    })
    this.addEventListener('load', () => {
      if (!ctx.live()) return
      ctx.onBeat()
      if (seen > 0 && this.status >= 200 && this.status < 300) {
        reportRomNetworkStage(url, 'complete', this.responseURL || url, romCacheStatusFromHeaders({ get: (name) => this.getResponseHeader(name) }))
      }
      // 4xx / 5xx 必须在这里截住 —— 交给 EmulatorJS 的话它会死锁，见上面的说明
      if (this.status >= 400) {
        if (critical(url)) {
          const networkFailure = this.status === 408 || this.status === 425 || this.status === 429 || this.status >= 500
          const detail = formatRomRouteDiagnostics([{ url, status: this.status }])
          ctx.onFailed(this.status, url, phase, detail, networkFailure ? 'network' : 'content')
        }
        return
      }
      // 下完这一趟就把条推满，别停在 97% 上等解压。
      // 只对真的下过东西的请求补这一帧：比对缓存用的 HEAD 一个字节都没有，
      // 跟着推满的话进度条会先满一下再弹回 0
      if (seen > 0) emit({ phase, loaded: seen, total: seen, ratio: 1 }, true)
    })
    return (send as (...a: unknown[]) => unknown).call(this, ...args)
  } as XMLHttpRequest['send']
}

/**
 * 在 iframe 里包一层 RTCPeerConnection。
 *
 * EmulatorJS 的 netplay 在内部自己建连接，没有对外暴露任何钩子。包一层之后我们能做三件事：
 *   1. 把连接状态报上去，界面上能区分「连接中」和「连不通」
 *   2. 连接失败时自动 restartIce 再试一次（换网、切 Wi-Fi 时很常见）
 *   3. 调发送端参数：优先保帧率、限码率（见 VIDEO_MAX_BITRATE 的说明）
 *
 * 必须在 loader.js 之前装好，否则 netplay 拿到的是原生构造函数。
 */
function instrumentRtc(
  win: Window & Record<string, unknown>,
  onState?: (s: RTCPeerConnectionState) => void,
  /**
   * 这一局的源是不是两块屏拼出来的（NDS）。像素画那一档要按单块屏判，
   * 见 ../videoTuning.ts 的 dualScreen —— 不传的话 NDS 的 256×384 会被当成大源，
   * 访客那边一紧张就把两块屏各缩成 128×96。
   * 从参数进来而不是读闭包：这个函数在模块层，拿不到 mount 的 options。
   */
  dualScreen = false,
) {
  const Native = win.RTCPeerConnection as typeof RTCPeerConnection | undefined
  if (typeof Native !== 'function') return

  /**
   * 按这条轨的**实际画面大小**定编码参数（和直播共用 ../videoTuning.ts）。
   *
   * ⚠️ 原来这里写死 `maintain-framerate` + 固定 2.5Mbps，注释是「宁可糊一点也不要卡」。
   * 那句话对 640×480 的 DOS 成立，对 256×240 的红白机是**反的** ——
   * maintain-framerate 的意思是「扛不住就缩分辨率」，而 256×240 缩一半是 128×120，
   * 访客的屏幕还要放大回去：得到的不是糊一点，是认不出字的马赛克。
   * 现在按源大小分档，小源保分辨率、掉帧率。
   */
  const tuneVideo = (sender: RTCRtpSender, track: MediaStreamTrack) => {
    const { width, height } = sizeOfTrack(track)
    applyTuning(sender, tuningFor({ width, height, fps: VIDEO_MAX_FPS, minBitrate: NETPLAY_MIN_BITRATE, dualScreen }))
  }

  const hostDisconnectRecovery = createEjsHostDisconnectRecovery({
    getNetplay: () => (win.EJS_emulator as EjsEmulator | undefined)?.netplay,
    onRecovered: () => console.info('[netplay] 房主端连接持续 disconnected，已重新发起协商'),
    onRecoveryFailed: (error) => console.warn('[netplay] 房主端断线恢复失败', error),
  })

  const Wrapped = function (this: unknown, config?: RTCConfiguration, ...rest: unknown[]) {
    const pc = new Native(config, ...(rest as []))

    let restarted = false
    pc.addEventListener('connectionstatechange', () => {
      const state = pc.connectionState
      // 状态展示是旁路回调；调用方异常不能中断 ICE 恢复。
      try {
        onState?.(state)
      } catch (error) {
        console.warn('[netplay] 连接状态回调失败', error)
      }
      hostDisconnectRecovery.stateChanged(pc, state)
      // 失败时自动重来一次：换 Wi-Fi、切移动网络之后很常见，
      // 不重试的话画面就永远停在那里，玩家只能自己刷新
      if (pc.connectionState === 'failed' && !restarted) {
        restarted = true
        try {
          pc.restartIce?.()
        } catch {
          /* 不支持就算了 */
        }
      }
      if (pc.connectionState === 'connected') restarted = false
    })

    // 只有房主会主动建通道（引擎里访客走 ondatachannel），守的正是房主这一端
    const nativeCreateDataChannel = pc.createDataChannel.bind(pc)
    pc.createDataChannel = ((label: string, init?: RTCDataChannelInit) => {
      const ch = nativeCreateDataChannel(label, init)
      guardInputChannel(() => (win.EJS_emulator as EjsEmulator | undefined)?.netplay, ch, pc)
      return ch
    }) as typeof pc.createDataChannel

    const nativeAddTrack = pc.addTrack.bind(pc)
    pc.addTrack = (track: MediaStreamTrack, ...streams: MediaStream[]) => {
      /**
       * contentHint 要在**协商之前**设 —— 它影响编码器怎么建起来，设晚了这一路
       * 已经按默认建好了。而 setParameters 相反，要等 sender 协商完才生效。
       * 所以这里分两次：先定 hint，一秒后再写参数。
       */
      if (track.kind === 'video') {
        const { width, height } = sizeOfTrack(track)
        try {
          track.contentHint = tuningFor({ width, height, fps: VIDEO_MAX_FPS, minBitrate: NETPLAY_MIN_BITRATE, dualScreen }).contentHint
        } catch {
          /* 老浏览器没有 contentHint */
        }
      }
      const sender = nativeAddTrack(track, ...streams)
      if (track.kind === 'video') window.setTimeout(() => tuneVideo(sender, track), 1000)
      return sender
    }
    return pc
  } as unknown as typeof RTCPeerConnection

  Wrapped.prototype = Native.prototype
  win.RTCPeerConnection = Wrapped
}

/** 往 iframe 里注入一个脚本，resolve 表示加载完成 */
function injectScript(doc: Document, src: string, timeoutMs?: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const s = doc.createElement('script')
    /*
      ⚠️ 只给**可选的**脚本设超时。
      浏览器要等 TCP 超时（三十几秒起步）才会给静默丢包的地址打 onerror ——
      对 socket.io 这种「挂了也只是联机用不了」的脚本，等那么久等于把开局拖死。
      loader.js 不传这个参数：它慢是因为在下核心，不是因为连不上。
    */
    const timer = timeoutMs
      ? window.setTimeout(() => {
          s.onload = null
          s.onerror = null
          // 超时后必须移除：否则它可能在 loader.js 已经启动后才姗姗来迟，
          // 让本局处于“页面有 io、引擎初始化时却没有 io”的半初始化状态。
          s.remove()
          reject(new Error(`${src} (超时)`))
        }, timeoutMs)
      : 0
    const done = (fn: () => void) => {
      if (timer) window.clearTimeout(timer)
      fn()
    }
    s.src = src
    s.async = false
    s.onload = () => done(resolve)
    s.onerror = () => done(() => reject(new Error(src)))
    doc.head.appendChild(s)
  })
}

/**
 * 从远程地址取出街机核心真正要看的 romset 文件名。
 *
 * FBNeo 不看页面标题，也不看数据库 slug，只看压缩包名：`kof98.zip` 才会选中 kof98
 * 驱动。查询串是对象 ETag（用于换缓存 key），不能跟着进文件名；URL 编码也必须还原，
 * 否则 `%20` 之类会被核心当成名字的一部分。
 */
export function arcadeRomsetName(url: string): string {
  try {
    const pathname = new URL(url, window.location.href).pathname
    const encoded = pathname.split('/').pop() ?? ''
    return decodeURIComponent(encoded)
  } catch {
    return url.split(/[?#]/)[0].split('/').pop() ?? ''
  }
}

class InvalidArcadeArchiveError extends Error {}

async function prepareArcadeArchiveForEngine(
  blob: Blob,
  name: string,
  knownEntries?: readonly ZipFileEntry[],
): Promise<{ blob: Blob; entries: ZipFileEntry[]; name: string }> {
  try {
    const prepared = await prepareArcadeArchive(blob, knownEntries, name)
    return { blob: prepared.blob, entries: prepared.entries, name: prepared.name ?? name }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new InvalidArcadeArchiveError(`${name}：${reason}`)
  }
}

/**
 * 拿包里的 CRC 认一个已知改版包（data/arcadeHacks.ts）。
 *
 * CRC 是白捡的：zip 的中央目录里本来就存着每个成员的 CRC-32，**不用解压**，
 * 二十几 MB 的街机包也是一瞬间的事。
 *
 * 认不出、包坏了、读取抛错都返回 null —— 这一步是锦上添花，
 * 绝不能因为它让本来能跑的游戏跑不起来。
 */
function hackOfEntries(entries: readonly ZipFileEntry[]): ArcadeHack | null {
  try {
    return matchArcadeHack(entries.map((e) => e.crc32))
  } catch {
    return null
  }
}

/**
 * 远程街机 ROM 不能继续把 URL 原样交给 EmulatorJS。
 *
 * 引擎自己的下载缓存曾把中断请求留下的空壳当成完整 ROM；之后 FBNeo 虽然能从文件名
 * 认出 kof98 驱动，却在空壳里找不到任何成员，于是一次报出十几个 missing files。
 * 这里先由站点完整下载并核对 ZIP 的中央目录，成功后再转成 blob:：
 *   - 不完整响应在进入核心前就会被拦住，玩家得到明确错误；
 *   - blob: 分支由我们的 EmulatorJS 补丁使用 EJS_gameName，文件名稳定是 kof98.zip；
 *   - blob: 不会按旧的远程 URL 命中 EmulatorJS-Cache，杜绝半截 ROM 复活。
 */
/**
 * 认指纹、必要时把合成 ROM 补进包，产出交给引擎的 blob 地址。
 *
 * ⚠️ **合成这一步以前只有「玩本地 ROM」那条路接了，入库的游戏这条没接。**
 * 如果 RomData 引用了合成产物，只改包名而不追加产物，核心就会报 missing files。
 * 因此本地和远程 ROM 都必须走同一个处理函数。
 *
 * 两条路现在都走这里，同一张指纹表、同一套合成。
 */
/**
 * Sega Model 2 等只有 MAME 能跑的板子（数据表 mameSetCatalogData，约 80KB，按需加载）。
 *
 * 只有 Sega 式 ROM 名（epr- / mpr- / opr-）的包才去加载数据表：绝大多数街机游戏走 FBNeo，
 * 不能为它们在开局关键路径上多一次请求。数据表取不到就当没认出来 —— 识别是锦上添花，
 * 不能让本来能跑的游戏因此起不来。
 */
async function identifyRuntimeMameCatalogSet(entries: readonly ZipFileEntry[], name: string): Promise<MameCatalogMatch | null> {
  if (!mayContainMameCatalogSet(entries)) return null
  try {
    return pickMameCatalogSetForPlayback(identifyMameCatalogSets(await loadMameSetCatalog(), entries, name))
  } catch (err) {
    console.warn('[arcade] MAME set 目录加载失败，按原文件名继续：', err)
    return null
  }
}

async function arcadeBlobFrom(
  blob: Blob,
  name: string,
  entries: readonly ZipFileEntry[],
): Promise<PreparedArcadeRom> {
  // 旧核心对部分历史包的成员名有要求；按完整目录指纹处理，避免影响其它版本。
  const legacy = await prepareLegacyArcadeArchive(blob, entries, name)
  blob = legacy.blob
  entries = legacy.entries
  const hack = hackOfEntries(entries)
  const mameMedia = identifyKnownMameArcadeMedia(entries, name)
  // FBNeo 索引没有的 Namco System 11/12：按 MAME 源码 CRC 精确认出来，播放器据此纠正核心与包名
  const namcoSet = hack ? null : identifyNamcoMameSet(entries, name)
  const mameCatalogSet = hack || namcoSet ? null : await identifyRuntimeMameCatalogSet(entries, name)
  let output = blob
  if (hack?.derive) {
    // 只有确实需要现场合成的少数改版包才申请整块内存；普通 romset 全程保持 Blob。
    const data = await blob.arrayBuffer()
    // 合成失败不能静默放行 —— 放行的结果是 100% 起不来，而报错会指向完全无关的方向
    const merged = await deriveArcadeHackBytes(data, entries, hack)
    if (merged) {
      // Blob 存储坏掉的浏览器上合成结果也留在内存，不再建一个必然读不出的 Blob
      output = memoryRomOf(blob) || romBlobBrokenNow()
        ? memoryRomBlob([merged as Uint8Array<ArrayBuffer>], 'application/zip')
        : new Blob([merged as BlobPart], { type: 'application/zip' })
      console.info(`[arcade] ${hack.title}：已现场合成 ${hack.derive.outputs.join(' / ')} 并补进包里`)
    }
  }
  return { url: objectUrlForEngine(output), name, hack, mameMedia, namcoSet, mameCatalogSet, blob: output, entries: [...entries] }
}

/**
 * 交给引擎的 blob: 地址。内存 ROM 不是真 Blob、建不了 URL：给一个空占位地址，
 * 引擎取它时由 installBlobFetchShortcut 用内存块回应。
 */
function objectUrlForEngine(blob: Blob): string {
  return URL.createObjectURL(memoryRomOf(blob) ? new Blob([], { type: 'application/octet-stream' }) : blob)
}

/**
 * 在引擎 iframe 里提前 `<link rel=preload as=style>` 引擎样式表。
 *
 * loader.js 用 `<link rel=stylesheet>`（不带 crossorigin）加载 css，这是**带凭据**的 no-cors 请求；
 * 而 warmHttpCache 的 fetch 对跨源地址（大陆走 cn.8bitgo.com）是**不带凭据**的。Firefox 的 HTTP 缓存
 * 按「是否匿名」分开存，两边也不共用连接 —— 2026-11-11 大陆 Firefox《圆桌骑士》css 明明预热过，
 * 正式加载照样新建连接又等 2.5 秒。preload 不带 crossorigin，与之后那条 stylesheet 完全同型，
 * 放进同一个文档还能被它直接取用（不会有「预加载未使用」告警）。
 */
export function preloadEjsStyle(doc: Document | null | undefined, href: string): boolean {
  if (!doc?.head || !href) return false
  try {
    const link = doc.createElement('link')
    link.rel = 'preload'
    link.as = 'style'
    link.href = href
    doc.head.appendChild(link)
    return true
  } catch {
    return false
  }
}

interface PreparedArcadeRom {
  entries: readonly ZipFileEntry[]
  url: string
  /** 和 url 同一份字节；引擎取 blob: 地址时直接用它回应（见 installBlobFetchShortcut） */
  blob: Blob
  name: string
  hack: ArcadeHack | null
  mameMedia: MameArcadeDiskProfile | null
  namcoSet: NamcoMameMatch | null
  /** Sega Model 2 等 MAME 专属 set（merged 包按文件名 / 父集挑出一个） */
  mameCatalogSet: MameCatalogMatch | null
}


/**
 * 这个浏览器的 Blob 存储接不住解开的 ROM（见 RomBlobStorageError）：之后的解包直接留在内存，
 * 播放器的自动重试 / 换语言 ROM 不再把同一个必然失败的路子再走一遍。
 * 两个来源：解包后探测读不出；或引擎读预下载 ROM 时报 NotReadableError（failLoad 里认）。
 *
 * 结论要**跨访问**记住：2026-11-12/13 那批大陆 Chrome 132 / 2GB 现场是同一台机器第 7、8 次开局，
 * Blob 存储坏是这台机器的状态（C 盘满 / 配额小），不是一次偶发。只记本页的话，每次新打开页面都要先下完、
 * 解完、让引擎读挂一次（30～40 秒）才轮到内存退路。记 3 天，过期后重新走 Blob，机器修好了就自然回来。
 */
export const ROM_BLOB_BROKEN_KEY = '8bitgo.ejs.romBlobBroken'
const ROM_BLOB_BROKEN_TTL_MS = 3 * 24 * 3600_000

export function romBlobBrokenRecently(raw: string | null, now = Date.now()): boolean {
  const at = Number(raw)
  return Number.isFinite(at) && at > 0 && now - at >= 0 && now - at < ROM_BLOB_BROKEN_TTL_MS
}

function readRomBlobBroken(): boolean {
  try {
    return romBlobBrokenRecently(localStorage.getItem(ROM_BLOB_BROKEN_KEY))
  } catch {
    return false
  }
}

let romBlobStorageBroken = readRomBlobBroken()
/** 这一局要不要把 ROM 放内存：本机 Blob 存储坏过，或 AI 临时修补 memory_rom 要求 */
const romBlobBrokenNow = (): boolean => romBlobStorageBroken || hotfixFlags().memoryRom
/** 内存退路的上限：DS 卡带最大 512MB，再大的光盘镜像放进 JS 内存只会让标签页被杀，宁可照实报错。 */
const MEMORY_ROM_MAX_BYTES = 520 * 1024 * 1024

function markRomBlobStorageBroken(where: string): void {
  if (romBlobStorageBroken) return
  romBlobStorageBroken = true
  try {
    localStorage.setItem(ROM_BLOB_BROKEN_KEY, String(Date.now()))
  } catch {
    /* 无痕 / 存储被禁：只在本页生效 */
  }
  console.warn(`[emulatorjs] ${where}时 Blob 存储读不出，之后 3 天内的 ROM 解包改走内存`)
}

/** Chromium 的 NotReadableError 原文；跨 realm 的引擎错误只剩这句话。 */
export function isNativeBlobReadMessage(message: string): boolean {
  return /requested file could not be read|NotReadableError/i.test(message)
}

/** 8BG 解包：正常走 Blob；Blob 存储坏了（这次探出或本页早已探出）就整份留在内存。 */
async function unpackRomPackForEngine(stored: Blob, onProgress: MountOptions['onProgress']): Promise<{ name: string; blob: Blob }> {
  onProgress?.({ phase: 'rom', ratio: 1, detail: 'rom-pack-unpack-start' })
  const toMemory = async (consumeInput = false) => {
    const { header } = await inspectRomPackBlob(stored)
    if (header.originalSize > MEMORY_ROM_MAX_BYTES) throw new RomBlobStorageError()
    return unpackRomPackToMemory(stored, romPackUnpackProgress(onProgress), consumeInput)
  }
  // 输入本身就是内存替身（内存下载）：结果也只能在内存；调用方不再用这份密文（不缓存、失败整包重下），
  // 解一块放一块，峰值不再是「整份密文 + 整份明文」
  let unpacked: Awaited<ReturnType<typeof unpackRomPackBlob>>
  if (memoryRomOf(stored)) {
    unpacked = await toMemory(true)
  } else if (romBlobBrokenNow()) {
    diagLog('adapter', 'info', '这个浏览器的 Blob 存储近期读不出解开的 ROM（或 AI 临时修补要求），本局直接解包到内存')
    unpacked = await toMemory()
  } else {
    try {
      unpacked = await unpackRomPackBlob(stored, romPackUnpackProgress(onProgress))
    } catch (error) {
      if (!(error instanceof RomBlobStorageError)) throw error
      markRomBlobStorageBroken('解包')
      unpacked = await toMemory()
    }
  }
  onProgress?.({ phase: 'rom', ratio: 1, detail: 'rom-pack-unpack-complete' })
  return unpacked
}

/**
 * 已下载的 ROM 读不出来时（底层 Blob 存储坏了 / 读包卡死，见 readBlobRange）作废这一份的续传片与完整缓存，
 * 不带续传再整包下一次。只重来一次：第二次还读不出就是这台浏览器的存储本身不可用，照实报错。
 */
const pendingRomCacheWrites = new Map<string, Promise<void>>()

function cacheRomBlob(
  cacheKey: string,
  blob: Blob,
  verifiedIntegrityTag?: string,
  verifiedIntegrityManifest?: Awaited<ReturnType<typeof romBlobIntegrityManifest>>,
): void {
  // 只把下载器已确证通过的标签和 Blob 原子写入；迟到清单不能替未经校验的字节背书。
  // force refresh 在删缓存前会等 put 结束，避免慢 IndexedDB 写入把旧 ROM 复活。
  const write = romCachePutBlob(cacheKey, blob, verifiedIntegrityTag, verifiedIntegrityManifest).catch(() => {})
  pendingRomCacheWrites.set(cacheKey, write)
  void write.finally(() => {
    if (pendingRomCacheWrites.get(cacheKey) === write) pendingRomCacheWrites.delete(cacheKey)
  })
}

async function discardStoredRom(cacheKey: string): Promise<void> {
  // 等本页较早发起的 put 完成后再删，避免慢的 IndexedDB 写入在清理之后把旧 ROM 复活。
  await pendingRomCacheWrites.get(cacheKey)?.catch(() => {})
  await withResumeTimeout(downloadResumeStore.clear(cacheKey), 5_000).catch(() => {})
  await withResumeTimeout(romCacheDelete(cacheKey), 5_000).catch(() => {})
}

/**
 * 下载好的 ROM 读不出（NotReadableError）之后怎么重下。
 *
 * 2026-11-15 大陆华为浏览器 17 / Android 9《拳皇 97 风云再起 Plus》两次访问 5 局全失败：每局 ROM 都下完，
 * 一读就 NotReadableError；以前的退路是「作废续传片、不带续传再整包下一次」，可第二份照样是 Blob，照样读不出 ——
 * 坏的不是续传片，是这台浏览器的 Blob 存储（同一结论见 RomBlobStorageError）。所以：
 *   · 记下 Blob 存储已坏（3 天），之后的开局直接内存下载、内存解包，不再先白失败一次；
 *   · 放得进内存（≤ MEMORY_ROM_MAX_BYTES）就内存重下；放不下的大光盘照旧作废续传片整包重下一次；
 *   · 没有内容版本（cacheKey）又放不下内存时，重下也是同一条路，直接报错。
 */
function retryModeAfterBlobReadError(size: number, hasCacheKey: boolean): 'memory' | 'fresh' | null {
  markRomBlobStorageBroken('读已下载的 ROM ')
  // size = 0：下载器内部就读不出，还不知道大小；先按内存下，超过上限时下载器自己会退回 Blob
  if (size <= MEMORY_ROM_MAX_BYTES) return 'memory'
  return hasCacheKey ? 'fresh' : null
}

/**
 * Blob 存储近期坏过时，第一次下载就直接留在内存的上限（超过的仍先走 Blob，读不出再按上面重下）。
 *
 * 不直接用 MEMORY_ROM_MAX_BYTES：这条结论是按机器记的，而坏法和大小有关 —— 2026-11-12/13 那台 2GB Chrome
 * 下载的密文读得出、只是 256MB 的解包结果读不出。8BG 内存解包会边解边放密文，峰值和以前差不多；
 * 未打包的大镜像（PS1 CHD 等）整份进 JS 内存则是净增，所以按设备内存收着点。读不到内存（Safari / Firefox）按 4GB 算。
 */
function preemptiveMemoryRomBytes(): number {
  const gb = Number((globalThis.navigator as Navigator & { deviceMemory?: number } | undefined)?.deviceMemory) || 4
  const mb = gb <= 1 ? 32 : gb <= 2 ? 128 : gb <= 4 ? 256 : 520
  return Math.min(MEMORY_ROM_MAX_BYTES, mb * 1024 * 1024)
}

/** 本局第一次下载：Blob 存储近期坏过就直接内存下载（超过上限的下载器会自己退回 Blob）。 */
const firstDownloadMode = (): 'preemptive-memory' | 'resume' => (romBlobBrokenNow() ? 'preemptive-memory' : 'resume')

/** 下载模式对应的内存上限：确认读不出之后才放到最大，先发制人的那次按设备内存收着。 */
const memoryLimitFor = (mode: 'resume' | 'fresh' | 'memory' | 'preemptive-memory'): number | undefined =>
  mode === 'memory' ? MEMORY_ROM_MAX_BYTES : mode === 'preemptive-memory' ? preemptiveMemoryRomBytes() : undefined

/**
 * 读已下载 ROM 的头几个字节（认 8BG 魔数）。必须有时限：IndexedDB 里的缓存 / 续传 Blob 在坏掉的存储上
 * 会永不返回（2026-11-12 Chrome 132《口袋妖怪：白 2》），这一步以前没有上限，整局会停在这里等看门狗。
 * 超时按 NotReadableError 处理，调用方据此作废缓存、换内存重下。
 */
const ROM_MAGIC_READ_TIMEOUT_MS = 8_000
const readRomMagic = async (blob: Blob): Promise<Uint8Array> =>
  new Uint8Array(await readBlobRange(blob, 0, 4, ROM_MAGIC_READ_TIMEOUT_MS))

/** 解包 8BG 时每块报一次进度：进度条写「正在解包」，启动看门狗也知道还活着。 */
const romPackUnpackProgress = (onProgress: MountOptions['onProgress']) => () =>
  onProgress?.({ phase: 'rom', ratio: 1, detail: 'rom-pack' })

export async function prepareRemoteArcadeRom(
  url: string,
  onProgress: MountOptions['onProgress'],
  signal: AbortSignal,
  onRomLoadStart?: MountOptions['onRomLoadStart'],
  onRomNetworkStage?: MountOptions['onRomNetworkStage'],
): Promise<PreparedArcadeRom> {
  onRomLoadStart?.()
  if (romArchiveRef(url)) {
    const extracted = await loadRemoteArchiveRom(url, onProgress, signal, undefined, undefined, onRomNetworkStage)
    if (signal.aborted) throw new DOMException('已取消', 'AbortError')
    if (!/\.zip$/i.test(extracted.name)) throw new InvalidArcadeArchiveError(extracted.name)
    const prepared = await prepareArcadeArchiveForEngine(extracted.blob, extracted.name)
    return arcadeBlobFrom(prepared.blob, prepared.name, prepared.entries)
  }
  const name = arcadeRomsetName(url)
  if (!name || (!/\.zip$/i.test(name) && !isRomPackUrl(url))) throw new InvalidArcadeArchiveError(name || 'ROM')
  // 8BG 的 zstd 解码器 wasm 与 ROM 并行取：以前要等 ROM 下完、密钥回来才 init()，大陆线路上又串行 1.9 秒
  if (isRomPackUrl(url)) prewarmRomPackDecoder(url)

  const decodedArcade = async (stored: Blob): Promise<{ blob: Blob; name: string }> => {
    const magic = await readRomMagic(stored)
    if (!isRomPackBytes(magic)) return { blob: stored, name }
    // 与光盘 / NDS 同一个入口：Blob 存储坏掉时解包结果留在内存
    const unpacked = await unpackRomPackForEngine(stored, onProgress)
    if (!/\.zip$/i.test(unpacked.name)) throw new InvalidArcadeArchiveError(unpacked.name)
    return { blob: unpacked.blob, name: unpacked.name }
  }

  // ROM 不可变，反复玩同一款街机游戏没必要每次重下。缓存里的那份一定是下面
  // 验过中央目录才写进去的，半截 ZIP 永远进不来，所以命中后不用再验一遍。
  const cacheKey = romCacheKey(url)
  if (cacheKey) {
    const cached = await romCacheGetBlob(cacheKey, 'application/octet-stream')
    if (cached) {
      if (signal.aborted) throw new DOMException('已取消', 'AbortError')
      // 命中也要发满进度那一帧：播放器的加载遮罩靠进度回调收尾
      // ⚠️ 必须带 cached: true。EmulatorPlayer 对**任何** phase==='rom' 且 total≥64MB 的帧
      // 都会去更新那个「本局需下载 XXX MB」的遮罩文案（不只光盘平台），不带的话
      // 玩过一次的大 romset 第二次秒开，界面上却还写着「需下载 180 MB」，自相矛盾。
      onProgress?.({ phase: 'rom', loaded: cached.size, total: cached.size, ratio: 1, cached: true })
      // 缓存这一路也要认一遍：第二次玩同一款改版包不能因为走了缓存就少了 dat、也不能少了合成
      try {
        const decoded = await decodedArcade(cached)
        const prepared = await prepareArcadeArchiveForEngine(decoded.blob, decoded.name)
        onProgress?.({ phase: 'rom', loaded: cached.size, total: cached.size, ratio: 1, cached: true, romCacheHit: true })
        // 两个标签页并发下载时，慢的那个可能在完整缓存写好后又留下几片；命中完整包时顺手收尾。
        void downloadResumeStore.clear(cacheKey).catch(() => {})
        return arcadeBlobFrom(prepared.blob, prepared.name, prepared.entries)
      } catch (error) {
        // ZIP 结构有效但不能安全拍平（例如成员重名）时，重下不会改变内容，直接给出原因。
        if (error instanceof InvalidArcadeArchiveError) throw error
        // 旧密钥被移除或缓存写到一半时，当场删掉并回网络；抛给播放器会触发备用源，
        // 让一份完全正常的远端新包因为本机旧缓存而被本轮永久跳过。
        await romCacheDelete(cacheKey).catch(() => {})
        // 缓存读不出也是 Blob 存储坏了的信号：下面这次下载就别再建一个读不出的 Blob
        if (isBlobReadError(error)) markRomBlobStorageBroken('读 ROM 缓存')
        console.warn('[arcade] ROM 缓存不可用，重新下载：', error)
      }
    }
  }

  const download = (mode: 'resume' | 'fresh' | 'memory' | 'preemptive-memory') => fetchBlobWithProgress(url, {
    phase: 'rom',
    onProgress,
    onNetworkStage: onRomNetworkStage,
    signal,
    alternateUrls: alternateRomUrls(url),
    // 街机大包与 NDS 共用 8MB Range 断点续传。romCacheKey 只对带 romv /
    // 归档版本的内容生成；无版本 URL 可能原地换包，不许拼入旧分片。
    resumeKey: mode === 'resume' ? cacheKey || undefined : undefined,
    inMemoryUpTo: memoryLimitFor(mode),
    memoryFallbackUpTo: MEMORY_ROM_MAX_BYTES,
    onBlobStorageBroken: () => markRomBlobStorageBroken('读刚下载的分片'),
    check: (res) => {
      const type = res.headers.get('content-type') ?? ''
      // 地址或反代配错时，SSR 常会回 200 + HTML；状态码正常也绝不能交给核心。
      if (/text\/html|application\/xhtml/i.test(type)) throw new InvalidArcadeArchiveError(name)
    },
  })
  let stored: Blob | undefined
  let decoded: { blob: Blob; name: string }
  try {
    // 下载也在 try 里：续传片在下载器内部校验时同样可能读不出
    stored = await download(firstDownloadMode())
    decoded = await decodedArcade(stored)
  } catch (error) {
    if (!isBlobReadError(error) || (stored && memoryRomOf(stored))) throw error
    const retry = retryModeAfterBlobReadError(stored?.size ?? 0, Boolean(cacheKey))
    if (!retry) throw error
    console.warn(`[arcade] 下载好的 ROM 读不出来，作废续传片${retry === 'memory' ? '改在内存里' : ''}重下一次：`, error)
    if (cacheKey) await discardStoredRom(cacheKey)
    stored = await download(retry)
    decoded = await decodedArcade(stored)
  }
  // 校验完整 ZIP，并与后台保持一致地拍平安全目录；普通大包仍只读元数据，不复制整份 ROM。
  const prepared = await prepareArcadeArchiveForEngine(decoded.blob, decoded.name)

  // 不 await：Blob 不可变，写盘慢也不耽误开局；8BG 缓存的仍是密文，避免扩大磁盘占用。
  // 内存下载的那份不是真 Blob（这台浏览器的 Blob 存储也写不进），不缓存。
  if (cacheKey && !memoryRomOf(stored)) void romCachePutBlob(cacheKey, stored).catch(() => {})

  return arcadeBlobFrom(prepared.blob, prepared.name, prepared.entries)
}

/**
 * 光盘镜像的加载路径（PS1 / PS2）。
 *
 * ── 为什么不让引擎自己下 ─────────────────────────────────────
 * EmulatorJS 自己那套 XHR 下载有两个问题，在几十 MB 的卡带机上都无所谓，
 * 到了几百 MB 的盘上就是致命的：
 *
 *   1. **下完就扔**。同一个玩家第二次进同一款游戏，几百 MB 从头再来一遍。
 *      romCache 覆盖不到引擎内部的 XHR（见 romCache.ts 的说明），
 *      所以要缓存就只能把这一步接管过来。
 *   2. **开局前不知道要下多少**。玩家点了「开始」之后看着一个百分比慢慢爬，
 *      不知道是 20MB 还是 700MB，也就无从判断该不该等 —— 这是「网页游戏怎么这么卡」
 *      的一大半来源。接管之后 Content-Length 在第一帧就有了。
 *
 * ── 为什么是 Blob 不是 ArrayBuffer ──────────────────────────
 * 街机那条路现在也保持 Blob，只读取尾部中央目录做校验和指纹；只有需要现场合成 ROM 的
 * 少数已知改版包才转 ArrayBuffer。光盘这条连目录都不用验，只需要一个能交给引擎的 URL ——
 * 而 ArrayBuffer 要求一整块连续内存，700MB 的连续分配在手机上本来就悬，
 * 加上后面 Blob 一份、引擎 XHR 回来再一份，峰值是文件的两三倍，标签页直接被系统杀掉。
 * 走 Blob 则全程只有分片在内存里待过，浏览器还会把大 Blob 落到磁盘。
 *
 * ⚠️ **不做格式校验**。盘的种类太多（.chd 是 MAME 自己的容器、.pbp 是 PSP 打包格式、
 * .cue 是纯文本、.iso 的 magic 在第 32769 字节），在这里判一遍只会把本来能跑的挡在门外。
 * 真跑不起来时核心报的原文会经 FATAL_PHRASES 那条路送上来，比我们猜得准。
 */
/**
 * 从播放地址里取出带扩展名的文件名，交给引擎当 EJS_gameName。
 *
 * 必须去掉查询串：播放地址带着 `?romv=<etag>`（内容寻址用，见 romCache.ts），
 * 留着的话核心看到的扩展名是 `.chd?romv=abc123`，一样认不出容器格式。
 */
export function discNameFor(url: string, fallback: string): string {
  try {
    const path = new URL(url, location.href).pathname
    const base = decodeURIComponent(path.slice(path.lastIndexOf('/') + 1))
    if (/\.[a-z0-9]{2,5}$/i.test(base)) return base
  } catch {
    /* 相对地址解析不了就用兜底名 */
  }
  return fallback
}

/**
 * 读光盘镜像开头的 32 字节（CHD 头里有压缩器清单）。本地文件直接切片；预下载好的
 * blob: 地址只读第一块就取消，不把几百 MB 再过一遍。读不到返回 null，由调用方按「未知」处理。
 */
async function readDiscHead(source: File | string | undefined): Promise<Uint8Array | null> {
  try {
    if (!source) return null
    if (typeof source !== 'string') return new Uint8Array(await source.slice(0, 32).arrayBuffer())
    if (!source.startsWith('blob:')) return null
    const response = await fetch(source)
    const reader = response.body?.getReader()
    if (!reader) return null
    const head = new Uint8Array(32)
    let filled = 0
    while (filled < head.length) {
      const { done, value } = await reader.read()
      if (done || !value) break
      const take = Math.min(value.length, head.length - filled)
      head.set(value.subarray(0, take), filled)
      filled += take
    }
    await reader.cancel().catch(() => {})
    return filled === head.length ? head : head.subarray(0, filled)
  } catch {
    return null
  }
}

export async function prepareRemoteDiscRom(
  url: string,
  onProgress: MountOptions['onProgress'],
  signal: AbortSignal,
  options: {
    resumeAcrossRefresh?: boolean
    forceRomRefresh?: boolean
    onRomLoadStart?: MountOptions['onRomLoadStart']
    onRomNetworkStage?: MountOptions['onRomNetworkStage']
    validate?: (blob: Blob) => Promise<void>
    maxBytes?: number
    maxUnpackedBytes?: number
  } = {},
): Promise<{ url: string; bytes: number; name?: string; blob: Blob }> {
  options.onRomLoadStart?.()
  if (isRomPackUrl(url)) prewarmRomPackDecoder(url)
  const prepare = async (stored: Blob): Promise<{ url: string; bytes: number; name?: string; blob: Blob }> => {
    // 历史缓存不经过本版下载器；同一上限也得在解密/解压前拦住旧数据。
    if (options.maxBytes !== undefined && stored.size > options.maxBytes) {
      throw new RangeError('ROM 文件超过浏览器下载上限')
    }
    const magic = await readRomMagic(stored)
    let playable = stored
    let name: string | undefined
    if (isRomPackBytes(magic)) {
      // 8BG 外层可能很小但声称解开后巨大；先读轻量头，别先把几百块密文全解开。
      if (options.maxUnpackedBytes !== undefined) {
        const { header } = await inspectRomPackBlob(stored)
        if (header.originalSize > options.maxUnpackedBytes) {
          throw new RangeError('ROM 解开后超过浏览器下载上限')
        }
      }
      const unpacked = await unpackRomPackForEngine(stored, onProgress)
      playable = unpacked.blob
      name = unpacked.name
    }
    // 必须在 createObjectURL 和正式入缓存之前验；失败时不能留下 URL，也不能钉住坏缓存。
    await options.validate?.(playable)
    return { url: objectUrlForEngine(playable), bytes: playable.size, name, blob: playable }
  }
  const cacheKey = romCacheKey(url)
  let integrityTask: ReturnType<typeof fetchRomIntegrityManifest> | null = null
  const getIntegrityManifest = () => {
    if (!integrityTask) {
      integrityTask = fetchRomIntegrityManifest(url, signal)
      integrityTask.catch(() => {})
    }
    return integrityTask
  }
  // ROM trap 发生在模拟器里，通用自动重试会再次命中同一条 IDB 记录 / 续传片，永远喂回同一份输入。
  // 仅 GBA 崩溃恢复路径设置此项；清除后仍保留原 URL 的内容版本校验与正常缓存写入。
  if (options.forceRomRefresh && cacheKey) await discardStoredRom(cacheKey)
  if (cacheKey) {
    const cachedRecord = await romCacheGetBlobRecord(cacheKey)
    const cached = cachedRecord?.blob ?? null
    if (cached) {
      if (signal.aborted) throw new DOMException('已取消', 'AbortError')
      try {
        // 新缓存保存的是下载器完整验证过的清单。清单身份、URL 版本与字节数都吻合时，
        // 一周内可免掉网络清单往返和数百 MB 的本地重哈希；过期后用本地清单复验即可。
        const savedManifest = romIntegrityManifestForUrl(url, cachedRecord?.integrityManifest, cached.size)
        const integrity = savedManifest ?? await getIntegrityManifest()
        if (integrity) {
          const integrityTag = await romIntegrityManifestTag(integrity)
          if (cached.size !== integrity.size || !romCacheIntegrityIsFresh(cachedRecord, integrityTag)) {
            await verifyRomBlob(cached, integrity, signal)
            // 旧缓存首局仍完整复验；之后仅在校验清单变化或印记超过一周时重验。
            if (cachedRecord) {
              void romCacheMarkIntegrityVerified(cacheKey, integrityTag, cached.size, cachedRecord, integrity).catch(() => {})
            }
          }
        }
        const prepared = await prepare(cached)
        // 先验证，再报 100%。旧缓存损坏时若先报满格，后续整包重下的进度只能卡在 100%。
        onProgress?.({ phase: 'rom', loaded: cached.size, total: cached.size, ratio: 1, cached: true, romCacheHit: true })
        // 两个标签页同时下载时，后完成的那页可能在完整缓存写入后又留下几片；命中完整 ROM 时顺手收尾。
        if (options.resumeAcrossRefresh) void downloadResumeStore.clear(cacheKey).catch(() => {})
        return prepared
      } catch (error) {
        // 密文被截断或旧密钥配错时，当场回网络；若远端也坏，下面才把真实错误交给备用源。
        await romCacheDelete(cacheKey).catch(() => {})
        // 缓存读不出也是 Blob 存储坏了的信号：下面这次下载就别再建一个读不出的 Blob
        if (isBlobReadError(error)) markRomBlobStorageBroken('读 ROM 缓存')
        console.warn('[emulatorjs] ROM 缓存不可用，重新下载：', error)
      }
    }
  }

  const download = (mode: 'resume' | 'fresh' | 'memory' | 'preemptive-memory') => fetchBlobWithProgress(url, {
    phase: 'rom',
    onProgress,
    onNetworkStage: options.onRomNetworkStage,
    signal,
    alternateUrls: alternateRomUrls(url),
    maxBytes: options.maxBytes,
    // 只在明确要求且 URL 带内容版本时落临时分片。无版本地址原地换包后会混入旧片，宁可重下。
    resumeKey: mode === 'resume' && options.resumeAcrossRefresh ? cacheKey : undefined,
    inMemoryUpTo: memoryLimitFor(mode),
    memoryFallbackUpTo: MEMORY_ROM_MAX_BYTES,
    onBlobStorageBroken: () => markRomBlobStorageBroken('读刚下载的分片'),
    check: (res) => {
      const type = res.headers.get('content-type') ?? ''
      // 地址或反代配错时，SSR 常会回 200 + HTML；状态码正常也绝不能当成镜像交给核心
      if (/text\/html|application\/xhtml/i.test(type)) throw new Error(`HTTP ${res.status}`)
    },
  })

  let blob: Blob | undefined
  // 8BG 要先确认能解密解压再入缓存；否则一次坏响应会被钉在这台浏览器上，重试永远失败。
  let prepared: { url: string; bytes: number; name?: string; blob: Blob }
  try {
    blob = await download(romBlobBrokenNow() ? 'preemptive-memory' : options.forceRomRefresh ? 'fresh' : 'resume')
    prepared = await prepare(blob)
  } catch (error) {
    if (!isBlobReadError(error) || (blob && memoryRomOf(blob))) throw error
    const retry = retryModeAfterBlobReadError(blob?.size ?? 0, Boolean(cacheKey))
    if (!retry) throw error
    console.warn(`[emulatorjs] 下载好的 ROM 读不出来，作废续传片${retry === 'memory' ? '改在内存里' : ''}重下一次：`, error)
    if (cacheKey) await discardStoredRom(cacheKey)
    blob = await download(retry)
    prepared = await prepare(blob)
  }
  // 不 await：写几百 MB 要花时间，不该让玩家在开局前干等。Blob 本身是不可变的，
  // prepare 产出的 URL 与这份密文缓存互不影响。内存下载的那份不是真 Blob，不缓存。
  if (cacheKey && !memoryRomOf(blob)) {
    // 下载器把「真的验过」的清单身份附在 Blob 上；未等到可选清单时仍能立即缓存，但不跳过下次复验。
    // 这样 PS1 / PS2 热启动可复用可信印记，清单慢时则不会把未校验数据误记成可信。
    cacheRomBlob(cacheKey, blob, romBlobIntegrityTag(blob), romBlobIntegrityManifest(blob))
  }

  return prepared
}

const isMameCurrentCore = (core: string | undefined): boolean => core === 'mame-current'

export function mount(container: HTMLElement, options: MountOptions): RuntimeHandle {
  const rt = getT().runtime
  const webglAvailable = canCreateWebgl()
  // 按游戏覆盖优先，其次才是平台默认。街机一个平台底下其实是好几套硬件，
  // 拳皇 / 街霸 / 老板子各要各的核心，光靠平台默认值盖不住
  const resolvedCore = emulatorJsCoreForGame(options.platform, options.core)
  if (!resolvedCore) {
    options.onError?.(fmt(rt.ejsNoCore, { platform: options.platform }), 'config')
    return { destroy: () => {}, caps: new Set<Capability>() }
  }
  // 先收窄成确定的 string 再允许 RomData 纠正它；否则 TypeScript 会因为变量可变而丢掉上面的空值判定。
  let core: string = resolvedCore
  const reportResolvedCore = (saveSuffix?: string, manualFallbackAllowed?: boolean) => {
    try {
      options.onCoreResolved?.(core, saveSuffix, manualFallbackAllowed)
    } catch (error) {
      // 核心状态同步只供失败恢复使用；父层回调异常不能中断真实开局。
      console.warn('[emulatorjs] 汇报最终核心失败，继续启动', error)
    }
  }
  if (options.platform === 'arcade') {
    const scopedHack = romScopedHackForData(options.arcadeRomData)
    const selectedRomName = typeof options.game === 'string' ? arcadeRomsetName(options.game) : options.game.name
    const selectedRomset = selectedRomName.replace(/\.8bg$/i, '').replace(/\.zip$/i, '').toLowerCase()
    const selectedScopedHack = romScopedHackForName(selectedRomset)
    // 只有 ROM 名称对应且加载方案已验证时才提前选 FBNeo；远端清单还要等 CRC 指纹确认后使用。
    const scopedRomNameMatches = Boolean(scopedHack && selectedRomset === scopedHack.zipName)
    const romDataForCore = scopedHack && (!scopedRomNameMatches || !scopedHack.romData)
      ? undefined
      : options.arcadeRomData
    const corrected = selectedScopedHack?.romData && !isFbneoCore(core)
      ? 'fbneo'
      : arcadeCoreForRomData(core, romDataForCore)
    if (corrected !== core) {
      console.warn(`[arcade] ${core} 不支持 FBNeo RomData，已自动切换为 ${corrected}，避免必然出现 Romset is unknown`)
      core = corrected
    }
  }
  reportResolvedCore()
  // 无 WebGL 时只给已经选定的 FBNeo 街机核心和 GBA 的 mGBA 核心接 Canvas 2D 兼容层。
  // mGBA 仍需 WebAssembly，但内置 HLE BIOS；无 WASM 的 GBA 会在运行时选择阶段退到 gbajs2-fix。
  // 不把 MAME / FBA 核心强改成 FBNeo：它们的驱动表、CHD 和启动参数并不等价。
  // 无 WASM 的默认 FBNeo 使用同一驱动的纯 JS 构建，画面固定走 Canvas 2D。
  const fbneoJs = !webAssemblyAvailable() && canUseFbneoJs(options.platform, core)
  const softwareWebglFallback = fbneoJs || !webglAvailable && (
    (options.platform === 'arcade' && isFbneoCore(core)) ||
    (options.platform === 'gba' && core === 'mgba' && typeof WebAssembly !== 'undefined')
  )
  const softwareWebglOwner = options.platform === 'gba' ? 'mGBA' : 'FBNeo'
  if (!webglAvailable && !softwareWebglFallback) {
    console.warn(`[emulatorjs] 当前浏览器无法创建 WebGL 上下文，${options.platform}/${core} 没有已验证的软件画面后备`)
    options.onError?.(rt.ejsWebglUnavailable, 'config')
    return { destroy: () => {}, caps: new Set<Capability>() }
  }
  /*
    没有 legacy 构建的核心（melondsds）在只有 WebGL1 的浏览器里必然 404 →「显卡驱动已过时」。
    NDS 的播放器已在开局前换旧核心；走到这里说明是显式指定的核心（联机 / 后台固定），
    在下载 ROM 之前就停下，'config' 让播放器别重试、别换语言 ROM。
  */
  if (!fbneoJs && webglAvailable && ejsCoreNeedsWebgl2(core) && !canCreateWebgl2()) {
    console.warn(`[emulatorjs] 当前浏览器建不出 WebGL2，${core} 没有 WebGL1（legacy）构建`)
    options.onError?.(rt.ejsWebglUnavailable, 'config')
    return { destroy: () => {}, caps: new Set<Capability>() }
  }
  if (softwareWebglFallback) {
    console.info(`[emulatorjs] 当前浏览器没有 WebGL；将尝试用 Canvas 2D 运行已选的 ${core} legacy 核心`)
    diagLog('adapter', 'info', `${options.platform === 'gba' ? 'GBA' : '街机'} WebGL 后备：${core} legacy / Canvas 2D`)
  }
  /**
   * 联机会话。**可变**：一开始可能没有（玩家先自己开着玩），
   * 后面点「联机匹配」时由 openNetplay() 补进来，游戏不用重开。
  */
  let netplay = options.netplay
  /** 联机资源只在邀请局或玩家主动开房时请求；多人操作重复触发也共用同一份脚本加载。 */
  let socketIoReady: Promise<unknown | null> = Promise.resolve(null)
  let socketIoStarted = false
  const ensureSocketIo = (doc: Document) => {
    if (!NETPLAY_URL) return Promise.resolve(null)
    if (!socketIoStarted) {
      socketIoStarted = true
      socketIoReady = injectScript(doc, socketIoScriptUrl(), 8_000)
        .then(() => null, (error: unknown) => {
          // 本次开房失败后允许玩家重试，别把一次瞬时断网记成整个页面生命周期都不可用。
          socketIoStarted = false
          return error
        })
    }
    return socketIoReady
  }
  /** 中途反复开 / 退联机时复用同一个引擎对象，不能把 dataMessage 一层层包起来。 */
  const syncGuarded = new WeakSet<EjsNetplay>()
  /**
   * 房间分组用的数字 id。**始终**算出来，不再只在有联机会话时才有 ——
   * 玩家可能玩到一半才点「联机匹配」，那时引擎的配置已经定死，来不及再补。
   * 自己上传的 ROM（local: 前缀）没有 slug 可归组，留空即可。
   */
  const gameId =
    options.netplay?.gameId ??
    (options.gameSlug && !options.gameSlug.startsWith('local:') ? gameIdFor(options.gameSlug) : undefined)

  const coreDefaultOptionsFor = (forCore: string): Record<string, string> => ({
    ...arcadePerformanceDefaultOptions(
      options.platform,
      forCore,
      options.gameSlug,
    ),
    ...(options.platform === 'gba' ? { shader: 'disabled' } : {}),
    // 红白机 FCEUmm 的连发（X / Y）。引擎方案里没有这两颗，开局后由 repairEjsSeats 补回键位
    ...ejsInputDefaultOptions(options.platform, forCore),
  })
  const coreDefaultOptionsCore = core
  const coreDefaultOptions = coreDefaultOptionsFor(core)

  const iframe = document.createElement('iframe')
  iframe.title = fmt(rt.emulatorTitle, { name: options.gameName })
  iframe.style.cssText = 'width:100%;height:100%;border:0;display:block;background:#0b0b0f'
  // screen-wake-lock：核心自己的常亮请求在 iframe 里同样受权限策略约束，显式放行。
  iframe.setAttribute('allow', 'fullscreen; gamepad; autoplay; camera; microphone; clipboard-write; screen-wake-lock')
  iframe.srcdoc = FRAME_HTML

  let destroyed = false
  let playersTimer = 0
  let stateTimer = 0
  let saveFlushTimer = 0
  /** WFC 设置（内置固件的 wfcsettings.bin）定期从虚拟文件系统抄回本浏览器；见 ndsWfc.ts */
  let wfcSettingsTimer = 0
  let syncWfcSettings: (() => void) | null = null
  /** 联机存档托管失败只报第一次，免得每 10 秒刷一条 */
  let stateUploadWarned = false
  /**
   * 连着几轮没拿到房间令牌了。
   *
   * ⚠️ 不能第一次拿不到就喊。`startStateUpload` 开局 3 秒就先探一次，而令牌是服务端在
   * open-room 的 ack 之后紧接着单独发的 —— 信令握手慢一点（跨境、TURN 还在协商），
   * 这一次探测本来就该是空的。以前 `stateUploadWarned` 是个一次性闩：那一下就把
   * 「房主进度托管未启动」印在控制台上再也不撤，**哪怕令牌半秒后就到了、托管一直在正常跑**。
   * 于是这条警告既报假警，又把真正的失败（服务端没发、socket.io 没加载、令牌被清掉）
   * 混在同一句话里，看到的人分不出是哪种。
   * 改成连着 MISS_BEFORE_WARN 轮（约 23 秒）都没有才算真出事。
   */
  let stateTokenMisses = 0
  /** 开局标志：EJS_onGameStart 与兜底轮询谁先到都行，但只放行一次 */
  let started = false
  let startWatch = 0
  let startWatchVisibility: (() => void) | null = null
  /** 后台冻结会让轮询的墙钟超时远超真实前台等待；隐藏时停表，回来后给正在解压 / 编译的核心完整预算。 */
  const stopStartWatch = () => {
    window.clearInterval(startWatch)
    startWatch = 0
    if (startWatchVisibility) document.removeEventListener('visibilitychange', startWatchVisibility)
    startWatchVisibility = null
  }
  /** mame-current 实际加载的 romset（开机自检快进按它查表，见 mameBootSkip.ts） */
  let mameBootRomset = ''
  /**
   * 这一局是只有麻将面板的 MAME 麻将机（shared/mahjong-panel-sets.js）。按**最终**加载的
   * romset 定，开局后由 installMahjongInput 接管键盘 / 手柄 / 屏幕面板，见 mahjongPanel.ts。
   */
  let mahjongPanel = false
  let mahjongKeyboard: MahjongKeyboard | null = null
  let mahjongGamepad: MahjongGamepad | null = null
  let mahjongHud: HTMLElement | null = null
  let mahjongHudTimer = 0
  /** 光枪街机（shared/lightgun-sets.js）：指针 / 手指的绝对位置就是准星，见 lightgunAim.ts */
  let lightgun = false
  let lightgunAim: LightgunAim | null = null
  let cancelBootFastForward: (() => void) | null = null
  /** 最近一次「引擎还在动」的时刻，卡死检测用 */
  // 本局开局时读一次：库挂死过就整局关掉引擎缓存（读 / 写 / 预热探测都不碰 IndexedDB）
  const engineCacheOff = readEngineCacheStall()
  if (engineCacheOff) console.warn('[emulatorjs] 引擎缓存的 IndexedDB 近期挂死过，本局不用缓存')
  // 内存不足时要分清是不是 32 位浏览器（见 browserBitness.ts）；高熵查询异步，开局先发出去
  void probeBrowserBitness()
  let lastBeat = Date.now()
  /** 引擎自己那行状态文字上次的内容，变了就算有动静 */
  let lastStage = ''
  const beat = () => {
    lastBeat = Date.now()
    // 外层播放器也要知道核心下载 / 解压 / 编译仍在推进，不能只喂本适配器的卡死检测。
    if (!started && !loadFailed && !destroyed) options.onStartupActivity?.()
  }
  let audioTap: AudioTap | null = null
  let volume = 0.6
  const caps = new Set<Capability>(['pause', 'saveState', 'volume', 'screenshot', 'record', 'gamepad', 'remapKeys'])
  /** 取 iframe 里的模拟器实例；还没起来时是 undefined */
  const emuOf = (): EjsEmulator | undefined =>
    (iframe.contentWindow as (Window & Record<string, unknown>) | null)?.EJS_emulator as EjsEmulator | undefined
  /** EmulatorJS 的画布在 iframe 里，同源所以能直接拿 */
  const canvasOf = (): HTMLCanvasElement | null =>
    emuOf()?.canvas ?? iframe.contentDocument?.querySelector('canvas') ?? null

  /** GBA 只用清晰像素；开局后再固定一次，覆盖旧版留下的模拟器滤镜设置。 */
  const applyGbaPixelMode = (emu: EjsEmulator | undefined) => {
    if (!emu || options.platform !== 'gba') return
    try {
      emu.changeSettingOption?.('shader', 'disabled', true)
      emu.enableShader?.('disabled')
      emu.gameManager?.setVariable?.('shader', 'disabled')
    } catch (e) {
      // 默认像素画面无法写回时保留引擎当前画面，不让显示增强影响游戏启动。
      console.warn('[emulatorjs] 固定 GBA 清晰像素设置失败', e)
    }
  }

  /**
   * EmulatorJS 的改键记录属于 iframe，但开始页 / 详情页在父页面。启动后把玩家 0 的真实
   * 键盘映射同步回来；以后页面展示的是这份，而不是永远写死一张“默认表”。
   */
  let keymapSyncTimer = 0
  let lastKeymapFingerprint = ''
  let keymapSaveHooked = false
  const p2KeyboardListeners = new Set<() => void>()

  const readKeyboardMap = (emu: EjsEmulator): Record<number, string> => {
    const controls = emu.controls?.[0]
    if (!controls) return {}
    const out: Record<number, string> = {}
    const labelOf = (value: number | string | undefined): string => {
      if (value === undefined || value === null || value === 0 || value === '') return '—'
      const engineName = typeof value === 'number' ? emu.keyMap?.[value] : String(value)
      return engineName ? emulatorJsKeyLabel(engineName) : `Key ${value}`
    }
    const relevant = emulatorJsRelevantKeyIds(options.platform)
    for (const id of relevant) out[id] = labelOf(controls[id]?.value)
    // 方案外补回来的按钮（红白机连发）：也同步，详情页才写得出 I / U
    for (const id of restoredButtonIds(options.platform, core)) out[id] = labelOf(controls[id]?.value)
    // 2P 的键存在 100 + 下标上（见 EJS_P2_KEY_OFFSET），只同步站点给了 2P 默认键的那几颗
    const p2 = emu.controls?.[1]
    if (p2) {
      for (const id of Object.keys(EJS_P2_KEYS).map(Number)) {
        if (relevant.includes(id)) out[EJS_P2_KEY_OFFSET + id] = labelOf(p2[id]?.value)
      }
    }
    return out
  }

  const syncKeyboardMap = () => {
    if (destroyed) return
    const emu = emuOf()
    if (!emu) return
    const keys = readKeyboardMap(emu)
    const fingerprint = JSON.stringify(keys)
    if (!Object.keys(keys).length || fingerprint === lastKeymapFingerprint) return
    lastKeymapFingerprint = fingerprint
    publishEmulatorJsKeymap(options.gameSlug, options.platform, keys)
  }

  /** saveSettings 也会被音量滑块频繁调用，100ms 合并一次，避免每个 mousemove 都扫一遍映射。 */
  const scheduleKeyboardMapSync = () => {
    if (keymapSyncTimer || destroyed) return
    keymapSyncTimer = window.setTimeout(() => {
      keymapSyncTimer = 0
      syncKeyboardMap()
    }, 100)
  }

  const saveControls = (emu: EjsEmulator) => {
    emu.setupKeys?.()
    emu.checkGamepadInputs?.()
    emu.saveSettings?.()
    // saveSettings 的包装也会排一次；这里直接同步让“恢复默认”的界面反馈没有 100ms 空档。
    syncKeyboardMap()
  }

  const shortcutCodes = () => new Set(Object.values(getHotkeys()).map(arcadeCodeForCombo).filter(Boolean))
  const checkP2Keys = (emu: EjsEmulator, keys: ArcadeP2Keys): ArcadeKeyResult =>
    checkArcadeP2Keys(keys, emu.controls, engineKeyLookup(emu),
      shortcutCodes())

  /** 只改键盘值，保留每颗按钮的手柄、连发等设置。换键前释放旧输入，避免按住时留下方向。 */
  const writeSeatKeys = (emu: EjsEmulator, seat: number, keys: Readonly<ArcadeP2Keys>) => {
    const controls = emu.controls?.[seat]
    if (!controls) return
    for (const id of ARCADE_P2_IDS) {
      if (arcadeControlCode(controls[id]?.value, engineKeyLookup(emu)) !== keys[id]) {
        try {
          emu.stopAutofire?.(seat, id)
          emu.gameManager?.simulateInput?.(seat, id, 0)
        } catch (error) {
          console.warn('[emulatorjs] 释放旧键位失败：', error)
        }
      }
      controls[id] = { ...controls[id], value: keys[id] }
    }
  }

  const updateP2Keys = (keys: ArcadeP2Keys, keepPaired = false): ArcadeKeyResult => {
    const emu = emuOf()
    if (!emu || destroyed || mahjongPanel || netplay) return { ok: false, reason: 'unavailable' }
    const result = checkP2Keys(emu, keys)
    if (!result.ok) return result
    writeSeatKeys(emu, 1, keys)
    setArcadeP2GameOverride(emu.getLocalStorageKey?.(), false)
    setArcadeP2ManagedKeys(emu.getLocalStorageKey?.(), keys)
    // 引擎设置与跨游戏偏好各自保存；存储被禁用时仍让本局立即生效。
    let engineSaved = true
    try { saveControls(emu) } catch (error) {
      engineSaved = false
      console.warn('[emulatorjs] 2P 键位未能写入引擎设置：', error)
    }
    const paired = keepPaired && loadArcadeP2Preference()?.paired === true &&
      sameArcadeP2Keys(readArcadeSeatKeys(emu.controls, engineKeyLookup(emu), 0), ARCADE_PAIRED_KEYS.p1)
    const preferenceSaved = saveArcadeP2Preference(keys, paired)
    return { ok: true, saved: engineSaved && preferenceSaved }
  }

  const applyPairedKeys = (): ArcadeKeyResult => {
    const emu = emuOf()
    if (!emu || destroyed || mahjongPanel || netplay) return { ok: false, reason: 'unavailable' }
    const result = checkArcadePairedKeys(emu.controls, engineKeyLookup(emu), shortcutCodes())
    if (!result.ok) return result
    writeSeatKeys(emu, 0, ARCADE_PAIRED_KEYS.p1)
    writeSeatKeys(emu, 1, ARCADE_PAIRED_KEYS.p2)
    setArcadeP2GameOverride(emu.getLocalStorageKey?.(), false)
    setArcadeP2ManagedKeys(emu.getLocalStorageKey?.(), ARCADE_PAIRED_KEYS.p2)
    let engineSaved = true
    try { saveControls(emu) } catch (error) {
      engineSaved = false
      console.warn('[emulatorjs] 双人键位未能写入引擎设置：', error)
    }
    const preferenceSaved = saveArcadeP2Preference(ARCADE_PAIRED_KEYS.p2, true)
    return { ok: true, saved: engineSaved && preferenceSaved }
  }

  /** 已有逐游戏改键优先；只更新出厂键位或本站上次套用后未被改动的键位。 */
  const restoreP2Preference = (emu: EjsEmulator): boolean => {
    if (options.platform !== 'arcade' || mahjongPanel || netplay) return false
    if (hasArcadeP2GameOverride(emu.getLocalStorageKey?.())) return false
    const preference = loadArcadeP2Preference()
    const current = readArcadeP2Keys(emu.controls, engineKeyLookup(emu))
    const stock = readArcadeP2Keys(emu.defaultControllers, engineKeyLookup(emu))
    const managed = loadArcadeP2ManagedKeys(emu.getLocalStorageKey?.())
    if (!preference || !stock || (!sameArcadeP2Keys(current, stock) && (!managed || !sameArcadeP2Keys(current, managed)))) return false
    let changed = !sameArcadeP2Keys(current, preference.keys)
    if (preference.paired) {
      const p1 = readArcadeSeatKeys(emu.controls, engineKeyLookup(emu), 0)
      const stockP1 = readArcadeSeatKeys(emu.defaultControllers, engineKeyLookup(emu), 0)
      if (!stockP1 || (!sameArcadeP2Keys(p1, stockP1) && !sameArcadeP2Keys(p1, ARCADE_PAIRED_KEYS.p1))) return false
      if (!checkArcadePairedKeys(emu.controls, engineKeyLookup(emu), shortcutCodes(), preference.keys).ok) return false
      if (!sameArcadeP2Keys(p1, ARCADE_PAIRED_KEYS.p1)) {
        writeSeatKeys(emu, 0, ARCADE_PAIRED_KEYS.p1)
        changed = true
      }
    } else if (!checkP2Keys(emu, preference.keys).ok) return false
    if (!changed) return false
    writeSeatKeys(emu, 1, preference.keys)
    setArcadeP2ManagedKeys(emu.getLocalStorageKey?.(), preference.keys)
    return true
  }

  /**
   * 默认键位换代时只改玩家 0 的键盘 value；value2（手柄）、连发和 2P~4P 全保留。
   * 是否允许迁移由本站缓存里的 customized 标志决定，旧版就主动改过键的人不会被覆盖。
   */
  const migrateDefaultKeyboard = (emu: EjsEmulator): boolean => {
    if (!shouldMigrateEmulatorJsDefaults(options.gameSlug, options.platform)) return false
    const controls = emu.controls?.[0]
    const defaults = emu.defaultControllers?.[0]
    if (!controls || !defaults) return false
    for (const id of emulatorJsRelevantKeyIds(options.platform)) {
      const next = defaults[id]?.value
      if (next === undefined) continue
      controls[id] = { ...controls[id], value: next }
    }
    saveControls(emu)
    return true
  }

  const hookControlPersistence = (emu: EjsEmulator) => {
    if (keymapSaveHooked) return
    keymapSaveHooked = true
    normalizeStoredKeyCodes(emu.controls)
    const original = emu.saveSettings
    let previousP2 = readArcadeP2Keys(emu.controls, engineKeyLookup(emu))
    if (original) {
      emu.saveSettings = function () {
        try { return original.call(this) }
        finally {
          if (options.platform === 'arcade') {
            const current = readArcadeP2Keys(emu.controls, engineKeyLookup(emu))
            const stock = readArcadeP2Keys(emu.defaultControllers, engineKeyLookup(emu))
            const game = emu.getLocalStorageKey?.()
            const managed = loadArcadeP2ManagedKeys(game)
            if (managed && !sameArcadeP2Keys(current, managed)) setArcadeP2ManagedKeys(game, null)
            // 引擎自己的 Reset 也走这里，记录玩家对本游戏恢复默认的决定。
            if (stock && !sameArcadeP2Keys(previousP2, stock) && sameArcadeP2Keys(current, stock) &&
                (!managed || !sameArcadeP2Keys(current, managed))) {
              setArcadeP2GameOverride(game, true)
            }
            previousP2 = current
          }
          scheduleKeyboardMapSync()
          for (const listener of p2KeyboardListeners) {
            try { listener() } catch { /* 设置面板异常不能影响引擎保存 */ }
          }
        }
      }
    }
    /*
      先补座位：2P~4P 的手柄映射、2P 小键盘、红白机连发（见 ejsSeats.ts）。引擎此刻已经读完
      存档里的控制设置，补的只是缺的；玩家配过的座位不动。补完下面的迁移 / 保存会一并落盘。
    */
    const seats = repairEjsSeats(emu, options.platform, core)
    previousP2 = readArcadeP2Keys(emu.controls, engineKeyLookup(emu))
    const seatsChanged = seats.restored.length + seats.seatPads.length + seats.p2Keys > 0
    if (seatsChanged) {
      console.info(`[emulatorjs] 补齐输入：连发 ${seats.restored.join(',') || '—'}，手柄座位 ${seats.seatPads.join(',') || '—'}，2P 键盘 ${seats.p2Keys} 颗`)
    }
    // 必须先判迁移再首次 publish；publish 会把记录升级到当前代次。
    const migrated = migrateDefaultKeyboard(emu)
    const repaired = options.platform === 'arcade'
      ? repairLegacyArcadeKeyCollisions(emu.controls?.[0], emu.defaultControllers?.[0])
      : []
    const p2PreferenceApplied = restoreP2Preference(emu)
    if (repaired.length) {
      console.info(`[emulatorjs] 已修复旧街机重复键位：libretro ${repaired.join(', ')}，避免 J/K/I 一次触发两路输入`)
      saveControls(emu)
    } else if ((seatsChanged || p2PreferenceApplied) && (!migrated || p2PreferenceApplied)) {
      saveControls(emu)
    } else if (!migrated) {
      syncKeyboardMap()
    }
  }

  /** 外层工具栏的一键恢复。行为与引擎改键面板里的 Reset 相同，并立即更新操作说明。 */
  const resetControls = () => {
    const emu = emuOf()
    if (!emu?.defaultControllers) return
    try {
      emu.stopAllAutofire?.()
      emu.controls = JSON.parse(JSON.stringify(emu.defaultControllers)) as NonNullable<EjsEmulator['controls']>
      if (options.platform === 'arcade') {
        setArcadeP2GameOverride(emu.getLocalStorageKey?.(), true)
        setArcadeP2ManagedKeys(emu.getLocalStorageKey?.(), null)
      }
      saveControls(emu)
    } catch (error) {
      console.warn('[emulatorjs] 恢复默认键位失败，保留现有设置：', error)
    }
  }

  /**
   * 引擎那些元素**属于 iframe 那个 realm**，所以 `instanceof HTMLElement` 恒为 false ——
   * 父窗口的 HTMLElement 和 iframe 里的不是同一个构造函数。
   * 拿它当判据的话，能力会被静默摘掉、按钮永远点不动（这个坑当场踩过一次）。
   * 按形状认：能写 style.display 就够我们用了。
   */
  const canSetDisplay = (el: HTMLElement | undefined): el is HTMLElement =>
    typeof el?.style?.display === 'string'

  /**
   * 存档能力必须**真调一次**才算数。
   *
   * 光看 `typeof gameManager.getState === 'function'` 查不出任何问题 —— 那是类方法，
   * 永远在。真正会断的是它内部依赖的核心导出：引擎自建自 main（自称 4.3.0-pre）走
   * `Module.EmulatorJSGetState`，而 cores/ 里 npm 发布版的核心只导出老 ABI 的
   * `save_state_info`，对不上时 getState() 抛 TypeError，玩家点保存只看到引擎那句
   * 红字「FAILED TO SAVE STATE」，而按钮一直亮着。
   * 这个不匹配已经由 scripts/patch-emulatorjs.mjs 的「存档 ABI 回退」补住，
   * 这里是第二道闸：升级引擎忘了重跑补丁时，至少按钮会自己灭掉。
   *
   * 失败不当场下结论：有些核心要跑过几帧才给得出存档，开局那一瞬取到的是空的。
   * 先隔 1.5s 复查一次，两次都不行才摘掉能力并重新广播。
   */
  const probeSaveState = (retry = true, supportOnly = false) => {
    if (destroyed || !caps.has('saveState')) return
    let queryFailed = false
    // 核心自己就说不支持（街机的一些驱动），不用等重试，当场摘掉
    try {
      const gm = emuOf()?.gameManager
      if (typeof gm?.supportsStates === 'function' && !gm.supportsStates()) {
        caps.delete('saveState')
        options.onCaps?.(caps)
        return
      }
    } catch {
      queryFailed = true
    }
    // 只问「支不支持」、不真的取一次状态（见下面 skipEagerStateProbe 的说明）
    if (supportOnly && !queryFailed) return
    if (supportOnly && queryFailed) {
      if (retry) window.setTimeout(() => probeSaveState(false, true), 1500)
      else {
        caps.delete('saveState')
        options.onCaps?.(caps)
      }
      return
    }
    let ok = false
    try {
      const gm = emuOf()?.gameManager
      ok = Boolean(gm && (options.platform === 'arcade' ? hasEjsManagerState(gm, true) : gm.getState?.()?.length))
    } catch (e) {
      logEngine(`[probeSaveState] ${e instanceof Error ? e.message : String(e)}`)
      // 自己主动调用核心时抛的 WASM 陷阱不会经过 iframe 的 console/error 探针。
      // 不能只摘掉存档按钮却把已死亡的 NDS 主循环继续显示为“运行中”。
      if (options.platform === 'nds' && isNdsWasmCrash('', e)) reportCoreCrash(e instanceof Error ? e.message : String(e), wasmCrashStack(e))
      ok = false
    }
    if (ok) return
    if (retry) {
      window.setTimeout(() => probeSaveState(false), 1500)
      return
    }
    caps.delete('saveState')
    options.onCaps?.(caps)
  }

  let psxDiscBooting = false
  const selectPsxDisc = (index: number): boolean => {
    const gm = emuOf()?.gameManager
    try {
      const count = Number(gm?.getDiskCount?.())
      if (!preparedPsxRange?.multiDisc || !Number.isInteger(count) || count < 2 ||
          !Number.isInteger(index) || index < 0 || index >= count ||
          typeof gm?.setCurrentDisk !== 'function') return false
      const previous = Number(gm.getCurrentDisk?.())
      // 原生换盘调用可能立即读盘，先提升新盘预读优先级。
      preparedPsxRange.selectDisc?.(index)
      let current: number
      try {
        gm.setCurrentDisk(index)
        current = Number(gm.getCurrentDisk?.())
      } catch (error) {
        if (Number.isInteger(previous)) preparedPsxRange.selectDisc?.(previous)
        throw error
      }
      if (current !== index && Number.isInteger(previous)) preparedPsxRange.selectDisc?.(previous)
      return current === index
    } catch (error) {
      logEngine(`[psx] 切换光盘失败：${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  /**
   * 把电池存档从核心刷进 /data/saves（随后由 IDBFS 的 autoPersist 同步进 IndexedDB）。
   * 幂等且便宜：一份 .srm 通常几十到一百多 KB，写重复内容也没关系。
   */
  const flushSaveFiles = () => {
    if (!started) return
    try {
      const gm = emuOf()?.gameManager
      gm?.saveSaveFiles?.()
      if (batterySync && gm?.FS) {
        let savePath: string | undefined
        try {
          savePath = gm.getSaveFilePath?.()
        } catch {
          savePath = undefined
        }
        void batterySync.push(gm.FS as unknown as BatteryFs, savePath, core)
      }
    } catch (e) {
      logEngine(`[saveFiles] ${e instanceof Error ? e.message : String(e)}`)
      if (options.platform === 'nds' && isNdsWasmCrash('', e)) reportCoreCrash(e instanceof Error ? e.message : String(e), wasmCrashStack(e))
    }
  }

  /**
   * 页面转入后台时补刷一次。
   *
   * 这是最要紧的一个时点：切标签页、最小化、手机按 home —— 移动端浏览器常常从这个
   * 状态直接把页面回收掉，玩家再回来就发现存档退回上一次自动保存。这时页面还活着，
   * autoPersist 的异步同步跑得完，和 destroy 那一刀不一样。
   */
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') flushSaveFiles()
  }

  /**
   * 核心跑起来之后核对一遍能力。
   * EmulatorJS 的版本（尤其走 CDN 的 stable/latest）随时可能变，
   * 与其让工具栏亮着一个点了没反应的按钮，不如按实际存在的方法把它摘掉。
   */
  const refineCaps = () => {
    const emu = emuOf()
    if (!emu) return
    if (typeof emu.pause !== 'function' || typeof emu.play !== 'function') caps.delete('pause')
    if (typeof emu.setVolume !== 'function' && !('volume' in emu)) caps.delete('volume')
    if (typeof emu.gameManager?.getState !== 'function') caps.delete('saveState')
    const gameManager = emu.gameManager
    let canControlDiscs = false
    try {
      canControlDiscs = options.platform === 'psx' && preparedPsxRange?.multiDisc === true &&
        typeof gameManager?.getDiskCount === 'function' && typeof gameManager.getCurrentDisk === 'function' &&
        typeof gameManager.setCurrentDisk === 'function' && Number(gameManager.getDiskCount()) > 1
    } catch {
      canControlDiscs = false
    }
    if (canControlDiscs) caps.add('discControl')
    else caps.delete('discControl')
    // 改键面板是 createBottomMenuBar() 里建的。我们只用 CSS 把那条栏藏了、没删，
    // 所以正常情况下它一定在；真没有（引擎换了实现）就把按钮摘掉，别亮一个点了没反应的
    if (!canSetDisplay(emu.controlMenu)) caps.delete('remapKeys')
    if (!canvasOf()) {
      caps.delete('screenshot')
      caps.delete('record')
    }
    options.onCaps?.(caps)
    const skipEagerStateProbe = (options.platform === 'psx' && core === PSX_CHD_CORE) || core === 'melondsds' ||
      isMameCurrentCore(core) || (options.platform === 'arcade' && typeof gameManager?.supportsStates === 'function')
    /*
     * Beetle PS1 会先开始出画面、再准备序列化器。这个阶段主动取状态虽然会被捕获，
     * 但核心仍会向控制台写一条“Failed to save state”，让正常开局看起来像故障。
     * 真正由玩家触发的存档仍会走 saveState() 的错误处理；这里只是不拿一次假保存
     * 来探测工具栏能力。
     *
     * melonDS DS 同理，而且代价更大：一次 getState() 要序列化约 19.7MB，开局探测（含 1.5s
     * 后的复查）就是两份整机快照。两个自建核心链接的 EJS RetroArch 把 save_state_info()
     * 的说明写在**栈上的局部数组**里返回，失败分支的文字在 JS 读到时已被覆盖，于是控制台
     * 出现「Failed to save state! 댟」这种乱码。这两个核心只问 supportsStates()。
     *
     * 街机核心也可能在首帧阶段尚未准备好序列化器，或为探测分配大块内存。
     * 有能力查询时只读查询结果，真正保存时再处理核心返回的错误。
     * mame-current 链接的是同一个 RetroArch，线上《铁拳》开局两次探测各打一条
     * 「Failed to save state! invalid core option save-save-interval…」残片；System 11 这类
     * 3D 板子一份快照也不小，同样只问能力。
     */
    if (!skipEagerStateProbe) probeSaveState()
    else probeSaveState(true, true)
  }
  /** 服务端下发的房间令牌，上传存档要用 */
  let stateToken = ''
  /** 信令最后一次 connect_error 的时间。轮询靠它区分「握手慢」和「连不上」 */
  let signalErrorAt = 0
  /**
   * 服务端对 open-room / join-room 的拒绝原因（ack 的第一个参数）。
   *
   * 引擎收到拒绝只闪一句「Room error: …」或弹自己的对话框，适配器以前完全不知道，干等 20 秒后
   * 报「信令服务器没有回应」—— 2026-11-07 智利玩家对《恐龙快打》连试 13 次，每次都是这句，
   * 而真正的原因是房间早就不在了；单人游戏（players=1）开房被拒也报成同一句。
   */
  let roomAckError = ''
  /**
   * 联机握手到了哪一步，超时时写进启动诊断包。「联机没有连上」两周 100 多次，以前只知道等满了 20 秒，
   * 分不出是信令没连上、房间请求没发出去，还是发出去了服务端没回。
   */
  const netTrace = {
    connectedAt: 0, lastError: '', emitted: '', emittedAt: 0, ackAt: 0, ack: '',
    /** io() 被调了几次（引擎每次开房 / 进房各一次）；0 说明引擎压根没建 socket */
    sockets: 0,
    /** connect_error 次数：一次握手超时不算没救，连着几次才算 */
    errors: 0,
    /** 没连上就断开、被拦下来改走自动重连的次数 */
    earlyCloses: 0,
  }
  /** 上次刷新 EJS_netplayICEServers 的时间，见 ICE_REFRESH_MS */
  let lastIceAt = 0
  /**
   * 把 room-token 的监听挂到 socket **诞生的那一刻**。
   *
   * 服务端是在 open-room / join-room 的 ack 之后紧接着发 room-token 的，前后差几毫秒；
   * 而下面那个一秒一次的轮询要等看到 n.socket 才挂监听 —— 十有八九已经错过了。
   * 错过的后果：上传存档没有令牌可用，房主的进度托管整个不工作。
   * 所以在 EmulatorJS 调 io() 建 socket 的瞬间就把监听挂上：把 iframe 里的 io 包一层 Proxy，
   * 函数上挂着的那些属性（io.connect、io.Manager…）Proxy 会原样透出去。
   */
  const hookRoomToken = (win: Window & Record<string, unknown>) => {
    /*
      ⚠️ 不能只在这里给 win.io 赋一次值：emulator.min.js 自带一份 socket.io 客户端，加载时会把
      全局 io 原样覆盖，这层包装连同 slug 补丁、room-token、握手轨迹全部失效（2026-11-11 线上取证，
      见 netplaySocketHook.ts）。installIoHook 把 io 钉成访问器，后来者赋的值也先经过 wrapIo。
    */
    installIoHook(win, wrapIo)
  }
  const wrapIo = (realIo: (...a: unknown[]) => unknown) => {
    const proxy = new Proxy(realIo, {
      apply(target, thisArg, rawArgs) {
        netTrace.sockets++
        const args = withSignalTimeout(rawArgs, SIGNAL_CONNECT_TIMEOUT_MS)
        const sock = Reflect.apply(target, thisArg, args) as {
          on?: (ev: string, cb: (d: unknown) => void) => void
          emit?: (event: string, ...args: unknown[]) => unknown
        } | undefined
        try {
          /**
           * EmulatorJS 的 open-room 只发数字 game_id 和客户端自己决定的 maxPlayers。
           * 服务端要按后台 games.players 定人数，就必须知道稳定的 slug，并核对 slug 的散列
           * 确实等于 game_id。这里在 socket 发包的最后一刻补字段，不改上游压缩产物；
           * 房主迁移时重新开房也会经过同一层，所以不会漏掉第二次开房。
           */
          if (sock?.emit) {
            const addSlug = Boolean(options.gameSlug && !options.gameSlug.startsWith('local:'))
            const realEmit = sock.emit.bind(sock)
            sock.emit = (event: string, ...emitArgs: unknown[]) => {
              const roomEvent = event === 'open-room' || event === 'join-room'
              const ack = emitArgs[emitArgs.length - 1]
              if (roomEvent) {
                netTrace.emitted = event
                netTrace.emittedAt = Date.now()
                diagLog('netplay', 'info', `发出 ${event}（信令${(sock as { connected?: boolean }).connected ? '已连上' : '未连上，进发送缓冲'}）`)
              }
              if (roomEvent && typeof ack === 'function') {
                emitArgs[emitArgs.length - 1] = (error: unknown, ...rest: unknown[]) => {
                  netTrace.ackAt = Date.now()
                  netTrace.ack = error ? (typeof error === 'string' ? error : safeStr(error)) : 'ok'
                  diagLog('netplay', 'info', `${event} 回执：${netTrace.ack}，用时 ${netTrace.ackAt - netTrace.emittedAt}ms`)
                  if (error) {
                    roomAckError = typeof error === 'string' ? error : safeStr(error)
                    logEngine(`[netplay] ${event} 被服务端拒绝：${roomAckError}`)
                  }
                  return (ack as (...a: unknown[]) => unknown)(error, ...rest)
                }
              }
              /*
                以观众身份进房要告诉服务端：以前只在本地把输入掐掉，服务端照样记成玩家，
                于是观众占着一个手柄位，点「上场」又直接成功，绕过房主同意（2026-11-14）。
              */
              const asSpectator = event === 'join-room' && netplay?.role === 'spectator'
              if ((addSlug || asSpectator) && roomEvent
                && emitArgs[0] && typeof emitArgs[0] === 'object' && !Array.isArray(emitArgs[0])) {
                const payload = emitArgs[0] as Record<string, unknown>
                const rawExtra = payload.extra
                const extra = rawExtra && typeof rawExtra === 'object' && !Array.isArray(rawExtra)
                  ? rawExtra as Record<string, unknown>
                  : {}
                emitArgs[0] = {
                  ...payload,
                  extra: {
                    ...extra,
                    ...(addSlug ? { game_slug: options.gameSlug } : {}),
                    ...(asSpectator ? { role: 'spectator' } : {}),
                  },
                }
              }
              return realEmit(event, ...emitArgs)
            }
          }
          sock?.on?.('room-token', (d: unknown) => {
            const token = (d as { token?: string } | null)?.token
            if (!token) return
            stateToken = token
            netplay?.onToken?.(token)
          })
          hookSeatEvents(sock, (e) => netplay?.onSeatEvent?.(e))
          // 信令连不上时引擎只在自己的弹窗里闪一句 "Connect error"，适配器这边什么都不知道，
          // 下面的轮询看到 socket 没连上就按「房主断线」处理 —— 排查时至少要在引擎日志里留下真相。
          // 重连每次都会触发，只记第一次
          let signalErrorLogged = false
          sock?.on?.('connect', () => {
            if (!netTrace.connectedAt) diagLog('netplay', 'info', '信令已连上')
            netTrace.connectedAt = Date.now()
          })
          sock?.on?.('disconnect', (reason: unknown) => diagLog('netplay', 'warn', `信令断开：${safeStr(reason)}`))
          sock?.on?.('connect_error', (e: unknown) => {
            signalErrorAt = Date.now()
            netTrace.errors++
            netTrace.lastError = safeStr(e).slice(0, 160)
            if (signalErrorLogged) return
            signalErrorLogged = true
            logEngine(`[netplay] 信令连接失败：${safeStr(e)}`)
          })
          // 必须挂在上面那几条之后：它只拦之后注册的 disconnect（引擎的 leaveRoom），我们自己的日志照记
          guardPreConnectDisconnect(sock, (reason) => {
            netTrace.earlyCloses++
            diagLog('netplay', 'warn', `信令没连上就断了（${safeStr(reason)}），交给 socket.io 自动重连，不让引擎退房`)
          })
        } catch {
          /* 不是 socket.io 的 socket？那就算了，轮询那边还有一次兜底 */
        }
        return sock
      },
    })
    ;(proxy as unknown as { __8bit: boolean }).__8bit = true
    return proxy
  }
  /** 关页面前补传存档用 */
  let flushState: (() => void) | null = null
  /** 引擎日志探针。街机 ROM 排查全靠它 —— 详见 installErrorTap */
  let errorTap: { lines: string[] } | null = null
  let arcadeStateLoader: ReturnType<typeof createArcadeStateLoader> | null = null
  let arcadeLoadWaiting = false
  const arcadeLoadPlayback = createArcadeLoadPlayback(emuOf)
  const settleArcadeLoad = () => {
    // 核心日志可能在 WASM 反序列化的调用栈内发出，等这一轮返回后再暂停。
    queueMicrotask(() => {
      if (!destroyed && !arcadeStateLoader?.busy()) {
        try { arcadeLoadPlayback.settle() } catch { /* 核心可能已退出。 */ }
      }
    })
  }
  /** 本地读档和联机接管共用异步确认，避免把核心接受任务误当作已恢复。 */
  const loadArcadeState = async (gm: EjsGameManager, bytes: Uint8Array) => {
    if (arcadeStateLoader?.busy()) throw new Error(rt.ejsArcadeLoadPending)
    if (!matchesArcadeStateSize(bytes, gm)) throw new Error(rt.ejsStateLoadFailed)
    const fs = gm.FS
    const nativeLoad = gm.functions?.loadState
    if (!fs?.unlink || !nativeLoad) throw new Error(rt.ejsStateLoadFailed)
    if (!arcadeStateLoader) {
      arcadeStateLoader = createArcadeStateLoader({
        write: (path, state) => fs.writeFile(path, state),
        remove: (path) => fs.unlink?.(path),
        submit: (path) => {
          gm.clearEJSResetTimer?.()
          // 此 ABI 返回传入值，核心随后异步读文件，不能据此报告已恢复。
          if (nativeLoad.call(gm.functions, path, 1) !== 1) throw new Error(rt.ejsStateLoadFailed)
        },
        onFailure: () => {
          settleArcadeLoad()
          // 已返回后才收到的异步失败仍需提示玩家。
          if (!destroyed && !arcadeLoadWaiting) options.onSaveWarning?.(rt.ejsStateLoadFailed)
        },
        onRead: settleArcadeLoad,
        onTimeout: settleArcadeLoad,
        schedule: (fn) => window.setTimeout(fn, 10_000),
        cancel: (timer) => window.clearTimeout(timer),
      })
    }
    arcadeLoadPlayback.begin()
    arcadeLoadWaiting = true
    try {
      const result = await arcadeStateLoader.load(bytes)
      if (result === 'timeout') throw new Error(rt.ejsArcadeLoadUnconfirmed)
      if (result !== 'read') throw new Error(rt.ejsStateLoadFailed)
    } catch (error) {
      arcadeLoadPlayback.settle()
      throw error
    } finally {
      arcadeLoadWaiting = false
    }
  }
  /** 登记 iframe 的网络记录给启动诊断包；销毁时调用会先拍快照 */
  let stopFramePerf: (() => void) | null = null
  /** NDS 按核心帧计数监测持续性能；会话销毁时一并停止。 */
  let stopNdsPerformanceWatch: (() => void) | null = null
  let lastStageName = ''
  /**
   * 往引擎日志里补一条我们自己的观察。
   * 探针只收 iframe 里的 console，适配器这一侧抓到的异常（比如取存档抛的 TypeError）
   * 进不去，但那恰恰是排查时最想看到的一条，所以手动塞进同一个缓冲区。
   */
  const logEngine = (line: string) => {
    diagLog('adapter', 'warn', line)
    if (!errorTap) return
    errorTap.lines.push(line.slice(0, 500))
    if (errorTap.lines.length > LOG_LIMIT) errorTap.lines.shift()
  }
  const reportedErrors = new Set<string>()
  /**
   * 一次启动只能向播放器上报一个终止错误。核心常把同一根因拆成多行（例如 MAME 先报
   * parent path、再报 No Driver Loaded）；连续 onError 会同时触发重试与错误态，旧会话的
   * 第二条回调甚至可能盖到新会话上。用这道闩把整条失败链收成一个终态。
   */
  let loadFailed = false
  let crashReported = false
  /**
   * 引擎最近一次走 exit 流程的时刻（EJS.on('exit')）。exit 会在 1 秒后 `Module.abort()`，
   * 那句 `Aborted(undefined)` 是计划内的收尾，不能报成核心崩溃（见 ejsUnloadGuard.ts）。
   */
  let engineExitAt = 0
  /** 卸掉 iframe 上那条拦引擎自动退出的 beforeunload（见 ejsUnloadGuard.ts） */
  let stopUnloadGuard: (() => void) | null = null
  /** 开局前的致命错误：报上去并停掉轮询（播放器收到 onError 会把这局拆掉） */
  /** 这一局的引擎是不是从大陆加速入口取的（挂载时定下，失败后标记，下一局退回同源） */
  watchEjsEdge()
  const usedEjsEdge = ejsUsingEdge()
  /**
   * keepEdge：这次失败与引擎从哪条线路取无关（ROM 下载 / ROM 内容 / iframe 没建出来），不要把
   * 大陆加速入口标成坏的 —— 否则下一局引擎退回同源，大陆走 Cloudflare 取 8MB 核心只有几 KB/s。
   */
  const failLoad = (message: string, scope?: LoadErrorScope, opts: { keepEdge?: boolean } = {}) => {
    // 核心陷阱已经走 onCoreCrash（换兼容核心）时，紧随其后的 FATAL 文本（Failed to start game）不能再报
    // onError，否则播放器会对同一次崩溃再做一轮重试 + 换语言 ROM。
    if (destroyed || started || loadFailed || crashReported) return
    loadFailed = true
    stopStartWatch()
    // 开局前报错时大陆加速入口可能是原因：自动重试改走同源（paths.ts 的 ejsBase）。
    // 「卡住」除外：大陆走 Cloudflare 取 8bitgo.com 的大文件实测只有几 KB/s（paths.ts 注释），
    // 卡住多半是慢网或冷编译，退回同源只会让重试必然再卡一次。入口脚本真加载不了另有一处标记。
    const stalled = message.startsWith(rt.ejsStalled.split('{stage}')[0])
    // 内存不足同理：浏览器给不出地址空间，和从哪条线路取的引擎无关
    const outOfMemory = message === rt.ejsOutOfMemory || message === rt.ejsOutOfMemory32bit || isLowmemOomMessage(message)
    // 配置 / 浏览器本地读取错误与边缘线路无关；尤其核心 arraybuffer 的 NotReadableError 不能让整页退回慢线路。
    if (usedEjsEdge && !stalled && !outOfMemory && scope !== 'config' && !opts.keepEdge) markEjsEdgeFailed()
    // 引擎读预下载好的 ROM Blob 读不出：这台浏览器的 Blob 存储坏了，自动重试 / 换语言 ROM 改走内存
    if (scope !== 'config' && preparedRomBlob && !memoryRomOf(preparedRomBlob) && isNativeBlobReadMessage(message)) {
      markRomBlobStorageBroken('引擎读 ROM ')
    }
    options.onError?.(message, scope)
  }
  /**
   * PS1 Range 读盘的致命错误可能在开局前、也可能在游戏中途到来（同步 XHR 缺片读不出）。
   * 开局前走 failLoad（同一道闩，线路与 ROM 内容无关所以 keepEdge）；开局后仍要拆这局（读不到盘没法继续），
   * 但同样只报一次 —— 多张盘 / 多个缺片会各报一遍，以前每一遍都直接 onError，播放器对同一根因重试好几轮。
   */
  const reportStreamFatal = (message: string) => {
    if (destroyed) return
    if (!started) {
      failLoad(message, 'runtime', { keepEdge: true })
      return
    }
    if (loadFailed || crashReported) return
    loadFailed = true
    options.onError?.(message, 'runtime')
  }
  /**
   * 同一句话可能被核心打好几遍，只报第一次，免得把界面刷成一片红。
   *
   * ⚠️ 只在**开局前**往上报。播放器收到 onError 会把这局拆掉（进度全丢），而 FATAL_PHRASES
   * 那几个词（missing / failed to load / bios…）在游戏跑起来之后照样会出现 —— 比如玩家
   * 手动载入一份不兼容的即时存档，核心打一行 "Failed to load state"，就因为这一句把
   * 正在玩的游戏毙掉，是惩罚而不是报错。跑起来之后的错误只进日志探针。
   */
  const reportEngineError = (line: string) => {
    if (destroyed || !line || reportedErrors.has(line)) return
    reportedErrors.add(line)
    if (started) {
      logEngine(`[engine] ${line}`)
      return
    }
    const recent = (errorTap?.lines ?? []).slice(-12).join('\n')
    const lowLine = line.toLowerCase()
    if (/failed to load emulator\.min\.js/.test(lowLine)) {
      // 主入口失败后 loader.js 还会尝试备用入口；此时拆 iframe 会抢断正常回退。
      logEngine(`[entry] EmulatorJS 主入口加载失败，正在尝试备用入口；当前线路：${usedEjsEdge ? 'EdgeOne' : '同源'}`)
      return
    }
    if (/failed to load emulator\.js/.test(lowLine)) {
      // 等待 loader.js 的最终错误，避免把一次可恢复的入口故障升级成整局失败。
      logEngine('[entry] EmulatorJS 备用入口加载失败，等待引擎完成失败确认')
      return
    }
    if (/emulatorjs failed to load\. check for missing files/.test(lowLine)) {
      const importCause = (errorTap?.lines ?? []).filter((l) => /\[ejs\] import \S+ failed:/i.test(l)).slice(-1)[0]
      logEngine(`[entry] EmulatorJS 入口脚本加载失败；当前线路：${usedEjsEdge ? 'EdgeOne' : '同源'}${importCause ? `；原因：${importCause.slice(0, 300)}` : ''}`)
      return failLoad(fmt(rt.ejsLoadFailed, { path: EJS_PATH }), 'runtime')
    }
    // 浏览器给不出 WASM 内存：重下多少遍都一样，告诉玩家关掉别的标签页
    /*
      32 位浏览器（Win7 / 8.1 上的 Chrome 109 常见）的渲染进程只有 2～4GB 地址空间，连核心起步的 128MB
      都划不出来；重试、关标签页都救不了，'config' 让播放器别原地重试，直接告诉玩家换 64 位浏览器。
    */
    if (isOutOfMemoryText(`${line}\n${recent}`)) {
      const bits = browserBitness()
      /*
        失败这一刻实测还能划出多大一块（memoryRecovery.ts）。以前只有低内存核心失败时才测，
        2026-11-16 PS1 那两份现场（#780 / #783，pcsx_rearmed）就只剩一句「分配不出」，分不清是整个进程都给不出、
        还是只差核心起步那 512 MiB。核心声明的起步内存一起记，下一份现场直接对得上差多少。
      */
      const ceiling = probeWasmMemoryCeilingMB()
      const declaredPages = preflightPagesFor(emulatorJsCoreFileFor(core))
      logEngine(`[memory] 分配不出 WASM 内存；浏览器位数 ${bits ?? '未知'}；核心 ${core}${declaredPages ? `（起步 ${declaredPages * WASM_PAGE_BYTES / 1048576}MB）` : ''}；此刻还能新建约 ${ceiling === null ? '未知' : `${ceiling}MB`}`)
      /*
        默认 FBNeo 起步就要一整块 128 MiB、默认 PCSX 要 512 MiB：先让播放器换低内存核心重开（fbneoLowmem.ts /
        psxLowmem.ts），32 位浏览器也先试这一步 —— 那两个核心就是为它们做的。播放器接手了就不再报 onError。
      */
      if (!destroyed && !started && !loadFailed && !crashReported && options.onOutOfMemory?.(core, line)) {
        loadFailed = true
        stopStartWatch()
        return
      }
      if (bits === '32') return failLoad(rt.ejsOutOfMemory32bit, 'config')
      /*
        MAME-current 没有可替换的低内存构建。2026-11-22 #2975 / #2978 在同一页重复下载、解压、编译 242MB 核心，
        可用 WASM 余量已降到 128–256MB，第二次仍是同一 OOM。直接重试只会再占一轮内存；交给播放器做一次有界的
        干净页面重开（isMemoryPressureMessage），释放旧 iframe / ROM 副本后再试，其他核心仍保留原来的单次重试。
      */
      if (core === 'mame-current') {
        logEngine(`[memory] mame-current 无低内存替代核心；跳过同页重复实例化；此刻可新建约 ${ceiling === null ? '未知' : `${ceiling}MB`} WASM`)
        return failLoad(rt.ejsOutOfMemory, 'config')
      }
      /*
        低内存核心（FBNeo 起步 72 MiB / PCSX 起步 64 MiB）也分配不出：这是浏览器 / 设备环境给不出地址空间，原地重试同一个核心
        只是再等十秒撞同一个错（2026-11-14 大陆 Chrome 114 / Android 12、8GB 内存《拳皇97》：两轮都在
        instantiate 报 Out of memory）。'config'：不自动重试、不换 ROM，告诉玩家更新或换浏览器；手动重试仍可点。
      */
      if (core === FBNEO_LOWMEM_CORE || core === PSX_LOWMEM_CORE) {
        const vendor = vendorBrowserName(navigator.userAgent || '')
        logEngine(`[memory] 低内存核心也失败；厂商浏览器 ${vendor ?? '否'}`)
        return failLoad(lowmemOomMessage(vendor), 'config')
      }
      // 'runtime'：可以原地重试一次（别的标签页可能刚释放了内存），但换 ROM / 换语言版本毫无意义
      return failLoad(rt.ejsOutOfMemory, 'runtime')
    }
    if (core === 'mame-current' && isMameArchiveWorkerAbortText(line)) {
      // #2974 的 7z Worker 在明确 abort 后没有后续进度，直到看门狗超时；错误形态只证明解包中止，不能据此声称 OOM。
      const msg = `MAME 7z extraction worker aborted; cause unconfirmed: ${line}`
      logEngine(`[mame] 7z 解包 Worker 已中止；根因未确认，停止同页重试并提前结束启动：${line}`)
      return failLoad(fmt(rt.ejsEngineError, { msg }), 'config')
    }
    /*
      建不出 WebGL：浏览器关了硬件加速或 GPU 被拉黑。重下 ROM、换语言版本都没用，'config' 让播放器
      别原地重试也别换 ROM。现场再建一次试试：建得出说明只是一时（上下文太多 / GPU 进程重启），照常重试。
    */
    if (isOutdatedGraphicsDriverText(line)) {
      logEngine(`[webgl] 引擎报显卡驱动过时；WebGL2 ${canCreateWebgl2() ? '能建' : '建不出'}；核心 ${core}`)
      return failLoad(rt.ejsWebglUnavailable, 'config')
    }
    if (isWebglUnavailableText(`${line}\n${recent}`)) {
      const webglNow = canCreateWebgl()
      logEngine(`[webgl] 核心建不出 WebGL 上下文；现在再建一次：${webglNow ? '能建' : '仍建不出'}`)
      if (!webglNow) return failLoad(rt.ejsWebglUnavailable, 'config')
    }
    const nativeBlobReadError = isNativeBlobReadMessage(`${line}\n${recent}`)
    if (nativeBlobReadError && /error downloading core\s*\(/i.test(line)) {
      // NotReadableError 来自 melondsds-wasm.data 等核心响应时，不是预下载 ROM Blob 坏了。
      // 这类本地读取错误重下 120 秒 NDS ROM、切 ROM 语言或退 EdgeOne 都不会修复；不污染 ROM / 线路状态，也停止自动重试。
      logEngine(`[download] 核心响应读取报 NotReadableError；不标记 ROM Blob / 加速线路故障：${line}`)
      return failLoad(fmt(rt.ejsEngineError, { msg: line }), 'config')
    }
    /*
      「Error loading EmulatorJS runtime」= 核心脚本跑完却没定义 EJS_Runtime。几秒内就报，且同一位玩家
      连报十次（2026-11-08《拳皇 97 风云再起 Plus》一分钟 10 次）—— 引擎直接从 IndexedDB 拿了一份坏核心，
      重试永远拿到同一份。撤掉清理记账，播放器自动重试时 purgePoisonedEngineCache 会先清空引擎缓存再下载。
    */
    if (/error loading emulatorjs runtime/i.test(line)) {
      try { localStorage.removeItem(EJS_CACHE_PURGED_KEY) } catch { /* 存储不可用时每局本来就会清 */ }
    }
    /*
      引擎缓存里的「已解压核心」缺了 .wasm（2026-11-30 印度 Android 10、2GB《铁拳 2》mame-current 三局，诊断包 #4483 / #4484）：
      processCore 拿不到 wasm，wasmBinary 是 undefined，Emscripten 按 locateFile 把文件名当相对地址去取，
      游戏页下的 /games/…/mame-current_libretro.wasm 404，报「both async and sync fetching of the wasm failed」。
      每局都 core_cache_hit，重试永远拿到同一份坏缓存。第一次：撤掉清理记账，播放器重试时先清空引擎缓存再下载解压；
      同一会话第二次仍缺 wasm，说明解压本身拿不全（大核心在小内存设备上最常见），停止自动重试，免得反复下几百 MB。
    */
    if (/both async and sync fetching of the wasm failed/i.test(`${line}\n${recent}`)) {
      const marker = `8bitgo.ejs.wasmMissing:${core}`
      let seen = false
      try { seen = sessionStorage.getItem(marker) === '1'; sessionStorage.setItem(marker, '1') } catch { /* 存储不可用：按第一次处理 */ }
      if (!seen) {
        try { localStorage.removeItem(EJS_CACHE_PURGED_KEY) } catch { /* 存储不可用时每局本来就会清 */ }
        logEngine(`[core] 缓存里的 ${core} 核心缺少 wasm；清空引擎缓存后重新下载`)
        return failLoad(fmt(rt.ejsEngineError, { msg: line }), 'runtime')
      }
      const mem = typeof navigator !== 'undefined' ? (navigator as Navigator & { deviceMemory?: number }).deviceMemory : undefined
      logEngine(`[core] 清缓存重下后 ${core} 仍缺 wasm；设备内存 ${mem ?? '未知'}GB，停止自动重试`)
      return failLoad(mem !== undefined && mem <= 4 ? rt.ejsOutOfMemory : fmt(rt.ejsEngineError, { msg: line }), 'config')
    }
    // 街机的两类根因给玩家能看懂的话；同一个包重下一遍不会变好，跳过原地重试，直接让播放器试备用 ROM
    const arcadeFatal = options.platform === 'arcade' ? arcadeFatalKind(line) : null
    if (arcadeFatal === 'unknown-set') return failLoad(fmt(rt.ejsArcadeUnknownSet, { msg: line }), 'deterministic')
    if (arcadeFatal === 'missing-files') return failLoad(fmt(rt.ejsArcadeMissingFiles, { msg: line }), 'content')
    /*
      引擎读预下载 ROM 时 Blob 读不出（Chromium 走 new Response(blob) 后，NotReadableError 只出现在引擎的
      「Failed to fetch non-http URL」那一行，上报的却是「网络错误」）：同样记下 Blob 存储已坏，按运行时故障
      原地重试一次，重试改走内存 ROM，不去换语言 ROM。
    */
    /*
      Chromium 读不出预下载的 ROM Blob 时，引擎那一行有时不是 NotReadableError，而是
      「Failed to fetch non-http URL: blob:… TypeError: Failed to fetch」（2026-12-02 大陆 Chrome 132《拳皇 97》
      27MB Blob 连续两局 30ms 内失败，诊断包 #4563）。这一路只可能是我们交给引擎的 Blob，按同一种坏法处理。
    */
    const engineBlobFetchFailed = /failed to fetch non-http url[^\n]*blob:/i.test(`${line}\n${recent}`)
    if (preparedRomBlob && !memoryRomOf(preparedRomBlob) && (nativeBlobReadError || engineBlobFetchFailed)) {
      markRomBlobStorageBroken('引擎读 ROM ')
      return failLoad(fmt(rt.ejsEngineError, { msg: line }), 'runtime')
    }
    /*
      核心下载失败（2026-11-19～20 大陆《拳皇 97 / 2002》《King of Gladiator Plus》fbneo-legacy-wasm.data，
      诊断包 #1599 / #1602 / #1604 / #1714 / #1799，一局 2～6 分钟）：原文只有「Error downloading core (x)」，
      摘要里看不出是 HTTP 错误还是慢网，所以把下载器给的原因附上。包体已经在流、之后失速的（bodyStalled）
      说明 EdgeOne 线路是通的，只是慢 / 断续：不标线路坏，自动重试留在原线路，由续传助手接着已存的整 MiB 分片下；
      以前一律 markEjsEdgeFailed，大陆访客的重试退回 Cloudflare 同源（实测 8MB 核心只有几 KB/s），第二轮必然再失败。
      HTTP 错误 / 截断响应 / 连响应头都没等到的，仍按线路故障退回同源。
    */
    if (/error downloading core\s*\(/i.test(line)) {
      const cause = coreDownloadFailureCause(errorTap?.lines ?? [])
      // 已有包体时的失速保留 EdgeOne，供 Range 续传；HTTP 错误或始终拿不到响应则记硬故障，
      // 否则刷新 / 下一次访问又会从同一条已失败的线路开始。
      if (!cause.bodyStalled && ejsUsingEdge()) markRuntimeEdgeBad('ejs')
      logEngine(`[download] 核心下载失败；原因：${cause.detail || '未知'}；${cause.bodyStalled ? '包体失速，保留当前线路重试' : cause.httpError ? 'HTTP / 响应异常，退回同源' : '未拿到包体，退回同源'}；线路：${usedEjsEdge ? 'EdgeOne' : '同源'}`)
      const msg = cause.detail ? `${line}: ${cause.detail}` : line
      return failLoad(fmt(rt.ejsEngineError, { msg }), 'runtime', { keepEdge: cause.bodyStalled })
    }
    failLoad(fmt(rt.ejsEngineError, { msg: line }), engineErrorScope(line))
  }
  const reportCoreCrash = (line: string, details?: string) => {
    if (destroyed || crashReported || loadFailed) return
    if (isPlannedEngineExitAbort(line, engineExitAt, Date.now())) {
      logEngine(`[exit] 引擎退出流程收尾的 Module.abort()，不是核心崩溃：${line}`)
      return
    }
    // 裸 Aborted() 可能是当前浏览器进程的内存压力，设备标称内存与位数不足以判断；在崩溃当刻探测可分配的 WASM 地址空间。
    if (!started) {
      const deviceMemory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory
      const bits = browserBitness()
      const ndsBareAbort = options.platform === 'nds' && isNdsBareAbort(line)
      // 已知小内存 / 32 位时不再额外申请一块探针内存，直接走既有恢复提示。
      const knownLowMemory = isLowMemoryAbort(line, deviceMemory, bits)
      const availableWasmMemoryMB = ndsBareAbort && !knownLowMemory ? probeWasmMemoryCeilingMB() : null
      if (ndsBareAbort) {
        logEngine(`[memory] NDS 裸 abort；设备内存约 ${deviceMemory ?? '未知'}GB、浏览器位数 ${bits ?? '未知'}、此刻可新建 WASM 内存约 ${availableWasmMemoryMB === null ? '未知' : `${availableWasmMemoryMB}MB`}`)
      }
      if (knownLowMemory || isLowMemoryAbort(line, deviceMemory, bits, availableWasmMemoryMB)) {
        logEngine(`[memory] 核心 abort；按当前 WASM 内存压力处理，不切兼容核心；核心 ${core}`)
        failLoad(bits === '32' ? rt.ejsOutOfMemory32bit : rt.ejsOutOfMemory, 'config')
        return
      }
    }
    crashReported = true
    stopStartWatch()
    logEngine(`[core-crash] ${core}: ${line}`)
    if (details) logEngine(`[core-crash-stack] ${details}`)
    // 强制刷新后仍然发生同一陷阱：本轮下载的密文不留在 ROM 缓存，下一次访问会再向源站取一份。
    // 刷新那一局之后的重开（romRefreshed）用的还是那份刷新过的 ROM，复现陷阱同样要清。
    if (options.platform === 'gba' && (options.forceRomRefresh || options.romRefreshed) &&
      /table index is out of bounds/i.test(line) && isRomPackUrl(remoteGameUrl)) {
      const cacheKey = romCacheKey(remoteGameUrl)
      if (cacheKey) void discardStoredRom(cacheKey)
    }
    // WASM 已经 trap，不可能靠继续等画面恢复；即使 onGameStart 抢先报了 ready 也必须终止这局。
    if (options.onCoreCrash) options.onCoreCrash(core, line)
    else options.onError?.(line, 'runtime')
  }
  /**
   * 开局前按核心声明的起步内存先分配一次（ejsCoreMemory.ts），给不出就别再下 ROM、别再拉引擎。
   *
   * 2026-11-16 大陆 3G 1.35Mbps《生化危机 3》（诊断包 #780）：358MB 的 PS1 镜像下了 15 分钟，
   * 引擎随后实例化 pcsx_rearmed 才报内存不足 —— 引擎永远在 ROM 交过去之前实例化核心，而我们的预下载
   * 排在引擎之前，失败只能在最后才暴露。`new WebAssembly.Memory` 与实例化走同一条分配路径，同规格一试就知道。
   *
   * 分两处调：下载 ROM 之前（按这局当前的核心）；CHD 读到头、定下最终核心之后（可能从 PCSX 换成 Beetle）。
   * 给不出时：
   *   1. 播放器同意原地换（inPlaceMemoryFallback，PS1 → pcsx_rearmed-lowmem，存档档位不变）就本局直接换，
   *      已经下好、解好的 ROM 原样接着用 —— 不重挂，内存下载模式下也不用把几百 MB 再下一遍；
   *   2. 否则问能不能重挂换核心（onOutOfMemory）；
   *   3. 都不行就按内存不足报，'config'：同一刻原地重试只会再撞一次（V8 在分配失败前已经做过一轮 GC 重试），
   *      播放器只做一次干净页面重开。
   * 返回 false = 已经重挂或报错，调用方停手。
   */
  let preflightPassedCore: string | null = null
  const preflightCoreMemory = (stage: 'before-rom' | 'before-engine'): boolean => {
    if (destroyed || started || loadFailed || crashReported) return false
    if (fbneoJs) return true
    /*
      同一个核心只预检一次：探针建的那块内存要等 GC 才还，正常机器上连着两块 512 MiB 再加核心自己那块，
      临界的机器反而可能被探针挤爆。下载期间内存被占走的情况交给实例化失败后的 onOutOfMemory（ROM 已在缓存里）。
    */
    if (stage === 'before-engine' && core === preflightPassedCore) return true
    const pages = preflightPagesFor(emulatorJsCoreFileFor(core))
    if (pages === null || canAllocateWasmMemory(pages) !== false) {
      preflightPassedCore = core
      return true
    }
    const bits = browserBitness()
    const ceiling = probeWasmMemoryCeilingMB()
    const reason = `开局预检（${stage === 'before-rom' ? '下载 ROM 前' : '加载引擎前'}）：${core} 起步要 ${pages * WASM_PAGE_BYTES / 1048576}MB WASM 内存，此刻分配不出；浏览器位数 ${bits ?? '未知'}；此刻还能新建约 ${ceiling === null ? '未知' : `${ceiling}MB`}`
    logEngine(`[memory] ${reason}`)
    const replacement = options.inPlaceMemoryFallback?.(core)
    if (replacement && replacement !== core) {
      logEngine(`[memory] 本局原地换成 ${replacement}（起步内存小、按需增长；即时存档档位不变）`)
      core = replacement
      reportResolvedCore()
      return preflightCoreMemory(stage)
    }
    if (options.onOutOfMemory?.(core, reason)) {
      loadFailed = true
      stopStartWatch()
      return false
    }
    failLoad(bits === '32' ? rt.ejsOutOfMemory32bit : rt.ejsOutOfMemory, 'config')
    return false
  }
  // 本地文件转成 blob: URL（同源 iframe 可直接访问）；gameName 用原始文件名以保留扩展名
  const isFile = typeof options.game !== 'string'
  // 先冻结原始身份。识别 ROM 时核心可能改变，不能从已经加过后缀的键继续拼接。
  const arcadeBaseSaveKey = options.platform !== 'arcade' ? undefined
    : isFile ? `local:${(options.game as File).name}`
      : options.gameSlug ? parseArcadeSaveKey(options.gameSlug) : undefined
  let arcadeCoreAsset: string | undefined
  const arcadeBuild = () => arcadeCoreBuild(arcadeCoreAsset, EJS_CORE_VERSIONS)
  const arcadeSaveCore = () => fbneoJs ? 'fbneo-js' : core
  const remoteGameUrl = isFile ? '' : (options.game as string)
  let arcadeRomFingerprintValue: string | undefined
  let arcadeBiosIdentityUncertain = false
  let arcadeStorageIsolated = false
  let arcadePersistFilter: IdbfsPersistFilter | undefined
  let gameUrl = isFile ? URL.createObjectURL(options.game as File) : remoteGameUrl
  let engineGameName = isFile ? (options.game as File).name : options.gameName
  /** 8BG 改名前引擎会用的名字；开局前把这个名字下的电池存档迁到新名字（见 guardSaveFs） */
  let legacyBatteryName: string | undefined
  /**
   * 游戏内存档（.srm）的云同步（见 batterySync.ts）。只给站内的远程游戏：本地文件没有 slug；
   * 街机的 nvram / hiscore 不是玩家意义上的存档；联机加入方跑的是房主的进度，不能拿它盖自己的档。
   * 现在就开始拉，和 ROM 下载并行；callMain 前才等它。
   */
  const batterySync: BatterySync | null = !isFile && options.gameSlug && !options.gameSlug.startsWith('local:') &&
    options.platform !== 'arcade' && options.netplay?.mode !== 'join'
    ? createBatterySync(options.gameSlug)
    : null
  /** 远端 ZIP 的 CRC 指纹识别结果；用于在真正交给 MAME 前确认后台是否绑定了必需 CHD。 */
  let detectedMameMedia: MameArcadeDiskProfile | null = null
  /** 远端街机包按 CRC 认出的 Namco System 11/12 set（决定核心、包名、平台 BIOS 与按键数） */
  let namcoSet: NamcoMameMatch | null = null
  /** 远端街机包按 MAME 源码目录认出的 Sega Model 2 等 set（决定核心、包名、平台 BIOS 与按键数） */
  let mameCatalogSet: MameCatalogMatch | null = null
  /** NDS ZIP 内唯一的 ROM；开局前强制使用，绕过引擎“扩展名不认识就取第一个文件”的兜底。 */
  let ndsArchiveEntry = ''
  let ndsRomValidated = options.platform !== 'nds'
  const validateNds = options.platform === 'nds'
    ? async (blob: Blob) => {
        const result = await assertNdsRomBlob(blob)
        ndsArchiveEntry = result.archiveEntry ?? ''
        ndsRomValidated = true
      }
    : undefined
  /** 远程街机 ROM 的预下载可以随会话销毁立刻取消，避免切游戏后还在后台吞几十 MB。 */
  const prepareAbort = new AbortController()
  /** 预下载生成的 blob:。引擎通常会自行回收，销毁时再兜一次是幂等的。 */
  let preparedArcadeBlobUrl = ''
  /** 与 preparedArcadeBlobUrl 对应的 Blob 本体；引擎取这个地址时直接用它回应（installBlobFetchShortcut） */
  let preparedRomBlob: Blob | null = null
  /** 只给带固定 romv 的裸 CHD 挂按需文件；其它光盘仍走完整下载。 */
  let preparedPsxRange: PsxRangeMedia | null = null
  /** 区分「ROM 预下载失败」与后续 loader.js / 核心加载失败，避免错误提示张冠李戴。 */
  let arcadeRomPrepared = false
  /** 同上，光盘那条路的。两条路的失败提示不一样，不能合成一个标志 */
  let discRomPrepared = false
  /** 外层 ZIP 解包错误要原样报给玩家，不能误指向 EmulatorJS 资源。 */
  let archiveRomPrepared = false
  /** 按指纹认出来的内置 RomData；游戏级配置可覆盖，ROM 专属配置始终只跟命中的包走。 */
  let builtInRomData = ''
  /** 当前下载的街机包指纹，供 ROM 专属 RomData 做隔离判断。 */
  let preparedArcadeHack: ArcadeHack | null = null

  /**
   * 开 / 加入房间。两个入口：
   *   1. 带着联机会话挂载的（点邀请链接进来的人）—— finishStart 里自动调
   *   2. 已经在玩了，中途点「联机匹配」—— handle.openNetplay() 调
   * 两种情况都必须等游戏真的跑起来：房主要先有画面才能推给别人。
   */
  const startNetplay = async (win: Window & Record<string, unknown>) => {
    // netplay 是可变的（中途开房会后补），闭包里收窄不了 —— 先钉在局部常量上
    const cfg = netplay
    if (destroyed || !cfg) return
    // 自检还在快进时有人开房：先恢复原速，否则两边帧数对不上
    cancelBootFastForward?.()
    // 上一个房间的令牌对新房间没用，别让它冒充「已经拿到令牌」
    stateToken = ''
    stateUploadWarned = false
    stateTokenMisses = 0
    const emu = win.EJS_emulator as EjsEmulator | undefined
    const np = emu?.netplay
    /**
     * 开局前，带着联机会话挂载进来的玩家联机开不了就走 onError；核心已经可玩后，失败只撤掉联机请求，
     * 保留本地游戏。玩到一半点「联机匹配」的也一样保留游戏，只通知界面复位。
     */
    const fromMount = cfg === options.netplay
    const failNetplay = (message: string, scope?: LoadErrorScope) => {
      // 房间拒绝 / 握手超时只结束联机尝试；无论入口在哪，都要断开这次信令 socket。
      try {
        np?.leaveRoom?.()
      } catch {
        /* 尚未连上或引擎已自行退房 */
      }
      if (fromMount) {
        if (started) {
          // ROM 和核心已经可玩；联机失败只结束联机请求，不能把玩家正在玩的整局拆掉。
          if (netplay === cfg) netplay = undefined
          cfg.onConnectionFailed?.(message)
          return
        }
        // 走 failLoad 的闩：握手超时后引擎的致命行 / 看门狗不会再报第二次。联机失败与引擎线路无关，keepEdge
        failLoad(message, scope, { keepEdge: true })
        return
      }
      console.warn('[netplay]', message)
      if (netplay === cfg) netplay = undefined
      cfg.onHostLeft?.()
    }
    if (!np) {
      failNetplay(rt.netplayUnavailable)
      return
    }
    if (NETPLAY_URL) {
      // socket.io 是可选联机资源：单人游戏不等它；玩家真正开房时再等并报告错误。
      const socketIoError = await ensureSocketIo(win.document)
      if (destroyed || netplay !== cfg) return
      if (socketIoError) {
        logEngine(`[netplay] socket.io 脚本加载失败：${socketIoScriptUrl()}`)
        failNetplay(fmt(rt.netplaySignalUnreachable, { url: socketIoScriptUrl() }))
        return
      }
    }
    np.name = cfg.playerName

    // 引擎 socket 回调每次都读 this.dataMessage，开房前包一次即可守住之后所有访客。
    // 访客端保留原行为；房主端把输入定位到自己的帧轴，旧帧不会积压在 inputsData。
    if (np.dataMessage && !syncGuarded.has(np)) {
      const original = np.dataMessage.bind(np)
      np.dataMessage = (message) => original(normalizeHostSync(message, np.owner, np.currentFrame ?? 0))
      syncGuarded.add(np)
    }

    // 接手别人的房间：先提交房主状态；底层数值返回值不可靠，只有同步异常才代表提交失败。
    if (cfg.initialState) {
      const stateManager = emu?.gameManager
      let restoreError: string | null
      if (options.platform === 'arcade' && stateManager) {
        try {
          await loadArcadeState(stateManager, cfg.initialState)
          restoreError = null
        } catch (error) {
          restoreError = error instanceof Error ? error.message : String(error)
        }
        if (destroyed || netplay !== cfg) return
      } else {
        restoreError = restoreNetplayState(stateManager, cfg.initialState)
      }
      if (restoreError) {
        logEngine(`[netplay] ${restoreError}，已取消开房并保护服务器原进度`)
        console.warn('[netplay] 接管存档未成功恢复；停止开房以保护原进度', restoreError)
        failNetplay(rt.netplayStateRestoreFailed)
        return
      }
    }

    // 观众：把 netplay 的输入转发换成空实现。
    // EmulatorJS 里 键盘 → GameManager.simulateInput → netplay.simulateInput，
    // 而 netplay.simulateInput 既把输入喂给本地模拟器、又发 sync-control 给房主，
    // 所以换掉这一环，观众按什么都不会生效，画面和声音照常收。
    const realInput = np.simulateInput?.bind(np)
    const applyRole = (spectator: boolean) => {
      try {
        if (spectator) np.simulateInput = () => {}
        else if (realInput) np.simulateInput = realInput
      } catch {
        /* 换不掉也不致命：服务端那边本来就不给观众手柄位 */
      }
    }
    applyRole(cfg.role === 'spectator')
    cfg.onSpectatorControl?.(applyRole)

    /**
     * 开房 / 进房前把 ICE 配置刷一遍。
     *
     * 引擎每建一条 PeerConnection 都现读 `window.EJS_netplayICEServers`，但这个全局是**挂载时**
     * 写进去的那一份 —— 而 TURN 是短期凭证（默认 1 小时过期）。玩了两小时才点「联机匹配」，
     * 拿的就是两小时前的凭证，TURN 直接鉴权失败、退化成纯 STUN，穿不过 NAT 的那部分玩家全连不上。
     * fetchIceConfig 自带缓存（快过期才真去取），所以这里绝大多数时候只是读内存。
     */
    const ice = await fetchIceConfig()
    // 加入房间会立刻创建 PeerConnection；不能一边异步刷新 TURN、一边先拿旧凭证建连接。
    // 页面开了几小时后再匹配时，旧凭证已经过期，这个竞态会稳定退化成“部分网络永远连不上”。
    if (destroyed || netplay !== cfg) return
    win.EJS_netplayICEServers = ice.iceServers
    lastIceAt = Date.now()
    cfg.onIceReady?.(ice.hasTurn)

    try {
      if (cfg.mode === 'join' && cfg.roomId) {
        np.joinRoom(cfg.roomId, cfg.roomName, cfg.maxPlayers, cfg.password || null)
      } else {
        np.openRoom(cfg.roomName, cfg.maxPlayers, cfg.password || '')
      }
    } catch (e) {
      failNetplay(fmt(rt.netplayFailed, { msg: e instanceof Error ? e.message : String(e) }))
      return
    }

    // netplay 没有对外的事件回调，只能轮询它自己的状态（很轻，一秒一次）。
    // 中途开房时先把上一轮的定时器收掉，别叠成两条。
    window.clearInterval(playersTimer)
    let lastCount = -1
    let reportedRoom = ''
    let reportedId = ''
    let tokenHooked = false
    /** 信令连上过没有：没连上过时的「未连接」是还在握手，不是掉线 */
    let connectedOnce = false
    const openedAt = Date.now()
    roomAckError = ''
    // 信令连接可以沿用（connectedAt 留着），这一轮的房间请求与回执重新记
    Object.assign(netTrace, { lastError: '', emitted: '', emittedAt: 0, ackAt: 0, ack: '', sockets: 0, errors: 0, earlyCloses: 0 })
    playersTimer = window.setInterval(() => {
      if (destroyed) return
      const cur = win.EJS_emulator as EjsEmulator | undefined
      const n = cur?.netplay
      if (!n) return
      if (n.socket?.connected) connectedOnce = true
      /**
       * 凭证续期。房间可能开几个小时，而**中途进来的每个人**都会让引擎新建一条 PeerConnection，
       * 读的就是这个全局。不续的话，开播一小时之后进来的人全部拿不到 TURN。
       * 借这条 1 秒一次的轮询做节流，不另起定时器；fetchIceConfig 只在快过期时才真的发请求。
       */
      if (Date.now() - lastIceAt > ICE_REFRESH_MS) {
        lastIceAt = Date.now()
        void fetchIceConfig().then((ice) => {
          if (!destroyed) win.EJS_netplayICEServers = ice.iceServers
        })
      }
      // 服务端在开房 / 加入成功后，会通过这条 socket 单独发一个房间令牌给本人。
      // iframe 是同源的 srcdoc，所以页面这边能直接挂监听。
      if (!tokenHooked && n.socket) {
        const sock = n.socket as unknown as { on?: (ev: string, cb: (d: unknown) => void) => void }
        if (typeof sock.on === 'function') {
          tokenHooked = true
          sock.on('room-token', (d: unknown) => {
            const token = (d as { token?: string } | null)?.token
            if (!token) return
            stateToken = token
            cfg.onToken?.(token)
          })
          hookSeatEvents(sock, (e) => cfg.onSeatEvent?.(e))
        }
      }

      const count = Object.keys(n.players || {}).length
      if (count !== lastCount) {
        lastCount = count
        cfg.onPlayers?.(count)
      }
      /**
       * 房间号只在服务器 ack 之后才报。
       * 房主的 sessionid 是引擎本地生成的，openRoom() 一调 extra 里就有了 —— 但那时 open-room
       * 可能还卡在发送缓冲区里（信令还在握手），服务器上根本没有这个房间。以前这里一看到 sessionid
       * 就报 onRoom，播放器紧接着去查房间、404、按「房间没了」把整局拆掉；open-room 被拒
       * （满员、限流）时则会一直挂着一个不存在的房间。roomJoined() 是引擎收到 ack 之后才跑的，
       * 它把 isNetplay 置 true —— 拿它当「真的进了房」的信号。
       */
      const extra = (n as unknown as { extra?: { sessionid?: string } }).extra
      if (extra?.sessionid && cur?.isNetplay && extra.sessionid !== reportedRoom) {
        reportedRoom = extra.sessionid
        cfg.onRoom?.(extra.sessionid, n.owner)
        // 房主开始定期上传存档，掉线时新房主就能接着玩
        if (n.owner) startStateUpload(win, extra.sessionid)
      }
      if (n.playerID && n.playerID !== reportedId) {
        reportedId = n.playerID
        cfg.onIdentity?.(n.playerID)
      }
      if (!reportedRoom && roomAckError) {
        // 服务端已经明确拒绝：不用再等 20 秒，也不能说成「信令没回应」
        window.clearInterval(playersTimer)
        const rejection = netplayRejection(roomAckError)
        // 'config' 而不是 'deterministic'：后者会让播放器换备用 ROM / 换语言，房间被拒跟 ROM 毫无关系
        failNetplay(rejection.message, rejection.final ? 'config' : undefined)
        return
      }
      if (!reportedRoom) {
        /**
         * 一直没进成房。两种情况：信令连不上（Mixed Content、服务器挂了 —— connect_error 会先到），
         * 或者 open-room / join-room 被拒（引擎自己会弹对话框）。给足时间，连不上才算失败；
         * 以前 1 秒后看到 socket 没连上就按「房主断线」处理，握手慢一点的正常用户也会中招。
         */
        const waited = Date.now() - openedAt
        // 握手超时会自动重试，一次 connect_error 不代表没救；连着几次（Mixed Content、服务器挂了）才提前放弃
        const hopeless = signalErrorAt > openedAt && netTrace.errors >= SIGNAL_FAIL_ERRORS && waited > SIGNAL_FAIL_MS
        if (hopeless || waited > JOIN_TIMEOUT_MS) {
          window.clearInterval(playersTimer)
          const since = (at: number) => (at ? `${at - openedAt}ms` : '无')
          const transport = (n.socket as unknown as { io?: { engine?: { transport?: { name?: string } } } } | undefined)?.io?.engine?.transport?.name
          diagLog('netplay', 'warn', [
            `联机等了 ${waited}ms 没进房`,
            `信令 ${n.socket?.connected ? '已连上' : '未连上'}（首次连上 ${since(netTrace.connectedAt)}，传输 ${transport || '?'}，socket ${n.socket ? '在' : '无'}，建了 ${netTrace.sockets} 个，io 已挂钩 ${Boolean((win.io as { __8bit?: boolean } | undefined)?.__8bit)}）`,
            `最后错误 ${netTrace.lastError || '无'}（共 ${netTrace.errors} 次，没连上就断 ${netTrace.earlyCloses} 次）`,
            `房间请求 ${netTrace.emitted || '没发出'} @${since(netTrace.emittedAt)}`,
            `回执 ${netTrace.ack || '没收到'} @${since(netTrace.ackAt)}`,
            `isNetplay=${Boolean(cur?.isNetplay)} 房主=${Boolean(n.owner)}`,
          ].join('；'))
          failNetplay(hopeless ? fmt(rt.netplaySignalUnreachable, { url: netplayUrlForFrame() }) : rt.netplayJoinTimeout)
        }
        return
      }
      // 信令断开。EmulatorJS 的 socket 一 disconnect 就自己 leaveRoom 了 —— 不管是谁的网抖，
      // 这个 netplay 实例都已经退了房，不会自己重连回去。所以两边都得告诉播放器：
      //   访客：多半是自己网络抖了，房间大概还在，让播放器查一下再决定重进还是报错
      //   房主：房间在服务器那边已经进入换房主流程，游戏本身还在跑；进度托管得停，
      //         否则接下来每 10 秒一次 403（以前这里 return 掉，界面一直挂着一个不存在的房间）
      if (connectedOnce && !n.socket?.connected) {
        window.clearInterval(playersTimer)
        window.clearInterval(stateTimer)
        stateTimer = 0
        if (flushState) {
          window.removeEventListener('pagehide', flushState)
          flushState = null
        }
        // 会话作废：不清的话 openNetplay() 会一直以为「已经在房间里」，房主断线后
        // 再点「联机匹配」永远是「现在开不了房」，只能刷新页面
        if (netplay === cfg) netplay = undefined
        cfg.onHostLeft?.()
      }
    }, 1000)
  }

  /**
   * 房主定期把存档托管到信令服务器（只上传，不广播给访客）。
   *
   * 两处优化：
   * 1. **内容没变就不传**。以前每 10 秒无条件全量上传一份，暂停、看菜单、挂机时
   *    传的都是同一份数据。N64 / PS1 的存档能到几 MB，这些流量全部占用房主的上行 ——
   *    而房主的上行同时还扛着推给所有访客的画面，一挤画面就卡。
   *    对完整状态算双路指纹，一样就跳过；不因采样点之间的变化漏掉新进度。
   * 2. **页面要关的时候补传一次**。原来只靠定时器，最坏情况下新房主拿到的是
   *    10 秒前的进度；关页面前补一次，接手的人基本能无缝接上。
   */
  const startStateUpload = (win: Window & Record<string, unknown>, roomId: string) => {
    if (stateTimer || destroyed) return
    const uploadQueue = createNetplayStateUploadQueue((state, keepalive, revision) => {
      const token = stateToken
      return token ? uploadState(roomId, token, state, { keepalive, revision }) : Promise.resolve(false)
    })

    const push = (force = false) => {
      if (destroyed && !force) return
      // 读档尚未完成时，核心可能仍处于旧进度，不能拿它覆盖房间托管档。
      if (options.platform === 'arcade' && arcadeStateLoader?.busy()) return
      const emu = win.EJS_emulator as EjsEmulator | undefined
      const np = emu?.netplay
      if (!np?.owner || !emu?.gameManager) return
      // 只用房间令牌。以前没令牌就退回 playerID，可服务端那条路是谁都能伪造的，已经关掉；
      // 令牌现在在 socket 诞生时就挂了监听（hookRoomToken），拿不到才是异常
      const auth = stateToken
      if (!auth) {
        stateTokenMisses += 1
        // 开局那次探测拿不到是正常的（令牌还在路上），连着几轮都没有才是真出事
        if (stateTokenMisses >= MISS_BEFORE_WARN && !stateUploadWarned) {
          stateUploadWarned = true
          logEngine('[netplay] 一直没收到房间令牌，房主进度托管未启动 —— 掉线后接手的人会拿不到进度')
          console.warn('[netplay] 没有房间令牌，房主进度托管未启动')
        }
        return
      }
      if (stateTokenMisses) {
        // 令牌是迟到的，不是没来。留一句，免得日志里只剩下那条吓人的警告
        if (stateUploadWarned) console.info('[netplay] 房间令牌已到，房主进度托管开始')
        stateTokenMisses = 0
        stateUploadWarned = false
      }
      let state: Uint8Array | undefined
      try {
        // 旧街机核心每次取状态都会分配堆内存，定时托管也必须及时释放。
        state = options.platform === 'arcade'
          ? copyEjsManagerState(emu.gameManager, true)
          : emu.gameManager.getState()
      } catch (e) {
        // 有些核心在某些时刻取不到存档，跳过这一轮就行。但如果是引擎和核心的 ABI
        // 对不上，这里会**每一轮都失败**且永远没人知道（房主以为进度在托管，
        // 接手的人却拿到空的）—— 所以第一次一定要留下痕迹。
        if (!stateUploadWarned) {
          stateUploadWarned = true
          logEngine(`[netplay] getState 失败，房主进度托管已停摆：${e instanceof Error ? e.message : String(e)}`)
          console.warn('[netplay] 取存档失败，房主进度托管已停摆', e)
        }
        return
      }
      if (!state?.length) return
      const fp = netplayStateFingerprint(state)
      // 关页面前的那一次要带 keepalive，否则请求跟着页面一起被撕掉（见 uploadState）
      uploadQueue.submit(fp, state, force)
    }

    stateTimer = window.setInterval(() => push(), STATE_UPLOAD_MS)
    // 开局后先传一份，别让刚开房就掉线的情况一无所有
    window.setTimeout(() => push(), 3000)

    // 关页面 / 切后台前补一次，让接手的人拿到尽量新的进度
    flushState = () => push(true)
    window.addEventListener('pagehide', flushState)
  }

  /** 引擎自带的屏幕按键这台设备上到底有没有（触屏 + 引擎真画得出来），决定要不要给开关 */
  let padAvailable = false
  /** 现在显示着没有 */
  let padShown = false

  /**
   * 这台机器本身就是靠戳屏幕玩的（POINTER_FIRST 的平台 **且** 确实是触屏设备）。
   * applyTouchInput 里定，之后 syncTouchCaps 和布局那一套都读它。
   */
  let pointerFirst = false

  /**
   * 把两个「屏幕上有什么」的能力同步给播放器：开局提示和工具栏开关都看它们。
   *
   * `enginePointer` 不能只看平台。同一台 NDS，布局切到「只有上屏」时下屏
   * 整块不画 —— 画面上再也没有可戳的东西了，这时候还声明 enginePointer，
   * 开局提示就会理直气壮地叫玩家「点画面下方那块屏幕」，而那儿什么都没有。
   * 所以这一位是「平台是触屏」和「当前布局真把触摸屏画出来了」的与。
   */
  const syncTouchCaps = () => {
    if (padShown) caps.add('enginePad')
    else caps.delete('enginePad')
    if (pointerFirst && showsTouchScreen(layoutValue)) caps.add('enginePointer')
    else caps.delete('enginePointer')
    options.onCaps?.(caps)
  }

  /* ---------------- 双屏布局（见 dualScreen.ts） ---------------- */

  /** 核心里认出来的布局项。null = 这个核心没这回事，整块功能不存在 */
  let layoutOpt: LayoutOption | null = null
  /** 现在生效的布局值（核心自报取值里的原样字符串）。非双屏平台恒为空串 */
  let layoutValue = ''
  /** 上一次报给播放器的画面几何。没量到过就是 null */
  let geometry: { width: number; height: number } | null = null
  /** 切完布局之后盯几何的那个定时器 */
  let geometryWatch = 0
  /**
   * 因为切到「只有上屏」而被我们强行放出来的按键。
   * 切回看得见下屏的布局时要还原成收起 —— 不还原的话，玩家只是去看了一眼上屏，
   * 回来发现按键永久压在他的触摸屏上了，而他并没有做过这个选择。
   */
  let padForcedByLayout = false

  /** 画布的真实像素尺寸 = 核心 av_info 的几何。太小的当没量到（理由同 usableVideoSize） */
  const readGeometry = (emu: EjsEmulator | undefined) => {
    const c = emu?.canvas
    const width = Number(c?.width) || 0
    const height = Number(c?.height) || 0
    return usableVideoSize(width, height) ? { width, height } : null
  }

  /** 量到**变化**才报。返回「这一次报了没有」，盯几何那个定时器靠它决定停不停 */
  const reportGeometry = (emu: EjsEmulator | undefined) => {
    const g = readGeometry(emu)
    if (!g) return false
    if (geometry && geometry.width === g.width && geometry.height === g.height) return false
    geometry = g
    options.onGeometry?.(g)
    return true
  }

  /** 切完布局盯几何盯多久 / 多密。见 watchGeometry */
  const GEOMETRY_WATCH_MS = 3000
  const GEOMETRY_TICK_MS = 120

  /**
   * 切完布局之后盯一会儿画面几何。
   *
   * 为什么是盯而不是查表：换布局是把核心的变量改掉（gameManager.setVariable →
   * ejs_set_variable），核心要在**下一次 retro_run 里读到 variables_updated**
   * 才重算几何、再经 SET_SYSTEM_AV_INFO 把画布尺寸改过来 —— 这一步既没有事件
   * 也不是同步的。而混合布局的比例还取决于我们不读的另外几项
   * （melonds_hybrid_small_screen 之类），查表必错。所以一律等它变，量到了才报。
   *
   * 有上限：核心万一根本不认这一项（换了个核心、key 对得上但语义不同），
   * 几何永远不会变 —— 那就让容器停在上一个**正确**的比例，别留一个常驻定时器
   * 在那儿空转（这个仓库为「玩就是播」的常驻开销付过一次学费，见 play_perf 记忆）。
   */
  const watchGeometry = () => {
    if (geometryWatch) window.clearInterval(geometryWatch)
    const until = Date.now() + GEOMETRY_WATCH_MS
    geometryWatch = window.setInterval(() => {
      if (destroyed || reportGeometry(emuOf()) || Date.now() > until) {
        window.clearInterval(geometryWatch)
        geometryWatch = 0
      }
    }, GEOMETRY_TICK_MS)
  }

  /**
   * 布局变了之后把「屏幕上有什么」重新算一遍。
   *
   * ⚠️ 这是这一整块里最要紧的一步，别把它省成「切完刷一下 UI」。
   * NDS 的触摸屏是下面那块，`Top Only` 把它整块藏掉；而指针优先的平台默认是
   * **收起引擎那套按键**的（见 POINTER_FIRST）。两件事叠起来就是：玩家一切到
   * 「只有上屏」，这一局画面点不到、按键收着、手机上又没有键盘 —— 一个能按的
   * 东西都没有，而且全程不会有任何报错。所以这里在**藏掉触摸屏的同时**把按键补上。
   */
  const syncLayoutInput = () => {
    const touchVisible = showsTouchScreen(layoutValue)
    if (pointerFirst && !touchVisible && !padShown && padAvailable) {
      padForcedByLayout = true
      setEnginePad(true)
      return
    }
    if (pointerFirst && touchVisible && padForcedByLayout) {
      padForcedByLayout = false
      setEnginePad(false)
      return
    }
    syncTouchCaps()
  }

  /**
   * 换布局。`byPlayer` 决定要不要记住：
   *   true  玩家在工具栏里点的 → `changeSettingOption(k, v)`，引擎会持久化，下一局照旧
   *   false 我们按容器方向给的默认 → 第三参传 true，**只对这一局生效，不落盘**
   *
   * 为什么这个区分非做不可：默认值是按**当前容器方向**算的（桌面给并排、
   * 手机竖屏给上下叠）。要是把它也持久化，玩家在电脑上开过一次的游戏，
   * 到手机上就永远是并排 —— 两块屏各缩成一条，比不做这个功能还糟。
   * 引擎那个第三参数的语义正好就是这件事，不用我们另建一套存储。
   */
  const applyLayout = (value: string, byPlayer: boolean) => {
    const emu = emuOf()
    if (!emu || !layoutOpt || !layoutOpt.values.includes(value)) return
    layoutValue = value
    try {
      emu.changeSettingOption?.(layoutOpt.key, value, byPlayer ? undefined : true)
    } catch (e) {
      console.warn('[emulatorjs] 换屏幕布局失败：', e)
    }
    options.onScreenLayout?.({ key: layoutOpt.key, values: layoutOpt.values, current: value })
    syncLayoutInput()
    watchGeometry()
  }

  /** 读一遍核心的触控模式项：JSON 优先，拿不到退回老格式文本（desmume2015 那一支就是 v1 格式）。都没有返回 null */
  const readTouchModeOption = (emu: EjsEmulator): TouchModeOption | null => {
    const gm = emu.gameManager
    const fromJson = findTouchModeOption(gm?.getCoreOptionsJSON?.() ?? null)
    if (fromJson) return fromJson
    if (typeof gm?.getCoreOptions === 'function') return findTouchModeOption(parseCoreOptionsText(gm.getCoreOptions()))
    return null
  }
  /** 核心选项的取值比较：核心报的原文可能带空格或大小写不一 */
  const sameValue = (a: string | null | undefined, b: string) => !!a && a.trim().toLowerCase() === b.trim().toLowerCase()

  /**
   * 把引擎的「点画布锁定鼠标指针」关掉。**指针优先的平台（POINTER_FIRST）无条件做**。
   *
   * 玩家先看到的是这个：在 NDS 上点一下画面，Chrome 顶上压下来一条
   * 「8bitgo.com – 若要显示光标，请按 esc」，鼠标指针没了。对一台**靠戳屏幕玩**的机器，
   * 这是纯粹的损失 —— 触控笔的落点全靠指针指，指针一藏就只能凭感觉点。
   *
   * 底下还有一层，比那条横幅更要紧：RetroArch 的 Emscripten 输入驱动
   * （`input/drivers/rwebinput_input.c`）**锁定与不锁定走的是两套坐标**。
   *   不锁定：`mouse.x = targetX * dpr` —— CSS 像素乘 dpr，正好落在画布的物理像素视口上，
   *           指针指哪儿就是哪儿，`RETRO_DEVICE_POINTER`（melonDS 的 `Touch` 档）要的就是这个。
   *   锁定后：改成 `mouse.x += movementX` 累加成一个虚拟位置，再按**物理像素**尺寸夹住 ——
   *           movementX 是 CSS 像素、不乘 dpr，于是 Retina（dpr 2）上每动 1 个 CSS 像素只走
   *           1 个物理像素，绝对坐标那一路直接**速度对半 + 起点错位**。
   * 叠上 melonDS 在 `Touch` 档**不画十字光标**（`input.cpp`：`cursor_enabled()` 只在
   * Mouse / Joystick 为真），锁定 = 没有系统指针、也没有游戏光标，一个参照物都不剩。
   *
   * 相对位移那一档（`Mouse`）不锁也照样能用：`pending_delta_x` 是从 movementX 累加的，
   * 而普通 mousemove 一样带 movementX —— 锁定在这一档换来的只有「指针跑不出画布」，
   * 抵不上藏掉指针的代价。所以这里不分档，进 POINTER_FIRST 就关。
   *
   * 和触控模式一样只当默认值改（第三参 true），玩家在引擎菜单里明确开过锁定就尊重他。
   * 除了走 `changeSettingOption`，**还要直接写 `emu.enableMouseLock`** ——
   * 引擎那句 `requestPointerLock()` 在画布的 click 监听里只看这个布尔，而
   * `changeSettingOption` 要靠设置菜单里那一行的监听转发才会经 handleSpecialOptions
   * 改到它；菜单那一行万一没建（引擎换版本、hideSettings 藏了它），少了这一句就等于没关。
   */
  const releaseMouseLock = (emu: EjsEmulator) => {
    if (emu.settings?.lockMouse === 'enabled') {
      console.info('[emulatorjs] 玩家自己开过「锁定鼠标」，保留（这台机器靠戳屏幕玩，锁定后没有任何可见指针，不建议）')
      return
    }
    try {
      emu.changeSettingOption?.('lockMouse', 'disabled', true)
    } catch (e) {
      console.warn('[emulatorjs] 关鼠标锁定失败：', e)
    }
    // 兜底：引擎点画布时只看这个布尔（见上面注释最后一段）
    emu.enableMouseLock = false
    // 已经锁上了就当场退出来（玩家在部署前的版本里点过、或者我们跑得比他第一下点击晚）
    const doc = emu.canvas?.ownerDocument
    if (doc?.pointerLockElement && doc.pointerLockElement === emu.canvas) {
      try {
        doc.exitPointerLock()
      } catch {
        /* 有的浏览器不允许非手势下退出，忽略 —— 玩家按一下 esc 就出来了 */
      }
    }
  }

  /**
   * 把触控笔切到**绝对坐标**那一档（melonDS 的 `melonds_touch_mode = Touch`）。
   *
   * 为什么必须改：核心的出厂默认是 `Mouse`，而那是 libretro 的 RETRO_DEVICE_MOUSE ——
   * **相对位移**：每 1 个 CSS 像素的鼠标移动 = 触摸屏上 1 个像素，而触摸屏在画布上是
   * 放大显示的（624 宽的并排布局是 1.22×，只显示下屏时 2.4× 起），玩家的感受就是
   * 「光标比鼠标快一到两倍、越划越偏」，而且这个倍率随窗口大小变，改缩放也压不下去。
   * `Touch` 档是 RETRO_DEVICE_POINTER，rwebinput 用 targetX × dpr 对到物理像素视口，
   * 核心再按整个布局的 buffer 尺寸换算、落在下屏范围内才算触到 —— 这一路我们在
   * 4:3 画布 + 8:3 并排布局（上下各留黑边）上实测过：点哪儿就是哪儿。
   * 详细的取证与订正记在 `dualScreen.ts` 的 findTouchModeOption 上面。
   *
   * 四条约束，缺一条都会出别的毛病：
   *
   * 1. **第三参传 true**（只写 allSettings、不落盘）。这是个我们替核心纠正的默认值，
   *    不是玩家的选择 —— 落盘的话，将来核心把默认改对了、或者玩家想试 Joystick，
   *    这一格会一直压着他。和 applyLayout 里 `byPlayer` 的取舍是同一个道理。
   * 2. **玩家自己选过就一个字都不动**。判据只能是 `emu.settings[key]` ——
   *    只有 changeSettingOption(k, v)（第三参不为 true）才写那一格。
   *    `getSettingValue()` 返回的是 `allSettings[k] || settings[k]`，混着默认值，分不开。
   *    ⚠️ 这一格是**按游戏**存在 localStorage 里的：玩家以前在引擎菜单里点过一次
   *    Mouse，那款游戏就一直是相对位移 —— 所以跳过时要在控制台**说清楚**，否则
   *    排查时看到的现象和代码对不上。
   * 3. **认不出就什么都不做**。findTouchModeOption 找不到 key、或者取值里没有
   *    `Touch` 那一档时返回 null；这时保持核心自己的默认，别拿猜的字符串去写。
   * 4. **改完要回读核对**。changeSettingOption 是引擎在 setupSettingsMenu 里才挂上的
   *    实例闭包，`?.()` 在它还不存在时是**静默**不做；核心那边要到 setVariable
   *    之后才改。光打一句「已改」等于没验 —— 回读核心选项，当前值不是 Touch 就 warn。
   *
   * 只在双屏机型（= NDS）上调。别的平台没有触控笔这回事，多写一格 allSettings
   * 虽然无害，但那是往「我们改过什么」这份账里塞噪声。
   */
  const applyTouchModeDefault = (emu: EjsEmulator) => {
    let opt: TouchModeOption | null = null
    try {
      opt = readTouchModeOption(emu)
    } catch (e) {
      console.warn('[emulatorjs] 读核心选项失败，触控模式这块跳过：', e)
      return
    }
    if (!opt) {
      console.info('[emulatorjs] 核心没报出触控模式那一项（或没有绝对坐标那一档），保持核心默认')
      return
    }
    const chosen = emu.settings?.[opt.key]
    if (typeof chosen === 'string' && opt.values.includes(chosen)) {
      console.info(`[emulatorjs] 玩家在引擎菜单里选过 ${opt.key} = ${chosen}，不改（要换回绝对坐标：设置 → Core Options → ${opt.absolute}）`)
      return
    }
    // 已经是绝对坐标了就别多写一次（换核心版本、以后核心改了默认都可能命中这里）
    if (!sameValue(opt.current, opt.absolute)) {
      try {
        emu.changeSettingOption?.(opt.key, opt.absolute, true)
      } catch (e) {
        console.warn('[emulatorjs] 设置触控模式失败：', e)
        return
      }
    }
    // 回读核对：核心那边到底是不是 Touch，别只报「我们改了」
    let effective = ''
    try {
      effective = readTouchModeOption(emu)?.current ?? ''
    } catch {
      /* 读不到就按下面的 warn 处理 */
    }
    if (sameValue(effective, opt.absolute)) {
      console.info(`[emulatorjs] 触控笔走绝对坐标：${opt.key} = ${effective}（核心出厂默认 ${opt.fallback || '未知'}）`)
    } else {
      console.warn(`[emulatorjs] 触控模式没改成：${opt.key} 回读到「${effective || '空'}」，期望 ${opt.absolute}。changeSettingOption 在不在：${typeof emu.changeSettingOption}`)
    }
  }

  /**
   * 读一遍核心的选项表，**不筛**：JSON 优先，拿不到退回老格式文本。
   * DIP 那一层要自己认哪些是 DIP（见 dipPlan 的 findDipOptions），所以这里不做筛选。
   *
   * ⚠️ 我们自托管的 fbneo 走的是**老格式那一支**：2026-09-18 把
   * `cores/fbneo-wasm.data` 那个 7z 解开搜过符号 —— 有 `get_core_options`、
   * 没有 `get_core_options_json`。所以「JSON 优先」在当下等于没走到，
   * 别把老格式那条路当摆设删掉（DIP 开关实际就是靠它读出来的）。
   */
  const readCoreOptions = (emu: EjsEmulator): unknown => {
    const gm = emu.gameManager
    const fromJson = gm?.getCoreOptionsJSON?.() ?? null
    if (fromJson) return fromJson
    if (typeof gm?.getCoreOptions === 'function') return parseCoreOptionsText(gm.getCoreOptions())
    return null
  }

  /** 某个核心选项此刻的当前值（回读核对用）。读不到返回空串 */
  const currentDipValue = (emu: EjsEmulator, key: string): string =>
    findDipOptions(readCoreOptions(emu)).find((o) => o.key === key)?.current ?? ''

  /** 可切麻将 / 摇杆的 MAME 共用一个 ROM；桥必须跟玩家实际保存的 Controls 档位一致。 */
  const mameSetUsesMahjongPanel = (emu: EjsEmulator): boolean => {
    const fallbackMahjong = mahjongPanelDipDefault(mameBootRomset) === 'Mahjong'
    try {
      const option = findDipOptions(readCoreOptions(emu)).find((o) => dipNameOf(o.key).toLowerCase() === 'controls')
      return isMahjongControlsSelected(option, option ? emu.settings?.[option.key] : undefined, fallbackMahjong)
    } catch (error) {
      console.warn('[emulatorjs] 读取麻将机 Controls DIP 失败，沿用已核实的 MAME 出厂档：', error)
      return fallbackMahjong
    }
  }

  /** 从核心实际公开的选项表里找 DeSmuME 帧跳；绝不根据 UI 名称或引擎设置猜 key。 */
  const ndsFrameskipOption = (emu: EjsEmulator): CoreOption | null => {
    const raw = readCoreOptions(emu)
    const rows = Array.isArray(raw)
      ? raw
      : raw && typeof raw === 'object' && Array.isArray((raw as { options?: unknown }).options)
        ? (raw as { options: unknown[] }).options
        : []
    return rows.find((row): row is CoreOption =>
      Boolean(row) && typeof row === 'object' && (row as CoreOption).key === 'desmume_frameskip') ?? null
  }

  /**
   * DeSmuME 的 Frameskip 是运行时选项；内部 3D 分辨率则要求重启。
   * 只选核心这局实际报告的 1–3 档，经设置 API 写入后跨过两个绘制周期再回读核心当前值。
   * 回读没变就视为未应用，不能对玩家说已降档。
   */
  const applyNextNdsFrameskip = async (win: Window & Record<string, unknown>, emu: EjsEmulator): Promise<string | null> => {
    const key = 'desmume_frameskip'
    const option = ndsFrameskipOption(emu)
    if (!option) return null
    // settings 只包含玩家明确保存过的值；自动性能档不能覆盖玩家在核心菜单里的选择。
    if (typeof emu.settings?.[key] === 'string') return null
    const values = flatValues(option.values)
      .map((value) => ({ value, number: /^\d+$/.test(value) ? Number(value) : NaN }))
      .filter((entry) => Number.isInteger(entry.number) && entry.number > 0 && entry.number <= 3)
      .sort((a, b) => a.number - b.number)
    if (!values.length) return null
    const current = String(option.current ?? '')
    const currentNumber = /^\d+$/.test(current) ? Number(current) : 0
    const next = values.find((entry) => entry.number > currentNumber)?.value
    if (!next) return null

    try {
      emu.changeSettingOption?.(key, next, true)
      if (String(ndsFrameskipOption(emu)?.current ?? '') !== next) {
        emu.gameManager?.setVariable?.(key, next)
      }
      const frame = () => new Promise<void>((resolve) => {
        win.requestAnimationFrame(() => win.requestAnimationFrame(() => resolve()))
      })
      await frame()
      await frame()
      const effective = String(ndsFrameskipOption(emu)?.current ?? '')
      if (effective !== next) {
        console.warn(`[nds/performance] 核心未接受帧跳：请求 ${next}，回读 ${effective || '空'}`)
        diagLog('nds-performance', 'warn', `DeSmuME 帧跳 ${next} 未确认；核心回读 ${effective || '空'}`)
        return null
      }
      console.info(`[nds/performance] DeSmuME 帧跳已由核心确认：${next}`)
      diagLog('nds-performance', 'info', `DeSmuME 核心回读确认帧跳 ${next}`)
      return next
    } catch (error) {
      console.warn('[nds/performance] 调整 DeSmuME 帧跳失败：', error)
      return null
    }
  }

  /** 只用 RetroArch 核心帧计数测模拟器吞吐，不用页面 RAF 推测；暂停、后台页和联机时不触发。 */
  const watchNdsPerformance = (win: Window & Record<string, unknown>): (() => void) => {
    if (options.platform !== 'nds') return () => {}
    let lastFrame: number | null = null
    let lastAt = 0
    let slowWindows = 0
    let healthyWindows = 0
    let adapting = false
    let issueSent = false
    let appliedFrameskip = ''
    const timer = window.setInterval(() => {
      if (destroyed) return
      const emu = emuOf()
      const gm = emu?.gameManager
      if (!emu || typeof gm?.getFrameNum !== 'function') return
      let frame: number
      try { frame = Number(gm.getFrameNum()) } catch { return }
      if (!Number.isFinite(frame)) return
      const now = win.performance.now()
      if (
        document.visibilityState === 'hidden' || win.document.visibilityState === 'hidden' ||
        emu.paused === true || emu.isNetplay === true || Boolean(netplay)
      ) {
        lastFrame = frame
        lastAt = now
        slowWindows = 0
        healthyWindows = 0
        return
      }
      if (lastFrame == null || !lastAt || frame < lastFrame) {
        lastFrame = frame
        lastAt = now
        return
      }
      const elapsed = now - lastAt
      const fps = elapsed > 0 ? ((frame - lastFrame) * 1000) / elapsed : 0
      lastFrame = frame
      lastAt = now
      // 玩家快进时的高帧率不能冒充原速恢复；回到自然速度后再确认。
      if (fps >= 65) {
        slowWindows = 0
        healthyWindows = 0
        return
      }
      // 高于可玩阈值的连续采样用于确认恢复；不因一个短暂正常窗口就撤掉警告。
      if (fps >= NDS_PERFORMANCE_SLOW_FPS) {
        slowWindows = 0
        const recovery = observeNdsPerformanceRecovery(fps, healthyWindows, issueSent)
        healthyWindows = recovery.healthyWindows
        if (recovery.recovered) {
          issueSent = false
          options.onNdsPerformanceRecovered?.()
        }
        return
      }
      healthyWindows = 0
      slowWindows++
      if (slowWindows < NDS_PERFORMANCE_SLOW_WINDOWS || adapting) return

      if (core === 'desmume' || core === 'desmume2015') {
        adapting = true
        void applyNextNdsFrameskip(win, emu).then((value) => {
          if (destroyed) return
          adapting = false
          slowWindows = 0
          if (value) {
            appliedFrameskip = value
            options.onNdsPerformanceApplied?.(value)
          } else if (!issueSent) {
            issueSent = true
            diagLog('nds-performance', 'warn', `持续低于 ${NDS_PERFORMANCE_SLOW_FPS} FPS，DeSmuME 没有可确认的更低帧跳档（上次自动档 ${appliedFrameskip || '无'}）`)
            options.onNdsPerformanceIssue?.(fps, 'frameskip-exhausted')
          }
        })
        return
      }

      // 自建 melonDS DS 没有编入已验证的帧跳项；只能把画质核心留给下一局，不能中途换核。
      if (!issueSent && (core === 'melondsds' || core === 'melonds')) {
        issueSent = true
        diagLog('nds-performance', 'warn', `melonDS 持续低于 ${NDS_PERFORMANCE_SLOW_FPS} FPS；当前核心没有安全的运行时画质降档项`)
        options.onNdsPerformanceIssue?.(fps, 'no-live-option')
      }
    }, NDS_PERFORMANCE_SAMPLE_MS)
    return () => window.clearInterval(timer)
  }

  /**
   * 把后台配的「DIP 开关」应用给核心 —— 麻将游戏要的那一档（见 dipPlan.ts 的长注释）。
   *
   * 五条约束，缺一条都会出别的毛病：
   *
   * 1. **通常只在后台真填了东西时动**。留空 = 不干预；名单里的可切换麻将机默认 Controls=Mahjong。
   * 2. **认不出来就什么都不做**。planDipChanges 找不到那一项 / 那一档时给空 changes
   *    加一句把人话和候选都列出来的 warning —— 保持核心自己的默认，
   *    绝不拿猜的字符串去写（写错的取值是**静默失效**的）。
   * 3. **玩家自己选过就不动**。判据只能是 `emu.settings[key]`：只有
   *    `changeSettingOption(k, v)`（第三参不为 true）才写那一格，也正是落进 localStorage
   *    的那一份 = 玩家的选择。`getSettingValue()` 混着默认值，分不开。
   *    ⚠️ 这一格是**按游戏**存的：以前在哪款麻将游戏里手选过 Joystick，那款就一直照玩家的来。
   * 4. **走 changeSettingOption，回读不对再退回 setVariable**。理由是第 2 条那件事的续集：
   *    DIP 选项在 `retro_load_game` 之后才存在，而引擎的设置菜单可能早就建好了 ——
   *    菜单里没有那一行时前者的转发到不了核心（见 EjsGameManager.setVariable 的注释）。
   * 5. **改完回读核对**，别只打一句「已改」：changeSettingOption 是 `?.()`，
   *    它不在时是静默不做的。
   * 6. **真改了东西就重启一次**。DIP 那一位（输入设备类型）大多是游戏**开机时**读一次
   *    就定死的，而我们拨的时候它已经跑了几帧 —— 不重启的话玩家看到的还是「按什么都没反应」，
   *    那正是这个功能要治的毛病。重启是安全的：FBNeo 的 `retro_reset()` 里会
   *    `check_variables()` + `apply_dipswitches_from_variables()` 重新拨一遍
   *    （见 libretro.cpp；`InputInit()` 只在 `retro_load_game` 里，重启抹不掉刚设的值），
   *    所以它反而是**唯一**能让这一局从头按新 DIP 跑起来的动作 ——
   *    引擎工具栏那个重启按钮走的就是同一个调用。
   *
   * 只在街机上调：别的平台没有 DIP 这回事，多写一格 allSettings 只是往「我们改过什么」
   * 这份账里塞噪声。
   */
  const applyArcadeDipDefault = (emu: EjsEmulator) => {
    // 麻将面板名单中的可切换机台，本站新玩家默认用 Mahjong；显式保存过的玩家选项仍由下面的保护优先。
    const raw = options.arcadeDip?.trim() || (isMahjongPanelDipRomset(mameBootRomset) ? 'Controls=Mahjong' : '')
    if (!raw) return
    /** 到循环结束时，是不是真有至少一处改成了（决定要不要重启） */
    let changed = false

    let plan: DipPlan
    try {
      plan = planDipChanges(raw, readCoreOptions(emu))
    } catch (e) {
      console.warn('[emulatorjs] 读核心选项失败，DIP 开关这块跳过：', e)
      return
    }
    // warning 是给我们 / 管理员看的排查线索（核心那边不会报错，只是安静地不生效）
    if (plan.warning) console.warn(`[arcade] ${plan.warning}`)
    if (!plan.changes.length) return

    for (const change of plan.changes) {
      const chosen = emu.settings?.[change.key]
      if (typeof chosen === 'string' && chosen && !sameValue(chosen, change.value)) {
        console.info(
          `[arcade] 玩家在引擎菜单里自己选过 ${change.key} = ${chosen}，DIP 不覆盖它` +
            '（想拨回来：设置 → Core Options）',
        )
        continue
      }
      let effective = ''
      let alreadySet = false
      try {
        alreadySet = sameValue(currentDipValue(emu, change.key), change.value)
        if (alreadySet) {
          effective = change.value
        } else {
          emu.changeSettingOption?.(change.key, change.value, true)
          effective = currentDipValue(emu, change.key)
          if (!sameValue(effective, change.value)) {
            emu.gameManager?.setVariable?.(change.key, change.value)
            effective = currentDipValue(emu, change.key)
          }
        }
      } catch (e) {
        console.warn(`[arcade] 设置 DIP 失败：${change.key} = ${change.value}`, e)
        continue
      }
      if (sameValue(effective, change.value)) {
        if (!alreadySet) changed = true
        console.info(`[arcade] DIP → ${change.why}`)
      } else if (!effective) {
        // 老格式的核心选项（v1）里没有「当前值」这一栏，回读天然是空的 —— 这不是失败
        changed = true
        console.info(`[arcade] DIP 已交给引擎：${change.why}（这个核心报的是老格式选项，回读不到当前值）`)
      } else {
        console.warn(
          `[arcade] DIP 没改成：${change.key} 回读到「${effective}」，期望 ${change.value}。` +
            `changeSettingOption 在不在：${typeof emu.changeSettingOption}，` +
            `setVariable 在不在：${typeof emu.gameManager?.setVariable}`,
        )
      }
    }

    /*
      改完重启一次 —— 理由见上面第 6 条。只在真改了东西时做：
      没改就重启等于白白让玩家多等一遍开机画面。
      `?.()` 是因为老一点的引擎构建未必有这个公开方法（它是工具栏那个重启按钮的入口），
      没有也不算错：DIP 已经写进核心了，只是这一局可能得玩家自己重开一次才吃到。
    */
    if (changed) {
      try {
        emu.gameManager?.restart?.()
        console.info('[arcade] DIP 改完重启一次，让这一局从头按新 DIP 走')
      } catch (e) {
        console.warn('[arcade] DIP 改完想重启但失败了 —— 这一局可能要手动重开才生效：', e)
      }
    }
  }

  /**
   * 开局后把画面几何报出去，并（双屏机型）把屏幕布局摆正。
   *
   * 几何是**所有平台**都报的：播放器的容器比例本来靠查表，查表给的是 CRT 年代的
   * 显示比例，对单屏机型仍然以表为准（见 screenAspect.ts 的注释），
   * 但报上去没坏处 —— 那边自己挑用不用。
   *
   * 布局只对双屏机型做，而且**只在核心自报的取值里挑**。挑不出来（换了个核心、
   * 取值一个也归不了类）就什么都不动，让核心保持它自己的默认 ——
   * 宁可没有这个功能，也不要按猜出来的字符串去改一个我们不认识的选项。
   */
  const setupScreenLayout = (win: Window & Record<string, unknown>) => {
    const emu = win.EJS_emulator as EjsEmulator | undefined
    if (!emu) return
    reportGeometry(emu)
    if (!isDualScreen(options.platform)) return

    // 布局之前先把触控笔摆对：它和布局互不相干，但都要在核心选项读得到之后做
    applyTouchModeDefault(emu)

    let found: LayoutOption | null = null
    try {
      const gm = emu.gameManager
      found = findLayoutOption(gm?.getCoreOptionsJSON?.() ?? null)
      // JSON 那条拿不到就退回老格式的文本（引擎自己也是这么兜的）
      if (!found && typeof gm?.getCoreOptions === 'function') {
        found = findLayoutOption(parseCoreOptionsText(gm.getCoreOptions()))
      }
    } catch (e) {
      console.warn('[emulatorjs] 读核心选项失败，屏幕布局这块跳过：', e)
    }
    layoutOpt = found
    if (!layoutOpt) {
      console.info('[emulatorjs] 核心没报出屏幕布局那一项，不画布局 UI')
      return
    }

    /*
      「玩家自己选过」和「引擎/核心的默认」必须分开，判据是 emu.settings ——
      只有 changeSettingOption(k, v) （第三参不为 true）才会写那一格，也正是
      saveSettings 落盘的那一份。allSettings 里混着默认值，getSettingValue 分不开。
    */
    const chosen = emu.settings?.[layoutOpt.key]
    const playerChose = typeof chosen === 'string' && layoutOpt.values.includes(chosen)
    layoutValue = playerChose ? chosen : layoutOpt.current || layoutOpt.fallback || layoutOpt.values[0]

    if (!playerChose) {
      // 按**引擎容器**的方向定默认，不是按窗口 —— 手机竖屏的游玩布局里
      // 容器是竖的，而同一台手机横过来（或桌面）容器是宽的，两者要给不同的布局
      const box = emu.elements?.parent?.getBoundingClientRect()
      const want = preferredLayout(layoutOpt.values, isWideBox(box?.width ?? 0, box?.height ?? 0))
      if (want && want !== layoutValue) {
        applyLayout(want, false)
        return
      }
    }
    options.onScreenLayout?.({ key: layoutOpt.key, values: layoutOpt.values, current: layoutValue })
    syncLayoutInput()
    watchGeometry()
  }

  /**
   * 触屏设备上，引擎给画布挂了 `ejs-canvas-no-pointer`（CSS 里就是 pointer-events:none），
   * 好让虚拟手柄浮在上面接手指。可它是在**构造函数**里按 isMobile/hasTouchScreen 一次性加的，
   * 跟虚拟手柄的开关无关 —— 玩家把手柄关掉，这个类也不会摘。
   *
   * 对 NDS 这种「机器本身就是触屏」的平台，这一条等于把游戏废了：核心的鼠标 / 触摸事件是
   * Emscripten 绑在 `Module.canvas`（就是 emu.canvas）上的，画布不收指针事件，
   * 下屏就一下也点不到。《瓦力欧制造 触摸版》《押忍！战斗！应援团》这类纯触控笔的游戏
   * 在手机上直接没法玩。
   */
  const setCanvasPointer = (emu: EjsEmulator, on: boolean) => {
    if (on) emu.canvas?.classList.remove('ejs-canvas-no-pointer')
    else emu.canvas?.classList.add('ejs-canvas-no-pointer')
  }

  /** 播放器报的场合（见 RuntimeHandle.setStageMode）。记下来是因为可能来得比开局早 */
  let stageMode: StageMode = 'free'
  /** 盯着引擎自己开关按键那一格 style 的观察者，开局后装一次 */
  let padObserver: MutationObserver | null = null
  /** 手柄上沿和画面之间留的一线空隙，别让画面最底下一行像素贴着按键 */
  const PAD_GAP = 6

  const applyStageMode = () => {
    const root = iframe.contentDocument?.documentElement
    if (!root) return
    if (stageMode === 'free') root.removeAttribute('data-stage')
    else root.setAttribute('data-stage', stageMode)
  }

  /**
   * 量出引擎屏幕按键从容器底部往上一共占多高，写进 iframe 根节点的 --pad-h；
   * 竖屏布局下画布按它让位（见 FRAME_HTML 里那段 CSS）。按键收着的时候写 0。
   *
   * 为什么是量而不是查表：按键排布按核心走（引擎的 getControlScheme），SNES / GBA 多一对
   * L/R 挂在 top:-100px、N64 还有一整排在 .ejs_virtualGamepad_top 里，站长还能改
   * EJS_VirtualGamepadSettings —— 查表迟早对不上，量出来的永远是眼前这套。
   * 量的是各按键 / 十字键 / 摇杆区 getBoundingClientRect 并集的上沿到 .ejs_parent 底边的距离：
   * 手柄整套是 bottom 定位的，这个距离不随容器高度变，容器矮到按键顶出去了也量得准。
   * 空的分区容器不能算：.ejs_virtualGamepad_top 只有 N64 用，平时是个 0 高的空 div，
   * 却 bottom:250px 吊在半空 —— 算进去会白白多扣一截，所以只认有实际尺寸的元素。
   * 引擎的 handleResize 有个小动作：按键收着时会把它 opacity:0 亮 250ms 量尺寸再收回去，
   * 那一下 display 是空的、opacity 是 0，得当成「收着」，否则转屏时画布会抖一下。
   */
  /** 上一次写进去的 --pad-h。相同就不写（见 refreshPadMetrics 末尾） */
  let lastPadH = -1
  const refreshPadMetrics = () => {
    const win = iframe.contentWindow as (Window & Record<string, unknown>) | null
    const root = iframe.contentDocument?.documentElement
    const emu = emuOf()
    if (!win || !root || !emu) return
    const pad = emu.virtualGamepad
    const parent = emu.elements?.parent
    let height = 0
    if (pad && parent && pad.style.opacity !== '0' && win.getComputedStyle(pad).display !== 'none') {
      const base = parent.getBoundingClientRect().bottom
      let top = Infinity
      const parts = pad.querySelectorAll<HTMLElement>(
        '.ejs_virtualGamepad_button, .ejs_dpad_main, .nipple, .ejs_virtualGamepad_left, .ejs_virtualGamepad_right',
      )
      parts.forEach((el) => {
        const r = el.getBoundingClientRect()
        if (r.width === 0 || r.height === 0) return
        if (r.top < top) top = r.top
      })
      if (top !== Infinity) height = Math.max(0, Math.ceil(base - top) + PAD_GAP)
    }
    /*
      ⚠️ 值没变就别写。

      写 --pad-h 会改画布高度 → 引擎的 handleResize 跟着跑 → 而它有个小动作：
      把按键 opacity:0 亮 250ms 量完尺寸再收回去。那两次 style 写入又会触发我们盯着
      pad.style 的 MutationObserver → 再回到这里。写不写得一样并不影响循环成不成立，
      但**每写一次就是一次 style 失效 + 一次强制同步布局**（上面那圈 getBoundingClientRect），
      转屏、地址栏收放、引擎自己 resize 的时候会连着抖好几下。
      加这一道之后，量出来没变化的那些轮次直接就地停住。
    */
    if (height === lastPadH) return
    lastPadH = height
    root.style.setProperty('--pad-h', `${height}px`)
  }

  /** 见 RuntimeHandle.setStageMode。开局前调也行，开局时会补上（applyTouchInput） */
  const setStageMode = (mode: StageMode) => {
    stageMode = mode
    applyStageMode()
    refreshPadMetrics()
  }

  /**
   * 开局后把触屏输入摆正：谁接手指、屏幕按键要不要画。
   *
   * ── 为什么要管虚拟手柄 ─────────────────────────────────────
   * EmulatorJS 显示虚拟手柄的条件是 `this.touch`（startGame 末尾那句
   * `this.touch && (this.virtualGamepad.style.display = "")`），而 touch 只在
   * **玩家用手指点了「开始游戏」按钮**时才置 true —— 监听挂在 createStartButton
   * 建出来的那个按钮上。我们设了 EJS_startOnLoaded，按钮建出来就被程序自己点掉了，
   * 玩家的手指从来没碰到它，于是 touch 永远是 false，虚拟手柄一直是 display:none。
   *
   * ── 指针优先的平台默认不画按键 ─────────────────────────────
   * 引擎的虚拟手柄是 `position:absolute; bottom:50px; width:100%`，正正压在画面下半部分 ——
   * 而 NDS 的触摸屏就是下面那块。默认收起来，把整块屏幕留给手指；需要实体按键的游戏
   * （马力欧赛车 DS 之类）玩家可以在工具栏 🎮 里调回来（handle.setEnginePad）。
   *
   * 触屏判断优先用引擎自己算好的 isMobile / hasTouchScreen，拿不到再自己看指针类型；
   * matchMedia 要在 iframe 那个 window 上问，不是外面这个。
   * 玩家在设置里主动关掉过虚拟手柄就尊重他的选择，不强行打开。
   */
  const applyTouchInput = (win: Window & Record<string, unknown>) => {
    const emu = win.EJS_emulator as EjsEmulator | undefined
    if (!emu) return
    const coarse = typeof win.matchMedia === 'function' && win.matchMedia('(any-pointer:coarse)').matches
    if (!emu.isMobile && !emu.hasTouchScreen && !coarse) return

    /*
      麻将机：引擎那套街机按键（摇杆 + 按键 1–6）在这里一颗都用不上 —— MAME 的麻将键只认键盘。
      收掉它，换成播放器画的麻将面板（MahjongPad，caps 'mahjongPad' 在 installMahjongInput 里声明）。
      两套同时出现的话，玩家先按到的是没反应的那套。
    */
    if (mahjongPanel) {
      emu.toggleVirtualGamepad?.(false)
      padAvailable = false
      padShown = false
      syncTouchCaps()
      return
    }

    // 这台机器本身就是靠戳屏幕玩的 → 画布必须收得到指针事件
    pointerFirst = POINTER_FIRST.has(options.platform)
    if (pointerFirst) setCanvasPointer(emu, true)

    /*
      先真的打开一次，**确认它真的画出来了**，再决定要不要留着。

      光看 toggleVirtualGamepad 存在不算数。那个容器是 setVirtualGamepad() 按核心
      的按键表填的，核心认不出来时会是个空 div；CSS 没加载时 display 也可能还是 none。
      两样都验一遍，padAvailable 才作数 —— 工具栏那个开关和开局提示都靠它，
      说错了比不说更糟：玩家会照着提示在画面上乱按。

      注意「能不能画」和「默认画不画」是两回事：玩家在引擎设置里关过虚拟手柄，
      那只决定默认收起，**不代表这台设备画不出来**。要是把它当成不可用，
      工具栏那个开关就会变成一颗按了没反应的死按钮。
      中间这一开一关在同一个任务里跑完，不会真的闪一下。
    */
    emu.touch = true
    emu.toggleVirtualGamepad?.(true)
    const pad = emu.virtualGamepad
    padAvailable = Boolean(pad && pad.children.length > 0 && win.getComputedStyle(pad).display !== 'none')

    // 默认收起的两种情况：指针优先的平台（别压着触摸屏）、玩家自己在引擎设置里关过
    const settingOff = emu.getSettingValue?.('virtual-gamepad') === 'disabled'
    padShown = padAvailable && !pointerFirst && !settingOff
    if (padAvailable) emu.toggleVirtualGamepad?.(padShown)
    syncTouchCaps()

    // 播放器可能在开局前就报过场合（见 setStageMode），到这儿才有稳定的 <html> 可写
    applyStageMode()
    refreshPadMetrics()
    /*
      引擎自己也会开关这套按键（玩家在它的设置菜单里点「虚拟手柄：关闭」），走的是
      style.display，我们收不到任何回调 —— 盯住 style 属性，一变就重量一次，
      否则按键已经收了、画布还留着那截空白。
    */
    if (pad && !padObserver && typeof MutationObserver === 'function') {
      // 用外层的 MutationObserver 盯 iframe 里的节点：同源，跨 realm 观察没有问题
      const observer = new MutationObserver(() => refreshPadMetrics())
      observer.observe(pad, { attributes: true, attributeFilter: ['style'] })
      padObserver = observer
    }
  }

  /**
   * 麻将机的输入（为什么见 mahjongPanel.ts 的文件头）。三条路汇到同一座键盘桥：
   *   键盘 —— 打开引擎的「键盘直通」；白名单外的键（MAME 的 P 暂停、Tab 菜单、Esc …）在桥里拦下
   *   手柄 —— 左右选牌、A 出牌，其余见 MAHJONG_GAMEPAD_MAP；Start / Select 仍由引擎走 RetroPad
   *   触屏 —— MahjongPad 调 handle.mahjongPress
   *
   * 键盘直通只写 allSettings（第三参 true），不进玩家存下来的引擎设置：别的街机游戏照旧是
   * 「键盘 → RetroPad」，玩家也不用自己去引擎菜单里翻这一项。
   * ⚠️ 必须在开局之后：设置菜单（changeSettingOption 的回调）和 gameManager 都是 startGame 里才建好的。
   */
  const installMahjongInput = (win: Window & Record<string, unknown>) => {
    const emu = win.EJS_emulator as EjsEmulator | undefined
    const parent = emu?.elements?.parent
    if (!emu || !parent || mahjongKeyboard) return
    try {
      emu.changeSettingOption?.('keyboardInput', 'enabled', true)
      // 碰（左 Alt）/ Last Chance（右 Alt）：引擎默认把 Alt 挡在核心外面
      emu.changeSettingOption?.('altKeyboardInput', 'enabled', true)
    } catch (error) {
      diagLog('mahjong', 'warn', `打开键盘直通失败：${error instanceof Error ? error.message : String(error)}`)
      return
    }
    mahjongKeyboard = installMahjongKeyboard(parent, win, {
      // 引擎自己的弹窗（改键 / 金手指 / 联机输入框）开着时完全让开，同 hotkeyBridge 的 busy
      passThrough: (e) => isTyping(e.target) || emu.isPopupOpen?.() === true,
    })
    mahjongGamepad = startMahjongGamepad(
      mahjongKeyboard,
      // 焦点在 iframe 里，手柄只对这个文档可见（见 frameFocus.ts）；被权限策略挡住时读成空
      () => readGamepadsSafe(win.navigator) as unknown as readonly (Gamepad | null)[],
      (tile) => showMahjongCursor(parent, tile),
    )
    // 引擎的改键面板只改 RetroPad，麻将键根本不经过它 —— 留着入口只会让人改了白改
    caps.delete('remapKeys')
    caps.add('mahjongPad')
    options.onCaps?.(caps)
    diagLog('mahjong', 'info', `麻将面板接管键盘 / 手柄（${mameBootRomset}）`)
  }

  /** 光枪游戏的扳机改绑，必须赶在 callMain 之前（为什么见 lightgunTriggerCfg）。写不进去就开不了枪，要留痕 */
  const writeLightgunCfg = (emu: EjsEmulator) => {
    try {
      const fs = emu.gameManager?.FS
      if (!fs?.writeFile || !fs.readFile) throw new Error('FS 不可用')
      const cfg = lightgunTriggerCfg(mameBootRomset, new TextDecoder().decode(fs.readFile(RETROARCH_CFG_PATH)))
      ensureParentDir(fs, cfg.path)
      fs.writeFile(cfg.path, cfg.text)
    } catch (error) {
      console.warn('[emulatorjs] 光枪扳机配置没写进去，游戏里会开不了枪', error)
    }
  }

  /** 光枪游戏的瞄准 / 开枪 / 换弹（为什么见 lightgunAim.ts 的文件头）。开局后才有画布和 gameManager */
  const installLightgunInput = (win: Window & Record<string, unknown>) => {
    const emu = win.EJS_emulator as EjsEmulator | undefined
    const parent = emu?.elements?.parent
    const canvas = emu?.canvas
    if (!emu || !parent || !canvas || lightgunAim) return
    lightgunAim = installLightgunAim({
      canvas,
      parent,
      win,
      input: (player, index, value) => emu.gameManager?.simulateInput?.(player, index, value),
      busy: () => emu.paused === true || emu.isPopupOpen?.() === true,
    })
    caps.add('lightgun')
    options.onCaps?.(caps)
    diagLog('lightgun', 'info', `光枪瞄准已接管（${mameBootRomset}）`)
  }

  /** 手柄选牌光标的提示。实机牌下印着 A–N，这里只说「选中的是哪个字母」，不必知道牌的位置 */
  const showMahjongCursor = (parent: HTMLElement, tile: MahjongTileKey) => {
    if (!mahjongHud) {
      const hud = parent.ownerDocument.createElement('div')
      hud.setAttribute('role', 'status')
      hud.style.cssText =
        'position:absolute;left:50%;top:10px;transform:translateX(-50%);z-index:5;pointer-events:none;' +
        'padding:4px 12px;border-radius:999px;background:rgba(0,0,0,.75);color:#fff;' +
        'font:600 14px/1.5 system-ui,sans-serif;border:1px solid rgba(255,255,255,.35);transition:opacity .2s'
      parent.appendChild(hud)
      mahjongHud = hud
    }
    mahjongHud.textContent = fmt(getT().runtime.mahjongCursor, { tile: tile.toUpperCase() })
    mahjongHud.style.opacity = '1'
    window.clearTimeout(mahjongHudTimer)
    mahjongHudTimer = window.setTimeout(() => {
      if (mahjongHud) mahjongHud.style.opacity = '0'
    }, 2500)
  }

  /**
   * 把焦点交给引擎：先给 iframe，再给引擎的 parent 元素。
   *
   * ⚠️ 光 focusFrame(iframe) 不够（2026-11-19《龙虎争霸1》用 Playwright 逐条记 focusin / focusout 实测）：
   * 引擎在 startGame 末尾已经 `elements.parent.focus()` 过，可外层再调 iframe.focus() 时 Chrome 会把
   * iframe 里的焦点重置回 <body>（focusout ejs_parent，栈顶就是 focusFrame）。而引擎的 keyChange、
   * RetroArch 的键盘回调（`!parent`）都挂在 parent 上，<body> 上的 keydown 谁也收不到 ——
   * 玩家点完「开始游戏」按键盘没反应，非得先点一下画面。工具栏操作完调 handle.focus() 也是同一个坑。
   * parent 自带 tabindex=-1，focus 得上；preventScroll 同 focusFrame 的理由。
   */
  const focusEngine = () => {
    focusFrame(iframe)
    try {
      emuOf()?.elements?.parent?.focus({ preventScroll: true })
    } catch {
      /* 引擎还没建好或已经拆了：焦点至少在 iframe 上，手柄照样读得到 */
    }
  }

  /** 工具栏那个「屏幕按键」开关走这里。引擎压根没画出按键时是空操作 */
  const setEnginePad = (show: boolean) => {
    if (!padAvailable) return
    const emu = emuOf()
    if (!emu) return
    emu.touch = true
    emu.toggleVirtualGamepad?.(show)
    padShown = show
    syncTouchCaps()
    refreshPadMetrics()
  }

  /**
   * 撤加载遮罩的唯一入口。
   *
   * ⚠️ 以前接的是 EJS_ready，那是个陷阱：EmulatorJS 在建完「开始游戏」按钮之后 20ms
   * 就发 ready（见 emulator.js 的 createStartButton），这时核心和 ROM 一个字节都还没下。
   * 遮罩一撤，露出来的正是引擎自己那行「下载游戏数据 16%」—— 玩家看到的是文字而不是
   * 进度条，而且这时候按键根本没人接。真正「能玩了」的信号是 start，
   * 它在 startGame() 的最后一行发出，那时画布已经挂上、主循环已经在跑。
   */
  const finishStart = (win: Window & Record<string, unknown>) => {
    if (started || destroyed) return
    started = true
    stopStartWatch()
    // 菜单「退出」按钮 / 其它路径仍可能触发引擎 exit：记下时刻，随后的 Aborted(undefined) 按计划内退出处理
    try {
      ;(win.EJS_emulator as { on?: (ev: string, cb: () => void) => void } | undefined)?.on?.('exit', () => {
        engineExitAt = Date.now()
      })
    } catch {
      /* 引擎换了实现：只是少一道过滤 */
    }
    // 历史版本可能在 EmulatorJS 自己的设置里留下 shader；开局后重新固定推荐的清晰像素效果。
    applyGbaPixelMode(emuOf())
    options.onReady?.()
    options.onStart?.()
    stopNdsPerformanceWatch?.()
    stopNdsPerformanceWatch = watchNdsPerformance(win)
    refineCaps()
    if (crashReported) return
    /*
      DIP 在核心载入 ROM 后才可读。先应用站点默认并核对玩家保存的档位，再决定触屏布局：
      可切换麻将机默认麻将面板，但玩家若选了 Joystick，就必须保留通用方向键 / 虚拟手柄。
    */
    const emuForDip = emuOf()
    if (options.platform === 'arcade' && (options.arcadeDip?.trim() || isMahjongPanelDipRomset(mameBootRomset)) && emuForDip) {
      applyArcadeDipDefault(emuForDip)
    }
    if (isMahjongPanelDipRomset(mameBootRomset) && emuForDip) mahjongPanel = mameSetUsesMahjongPanel(emuForDip)
    applyTouchInput(win)
    const emuForKeys = emuOf()
    /*
      键位的补齐 / 迁移 / 保存只是锦上添花，出错不能拖垮后面：麻将面板、键盘焦点、电池存档
      定时器、联机都排在它后面。2026-12-31 这里抛过一次错，麻将机在手机上一颗按键都没有。
    */
    try {
      if (emuForKeys) hookControlPersistence(emuForKeys)
    } catch (error) {
      console.error('[emulatorjs] 键位初始化失败，沿用引擎当前键位：', error)
    }
    if (mahjongPanel) installMahjongInput(win)
    if (lightgun) installLightgunInput(win)
    /*
      《狂热节拍》这类开机自检要跑一分多钟（S RAM / HDD 迟迟不出 OK，见 mameBootSkip.ts）：
      单人开局时快进跑过去。联机不行 —— 两边帧必须同步，房主快进会直接失步。
    */
    const bootFrames = options.platform === 'arcade' && !netplay ? mameBootFastForwardFrames(mameBootRomset) : 0
    const bootEmu = bootFrames ? emuOf() : undefined
    if (bootEmu?.gameManager) {
      cancelBootFastForward = fastForwardBoot(bootEmu.gameManager, bootFrames, {
        restoreRatio: Number(bootEmu.getSettingValue?.('ff-ratio')) || 3,
      })
    }
    /*
      指针优先的平台（画布本身就是触摸屏）绝不能让引擎锁鼠标指针，见 releaseMouseLock。

      ⚠️ 这一句**不能挪进 applyTouchInput** —— 那个函数一开头就 `if (!isMobile &&
      !hasTouchScreen && !coarse) return`，桌面浏览器根本进不去；而锁定指针恰恰只在
      桌面上发生（手机上没有 pointer lock 这回事）。放在这里、按平台判，才覆盖得到。
    */
    if (POINTER_FIRST.has(options.platform) || lightgun) {
      const emu = emuOf()
      if (emu) releaseMouseLock(emu)
    }
    setupScreenLayout(win)
    /*
      把焦点交给 iframe —— 手柄和键盘都指着它。

      玩家点的「▶ 开始」在外层页面上，不主动交焦点的话 iframe 一直没有焦点：
      引擎在里面读 navigator.getGamepads() 只能读到一串 null（手柄按下的那一刻
      哪个文档有焦点才给哪个），键盘监听也收不到 keydown。见 frameFocus.ts。
    */
    focusEngine()
    // 电池存档的补刷：定时 + 转入后台。两者都只在开局之后才有意义
    saveFlushTimer = window.setInterval(flushSaveFiles, SAVE_FLUSH_MS)
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', flushSaveFiles)
    if (netplay) void startNetplay(win)
  }

  /**
   * 开局前的兜底轮询（400ms 一次，开局或销毁即停）。管三件事：
   *
   * 1. **引擎起不来时把话接出来**。startGameError() 只把错误写进它自己那个加载框，
   *    外加一句 console.log —— 级别太低，错误探针（只收 error / warn）逮不着；
   *    而那个框正被遮罩盖着，不接出来的话玩家就对着一块黑屏干等。
   * 2. **start 事件万一没来**。走 CDN 的 EmulatorJS 版本随时会变，多认一个
   *    emulator.started 标志，比只认事件保险 —— 否则遮罩就再也撤不掉了。
   * 3. **卡死了要有个交代**。EmulatorJS 有好几处 promise 断在半路就再也不 resolve
   *    （4xx/5xx 的 TypeError 死锁是一种，syncfs 之类被 IndexedDB 挡住是另一种），
   *    这时候它既不报错也不动 —— 遮罩会一直挂着。超过 STALL_MS 没动静就报出来，
   *    并且**把引擎当时那行状态文字一起带上**：那行字（「下载游戏数据 100%」
   *    「解压游戏数据」）直接指出卡在哪一步，否则这种问题根本没法查。
   */
  const watchStart = (win: Window & Record<string, unknown>) => {
    // 从「真正开始盯」这一刻起算。lastBeat 的初值是挂载时刻，而挂载和这里之间隔着街机 ROM 的
    // 预下载（几十 MB 的 romset 在慢网上要几十秒）—— 不重置的话第一拍就判成「卡住了」，
    // 白白下完的 ROM 被扔掉重来
    beat()
    const pollStart = () => {
      if (destroyed || started) {
        stopStartWatch()
        return
      }
      const doc = iframe.contentDocument
      const msg = doc?.querySelector('.ejs_error_text')?.textContent?.trim()
      if (msg) {
        stopStartWatch()
        reportEngineError(msg)
        return
      }
      if ((win.EJS_emulator as EjsEmulator | undefined)?.started) {
        finishStart(win)
        return
      }
      const stage = doc?.querySelector('.ejs_loading_text')?.textContent?.trim() ?? ''
      if (stage !== lastStage) {
        lastStage = stage
        // 去掉百分比只留阶段名，避免下载进度一秒刷几十行把别的日志挤掉
        const stageName = stage.replace(/\s*[\d.]+\s*(?:%|MB)\s*$/i, '')
        if (stageName !== lastStageName) {
          lastStageName = stageName
          diagLog('stage', 'info', stage)
        }
        beat()
      }
      const stallBudget = isMameCurrentCore(core)
        ? MAME_CURRENT_STALL_MS
        : options.platform === 'arcade' ? ARCADE_CORE_START_STALL_MS : STALL_MS
      // 引擎这一段（核心下载 / 解压 / 编译）卡住与 ROM 内容无关：按运行时故障，原地重试一次但不换语言 ROM
      if (Date.now() - lastBeat > stallBudget) failLoad(fmt(rt.ejsStalled, { stage: lastStage || core }), 'runtime')
    }
    startWatchVisibility = () => {
      if (document.visibilityState === 'hidden') {
        window.clearInterval(startWatch)
        startWatch = 0
        return
      }
      // 移动端切后台数分钟后，浏览器会冻结轮询和 WASM 编译；隐藏时间不能吃掉核心的卡死预算。
      beat()
      if (!destroyed && !started && !loadFailed && !crashReported && !startWatch) {
        startWatch = window.setInterval(pollStart, 400)
      }
    }
    document.addEventListener('visibilitychange', startWatchVisibility)
    if (document.visibilityState !== 'hidden') startWatch = window.setInterval(pollStart, 400)
  }

  iframe.addEventListener('load', () => {
    if (destroyed) return
    const win = iframe.contentWindow as (Window & Record<string, unknown>) | null
    const doc = iframe.contentDocument
    if (!win || !doc) {
      // 走 failLoad：置上 loadFailed 闩，免得看门狗之后再报第二次
      failLoad(rt.ejsInitFailed, 'runtime', { keepEdge: true })
      return
    }
    void (async () => {
      try {
        // 核心起步内存给不出就别先下几百 MB 的 ROM（preflightCoreMemory 的注释）
        if (!preflightCoreMemory('before-rom')) return
        // 本地 ZIP 也能改名后与其它版本同名。并行读取目录，失败时仍允许原来的本地启动流程。
        const localArcadeFingerprint = isFile && options.platform === 'arcade' && /\.zip$/i.test((options.game as File).name)
          ? assertValidZipBlob(options.game as File, '街机 ROM', { timeoutMs: 2500, signal: prepareAbort.signal })
              .then((entries) => arcadeRomFingerprint(entries, options.arcadeMameDisks))
              .catch(() => undefined)
          : null
        // WFC 会话和大 ROM 下载并行请求；服务不可用不能拖慢或阻断单机开局。
        const localWfcRom = isFile && options.platform === 'nds' &&
          isWorldAtWarNdsRomHeader(new Uint8Array(await (options.game as File).slice(0, 16).arrayBuffer()))
        const ndsWfcTask = options.platform === 'nds' && (options.gameSlug === 'call-of-duty-world-at-war' || localWfcRom)
          ? prepareNdsWfcSession('call-of-duty-world-at-war', prepareAbort.signal).catch((error) => {
              console.warn('[emulatorjs] WFC 中继暂不可用，游戏仍可离线游玩：', error)
              return null
            })
          : null
        // 本地文件不走下面的预下载分支，也必须挡住错误页、截断 ROM 与 ZIP 解压炸弹。
        if (isFile && validateNds) await validateNds(options.game as File)


        /**
         * 这些工作以前全排在 ROM 下载**之后**：几十 MB 的 romset 下完，才开始清引擎缓存、
         * 拉 socket.io / ICE，再开始额外 BIOS。它们彼此没有数据依赖，串行只会把各自 RTT
         * 和慢请求一段段加到冷启动上。现在趁 ROM 下载占用网络等待时间并行做，真正需要
         * loader.js 时再统一收口；任一可选任务失败仍沿用原来的降级策略。
         */
        const biosPlan = planBiosFiles(options.biosUrl, options.biosSet)
        const biosDownloads = new Map<string, Promise<Uint8Array | null>>()
        for (const file of biosPlan.files) {
          // Map 构造前先执行 files.map(...) 会让重复 URL 的 fetch 都已经发出去；必须先查再启动。
          // fetchBiosBytes 自己把网络失败收成 null，因此并行期间也不会产生未处理的 rejection。
          if (!biosDownloads.has(file.url)) {
            biosDownloads.set(
              file.url,
              fetchBiosBytes(file.url, beat, options.onProgress, prepareAbort.signal),
            )
          }
        }
        /*
          MAME 的 CHD 也趁 ROM 下载时并行拉取，但不塞进 BIOS 下载表：它是具体游戏的媒体盘，
          体积可以是 BIOS 的上百倍，且失败必须阻止开局，不能沿用 BIOS “让核心自己再试”的降级。
        */
        const mameDiskDownloads = new Map<MameArcadeDiskSource, Promise<Blob | null>>()
        const mameDisksToFetch = options.platform === 'arcade' && isMameCurrentCore(core) && !isFile
          ? (options.arcadeMameDisks ?? [])
          : []
        // CHD 期间把其它阶段的进度先压住，别让进度条在 CHD 才下一半时就停在 99%（见 romProgress.ts）
        const progressGate = mameDisksToFetch.length ? gateProgressUntilRomComplete(options.onProgress) : null
        if (progressGate && options.onProgress) options.onProgress = progressGate.other
        const romProgressFor = mameDisksToFetch.length
          ? combinedRomProgress(progressGate?.rom, {
              rom: 0,
              ...Object.fromEntries(mameDisksToFetch.map((disk) => [`chd:${disk.name}`, disk.storedBytes])),
            })
          : () => options.onProgress
        const romProgress = romProgressFor('rom')
        const mameRomProgress = (disk: MameArcadeDiskSource) => romProgressFor(`chd:${disk.name}`)
        /** 媒体盘单独一只 AbortController：核心后来被纠正成 FBNeo 时，160MB 的 CHD 不该继续白下 */
        const mameDiskAbort = new AbortController()
        prepareAbort.signal.addEventListener('abort', () => mameDiskAbort.abort(), { once: true })
        if (options.platform === 'arcade' && isMameCurrentCore(core)) {
          for (const disk of options.arcadeMameDisks ?? []) {
            try {
              mameDiskPath(disk)
              const diskProgress = mameRomProgress(disk)
              mameDiskDownloads.set(disk, fetchMameDiskBytes(
                disk, beat, diskProgress, mameDiskAbort.signal, options.onRomLoadStart,
              ).then((blob) => {
                // 节流可能吞掉最后一帧；校验通过就明确记满，CHD 期间压住的进度才会放出来
                diskProgress?.({ phase: 'rom', ratio: 1 })
                return blob
              }).catch((error) => {
                if (!mameDiskAbort.signal.aborted) {
                  console.warn(`[emulatorjs] MAME 必需媒体盘下载失败：${disk.name}.chd`, error)
                  /*
                    以前这里只返回 null，真正原因（404 / SHA 不符 / 断网）丢掉，要等 37MB 核心下载、
                    242MB wasm 编译完到 startGame 才报一句「资源未下载完成」，接着自动重试从 0 再下 160MB，
                    还把好好的 ROM 判坏去切备用源。现在立刻带着原因报出来，且按 runtime 处理（不判坏 ROM）。
                  */
                  failLoad(fmt(rt.ejsMameDiskFailed, { disk: disk.name, msg: error instanceof Error ? error.message : String(error) }), 'runtime')
                }
                return null
              }))
            } catch (error) {
              console.warn(`[emulatorjs] MAME 必需媒体盘配置无效：${disk.name || '未知'}`, error)
              mameDiskDownloads.set(disk, Promise.resolve(null))
            }
          }
        }
        /**
         * 平台级 BIOS（`EJS_biosUrl`）和这款游戏自己那套系统包是不是同一块板子。
         * 两边名字都拿得到、又不相等 → 平台那份对这个游戏没用，别下（见下面 EJS_biosUrl 的注释）。
         *
         * ⚠️ 跳过是有前提的，三条同时成立才敢跳（2026-09-20 补的，早先只比了名字）：
         *
         *   1. **平台是 arcade**。「一个包只跑一块板子」是街机的事实；别的平台（PS1 那种）
         *      平台级 BIOS 是**必需**的，拿一个手输的系统名去把它顶掉就是整局起不来。
         *   2. **这款游戏自己那份真的会写进去**（`plan.files` 非空 —— 绑了地址、名字也合法）。
         *      否则跳掉平台那份等于**一份 BIOS 都不下**，比不跳更糟：后台把系统名填错一个字母
         *      就会走到这里，而症状和「真没绑地址」一模一样。
         *   3. 两边名字都取得到且不相等。
         *
         * 所以 plan 必须在**这里**就先算出来（下面写文件时复用同一个对象，不重算）。
         */
        const platformBiosName = biosNameOfUrl(options.biosUrl)
        const gameBiosName = options.biosSet?.name?.trim().toLowerCase() ?? ''
        const skipPlatformBios = Boolean(
          options.platform === 'arcade' &&
            platformBiosName &&
            gameBiosName &&
            platformBiosName !== gameBiosName &&
            biosPlan.files.length > 0,
        )
        /**
         * 服务端按 romset 索引确认「这是已知 romset、不需要任何 BIOS」（Game.arcadeNoBios）。
         * 平台那格填的是 neogeo.zip，而恐龙快打这类 CPS / 老板子游戏根本用不上：冷启动实测
         * 它排在核心解压之后又占 1.6 秒（还要占一份引擎缓存）。只对 FBNeo 生效 —— 索引来自
         * FBNeo 驱动表；后台手填了 arcadeBios 或 RomData 的游戏服务端根本不会给这个标记。
         */
        const noBiosNeeded = Boolean(
          options.platform === 'arcade' && options.arcadeNoBios && supportsFbneoRomData(core) &&
            !options.arcadeRomData?.trim() && !gameBiosName,
        )
        const gbaUsesHleBios = usesBuiltInGbaHleBios(options.platform, core)
        /** 这次真正交给引擎去下载的平台级 BIOS（空串 = 标不设 EJS_biosUrl）。进度探针也用这个值 */
        let engineBiosUrl = skipPlatformBios || noBiosNeeded || gbaUsesHleBios ? '' : (options.biosUrl ?? '')
        const configuredEngineBiosUrl = engineBiosUrl
        // BIOS 线路探测和 ROM / 核心无依赖；先并行探测，等 ROM 准备好再收口到模拟器配置。
        const engineBiosUrlTask = configuredEngineBiosUrl
          ? reachableRomAssetUrl(configuredEngineBiosUrl, prepareAbort.signal).then((preferredBiosUrl) => {
              if (preferredBiosUrl !== configuredEngineBiosUrl) {
                console.warn(`[emulatorjs] 平台 BIOS 改走读得更快的资源域：${new URL(preferredBiosUrl, location.href).host}`)
              }
              return preferredBiosUrl
            }).catch(() => prepareAbort.signal.aborted || destroyed ? '' : configuredEngineBiosUrl)
          : Promise.resolve('')
        let engineBiosUrlResolved = false
        const resolveEngineBiosUrl = async () => {
          if (destroyed || prepareAbort.signal.aborted) return false
          if (engineBiosUrlResolved) return true
          const resolvedUrl = await engineBiosUrlTask
          if (destroyed || prepareAbort.signal.aborted) return false
          engineBiosUrl = resolvedUrl
          engineBiosUrlResolved = true
          return true
        }
        if (noBiosNeeded && options.biosUrl) {
          console.info(`[emulatorjs] 跳过平台级 BIOS（${platformBiosName || options.biosUrl}）：这个 romset 不需要 BIOS`)
        }
        if (gbaUsesHleBios && options.biosUrl) {
          console.info('[emulatorjs] mGBA 使用内置 HLE BIOS；GBA 平台 BIOS 仅供兼容旧数据，不影响当前核心')
        }
        if (skipPlatformBios) {
          // 必须留痕：将来这款游戏报「缺文件」时，第一件事就是确认平台 BIOS 是被这条规则
          // 主动跳过的 —— 后台「BIOS 包（系统名）」填错了系统名会走到这里
          console.info(`[emulatorjs] 跳过平台级 BIOS（${platformBiosName}.zip）：这款游戏要的是 ${gameBiosName}.zip`)
        }
        /*
          ROM 还在下载 / 解密时，把引擎入口与核心并行拉进 HTTP 缓存（见 ejsStartWarm.ts）。
          PS1 的 CHD 要等读到头才最终定核心，这里先按传输地址预测（psxCoreForTransfer）；
          PS1 BIOS 512KB 以前排在核心解压之后、实测占开局最后 2.7 秒，一样并行拉。
        */
        const warmCore = options.platform === 'psx'
          ? psxCoreForTransfer('psx', core, isFile ? (options.game as File).name : remoteGameUrl) ?? core
          : core
        /*
          2026-11-11 大陆 Firefox《圆桌骑士》：ROM 4.9 秒就到了，引擎却又串行走了 css 2.5 秒 → 语言包 0.9 秒
          → 核心报告 → 7z 解压脚本 1 秒。语言包和 extract7z.js 一起预热；css 见 preloadEjsStyle。
        */
        const warmPaths = emulatorJsRuntimePaths(warmCore, EJS_LANG[getLang()])
        const warmLanguage = warmPaths[EJS_LANG[getLang()] ?? '']
        const warmCoreDataUrl = ejsCoreAsset(`cores/${encodeURIComponent(emulatorJsCoreDataFile(warmCore))}`)
        preloadEjsStyle(doc, ejsRuntimeAsset('emulator.min.css'))
        const assumeUncached = engineCachePurgePending() || engineCacheOff
        const coreWarmTask = warmEmulatorJsStart({
          always: [
            ejsRuntimeAsset('emulator.min.js'),
            ejsCoreAsset(`cores/metadata/${encodeURIComponent(emulatorJsCoreFileFor(warmCore))}.json`),
            ...(warmLanguage ? [warmLanguage] : []),
          ],
          large: [warmCoreDataUrl],
          // 只有核心需从 .data 解压时才用到 7z；核心缓存命中则跳过这份预热。
          coreMiss: [warmPaths[EJS_EXTRACT_7Z_FILE]],
        }, {
          assumeUncached,
          coreDataUrl: warmCoreDataUrl,
          // 和实际 fetch 事件用同一文件名作键，才能区分“预热了这个核心”和“碰巧是同平台”。
          coreKey: emulatorJsCoreDataFile(warmCore),
          onCoreWarmEvent: options.onCoreWarmEvent,
          // 预热只是当前会话的并行工作；退出或切换游戏后不能继续占用带宽。
          signal: prepareAbort.signal,
        })
        // BIOS 线路确认后再检查它自己的引擎缓存，避免探测结果反过来拖住 ROM 和核心的首个请求。
        void Promise.all([coreWarmTask, engineBiosUrlTask]).then(async ([, biosUrl]) => {
          if (destroyed || prepareAbort.signal.aborted || !/^https?:|^\//.test(biosUrl)) return
          await warmEmulatorJsStart({ always: [], large: [biosUrl] }, { assumeUncached, signal: prepareAbort.signal })
        }).catch(() => {})
        const cachePurgeTask = purgePoisonedEngineCache()
        // 邀请局提前并行预取小型联机资源，首帧后开房会复用在途请求；单人局不发这些请求。
        if (netplay) {
          void ensureSocketIo(doc)
          void fetchIceConfig()
        }

        if (!isFile && options.platform === 'psx' && isPsxM3uUrl(remoteGameUrl)) {
          options.onRomLoadStart?.()
          try {
            if (!PSX_RANGE_ENABLED) throw new Error('本站尚未启用 PS1 多盘流式读取')
            preparedPsxRange = await preparePsxRangePlaylist(
              remoteGameUrl,
              prepareAbort.signal,
              fetch,
              (message) => {
                if (destroyed) return
                logEngine(`[psx-range] ${message}`)
                reportStreamFatal(message)
              },
              () => {
                try { return emuOf()?.gameManager?.getCurrentDisk?.() } catch { return undefined }
              },
            )
            options.onProgress?.({
              phase: 'rom',
              loaded: Math.min(preparedPsxRange.startupBytes, preparedPsxRange.size),
              total: preparedPsxRange.size,
              streaming: true,
            })
            console.info(`[emulatorjs] PS1 多盘 Range 可用：${preparedPsxRange.heads.length} 张盘，${preparedPsxRange.size} 字节`)
          } catch (error) {
            if (destroyed || prepareAbort.signal.aborted) return
            const message = `PS1 多盘组暂时无法流式读取：${error instanceof Error ? error.message : String(error)}。请检查 M3U 与同目录 CHD 是否都已发布，且对象支持 Range。`
            console.error('[emulatorjs] PS1 多盘组准备失败：', error)
            failLoad(message, 'runtime', { keepEdge: true })
            return
          }
        } else if (PSX_RANGE_ENABLED && !isFile && canStreamPsxChd(options.platform, remoteGameUrl)) {
          options.onRomLoadStart?.()
          try {
            preparedPsxRange = await preparePsxRangeDisc(
              remoteGameUrl,
              discNameFor(remoteGameUrl, options.gameName),
              prepareAbort.signal,
              fetch,
              (message) => {
                if (destroyed) return
                logEngine(`[psx-range] ${message}`)
                reportStreamFatal(message)
              },
            )
            options.onProgress?.({
              phase: 'rom',
              loaded: Math.min(preparedPsxRange.startupBytes, preparedPsxRange.size),
              total: preparedPsxRange.size,
              streaming: true,
            })
            console.info(`[emulatorjs] PS1 CHD Range 可用，首尾区间已预热：${preparedPsxRange.size} 字节`)
          } catch (error) {
            if (destroyed || prepareAbort.signal.aborted) return
            // Range 不可用时保留原先的完整下载，不要求管理员重新上传同一款游戏。
            console.warn('[emulatorjs] PS1 CHD Range 不可用，本局按完整包下载：', error)
          }
        }

        /**
         * 只处理「远程 + 街机」：本地文件本来就是 Blob，其他平台的压缩包需要让引擎照常
         * 解开，不能一刀切。必须在写 EJS_* 和加载 loader.js 之前完成，否则引擎会抢先
         * 读取旧 URL，这一局里再改全局变量已经来不及。
         */
        /**
         * 光盘平台（PS1）：接管下载，为的是能缓存、能提前告诉玩家要下多少
         * （见 prepareRemoteDiscRom 的说明）。和街机那条互斥 —— 一个平台不会同时是两者。
         */
        if (preparedPsxRange?.multiDisc) {
          engineGameName = preparedPsxRange.name
          discRomPrepared = true
        } else if (!isFile && romArchiveRef(remoteGameUrl) && options.platform !== 'arcade') {
          options.onRomLoadStart?.()
          const extracted = await loadRemoteArchiveRom(remoteGameUrl, (p) => {
            beat()
            options.onProgress?.(p)
          }, prepareAbort.signal, validateNds, undefined, options.onRomNetworkStage)
          if (destroyed) return
          preparedArcadeBlobUrl = URL.createObjectURL(extracted.blob)
          preparedRomBlob = extracted.blob
          gameUrl = preparedArcadeBlobUrl
          engineGameName = extracted.name
          archiveRomPrepared = true
          if (isDiscPlatform(options.platform)) discRomPrepared = true
        } else if (!isFile && isRomPackUrl(remoteGameUrl) && options.platform !== 'arcade') {
          /*
            8BG 外层不是模拟器认识的 ROM 格式，所有平台都必须先还原成 manifest 里的
            原文件名和字节。复用 Blob 路径后，大包会落盘，不要求一块连续内存；旧 URL
            完全不进这支，所以现有未迁移游戏的行为一个字节不变。
          */
          if (options.forceRomRefresh && options.platform === 'gba') {
            logEngine('[gba] table trap recovery: 清 ROM 缓存与续传片后强制重新下载一次')
          }
          const prepared = await prepareRemoteDiscRom(
            remoteGameUrl,
            (p) => {
              beat()
              options.onProgress?.(p)
            },
            prepareAbort.signal,
            {
              // 8BG 自带内容版本，任何平台的密文都可以按同一 URL 安全补片；
              // 小卡带只发首片一个请求，不必为每个平台维持另一条下载链。
              resumeAcrossRefresh: Boolean(romCacheKey(remoteGameUrl)),
              forceRomRefresh: options.forceRomRefresh,
              onRomLoadStart: options.onRomLoadStart,
              onRomNetworkStage: options.onRomNetworkStage,
              validate: validateNds,
              // 外层 8BG 的密文和清单会略大于裸卡带，但绝不能让错误响应宣称几百 GB。
              maxBytes: options.platform === 'nds' ? MAX_NDS_ROM_BYTES + 64 * 1024 * 1024 : undefined,
              // ZIP 可合法附带少量说明文件；裸 ROM 的 512MB 边界仍由 assertNdsRomBlob 严格校验。
              maxUnpackedBytes: options.platform === 'nds' ? MAX_NDS_ROM_BYTES + 32 * 1024 * 1024 : undefined,
            },
          )
          if (destroyed) {
            URL.revokeObjectURL(prepared.url)
            return
          }
          // 同理：ROM 已完整到手，合成进度里的这一路记满（节流不保证最后一帧发出）
          romProgress?.({ phase: 'rom', ratio: 1 })
          preparedArcadeBlobUrl = prepared.url
          preparedRomBlob = prepared.blob
          gameUrl = prepared.url
          engineGameName = prepared.name || discNameFor(remoteGameUrl.replace(/\.8bg(?=\?|$)/i, ''), options.gameName)
          /*
            电池存档（.srm）按内容文件名命名，而 prepared.name 是管理员本机的文件名（线上大量
            「德文.gba」「日文.gba」），不同游戏会共用、互相覆盖同一份存档。改按存档 slug 命名，
            旧名字下的存档在开局前迁一次（见 ejsSaveFs.ts 的 batterySaveGameName）。
          */
          const batteryName = batterySaveGameName(options.gameSlug, engineGameName)
          if (batteryName && batteryName !== engineGameName) {
            legacyBatteryName = engineGameName
            engineGameName = batteryName
            // 引擎的改键 / 金手指 / 核心选项按 gameName 存；换了名字就要把旧键带过来（见 migrateEngineSettingsKey）
            try {
              migrateEngineSettingsKey(window.localStorage, gameId, legacyBatteryName, engineGameName)
            } catch {
              /* localStorage 不可用：设置本来也存不下 */
            }
          }
          if (isDiscPlatform(options.platform)) discRomPrepared = true
        } else if (!isFile && (
          isSelfDownloadPlatform(options.platform) && !isDiscPlatform(options.platform)
          || Boolean(romCacheKey(remoteGameUrl)) && isLargeDirectEjsRom(options.platform, remoteGameUrl)
        )) {
          /*
            NDS 和带内容版本的大型旧式直链由我们下载；小卡带继续给引擎直取。

            失败不能再退回引擎自己的整包 XHR：已经落盘的 8MB 分片会被抛在一边，播放器也
            收不到错误，无法触发那次自动重试；弱网用户于是先等我们的超时，再从 0 下载整包。
            现在把错误交回播放器：它会自动重挂一次，同一个 romv 键只补缺片；仍失败时再显示
            「重试」按钮。无 Range / 无 IndexedDB 已经在下载器内部降级，不需要用第二套下载器兜。
          */
          try {
            const prepared = await prepareRemoteDiscRom(
              remoteGameUrl,
              (p) => {
                beat() // 下载在动就不算卡
                options.onProgress?.(p)
              },
              prepareAbort.signal,
              {
                resumeAcrossRefresh: true,
                onRomLoadStart: options.onRomLoadStart,
                onRomNetworkStage: options.onRomNetworkStage,
                validate: validateNds,
                // N64、Mega CD 等直链不是 DS 卡带，不能套 512MB 的 NDS 格式上限。
                maxBytes: options.platform === 'nds' ? MAX_NDS_ROM_BYTES + 32 * 1024 * 1024 : undefined,
              },
            )
            if (destroyed) {
              URL.revokeObjectURL(prepared.url)
              return
            }
            preparedArcadeBlobUrl = prepared.url
            preparedRomBlob = prepared.blob
            gameUrl = prepared.url
            /*
              名字必须留住原始扩展名：EmulatorJS 是按扩展名认容器的，melonDS 的
              core.json 写的是 extensions:["nds"]。blob: 地址本身不带扩展名，
              喂错名字核心会当成裸镜像去解析（理由同 discNameFor 的注释）。
            */
            engineGameName = prepared.name || discNameFor(remoteGameUrl, options.gameName)
          } catch (error) {
            // 真的被取消了（换游戏 / 退出播放器）就到此为止，别接着往下开局
            if (destroyed || prepareAbort.signal.aborted) return
            const message = error instanceof Error ? error.message : String(error)
            console.warn('[emulatorjs] ROM 分片下载失败，保留已完成分片并交给播放器重试：', error)
            failLoad(message, romFailureScope(error), { keepEdge: true })
            return
          }
        } else if (preparedPsxRange) {
          engineGameName = preparedPsxRange.name
          discRomPrepared = true
        } else if (!isFile && isDiscPlatform(options.platform)) {
          const prepared = await prepareRemoteDiscRom(
            remoteGameUrl,
            (p) => {
              beat() // 下载在动就不算卡
              options.onProgress?.(p)
            },
            prepareAbort.signal,
            // PS1 的原始 ISO/PBP 和 CHD 一样会被弱网中断；只按 romv 内容版本决定能否跨刷新拼片。
            {
              resumeAcrossRefresh: Boolean(romCacheKey(remoteGameUrl)),
              onRomLoadStart: options.onRomLoadStart,
              onRomNetworkStage: options.onRomNetworkStage,
            },
          )
          if (destroyed) {
            URL.revokeObjectURL(prepared.url)
            return
          }
          // 同理：ROM 已完整到手，合成进度里的这一路记满（节流不保证最后一帧发出）
          romProgress?.({ phase: 'rom', ratio: 1 })
          preparedArcadeBlobUrl = prepared.url
          preparedRomBlob = prepared.blob
          gameUrl = prepared.url
          /**
           * ⚠️ 引擎的名字必须保留**原始扩展名**：核心是按扩展名认容器格式的
           * （.chd 是 MAME 容器、.pbp 是 PSP 打包、.cue 是文本清单）。
           * blob: 地址本身不带扩展名，这里不把名字喂对，核心会当成裸镜像去解析，
           * 报的是「格式不支持」而不是「名字不对」—— 完全指错方向。
           */
          engineGameName = prepared.name || discNameFor(remoteGameUrl, options.gameName)
          discRomPrepared = true
        } else if (!isFile && options.platform === 'arcade') {
          const prepared = await prepareRemoteArcadeRom(
            remoteGameUrl,
            (p) => {
              beat() // 下载在动就不算卡
              romProgress?.(p)
            },
            prepareAbort.signal,
            options.onRomLoadStart,
            options.onRomNetworkStage,
          )
          if (destroyed) {
            URL.revokeObjectURL(prepared.url)
            return
          }
          // 同理：ROM 已完整到手，合成进度里的这一路记满（节流不保证最后一帧发出）
          romProgress?.({ phase: 'rom', ratio: 1 })
          preparedArcadeBlobUrl = prepared.url
          preparedRomBlob = prepared.blob
          gameUrl = prepared.url
          engineGameName = prepared.name
          arcadeRomPrepared = true
          arcadeRomFingerprintValue = arcadeRomFingerprint(prepared.entries, options.arcadeMameDisks)
          detectedMameMedia = prepared.mameMedia
          preparedArcadeHack = prepared.hack

          // 新版 FBNeo 需要这些旧包没有的芯片；经实机画面验证的版本可由旧版 MAME 运行。
          // 显式配置的 RomData 仍交给 FBNeo，避免改变管理员指定的加载方案。
          const legacyCore = !prepared.hack && !options.arcadeRomData?.trim() && isFbneoCore(core)
            ? arcadeLegacyCore(prepared.name, prepared.entries)
            : undefined
          if (legacyCore) {
            console.info(`[arcade] 已匹配历史包，使用兼容核心：${core} → ${legacyCore}`)
            core = legacyCore
            reportResolvedCore(undefined, false)
          }

          if (prepared.hack?.romDataScope === 'rom' && !prepared.hack.romData) {
            // 在线与本地入口一致：ROM 专属改版没有可用清单时，不能让基础驱动误读未知包。
            failLoad(fmt(getT().player.arcadeHackNoPlan, { title: prepared.hack.title }), 'config')
            return
          }

          /**
           * 按已知改版包的范围选择 RomData：
           *   · 游戏级配置保留人工优先；没填时才用内置值；
           *   · ROM 专属配置只在当前 ZIP 的 CRC 指纹命中后使用内置值，不能从共享字段串到其它语言。
           *
           * 这些包不在 FBNeo 驱动表里，没有 dat 会报 Romset is unknown。包名也要换成
           * dat 的 ZipName，核心才会按正确短名找 ROM。
           */
          if (prepared.hack?.romData && (
            prepared.hack.romDataScope === 'rom' || !options.arcadeRomData?.trim()
          )) {
            const coreBeforeHack = core
            builtInRomData = prepared.hack.romData
            engineGameName = `${prepared.hack.zipName}.zip`
            // ROM 专属改版只在指纹命中本包后切核，不能把共享字段里的设置带给别的语言 ROM。
            const corrected = prepared.hack.romDataScope === 'rom'
              ? prepared.hack.zipName === 'wofcn'
                ? FBNEO_WOFCN_CORE
                : (isFbneoCore(core) ? core : 'fbneo')
              : arcadeCoreForRomData(core, builtInRomData)
            if (corrected !== core) {
              console.warn(`[arcade] 改版包需要 RomData，${core} 不会读取，已自动切换为 ${corrected}`)
              core = corrected
            }
            if (prepared.hack.zipName === 'wofcn') {
              // 同步更新适配器内部存档键，避免父组件状态更新与核心启动之间出现一帧旧 slug。
              if (options.gameSlug) options.gameSlug = fbneoWofcnSaveSlug(options.gameSlug)
              reportResolvedCore(':fbneo-wofcn')
            } else if (core !== coreBeforeHack) {
              reportResolvedCore()
            }
            console.info(`[arcade] 按指纹认出改版包：${prepared.hack.title}（借 ${prepared.hack.driver} 驱动），已套用内置 RomData`)
          }
          /*
            Namco System 11 / 12 只有 MAME 能跑（FBNeo 没有这两块板子的驱动）。后台没选核心时默认是 FBNeo，
            开局必然 Romset is unknown —— CRC 精确命中就直接纠正成 mame-current，并用 CRC 认出的
            真实短名，不再靠文件名启发式（canonicalMameRomset 会把 `Tekken 3 (Japan).zip` 收成
            System 11 的 `tekken`、`Soul Calibur.zip` 收成 `soul`，MAME 随即静默回菜单）。
          */
          /** 认出的板子用不上平台级 BIOS 时的原因（Namco / Model 2 共用一处清空，见下） */
          if (!(await resolveEngineBiosUrl())) return
          let unneededPlatformBios = ''
          if (prepared.namcoSet) {
            namcoSet = prepared.namcoSet
            if (!isMameCurrentCore(core)) {
              console.warn(`[arcade] ${namcoSet.board} 只能用 MAME 运行，${core} 没有这块板子的驱动，已自动切换为 mame-current`)
              core = 'mame-current'
            }
            // CRC 已确认这是 MAME 专属板卡；其它核心没有对应驱动，换核只会让玩家再等一轮后回到同一错误。
            reportResolvedCore(undefined, false)
            engineGameName = `${namcoSet.romset}.zip`
            /*
              平台级 BIOS（通常是 neogeo.zip）对这两块板子毫无用处：System 12 不需要 BIOS，
              System 11 只要 namcoc76。照下的话白占一份下载、还要被 relocateMameBios 镜像进 /roms。
            */
            if (engineBiosUrl && platformBiosName !== (namcoSet.bios ?? '')) {
              unneededPlatformBios = `${namcoSet.board} ${namcoSet.bios ? `只需要 ${namcoSet.bios}.zip` : '不需要 BIOS'}`
            }
            if (namcoSet.bios && gameBiosName !== namcoSet.bios) {
              console.warn(`[arcade] ${namcoSet.romset} 需要 BIOS 包 ${namcoSet.bios}.zip，但后台「BIOS 包（系统名）」${gameBiosName ? `填的是 ${gameBiosName}` : '是空的'}；缺它 MAME 会报 required files are missing`)
            }
          }
          /*
            Sega Model 2 等同理：FBNeo 没有这些板子。按 CRC 认出的短名覆盖文件名（merged 包 doa.zip
            选中的是哪个版本就叫哪个名字，MAME 按 CRC 在包里找得到各版本的 ROM）。
            设备 ROM（segabill …）包里没有时要靠「BIOS 包」那一档；平台级 neogeo.zip 对它们毫无用处。
          */
          if (prepared.mameCatalogSet) {
            mameCatalogSet = prepared.mameCatalogSet
            if (!isMameCurrentCore(core)) {
              console.warn(`[arcade] ${mameCatalogSet.board}（${mameCatalogSet.romset}）只能用 MAME 运行，${core} 没有这块板子的驱动，已自动切换为 mame-current`)
              core = 'mame-current'
            }
            // 目录匹配确认该 set 只有当前版 MAME 支持，不展示其它核心的必败重试入口。
            reportResolvedCore(undefined, false)
            engineGameName = `${mameCatalogSet.romset}.zip`
            const neededBios = mameCatalogSet.missingDevices.map((device) => device.shortname)
            if (engineBiosUrl && !neededBios.includes(platformBiosName)) {
              unneededPlatformBios = `${mameCatalogSet.board} ${neededBios.length ? `需要的是 ${neededBios.join(' / ')}.zip` : '的设备 ROM 已在游戏包里'}`
            }
            for (const bios of neededBios) {
              if (bios === gameBiosName || bios === platformBiosName) continue
              console.warn(`[arcade] ${mameCatalogSet.romset} 需要设备 ROM 包 ${bios}.zip，但后台「BIOS 包（系统名）」${gameBiosName ? `填的是 ${gameBiosName}` : '是空的'}；缺它 MAME 会报 required files are missing`)
            }
          }
          if (unneededPlatformBios) {
            console.info(`[emulatorjs] 跳过平台级 BIOS（${platformBiosName || engineBiosUrl}）：${unneededPlatformBios}`)
            engineBiosUrl = ''
          }
          // MAME（mame-current）按 romset 文件名认驱动：上传文件名不标准时纠正成真实 romset 名。
          // 路径前缀（roms/）不在这里加 —— 统一在下面 Object.assign 之前做一次，覆盖所有来源。
          if (isMameCurrentCore(core) && engineGameName) {
            engineGameName = canonicalMameRomset(engineGameName)
          }
        }

        if (localArcadeFingerprint) {
          arcadeRomFingerprintValue = await localArcadeFingerprint
          if (destroyed) return
        }
        // 非街机不经过上面的 BIOS 判断；ROM 已准备好后再收口 BIOS 地址，不让线路探测挡首个下载。
        if (!(await resolveEngineBiosUrl())) return

        // 在真正内层文件名确定后才决定 CHD 用哪个核心；本地文件和 .chd.8bg 解包都走这里，
        // 不能只靠远端 URL 的后缀猜。核心还要看 CHD 头里的压缩器：Beetle 不认 cdfl（见 psxChd.ts）。
        const chdHead = options.platform === 'psx' && /\.chd$/i.test(engineGameName)
          ? preparedPsxRange?.head ?? await readDiscHead(isFile ? options.game as File : gameUrl)
          : null
        const discCore = preparedPsxRange?.multiDisc
          // 低内存版就是 PCSX，多盘照样由它读（psxLowmem.ts）
          ? (core === PSX_LOWMEM_CORE ? PSX_LOWMEM_CORE : PSX_CHD_COMPAT_CORE)
          : psxCoreForPreparedName(options.platform, core, engineGameName, chdHead)
        if (discCore !== core) {
          console.info(`[emulatorjs] CHD 光盘切换核心：${core} → ${discCore}（压缩器 ${chdCompressors(chdHead)?.join('/') || '未知'}）`)
          core = discCore
          reportResolvedCore()
        }
        // 核心定稿后若与下载前预检过的不同（CHD 刚从 PCSX 换成 Beetle），再预检一次；
        // 这一步在拉引擎、解 7z、编译核心之前，给不出就省掉那十几秒并换低内存核心 / 照实报错。
        if (fbneoJs && core !== 'fbneo') {
          failLoad(rt.ejsArcadeJsCoreUnavailable, 'config')
          return
        }
        if (!preflightCoreMemory('before-engine')) return


        /**
         * ── mame-current 的两条硬约束（和 FBNeo 系列都不一样）──
         *
         * 1. **文件名即驱动名**：上传名常常不标准（明星三缺一在 MAME 里的真实 romset 是
         *    mxsqy102tw，被存成了 mxsqy.zip），核心按名字找不到驱动就回主菜单 ——
         *    和 FBNeo 那条同理（见 AGENTS 2.8）。别名表在上面 arcade 分支里已纠过，
         *    这里再纠一次是为了覆盖「玩本地 ROM」页 —— 玩家拖进来的名字同样可能不标准。
         *
         * 2. **内容必须待在子目录里**：libretro-mame 取 basename 当驱动名、**取父目录当
         *    rompath 和 system dir**（实测日志：`GET_SYSTEM_DIRECTORY: "/roms"`）。
         *    引擎默认把 ROM 写在根目录并传 "/mxsqy102tw.zip"，根路径没有父目录可解析，
         *    核心报 `Error parsing parent path` 后以 `No Driver Loaded` 启动 ——
         *    玩家看到的是 MAME 系统菜单，日志里一个像样的报错都没有。
         *
         * 所以直接把 EJS_gameName 写成 `roms/<romset>.zip`：blob 游戏 URL 走 §2.7 那个补丁
         * 取 EJS_gameName 当文件名，引擎的 writeFile 会自动建出中间目录，callMain 拿到的
         * 就是 `/roms/<romset>.zip`。这条路**不依赖任何运行时时序**（早先靠 beforeStart 钩子
         * 改模拟器实例的 fileName，线上出现过「代码已部署、ROM 也对，却照样回菜单」）。
         *
         * ⚠️ 这条只对「引擎拿 EJS_gameName 当文件名」的情形生效（blob 游戏 URL）。http(s)
         * 直链时文件名取 URL 尾段，仍要靠下面 relocateMameRom 钩子改 fileName。两条都留着。
         * ⚠️ 只在 mame-current 上做 —— FBNeo / mame2003 在根目录一直正常，别动它们。
         */
        const mameContentDir = isMameCurrentCore(core) ? 'roms/' : ''
        if (mameContentDir && engineGameName) {
          /*
            ⚠️ 只取**末段**再拼目录，别把整个名字往后接：内容名里若带了路径
            （浏览器的目录拖放、或数据里存成 `sub/game.zip`），拼出来就是
            `roms/sub/game.zip` —— 核心的父目录于是变成 `/roms/sub`，rompath 和
            **system dir 一起跑偏**，BIOS 又找不到了（症状和这次修的那个一模一样）。
            末段同时也是核心认定的驱动名（它只取 basename），所以这样取是等价的。

            这一句同时也是幂等保护：已经是 `roms/x.zip` 时，末段还是 `x.zip`，
            拼回来一模一样，不会叠成 roms/roms/。
          */
          const base = engineGameName.split('/').filter(Boolean).pop() ?? engineGameName
          engineGameName = mameContentDir + canonicalMameRomset(base)
        }

        /*
          taiko2 这类 System 10 ROM ZIP 本身看似完整，少了 CHD 时 MAME 却经常只是回到菜单。
          远端包已经在 prepareRemoteArcadeRom 里用 CRC 精确识别，所以在引擎开始下载/初始化前
          对照后台绑定；缺盘直接给出可操作的错误，不再让玩家面对一张“能进 MAME 但玩不了”的黑盒。
        */
        const activeMameDisks = isMameCurrentCore(core) && options.platform === 'arcade'
          ? (options.arcadeMameDisks ?? [])
          : []
        const mameRomset = mameContentDir
          ? (engineGameName.split('/').pop() ?? '').replace(/\.zip$/i, '').toLowerCase()
          : ''
        mameBootRomset = mameRomset
        mahjongPanel = options.platform === 'arcade' && isMahjongPanelRomset(mameRomset)
        lightgun = isLightgunGame(options.platform, core, [mameRomset])
        // 核心会答「支持存档」，但读回来就卡死（见 mameStateSupport.ts），趁按钮还没亮就摘掉
        if (isMameStateBroken(options.platform, core, [mameRomset])) {
          caps.delete('saveState')
          options.onCaps?.(caps)
        }
        const mismatchedDisk = activeMameDisks.find((disk) => disk.romset !== mameRomset)
        if (mismatchedDisk) {
          failLoad(fmt(rt.ejsMameDiskMismatch, { disk: mismatchedDisk.name, expected: mismatchedDisk.romset, actual: mameRomset || '?' }), 'config')
          return
        }
        /*
          ⚠️ 只有真要交给 MAME 跑时才拦。CRC 认出「这是 MAME 的 CHD 游戏」不等于这局要用 MAME：
          《JoJo 的奇妙冒险》jojo.zip、《街霸 III 3rd Strike》sfiii3.zip 是完整的 SIMM 集，后台没选核心
          → 默认 FBNeo，FBNeo 的 CPS-3 驱动直接读 SIMM，根本不需要光盘。以前不看核心一律拦下，
          2026-10-27～11-06 两款共 30 多次「缺少必需的媒体盘 cap-jjk-3.chd / cap-33s-2.chd」，全是能玩的游戏被挡住。
        */
        if (detectedMameMedia && isMameCurrentCore(core)) {
          const missing = detectedMameMedia.disks.find((expected) =>
            !activeMameDisks.some((disk) => mameDiskSatisfies(disk, expected)))
          if (missing) {
            failLoad(fmt(rt.ejsMameDiskMissing, { board: detectedMameMedia.board, disk: missing.name }), 'config')
            return
          }
        }

        // 低内存 PCSX 在引擎眼里是另一个「系统」，设置键跟着变；把默认 PCSX（系统 psx）那份带过来（ejsSaveFs.ts）
        if (core === PSX_LOWMEM_CORE) {
          try {
            copyEngineSettingsToSystem(window.localStorage, gameId, engineGameName, 'psx', PSX_LOWMEM_CORE)
          } catch {
            /* localStorage 不可用：设置本来也存不下 */
          }
        }

        Object.assign(win, {
          EJS_player: '#game',
          /*
            调试模式（玩本地 ROM 页开启）：把引擎自己的日志级别拉到最高，核心的 stdout / stderr
            和引擎内部报错才会真正打进 iframe 的 console —— 我们的报错探针（installErrorTap）
            正是从那里接的。不开的话这些字只在引擎内部吞掉，玩家遇到「加载失败」只能干瞪眼，
            分不清是 ROM 损坏、核心不支持还是浏览器环境有问题。
          */
          ...(options.debug ? { EJS_DEBUG: true, EJS_LOG_VERBOSITY: 3 } : {}),
          EJS_core: core,
          ...(fbneoJs ? { EJS_forceLegacyCores: true, EJS_threads: false } : {}),
          /*
            真实核心名不能反推出唯一手柄：genesis_plus_gx 同时跑 MD、Master System、
            Game Gear 和 Mega CD，引擎会按别名表里第一个命中的 segaMS 误画两键手柄。
            平台 id 才是这局真正的控制器类型；GBC 是唯一例外，引擎与 GB 共用 gb 方案。
          */
          EJS_controlScheme: options.platform === 'gbc' ? 'gb' : options.platform,
          EJS_gameUrl: gameUrl,
          EJS_gameName: engineGameName,
          EJS_pathtodata: ejsBase(),
          /*
            引擎缓存（EmulatorJS-Cache，存的是**解压后**的核心）默认 5 天没用就清：每周来一次的玩家每次都
            重走 mame-current 的 37MB 下载 + 242MB 解压（冷启动约 57 秒，热启动约 20 秒）。
            核心 URL 带内容版本号，换版本时旧条目自然不再命中，放宽到 30 天没有串版本的风险。
          */
          // 库在这个浏览器里挂死过就整局不用缓存（见 EJS_IDB_STALL_KEY）
          EJS_cacheConfig: { enabled: !engineCacheOff, cacheMaxSizeMB: 4096, cacheMaxAgeMins: 60 * 24 * 30 },
          // 固定文件名会被 CDN 缓存一个月；显式版本化，避免旧引擎继续索取已删除的 NDS 核心。
          // 核心、样式与构建报告共用一份版本化映射。报告改走 metadata 别名，避免浏览器
          // 把 `/reports/` 当追踪接口拦掉后，EmulatorJS 静默禁用核心缓存。
          EJS_paths: {
            ...emulatorJsRuntimePaths(core, EJS_LANG[getLang()]),
            ...(fbneoJs ? {
              'fbneo-legacy-wasm.data': ejsCoreAsset(`cores/${FBNEO_JS_ASSET}`),
              'fbneo-thread-legacy-wasm.data': ejsCoreAsset(`cores/${FBNEO_JS_ASSET}`),
            } : {}),
          },
          /*
            平台级 BIOS。Neo Geo 这类平台不给就直接起不来；不需要 BIOS 的平台这里是空串。

            ⚠️ 但**这款游戏自己的系统包和平台那格不是同一套硬件时，就别下平台那份了**：
            一个街机包只可能跑在一块板子上 —— 平台级填着 neogeo.zip 而游戏要的是 pgm.zip
            时，那 1.5 MB 下下来核心连看都不会看一眼（system dir 里它也不会被用到），
            白白拖慢开局。相等时当然照旧传（见 biosPlan.ts 的同一条规则）。
            EJS_biosUrl 只收一个包，游戏自己那份由 biosPlan 那条路写进虚拟文件系统。
          */
          ...(engineBiosUrl ? { EJS_biosUrl: engineBiosUrl } : {}),
          // 街机：引擎没有 arcade 分支，不给这份布局手机上就只有 4 颗动作键、
          // 摇杆还会把对角线松掉、投币键写着「选择」。见 ARCADE_VIRTUAL_PAD 的注释
          ...(options.platform === 'arcade'
            ? {
                EJS_VirtualGamepadSettings: lightgun ? lightgunVirtualPad(rt.lightgunReload) : arcadeVirtualPad(
                  effectiveArcadeButtons(options.arcadeButtons ?? namcoSet?.buttons ?? mameCatalogSet?.buttons, options.biosSet?.name, options.gameSlug),
                  core,
                ),
              }
            // 红白机：引擎布局 + 连发 TB / TA（只有 FCEUmm 认 X / Y 是连发）
            : options.platform === 'nes' && restoredButtonIds(options.platform, core).length > 0
              ? { EJS_VirtualGamepadSettings: nesVirtualPad() }
              : {}),
          /*
            默认键位：左手 WASD、右手 UIJK、Enter 开始。主机的 Select 是 Shift；街机投币
            沿用 EmulatorJS / libretro 原生的 V，和 FBNeo、MAME 及旧控制记录保持一致。
            引擎会把这份**逐颗按钮合并**进它出厂那套，没给的按钮（肩键、L2/R2）保持原样。

            ⚠️ 只影响**没改过键的人**。引擎把玩家改过的键位存在 localStorage 里，
            存过就一直用存的那份 —— 这是对的（不能替人把改过的键改回去），
            但也意味着你自己的浏览器上大概率看不到这次改动，要清掉引擎的控制设置才看得到。
          */
          EJS_defaultControls: options.platform === 'arcade' ? EJS_ARCADE_DEFAULT_CONTROLS : EJS_DEFAULT_CONTROLS,
          /*
            GBA 固定保持原始锐利像素，确保所有游戏开局都有清晰像素效果。

            不能给所有平台统一塞 shader：PS1 / 街机 / NDS 的源分辨率和画面结构完全不同，
            其它平滑或 LCD 效果可能模糊小字号，也会增加 shader 编译与 GPU 负担。
          */
          // 按**最终**核心算：改版包指纹可能在上面把 mame2003 等纠正成 fbneo，挂载时那份
          // coreDefaultOptions 还是旧核心的键，FBNeo 的 CPU 时钟 / 采样默认值就会整套丢失。
          ...(() => {
            const defaults = {
              ...(core === coreDefaultOptionsCore ? coreDefaultOptions : coreDefaultOptionsFor(core)),
              ...(lightgun ? LIGHTGUN_CORE_OPTIONS : {}),
            }
            return Object.keys(defaults).length ? { EJS_defaultOptions: defaults } : {}
          })(),
          EJS_color: '#0078f2',
          EJS_backgroundColor: '#0b0b0f',
          // 跟着站点语言走。切语言是整页跳转（见 services/lang.ts 的 setLang），
          // 所以这里每次挂载读到的都是当前语言，不会残留上一次的
          EJS_language: EJS_LANG[getLang()],
          EJS_startOnLoaded: true,
          EJS_volume: 0.6,
          // ⚠️ 这里**故意不接** EJS_ready：它在核心和 ROM 开始下载之前就发了，详见 finishStart
          EJS_onGameStart: () => finishStart(win),
          // 联机相关（没有 netplay 会话时也设上，用户可以自己点模拟器里的联机按钮）
          ...(NETPLAY_URL
            ? {
                // 不能直接给 NETPLAY_URL（/netplay）：这个 iframe 的 location 是 about:srcdoc，
                // socket.io 会把相对地址算成 http://about:80/…，HTTPS 页面上被 Mixed Content 拦掉，
                // 信令永远连不上。先在父页面这边解析成绝对地址
                EJS_netplayServer: netplayUrlForFrame(),
                EJS_netplayICEServers: ICE_SERVERS,
                // ⚠️ loader.js 读的是 EJS_gameID（大写 ID），写成 EJS_gameId 等于没设：
                // 房间的 game_id 会是 undefined，大厅永远认不出这个房间是哪款游戏。
                ...(gameId !== undefined ? { EJS_gameID: gameId } : {}),
              }
            : {}),
        })

        // 录像要取声音，必须赶在 loader.js 建 AudioContext 之前装探针
        // NDS 每秒排很多短音块：固定总线让每块只接一次线，录屏/直播仍能随时从总线取声音。
        audioTap = installAudioTap(win, options.platform === 'nds' ? 'shared-output' : 'direct-tap')

        // 引擎的报错探针也要赶在 loader.js 之前装：核心是在加载过程中打错误的，
        // 装晚了那句「缺哪个文件」就已经过去了
        stopFramePerf = watchFramePerformance(win)
        // 必须赶在 loader.js 之前：拦下引擎「iframe beforeunload → exit → 1 秒后 abort」那条路，
        // 导航被取消 / 实为下载时游戏不会被停掉，弱网下离开页面也不再被记成运行中崩溃（诊断包 #2744）
        stopUnloadGuard?.()
        stopUnloadGuard = guardEngineAutoUnload(win, () => {
          logEngine('[exit] 页面将要离开：拦下引擎自动退出，先刷电池存档')
          flushSaveFiles()
        })
        errorTap = installErrorTap(win, reportEngineError,
          options.platform === 'nds' || (options.platform === 'gba' && isRomPackUrl(remoteGameUrl))
            ? reportCoreCrash
            : undefined,
          () => {
            if (!started && !loadFailed && !destroyed) beat()
          },
          (scriptError) => {
            if (started || loadFailed || destroyed) return
            const name = engineScriptName(scriptError.file)
            logEngine(`[engine-script] ${name} 解析失败，整份没执行：${scriptError.message}`)
            // 重复声明：这台浏览器里别的脚本（常见是扩展）先占了同一个全局名，重试、换 ROM 都一样 —— 不自动重试
            if (scriptError.redeclared) return failLoad(fmt(rt.ejsScriptConflict, { name: scriptError.redeclared }), 'config')
            return failLoad(fmt(rt.ejsEngineError, { msg: `${name}: ${scriptError.message}` }), 'runtime')
          },
          isMameCurrentCore(core),
          (line) => {
            if (options.platform === 'arcade') arcadeCoreAsset = fbneoJs ? FBNEO_JS_ASSET : arcadeCoreAssetFromLog(line) ?? arcadeCoreAsset
            arcadeStateLoader?.observe(line)
          })
        // 预下载好的 ROM：引擎取 blob: 地址时直接拿 Blob 回应，不走 Safari 的 blob URL 加载（见 installBlobFetchShortcut）
        if (preparedRomBlob && preparedArcadeBlobUrl && gameUrl === preparedArcadeBlobUrl) {
          installBlobFetchShortcut(win, preparedArcadeBlobUrl, preparedRomBlob, (error) => {
            const message = safeStr(error)
            logEngine(`[rom-blob] 文件读取失败，下一次开局将改用内存：${message}`)
            // 别等引擎把流错误改写成含糊的启动失败或卡死超时；受控重挂后，8BG ROM 会走内存退路。
            failLoad(fmt(rt.ejsEngineError, { msg: message }), 'runtime')
          })
        }

        // RomData / BIOS 也要赶在 loader.js 之前装：它靠接管 window.EJS_emulator 的赋值来生效，
        // loader.js 第一行就把实例挂上去了，晚一步就接不着。
        const injections: FsInjection[] = []

        // 文件名必须和 ROM 同名（wofcn.zip → /wofcn.dat），这是核心自己的查找规则。
        const configuredRomData = options.arcadeRomData?.trim() || ''
        const configuredScopedHack = romScopedHackForData(configuredRomData)
        const currentRomName = engineGameName.replace(/\.[^.]*$/, '').toLowerCase()
        const configuredScopedHackMatches = Boolean(configuredScopedHack && (
          preparedArcadeHack === configuredScopedHack ||
          (!arcadeRomPrepared && currentRomName === configuredScopedHack.zipName)
        ))
        let romData: string
        if (preparedArcadeHack?.romDataScope === 'rom') {
          // 指纹命中时只用这条 ROM 自己的内置清单，不接受游戏级字段覆盖。
          romData = preparedArcadeHack.romData || builtInRomData
        } else if (configuredScopedHack) {
          // 历史上若曾把 wofcn 的清单存进游戏级字段，其它语言版本也会读到；只在当前 ROM 确认匹配时使用。
          // 如果这个包目前没有经过画面验证的加载方案，也要忽略旧库里残留的错误清单。
          romData = configuredScopedHackMatches && configuredScopedHack.romData ? configuredRomData : ''
          if (!configuredScopedHackMatches) {
            console.warn(`[arcade] 已跳过仅适用于 ${configuredScopedHack.zipName}.zip 的 RomData，当前 ROM 指纹不匹配`)
          } else if (!configuredScopedHack.romData && configuredRomData) {
            console.warn(`[arcade] ${configuredScopedHack.zipName} 尚无经过验证的 RomData 加载方案，已跳过历史清单`)
          }
        } else {
          romData = configuredRomData || builtInRomData
        }
        const baseArcadeRomFingerprint = arcadeRomFingerprintValue
        if (romData && supportsFbneoRomData(core)) {
          injections.push({ path: `/${engineGameName.replace(/\.[^.]*$/, '')}.dat`, bytes: `${romData}\n` })
        }

        /*
          这款游戏额外需要的 BIOS 系统包（neogeo / pgm / …）。

          引擎只有一个 BIOS 槽位（EJS_biosUrl，见下面 options.biosUrl 那一行），而街机
          一个平台底下有好几套硬件 —— 平台级那份填了 neogeo.zip，PGM 的包就永远进不去，
          玩家看到的是 `Romset is unknown` / `missing files`，和 ROM 对不对毫无关系。

          写哪几个、什么时候干脆不写，全在 biosPlan.ts 里（那是纯函数，有单测）；
          这里只负责把计划变成「下载 + 落盘」。
        */
        const plan = biosPlan
        if (plan.warning) console.warn(plan.warning)
        for (const file of plan.files) {
          /*
            bytes 传 promise：挂载这一刻就开始下，等到真正开局（几秒后）通常已经到货。
            带上 beat 和 onProgress：这条下载引擎看不见，不拍心跳的话慢网上会被误判成「卡住了」，
            而且进度条会一直停在原地（见 fetchBiosBytes 的注释）。
          */
          /*
            ⚠️ 落盘目录必须和内容一致。核心是按 set 名在**内容所在目录**里找 BIOS 的，
            而 mame-current 的内容被我们放进了 /roms（见上面 mameContentDir），
            此时它的 system dir 就是 /roms（实测 `GET_SYSTEM_DIRECTORY: "/roms"`）。
            BIOS 写到根目录核心一样看不见 —— 症状是 Neo Geo / PGM 报缺文件，
            而「文件明明写进去了」，查起来毫无线索。FBNeo 系列内容在根目录，照旧。
          */
          const path = mameContentDir ? `/${mameContentDir}${file.path.replace(/^\//, '')}` : file.path
          injections.push({
            path,
            // 下载在 ROM 开始时已经并行发出；Map 也让误配成同一 URL 的两个 set 只拉一次。
            bytes: biosDownloads.get(file.url) ?? fetchBiosBytes(file.url, beat, options.onProgress, prepareAbort.signal),
          })
        }

        /*
          MAME 的 rompath 是 `/roms`，而 CHD 的标准查找位置是 `<romset>/<disk>.chd`。
          不能复用 BIOS 的根目录落点，也不能把 URL 尾名当路径：盘名是 MAME 驱动约定、目录是
          当前 ROM set 约定，两者都由受校验的后台字段生成。
        */
        for (const disk of activeMameDisks) {
          const path = mameDiskPath(disk)
          injections.push({
            path,
            required: true,
            // CHD 是本局独占的一份：写进 MEMFS 时直接交出所有权，不再复制第二份 160MB
            exclusive: true,
            bytes: mameDiskDownloads.get(disk) ?? Promise.resolve(null),
          })
        }
        if (!activeMameDisks.length && mameDiskDownloads.size) mameDiskAbort.abort()

        /**
         * ── 兜底：把 ROM / 平台级 BIOS 挪到 mame-current 该在的目录 ──
         *
         * 为什么还需要它：上面给 EJS_gameName 加 roms/ 前缀那条只在「引擎拿 EJS_gameName
         * 当文件名」时生效（blob 游戏 URL）。**http(s) 直链时文件名取 URL 尾段**，
         * 那就还得靠这里把 EmulatorJS 实例的 fileName 改写掉。
         *
         * 顺带把引擎自己下载的平台级 BIOS 也镜像进 /roms —— 那份的落点是引擎定的（根目录，
         * 文件名取 URL 尾段），我们改不了它的行为，只能开局前搬一次。
         * 只在 mame-current 上做：FBNeo / mame2003 在根目录一直工作正常，别动它们。
         */
        const relocateMameRom = isMameCurrentCore(core)
          ? (emu: EjsEmulator) => {
              const target = placeMameContent(emu)
              if (target) console.info(`[emulatorjs] mame-current：内容路径改为 /${target}（核心要从父目录解析 rompath）`)
              else console.warn('[emulatorjs] mame-current：无法准备内容目录，按原路径启动')
            }
          : undefined

        /**
         * 平台级 BIOS 的搬运。和 ROM 不同，这份是**引擎**下的（EJS_biosUrl），
         * 我们只能开局前从根目录读出来、写进 /roms。没下到（skipPlatformBios 跳过了、
         * 或者下载失败）就是空操作 —— 真缺文件时由核心自己点名，比我们编的话准。
         */
        const relocateMameBios = isMameCurrentCore(core) && platformBiosName
          ? (emu: EjsEmulator) => {
              const fs = emu.gameManager?.FS
              if (!fs) return
              try {
                const bytes = fs.readFile?.(`/${platformBiosName}.zip`)
                if (bytes) fs.writeFile(`/roms/${platformBiosName}.zip`, bytes)
              } catch {
                /* 见上：不拦开局 */
              }
            }
          : undefined

        /**
         * 电池存档的 IndexedDB 只许「写更新、不许删」（见 ejsSaveFs.ts）：引擎 exit 卸载
         * /data/saves 后排队的同步、或另一个标签页的旧内存副本，都曾把这个域名下所有游戏的
         * .srm 清掉或回滚。必须在 callMain 之前装好 —— 核心写第一份存档就会排同步。
         * 所有平台都装，所以 installFsInjector 现在每局都会挂（它本来就是唯一的 FS 注入通道）。
         */
        const guardSaveFs = (emu: EjsEmulator) => {
          const fs = emu.gameManager?.FS as { filesystems?: { IDBFS?: IdbfsLike } } | undefined
          const guarded = options.platform === 'arcade'
            ? guardIdbfsPersist(fs?.filesystems?.IDBFS, () => arcadePersistFilter)
            : guardIdbfsPersist(fs?.filesystems?.IDBFS)
          if (!guarded) {
            console.warn('[emulatorjs] 没找到核心的 IDBFS.reconcile，电池存档保护未生效')
          }
          // 开机时这个浏览器里跟本局有关的状态（电池存档、引擎设置、金手指）进诊断包；开局失败时才看得出是不是它们
          try {
            const settingsKey = (emu as { getLocalStorageKey?: () => string }).getLocalStorageKey?.()
            diagLog('adapter', 'info', describeBootState(
              fs as unknown as Parameters<typeof describeBootState>[0],
              engineGameName,
              settingsKey ? window.localStorage.getItem(settingsKey) : null,
            ))
          } catch {
            /* 诊断不影响开局 */
          }
          if (legacyBatteryName && options.gameSlug) {
            try {
              const copied = migrateLegacyBatterySaves(fs as unknown as SaveFsLike, legacyBatteryName, engineGameName, options.gameSlug)
              if (copied) console.info(`[emulatorjs] 已把「${legacyBatteryName}」名下的 ${copied} 份电池存档迁到「${engineGameName}」`)
            } catch (e) {
              console.warn('[emulatorjs] 电池存档迁移失败，按新名字继续：', e)
            }
          }
        }

        /**
         * GBA 的 240×160 帧先做整数倍放大，避免非整数最近邻造成像素列宽忽粗忽细。
         * 这必须在 callMain 前改 retroarch.cfg：核心启动后视频驱动已经按旧值建好，晚改只会
         * 出现“日志说写成功、画面却完全没变”的假修复。失败时继续用默认画面，不拦开局。
         */
        const configureGbaScaling = options.platform === 'gba'
          ? (emu: EjsEmulator) => {
              const fs = emu.gameManager?.FS
              if (!fs?.readFile || !fs.writeFile) return
              try {
                const before = new TextDecoder().decode(fs.readFile(RETROARCH_CFG_PATH))
                const after = configureGbaVideo(before)
                if (after !== before) fs.writeFile(RETROARCH_CFG_PATH, after)
                const check = new TextDecoder().decode(fs.readFile(RETROARCH_CFG_PATH))
                const ok = check.includes('video_smooth = false') && check.includes('video_scale_integer = true')
                console.info(`[emulatorjs] GBA 整数缩放${ok ? '已启用' : '回读失败，按引擎默认画面继续'}`)
              } catch (e) {
                console.warn('[emulatorjs] GBA 整数缩放配置失败，按引擎默认画面继续：', e)
              }
            }
          : undefined

        /**
         * 重型核心的音频窗口：把 retroarch.cfg 里写死的 `audio_latency = 64` 调大。
         *
         * 机制、取值理由和验证方法全写在 `../mameAudio.ts` 的模块注释里（那里是纯函数，
         * 有 `npm run test:mame-audio` 守着）。这里只说三件**只在这层才成立**的事：
         *
         * 1. **时机**：cfg 是引擎在建核心模块时就写好的，而核心是在 `callMain` 里才去读它 ——
         *    我们这一步正好卡在 `callMain` 之前，改完立刻生效，不需要重启。
         * 2. **失败不拦开局**：读不到 / 写不进就按引擎默认的 64ms 继续（症状只是可能还有毛刺），
         *    而拦下来是整局都玩不了 —— 和这个注入器里其它钩子同一条取舍。
         * 3. **回读核对**：cfg 在虚拟文件系统里，写没写进去看不见，所以写完立刻读回来对一遍
         *    并打日志。生效与否最终看核心那行 `[RWebAudio] Buffer size:` —— 64ms 是 24576 bytes，
         *    MAME / Beetle PS1 128ms 应该是 49152 bytes；普通 NDS 128ms、节奏 NDS 96ms；
         *    FBNeo 80ms 应该是 30720 bytes。
         *
         * mame-current 与 CHD 必需的 Beetle PS1 用 128ms；普通 NDS 用 128ms，节奏游戏保留 96ms；
         * FBNeo / MAME 2003 系街机只加到 80ms，主要覆盖开火音效和页面短任务叠在一起时的欠载。
         * 其它较轻的平台仍用引擎默认值，不为没有症状的平台平白增加音画延迟。
         */
        const audioLatencyPlan = isMameCurrentCore(core)
          ? { label: 'mame-current', latencyMs: MAME_AUDIO_LATENCY_MS, expectedBytes: 49_152 }
          : options.platform === 'psx' && core === PSX_CHD_CORE
            ? { label: 'Beetle PS1', latencyMs: PSX_CHD_AUDIO_LATENCY_MS, expectedBytes: 49_152 }
          : options.platform === 'nds'
            ? (() => {
                const latencyMs = ndsAudioLatencyMs(options.gameSlug)
                return { label: 'NDS', latencyMs, expectedBytes: latencyMs / 1000 * 48_000 * 2 * 4 }
              })()
            : isLightArcadeCore(options.platform, core)
              ? {
                  label: `${core} 街机`,
                  latencyMs: FBNEO_ARCADE_AUDIO_LATENCY_MS,
                  expectedBytes: FBNEO_ARCADE_AUDIO_BUFFER_BYTES_48K,
                }
              : null

        const raiseCoreAudioLatency = audioLatencyPlan
          ? (emu: EjsEmulator) => {
              const fs = emu.gameManager?.FS
              if (!fs?.readFile || !fs.writeFile) return
              try {
                const bytes = fs.readFile(RETROARCH_CFG_PATH)
                if (!bytes) return
                const before = new TextDecoder().decode(bytes)
                const after = raiseAudioLatency(before, audioLatencyPlan.latencyMs)
                if (after === before) return
                fs.writeFile(RETROARCH_CFG_PATH, after)
                const check = fs.readFile(RETROARCH_CFG_PATH)
                const ok = check ? new TextDecoder().decode(check).includes(`audio_latency = ${audioLatencyPlan.latencyMs}`) : false
                console.info(
                  `[emulatorjs] ${audioLatencyPlan.label}：音频窗口 ${audioLatencyPlan.latencyMs}ms ${ok ? `已写入（核心日志里的 Buffer size 应为 ${audioLatencyPlan.expectedBytes} bytes）` : '回读不一致，按默认 64ms 继续'}`,
                )
              } catch (e) {
                console.warn(`[emulatorjs] 调 ${audioLatencyPlan.label} 音频窗口失败，按引擎默认 64ms 继续：`, e)
              }
            }
          : undefined

        /**
         * NDS 核心必须在 callMain 前拿到非根 system 目录；melonDS DS 还需要浏览器安全选项。
         * DeSmuME 的选项路径和 key 完全不同，不能给它写一份看似成功、实际永远没人读的
         * `melonDS DS.opt`。详细根因与最终写入时序见 ndsStartup.ts。
         */
        // 中继暂时不可用时仍保持同一设备身份，避免离线/在线切换导致游戏内 WFC 档案变号。
        const wfcMacForCore = core === 'melondsds' && ndsWfcTask ? ndsWfcMacAddress() : null
        const configureNdsStartup = options.platform === 'nds'
          ? (emu: EjsEmulator) => {
              const gm = emu.gameManager
              const fs = gm?.FS
              if (!fs?.readFile || !fs.writeFile) return
              const decoder = new TextDecoder()
              try {
                // ensureParentDir 创建的是父目录，所以用一个不会真正写入的占位路径把 system 本身建出来。
                ensureParentDir(fs, `${NDS_SYSTEM_DIRECTORY}/.keep`)
                // 核心扫描 system 目录来登记合法 MAC 值；必须在 callMain 注册选项之前写入。
                if (core === 'melondsds' && wfcMacForCore) {
                  fs.writeFile(NDS_WFC_MAC_PATH, wfcMacForCore.toUpperCase())
                  // 上一局的 WFC 用户 ID / 连接档要在核心 LoadGame 读固件之前放回去，否则每局都是“新 DS”。
                  const savedWfc = loadNdsWfcSettings(wfcMacForCore, NDS_WFC_SETTINGS_SIZE)
                  if (savedWfc) {
                    ensureParentDir(fs, NDS_WFC_SETTINGS_PATH)
                    fs.writeFile(NDS_WFC_SETTINGS_PATH, savedWfc)
                    console.info('[emulatorjs] NDS WFC 设置已从本浏览器恢复')
                  }
                  let lastWfc = savedWfc ? Array.from(savedWfc).join(',') : ''
                  const macForSync = wfcMacForCore
                  const readFs = fs.readFile.bind(fs)
                  syncWfcSettings = () => {
                    try {
                      const raw: Uint8Array | string = readFs(NDS_WFC_SETTINGS_PATH)
                      const bytes = typeof raw === 'string' ? new TextEncoder().encode(raw) : new Uint8Array(raw)
                      const signature = Array.from(bytes).join(',')
                      if (signature === lastWfc) return
                      if (saveNdsWfcSettings(macForSync, bytes, NDS_WFC_SETTINGS_SIZE)) lastWfc = signature
                    } catch { /* 核心还没落盘（首次连接前）是正常的 */ }
                  }
                  // 核心在游戏改写固件后数秒内落盘；5 秒抄一次，2KB 的比较开销可以忽略。
                  window.clearInterval(wfcSettingsTimer)
                  wfcSettingsTimer = window.setInterval(() => syncWfcSettings?.(), 5_000)
                }

                const cfgBytes = fs.readFile(RETROARCH_CFG_PATH)
                const cfgBefore = decoder.decode(cfgBytes)
                const cfgAfter = configureNdsSystemDirectory(cfgBefore)
                if (cfgAfter !== cfgBefore) fs.writeFile(RETROARCH_CFG_PATH, cfgAfter)
                const cfgOk = decoder.decode(fs.readFile(RETROARCH_CFG_PATH)).includes(`system_directory = "${NDS_SYSTEM_DIRECTORY}"`)
                if (core !== 'melondsds') {
                  console.info(`[emulatorjs] NDS 启动环境（${core}）：system 目录${cfgOk ? '已修正' : '回读失败'}`)
                  return
                }

                /*
                  致命时序守卫：下面直接写 `.opt` 只是核心不触发回调时的兜底；正常路径里
                  EmulatorJS 会在 callMain 内晚一步覆盖它。真正保证核心读到安全值的是包住
                  setupCoreSettingFile，在引擎最终写入后立即校正。见 ndsStartup.ts。
                */
                const guarded = installNdsCoreOptionsGuard(gm?.Module?.callbacks, fs as NdsCoreOptionsFs, (ok, error) => {
                  if (ok) console.info('[emulatorjs] NDS 核心选项最终写入已校正（玩家选择保留）')
                  else console.warn('[emulatorjs] NDS 核心选项最终写入校正失败，按核心默认配置继续：', error ?? '回读不一致')
                }, wfcMacForCore)

                ensureParentDir(fs, NDS_CORE_OPTIONS_PATH)
                let optBefore = ''
                try {
                  const optBytes = fs.readFile(NDS_CORE_OPTIONS_PATH)
                  if (optBytes) optBefore = decoder.decode(optBytes)
                } catch {
                  // 首次运行没有 .opt 是正常路径；下面会创建。
                }
                const optAfter = configureNdsCoreOptions(optBefore, wfcMacForCore)
                if (optAfter !== optBefore) fs.writeFile(NDS_CORE_OPTIONS_PATH, optAfter)

                const optCheck = decoder.decode(fs.readFile(NDS_CORE_OPTIONS_PATH))
                const optOk = optCheck.includes('melonds_sysfile_mode = "builtin"') &&
                  optCheck.includes('melonds_homebrew_sdcard = "disabled"') &&
                  optCheck.includes('melonds_show_current_layout = "disabled"')
                console.info(
                  `[emulatorjs] NDS 启动环境：system 目录${cfgOk ? '已修正' : '回读失败'}，` +
                    `核心选项兜底${optOk ? '已写入' : '回读失败'}，最终写入守卫${guarded ? '已安装' : '缺失'}`,
                )
              } catch (e) {
                console.warn('[emulatorjs] NDS 启动环境修正失败，按核心默认配置继续：', e)
              }
            }
          : undefined

        /**
         * EmulatorJS 解 ZIP 后会按核心 core.json 的扩展名挑内容，认不出就退回包内第一个文件。
         * 自构建 melonDS DS 的元数据目前没有 `.srl`，所以 `README + game.srl` 会稳定打开 README。
         * 下载前的中央目录校验已经证明包里恰好一个 NDS ROM，这里直接把同一个路径交给 callMain；
         * 不改文件、不复制几百 MB，只纠正选择结果。DeSmuME 兜底也一起受益。
         */
        const selectNdsArchiveRom = options.platform === 'nds'
          ? (emu: EjsEmulator) => {
              if (!ndsArchiveEntry || !emu.gameManager) return
              const before = emu.fileName
              emu.fileName = ndsArchiveEntry
              console.info(`[emulatorjs] NDS ZIP 内容：${before || '未选择'} → ${ndsArchiveEntry}`)
            }
          : undefined

        /**
         * 引擎会给 Beetle 的单文件 CHD 误造 disc-0.cue，再把 CHD 魔数字节当 CUE 文本读。
         * 这里在 callMain 前把真正内容路径交回核心；完整下载与 Range 两条路都必须修正。
         */
        const selectPsxChd = options.platform === 'psx' && core === PSX_CHD_CORE && /\.chd$/i.test(engineGameName)
          ? (emu: EjsEmulator) => {
              const name = engineGameName.split('/').pop() || engineGameName
              emu.fileName = name
            }
          : undefined

        /**
         * 街机核心开局强制带 `-v`（只在 callMain 那一刻加参数，不动引擎的 debug 开关）。
         *
         * 引擎只在 debug 时才给 RetroArch 传 `-v`，而 RetroArch 关掉 verbose 后**核心的 log_cb 一行都不转发**：
         *   - mame-current 名字不对时的 `Driver not found: xxx`、缺件时的 `NOT FOUND` /
         *     `Required files are missing` 全被吞掉，玩家只看到 RetroArch「Quick Menu / No Items」，
         *     遮罩却按「已开始」撤掉（2026-10-26《铁拳》事故：stderr 一个字都没有）；
         *   - FBNeo 缺 ROM 时 `[FBNeo] ROM at index … is required` 同样看不见，它还会在画面里画一段英文
         *     错误并让 retro_load_game 返回成功 —— 不重试、不切备用源。
         * 这些行都在 callMain 内同步打印、早于 started，正好落进 FATAL_PHRASES 的开局前判定。
         * 读档任务的完成与失败日志也依赖 verbose。所有街机核心都需要它来恢复暂停状态，
         * 并避免把尚未读取的临时档提前清理。
         */
        const forceArcadeCoreLog = options.platform === 'arcade'
          ? (emu: EjsEmulator) => {
              const mod = (emu as { Module?: { callMain?: (args: string[]) => unknown } }).Module
              const call = mod?.callMain
              if (!mod || typeof call !== 'function' || (call as { __verbose8bg?: true }).__verbose8bg) return
              const wrapped = (args: string[]) => call.call(mod, Array.isArray(args) && !args.includes('-v') ? ['-v', ...args] : args)
              ;(wrapped as { __verbose8bg?: true }).__verbose8bg = true
              mod.callMain = wrapped
            }
          : undefined

        /** BIOS 写入虚拟文件系统后再计算身份，避免同名但内容不同的系统包共用即时档。 */
        const bindArcadeSaveIdentity = options.platform === 'arcade'
          ? (emu: EjsEmulator) => {
              const paths = plan.files.map((file) => mameContentDir
                ? `/${mameContentDir}${file.path.replace(/^[/]+/, '')}` : file.path)
              if (engineBiosUrl && platformBiosName) paths.push(`${mameContentDir ? '/roms' : ''}/${platformBiosName}.zip`)
              const bios = arcadeBiosFingerprint(emu.gameManager?.FS, paths)
              arcadeBiosIdentityUncertain = bios === null || Boolean(engineBiosUrl && !platformBiosName)
              // 身份不完整时只保留本局临时档，避免覆盖其它版本的游戏内进度。
              const biosContext = arcadeBiosIdentityUncertain ? `unknown:${JSON.stringify([paths, engineBiosUrl])}` : bios ?? undefined
              arcadeRomFingerprintValue = arcadeSaveContextFingerprint(
                baseArcadeRomFingerprint, engineGameName, supportsFbneoRomData(core) ? romData : '', biosContext,
              )
              const joined = options.netplay?.mode === 'join'
              const temporary = joined || !arcadeRomFingerprintValue || arcadeBiosIdentityUncertain
              const prepareStorage = (ephemeral: boolean) => prepareArcadeBatteryStorage({
                  fs: emu.gameManager?.FS, configPath: RETROARCH_CFG_PATH, core,
                  fingerprint: arcadeRomFingerprintValue ?? 'session', contentName: engineGameName, ephemeral,
                  confirm: () => window.confirm(arcadeBatteryMigrationPrompt(getLang())),
                })
              const prepared = prepareStorage(temporary)
              arcadeStorageIsolated = prepared && !temporary
              // 持久目录不可用时也尽量将核心写入临时目录，避免退回共享文件名。
              if (!prepared && !temporary) prepareStorage(true)
              if (arcadeStorageIsolated && arcadeRomFingerprintValue && emu.gameManager?.FS) {
                arcadePersistFilter = createArcadeSavePersistFilter(
                  emu.gameManager.FS as unknown as Parameters<typeof createArcadeSavePersistFilter>[0],
                  arcadeBatteryDirectory(core, arcadeRomFingerprintValue),
                  () => { if (!destroyed) options.onSaveWarning?.(arcadeBatteryConflictWarning(getLang())) },
                )
              }
              if ((!prepared || (temporary && !joined)) && !destroyed) {
                options.onSaveWarning?.(arcadeBatteryStorageWarning(getLang()))
              }
            }
          : undefined

        let ndsWfcSession = core === 'melondsds' && ndsWfcTask ? await ndsWfcTask : null
        if (ndsWfcSession && !wfcMacForCore) {
          console.warn('[emulatorjs] 无法为 WFC 生成独立 DS 网卡地址，禁用本局在线中继')
          ndsWfcSession = null
        }
        if (ndsWfcTask) {
          console.info(ndsWfcSession
            ? '[emulatorjs] NDS WFC 会话已建立，网络连接将走同源中继'
            : '[emulatorjs] NDS WFC 未启用或服务不可用，游戏仍可离线游玩')
        }
        {
          installFsInjector(win, injections, (path, msg) => {
            // RomData / BIOS 失败可降级；required 的 MAME CHD 则会由 onRequiredFailure 阻止开局。
            // 这里用中性措辞，避免把必需 CHD 失败说成“仍继续启动”。
            if (!destroyed) console.warn(`[emulatorjs] ${path || '待注入文件'} 没写进虚拟文件系统：`, fmt(rt.ejsFsInjectFailed, { msg }))
          }, (emu) => {
                // 顺序有讲究：先保护存档库，再处理内容/BIOS，再准备核心专属目录与选项，最后调音频窗口。
                guardSaveFs(emu)
                forceArcadeCoreLog?.(emu)
                relocateMameRom?.(emu)
                relocateMameBios?.(emu)
                bindArcadeSaveIdentity?.(emu)
                // 存档目录刚在上一步定下来，扳机改绑要写进那里
                if (lightgun) writeLightgunCfg(emu)
                selectNdsArchiveRom?.(emu)
                selectPsxChd?.(emu)
                configureGbaScaling?.(emu)
                configureNdsStartup?.(emu)
                raiseCoreAudioLatency?.(emu)
              },
          () => !destroyed,
          ndsWfcSession ? () => {
            if (!installNdsWfcRuntime(win, ndsWfcSession, window.location.origin)) {
              console.warn('[emulatorjs] WFC 核心工厂尚未加载，网络模式未启用')
            } else {
              console.info('[emulatorjs] NDS WFC socket 出口已在核心初始化前安装')
            }
          } : undefined,
          preparedPsxRange ?? undefined,
          (path, message) => {
            // 这条只给标为 required 的 MAME CHD 调用；可选 RomData / BIOS 仍按原策略降级。
            // runtime：与 ROM 无关，不能把好好的 ROM 判坏、去切备用源（真正的下载原因已在下面提前报过）
            const disk = (path?.split('/').pop() ?? '').replace(/\.chd$/i, '') || '?'
            failLoad(fmt(rt.ejsMameDiskFailed, { disk, msg: message }), 'runtime')
          },
          (message) => failLoad(message, 'runtime'),
          batterySync
            ? async (emu) => {
                const fs = emu.gameManager?.FS
                if (fs) await batterySync.apply(fs as unknown as BatteryFs)
              }
            : undefined)
        }

        // 分配不出内存时先留着编译结果等一等再分配（wasmInstantiateRetry.ts）；之后才轮到换核心 / 换干净页面
        installWasmInstantiateRetry(win, {
          live: () => !destroyed && !loadFailed && !started,
          delays: () => core === 'fbneo' || core === 'pcsx_rearmed' ? REPLACEABLE_CORE_RETRY_DELAYS_MS : LAST_CORE_RETRY_DELAYS_MS,
          onRetry: (attempt, recovered) => {
            options.onStartupActivity?.()
            logEngine(recovered
              ? `[memory] 第 ${attempt} 次重新分配成功；核心 ${core}`
              : `[memory] 核心已编译好，但此刻分配不出内存，稍后第 ${attempt} 次重试；核心 ${core}`)
          },
        })
        // 网络探针也要赶在 loader.js 之前包好，否则核心那一趟就漏过去了
        installNetTap(win, {
          gameUrl,
          biosUrl: engineBiosUrl,
          live: () => !destroyed && !started,
          onProgress: options.onProgress,
          onRomLoadStart: options.onRomLoadStart,
          onRomNetworkStage: options.onRomNetworkStage,
          onCoreLoadEvent: options.onCoreLoadEvent,
          onBeat: beat,
          signal: prepareAbort.signal,
          onFailed: (status, url, phase, detail, failureKind) => {
            const message = phase === 'engine'
              // 核心是自托管运行时的一部分；不要把它误说成“游戏文件”，更不能放任引擎
              // 回落到已知不兼容的 4.3.0-pre CDN 地址并把坏核心写进 IndexedDB。
              ? `${rt.ejsLoadFailed}${detail ? `：${detail}` : ''}`
              : failureKind === 'network'
                ? fmt(rt.ejsRomNetworkFailed, { detail: detail || formatRomRouteDiagnostics([{ url, status: status || undefined }]) })
                : `${fmt(rt.ejsRomFailed, { status: String(status), url: safeHost(url) })}${detail ? `：${detail}` : ''}`
            const scope = phase === 'engine' ? 'runtime' : failureKind === 'network' || status === 408 || status === 425 || status === 429 || status >= 500 ? 'network' : 'content'
            failLoad(message, scope, { keepEdge: phase !== 'engine' })
          },
        })

        // 联机资源在上面并行预取，但无论单人还是邀请局都不在首帧前等它们。
        if (NETPLAY_URL) {
          // 先装访问器：单人局之后按需插入脚本，邀请局 loader 也可能重新写入全局 io。
          hookRoomToken(win)

          // 包一层 RTCPeerConnection：观察连接状态、失败自动重试、限码率保帧率。
          // 必须在 loader.js 之前装，否则 netplay 拿到的是原生构造函数 ——
          // 也正因为「之后再装就来不及」，这里不管当下有没有联机会话都装上：
          // 玩到一半点「联机匹配」的那一路同样要靠它。回调读的是当前的 netplay。
          instrumentRtc(win, (state) => netplay?.onLinkState?.(state), isDualScreen(options.platform))
        }
        if (destroyed) return
        // 清掉旧时代缓存的坏核心（见 purgePoisonedEngineCache 的注释），
        // 必须在 loader.js 之前 —— 引擎一起来就会去查这个库
        const cacheReady = await cachePurgeTask
        if (!cacheReady) {
          // 数据库被其它标签页占用或删除失败时继续玩，但本页别再让引擎反复撞坏表结构。
          const cacheConfig = win.EJS_cacheConfig as { enabled?: boolean } | undefined
          if (cacheConfig) cacheConfig.enabled = false
          diagLog('ejs', 'warn', '引擎缓存库未能修复，本局关闭引擎缓存继续开局')
        }

        if (softwareWebglFallback) {
          // 适配层必须装在 EmulatorJS loader 前，RetroArch 建 GL context 时才能接到 2D 画布。
          // 限定当前 iframe：不能改父页原型，详情页其它 canvas 仍使用浏览器原生实现。
          const { installSoftwareWebgl } = await import('../softwareWebgl')
          const installed = installSoftwareWebgl(win as unknown as Window & typeof globalThis, () => {
            console.info(`[emulatorjs] ${softwareWebglOwner} 已创建 Canvas 2D 软件画面`)
            diagLog('adapter', 'info', `${softwareWebglOwner} Canvas 2D context 已创建`)
          // FBNeo legacy 与 mGBA legacy 的 Emscripten GL 包装都无条件校验 `instanceof WebGLRenderingContext`
          // （canvas.getContextSafariWebGL2Fixed）；只给 GBA 挂原型时，FBNeo 的软件画面每次都被丢成 null，
          // 报「Failed to initialize webgl … GLctx」（2026-12-02 大陆 Edge 116《三国战纪》《King of Gladiator Plus》9 次）。
          }, true, fbneoJs)
          if (!installed) {
            failLoad(rt.ejsWebglUnavailable, 'config')
            return
          }
        }

        /**
         * ⚠️ 看门狗必须放在这里，不能更早。
         *
         * 它盯的两样东西（`.ejs_error_text`、`win.EJS_emulator.started`）都是 loader.js
         * 跑起来之后才可能出现的，早装一秒也看不到任何东西 —— 却会开始 30 秒倒计时。
         * 所以只在 ROM 准备、缓存清理与可选 WebGL 后备就绪后、loader.js 前启动它。
         * 联机脚本 / ICE 只在邀请局并行预取，绝不能在这里等待；玩家实际开房时才检查它们。
         * 以前把信令等待放在这儿，静默丢包会让**不需要联机的单机游戏**先等 TCP 超时，
         * 而 `.ejs_loading_text` 尚未创建，既没有心跳也没有可见进度。
         */
        /*
          getGamepads() 被权限策略挡住时会抛 SecurityError，而 EmulatorJS 的 GamepadHandler 在构造里同步调它：
          一抛错引擎还没下核心就死了，只剩看门狗两分钟后报「卡住」（gamepadAccess.ts）。读不到就当没手柄。
        */
        installKeyCodeNormalizer(win)
        if (guardFrameGamepads(win) === true) {
          diagLog('adapter', 'warn', '手柄接口被权限策略挡住（页面可能被别的应用 / 网站嵌在 iframe 里），本局不读手柄')
        }
        watchStart(win)
        if (destroyed) return
        await injectScript(doc, ejsRuntimeAsset('loader.js'))
      } catch (error) {
        // 加载过程中被销毁的，别再往新会话上报错
        if (destroyed) return
        if (error instanceof InvalidArcadeArchiveError) {
          failLoad(fmt(rt.ejsArcadeRomInvalid, { name: error.message }), 'content', { keepEdge: true })
          return
        }
        if (error instanceof DOMException && error.name === 'AbortError') return
        if (!isFile && romArchiveRef(remoteGameUrl) && !archiveRomPrepared && options.platform !== 'arcade') {
          failLoad(error instanceof Error ? error.message : String(error), romFailureScope(error), { keepEdge: true })
          return
        }
        // 非街机的 8BG 在预处理阶段失败时，把“密钥不匹配 / 第几块损坏”原样告诉玩家和运维；
        // 归成笼统的“引擎资源加载失败”会把排查方向带到完全无关的 EmulatorJS 文件上。
        if (!isFile && isRomPackUrl(remoteGameUrl) && options.platform !== 'arcade') {
          failLoad(error instanceof Error ? error.message : String(error), romFailureScope(error), { keepEdge: true })
          return
        }
        // 远程街机 ROM 的预下载也在这条链路里；把真实网络错误带出来，
        // 不要一律误报成「EmulatorJS 资源加载失败」。
        if (!isFile && options.platform === 'arcade' && !arcadeRomPrepared) {
          const message = error instanceof Error ? error.message : String(error)
          failLoad(fmt(rt.ejsArcadeRomDownloadFailed, { msg: message }), romFailureScope(error), { keepEdge: true })
          return
        }
        if (!isFile && isDiscPlatform(options.platform) && !discRomPrepared) {
          const message = error instanceof Error ? error.message : String(error)
          failLoad(fmt(rt.ejsDiscDownloadFailed, { msg: message }), romFailureScope(error), { keepEdge: true })
          return
        }
        // 本地 NDS 不走预下载分支；格式校验失败时必须原样报，不能误说成 EmulatorJS 资源坏了。
        if (options.platform === 'nds' && !ndsRomValidated) {
          failLoad(error instanceof Error ? error.message : String(error), romFailureScope(error), { keepEdge: true })
          return
        }
        // 给运维看的细节进控制台；红字只说玩家能理解的那句
        const failedBase = ejsBase()
        if (usedEjsEdge) markEjsEdgeFailed()
        console.warn(`[emulatorjs] failed to load runtime from ${failedBase} — check the network or set VITE_EJS_PATH to a self-hosted copy`)
        // 入口脚本取不到是引擎设施故障，与 ROM 无关：不换语言 ROM。上面已显式标记线路，failLoad 不再重复标
        failLoad(fmt(rt.ejsLoadFailed, { path: EJS_PATH }), 'runtime', { keepEdge: true })
      }
    })()
  })

  container.appendChild(iframe)
  options.onCaps?.(caps)

  let mameLeave: Promise<void> | undefined
  const finishMameBeforeLeave = (): Promise<void> => {
    if (mameLeave) return mameLeave
    if (!started || options.platform !== 'arcade' || core !== 'mame-current' || !arcadeStorageIsolated ||
        !arcadeRomFingerprintValue || !iframe.isConnected) return Promise.resolve()
    const emu = emuOf()
    const fs = emu?.gameManager?.FS
    const directory = arcadeBatteryDirectory(core, arcadeRomFingerprintValue)
    // 站内跳转要在 React 拆掉 iframe 之前完成；重复退出共用同一轮卸载与写盘。
    mameLeave = (async () => {
      flushSaveFiles()
      try { if (emu?.paused) emu.play?.() } catch { /* 引擎可能已卸载。 */ }
      const written = await finalizeMameNativeSave(emu?.gameManager, directory)
      if (!written) console.warn('[arcade] MAME 原生存档写入未确认，继续同步已有文件')
      try { emu?.pause?.() } catch { /* 引擎可能已卸载。 */ }
      if (fs && !await persistMameNativeSave(fs)) {
        console.warn('[arcade] MAME 原生存档写盘未确认')
      }
    })().catch((error: unknown) => { console.warn('[arcade] MAME 退出存档失败', error) })
    return mameLeave
  }

  const destroy = () => {
    if (destroyed) return
    destroyed = true
    arcadeStateLoader?.dispose()
    arcadeStateLoader = null
    mahjongGamepad?.stop()
    mahjongGamepad = null
    mahjongKeyboard?.dispose()
    mahjongKeyboard = null
    lightgunAim?.dispose()
    lightgunAim = null
    window.clearTimeout(mahjongHudTimer)
    stopFramePerf?.()
    stopFramePerf = null
    stopNdsPerformanceWatch?.()
    stopNdsPerformanceWatch = null
    cancelBootFastForward?.()
    padObserver?.disconnect()
    padObserver = null
    prepareAbort.abort()
    preparedPsxRange?.dispose()
    window.clearInterval(playersTimer)
    window.clearInterval(stateTimer)
    stopStartWatch()
    window.clearInterval(saveFlushTimer)
    window.clearInterval(wfcSettingsTimer)
    // 退出前最后抄一次：刚在游戏里完成首次 WFC 建号就关页面时，ID 也不能丢。
    try { syncWfcSettings?.() } catch { /* iframe 可能已不可访问 */ }
    syncWfcSettings = null
    // 先发关闭帧并释放连接池；只移除 iframe 会让服务端旧 TCP / UDP 流短暂残留，快速重连可报 52200。
    try {
      const wfcWindow = iframe.contentWindow
      if (wfcWindow) disposeNdsWfcRuntime(wfcWindow)
    } catch { /* iframe 可能已不可访问 */ }
    window.clearTimeout(keymapSyncTimer)
    keymapSyncTimer = 0
    // 盯几何那个是**有上限**的短定时器，正常自己会停；这里兜一道，
    // 免得玩家在切完布局那 3 秒里退出播放器，留一个跑在已销毁 iframe 上的回调
    window.clearInterval(geometryWatch)
    geometryWatch = 0
    document.removeEventListener('visibilitychange', onVisibility)
    window.removeEventListener('pagehide', flushSaveFiles)
    stopUnloadGuard?.()
    stopUnloadGuard = null
    if (flushState) {
      window.removeEventListener('pagehide', flushState)
      flushState = null
    }
    try {
      // 先干净地退出房间，别让别人看到一个已经没人的房间
      const win = iframe.contentWindow as (Window & Record<string, unknown>) | null
      const np = (win?.EJS_emulator as EjsEmulator | undefined)?.netplay
      np?.leaveRoom?.()
    } catch {
      /* ignore */
    }
    audioTap = null
    if (isFile) URL.revokeObjectURL(gameUrl)
    if (preparedArcadeBlobUrl) URL.revokeObjectURL(preparedArcadeBlobUrl)
    preparedRomBlob = null

    /**
     * 拆 iframe 之前把电池存档刷出去。
     *
     * 核心每 60 秒才写一次 .srm（见 SAVE_FLUSH_MS 那段），页面内切游戏 / 返回 / 换模式走的是这里，
     * 没有 pagehide —— 玩家在 RPG 里存完档、半分钟内点了别的游戏，那次存档就没了，而游戏明明
     * 告诉他「已保存」。所以先 cmd_savefiles 把 SRAM 写进 /data/saves，再让 IDBFS 有机会把它
     * 同步进 IndexedDB：能拿到 FS.syncfs 就等它回调，拿不到给一小段时间；iframe 先隐藏，
     * 玩家看不到这段延迟。
     */
    if (!mameLeave) flushSaveFiles()
    // 最后一份电池存档已在 flush 时复制，允许它完成上传，同时拒绝旧会话再排新任务。
    batterySync?.stop()
    let torn = false
    let cleanupTimer = 0
    const tearDown = () => {
      if (torn) return
      torn = true
      window.clearTimeout(cleanupTimer)
      try {
        iframe.srcdoc = ''
        iframe.src = 'about:blank'
      } catch {
        /* ignore */
      }
      iframe.remove()
    }
    const pauseAndSync = () => {
      try { emuOf()?.pause?.() } catch { /* 引擎可能已卸载。 */ }
      iframe.style.display = 'none'
      if (!started) return tearDown()
      // 先设时限，兼容同步完成的回调，避免留下无用计时器。
      cleanupTimer = window.setTimeout(tearDown, 1500)
      try {
        const fs = (emuOf()?.gameManager as { FS?: { syncfs?: (populate: boolean, cb: () => void) => void } } | undefined)?.FS
        if (typeof fs?.syncfs === 'function') fs.syncfs(false, tearDown)
      } catch { /* 没有 syncfs 就只靠时限收尾。 */ }
    }
    if (mameLeave || (started && options.platform === 'arcade' && core === 'mame-current' && arcadeStorageIsolated &&
        arcadeRomFingerprintValue && iframe.isConnected)) {
      // MAME 写原生存档需要主循环继续运行；保留布局，避免隐藏后浏览器停止帧回调。
      iframe.style.pointerEvents = 'none'
      iframe.style.opacity = '0.001'
      iframe.setAttribute('aria-hidden', 'true')
      void finishMameBeforeLeave().finally(tearDown)
    } else pauseAndSync()
  }

  /*
    读分内存：NES 走 FCEUmm 导出的 system RAM；SNES / GBA / 街机走即时存档里的 RAM 拷贝。
    每个 gameManager 一份，读档 / 重开换了 manager 或 ROM 文件名就重建（ROM 指纹不能沿用上一局）。
  */
  const scoreAccess = new WeakMap<EjsGameManager, { fileName: string | undefined; access: ScoreMemoryAccess }>()
  const scoreMemoryFor = (emu: EjsEmulator): ScoreMemoryAccess | null => {
    const manager = emu.gameManager
    if (!manager) return null
    const platform = options.platform
    const nesRam = platform === 'nes' && core === 'fceumm'
    if (!nesRam && !stateScoreCoreSupported(platform, core)) return null
    const fileName = typeof emu.fileName === 'string' ? emu.fileName : undefined
    const existing = scoreAccess.get(manager)
    if (existing && existing.fileName === fileName) return existing.access
    let lastRomHashFailure: string | null = null
    const romSha256 = memoizedRomHash(async () => {
      const fs = manager.FS
      // 引擎把选中的 ROM 名字放在 EJS_emulator 上；gameManager 只拥有 FS。
      const romFileName = typeof emu.fileName === 'string' ? emu.fileName : ''
      if (!fs || typeof fs.readFile !== 'function' || !romFileName.trim()) return null
      const digest = await hashRomInFs({ readFile: fs.readFile.bind(fs) }, romFileName, undefined, (reason) => {
        if (lastRomHashFailure === reason) return
        // 不写文件名或 ROM 字节；原因变化才记一条，避免持续失败时刷屏。
        console.warn(`[8bitgo] ROM 指纹读取失败：${reason}`)
        lastRomHashFailure = reason
      })
      if (digest) lastRomHashFailure = null
      return digest
    })
    let access: ScoreMemoryAccess
    if (nesRam) {
      const frameWindow = iframe.contentWindow as (Window & Record<string, unknown>) | null
      const frameMemoryReader = frameWindow?.EmulatorJSGetMemoryData as ((region: string) => Uint8Array | undefined) | undefined
      const moduleMemoryReader = manager.Module?.EmulatorJSGetMemoryData
      const memoryReader = moduleMemoryReader?.bind(manager.Module) ?? frameMemoryReader?.bind(frameWindow)
      const readSystemRam = createSystemRamReader({
        get HEAPU8() { return manager.Module?.HEAPU8 },
        cwrap: manager.Module?.cwrap?.bind(manager.Module),
        ...(memoryReader ? { EmulatorJSGetMemoryData: memoryReader } : {}),
      })
      access = {
        platform: 'nes',
        regionIds: ['ram'],
        snapshot() {
          const ram = readSystemRam()
          return ram?.length === 0x800 ? { ram } : null
        },
        async poke(_region, writes) {
          // 桥返回的是 WASM 堆上的活视图（读取器为此才要复制），直接写就是改游戏内存。
          const live = memoryReader?.('RETRO_MEMORY_SYSTEM_RAM')
          return live?.length === 0x800 && writeBytes(live, writes)
        },
        romSha256,
      }
    } else {
      const statePlatform = platform as Exclude<ScorePlatform, 'nes'>
      access = {
        platform: statePlatform,
        regionIds: STATE_SCORE_REGIONS[statePlatform],
        snapshot() {
          try {
            // 读档 / 重启的瞬间核心可能拿不出存档；返回 null，下一次再读。
            const state = manager.getState()
            return ArrayBuffer.isView(state) ? regionsFromState(statePlatform, state) : null
          } catch {
            return null
          }
        },
        async poke(region, writes) {
          try {
            const state = manager.getState()
            const patched = ArrayBuffer.isView(state) ? patchStateRegion(statePlatform, state, region, writes) : null
            if (!patched) return false
            // 街机读档是排队异步执行的，走站内同一条带确认的路径；其它核心当场接受。
            if (statePlatform === 'arcade') await loadArcadeState(manager, patched)
            else return restoreEjsState(manager, patched)
            return true
          } catch (e) {
            logEngine(`[score-poke] ${safeStr(e)}`)
            return false
          }
        },
        romSha256,
      }
    }
    scoreAccess.set(manager, { fileName, access })
    return access
  }
  const scoreMemorySupported = options.platform === 'nes'
    ? core === 'fceumm'
    : ['snes', 'gba', 'arcade'].includes(options.platform)

  return {
    caps,
    destroy,
    ...(options.platform === 'arcade' ? { finishBeforeLeave: finishMameBeforeLeave } : {}),
    ...(scoreMemorySupported
      ? {
          // 核心可能在异步准备 ROM 后才最终确定（街机改版 / CHD），所以每次都按当时的核心现取。
          scoreMemory: {
            get platform() {
              return options.platform as ScorePlatform
            },
            get regionIds() {
              const emu = emuOf()
              return (emu && scoreMemoryFor(emu)?.regionIds) ?? []
            },
            snapshot() {
              const emu = emuOf()
              return emu ? scoreMemoryFor(emu)?.snapshot() ?? null : null
            },
            poke(region, writes) {
              const emu = emuOf()
              return (emu && scoreMemoryFor(emu)?.poke?.(region, writes)) ?? Promise.resolve(false)
            },
            romSha256(retry?: boolean) {
              const emu = emuOf()
              return emu ? scoreMemoryFor(emu)?.romSha256(retry) ?? Promise.resolve(null) : Promise.resolve(null)
            },
          } satisfies ScoreMemoryAccess,
        }
      : {}),
    ...(options.platform === 'psx'
      ? {
          discControl: {
            getState() {
              const gm = emuOf()?.gameManager
              try {
                const count = Number(gm?.getDiskCount?.())
                const current = Number(gm?.getCurrentDisk?.())
                if (!preparedPsxRange?.multiDisc || !Number.isInteger(count) || count < 2 ||
                    !Number.isInteger(current) || current < 0 || current >= count) return null
                return {
                  count,
                  current,
                  labels: preparedPsxRange.discLabels ?? [],
                }
              } catch {
                return null
              }
            },
            select: selectPsxDisc,
            async boot(index: number) {
              const gm = emuOf()?.gameManager
              if (psxDiscBooting || typeof gm?.restart !== 'function') return false
              psxDiscBooting = true
              try {
                return await bootPsxDisc(index, {
                  flushSaves: flushSaveFiles,
                  pause: () => emuOf()?.pause?.(),
                  play: () => emuOf()?.play?.(),
                  currentDisc: () => Number(gm.getCurrentDisk?.()),
                  selectDisc: selectPsxDisc,
                  restart: () => gm.restart?.(),
                  isAlive: () => !destroyed && !loadFailed && emuOf()?.gameManager === gm,
                })
              } catch (error) {
                logEngine(`[psx] 从光盘启动失败：${error instanceof Error ? error.message : String(error)}`)
                return false
              } finally {
                psxDiscBooting = false
              }
            },
          },
        }
      : {}),
    // CHD / 改版街机的核心在异步准备 ROM 后才最终确定；存档时必须读最终核心，不能固定挂载时的旧值。
    get saveArchiveKey() {
      return arcadeBaseSaveKey ? arcadeSaveKeyForCore(arcadeBaseSaveKey, arcadeSaveCore(), arcadeRomFingerprintValue, arcadeBuild()) : undefined
    },
    get legacySaveArchiveKey() {
      return arcadeBaseSaveKey && !fbneoJs ? legacyArcadeSaveKey(arcadeBaseSaveKey, core, arcadeRomFingerprintValue) : undefined
    },
    get legacySaveArchiveKeys() {
      if (!arcadeBaseSaveKey || fbneoJs) return undefined
      const current = arcadeSaveKeyForCore(arcadeBaseSaveKey, arcadeSaveCore(), arcadeRomFingerprintValue, arcadeBuild())
      return legacyArcadeSaveKeys(arcadeBaseSaveKey, core, arcadeRomFingerprintValue, arcadeBuild()).filter((key) => key !== current)
    },
    get saveArchiveFamilyPrefix() {
      return arcadeBaseSaveKey ? arcadeSaveBuildPrefix(arcadeBaseSaveKey, arcadeSaveCore(), arcadeRomFingerprintValue) : undefined
    },
    get saveArchiveLegacyFamilyPrefix() {
      if (!arcadeBaseSaveKey || fbneoJs) return undefined
      const previous = legacyArcadeBuildPrefix(arcadeBaseSaveKey, core, arcadeRomFingerprintValue)
      return previous !== arcadeSaveBuildPrefix(arcadeBaseSaveKey, core, arcadeRomFingerprintValue) ? previous : undefined
    },
    saveFileImportLimit: options.platform === 'arcade' ? MAX_ARCADE_SAVE_FILE_BYTES : undefined,
    get saveIdentityUncertain() {
      return options.platform === 'arcade' && (!arcadeRomFingerprintValue || !arcadeBuild() || arcadeBiosIdentityUncertain)
    },
    get saveMetadata() {
      return { core: options.platform === 'arcade' ? arcadeSaveCore() : core, build: options.platform === 'arcade' ? arcadeBuild() ?? EJS_RUNTIME_GENERATION : EJS_RUNTIME_GENERATION,
        format: 'emulatorjs-state', romFingerprint: arcadeBiosIdentityUncertain ? undefined : arcadeRomFingerprintValue }
    },
    // EmulatorJS 默认 0.6，工具栏滑块要跟它对上
    volume,
    engineLog: () => errorTap?.lines.slice() ?? [],
    focus: () => focusEngine(),
    gamepads: () => frameGamepads(iframe),
    // 只有麻将机会话装了键盘桥；别的游戏 caps 里没有 'mahjongPad'，播放器根本不会调
    mahjongPress: (key, down) => mahjongKeyboard?.press(key, down, 'pad'),
    setEnginePad,
    /** 见 RuntimeHandle.openControls 的注释：把引擎自带改键面板的入口补回来 */
    openControls() {
      const menu = emuOf()?.controlMenu
      if (!canSetDisplay(menu)) return
      try {
        menu.style.display = ''
      } catch {
        /* 元素已经被引擎拆了就当没这回事 */
      }
    },
    resetControls,
    get arcadeP2Keyboard() {
      if (options.platform !== 'arcade' || mahjongPanel || netplay) return undefined
      return {
        read: () => readArcadeP2Keys(emuOf()?.controls, engineKeyLookup(emuOf())),
        subscribe: (listener: () => void) => {
          p2KeyboardListeners.add(listener)
          return () => { p2KeyboardListeners.delete(listener) }
        },
        update: updateP2Keys,
        applyPaired: applyPairedKeys,
        buttonIds: arcadeButtonIdsFor(core),
      }
    },
    popupOpen() {
      try {
        return emuOf()?.isPopupOpen?.() === true
      } catch {
        return false
      }
    },
    setScreenLayout: (value: string) => applyLayout(value, true),
    setStageMode,
    setPaused(next: boolean) {
      const emu = emuOf()
      try {
        if (options.platform === 'arcade') arcadeLoadPlayback.setPaused(next, Boolean(arcadeStateLoader?.busy()))
        else if (next) emu?.pause?.()
        else emu?.play?.()
      } catch {
        /* 核心还没起来就忽略 */
      }
    },
    setVolume(next: number) {
      volume = Math.max(0, Math.min(1, next))
      const win = iframe.contentWindow as (Window & Record<string, unknown>) | null
      if (win) win.EJS_volume = volume
      const emu = emuOf()
      try {
        if (typeof emu?.setVolume === 'function') emu.setVolume(volume)
        else if (emu) emu.volume = volume
      } catch {
        /* ignore */
      }
    },
    async saveState() {
      if (destroyed || !started || loadFailed || !caps.has('saveState')) return null
      if (options.platform === 'arcade' && arcadeStateLoader?.busy()) throw new Error(rt.ejsArcadeLoadPending)
      try {
        const gm = emuOf()?.gameManager
        if (!gm?.getState) {
          if (options.platform === 'arcade') throw new Error('街机核心没有存档接口')
          return null
        }
        const legacyNds = options.platform === 'nds' && ['melonds', 'desmume', 'desmume2015'].includes(core)
        // 街机核心的快照可能很大，旧 ABI 直接复制有效视图到 Blob，减少保存时的峰值内存。
        const snapshot = snapshotEjsManagerState(gm, legacyNds || options.platform === 'arcade')
        if (!snapshot && options.platform === 'arcade') throw new Error('街机核心返回空存档')
        return snapshot
      } catch (e) {
        // 引擎和核心的存档 ABI 对不上时这里抛的是 TypeError，原文（"this.Module.
        // EmulatorJSGetState is not a function"）对玩家毫无意义，而 EmulatorTools
        // 的 catch 是直接 say(e.message)。技术原文留在 engineLog，界面显示本地化提示。
        logEngine(`[saveState] ${safeStr(e)}`)
        if (options.platform === 'nds' && isNdsWasmCrash('', e)) reportCoreCrash(e instanceof Error ? e.message : String(e), wasmCrashStack(e))
        if (options.platform === 'arcade' && isWasmRuntimeCrash('', e)) {
          reportCoreCrash(safeStr(e), wasmCrashStack(e))
        }
        // 街机核心的能力标记有时为真，具体驱动仍会返回零长度；给玩家可操作的提示。
        if (options.platform === 'arcade') throw new Error(rt.ejsArcadeSaveFailed)
        return null
      }
    },
    async loadState(data: ArrayBuffer) {
      if (destroyed || !started || loadFailed || !caps.has('saveState')) throw new Error(rt.ejsInitFailed)
      const gm = emuOf()?.gameManager
      if (!gm?.loadState) throw new Error(rt.ejsInitFailed)
      if (options.platform === 'arcade' && arcadeStateLoader?.busy()) throw new Error(rt.ejsArcadeLoadPending)
      if (options.platform !== 'arcade') {
        try {
          if (!restoreEjsState(gm, new Uint8Array(data))) throw new Error(rt.stateBad)
          return
        } catch (e) {
          if (options.platform === 'nds' && isNdsWasmCrash('', e)) reportCoreCrash(e instanceof Error ? e.message : String(e), wasmCrashStack(e))
          throw e
        }
      }
      try {
        const bytes = new Uint8Array(data)
        await loadArcadeState(gm, bytes)
        return rt.ejsArcadeLoadSubmitted
      } catch (e) {
        if (options.platform === 'arcade' && isWasmRuntimeCrash('', e)) {
          reportCoreCrash(safeStr(e), wasmCrashStack(e))
        }
        if (options.platform === 'arcade') {
          logEngine(`[loadState] ${safeStr(e)}`)
          if (e instanceof Error && e.message === rt.ejsArcadeLoadUnconfirmed) throw e
          throw new Error(rt.ejsStateLoadFailed)
        }
        throw e
      }
      return rt.stateLoadSubmitted
    },
    /*
      ⚠️ 绝不能直接 canvas.toBlob：EmulatorJS 的画布是 WebGL2、没开 preserveDrawingBuffer，浏览器合成完一帧
      缓冲区就清空了，任何时候 toBlob 拿到的都是一张**全透明**的 PNG —— 看图软件里是一整张白
      （2026-11-19《龙虎争霸1》玩家反馈「截图是白屏」；Playwright 实测 974×548、不透明像素 0）。
      以前这里先调 gameManager.screenshot() 并按「返回字节」判断，可当前引擎它返回的是 Promise，
      `shot?.length` 恒为 undefined，于是**每一款** EmulatorJS 游戏都掉进了 toBlob 那条死路。

      现在的顺序：
        1. 引擎的 takeScreenshot('canvas')：在 rAF 里趁这一帧还在缓冲区时拷出来，按核心宽高比裁黑边 ——
           就是玩家眼里那一帧（带 shader、比例对）。实测 730×548，正常。
        2. 引擎太老没有它：自己在 iframe 的 rAF 里拷一次，并抽样确认不是空帧。
        3. RetroArch 的原生截图兜底：像素最干净，但它是核心原始分辨率、没按显示比例拉伸
           （lhzb 是 512×240，4:3 的画面会被压扁），所以排最后。
      全都拿不到就返回 null，工具栏提示「截屏失败」—— 一张白图比一句失败更让人困惑。
    */
    async screenshot() {
      const canvas = canvasOf()
      if (!canvas) return null
      const emu = emuOf()
      const png = (bytes: Uint8Array) => new Blob([bytes.slice().buffer as ArrayBuffer], { type: 'image/png' })

      if (typeof emu?.takeScreenshot === 'function') {
        try {
          const shot = await withTimeout(emu.takeScreenshot('canvas', 'png', 1), SCREENSHOT_TIMEOUT_MS)
          if (shot?.screenshot?.length) return png(shot.screenshot)
        } catch {
          /* 引擎内部出错 / 超时：往下走 */
        }
      }

      const frameShot = await captureCanvasFrame(canvas, iframe.contentWindow)
      if (frameShot) return frameShot

      const gm = emu?.gameManager
      if (typeof gm?.screenshot === 'function') {
        try {
          const bytes = await withTimeout(Promise.resolve(gm.screenshot()), SCREENSHOT_TIMEOUT_MS)
          if (bytes?.length) return png(bytes)
        } catch {
          /* 核心不支持截图（文件一直不出现）：只能报失败 */
        }
      }
      return null
    },
    captureSources(): CaptureSources | null {
      const canvas = canvasOf()
      if (!canvas) return null
      return { canvas, audioNode: audioTap?.node ?? null, audioContext: audioTap?.ctx ?? null }
    },
    /**
     * 核心真正输出的画面尺寸，给直播编码缩回原生分辨率用（见 videoTuning 的 encodeScaleFor）。
     *
     * ⚠️ 不能拿 `geometry`（= 画布尺寸）充当原生：EmulatorJS 的画布是「容器 × dpr」，
     * 2026-10-27 实测拳皇 2003 画布 1436×808，核心输出只有 304×224。拿画布当原生，
     * 缩放倍数恒为 1、街机被当成大画面（不走像素画那一档），每位观众最高 6Mbps 去编码
     * 插值出来的像素；弱网降档时还会再按大画面砍半分辨率 —— 线上观众看到的就是 302×150。
     * 旋转过的竖版游戏画布是竖的、核心几何可能还是横的，按画布方向摆正，宁可少缩不多缩。
     */
    nativeVideoSize() {
      const gm = emuOf()?.gameManager
      const width = Number(gm?.getVideoDimensions?.('width')) || 0
      const height = Number(gm?.getVideoDimensions?.('height')) || 0
      if (!usableVideoSize(width, height)) return null
      const canvas = canvasOf()
      const portraitCanvas = Boolean(canvas && canvas.height > canvas.width)
      return portraitCanvas !== height > width ? { width: height, height: width } : { width, height }
    },
    /**
     * 在**正在跑的这一局**上开房，不重开游戏。
     *
     * 为什么值得这么绕：联机会话本来是挂载参数，想开房就得重新挂载一次引擎 ——
     * 玩家打到一半点「联机匹配」，游戏会退回开机画面，这一局白打。
     * 而 EmulatorJS 的 netplay 实例其实一直都在（openRoom 只是个普通方法），
     * 需要的前置条件（socket.io、ICE、RTC 包装、gameId）在挂载时就已经备齐了，
     * 所以这里只要把会话配置补进来、再走一遍 startNetplay 即可。
     *
     * 返回 false 表示这局开不了房（引擎没起来、没有 netplay、或已经在房间里）。
     */
    openNetplay(session: NetplaySession): boolean {
      if (destroyed || !started || netplay) return false
      const win = iframe.contentWindow as (Window & Record<string, unknown>) | null
      const emu = win?.EJS_emulator as EjsEmulator | undefined
      if (!win || !emu?.netplay) return false
      // 引擎的 config 是开局前就定死的；房间的 game_id 从它读，中途开房得补写这一格
      if (emu.config && typeof session.gameId === 'number') emu.config.gameId = session.gameId
      netplay = session
      void startNetplay(win)
      return true
    },
    /** 主动退房，回到自己一个人玩（游戏继续跑，不重开） */
    closeNetplay() {
      if (!netplay) return
      netplay = undefined
      window.clearInterval(playersTimer)
      window.clearInterval(stateTimer)
      // 归零，否则下次再点「联机匹配」时 startStateUpload 会以为定时器还在，进度托管不再启动
      stateTimer = 0
      if (flushState) {
        window.removeEventListener('pagehide', flushState)
        flushState = null
      }
      try {
        emuOf()?.netplay?.leaveRoom?.()
      } catch {
        /* 已经断了 */
      }
    },
  }
}
