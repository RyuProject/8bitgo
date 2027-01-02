/// <reference lib="webworker" />

/**
 * PSP ISO → CHD 的后台线程，一份代码两种用法：
 *   - 多个实例做 compress / expand（吃 CPU，可以并行）；
 *   - 一个实例做 open / append / finish / mark（SHA-1 和落盘必须按顺序）。
 */
import { compress as zstdCompress, decompress as zstdDecompress, init } from '@bokuweb/zstd-wasm'
import { CHD_DATA_OFFSET, CHD_HUNK_BYTES, HUNK_SELF, crc16, encodeChdHeader, encodeChdMap, hunkHash, Sha1, type ChdHunks } from '../lib/chdWriter'

interface SyncHandle {
  write(data: Uint8Array, options: { at: number }): number
  truncate(size: number): void
  flush(): void
  close(): void
}

export type PspChdRequest =
  | { op: 'compress'; source: Blob }
  | { op: 'expand'; source: Blob; lengths: Uint16Array; repeats: HunkRepeat[]; digest: ArrayBuffer }
  | { op: 'open'; directory: string; name: string }
  | { op: 'append'; raw: Uint8Array; packed: Uint8Array }
  | { op: 'finish'; logicalBytes: number; hunks: Pick<ChdHunks, 'lengths' | 'crcs' | 'refs'> }
  | { op: 'mark'; directory: string; name: string; text: string }

/** 一段连续的重复 hunk：内容要到成品文件前面的位置去读 */
export interface HunkRepeat {
  /** 在本片里的起始序号 */
  at: number
  source: Blob
  lengths: Uint16Array
}

const LEVEL = 22
const scope = self as unknown as DedicatedWorkerGlobalScope
let zstdReady: Promise<void> | null = null
const ready = () => (zstdReady ??= init())

async function compress(source: Blob) {
  await ready()
  const raw = new Uint8Array(await source.arrayBuffer())
  const count = raw.length / CHD_HUNK_BYTES
  const lengths = new Uint16Array(count)
  const crcs = new Uint16Array(count)
  const hashes = new Float64Array(count)
  const words = new Uint32Array(raw.buffer)
  const packed = new Uint8Array(raw.length)
  let at = 0
  for (let i = 0; i < count; i++) {
    const hunk = raw.subarray(i * CHD_HUNK_BYTES, (i + 1) * CHD_HUNK_BYTES)
    crcs[i] = crc16(hunk)
    hashes[i] = hunkHash(words, i * (CHD_HUNK_BYTES / 4), (i + 1) * (CHD_HUNK_BYTES / 4))
    const frame = zstdCompress(hunk, LEVEL)
    // 压不小就原样存，和 chdman 的取舍一致
    const best = frame.length < CHD_HUNK_BYTES ? frame : hunk
    lengths[i] = best.length
    packed.set(best, at)
    at += lengths[i]
  }
  return { raw, packed: packed.slice(0, at), lengths, crcs, hashes, digest: await crypto.subtle.digest('SHA-256', raw) }
}

async function expandInto(raw: Uint8Array, first: number, source: Blob, lengths: Uint16Array) {
  const packed = new Uint8Array(await source.arrayBuffer())
  let at = 0
  lengths.forEach((length, i) => {
    if (length === HUNK_SELF) return
    const hunk = packed.subarray(at, (at += length))
    if (hunk.length !== length) throw new Error('CHD 成品比索引短')
    const out = length === CHD_HUNK_BYTES ? hunk : zstdDecompress(hunk)
    if (out.length !== CHD_HUNK_BYTES) throw new Error('CHD 成品解压失败')
    raw.set(out, (first + i) * CHD_HUNK_BYTES)
  })
}

async function expand(source: Blob, lengths: Uint16Array, repeats: HunkRepeat[], digest: ArrayBuffer) {
  await ready()
  const raw = new Uint8Array(lengths.length * CHD_HUNK_BYTES)
  await expandInto(raw, 0, source, lengths)
  for (const repeat of repeats) await expandInto(raw, repeat.at, repeat.source, repeat.lengths)
  const expected = new Uint8Array(digest)
  const actual = new Uint8Array(await crypto.subtle.digest('SHA-256', raw))
  if (actual.some((value, i) => value !== expected[i])) throw new Error('CHD 成品与原 ISO 不一致，已丢弃')
  return {}
}

let handle: SyncHandle | null = null
let position = 0
let sha1 = new Sha1()

async function create(directoryName: string, name: string): Promise<SyncHandle> {
  const root = await navigator.storage.getDirectory()
  const directory = await root.getDirectoryHandle(directoryName, { create: true })
  const file = await directory.getFileHandle(name, { create: true })
  // 只在专用 Worker 里有；页面上的 createWritable 旧版 Safari 没有，所以写盘全放在这里
  const opened = await (file as unknown as { createSyncAccessHandle(): Promise<SyncHandle> }).createSyncAccessHandle()
    .catch((error: unknown) => {
      if (error instanceof DOMException && error.name === 'NoModificationAllowedError') {
        throw new Error('同一份 ISO 正在另一个页面里转换')
      }
      throw error
    })
  opened.truncate(0)
  return opened
}

function write(data: Uint8Array, at: number) {
  for (let done = 0; done < data.length;) {
    const wrote = handle!.write(data.subarray(done), { at: at + done })
    if (!(wrote > 0)) throw new Error('浏览器临时空间写入失败，磁盘可能已满')
    done += wrote
  }
}

async function run(request: PspChdRequest): Promise<Record<string, unknown>> {
  switch (request.op) {
    case 'compress': return compress(request.source)
    case 'expand': return expand(request.source, request.lengths, request.repeats, request.digest)
    case 'open':
      handle = await create(request.directory, request.name)
      position = CHD_DATA_OFFSET
      sha1 = new Sha1()
      return {}
    case 'append':
      sha1.update(request.raw)
      write(request.packed, position)
      position += request.packed.length
      return {}
    case 'finish': {
      const digest = sha1.digest()
      const map = encodeChdMap(request.hunks)
      write(map, position)
      // 头最后写：中途被关掉的半成品没有 MComprHD 魔数，不会被当成完整文件
      write(encodeChdHeader(request.logicalBytes, position, digest), 0)
      const size = position + map.length
      handle!.flush()
      handle!.close()
      handle = null
      return { size }
    }
    case 'mark':
      handle = await create(request.directory, request.name)
      write(new TextEncoder().encode(request.text), 0)
      handle.flush()
      handle.close()
      handle = null
      return {}
  }
}

scope.onmessage = ({ data }: MessageEvent<PspChdRequest>) => {
  run(data).then(
    (result) => scope.postMessage({ result }, [result.raw, result.packed].flatMap((v) => (v instanceof Uint8Array ? [v.buffer as ArrayBuffer] : []))),
    (error) => scope.postMessage({ error: error instanceof Error ? error.message : String(error) }),
  )
}
