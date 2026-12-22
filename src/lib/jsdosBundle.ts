/**
 * 把普通的 DOS 游戏文件打包成 js-dos 能跑的 .jsdos bundle。
 *
 * js-dos 只认「带 .jsdos/dosbox.conf 的 zip」，直接丢一个普通 zip 给它是起不来的。
 * 所以这里在浏览器里现场重打一个包：
 *   - 已经是 .jsdos bundle（zip 里有 .jsdos/dosbox.conf）→ 原样使用，不动它
 *   - 普通 zip → **不解压**，把原有条目的压缩数据整段照抄进新 zip，再补一个 dosbox.conf
 *   - 单个 .exe / .com → 新建一个 zip 装进去，再补 dosbox.conf
 *
 * 「照抄压缩数据」是关键：DOS 游戏的 zip 里常有几十兆的 deflate 数据，
 * 解压再压一遍既慢又费内存，而 zip 的结构允许我们把条目连同它的 CRC、
 * 压缩前后大小一起搬过去，完全不用碰数据本身。
 */

import { assertValidZipBlob, extractZipEntry, crc32, decodeZipName, rawDeflateStream, ZipExpansionLimitError } from './unzip'
import { mergeDosboxConfigOverride, parseDosboxConfigOverride } from '../../shared/dosbox-config.js'
import { isPc98FdiFileName, pc98DiskKind } from '../emulator/pc98'
import { dosMountedDrives, planDosBatchCompatibility } from './dosBatchCompat'

const te = new TextEncoder()

/* ---------------- zip 读 ---------------- */

interface ZipEntry {
  name: string
  method: number
  crc: number
  compressedSize: number
  uncompressedSize: number
  localOffset: number
  centralOffset: number
  flags: number
}

const EOCD_SIG = 0x06054b50
const CEN_SIG = 0x02014b50
const ZIP32_MAX = 0xffffffff
// 0xffff 在 EOCD 中是 ZIP64 哨兵；少用一个槽位，保证本站写出的包也能被自己的解析器读回。
const ZIP32_MAX_ENTRIES = 0xfffe

/** 从后往前找 EOCD（可能带注释，所以要扫一段） */
function findEocd(v: DataView): number {
  const max = Math.min(v.byteLength, 0xffff + 22)
  for (let i = 22; i <= max; i++) {
    const at = v.byteLength - i
    if (at < 0) break
    if (v.getUint32(at, true) === EOCD_SIG) return at
  }
  return -1
}

export function readZipEntries(buf: ArrayBuffer): ZipEntry[] | null {
  const v = new DataView(buf)
  if (v.byteLength < 22) return null
  const eocd = findEocd(v)
  if (eocd < 0) return null
  const disk = v.getUint16(eocd + 4, true)
  const centralDisk = v.getUint16(eocd + 6, true)
  const diskCount = v.getUint16(eocd + 8, true)
  const count = v.getUint16(eocd + 10, true)
  const centralSize = v.getUint32(eocd + 12, true)
  const centralOffset = v.getUint32(eocd + 16, true)
  const commentLength = v.getUint16(eocd + 20, true)
  if (disk !== 0 || centralDisk !== 0 || diskCount !== count || count === 0 || count === 0xffff) return null
  if (eocd + 22 + commentLength > v.byteLength) return null
  if (centralOffset + centralSize > eocd || centralOffset + centralSize > v.byteLength) return null

  let at = centralOffset
  const centralEnd = centralOffset + centralSize
  const out: ZipEntry[] = []
  for (let i = 0; i < count; i++) {
    if (at + 46 > centralEnd || v.getUint32(at, true) !== CEN_SIG) return null
    const nameLen = v.getUint16(at + 28, true)
    const extraLen = v.getUint16(at + 30, true)
    const commentLen = v.getUint16(at + 32, true)
    const next = at + 46 + nameLen + extraLen + commentLen
    if (next > centralEnd) return null
    const flags = v.getUint16(at + 8, true)
    /*
      ⚠️ 条目名不能硬按 UTF-8 解，也不能留着反斜杠 —— 这两条 unzip.ts 早就写对了，
      这个解析器一直是另一套。后果：
        · 中文 Windows 打的包（无 UTF-8 标志、名字是 GBK）会解成一串 U+FFFD，
          再 te.encode() 写回去就是另一个名字，游戏运行时找不到自己的数据文件；
          同一个包里两个不同的中文名还会塌成**同一串**替换符 → 重名条目互相覆盖。
        · 老式 Windows 打包器用 `\` 当分隔符，按 `/` 切推不出任何父目录 →
          js-dos 的解包器不补父目录 → 写文件 ENOENT → DOSBox 退出，**而且不发任何 error 事件**。
      顺带把 macOS 归档产生的 __MACOSX / ._* 一起滤掉，别让它们进游戏盘。
    */
    const name = decodeZipName(new Uint8Array(buf, at + 46, nameLen), Boolean(flags & 0x800)).replace(/\\/g, '/')
    const compressedSize = v.getUint32(at + 20, true)
    const uncompressedSize = v.getUint32(at + 24, true)
    const localOffset = v.getUint32(at + 42, true)
    // 这套轻量重打包器不实现 ZIP64；哨兵值不能当成 4 GiB 内的真实条目长度。
    if (compressedSize === ZIP32_MAX || uncompressedSize === ZIP32_MAX || localOffset === ZIP32_MAX) return null
    if (localOffset + 30 > v.byteLength || v.getUint32(localOffset, true) !== 0x04034b50) return null
    const dataStart = localOffset + 30 + v.getUint16(localOffset + 26, true) + v.getUint16(localOffset + 28, true)
    if (dataStart > v.byteLength || dataStart + compressedSize > v.byteLength) return null
    if (name.startsWith('__MACOSX/') || name.split('/').pop()?.startsWith('._')) {
      at = next
      continue
    }
    out.push({
      name,
      flags,
      method: v.getUint16(at + 10, true),
      crc: v.getUint32(at + 16, true),
      compressedSize,
      uncompressedSize,
      localOffset,
      centralOffset: at,
    })
    at = next
  }
  if (at > centralEnd) return null
  return out
}

/**
 * 读取 ZIP 里的一个小文件，给启动前的兼容补丁使用。
 *
 * 不把 ZipEntry 暴露出去：调用方只该关心「包里这份文件的真实名字和解压后字节」，
 * 不能绕过本文件里的路径归一化、压缩算法与 CRC 校验各自再写一套 ZIP 解析器。
 */
export async function readZipFile(
  buf: ArrayBuffer,
  wantedPath: string,
): Promise<{ path: string; data: Uint8Array<ArrayBuffer> } | null> {
  const wanted = safeArchivePath(wantedPath)
  if (!wanted) throw new Error(`要读取的 DOS 压缩包路径不安全：${wantedPath}`)
  const parsed = readZipEntries(buf)
  if (!parsed) throw new Error('DOS ROM 不是一个可读的 ZIP')
  const entries = normalizeArchiveEntries(parsed)
  assertRepackable(entries)
  const entry = entries.find((candidate) => !candidate.name.endsWith('/') && candidate.name.toLowerCase() === wanted.toLowerCase())
  if (!entry) return null
  const data = await extractZipEntry(buf, {
    name: entry.name,
    method: entry.method,
    compressedSize: entry.compressedSize,
    uncompressedSize: entry.uncompressedSize,
    crc32: entry.crc,
    offset: entry.localOffset,
  })
  return { path: entry.name, data: data as Uint8Array<ArrayBuffer> }
}

/** 取某条目「压缩后」的原始字节：本地头的长度字段跟中央目录可能不一样，必须现读 */
function rawData(buf: ArrayBuffer, e: ZipEntry): Uint8Array<ArrayBuffer> {
  const v = new DataView(buf)
  const nameLen = v.getUint16(e.localOffset + 26, true)
  const extraLen = v.getUint16(e.localOffset + 28, true)
  const start = e.localOffset + 30 + nameLen + extraLen
  return new Uint8Array(buf, start, e.compressedSize)
}

/* ---------------- zip 写 ---------------- */

interface OutEntry {
  name: string
  method: number
  crc: number
  compressedSize: number
  uncompressedSize: number
  data: Uint8Array<ArrayBuffer>
}

/**
 * 拼出 ZIP 的所有分片。`buildZip` 和 `buildZipBytes` 共用。
 *
 * ⚠️ 为什么要有 `buildZipBytes`：Windows 客体那条路以前是
 * `buildZip()` → Blob → `await blob.arrayBuffer()` → Uint8Array，
 * 一份几十到几百 MB 的游戏包因此在堆上同时存在**三份**（原 ArrayBuffer、Blob、读回来的字节），
 * 再加上近百 MB 的系统镜像那两份，`Dos()` 被调用的那一刻峰值轻松三四百 MB。
 * 手机上这就是「加载到一半页面白掉」—— 标签页被系统回收，玩家看不到任何错误。
 * 直接拼字节能省掉一整份。
 */
function zipParts(entries: OutEntry[]): Uint8Array<ArrayBuffer>[] {
  if (entries.length > ZIP32_MAX_ENTRIES) {
    throw new Error(`DOS 压缩包文件过多（${entries.length} 个）；当前浏览器打包器不支持 ZIP64`)
  }
  const parts: Uint8Array<ArrayBuffer>[] = []
  const central: Uint8Array<ArrayBuffer>[] = []
  let offset = 0

  for (const e of entries) {
    const name = te.encode(e.name) as Uint8Array<ArrayBuffer>
    if (name.length > 0xffff) throw new Error(`DOS 压缩包路径过长：${e.name}`)
    if (e.compressedSize !== e.data.length) {
      throw new Error(`DOS 压缩包条目长度不一致：${e.name}`)
    }
    if (e.compressedSize > ZIP32_MAX || e.uncompressedSize > ZIP32_MAX) {
      throw new Error(`DOS 压缩包条目超过 4 GB；当前浏览器打包器不支持 ZIP64：${e.name}`)
    }
    const local = new Uint8Array(30 + name.length)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true) // version needed
    /*
      条目名是 TextEncoder 生成的 UTF-8，必须打通用标志 bit 11。
      以前这里写 0：ASCII 游戏看不出来，中文文件名却会被解包器按本地代码页再解一次，
      轻则乱码，重则游戏运行时找不到数据文件。bit 3 仍保持关闭，因为长度已经写在头里。
    */
    lv.setUint16(6, 0x0800, true)
    lv.setUint16(8, e.method, true)
    lv.setUint16(10, 0, true) // 时间
    lv.setUint16(12, 0x21, true) // 日期（1980-01-01）
    lv.setUint32(14, e.crc, true)
    lv.setUint32(18, e.compressedSize, true)
    lv.setUint32(22, e.uncompressedSize, true)
    lv.setUint16(26, name.length, true)
    lv.setUint16(28, 0, true)
    local.set(name, 30)

    parts.push(local, e.data)

    const cen = new Uint8Array(46 + name.length)
    const cv = new DataView(cen.buffer)
    cv.setUint32(0, CEN_SIG, true)
    cv.setUint16(4, 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(8, 0x0800, true)
    cv.setUint16(10, e.method, true)
    cv.setUint16(12, 0, true)
    cv.setUint16(14, 0x21, true)
    cv.setUint32(16, e.crc, true)
    cv.setUint32(20, e.compressedSize, true)
    cv.setUint32(24, e.uncompressedSize, true)
    cv.setUint16(28, name.length, true)
    cv.setUint32(42, offset, true)
    cen.set(name, 46)
    central.push(cen)

    offset += local.length + e.data.length
    if (offset > ZIP32_MAX) {
      throw new Error('DOS 压缩包超过 4 GB；当前浏览器打包器不支持 ZIP64')
    }
  }

  const centralSize = central.reduce((n, c) => n + c.length, 0)
  if (centralSize > ZIP32_MAX || offset + centralSize + 22 > ZIP32_MAX) {
    throw new Error('DOS 压缩包超过 4 GB；当前浏览器打包器不支持 ZIP64')
  }
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, EOCD_SIG, true)
  ev.setUint16(8, entries.length, true)
  ev.setUint16(10, entries.length, true)
  ev.setUint32(12, centralSize, true)
  ev.setUint32(16, offset, true)

  return [...parts, ...central, eocd]
}

