/** EmulatorJS 自己失速后用 XHR 重取 ROM：沿用同对象备用线路，避免回退到已经卡住的域名。 */
export interface EjsRomXhrFallbackOptions {
  url: string
  alternateUrls: readonly string[]
  headers?: HeadersInit
  minBytes: number
  expectedBytes?: number
  encoded?: boolean
  preferAlternate: boolean
  signal: AbortSignal
  isLive: () => boolean
  onProgress?: (loaded: number, total: number) => void
  onRouteFailure?: (url: string, reason: 'network' | 'timeout' | 'server') => void
  onRouteTransfer?: (url: string, bytes: number, elapsedMs: number) => void
  onRouteChange?: (url: string) => void
  timeoutMs?: number
  document?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>
  xhrFactory?: () => XMLHttpRequest
}

/**
 * Fetch 读流失速后，XHR 从完整文件开头重取。只有收齐且长度合理的 ROM 才交给核心；
 * 失速线路先试备用域，NotReadableError 则先试当前域，所有尝试都受空闲超时和会话取消约束。
 */
export function downloadEjsRomWithXhrFallback(options: EjsRomXhrFallbackOptions): Promise<ArrayBuffer> {
  const timeoutMs = Math.max(1_000, Number(options.timeoutMs) || 20_000)
  const routes = [...new Set([
    ...(options.preferAlternate ? options.alternateUrls : []),
    options.url,
    ...(!options.preferAlternate ? options.alternateUrls : []),
  ].filter(Boolean))]
  const doc = options.document ?? (typeof document === 'undefined' ? undefined : document)
  const makeXhr = options.xhrFactory ?? (() => new XMLHttpRequest())

  return new Promise((resolve, reject) => {
    let routeIndex = 0
    let active: XMLHttpRequest | null = null
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    let settled = false
    let lastError: Error = new Error('没有可用的 ROM 备用线路')

    const clearIdle = () => {
      if (idleTimer !== undefined) clearTimeout(idleTimer)
      idleTimer = undefined
    }
    const cleanup = () => {
      clearIdle()
      doc?.removeEventListener('visibilitychange', onVisibility)
      options.signal.removeEventListener('abort', onAbort)
    }
    const finish = (error?: Error, bytes?: ArrayBuffer) => {
      if (settled) return
      settled = true
      cleanup()
      active = null
      if (error) reject(error)
      else resolve(bytes!)
    }
    const failRoute = (
      url: string,
      reason: 'network' | 'timeout' | 'server',
      error: Error,
      retryNext = true,
      recordFailure = true,
    ) => {
      lastError = error
      if (recordFailure) {
        try { options.onRouteFailure?.(url, reason) } catch { /* 线路记分不能影响开局 */ }
      }
      if (options.signal.aborted) {
        finish(options.signal.reason instanceof Error ? options.signal.reason : error)
      } else if (!options.isLive()) {
        finish(new DOMException('ROM 请求已随会话结束', 'AbortError'))
      } else if (retryNext && routeIndex < routes.length) {
        startNext()
      } else {
        finish(new Error(`XHR ROM 全线路失败：${error.message}`))
      }
    }
    const armIdle = (url: string) => {
      clearIdle()
      if (doc?.visibilityState === 'hidden') return
      idleTimer = setTimeout(() => {
        const xhr = active
        if (!xhr || settled) return
        lastError = new Error(`XHR ROM 线路 ${safeHost(url)} ${timeoutMs}ms 无新字节`)
        // abort 会进入 onabort；用本地标记区分空闲超时与用户主动取消。
        timedOut = true
        try { xhr.abort() } catch { failRoute(url, 'timeout', lastError) }
      }, timeoutMs)
    }
    let timedOut = false
    const onVisibility = () => {
      if (doc?.visibilityState === 'hidden') clearIdle()
      else if (active) armIdle(routes[Math.max(0, routeIndex - 1)] || options.url)
    }
    const onAbort = () => {
      const xhr = active
      try { xhr?.abort() } catch { /* 已结束 */ }
      finish(options.signal.reason instanceof Error ? options.signal.reason : new DOMException('ROM 请求已取消', 'AbortError'))
    }
    const startNext = () => {
      if (settled) return
      if (options.signal.aborted) return onAbort()
      if (!options.isLive()) return finish(new DOMException('ROM 请求已随会话结束', 'AbortError'))
      const url = routes[routeIndex++]
      if (!url) return finish(lastError)
      let xhr: XMLHttpRequest
      try {
        xhr = makeXhr()
        active = xhr
        xhr.open('GET', url)
        xhr.responseType = 'arraybuffer'
        try {
          if (options.headers) new Headers(options.headers).forEach((value, name) => {
            try { xhr.setRequestHeader(name, value) } catch { /* 浏览器禁止的头交给浏览器默认处理 */ }
          })
        } catch { /* 畸形请求头不能阻止对同一 ROM 的有限线路回退 */ }
      } catch (error) {
        failRoute(url, 'network', error instanceof Error ? error : new Error(String(error)))
        return
      }
      const startedAt = performance.now()
      timedOut = false
      try { options.onRouteChange?.(url) } catch { /* 诊断不能中断下载 */ }
      armIdle(url)
      xhr.onprogress = (event) => {
        if (active !== xhr || settled) return
        armIdle(url)
        if (event.lengthComputable && event.total > 0) {
          try { options.onProgress?.(event.loaded, event.total) } catch { /* 进度 UI 不能中断下载 */ }
        }
      }
      xhr.onload = () => {
        if (active !== xhr || settled) return
        clearIdle()
        const body = xhr.response
        const bytes = body?.byteLength ?? 0
        const type = (xhr.getResponseHeader('Content-Type') || '').split(';')[0]!.trim().toLowerCase()
        const encoding = (xhr.getResponseHeader('Content-Encoding') || '').trim()
        const contentLength = Number(xhr.getResponseHeader('Content-Length') || 0)
        const expected = options.encoded || encoding
          ? 0
          : options.expectedBytes && options.expectedBytes > 0
            ? options.expectedBytes
            : contentLength > 0 ? contentLength : 0
        const errorPage = type === 'text/html' || type === 'application/json' || type === 'application/xml'
        const complete = xhr.status === 200 && body && bytes > 0 && bytes >= options.minBytes &&
          (!expected || bytes === expected) && !errorPage
        if (!complete) {
          const detail = `HTTP ${xhr.status}, 收到 ${bytes}${expected ? ` / ${expected}` : ''} 字节${errorPage ? `（${type}）` : ''}`
          const retryableStatus = errorPage || xhr.status === 0 || xhr.status === 200 || xhr.status === 408 || xhr.status === 425 || xhr.status === 429 || xhr.status >= 500
          const failureKind = xhr.status === 408 || xhr.status === 425 || xhr.status === 429 || xhr.status >= 500 ? 'server' : 'network'
          failRoute(url, failureKind, new Error(detail), retryableStatus, retryableStatus)
          return
        }
        try { options.onRouteTransfer?.(url, bytes, performance.now() - startedAt) } catch { /* 同上 */ }
        finish(undefined, body)
      }
      xhr.onerror = () => {
        if (active !== xhr || settled) return
        clearIdle()
        failRoute(url, 'network', new Error('XHR 网络错误'))
      }
      xhr.onabort = () => {
        if (active !== xhr || settled) return
        clearIdle()
        const timedOutHere = timedOut
        timedOut = false
        failRoute(url, timedOutHere ? 'timeout' : 'network', lastError)
      }
      try { xhr.send() } catch (error) {
        clearIdle()
        failRoute(url, 'network', error instanceof Error ? error : new Error(String(error)))
      }
    }

    options.signal.addEventListener('abort', onAbort, { once: true })
    doc?.addEventListener('visibilitychange', onVisibility)
    startNext()
  })
}

function safeHost(raw: string): string {
  try { return new URL(raw).host } catch { return 'ROM 线路' }
}
