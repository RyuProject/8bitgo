/** 引擎直取 ROM / BIOS 换线时，区分真的取消与引擎自己的请求超时。 */
export const ROM_ROUTE_RESPONSE_TIMEOUT_MS = 8_000

type FailureContext = {
  signalAborted: boolean
  live: boolean
  method: string
  hasBody: boolean
  critical: boolean
  http: boolean
}

/**
 * EmulatorJS 会在 30 秒没有拿到响应头时主动 abort fetch。页面仍处于开局阶段时，
 * 这代表当前线路超时，应该给同一对象一次别的域名机会；页面卸载、非 GET 和外链仍不重试。
 */
export function isRetryableRomFetchFailure(failure: unknown, context: FailureContext): boolean {
  const detail = failure && typeof failure === 'object' ? failure as { name?: unknown; status?: unknown } : {}
  const name = String(detail.name ?? '')
  const status = Number(detail.status)
  const serverFailure = status >= 500 || status === 429
  const activeRequestTimeout = (name === 'AbortError' || name === 'TimeoutError') && context.signalAborted && context.live

  if (!context.live || !context.critical || !context.http || context.method !== 'GET' || context.hasBody) return false
  if (context.signalAborted && !activeRequestTimeout) return false
  return serverFailure || name === 'TypeError' || activeRequestTimeout
}

type RouteFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

/**
 * 备用域名必须拿新的 AbortSignal：原信号若已被引擎超时取消，原样传给 fetch 会让备用请求
 * 在发出前就失败。每次只等有限时间的响应头；正文的进度 / 空闲超时仍由引擎原有下载器管理。
 */
export async function fetchRomRouteAttempt(
  fetcher: RouteFetch,
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  isLive: () => boolean,
  timeoutMs = ROM_ROUTE_RESPONSE_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController()
  const parentSignal = init?.signal
  let deadline: ReturnType<typeof setTimeout> | undefined
  let activityCheck: ReturnType<typeof setInterval> | undefined
  let timedOut = false
  const abortForParent = () => controller.abort()
  const inactiveError = () => {
    const error = new Error('ROM 备用线路请求已取消')
    error.name = 'AbortError'
    return error
  }

  if (parentSignal && !parentSignal.aborted) parentSignal.addEventListener('abort', abortForParent, { once: true })
  activityCheck = setInterval(() => {
    if (!isLive()) controller.abort()
  }, 100)
  deadline = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, Math.max(1, timeoutMs))

  try {
    if (!isLive()) throw inactiveError()
    const response = await fetcher(input, { ...init, signal: controller.signal })
    if (!isLive()) {
      void response.body?.cancel().catch(() => {})
      throw inactiveError()
    }
    return response
  } catch (error) {
    if (timedOut) {
      const timeout = new Error('ROM 备用线路等待响应头超时')
      timeout.name = 'TimeoutError'
      throw timeout
    }
    throw error
  } finally {
    if (deadline !== undefined) clearTimeout(deadline)
    if (activityCheck !== undefined) clearInterval(activityCheck)
    parentSignal?.removeEventListener('abort', abortForParent)
  }
}
