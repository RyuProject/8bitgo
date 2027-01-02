/** 各轻量运行时共用的 ROM 读取入口：有内容版本的地址可跨刷新补缺片，无版本地址保持单次直取。 */
import { CHUNK_BYTES, fetchBlobWithProgress, fetchWithProgress, optionalManifestWithin } from './loadProgress'
import { alternateRomUrls } from '@/services/romHosts'
import { downloadResumeStore } from './downloadResume'
import {
  romCacheGetBoundedRecord, romCacheGetRecord, romCacheIntegrityIsFresh, romCacheKey,
  romCacheMarkIntegrityVerified, romCachePut,
} from './romCache'
import type { RomCacheBlobRecord } from './romCache'
import type { LoadProgress } from './types'
import { assertNotHtml } from '@/lib/romValidation'
import { romCacheDelete } from './romCache'
import { romArchiveRef } from '@/lib/romArchiveUrl'
import { loadRemoteArchiveRom } from './remoteArchive'
import { isRomPackBytes, prewarmRomPackDecoder, unpackRomPack } from '@/services/romPack'
import { parseRomPackHeader } from '../../shared/rom-pack-format.js'
import {
  fetchRomIntegrityManifest, romIntegrityManifestForUrl, romIntegrityManifestTag, verifyRomBytes,
} from '@/services/romIntegrity'
import type { RomCacheStatus } from '@/services/romCacheStatus'
import type { RomRouteClass } from '@/services/romHostConfig'

export interface GameBytesLimits {
  /** 下载/本地容器原始字节上限。设置后读取本地 File 前先检查 size。 */
  maxBytes?: number
  /** 8BG 解包后的文件上限；必须在分配输出缓冲前检查容器头。 */
  maxUnpackedBytes?: number
  /** 平台格式校验必须先于 ROM 缓存写入，避免把损坏内容钉在浏览器里。 */
  validate?: (data: ArrayBuffer) => void
  /** 远程 ZIP 内层内容以 Blob 缓存时使用，避免为校验额外复制整份文件。 */
  validateBlob?: (blob: Blob) => void | Promise<void>
}

function assertSizeLimit(size: number, limit: number | undefined, label: string): void {
  if (limit !== undefined && size > limit) {
    const mib = Math.floor(limit / 1024 / 1024)
    throw new RangeError(`${label}超过 ${mib} MiB 浏览器安全上限，已停止加载以避免内存耗尽`)
  }
}

function assertUnpackedSize(data: ArrayBuffer, limit: number | undefined): void {
  if (limit === undefined) return
  const size = isRomPackBytes(data)
    ? parseRomPackHeader(new Uint8Array(data)).header.originalSize
    : data.byteLength
  assertSizeLimit(size, limit, '游戏文件')
}

async function unpackIfNeeded(
  data: ArrayBuffer,
  limits: GameBytesLimits,
  onProgress?: (progress: LoadProgress) => void,
  signal?: AbortSignal,
): Promise<{ name?: string; data: ArrayBuffer }> {
  assertUnpackedSize(data, limits.maxUnpackedBytes)
  if (!isRomPackBytes(data)) return { data }
  onProgress?.({ phase: 'rom', ratio: 1, detail: 'rom-pack-unpack-start' })
  const unpacked = await unpackRomPack(data, () => {
    // 密文下载已经结束；继续报活动但不重复推进下载字节，解包内部已节流到每 200ms 最多一次。
    onProgress?.({ phase: 'rom', ratio: 1, detail: 'rom-pack' })
  }, signal)
  assertSizeLimit(unpacked.data.byteLength, limits.maxUnpackedBytes, '游戏文件')
  onProgress?.({ phase: 'rom', ratio: 1, detail: 'rom-pack-unpack-complete' })
  return unpacked
}

export interface LoadedGameBytes {
  name: string
  data: ArrayBuffer
  remoteUrl?: string
  /** 这一份是从本地缓存拿的，没走网络。排查「玩家说还是旧版本」时先看这个 */
  fromCache?: boolean
}

