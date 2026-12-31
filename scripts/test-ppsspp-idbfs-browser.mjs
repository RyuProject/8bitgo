#!/usr/bin/env node
// 用真实浏览器加载发布的 PPSSPP 核心，验证 IDBFS 在多标签页写入时的行为。
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const runtime = join(root, 'public/ppsspp/v0dbfaca', process.env.PSP_RUNTIME_GENERATION || 'v36')
const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const fixture = process.env.PSP_TEST_DISC ? readFileSync(process.env.PSP_TEST_DISC) : null
const remoteFixtureUrl = process.env.PSP_TEST_DISC_URL || ''
if (fixture && remoteFixtureUrl) throw new Error('本地和远程测试镜像只能选择一个')
let remoteFixtureSize = 0
if (remoteFixtureUrl) {
  const probe = await fetch(remoteFixtureUrl, { headers: { Range: 'bytes=0-0' }, signal: AbortSignal.timeout(30_000) })
  const match = /^bytes 0-0\/(\d+)$/.exec(probe.headers.get('content-range') || '')
  await probe.body?.cancel()
  if (probe.status !== 206 || !match) throw new Error('远程测试镜像不支持 Range')
  remoteFixtureSize = Number(match[1])
}
const fixtureName = 'test-disc' + (process.env.PSP_TEST_DISC ? extname(process.env.PSP_TEST_DISC).toLowerCase() : remoteFixtureUrl ? extname(new URL(remoteFixtureUrl).pathname) : '.iso')
const benchmark = Boolean(process.env.PSP_STREAM_BENCH)
const rate = Math.max(0, Number(process.env.PSP_STREAM_MIBPS) || 0)
const latency = Math.max(0, Number(process.env.PSP_STREAM_LATENCY_MS) || 0)
const transfers = []
let nextSendAt = 0
let cutOnce = false

