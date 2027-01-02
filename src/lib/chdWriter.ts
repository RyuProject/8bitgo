/**
 * CHD v5 的写入端，只覆盖 PSP 用得到的那一种：createdvd、2048 字节 hunk、单个 zstd 编码器。
 *
 * 格式逐项对照 MAME 0.289 的 src/lib/util/chd.cpp / huffman.cpp（BSD-3-Clause）。
 * 成品必须能被 `chdman verify` 认可，不能只在自己的读取端上自洽 —— 见 scripts/test-psp-chd.mjs。
 */

export const CHD_HUNK_BYTES = 2048
const HEADER_BYTES = 124
/** 16 字节条目头 + 1 字节内容：createdvd 写的是空字符串，连同结尾的 NUL 一起算 1 字节 */
const METADATA_BYTES = 17
/** 第一个 hunk 的文件偏移，与 chdman 一致 */
export const CHD_DATA_OFFSET = HEADER_BYTES + METADATA_BYTES

const TYPE_ZSTD = 0
const TYPE_NONE = 4
const TYPE_SELF = 5
const RLE_SMALL = 7
const RLE_LARGE = 8
const TYPE_SELF_0 = 9
const TYPE_SELF_1 = 10
const MAP_CODES = 16
const MAP_MAX_BITS = 8

/** hunk 表里「和前面某个 hunk 完全相同」的标记；真实长度最大 2048，不会撞上 */
export const HUNK_SELF = 0xffff

const CRC16 = /* @__PURE__ */ (() => {
  const table = new Uint16Array(256)
  for (let i = 0; i < 256; i++) {
    let crc = i << 8
    for (let bit = 0; bit < 8; bit++) crc = crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1
    table[i] = crc
  }
  return table
})()

/** CCITT CRC-16，初值 0xffff（libutil 的 crc16_creator） */
export function crc16(data: Uint8Array, start = 0, end = data.length, seed = 0xffff): number {
  let crc = seed
  for (let i = start; i < end; i++) crc = ((crc << 8) & 0xffff) ^ CRC16[(crc >>> 8) ^ data[i]]
  return crc
}

/** 增量 SHA-1。Web Crypto 只能一次吃完整份数据，GB 级镜像用不了。 */
export class Sha1 {
  private h0 = 0x67452301
  private h1 = 0xefcdab89 | 0
  private h2 = 0x98badcfe | 0
  private h3 = 0x10325476
  private h4 = 0xc3d2e1f0 | 0
  private readonly w = new Int32Array(80)
  private readonly tail = new Uint8Array(64)
  private tailBytes = 0
  private total = 0

  update(data: Uint8Array): this {
    this.total += data.length
    let at = 0
    if (this.tailBytes) {
      at = Math.min(64 - this.tailBytes, data.length)
      this.tail.set(data.subarray(0, at), this.tailBytes)
      this.tailBytes += at
      if (this.tailBytes < 64) return this
      this.blocks(this.tail, 0, 64)
      this.tailBytes = 0
    }
    const whole = at + ((data.length - at) & ~63)
    this.blocks(data, at, whole)
    this.tail.set(data.subarray(whole))
    this.tailBytes = data.length - whole
    return this
  }

  digest(): Uint8Array<ArrayBuffer> {
    const total = this.total
    const pad = new Uint8Array((this.tailBytes < 56 ? 64 : 128) - this.tailBytes)
    pad[0] = 0x80
    const view = new DataView(pad.buffer)
    // 位长是 64 位；GB 级输入已经超过 32 位，高半部分不能丢
    view.setUint32(pad.length - 8, Math.floor(total / 0x20000000))
    view.setUint32(pad.length - 4, (total << 3) >>> 0)
    this.update(pad)
    const out = new Uint8Array(20)
    const result = new DataView(out.buffer)
    ;[this.h0, this.h1, this.h2, this.h3, this.h4].forEach((word, i) => result.setInt32(i * 4, word))
    return out
  }

