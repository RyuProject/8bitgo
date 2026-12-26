import { rewriteZipEntries } from './zipRewrite'
import { assertValidZipBlob, type ZipFileEntry } from './unzip'

/*
 * 部分历史街机包缺新版核心要求的芯片，旧版 MAME 可用原有程序模拟。
 * 仅按完整中央目录指纹和短名选择，避免把同名的其它版本切到不兼容核心。
 * 少数包的旧核心使用不同的成员名，重写 ZIP 头即可保留原始压缩数据。
 */
const LEGACY_SETS: Readonly<Record<string, { fingerprint: string; core?: 'fbneo-csilver'; aliases?: Readonly<Record<string, string>> }>> = {
  csilver: { fingerprint: '15:a265a6f1', core: 'fbneo-csilver' },
  srdarwin: { fingerprint: '13:55f858e0' },
  nspirit: { fingerprint: '27:071fcbc7' },
  loht: { fingerprint: '17:8a746c8d' },
  imgfight: { fingerprint: '19:be055b38', aliases: {"if-c-h0-a.bin": "if-c-h0.bin", "if-c-l0-a.bin": "if-c-l0.bin"} },
  ghostb: { fingerprint: '22:efd5d095', aliases: {"dz01-22.1d": "dz-01.rom", "dz04-21.6d": "dz-04.rom", "dz05-21.7d": "dz-05.rom"} },
  bionicc: { fingerprint: '25:e21b3ff5', aliases: {"tse_02.1a": "tsu_02b.rom", "tse_04.1b": "tsu_04b.rom", "tse_03.2a": "tsu_03b.rom", "tse_05.2b": "tsu_05b.rom", "tse_10.13f": "tsu_10.rom", "tse_15.13g": "tsu_15.rom", "tse_20.13j": "tsu_20.rom", "tse_22.17j": "tsu_22.rom"} },
  avengers: { fingerprint: '27:07816b43' },
  sidepckt: { fingerprint: '10:5a6dcd23' },
  shackled: { fingerprint: '21:c0be5e0f' },
  lastmisn: { fingerprint: '14:7bf8538f' },
  karnov: { fingerprint: '22:4a764654', aliases: {"dn08-6": "dn08-5", "dn11-6": "dn11-5"} },
  chelnov: { fingerprint: '18:6e4accab' },
  cobracom: { fingerprint: '15:f1dc7e84' },
  bchopper: { fingerprint: '23:7363773e' },
  wndrplnt: { fingerprint: '22:5cd19a15' },
}

type LegacyEntry = Pick<ZipFileEntry, 'name' | 'crc32' | 'uncompressedSize'>

/** 目录顺序和成员名称可能变化，内容长度与 CRC 的多重集保持不变。 */
export function arcadeLegacyFingerprint(entries: readonly LegacyEntry[]): string {
  const text = entries.map((entry) => `${entry.crc32 >>> 0}:${entry.uncompressedSize}`).sort().join(',')
  let hash = 2166136261
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619) >>> 0
  return `${entries.length}:${hash.toString(16).padStart(8, '0')}`
}

function legacySet(name: string, entries: readonly LegacyEntry[]) {
  const base = (name.split(/[\\/]/).pop() ?? '').replace(/\.zip$/i, '').toLowerCase()
  const set = Object.hasOwn(LEGACY_SETS, base) ? LEGACY_SETS[base] : undefined
  return set && set.fingerprint === arcadeLegacyFingerprint(entries) ? set : undefined
}

/** 未命中时保持玩家原先选择的核心。 */
export function arcadeLegacyCore(name: string, entries: readonly LegacyEntry[]): 'mame2003_plus' | 'fbneo-csilver' | undefined {
  const set = legacySet(name, entries)
  return set ? (set.core ?? 'mame2003_plus') : undefined
}

/** 旧核心按成员名查找少数不同命名的版本，保留原数据并重写对应头部。 */
export async function prepareLegacyArcadeArchive(blob: Blob, entries: readonly ZipFileEntry[], name: string) {
  const aliases = legacySet(name, entries)?.aliases
  if (!aliases || !entries.some((entry) => Object.hasOwn(aliases, entry.name))) return { blob, entries }
  const items = entries.map((entry) => ({ entry, name: Object.hasOwn(aliases, entry.name) ? aliases[entry.name] : entry.name }))
  const rewritten = await rewriteZipEntries(blob, items, '兼容重组')
  return { blob: rewritten, entries: await assertValidZipBlob(rewritten, '兼容重组后的街机 ROM') }
}
