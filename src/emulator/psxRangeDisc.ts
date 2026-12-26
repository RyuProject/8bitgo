import { isPsxM3uUrl, parsePsxM3u, PSX_M3U_MAX_BYTES } from './psxM3u'
import { openPsxStreamBroker, type PsxStreamBroker } from './psxStreamBroker'

/** Beetle PSX 直接读 CHD：只有对象版本被 R2 锁住时，跨请求拼接才不会混入另一版镜像。 */
export const PSX_RANGE_BYTES = 2 * 1024 * 1024
const MAX_CHD_BYTES = 1024 * 1024 * 1024
const MAX_CACHED_BLOCKS = 32
const MAX_M3U_BYTES = PSX_M3U_MAX_BYTES
const MAX_CORE_READ_BYTES = 16 * 1024 * 1024
const PSX_PROBE_BYTES = 4096
const CHD_MAGIC = 'MComprHD'

export interface PsxRangeFs {
  writeFile(path: string, bytes: Uint8Array): void
  lookupPath(path: string): { node: {
    usedBytes: number
    stream_ops: {
      read?: (stream: unknown, buffer: Uint8Array, offset: number, length: number, position: number) => number
    }
  } }
}

export interface PsxRangeDisc {
  readonly multiDisc: false
  readonly url: string
  readonly name: string
  readonly size: number
  /** 加载条只计算开局必需的首尾分片，不把尚未需要的整张盘伪报为已下载。 */
  readonly startupBytes: number
  /** CHD 头的前 32 字节（含压缩器清单）；开局前据此挑核心，见 psxChd.ts 的 psxChdCoreForCodecs。 */
  readonly head: Uint8Array
  readonly heads: readonly Uint8Array[]
  install(fs: PsxRangeFs, xhrFactory: typeof XMLHttpRequest): void
  warm(): Promise<void>
  warmDirectory(): Promise<void>
  activate(): void
  standby(): void
  suspend(): void
  dispose(): void
}

/** 单盘与 M3U 共用的流式媒体契约，安装时由一个 EmulatorJS 下载钩子挂入虚拟文件系统。 */
export interface PsxRangeMedia {
  readonly multiDisc: boolean
  /** M3U 里的盘序与文件名，供站内换盘菜单显示。 */
  readonly discLabels?: readonly string[]
  readonly url: string
  readonly name: string
  readonly size: number
  readonly startupBytes: number
  readonly head: Uint8Array
  readonly heads: readonly Uint8Array[]
  install(fs: PsxRangeFs, xhrFactory: typeof XMLHttpRequest): void
  selectDisc?(index: number): void
  dispose(): void
}

function rangeVersion(url: string, extension: 'chd' | 'm3u' = 'chd'): string | null {
  try {
    const parsed = new URL(url, typeof window === 'undefined' ? 'https://8bitgo.com/' : window.location.href)
    const version = parsed.searchParams.get('romv')
    return /^https?:$/.test(parsed.protocol) && new RegExp(`\\.${extension}$`, 'i').test(parsed.pathname) &&
      version && /^[a-f\d]{32}(?:-\d+)?$/i.test(version) ? version : null
  } catch {
    return null
  }
}

export function canStreamPsxChd(platform: string, url: string): boolean {
  return platform === 'psx' && rangeVersion(url) !== null
}

export function canStreamPsxM3u(platform: string, url: string): boolean {
  return platform === 'psx' && isPsxM3uUrl(url) && rangeVersion(url, 'm3u') !== null
}

function contentRange(value: string | null): { start: number; end: number; total: number } | null {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(value?.trim() || '')
  if (!match) return null
  const [start, end, total] = match.slice(1).map(Number)
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && Number.isSafeInteger(total) &&
    start <= end && end < total ? { start, end, total } : null
}

function assertRange(response: { status: number; range: string | null; etag: string | null; encoding: string | null },
  start: number, end: number, total: number | null, version: string): number {
  const parsed = contentRange(response.range)
  if (response.status !== 206 || !parsed || parsed.start !== start || parsed.end !== end ||
      parsed.total <= 0 || parsed.total > MAX_CHD_BYTES || (total !== null && parsed.total !== total)) {
    throw new Error('PS1 CHD 服务器没有返回正确的 Range 区间')
  }
  // 没有可核对的 ETag 就不拼盘：URL 上写 romv 并不能证明第三方源真按版本锁定内容。
  // 弱 ETag 只保证语义等价，不保证每个字节不变；跨请求拼 CHD 必须逐片核对强版本。
  if (response.etag !== `"${version}"`) {
    throw new Error('PS1 CHD 在读取期间已换版')
  }
  if (response.encoding && response.encoding.toLowerCase() !== 'identity') {
    throw new Error('PS1 CHD Range 响应不能压缩传输')
  }
  return parsed.total
}

