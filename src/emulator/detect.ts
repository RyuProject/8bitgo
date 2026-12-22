/**
 * ROM 类型嗅探：根据扩展名 + 文件头（+ zip 内文件名）判断平台，从而决定用哪个运行时。
 *
 *   detectRom(file) -> { platform: 'gba', confidence: 'high', reason: '文件头含 GBA 标识' }
 *
 * 只读取文件的少量字节，不会把整个 ROM 读进内存。
 */
import type { PlatformId } from '@/types'
import { platformMap } from '@/data/platforms'
import { rawDeflateStream } from '@/lib/unzip'
import { getT, fmt } from '@/services/i18n'
import { platformLabel } from '@/services/i18nData'

export interface RomDetection {
  platform?: PlatformId
  confidence: 'high' | 'medium' | 'low'
  reason: string
  /** zip 内主文件名（若为压缩包） */
  innerName?: string
  /**
   * 容器本身不能可靠区分平台时，给本地页缩小手动选择范围。
   *
   * 有候选不等于已经识别成功：CHD / PBP / CISO 都是多个主机共用的容器，
   * 硬猜成 PS1 或 PSP 会让播放器静默送进错误核心，最后只剩一块黑屏。
  */
  candidates?: PlatformId[]
  /** 外层容器无法由任何本站运行时直接读取，不能假装手选平台就能启动。 */
  unsupported?: boolean
  /** 单独选择的描述文件缺少同目录数据轨；浏览器无法从本机路径补读它。 */
  requiresCompanion?: boolean
}

const EXT_TO_PLATFORM: Record<string, PlatformId> = {
  nes: 'nes',
  unf: 'nes',
  unif: 'nes',
  fds: 'nes',
  sfc: 'snes',
  smc: 'snes',
  fig: 'snes',
  gba: 'gba',
  agb: 'gba',
  gb: 'gb',
  gbc: 'gbc',
  sgb: 'gb',
  z64: 'n64',
  n64: 'n64',
  v64: 'n64',
  md: 'segaMD',
  gen: 'segaMD',
  smd: 'segaMD',
  sms: 'segaMS',
  sg: 'segaMS',
  gg: 'segaGG',
  '32x': 'sega32x',
  pce: 'pce',
  sgx: 'pce',
  ngp: 'ngp',
  ngc: 'ngp',
  a26: 'atari2600',
  a52: 'atari5200',
  a78: 'atari7800',
  lnx: 'lynx',
  d64: 'c64',
  d71: 'c64',
  d81: 'c64',
  t64: 'c64',
  tap: 'c64',
  crt: 'c64',
  prg: 'c64',
  p00: 'c64',
  adf: 'amiga',
  adz: 'amiga',
  dms: 'amiga',
  ipf: 'amiga',
  hdf: 'amiga',
  lha: 'amiga',
  uae: 'amiga',
  nds: 'nds',
  // .srl 是同一份 DS 卡带镜像的常用后缀；平台上传白名单已经接受，检测层也必须一致。
  srl: 'nds',
  ws: 'ws',
  wsc: 'ws',
  swf: 'flash',
  html: 'html5',
  htm: 'html5',
  jar: 'java',
  jad: 'java',
  // .iso 会由下面的光盘魔数覆盖；这些后缀本身只属于 Dolphin 平台。
  gcm: 'gamecube',
  wbfs: 'wii',
  wad: 'wii',
  // Play! 支持的这两种压缩盘格式在本站只归 PS2；不要让它们落进“未知文件”。
  zso: 'ps2',
  isz: 'ps2',
  // PSP 自制程序的两种常见格式没有和其它平台重名，可以直接交给 PPSSPP。
  prx: 'psp',
  // js-dos 的打包格式不是普通 ZIP，扩展名本身就是唯一可靠身份。
  jsdos: 'dos',
  ecm: 'psx',
  exe: 'dos',
  com: 'dos',
  bat: 'dos',
  // PC-98 镜像仍在 DOS 分类显示，由播放器切到 DOSBox-X。
  fdi: 'dos',
  hdi: 'dos',
}

