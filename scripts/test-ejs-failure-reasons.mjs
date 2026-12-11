#!/usr/bin/env node
/**
 * 启动失败原因必须如实交到玩家和后台手里（2026-11-10 体检）：
 *   - iframe 里抛的 Error 跨 realm，不能靠 instanceof，否则只剩「Failed to start game {}」；
 *   - 浏览器分配不出内存时给「内存不足」而不是一串英文；
 *   - 「Error loading EmulatorJS runtime」= 引擎缓存里有坏核心，下次开局前强制清缓存；
 *   - 联机房间被服务端拒绝时立刻说清原因，不再干等 20 秒报「信令服务器没有回应」，也不触发换 ROM；
 *   - CHD 缺盘拦截只在真用 MAME 时生效。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const adapter = readFileSync(new URL('../src/emulator/adapters/emulatorjs.ts', import.meta.url), 'utf8')
{
  // 两者之间只允许插入校验期间的心跳包装，不能有任何提前 return 绕过校验器
  const integrityAt = adapter.indexOf('const integrityTask = integrityRequired ? startIntegrityTask(url) : undefined')
  const verifyAt = adapter.indexOf('res = await verifyRomResponse(url, res, undefined, requiredIntegrityTask)')
  assert.ok(integrityAt > 0 && verifyAt > integrityAt, '必校验响应即使没有可用清单地址，也必须进入失败关闭的完整性校验器')
  assert.doesNotMatch(adapter.slice(integrityAt, verifyAt), /\breturn\b/, '校验器之前不能提前返回响应')
}
assert.doesNotMatch(adapter, /if \(!integrityTask\) return res/,
  '不能因为原始 URL 无清单 key 就把带必校验标记的响应直接交给引擎')
const fnSource = (name) => {
  const start = adapter.indexOf(`function ${name}(`)
  assert.ok(start >= 0, `找不到 ${name}`)
  let depth = 0
  // 跳过返回类型里的对象字面量：函数体从 `) {` / `): T {` 之后的那个大括号开始
  const bodyStart = adapter.indexOf(' {\n', start)
  for (let i = bodyStart + 1; i < adapter.length; i++) {
    if (adapter[i] === '{') depth++
    else if (adapter[i] === '}' && --depth === 0) return adapter.slice(start, i + 1)
  }
  throw new Error(name)
}
const stripTypes = (code) => code
  .replace(/\(v: unknown\): string/, '(v)')
  .replace(/\(text: string\): boolean/, '(text)')
  .replace(/ as \{[^}]*\}/g, '')

// safeStr：跨 realm 的 Error 也要带出 name + message
{
  const context = {}
  vm.runInNewContext(`${stripTypes(fnSource('safeStr'))};globalThis.safeStr=safeStr`, context)
  const foreign = vm.runInNewContext('new RangeError("WebAssembly.Memory(): could not allocate memory")')
  assert.equal(foreign instanceof Error, false, '测试前提：确实是另一个 realm 的 Error')
  assert.equal(context.safeStr(foreign), 'RangeError: WebAssembly.Memory(): could not allocate memory')
  assert.equal(context.safeStr({ name: 'ExitStatus', message: 'Program terminated with exit(1)', status: 1 }), 'ExitStatus: Program terminated with exit(1) (status 1)')
  assert.equal(context.safeStr({ a: 1 }), '{"a":1}')
  assert.doesNotMatch(fnSource('safeStr'), /if \(v instanceof Error\)/)
}

// 内存不足的几种说法
{
  const context = {}
  vm.runInNewContext(`${stripTypes(fnSource('isOutOfMemoryText'))};globalThis.f=isOutOfMemoryText`, context)
  for (const text of [
    'RangeError: WebAssembly.Memory(): could not allocate memory',
    'RangeError: Out of memory: Cannot allocate Wasm memory for new instance',
    'RangeError: Array buffer allocation failed',
    'Aborted(Out of memory)',
  ]) assert.equal(context.f(text), true, text)
  assert.equal(context.f('Failed to start game'), false)
}

// 坏核心缓存：下次开局前强制清
assert.match(adapter, /error loading emulatorjs runtime\/i\.test\(line\)\) \{\s*try \{ localStorage\.removeItem\(EJS_CACHE_PURGED_KEY\)/)
assert.match(adapter, /if \(isOutOfMemoryText\(`\$\{line\}\\n\$\{recent\}`\)\) \{[\s\S]{0,2500}failLoad\(rt\.ejsOutOfMemory, 'runtime'\)/)
assert.match(adapter, /if \(core === 'mame-current'\) \{[\s\S]{0,700}return failLoad\(rt\.ejsOutOfMemory, 'config'\)/,
  'MAME-current OOM must skip the same-page retry and use the existing one-time clean-page recovery')
assert.ok(adapter.indexOf("if (core === 'mame-current') {") < adapter.indexOf("return failLoad(rt.ejsOutOfMemory, 'runtime')"),
  'MAME-specific OOM handling must precede the generic retryable OOM path')
// 默认 FBNeo 内存不足先交给播放器换低内存核心；内存不足不能把大陆加速入口判坏
assert.match(adapter, /options\.onOutOfMemory\?\.\(core, line\)\) \{\s*loadFailed = true/)
assert.match(adapter, /usedEjsEdge && !stalled && !outOfMemory && scope !== 'config' && !opts\.keepEdge\) markEjsEdgeFailed\(\)/)
// loader.js 吞掉 emulator.min.js 的动态导入异常后只写控制台；必须立即归为运行时故障，不能等看门狗误报核心卡死。
for (const entryFailure of [
  'failed to load emulator.min.js',
  'failed to load emulator.js',
  'emulatorjs failed to load. check for missing files',
]) assert.ok(adapter.includes(`'${entryFailure}'`), `入口失败日志未纳入致命错误：${entryFailure}`)
// 2026-11-17（94c4876）：主入口 / 备用入口的单次失败只记日志、等 loader.js 走完回退；
// 只有最终那句「EmulatorJS failed to load」才按 runtime 失败，让同一 ROM 从主站重试。
{
  const minFail = adapter.search(/if \(\/failed to load emulator\\\.min\\\.js\/\.test\(lowLine\)\) \{/)
  const fallbackFail = adapter.search(/if \(\/failed to load emulator\\\.js\/\.test\(lowLine\)\) \{/)
  const finalFail = adapter.search(/if \(\/emulatorjs failed to load\\\. check for missing files\/\.test\(lowLine\)\) \{/)
  assert.ok(minFail > 0 && fallbackFail > minFail && finalFail > fallbackFail, '入口失败的三段判定都要在、且按主入口 → 备用入口 → 最终失败的顺序')
  const firstTwo = adapter.slice(minFail, finalFail)
  assert.doesNotMatch(firstTwo, /failLoad\(/, '主入口 / 备用入口的单次失败不能直接拆 iframe，否则会抢断 loader.js 的回退')
  assert.match(firstTwo, /logEngine\(/, '单次失败要留日志')
  assert.match(adapter.slice(finalFail, finalFail + 900), /failLoad\(fmt\(rt\.ejsLoadFailed, \{ path: EJS_PATH \}\), 'runtime'\)/,
    'EmulatorJS 入口最终失败必须按 runtime 处理，让同一 ROM 从主站重试')
  // loader.js 把 import 的真实异常写进控制台（[EJS] import … failed: SyntaxError …），最终失败日志要带上它
  assert.match(adapter.slice(finalFail, finalFail + 900), /\\\[ejs\\\] import \\S\+ failed:/, '最终失败日志要带上 loader.js 记下的 import 异常')
  const loader = readFileSync(new URL('../public/emulatorjs/loader.js', import.meta.url), 'utf8')
  const loaderLine = /console\.error\("\[EJS\] import " \+ file \+ " failed: "[^\n]*/.exec(loader)?.[0] || ''
  assert.ok(loaderLine, 'loader.js 要把 import 异常写进控制台')
  for (const phrase of ['failed to load emulator.min.js', 'failed to load emulator.js', 'emulatorjs failed to load']) {
    assert.ok(!`[EJS] import emulator.min.js failed: SyntaxError: x`.toLowerCase().includes(phrase), `loader 的异常日志不能撞上致命短语「${phrase}」`)
  }
}
// 错误级的内存不足要直接走 onFatal：7z Worker 报 DataCloneError out of memory 后引擎不会再发任何事件
assert.match(adapter, /level === 'error' && isOutOfMemoryText\(text\)[\s\S]{0,360}onFatal\(\(mameArchiveAbort \? `\$\{text\}\\n\$\{context\}` : text\)\.trim\(\)\)/)