// 这个函数在浏览器里执行，使用核心实际暴露的 FS 和 IndexedDB。
function browserMain() {
  const report = (result) => fetch('/result', { method: 'POST', body: JSON.stringify(result) })
  const fail = (error) => { void report({ ok: false, error: String(error?.stack || error) }) }
  window.addEventListener('error', (event) => fail(`${event.message || '脚本错误'} ${event.filename || ''}:${event.lineno || 0}:${event.colno || 0}\n${event.error?.stack || ''}`))
  window.addEventListener('unhandledrejection', (event) => fail(event.reason))
  const assert = (value, message) => { if (!value) throw new Error(message) }
  const sync = (populate) => new Promise((resolve, reject) => FS.syncfs(populate, (error) => error ? reject(error) : resolve()))
  const getRecord = (db, path) => new Promise((resolve, reject) => {
    const request = db.transaction(IDBFS.DB_STORE_NAME).objectStore(IDBFS.DB_STORE_NAME).get(path)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  const putRecord = (db, path, entry) => new Promise((resolve, reject) => {
    const transaction = db.transaction(IDBFS.DB_STORE_NAME, 'readwrite')
    transaction.objectStore(IDBFS.DB_STORE_NAME).put(entry, path)
    transaction.oncomplete = resolve
    transaction.onerror = () => reject(transaction.error)
    transaction.onabort = () => reject(transaction.error)
  })
  const testNative = async () => {
    const info = await (await fetch('/fixture-info')).json()
    const frame = document.createElement('iframe')
    frame.setAttribute('allow', 'cross-origin-isolated; autoplay')
    frame.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;border:0'
    const messages = []
    const logs = []
    const samples = []
    let bootAt = 0
    let saved
    let slotPath
    const checkOriginal = () => {
      const fs = frame.contentWindow.FS
      const values = [slotPath, slotPath.replace('.ppst', '.undo.ppst'), slotPath.replace('.ppst', '.jpg')].map((path) => fs.readFile(path)[0])
      if (values.join(',') !== '61,62,63') {
        throw new Error('网页存读档覆盖了原生槽位、撤销槽或缩略图 ' + values.join(','))
      }
    }
    const send = (type, requestId, extra = {}) => frame.contentWindow.postMessage({
      source: '8bitgo-ppsspp-bridge', version: 1, type, requestId, ...extra,
    }, location.origin)
    const persistedSlot = () => new Promise((resolve, reject) => {
      const open = indexedDB.open('/home/web_user/.config/ppsspp')
      open.onupgradeneeded = () => { open.transaction.abort(); reject(new Error('记忆棒数据库尚未创建')) }
      open.onerror = () => reject(open.error)
      open.onsuccess = () => {
        const db = open.result
        const request = db.transaction('FILE_DATA').objectStore('FILE_DATA').getAllKeys()
        request.onsuccess = () => { db.close(); resolve(request.result.some((path) => /_0\.ppst$/i.test(String(path)))) }
        request.onerror = () => { db.close(); reject(request.error) }
      }
    })
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const status = frame.contentDocument?.getElementById('status')?.textContent
        const canvas = frame.contentDocument?.getElementById('canvas')
        reject(new Error(`原生存档测试超时 ${status} 画布 ${canvas?.width}×${canvas?.height} 核心 ${frame.contentWindow?.Module?.calledRun} ` + messages.slice(-8).join(' | ') + '\n' + logs.slice(-35).join('\n')))
      }, window.benchmarkPsp ? 180_000 : 35_000)
      const listener = (event) => {
        if (event.source !== frame.contentWindow || event.origin !== location.origin) return
        const message = event.data
        if (message?.source !== '8bitgo-ppsspp-bridge') return
        const finish = (error) => {
          clearTimeout(timer)
          window.removeEventListener('message', listener)
          if (error) reject(error)
          else resolve({ bytes: saved?.byteLength || 0 })
        }
        if (message.type === 'performance') {
          samples.push(message.sample)
          messages.push(`performance:${JSON.stringify(message.sample)}`)
          if (messages.length > 30) messages.shift()
        } else messages.push(`${message.type}:${message.requestId || ''}:${message.error || ''}`)
        if (message.type === 'host-ready') {
          const childConsole = frame.contentWindow.console
          for (const method of ['log', 'info', 'warn', 'error']) {
            const original = childConsole[method]
            childConsole[method] = (...args) => {
              logs.push(args.map((value) => String(value)).join(' '))
              if (logs.length > 100) logs.shift()
              original.apply(childConsole, args)
            }
          }
          send('mount-remote', 1, {
            stateId: 'cube-test', remote: { url: location.origin + '/fixture.' + info.name.split('.').pop(), name: info.name, size: info.size },
          })
        }
        if (message.type === 'runtime-error') finish(new Error(message.error))
        if (message.type !== 'response') return
        if (message.requestId === 3) {
          if (message.ok) return finish(new Error('损坏的即时存档被接受'))
          send('load-state', 4, { data: saved })
          return
        }
        if (!message.ok) return finish(new Error(`请求 ${message.requestId} ${message.error} ${message.diagnostics || ''}`))
        if (message.requestId === 1 && window.benchmarkPsp) {
          bootAt = performance.now()
          setTimeout(() => {
            const elapsed = performance.now() - bootAt
            window.benchmarkResult = { elapsed, samples, broker: frame.contentWindow.__8bitgoPspRangeBrokerStats || null }
            finish()
          }, 15000)
        } else if (message.requestId === 1) send('save-state', 2)
        else if (message.requestId === 2) {
          saved = message.payload?.data
          if (!(saved instanceof ArrayBuffer) || !saved.byteLength) return finish(new Error('原生即时存档为空'))
          const headerSize = new DataView(saved).getUint32(8, true)
          const header = JSON.parse(new TextDecoder().decode(new Uint8Array(saved, 12, headerSize)))
          slotPath = '/home/web_user/.config/ppsspp/PSP/PPSSPP_STATE/' + header.file
          frame.contentWindow.FS.writeFile(slotPath, new Uint8Array([61]))
          frame.contentWindow.FS.writeFile(slotPath.replace('.ppst', '.undo.ppst'), new Uint8Array([62]))
          frame.contentWindow.FS.writeFile(slotPath.replace('.ppst', '.jpg'), new Uint8Array([63]))
          send('save-state', 6)
        } else if (message.requestId === 6) {
          try { checkOriginal() } catch (error) { return finish(error) }
          const corrupt = saved.slice(0)
          new Uint8Array(corrupt)[corrupt.byteLength - 1] ^= 1
          send('load-state', 3, { data: corrupt })
        } else if (message.requestId === 4) send('save-state', 5)
        else if (message.requestId === 5) {
          if (!(message.payload?.data instanceof ArrayBuffer) || !message.payload.data.byteLength) return finish(new Error('读档后再次保存失败'))
          void (async () => {
            checkOriginal()
            if (!await frame.contentWindow.__8bitgoPspShutdown()) throw new Error('关闭时记忆棒同步失败')
            if (!await persistedSlot()) throw new Error('关闭后 IndexedDB 中没有原生槽位')
          })().then(() => finish(), finish)
        }
      }
      window.addEventListener('message', listener)
      frame.src = '/runtime/index.html'
      document.body.append(frame)
    }).finally(() => frame.remove())
  }
  window.startPspBrowserTest = async (bridge) => {
    try {
      const mount = '/test-memstick'
      const dir = mount + '/PSP/PPSSPP_STATE'
      const slot = dir + '/GAME_0.ppst'
      const warnings = []
      assert(FS && IDBFS, '核心没有暴露 FS / IDBFS')
      assert(bridge.installPspIdbfsGuard(IDBFS, (message) => warnings.push(message)), '安装保护失败')
      FS.mkdirTree(mount)
      FS.mount(IDBFS, {}, mount)
      await sync(true)
      FS.mkdirTree(dir)
      FS.writeFile(slot, new Uint8Array([1, 2, 3]))
      await sync(false)
      const db = await new Promise((resolve, reject) => IDBFS.getDB(mount, (error, db) => error ? reject(error) : resolve(db)))
      const first = await getRecord(db, slot)
      assert(first?.contents?.[0] === 1, '首次写入没有到达 IndexedDB')

      const tracker = bridge.trackPspNativeSlot(FS, mount, 1024)
      FS.writeFile(dir + '/temporary', new Uint8Array([4, 5, 6]))
      FS.rename(dir + '/temporary', slot)
      assert(tracker.path() === slot, '没有捕获原生重命名的槽位')
      tracker.restore()
      assert(FS.readFile(slot)[0] === 1, '槽位没有恢复')

      // 模拟读取本地快照后，另一个标签页抢先提交新进度。
      const newer = { ...first, timestamp: new Date(Date.now() + 60_000), contents: new Uint8Array([9, 8, 7]) }
      const getLocalSet = IDBFS.getLocalSet
      IDBFS.getLocalSet = (mount, callback) => getLocalSet(mount, (error, snapshot) => {
        IDBFS.getLocalSet = getLocalSet
        if (error) return callback(error)
        void putRecord(db, slot, newer).then(() => callback(null, snapshot), callback)
      })
      FS.writeFile(slot, new Uint8Array([6, 6, 6]))
      await sync(false)
      assert((await getRecord(db, slot))?.contents?.[0] === 9, '旧标签页覆盖了新进度')
      assert(warnings.length > 0, '没有报告存档冲突')
      FS.writeFile(slot, new Uint8Array([5, 5, 5]))
      FS.utime(slot, new Date(), new Date(Date.now() + 120_000))
      await sync(false)
      assert((await getRecord(db, slot))?.contents?.[0] === 9, '较晚的旧副本覆盖了新进度')
      FS.unlink(slot)
      await sync(false)
      assert((await getRecord(db, slot))?.contents?.[0] === 9, '旧标签页删除了新进度')

      FS.unmount(mount)
      FS.mount(IDBFS, {}, mount)
      await sync(true)
      assert(FS.readFile(slot)[0] === 9, '重新挂载没有读到新进度')

      // 游戏内存档通常由同一目录里的多份文件构成。
      const saveDir = mount + '/PSP/SAVEDATA/TEST00001DATA'
      FS.mkdirTree(saveDir)
      FS.writeFile(saveDir + '/DATA.BIN', new Uint8Array([11, 12]))
      FS.writeFile(saveDir + '/PARAM.SFO', new Uint8Array([13, 14]))
      await sync(false)
      assert((await getRecord(db, saveDir + '/DATA.BIN'))?.contents?.[0] === 11, '游戏内存档没有写入')
      FS.rename(saveDir + '/DATA.BIN', saveDir + '/NEW.BIN')
      await sync(false)
      assert(!await getRecord(db, saveDir + '/DATA.BIN'), '旧文件没有删除')
      assert((await getRecord(db, saveDir + '/NEW.BIN'))?.contents?.[0] === 11, '重命名后的文件没有写入')
      FS.unmount(mount)
      FS.mount(IDBFS, {}, mount)
      await sync(true)
      assert(FS.readFile(saveDir + '/NEW.BIN')[0] === 11 && FS.readFile(saveDir + '/PARAM.SFO')[0] === 13,
        '游戏内存档没有完整恢复')
      const native = window.testNativePsp ? await testNative() : null
      await report({ ok: true, native, benchmark: window.benchmarkResult })
    } catch (error) { fail(error) }
  }
  const script = document.createElement('script')
  script.src = '/runtime/PPSSPPSDL.js'
  script.onerror = () => fail('核心脚本加载失败')
  document.head.append(script)
}