  private blocks(data: Uint8Array, start: number, end: number) {
    const w = this.w
    let { h0, h1, h2, h3, h4 } = this
    for (let at = start; at < end; at += 64) {
      for (let i = 0, p = at; i < 16; i++, p += 4) {
        w[i] = (data[p] << 24) | (data[p + 1] << 16) | (data[p + 2] << 8) | data[p + 3]
      }
      for (let i = 16; i < 80; i++) {
        const x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]
        w[i] = (x << 1) | (x >>> 31)
      }
      let a = h0, b = h1, c = h2, d = h3, e = h4
      // 每 5 轮展开一次，省掉变量轮换：这里是整个转换的瓶颈，展开后快好几倍
      for (let i = 0; i < 20; i += 5) {
        e = (((a << 5) | (a >>> 27)) + (d ^ (b & (c ^ d))) + e + 0x5a827999 + w[i]) | 0
        b = (b << 30) | (b >>> 2)
        d = (((e << 5) | (e >>> 27)) + (c ^ (a & (b ^ c))) + d + 0x5a827999 + w[i + 1]) | 0
        a = (a << 30) | (a >>> 2)
        c = (((d << 5) | (d >>> 27)) + (b ^ (e & (a ^ b))) + c + 0x5a827999 + w[i + 2]) | 0
        e = (e << 30) | (e >>> 2)
        b = (((c << 5) | (c >>> 27)) + (a ^ (d & (e ^ a))) + b + 0x5a827999 + w[i + 3]) | 0
        d = (d << 30) | (d >>> 2)
        a = (((b << 5) | (b >>> 27)) + (e ^ (c & (d ^ e))) + a + 0x5a827999 + w[i + 4]) | 0
        c = (c << 30) | (c >>> 2)
      }
      for (let i = 20; i < 40; i += 5) {
        e = (((a << 5) | (a >>> 27)) + (b ^ c ^ d) + e + 0x6ed9eba1 + w[i]) | 0
        b = (b << 30) | (b >>> 2)
        d = (((e << 5) | (e >>> 27)) + (a ^ b ^ c) + d + 0x6ed9eba1 + w[i + 1]) | 0
        a = (a << 30) | (a >>> 2)
        c = (((d << 5) | (d >>> 27)) + (e ^ a ^ b) + c + 0x6ed9eba1 + w[i + 2]) | 0
        e = (e << 30) | (e >>> 2)
        b = (((c << 5) | (c >>> 27)) + (d ^ e ^ a) + b + 0x6ed9eba1 + w[i + 3]) | 0
        d = (d << 30) | (d >>> 2)
        a = (((b << 5) | (b >>> 27)) + (c ^ d ^ e) + a + 0x6ed9eba1 + w[i + 4]) | 0
        c = (c << 30) | (c >>> 2)
      }
      for (let i = 40; i < 60; i += 5) {
        e = (((a << 5) | (a >>> 27)) + ((b & c) | (d & (b | c))) + e - 0x70e44324 + w[i]) | 0
        b = (b << 30) | (b >>> 2)
        d = (((e << 5) | (e >>> 27)) + ((a & b) | (c & (a | b))) + d - 0x70e44324 + w[i + 1]) | 0
        a = (a << 30) | (a >>> 2)
        c = (((d << 5) | (d >>> 27)) + ((e & a) | (b & (e | a))) + c - 0x70e44324 + w[i + 2]) | 0
        e = (e << 30) | (e >>> 2)
        b = (((c << 5) | (c >>> 27)) + ((d & e) | (a & (d | e))) + b - 0x70e44324 + w[i + 3]) | 0
        d = (d << 30) | (d >>> 2)
        a = (((b << 5) | (b >>> 27)) + ((c & d) | (e & (c | d))) + a - 0x70e44324 + w[i + 4]) | 0
        c = (c << 30) | (c >>> 2)
      }
      for (let i = 60; i < 80; i += 5) {
        e = (((a << 5) | (a >>> 27)) + (b ^ c ^ d) + e - 0x359d3e2a + w[i]) | 0
        b = (b << 30) | (b >>> 2)
        d = (((e << 5) | (e >>> 27)) + (a ^ b ^ c) + d - 0x359d3e2a + w[i + 1]) | 0
        a = (a << 30) | (a >>> 2)
        c = (((d << 5) | (d >>> 27)) + (e ^ a ^ b) + c - 0x359d3e2a + w[i + 2]) | 0
        e = (e << 30) | (e >>> 2)
        b = (((c << 5) | (c >>> 27)) + (d ^ e ^ a) + b - 0x359d3e2a + w[i + 3]) | 0
        d = (d << 30) | (d >>> 2)
        a = (((b << 5) | (b >>> 27)) + (c ^ d ^ e) + a - 0x359d3e2a + w[i + 4]) | 0
        c = (c << 30) | (c >>> 2)
      }
      h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0; h4 = (h4 + e) | 0
    }
    this.h0 = h0; this.h1 = h1; this.h2 = h2; this.h3 = h3; this.h4 = h4
  }
}

