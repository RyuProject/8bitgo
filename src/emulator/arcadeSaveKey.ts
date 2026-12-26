import { FBNEO_LOWMEM_CORE } from './fbneoLowmem'
import { FBNEO_WOFCN_CORE } from './wofcnCore'
import { createSaveBytesFingerprint, saveBytesFingerprint } from './saveBytesFingerprint'
import type { ZipFileEntry } from '@/lib/unzip'

const ARCADE_CORE_SUFFIX = /:(?:fbneo-lowmem|fbneo-wofcn|fbneo-csilver|arcade-[a-z0-9_-]+|arc2-[0-9a-f]{16}-[0-9a-f]{16}|a[34][a-z2-7]{26})$/
const COMPACT_LANGUAGE_SUFFIX = /~rom-([A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*)$/
const ARCADE_ROM_SUFFIX = /:rom-[0-9a-f]+-\d+-[0-9a-f]+$/
const MAX_SLUG_LENGTH = 160

function fixedStamp(value: unknown): string {
  const [first, , second] = saveBytesFingerprint(new TextEncoder().encode(JSON.stringify(value))).split('-')
  return first.padStart(8, '0') + second.padStart(8, '0')
}

/** 64 位指纹用小写的 13 字符表示，兼容数据库不区分大小写的排序规则。 */
function compactStamp(value: unknown): string {
  const hex = fixedStamp(value)
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567'
  let result = '', bits = 0, buffer = 0
  for (let i = 0; i < hex.length; i += 2) {
    buffer = (buffer << 8) | Number.parseInt(hex.slice(i, i + 2), 16)
    bits += 8
    while (bits >= 5) { bits -= 5; result += alphabet[(buffer >>> bits) & 31] }
  }
  if (bits) result += alphabet[(buffer << (5 - bits)) & 31]
  return result
}

const useCompactBuildKey = (base: string) => base.length + 39 > MAX_SLUG_LENGTH

/** 保留上一代前缀，升级后仍可找到曾因长度限制而截断的档位。 */
export function legacyArcadeBuildPrefix(base: string, core: string, fingerprint?: string): string {
  const identity = fixedStamp([core, fingerprint ?? ''])
  return boundedArcadeKey(base, `:arc2-${identity}-${'0'.repeat(16)}`).slice(0, -16)
}

/** 同一游戏与核心的各次构建共享前缀，更新后仍能找到旧档。 */
export function arcadeSaveBuildPrefix(base: string, core: string, fingerprint?: string): string {
  if (!useCompactBuildKey(base)) return legacyArcadeBuildPrefix(base, core, fingerprint)
  const identity = compactStamp([core, fingerprint ?? ''])
  // 目录最多 120 字符，语言槽最多 10 字符。长名称压缩语言标记以保留完整目录名。
  const language = !base.startsWith('local:') ? COMPACT_LANGUAGE_SUFFIX.exec(base) : null
  const shortBase = language && language[1].length <= 10 ? base.slice(0, language.index) + '~' + language[1] : base
  const format = shortBase !== base ? 'a4' : 'a3'
  return boundedArcadeKey(shortBase, `:${format}${identity}${'a'.repeat(13)}`).slice(0, -13)
}

/** 只接受完整构建指纹，避免把相同前缀的其它档位当成同一家族。 */
export function isArcadeSaveFamilyKey(key: string, prefix: string): boolean {
  if (!key.startsWith(prefix)) return false
  const stamp = key.slice(prefix.length)
  return /:arc2-[0-9a-f]{16}-$/.test(prefix) ? /^[0-9a-f]{16}$/.test(stamp)
    : /:a[34][a-z2-7]{13}$/.test(prefix) && /^[a-z2-7]{13}$/.test(stamp)
}

/** 按引擎实际下载的构建分档，WebGL 和线程变体的快照也可能不同。 */
export function arcadeCoreBuild(asset: string | undefined, versions: Readonly<Record<string, string>>): string | undefined {
  if (!asset || !/^[a-z0-9_-]+-wasm\.data$/i.test(asset)) return undefined
  const version = versions[`cores/${asset}`]
  return version ? `arcade-core-v1:${asset}:${version}` : undefined
}

/** 引擎选择完实际变体后才输出文件名，浏览器设置可能改变默认变体。 */
export function arcadeCoreAssetFromLog(line: string): string | undefined {
  return /^\[EJS Core\] Downloading core:\s*([a-z0-9_-]+-wasm\.data)\s*$/i.exec(line)?.[1]
}

/** 核心可能在识别 ROM 后改变，先去掉上一核心的后缀，避免同一局叠加后缀。 */
export function parseArcadeSaveKey(key: string): string {
  if (/:a4[a-z2-7]{26}$/.test(key)) {
    const base = key.replace(ARCADE_CORE_SUFFIX, '')
    return base.replace(/~([A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*)$/, '~rom-$1')
  }
  return key.replace(ARCADE_ROM_SUFFIX, '').replace(ARCADE_CORE_SUFFIX, '')
}

/** 不同街机核心的快照格式不能通用，分档才能保留切核前的进度。 */
export function arcadeSaveKeyForCore(base: string, core: string, fingerprint?: string, build?: string): string {
  // 同名核心更新后，即使内存尺寸相同，序列化布局也可能变化。新版本另开档位。
  if (build) {
    return arcadeSaveBuildPrefix(base, core, fingerprint) + (useCompactBuildKey(base) ? compactStamp(build) : fixedStamp(build))
  }
  const romSuffix = fingerprint?.startsWith('arcade-rom-v1:') ? `:rom-${fingerprint.slice('arcade-rom-v1:'.length)}` : ''
  // 无法确认 ROM 时仍使用新档位，避免覆盖旧版各核心共用的档位。
  const coreSuffix = !romSuffix ? `:arcade-${core}` : core === 'fbneo' ? ''
    : core === FBNEO_LOWMEM_CORE ? ':fbneo-lowmem'
      : core === FBNEO_WOFCN_CORE ? ':fbneo-wofcn'
        : `:arcade-${core}`
  const suffix = coreSuffix + romSuffix
  if (!suffix) return base
  if (base.length + suffix.length <= MAX_SLUG_LENGTH) return `${base}${suffix}`

  // 长目录名先缩短后缀，保留完整游戏名才能让个人页继续跳回正确的游戏。
  const compact = saveBytesFingerprint(new TextEncoder().encode(JSON.stringify([core, fingerprint ?? ''])))
  const compactSuffix = `:arcade-v1-${compact}`
  return boundedArcadeKey(base, compactSuffix)
}

function boundedArcadeKey(base: string, suffix: string): string {
  if (base.length + suffix.length <= MAX_SLUG_LENGTH) return `${base}${suffix}`

  // 极长的本地文件名还需要截断；保留原名指纹，避免相同前缀的文件共用档位。
  let hash = 0x811c9dc5
  for (let i = 0; i < base.length; i++) hash = Math.imul(hash ^ base.charCodeAt(i), 0x01000193)
  const stamp = `~${(hash >>> 0).toString(36)}`
  return `${base.slice(0, Math.max(1, MAX_SLUG_LENGTH - suffix.length - stamp.length))}${stamp}${suffix}`
}

/** 保留旧版档位作显式读档入口，旧版只有两个 FBNeo 变体带核心后缀。 */
export function legacyArcadeSaveKey(base: string, core: string, fingerprint?: string): string | undefined {
  const previous = core === FBNEO_LOWMEM_CORE ? `${base}:fbneo-lowmem`
    : core === FBNEO_WOFCN_CORE ? `${base}:fbneo-wofcn` : base
  return previous === arcadeSaveKeyForCore(base, core, fingerprint) ? undefined : previous
}

/** 依次查找上一版的 ROM 分档和更早的共用档位，读取时仍由玩家确认未知构建。 */
export function legacyArcadeSaveKeys(base: string, core: string, fingerprint?: string, build?: string): string[] {
  const previous = arcadeSaveKeyForCore(base, core, fingerprint)
  const oldest = legacyArcadeSaveKey(base, core, fingerprint)
  const oldBuild = build && useCompactBuildKey(base) ? legacyArcadeBuildPrefix(base, core, fingerprint) + fixedStamp(build) : undefined
  return [...new Set([...(oldBuild ? [oldBuild] : []), previous, ...(oldest ? [oldest] : [])])]
}

/** ZIP 目录已有成员 CRC 和长度，按名称排序后可识别换包，无需展开整份街机 ROM。 */
export function arcadeRomFingerprint(
  entries: readonly Pick<ZipFileEntry, 'name' | 'crc32' | 'uncompressedSize'>[],
  disks: readonly { name: string; chdSha1: string; dataSha1: string }[] = [],
): string | undefined {
  if (!entries.length) return undefined
  const members = entries.map((entry) => JSON.stringify([
    entry.name.toLowerCase(), entry.crc32, entry.uncompressedSize,
  ])).sort()
  const media = disks.map((disk) => JSON.stringify([
    disk.name.toLowerCase(), String(disk.chdSha1 ?? '').toLowerCase(), String(disk.dataSha1 ?? '').toLowerCase(),
  ])).sort()
  return `arcade-rom-v1:${saveBytesFingerprint(new TextEncoder().encode(JSON.stringify([members, media])))}`
}

/** 相同压缩包也可能通过不同驱动或 RomData 启动，核心看到的机器状态会不同。 */
export function arcadeSaveContextFingerprint(
  romFingerprint: string | undefined,
  contentName: string,
  effectiveRomData = '',
  biosFingerprint?: string,
): string | undefined {
  if (!romFingerprint) return undefined
  const driver = (contentName.split('/').filter(Boolean).pop() ?? '').toLowerCase()
  const context = JSON.stringify(biosFingerprint
    ? [romFingerprint, driver, effectiveRomData.trim(), biosFingerprint]
    : [romFingerprint, driver, effectiveRomData.trim()])
  return `arcade-rom-v1:${saveBytesFingerprint(new TextEncoder().encode(context))}`
}

export interface ArcadeBiosFs {
  readFile?: (path: string) => Uint8Array
  open?: (path: string, flags: string) => unknown
  read?: (stream: unknown, buffer: Uint8Array, offset: number, length: number) => number
  close?: (stream: unknown) => void
}

/** 核对核心实际拿到的 BIOS；同名系统包也可能有不同版本。 */
export function arcadeBiosFingerprint(fs: ArcadeBiosFs | undefined, paths: readonly string[]): string | null | undefined {
  const names = [...new Set(paths)].sort()
  if (!names.length) return undefined
  if (!fs) return null
  const entries: string[][] = []
  for (const path of names) {
    try {
      let digest: string
      if (fs.open && fs.read && fs.close) {
        // 大 BIOS 直接分块读取，避免在核心内存之外再复制一整份。
        const stream = fs.open(path, 'r')
        const buffer = new Uint8Array(64 * 1024)
        const hash = createSaveBytesFingerprint()
        let total = 0
        try {
          for (;;) {
            const size = fs.read(stream, buffer, 0, buffer.length)
            if (!Number.isInteger(size) || size < 0 || size > buffer.length) return null
            if (!size) break
            total += size
            if (total > 64 * 1024 * 1024) return null
            hash.update(buffer.subarray(0, size))
          }
        } finally { fs.close(stream) }
        if (!total) return null
        digest = hash.digest()
      } else {
        const bytes = fs.readFile?.(path)
        if (!bytes?.length || bytes.length > 64 * 1024 * 1024) return null
        digest = saveBytesFingerprint(bytes)
      }
      entries.push([path.split('/').pop()?.toLowerCase() ?? path, digest])
    } catch { return null }
  }
  return `arcade-bios-v1:${saveBytesFingerprint(new TextEncoder().encode(JSON.stringify(entries)))}`
}
