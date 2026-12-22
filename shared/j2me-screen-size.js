/**
 * 从 JAR 清单、文件名和图片尺寸推断虚拟手机画布。图片可能扩展名为 PNG，内容却是 JPEG。
 * 只读取图片头，避免把大量角色贴图当成屏幕尺寸。
 */
const SIZE_KEYS = [
  'midlet-screen-size', 'midlet-resolution', 'midxlet-screensize', 'screen-size',
  'nokia-midlet-original-display-size', 'semc-screen-size',
]

export function parseScreenSize(value) {
  const match = String(value ?? '').match(/(?:^|[^\d])(\d{2,4})\s*[x×*,]\s*(\d{2,4})(?!\d)/i)
  if (!match) return null
  const width = Number(match[1]), height = Number(match[2])
  return width >= 64 && height >= 64 && width <= 1024 && height <= 1024
    ? { width, height } : null
}

function attribute(manifest, key) {
  for (const [name, value] of manifest) if (name.toLowerCase() === key) return value
  return ''
}

export function screenFromHints(manifest, fileName = '') {
  for (const key of SIZE_KEYS) {
    const size = parseScreenSize(attribute(manifest, key))
    if (size) return size
  }
  return parseScreenSize(fileName)
}

/** 读取 PNG、GIF、JPEG 的实际文件头，不依赖扩展名。 */
export function imageScreenSize(bytes) {
  if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    return { width: view.getUint32(16), height: view.getUint32(20) }
  }
  if (bytes.length >= 10 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return { width: bytes[6] | bytes[7] << 8, height: bytes[8] | bytes[9] << 8 }
  }
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null
  for (let pos = 2; pos + 4 <= bytes.length;) {
    if (bytes[pos] !== 0xff) return null
    while (pos + 1 < bytes.length && bytes[pos + 1] === 0xff) pos++
    const marker = bytes[pos + 1]
    pos += 2
    if (marker === 0xd9 || marker === 0xda) return null
    if (marker === 0x01 || marker >= 0xd0 && marker <= 0xd8) continue
    if (pos + 2 > bytes.length) return null
    const length = bytes[pos] << 8 | bytes[pos + 1]
    if (length < 2 || pos + length > bytes.length) return null
    if ((marker >= 0xc0 && marker <= 0xc3 || marker >= 0xc5 && marker <= 0xc7 ||
         marker >= 0xc9 && marker <= 0xcb || marker >= 0xcd && marker <= 0xcf) && length >= 7) {
      return { width: bytes[pos + 5] << 8 | bytes[pos + 6], height: bytes[pos + 3] << 8 | bytes[pos + 4] }
    }
    pos += length
  }
  return null
}

export function screenImagePriority(name) {
  if (/(?:^|[\/_. -])(?:bg|background|backdrop|screen)(?:\d|[\/_. -]|$)/i.test(name)) return 2
  if (/(?:^|[\/_. -])(?:splash|title|logo|menu|intro)(?:\d|[\/_. -]|$)/i.test(name)) return 1
  return 0
}