function buildZip(entries: OutEntry[]): Blob {
  return new Blob(zipParts(entries) as BlobPart[], { type: 'application/zip' })
}

/**
 * 生成只含配置的极小 js-dos bundle。
 *
 * js-dos 的 Player API 只有从 `url` 加载 bundle 时才会建立 changes key、调用
 * `fsChanges.pull/push`；直接传 `dosboxConf + initFs` 时它把 changes URL 固定成 null，
 * `props.save()` 会永远返回 false。Sockdrive 仍要把大型系统层放在 initFs，因而用这个
 * 几百字节的引导包走 url 入口，再把真正配置作为最后一层覆盖进去。
 */
export function makeJsdosConfigBundle(dosboxConf: string): Blob {
  const conf = dosboxConf.replace(/\r\n?/g, '\n').trim()
  if (!conf || !/^\s*\[[^\]]+\]\s*$/m.test(conf)) throw new Error('js-dos 引导配置为空或格式无效')
  const bytes = te.encode(`${conf}\n`) as Uint8Array<ArrayBuffer>
  const empty = new Uint8Array(0) as Uint8Array<ArrayBuffer>
  return buildZip([
    { name: '.jsdos/', method: 0, crc: 0, compressedSize: 0, uncompressedSize: 0, data: empty },
    {
      name: '.jsdos/dosbox.conf',
      method: 0,
      crc: crc32(bytes),
      compressedSize: bytes.length,
      uncompressedSize: bytes.length,
      data: bytes,
    },
  ])
}

/**
 * PC-98 游戏盘未必带 DOS 系统文件，不能一律交给 BIOS 当启动盘；《魔法の塔》的 FDI
 * 就只有游戏文件与 AUTOEXEC.BAT。FDI 头后的扇区数据改以 RAW IMG 挂到 A:，让 DOSBox-X
 * 内置 DOS 执行盘里的 AUTOEXEC。JSPI 核心由适配器按局选择，避免 Asyncify 在 PC-98 下陷阱。
 */
const PC98_FDI_BUNDLE_NAME = '8BITGO.IMG'

/**
 * FDI 的头很小，但不能只凭扩展名把一个 HTML 错误页 / 半截下载交给 DOSBox-X：
 * 后者通常只给黑屏。这里只核对格式中稳定的头长、数据偏移和盘数据长度，不臆测机型。
 */
function pc98FdiData(name: string, buf: ArrayBuffer): Uint8Array<ArrayBuffer> {
  if (!isPc98FdiFileName(name)) throw new Error('PC-98 模式只接受单个 .fdi 软盘镜像')
  if (buf.byteLength < 48) throw new Error('PC-98 FDI 镜像过小或下载不完整')
  const view = new DataView(buf)
  if (view.getUint32(0, true) !== 0 || view.getUint16(4, true) < 48) {
    throw new Error('PC-98 文件不是有效的 FDI 软盘镜像')
  }
  const dataOffset = view.getUint32(8, true)
  const dataSize = view.getUint32(12, true)
  if (dataOffset < 48 || dataSize === 0 || dataOffset > buf.byteLength || dataSize > buf.byteLength - dataOffset) {
    throw new Error('PC-98 FDI 镜像的磁盘数据范围无效或下载不完整')
  }
  return new Uint8Array(buf, dataOffset, dataSize) as Uint8Array<ArrayBuffer>
}

/** PC-98 的 machine 与启动盘挂载流程由站点固定；普通 DOS 的高级调参仍可安全复用。 */
function pc98ConfigOverride(override?: string): string | undefined {
  if (!override?.trim()) return undefined
  const machine = parseDosboxConfigOverride(override).entries.find(
    (entry) => entry.section === 'dosbox' && entry.key.replace(/[\s_-]+/g, ' ').trim() === 'machine',
  )
  if (machine) throw new Error('PC-98 模式的 [dosbox] machine 由站点固定为 pc98，不能覆盖')
  return override
}

/** HDI 头记录真实几何参数，启动时必须保留头和扇区的原始排列。 */
export function assertPc98HdiImage(buf: ArrayBuffer): void {
  if (buf.byteLength < 32) throw new Error('PC-98 HDI 镜像过小或下载不完整')
  const v = new DataView(buf)
  const offset = v.getUint32(8, true)
  const size = v.getUint32(12, true)
  const sector = v.getUint32(16, true)
  const sectors = v.getUint32(20, true)
  const heads = v.getUint32(24, true)
  const cylinders = v.getUint32(28, true)
  if (v.getUint32(0, true) !== 0 || offset < 32 || !size || offset > buf.byteLength || size > buf.byteLength - offset ||
      ![256, 512, 1024, 2048, 4096].includes(sector) || !sectors || !heads || !cylinders ||
      sector * sectors * heads * cylinders !== size) {
    throw new Error('PC-98 HDI 头、磁盘几何或数据长度无效')
  }
}

export function makePc98FdiBundle(name: string, buf: ArrayBuffer, configOverride?: string): BundleResult {
  if (!isPc98FdiFileName(name)) throw new Error('PC-98 软盘模式只接受单个 .fdi 镜像')
  return makePc98DiskBundle(name, buf, configOverride)
}

/** 按介质类型选择启动方式，HDI 必须作为第一块硬盘挂载。 */
export function makePc98DiskBundle(name: string, buf: ArrayBuffer, configOverride?: string): BundleResult {
  const kind = pc98DiskKind(name)
  if (!kind) throw new Error('PC-98 模式只接受 .fdi 软盘或 .hdi 硬盘镜像')
  if (kind === 'hdi') assertPc98HdiImage(buf)
  const image = kind === 'fdi' ? pc98FdiData(name, buf) : new Uint8Array(buf) as Uint8Array<ArrayBuffer>
  const diskName = kind === 'fdi' ? PC98_FDI_BUNDLE_NAME : '8BITGO.HDI'
  const base = [
    '[sdl]',
    'autolock=false',
    '',
    '[dosbox]',
    'machine=pc98',
    '',
    '[cpu]',
    // PC-98 软件常依赖 CPU 节奏；auto 会在保护模式软件中放开，普通游戏也不会被硬锁死。
    'cycles=auto',
    '',
    '[pc98]',
    // DOSBox-X 默认 2.5MHz；官方说明只有少数游戏需要 5MHz，未验证前不强行改时钟。
    'pc-98 start gdc at 5mhz=false',
    '',
    '[mixer]',
    'rate=44100',
    'blocksize=1024',
    'prebuffer=25',
    '',
    '[autoexec]',
    // js-dos 把 bundle 文件解压到虚拟文件系统根目录，而 DOSBox-X 的当前目录不保证是根目录。
    // FDI 可能只有 AUTOEXEC，挂到 A: 后由内置 DOS 执行；HDI 则从硬盘启动。
    // DOSBox-X 从宿主 VFS 查找镜像，不能给根目录文件加 Unix 根路径前缀。
    ...(kind === 'fdi'
      ? [`imgmount a ${diskName} -t floppy`, 'a:', 'if exist AUTOEXEC.BAT AUTOEXEC.BAT']
      : [`imgmount c ${diskName}`, 'boot c:']),
    '',
  ].join('\n')
  const config = te.encode(mergeDosboxConfigOverride(base, pc98ConfigOverride(configOverride))) as Uint8Array<ArrayBuffer>
  const empty = new Uint8Array(0) as Uint8Array<ArrayBuffer>
  return {
    blob: buildZip([
      { name: '.jsdos/', method: 0, crc: 0, compressedSize: 0, uncompressedSize: 0, data: empty },
      {
        name: '.jsdos/dosbox.conf',
        method: 0,
        crc: crc32(config),
        compressedSize: config.length,
        uncompressedSize: config.length,
        data: config,
      },
      {
        name: diskName,
        // 磁盘已按扇区组织，重压会增加浏览器启动时间和内存占用。
        method: 0,
        crc: crc32(image),
        compressedSize: image.length,
        uncompressedSize: image.length,
        data: image,
      },
    ]),
    executable: null,
    passthrough: false,
  }
}