const AMBIGUOUS = new Set(['bin', 'rom', 'dat'])

/**
 * 这些扩展名描述的是「盘怎么封装」，不是「哪台主机的游戏」。
 *
 * 过去把它们一律送进 PS1 / PSP：PS2 的 CHD、Sega CD 的 CUE、PS1 的 PBP 都会被
 * 看似成功地识别，实际却被错误核心打开。这里宁可只让玩家在少数合理候选中确认一次，
 * 也不制造一个必败的自动启动。
 */
const DISC_CANDIDATES: Record<string, PlatformId[]> = {
  cue: ['psx', 'segaCD', 'pce'],
  iso: ['psx', 'psp', 'ps2', 'segaCD', 'pce'],
  img: ['psx', 'segaCD', 'pce'],
  chd: ['psx', 'psp', 'ps2', 'segaCD', 'pce'],
  pbp: ['psp', 'psx'],
  cso: ['psp', 'ps2'],
  // Dolphin 的压缩盘格式不保留原始 GC / Wii 盘头，无法像 .iso 一样靠魔数判断。
  rvz: ['gamecube', 'wii'],
  ciso: ['gamecube', 'wii'],
  gcz: ['gamecube', 'wii'],
  dol: ['gamecube', 'wii'],
  // ELF 同时可能是 PSP、PS2 或 Dolphin 自制程序，必须让玩家确认目标机器。
  elf: ['psp', 'ps2', 'gamecube', 'wii'],
}

const ISO_SECTOR_BYTES = 2048
const ISO_PVD_OFFSET = ISO_SECTOR_BYTES * 16
/** SYSTEM.CNF 很小；目录坏掉时也绝不能相信镜像头分配任意大小的内存。 */
const ISO_PROBE_MAX_BYTES = 64 * 1024

function ext(name: string): string {
  const m = name.toLowerCase().match(/\.([a-z0-9]+)$/)
  return m ? m[1] : ''
}

/**
 * 头部嗅探读多少字节。
 *
 * 以前是 2048。PSX 的 .bin/.iso 镜像里那句 PLAYSTATION 在第 16 扇区 ——
 * 2048 字节/扇区的 iso 在 0x8000，2352 字节/扇区的 raw bin 在 0x9300，
 * 两个都远超 2KB，所以那条判断实际上一次都没命中过。约 64.5KB 能把两种覆盖住，
 * 同时多留 512 字节给带 copier 头的 SNES HiROM；只从 File 切片，不会读整份 ROM。
 */
// 64 KiB 足以读到普通 HiROM 头，却差 480 字节读不到「512 字节 copier 头 + HiROM 头」。
// 取整到 0x10200 后四种 LoROM / HiROM、有无 copier 头的内部头都完整落在读取窗口内。
// 多出的 512 字节只在本地识别时读取，不会把整份 ROM 放进内存。
const HEAD_BYTES = 0x10200

function ascii(bytes: Uint8Array, start: number, len: number): string {
  const end = Math.min(start + len, bytes.length)
  // String.fromCharCode(...) 是按参数展开的，几万字节会直接把调用栈撑爆，所以分块拼
  let out = ''
  for (let i = start; i < end; i += 4096) {
    out += String.fromCharCode(...bytes.subarray(i, Math.min(i + 4096, end)))
  }
  return out
}

/**
 * SNES 没有魔数 —— 只有一个「内部头」，位置取决于卡带映射方式：
 *   LoROM 在 0x7FC0，HiROM 在 0xFFC0；有些老 dump 前面还多一个 512 字节的拷贝机头。
 *
 * 判据是内部头末尾那对校验和：checksum 与 complement 必须互补（异或等于 0xFFFF），
 * 再要求 21 字节的标题基本都是可打印 ASCII。两条一起卡，撞上巧合的概率极低。
 *
 * 没有这条的话，压缩包里叫 game.bin 的超任游戏只能让用户自己去选平台。
 */
