/**
 * 后台「一批文件逐个 PUT」的并发池（Flash 多 SWF 包等）。
 *
 * 为什么要并发：每个文件的 key 不同，浏览器对每个 URL 都要先做一次 CORS 预检，再等一次上传往返。
 * 大陆直连 Cloudflare LAX 繁忙时一个小请求的往返就要 1～3 秒（2026-11-19 实测），
 * 几十个小文件串行传，时间几乎全花在排队等往返上，字节本身没多少。
 *
 * 两个上限：同时在途的文件数，和同时在途的字节数（调用方的文件常常是刚从 ZIP 解到内存里的，
 * 几个大文件一起解开会把后台标签页撑爆）。单个就超过字节上限的文件仍然放行，只是独占。
 *
 * 失败语义：第一次失败后不再开新文件，等在途的都结束再抛（这时「传成了几个」才准）。
 */
export interface UploadPoolOptions {
  maxInFlight: number
  maxBytesInFlight: number
}

export interface UploadPoolFailure {
  index: number
  error: unknown
  /** 失败那一刻之后、全部结束时已成功的个数 */
  done: number
}

export class UploadPoolError extends Error {
  readonly failure: UploadPoolFailure
  constructor(failure: UploadPoolFailure) {
    super(failure.error instanceof Error ? failure.error.message : String(failure.error))
    this.failure = failure
  }
}

export async function runUploadPool<T, R>(
  items: readonly T[],
  sizeOf: (item: T) => number,
  task: (item: T, index: number) => Promise<R>,
  { maxInFlight, maxBytesInFlight }: UploadPoolOptions,
): Promise<R[]> {
  const results = Array.from({ length: items.length }) as R[]
  let next = 0
  let inFlightBytes = 0
  let inFlight = 0
  let done = 0
  let failure: { index: number; error: unknown } | null = null
  const waiters: Array<() => void> = []
  const wake = () => { while (waiters.length) waiters.shift()?.() }

  const worker = async () => {
    for (;;) {
      if (failure || next >= items.length) return
      const size = Math.max(0, sizeOf(items[next]))
      // 在途字节已经不少时先等；没有在途文件时必须放行，否则超大文件永远排不上
      if (inFlight > 0 && inFlightBytes + size > maxBytesInFlight) {
        await new Promise<void>((resolve) => waiters.push(resolve))
        continue
      }
      const index = next++
      inFlight++
      inFlightBytes += size
      try {
        results[index] = await task(items[index], index)
        done++
      } catch (error) {
        failure ??= { index, error }
      } finally {
        inFlight--
        inFlightBytes -= size
        wake()
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(Math.floor(maxInFlight) || 1, items.length)) }, () => worker()))
  // 赋值发生在闭包里，TypeScript 的控制流分析看不到；显式还原类型
  const failed = failure as { index: number; error: unknown } | null
  if (failed) throw new UploadPoolError({ ...failed, done })
  return results
}
