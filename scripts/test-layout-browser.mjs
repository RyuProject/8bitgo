// 使用独立 Chrome 配置检查实际排版，设置 CHROME_PATH 可指定浏览器。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'vite'

const temp = mkdtempSync(join(tmpdir(), '8bitgo-layout-'))
const chromePath = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let vite, chrome, socket
try {
  vite = await createServer({
    cacheDir: join(temp, 'vite'),
    logLevel: 'silent',
    server: { host: '127.0.0.1', port: 0, strictPort: true, hmr: false },
    plugins: [{
      name: 'layout-test-api',
      configureServer(server) {
        // 布局不依赖真实数据，避免本地后端状态影响浏览器测试。
        server.middlewares.use((req, res, next) => {
          if (!req.url?.startsWith('/api/')) return next()
          res.statusCode = 503
          res.setHeader('Content-Type', 'application/json')
          res.end('{}')
        })
      },
    }],
  })
  await vite.listen()
  chrome = spawn(chromePath, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--disable-background-networking',
    '--remote-debugging-port=0', '--user-data-dir=' + join(temp, 'chrome'), 'about:blank',
  ], { stdio: 'ignore', detached: true })
  let chromeError
  chrome.on('error', (error) => { chromeError = error })
  let port
  for (let i = 0; i < 150 && !port; i++) {
    if (chromeError) throw chromeError
    if (chrome.exitCode !== null) throw new Error('Chrome 提前退出')
    try { port = readFileSync(join(temp, 'chrome', 'DevToolsActivePort'), 'utf8').split('\n')[0] } catch {}
    if (!port) await wait(100)
  }
  assert.ok(port, 'Chrome 未启动')
  const pages = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()
  socket = new WebSocket(pages.find((page) => page.type === 'page').webSocketDebuggerUrl)
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject })
  let id = 0
  const pending = new Map()
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data)
    if (!pending.has(message.id)) return
    const { resolve, reject } = pending.get(message.id)
    pending.delete(message.id)
    if (message.error) reject(new Error(message.error.message))
    else resolve(message.result)
  }
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const key = ++id
    pending.set(key, { resolve, reject })
    socket.send(JSON.stringify({ id: key, method, params }))
  })
  const evaluate = async (expression) => (await call('Runtime.evaluate', { expression, returnByValue: true })).result?.value
  const base = 'http://127.0.0.1:' + vite.httpServer.address().port
  for (const width of [390, 768, 1024, 1440, 1920, 2560]) {
    await call('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false })
    for (const path of ['/', '/games']) {
      await call('Page.navigate', { url: base + path })
      let ready = false
      for (let i = 0; i < 150 && !ready; i++) {
        await wait(200)
        ready = await evaluate(`location.pathname === ${JSON.stringify(path)} && !!document.querySelector('.site-shell .site-main .container-x') && !!document.querySelector('header .layout-frame')`)
      }
      assert.ok(ready, '页面未加载 ' + path + ' ' + width)
      if (width < 768) {
        await evaluate("document.querySelector('button[aria-controls=mobile-search-panel]')?.click()")
        await wait(400)
      }
      for (const dock of width >= 1024 ? [false, true] : [false]) {
        await evaluate(`document.documentElement.${dock ? "setAttribute('data-im-drawer', 'open')" : "removeAttribute('data-im-drawer')"}`)
        await wait(dock ? 400 : 100)
        const rect = await evaluate(`(() => {
          const edge = (el) => {
            if (!el) return null
            const box = el.getBoundingClientRect(), css = getComputedStyle(el)
            return [box.left + parseFloat(css.paddingLeft), box.right - parseFloat(css.paddingRight)]
          }
          const frame = document.querySelector('header .layout-frame')
          const content = document.querySelector('.site-main .container-x')
          const footer = document.querySelector('footer .layout-frame')
          const search = document.querySelector(${width < 768 ? "'#mobile-search-panel form[role=search]'" : "'header form[role=search]'"})
          return { frame: edge(frame), content: edge(content), footer: edge(footer),
            search: search?.getBoundingClientRect().left, scrollWidth: document.documentElement.scrollWidth, viewport: innerWidth }
        })()`)
        assert.ok(rect?.frame && rect.content && rect.footer, JSON.stringify({ width, path, dock, rect }))
        for (const side of [0, 1]) {
          assert.ok(Math.abs(rect.frame[side] - rect.content[side]) <= 1, '顶栏与正文未对齐 ' + JSON.stringify({ width, path, dock, rect }))
          assert.ok(Math.abs(rect.frame[side] - rect.footer[side]) <= 1, '页脚未对齐 ' + JSON.stringify({ width, path, dock, rect }))
        }
        if (width < 768 || width >= 1024) {
          assert.ok(Math.abs(rect.search - rect.content[0]) <= 1, '搜索框未对齐 ' + JSON.stringify({ width, path, dock, rect }))
        }
        assert.ok(rect.scrollWidth <= rect.viewport + 1, '页面横向溢出 ' + JSON.stringify({ width, path, dock, rect }))
        if (path === '/') {
          // 使用与真实横滑组件相同的类，验证首卡和滚动到底后的末卡都贴合正文。
          const track = await evaluate(`(() => {
            const content = document.querySelector('.site-main .container-x')
            const wrap = document.createElement('div')
            wrap.className = 'home-game-track'
            const scroller = document.createElement('div')
            scroller.className = 'container-bleed scrollbar-none'
            scroller.style.cssText = 'display:flex;overflow-x:auto'
            for (let i = 0; i < 30; i++) {
              const card = document.createElement('div')
              card.style.cssText = 'flex:0 0 200px;height:1px'
              scroller.append(card)
            }
            wrap.append(scroller)
            content.append(wrap)
            const box = content.getBoundingClientRect(), css = getComputedStyle(content)
            const left = scroller.firstElementChild.getBoundingClientRect().left
            scroller.scrollLeft = scroller.scrollWidth
            const right = scroller.lastElementChild.getBoundingClientRect().right
            const result = [left - box.left - parseFloat(css.paddingLeft),
              box.right - parseFloat(css.paddingRight) - right]
            wrap.remove()
            return result
          })()`)
          assert.ok(track.every((offset) => Math.abs(offset) <= 1),
            '横滑轨道未对齐 ' + JSON.stringify({ width, dock, track }))
        }
      }
      await evaluate("document.documentElement.removeAttribute('data-im-drawer')")
    }
    console.log('✓ ' + width + 'px 首页和列表页对齐')
  }
} finally {
  socket?.close()
  if (chrome && chrome.exitCode === null) {
    // 渲染子进程可能在主进程退出后继续写配置目录，整组结束才能安全清理。
    const stopGroup = (signal) => {
      try { process.kill(-chrome.pid, signal) } catch { try { chrome.kill(signal) } catch {} }
    }
    stopGroup('SIGTERM')
    await new Promise((resolve) => {
      const timer = setTimeout(() => { stopGroup('SIGKILL'); resolve() }, 3000)
      chrome.once('exit', () => { clearTimeout(timer); resolve() })
    })
    stopGroup('SIGKILL')
  }
  await vite?.close()
  try { rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) }
  catch (error) { console.warn('Chrome 临时目录清理失败：' + (error?.code || error)) }
}
