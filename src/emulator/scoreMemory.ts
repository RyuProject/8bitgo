/**
 * 读分用的内存快照：把各家运行时的内存统一成 shared/score-profile.js 里命名的区域。
 *
 *   NES    FCEUmm 的 Libretro system RAM，或 jsnes 的 cpu.mem 前 2 KiB（同一块 $0000–$07FF）
 *   SNES   snes9x 即时存档里的 `RAM:` 块（128 KiB WRAM）
 *   GBA    mGBA 即时存档 0x19000 的 IWRAM、0x21000 的 EWRAM
 *   街机   整份核心即时存档（RetroArch 外层 RASTATE 容器里的 MEM 块）
 *
 * ⚠️ 本站发布的 snes9x / mGBA / FBNeo 核心没有导出 retro_get_memory_data，只有自建的 FCEUmm 有。
 * 即时存档里的内存是原样拷贝，getState() 实测 0.2～1ms，读分用它比重编三套核心稳得多。
 * 返回的每个数组都是独立复制品：调用方可以长期保存或转移给 Worker。
 */
import type { ScorePlatform, ScoreRegion } from '../../shared/score-profile.js'

export type ScoreRegions = Partial<Record<ScoreRegion, Uint8Array>>

export type ScoreWrites = ReadonlyArray<readonly [offset: number, byte: number]>

export interface ScoreMemoryAccess {
  platform: ScorePlatform
  /** 这局能读到哪些区域（不读内容）。 */
  regionIds: readonly ScoreRegion[]
  /** 读一份快照；引擎没就绪、核心不支持或即时存档格式认不出时返回 null。 */
  snapshot: () => ScoreRegions | null
  /**
   * 往区域里写几个字节，只给后台分数识别的「试写验证」用，玩家界面不调用。
   * 返回 true 只表示已经交给核心；真正生效要再读快照核对（读档是异步的，游戏也可能马上改回去）。
   */
  poke?: (region: ScoreRegion, writes: ScoreWrites) => Promise<boolean>
  /** 当前 ROM 裸文件的 SHA-256；排行榜按它分版本。失败后几秒内不重试，传 retry 可强制重试。 */
  romSha256: (retry?: boolean) => Promise<string | null>
}

const RASTATE_MAGIC = 'RASTATE'

function ascii(bytes: Uint8Array, start: number, length: number): string {
  let out = ''
  for (let i = 0; i < length && start + i < bytes.length; i += 1) out += String.fromCharCode(bytes[start + i])
  return out
}

/**
 * RetroArch 1.17 起即时存档外面包一层 RASTATE：8 字节头，然后是若干
 * [4 字节块名][4 字节小端长度][内容] 块，核心自己的序列化数据在 `MEM ` 块里。
 * 没有这层外壳（旧引擎）时整份就是核心数据。
 */
export function coreStateOf(state: Uint8Array): Uint8Array | null {
  if (state.length < 16) return null
  if (ascii(state, 0, 7) !== RASTATE_MAGIC) return state
  const view = new DataView(state.buffer, state.byteOffset, state.byteLength)
  let offset = 8
  while (offset + 8 <= state.length) {
    const name = ascii(state, offset, 4)
    const size = view.getUint32(offset + 4, true)
    const start = offset + 8
    if (start + size > state.length) return null
    if (name === 'MEM ') return state.subarray(start, start + size)
    if (name === 'END ') return null
    // 块按 8 字节对齐。
    offset = start + Math.ceil(size / 8) * 8
  }
  return null
}

/** snes9x 快照：`#!s9xsnp:NNNN\n` 之后是 `名(3):长度(6位十进制):内容` 的块序列，WRAM 在 `RAM` 块。 */
export function snes9xWram(core: Uint8Array): Uint8Array | null {
  if (ascii(core, 0, 9) !== '#!s9xsnp:') return null
  let offset = core.indexOf(0x0a)
  if (offset < 0 || offset > 32) return null
  offset += 1
  while (offset + 11 <= core.length) {
    const name = ascii(core, offset, 3)
    const lengthText = ascii(core, offset + 4, 6)
    if (core[offset + 3] !== 0x3a || core[offset + 10] !== 0x3a || !/^\d{6}$/.test(lengthText)) return null
    const length = Number(lengthText)
    const start = offset + 11
    if (start + length > core.length) return null
    if (name === 'RAM') return length === 0x20000 ? core.subarray(start, start + length) : null
    offset = start + length
  }
  return null
}

const MGBA_STATE_SIZE = 0x61000
const MGBA_IWRAM = { offset: 0x19000, size: 0x8000 }
const MGBA_EWRAM = { offset: 0x21000, size: 0x40000 }

/** mGBA 的 GBASerializedState 是固定 0x61000 字节结构体，版本号高字节固定为 0x01。 */
export function mgbaRegions(core: Uint8Array): { iwram: Uint8Array; ewram: Uint8Array } | null {
  if (core.length < MGBA_STATE_SIZE) return null
  const version = new DataView(core.buffer, core.byteOffset, 4).getUint32(0, true)
  if ((version >>> 24) !== 0x01) return null
  return {
    iwram: core.subarray(MGBA_IWRAM.offset, MGBA_IWRAM.offset + MGBA_IWRAM.size),
    ewram: core.subarray(MGBA_EWRAM.offset, MGBA_EWRAM.offset + MGBA_EWRAM.size),
  }
}

/** 每个平台从一份即时存档里取出哪些区域（复制品）。 */
export function regionsFromState(platform: ScorePlatform, state: Uint8Array): ScoreRegions | null {
  const views = regionViews(platform, state)
  return views && Object.fromEntries(Object.entries(views).map(([region, bytes]) => [region, bytes.slice()]))
}

