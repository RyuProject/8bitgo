const VIDEO_EXTENSION = /\.(?:mp4|m4v|mov|webm|mkv|avi|ogv|ogg)$/i
const GENERATED_VERSION = /-8bg-[a-z0-9]+-[a-z0-9]+$/i
const MAX_VIDEO_KEY_LENGTH = 500

function createVersion(): string {
  const nonce = globalThis.crypto?.randomUUID?.().replaceAll('-', '').slice(0, 12)
    || Math.random().toString(36).slice(2, 14)
  return `${Date.now().toString(36)}-${nonce}`
}

/**
 * 每次卡片视频上传都换一个对象 key。
 * Worker 会按对象 key 缓存视频 10 分钟；原地覆盖会让数据库看起来没变化，还可能继续播放旧缓存。
 */
export function versionedCardVideoKey(baseKey: string, extension: string, version = createVersion()): string {
  const ext = extension.startsWith('.') ? extension.toLowerCase() : `.${extension.toLowerCase()}`
  if (!/^\.(?:mp4|m4v|mov|webm|mkv|avi|ogv|ogg)$/.test(ext)) {
    throw new Error('卡片视频扩展名无效')
  }

  // 重新上传已版本化的视频时先退回稳定文件名，避免每次上传都把 key 越叠越长。
  const stem = String(baseKey || '').trim().replace(VIDEO_EXTENSION, '').replace(GENERATED_VERSION, '')
  const safeVersion = String(version).toLowerCase().replace(/[^a-z0-9-]/g, '').replace(/-+/g, '-').replace(/^-|-$/g, '')
  if (!stem || !safeVersion) throw new Error('卡片视频 key 或版本号无效')

  const suffix = `-8bg-${safeVersion}`
  const maxStemLength = MAX_VIDEO_KEY_LENGTH - suffix.length - ext.length
  if (maxStemLength < 1) throw new Error('卡片视频地址过长，请缩短对象 key')

  // 数据库列按字符数限制；同时按 UTF-16 单位计长，避免截断非 BMP 文件名或超过列上限。
  let boundedStem = ''
  for (const character of stem) {
    if (boundedStem.length + character.length > maxStemLength) break
    boundedStem += character
  }
  if (!boundedStem) throw new Error('卡片视频地址过长，请缩短对象 key')
  return `${boundedStem}${suffix}${ext}`
}
