/**
 * 运行时加速入口自适应换线 + 运行时模块按进展计时。跑：npm run test:runtime-edge-route
 *
 * 现场：2026-11-21 #2756 / #2758（《暴力摩托》，QQ 浏览器 22，大陆 EdgeOne 约 6KB/s）——
 * 适配器 chunk 还在陆续到齐就被 60 秒墙钟判死；js-dos.js 41 秒、DOSBox-X 30 秒零字节，
 * 自动重试又走同一条 EdgeOne 线。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createEdgeRouteMonitor,
  EDGE_SLOW_MAX_BYTES_PER_SEC,
  EDGE_SLOW_MIN_ELAPSED_MS,
  onRuntimeEdgeBad,
  notifyRuntimeEdgeBad,
  persistEdgeBad,
  persistedEdgeBad,
  RUNTIME_EDGE_BAD_KEY,
  RUNTIME_EDGE_BAD_TTL_MS,
} from '@/emulator/runtimeEdgeRoute'
import {
  isModuleProgressEntry,
  isRuntimeModuleTimeout,
  raceModuleLoad,
} from '@/emulator/moduleLoadDeadline'
import { cancelHttpWarms, subscribeHttpWarmEvents, warmHttpCache } from '@/emulator/httpWarm'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (file) => readFileSync(path.join(root, file), 'utf8')

let pass = 0
const fails = []
async function check(name, fn) {
  try {
    await fn()
    pass++
    console.log('✓ ' + name)
  } catch (e) {
    fails.push({ name, e })
  }
}

function memoryStorage() {
  const map = new Map()
  return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), map }
}

await check('#2756 的现场吞吐（约 6KB/s，20 秒以上）判慢', () => {
  let t = 0
  const bad = []
  const m = createEdgeRouteMonitor((v, d) => bad.push([v, d]), () => t)
  for (const f of ['js-dos.js', 'js-dos.css', 'emulators.js', 'wdosbox-x.wasm']) m.start(f)
  for (let s = 1; s <= 25; s++) {
    t = s * 1000
    m.bytes('js-dos.js', 6 * 1024)
    m.check(true)
  }
  assert.equal(bad.length, 1)
  assert.equal(bad[0][0], 'slow')
  assert.ok(t >= EDGE_SLOW_MIN_ELAPSED_MS)
})

await check('正常 EdgeOne（几百 KB/s 并发）不判慢；20 秒内不判', () => {
  let t = 0
  const bad = []
  const m = createEdgeRouteMonitor((v) => bad.push(v), () => t)
  m.start('a'); m.start('b')
  for (let s = 1; s <= 60; s++) {
    t = s * 1000
    m.bytes('a', 150 * 1024); m.bytes('b', 150 * 1024)
    m.check(true)
  }
  assert.deepEqual(bad, [])
  // 极慢但不到 20 秒：不判
  let t2 = 0
  const m2 = createEdgeRouteMonitor((v) => bad.push(v), () => t2)
  m2.start('x'); t2 = EDGE_SLOW_MIN_ELAPSED_MS - 1; m2.check(true)
  assert.deepEqual(bad, [])
  assert.ok(EDGE_SLOW_MAX_BYTES_PER_SEC <= 32 * 1024)
})

await check('悬停预热与几十秒后的开局不算同一段；后台时间不算', () => {
  let t = 0
  const bad = []
  const m = createEdgeRouteMonitor((v) => bad.push(v), () => t)
  m.start('js-dos.js'); t = 500; m.bytes('js-dos.js', 300 * 1024); m.end('js-dos.js', 'done')
  t = 60_000
  m.start('core.wasm'); t = 61_000; m.bytes('core.wasm', 500 * 1024); m.check(true)
  t = 85_000; m.bytes('core.wasm', 4 * 1024 * 1024); m.check(true)
  assert.deepEqual(bad, [])
  // 后台节流：隐藏时重置，回来重新计时
  let t2 = 0
  const m2 = createEdgeRouteMonitor((v) => bad.push(v), () => t2)
  m2.start('x'); t2 = 30_000; m2.check(false); t2 = 40_000; m2.check(true)
  assert.deepEqual(bad, [])
})

await check('失速（30 秒零字节）立即判坏，回调能拿到包括失速那份在内的未完成清单', () => {
  const seen = []
  const m = createEdgeRouteMonitor((v) => seen.push([v, m.openUrls().sort()]))
  m.start('wdosbox-x.js'); m.start('wdosbox-x.wasm')
  m.end('wdosbox-x.js', 'stalled')
  assert.deepEqual(seen, [['stalled', ['wdosbox-x.js', 'wdosbox-x.wasm']]])
  // 普通失败（HTTP 错误）不算硬证据
  const m2 = createEdgeRouteMonitor(() => assert.fail('不该判坏'))
  m2.start('a'); m2.end('a', 'failed')
  // 只判一次
  m.end('wdosbox-x.wasm', 'stalled')
  assert.equal(seen.length, 1)
})

await check('判坏结论按运行时持久化 2 小时，过期 / 超长 / 损坏都不算', () => {
  const s = memoryStorage()
  assert.equal(persistedEdgeBad('jsdos', 0, s), false)
  persistEdgeBad('jsdos', 1000, s)
  assert.equal(persistedEdgeBad('jsdos', 1000 + RUNTIME_EDGE_BAD_TTL_MS - 1, s), true)
  assert.equal(persistedEdgeBad('ejs', 1000, s), false, 'js-dos 的证据不连带 EmulatorJS')
  assert.equal(persistedEdgeBad('jsdos', 1000 + RUNTIME_EDGE_BAD_TTL_MS, s), false)
  s.setItem(RUNTIME_EDGE_BAD_KEY, JSON.stringify({ jsdos: 1e15 }))
  assert.equal(persistedEdgeBad('jsdos', 1000, s), false, '时钟被改过的超长期限不信')
  s.setItem(RUNTIME_EDGE_BAD_KEY, '{oops')
  assert.equal(persistedEdgeBad('jsdos', 1000, s), false)
  persistEdgeBad('ruffle', 5000, s)
  assert.equal(persistedEdgeBad('ruffle', 5000, s), true)
  assert.equal(persistedEdgeBad('jsdos', 5000, null), false)
})

await check('判坏通知只发给订阅的运行时，可取消', () => {
  let n = 0
  const off = onRuntimeEdgeBad('jsdos', () => n++)
  notifyRuntimeEdgeBad('ejs'); notifyRuntimeEdgeBad('jsdos')
  off(); notifyRuntimeEdgeBad('jsdos')
  assert.equal(n, 1)
})

await check('模块加载：持续有进展就不判超时；真挂死按 idle 失败；总上限兜底', async () => {
  let progress
  const ok = raceModuleLoad(new Promise((r) => setTimeout(() => r('mounted'), 200)), {
    idleMs: 80, maxMs: 1000,
    watchProgress: (fn) => { progress = setInterval(fn, 30); return () => clearInterval(progress) },
    message: (r) => r,
  })
  assert.equal(await ok, 'mounted')

  const hung = raceModuleLoad(new Promise(() => {}), { idleMs: 50, maxMs: 1000, message: (r) => `超时 ${r}` })
  const e1 = await hung.catch((e) => e)
  assert.ok(isRuntimeModuleTimeout(e1))
  assert.equal(e1.reason, 'idle')

  let tick
  const slowForever = raceModuleLoad(new Promise(() => {}), {
    idleMs: 60, maxMs: 200,
    watchProgress: (fn) => { tick = setInterval(fn, 20); return () => clearInterval(tick) },
    message: (r) => r,
  })
  const e2 = await slowForever.catch((e) => e)
  assert.equal(e2.reason, 'max')
  assert.ok(e2.progressCount > 0)
})

await check('进展只认同目录、拿到内容的 JS / CSS', () => {
  const dir = 'https://cn.8bitgo.com/_cn/assets/'
  assert.ok(isModuleProgressEntry({ name: `${dir}jsdos-C8MYLN3n.js`, transferSize: 29079, decodedBodySize: 83563, responseStatus: 200 }, dir))
  assert.ok(isModuleProgressEntry({ name: `${dir}x.js?chunk-retry=1`, decodedBodySize: 10 }, dir))
  assert.ok(!isModuleProgressEntry({ name: `${dir}x.js`, responseStatus: 0 }, dir), '失败的请求不算')
  assert.ok(!isModuleProgressEntry({ name: `${dir}x.js`, responseStatus: 404, decodedBodySize: 100 }, dir))
  assert.ok(!isModuleProgressEntry({ name: 'https://cn.8bitgo.com/_cn/jsdos/v1/js-dos.js', decodedBodySize: 1 }, dir), '运行时文件不算模块进展')
  assert.ok(!isModuleProgressEntry({ name: 'https://cn.8bitgo.com/api/rooms', decodedBodySize: 1 }, dir))
})

await check('预热事件：开始 / 字节 / 结束；可中止坏线上的在途预热', async () => {
  const events = []
  const off = subscribeHttpWarmEvents((e) => events.push(e.type === 'end' ? `end:${e.outcome}` : e.type))
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('ok')) return new Response(new Uint8Array(16))
    return new Response(new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array(8))
        init.signal.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')))
      },
    }))
  }
  try {
    assert.equal(await warmHttpCache('https://edge/_cn/jsdos/ok.js'), true)
    const hanging = warmHttpCache('https://edge/_cn/jsdos/hang.wasm')
    await new Promise((r) => setTimeout(r, 10))
    assert.deepEqual(cancelHttpWarms((u) => u.startsWith('https://edge/_cn/jsdos/')), ['https://edge/_cn/jsdos/hang.wasm'])
    assert.equal(await hanging, false)
  } finally {
    globalThis.fetch = realFetch
    off()
  }
  assert.deepEqual(events, ['start', 'bytes', 'end:done', 'start', 'bytes', 'end:cancelled'])
})

await check('只合并在途预热；完成后重新让浏览器检查 HTTP 缓存', async () => {
  const realFetch = globalThis.fetch
  let requests = 0
  globalThis.fetch = async () => {
    requests++
    return new Response(new Uint8Array([1, 2, 3]))
  }
  try {
    const url = 'https://edge/_cn/jsdos/cache-eviction-check.js'
    const first = warmHttpCache(url)
    const concurrent = warmHttpCache(url)
    assert.equal(first, concurrent, '并发调用应共用同一条预热请求')
    assert.equal(await first, true)
    assert.equal(await warmHttpCache(url), true)
    assert.equal(requests, 2, '完成后应重新询问浏览器缓存；缓存淘汰时才能再次下载')
  } finally {
    globalThis.fetch = realFetch
  }
})

await check('悬停租约取消只停掉最后一个使用者，开局接手后不再中止核心下载', async () => {
  const realFetch = globalThis.fetch
  const url = 'https://edge/_cn/emulatorjs/cores/shared-core.data'
  const firstIntent = new AbortController()
  const secondIntent = new AbortController()
  let requests = 0
  let networkAborts = 0
  let releaseResponse
  globalThis.fetch = (_url, init = {}) => {
    requests++
    return new Promise((resolve, reject) => {
      releaseResponse = () => resolve(new Response(new Uint8Array([7, 8, 9])))
      init.signal?.addEventListener('abort', () => {
        networkAborts++
        reject(new DOMException('预热已取消', 'AbortError'))
      }, { once: true })
    })
  }
  try {
    const first = warmHttpCache(url, firstIntent.signal)
    const second = warmHttpCache(url, secondIntent.signal)
    await new Promise((resolve) => setTimeout(resolve, 0))
    firstIntent.abort()
    assert.equal(await first, false)
    assert.equal(networkAborts, 0, '仍有第二个悬停使用者时不能中止共享网络请求')
    releaseResponse()
    assert.equal(await second, true)
    assert.equal(requests, 1, '两个使用者应共用同一条在途请求')

    const retryIntent = new AbortController()
    const retryUrl = `${url}?retry=1`
    let retryAborted = false
    globalThis.fetch = (_retryUrl, init = {}) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        retryAborted = true
        reject(new DOMException('悬停离开', 'AbortError'))
      }, { once: true })
    })
    const retry = warmHttpCache(retryUrl, retryIntent.signal)
    await new Promise((resolve) => setTimeout(resolve, 0))
    retryIntent.abort()
    assert.equal(await retry, false)
    assert.equal(retryAborted, true, '最后一位悬停使用者离开后应中止请求')

    const promotedIntent = new AbortController()
    const promotedUrl = `${url}?promoted=1`
    let releasePromoted
    let promotedAborted = false
    globalThis.fetch = (_promotedUrl, init = {}) => new Promise((resolve, reject) => {
      releasePromoted = () => resolve(new Response(new Uint8Array([1])))
      init.signal?.addEventListener('abort', () => {
        promotedAborted = true
        reject(new DOMException('不应中止', 'AbortError'))
      }, { once: true })
    })
    const hover = warmHttpCache(promotedUrl, promotedIntent.signal)
    await new Promise((resolve) => setTimeout(resolve, 0))
    const launch = warmHttpCache(promotedUrl)
    promotedIntent.abort()
    assert.equal(await hover, false)
    assert.equal(promotedAborted, false, '无信号的正式开局调用接手后，指针离开不能取消它')
    releasePromoted()
    assert.equal(await launch, true)
  } finally {
    globalThis.fetch = realFetch
  }
})

await check('EmulatorJS 只对零字节预热失速改线；已有包体时保留续传线路', async () => {
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    localStorage: globalThis.localStorage,
    fetch: globalThis.fetch,
    setTimeout: globalThis.setTimeout,
    viteEnv: globalThis.__viteEnv,
  }
  const storage = memoryStorage()
  const requests = []
  const realSetTimeout = globalThis.setTimeout
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage })
  globalThis.__viteEnv = { VITE_SITE_URL: 'https://8bitgo.com' }
  globalThis.window = {
    location: { hostname: '8bitgo.com', origin: 'https://8bitgo.com' },
    setInterval,
    clearInterval,
  }
  globalThis.document = {
    visibilityState: 'visible',
    documentElement: { getAttribute: () => null },
    querySelector: () => ({ getAttribute: () => 'cn' }),
  }
  globalThis.setTimeout = (callback, ms, ...args) => realSetTimeout(callback, ms === 30_000 ? 5 : ms, ...args)
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url)
    requests.push(target)
    if (target.includes('zero.data') && target.startsWith('https://')) {
      return new Response(new ReadableStream({
        start(controller) {
          init.signal?.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')), { once: true })
        },
      }))
    }
    if (target.includes('partial.data')) {
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([1]))
          init.signal?.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')), { once: true })
        },
      }))
    }
    if (target.includes('hang.data') && target.startsWith('https://')) {
      return new Response(new ReadableStream({
        start(controller) {
          init.signal?.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')), { once: true })
        },
      }))
    }
    return new Response(new Uint8Array([2]))
  }
  try {
    const { watchEjsEdge, watchRuntimeEdge } = await import('../src/emulator/runtimeEdgeWatch.ts')
    const paths = await import('../src/emulator/paths.ts')
    assert.equal(watchEjsEdge(), true)
    const edge = paths.ejsBase()
    assert.match(edge, /^https:\/\/cn\.8bitgo\.com\/_cn\/emulatorjs\//)

    assert.equal(await warmHttpCache(`${edge}cores/partial.data`), false)
    await new Promise((resolve) => realSetTimeout(resolve, 10))
    assert.equal(paths.ejsBase(), edge, '已有包体后失速不能把同源慢线设成默认')
    assert.equal(persistedEdgeBad('ejs', Date.now(), storage), false)
    assert.ok(!requests.some((url) => url.startsWith('/emulatorjs/cores/partial.data')))

    assert.equal(await warmHttpCache(`${edge}cores/zero.data`), false)
    await new Promise((resolve) => realSetTimeout(resolve, 10))
    assert.equal(paths.ejsBase(), '/emulatorjs/')
    assert.equal(persistedEdgeBad('ejs', Date.now(), storage), true)
    assert.ok(requests.includes('/emulatorjs/cores/zero.data'), '硬失速后未完成的核心预热应立即改走同源')

    const ruffleEdge = 'https://cn.8bitgo.com/_cn/ruffle/'
    assert.equal(watchRuntimeEdge({ kind: 'ruffle', edgePrefix: ruffleEdge, originPath: '/ruffle/', currentBase: ruffleEdge, detectSlow: false }), true)
    const pending = warmHttpCache(`${ruffleEdge}hang.data`)
    await new Promise((resolve) => realSetTimeout(resolve, 0))
    paths.markRuntimeEdgeBad('ruffle')
    assert.equal(await pending, false, '适配器给出的硬失败要能中止线路观察期间仍在下的预热')
    await new Promise((resolve) => realSetTimeout(resolve, 10))
    assert.ok(requests.includes('/ruffle/hang.data'), '外部硬失败也要把未完成预热转到同源')
  } finally {
    globalThis.fetch = previous.fetch
    globalThis.setTimeout = previous.setTimeout
    if (previous.window === undefined) delete globalThis.window
    else globalThis.window = previous.window
    if (previous.document === undefined) delete globalThis.document
    else globalThis.document = previous.document
    if (previous.localStorage === undefined) delete globalThis.localStorage
    else Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: previous.localStorage })
    if (previous.viteEnv === undefined) delete globalThis.__viteEnv
    else globalThis.__viteEnv = previous.viteEnv
  }
})

await check('接线：runtimeBase 读持久化结论；loadMountOf 按进展计时并在加速入口超时时记 js-dos 判坏', () => {
  const paths = read('src/emulator/paths.ts')
  assert.match(paths, /if \(typeof window !== 'undefined' && persistedEdgeBad\(kind\)\) runtimeEdgeFailed\.add\(kind\)/)
  assert.match(paths, /export function markRuntimeEdgeBad\(kind: RuntimeEdgeKind\)/)
  const runtimes = read('src/emulator/runtimes.ts')
  assert.match(runtimes, /const load = LOADERS\[id\]/)
  assert.match(runtimes, /const imported = importWithRetry\(load, file, import\.meta\.url\)\.catch/)
  assert.match(runtimes, /tagLazyFailure\(error, file, `\$\{id\} runtime`\)/, '适配器 chunk 导入失败要交给共享资源修复边界')
  assert.match(runtimes, /raceModuleLoad\(imported, \{\n\s*watchProgress: watchModuleResources\(dir\)/)
  assert.doesNotMatch(runtimes, /RUNTIME_MODULE_TIMEOUT_MS/)
  assert.match(runtimes, /if \(onEdge && kind\) markRuntimeEdgeBad\(kind\)/)
  assert.match(runtimes, /assetsFromCnSite\(dir, import\.meta\.env\.VITE_SITE_URL \?\? '', window\.location\.origin\)/,
    '大陆站同源模块超时也必须获得主站回退资格')
  const watch = read('src/emulator/runtimeEdgeWatch.ts')
  assert.match(watch, /markRuntimeEdgeBad\(kind\)\n\s*stopRoute\(\)/)
  assert.match(watch, /onRuntimeEdgeBad\(kind, stopRoute\)/, '核心下载器给出硬故障时也要中止并改道未完成的预热')
  assert.match(watch, /const stopRoute = \(\) => \{[\s\S]*cancelHttpWarms\(\(url\) => url\.startsWith\(edgePrefix\)\)/)
  assert.match(paths, /export const ejsEdgePrefix = \(\): string => runtimeEdgePrefix\(EJS_PATH\)/)
  assert.match(watch, /export function watchEjsEdge\(\): boolean[\s\S]*kind: 'ejs'[\s\S]*detectSlow: false,[\s\S]*stallRequiresNoBytes: true/,
    'EmulatorJS 只对预热 30 秒零字节硬失速换线，不能套同源更快的吞吐阈值')
  assert.match(watch, /if \(detectSlow && !timer\)/, 'detectSlow=false 时仍保留 end:stalled 的硬证据处理')
  assert.match(watch, /const hardStall = event\.outcome === 'stalled' && \(!stallRequiresNoBytes \|\| receivedBytes === 0\)/,
    'EJS 包体已有字节后失速必须保留当前线路以便续传')
  const prewarm = read('src/emulator/prewarm.ts')
  assert.match(prewarm, /if \(runtime !== 'emulatorjs'\) return\n\s*watchEjsEdge\(\)/,
    'EmulatorJS 资源开始预热前必须先装线路观察')
  const adapter = read('src/emulator/adapters/emulatorjs.ts')
  assert.match(adapter, /watchEjsEdge\(\)\n\s*const usedEjsEdge = ejsUsingEdge\(\)/,
    '直接进入适配器的开局也必须观察核心预热')
  assert.match(adapter, /if \(!cause\.bodyStalled && ejsUsingEdge\(\)\) markRuntimeEdgeBad\('ejs'\)/,
    '核心硬网络失败要跨刷新记住 EdgeOne 故障；正文失速续传不能记坏')
  // 模块在加速入口上超时：整页带 __assets=origin 重开一次；已在主站资源页就不再跳（防循环）
  const player = read('src/emulator/EmulatorPlayer.tsx')
  assert.match(player, /onPointerLeave=\{cancelSpeculativePrewarm\}/, '指针离开开始操作区应撤销未接手的投机预热')
  assert.match(player, /promotedPrewarmRef\.current\?\.abort\(\)/, '离页时也要结束已接手但尚未完成的资源预热')
  const actionAt = player.indexOf('const primaryAction =')
  const actionEnd = player.indexOf('const prewarmPrimaryAction =', actionAt)
  const actionSource = player.slice(actionAt, actionEnd)
  assert.ok(actionSource.indexOf('promoteSpeculativePrewarm()') < actionSource.indexOf('start(null'), '开局点击应接手已经发出的预热')
  assert.match(player, /prewarmMameChdMediaOnHover\([\s\S]{0,260}, signal\)/, '街机 CHD 热区也需收到可撤销信号')
  assert.match(player, /isRuntimeModuleTimeout\(error\) && \(error as \{ assetsOnCnEdge\?: boolean \}\)\.assetsOnCnEdge && !onOriginAssetsPage\(\)/)
  assert.match(player, /location\.replace\(originAssetsUrl\(window\.location\)\)/)
  assert.match(player, /importFailureNeedsDocumentReload\(error\)[\s\S]{0,180}requiresDocumentReload: true/)
  assert.match(player, /if \(failed\.requiresDocumentReload\)[\s\S]{0,700}window\.location\.replace\(target\)[\s\S]{0,100}window\.location\.reload\(\)/)
  assert.match(player, /8bitgo\.player\.reload-hidden/, '整页重试必须保留用户开局前的不公开选择')
})

console.log('')
if (fails.length) {
  for (const f of fails) console.error('✗ ' + f.name + '\n' + (f.e?.stack ?? f.e))
  console.error(`\n❌ ${fails.length} 条失败 / 共 ${pass + fails.length} 条`)
  process.exit(1)
}
console.log(`✅ 运行时线路自适应：${pass} 条全过`)