class BitWriter {
  readonly bytes: Uint8Array<ArrayBuffer>
  private at: number
  private pending = 0
  private bits = 0

  constructor(capacity: number, start: number) {
    this.bytes = new Uint8Array(capacity)
    this.at = start
  }

  write(value: number, count: number) {
    for (let left = count; left > 0;) {
      const take = Math.min(8 - this.bits, left)
      left -= take
      this.pending = (this.pending << take) | ((value >>> left) & ((1 << take) - 1))
      this.bits += take
      if (this.bits === 8) {
        this.bytes[this.at++] = this.pending
        this.pending = 0
        this.bits = 0
      }
    }
  }

  /** 补齐最后一个字节，返回末尾位置 */
  end(): number {
    if (this.bits) this.write(0, 8 - this.bits)
    return this.at
  }
}

/** 16 个符号、最长 8 位的霍夫曼码长。做法同 huffman.cpp：超长就把权重压平再建一次。 */
function codeLengths(histogram: Uint32Array): Uint8Array {
  const total = histogram.reduce((sum, n) => sum + n, 0)
  const build = (scale: number) => {
    interface Node { weight: number; symbols: number[] }
    const lengths = new Uint8Array(MAP_CODES)
    const list: Node[] = []
    histogram.forEach((n, symbol) => {
      if (n) list.push({ weight: Math.max(1, Math.floor((n * scale) / total)), symbols: [symbol] })
    })
    if (list.length === 1) lengths[list[0].symbols[0]] = 1
    while (list.length > 1) {
      list.sort((a, b) => b.weight - a.weight)
      const a = list.pop()!
      const b = list.pop()!
      const symbols = [...a.symbols, ...b.symbols]
      for (const symbol of symbols) lengths[symbol]++
      list.push({ weight: a.weight + b.weight, symbols })
    }
    return lengths
  }
  for (let scale = total; ; scale = Math.floor(scale / 2)) {
    const lengths = build(scale)
    if (Math.max(...lengths) <= MAP_MAX_BITS) return lengths
  }
}

/** 规范码：与 assign_canonical_codes 相同，长码在前 */
function canonicalCodes(lengths: Uint8Array): Uint32Array {
  const starts = new Uint32Array(33)
  for (const length of lengths) starts[length]++
  let current = 0
  for (let length = 32; length > 0; length--) {
    const next = (current + starts[length]) >>> 1
    starts[length] = current
    current = next
  }
  return Uint32Array.from(lengths, (length) => (length ? starts[length]++ : 0))
}

function writeTree(out: BitWriter, lengths: Uint8Array) {
  for (let i = 0; i < lengths.length;) {
    const value = lengths[i]
    let repeat = 1
    while (i + repeat < lengths.length && lengths[i + repeat] === value) repeat++
    i += repeat
    while (repeat > 0) {
      if (value === 1) {
        out.write(1, 4)
        out.write(1, 4)
        repeat--
      } else if (repeat <= 2) {
        out.write(value, 4)
        repeat--
      } else {
        const extra = Math.min(repeat - 3, 15)
        out.write(1, 4)
        out.write(value, 4)
        out.write(extra, 4)
        repeat -= extra + 3
      }
    }
  }
}

const bitsFor = (value: number) => (value ? 32 - Math.clz32(value) : 0)

/** 一段内容要到成品文件前面去读的重复 hunk */
export interface ChdRepeat {
  /** 第一个 hunk 的序号 */
  hunk: number
  /** 成品文件里的字节范围 */
  start: number
  end: number
  lengths: Uint16Array
}

