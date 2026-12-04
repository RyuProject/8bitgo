/**
 * 认出用到 JSR-184（M3G，javax.microedition.m3g）的 J2ME 游戏。
 *
 * 备用 JVM j2me-web 没有 M3G（见 AGENTS.md：3D 不打算做空实现冒充可玩），而主运行时 CheerpJ + FreeJ2ME 自带
 * kemulator 的 M3G。2026-11-27～30《模拟人生 3》系列在大陆 CheerpJ 慢时被 45 秒卡死规则切到 j2me-web，
 * 必然报 NoClassDefFoundError: javax.microedition.m3g.*（诊断 #4363 / #4461 / #4463）；同一批游戏在 CheerpJ
 * 上是起得来的。所以 M3G 游戏不换备用运行时，继续等 CheerpJ。
 *
 * 判据：任何一个 .class 的常量池里出现 `javax/microedition/m3g/`。类名再怎么混淆，平台 API 的名字都留着。
 */
import { extractZipEntry, listZipEntries } from '@/lib/unzip'

const M3G_MARK = new TextEncoder().encode('javax/microedition/m3g/')
/** 单个 class 解压上限；正常 J2ME class 远小于它 */
const MAX_CLASS_BYTES = 4 * 1024 * 1024
/** 整个 JAR 最多解压这么多字节就放弃判断（按「不确定」处理） */
const MAX_TOTAL_BYTES = 64 * 1024 * 1024

function contains(haystack: Uint8Array, needle: Uint8Array): boolean {
  const first = needle[0]
  const last = haystack.length - needle.length
  outer: for (let i = 0; i <= last; i++) {
    if (haystack[i] !== first) continue
    for (let j = 1; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer
    return true
  }
  return false
}

/**
 * true = 用到 M3G；false = 确认没用到；null = 读不出来（不是 JAR、太大、解压失败）。
 * 调用方对 null 应按原有逻辑处理，不能当成「用到」。
 */
export async function jarUsesM3g(buf: ArrayBuffer): Promise<boolean | null> {
  let entries
  try {
    entries = listZipEntries(buf)
  } catch {
    return null
  }
  if (!entries.length) return null
  // 先查原样存储的 class（不用解压），再逐个解压
  const classes = entries.filter((entry) => /\.class$/i.test(entry.name))
  if (!classes.length) return null
  let total = 0
  for (const entry of classes) {
    if (entry.uncompressedSize > MAX_CLASS_BYTES) continue
    total += entry.uncompressedSize
    if (total > MAX_TOTAL_BYTES) return null
    let bytes: Uint8Array
    try {
      bytes = await extractZipEntry(buf, entry, MAX_CLASS_BYTES)
    } catch {
      return null
    }
    if (contains(bytes, M3G_MARK)) return true
  }
  return false
}