/** 固定版本分片断流后从已收字节续传，避免弱网反复下载同一块。 */
async function fetchBlockWithTransientRetry(url: string, version: string | null, start: number, end: number, total: number | null,
  signal: AbortSignal, fetcher: typeof fetch, priority: RequestPriority = 'auto'): Promise<{ bytes: Uint8Array; total: number; version: string }> {
  const bytes = new Uint8Array(end - start + 1)
  let received = 0
  let size = total
  let resolvedVersion = version
  for (let attempt = 0; attempt < 3; attempt++) {
    const controller = new AbortController()
    const abort = () => controller.abort()
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) controller.abort()
    let timer: ReturnType<typeof setTimeout> | undefined
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    const idle = () => {
      clearTimeout(timer)
      timer = setTimeout(abort, 20_000)
    }
    try {
      idle()
      const from = start + received
      // romv 已固定版本，省去跨域条件请求；响应仍逐段核对强 ETag。
      const response = await fetcher(url, { headers: { Range: `bytes=${from}-${end}` }, signal: controller.signal, priority,
        ...(version === null ? { cache: 'no-store' as const } : {}) })
      try {
        // 首次探盘直接从 4 KiB 响应取得强 ETag，后续续传必须绑定同一版本。
        if (!resolvedVersion) {
          const tag = response.headers.get('ETag') || ''
          const match = /^"([a-f\d]{32}(?:-\d+)?)"$/i.exec(tag)
          if (!match) throw new Error('PS1 光盘缺少可验证的强 ETag')
          resolvedVersion = match[1]
        }
        size = assertRange({
          status: response.status, range: response.headers.get('Content-Range'),
          etag: response.headers.get('ETag'), encoding: response.headers.get('Content-Encoding'),
        }, from, end, size, resolvedVersion)
      } catch (error) {
        await response.body?.cancel().catch(() => {})
        throw error
      }
      const declared = response.headers.get('Content-Length')
      if (declared !== null && Number(declared) !== end - from + 1) {
        await response.body?.cancel().catch(() => {})
        throw new Error('PS1 CHD Range 区间长度不符')
      }
      if (!response.body) throw new Error('PS1 CHD Range 响应没有可读取的数据')
      reader = response.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (received + value.byteLength > bytes.length) throw new Error('PS1 CHD Range 响应超过请求长度')
        bytes.set(value, received)
        received += value.byteLength
        idle()
      }
      if (received !== bytes.length) throw new TypeError('PS1 CHD Range 区间长度不符')
      return { bytes, total: size, version: resolvedVersion }
    } catch (error) {
      if (reader) await reader.cancel().catch(() => {})
      if (signal.aborted || attempt === 2 || received === bytes.length ||
          (!(error instanceof TypeError) && !controller.signal.aborted)) throw error
    } finally {
      clearTimeout(timer)
      reader?.releaseLock()
      signal.removeEventListener('abort', abort)
    }
  }
  throw new Error('PS1 CHD Range 读取失败')
}

