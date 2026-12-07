/**
 * JAR 代理只接受单个文件名。正式游戏库会用原始语言保留文件名，路径分隔符除外，
 * 否则中文 / 法文文件名会在到达对象存储前被误判成坏请求并返回 HTTP 400。
 */
const MAX_JAR_NAME_LENGTH = 240

export function isSafeJarName(name) {
  if (typeof name !== 'string' || name.length === 0 || name.length > MAX_JAR_NAME_LENGTH) return false
  if (name.includes('/') || name.includes('\\') || /[\u0000-\u001f\u007f]/u.test(name)) return false
  if (!/^[\p{L}\p{M}\p{N}\p{P}\p{S}\p{Zs}]+\.(?:jar|jad)$/iu.test(name)) return false
  const stem = name.replace(/\.(?:jar|jad)$/iu, '')
  return stem.length > 0 && !/^\.+$/u.test(stem)
}
