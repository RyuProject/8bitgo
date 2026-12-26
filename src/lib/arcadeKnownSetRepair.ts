import { zipSync } from 'fflate'
import { arcadeArchiveUnsafePathProblem } from './namcoSystem11'
import { rewriteZipEntries } from './zipRewrite'
import { assertValidZipBlob, type ZipFileEntry } from './unzip'

interface KnownSet {
  driver: string
  /** FBNeo 驱动清单中的文件名、长度和 CRC；只在全部必需成员一致时重组。 */
  roms: readonly (readonly [string, number, number])[]
}

/*
 * 线上历史包可能混入多个版本，或以父集名保存了完整的克隆集。
 * 按 FBNeo 的驱动清单选出实际存在的成员，保留原始压缩数据，避免按文件名猜测。
 * 来源分别为 d_galaxian.cpp 的 Scramble / Kingballj 、d_dec0.cpp 的 Hbarrelua 与 d_pwrinst2.cpp 的 Pwrinst2a。
 * 缺任何一个成员都不改包，防止把相近但无法运行的版本当成完整游戏。
 */
const KNOWN_SETS: Readonly<Record<string, KnownSet>> = {
  // 站内的 diamond.zip 实际是 Diamond Run，FBNeo 驱动名为 diamrun。
  diamond: {
    driver: 'diamrun',
    roms: [
      ['d1', 0x4000, 0x3a24e504],
      ['d10', 0x4000, 0x7531edcd],
      ['d11', 0x4000, 0x754357d7],
      ['d14', 0x4000, 0x6f132163],
      ['d17', 0x4000, 0x8164b005],
      ['d2', 0x8000, 0x615f5b6f],
      ['d3', 0x8000, 0xf436d6fa],
      ['d3o', 0x4000, 0xba4bf9f1],
      ['d5', 0x8000, 0x453f3f9e],
      ['d5o', 0x8000, 0xae58bd3a],
      ['d6', 0x4000, 0x7f51dcd2],
      ['d7', 0x4000, 0xfd595274],
      ['d8', 0x4000, 0x6b61be60],
      ['d9', 0x4000, 0x22eeca08],
      ['prom1', 0x100, 0x0eaf5158],
      ['prom2', 0x100, 0x4a1285a4],
    ],
  },
  catacomb: {
    driver: 'catacomb',
    roms: [
      ['catacomb.u', 0x800, 0x35cc28d2],
      ['catacomb.v', 0x800, 0x1d1ce133],
      ['catacomb.w', 0x800, 0x479bbde7],
      ['catacomb.y', 0x800, 0x5e3da534],
      ['cat-gfx1', 0x800, 0xe871e65c],
      ['cat-gfx2', 0x800, 0xb14dafaa],
      ['74s288.bin', 0x20, 0x7e0b79cb],
    ],
  },
  scramble: {
    driver: 'scramble',
    roms: [
      ['s1.2d', 0x800, 0xea35ccaa],
      ['s2.2e', 0x800, 0xe7bba1b3],
      ['s3.2f', 0x800, 0x12d7fc3e],
      ['s4.2h', 0x800, 0xb59360eb],
      ['s5.2j', 0x800, 0x4919a91c],
      ['s6.2l', 0x800, 0x26a4547b],
      ['s7.2m', 0x800, 0x0bb49470],
      ['s8.2p', 0x800, 0x6a5740e5],
      ['ot1.5c', 0x800, 0xbcd297f0],
      ['ot2.5d', 0x800, 0xde7912da],
      ['ot3.5e', 0x800, 0xba2fa933],
      ['c2.5f', 0x800, 0x4708845b],
      ['c1.5h', 0x800, 0x11fd2887],
      ['c01s.6e', 0x20, 0x4e3caeab],
    ],
  },
  kingball: {
    driver: 'kingballj',
    roms: [
      ['prg1.7f', 0x1000, 0x6cb49046],
      ['prg2.7j', 0x1000, 0xc223b416],
      ['prg3.7l', 0x800, 0x453634c0],
      ['kbj1.ic4', 0x800, 0xba16beb7],
      ['kbj2.ic5', 0x800, 0x56686a63],
      ['kbj3.ic6', 0x800, 0xfbc570a5],
      ['kbj2.ic7', 0x800, 0x56686a63],
      ['chg1.1h', 0x800, 0x9cd550e7],
      ['chg2.1k', 0x800, 0xa206757d],
      ['kb2-1', 0x20, 0x15dd5b16],
    ],
  },
  hbarrel: {
    driver: 'hbarrelua',
    roms: [
      ['heavy_barrel_04-1.3c', 0x10000, 0x4877b09e],
      ['heavy_barrel_01-1.3a', 0x10000, 0x8b41c219],
      ['heavy_barrel_05.4c', 0x10000, 0x2087d570],
      ['heavy_barrel_02.4a', 0x10000, 0x815536ae],
      ['heavy_barrel_06.6c', 0x10000, 0xda4e3fbc],
      ['heavy_barrel_03.6a', 0x10000, 0x7fed7c46],
      ['heavy_barrel_07.8a', 0x8000, 0xa127f0f7],
      ['heavy_barrel_25.15h', 0x10000, 0x8649762c],
      ['heavy_barrel_26.16h', 0x10000, 0xf8189bbd],
      ['heavy_barrel_18.14d', 0x10000, 0xef664373],
      ['heavy_barrel_17.12d', 0x10000, 0xa4f186ac],
      ['heavy_barrel_20.17d', 0x10000, 0x2fc13be0],
      ['heavy_barrel_19.15d', 0x10000, 0xd6b47869],
      ['heavy_barrel_22.14f', 0x10000, 0x50d6a1ad],
      ['heavy_barrel_21.12f', 0x10000, 0xf01d75c5],
      ['heavy_barrel_24.17f', 0x10000, 0xae377361],
      ['heavy_barrel_23.15f', 0x10000, 0xbbdaf771],
      ['heavy_barrel_29.8h', 0x10000, 0x5514b296],
      ['heavy_barrel_30.9h', 0x10000, 0x5855e8ef],
      ['heavy_barrel_27.8f', 0x10000, 0x99db7b9c],
      ['heavy_barrel_28.9f', 0x10000, 0x33ce2b1a],
      ['heavy_barrel_15.16c', 0x10000, 0x21816707],
      ['heavy_barrel_16.17c', 0x10000, 0xa5684574],
      ['heavy_barrel_11.16a', 0x10000, 0x5c768315],
      ['heavy_barrel_12.17a', 0x10000, 0x8b64d7a4],
      ['heavy_barrel_13.13c', 0x10000, 0x56e3ed65],
      ['heavy_barrel_14.14c', 0x10000, 0xbedfe7f3],
      ['heavy_barrel_09.13a', 0x10000, 0x26240ea0],
      ['heavy_barrel_10.14a', 0x10000, 0x47d95447],
      ['heavy_barrel_08.2c', 0x10000, 0x645c5b68],
      ['heavy_barrel_31.9a', 0x1000, 0x239d726f],
    ],
  },
  pwrinst2: {
    driver: 'pwrinst2a',
    roms: [
      ['g02.u45', 0x80000, 0x7b33bc43],
      ['g02.u44', 0x80000, 0x8f6f6637],
      ['g02.u43', 0x80000, 0x178e3d24],
      ['g02.u42', 0x80000, 0xa0b4ee99],
      ['g02.u3a', 0x20000, 0xebea5e1e],
      ['g02.u61', 0x200000, 0x91e30398],
      ['g02.u62', 0x200000, 0xd9455dd7],
      ['g02.u63', 0x200000, 0x4d20560b],
      ['g02.u64', 0x200000, 0xb17b9b6e],
      ['g02.u65', 0x200000, 0x08541878],
      ['g02.u66', 0x200000, 0xbecf2a36],
      ['g02.u67', 0x200000, 0x52fe2b8b],
      ['g02.u78', 0x200000, 0x1eca63d2],
      ['g02.u81', 0x100000, 0x8a3ff685],
      ['g02.u89', 0x100000, 0x373e1f73],
      ['g02.82a', 0x80000, 0x4b3567d6],
      ['g02.u53', 0x200000, 0xc4bdd9e0],
      ['g02.u54', 0x200000, 0x1357d50e],
      ['g02.u55', 0x200000, 0x2d102898],
      ['g02.u56', 0x200000, 0x9ff50dda],
    ],
  },
}