/** 按顺序登记压好的 hunk，并把内容重复的换成对前面的引用（chdman 也这么做，有的镜像能省 2%）。 */
export class ChdHunks {
  /** 压缩后的字节数；等于 2048 表示原样存放，HUNK_SELF 表示引用前面的 hunk */
  readonly lengths: Uint16Array
  /** 原文 CRC-16 */
  readonly crcs: Uint16Array
  /** HUNK_SELF 时指向的 hunk 序号 */
  readonly refs: Uint32Array
  /** 每个 hunk 在成品里的位置；重复 hunk 不占空间 */
  private readonly offsets: Float64Array
  private readonly seen = new Map<number, number>()
  private count = 0

  constructor(total: number) {
    this.lengths = new Uint16Array(total)
    this.crcs = new Uint16Array(total)
    this.refs = new Uint32Array(total)
    this.offsets = new Float64Array(total + 1)
    this.offsets[0] = CHD_DATA_OFFSET
  }

  /** 登记紧接着的一批；packed 会被就地压紧，返回其中真正要写盘的部分 */
  add(packed: Uint8Array, lengths: Uint16Array, crcs: Uint16Array, hashes: Float64Array): Uint8Array {
    let from = 0
    let to = 0
    for (let i = 0; i < lengths.length; i++) {
      const hunk = this.count++
      const length = lengths[i]
      const earlier = this.seen.get(hashes[i])
      this.offsets[hunk + 1] = this.offsets[hunk]
      if (earlier !== undefined && this.crcs[earlier] === crcs[i] && this.lengths[earlier] === length) {
        this.lengths[hunk] = HUNK_SELF
        this.refs[hunk] = earlier
      } else {
        if (earlier === undefined) this.seen.set(hashes[i], hunk)
        this.lengths[hunk] = length
        this.crcs[hunk] = crcs[i]
        this.offsets[hunk + 1] += length
        if (to !== from) packed.copyWithin(to, from, from + length)
        to += length
      }
      from += length
    }
    return packed.subarray(0, to)
  }

  /** 一段 hunk 实际存放的字节范围，以及其中要另外去读的重复部分 */
  layout(first: number, end: number): { start: number; end: number; repeats: ChdRepeat[] } {
    const repeats: ChdRepeat[] = []
    for (let hunk = first; hunk < end;) {
      if (this.lengths[hunk] !== HUNK_SELF) { hunk++; continue }
      // 整段重复的文件合成一次读取；被引用的都是实际存放的 hunk，在成品里首尾相接
      const ref = this.refs[hunk]
      let run = 1
      while (hunk + run < end && this.lengths[hunk + run] === HUNK_SELF && this.refs[hunk + run] === ref + run) run++
      repeats.push({ hunk, start: this.offsets[ref], end: this.offsets[ref + run], lengths: this.lengths.slice(ref, ref + run) })
      hunk += run
    }
    return { start: this.offsets[first], end: this.offsets[end], repeats }
  }
}

/** 找重复 hunk 用的 52 位摘要。撞了也不会出坏文件：成品还要整份解压出来核对。 */
export function hunkHash(words: Uint32Array, start: number, end: number): number {
  let a = 0x9e3779b9 | 0
  let b = 0x85ebca6b | 0
  for (let i = start; i < end; i++) {
    a = Math.imul(a ^ words[i], 0x01000193)
    a ^= a >>> 15
    b = Math.imul((b << 13) | (b >>> 19), 5) + Math.imul(words[i], 0xcc9e2d51)
    b ^= b >>> 16
  }
  return (a >>> 0) * 0x100000 + (b >>> 12)
}

