/**
 * 核心实例化时分配不出内存：留着编译结果，稍等再分配，而不是整套重来。
 *
 * 2026-12-25 ～ 2027-01-01 大陆 Windows（Chrome 109 / 132）《拳皇 97 / 99 / 2002》《King of Gladiator Plus》：
 * 默认 FBNeo 和低内存 FBNeo（起步 72 MiB）先后报 `Cannot allocate Wasm memory for new instance`，可失败后几秒内实测
 * 又能新建 80～256 MiB。推断是编译那一刻的峰值挤掉了最后这点余量：30 多 MB 的 WASM 字节、V8 自己的副本、解压缓冲和
 * ROM 同时在内存里。Emscripten 胶水用 `WebAssembly.instantiate(字节)` 把编译和分配绑成一步，失败就把编好的模块
 * 一起扔掉，下一次再重复同样的峰值。
 *
 * 所以拆成两步：编译只做一次；分配报内存不足时隔一会儿再试（期间峰值回落、GC 有机会跑）。
 * 平时不多花时间 —— 引擎本来就是先编译再分配。编译本身失败、或不是内存问题的错误，原样抛出。
 */
type Instantiate = (source: unknown, imports?: unknown) => Promise<unknown>
type WasmNamespace = { instantiate: Instantiate; compile: (bytes: unknown) => Promise<unknown> }

/** 没有更小的核心可换了，值得多等几秒 */
export const LAST_CORE_RETRY_DELAYS_MS: readonly number[] = [400, 1000, 2000, 3000]
/** 还有低内存核心可换：只再试一次，别耽误换核心 */
export const REPLACEABLE_CORE_RETRY_DELAYS_MS: readonly number[] = [500]

export function isWasmAllocationError(error: unknown): boolean {
  return /out of memory|cannot allocate|could not allocate|failed to allocate/i.test(
    error instanceof Error ? error.message : String((error as { message?: unknown } | null)?.message ?? error),
  )
}

export function installWasmInstantiateRetry(win: Window, ctx: {
  live: () => boolean
  delays: () => readonly number[]
  onRetry: (attempt: number, recovered: boolean) => void
}): void {
  const wasm = (win as unknown as { WebAssembly?: WasmNamespace }).WebAssembly
  if (typeof wasm?.instantiate !== 'function' || typeof wasm.compile !== 'function') return
  const native = wasm.instantiate.bind(wasm)
  const compile = wasm.compile.bind(wasm)
  const patched: Instantiate = async (source, imports) => {
    // 跨 iframe 不能用 instanceof；传进来的已经是 Module 时不归我们管
    if (Object.prototype.toString.call(source) === '[object WebAssembly.Module]') return native(source, imports)
    const module = await compile(source)
    const delays = ctx.delays()
    for (let attempt = 0; ; attempt++) {
      try {
        const instance = await native(module, imports)
        if (attempt > 0) ctx.onRetry(attempt, true)
        return { module, instance }
      } catch (error) {
        if (attempt >= delays.length || !ctx.live() || !isWasmAllocationError(error)) throw error
        ctx.onRetry(attempt + 1, false)
        await new Promise((done) => setTimeout(done, delays[attempt]))
        if (!ctx.live()) throw error
      }
    }
  }
  try { wasm.instantiate = patched } catch { /* 装不上就保持浏览器原来的行为 */ }
}
