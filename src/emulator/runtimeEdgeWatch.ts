/**
 * 把预热请求（httpWarm.ts）接到线路监视器（runtimeEdgeRoute.ts）上：加速入口失速 / 极慢时
 * 判坏、持久化、中止还挂在坏线上的预热，并把没下完的那几份改从同源重新预热。
 *
 * 只看预热这一路：运行时正式加载（<script>、Worker、wasm 编译）大多命中预热写进的 HTTP 缓存，
 * 而且没有字节级进度可看；预热慢，正式请求只会更慢。
 */
import { cancelHttpWarms, subscribeHttpWarmEvents, warmHttpCache } from './httpWarm'
import { createEdgeRouteMonitor, onRuntimeEdgeBad, type RuntimeEdgeKind } from './runtimeEdgeRoute'
import { EJS_PATH, ejsBase, ejsEdgePrefix, markRuntimeEdgeBad } from './paths'
import { diagLog } from '@/services/startupDiagnostics'

const CHECK_INTERVAL_MS = 2_000
const watching = new Set<RuntimeEdgeKind>()

export interface RuntimeEdgeWatchTarget {
  kind: RuntimeEdgeKind
  /** 这种运行时在加速入口上的目录（paths.ts 的 jsdosEdgePrefix 等）；空串 = 不走加速入口 */
  edgePrefix: string
  /** 同源目录，判坏后据此改写 URL */
  originPath: string
  /** 这一页现在实际用的目录；已经不是加速入口（判坏过 / 修补要求同源）就不用盯 */
  currentBase: string
  /** 对源站通常更快的运行时可判持续低吞吐；源站更慢时设 false，只认 30 秒零字节 */
  detectSlow?: boolean
  /** 正文已到达后可能只是断续弱网；某些运行时只把零字节失速当成线路硬故障 */
  stallRequiresNoBytes?: boolean
}

/** 每页每种运行时装一次；返回是否真的装上了 */
export function watchRuntimeEdge(target: RuntimeEdgeWatchTarget): boolean {
  const { kind, edgePrefix, originPath, currentBase, detectSlow = true, stallRequiresNoBytes = false } = target
  if (typeof window === 'undefined' || !edgePrefix || currentBase !== edgePrefix || watching.has(kind)) return false
  watching.add(kind)

  let timer = 0
  let routeStopped = false
  const stopTimer = () => {
    if (timer) window.clearInterval(timer)
    timer = 0
  }
  let unsubscribe: () => void = () => {}
  let unsubscribeBad: () => void = () => {}
  let monitor: ReturnType<typeof createEdgeRouteMonitor>
  const bytesByUrl = new Map<string, number>()
  const stopRoute = () => {
    if (routeStopped) return
    routeStopped = true
    const pending = monitor.openUrls()
    unsubscribe()
    unsubscribeBad()
    stopTimer()
    bytesByUrl.clear()
    // 硬失败可能来自核心下载器而不是预热监视器；同样停止坏线请求，避免继续抢带宽。
    const cancelled = cancelHttpWarms((url) => url.startsWith(edgePrefix))
    for (const url of new Set([...pending, ...cancelled])) warmHttpCache(`${originPath}${url.slice(edgePrefix.length)}`)
  }
  monitor = createEdgeRouteMonitor((verdict, detail) => {
    console.warn(`[runtime-edge] ${kind} 加速入口${verdict === 'stalled' ? '失速' : '过慢'}（${detail}），剩余文件改走同源`)
    diagLog('route', 'warn', `${kind} 运行时加速入口${verdict === 'stalled' ? '失速' : '过慢'}，改走同源并记 2 小时：${detail}`)
    markRuntimeEdgeBad(kind)
    stopRoute()
  })
  unsubscribeBad = onRuntimeEdgeBad(kind, stopRoute)
  unsubscribe = subscribeHttpWarmEvents((event) => {
    if (!event.url.startsWith(edgePrefix)) return
    if (event.type === 'start') {
      bytesByUrl.set(event.url, 0)
      monitor.start(event.url)
      if (detectSlow && !timer) {
        timer = window.setInterval(() => {
          monitor.check(typeof document === 'undefined' || document.visibilityState !== 'hidden')
          if (!monitor.openUrls().length) stopTimer()
        }, CHECK_INTERVAL_MS)
      }
    } else if (event.type === 'bytes') {
      bytesByUrl.set(event.url, (bytesByUrl.get(event.url) ?? 0) + event.bytes)
      monitor.bytes(event.url, event.bytes)
    } else {
      // 普通的失败（HTTP 错误、网络错误）不算线路硬证据：只认失速和吞吐
      const receivedBytes = bytesByUrl.get(event.url) ?? 0
      bytesByUrl.delete(event.url)
      const hardStall = event.outcome === 'stalled' && (!stallRequiresNoBytes || receivedBytes === 0)
      monitor.end(event.url, hardStall ? 'stalled' : event.outcome === 'done' ? 'done' : 'failed')
    }
  })
  return true
}

/**
 * FBNeo 等 EmulatorJS 核心曾在大陆 EdgeOne 上出现预热未完成、随后取不到响应头的现场。
 * 同源对大陆玩家常比 EdgeOne 慢，所以不套用吞吐阈值，只在预热确认 30 秒零字节时换线。
 */
export function watchEjsEdge(): boolean {
  return watchRuntimeEdge({
    kind: 'ejs',
    edgePrefix: ejsEdgePrefix(),
    originPath: EJS_PATH,
    currentBase: ejsBase(),
    detectSlow: false,
    stallRequiresNoBytes: true,
  })
}