/** 生成压缩过的 hunk 索引。数据必须从 CHD_DATA_OFFSET 起按 hunk 顺序紧挨着写。 */
export function encodeChdMap({ lengths, crcs, refs }: Pick<ChdHunks, 'lengths' | 'crcs' | 'refs'>): Uint8Array<ArrayBuffer> {
  const count = lengths.length
  // 索引自身的 CRC 是按「未压缩的 12 字节条目」算的
  const entry = new Uint8Array(12)
  let mapCrc = 0xffff
  let offset = CHD_DATA_OFFSET
  let maxLength = 0
  let maxSelf = 0
  let lastSelf = 0
  const types = new Uint8Array(count)
  const put48 = (value: number) => {
    const high = Math.floor(value / 0x100000000)
    entry[4] = high >>> 8; entry[5] = high
    entry[6] = value >>> 24; entry[7] = value >>> 16; entry[8] = value >>> 8; entry[9] = value
  }
  for (let i = 0; i < count; i++) {
    const length = lengths[i]
    if (length === HUNK_SELF) {
      const ref = refs[i]
      entry.fill(0)
      entry[0] = TYPE_SELF
      put48(ref)
      types[i] = ref === lastSelf ? TYPE_SELF_0 : ref === lastSelf + 1 ? TYPE_SELF_1 : TYPE_SELF
      if (types[i] === TYPE_SELF) maxSelf = Math.max(maxSelf, ref)
      lastSelf = ref
    } else {
      types[i] = length === CHD_HUNK_BYTES ? TYPE_NONE : TYPE_ZSTD
      entry[0] = types[i]
      entry[1] = 0; entry[2] = length >>> 8; entry[3] = length
      put48(offset)
      entry[10] = crcs[i] >>> 8; entry[11] = crcs[i]
      offset += length
      maxLength = Math.max(maxLength, length)
    }
    mapCrc = crc16(entry, 0, 12, mapCrc)
  }

  const rle: number[] = []
  let last = 0
  for (let i = 0; i < count;) {
    const type = types[i]
    let run = 1
    while (i + run < count && types[i + run] === type) run++
    i += run
    if (type !== last) {
      rle.push((last = type))
      run--
    }
    while (run > 0) {
      if (run < 3) {
        rle.push(type)
        run--
      } else if (run <= 18) {
        rle.push(RLE_SMALL, run - 3)
        run = 0
      } else {
        const take = Math.min(run, 3 + 16 + 255)
        rle.push(RLE_LARGE, (take - 19) >> 4, (take - 19) & 15)
        run -= take
      }
    }
  }

  const histogram = new Uint32Array(MAP_CODES)
  for (const symbol of rle) histogram[symbol]++
  const codeBits = codeLengths(histogram)
  const codes = canonicalCodes(codeBits)
  const lengthBits = bitsFor(maxLength)
  const selfBits = bitsFor(maxSelf)
  const out = new BitWriter(16 + 32 + rle.length + Math.ceil((count * (Math.max(lengthBits, selfBits) + 16)) / 8), 16)
  writeTree(out, codeBits)
  for (const symbol of rle) out.write(codes[symbol], codeBits[symbol])
  for (let i = 0; i < count; i++) {
    if (types[i] === TYPE_ZSTD) out.write(lengths[i], lengthBits)
    if (types[i] === TYPE_ZSTD || types[i] === TYPE_NONE) out.write(crcs[i], 16)
    else if (types[i] === TYPE_SELF) out.write(refs[i], selfBits)
  }
  const end = out.end()
  const view = new DataView(out.bytes.buffer)
  view.setUint32(0, end - 16)
  view.setUint32(6, CHD_DATA_OFFSET)
  view.setUint16(10, mapCrc)
  out.bytes[12] = lengthBits
  out.bytes[13] = selfBits
  return out.bytes.subarray(0, end)
}

/** 文件头 + DVD 元数据，共 CHD_DATA_OFFSET 字节；等索引位置和摘要都有了最后再写。 */
export function encodeChdHeader(logicalBytes: number, mapOffset: number, rawSha1: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(CHD_DATA_OFFSET)
  const view = new DataView(out.buffer)
  const ascii = (text: string, at: number) => { for (let i = 0; i < text.length; i++) out[at + i] = text.charCodeAt(i) }
  ascii('MComprHD', 0)
  view.setUint32(8, HEADER_BYTES)
  view.setUint32(12, 5)
  ascii('zstd', 16)
  view.setBigUint64(32, BigInt(logicalBytes))
  view.setBigUint64(40, BigInt(mapOffset))
  view.setBigUint64(48, BigInt(HEADER_BYTES))
  view.setUint32(56, CHD_HUNK_BYTES)
  view.setUint32(60, CHD_HUNK_BYTES)
  out.set(rawSha1, 64)
  ascii('DVD ', HEADER_BYTES)
  out[HEADER_BYTES + 4] = 1 // 参与总摘要
  out[HEADER_BYTES + 7] = 1 // 内容长度
  const tagged = new Uint8Array(24)
  tagged.set(out.subarray(HEADER_BYTES, HEADER_BYTES + 4))
  tagged.set(new Sha1().update(new Uint8Array(1)).digest(), 4)
  out.set(new Sha1().update(rawSha1).update(tagged).digest(), 84)
  return out
}