/** 长度与 CRC 都一致才可复用成员，同名的不同内容不会被误选。 */
export function selectArcadeSetItems(
  entries: readonly ZipFileEntry[],
  roms: KnownSet['roms'],
): Array<{ entry: ZipFileEntry; name: string }> | null {
  const byFingerprint = new Map<string, ZipFileEntry>()
  for (const entry of entries) {
    const key = `${entry.crc32 >>> 0}:${entry.uncompressedSize}`
    if (!byFingerprint.has(key)) byFingerprint.set(key, entry)
  }
  const items = []
  for (const [name, size, crc] of roms) {
    const entry = byFingerprint.get(`${crc}:${size}`)
    if (!entry) return null
    items.push({ entry, name })
  }
  return items
}

/*
 * Catacomb 历史包的程序和图形齐全，缺少 32 字节颜色 PROM。
 * 这份数据来自本站已有 ckongg 包的 ck_cp.bin，与 FBNeo 要求的 CRC 7e0b79cb 完全一致。
 * 两个驱动共享该 PROM；只对其余六个成员全部匹配的 Catacomb 补齐。
 */
const CATACOMB_COLOR_PROM = new Uint8Array([
  0x00, 0xf0, 0x3c, 0xd7, 0x00, 0xf6, 0x5e, 0x5c, 0x00, 0x07, 0xc0, 0xf6, 0x00, 0xc0, 0xc4, 0x07,
  0x00, 0x31, 0x17, 0xf0, 0x00, 0x07, 0x1f, 0x3f, 0x00, 0xf6, 0x07, 0x31, 0xff, 0x1f, 0x15, 0x0b,
])