/** 不满足 Range / CORS / CHD 格式时抛错，由调用方回退到现有完整下载路径。 */
export async function preparePsxRangeDisc(url: string, name: string, signal: AbortSignal,
  fetcher: typeof fetch = fetch, onFatal?: (message: string) => void,
  options: { includeTail?: boolean; prefetch?: boolean; headOnly?: boolean; initial?: { bytes: Uint8Array; total: number }; maxCachedBlocks?: number; onRead?: () => void } = {}): Promise<PsxRangeDisc> {
  const version = rangeVersion(url)
  if (!version) throw new Error('PS1 CHD 缺少固定对象版本')
  const controller = new AbortController()
  const abort = () => controller.abort()
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) controller.abort()
  const cache = new Map<number, Uint8Array>()
  const loading = new Map<number, AbortController>()
  let broker: PsxStreamBroker | undefined
  let brokerStarted = false
  let brokerGeneration = 0
  let brokerOpening: AbortController | undefined
  let brokerRetryAt = 0
  let warming: AbortController | undefined
  let directoryTask: Promise<void> | undefined
  let directoryRequest: AbortController | undefined
  const tailReserved = options.includeTail !== false
  let lastReadIndex = 0
  const recentReads = new Set<number>()
  const prefixes = new Map<number, Uint8Array>()
  let snapshotIndex = -1
  let directoryIndex = -1
  let active = options.prefetch !== false
  controller.signal.addEventListener('abort', () => { broker?.dispose(); broker = undefined }, { once: true })
  let size = 0
  let failed = false
  const maxCachedBlocks = Math.max(2, Math.min(MAX_CACHED_BLOCKS, Math.floor(options.maxCachedBlocks ?? MAX_CACHED_BLOCKS)))
  const checkAlive = () => {
    if (controller.signal.aborted || failed) throw new Error('PS1 CHD Range 会话已结束')
  }
  try {
    // 首片同时验证 CHD 魔数、版本和内容长度；禁止用 200 整包冒充一次区间请求。
    const firstBytes = options.headOnly ? PSX_PROBE_BYTES : PSX_RANGE_BYTES
    const first = options.initial ?? await fetchBlockWithTransientRetry(url, version, 0, firstBytes - 1, null, controller.signal, fetcher)
    size = first.total
    if (size < PSX_RANGE_BYTES || String.fromCharCode(...first.bytes.subarray(0, 8)) !== CHD_MAGIC ||
        new DataView(first.bytes.buffer, first.bytes.byteOffset, first.bytes.byteLength).getUint32(12) !== 5) {
      throw new Error('PS1 镜像不是受支持的 CHD v5')
    }
    if (options.headOnly) prefixes.set(0, first.bytes)
    else cache.set(0, first.bytes)
    const lastIndex = Math.floor((size - 1) / PSX_RANGE_BYTES)
    const startBroker = async (index = 0) => {
      if (brokerStarted) return
      brokerStarted = true
      const generation = brokerGeneration
      const opening = new AbortController()
      brokerOpening = opening
      const abort = () => opening.abort()
      controller.signal.addEventListener('abort', abort, { once: true })
      const value = await openPsxStreamBroker(url, version, size, true, opening.signal, !active)
      controller.signal.removeEventListener('abort', abort)
      if (brokerOpening === opening) brokerOpening = undefined
      if (controller.signal.aborted || generation !== brokerGeneration) { value?.dispose(); return }
      broker = value
      if (active) broker?.activate()
      try {
        // 小盘头仅用于识别格式；完整首块按边缘缓存边界在后台下载。
        if (options.headOnly && index === 0 && !cache.has(0)) broker?.prime(0, prefixes.get(0))
        broker?.ahead(index, tailReserved ? lastIndex : undefined)
      }
      catch { broker?.dispose(); broker = undefined }
    }
    const tail = lastIndex > 0 && options.includeTail !== false
      ? fetchBlockWithTransientRetry(url, version, lastIndex * PSX_RANGE_BYTES, size - 1, size, controller.signal, fetcher)
        .then(last => { cache.set(lastIndex, last.bytes) })
      : Promise.resolve()
    // 多盘组的后续光盘等实际读取时再创建线程，避免八盘同时占用共享内存。
    await Promise.all([options.prefetch !== false ? startBroker() : Promise.resolve(), tail])
    checkAlive()

    const remember = (index: number, bytes: Uint8Array) => {
      prefixes.delete(index)
      cache.delete(index)
      cache.set(index, bytes)
      while (cache.size > maxCachedBlocks) {
        const victim = [...cache.keys()].find(key => key !== 0 && key !== lastIndex && key !== directoryIndex)
          ?? [...cache.keys()].find(key => key !== 0 && key !== lastIndex)
        if (victim === undefined) break
        cache.delete(victim)
      }
    }
    const retainSnapshot = (index: number) => {
      if (!broker || index < 0 || cache.has(index)) return
      const bytes = broker.snapshot(index, prefixes.get(index)?.length ?? 0)
      if (!bytes) return
      if (bytes.length === Math.min(PSX_RANGE_BYTES, size - index * PSX_RANGE_BYTES)) remember(index, bytes)
      else if (bytes.length > (prefixes.get(index)?.length ?? 0)) {
        prefixes.delete(index)
        prefixes.set(index, bytes)
        while (prefixes.size > 3) prefixes.delete(prefixes.keys().next().value!)
      }
    }
    const background = (index: number) => {
      if (broker || index < 0 || index > lastIndex || cache.has(index) || loading.has(index) || loading.size >= 3 ||
          controller.signal.aborted || failed) return
      const prefetch = new AbortController()
      const abortPrefetch = () => prefetch.abort()
      controller.signal.addEventListener('abort', abortPrefetch, { once: true })
      loading.set(index, prefetch)
      const start = index * PSX_RANGE_BYTES
      void fetchBlockWithTransientRetry(url, version, start, Math.min(size - 1, start + PSX_RANGE_BYTES - 1), size,
        prefetch.signal, fetcher, active ? 'auto' : 'low').then(({ bytes }) => {
        if (!controller.signal.aborted && !prefetch.signal.aborted) remember(index, bytes)
      }).catch(() => { /* 弱网预读失败不拦开局，真正用到时同步请求会重试。 */ })
        .finally(() => {
          controller.signal.removeEventListener('abort', abortPrefetch)
          if (loading.get(index) === prefetch) loading.delete(index)
        })
    }
    const warmDirectory = (): Promise<void> => {
      if (directoryTask) return directoryTask
      if (controller.signal.aborted || failed) return Promise.resolve()
      // CHD 的映射表可能位于盘尾之前，按头部偏移读取，并限制异常盘的预热范围。
      const header = new DataView(first.bytes.buffer, first.bytes.byteOffset, first.bytes.byteLength)
      const mapOffset = Number(header.getBigUint64(40))
      if (!Number.isSafeInteger(mapOffset) || mapOffset < 124 || mapOffset >= size) return Promise.resolve()
      const request = new AbortController()
      directoryRequest = request
      const abort = () => request.abort()
      controller.signal.addEventListener('abort', abort, { once: true })
      directoryIndex = Math.floor(mapOffset / PSX_RANGE_BYTES)
      const loadMapBlock = async (index: number, requiredBytes = PSX_RANGE_BYTES) => {
        const cached = cache.get(index)
        if (cached) return cached
        if (index === 0 && requiredBytes <= first.bytes.length) return first.bytes
        const { bytes } = await fetchBlockWithTransientRetry(url, version, index * PSX_RANGE_BYTES,
          Math.min(size - 1, (index + 1) * PSX_RANGE_BYTES - 1), size, request.signal, fetcher, 'low')
        if (!request.signal.aborted) remember(index, bytes)
        return bytes
      }
      directoryTask = (async () => {
        const index = Math.floor(mapOffset / PSX_RANGE_BYTES)
        const within = mapOffset - index * PSX_RANGE_BYTES
        const firstBlock = await loadMapBlock(index, within + 4)
        // 表头跨块时只预热起点，实际读取仍遵循核心请求。
        if (within + 4 > firstBlock.length) return
        const compressed = first.bytes.subarray(16, 32).some(byte => byte !== 0)
        let mapLength: number
        if (compressed) {
          mapLength = 16 + new DataView(firstBlock.buffer, firstBlock.byteOffset, firstBlock.byteLength).getUint32(within)
        } else {
          // 未压缩 CHD 的映射表没有压缩表头，每个 hunk 对应四字节条目。
          const logicalBytes = Number(header.getBigUint64(32))
          const hunkBytes = header.getUint32(56)
          if (!Number.isSafeInteger(logicalBytes) || !hunkBytes) return
          mapLength = Math.ceil(logicalBytes / hunkBytes) * 4
        }
        if (!Number.isSafeInteger(mapLength) || mapLength <= 0 || mapLength > 8 * 1024 * 1024 || mapOffset + mapLength > size) return
        const end = Math.floor((mapOffset + mapLength - 1) / PSX_RANGE_BYTES)
        for (let n = index + 1; n <= end && !request.signal.aborted; n++) await loadMapBlock(n)
        // 有些 CHD 把轨道信息放在盘首以外，沿元数据链提前读取它们所在的块。
        let metadata = Number(header.getBigUint64(48))
        const visited = new Set<number>()
        const metadataBlocks = new Set<number>()
        const loadMetadataBlock = async (index: number, requiredBytes = PSX_RANGE_BYTES) => {
          if (!metadataBlocks.has(index) && metadataBlocks.size >= 4) throw new Error('元数据预热达到上限')
          metadataBlocks.add(index)
          return loadMapBlock(index, requiredBytes)
        }
        for (let n = 0; n < 32 && Number.isSafeInteger(metadata) && metadata >= 124 &&
          metadata + 16 <= size && !visited.has(metadata) && !request.signal.aborted; n++) {
          visited.add(metadata)
          const block = Math.floor(metadata / PSX_RANGE_BYTES)
          const offset = metadata - block * PSX_RANGE_BYTES
          const firstPart = await loadMetadataBlock(block, offset + 16)
          let entry: Uint8Array
          if (offset + 16 <= firstPart.length) entry = firstPart.subarray(offset, offset + 16)
          else {
            const secondPart = await loadMetadataBlock(block + 1)
            entry = new Uint8Array(16)
            const count = firstPart.length - offset
            entry.set(firstPart.subarray(offset))
            entry.set(secondPart.subarray(0, 16 - count), count)
          }
          const entryView = new DataView(entry.buffer, entry.byteOffset, entry.byteLength)
          const length = entryView.getUint32(4) & 0x00ffffff
          if (metadata + 16 + length > size) return
          if (offset + 16 + length > firstPart.length && firstPart.length < PSX_RANGE_BYTES) {
            await loadMetadataBlock(block)
          }
          const lastBlock = Math.floor((metadata + 15 + length) / PSX_RANGE_BYTES)
          for (let b = block + 1; b <= lastBlock && !request.signal.aborted; b++) await loadMetadataBlock(b)
          metadata = Number(entryView.getBigUint64(8))
        }
      })().catch(() => {}).finally(() => {
        controller.signal.removeEventListener('abort', abort)
        if (directoryRequest === request) { directoryRequest = undefined; directoryTask = undefined }
      })
      return directoryTask
    }
    // 趁核心与 BIOS 还在下载，先把顺序开局常读的几块铺好。
    if (options.prefetch !== false) {
      if (options.headOnly) background(0)
      background(1)
      background(2)
      background(3)
    }

    return {
      multiDisc: false, url, name, size,
      head: first.bytes.slice(0, 32),
      heads: [first.bytes.slice(0, 32)],
      startupBytes: firstBytes + (lastIndex > 0 && options.includeTail !== false ? size - lastIndex * PSX_RANGE_BYTES : 0),
      install(fs, xhrFactory) {
        checkAlive()
        const path = `/${name.split('/').pop()}`
        fs.writeFile(path, new Uint8Array(0))
        const node = fs.lookupPath(path).node
        if (!node?.stream_ops) throw new Error('PS1 核心的虚拟文件系统不支持按需读盘')
        node.usedBytes = size

        const synchronousBlock = (index: number): Uint8Array => {
          const cached = cache.get(index)
          if (cached) { remember(index, cached); return cached }
          // 保留进行中的预读直到同步请求结束，允许浏览器复用同范围的网络缓存。
          const pending = loading.get(index)
          const blockStart = index * PSX_RANGE_BYTES
          const prefix = prefixes.get(index)
          const start = blockStart + (prefix?.length ?? 0)
          const end = Math.min(size - 1, blockStart + PSX_RANGE_BYTES - 1)
          let lastError: unknown
          try {
            for (let attempt = 0; attempt < 2; attempt++) {
              checkAlive()
              try {
                // 兼容无法使用共享缓冲区的浏览器，沿用外层页面的 XHR 读取跨域光盘。
                const xhr = new xhrFactory()
                xhr.open('GET', url, false)
                // 浏览器主线程禁止同步 XHR 的 arraybuffer；单字节文本映射仍能保留原始 CHD 字节。
                xhr.overrideMimeType('text/plain; charset=x-user-defined')
                xhr.setRequestHeader('Range', `bytes=${start}-${end}`)
                // 响应仍核对强 ETag；省去条件头可复用已预读的浏览器缓存。
                xhr.send()
                assertRange({
                  status: xhr.status,
                  range: xhr.getResponseHeader('Content-Range'),
                  etag: xhr.getResponseHeader('ETag'),
                  encoding: xhr.getResponseHeader('Content-Encoding'),
                }, start, end, size, version)
                const raw = xhr.responseText
                if (raw.length !== end - start + 1) throw new Error('PS1 CHD Range 区间长度不符')
                const bytes = new Uint8Array(end - blockStart + 1)
                if (prefix) bytes.set(prefix)
                for (let i = 0; i < raw.length; i++) bytes[(prefix?.length ?? 0) + i] = raw.charCodeAt(i) & 255
                remember(index, bytes)
                return bytes
              } catch (error) { lastError = error }
            }
            failed = true
            controller.abort()
            const message = `PS1 CHD 读盘失败：${lastError instanceof Error ? lastError.message : String(lastError)}`
            // 核心可能吞掉虚拟文件系统异常；独立上报才能在运行中断网时给玩家可见的错误。
            queueMicrotask(() => onFatal?.(message))
            throw new Error(message)
          } finally {
            pending?.abort()
            if (loading.get(index) === pending) loading.delete(index)
          }
        }

        // MEMFS 的文件 stream_ops 是共享表；原地改 read 会让 BIOS/存档也读成 CHD 数据。
        node.stream_ops = { ...node.stream_ops, read: (_stream, buffer, offset, length, position) => {
          checkAlive()
          if (!Number.isSafeInteger(position) || position < 0 || !Number.isSafeInteger(length) || length < 0 ||
              length > MAX_CORE_READ_BYTES || !Number.isSafeInteger(offset) || offset < 0 || offset + length > buffer.length) {
            throw new Error('PS1 核心请求了异常大的 CHD 读盘范围；请检查整盘预缓存是否已关闭')
          }
          // 活跃盘无需每次跨 JS/WASM 查询盘号；仅在其他盘被读取时核对原生盘号。
          if (!active && length && position < size) options.onRead?.()
          let done = 0
          const wanted = Math.min(length, size - position)
          while (done < wanted) {
            const at = position + done
            const index = Math.floor(at / PSX_RANGE_BYTES)
            // 前向预读会复用槽位，先保存离开的热块以便切回时复用。
            if (active && options.onRead && snapshotIndex !== index) {
              retainSnapshot(snapshotIndex)
              snapshotIndex = index
            }
            if (active && (recentReads.size === 0 || lastReadIndex !== index)) {
              recentReads.delete(index)
              recentReads.add(index)
              if (recentReads.size > 3) recentReads.delete(recentReads.values().next().value!)
            }
            if (active) lastReadIndex = index
            if (active && !brokerStarted && Date.now() >= brokerRetryAt && !cache.has(index)) {
              void startBroker(index).catch(() => {})
            }
            const inBlock = at - index * PSX_RANGE_BYTES
            const count = Math.min(wanted - done, PSX_RANGE_BYTES - inBlock, size - at)
            if (count <= 0) throw new Error('PS1 CHD 分片索引越界')
            let copied = false
            const cached = cache.get(index)
            if (cached) {
              remember(index, cached)
              buffer.set(cached.subarray(inBlock, inBlock + count), offset + done)
              copied = true
            } else if (prefixes.get(index) && inBlock + count <= prefixes.get(index)!.length) {
              buffer.set(prefixes.get(index)!.subarray(inBlock, inBlock + count), offset + done)
              copied = true
            } else if (broker) {
              try {
                const complete = broker.completed(index, false)
                if (complete) {
                  buffer.set(complete.subarray(inBlock, inBlock + count), offset + done)
                  copied = true
                }
                // 核心通常只读几个扇区，已到达的前缀无需等整块下载完成。
                if (!copied) {
                  const prefix = prefixes.get(index)
                  if (prefix) broker.prime(index, prefix)
                  broker.read(index, inBlock, buffer, offset + done, count)
                  copied = true
                }
              } catch {
                // 线程故障时先保留已到达的字节，兼容路径只补剩余部分。
                retainSnapshot(index)
                broker.dispose()
                broker = undefined
                brokerStarted = false
                brokerGeneration++
                brokerRetryAt = Date.now() + 5000
              }
            }
            if (!copied) {
              const bytes = synchronousBlock(index)
              buffer.set(bytes.subarray(inBlock, inBlock + count), offset + done)
            }
            done += count
            try { broker?.ahead(index, tailReserved ? lastIndex : undefined) } catch { broker?.dispose(); broker = undefined }
            // 核心可能扫描未选中的盘，不能让这些探测抢当前盘的网络带宽。
            if (active) {
              background(index + 1)
              background(index + 2)
            }
          }
          return done
        } }
      },
      async warm() {
        if (warming || controller.signal.aborted || failed) return
        const request = new AbortController()
        const generation = brokerGeneration
        warming = request
        const abort = () => request.abort()
        controller.signal.addEventListener('abort', abort, { once: true })
        const directory = warmDirectory()
        try {
          await startBroker(lastReadIndex)
          // 后续盘开局只读了小段头部，后台补齐对齐的首块供边缘缓存复用。
          if (!request.signal.aborted && lastReadIndex === 0 && prefixes.has(0) && !cache.has(0)) {
            if (broker) broker.prime(0)
            else background(0)
          }
          // 切回旧盘时当前位置可能尚未下载，先把该块加入线程队列。
          if (!request.signal.aborted && generation === brokerGeneration && !cache.has(lastReadIndex)) {
            try { broker?.prime(lastReadIndex) } catch { broker?.dispose(); broker = undefined }
          }
          if (!request.signal.aborted && generation === brokerGeneration && !broker) {
            background(lastReadIndex)
            background(lastReadIndex + 1)
            background(lastReadIndex + 2)
            background(lastReadIndex + 3)
          }
          await directory
        } finally {
          controller.signal.removeEventListener('abort', abort)
          if (warming === request) warming = undefined
        }
      },
      warmDirectory,
      activate() {
        active = true
        broker?.activate()
        const prefix = prefixes.get(lastReadIndex)
        if (prefix) {
          try { broker?.prime(lastReadIndex, prefix) } catch { broker?.dispose(); broker = undefined }
        }
        try { broker?.ahead(lastReadIndex, tailReserved ? lastIndex : undefined) } catch { broker?.dispose(); broker = undefined }
      },
      standby() {
        active = false
        broker?.standby(lastReadIndex)
        // 兼容模式也取消远端预读，给新盘的读取留出带宽。
        for (const [index, request] of loading) {
          if (index > lastReadIndex + 1 || index < lastReadIndex) {
            request.abort()
            loading.delete(index)
          }
        }
      },
      suspend() {
        // 保留上一盘已到达的热块，玩家切回时不必重新下载刚读过的数据。
        if (broker) {
          for (const index of new Set([...recentReads, lastReadIndex + 1, lastReadIndex + 2])) {
            retainSnapshot(index)
          }
        }
        snapshotIndex = -1
        // 释放上一盘的线程与共享内存，避免多盘长期占用缓冲区。
        brokerGeneration++
        brokerOpening?.abort()
        brokerOpening = undefined
        active = false
        warming?.abort()
        warming = undefined
        directoryRequest?.abort()
        directoryRequest = undefined
        directoryTask = undefined
        broker?.dispose()
        broker = undefined
        brokerStarted = false
        for (const request of loading.values()) request.abort()
        loading.clear()
      },
      dispose() {
        failed = true
        brokerOpening?.abort()
        warming?.abort()
        controller.abort()
        broker?.dispose()
        broker = undefined
        cache.clear()
        prefixes.clear()
        signal.removeEventListener('abort', abort)
      },
    }
  } catch (error) {
    broker?.dispose()
    controller.abort()
    signal.removeEventListener('abort', abort)
    throw error
  }
}