/** 和 buildZip 同样的字节，但不经过 Blob —— 少复制一整份包，见 zipParts 的注释 */
function buildZipBytes(entries: OutEntry[]): Uint8Array<ArrayBuffer> {
  const parts = zipParts(entries)
  const total = parts.reduce((n, part) => n + part.length, 0)
  const out = new Uint8Array(total) as Uint8Array<ArrayBuffer>
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

/**
 * 整包 Windows 客体的可写游戏盘映射到 `GAME/`，而 qcow2 系统盘也是同一虚拟文件系统里的大文件。
 * js-dos 的普通 `persist()` 会把文件系统差异打包；这里先把差异限制在游戏盘，再交给存档层，
 * 这样既能保住 AoE 一类写在安装目录里的存档，也不会把系统镜像、注册表或用户目录上传/回放。
 */
export function filterWindowsGuestSaveChanges(input: Uint8Array | ArrayBuffer): Uint8Array<ArrayBuffer> | null {
  const view = input instanceof Uint8Array ? input : new Uint8Array(input)
  // readZipEntries 以 ArrayBuffer 为坐标；传输层目前给整段 buffer，但保留对 subarray 的安全处理。
  const bytes = view.byteOffset === 0 && view.byteLength === view.buffer.byteLength
    ? view
    : view.slice()
  const parsed = readZipEntries(bytes.buffer as ArrayBuffer)
  if (!parsed) throw new Error('Windows 游戏存档不是可读取的 ZIP 差异包')
  const entries = normalizeArchiveEntries(parsed)
  assertRepackable(entries)

  const gameFiles = entries.filter((entry) =>
    !entry.name.endsWith('/') && entry.name.toLowerCase().startsWith(`${WINDOWS_GAME_ROOT.toLowerCase()}/`),
  )
  if (gameFiles.length === 0) return null

  const selected = new Map<string, ZipEntry>()
  const directories = new Map<string, string>()
  directories.set(`${WINDOWS_GAME_ROOT.toLowerCase()}/`, `${WINDOWS_GAME_ROOT}/`)
  for (const entry of gameFiles) {
    const segments = entry.name.split('/')
    for (let i = 1; i < segments.length; i++) {
      const path = `${segments.slice(0, i).join('/')}/`
      directories.set(path.toLowerCase(), path)
    }
    selected.set(entry.name.toLowerCase(), entry)
  }

  const empty = new Uint8Array(0) as Uint8Array<ArrayBuffer>
  const out: OutEntry[] = [...directories.values()]
    .sort((a, b) => a.split('/').length - b.split('/').length || (a < b ? -1 : 1))
    .map((name) => ({ name, method: 0, crc: 0, compressedSize: 0, uncompressedSize: 0, data: empty }))
  for (const entry of selected.values()) {
    out.push({
      name: entry.name,
      method: entry.method,
      crc: entry.crc,
      compressedSize: entry.compressedSize,
      uncompressedSize: entry.uncompressedSize,
      data: rawData(bytes.buffer as ArrayBuffer, entry),
    })
  }
  return buildZipBytes(out)
}

/** 合并同一游戏的增量差异；后写入的同路径文件覆盖旧版，未再次改写的存档槽继续保留。 */
export function mergeWindowsGuestSaveChanges(
  previous: Uint8Array | null,
  incoming: Uint8Array,
): Uint8Array | null {
  const next = filterWindowsGuestSaveChanges(incoming)
  if (!next) return previous ? filterWindowsGuestSaveChanges(previous) : null
  if (!previous) return next

  const oldBytes = previous.byteOffset === 0 && previous.byteLength === previous.buffer.byteLength
    ? previous
    : previous.slice()
  const oldEntries = readZipEntries(oldBytes.buffer as ArrayBuffer)
  const newEntries = readZipEntries(next.buffer as ArrayBuffer)
  if (!oldEntries || !newEntries) throw new Error('Windows 游戏存档差异包损坏')
  const merged = new Map<string, { bytes: Uint8Array<ArrayBuffer>; entry: ZipEntry }>()
  const append = (source: Uint8Array, entries: ZipEntry[]) => {
    const normalized = normalizeArchiveEntries(entries)
    assertRepackable(normalized)
    for (const entry of normalized) {
      if (entry.name.endsWith('/')) continue
      if (!entry.name.toLowerCase().startsWith(`${WINDOWS_GAME_ROOT.toLowerCase()}/`)) {
        throw new Error('Windows 游戏存档包含游戏盘以外的文件')
      }
      merged.set(entry.name.toLowerCase(), { entry, bytes: rawData(source.buffer as ArrayBuffer, entry) })
    }
  }
  append(oldBytes, oldEntries)
  append(next, newEntries)

  // 重新过滤并合成目录，避免从旧归档保留任何游戏盘外文件。
  const all = [...merged.values()]
  const directories = new Map<string, string>([[`${WINDOWS_GAME_ROOT.toLowerCase()}/`, `${WINDOWS_GAME_ROOT}/`]])
  for (const { entry } of all) {
    const parts = entry.name.split('/')
    for (let i = 1; i < parts.length; i++) {
      const path = `${parts.slice(0, i).join('/')}/`
      directories.set(path.toLowerCase(), path)
    }
  }
  assertNoPathCollisions(
    [...directories.values(), ...all.map(({ entry }) => entry)].map((entry) => ({ name: typeof entry === 'string' ? entry : entry.name })),
    'Windows 游戏存档合并',
  )
  const empty = new Uint8Array(0) as Uint8Array<ArrayBuffer>
  const out: OutEntry[] = [...directories.values()]
    .sort((a, b) => a.split('/').length - b.split('/').length || (a < b ? -1 : 1))
    .map((name) => ({ name, method: 0, crc: 0, compressedSize: 0, uncompressedSize: 0, data: empty }))
  for (const { entry, bytes } of all) {
    out.push({
      name: entry.name,
      method: entry.method,
      crc: entry.crc,
      compressedSize: entry.compressedSize,
      uncompressedSize: entry.uncompressedSize,
      data: bytes,
    })
  }
  return buildZipBytes(out)
}

/* ---------------- dosbox.conf ---------------- */

const RUNNABLE = /\.(exe|com|bat)$/i
/**
 * 一看就不是游戏本体的东西，排在后面。
 * 后半截（eval / order / regist / vendor / catalog）是共享软件时代的常客：
 * 「做一份评估版软盘给朋友」「打印订购单」之类的随包工具。
 * Paranoid 就是教训 —— 包里 MAKEEVAL.COM 和 PARANOID.COM 打分打成平手，
 * 按 zip 里的顺序取第一个，玩家点开游戏看到的是个安装界面。
 * ⚠️ 别把 demo 加进来：太多游戏本体就叫 XXDEMO.EXE。
 */
const NOT_GAME = /(^|\/)_?(install|setup|config|setsound|readme|uninst|dos4gw|cwsdpmi|eval|order|regist|vendor|catalog|ibmbio|ibmdos|msdos|command)/i
/**
 * 名字完全等于这些的程序几乎不会是入口：结局动画（三国志 III 的 END.EXE）、
 * 看说明文档的小工具（英雄无敌 1 的 SVIEW.EXE）、用 debug 打补丁的脚本（FIXIT.BAT）。
 * 只按整个文件名匹配，ENDLESS.EXE / VIEWER2.EXE 之类不受影响。
 */
const NOT_ENTRY = /(^|\/)(end|ending|s?view|fixit)\.(exe|com|bat)$/i

/**
 * 启动程序候选。只有名字时退化成旧的按名打分；带上大小和内容（见 executableCandidates）
 * 才能用下面三条只看文件本身的信号 —— 2026-11-15 线上普查里按名打分猜错了四款：
 * 英雄无敌 1 → SVIEW.EXE、主题医院繁体 → S.BAT（只起 IPX 服务器）、
 * Castle Wolfenstein → FIXIT.BAT（debug 打补丁）、三国志 III → END.EXE（结局动画）。
 */
export interface ExecutableCandidate {
  name: string
  /** 解压后大小 */
  size?: number
  /** .bat 全文、或小于 LAUNCHER_MAX_BYTES 的 .exe/.com 原始字节 */
  content?: Uint8Array
  /** .exe 的新式头签名：PE / NE 是 Windows 程序，LE / LX 是 DOS 扩展器；没有新式头为 undefined */
  format?: 'PE' | 'NE' | 'LE' | 'LX'
}

/** 读 MZ 头判断是不是 Windows 程序。重定位表偏移 < 0x40 的老式 EXE 没有新式头，0x3C 处是随机数据 */
export function exeFormat(head: Uint8Array): ExecutableCandidate['format'] {
  if (head.length < 0x40 || head[0] !== 0x4d || head[1] !== 0x5a) return undefined
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength)
  if (view.getUint16(0x18, true) < 0x40) return undefined
  const at = view.getUint32(0x3c, true)
  if (at + 2 > head.length) return undefined
  const sig = String.fromCharCode(head[at], head[at + 1])
  return sig === 'PE' || sig === 'NE' || sig === 'LE' || sig === 'LX' ? sig : undefined
}

/** 只有这么小的 .exe/.com 才当成可能的启动器去看内容；大程序里顺带出现文件名不说明什么 */
export const LAUNCHER_MAX_BYTES = 64 * 1024
/** .bat 超过这个就不读了：启动脚本不会有这么长 */
export const BATCH_MAX_BYTES = 16 * 1024

const latin1 = (bytes: Uint8Array) => {
  let out = ''
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i])
  return out
}
const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const baseOf = (path: string) => path.split('/').pop()!

/**
 * 从文件列表里猜一个启动程序。
 * hint 是包的文件名（去掉扩展名和语言后缀），可执行文件和它同名的几乎必是本体 ——
 * paranoid.zip 里的 PARANOID.COM、doom.zip 里的 DOOM.EXE。这是最强的信号，
 * 比任何后缀加分都可靠，所以给的分也最高。
 *
 * 有大小 / 内容时再加四条。⚠️ 它们只能在**同类之间**分高下，不能盖过「调用了包内程序的 BAT」：
 * 第一版让大小封顶 +3、启动器 +5，回放线上 67 款时把主题公园 PARK.BAT、英雄无敌 2 START.BAT
 * 这类作者写好的启动脚本全换成了 MAIN.EXE / 编辑器 / 安装程序。所以：
 * - 大小：只给 ≥512KB 的大主程序 +0.6（≥2MB +0.9），够在几个 EXE 之间挑出主程序，
 *   又不让几百 KB 的编辑器盖过 1～2KB 的启动壳（RA.EXE、CC.COM）；
 * - 启动器：小 .exe/.com 里写着包内两个以上别的程序名（KOEI.COM → FMDRV / OPEN / MAIN / END），+1.5，
 *   仍低于有效 BAT；
 * - Windows 程序：PE / NE 头的 EXE 在纯 DOS 里跑不起来（红警的 RA95.EXE、英雄无敌 2 的 HEROES2W.EXE），-6；
 * - 批处理：调用了包内程序 +1；一个也没调用、也不换盘（ARENA.BAT 会切到光盘 D:）的 BAT
 *   只是工具脚本（ipxnet、debug 补丁），-8。
 */
export function pickExecutable(input: readonly (string | ExecutableCandidate)[], hint?: string): string | null {
  const candidates = input
    .map((item) => (typeof item === 'string' ? { name: item } : item))
    .filter((c) => RUNNABLE.test(c.name) && !c.name.startsWith('.jsdos/'))
  if (candidates.length === 0) return null
  // need-for-speed.en.zip → need-for-speed；比对时去掉连字符差异（NEED4SPD 这类缩写救不了，不强求）
  const base = (hint ?? '').replace(/\.[^.]+$/, '').replace(/\.(zh-Han[st]|en|ja|fr|de|es|it)$/i, '')
  const norm = (x: string) => x.toLowerCase().replace(/[-_ ]/g, '')
  const wanted = norm(base)
  // 「游戏程序」：别的脚本 / 启动器引用到它才算数。系统文件、安装器、DOS4GW 不算
  const gamePrograms = candidates.filter((c) => !NOT_GAME.test(c.name))
  const referencesIn = (text: string, self: string, withExtension: boolean) => {
    const found = new Set<string>()
    for (const other of gamePrograms) {
      if (other.name === self) continue
      const file = baseOf(other.name)
      const stem = file.replace(/\.[^.]+$/, '')
      /*
        单字母程序名（金庸群侠传的 Z.COM、主题医院的 S.BAT）在文本里到处都是，还会撞上 c: 这类盘符，
        所以只认「行首当命令」的写法：`z`、`@z`、`call z.bat`。
      */
      const pattern = withExtension
        ? new RegExp(`(^|[^A-Za-z0-9_])${escapeRe(file)}($|[^A-Za-z0-9_])`, 'i')
        : stem.length < 2
          ? new RegExp(`^\\s*@?\\s*(call\\s+)?${escapeRe(stem)}(\\.(exe|com|bat))?(\\s|$)`, 'im')
          : new RegExp(`(^|[^A-Za-z0-9_~!$#%&-])${escapeRe(stem)}(\\.(exe|com|bat))?($|[^A-Za-z0-9_~!$#%&-])`, 'i')
      if (pattern.test(text)) found.add(file.toLowerCase())
    }
    return found.size
  }
  const score = (c: ExecutableCandidate) => {
    const n = c.name
    let s = 0
    const stem = norm(baseOf(n).replace(/\.[^.]+$/, ''))
    if (wanted && stem === wanted) s += 6
    if (NOT_GAME.test(n)) s -= 10
    if (NOT_ENTRY.test(n)) s -= 6
    const bat = /\.bat$/i.test(n)
    if (bat) s += 3 // 作者自己写的启动批处理通常最靠谱
    else s += 2 // .com 和 .exe 在 DOS 里同级，以前漏了 .com，才会出现平局
    // 只奖励真正的大主程序：红警 RA.EXE、命令与征服 CC.COM 是 1～2KB 的启动壳，几百 KB 的
    // 地图工具 / 编辑器（RUNMAP.EXE、CCEDIT.EXE）不能靠大小反超它们
    if (!bat && c.size && c.size >= 512 * 1024) s += c.size >= 2 * 1024 * 1024 ? 0.9 : 0.6
    if (c.format === 'PE' || c.format === 'NE') s -= 6
    if (c.content) {
      const text = latin1(c.content)
      if (bat) {
        // 去掉注释和 echo 行，免得「echo Type SC2000 to play」这种说明文字被当成调用
        const body = text
          .split(/\r?\n/)
          .filter((line) => !/^\s*@?\s*(rem\b|::|echo\b)/i.test(line))
          .join('\n')
        const calls = referencesIn(body, n, false)
        const switchesDrive = /^\s*@?\s*[a-z]:\s*$/im.test(body) || /\b[a-z]:\\/i.test(body)
        if (calls > 0) s += 1
        else if (!switchesDrive) s -= 8
      } else if (c.content.length <= LAUNCHER_MAX_BYTES && referencesIn(text, n, true) >= 2) {
        s += 1.5
      }
    }
    s -= (n.split('/').length - 1) * 2 // 越靠近根目录越可能是主程序
    s -= n.length * 0.01
    return s
  }
  return candidates
    .map((c) => ({ c, s: score(c) }))
    .sort((a, b) => b.s - a.s)[0].c.name
}

/**
 * 给 pickExecutable 准备带大小和内容的候选。只解 .bat 和小于 64KB 的 .exe/.com，
 * 一个包最多读 256 个：模拟城市 2000 那种带几十个 VESA 小驱动的包也就多解几十 KB。
 * 读失败（加密、坏条目）就只给名字，不影响原来的按名打分。
 */