function sniffSnes(b: Uint8Array): boolean {
  for (const copier of [0, 512]) {
    for (const base of [0x7fc0, 0xffc0]) {
      const o = base + copier
      if (o + 32 > b.length) continue
      const complement = b[o + 0x1c] | (b[o + 0x1d] << 8)
      const checksum = b[o + 0x1e] | (b[o + 0x1f] << 8)
      if (!checksum && !complement) continue
      if (((complement ^ checksum) & 0xffff) !== 0xffff) continue
      let printable = 0
      for (let i = 0; i < 21; i++) {
        const c = b[o + i]
        if (c >= 0x20 && c <= 0x7e) printable++
      }
      if (printable >= 18) return true
    }
  }
  return false
}

/** 按文件头判断 */
function sniffHeader(bytes: Uint8Array): RomDetection | null {
  if (bytes.length < 16) return null
  const d = getT().detect
  const head4 = ascii(bytes, 0, 4)
  const head3 = head4.slice(0, 3)
  if (head4 === 'NES\x1A') return { platform: 'nes', confidence: 'high', reason: d.ines }
  if (head3 === 'FWS' || head3 === 'CWS' || head3 === 'ZWS') return { platform: 'flash', confidence: 'high', reason: d.swf }
  if (head4 === 'UNIF') return { platform: 'nes', confidence: 'high', reason: d.unif }
  if (ascii(bytes, 0, 3) === 'FDS' || ascii(bytes, 0, 4) === '\x01*NI') return { platform: 'nes', confidence: 'medium', reason: d.fds }
  const b = bytes
  // Wii / GameCube 都常用 .iso，必须先看盘头再让扩展名把它误判成 PS1。
  // 两个魔数都是 Dolphin 与硬件使用的标准大端字段：Wii 在 0x18，GC 在 0x1c。
  if (
    bytes.length >= 0x20 &&
    b[0x18] === 0x5d && b[0x19] === 0x1c && b[0x1a] === 0x9e && b[0x1b] === 0xa3
  ) {
    return { platform: 'wii', confidence: 'high', reason: d.wiiDisc }
  }
  if (
    bytes.length >= 0x20 &&
    b[0x1c] === 0xc2 && b[0x1d] === 0x33 && b[0x1e] === 0x9f && b[0x1f] === 0x3d
  ) {
    return { platform: 'gamecube', confidence: 'high', reason: d.gamecubeDisc }
  }
  if (b[0] === 0x80 && b[1] === 0x37 && b[2] === 0x12 && b[3] === 0x40) return { platform: 'n64', confidence: 'high', reason: d.n64z64 }
  if (b[0] === 0x37 && b[1] === 0x80 && b[2] === 0x40 && b[3] === 0x12) return { platform: 'n64', confidence: 'high', reason: d.n64v64 }
  if (b[0] === 0x40 && b[1] === 0x12 && b[2] === 0x37 && b[3] === 0x80) return { platform: 'n64', confidence: 'high', reason: d.n64n64 }
  if (bytes.length >= 0x108 && b[0x104] === 0xce && b[0x105] === 0xed && b[0x106] === 0x66 && b[0x107] === 0x66) {
    /*
     * 任天堂 logo 对上了，说明是 GB 系卡带 —— 但 GB 和 GBC 是两个平台，还得再认一个字节：
     * 卡带头 0x143 是 CGB 标志，0x80 = 「支持彩色，也能在黑白机上跑」，
     * 0xC0 = 「只能在彩色机上跑」，其余（多半是标题的最后一个字符）就是纯黑白卡带。
     * 带 0x80 位的一律算 GBC —— 它们本来就是以彩色卡带的身份发行的（宝可梦金银正是 0x80）。
     * 文件短到读不着 0x143 时保守算 GB，不猜。
     */
    const color = bytes.length > 0x143 && (b[0x143] & 0x80) !== 0
    return { platform: color ? 'gbc' : 'gb', confidence: 'high', reason: color ? d.gbcHeader : d.gbHeader }
  }
  if (b[4] === 0x24 && b[5] === 0xff && b[6] === 0xae && b[7] === 0x51) return { platform: 'gba', confidence: 'high', reason: d.gbaHeader }
  if (bytes.length >= 0x104 && ascii(bytes, 0x100, 4) === 'SEGA') return { platform: 'segaMD', confidence: 'high', reason: d.segaHeader }
  if (sniffSnes(bytes)) return { platform: 'snes', confidence: 'high', reason: d.snesHeader }
  // NDS：0xC0 处是任天堂 logo，头四字节固定 24 FF AE 51（GBA 是同一份 logo，但在 0x04）。
  // 原来比的是 ascii(bytes, 0x0c, 4) === 'NDS' —— 4 个字符去比 3 个字符，恒为 false；
  // 而且 0x0C 本来就是 4 字节的 game code，不可能是 'NDS'。这条判断从来没生效过。
  if (
    bytes.length >= 0x200 &&
    b[0xc0] === 0x24 && b[0xc1] === 0xff && b[0xc2] === 0xae && b[0xc3] === 0x51
  ) {
    return { platform: 'nds', confidence: 'high', reason: d.ndsHeader }
  }
  if (bytes.length >= 0x200 && ascii(bytes, 0, 2) === 'MZ') return { platform: 'dos', confidence: 'medium', reason: d.dosExe }
  // PSX：镜像的系统区在第 16 扇区，要在整个读取窗口里找（见 HEAD_BYTES 的说明）
  const window = ascii(bytes, 0, bytes.length)
  // PS2 的 BOOT2 与盘头的 PLAYSTATION 2 都能和 PS1 的通用 PLAYSTATION 字样区分。
  // 先判它，不能让后面的 PS1 规则把 PS2 盘截走。
  if (window.includes('BOOT2') || /PLAYSTATION\s*2/i.test(window)) {
    return { platform: 'ps2', confidence: 'high', reason: d.ps2Image }
  }
  if (window.includes('PLAYSTATION') || window.includes('Sony Computer Entertainment')) {
    return { platform: 'psx', confidence: 'high', reason: d.psxImage }
  }
  return null
}