function manifestVersion(url: string): string {
  const version = rangeVersion(url, 'm3u')
  if (!version) throw new Error('PS1 多盘清单缺少固定对象版本；请从已绑定的 R2 ROM 地址启动')
  return version
}

async function boundedManifestText(response: Response, version: string): Promise<{ text: string; bytes: number }> {
  if (response.status !== 200) throw new Error(`PS1 多盘清单读取失败（HTTP ${response.status}）`)
  if (response.headers.get('ETag') !== `"${version}"`) throw new Error('PS1 多盘清单在读取期间已换版')
  const encoding = response.headers.get('Content-Encoding')
  if (encoding && encoding.toLowerCase() !== 'identity') throw new Error('PS1 多盘清单不能压缩传输')
  if (/text\/html|application\/(?:json|problem\+json)/i.test(response.headers.get('Content-Type') || '')) {
    throw new Error('PS1 多盘地址返回了网页或错误信息，不是 M3U 清单')
  }
  const declared = Number(response.headers.get('Content-Length'))
  if (Number.isFinite(declared) && declared > MAX_M3U_BYTES) {
    await response.body?.cancel().catch(() => {})
    throw new Error('PS1 多盘清单超过 16KB 上限')
  }
  if (!response.body) throw new Error('PS1 多盘清单没有可读取的数据')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_M3U_BYTES) throw new Error('PS1 多盘清单超过 16KB 上限')
      chunks.push(value)
    }
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
  }
  if (Number.isFinite(declared) && declared > 0 && total !== declared) throw new Error('PS1 多盘清单长度不符')
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
  try { return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), bytes: total } }
  catch { throw new Error('PS1 多盘清单不是有效的 UTF-8 文本') }
}