export async function executableCandidates(entries: readonly ZipEntry[], buf: ArrayBuffer): Promise<ExecutableCandidate[]> {
  const out: ExecutableCandidate[] = []
  let read = 0
  for (const e of entries) {
    if (e.name.endsWith('/') || !RUNNABLE.test(e.name) || e.name.startsWith('.jsdos/')) continue
    const candidate: ExecutableCandidate = { name: e.name, size: e.uncompressedSize }
    const limit = /\.bat$/i.test(e.name) ? BATCH_MAX_BYTES : LAUNCHER_MAX_BYTES
    if (e.uncompressedSize > 0 && e.uncompressedSize <= limit && read < 256) {
      read++
      try {
        candidate.content = await extractZipEntry(buf, {
          name: e.name,
          method: e.method,
          compressedSize: e.compressedSize,
          uncompressedSize: e.uncompressedSize,
          crc32: e.crc,
          offset: e.localOffset,
        }, limit)
      } catch {
        /* 只按名字打分 */
      }
    }
    if (/\.exe$/i.test(e.name) && e.uncompressedSize >= 0x40) {
      try {
        const head = candidate.content ?? await readZipEntryHead(buf, e, EXE_HEAD_BYTES)
        candidate.format = exeFormat(head)
      } catch {
        /* 读不出头就不判断格式 */
      }
    }
    out.push(candidate)
  }
  return out
}

/* ---------------- 光盘镜像自动挂载 ---------------- */

/**
 * 包里光盘镜像的自动挂载命令（2026-11-15）。
 *
 * 以前只有匕首雨、竞技场在 dosGameCompatibility 里按 slug 写死 imgmount，其余带镜像的包
 * （雷神之锤的 CD/QUAKE.cue + OGG 音轨、凯撒 II 的 CloneCD 镜像）从来没挂上，配乐和光盘素材都没有。
 * 只在**认得出唯一一张盘**时才挂，多张盘、找不到数据文件都返回 null（行为和以前一样）：
 * - 一个 .cue：FILE 行的文件名按包内真实大小写改写（宿主文件系统区分大小写，QUAKE.cue 写的是
 *   track01.iso，包里却是 Track01.iso）；需要改写就另存一份 `.8bitgo.cue`，原文件不动；
 * - 没有 .cue、有一个 .ccd + 同名 .img：按 CCD 的 [TRACK n] 生成 cue（竞技场手写的那份就是这个格式）；
 * - 只有一个 .iso：直接挂。
 * 挂载失败时 DOSBox 只打一行错误、接着跑 autoexec，游戏照常启动，不会比不挂更糟。
 */
export interface AutoDiscMount {
  command: string
  /** 需要新写进包里的 cue */
  cue?: OutEntry
}

const DISC_TEXT_MAX_BYTES = 64 * 1024

export async function autoDiscMount(
  entries: readonly ZipEntry[],
  buf: ArrayBuffer,
  taken: ReadonlySet<string> = new Set(),
): Promise<AutoDiscMount | null> {
  const files = entries.filter((e) => !e.name.endsWith('/') && !e.name.startsWith('.jsdos/'))
  const byLower = new Map(files.map((e) => [e.name.toLowerCase(), e]))
  const dirOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '')
  const readText = async (e: ZipEntry) => {
    if (e.uncompressedSize > DISC_TEXT_MAX_BYTES) return null
    const bytes = await extractZipEntry(buf, {
      name: e.name,
      method: e.method,
      compressedSize: e.compressedSize,
      uncompressedSize: e.uncompressedSize,
      crc32: e.crc,
      offset: e.localOffset,
    }, DISC_TEXT_MAX_BYTES)
    return latin1(bytes)
  }
  // 只在路径带空格时才加引号（凯撒 II 的「Caesar II」）；其余保持和匕首雨 / 竞技场已验证过的裸写法一致
  const mount = (path: string) => `imgmount d ${/\s/.test(path) ? `"${path}"` : path} -t iso`
  const newCue = (beside: string, text: string): AutoDiscMount | null => {
    const path = `${beside.replace(/\.[^./]+$/, '')}.8bitgo.cue`
    if (taken.has(path.toLowerCase()) || byLower.has(path.toLowerCase())) return null
    const data = te.encode(text) as Uint8Array<ArrayBuffer>
    return {
      command: mount(path),
      cue: { name: path, method: 0, crc: crc32(data), compressedSize: data.length, uncompressedSize: data.length, data },
    }
  }

  const cues = files.filter((e) => /\.cue$/i.test(e.name))
  if (cues.length > 1) return null
  if (cues.length === 1) {
    const cue = cues[0]
    const text = await readText(cue)
    if (!text) return null
    let rewritten = false
    let missing = false
    let dataFiles = 0
    const fixed = text.replace(/^(\s*FILE\s+)(?:"([^"]+)"|(\S+))/gim, (line, lead: string, quoted?: string, bare?: string) => {
      const ref = (quoted ?? bare ?? '').replace(/\\/g, '/')
      if (!ref || ref.startsWith('/') || ref.includes(':') || ref.split('/').includes('..')) {
        missing = true
        return line
      }
      const actual = byLower.get((dirOf(cue.name) + ref).toLowerCase())
      if (!actual) {
        missing = true
        return line
      }
      dataFiles++
      const relative = actual.name.slice(dirOf(cue.name).length)
      if (relative !== ref || !quoted) rewritten = true
      return `${lead}"${relative}"`
    })
    // 第一条 FILE 就是数据轨；它都缺了说明镜像不全，不挂。后面的音轨缺几条只是少几首配乐
    const firstFile = /^\s*FILE\s+(?:"([^"]+)"|(\S+))/im.exec(text)
    if (!firstFile || !dataFiles) return null
    const firstRef = (firstFile[1] ?? firstFile[2]).replace(/\\/g, '/')
    if (!byLower.has((dirOf(cue.name) + firstRef).toLowerCase())) return null
    if (!rewritten && !missing) return { command: mount(cue.name) }
    if (missing) {
      // 缺了的音轨整段删掉，免得 DOSBox 因为一条 FILE 打不开就整张盘挂载失败
      const kept: string[] = []
      let skip = false
      for (const line of fixed.split(/\r?\n/)) {
        const file = /^\s*FILE\s+(?:"([^"]+)"|(\S+))/i.exec(line)
        if (file) skip = !byLower.has((dirOf(cue.name) + (file[1] ?? file[2]).replace(/\\/g, '/')).toLowerCase())
        if (!skip) kept.push(line)
      }
      return newCue(cue.name, kept.join('\r\n'))
    }
    return newCue(cue.name, fixed)
  }

  const ccds = files.filter((e) => /\.ccd$/i.test(e.name))
  if (ccds.length > 1) return null
  if (ccds.length === 1) {
    const ccd = ccds[0]
    const image = byLower.get(ccd.name.replace(/\.ccd$/i, '.img').toLowerCase())
    if (!image) return null
    const text = await readText(ccd)
    if (!text) return null
    const tracks: { no: number; mode: string; index: Map<number, number> }[] = []
    let current: (typeof tracks)[number] | null = null
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim()
      const section = /^\[TRACK\s+(\d+)\]$/i.exec(line)
      if (section) {
        current = { no: Number(section[1]), mode: '', index: new Map() }
        tracks.push(current)
        continue
      }
      if (line.startsWith('[')) {
        current = null
        continue
      }
      if (!current) continue
      const mode = /^MODE\s*=\s*(\d+)$/i.exec(line)
      if (mode) current.mode = mode[1] === '0' ? 'AUDIO' : mode[1] === '2' ? 'MODE2/2352' : 'MODE1/2352'
      const index = /^INDEX\s+(\d+)\s*=\s*(\d+)$/i.exec(line)
      if (index) current.index.set(Number(index[1]), Number(index[2]))
    }
    const usable = tracks.filter((t) => t.mode && t.index.has(1)).sort((a, b) => a.no - b.no)
    if (!usable.length) return null
    const msf = (lba: number) => [Math.floor(lba / 4500), Math.floor((lba % 4500) / 75), lba % 75]
      .map((n) => String(n).padStart(2, '0'))
      .join(':')
    const lines = [`FILE "${image.name.slice(dirOf(ccd.name).length)}" BINARY`]
    for (const t of usable) {
      lines.push(`  TRACK ${String(t.no).padStart(2, '0')} ${t.mode}`)
      for (const [n, lba] of [...t.index].sort((a, b) => a[0] - b[0])) {
        lines.push(`    INDEX ${String(n).padStart(2, '0')} ${msf(lba)}`)
      }
    }
    return newCue(ccd.name, lines.join('\r\n') + '\r\n')
  }

  const isos = files.filter((e) => /\.iso$/i.test(e.name))
  return isos.length === 1 ? { command: mount(isos[0].name) } : null
}

/** 新式头偏移通常在 0x80～0x400，8KB 足够；比它更远的就当没有 */
const EXE_HEAD_BYTES = 8 * 1024

/** 只解出条目开头 n 字节：deflate 流读够就取消，不为了看 EXE 头把 1MB 主程序整个解一遍 */
async function readZipEntryHead(buf: ArrayBuffer, e: ZipEntry, n: number): Promise<Uint8Array> {
  const view = new DataView(buf)
  if (e.localOffset + 30 > buf.byteLength || view.getUint32(e.localOffset, true) !== 0x04034b50) {
    throw new Error('zip: 本地文件头损坏')
  }
  const start = e.localOffset + 30 + view.getUint16(e.localOffset + 26, true) + view.getUint16(e.localOffset + 28, true)
  const raw = new Uint8Array(buf, start, Math.min(e.compressedSize, buf.byteLength - start))
  if (e.method === 0) return raw.subarray(0, n)
  if (e.method !== 8) throw new Error(`zip: 不支持的压缩方式 ${e.method}`)
  const reader = rawDeflateStream(raw, e.crc, e.uncompressedSize).getReader()
  const out = new Uint8Array(Math.min(n, e.uncompressedSize))
  let filled = 0
  try {
    while (filled < out.length) {
      const { done, value } = await reader.read()
      if (done) break
      const take = Math.min(value.length, out.length - filled)
      out.set(value.subarray(0, take), filled)
      filled += take
    }
  } finally {
    void reader.cancel().catch(() => {})
  }
  return out.subarray(0, filled)
}

/**
 * 重打包之前先确认每个条目我们**搬得动**。
 *
 * 这两条路都是「压缩数据整段照抄」，只有 store(0) 和 deflate(8) 能被 js-dos 的 wasm
 * 解包器读回去。deflate64(9)、LZMA(14)、以及带密码的条目（通用标志 bit 0）照抄进去之后，
 * 解包会在那一条上断掉 —— `GAME/` 半空或全空，而 **js-dos 这一路不发任何 error 事件**：
 * 玩家看到的是一个闪一下就没的 DOS 框，状态却写着「运行中」。
 * 这里抛出来是在 `Dos()` 之前，能吃到那次自动重试，最后给玩家一句看得懂的话。
 * （同一个仓库的 unzip.ts:163 早就有这道关卡，重打包这条路一直没有。）
 */
function assertRepackable(entries: ZipEntry[]): void {
  const encrypted = entries.find((e) => e.flags & 0x1)
  if (encrypted) throw new Error(`ZIP 里的「${encrypted.name}」带密码，无法解包。请去掉密码后重新打包`)
  const bad = entries.find((e) => e.method !== 0 && e.method !== 8)
  if (bad) {
    throw new Error(
      `ZIP 里的「${bad.name}」用了不支持的压缩方式（method ${bad.method}）。` +
        '请用标准 deflate 重新打包（WinRAR/7-Zip 里选「普通」压缩，别用 deflate64 或 LZMA）',
    )
  }
}

/** 把整个游戏 ZIP 交给 DOSBox 前先量中央目录声明的展开总量，拦住 ZIP 炸弹与越限游戏包。 */
function assertDosArchiveExpansionBudget(
  entries: readonly ZipEntry[],
  extras: Iterable<{ path: string; data: Uint8Array }>,
  maxUnpackedBytes: number | undefined,
  singleFileBytes = 0,
): void {
  if (maxUnpackedBytes === undefined) return
  if (!Number.isSafeInteger(maxUnpackedBytes) || maxUnpackedBytes <= 0) {
    throw new RangeError('DOS 游戏包解压容量上限无效')
  }
  const extraFiles = [...extras]
  const replaced = new Set(extraFiles.map((extra) => extra.path.toLowerCase()))
  let total = entries.length ? 0 : singleFileBytes
  for (const entry of entries) {
    if (entry.name.endsWith('/') || replaced.has(entry.name.toLowerCase())) continue
    total += entry.uncompressedSize
    if (!Number.isSafeInteger(total) || total > maxUnpackedBytes) {
      throw new ZipExpansionLimitError('DOS ROM', maxUnpackedBytes)
    }
  }
  for (const extra of extraFiles) {
    total += extra.data.byteLength
    if (!Number.isSafeInteger(total) || total > maxUnpackedBytes) {
      throw new ZipExpansionLimitError('DOS ROM', maxUnpackedBytes)
    }
  }
}