/** 直接改字节；越界或值不合法时一个都不写。 */
export function writeBytes(target: Uint8Array | null | undefined, writes: ScoreWrites): boolean {
  if (!target || !writes.length) return false
  if (writes.some(([offset, byte]) => !Number.isInteger(offset) || offset < 0 || offset >= target.length || (byte & 0xff) !== byte)) return false
  for (const [offset, byte] of writes) target[offset] = byte
  return true
}

/** 返回改好字节的整份即时存档（新的一份），读回去就等于改了游戏内存；存档格式没有校验和。 */
export function patchStateRegion(platform: ScorePlatform, state: Uint8Array, region: ScoreRegion, writes: ScoreWrites): Uint8Array | null {
  const copy = state.slice()
  return writeBytes(regionViews(platform, copy)?.[region], writes) ? copy : null
}

/** 指向存档内部的视图，写它就是写存档。 */
function regionViews(platform: ScorePlatform, state: Uint8Array): ScoreRegions | null {
  const core = coreStateOf(state)
  if (!core) return null
  switch (platform) {
    case 'snes': {
      const wram = snes9xWram(core)
      return wram ? { wram } : null
    }
    case 'gba': {
      return mgbaRegions(core)
    }
    case 'arcade':
      return { state: core }
    default:
      return null
  }
}

export const STATE_SCORE_REGIONS: Readonly<Record<Exclude<ScorePlatform, 'nes'>, readonly ScoreRegion[]>> = {
  snes: ['wram'],
  gba: ['iwram', 'ewram'],
  arcade: ['state'],
}

/** 走即时存档读内存的核心；其它核心（比如 bsnes、VBA）没有核对过格式，不开放。 */
export function stateScoreCoreSupported(platform: string, core: string): platform is Exclude<ScorePlatform, 'nes'> {
  if (platform === 'snes') return core === 'snes9x'
  if (platform === 'gba') return core === 'mgba'
  // 街机：整份即时存档按驱动固定布局，FBNeo / FBA / MAME 系列都可用；profile 会记下存档大小防串用。
  if (platform === 'arcade') return /^(fbneo|fbalpha2012|mame)/.test(core)
  return false
}

export interface RomHashFileSystem {
  readFile: (path: string) => Uint8Array
}

export type RomHashFailure =
  | 'webcrypto_unavailable'
  | 'invalid_file_name'
  | 'rom_unreadable'
  | 'rom_invalid_size'
  | 'hash_failed'

/** 读分 / 排行榜按 ROM 裸文件指纹分版本；街机 ZIP 可能上百 MB，上限给宽一些。 */
export const MAX_SCORE_ROM_BYTES = 192 * 1024 * 1024

/**
 * 计算模拟器虚拟文件系统里那份 ROM 的 SHA-256。失败只返回 null，不影响游戏。
 * FS.readFile 本身已经返回副本；只有它恰好是 SharedArrayBuffer 视图时才再复制一次给 WebCrypto。
 */
export async function hashRomInFs(
  fs: RomHashFileSystem,
  fileName: string,
  subtle: Pick<SubtleCrypto, 'digest'> | undefined = globalThis.crypto?.subtle,
  onFailure?: (reason: RomHashFailure) => void,
  maxBytes = MAX_SCORE_ROM_BYTES,
): Promise<string | null> {
  const fail = (reason: RomHashFailure) => {
    try {
      onFailure?.(reason)
    } catch {
      /* 诊断回调不能影响模拟器 */
    }
    return null
  }
  if (!subtle) return fail('webcrypto_unavailable')
  const relative = fileName.trim().replace(/^\/+/, '')
  if (!relative || relative.split('/').some((part) => !part || part === '.' || part === '..')) return fail('invalid_file_name')
  let bytes: Uint8Array
  try {
    bytes = fs.readFile(`/${relative}`)
  } catch {
    return fail('rom_unreadable')
  }
  // FS 在 EmulatorJS iframe 里，instanceof 会因跨 realm 失败；按 TypedArray 视图特征判断。
  if (!ArrayBuffer.isView(bytes) || bytes.BYTES_PER_ELEMENT !== 1 || bytes.byteLength < 16 || bytes.byteLength > maxBytes) {
    return fail('rom_invalid_size')
  }
  return hashBytes(bytes, subtle).then((digest) => digest ?? fail('hash_failed'))
}

export async function hashBytes(
  bytes: Uint8Array,
  subtle: Pick<SubtleCrypto, 'digest'> | undefined = globalThis.crypto?.subtle,
): Promise<string | null> {
  if (!subtle) return null
  try {
    const shared = typeof SharedArrayBuffer !== 'undefined' && Object.prototype.toString.call(bytes.buffer) === '[object SharedArrayBuffer]'
    const source = shared || bytes.byteOffset !== 0 || bytes.byteLength !== bytes.buffer.byteLength ? Uint8Array.from(bytes) : bytes
    const digest = await subtle.digest('SHA-256', source as Uint8Array<ArrayBuffer>)
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  } catch {
    return null
  }
}

/** 共享 ROM 指纹：成功值永久复用、进行中的请求合并、失败后 5 秒内不重试（除非显式 retry）。 */
export function memoizedRomHash(compute: () => Promise<string | null>): (retry?: boolean) => Promise<string | null> {
  let cached: string | null = null
  let pending: Promise<string | null> | null = null
  let retryAfter = 0
  return (retry = false) => {
    if (cached) return Promise.resolve(cached)
    if (pending) return pending
    if (!retry && Date.now() < retryAfter) return Promise.resolve(null)
    pending = Promise.resolve().then(compute).catch(() => null).then((hash) => {
      if (hash) cached = hash
      else retryAfter = Date.now() + 5000
      return hash
    }).finally(() => {
      pending = null
    })
    return pending
  }
}
