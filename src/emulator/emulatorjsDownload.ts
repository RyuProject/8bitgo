import type { LoadPhase } from './types'

/**
 * 优选线路会把游戏从根相对地址改写到另一个资源域；引擎拿到绝对地址后，
 * 只用 startsWith 会把同一路径的 ROM 误分成配套资源，漏掉网络计时和致命下载错误。
 */
function matchesGameUrl(url: string, gameUrl: string): boolean {
  if (!url || !gameUrl) return false
  if (url.startsWith(gameUrl)) return true
  try {
    return new URL(url, 'https://8bitgo.invalid').pathname ===
      new URL(gameUrl, 'https://8bitgo.invalid').pathname
  } catch {
    return false
  }
}

/**
 * srcdoc 模拟器 iframe 的 origin 可能是 `null`，但文档基址和 ROM 地址仍能解析根相对请求。
 * 逐个基址尝试，免得把真正的 HTTP ROM 当成本地 Blob 而漏记网络阶段。
 */
export function isHttpEmulatorJsRequest(url: string, bases: readonly string[] = []): boolean {
  const isHttp = (value: URL) => value.protocol === 'http:' || value.protocol === 'https:'
  try {
    if (isHttp(new URL(url))) return true
  } catch {
    /* 根相对地址需要文档或 ROM 基址 */
  }
  for (const base of bases) {
    if (!base || base === 'null') continue
    try {
      if (isHttp(new URL(url, base))) return true
    } catch {
      /* about:srcdoc 等不可解析的基址继续试下一项 */
    }
  }
  return false
}

/**
 * 引擎下载按用途分类。独立成纯函数，是为了把“核心 404 不能回落坏 CDN”写进 Node 回归测试，
 * 而不用在测试里加载整份依赖浏览器环境的 EmulatorJS 适配器。
 */
export function emulatorJsDownloadPhase(url: string, gameUrl = ''): LoadPhase {
  if (matchesGameUrl(url, gameUrl)) return 'rom'
  if (/\/cores\/|-wasm\.data/.test(url)) return 'engine'
  return 'assets'
}

/** ROM、BIOS 和自托管核心缺任一项都不可能可靠开局。 */
export function isCriticalEmulatorJsDownload(url: string, gameUrl = '', biosUrl = ''): boolean {
  if (!url) return false
  return emulatorJsDownloadPhase(url, gameUrl) === 'engine'
    || matchesGameUrl(url, gameUrl)
    || Boolean(biosUrl && url.startsWith(biosUrl))
}