/** 背景图的完整宽高比更可靠，角色纹理和方形贴图不参与投票。 */
export function screenFromImages(manifest, images) {
  const orientation = ['nokia-midlet-app-orientation', 'glu-screen-mode', 'screen-orientation']
    .map(key => attribute(manifest, key)).join(' ').toLowerCase()
  const landscape = /landscape|horizontal/.test(orientation)
  const portrait = /portrait|vertical/.test(orientation)
  const handsetSizes = new Set(['128x160', '128x128', '176x208', '176x220', '208x208', '240x320',
    '240x400', '240x432', '320x480', '360x640', '480x800', '320x240', '640x360', '800x480'])
  const scores = new Map()
  for (const [name, bytes] of images) {
    const size = imageScreenSize(bytes)
    if (!size) continue
    const { width, height } = size
    const ratio = width / height
    const priority = screenImagePriority(name)
    const key = `${width}x${height}`
    if (Math.min(width, height) < 128 || Math.max(width, height) > 1024 ||
        ratio < 0.4 || ratio > 2.5 || width === height && !(priority === 2 && handsetSizes.has(key)) ||
        landscape && width < height || portrait && width > height) continue
    const row = scores.get(key) ?? { size, count: 0, priority: 0 }
    row.count++
    row.priority = Math.max(row.priority, priority)
    scores.set(key, row)
  }
  const ranked = [...scores.values()]
    .filter(row => row.priority === 2 || row.priority === 1 && row.count >= 2 || row.count >= 3 ||
      row.priority === 1 && handsetSizes.has(`${row.size.width}x${row.size.height}`))
    .sort((a, b) => (b.priority * 6 + Math.min(b.count, 4)) - (a.priority * 6 + Math.min(a.count, 4)))
  if (ranked.length) return ranked[0].size
  return landscape ? { width: 320, height: 240 } : null
}

function parseManifest(text) {
  const result = new Map()
  let key = ''
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (line.startsWith(' ') && key) result.set(key, result.get(key) + line.slice(1))
    else if (!line.trim()) { if (result.size) break }
    else {
      const colon = line.indexOf(':')
      if (colon > 0) { key = line.slice(0, colon).trim(); result.set(key, line.slice(colon + 1).trim()) }
    }
  }
  return result
}

function jarDirectory(bytes) {
  if (bytes.length < 22) return []
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let end = bytes.length - 22
  const lower = Math.max(0, end - 65535)
  while (end >= lower && view.getUint32(end, true) !== 0x06054b50) end--
  if (end < lower || view.getUint16(end + 4, true) || view.getUint16(end + 6, true)) return []
  const count = view.getUint16(end + 10, true)
  let pos = view.getUint32(end + 16, true)
  const directoryEnd = pos + view.getUint32(end + 12, true)
  if (count > 12000 || directoryEnd > end) return []
  const decoder = new TextDecoder()
  const entries = []
  for (let i = 0; i < count; i++) {
    if (pos + 46 > directoryEnd || view.getUint32(pos, true) !== 0x02014b50) return []
    const method = view.getUint16(pos + 10, true)
    const compressed = view.getUint32(pos + 20, true), size = view.getUint32(pos + 24, true)
    const nameLength = view.getUint16(pos + 28, true), extra = view.getUint16(pos + 30, true)
    const comment = view.getUint16(pos + 32, true), offset = view.getUint32(pos + 42, true)
    const next = pos + 46 + nameLength + extra + comment
    if (next > directoryEnd || offset + 30 > bytes.length) return []
    const name = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLength))
    entries.push({ name, method, compressed, size, offset })
    pos = next
  }
  return entries
}

async function entryBytes(bytes, entry, limit) {
  if (!entry || entry.size > limit || entry.compressed > bytes.length) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.getUint32(entry.offset, true) !== 0x04034b50) return null
  const start = entry.offset + 30 + view.getUint16(entry.offset + 26, true) + view.getUint16(entry.offset + 28, true)
  if (start + entry.compressed > bytes.length) return null
  const raw = bytes.subarray(start, start + entry.compressed)
  if (entry.method === 0) return raw.length === entry.size ? raw : null
  if (entry.method !== 8 || typeof DecompressionStream === 'undefined') return null
  try {
    const reader = new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader()
    const chunks = []
    let total = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.length
      if (total > limit) { await reader.cancel(); return null }
      chunks.push(value)
    }
    if (total !== entry.size) return null
    const result = new Uint8Array(total)
    let pos = 0
    for (const chunk of chunks) { result.set(chunk, pos); pos += chunk.length }
    return result
  } catch { return null }
}

