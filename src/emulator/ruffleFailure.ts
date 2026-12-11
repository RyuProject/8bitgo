import { isRomNetworkFailure } from './loadProgress'

export type RuffleFailureScope = 'runtime' | 'content' | 'network'

/**
 * 只有下载器或 SWF 校验明确报告 ROM 故障时才允许换 ROM。
 * Ruffle 的 WASM、核心 JS、浏览器能力或内部初始化错误都归运行时，不能把正常 SWF 标成坏文件。
 */
export function classifyRuffleFailure(error: unknown, romFailure?: 'content' | 'network' | null): RuffleFailureScope {
  if (romFailure) return romFailure
  const seen = new Set<object>()
  let current: unknown = error
  for (let depth = 0; depth < 5 && current && typeof current === 'object' && !seen.has(current); depth++) {
    if (isRomNetworkFailure(current)) return 'network'
    seen.add(current)
    current = (current as { cause?: unknown }).cause
  }
  return 'runtime'
}
