/**
 * 在管理员的浏览器里把 PSP ISO 转成 CHD。
 *
 * 以前 ISO 要先整份传到 R2，服务器下载、用 4 个核压缩，再把成品传回 R2；大镜像三趟网络加一次慢压缩。
 * 本机转完只需上传一次成品。参数与服务器的 chdman 相同：createdvd、2048 字节 hunk、zstd。
 *
 * 内存：原文按 4MB 切片流过各个 Worker，成品直接写进浏览器私有磁盘（OPFS），不在 JS 堆里攒整份文件。
 */
import { CHD_HUNK_BYTES, ChdHunks } from '@/lib/chdWriter'
import type { PspChdRequest } from '@/workers/pspChdWorker'
import { fingerprintRomUploadFile } from './romFingerprint'

const DIRECTORY = '8bitgo-psp-chd'
/** 换压缩方式时加一，旧成品就不会被当成可以复用 */
const FORMAT = 1
const CHUNK_BYTES = 4 * 1024 * 1024
const CHUNK_HUNKS = CHUNK_BYTES / CHD_HUNK_BYTES
/** 上传失败的成品留一天，重选同一份 ISO 时直接接着传 */
const KEEP_MS = 24 * 60 * 60 * 1000

export interface PspChdProgress {
  phase: 'compress' | 'verify'
  /** 0～1，本阶段内 */
  ratio: number
}

export interface PspChdResult {
  file: File
  /** 直接用了上次转好、还没传完的成品 */
  reused: boolean
  /** 上传成功后调用，删掉浏览器里的临时文件 */
  release(): Promise<void>
}

/** 这台浏览器做不了本机转换的原因；null 表示可以。此时应退回服务器转换，而不是报错。 */
export async function pspChdUnavailable(file: File): Promise<string | null> {
  if (typeof WebAssembly === 'undefined' || typeof Worker === 'undefined') return '浏览器不支持后台压缩'
  if (!navigator.storage?.getDirectory) return '浏览器没有私有磁盘空间'
  if (!file.size || file.size % CHD_HUNK_BYTES) return 'ISO 大小不是 2048 字节的整数倍'
  try {
    await navigator.storage.getDirectory()
    const { quota = 0, usage = 0 } = await navigator.storage.estimate()
    // 成品最坏和原文一样大，另留一点给索引
    if (quota - usage < file.size * 1.02) return '浏览器可用空间不足'
  } catch {
    return '浏览器不允许使用私有磁盘空间（可能是无痕模式）'
  }
  return null
}

class Lane {
  private readonly worker = new Worker(new URL('../workers/pspChdWorker.ts', import.meta.url), { type: 'module' })
  private waiting: { resolve(value: never): void; reject(error: Error): void } | null = null
  private dead: Error | null = null

  constructor() {
    this.worker.onmessage = ({ data }) => {
      const waiting = this.waiting
      this.waiting = null
      if (data.error) waiting?.reject(new Error(data.error))
      else waiting?.resolve(data.result as never)
    }
    this.worker.onerror = (event) => this.stop(new Error(`本机转换线程出错：${event.message || '无法加载'}`))
  }

  /** 每条线路一次只有一个请求在途 */
  call<T>(request: PspChdRequest, transfer: Transferable[] = []): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.dead) return reject(this.dead)
      this.waiting = { resolve: resolve as (value: never) => void, reject }
      this.worker.postMessage(request, transfer)
    })
  }

  stop(reason: Error) {
    this.dead ??= reason
    this.worker.terminate()
    this.waiting?.reject(reason)
    this.waiting = null
  }
}

/** 多条线路并行处理，结果严格按顺序交出；领先太多就等一等，避免结果堆在内存里。 */
async function ordered<T>(
  lanes: Lane[],
  count: number,
  work: (lane: Lane, index: number) => Promise<T>,
  consume: (value: T, index: number) => Promise<void>,
) {
  const done = new Map<number, T>()
  const window = lanes.length * 2
  let next = 0
  let consumed = 0
  let wake: (() => void)[] = []
  const notify = () => { const all = wake; wake = []; all.forEach((fn) => fn()) }
  const changed = () => new Promise<void>((resolve) => wake.push(resolve))
  let failed = false
  const guard = async (task: () => Promise<void>) => {
    try { await task() } catch (error) { failed = true; notify(); throw error }
  }
  await Promise.all([
    ...lanes.map((lane) => guard(async () => {
      while (!failed && next < count) {
        if (next >= consumed + window) { await changed(); continue }
        const index = next++
        done.set(index, await work(lane, index))
        notify()
      }
    })),
    guard(async () => {
      while (!failed && consumed < count) {
        if (!done.has(consumed)) { await changed(); continue }
        const value = done.get(consumed)!
        done.delete(consumed)
        await consume(value, consumed)
        consumed++
        notify()
      }
    }),
  ])
}

async function directory(): Promise<FileSystemDirectoryHandle> {
  return (await navigator.storage.getDirectory()).getDirectoryHandle(DIRECTORY, { create: true })
}