// 联机拒绝
assert.match(adapter, /roomAckError = typeof error === 'string' \? error : safeStr\(error\)/)
assert.match(adapter, /if \(!reportedRoom && roomAckError\) \{/)
assert.match(adapter, /failNetplay\(rejection\.message, rejection\.final \? 'config' : undefined\)/, '房间被拒不能用 deterministic（会换备用 ROM）')
for (const reason of ['room not found', 'room is full', 'game does not support multiplayer', 'wrong password']) {
  assert.ok(fnSource('netplayRejection').includes(`'${reason}'`), reason)
}
const server = readFileSync(new URL('../server/src/netplay.js', import.meta.url), 'utf8')
for (const reason of ['room not found', 'room is full', 'game does not support multiplayer', 'wrong password']) {
  assert.ok(server.includes(`ack?.('${reason}')`), `服务端仍用「${reason}」拒绝；改了措辞要同步 netplayRejection`)
}

// CHD 拦截只在 MAME
assert.match(adapter, /if \(detectedMameMedia && isMameCurrentCore\(core\)\)/)

// 八种语言都有新文案
for (const lang of ['zh-Hans', 'zh-Hant', 'en', 'es', 'fr', 'de', 'it', 'ja']) {
  const locale = readFileSync(new URL(`../src/locales/${lang}.ts`, import.meta.url), 'utf8')
  for (const key of ['ejsOutOfMemory', 'netplayRoomGone', 'netplayRoomFull', 'netplayNoMultiplayer', 'netplayWrongPassword', 'netplayRoomRejected']) {
    assert.match(locale, new RegExp(`\\b${key}: '`), `${lang} 缺 ${key}`)
  }
}

// 启动看门狗只数前台时间：后台被节流的开机（Win95 客体、CheerpJ）不能记成「超时」
{
  const player = readFileSync(new URL('../src/emulator/EmulatorPlayer.tsx', import.meta.url), 'utf8')
  const failoverStart = player.indexOf('const canFailoverRom = () =>')
  const failoverEnd = player.indexOf('\n\n        /*', failoverStart)
  assert.ok(failoverStart >= 0 && failoverEnd > failoverStart, '找不到 ROM 备用地址判定')
  const canFailoverRom = player.slice(failoverStart, failoverEnd)
  assert.match(canFailoverRom, /!ready/)
  assert.match(canFailoverRom, /errorScope === 'content' \|\| errorScope === 'network' \|\| errorScope === 'deterministic'/)
  assert.match(canFailoverRom, /canRestartInPlace\(session\)/)
  assert.match(canFailoverRom, /onRomLoadFailed\?\.\(message/,
    '运行时入口故障不得触发 ROM 语言/备用地址切换')
  assert.match(player, /createVisibilityTimeout\(STARTUP_TIMEOUT_MS,/,
    '启动看门狗必须复用可见性时限，避免隐藏页中的排队回调误报超时')
  assert.match(player, /startupWatchdog\.reset\(\)/, '只在新启动进度到达后重置空闲时限')
  assert.match(player, /startupWatchdog\?\.dispose\(\)/, '启动完成或销毁时必须清掉看门狗监听')
  assert.doesNotMatch(player, /timeoutTimer|onStartupVisibility/, '看门狗不再依赖手写的可见性计时器')
}

// 引擎缓存的 IndexedDB 挂死过：3 天内整局关缓存、不清库、不探测（2026-11-11 萨尔瓦多 Safari）
{
  const context = {}
  const src = fnSource('engineCacheStalledRecently')
    .replace('(raw: string | null, now = Date.now()): boolean', '(raw, now = Date.now())')
  vm.runInNewContext(`const EJS_IDB_STALL_TTL_MS = 3 * 24 * 3600_000;${src};globalThis.f=engineCacheStalledRecently`, context)
  const now = 1_800_000_000_000
  assert.equal(context.f(null, now), false)
  assert.equal(context.f('garbage', now), false)
  assert.equal(context.f(String(now - 3600_000), now), true)
  assert.equal(context.f(String(now - 4 * 24 * 3600_000), now), false, '3 天后重新试缓存')
  assert.equal(context.f(String(now + 60_000), now), false, '时钟回拨的未来时间不算')
  assert.match(adapter, /EJS_cacheConfig: \{ enabled: !engineCacheOff,/)
  assert.match(adapter, /const assumeUncached = engineCachePurgePending\(\) \|\| engineCacheOff/)
  assert.match(adapter, /assumeUncached,\s*coreDataUrl/)
  assert.match(adapter, /warmEmulatorJsStart\(\{ always: \[\], large: \[biosUrl\] \}, \{ assumeUncached, signal: prepareAbort\.signal \}\)/)
  assert.match(fnSource('purgePoisonedEngineCache'), /if \(readEngineCacheStall\(\)\) return/)
  assert.match(fnSource('purgePoisonedEngineCache'), /withTimeout\(indexedDB\.databases\(\), 3000\)/, 'databases() 必须有时限')
  const purgeSource = fnSource('purgePoisonedEngineCache')
  assert.equal((purgeSource.match(/if \(timer !== undefined\) clearTimeout\(timer\)/g) ?? []).length, 2, '清表与删除完成后都必须清掉仍挂着的时限器')
  assert.match(purgeSource, /if \(!names\.length\)[\s\S]*?indexedDB\.deleteDatabase\(DB\)/, '没有对象仓库的旧空库必须删除，不能把它记成缓存已修复')
  assert.match(adapter, /const cacheReady = await cachePurgeTask[\s\S]*?cacheConfig\.enabled = false/, '清理被其它标签页阻塞时，本局必须关闭坏缓存继续启动')
  assert.match(adapter, /function withTimeout<T>[\s\S]*?clearTimeout\(timer\)/, 'databases() 提前返回时必须清掉超时器')
  const engine = readFileSync(new URL('../public/emulatorjs/emulator.min.js', import.meta.url), 'utf8')
  assert.ok(engine.includes(`localStorage.setItem("${adapter.match(/EJS_IDB_STALL_KEY = '([^']+)'/)[1]}"`), '引擎补丁与适配器用同一个键')

  // 已经被旧版留下的空 v1 库不触发 onupgradeneeded；必须删除后让 EmulatorJS 自己重建 cache 表。
  const { transformSync } = await import('esbuild')
  const js = transformSync(`async ${purgeSource}`, { loader: 'ts' }).code
  async function exerciseEmptyDatabase(deleteMode) {
    const values = new Map()
    const db = { objectStoreNames: [], closed: false, close() { this.closed = true } }
    const indexedDB = {
      databases: async () => [{ name: 'EmulatorJS-Cache' }],
      open() {
        const request = {}
        queueMicrotask(() => { request.result = db; request.onsuccess?.() })
        return request
      },
      deleteDatabase() {
        const request = {}
        queueMicrotask(() => request[deleteMode === 'blocked' ? 'onblocked' : 'onsuccess']?.())
        return request
      },
    }
    const context = {
      indexedDB,
      localStorage: {
        getItem: (key) => values.get(key) ?? null,
        setItem: (key, value) => values.set(key, String(value)),
      },
      EJS_CACHE_PURGED_KEY: 'purged',
      EJS_CACHE_GENERATION: 'empty-db-repair',
      readEngineCacheStall: () => false,
      withTimeout: (promise) => promise,
      setTimeout,
      clearTimeout,
    }
    vm.runInNewContext(`${js};globalThis.run=purgePoisonedEngineCache`, context)
    const ready = await context.run()
    return { ready, closed: db.closed, marked: values.get('purged') ?? null }
  }
  const repaired = await exerciseEmptyDatabase('success')
  assert.deepEqual(repaired, { ready: true, closed: true, marked: 'empty-db-repair' }, '空库删除成功后才允许引擎创建自己的缓存表')
  const blocked = await exerciseEmptyDatabase('blocked')
  assert.deepEqual(blocked, { ready: false, closed: true, marked: null }, '其它标签页阻塞删除时不记账，调用方会为本局关闭缓存')
}

console.log('✔ 启动失败原因：跨 realm 错误原文、内存不足、坏核心缓存、联机拒绝原因、CHD 只拦 MAME、缓存挂死后关缓存')

// ── WebGL 建不出来：不重试、不换 ROM（2026-11-11《魂斗罗》Linux Chrome 156 连试 5 遍）──
{
  const context = {}
  vm.runInNewContext(`${stripTypes(fnSource('isWebglUnavailableText'))};globalThis.f=isWebglUnavailableText`, context)
  const f = context.f
  assert.equal(f("Failed to start game TypeError: Cannot read properties of undefined (reading 'GLctx')"), true)
  assert.equal(f('TypeError: GLctx is undefined'), true)
  assert.equal(f('Failed to start game TypeError: can\'t access property "GLctx", e is undefined'), true)
  assert.equal(f("TypeError: undefined is not an object (evaluating 'GL.currentContext.GLctx')"), true)
  assert.equal(f('WebGL not supported'), true)
  assert.equal(f('Failed to start game RuntimeError: unreachable'), false)
  assert.equal(f('Romset is unknown'), false)
  assert.match(adapter, /if \(!webglNow\) return failLoad\(rt\.ejsWebglUnavailable, 'config'\)/)
  // 先判内存、再判 WebGL：内存不足时 GL 也可能建不出，但该给的是内存那句话
  assert.ok(adapter.indexOf(": failLoad(rt.ejsOutOfMemory, 'runtime')") < adapter.indexOf('isWebglUnavailableText(`${line}'))
  // 联机超时要把握手进度写进诊断包
  assert.match(adapter, /联机等了 \$\{waited\}ms 没进房/)
  assert.match(adapter, /netTrace\.ack = error \?/)
  console.log('✓ WebGL 不可用归为 config；联机超时带握手进度')
}

// ── 预下载 ROM 按块流给引擎（2026-11-13 Safari 18《宝可梦 白 2》跨上下文 Blob 报 Load failed）──
{
  const { transformSync } = await import('esbuild')
  const js = transformSync(`${fnSource('streamRomToEngine')}\n${fnSource('installBlobFetchShortcut')}`, { loader: 'ts' }).code
  const logs = []
  const memoryRoms = new WeakMap()
  const context = {
    diagLog: (...a) => logs.push(a.join(' ')), Promise, URL, ReadableStream,
    memoryRomOf: (b) => memoryRoms.get(b),
    markRomBlobStorageBroken: () => logs.push('Blob storage marked broken'),
    safeStr: (error) => error instanceof Error ? `${error.name}: ${error.message}` : String(error),
  }
  vm.runInNewContext(`${js};globalThis.install=installBlobFetchShortcut;globalThis.stream=streamRomToEngine`, context)
  const SAFARI = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15'
  const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36'
  // 2026-11-13 大陆 Chrome 132《生化危机 3》352MB：流式回应在 Chromium 上要边收边扩容，读到约 300MB 报 Failed to fetch
  assert.equal(context.stream(SAFARI, false), true, 'Safari 走分块流')
  assert.equal(context.stream('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/132.0 Mobile/15E148 Safari/604.1', false), true, 'iOS 上的 Chrome 也是 WebKit')
  assert.equal(context.stream(CHROME, false), false, 'Chromium 直接给 Blob')
  assert.equal(context.stream('Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0', false), false)
  assert.equal(context.stream(CHROME, true), true, '内存 ROM 只能流')
  {
    const chromeWin = { fetch: async () => new Response('net'), Response, ReadableStream, navigator: { userAgent: CHROME } }
    const big = new Blob([new Uint8Array([5, 6, 7])])
    context.install(chromeWin, 'blob:x/chrome', big)
    const res = await chromeWin.fetch('blob:x/chrome')
    assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], [5, 6, 7])
    assert.match(logs.at(-1), /ROM 以 Blob 交给引擎/, 'Chromium 不能走流')
    logs.length = 0
  }
  // Blob 存储坏掉时的内存 ROM（2026-11-13 大陆 2GB Chrome 宝可梦白 2 / 黑 NotReadableError）：逐块流出、交出即放
  {
    const parts = [new Uint8Array([9, 8]), new Uint8Array([7])]
    const fake = { size: 3, type: '' }
    memoryRoms.set(fake, { parts, size: 3, type: '' })
    const memWin = { fetch: async () => new Response('net'), Response, ReadableStream }
    context.install(memWin, 'blob:x/mem', fake)
    const res = await memWin.fetch('blob:x/mem')
    assert.equal(res.headers.get('content-length'), '3')
    assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], [9, 8, 7], '内存 ROM 按块原样交给引擎')
    assert.deepEqual(parts, [null, null], '交出去的块要放掉')
    assert.match(logs.at(-1), /ROM 按块流给引擎.*内存回退/)
    logs.length = 0
  }
  const passthrough = []
  const win = { fetch: async (input) => { passthrough.push(String(input)); return new Response('net') }, Response, ReadableStream, navigator: { userAgent: SAFARI } }
  const blob = new Blob([new Uint8Array([1, 2, 3, 4])])
  context.install(win, 'blob:x/rom', blob)
  const res = await win.fetch('blob:x/rom')
  assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], [1, 2, 3, 4], '注册的 blob 地址直接用 Blob 回应')
  assert.equal(passthrough.length, 0, '注册的地址不能再走原生 fetch')
  assert.equal(await (await win.fetch('/emulatorjs/cores/x.data')).text(), 'net', '其它请求原样放行')
  assert.equal((await win.fetch('blob:x/rom', { method: 'HEAD' })).constructor, Response)
  assert.deepEqual(passthrough, ['/emulatorjs/cores/x.data', 'blob:x/rom'], 'HEAD 不拦')
  assert.equal(res.headers.get('content-length'), '4')
  assert.match(logs[0], /ROM 按块流给引擎/)
  let readError
  const unreadable = { size: 4, type: '', slice: () => ({ arrayBuffer: async () => { throw new DOMException('requested file could not be read', 'NotReadableError') } }) }
  const badWin = { fetch: async () => new Response('net'), Response, ReadableStream, navigator: { userAgent: SAFARI } }
  context.install(badWin, 'blob:x/bad', unreadable, (error) => { readError = error })
  await assert.rejects((await badWin.fetch('blob:x/bad')).arrayBuffer(), /requested file could not be read/)
  assert.equal(readError?.name, 'NotReadableError', 'Blob 读取错误必须直接触发受控重启回调')
  assert.match(adapter, /installBlobFetchShortcut\(win, preparedArcadeBlobUrl, preparedRomBlob, \(error\) => \{/)
  assert.equal((adapter.match(/preparedRomBlob = (prepared|extracted)\.blob/g) ?? []).length, 5, '每处预下载 ROM 都要记下 Blob')
  // Chromium 走 Blob 回应时，NotReadableError 只在引擎的 non-http 那一行里：也要记 Blob 存储已坏、按运行时重试
  assert.ok(adapter.includes('const nativeBlobReadError = isNativeBlobReadMessage(`${line}\\n${recent}`)'))
  assert.ok(adapter.includes('if (preparedRomBlob && !memoryRomOf(preparedRomBlob) && (nativeBlobReadError || engineBlobFetchFailed)) {'))
  // Chromium 有时把读不出的 Blob 报成「Failed to fetch non-http URL: blob:… TypeError: Failed to fetch」（#4563）
  const blobFetchRe = /failed to fetch non-http url[^\n]*blob:/i
  assert.ok(blobFetchRe.test('[error] [EJS Download] Failed to fetch non-http URL: blob:https://8bitgo.com/1 TypeError: Failed to fetch'))
  assert.ok(!blobFetchRe.test('[error] Download error: Download failed: TypeError: Failed to fetch'), '普通网络失败不能当 Blob 坏')
  assert.ok(adapter.includes('const engineBlobFetchFailed = /failed to fetch non-http url[^\\n]*blob:/i.test(`${line}\\n${recent}`)'))
  assert.ok(adapter.includes("markRomBlobStorageBroken('引擎读 ROM ')"))
  assert.ok(adapter.includes("return failLoad(fmt(rt.ejsEngineError, { msg: line }), 'runtime')"))
  console.log('✓ 预下载 ROM 由 Blob 直接交给引擎，其余请求放行')
}

// 核心 stderr 的例行输出只在浏览器控制台降成 log（2026-11-18《西游释厄传 Super》：两百来行 [INFO] 全是黄色警告带调用栈，
// 玩家把正常开机的控制台当报错发来）。诊断缓冲与 FATAL 判定仍按 warn 收。
{
  const context = {}
  vm.runInNewContext(`${stripTypes(fnSource('isRoutineCoreLine'))};globalThis.f=isRoutineCoreLine`, context)
  for (const text of [
    '[INFO] [Config]: Looking for config in: "/home/web_user/.config/retroarch/retroarch.cfg".',
    '[libretro INFO] [FBNeo] Driver olds was successfully started',
    '[libretro DEBUG] something',
    '[ERROR] Cannot push NULL or empty core path into the playlist.',
    '[ERROR] [GL]: none shader not supported, falling back to stock GLSL',
    '[ERROR] [EMSCRIPTEN]: Could not get screen dimensions!',
    '[WARN] [GL]: GLES implementation does not have BGRA8888 extension.',
    '[GL]: 32-bit path will require conversion.',
    '[WARN] [GL]: Stock GLSL shaders will be used.',
  ]) assert.equal(context.f(text), true, text)
  for (const text of [
    '[libretro WARN] [FBNeo] Imperfect Protection Emulation',
    '[libretro ERROR] [FBNeo] Romset is unknown',
    'Failed to start game RuntimeError: unreachable',
    '[WARN] [Environ]: SYSTEM DIR is empty, assume CONTENT DIR /olds.zip',
  ]) assert.equal(context.f(text), false, text)
  // 例行行要交给原生 log（拿包装前的那个，否则同一行会被缓冲记两遍）；致命整句即使带 INFO 也保持警告
  assert.match(adapter, /const natives = \{ error: c\?\.error, warn: c\?\.warn, log: c\?\.log \}/)
  // 中间多了一段「例行日志刷新启动看门狗」（onStartupActivity），所以第一段放宽到 520
  assert.match(adapter, /push\(level, text,[\s\S]{0,520}level === 'warn'[\s\S]{0,80}isRoutineCoreLine\(text\)[\s\S]{0,40}!FATAL_PHRASES\.some[\s\S]{0,120}forward = natives\.log/)
  assert.match(adapter, /if \(isRoutineCoreLine\(text\)\) onStartupActivity\?\.\(\)/, '例行日志要能刷新启动看门狗')
  assert.match(adapter, /forward\.apply\(c, args as \[\]\)/)
  console.log('✓ 核心例行输出在浏览器控制台降成 log，致命行与诊断照旧')
}