async function probeDiscObject(url: string, signal: AbortSignal, fetcher: typeof fetch): Promise<{
  url: string; size: number; initial: { bytes: Uint8Array; total: number }
}> {
  // 一次小 Range 同时取得版本、大小与 CHD 头，省去逐盘 HEAD 和重复下载。
  const first = await fetchBlockWithTransientRetry(url, null, 0, PSX_PROBE_BYTES - 1, null, signal, fetcher)
  const parsed = new URL(url)
  parsed.searchParams.set('romv', first.version)
  return { url: parsed.href, size: first.total, initial: first }
}

/**
 * 下载并验证小型 M3U，然后逐盘读取 CHD 开头，在后台准备当前盘及下一盘的热区。
 * M3U 只允许同目录 CHD，逐盘绑定强 ETag，切盘不会读到上传了一半的新旧混合镜像。
 */
export async function preparePsxRangePlaylist(url: string, signal: AbortSignal,
  fetcher: typeof fetch = fetch, onFatal?: (message: string) => void,
  currentDisc?: () => number | undefined): Promise<PsxRangeMedia> {
  const version = manifestVersion(url)
  const controller = new AbortController()
  const abort = () => controller.abort()
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) controller.abort()
  const discs: PsxRangeDisc[] = []
  try {
    const response = await fetcher(url, { headers: { 'If-Match': `"${version}"` }, cache: 'no-store', signal: controller.signal })
    const manifest = await boundedManifestText(response, version)
    const entries = parsePsxM3u(manifest.text)
    const manifestUrl = new URL(url)
    const directory = manifestUrl.pathname.slice(0, manifestUrl.pathname.lastIndexOf('/') + 1)
    const maxPerDisc = Math.max(2, Math.floor(MAX_CACHED_BLOCKS / entries.length))
    let startupBytes = manifest.bytes
    let totalSize = 0
    let activeDisc = 0
    let warmTimer: ReturnType<typeof setTimeout> | undefined
    const scheduleNextDisc = () => {
      clearTimeout(warmTimer)
      const next = activeDisc + 1
      if (next >= entries.length || controller.signal.aborted) return
      // 当前盘先稳定运行，再在后台准备下一盘，避免开局同时抢占带宽。
      warmTimer = setTimeout(() => { void discs[next]?.warm().catch(() => {}) }, 1500)
    }
    const selectDisc = (index: number) => {
      if (!Number.isInteger(index) || index < 0 || index >= entries.length || index === activeDisc) return
      clearTimeout(warmTimer)
      // 保留刚退出的盘以便立即切回，跳盘时回收其余线程。
      for (let n = 0; n < discs.length; n++) {
        if (n === activeDisc) discs[n]?.standby()
        else if (n !== index && n !== index + 1) discs[n]?.suspend()
      }
      activeDisc = index
      discs[index]?.activate()
      void discs[index]?.warm().catch(() => {})
      scheduleNextDisc()
    }
    // 最多并发两张盘的头部探测，避免 8 盘组开局时占满连接和瞬时内存。
    let cursor = 0
    const prepareWorker = async () => {
      while (cursor < entries.length) {
        const index = cursor++
        const entry = entries[index]
        const discUrl = new URL(entry.filename, manifestUrl)
        let resolvedName = ''
        try { resolvedName = decodeURIComponent(discUrl.pathname.slice(directory.length)) } catch { /* 下面按路径不匹配拒绝 */ }
        if (discUrl.origin !== manifestUrl.origin || !discUrl.pathname.startsWith(directory) || resolvedName !== entry.filename) {
          throw new Error('PS1 多盘清单中的光盘必须和清单位于同一目录')
        }
        const probed = await probeDiscObject(discUrl.href, controller.signal, fetcher)
        const disc = await preparePsxRangeDisc(probed.url, entry.filename, controller.signal, fetcher, onFatal, {
          includeTail: false,
          prefetch: index === 0,
          headOnly: true,
          initial: probed.initial,
          maxCachedBlocks: maxPerDisc,
          // 核心初始化时也会探测其他盘的文件，只有当前盘号确认变化才调整预热。
          onRead: () => { if (currentDisc?.() === index) selectDisc(index) },
        })
        if (controller.signal.aborted) { disc.dispose(); return }
        if (disc.size !== probed.size) {
          disc.dispose()
          throw new Error(`PS1 光盘 ${entry.filename} 在探测期间大小发生变化`)
        }
        discs[index] = disc
        startupBytes += disc.startupBytes
        totalSize += disc.size
      }
    }
    await Promise.all(Array.from({ length: Math.min(2, entries.length) }, () => prepareWorker()))
    const name = manifestUrl.pathname.slice(manifestUrl.pathname.lastIndexOf('/') + 1)
    let decodedName = name
    try { decodedName = decodeURIComponent(name) } catch { /* 后面的安全检查会拒绝不合法路径 */ }
    if (!/^[^\\/:?#|\u0000-\u001f\u007f]{1,156}\.m3u$/i.test(decodedName)) {
      throw new Error('PS1 多盘清单文件名无效')
    }
    const encoder = new TextEncoder()
    const playlistBytes = encoder.encode(manifest.text.replace(/^\uFEFF/, ''))
    // 第一盘的映射表也可能位于盘尾之前，启动后以低优先级补齐。
    void discs[0]?.warm().catch(() => {})
    scheduleNextDisc()
    return {
      multiDisc: true, url, name: decodedName, size: totalSize, startupBytes,
      discLabels: entries.map((entry) => entry.filename.replace(/\.chd$/i, '').replace(/^Disc \d+\s*-\s*/i, '') || entry.label),
      head: discs[0].head,
      heads: discs.map(disc => disc.head),
      install(fs, xhrFactory) {
        for (const disc of discs) disc.install(fs, xhrFactory)
        fs.writeFile(`/${decodedName}`, playlistBytes)
      },
      selectDisc,
      dispose() {
        clearTimeout(warmTimer)
        for (const disc of discs) disc.dispose()
        controller.abort()
        signal.removeEventListener('abort', abort)
      },
    }
  } catch (error) {
    controller.abort()
    signal.removeEventListener('abort', abort)
    for (const disc of discs) disc?.dispose()
    throw error
  }
}
