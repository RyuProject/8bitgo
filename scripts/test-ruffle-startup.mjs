/**
 * Flash 冷启动的并行链与诊断（2026-11-11 大陆四局 Flash 慢启动）。
 *
 *   1. Ruffle 核心（core JS + wasm）必须在挂载时就和 SWF 并行进 HTTP 缓存：Ruffle 自己只在
 *      load() 里取核心，而 load() 要等 SWF 下完，不预热就是串行。
 *   2. 8BG 的 Zstd 解码器 wasm 必须在下载开始时就取，不能等 ROM 下完、解包时才 init()。
 *   3. 适配器必须把启动阶段写进诊断包，并登记 iframe 的 performance：ruffle.js / 核心都在
 *      iframe 里下，外层看不到。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isRomPackUrl } from '../src/emulator/romLoader.ts'
import { warmRuffleCore } from '../src/emulator/ruffleWarm.ts'
import { subscribeHttpWarmActivity } from '../src/emulator/httpWarm.ts'
import { classifyRuffleFailure, describeRuffleFailure } from '../src/emulator/ruffleFailure.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (path) => readFileSync(join(root, path), 'utf8')

console.log('── Flash 错误归因不污染 ROM 备用列表 ──')
assert.equal(classifyRuffleFailure(new Error('Failed to begin SWF load: Error: Failed to load Ruffle WASM')), 'runtime',
  'WASM 初始化失败必须归运行时，不能把正常 SWF 当坏 ROM')
assert.equal(classifyRuffleFailure(Object.assign(new Error('Failed to load Ruffle WASM'), { cause: new TypeError('Failed to fetch') })), 'network',
  'Ruffle 核心的网络异常要保留为网络失败')
assert.equal(classifyRuffleFailure(new Error('invalid SWF'), 'content'), 'content',
  '只有下载器或 SWF 校验确认内容错误时才归内容故障')
assert.equal(classifyRuffleFailure(new Error('unknown startup error'), 'network'), 'network')
const wasmCause = new Error('Failed to begin SWF load: Error: Failed to load Ruffle WASM', {
  cause: new TypeError('Failed to fetch https://edge.example/core.wasm?token=secret'),
})
assert.equal(classifyRuffleFailure(wasmCause), 'network', 'WASM 内部 cause 必须保留网络故障类别')
assert.equal(describeRuffleFailure(wasmCause),
  'Error: Failed to begin SWF load: Error: Failed to load Ruffle WASM ← TypeError: Failed to fetch [URL]',
  'Ruffle 通用包装错误应在诊断里展开 cause，并清除带凭据 URL')
assert.ok(describeRuffleFailure(new Error('x'.repeat(900))).length <= 600, '错误链长度必须有上限')

console.log('── 8BG 地址识别 ──')
assert.equal(isRomPackUrl('https://cn-assets.8bitgo.com/roms/flash/fireboy.zh-Hans.swf.8bg?romv=abc'), true)
assert.equal(isRomPackUrl('/roms/flash/a.SWF.8BG#x'), true)
assert.equal(isRomPackUrl('https://assets.8bitgo.com/roms/flash/a.swf?next=b.8bg'), false, '查询串里的 .8bg 不算')
assert.equal(isRomPackUrl('https://assets.8bitgo.com/roms/flash/a.swf'), false)

console.log('── Zstd 解码器与 ROM 并行取 ──')
const loader = read('src/emulator/romLoader.ts')
const warmAt = loader.indexOf('if (isRomPackUrl(game)) prewarmRomPackDecoder(game)')
assert.ok(warmAt > 0, 'loadGameBytes 见到 .8bg 地址必须先预热解码器')
assert.ok(warmAt < loader.indexOf('await (await fetchBlobWithProgress(game'), '解码器预热必须在 ROM 下载之前发起')
const romPack = read('src/services/romPack.ts')
assert.match(romPack, /export function prewarmRomPackDecoder\(url\?: string\)/)
assert.match(romPack, /if \(zstdReady === pending\) zstdReady = null/, 'init 失败不能把解码器永久钉在 rejected')

console.log('── Ruffle 核心预热（真实 fetch 路径）──')
const realFetch = globalThis.fetch
const requests = []
const body = () => new ReadableStream({ start(c) { c.enqueue(new Uint8Array(4)); c.close() } })
globalThis.fetch = async (url) => {
  requests.push(String(url))
  if (String(url).endsWith('bootstrap.json')) {
    return new Response(JSON.stringify({
      version: 'x',
      bootstrap: { modern: ['core.ruffle.a.js', 'aaa.wasm'], fallback: ['core.ruffle.b.js', 'bbb.wasm'] },
    }), { status: 200 })
  }
  return new Response(body(), { status: 200 })
}
try {
  const base = 'https://cn.example.test/_cn/ruffle/v9/'
  const activity = []
  const unsubscribe = subscribeHttpWarmActivity((url) => activity.push(url))
  const pendingWarm = warmRuffleCore(base)
  assert.equal(warmRuffleCore(base), pendingWarm, '同一线路仍应合并进行中的清单与核心预热')
  const warm = await pendingWarm
  await warm.done
  unsubscribe()
  assert.ok(activity.length >= 2 && activity.every((url) => url.startsWith(base)),
    '核心预热每收到字节都要通知订阅者，Ruffle 据此给启动看门狗报活（#1650 / #1902 / #2667）')
  assert.ok(warm.wasm === 'aaa.wasm' || warm.wasm === 'bbb.wasm', '必须选出一套核心')
  assert.equal(await warm.done, true, '两个核心文件都完整读完才算预热完成')
  const variantJs = warm.wasm === 'aaa.wasm' ? 'core.ruffle.a.js' : 'core.ruffle.b.js'
  assert.deepEqual(new Set(requests), new Set([`${base}bootstrap.json`, `${base}${variantJs}`, `${base}${warm.wasm}`]),
    '只预热一套核心，不能把两份 wasm 都拉下来')
  const compat = await warmRuffleCore(base, undefined, true)
  assert.equal(compat.wasm, 'bbb.wasm', '兼容重试只预热备用核心，不能复用增强核心的任务')
  await compat.done
  assert.ok(requests.includes(base + 'core.ruffle.b.js'))
  const before = requests.length
  const refreshed = await warmRuffleCore(base)
  assert.notEqual(refreshed, warm, '预热结束后不保留陈旧句柄，下一局应重新检查缓存状态')
  await refreshed.done
  assert.equal(requests.length, before + 3, '下一局重新检查清单和同一套核心资源')

  // 清单取不到：不抛错、不卡住，并允许下次再试
  globalThis.fetch = async () => new Response('nope', { status: 404 })
  const failed = await warmRuffleCore('https://other.test/ruffle/')
  assert.equal(failed.wasm, null)
  await failed.done
  let retried = 0
  globalThis.fetch = async () => { retried++; return new Response('nope', { status: 404 }) }
  await warmRuffleCore('https://other.test/ruffle/')
  assert.equal(retried, 1, '失败的预热不能被缓存成永远不再尝试')

  // bootstrap 成功、核心断流时也必须报告预热失败并允许下一局重试；否则诊断会假报完成。
  const assetFailureBase = 'https://asset-failure.test/ruffle/'
  let assetRequests = 0
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('bootstrap.json')) {
      return new Response(JSON.stringify({ bootstrap: { modern: ['core.js', 'core.wasm'], fallback: ['fallback.js', 'fallback.wasm'] } }), { status: 200 })
    }
    assetRequests++
    return new Response('temporary network failure', { status: 503 })
  }
  const assetFailure = await warmRuffleCore(assetFailureBase)
  assert.equal(await assetFailure.done, false, '任一核心文件失败都不能记作预热完成')
  const assetRetry = await warmRuffleCore(assetFailureBase)
  assert.notEqual(assetRetry, assetFailure, '核心文件失败后下一局必须重新读取清单并重试')
  assert.equal(await assetRetry.done, false)
  assert.equal(assetRequests, 4, '两次预热都应请求核心 JS 与 WASM')

  // bootstrap 本身无响应时也不能把单页预热句柄永久卡在 pending。
  const realSetTimeout = globalThis.setTimeout
  let bootstrapAborted = false
  globalThis.setTimeout = (callback, delay, ...args) => realSetTimeout(callback, delay === 8_000 ? 0 : delay, ...args)
  globalThis.fetch = async (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      bootstrapAborted = true
      reject(new DOMException('timed out', 'AbortError'))
    }, { once: true })
  })
  try {
    const stalledBootstrap = await warmRuffleCore('https://bootstrap-stall.test/ruffle/')
    assert.equal(stalledBootstrap.wasm, null)
    assert.equal(await stalledBootstrap.done, false)
    assert.equal(bootstrapAborted, true, 'bootstrap 预热必须能被时限中止')
  } finally {
    globalThis.setTimeout = realSetTimeout
  }
} finally {
  globalThis.fetch = realFetch
}

console.log('── 适配器：挂载即预热、阶段进诊断包 ──')
const adapter = read('src/emulator/adapters/ruffle.ts')
const mountAt = adapter.indexOf('export function mount(')
const warmCall = adapter.indexOf('const coreWarmTask = warmRuffleCore(ruffleRoot, aborter.signal, Boolean(options.ruffleCompatibility))')
assert.ok(warmCall > mountAt, '挂载时必须预热 Ruffle 核心')
assert.ok(warmCall < adapter.indexOf("script.src = `${ruffleRoot}ruffle.js`"), '核心预热不能等到 ruffle.js 之后')
assert.ok(warmCall < adapter.indexOf('const gameBytes = loadGameBytes('), '核心预热要和 SWF 下载同时开始')
assert.ok(adapter.indexOf('const aborter = new AbortController()', mountAt) < warmCall,
  'Ruffle 核心预热要共享本局生命周期，玩家离开后才能取消未完成下载')
assert.match(adapter, /stopFramePerf = watchFramePerformance\(win\)/, 'iframe 里的核心下载必须进诊断包')
assert.match(adapter, /registerDiagnosticSnapshot\(/, '打包时要给出卡在哪一步')
for (const stage of ['播放壳就绪', '取 ruffle.js', 'ruffle.js 已加载', '等 SWF 与存档会话', 'Ruffle load()', '等元数据', '可以玩了']) {
  assert.ok(adapter.includes(`markStage('${stage}'`), `缺少启动阶段「${stage}」`)
}
const destroyAt = adapter.indexOf('    destroy() {')
assert.ok(adapter.indexOf('stopFramePerf?.()', destroyAt) < adapter.indexOf('iframe.remove()', destroyAt),
  '销毁时必须先拍下 iframe 的网络记录再移除 iframe')
assert.ok(adapter.indexOf('aborter.abort()', destroyAt) < adapter.indexOf('iframe.remove()', destroyAt),
  '销毁时必须先取消 SWF 与核心预热，再移除播放器 iframe')
assert.ok(adapter.indexOf('stopSnapshot()', destroyAt) > destroyAt, '销毁时必须注销现场快照')

// 核心下载与 ruffle.js 挂死的看门狗处理
assert.match(adapter, /subscribeHttpWarmActivity\(\(url\) => \{/, 'Ruffle 要订阅核心预热的字节活动')
assert.match(adapter, /options\.onStartupActivity\?\.\(\)\n\s*\}\)\n\s*const releaseCoreActivity/)
assert.ok(adapter.indexOf('releaseCoreActivity()', destroyAt) > destroyAt, '销毁时必须退订核心活动')
const edgeMs = Number(adapter.match(/RUFFLE_EDGE_SCRIPT_TIMEOUT_MS = ([\d_]+)/)?.[1].replace(/_/g, ''))
assert.ok(edgeMs >= 10_000 && edgeMs < 120_000, '加速线路 ruffle.js 时限要早于外层 120 秒看门狗')
assert.match(adapter, /let edgeScriptTimer = isRuffleEdge\(\)\n\s*\? window\.setTimeout\(/, '只有真正的加速线路才设换线时限')
assert.match(adapter, /function ruffleSourceRoot\(pageOrigin: string\)/, '生产 cn 子域必须能解析到规范主站的 Ruffle 资源根')
assert.match(adapter, /const isRuffleEdge = \(\) => ruffleRoot !== RUFFLE_PATH && ruffleRoot !== mainRuffleRoot/, '相对 /ruffle/ 在 cn 子域也必须识别为加速线路')
assert.match(adapter, /\(\) => mainRuffleRoot,\n\s*\(name, primaryUrl, fallbackUrl\)/, 'Ruffle 核心错误时应启用主站同版资源回退')
assert.match(adapter, /describeRuffleFailure\(err\)/, 'Ruffle load 包装错误必须把 cause 链写进诊断，避免只剩泛化 WASM 错误')
assert.match(adapter, /diagLog\('ruffle', 'error', `load\(\) 失败/, '错误链必须进入失败诊断包')
assert.match(adapter, /if \(destroyed \|\| ruffleScriptHandled\) return\n\s*ruffleScriptHandled = true/, '迟到的加速脚本不能再建一个播放器')
assert.match(adapter, /event\.target !== activeRuffleScript\) return/, '换线后迟到的加速脚本报错不能把同源这局也判死')

// 兼容模式必须由开局前的同局重试传到新 iframe，不能重启已经可玩的游戏。
const playerSource = read('src/emulator/EmulatorPlayer.tsx')
assert.match(playerSource, /if \(!ready && !retryUseless && canRestartInPlace\(session\)/)
assert.match(playerSource, /session\.runtime\.id === 'ruffle' && shouldRetryRuffleWithCompatibility\(/)
assert.match(playerSource, /ruffleCompatibility: session\.ruffleCompatibility,/)
assert.match(adapter, /installRuffleCompatibilityBootstrap\(win\.WebAssembly\)/)
assert.match(adapter, /preferByteCompilation: Boolean\(options\.ruffleCompatibility\)/)

console.log('✅ Flash 冷启动：核心与解码器并行预热、启动阶段诊断通过')