/**
 * 路径的每一段是不是合法的 DOS 8.3 名。
 * 合法 → DOSBox 的 CD 能直接进；不合法（空格、超过 8 个字符、非法字符）
 * → 只能单独挂成另一个盘，详见 buildDosboxConf 里的注释。
 */
const DOS_83_SEGMENT = /^[A-Za-z0-9_^$~!#%&{}@'()-]{1,8}(\.[A-Za-z0-9_^$~!#%&{}@'()-]{1,3})?$/
function isDos83Path(path: string): boolean {
  const segments = path.split('/')
  return segments.length > 0 && segments.every((segment) => DOS_83_SEGMENT.test(segment))
}

/** 生成一份能跑起来的 dosbox.conf */
export function buildDosboxConf(exe: string | null, startupCommands?: string, launchArguments: readonly string[] = []): string {
  const dir = exe && exe.includes('/') ? exe.slice(0, exe.lastIndexOf('/')) : ''
  const file = exe ? exe.slice(exe.lastIndexOf('/') + 1) : ''
  const lines = [
    '[sdl]',
    'autolock=false',
    '',
    '[dosbox]',
    // 不能只依赖内核默认值：部分浏览器构建在只给精简配置时没有把完整 XMS 暴露给游戏。
    // Heroes II 这类 DOS4GW 游戏会在进图形界面前检查 XMS，失败时只留下一句“内存不足”。
    'memsize=16',
    '',
    '[cpu]',
    // auto：先按 DOS 时代的速度跑，遇到保护模式游戏自动放开
    'cycles=auto',
    '',
    '[mixer]',
    'rate=44100',
    'blocksize=1024',
    'prebuffer=25',
    '',
    '[dos]',
    // 显式打开三种 DOS 内存接口，避免普通 ZIP 因没有自带 dosbox.conf 而依赖运行时隐式默认值。
    'xms=true',
    'ems=true',
    'umb=true',
    '',
    // 只让 DOSBox 的 IPX 协议栈可用；浏览器 WebRTC peer 仍只在玩家开房 / 加入时建立，单机不产生联机流量。
    '[ipx]',
    'ipx=true',
    '',
    '[autoexec]',
    'mount c .',
    'c:',
  ]
  // 光盘先于程序挂载；若放到 EXE 后面，带光盘校验的游戏已经弹出无盘提示。
  if (startupCommands?.trim()) lines.push(...startupCommands.trim().replace(/\r\n?/g, '\n').split('\n'))
  /*
    ⚠️ 这里绝不能给 CD 加引号。
    DOSBox 的 CD 是 shell 内建命令，`DoCommand` 把整段原文直接交给 `CMD_CHDIR`，
    **不走** CommandLine 解析，也就不会剥引号——`cd "caeser"` 会真的去找一个
    叫 `"caeser"`（连引号一起）的目录，然后打印 `Unable to change to: "caeser".`。
    wdosbox.wasm 里的格式串是 `Unable to change to: %s.`，本身不含引号，
    屏幕上看到的那对引号就是参数自己带进去的。

    而带空格的目录加不加引号都进不去：空格在 DOS 文件名里本来就非法，
    DOSBox 只会提示你改用 `PRINCE~1` 这种 8.3 别名。所以两种情况要分开处理：
      · 名字本身就是合法 8.3 → 直接 `cd DIR`，不加引号；
      · 带空格 / 超长 / 带非法字符 → 把那层目录单独挂成 D: 盘。
        MOUNT 走的是 CommandLine 解析，**会**剥引号，是唯一稳的写法；
        C: 仍然留着，EXE 目录之外的数据照样能访问。

    麻烦的地方在于这一切发生在 DOSBox **正常启动之后**：ci-ready 照常到、遮罩照常撤，
    玩家对着一个 `C:\>` 提示符，没有任何错误提示。
    末尾那句 @echo 是同一个道理：真没跑起来时，黑屏至少变成一句人话。
  */
  if (dir) {
    if (isDos83Path(dir)) lines.push(`cd ${dir.replace(/\//g, '\\')}`)
    else {
      // 引号无法转义进 MOUNT 的参数；宁可在进游戏前报一句人话，也不能挂错目录。
      if (dir.includes('"')) throw new Error(`DOS 游戏目录名里带引号，无法挂载：${dir}`)
      lines.push(`mount d "./${dir}"`, 'd:')
    }
  }
  if (file) {
    /*
      DOSBox 的命令执行和上面的 CD 一样不会可靠地把长文件名 / 引号还原成宿主文件名。
      这里没有 ZIP 清单，算不出一个不会撞名的别名，所以宁可明确拒绝。makeJsdosBundle
      会先给这类启动文件补一个真实存在的 8.3 别名，再拿那个别名调用到这里。
    */
    if (!isDos83Path(file)) throw new Error(`DOS 启动文件名不是 8.3 格式，必须先生成启动别名：${file}`)
    // 每个启动参数只接受 DOS 8.3 文件名，避免自动执行段注入额外的 DOS 命令。
    if (launchArguments.some((argument) => !DOS_83_SEGMENT.test(argument))) {
      throw new Error('DOS 启动参数必须是安全的 8.3 文件名')
    }
    lines.push([file, ...launchArguments].join(' '))
    // DOS 文本模式不是 UTF-8；把中文塞进 autoexec 只会变成玩家截图里那串乱码。
    lines.push(`@echo ${file} exited. If no game appeared, files or dependencies may be missing.`)
  }
  else lines.push('@echo No executable was found. Run the game manually.')
  return lines.join('\n') + '\n'
}

/* ---------------- 对外接口 ---------------- */

export interface BundleResult {
  blob: Blob
  /** 猜出来的启动程序，界面上可以显示出来 */
  executable: string | null
  /** true = 传进来的本来就是 bundle，没有重新打包 */
  passthrough: boolean
  /**
   * 包里所有文件是不是都在启动程序那一层目录里（只有 makeWindowsGameLayer 会给）。
   *
   * Windows 3.x 那条路会把游戏盘的**盘根**收窄到 EXE 的父目录，好让 File Manager 的
   * Run 直接继承正确的工作目录。代价是：EXE 目录之外的东西（`GAME/DATA/`、根上的 .INI）
   * 在客体里**根本不存在**，游戏能启动然后立刻报找不到数据文件。
   * 所以只有这个为 true 时才准收窄。
   */
  singleDir?: boolean
}

/**
 * 只读 Blob 的 ZIP 尾部与中央目录，判断它能不能原样交给 js-dos。
 *
 * 大型 DOS 包不能为了回答这一个问题先 `arrayBuffer()`：以《辐射》的 503MB 包为例，
 * 后面解密、Blob 包装和 js-dos 自己读取还会各留一份，移动端很容易直接被系统杀掉。
 * 这里最多读取中央目录与每个成员的 30 字节本地头；已经带 dosbox.conf 就返回 true，
 * 普通安全 ZIP 返回 false 让旧打包逻辑补配置，损坏、危险路径和不支持的压缩方式则明确报错。
 */
export async function isReadyJsdosBundleBlob(
  blob: Blob,
  timeoutMs = 30_000,
  signal?: AbortSignal,
  maxUnpackedBytes?: number,
): Promise<boolean> {
  const entries = await assertValidZipBlob(blob, 'DOS ROM', { timeoutMs, signal, maxUnpackedBytes })
  if (signal?.aborted) throw signal.reason ?? new DOMException('DOS ZIP 校验已取消', 'AbortError')
  const normalized = entries.map((entry) => {
    const safe = safeArchivePath(entry.name)
    if (!safe) throw new Error(`ZIP 含不安全的绝对路径、盘符或 ../ 路径：${entry.name}`)
    // safeArchivePath 为了比较路径会去掉末尾斜杠；这里必须补回目录语义，
    // 否则名为 `.jsdos/dosbox.conf/` 的坏目录会被误认成真正的配置文件。
    const directory = /[\\/]$/.test(entry.name)
    return { ...entry, name: directory ? `${safe}/` : safe }
  })
  assertNoPathCollisions(normalized, 'ZIP')

  const encrypted = normalized.find((entry) => (entry.flags ?? 0) & 0x1)
  if (encrypted) throw new Error(`ZIP 里的「${encrypted.name}」带密码，无法解包。请去掉密码后重新打包`)
  const unsupported = normalized.find((entry) => entry.method !== 0 && entry.method !== 8)
  if (unsupported) {
    throw new Error(
      `ZIP 里的「${unsupported.name}」用了不支持的压缩方式（method ${unsupported.method}）。` +
        '请用标准 deflate 重新打包（WinRAR/7-Zip 里选「普通」压缩，别用 deflate64 或 LZMA）',
    )
  }

  const conf = normalized.find((entry) => entry.name.toLowerCase() === '.jsdos/dosbox.conf')
  if (conf && conf.uncompressedSize > 1024 * 1024) throw new Error('ROM 内的 dosbox.conf 大小异常')
  if (signal?.aborted) throw signal.reason ?? new DOMException('DOS ZIP 校验已取消', 'AbortError')
  return Boolean(conf)
}

/**
 * 把系统 bundle 自带的 dosbox.conf 改名为同长度的备份文件，供它作为 initFs 文件层使用。
 *
 * js-dos 会按顺序解开多层 bundle，后解开的系统 conf 会覆盖播放器生成的自动启动配置。
 * 这里直接在已经下载好的 ZIP 中原地改两个文件名（本地头 + 中央目录），不碰那份近百 MB 的
 * qcow2 数据，也不再分配一份同样大的新数组。真正要执行的 conf 会作为最后一层传入。
 *
 * ⚠️ 这件事和**条目用什么压缩方式无关** —— 改的是文件名那 36 个 ASCII 字节，
 * store 和 deflate 都一样成立。2026-09-11 把 system-win95-v1.jsdos 从 store 重打成
 * deflate（93.1 MiB → 38.3 MiB）时验过这一条，见 scripts/repack-jsdos.mjs 的 verify()。
 */
export function hideJsdosConfigForLayer(buf: ArrayBuffer): Uint8Array<ArrayBuffer> {
  const entries = readZipEntries(buf)
  const entry = entries?.find((item) => item.name.toLowerCase() === '.jsdos/dosbox.conf')
  if (!entry) throw new Error('Windows 系统镜像缺少 .jsdos/dosbox.conf')

  const original = te.encode(entry.name)
  const replacement = te.encode('.jsdos/dosbox.orig')
  const view = new DataView(buf)
  const localNameLength = view.getUint16(entry.localOffset + 26, true)
  const centralNameLength = view.getUint16(entry.centralOffset + 28, true)
  if (original.length !== replacement.length || localNameLength !== original.length || centralNameLength !== original.length) {
    throw new Error('Windows 系统镜像的 dosbox.conf 文件名结构异常')
  }

  const bytes = new Uint8Array(buf) as Uint8Array<ArrayBuffer>
  bytes.set(replacement, entry.localOffset + 30)
  bytes.set(replacement, entry.centralOffset + 46)
  return bytes
}

/**
 * 共享 Windows 系统镜像约定的游戏层目录。
 *
 * 系统 bundle、游戏 bundle 会一起解到 js-dos 的虚拟根目录；多套系统复用时必须给
 * 游戏再套一层固定目录，否则游戏自己的 README.TXT 之类很容易覆盖系统 bundle 的文件。
 */
export const WINDOWS_GAME_ROOT = 'GAME'
/** 自动启动时永远敲这一条固定、纯 ASCII 的路径，真实 EXE 路径写在批处理内部。 */
export const WINDOWS_LAUNCHER_PATH = '8BITGO/RUN.BAT'

function safeArchivePath(path: string): string | null {
  const normalized = path.replace(/\\/g, '/')
  // 去掉 `./` 是安全的常见归档写法；绝对路径和盘符会逃出游戏层，必须拒绝而不是悄悄削掉。
  if (normalized.startsWith('/') || /^[a-z]:/i.test(normalized)) return null
  const clean = normalized.replace(/^(?:\.\/)+/, '').replace(/\/+$/g, '')
  if (!clean) return null
  // 解包发生在模拟器的虚拟文件系统里，但 ../ 仍能覆盖系统层和最终 dosbox.conf。
  if (clean.split('/').some((part) => !part || part === '.' || part === '..')) return null
  // 客体 Windows 本身也处理不了文件名里的控制字符，越早报错越容易定位到包的问题。
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f:]/.test(clean)) return null
  return clean
}

