import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { openSync, closeSync, readSync, fstatSync, createReadStream, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, extname } from 'node:path'
import { spawn } from 'node:child_process'
import { build } from 'esbuild'

const chrome = process.env.CHROME_PATH || (process.platform === 'darwin'
  ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/chromium')
const block = 2 * 1024 * 1024
const version = '1234567890abcdef1234567890abcdef'
const file = process.env.PSX_CHD_PATH ? openSync(process.env.PSX_CHD_PATH, 'r') : undefined
const size = file === undefined ? block * 7 + 137 : fstatSync(file).size
const data = file === undefined ? Buffer.allocUnsafe(size) : undefined
if (data) {
  for (let i = 0; i < size; i++) data[i] = ((i * 31) ^ (i >>> 8) ^ (i >>> 17)) & 255
  data.write('MComprHD')
  data.writeUInt32BE(5, 12)
  data.writeBigUInt64BE(BigInt(2 * block + 64), 40)
  data.writeUInt32BE(128, 2 * block + 64)
}
const positions = [block - 31, block + 7, 2 * block - 19, 3 * block + 512 * 1024, 4 * block + 23,
  5 * block + 9, 6 * block + 11, 7 * block + 3, 2 * block + 1].filter(p => p < size)
function bytesAt(start, length) {
  if (data) return data.subarray(start, start + length)
  const bytes = Buffer.alloc(length)
  assert.equal(readSync(file, bytes, 0, length, start), length)
  return bytes
}
const samples = positions.map(pos => bytesAt(pos, Math.min(4096, size - pos)).toString('base64'))
const gameTest = process.env.PSX_EJS_GAME === '1'
const noIsolation = process.env.PSX_NO_ISOLATION === '1'
const multiTest = process.env.PSX_MULTI_TEST === '1'
const offlineSwitch = process.env.PSX_OFFLINE_SWITCH === '1'
const partialSwitch = process.env.PSX_PARTIAL_SWITCH === '1'
const threeDiscs = process.env.PSX_THREE_DISCS === '1'
const eightDiscs = process.env.PSX_EIGHT_DISCS === '1'
const gameBundle = gameTest ? await build({
  stdin: { contents: `
    import { preparePsxRangeDisc, preparePsxRangePlaylist } from './src/emulator/psxRangeDisc.ts'
    import { EJS_CORE_VERSIONS } from './src/emulator/ejsCoreVersionsData.ts'
    const logs = []
    for (const method of ['error', 'warn']) {
      const original = console[method]
      console[method] = (...args) => { logs.push(args.map(String).join(' ')); original.apply(console, args) }
    }
    window.addEventListener('error', e => logs.push(e.message));
    (async () => {
      const version = '${version}'
      const multi = ${JSON.stringify(multiTest)}
      const romUrl = location.origin + (multi ? '/rom/discs.m3u' : '/rom/test.chd') + '?romv=' + version
      const romName = multi ? 'discs.m3u' : 'test.chd'
      let selected = 0
      const media = multi ? await preparePsxRangePlaylist(romUrl, new AbortController().signal, fetch, undefined, () => selected)
        : await preparePsxRangeDisc(romUrl, romName, new AbortController().signal)
      let emu
      let reads = 0, frames = 0
      const discReads = {}
      for (const [prototype, method] of [[WebGLRenderingContext.prototype, 'drawArrays'],
        [WebGL2RenderingContext.prototype, 'drawArrays'], [CanvasRenderingContext2D.prototype, 'putImageData']]) {
        const original = prototype[method]
        prototype[method] = function(...args) { frames++; return original.apply(this, args) }
      }
      Object.defineProperty(window, 'EJS_emulator', { configurable: true, get() { return emu }, set(next) {
        emu = next
        const download = next.download
        next.download = function(url, type) {
          if (url !== romUrl || type !== next.downloadType.rom)
            return download.call(this, url, type)
          media.install(next.gameManager.FS, XMLHttpRequest)
          for (const name of multi ? ['disc-1.chd', 'disc-2.chd'] : ['test.chd']) {
            const node = next.gameManager.FS.lookupPath('/' + name).node
            const read = node.stream_ops.read
            node.stream_ops.read = (...args) => { reads++; discReads[name] = (discReads[name] || 0) + 1; return read(...args) }
          }
          return Promise.resolve({ files: [{ filename: romName }] })
        }
      } })
      Object.assign(window, { EJS_player: '#game', EJS_core: 'pcsx_rearmed', EJS_gameName: romName,
        EJS_gameUrl: romUrl, EJS_pathtodata: '/emulatorjs/',
        EJS_startOnLoaded: true, EJS_threads: false, EJS_cacheConfig: { enabled: false },
        EJS_language: 'en-US', EJS_paths: Object.fromEntries(Object.entries(EJS_CORE_VERSIONS)
          .filter(([name]) => name.includes('pcsx_rearmed'))
          .map(([name, hash]) => [name.split('/').pop(), '/emulatorjs/' + name + '?v=' + hash])),
        EJS_onGameStart() { window.coreStarted = true } })
      const loader = document.createElement('script')
      loader.src = '/emulatorjs/loader.js'
      document.body.appendChild(loader)
      const end = Date.now() + 90000
      while (!window.coreStarted && Date.now() < end) await new Promise(r => setTimeout(r, 100))
      if (!window.coreStarted) throw Error('核心启动超时 ' + logs.slice(-12).join(' | ') + ' ' + document.body.innerText.slice(-500))
      await new Promise(r => setTimeout(r, 5000))
      let switched = false
      if (multi) {
        const gm = window.EJS_emulator.gameManager
        if (gm.getDiskCount() !== 2) throw Error('核心未识别两张光盘 ' + gm.getDiskCount())
        media.selectDisc(1)
        gm.setCurrentDisk(1)
        if (gm.getCurrentDisk() !== 1) throw Error('核心未切到第二盘')
        selected = 1
        await new Promise(r => setTimeout(r, 1500))
        media.selectDisc(0)
        gm.setCurrentDisk(0)
        if (gm.getCurrentDisk() !== 0) throw Error('核心未切回第一盘')
        selected = 0
        switched = true
      }
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, bubbles: true }))
      await new Promise(r => setTimeout(r, 250))
      window.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, bubbles: true }))
      const canvas = document.querySelector('#game canvas')
      if (!canvas || !canvas.width) throw Error('没有游戏画布')
      media.dispose()
      await fetch('/result', { method: 'POST', body: JSON.stringify({ game: true, width: canvas.width, reads, frames, switched, discReads }) })
    })().catch(error => fetch('/result', { method: 'POST', body: JSON.stringify({ error: String(error), stack: error.stack }) }))
  `, resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, platform: 'browser', format: 'iife', write: false,
}) : undefined
const bundle = await build({
  stdin: { contents: `
    import { preparePsxRangeDisc, preparePsxRangePlaylist, PSX_RANGE_BYTES as B } from './src/emulator/psxRangeDisc.ts'
    const run = async () => {
      const version = '${version}'
      let workers = 0, syncReads = 0
      const liveWorkers = new Set()
      const NativeWorker = window.Worker, nativeOpen = XMLHttpRequest.prototype.open
      window.Worker = class extends NativeWorker {
        constructor(...args) { super(...args); workers++; liveWorkers.add(this) }
        terminate() { liveWorkers.delete(this); super.terminate() }
      }
      XMLHttpRequest.prototype.open = function(method, url, async, ...args) {
        if (async === false) syncReads++
        return nativeOpen.call(this, method, url, async, ...args)
      }
      if (${JSON.stringify(multiTest)}) {
        const media = await preparePsxRangePlaylist(location.origin + '/rom/discs.m3u?romv=' + version, new AbortController().signal)
        const nodes = new Map()
        media.install({ writeFile(path, bytes) { nodes.set(path, { usedBytes: bytes.length, stream_ops: {} }) },
          lookupPath(path) { return { node: nodes.get(path) } } }, XMLHttpRequest)
        // 后续盘应在用户点击切换前完成预热。
        await new Promise(resolve => setTimeout(resolve, 3500))
        const before = await (await fetch('/requests')).json()
        if (!before.some(r => r.secondDisc && r.start === B)) throw Error('切盘前没有预读第二盘')
        if (!before.some(r => r.secondDisc && r.start === 2 * B)) throw Error('切盘前没有预读映射表')
        if (${JSON.stringify(offlineSwitch)}) await fetch('/seal', { method: 'POST' })
        media.selectDisc(1)
        const second = nodes.get('/disc-2.chd')
        const bytes = new Uint8Array(4096)
        try { second.stream_ops.read({}, bytes, 0, bytes.length, B + 37) } catch (e) { throw Error('切入第二盘 ' + e) }
        const expected = atob(${JSON.stringify(bytesAt(block + 37, 4096).toString('base64'))})
        for (let j = 0; j < bytes.length; j++) if (bytes[j] !== (expected.charCodeAt(j) ^ 90)) throw Error('第二盘数据错误 ' + j)
        if (${JSON.stringify(offlineSwitch)}) {
          const start = performance.now()
          try { second.stream_ops.read({}, bytes, 0, bytes.length, 2 * B + 64) } catch (e) { throw Error('读取第二盘映射表 ' + e) }
          if (performance.now() - start > 500) throw Error('预热映射表读取超时')
        }
        media.selectDisc(0)
        nodes.get('/disc-1.chd').stream_ops.read({}, bytes, 0, bytes.length, 0)
        media.selectDisc(1)
        try { second.stream_ops.read({}, bytes, 0, bytes.length, B + 37) } catch (e) { throw Error('再次切入第二盘 ' + e) }
        if (${JSON.stringify(partialSwitch)}) {
          second.stream_ops.read({}, bytes, 0, bytes.length, B + 400 * 1024)
          const resumed = await (await fetch('/requests')).json()
          if (!resumed.some(r => r.secondDisc && r.start > B && r.start < 2 * B)) throw Error('切回时未续传')
        }
        if (${JSON.stringify(threeDiscs)}) {
          await new Promise(resolve => setTimeout(resolve, 3500))
          const third = nodes.get('/disc-3.chd')
          if (!third) throw Error('缺少第三盘')
          media.selectDisc(2)
          third.stream_ops.read({}, bytes, 0, bytes.length, B + 37)
          if (liveWorkers.size > 3) throw Error('跳盘后仍有过多线程')
          media.selectDisc(0)
          nodes.get('/disc-1.chd').stream_ops.read({}, bytes, 0, bytes.length, 0)
          media.selectDisc(1)
          second.stream_ops.read({}, bytes, 0, bytes.length, B + 37)
        }
        if (${JSON.stringify(eightDiscs)}) {
          for (const index of [7, 3, 6, 1, 0, 5, 2, 4, 0]) {
            media.selectDisc(index)
            nodes.get('/disc-' + (index + 1) + '.chd').stream_ops.read({}, bytes, 0, bytes.length, 0)
            await new Promise(resolve => setTimeout(resolve, 0))
            if (liveWorkers.size > 3) throw Error('八盘跳转后仍有过多线程')
          }
        }
        media.dispose()
        await new Promise(resolve => setTimeout(resolve, 0))
        if (liveWorkers.size !== 0) throw Error('释放后仍有读盘线程')
        return { multi: true, workers, syncReads, controlled: crossOriginIsolated }
      }
      const media = await preparePsxRangeDisc(location.origin + '/rom/test.chd?romv=' + version, 'test.chd', new AbortController().signal)
      let node
      media.install({ writeFile() { node = { usedBytes: 0, stream_ops: {} } }, lookupPath() { return { node } } }, XMLHttpRequest)
      const positions = ${JSON.stringify(positions)}
      const expected = ${JSON.stringify(samples)}
      for (const [n, pos] of positions.entries()) {
        const bytes = new Uint8Array(Math.min(4096, media.size - pos))
        const count = node.stream_ops.read({}, bytes, 0, bytes.length, pos)
        if (count !== bytes.length) throw Error('short read')
        const reference = atob(expected[n])
        for (let j = 0; j < bytes.length; j++) if (bytes[j] !== reference.charCodeAt(j)) throw Error('bad byte at ' + (pos + j))
      }
      const controlled = crossOriginIsolated && typeof SharedArrayBuffer === "function"
      media.dispose()
      return { samples: positions.length, controlled, workers, syncReads }
    }
    run().then(result => fetch('/result', { method: 'POST', body: JSON.stringify(result) }),
      error => fetch('/result', { method: 'POST', body: JSON.stringify({ error: String(error), stack: error.stack }) }))
  `, resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, platform: 'browser', format: 'iife', write: false,
})
const worker = await readFile('public/psx-stream/worker.js')
const requests = []
let cut = false
let sealed = false
let finish
const result = new Promise(resolve => { finish = resolve })
const server = createServer((req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname
  if (!noIsolation) {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp')
  }
  if (path === '/psx-stream/worker.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(worker); return }
  if (path === '/app.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(bundle.outputFiles[0].contents); return }
  if (gameTest && path.startsWith('/emulatorjs/')) {
    const root = resolve('public/emulatorjs')
    const target = resolve(root, '.' + path.slice('/emulatorjs'.length))
    if (!target.startsWith(root + '/') || !existsSync(target)) { res.writeHead(404).end(); return }
    res.setHeader('Content-Type', { '.js': 'text/javascript', '.json': 'application/json',
      '.wasm': 'application/wasm', '.css': 'text/css', '.html': 'text/html' }[extname(target)] || 'application/octet-stream')
    createReadStream(target).pipe(res)
    return
  }
  if (gameTest && path === '/game-bundle.js') {
    res.setHeader('Content-Type', 'text/javascript')
    res.end(gameBundle.outputFiles[0].contents)
    return
  }
  if (gameTest && path === '/game') {
    res.setHeader('Content-Type', 'text/html')
    res.end('<!doctype html><html><body><div id="game" style="width:800px;height:600px"></div><script src="/game-bundle.js"></script></body></html>')
    return
  }
  if (path === '/') { res.setHeader('Content-Type', 'text/html'); res.end('<script src="/app.js"></script>'); return }
  if (path === '/result' && req.method === 'POST') {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => finish(JSON.parse(body)))
    return
  }
  if (multiTest && path === '/requests') {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(requests)); return
  }
  if (multiTest && path === '/seal' && req.method === 'POST') { sealed = true; res.end(); return }
  if (multiTest && path === '/rom/discs.m3u') {
    res.writeHead(200, { ETag: '"' + version + '"', 'Content-Type': 'audio/x-mpegurl' })
    const count = eightDiscs ? 8 : threeDiscs ? 3 : 2
    res.end(Array.from({ length: count }, (_, i) => 'disc-' + (i + 1) + '.chd\n').join('')); return
  }
  const secondDisc = multiTest && path === '/rom/disc-2.chd'
  if (sealed && secondDisc) { res.writeHead(503).end(); return }
  if (path !== '/rom/test.chd' && !(multiTest && /^\/rom\/disc-[1-8]\.chd$/.test(path))) { res.writeHead(404).end(); return }
  if (req.method === 'HEAD') { res.writeHead(200, { ETag: '"' + version + '"', 'Content-Length': size }).end(); return }
  const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '')
  if (!range) { res.writeHead(400).end(); return }
  const start = +range[1]; const end = +range[2]
  if (start > end || end >= size) { res.writeHead(416).end(); return }
  requests.push({ start, end, secondDisc, conditional: !!req.headers['if-match'] })
  if (process.env.PSX_TEST_DEBUG) console.log('请求', start, end, !!req.headers['if-match'])
  res.writeHead(206, { 'Content-Range': 'bytes ' + start + '-' + end + '/' + size,
    'Content-Length': end - start + 1, ETag: '"' + version + '"', 'Content-Type': 'application/octet-stream',
    'Cache-Control': 'no-store' })
  // 模拟分片中途断流，验证已收到的字节能够续传。
  const shouldCut = !multiTest && !noIsolation && !cut && start === 3 * block && !req.headers['if-match']
  if (shouldCut) cut = true
  let at = start
  const limit = shouldCut ? start + 256 * 1024 : end + 1
  const send = () => {
    if (res.destroyed) return
    const next = Math.min(limit, at + 64 * 1024)
    const chunk = bytesAt(at, next - at)
    res.write(secondDisc && !gameTest && at >= block && at < 2 * block ? Buffer.from(chunk.map(byte => byte ^ 90)) : chunk)
    at = next
    // 首次读取第二盘时停在块中间，切回后应接着请求缺失部分。
    if (partialSwitch && secondDisc && start === block && at >= block + 256 * 1024) {
      setTimeout(() => res.destroy(), 4500); return
    }
    if (at >= limit) { if (shouldCut) setTimeout(() => res.destroy(), 100); else res.end(); return }
    setTimeout(send, 3)
  }
  send()
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const profile = await mkdtemp(join(tmpdir(), 'psx-stream-chrome-'))
const child = spawn(chrome, ['--headless=new', '--use-gl=angle', '--use-angle=swiftshader',
  '--enable-unsafe-swiftshader', '--no-first-run', '--no-default-browser-check',
  '--autoplay-policy=no-user-gesture-required', '--user-data-dir=' + profile,
  'http://127.0.0.1:' + server.address().port + (gameTest ? '/game' : '/')], { stdio: 'ignore', detached: true })
let timeout
try {
  const outcome = await Promise.race([result, new Promise((_, reject) => {
    timeout = setTimeout(() => reject(Error('浏览器测试超时 ' + JSON.stringify(requests))), gameTest ? 110000 : 25000)
    child.once('error', reject)
    child.once('exit', code => reject(Error('浏览器提前退出 ' + code)))
  })])
  assert.equal(outcome.error, undefined, JSON.stringify(outcome))
  if (gameTest) {
    assert.equal(outcome.game, true)
    assert(outcome.reads > 0, '核心应读取光盘')
    assert(outcome.frames > 0, '核心应实际绘制画面')
    if (multiTest) assert.equal(outcome.switched, true)
    console.log('✅ PS1 真实核心启动、读盘、绘制和按键测试通过', outcome)
  } else if (multiTest) {
    assert.equal(outcome.multi, true)
    assert(requests.some(r => r.secondDisc && r.start === block), '第二盘应在切换前预读')
    if (!noIsolation) assert.equal(outcome.syncReads, 0, '预热后切盘不应同步请求')
    console.log('✅ Chrome PS1 多盘预热与切回通过', { ...outcome, requests: requests.length,
      requestedMiB: +(requests.reduce((total, r) => total + r.end - r.start + 1, 0) / block * 2).toFixed(2) })
  } else {
    assert.equal(outcome.samples, positions.length)
    if (noIsolation) {
      assert.equal(outcome.controlled, false)
      assert.equal(outcome.workers, 0)
      assert(outcome.syncReads > 0, '无隔离时应使用兼容读盘')
    } else {
      assert.equal(outcome.controlled, true, '应使用独立读盘代理')
      assert.equal(outcome.workers, 1, '应启动一个读盘线程')
      assert.equal(outcome.syncReads, 0, '共享读盘不应触发同步网络请求')
      assert(cut, '应触发一次模拟断流')
      assert(requests.some(r => r.start > 3 * block && r.start < 4 * block), '断流后应从断点续传 ' + JSON.stringify(requests))
    }
    console.log('✅ Chrome PS1 跨块与字节一致性通过', noIsolation ? '兼容读盘' : '共享读盘及断流续传', requests.length, '次请求')
  }
} finally {
  clearTimeout(timeout)
  try { process.kill(-child.pid, 'SIGTERM') } catch {}
  await new Promise(resolve => { if (child.exitCode !== null) resolve(); else { child.once('exit', resolve); setTimeout(resolve, 1500).unref() } })
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  if (file !== undefined) closeSync(file)
}
