/** Flash 文件导入和导出共用上限，避免导出的文件无法重新读入。 */
export const FLASH_SAVE_MAX_BYTES = 64 * 1024 * 1024
export const FLASH_SAVE_MAX_SLOTS = 4096
export const FLASH_SAVE_MAX_SLOT_NAME = 2048
const WORK_SLICE_CHARS = 1024 * 1024

/** 检查编码和填充即可判断能否解码，避免为每个大槽再创建一份二进制字符串。 */
export function isFlashBase64(value: string): boolean {
  if (!value.length || value.length > FLASH_SAVE_MAX_BYTES || value.length % 4 === 1 || /[^A-Za-z0-9+/=]/.test(value)) return false
  const padding = value.indexOf('=')
  return padding < 0 || (padding >= 2 && value.length % 4 === 0 &&
    (padding === value.length - 1 || (padding === value.length - 2 && value[padding + 1] === '=')))
}

/**
 * 对槽名和内容逐字计算校验值。排序让不同的对象属性顺序得到同一结果，长度分隔避免槽边界混淆。
 * 直接遍历字符串，省去为大存档再创建一份 JSON 和编码缓冲区。
 */
function checksumParts(entries: Readonly<Record<string, string>>): string[] {
  const parts: string[] = []
  for (const key of Object.keys(entries).sort()) {
    const value = entries[key]
    parts.push(`${key.length}:`, key, `${value.length}:`, value)
  }
  return parts
}

function checksumState() {
  let first = 0x811c9dc5
  let second = 0x9e3779b9
  return {
    add(text: string, start = 0, end = text.length) {
      for (let i = start; i < end; i++) {
        const code = text.charCodeAt(i)
        first = Math.imul(first ^ code, 0x01000193)
        second = Math.imul(second ^ code, 0x85ebca6b)
        second = (second << 13) | (second >>> 19)
      }
    },
    digest: () => `flash-fnv2:${(first >>> 0).toString(16).padStart(8, '0')}${(second >>> 0).toString(16).padStart(8, '0')}`,
  }
}

export function flashEntriesChecksum(entries: Readonly<Record<string, string>>): string {
  const state = checksumState()
  for (const part of checksumParts(entries)) state.add(part)
  return state.digest()
}

/** 大档分段校验并让出主线程，避免低性能设备在存读档时长时间卡住。 */
export async function flashEntriesChecksumAsync(entries: Readonly<Record<string, string>>): Promise<string> {
  const state = checksumState()
  let budget = WORK_SLICE_CHARS
  for (const part of checksumParts(entries)) {
    for (let start = 0; start < part.length;) {
      const end = Math.min(start + budget, part.length)
      state.add(part, start, end)
      budget -= end - start
      start = end
      if (!budget) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
        budget = WORK_SLICE_CHARS
      }
    }
  }
  return state.digest()
}

/** 旧版文件没有校验值，仍可恢复；带校验值的新文件必须完整匹配。 */
export function matchesFlashEntriesChecksum(entries: Readonly<Record<string, string>>, checksum: unknown): boolean {
  return checksum === undefined || (typeof checksum === 'string' && checksum === flashEntriesChecksum(entries))
}

export async function matchesFlashEntriesChecksumAsync(entries: Readonly<Record<string, string>>, checksum: unknown): Promise<boolean> {
  return checksum === undefined || (typeof checksum === 'string' && checksum === await flashEntriesChecksumAsync(entries))
}

/** 导出也要遵守导入上限；先检查字符量，避免对超大内容再做整份序列化。 */
export async function flashSaveBlob(file: { entries: Record<string, string> }, tooLarge: string): Promise<Blob> {
  const slots = Object.entries(file.entries)
  if (slots.length > FLASH_SAVE_MAX_SLOTS) throw new Error(tooLarge)
  let characters = 0
  for (const [key, value] of slots) {
    if (key.length > FLASH_SAVE_MAX_SLOT_NAME) throw new Error(tooLarge)
    characters += key.length + value.length
    if (characters > FLASH_SAVE_MAX_BYTES) throw new Error(tooLarge)
  }
  // 超限时无需再遍历全部内容计算校验；所有新导出统一带上校验值。
  const checksum = characters <= WORK_SLICE_CHARS
    ? flashEntriesChecksum(file.entries)
    : await flashEntriesChecksumAsync(file.entries)
  if (characters <= 1024 * 1024) {
    const blob = new Blob([JSON.stringify({ ...file, checksum })], { type: 'application/json' })
    if (blob.size > FLASH_SAVE_MAX_BYTES) throw new Error(tooLarge)
    return blob
  }
  // 大档逐段转成 UTF-8，避免同时保留整份 JSON 字符串和编码副本。
  const { entries: _entries, ...metadata } = file
  const header = JSON.stringify({ ...metadata, checksum })
  const encoder = new TextEncoder()
  const parts: BlobPart[] = []
  let bytes = 0
  const append = (text: string) => {
    const encoded = encoder.encode(text)
    bytes += encoded.byteLength
    if (bytes > FLASH_SAVE_MAX_BYTES) throw new Error(tooLarge)
    parts.push(encoded)
  }
  append(header.slice(0, -1) + ',"entries":{')
  let first = true
  let budget = WORK_SLICE_CHARS
  for (const [key, value] of slots) {
    append((first ? '' : ',') + JSON.stringify(key) + ':"')
    first = false
    for (let start = 0; start < value.length;) {
      let end = Math.min(start + 64 * 1024, value.length)
      // UTF-16 代理对必须一起转义，否则分段后会改变原始字符。
      const previous = value.charCodeAt(end - 1)
      const next = value.charCodeAt(end)
      if (end < value.length && previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end--
      append(JSON.stringify(value.slice(start, end)).slice(1, -1))
      budget -= end - start
      start = end
      if (budget <= 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
        budget = WORK_SLICE_CHARS
      }
    }
    append('"')
  }
  append('}}')
  return new Blob(parts, { type: 'application/json' })
}