/**
 * DOS 盘大小写不敏感，文件也不能同时充当目录。
 *
 * ZIP 却允许 `DATA` + `DATA/LEVEL.DAT`、`GAME.EXE` + `game.exe` 甚至同名文件写两遍。
 * 这种包交给 js-dos 后谁覆盖谁取决于解包顺序，父路径是文件时还会直接 ENOENT；两种情况
 * 都只表现为黑屏。所以在重打包前把歧义变成一句明确错误。
 */
function assertNoPathCollisions(entries: readonly { name: string }[], label: string): void {
  const seen = new Map<string, { name: string; directory: boolean }>()
  for (const entry of entries) {
    const directory = entry.name.endsWith('/')
    const plain = directory ? entry.name.slice(0, -1) : entry.name
    const key = plain.toLowerCase()
    const previous = seen.get(key)
    if (previous) {
      // 重复目录没有歧义，后面的目录条目直接由 normalizeArchiveEntries 去重。
      if (previous.directory && directory) continue
      throw new Error(`${label} 路径冲突：「${previous.name}」与「${entry.name}」在 DOS 中是同一个位置`)
    }
    seen.set(key, { name: entry.name, directory })
  }
  for (const entry of seen.values()) {
    const plain = entry.directory ? entry.name.slice(0, -1) : entry.name
    const parts = plain.split('/')
    for (let i = 1; i < parts.length; i++) {
      const parent = seen.get(parts.slice(0, i).join('/').toLowerCase())
      if (parent && !parent.directory) {
        throw new Error(`${label} 路径冲突：「${parent.name}」是文件，不能同时作为「${entry.name}」的目录`)
      }
    }
  }
}

/** 把 ZIP 条目统一成安全的相对路径；普通 DOS 和 Windows 客体必须共用这道边界。 */
function normalizeArchiveEntries(entries: ZipEntry[]): ZipEntry[] {
  const normalized = entries.map((entry) => {
    const directory = entry.name.endsWith('/')
    const safe = safeArchivePath(entry.name)
    if (!safe) throw new Error(`ZIP 含不安全的绝对路径、盘符或 ../ 路径：${entry.name}`)
    return { ...entry, name: directory ? `${safe}/` : safe }
  })
  assertNoPathCollisions(normalized, 'ZIP')
  const directories = new Set<string>()
  return normalized.filter((entry) => {
    if (!entry.name.endsWith('/')) return true
    const key = entry.name.toLowerCase()
    if (directories.has(key)) return false
    directories.add(key)
    return true
  })
}

interface DosLaunchTarget {
  /** 写进 autoexec 的真实路径。 */
  path: string
  /** 长文件名需要额外写进 ZIP 的 8.3 别名；原文件仍保留，避免破坏游戏自己的引用。 */
  alias: OutEntry | null
}

/**
 * DOS shell 不能可靠执行带空格、中文或超过 8.3 的文件名。归档里有真实清单时，为启动文件
 * 增加一个同目录的 8.3 别名，内容直接复用原条目的压缩字节，不做解压 / 重压。
 */
function dosLaunchTarget(entries: ZipEntry[], buf: ArrayBuffer, executable: string): DosLaunchTarget {
  const wanted = safeArchivePath(executable)
  if (!wanted) throw new Error(`DOS 启动程序路径不安全：${executable}`)
  const source = entries.find((entry) => !entry.name.endsWith('/') && entry.name.toLowerCase() === wanted.toLowerCase())
  if (!source) throw new Error(`ZIP 里找不到后台配置的启动程序：${executable}`)

  const slash = source.name.lastIndexOf('/')
  const dir = slash >= 0 ? source.name.slice(0, slash + 1) : ''
  const file = source.name.slice(slash + 1)
  if (isDos83Path(file)) return { path: source.name, alias: null }

  const ext = file.slice(file.lastIndexOf('.') + 1).toUpperCase()
  if (!/^(EXE|COM|BAT)$/.test(ext)) throw new Error(`DOS 启动文件扩展名无效：${file}`)
  const aliasName = freeDosAlias(entries, dir, ext)
  return {
    path: `${dir}${aliasName}`,
    alias: {
      name: `${dir}${aliasName}`,
      method: source.method,
      crc: source.crc,
      compressedSize: source.compressedSize,
      uncompressedSize: source.uncompressedSize,
      data: rawData(buf, source),
    },
  }
}

/** 启动目录里第一个没被占用的 8BITGO / 8BITGnn 别名 */
function freeDosAlias(entries: readonly ZipEntry[], dir: string, ext: string): string {
  const occupied = new Set(entries.map((entry) => entry.name.toLowerCase()))
  for (let i = 0; i < 100; i++) {
    const stem = i === 0 ? '8BITGO' : `8BITG${String(i).padStart(2, '0')}`
    const candidate = `${stem}.${ext}`
    if (!occupied.has(`${dir}${candidate}`.toLowerCase())) return candidate
  }
  throw new Error(`DOS 启动目录里没有可用的 8.3 别名：${dir || '/'}`)
}

interface DosLaunchBatch extends DosLaunchTarget {
  startupCommands?: string
  /** 启动 BAT 被修补过（换成了别名，autoexec 必须重建） */
  patched: boolean
}

/**
 * 启动程序是 BAT 时做一次 DOSBox 兼容修补（SUBST → MOUNT、跳过外置鼠标驱动，见 dosBatchCompat.ts）。
 * 原 BAT 保留不动，修补版写成同目录的 8.3 别名；任何一步读不出来都原样返回，绝不挡启动。
 */
async function dosLaunchBatchCompat(
  entries: ZipEntry[],
  buf: ArrayBuffer,
  launch: DosLaunchTarget,
  executable: string,
  startupCommands?: string,
): Promise<DosLaunchBatch> {
  const unchanged: DosLaunchBatch = { ...launch, startupCommands, patched: false }
  const wanted = safeArchivePath(executable)?.toLowerCase()
  const source = wanted ? entries.find((entry) => !entry.name.endsWith('/') && entry.name.toLowerCase() === wanted) : undefined
  if (!source || !/\.bat$/i.test(source.name) || source.uncompressedSize > 16 * 1024) return unchanged
  let original: Uint8Array
  try {
    original = await extractZipEntry(buf, {
      name: source.name,
      method: source.method,
      compressedSize: source.compressedSize,
      uncompressedSize: source.uncompressedSize,
      crc32: source.crc,
      offset: source.localOffset,
    })
  } catch {
    return unchanged
  }
  const slash = source.name.lastIndexOf('/')
  const dir = slash >= 0 ? source.name.slice(0, slash + 1) : ''
  const names = new Set(entries.map((entry) => entry.name.toLowerCase()))
  const plan = planDosBatchCompatibility(original, {
    dir,
    fileExists: (path) => names.has(path.toLowerCase()),
    takenDrives: dosMountedDrives(startupCommands),
  })
  if (!plan.bytes) return unchanged
  const path = launch.alias?.name ?? `${dir}${freeDosAlias(entries, dir, 'BAT')}`
  const data = plan.bytes
  return {
    path,
    alias: { name: path, method: 0, crc: crc32(data), compressedSize: data.length, uncompressedSize: data.length, data },
    startupCommands: plan.mounts.length
      ? [...plan.mounts, startupCommands?.trim() ?? ''].filter(Boolean).join('\n')
      : startupCommands,
    patched: true,
  }
}

/**
 * 把“只有游戏文件”的普通 ZIP 变成可叠加到共享 Windows 系统镜像上的 js-dos 文件层。
 *
 * 和 makeJsdosBundle 不同，这里**故意不写 .jsdos/dosbox.conf**：最终配置来自系统镜像，
 * 再由 windowsGuest.ts 只改 autoexec。游戏层只负责两件事：
 *   1. 所有文件放进 GAME/，供 DOSBox-X 动态转换成客体 Windows 看得见的 FAT 盘；
 *   2. 生成固定的 8BITGO/RUN.BAT，把后台填写的真实 EXE 路径变成正确工作目录后再运行。
 */
export interface WindowsGameLayer {
  /** 客体这条路不经过 Blob，见 zipParts 的注释 */
  blob: null
  bytes: Uint8Array<ArrayBuffer>
  executable: string | null
  passthrough: false
  singleDir: boolean
}

