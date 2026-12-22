/**
 * 主站与大陆镜像的运行时文件内容相同。慢线路上等待整个文件会拖住 JVM，
 * 所以先尝试镜像，短时间内未完成再并行请求同源，完成后立即取消另一条。
 */
export function j2meRuntimeMirrorUrl(input, pageOrigin) {
  try {
    if (pageOrigin !== 'https://8bitgo.com') return ''
    const url = new URL(String(input), pageOrigin)
    if (url.origin !== pageOrigin ||
        !/^\/j2me\/(?:freej2me-web\.jar|libmidi\/libmidi\.wasm)$/.test(url.pathname)) return ''
    return 'https://cn.8bitgo.com/_cn' + url.pathname + url.search
  } catch { return '' }
}

/** 只加速固定的运行时文件。游戏包仍由播放器的完整性校验流程读取。 */
export async function fetchJ2meRuntime(input, init = {}, environment = {}) {
  const origin = environment.origin ?? globalThis.location?.origin ?? ''
  const fetchImpl = environment.fetchImpl ?? globalThis.fetch
  const mirror = j2meRuntimeMirrorUrl(input, origin)
  if (!mirror) return fetchImpl(input, init)
  const signal = init.signal
  if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
  return new Promise((resolve, reject) => {
    const controllers = [new AbortController(), new AbortController()]
    let settled = false, startedOrigin = false, failures = 0, firstError
    let hedgeTimer, timeout
    const cleanup = () => {
      clearTimeout(hedgeTimer)
      clearTimeout(timeout)
      signal?.removeEventListener('abort', onAbort)
    }
    const stop = (error) => {
      if (settled) return
      settled = true
      cleanup()
      for (const controller of controllers) controller.abort()
      reject(error)
    }
    function onAbort() { stop(signal.reason ?? new DOMException('Aborted', 'AbortError')) }
    const launch = (index, url) => {
      if (settled || (index === 1 && startedOrigin)) return
      if (index === 1) startedOrigin = true
      void (async () => {
        try {
          const response = await fetchImpl(url, {
            ...init, credentials: index === 0 ? 'omit' : 'same-origin', signal: controllers[index].signal,
          })
          if (!response.ok || /text\/html/i.test(response.headers.get('content-type') || '')) {
            void response.body?.cancel().catch(() => {})
            throw new Error('运行时文件不可用')
          }
          const length = Number(response.headers.get('content-length') || 0)
          if (length > 32 * 1024 * 1024) {
            void response.body?.cancel().catch(() => {})
            throw new Error('运行时文件过大')
          }
          const bytes = await response.arrayBuffer()
          if (!bytes.byteLength || bytes.byteLength > 32 * 1024 * 1024) throw new Error('运行时文件长度异常')
          if (settled) return
          settled = true
          cleanup()
          controllers[1 - index].abort()
          resolve(new Response(bytes, { headers: { 'Content-Type': response.headers.get('content-type') || 'application/octet-stream' } }))
        } catch (error) {
          if (settled) return
          firstError ??= error
          failures++
          if (!startedOrigin) {
            clearTimeout(hedgeTimer)
            launch(1, input)
          }
          if (failures === 2) stop(firstError)
        }
      })()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    hedgeTimer = setTimeout(() => launch(1, input), environment.hedgeMs ?? 2500)
    timeout = setTimeout(() => stop(new Error('运行时文件下载超时')), environment.timeoutMs ?? 90000)
    launch(0, mirror)
  })
}