const BLOB_READ_TIMEOUT_MS = 30_000
const SMALL_ROM_PREALLOCATE_BASE_BYTES = 16 * 1024 * 1024
const SMALL_ROM_PREALLOCATE_MAX_BYTES = 32 * 1024 * 1024
const LOW_MEMORY_ROM_PREALLOCATE_BYTES = 8 * 1024 * 1024

function browserDeviceMemoryGb(): number | undefined {
  if (typeof navigator === 'undefined') return undefined
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory
  return typeof memory === 'number' && Number.isFinite(memory) && memory > 0 ? memory : undefined
}

/** Content-Length 只是提示，不得因宽松的平台 ROM 上限而提前申请数百 MiB 连续内存。 */
export function romPreallocationLimitBytes(deviceMemoryGb = browserDeviceMemoryGb()): number {
  if (deviceMemoryGb === undefined || !Number.isFinite(deviceMemoryGb) || deviceMemoryGb <= 0) {
    return SMALL_ROM_PREALLOCATE_BASE_BYTES
  }
  if (deviceMemoryGb <= 2) return LOW_MEMORY_ROM_PREALLOCATE_BYTES
  if (deviceMemoryGb >= 8) return SMALL_ROM_PREALLOCATE_MAX_BYTES
  return SMALL_ROM_PREALLOCATE_BASE_BYTES
}

/** 低内存浏览器保留更小的连续缓冲；内存信息不可用时采用中间档。 */
const SMALL_ROM_PREALLOCATE_DEVICE_LIMIT = romPreallocationLimitBytes()