type IsoDirectoryEntry = { extent: number; size: number; name: string; directory: boolean }

/** ISO9660 目录记录。保留有限的字段来识别 PSP 启动树与 PS1/PS2 启动配置。 */
function isoDirectoryEntry(bytes: Uint8Array, offset: number): IsoDirectoryEntry | null {
  const length = bytes[offset]
  if (!length || offset + length > bytes.length || length < 34) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset, length)
  const nameLength = bytes[offset + 32]
  if (nameLength < 1 || 33 + nameLength > length) return null
  const rawName = ascii(bytes, offset + 33, nameLength)
  const name = rawName === '\x00' ? '.' : rawName === '\x01' ? '..' : rawName.replace(/;\d+$/, '').replace(/\.$/, '').toUpperCase()
  return {
    extent: view.getUint32(2, true),
    size: view.getUint32(10, true),
    name,
    directory: (bytes[offset + 25] & 0x02) !== 0,
  }
}

function isoDirectoryEntries(bytes: Uint8Array): IsoDirectoryEntry[] | null {
  const entries: IsoDirectoryEntry[] = []
  for (let offset = 0; offset < bytes.length;) {
    const length = bytes[offset]
    if (!length) {
      // ISO 目录以扇区对齐的 0 填充结束；跳过填充才能读到下一扇区中的后续记录。
      offset = Math.ceil((offset + 1) / ISO_SECTOR_BYTES) * ISO_SECTOR_BYTES
      continue
    }
    const entry = isoDirectoryEntry(bytes, offset)
    if (!entry || offset + length > bytes.length) return null
    entries.push(entry)
    offset += length
  }
  return entries
}