/** 优先使用明确声明，缺失时从背景图片推断。无法确定时让运行时保留默认值。 */
export async function detectJ2meScreen(bytes, fileName = '') {
  try {
    const entries = jarDirectory(bytes)
    const manifestEntry = entries.find(entry => entry.name.toUpperCase() === 'META-INF/MANIFEST.MF')
    const manifestBytes = await entryBytes(bytes, manifestEntry, 65536)
    const manifest = parseManifest(manifestBytes ? new TextDecoder().decode(manifestBytes) : '')
    const hint = screenFromHints(manifest, fileName)
    if (hint) return hint
    const candidates = entries.filter(entry => /\.(?:png|gif|jpe?g)$/i.test(entry.name) && entry.size <= 2 * 1024 * 1024)
      .sort((a, b) => screenImagePriority(b.name) - screenImagePriority(a.name))
      .slice(0, 384)
    const images = []
    let budget = 24 * 1024 * 1024
    for (let at = 0; at < candidates.length; at += 8) {
      const batch = candidates.slice(at, at + 8).filter(entry => {
        if (entry.size > budget) return false
        budget -= entry.size
        return true
      })
      const decoded = await Promise.all(batch.map(async entry => [entry, await entryBytes(bytes, entry, 2 * 1024 * 1024)]))
      for (const [entry, image] of decoded) if (image) images.push([entry.name, image.subarray(0, 65536)])
      // 背景图已全部检查时，后面的角色贴图无法胜出，无需继续解压。
      if (at + 8 >= 16 && screenImagePriority(candidates[at + 8]?.name ?? '') < 2 &&
          images.some(([name]) => screenImagePriority(name) === 2)) {
        const size = screenFromImages(manifest, images)
        if (size) return size
      }
    }
    return screenFromImages(manifest, images)
  } catch { return null }
}

/** 边下载边限制大小，避免为分辨率推断而长期占用内存。 */
async function fetchJar(url) {
  const controller = new AbortController()
  const hardTimer = setTimeout(() => controller.abort(), 180000)
  let idleTimer
  const touch = () => { clearTimeout(idleTimer); idleTimer = setTimeout(() => controller.abort(), 30000) }
  touch()
  try {
    const response = await fetch(url, { cache: 'force-cache', signal: controller.signal })
    const limit = 32 * 1024 * 1024
    if (!response.ok || Number(response.headers.get('content-length')) > limit || !response.body) {
      await response.body?.cancel().catch(() => {})
      return null
    }
    const reader = response.body.getReader(), chunks = []
    let total = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      touch()
      total += value.length
      if (total > limit) { await reader.cancel(); return null }
      chunks.push(value)
    }
    const bytes = new Uint8Array(total)
    let pos = 0
    for (const chunk of chunks) { bytes.set(chunk, pos); pos += chunk.length }
    return bytes
  } catch { return null }
  finally { clearTimeout(hardTimer); clearTimeout(idleTimer) }
}

export async function prepareJ2meScreen(memoryJar, url, fileName) {
  try {
    const bytes = memoryJar ? await memoryJar : await fetchJar(url)
    if (!bytes || bytes.length > 32 * 1024 * 1024) return null
    return { bytes, size: await detectJ2meScreen(bytes, fileName) }
  } catch { return null }
}

/** 在 MIDlet 创建画布之前写入本局设置，FreeJ2ME 随后从同一份配置读取尺寸。 */
export async function configureJ2meScreen(lib, jarPath, fileName, size) {
  if (!size) return false
  try {
    const File = await lib.java.io.File
    const MIDletLoader = await lib.org.recompile.mobile.MIDletLoader
    const Launcher = await lib.pl.zb3.freej2me.launcher.LauncherUtil
    const loader = await MIDletLoader.getMIDletLoader(await new File(jarPath))
    await Launcher.ensureAppId(loader, fileName)
    const appId = await loader.getAppId()
    const HashMap = await lib.java.util.HashMap
    const settings = await new HashMap()
    await settings.put('width', String(size.width))
    await settings.put('height', String(size.height))
    await Launcher.saveApp(appId, settings, null, null)
    return true
  } catch { return false }
}