/** Blob.arrayBuffer 没有取消接口；FileReader 可在存储读取卡死时真正中止并放弃这一局。 */
function readBlobArrayBuffer(blob: Blob, signal?: AbortSignal): Promise<ArrayBuffer> {
  if (signal?.aborted) return Promise.reject(new DOMException('已取消', 'AbortError'))
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    let settled = false
    let timedOut = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      reader.onload = null
      reader.onerror = null
      reader.onabort = null
    }
    const finish = (error?: Error, data?: ArrayBuffer) => {
      if (settled) return
      settled = true
      cleanup()
      if (error) reject(error)
      else resolve(data!)
    }
    const abort = () => {
      try { reader.abort() } catch { /* 尚未进入读取状态 */ }
      finish(new DOMException('已取消', 'AbortError'))
    }
    timer = setTimeout(() => {
      timedOut = true
      try { reader.abort() } catch { /* 读取可能刚结束 */ }
      finish(new Error(`本地 ROM 缓存读取超过 ${Math.round(BLOB_READ_TIMEOUT_MS / 1000)} 秒`))
    }, BLOB_READ_TIMEOUT_MS)
    signal?.addEventListener('abort', abort, { once: true })
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) finish(undefined, reader.result)
      else finish(new Error('浏览器未能读取 ROM 缓存'))
    }
    reader.onerror = () => finish(reader.error ?? new Error('浏览器读取 ROM 缓存失败'))
    reader.onabort = () => finish(timedOut
      ? new Error(`本地 ROM 缓存读取超过 ${Math.round(BLOB_READ_TIMEOUT_MS / 1000)} 秒`)
      : new DOMException('已取消', 'AbortError'))
    try {
      reader.readAsArrayBuffer(blob)
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

/** 地址本身就指向 8BG 容器（`….swf.8bg?romv=…`）。只看路径，查询串和片段不算。 */
export function isRomPackUrl(url: string): boolean {
  try {
    return new URL(url, 'https://x.invalid/').pathname.toLowerCase().endsWith('.8bg')
  } catch {
    return /\.8bg(?:[?#]|$)/i.test(url)
  }
}

export function fileNameFromUrl(url: string, fallback = 'game.rom'): string {
  try {
    const pathname = new URL(url, window.location.href).pathname
    return decodeURIComponent(pathname.slice(pathname.lastIndexOf('/') + 1)) || fallback
  } catch {
    return url.split(/[?#]/)[0].split('/').pop() || fallback
  }
}

export async function loadGameBytes(
  game: File | string,
  onProgress?: (progress: LoadProgress) => void,
  signal?: AbortSignal,
  limits: GameBytesLimits = {},
  onRomLoadStart?: () => void,
  onRomNetworkStage?: (stage: 'start' | 'first-byte' | 'complete', route?: RomRouteClass, cache?: RomCacheStatus) => void,
): Promise<LoadedGameBytes> {
  // 在任何缓存 / 文件 / 网络 await 之前记开始；首字节或缓存命中进度都可能已经太晚。
  onRomLoadStart?.()
  if (typeof game !== 'string') {
    // File.size 可在读盘前取得；先挡住异常大的 SWF，避免 arrayBuffer() 一次申请整块内存。
    assertSizeLimit(game.size, limits.maxBytes, '游戏文件')
    const data = await readBlobArrayBuffer(game, signal)
    assertSizeLimit(data.byteLength, limits.maxBytes, '游戏文件')
    onProgress?.({
      phase: 'rom', loaded: data.byteLength, total: data.byteLength, ratio: 1,
      ...(isRomPackBytes(data) ? { detail: 'rom-pack' as const } : {}),
    })
    assertNotHtml(data)
    const unpacked = await unpackIfNeeded(data, limits, onProgress, signal)
    assertNotHtml(unpacked.data)
    limits.validate?.(unpacked.data)
    if (isRomPackBytes(data)) {
      onProgress?.({ phase: 'rom', loaded: data.byteLength, total: data.byteLength, ratio: 1 })
    }
    if (unpacked.name) return { name: unpacked.name, data: unpacked.data }
    return { name: game.name, data }
  }

  // fetch('') 取的是当前网页：不拦的话会报成「ROM 地址返回了网页」，被当成 ROM 或线路坏了去查。
  if (!game.trim()) throw new Error('没有拿到游戏文件地址')

  if (romArchiveRef(game)) {
    const validateExtracted = limits.maxUnpackedBytes === undefined && !limits.validate && !limits.validateBlob
      ? undefined
      : async (blob: Blob) => {
          assertSizeLimit(blob.size, limits.maxUnpackedBytes, '游戏文件')
          if (limits.validateBlob) await limits.validateBlob(blob)
          else if (limits.validate) limits.validate(await readBlobArrayBuffer(blob, signal))
        }
    const extracted = await loadRemoteArchiveRom(
      game, onProgress, signal, validateExtracted, limits.maxUnpackedBytes, onRomNetworkStage,
    )
    assertSizeLimit(extracted.blob.size, limits.maxUnpackedBytes, '游戏文件')
    const data = await readBlobArrayBuffer(extracted.blob, signal)
    if (signal?.aborted) throw new DOMException('已取消', 'AbortError')
    return { name: extracted.name, data, remoteUrl: game, fromCache: extracted.fromCache }
  }

  // 8BG 的解码器 wasm 和数据密钥与 ROM 并行取，别等下完了才发现要它（见 prewarmRomPackDecoder）
  if (isRomPackUrl(game)) prewarmRomPackDecoder(game)

  // 先查缓存；有随字节保存的已验证清单时不必再发完整性旁路请求。
  // 缓存未命中时下载器会与 ROM 并行启动清单请求，旧缓存则在确认没有本地证明后再取。
  let integrityTask: ReturnType<typeof fetchRomIntegrityManifest> | null = null
  let downloadManifest: Awaited<ReturnType<typeof fetchRomIntegrityManifest>> = null
  const noteDownloadManifest = (manifest: NonNullable<Awaited<ReturnType<typeof fetchRomIntegrityManifest>>>) => {
    downloadManifest = manifest
  }
  const getIntegrityManifest = () => {
    if (!integrityTask) {
      integrityTask = fetchRomIntegrityManifest(game, signal)
      integrityTask.catch(() => {})
    }
    return integrityTask
  }

  // 缓存键只有在播放地址带内容版本号（?romv=<etag>）时才成立，见 romCache.ts 的文件头注释
  const cacheKey = romCacheKey(game)
  if (cacheKey) {
    // 有上限时先看索引再取字节，并保留 ArrayBuffer / Blob 原类型，避免越限缓存进入内存或来回复制。
    const boundedRecord = limits.maxBytes !== undefined
      ? await romCacheGetBoundedRecord(cacheKey, limits.maxBytes)
      : null
    const cachedBlob = boundedRecord?.value instanceof Blob ? boundedRecord.value : null
    let cachedIntegrityRequired = boundedRecord?.integrityRequired
    let cachedIntegrityManifest = boundedRecord?.integrityManifest
    let cachedIntegrityTag = boundedRecord?.integrityTag
    let cachedIntegrityCheckedAt = boundedRecord?.integrityCheckedAt
    let cachedIdentity: Pick<RomCacheBlobRecord, 'recordId' | 'storedAt'> | undefined = boundedRecord ?? undefined
    let cached: ArrayBuffer | null = boundedRecord?.value instanceof ArrayBuffer ? boundedRecord.value : null
    if (cachedBlob) {
      try {
        assertSizeLimit(cachedBlob.size, limits.maxBytes, '游戏文件')
        cached = await readBlobArrayBuffer(cachedBlob, signal)
      } catch {
        if (signal?.aborted) throw new DOMException('已取消', 'AbortError')
        // 超限的历史缓存不能盖住正常网络回源；删除后继续按本局安全上限重新下载。
        await romCacheDelete(cacheKey).catch(() => {})
      }
    } else if (limits.maxBytes === undefined) {
      const record = await romCacheGetRecord(cacheKey)
      cached = record?.data ?? null
      cachedIntegrityRequired = record?.integrityRequired
      cachedIntegrityManifest = record?.integrityManifest
      cachedIntegrityTag = record?.integrityTag
      cachedIntegrityCheckedAt = record?.integrityCheckedAt
      cachedIdentity = record ?? undefined
    }
    if (cached) {
      // 已经取消了就别再往下走，行为要和网络分支一致
      if (signal?.aborted) throw new DOMException('已取消', 'AbortError')
      // 存进去之前校验过，这里再挡一次：万一是历史上写坏的记录，也不至于喂给模拟器。
      // 坏的那条要**扔掉再走网络**，不然自动重试还是撞上它，这台浏览器上这款游戏就永远起不来
      let integrityRefresh: { tag: string; manifest: NonNullable<Awaited<ReturnType<typeof fetchRomIntegrityManifest>>>; repaired: boolean } | null = null
      const persistCachedIntegrityRefresh = () => {
        if (!cacheKey || !integrityRefresh) return
        const { tag, manifest, repaired } = integrityRefresh
        if (repaired) {
          // 格式与平台校验已通过才替换缓存，避免坏 ROM 的异步回写越过下方失效清理。
          void romCachePut(cacheKey, cached!, cachedIntegrityRequired, manifest, tag).catch(() => {})
        } else if (cachedIdentity) {
          void romCacheMarkIntegrityVerified(cacheKey, tag, cached!.byteLength, cachedIdentity, manifest).catch(() => {})
        }
      }
      try {
        assertSizeLimit(cached.byteLength, limits.maxBytes, '游戏文件')
        assertNotHtml(cached)
        // 只有完整下载校验过的清单才可免网络等待；老缓存先取当前清单，有清单就逐块复验。
        const savedManifest = romIntegrityManifestForUrl(game, cachedIntegrityManifest, cached.byteLength)
        const integrity = savedManifest ?? await getIntegrityManifest()
        if (cachedIntegrityRequired === true && !integrity) {
          throw new Error('本站要求校验此 ROM，但本地缓存对应的 SHA-256 清单不可用')
        }
        if (signal?.aborted) throw new DOMException('已取消', 'AbortError')
        if (integrity) {
          const integrityTag = await romIntegrityManifestTag(integrity)
          if (!romCacheIntegrityIsFresh({ integrityTag: cachedIntegrityTag, integrityCheckedAt: cachedIntegrityCheckedAt }, integrityTag)) {
            // 校验凭据按清单内容和缓存记录绑定；七天内复用可免掉每次热启动的整盘 SHA-256。
            const repaired = await verifyRomBytes(game, cached, integrity, signal)
            integrityRefresh = { tag: integrityTag, manifest: integrity, repaired }
          }
        }
        if (isRomPackBytes(cached)) {
          const unpacked = await unpackIfNeeded(cached, limits, onProgress, signal)
          assertNotHtml(unpacked.data)
          limits.validate?.(unpacked.data)
          persistCachedIntegrityRefresh()
          onProgress?.({ phase: 'rom', loaded: cached.byteLength, total: cached.byteLength, ratio: 1, cached: true, romCacheHit: true })
          void downloadResumeStore.clear(cacheKey).catch(() => {})
          if (unpacked.name) return { name: unpacked.name, data: unpacked.data, remoteUrl: game, fromCache: true }
        }
        assertSizeLimit(cached.byteLength, limits.maxUnpackedBytes, '游戏文件')
        limits.validate?.(cached)
        persistCachedIntegrityRefresh()
        // 完整缓存验证通过后才报满格；坏缓存回源时不能让进度从 100% 倒退。
        onProgress?.({ phase: 'rom', loaded: cached.byteLength, total: cached.byteLength, ratio: 1, cached: true, romCacheHit: true })
        void downloadResumeStore.clear(cacheKey).catch(() => {})
        return { name: fileNameFromUrl(game), data: cached, remoteUrl: game, fromCache: true }
      } catch (error) {
        // 取消/切游戏不是缓存损坏；保留有效字节与续传片，也别让上一局继续占网回源。
        if (signal?.aborted) throw signal.reason ?? error
        await romCacheDelete(cacheKey).catch(() => {})
        // 旧缓存对应的续传片也可能不可信；一并清掉，回源不能再拼出同一份坏内容。
        await downloadResumeStore.clear(cacheKey).catch(() => {})
      }
    }
  }

  const check = (res: Response) => {
    const type = res.headers.get('content-type') ?? ''
    if (/text\/html|application\/xhtml/i.test(type)) throw new Error('ROM 地址返回了网页，不是游戏文件')
  }
  let integrityRequired: boolean | undefined
  const noteIntegrityRequired = (required: boolean) => { integrityRequired = required }
  const reportDownloadProgress = (progress: LoadProgress) => {
    const complete = (progress.ratio ?? 0) >= 1 ||
      (Number(progress.total) > 0 && Number(progress.loaded) >= Number(progress.total))
    onProgress?.(isRomPackUrl(game) && progress.phase === 'rom' && complete
      ? { ...progress, detail: 'rom-pack' }
      : progress)
  }
  const boundedMaxBytes = typeof limits.maxBytes === 'number' &&
    Number.isSafeInteger(limits.maxBytes) && limits.maxBytes > 0
  // 内存模式会整局关闭临时分片续传。只有调用方上限本身不超过一片时启用，确保它不会误伤大 ROM 的跨刷新续传。
  const smallRomMemoryLimit = boundedMaxBytes && limits.maxBytes! <= CHUNK_BYTES ? limits.maxBytes! : undefined
  // 只有带 romv 的不可变对象才可拼接旧片；小卡带首个 Range 就是完整文件，仍只需一趟网络。
  // 无版本的外链维持普通 GET，避免源站原地换包时把旧片拼进新 ROM。
  const data = cacheKey
      ? await (await fetchBlobWithProgress(game, {
        phase: 'rom', onProgress: reportDownloadProgress, signal, resumeKey: cacheKey, check, maxBytes: limits.maxBytes,
        onNetworkStage: onRomNetworkStage,
        onIntegrityRequired: noteIntegrityRequired,
        onIntegrityManifestVerified: noteDownloadManifest,
        alternateUrls: alternateRomUrls(game),
        ...(smallRomMemoryLimit ? { inMemoryUpTo: smallRomMemoryLimit } : {}),
        // 结果反正要整份变成 ArrayBuffer：Blob 存储坏掉时直接用内存里的字节，不必失败
        memoryFallbackUpTo: boundedMaxBytes ? limits.maxBytes! : 256 * 1024 * 1024,
      })).arrayBuffer()
      : await fetchWithProgress(game, {
        phase: 'rom', onProgress: reportDownloadProgress, signal, check, maxBytes: limits.maxBytes,
        onNetworkStage: onRomNetworkStage,
        routeHealth: true,
        onIntegrityRequired: noteIntegrityRequired,
        alternateUrls: alternateRomUrls(game),
        // 只为小 ROM 直接写最终缓冲；即使平台上限很大，也按设备档位封顶，防止假 Content-Length 触发巨额申请。
        preallocateKnownLength: true,
        preallocateMaxBytes: boundedMaxBytes
          ? Math.min(limits.maxBytes!, SMALL_ROM_PREALLOCATE_DEVICE_LIMIT)
          : SMALL_ROM_PREALLOCATE_DEVICE_LIMIT,
      })
  assertSizeLimit(data.byteLength, limits.maxBytes, '游戏文件')
  assertNotHtml(data)
  // 必校验响应在下载器返回前已逐块验完；普通旧对象则只等 150ms 看可选清单是否已就绪，
  // 若就绪就验证一次再随缓存保存，避免后续热启动重复请求 sidecar；迟到清单不背书本次字节。
  const downloadManifestForRom = downloadManifest
    ? romIntegrityManifestForUrl(game, downloadManifest, data.byteLength)
    : null
  const verifiedIntegrityManifest = integrityRequired
    ? downloadManifestForRom ?? await getIntegrityManifest()
    : cacheKey
      ? downloadManifestForRom ?? await optionalManifestWithin(getIntegrityManifest(), signal)
      : null
  // fetchBlobWithProgress 已按这份清单逐块验过原始 Blob；复验复制出的 ArrayBuffer 会重复扫完 ROM。
  if (!integrityRequired && verifiedIntegrityManifest && !downloadManifestForRom) {
    await verifyRomBytes(game, data, verifiedIntegrityManifest, signal)
  }
  const integrityTagTask = cacheKey && verifiedIntegrityManifest
    ? romIntegrityManifestTag(verifiedIntegrityManifest).catch(() => undefined)
    : Promise.resolve(undefined)
  // fetchWithProgress / fetchBlobWithProgress 已在所有标记响应返回前校验；这里不再重复扫大 ROM。
  const persistDownloadedRom = async () => {
    if (!cacheKey) return
    // 先等只针对小型清单的印记摘要，再同步发起 IDB 写入；ArrayBuffer 交给核心后可能会被转移。
    const tag = await integrityTagTask
    void romCachePut(cacheKey, data, integrityRequired, verifiedIntegrityManifest, tag).catch(() => {})
  }
  if (isRomPackBytes(data)) {
    const unpacked = await unpackIfNeeded(data, limits, onProgress, signal)
    assertNotHtml(unpacked.data)
    limits.validate?.(unpacked.data)
    onProgress?.({ phase: 'rom', loaded: data.byteLength, total: data.byteLength, ratio: 1 })
    // 解密、解压、摘要都通过后才缓存密文；截断包不能因为一次失败被永久钉在浏览器里。
    await persistDownloadedRom()
    return { name: unpacked.name!, data: unpacked.data, remoteUrl: game }
  }
  assertSizeLimit(data.byteLength, limits.maxUnpackedBytes, '游戏文件')
  limits.validate?.(data)
  // 不 await：写几百 MB 要花时间，没理由让玩家在 100% 的进度条前面干等。
  // 失败（配额满、无痕模式）在 romCachePut 内部静默吞掉，这里不需要 catch 以外的处理。
  await persistDownloadedRom()
  return { name: fileNameFromUrl(game), data, remoteUrl: game }
}