async function readIsoDirectory(file: File, entry: IsoDirectoryEntry): Promise<IsoDirectoryEntry[] | null> {
  if (!entry.directory || !Number.isSafeInteger(entry.extent) || !Number.isSafeInteger(entry.size) ||
      entry.extent <= 0 || entry.size <= 0 || entry.size > ISO_PROBE_MAX_BYTES) return null
  const offset = entry.extent * ISO_SECTOR_BYTES
  if (!Number.isSafeInteger(offset) || offset + entry.size > file.size) return null
  const bytes = new Uint8Array(await file.slice(offset, offset + entry.size).arrayBuffer())
  return bytes.length === entry.size ? isoDirectoryEntries(bytes) : null
}

async function sniffPspGameTree(file: File, rootEntries: IsoDirectoryEntry[]): Promise<boolean> {
  const gameDir = rootEntries.find((entry) => entry.name === 'PSP_GAME' && entry.directory)
  if (!gameDir) return false
  const gameEntries = await readIsoDirectory(file, gameDir)
  const param = gameEntries?.find((entry) => entry.name === 'PARAM.SFO' && !entry.directory)
  const sysDir = gameEntries?.find((entry) => entry.name === 'SYSDIR' && entry.directory)
  if (!param || param.size < 4 || !sysDir) return false

  const paramOffset = param.extent * ISO_SECTOR_BYTES
  if (!Number.isSafeInteger(paramOffset) || paramOffset + 4 > file.size) return false
  const paramMagic = new Uint8Array(await file.slice(paramOffset, paramOffset + 4).arrayBuffer())
  if (paramMagic.length !== 4 || paramMagic[0] !== 0 || ascii(paramMagic, 1, 3) !== 'PSF') return false

  const systemEntries = await readIsoDirectory(file, sysDir)
  const eboot = systemEntries?.find((entry) => entry.name === 'EBOOT.BIN' && !entry.directory)
  if (!eboot || eboot.size < 4) return false
  const ebootOffset = eboot.extent * ISO_SECTOR_BYTES
  if (!Number.isSafeInteger(ebootOffset) || ebootOffset + eboot.size > file.size) return false
  const executableHeader = new Uint8Array(await file.slice(ebootOffset, ebootOffset + 4).arrayBuffer())
  return (ascii(executableHeader, 0, 4) === '~PSP') ||
    (executableHeader[0] === 0x7f && ascii(executableHeader, 1, 3) === 'ELF')
}

/**
 * 从 ISO9660 的目录树识别 PSP 启动文件，或读取 SYSTEM.CNF 区分 PS1 / PS2。
 *
 * 不扫描整张盘：只读 PVD、少数目录（每份最多 64KiB）、SFO 魔数和很小的启动配置。
 * 这样几十 GB 的本地光盘也不会因为「识别格式」多占内存或长时间卡住。没有标准 ISO 目录时返回 null，
 * 后面会改走安全的人工确认，而不是凭 .iso 硬猜 PS1。
 */
