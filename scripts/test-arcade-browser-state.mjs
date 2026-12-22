/**
 * 用真实街机核心验证即时存档往返。需要 Chrome 和玩家有权使用的对应 ZIP ROM，独立测试还需要 7z。
 * 设置 ARCADE_TEST_ROM 为 ROM 路径，可用 CHROME_BIN、SEVEN_ZIP_BIN 指定程序。
 * 图形环境可通过 ARCADE_TEST_ANGLE 选择渲染后端，ARCADE_TEST_HEADFUL=1 可使用可见窗口。
 * --audio-nosync 在测试中关闭音频同步，适用于无音频输出的浏览器环境。
 * 加 --adapter 可经过站点真实适配器的存读档接口，--core=fbneo 可选择其它街机核心。
 * --bios-fixture 验证适配器读取注入的 BIOS 身份，不要求游戏实际使用该 BIOS。
 * --native-close-fixture 用有 NVRAM 的 MAME 游戏验证退出、写盘与重启恢复。
 * --conflict-fixture 同时启动两份游戏，验证旧标签页不会覆盖新存档。
 * ROM 只由本机测试服务读取，不复制进仓库，也不发送到外部。
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('../', import.meta.url))
const adapterTest = process.argv.includes('--adapter')
const audioNoSync = process.argv.includes('--audio-nosync')
const biosFixture = process.argv.includes('--bios-fixture')
const legacyFixture = process.argv.includes('--legacy-fixture')
const inspectSavePath = process.argv.includes('--inspect-save-path')
const nativeCloseFixture = process.argv.includes('--native-close-fixture')
const conflictFixture = process.argv.includes('--conflict-fixture')
if ((biosFixture || legacyFixture || inspectSavePath || nativeCloseFixture || conflictFixture) && !adapterTest) throw new Error('此测试需要使用站点适配器')
const testCore = process.argv.find((arg) => arg.startsWith('--core='))?.slice('--core='.length) ?? 'mame-current'
if (!['mame-current', 'fbneo', 'fbneo-lowmem', 'mame2003', 'mame2003_plus', 'fbalpha2012_cps1', 'fbalpha2012_cps2'].includes(testCore) ||
    (!adapterTest && !['mame-current', 'fbneo'].includes(testCore))) throw new Error('请选择支持的街机测试核心')
const romPath = process.env.ARCADE_TEST_ROM && resolve(process.env.ARCADE_TEST_ROM)
if (!romPath || !existsSync(romPath) || !statSync(romPath).isFile()) {
  throw new Error('请用 ARCADE_TEST_ROM 指定本地 MAME ZIP ROM 路径')
}
const romName = basename(romPath)
if (!/^[a-z0-9_-]+\.zip$/i.test(romName)) throw new Error('ROM 文件名必须是有效的 MAME ZIP 名称')
const chrome = process.env.CHROME_BIN || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome', '/usr/bin/chromium',
].find(existsSync)
if (!chrome) throw new Error('请通过 CHROME_BIN 指定 Chrome 路径')
const sevenZip = process.env.SEVEN_ZIP_BIN ||
  ['7zz', '7z'].find((bin) => !spawnSync(bin, ['i'], { stdio: 'ignore' }).error)
if (!adapterTest && !sevenZip) throw new Error('请安装 7z 或通过 SEVEN_ZIP_BIN 指定路径')
const angle = process.env.ARCADE_TEST_ANGLE || 'swiftshader'
if (!['swiftshader', 'metal', 'default'].includes(angle)) throw new Error('不支持的图形测试后端')

const temp = mkdtempSync(join(tmpdir(), '8bitgo-arcade-browser-'))
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const pending = new Map()
let browser, server, socket, vite
try {
  if (adapterTest) {
    const { createServer: createViteServer } = await import('vite')
    vite = await createViteServer({
      configFile: false, envDir: false, root, cacheDir: join(temp, 'vite-cache'),
      resolve: { alias: { '@': join(root, 'src') } },
      define: { 'import.meta.env.VITE_EJS_PATH': JSON.stringify('/emulatorjs/') },
      server: { host: '127.0.0.1', port: 0, strictPort: true, hmr: false },
      plugins: [{
        name: 'arcade-adapter-test-page',
        configureServer(instance) {
          instance.middlewares.use((req, res, next) => {
            const path = new URL(req.url || '/', 'http://localhost').pathname
            if (audioNoSync && path === '/emulatorjs/emulator.min.js') {
              // 只修改测试服务返回的配置，避免无输出设备时同步音频阻塞核心主循环。
              const source = readFileSync(join(root, 'public/emulatorjs/emulator.min.js'), 'utf8')
              const marker = '}),t}writeBootupBatchFile()'
              if (!source.includes(marker)) throw new Error('无法设置测试音频同步参数')
              const script = source.replace(marker, '}),t+"audio_sync = false\\n"}writeBootupBatchFile()')
              res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' })
              res.end(script)
            } else if (path === '/__arcade_test__/bios') {
              // 无需真实 BIOS，测试只核对写入虚拟文件系统后的身份识别。
              res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
              res.end(Buffer.from([1, 2, 3, 4]))
            } else if (path === '/__arcade_test__/rom') {
              res.writeHead(200, { 'Content-Type': 'application/zip' })
              createReadStream(romPath).on('error', () => res.destroy()).pipe(res)
            } else if (path === '/__arcade_test__/') {
              res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
              res.end('<!doctype html><meta charset="utf-8"><body><div id="player" style="width:800px;height:600px"></div><script type="module" src="/scripts/fixtures/arcade-adapter-browser-entry.ts"></script>')
            } else next()
          })
        },
      }],
    })
    await vite.listen()
    server = vite.httpServer
    if (!server) throw new Error('本地适配器测试服务未启动')
  } else {
    execFileSync(sevenZip, ['x', '-bd', '-y', `-o${temp}`,
      join(root, `public/emulatorjs/cores/${testCore}-wasm.data`),
      `${testCore}_libretro.js`, `${testCore}_libretro.wasm`], { stdio: 'ignore' })
    const bundle = await build({
      entryPoints: [join(root, 'scripts/fixtures/arcade-browser-state-entry.ts')],
      bundle: true, platform: 'browser', write: false,
    })
    const coreJs = readFileSync(join(temp, `${testCore}_libretro.js`))
    const wasmPath = join(temp, `${testCore}_libretro.wasm`)
    server = createServer((req, res) => {
      const path = new URL(req.url || '/', 'http://localhost').pathname
      const headers = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' }
      if (path === '/rom' || path === '/core.wasm') {
        res.writeHead(200, { ...headers, 'Content-Type': path === '/rom' ? 'application/zip' : 'application/wasm' })
        const stream = createReadStream(path === '/rom' ? romPath : wasmPath)
        stream.on('error', () => res.destroy())
        stream.pipe(res)
        return
      }
      const routes = {
        '/': ['<!doctype html><meta charset="utf-8"><body><script src="/core.js"></script><script src="/test.js"></script>', 'text/html'],
        '/core.js': [coreJs, 'text/javascript'],
        '/test.js': [bundle.outputFiles[0].contents, 'text/javascript'],
      }
      const route = routes[path]
      if (!route) { res.writeHead(404); res.end(); return }
      res.writeHead(200, { ...headers, 'Content-Type': route[1] })
      res.end(route[0])
    })
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  }
  browser = spawn(chrome, [
    ...(process.env.ARCADE_TEST_HEADFUL === '1' ? ['--new-window'] : ['--headless=new']),
    '--use-gl=angle', `--use-angle=${angle}`, '--enable-unsafe-swiftshader',
    '--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--no-first-run',
    `--user-data-dir=${join(temp, 'profile')}`, '--remote-debugging-port=0', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'], detached: true })
  const port = await new Promise((resolve, reject) => {
    let output = ''
    const timer = setTimeout(() => reject(new Error('浏览器启动超时')), 15_000)
    browser.once('error', (error) => { clearTimeout(timer); reject(error) })
    browser.once('exit', (code) => { clearTimeout(timer); reject(new Error(`浏览器提前退出 ${code}`)) })
    browser.stderr.on('data', (chunk) => {
      output = (output + chunk.toString()).slice(-4000)
      const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(output)
      if (match) { clearTimeout(timer); resolve(match[1]) }
    })
  })
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  const target = targets.find((item) => item.type === 'page')
  if (!target) throw new Error('浏览器没有测试页面')
  socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', reject, { once: true })
  })
  let serial = 0
  const diagnostics = []
  const coreDiagnostics = []
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data)
    if (message.method === 'Runtime.consoleAPICalled' || message.method === 'Runtime.exceptionThrown') {
      const values = message.params?.args?.map((arg) => arg.value ?? arg.description).join(' ')
      const detail = values || message.params?.exceptionDetails?.text || ''
      if (inspectSavePath && String(detail).includes('[arcade-test]')) console.log(detail)
      if (detail) diagnostics.push(String(detail).slice(0, 500))
      if (diagnostics.length > 40) diagnostics.shift()
      if (!/No romset found at|No patched romset found at/i.test(String(detail)) &&
          /\[ERROR\]|\[WARN\]|\[libretro ERROR\]|\[FBNeo\]|\[Content\]|\[arcade-test\]|failed|failure|could not/i.test(String(detail)) && coreDiagnostics.length < 80) {
        coreDiagnostics.push(String(detail).slice(0, 500))
      }
    }
    const request = pending.get(message.id)
    if (!request) return
    pending.delete(message.id)
    clearTimeout(request.timer)
    if (message.error) request.reject(new Error(message.error.message))
    else request.resolve(message.result)
  })
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++serial
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} 超时`)) }, 90_000)
    pending.set(id, { resolve, reject, timer })
    socket.send(JSON.stringify({ id, method, params }))
  })
  await send('Page.enable')
  // 街机核心在后台主动丢帧，测试需模拟玩家正在查看的页面。
  await send('Emulation.setFocusEmulationEnabled', { enabled: true })
  await send('Runtime.enable')
  const url = `http://127.0.0.1:${server.address().port}${adapterTest ? '/__arcade_test__/' : '/'}?name=${encodeURIComponent(romName)}&core=${encodeURIComponent(testCore)}&audio=${process.argv.includes('--audio') ? '1' : '0'}&sync=${audioNoSync ? '0' : '1'}&bios=${biosFixture ? '1' : '0'}&legacy=${legacyFixture ? '1' : '0'}&inspect=${inspectSavePath ? '1' : '0'}&nativeClose=${nativeCloseFixture ? '1' : '0'}&conflict=${conflictFixture ? '1' : '0'}`
  await send('Page.navigate', { url })
  let started = false
  for (let i = 0; i < 300 && !started; i++) {
    await delay(100)
    try {
      const r = await send('Runtime.evaluate', { expression: `location.href === ${JSON.stringify(url)} && typeof window.arcadeTest === 'object'`, returnByValue: true })
      started = r.result.value === true
    } catch { /* 导航时执行上下文可能暂时消失。 */ }
  }
  if (!started) throw new Error('街机浏览器测试未启动')
  const result = await send('Runtime.evaluate', {
    expression: 'window.arcadeTest', awaitPromise: true, returnByValue: true, timeout: 85_000,
  })
  if (!result.result?.value?.ok) {
    throw new Error((result.result?.value?.error || JSON.stringify(result.exceptionDetails)) + '\n' + coreDiagnostics.join('\n') + '\n' + diagnostics.join('\n'))
  }
  const condition = audioNoSync ? '（关闭音频同步）' : ''
  console.log(adapterTest ? `真实站点适配器 ${testCore} 存读档通过${condition}` : `真实浏览器 ${testCore} 即时存档恢复通过${condition}`)
} finally {
  // 浏览器提前退出时也清理请求计时器，避免测试进程继续空等超时。
  for (const request of pending.values()) clearTimeout(request.timer)
  pending.clear()
  socket?.close()
  if (browser?.pid) {
    const killGroup = (signal) => {
      try { process.kill(-browser.pid, signal) } catch { try { browser.kill(signal) } catch { /* 已退出。 */ } }
    }
    const exited = browser.exitCode !== null || browser.signalCode !== null
      ? Promise.resolve() : new Promise((resolve) => browser.once('exit', resolve))
    killGroup('SIGTERM')
    await Promise.race([exited, delay(1500)])
    killGroup('SIGKILL')
    await Promise.race([exited, delay(1000)])
    await delay(300)
  }
  if (vite) {
    await vite.close()
  } else if (server) {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
  try { rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) }
  catch (error) { console.warn('浏览器临时目录清理失败', error) }
}