export function makeWindowsGameLayer(
  buf: ArrayBuffer,
  executable: string,
  drive = 'd',
  registryImport?: string,
  extras: readonly ExtraFile[] = [],
  maxUnpackedBytes?: number,
): WindowsGameLayer {
  const parsed = readZipEntries(buf)
  const bytes = new Uint8Array(buf)
  const zipLike = bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b
  if (!zipLike || !parsed) throw new Error('Windows 客体游戏必须上传完整 ZIP，不能只上传单个 EXE')
  const entries = normalizeArchiveEntries(parsed)
  assertRepackable(entries)
  const wantedExtras = planExtraFiles(extras)
  assertExtrasFit(entries, wantedExtras)
  assertDosArchiveExpansionBudget(entries, wantedExtras.values(), maxUnpackedBytes)

  // 兼容配置通常只有几百字节；直接在最终游戏层替换条目，不先复制整份几十 MB 的 ZIP。
  const files: { entry: ZipEntry | null; name: string | null; data?: Uint8Array<ArrayBuffer> }[] = entries
    .filter((entry) => !entry.name.endsWith('/') && !wantedExtras.has(entry.name.toLowerCase()))
    .map((entry) => ({ entry, name: safeArchivePath(entry.name) }))
  for (const extra of wantedExtras.values()) files.push({ entry: null, name: extra.path, data: extra.data })
  if (files.some((file) => file.name === null)) throw new Error('Windows 游戏 ZIP 含不安全的绝对路径或 ../ 路径')

  const wanted = safeArchivePath(executable)
  if (!wanted || !/\.exe$/i.test(wanted)) throw new Error('Windows 自启动程序必须是 ZIP 内的 .exe 相对路径')
  const actual = files.find((file) => file.name!.toLowerCase() === wanted.toLowerCase())?.name
  if (!actual) throw new Error(`Windows 游戏 ZIP 里找不到自启动程序：${wanted}`)

  const wantedRegistry = registryImport ? safeArchivePath(registryImport) : null
  if (registryImport && (!wantedRegistry || !/\.reg$/i.test(wantedRegistry))) {
    throw new Error('Windows 注册表兼容文件必须是 ZIP 内安全的 .reg 相对路径')
  }
  const actualRegistry = wantedRegistry
    ? files.find((item) => item.name!.toLowerCase() === wantedRegistry.toLowerCase())?.name
    : null
  if (wantedRegistry && !actualRegistry) {
    throw new Error(`Windows 游戏 ZIP 里找不到注册表兼容文件：${wantedRegistry}`)
  }
  const out: OutEntry[] = []
  const dirs = new Set<string>([`${WINDOWS_GAME_ROOT}/`, `${WINDOWS_GAME_ROOT}/8BITGO/`])
  for (const file of files) {
    const parts = file.name!.split('/')
    let prefix = `${WINDOWS_GAME_ROOT}/`
    for (let i = 0; i < parts.length - 1; i++) {
      prefix += `${parts[i]}/`
      dirs.add(prefix)
    }
  }

  const empty = new Uint8Array(0) as Uint8Array<ArrayBuffer>
  for (const dir of [...dirs].sort((a, b) => a.split('/').length - b.split('/').length || (a < b ? -1 : 1))) {
    out.push({ name: dir, method: 0, crc: 0, compressedSize: 0, uncompressedSize: 0, data: empty })
  }
  for (const file of files) {
    if (file.entry) {
      const e = file.entry
      out.push({
        name: `${WINDOWS_GAME_ROOT}/${file.name}`,
        method: e.method,
        crc: e.crc,
        compressedSize: e.compressedSize,
        uncompressedSize: e.uncompressedSize,
        data: rawData(buf, e),
      })
    } else {
      const data = file.data!
      out.push({
        name: `${WINDOWS_GAME_ROOT}/${file.name}`,
        method: 0,
        crc: crc32(data),
        compressedSize: data.length,
        uncompressedSize: data.length,
        data,
      })
    }
  }

  const exeSlash = actual.lastIndexOf('/')
  const exeDir = exeSlash >= 0 ? actual.slice(0, exeSlash + 1) : ''
  // 盘根能不能收窄到 EXE 那一层：只有当包里没有任何东西落在那一层之外时才行
  const singleDir = files.every((file) => file.name!.startsWith(exeDir))

  const slash = actual.lastIndexOf('/')
  const dir = slash >= 0 ? `\\${actual.slice(0, slash).replace(/\//g, '\\')}` : '\\'
  const file = actual.slice(slash + 1)
  const quote = (value: string) => (/\s/.test(value) ? `"${value}"` : value)
  if (!/^[d-z]$/i.test(drive)) throw new Error('Windows 游戏盘符必须是 D-Z')
  const registryCommand = actualRegistry
    ? `regedit /s ${quote(`${drive.toUpperCase()}:\\${actualRegistry.replace(/\//g, '\\')}`)}`
    : null
  const launcher = te.encode([
    '@echo off',
    ...(registryCommand ? [registryCommand] : []),
    `${drive.toLowerCase()}:`,
    `cd ${quote(dir)}`,
    quote(file),
    'exit',
  ].join('\r\n') + '\r\n') as Uint8Array<ArrayBuffer>
  out.push({
    name: `${WINDOWS_GAME_ROOT}/${WINDOWS_LAUNCHER_PATH}`,
    method: 0,
    crc: crc32(launcher),
    compressedSize: launcher.length,
    uncompressedSize: launcher.length,
    data: launcher,
  })

  // 客体那条路只要字节，不要 Blob（见 zipParts 的注释：Blob 那一趟会白复制一整份包）
  return { blob: null, bytes: buildZipBytes(out), executable: actual, passthrough: false, singleDir }
}

/* ---------------- 附加文件（扩展包 / 补丁 / 配置） ---------------- */

export interface ExtraFile {
  /** 在游戏目录里的路径。`SC-002.MIX` 落到根上，`CDROM/FOO.MIX` 落到子目录 */
  path: string
  data: Uint8Array<ArrayBuffer>
}

function planExtraFiles(extras: readonly ExtraFile[]): Map<string, ExtraFile> {
  const wanted = new Map<string, ExtraFile>()
  for (const extra of extras) {
    const path = safeArchivePath(extra.path)
    if (!path) throw new Error(`附加文件含不安全的绝对路径、盘符或 ../ 路径：${extra.path}`)
    const key = path.toLowerCase()
    const previous = wanted.get(key)
    if (previous) throw new Error(`附加文件路径重复：「${previous.path}」与「${extra.path}」`)
    wanted.set(key, { path, data: extra.data })
  }
  return wanted
}

/** 原包里被覆盖的文件先排除，再检查附加文件加入后是否产生 DOS 路径歧义。 */
function assertExtrasFit(entries: readonly ZipEntry[], wanted: ReadonlyMap<string, ExtraFile>): void {
  if (!wanted.size) return
  const effective = entries
    .filter((entry) => !wanted.has(entry.name.toLowerCase()))
    .map((entry) => ({ name: entry.name }))
  for (const extra of wanted.values()) effective.push({ name: extra.path })
  assertNoPathCollisions(effective, 'ZIP 与附加文件')
}

/** 把附加文件及其缺失的父目录写成 ZIP 条目；文件本体保持 store，避免主线程同步压缩。 */
function extraOutEntries(wanted: ReadonlyMap<string, ExtraFile>, existing: Iterable<string>): OutEntry[] {
  const have = new Set([...existing].map((name) => name.toLowerCase()))
  const out: OutEntry[] = []
  const empty = new Uint8Array(0) as Uint8Array<ArrayBuffer>
  for (const { path, data } of wanted.values()) {
    const segments = path.split('/')
    for (let i = 1; i < segments.length; i++) {
      const directory = segments.slice(0, i).join('/') + '/'
      if (have.has(directory.toLowerCase())) continue
      have.add(directory.toLowerCase())
      out.push({ name: directory, method: 0, crc: 0, compressedSize: 0, uncompressedSize: 0, data: empty })
    }
    have.add(path.toLowerCase())
    out.push({
      name: path,
      method: 0,
      crc: crc32(data),
      compressedSize: data.length,
      uncompressedSize: data.length,
      data,
    })
  }
  return out
}

/**
 * 把附加文件并进游戏的 ZIP。
 *
 * 站长 2026-09-11 要在后台就能给 DOS 游戏加扩展包（C&C 的 `SC-002.MIX`）：
 * 那类东西是**纯数据**，只要和本体躺在同一个目录里就行，为它重打一份十几 MB 的 ROM
 * 既费事又容易出错（放错层、用了 LZMA、覆盖了缓存…）。所以改成加载时现并。
 *
 * ⚠️ **同名就替换**，不是两条并存。ZIP 允许重名条目，而 js-dos 的解包器是逐条往虚拟盘
 * 写的 —— 两条同名只会变成「后写的赢」，取决于顺序，那是碰运气。这里明确地删掉旧的。
 * 顺带这也让附加文件能**覆盖**本体里的文件（打补丁正是要这个）。
 *
 * ⚠️ **父目录条目必须补齐**。js-dos 的 wasm 解包器不会替文件补建父目录：
 * 轮到 `CDROM/FOO.MIX` 时前面没出现过 `CDROM/`，写文件直接 ENOENT，
 * DOSBox 当场退出，而**这条路不发任何 error 事件** —— 玩家看到的是一块黑屏。
 * （同一个坑在这个文件下面重打包那一段里已经栽过一次，见那段注释里的极品飞车。）
 *
 * ⚠️ 附加文件按 **store（不压缩）** 写进去。扩展包多半本来就是压好的数据（.MIX/.DAT），
 * 再压一遍省不下什么，而浏览器里同步 deflate 要么没有要么慢。
 */
export function mergeExtraFiles(buf: ArrayBuffer, extras: readonly ExtraFile[]): ArrayBuffer {
  if (!extras.length) return buf
  const parsed = readZipEntries(buf)
  if (!parsed) throw new Error('要加附加文件的 ROM 不是一个可读的 ZIP')
  const entries = normalizeArchiveEntries(parsed)
  assertRepackable(entries)

  const wanted = planExtraFiles(extras)
  if (!wanted.size) return buf
  assertExtrasFit(entries, wanted)

  const out: OutEntry[] = []
  for (const e of entries) {
    // 同名的让位给附加文件
    if (wanted.has(e.name.toLowerCase())) continue
    out.push({
      name: e.name,
      method: e.method,
      crc: e.crc,
      compressedSize: e.compressedSize,
      uncompressedSize: e.uncompressedSize,
      data: rawData(buf, e),
    })
  }

  out.push(...extraOutEntries(wanted, out.map((entry) => entry.name)))

  const bytes = buildZipBytes(out)
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

/**
 * 把一份 DOS 游戏（zip / exe / com，或已经打好的 .jsdos）变成 js-dos 能跑的 bundle。
 * conf 允许外部覆盖（例如用户在界面上手动选了启动程序）。
 */
export async function makeJsdosBundle(
  name: string,
  buf: ArrayBuffer,
  conf?: string,
  configOverride?: string,
  /** 后台填的启动程序；存在时既做校验，也覆盖自动猜测。 */
  dosExecutable?: string,
  /** 有命令时不透传包内旧 autoexec，否则语言槽填写的挂盘命令会被静默忽略。 */
  startupCommands?: string,
  /** 普通 DOS 直接在最终 bundle 里并入附加文件，避免先复制一遍完整 ROM 再重打包。 */
  extras: readonly ExtraFile[] = [],
  /** 少数原版程序（如 FALL.EXE）必须在命令行接配置文件，不能把参数当成文件路径。 */
  launchArguments: readonly string[] = [],
  /** 按设备可承受的虚拟盘展开量拦 ZIP 炸弹；预制包路径也使用同一预算。 */
  maxUnpackedBytes?: number,
): Promise<BundleResult> {
  const parsed = readZipEntries(buf)
  const entries = parsed ? normalizeArchiveEntries(parsed) : null
  const bytes = new Uint8Array(buf)
  const zipLike = bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b
  if (zipLike && !entries) throw new Error('DOS 压缩包为空、已损坏或下载不完整')

  if (entries) assertRepackable(entries)
  if (extras.length && !entries) throw new Error('单个 DOS 可执行文件不能附加资料片；请先把游戏打成 ZIP')
  const wantedExtras = planExtraFiles(extras)
  assertDosArchiveExpansionBudget(entries ?? [], wantedExtras.values(), maxUnpackedBytes, entries ? 0 : buf.byteLength)
  if (entries) assertExtrasFit(entries, wantedExtras)

  /*
    启动程序、CUE 和 bundle 配置会参与下面的控制流。极少数管理员若真用附加文件替换它们，
    先走旧的完整合并路径以保持语义；常见的 MIX/DAT/地图/补丁则走零整包复制的快路径。
  */
  if ([...wantedExtras.values()].some((extra) => /(^\.jsdos\/|\.(?:exe|com|bat|cue)$)/i.test(extra.path))) {
    const merged = mergeExtraFiles(buf, extras)
    return makeJsdosBundle(name, merged, conf, configOverride, dosExecutable, startupCommands, [], launchArguments, maxUnpackedBytes)
  }
  /*
    ⚠️ 后台填的启动程序，包里必须真有。
    以前一个字都不验，直接拼进 [autoexec]：管理员填错一个字母（或者游戏换了个包），
    DOSBox 照常起来、ci-ready 照常到、遮罩照常撤，玩家对着一个 `C:\>` 提示符 ——
    这类反馈只会以「这游戏打不开」的形式回来，没人查得到是配置写错了。
    在这里抛是在 Dos() 之前，能吃自动重试，最后给出一句指名道姓的错误。
    对照组：makeWindowsGameLayer 早就有同一道校验（找不到就 throw）。
  */
  let configuredExecutable: string | null = null
  if (entries && dosExecutable?.trim()) {
    const wanted = safeArchivePath(dosExecutable.trim())?.toLowerCase()
    const files = entries.filter((entry) => !entry.name.endsWith('/'))
    configuredExecutable = files.find((entry) => entry.name.toLowerCase() === wanted)?.name ?? null
    /*
      管理员常填 SIMFARM.EXE，而游戏包把它放在 SimFarm/ 下。只有裸文件名且全包唯一时
      才补全路径，这样生成的 autoexec 会先进入正确目录。多个同名文件或显式路径写错时
      仍报错，避免悄悄启动别的版本或在错误目录找不到数据文件。
    */
    if (!configuredExecutable && wanted && !wanted.includes('/')) {
      const matches = files.filter((entry) => entry.name.split('/').pop()?.toLowerCase() === wanted)
      if (matches.length > 1) {
        throw new Error(`ZIP 中有多个同名启动程序，请填写完整路径：${dosExecutable.trim()}`)
      }
      configuredExecutable = matches[0]?.name ?? null
    }
    if (!configuredExecutable) {
      throw new Error(`ZIP 里找不到后台配置的启动程序：${dosExecutable.trim()}`)
    }
  }

  if (startupCommands?.trim() && /\bimgmount\b[^\n]*\.cue\b/i.test(startupCommands) && !entries) {
    throw new Error('CUE 光盘镜像必须与 DOS 游戏放在同一个 ZIP 内')
  }
  if (entries && startupCommands?.trim()) {
    const byName = new Map<string, ZipEntry | null>(entries.map((entry) => [entry.name, entry]))
    for (const extra of wantedExtras.values()) byName.set(extra.path, null)
    for (const line of startupCommands.split(/\r?\n/)) {
      if (!/^\s*imgmount\b/i.test(line) || !/\.cue\b/i.test(line)) continue
      const match = /^\s*imgmount\s+[a-z]\s+(?:"([^"]+)"|(\S+))/i.exec(line)
      if (!match) throw new Error(`CUE 挂载命令格式无效：${line.trim()}`)
      const cuePath = (match[1] ?? match[2]).replace(/\\/g, '/').replace(/^\.\//, '')
      if (cuePath.startsWith('/') || cuePath.includes(':') || cuePath.split('/').includes('..')) {
        throw new Error(`CUE 镜像必须填写 ZIP 内的相对路径：${cuePath}`)
      }
      // IMGMount 读的是 Web 虚拟宿主文件系统，路径大小写敏感；DOS 程序名那套大小写宽容不适用。
      const cue = byName.get(cuePath)
      if (!cue) throw new Error(`ZIP 里找不到挂载命令指定的 CUE 镜像（大小写须一致）：${cuePath}`)
      if (cue.uncompressedSize > 65536) throw new Error(`CUE 文件大小异常：${cuePath}`)
      const data = await extractZipEntry(buf, {
        name: cue.name,
        method: cue.method,
        compressedSize: cue.compressedSize,
        uncompressedSize: cue.uncompressedSize,
        crc32: cue.crc,
        offset: cue.localOffset,
      })
      const cueText = new TextDecoder().decode(data)
      const cueDir = cuePath.includes('/') ? cuePath.slice(0, cuePath.lastIndexOf('/') + 1) : ''
      for (const cueLine of cueText.split(/\r?\n/)) {
        const track = /^\s*FILE\s+(?:"([^"]+)"|(\S+))/i.exec(cueLine)
        if (!track) continue
        const trackPath = (track[1] ?? track[2]).replace(/\\/g, '/')
        if (trackPath.startsWith('/') || trackPath.includes(':') || trackPath.split('/').includes('..')) {
          throw new Error(`CUE 音轨必须引用 ZIP 内的相对文件：${trackPath}`)
        }
        // CUE 的 FILE 相对自身目录，不是相对 ZIP 根；漏音轨时先报错才不会无盘进菜单。
        if (!byName.has(cueDir + trackPath)) {
          throw new Error(`ZIP 里找不到 CUE 引用的音轨文件：${cueDir + trackPath}`)
        }
      }
    }
  }

  const bundledConf = entries?.find((e) => e.name.toLowerCase() === '.jsdos/dosbox.conf')
  /*
    没有高级覆盖、**也没有指定启动程序**时才零拷贝透传；避免仅仅为了换一份几 KB 的
    配置复制整块系统镜像。

    ⚠️ 以前这里只看 configOverride，于是后台「启动程序」那一栏（提示语写着「猜错时
    填这里一锤定音」）对**自带 dosbox.conf 的 .jsdos 包完全无效**，而且一声不吭：
    管理员填了 PARANOID.COM 保存，玩家点开进的还是包里 conf 指向的安装界面，
    改三次配置清三次缓存都找不到原因。
  */
  if (bundledConf && !wantedExtras.size && !configOverride?.trim() && !conf && !configuredExecutable && !startupCommands?.trim() && !launchArguments.length) {
    return { blob: new Blob([buf], { type: 'application/zip' }), executable: null, passthrough: true }
  }

  if (entries && bundledConf) {
    if (bundledConf.uncompressedSize > 1024 * 1024) throw new Error('ROM 内的 dosbox.conf 大小异常')
    const extracted = await extractZipEntry(buf, {
      name: bundledConf.name,
      method: bundledConf.method,
      compressedSize: bundledConf.compressedSize,
      uncompressedSize: bundledConf.uncompressedSize,
      crc32: bundledConf.crc,
      offset: bundledConf.localOffset,
    })
    const picked = configuredExecutable ?? ((startupCommands?.trim() || launchArguments.length) ? pickExecutable(await executableCandidates(entries, buf), name) : null)
    const launch = picked
      ? await dosLaunchBatchCompat(entries, buf, dosLaunchTarget(entries, buf, picked), picked, startupCommands)
      : null
    const launchStartup = launch ? launch.startupCommands : startupCommands
    // 后台指定了启动程序就以我们生成的那份为基底，否则用包里自带的。
    // 长文件名 / 修补过的 BAT 必须改用真实写进包里的别名，不能继续沿用调用方提前生成的坏命令。
    const base = launch?.alias
      ? buildDosboxConf(launch.path, launchStartup, launchArguments)
      : conf ?? (configuredExecutable
          ? buildDosboxConf(launch?.path ?? configuredExecutable, launchStartup, launchArguments)
          : startupCommands?.trim() || launchArguments.length
            ? buildDosboxConf(launch?.path ?? picked, launchStartup, launchArguments)
            : new TextDecoder().decode(extracted))
    const merged = te.encode(mergeDosboxConfigOverride(base, configOverride)) as Uint8Array<ArrayBuffer>
    const out: OutEntry[] = []
    for (const e of entries) {
      if (e.name.toLowerCase() === '.jsdos/dosbox.conf') continue
      if (wantedExtras.has(e.name.toLowerCase())) continue
      out.push({
        name: e.name,
        method: e.method,
        crc: e.crc,
        compressedSize: e.compressedSize,
        uncompressedSize: e.uncompressedSize,
        data: rawData(buf, e),
      })
    }
    if (launch?.alias) out.push(launch.alias)
    out.push(...extraOutEntries(wantedExtras, out.map((entry) => entry.name)))
    if (!entries.some((e) => e.name.toLowerCase() === '.jsdos/')) {
      out.push({ name: '.jsdos/', method: 0, crc: 0, compressedSize: 0, uncompressedSize: 0, data: new Uint8Array(0) as Uint8Array<ArrayBuffer> })
    }
    out.push({
      name: '.jsdos/dosbox.conf',
      method: 0,
      crc: crc32(merged),
      compressedSize: merged.length,
      uncompressedSize: merged.length,
      data: merged,
    })
    return { blob: buildZip(out), executable: null, passthrough: false }
  }

  const out: OutEntry[] = []
  let exe: string | null = null
  let launchExe: string | null = null

  if (entries) {
    exe = configuredExecutable ?? pickExecutable(await executableCandidates(entries, buf), name)
    if (!exe) throw new Error('DOS 压缩包里没有可运行的 .exe、.com 或 .bat 文件')

    /**
     * 目录条目必须保留，缺的还要补齐 —— 这里原来是一行
     * `if (e.name.endsWith('/')) continue`，注释写着「js-dos 不需要」，恰恰说反了。
     *
     * js-dos 的 wasm 解包器（emulators 的 extract bundle 那一步）逐条往虚拟盘上写，
     * **不会替文件补建父目录**：轮到 SIMDATA/MISC/TR2.TRI 时，前面若没出现过
     * SIMDATA/、SIMDATA/MISC/ 两个目录条目，写文件直接 ENOENT，DOSBox 当场 exit(1)，
     * 而且 js-dos 不发任何 error 事件 —— 玩家看到的就是一块黑屏。
     * 极品飞车（needfspd.zip）就是这么挂的：原包目录条目本来齐全，被这行全扔了。
     *
     * 做法：不依赖原包目录条目的有无与顺序，从**所有文件路径**推导出完整目录集合
     * （原有目录条目也并进来 —— 只有这样空目录才不会丢，有的游戏要往里写存档），
     * 按深度排好放在最前面，保证解到任何文件时它的父目录都已经建好。
     */
    const dirs = new Set<string>()
    for (const e of entries) {
      if (e.name.endsWith('/')) {
        dirs.add(e.name)
        continue
      }
      const parts = e.name.split('/')
      let prefix = ''
      for (let i = 0; i < parts.length - 1; i++) {
        prefix += parts[i] + '/'
        dirs.add(prefix)
      }
    }
    for (const extra of wantedExtras.values()) {
      const parts = extra.path.split('/')
      let prefix = ''
      for (let i = 0; i < parts.length - 1; i++) {
        prefix += parts[i] + '/'
        dirs.add(prefix)
      }
    }
    const empty = new Uint8Array(0) as Uint8Array<ArrayBuffer>
    for (const dir of [...dirs].sort((a, b) => a.split('/').length - b.split('/').length || (a < b ? -1 : 1))) {
      out.push({ name: dir, method: 0, crc: 0, compressedSize: 0, uncompressedSize: 0, data: empty })
    }
    for (const e of entries) {
      if (e.name.endsWith('/')) continue // 目录都在上面统一发过了
      if (wantedExtras.has(e.name.toLowerCase())) continue
      out.push({
        name: e.name,
        method: e.method,
        crc: e.crc,
        compressedSize: e.compressedSize,
        uncompressedSize: e.uncompressedSize,
        data: rawData(buf, e), // 压缩数据整段照抄，不解压
      })
    }
    // 后台没填挂盘命令、包里又带着一张光盘镜像时自动挂成 D:（雷神之锤的配乐音轨、凯撒 II 的光盘素材）
    if (!startupCommands?.trim()) {
      const disc = await autoDiscMount(entries, buf, new Set(out.map((entry) => entry.name.toLowerCase())))
      if (disc) {
        startupCommands = disc.command
        if (disc.cue) out.push(disc.cue)
      }
    }
    const launch = await dosLaunchBatchCompat(entries, buf, dosLaunchTarget(entries, buf, exe), exe, startupCommands)
    launchExe = launch.path
    startupCommands = launch.startupCommands
    if (launch.alias) out.push(launch.alias)
    out.push(...extraOutEntries(wantedExtras, out.map((entry) => entry.name)))
  } else {
    // 不是 zip：当成单个可执行文件塞进去
    const file = name.split(/[\\/]/).pop() || 'game.exe'
    if (!/\.(exe|com|bat)$/i.test(file)) throw new Error('DOS 游戏必须是 ZIP、JSDOS、EXE、COM 或 BAT 文件')
    if (buf.byteLength === 0) throw new Error('DOS 游戏文件为空')
    const safe = safeArchivePath(file)
    if (!safe) throw new Error(`DOS 游戏文件名不安全：${file}`)
    const data = new Uint8Array(buf) as Uint8Array<ArrayBuffer>
    exe = file
    const ext = file.slice(file.lastIndexOf('.') + 1).toUpperCase()
    launchExe = isDos83Path(file) ? file : `8BITGO.${ext}`
    out.push({ name: launchExe, method: 0, crc: crc32(data), compressedSize: data.length, uncompressedSize: data.length, data })
  }

  // conf 参数来自旧调用方时只适用于原文件名；别名场景必须重建 autoexec，否则已修好的别名不会被执行。
  const baseConf = launchExe !== exe
    ? buildDosboxConf(launchExe, startupCommands, launchArguments)
    : conf ?? buildDosboxConf(launchExe, startupCommands, launchArguments)
  const confBytes = te.encode(
    mergeDosboxConfigOverride(baseConf, configOverride),
  ) as Uint8Array<ArrayBuffer>
  // conf 自己的父目录同理要先建好（单个 exe 的分支也走到这里，那边一个目录条目都没有）
  out.push({ name: '.jsdos/', method: 0, crc: 0, compressedSize: 0, uncompressedSize: 0, data: new Uint8Array(0) as Uint8Array<ArrayBuffer> })
  out.push({
    name: '.jsdos/dosbox.conf',
    method: 0, // 存储，不压缩：几百字节而已
    crc: crc32(confBytes),
    compressedSize: confBytes.length,
    uncompressedSize: confBytes.length,
    data: confBytes,
  })

  return { blob: buildZip(out), executable: exe, passthrough: false }
}