const html = `<!doctype html><html><head><meta charset="utf-8"><script>
window.testNativePsp = ${Boolean(fixture || remoteFixtureSize)};
window.benchmarkPsp = ${benchmark};
var Module = { noInitialRun: true, locateFile: (name) => '/runtime/' + name,
  onRuntimeInitialized() { window.startPspBrowserTest(window.pspBridge) },
  onAbort(reason) { fetch('/result', {method:'POST', body:JSON.stringify({ok:false,error:String(reason)})}) } };
import('/bridge.js').then((bridge) => { window.pspBridge = bridge; (${browserMain.toString()})() })
  .catch((error) => fetch('/result', {method:'POST', body:JSON.stringify({ok:false,error:String(error)})}));
</script></head><body><canvas id="canvas"></canvas></body></html>`
const types = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm', '.data': 'application/octet-stream' }
let finish
const result = new Promise((resolve) => { finish = resolve })
const server = createServer(async (request, response) => {
  response.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
  response.setHeader('Cross-Origin-Embedder-Policy', 'require-corp')
  response.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  const path = new URL(request.url, 'http://localhost').pathname
  if (path === '/result' && request.method === 'POST') {
    let body = ''
    request.on('data', (chunk) => { body += chunk })
    request.on('end', () => {
      response.end('ok')
      try { finish(JSON.parse(body)) } catch { finish({ ok: false, error: '无效测试结果' }) }
    })
    return
  }
  try {
    if (path === '/') { response.setHeader('Content-Type', 'text/html'); response.end(html); return }
    if (path === '/fixture-info' && (fixture || remoteFixtureSize)) { response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ size: fixture?.length || remoteFixtureSize, name: fixtureName })); return }
    if (path === '/fixture.' + fixtureName.split('.').pop() && remoteFixtureSize) {
      // 只转发当前测试所需的分片，避免把整张盘装进测试进程内存。
      const controller = new AbortController()
      response.on('close', () => controller.abort())
      const upstream = await fetch(remoteFixtureUrl, { headers: { Range: request.headers.range || `bytes=0-${remoteFixtureSize - 1}` }, signal: controller.signal })
      response.writeHead(upstream.status, Object.fromEntries([...upstream.headers].filter(([key]) =>
        ['content-range', 'content-length', 'content-type', 'etag', 'last-modified', 'accept-ranges'].includes(key))))
      if (upstream.body && benchmark && rate) {
        const transfer = { bytes: 0 }
        transfers.push(transfer)
        const paced = async function* () {
          await new Promise(resolve => setTimeout(resolve, latency))
          for await (const chunk of Readable.fromWeb(upstream.body)) {
            for (let offset = 0; offset < chunk.length; offset += 64 * 1024) {
              const part = chunk.subarray(offset, offset + 64 * 1024)
              const now = Date.now()
              const sendAt = Math.max(now, nextSendAt)
              nextSendAt = sendAt + part.length / (rate * 1024 * 1024) * 1000
              await new Promise(resolve => setTimeout(resolve, Math.max(0, sendAt - now)))
              transfer.bytes += part.length
              yield part
            }
          }
        }
        await pipeline(Readable.from(paced()), response)
      } else if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), response)
      else response.end()
      return
    }
    if (path === '/fixture.' + fixtureName.split('.').pop() && fixture) {
      const match = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range || '')
      response.setHeader('Accept-Ranges', 'bytes')
      response.setHeader('Content-Type', 'application/octet-stream')
      if (match) {
        const start = Number(match[1]), end = Math.min(Number(match[2]), fixture.length - 1)
        if (start > end) { response.writeHead(416).end(); return }
        const transfer = { start, end, bytes: 0, at: Date.now() }
        transfers.push(transfer)
        response.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${fixture.length}`, 'Content-Length': end - start + 1, ETag: '"fixture-v1"' })
        if (!benchmark || !rate) {
          transfer.bytes = end - start + 1
          response.end(fixture.subarray(start, end + 1))
        } else {
          // 所有连接共享带宽，避免并发预读在测试中凭空获得额外带宽。
          const chunk = 64 * 1024
          let cursor = start
          let timer
          const write = () => {
            if (response.destroyed) return
            const next = Math.min(end + 1, cursor + chunk)
            const now = Date.now()
            const sendAt = Math.max(now, nextSendAt)
            nextSendAt = sendAt + (next - cursor) / (rate * 1024 * 1024) * 1000
            timer = setTimeout(() => {
              if (response.destroyed) return
              response.write(fixture.subarray(cursor, next))
              transfer.bytes += next - cursor
              cursor = next
              if (process.env.PSP_STREAM_CUT_ONCE && !cutOnce && end - start > chunk && transfer.bytes >= chunk * 4) {
                cutOnce = true
                response.destroy()
              } else if (cursor > end) response.end()
              else write()
            }, Math.max(0, sendAt - now))
          }
          timer = setTimeout(write, latency)
          response.on('close', () => clearTimeout(timer))
        }
      } else { response.setHeader('Content-Length', fixture.length); response.end(fixture) }
      return
    }
    const name = path.startsWith('/runtime/') ? path.slice('/runtime/'.length) : ''
    const file = path === '/bridge.js' ? join(root, 'vendor/ppsspp/web-save-bridge.js') :
      /^[\w.-]+$/.test(name) ? join(runtime, name) : null
    if (!file) { response.writeHead(404).end(); return }
    const type = types[extname(file)] || 'application/octet-stream'
    response.setHeader('Content-Type', type === 'text/javascript' ? type + '; charset=utf-8' : type)
    if (benchmark && name === 'index.html') {
      // 两次对比使用相同设备档位，避免浏览器动态估算网络导致画质档位变化。
      const profile = `<script>Object.defineProperty(navigator,'connection',{value:{effectiveType:'4g',downlink:10,rtt:80,saveData:false}});Object.defineProperty(navigator,'hardwareConcurrency',{value:8});Object.defineProperty(navigator,'deviceMemory',{value:8});</script>`
      response.end(readFileSync(file, 'utf8').replace('<head>', '<head>' + profile))
    } else response.end(readFileSync(file))
  } catch {
    // 浏览器取消投机读取后连接可能已关闭，不能再写响应头。
    if (response.headersSent || response.destroyed) response.destroy()
    else response.writeHead(404).end()
  }
})
const profile = mkdtempSync(join(tmpdir(), '8bitgo-psp-browser-'))
let child, timer, stderr = ''
try {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  child = spawn(chrome, ['--headless=new', ...(fixture || remoteFixtureSize ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] : ['--disable-gpu']), '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-extensions', '--disable-sync', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, `http://127.0.0.1:${server.address().port}/`], { stdio: ['ignore', 'ignore', 'pipe'], detached: true })
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000) })
  child.on('error', (error) => finish({ ok: false, error: String(error) }))
  child.on('exit', (code) => finish({ ok: false, error: `浏览器提前退出 ${code}` }))
  timer = setTimeout(() => finish({ ok: false, error: '浏览器测试超时' }), fixture || remoteFixtureSize ? 300_000 : 90_000)
  const outcome = await result
  if (!outcome.ok) throw new Error(`${outcome.error}\n${stderr}`)
  if (benchmark) {
    const unique = new Set(transfers.map(t => t.start + '-' + t.end)).size
    console.log('PSP 流式测试', JSON.stringify({ generation: process.env.PSP_RUNTIME_GENERATION || 'v36',
      rateMiBps: rate, latencyMs: latency, requests: transfers.length, uniqueRanges: unique,
      bytes: transfers.reduce((n, t) => n + t.bytes, 0), ...outcome.benchmark }))
  }
  console.log('✓ PPSSPP 真实浏览器 IDBFS' + (fixture && !benchmark ? `及原生即时存读档（${outcome.native?.bytes || 0} 字节）` : '') + '检查通过')
} finally {
  clearTimeout(timer)
  if (child && child.exitCode === null && child.signalCode === null && child.pid) {
    const exited = new Promise((resolve) => child.once('exit', resolve))
    // 渲染进程也会写临时目录，必须一起退出。
    try { process.kill(-child.pid, 'SIGTERM') } catch { child.kill() }
    await exited
  }
  await new Promise((resolve) => { server.close(resolve); server.closeAllConnections() })
  await new Promise((resolve) => setTimeout(resolve, 500))
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) }
  catch (error) { console.warn(`临时浏览器目录清理失败 ${profile} ${error.code || error.message}`) }
}
