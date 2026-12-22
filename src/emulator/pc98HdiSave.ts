/** HDI 在 DOSBox-X 中以整盘文件写入。只归档变化的块，避免每次保存都上传整张硬盘。 */
const MAGIC = new TextEncoder().encode('8BG98HD1')
const BLOCK = 64 * 1024
const HEADER = MAGIC.length + 64 + 8

export async function pc98HdiFingerprint(image: ArrayBuffer): Promise<string> {
  if (!globalThis.crypto?.subtle) throw new Error('当前浏览器无法校验 HDI 版本')
  const digest = await crypto.subtle.digest('SHA-256', image)
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function pc98HdiSaveKey(game: string, fingerprint: string): string {
  if (!/^[a-f0-9]{64}$/.test(fingerprint)) throw new Error('HDI 版本指纹无效')
  // 超长本地文件名也要保留完整身份，避免截断后不同游戏共用存档。
  const clean = game.trim().replace(/[/\\\x00-\x1f\x7f]/g, '_') || 'game' // eslint-disable-line no-control-regex
  const chars = Array.from(clean)
  let hash = 0x811c9dc5
  for (const char of clean) hash = Math.imul(hash ^ char.codePointAt(0)!, 0x01000193) >>> 0
  const prefix = chars.length <= 120 ? clean : `${chars.slice(0, 110).join('')}~${hash.toString(16)}`
  return `${prefix}:pc98:${fingerprint.slice(0, 24)}`
}

/** 即使没有变化也返回一个合法空差异，供玩家撤销此前写入时覆盖旧存档。 */
export function encodePc98HdiChanges(base: Uint8Array, current: Uint8Array, fingerprint: string): Uint8Array {
  if (base.length !== current.length || !/^[a-f0-9]{64}$/.test(fingerprint)) throw new Error('HDI 存档与原盘不匹配')
  const changed: number[] = []
  for (let start = 0; start < base.length; start += BLOCK) {
    const end = Math.min(start + BLOCK, base.length)
    for (let i = start; i < end; i++) {
      if (base[i] !== current[i]) { changed.push(start); break }
    }
  }
  const size = HEADER + changed.reduce((sum, start) => sum + 4 + Math.min(BLOCK, base.length - start), 0)
  const out = new Uint8Array(size)
  const view = new DataView(out.buffer)
  out.set(MAGIC)
  out.set(new TextEncoder().encode(fingerprint), MAGIC.length)
  view.setUint32(MAGIC.length + 64, base.length, true)
  view.setUint32(MAGIC.length + 68, changed.length, true)
  let at = HEADER
  for (const start of changed) {
    const data = current.subarray(start, Math.min(start + BLOCK, current.length))
    view.setUint32(at, start / BLOCK, true)
    out.set(data, at + 4)
    at += 4 + data.length
  }
  return out
}

/** 先完整验证差异包，再复制原盘，避免损坏或错版本存档污染启动盘。 */
export function applyPc98HdiChanges(base: Uint8Array, changes: Uint8Array, fingerprint: string): Uint8Array<ArrayBuffer> {
  const invalid = () => new Error('HDI 存档损坏或与当前镜像版本不匹配')
  if (changes.length < HEADER || !MAGIC.every((byte, i) => changes[i] === byte) ||
      new TextDecoder().decode(changes.subarray(MAGIC.length, MAGIC.length + 64)) !== fingerprint) throw invalid()
  const view = new DataView(changes.buffer, changes.byteOffset, changes.byteLength)
  if (view.getUint32(MAGIC.length + 64, true) !== base.length) throw invalid()
  const count = view.getUint32(MAGIC.length + 68, true)
  if (count > Math.ceil(base.length / BLOCK)) throw invalid()
  const blocks: Array<{ start: number; data: Uint8Array }> = []
  let at = HEADER, previous = -1
  for (let i = 0; i < count; i++) {
    if (at + 4 > changes.length) throw invalid()
    const index = view.getUint32(at, true)
    const start = index * BLOCK
    if (index <= previous || start >= base.length) throw invalid()
    const length = Math.min(BLOCK, base.length - start)
    if (at + 4 + length > changes.length) throw invalid()
    blocks.push({ start, data: changes.subarray(at + 4, at + 4 + length) })
    at += 4 + length
    previous = index
  }
  if (at !== changes.length) throw invalid()
  const image = Uint8Array.from(base)
  for (const block of blocks) image.set(block.data, block.start)
  return image
}

export const PC98_HDI_SAVE_HEADER_BYTES = HEADER