async function sniffIsoSystemConfig(file: File): Promise<RomDetection | null> {
  if (file.size < ISO_PVD_OFFSET + ISO_SECTOR_BYTES) return null
  const pvd = new Uint8Array(await file.slice(ISO_PVD_OFFSET, ISO_PVD_OFFSET + ISO_SECTOR_BYTES).arrayBuffer())
  if (pvd.length < ISO_SECTOR_BYTES || pvd[0] !== 1 || ascii(pvd, 1, 5) !== 'CD001') return null
  const root = isoDirectoryEntry(pvd, 156)
  if (!root || !Number.isSafeInteger(root.extent) || !Number.isSafeInteger(root.size)) return null
  const rootEntries = await readIsoDirectory(file, root)
  if (!rootEntries) return null
  const d = getT().detect
  if (await sniffPspGameTree(file, rootEntries)) {
    return { platform: 'psp', confidence: 'high', reason: d.pspImage }
  }
  for (const entry of rootEntries) {
    if (entry.name === 'SYSTEM.CNF' && !entry.directory) {
      const configOffset = entry.extent * ISO_SECTOR_BYTES
      if (!Number.isSafeInteger(configOffset) || configOffset < 0 || configOffset >= file.size || entry.size <= 0) return null
      const configBytes = Math.min(entry.size, 8192, file.size - configOffset)
      const config = ascii(new Uint8Array(await file.slice(configOffset, configOffset + configBytes).arrayBuffer()), 0, configBytes)
      if (/\bBOOT2\b/i.test(config)) return { platform: 'ps2', confidence: 'high', reason: d.ps2Image }
      if (/\bBOOT\b/i.test(config)) return { platform: 'psx', confidence: 'high', reason: d.psxImage }
      return null
    }
  }
  return null
}

function ambiguousDiscDetection(extension: string, reason: string): RomDetection | null {
  const candidates = DISC_CANDIDATES[extension]
  return candidates
    ? { confidence: 'low', reason, candidates, requiresCompanion: extension === 'cue' }
    : null
}

interface ZipEntry {
  name: string
  /** 解压后大小，用来挑出「那个真正的 ROM」 */
  size: number
  /** 0 = 未压缩，8 = deflate；其它方式我们解不了 */
  method: number
  /** 本地文件头的偏移（真正的数据在它后面） */
  offset: number
  compressedSize: number
}

