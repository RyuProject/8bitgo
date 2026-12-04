/** 外站 ZIP 只在玩家浏览器里下载、解出单个成员并缓存；本站服务端不接触文件字节。 */
import { assertRomArchiveRef, romArchiveRef } from '@/lib/romArchiveUrl'
import { assertValidZipBlob, crc32, extractZipEntryFromBlob } from '@/lib/unzip'
import { assertNotHtml } from '@/lib/romValidation'
import { fetchBlobWithProgress } from './loadProgress'
import { romCacheDelete, romCacheGetBlob, romCacheKey, romCachePutBlob } from './romCache'
import type { LoadProgress } from './types'

/** 限制外站归档体积；目录按 Blob 切片读取，目标 ROM 流式解压，避免整包进入 JS 连续内存。 */
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024
const MAX_ROM_BYTES = 512 * 1024 * 1024

export async function loadRemoteArchiveRom(
  url: string,
  onProgress?: (progress: LoadProgress) => void,
  signal?: AbortSignal,
  validate?: (blob: Blob) => Promise<void>,
  maxRomBytes = MAX_ROM_BYTES,
  onNetworkStage?: (stage: 'start' | 'first-byte' | 'complete') => void,
): Promise<{ name: string; blob: Blob; bytes: number; fromCache: boolean }> {
  const ref = romArchiveRef(url)
  if (!ref) throw new Error('ROM 地址缺少 ZIP 内文件标记')
  assertRomArchiveRef(ref)
  const cacheKey = romCacheKey(url)
  if (cacheKey) {
    const cached = await romCacheGetBlob(cacheKey)
    if (cached) {
      if (signal?.aborted) throw new DOMException('已取消', 'AbortError')
      try {
        // NDS 等调用方还需验解出的 ROM。坏缓存必须删除并回源，不能每次开局都复活同一份假 ROM。
        await validate?.(cached)
        onProgress?.({ phase: 'rom', loaded: cached.size, total: cached.size, ratio: 1, cached: true, romCacheHit: true })
        return { name: ref.name, blob: cached, bytes: cached.size, fromCache: true }
      } catch (error) {
        if (signal?.aborted) throw error
        await romCacheDelete(cacheKey).catch(() => {})
        console.warn('[romArchive] ROM 缓存校验失败，重新下载：', error)
      }
    }
  }

  let archive: Blob
  try {
    const check = (res: Response) => {
      if (/text\/html|application\/xhtml/i.test(res.headers.get('content-type') ?? '')) {
        throw new Error('ZIP 地址返回了网页，不是压缩包')
      }
    }
    // 只有明确版本的归档才续传；无版本地址保持单次 GET，防止跨时段 Range 混入两版 ZIP。
    // 两条路径都留作 Blob，后续只读中央目录和目标 ROM，不把整份外层 ZIP 放进 JS 连续内存。
    archive = await fetchBlobWithProgress(ref.sourceUrl, {
      phase: 'rom', onProgress, signal, maxBytes: MAX_ARCHIVE_BYTES,
      onNetworkStage,
      ...(cacheKey ? { resumeKey: cacheKey } : { singleResponse: true }),
      cache: 'no-store', check,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    if (error instanceof TypeError) throw new Error('无法读取外站 ZIP：请确认链接可直接下载，且源站允许本站跨域 GET')
    throw error
  }
  const entries = await assertValidZipBlob(archive, '远程 ROM', { signal })
  // 自动模式只看外层 `.nds.zip` 暗示的后缀；ZIP 内有多个同类 ROM 时拒绝猜测。
  const ext = ref.auto ? ref.name.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase() : undefined
  const matches = ref.auto
    ? entries.filter((entry) => entry.name.toLowerCase().endsWith(`.${ext}`))
    : entries.filter((entry) => entry.name === ref.entry)
  if (matches.length !== 1) {
    if (ref.auto) throw new Error(matches.length
      ? `ZIP 内有多个 .${ext} 文件，请改为指定包内文件名`
      : `ZIP 内找不到 .${ext} ROM`)
    throw new Error(matches.length ? `ZIP 内有重复文件：${ref.entry}` : `ZIP 内找不到 ROM：${ref.entry}`)
  }
  const entry = matches[0]
  // ZIP 中央目录的解压长度必须在 inflate 分配之前检查；Flash 等小运行时可传更紧的预算。
  const romLimit = Math.min(MAX_ROM_BYTES, maxRomBytes)
  if (!Number.isSafeInteger(romLimit) || romLimit <= 0) throw new RangeError('远程 ROM 解压上限无效')
  if (entry.uncompressedSize > romLimit) {
    throw new RangeError(`ZIP 内 ROM 超过 ${Math.floor(romLimit / 1024 / 1024)} MiB 浏览器安全上限`)
  }
  let extractedBytes = 0
  let checksum = 0
  const collectVerifiedRom = async (stream: ReadableStream<Uint8Array>): Promise<Blob> => {
    const verify = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        if (signal?.aborted) throw signal.reason ?? new DOMException('已取消', 'AbortError')
        extractedBytes += chunk.byteLength
        if (extractedBytes > romLimit || extractedBytes > entry.uncompressedSize) {
          throw new Error(`ZIP 内 ROM 大小与目录不符：${entry.name}`)
        }
        checksum = crc32(chunk, checksum)
        controller.enqueue(chunk)
      },
      flush() {
        if (signal?.aborted) throw signal.reason ?? new DOMException('已取消', 'AbortError')
        if (extractedBytes !== entry.uncompressedSize || checksum !== entry.crc32) {
          throw new Error(`ZIP 内 ROM 校验失败：${entry.name}`)
        }
      },
    })
    return new Response(stream.pipeThrough(verify), {
      headers: { 'Content-Type': 'application/octet-stream' },
    }).blob()
  }
  const blob = await extractZipEntryFromBlob(archive, entry, collectVerifiedRom, romLimit)
  if (signal?.aborted) throw new DOMException('已取消', 'AbortError')
  assertNotHtml(await blob.slice(0, Math.min(256, blob.size)).arrayBuffer())
  await validate?.(blob)
  // 无 ETag 且没指定手工 v 时不缓存：远端同名覆盖后无法判断旧数据是否过期。
  if (cacheKey) void romCachePutBlob(cacheKey, blob).catch(() => {})
  return { name: ref.name, blob, bytes: blob.size, fromCache: false }
}