/** 只处理已核实的归档别名；其它游戏继续走原来的拍平流程。 */
export async function repairKnownArcadeSet(
  blob: Blob,
  entries: readonly ZipFileEntry[],
  filename: string,
): Promise<{ blob: Blob; entries: ZipFileEntry[]; name: string } | null> {
  const base = (filename.split(/[\\/]/).pop() ?? '').replace(/\.zip$/i, '').toLowerCase()
  const set = Object.hasOwn(KNOWN_SETS, base) ? KNOWN_SETS[base] : undefined
  if (!set || arcadeArchiveUnsafePathProblem(entries)) return null

  let source = blob
  let items = selectArcadeSetItems(entries, set.roms)
  if (!items && base === 'catacomb') {
    const original = selectArcadeSetItems(entries, set.roms.slice(0, -1))
    if (!original) return null
    const donorBytes = Uint8Array.from(zipSync({ '74s288.bin': CATACOMB_COLOR_PROM }, { level: 0 }))
    const donor = new Blob([donorBytes.buffer], { type: 'application/zip' })
    const donorEntries = await assertValidZipBlob(donor, '共享颜色 PROM')
    const prom = selectArcadeSetItems(donorEntries, set.roms.slice(-1))
    if (!prom) throw new Error('共享颜色 PROM 的 CRC 不匹配，已取消重组。')
    // 只拼接 Blob 引用，原包的大块压缩数据不需要解压或复制。
    source = new Blob([blob, donor], { type: 'application/zip' })
    items = [...original, ...prom.map(({ entry, name }) => ({
      entry: { ...entry, offset: entry.offset + blob.size }, name,
    }))]
  }
  if (!items) return null
  const name = `${set.driver}.zip`
  if (source === blob && name === filename && entries.length === items.length &&
      items.every((item) => item.entry.name.toLowerCase() === item.name.toLowerCase())) {
    return null
  }
  const repaired = await rewriteZipEntries(source, items, '重组')
  return { blob: repaired, entries: await assertValidZipBlob(repaired, '重组后的街机 ROM'), name }
}
