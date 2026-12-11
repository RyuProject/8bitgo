import { ruffleBase } from './paths'
import { warmHttpCache } from './httpWarm'
import { supportsRuffleWasmExtensions } from './rufflePerformance'

interface RuffleBootstrapManifest {
  bootstrap?: {
    modern?: string[]
    fallback?: string[]
  }
}

export interface RuffleCoreWarm {
  /** 本局预热的核心 wasm 文件名；清单取不到时为 null */
  wasm: string | null
  /** 核心 JS + wasm 是否都完整进入 HTTP 缓存；false 时 Ruffle 正式请求仍会照常尝试 */
  done: Promise<boolean>
}

interface RuffleWarmTask {
  base: string
  controller: AbortController
  promise: Promise<RuffleCoreWarm>
  leases: number
  permanent: boolean
}

let ruffleBootstrapWarm: { base: string; warm: Promise<string[] | null> } | null = null
const RUFFLE_BOOTSTRAP_TIMEOUT_MS = 8_000
const ruffleCoreWarm = new Map<string, RuffleWarmTask>()

/** 只合并小型清单读取；核心下载按每个实际意图单独领用可撤销的 HTTP 预热租约。 */
function ruffleCoreFiles(base: string): Promise<string[] | null> {
  if (ruffleBootstrapWarm?.base === base) return ruffleBootstrapWarm.warm
  const entry = { base, warm: Promise.resolve<string[] | null>(null) }
  entry.warm = (async () => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), RUFFLE_BOOTSTRAP_TIMEOUT_MS)
    try {
      const response = await fetch(base + 'bootstrap.json', {
        cache: 'force-cache',
        credentials: 'same-origin',
        signal: controller.signal,
      })
      if (!response.ok) throw new Error('HTTP ' + response.status)
      const manifest = await response.json() as RuffleBootstrapManifest
      const variant = supportsRuffleWasmExtensions() ? manifest.bootstrap?.modern : manifest.bootstrap?.fallback
      // 清单来自构建产物，但仍限制路径字符，避免异常配置把预热带出运行时目录。
      if (!Array.isArray(variant) || variant.length !== 2 || !variant.every((name) => /^[\w.-]+$/.test(name))) {
        throw new Error('bootstrap.json 格式不对')
      }
      return variant
    } catch {
      return null
    } finally {
      clearTimeout(timer)
      if (ruffleBootstrapWarm === entry) ruffleBootstrapWarm = null
    }
  })()
  ruffleBootstrapWarm = entry
  return entry.warm
}

/**
 * 点击开始后提前请求核心，和 SWF 下载并行，避免播放器等 SWF 完成后才开始取核心。
 * 页面悬停的请求可撤销；用户已经开始游戏后会提升为不可撤销任务。
 */
export function warmRuffleCore(base = ruffleBase(), signal?: AbortSignal): Promise<RuffleCoreWarm> {
  if (signal?.aborted) return Promise.resolve({ wasm: null, done: Promise.resolve(false) })
  let task = ruffleCoreWarm.get(base)
  if (!task) {
    const created: RuffleWarmTask = {
      base,
      controller: new AbortController(),
      promise: Promise.resolve({ wasm: null, done: Promise.resolve(false) }),
      leases: 0,
      permanent: !signal,
    }
    created.promise = (async () => {
      const variant = await ruffleCoreFiles(base)
      if (!variant || created.controller.signal.aborted) return { wasm: null, done: Promise.resolve(false) }
      const done = Promise.all(variant.map((name) => warmHttpCache(base + name, created.controller.signal)))
        .then((results) => results.every(Boolean))
      return { wasm: variant.find((name) => name.endsWith('.wasm')) ?? null, done }
    })()
    ruffleCoreWarm.set(base, created)
    task = created
    void created.promise.then(({ done }) => {
      void done.finally(() => {
        if (ruffleCoreWarm.get(base) === created) ruffleCoreWarm.delete(base)
      })
    }, () => {
      if (ruffleCoreWarm.get(base) === created) ruffleCoreWarm.delete(base)
    })
  }
  if (!signal) {
    task.permanent = true
    return task.promise
  }
  return leaseRuffleWarm(task, signal)
}

function leaseRuffleWarm(task: RuffleWarmTask, signal: AbortSignal): Promise<RuffleCoreWarm> {
  task.leases++
  let released = false
  let delivered = false
  let onAbort = () => {}
  const release = () => {
    if (released) return
    released = true
    signal.removeEventListener('abort', onAbort)
    task.leases = Math.max(0, task.leases - 1)
    if (!task.permanent && task.leases === 0 && ruffleCoreWarm.get(task.base) === task) {
      ruffleCoreWarm.delete(task.base)
      task.controller.abort()
    }
  }
  return new Promise((resolve) => {
    const fallback = (): RuffleCoreWarm => ({ wasm: null, done: Promise.resolve(false) })
    const onSignalAbort = () => {
      if (!delivered) resolve(fallback())
      release()
    }
    onAbort = onSignalAbort
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) {
      onSignalAbort()
      return
    }
    task.promise.then((value) => {
      if (signal.aborted) {
        onSignalAbort()
        return
      }
      delivered = true
      resolve(value)
      void value.done.then(release, release)
    }, () => {
      if (!delivered) resolve(fallback())
      release()
    })
  })
}