/** 解析 zip 中央目录（只读文件尾部，不解压） */
async function zipEntries(file: File): Promise<ZipEntry[]> {
  const tailSize = Math.min(file.size, 65536 + 22)
  const tail = new Uint8Array(await file.slice(file.size - tailSize, file.size).arrayBuffer())
  let eocd = -1
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 0x05 && tail[i + 3] === 0x06) {
      eocd = i
      break
    }
  }
  if (eocd < 0) return []
  const view = new DataView(tail.buffer, tail.byteOffset)
  const count = view.getUint16(eocd + 10, true)
  const cdSize = view.getUint32(eocd + 12, true)
  const cdOffset = view.getUint32(eocd + 16, true)
  const cd = new Uint8Array(await file.slice(cdOffset, cdOffset + cdSize).arrayBuffer())
  const cdView = new DataView(cd.buffer, cd.byteOffset)
  const entries: ZipEntry[] = []
  let off = 0
  for (let i = 0; i < count && off + 46 <= cd.length; i++) {
    if (cdView.getUint32(off, true) !== 0x02014b50) break
    const method = cdView.getUint16(off + 10, true)
    const compressedSize = cdView.getUint32(off + 20, true)
    const size = cdView.getUint32(off + 24, true)
    const nameLen = cdView.getUint16(off + 28, true)
    const extraLen = cdView.getUint16(off + 30, true)
    const commentLen = cdView.getUint16(off + 32, true)
    const localOffset = cdView.getUint32(off + 42, true)
    const name = new TextDecoder().decode(cd.subarray(off + 46, off + 46 + nameLen))
    if (!name.endsWith('/')) entries.push({ name, size, method, offset: localOffset, compressedSize })
    off += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

/**
 * 解出压缩包内某个文件的**开头若干字节**，好让 sniffHeader 去认它。
 *
 * 以前只看压缩包里的文件名就下结论，名字叫 game.bin 就直接放弃了 ——
 * 可其实解开头一段看一眼文件头就知道是 MD 还是 N64 还是 PSX。
 *
 * 只喂开头一段压缩数据然后 close()，deflate 会因为数据不完整报错，
 * 这是预期内的：我们要的前几 KB 早就吐出来了，拿到多少算多少。
 */
async function readEntryHead(file: File, entry: ZipEntry, maxBytes: number): Promise<Uint8Array | null> {
  if (entry.method !== 0 && entry.method !== 8) return null
  // 本地文件头的 nameLen / extraLen 可能和中央目录里的不一样，必须重新读一次
  const localHead = new Uint8Array(await file.slice(entry.offset, entry.offset + 30).arrayBuffer())
  if (localHead.length < 30) return null
  const lv = new DataView(localHead.buffer, localHead.byteOffset)
  if (lv.getUint32(0, true) !== 0x04034b50) return null
  const dataStart = entry.offset + 30 + lv.getUint16(26, true) + lv.getUint16(28, true)

  if (entry.method === 0) {
    return new Uint8Array(await file.slice(dataStart, dataStart + maxBytes).arrayBuffer())
  }

  // deflate：用浏览器自带的 DecompressionStream，不引入任何库
  if (typeof DecompressionStream === 'undefined') return null
  // 喂足够多的压缩数据来换出 maxBytes 的明文；ROM 压缩比再好也到不了 16 倍
  const feed = Math.min(entry.compressedSize || maxBytes * 16, maxBytes * 16)
  const chunk = new Uint8Array(await file.slice(dataStart, dataStart + feed).arrayBuffer())

  const out = new Uint8Array(maxBytes)
  let n = 0
  try {
    // 老浏览器没有 deflate-raw 时 rawDeflateStream 改包成 gzip；这里只读开头，校验和填 0 也无妨
    // （gzip 只在流末尾校验，读够 maxBytes 就 cancel 了，末尾的报错照样被下面的 catch 吃掉）
    const reader = rawDeflateStream(chunk, 0, 0).getReader()
    try {
      while (n < maxBytes) {
        const { value, done } = await reader.read()
        if (done) break
        if (!value) continue
        const take = Math.min(value.length, maxBytes - n)
        out.set(value.subarray(0, take), n)
        n += take
      }
    } finally {
      void reader.cancel().catch(() => {})
    }
  } catch {
    // 数据不完整导致的解压报错：见上面的说明，已拿到的部分照样能用
  }
  return n ? out.subarray(0, n) : null
}

export async function detectRom(file: File): Promise<RomDetection> {
  const d = getT().detect
  const e = ext(file.name)

  // 1. 压缩包
  if (e === 'zip' || e === '7z') {
    if (e === '7z') return { confidence: 'low', reason: d.sevenZip, unsupported: true }
    const entries = await zipEntries(file)
    const names = entries.map((x) => x.name)

    // 1a. 内部文件名的扩展名就能定平台（最常见）。
    // 不能再按压缩包目录里的「第一项」定：多光盘包常同时有 cue / bin，
    // 而 CHD / PBP / CISO 又是跨平台容器，随 zip 工具排序变化就会选到不同核心。
    const known = entries
      .map((entry) => ({ entry, extension: ext(entry.name), platform: EXT_TO_PLATFORM[ext(entry.name)] }))
      .filter((item) => item.platform)
    const directPlatforms = [...new Set(known.map((item) => item.platform!))]
    const discExtensions = [...new Set(entries.map((entry) => ext(entry.name)).filter((extension) => DISC_CANDIDATES[extension]))]
    if (directPlatforms.length === 1 && discExtensions.length === 0) {
      const pick = known[0]
      return { platform: pick.platform, confidence: 'high', reason: fmt(d.zipContains, { ext: pick.extension }), innerName: pick.entry.name }
    }
    if (directPlatforms.length > 1 || discExtensions.length) {
      const candidates = [...new Set([
        ...directPlatforms,
        ...discExtensions.flatMap((extension) => DISC_CANDIDATES[extension]),
      ])]
      const named = discExtensions[0] || ext(known[0]?.entry.name ?? '')
      return {
        confidence: 'low',
        reason: fmt(d.discAmbiguous, { ext: named || 'zip' }),
        innerName: entries.find((entry) => ext(entry.name) === named)?.name,
        candidates,
      }
    }

    // 1b. 名字看不出来就解开最大的那个文件的开头，用同一套文件头规则认。
    // 压缩包里叫 game.bin / rom.dat 的太常见了，只看名字就放弃等于白白扔掉
    // 已经写好的文件头识别 —— 解开头 64KB 一看，MD / N64 / NES / PSX 都能认出来。
    const biggest = entries.slice().sort((a, b) => b.size - a.size)[0]
    if (biggest) {
      const head = await readEntryHead(file, biggest, HEAD_BYTES)
      const byHeader = head && sniffHeader(head)
      // 只认高置信度：街机 ROM 组里的芯片 dump 偶尔会撞上弱特征
      if (byHeader?.platform && byHeader.confidence === 'high') {
        return {
          platform: byHeader.platform,
          confidence: 'high',
          reason: fmt(d.zipInner, { name: biggest.name, reason: byHeader.reason }),
          innerName: biggest.name,
        }
      }
    }

    // 1c. 多段小文件：街机 ROM 组的典型形态
    if (names.length >= 3) return { platform: 'arcade', confidence: 'medium', reason: d.zipArcade, innerName: names[0] }
    if (names.length === 1 && AMBIGUOUS.has(ext(names[0]))) {
      return { confidence: 'low', reason: fmt(d.zipAmbiguous, { ext: ext(names[0]) }), innerName: names[0] }
    }
    return { confidence: 'low', reason: d.zipUnknown }
  }

  // PC-98 镜像的首扇区可能含有任意程序数据，撞上其他主机的魔数会把整盘送错核心。
  // 这两种后缀已明确路由到 DOSBox-X，挂盘时再校验 HDI 的结构。
  if (e === 'fdi' || e === 'hdi') return { platform: 'dos', confidence: 'high', reason: fmt(d.byExt, { ext: e }) }

  // 2. 文件头
  const head = new Uint8Array(await file.slice(0, HEAD_BYTES).arrayBuffer())
  const byHeader = sniffHeader(head)

  // ISO 的 PVD 里只写了笼统的 PLAYSTATION 字样时，sniffHeader 会先给出 PS1。
  // 但真正决定 PS1/PS2 的是 SYSTEM.CNF 里的 BOOT / BOOT2，必须优先读这一小块。
  // Wii / GameCube 的硬件魔数无歧义，直接结束；PSP 必须沿 ISO 目录找到真实启动文件。
  if (byHeader && byHeader.confidence === 'high' && byHeader.platform !== 'psx') return byHeader
  if (e === 'iso' || e === 'img') {
    const disc = await sniffIsoSystemConfig(file)
    if (disc) return disc
  }
  if (byHeader && byHeader.confidence === 'high') return byHeader

  // 3. 同名跨平台光盘容器。只有明确的文件头才自动切；其余让本地页只展示合理候选。
  const ambiguousDisc = ambiguousDiscDetection(e, e === 'cue' ? d.cueNeedsCompanion : fmt(d.discAmbiguous, { ext: e }))
  if (ambiguousDisc) return ambiguousDisc

  // 4. 扩展名
  const byExt = EXT_TO_PLATFORM[e]
  if (byExt) return { platform: byExt, confidence: 'high', reason: fmt(d.byExt, { ext: e }) }
  if (byHeader) return byHeader
  if (AMBIGUOUS.has(e)) return { confidence: 'low', reason: fmt(d.extAmbiguous, { ext: e }) }
  return { confidence: 'low', reason: d.unknown }
}

/** 检测结果的可读描述 */
export function describeDetection(d: RomDetection): string {
  if (!d.platform) return d.reason
  const t = getT()
  const p = platformMap[d.platform]
  return fmt(t.detect.summary, {
    platform: platformLabel(t, d.platform, p?.name ?? d.platform),
    reason: d.reason,
  })
}
