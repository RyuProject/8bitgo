/**
 * 优选线路的后台测速：给 deploy/cname-optimizer 的「按实测速度换线」补样本。
 *
 * 为什么要它：大陆访客的 ROM 正文大多走 cn-assets（EdgeOne 镜像），rom.8bitgo.com / download.8bitgo.com 通常只收到
 * 几十字节的 HEAD，回报里只有成败、没有吞吐（2026-12-13 线上 rateVisitors 一直是 0），优选任务比不出两个优选目标谁快。
 *
 * 做法：只在大陆访客、页面加载完空闲后，按 1/4 的概率、每个浏览器 6 小时最多一次，依次各取一次 64KB 固定探针
 * （和 romRoute.ts 选线用的同一个对象，两边边缘长缓存），结果交给线路记分板（romRouteHealth.ts）。
 * 记分板本来就会把成败与吞吐经 romRouteReport.ts 汇总上报，这里不另开上报通道。
 * 省流量模式、2G、页面在后台时都不测；一次最多多花约 128KB。
 */
import { coverCdnHint } from '@/services/cnHost'
import { recordRomRouteFailure, recordRomRouteTransfer } from '@/services/romRouteHealth'

/** 与 romRoute.ts 的 ROM_ROUTE_PROBE_PATH 一致（测试核对）；不 import 它，免得把选线模块拖进首屏 */
export const SAMPLE_PROBE_PATH = '/roms/_route-probe/v1.bin?v=1'
export const SAMPLE_PROBE_BYTES = 64 * 1024
export const SAMPLE_ORIGINS = ['https://rom.8bitgo.com', 'https://download.8bitgo.com']
export const SAMPLE_RATE = 0.25
export const SAMPLE_INTERVAL_MS = 6 * 60 * 60 * 1000
const STORAGE_KEY = '8bitgo.route-sample.v1'
const TIMEOUT_MS = 15_000

interface Connection { saveData?: boolean; effectiveType?: string }

/** 纯函数：这一次要不要测（便于测试） */
export function shouldSampleRoutes({
  hint, connection, hidden, lastAt, now, random,
}: { hint: string; connection?: Connection; hidden: boolean; lastAt: number; now: number; random: number }): boolean {
  if (hint !== 'cn' || hidden) return false
  if (connection?.saveData) return false
  if (connection?.effectiveType && /(^|-)2g$/.test(connection.effectiveType)) return false
  if (Number.isFinite(lastAt) && lastAt > 0 && now - lastAt >= 0 && now - lastAt < SAMPLE_INTERVAL_MS) return false
  return random < SAMPLE_RATE
}

async function sampleOne(origin: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  const url = `${origin}${SAMPLE_PROBE_PATH}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const res = await fetchImpl(url, { cache: 'no-store', credentials: 'omit', signal: controller.signal })
    if (!res.ok || !res.body) {
      // 5xx 是我们自己 Worker / R2 的事，换 CNAME 救不了；其余按线路不通记
      if (res.status >= 500) recordRomRouteFailure(url, 'server')
      else recordRomRouteFailure(url, 'network')
      return
    }
    const t0 = performance.now()
    const reader = res.body.getReader()
    let bytes = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > SAMPLE_PROBE_BYTES) { await reader.cancel().catch(() => {}); break }
    }
    const elapsedMs = performance.now() - t0
    if (bytes === SAMPLE_PROBE_BYTES) recordRomRouteTransfer(url, bytes, elapsedMs)
    else recordRomRouteFailure(url, 'network')
  } catch (error) {
    recordRomRouteFailure(url, (error as Error)?.name === 'AbortError' ? 'timeout' : 'network')
  } finally {
    clearTimeout(timer)
  }
}

/** 入口在页面 load 之后调用一次；自己判断要不要测 */
export async function runRouteSample(): Promise<void> {
  if (typeof window === 'undefined') return
  let lastAt = 0
  try { lastAt = Number(localStorage.getItem(STORAGE_KEY)) || 0 } catch { /* 隐私模式读不到就当没测过 */ }
  const now = Date.now()
  const connection = (navigator as Navigator & { connection?: Connection }).connection
  if (!shouldSampleRoutes({ hint: coverCdnHint(), connection, hidden: document.visibilityState === 'hidden', lastAt, now, random: Math.random() })) return
  try { localStorage.setItem(STORAGE_KEY, String(now)) } catch { /* 写不了只会多测几次 */ }
  // 依次测，不和页面上真正的下载抢连接
  for (const origin of SAMPLE_ORIGINS) {
    if (document.visibilityState === 'hidden') return
    await sampleOne(origin)
  }
}

export const __test = { sampleOne }
