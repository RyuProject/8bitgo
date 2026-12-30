import { hedgedRequest } from '../services/hedgedRequest'
import type { ProbeResult } from './remoteDisc'

/** 备用线路延迟启动，避免首条资源域超时后才开始尝试可用线路。 */
export async function selectPspRangeRoute(
  candidates: readonly string[],
  signal: AbortSignal,
  probe: (url: string, signal: AbortSignal, timeoutMs: number) => Promise<ProbeResult>,
  hedgeDelayMs = 600,
): Promise<{ url: string; result: ProbeResult }> {
  let networkFailure = false
  let missingResource = false
  let lastResult: ProbeResult = { rangeSupported: false, size: 0 }
  try {
    return await hedgedRequest(candidates, async (url, attemptSignal) => {
      const result = await probe(url, attemptSignal, candidates.length > 1 ? 5_000 : 15_000)
      if (attemptSignal.aborted) throw new Error('线路探测已取消')
      lastResult = result
      networkFailure ||= Boolean(result.networkFailure)
      missingResource ||= Boolean(result.missingResource)
      if (!result.rangeSupported || !result.size) throw new Error('线路无法读取 Range')
      return { url, result }
    }, { hedgeDelayMs, signal })
  } catch {
    return {
      url: candidates[0] || '',
      result: {
        ...lastResult,
        rangeSupported: false,
        size: 0,
        ...(networkFailure ? { networkFailure: true } : {}),
        ...(missingResource ? { missingResource: true } : {}),
      },
    }
  }
}