async function removeStale(dir: FileSystemDirectoryHandle) {
  const entries = (dir as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries()
  for await (const [name, handle] of entries) {
    try {
      const file = await (handle as FileSystemFileHandle).getFile()
      if (Date.now() - file.lastModified > KEEP_MS) await dir.removeEntry(name)
    } catch { /* 另一个标签页正在用 */ }
  }
}

export async function convertPspIsoToChd(
  source: File,
  outputName: string,
  onProgress: (progress: PspChdProgress) => void,
  signal?: AbortSignal,
): Promise<PspChdResult> {
  signal?.throwIfAborted()
  const dir = await directory()
  await removeStale(dir)
  const fingerprint = await fingerprintRomUploadFile(source)
  // 摘要只抽样头 / 中 / 尾，同一游戏的汉化版可能大小和抽样都一样；再加修改时间才敢复用成品
  const id = fingerprint ? `${fingerprint}-${source.size}-${source.lastModified}-v${FORMAT}` : crypto.randomUUID()
  const name = `${id}.chd`
  // 完成标记单独一个文件：里面是成品大小，只在回读校验通过后才写
  const marker = `${id}.ok`

  const result = async (reused: boolean): Promise<PspChdResult> => {
    const stored = await (await dir.getFileHandle(name)).getFile()
    return {
      // 沿用 ISO 的修改时间，重传时上传账本才认得出是同一份文件
      file: new File([stored], outputName, { type: 'application/octet-stream', lastModified: source.lastModified }),
      reused,
      release: async () => {
        for (const entry of [marker, name]) await dir.removeEntry(entry).catch(() => {})
      },
    }
  }
  if (fingerprint) {
    try {
      const expected = Number(await (await (await dir.getFileHandle(marker)).getFile()).text())
      if (expected > 0 && (await (await dir.getFileHandle(name)).getFile()).size === expected) return await result(true)
    } catch { /* 没有可复用的成品 */ }
  }
  await dir.removeEntry(marker).catch(() => {})

  // 留一个核给页面和落盘线程；每条线路最多压着几片 4MB 数据，内存小的电脑少开几条
  const memory = (navigator as { deviceMemory?: number }).deviceMemory ?? 8
  const laneCount = Math.min(memory <= 4 ? 4 : 12, Math.max(1, (navigator.hardwareConcurrency || 4) - 1))
  const lanes = Array.from({ length: laneCount }, () => new Lane())
  const writer = new Lane()
  const all = [...lanes, writer]
  const stop = (reason: Error) => all.forEach((lane) => lane.stop(reason))
  const onAbort = () => stop(signal?.reason instanceof Error ? signal.reason : new DOMException('已取消转换', 'AbortError'))
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const hunkCount = source.size / CHD_HUNK_BYTES
    const chunkCount = Math.ceil(source.size / CHUNK_BYTES)
    const hunks = new ChdHunks(hunkCount)
    /** 每片原文的 SHA-256，回读校验用 */
    const digests: ArrayBuffer[] = []
    await writer.call({ op: 'open', directory: DIRECTORY, name })
    await ordered(
      lanes, chunkCount,
      (lane, i) => lane.call<{ raw: Uint8Array; packed: Uint8Array; lengths: Uint16Array; crcs: Uint16Array; hashes: Float64Array; digest: ArrayBuffer }>({
        op: 'compress', source: source.slice(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES),
      }),
      async ({ raw, packed, lengths, crcs, hashes, digest }, i) => {
        digests.push(digest)
        const body = hunks.add(packed, lengths, crcs, hashes)
        await writer.call({ op: 'append', raw, packed: body }, [raw.buffer as ArrayBuffer, packed.buffer as ArrayBuffer])
        onProgress({ phase: 'compress', ratio: (i + 1) / chunkCount })
      },
    )
    const { size } = await writer.call<{ size: number }>({
      op: 'finish', logicalBytes: source.size, hunks: { lengths: hunks.lengths, crcs: hunks.crcs, refs: hunks.refs },
    })

    // 从磁盘读回来解压一遍，每片都和原文的摘要对上才算数（相当于 chdman verify）
    const stored = await (await dir.getFileHandle(name)).getFile()
    if (stored.size !== size) throw new Error('CHD 成品大小不对，请重试')
    await ordered(
      lanes, chunkCount,
      (lane, i) => {
        const first = i * CHUNK_HUNKS
        const end = Math.min(first + CHUNK_HUNKS, hunkCount)
        const { start, end: stop, repeats } = hunks.layout(first, end)
        return lane.call({
          op: 'expand',
          source: stored.slice(start, stop),
          lengths: hunks.lengths.slice(first, end),
          repeats: repeats.map((repeat) => ({
            at: repeat.hunk - first, source: stored.slice(repeat.start, repeat.end), lengths: repeat.lengths,
          })),
          digest: digests[i],
        })
      },
      async (_, i) => onProgress({ phase: 'verify', ratio: (i + 1) / chunkCount }),
    )
    await writer.call({ op: 'mark', directory: DIRECTORY, name: marker, text: String(size) })
    return await result(false)
  } catch (error) {
    stop(error instanceof Error ? error : new Error(String(error)))
    await dir.removeEntry(name).catch(() => {})
    signal?.throwIfAborted()
    throw error
  } finally {
    signal?.removeEventListener('abort', onAbort)
    stop(new Error('转换已结束'))
  }
}
