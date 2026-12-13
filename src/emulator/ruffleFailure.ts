import { isRomNetworkFailure } from './loadProgress'

export type RuffleFailureScope = 'runtime' | 'content' | 'network'

/** Ruffle 会把 WASM 根因包装进 cause；诊断和玩家错误都保留短链，同时删除可能带令牌的 URL。 */
export function describeRuffleFailure(error: unknown, maximumLength = 600): string {
  const seen = new Set<object>()
  const parts: string[] = []
  let current: unknown = error
  for (let depth = 0; depth < 5 && current; depth++) {
    if (typeof current === 'object') {
      if (seen.has(current)) break
      seen.add(current)
    }
    const item = current instanceof Error
      ? `${current.name || 'Error'}: ${current.message || '(无错误详情)'}`
      : String(current)
    const safe = item
      .replace(/\b(?:https?|blob):\/\/[^\s"'<>)}\]]+/gi, '[URL]')
      .replace(/[\r\n\t]+/g, ' ')
      .trim()
    if (safe) parts.push(safe)
    current = typeof current === 'object' && current !== null
      ? (current as { cause?: unknown }).cause
      : undefined
  }
  const result = parts.join(' ← ') || '未知 Ruffle 错误'
  return result.length > maximumLength ? `${result.slice(0, Math.max(0, maximumLength - 1))}…` : result
}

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
