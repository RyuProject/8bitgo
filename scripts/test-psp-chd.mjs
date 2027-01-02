/**
 * 浏览器端 PSP ISO → CHD（src/lib/chdWriter.ts、src/services/pspChd.ts）。
 *
 * 基准是 chdman 0.289 `createdvd -hs 2048 -c zstd` 对同一份合成镜像的输出：必须逐字节相同。
 * 本机装了 chdman 时现场再比一遍，并跑 chdman verify；没装只比固定摘要。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { compress, decompress, init } from '@bokuweb/zstd-wasm'
import { CHD_HUNK_BYTES, ChdHunks, HUNK_SELF, Sha1, crc16, encodeChdHeader, encodeChdMap, hunkHash } from '../src/lib/chdWriter.ts'

await init()
const H = CHD_HUNK_BYTES

// ---- 摘要 ----
assert.equal(crc16(new TextEncoder().encode('123456789')), 0x29b1)
let seed = 1
const noise = (bytes) => Uint8Array.from({ length: bytes }, () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 23)
for (const size of [0, 1, 55, 56, 63, 64, 65, 4099]) {
  const data = noise(size)
  const sha = new Sha1()
  for (let at = 0; at < size; at += 77) sha.update(data.subarray(at, at + 77))
  assert.equal(Buffer.from(sha.digest()).toString('hex'), createHash('sha1').update(data).digest('hex'), `SHA-1 ${size} 字节`)
}

// ---- 整份镜像 ----
function convert(iso, chunkHunks = 100) {
  const total = iso.length / H
  const hunks = new ChdHunks(total)
  const words = new Uint32Array(iso.buffer, iso.byteOffset, iso.length / 4)
  const body = []
  for (let first = 0; first < total; first += chunkHunks) {
    const count = Math.min(chunkHunks, total - first)
    const lengths = new Uint16Array(count), crcs = new Uint16Array(count), hashes = new Float64Array(count)
    const parts = []
    for (let i = 0; i < count; i++) {
      const raw = iso.subarray((first + i) * H, (first + i + 1) * H)
      const frame = compress(raw, 22)
      const best = frame.length < H ? frame : raw
      parts.push(best)
      lengths[i] = best.length
      crcs[i] = crc16(raw)
      hashes[i] = hunkHash(words, ((first + i) * H) / 4, ((first + i + 1) * H) / 4)
    }
    body.push(Buffer.from(hunks.add(new Uint8Array(Buffer.concat(parts)), lengths, crcs, hashes)))
  }
  const placeholder = encodeChdHeader(iso.length, 0, new Uint8Array(20))
  const mapOffset = placeholder.length + body.reduce((sum, part) => sum + part.length, 0)
  const header = encodeChdHeader(iso.length, mapOffset, new Sha1().update(iso).digest())
  return { hunks, chd: Buffer.concat([header, ...body, encodeChdMap(hunks)]) }
}

/** 压得动、压不动、全零、单块重复、整段重复、长短不一的连续段都要有 */
function sample() {
  const text = (n) => new Uint8Array(H).map((_, i) => 32 + ((i * n + (i >> 5)) % 61))
  const unique = noise(H * 40)
  const parts = [new Uint8Array(H * 16), unique]
  for (let i = 1; i < 30; i++) parts.push(text(i))
  parts.push(unique.subarray(H * 5, H * 35), new Uint8Array(H * 400), text(3), noise(H * 300), text(3), text(4), noise(H), unique.subarray(H * 2, H * 3))
  return new Uint8Array(Buffer.concat(parts))
}
const cases = {
  mixed: [sample(), 'b1af44ee2a49a6e41f7339080777ed7acbc11d8d6c6581a931c890564840b4e8'],
  zero: [new Uint8Array(H * 4), '9afeb3525d51337f72ac031708b56fca156cb6ff99847d6d53b44ce641d1985c'],
  // 别用一两个 hunk 的镜像：chdman 给索引估的缓冲区会少一字节，它自己写出来的就是截断的
  raw: [noise(H * 64), '50631439444fc31ab0f24cf39e37b5d04f6e5852a882e959a83d98a34b4a94eb'],
}
let chdman = true
try { execFileSync('chdman', ['help'], { stdio: 'ignore' }) } catch (error) { chdman = error.code !== 'ENOENT' }
const dir = mkdtempSync(path.join(tmpdir(), 'psp-chd-'))
try {
  for (const [name, [iso, golden]] of Object.entries(cases)) {
    const { chd } = convert(iso)
    const digest = createHash('sha256').update(chd).digest('hex')
    if (chdman) {
      const input = path.join(dir, 'in.iso'), mine = path.join(dir, 'mine.chd'), theirs = path.join(dir, 'ref.chd')
      writeFileSync(input, iso)
      writeFileSync(mine, chd)
      execFileSync('chdman', ['verify', '-i', mine], { stdio: 'ignore' })
      execFileSync('chdman', ['createdvd', '-hs', String(H), '-c', 'zstd', '-i', input, '-o', theirs, '-f'], { stdio: 'ignore' })
      const reference = readFileSync(theirs)
      if (process.env.PRINT_GOLDEN) console.log(name, createHash('sha256').update(reference).digest('hex'))
      assert.ok(chd.equals(reference), `${name}：与 chdman 的成品不同`)
    }
    if (!process.env.PRINT_GOLDEN) assert.equal(digest, golden, `${name}：成品与 chdman 基准不同`)
  }

  // ---- 回读布局：只靠 layout() 就能把原文拼回来，重复块要指到正确的位置 ----
  const iso = cases.mixed[0]
  const { hunks, chd } = convert(iso)
  const out = new Uint8Array(iso.length)
  const expand = (start, lengths, first) => {
    lengths.forEach((length, i) => {
      if (length === HUNK_SELF) return
      const raw = chd.subarray(start, (start += length))
      out.set(length === H ? raw : decompress(new Uint8Array(raw)), (first + i) * H)
    })
    return start
  }
  const total = hunks.lengths.length
  for (let first = 0; first < total; first += 64) {
    const end = Math.min(total, first + 64)
    const layout = hunks.layout(first, end)
    assert.equal(expand(layout.start, hunks.lengths.slice(first, end), first), layout.end)
    for (const repeat of layout.repeats) assert.equal(expand(repeat.start, repeat.lengths, repeat.hunk), repeat.end)
  }
  assert.ok(Buffer.from(out).equals(Buffer.from(iso)), '按布局回读的内容与原文不同')
  assert.ok(hunks.lengths.filter((length) => length === HUNK_SELF).length > 400, '重复块没有被合并')
} finally {
  rmSync(dir, { recursive: true, force: true })
}

// ---- 后台接线 ----
const form = readFileSync(new URL('../src/admin/GameForm.tsx', import.meta.url), 'utf8')
assert.match(form, /let uploadFile: Blob = localChd\?\.file \?\? uploadSourceFile/, '上传的必须是转好的 CHD，不能把 ISO 字节写进 .chd')
assert.match(form, /pspIsoToChd \|\| psxIsoToChd \|\| pspLocalChd\) \{\s+try \{\s+const choice/, '本机转换也要先确认是否覆盖已有 CHD')
const service = readFileSync(new URL('../src/services/pspChd.ts', import.meta.url), 'utf8')
assert.ok(service.indexOf("op: 'expand'") < service.indexOf("op: 'mark'"), '完成标记只能在回读校验之后写')

console.log(`✓ PSP ISO → CHD：成品与 chdman 逐字节相同${chdman ? '（已现场比对）' : '（固定基准）'}`)
