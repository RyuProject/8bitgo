/** 本机 Chrome 的真实 IndexedDB 回归。使用临时站点和临时浏览器资料，不接触生产数据。 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer } from 'vite'

const chrome = [process.env.CHROME_PATH, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium', '/usr/bin/google-chrome', '/usr/bin/chromium']
  .find((path) => path && existsSync(path))
if (!chrome) {
  console.error('找不到 Chrome，请用 CHROME_PATH 指定浏览器。')
  process.exit(2)
}
const temporary = mkdtempSync(join(tmpdir(), '8bitgo-nes-save-'))
let server
let child
let timer
try {
  let complete
  const result = new Promise((resolveResult, reject) => {
    complete = resolveResult
    timer = setTimeout(() => reject(new Error('浏览器存档回归超时')), 60_000)
  })
  server = await createServer({
    configFile: false,
    cacheDir: join(temporary, 'vite'),
    resolve: { alias: { '@': resolve('src') } },
    optimizeDeps: { entries: ['scripts/fixtures/jsnes-battery-browser.ts'], include: ['jsnes', 'react', 'react-dom'] },
    server: { host: '127.0.0.1', port: 0, strictPort: true },
    plugins: [{ name: 'nes-save-smoke', configureServer(vite) {
      vite.middlewares.use('/nes-save-smoke/result', (req, res) => {
        if (req.method !== 'POST') { res.statusCode = 405; res.end(); return }
        let body = ''
        req.on('data', (chunk) => { if (body.length < 4096) body += chunk })
        req.on('end', () => {
          res.end('ok')
          try { complete(JSON.parse(body)) } catch { complete({ ok: false, error: '结果格式错误' }) }
        })
      })
      vite.middlewares.use('/nes-save-smoke', (_req, res) => {
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        res.end(`<!doctype html><script>
          const report = (error) => fetch('/nes-save-smoke/result', { method: 'POST', body: JSON.stringify({ ok: false, error: String(error) }) });
          addEventListener('error', (event) => report(event.message || event.target?.src || '模块加载失败'), true);
          addEventListener('unhandledrejection', (event) => report(event.reason));
        </script><script type="module" src="/scripts/fixtures/jsnes-battery-browser.ts"></script>`)
      })
    } }],
  })
  await server.listen()
  const address = server.httpServer.address()
  if (!address || typeof address === 'string') throw new Error('本机测试站点未启动')
  child = spawn(chrome, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    `--user-data-dir=${join(temporary, 'chrome')}`, `http://127.0.0.1:${address.port}/nes-save-smoke`],
  { stdio: 'ignore', detached: process.platform !== 'win32' })
  child.on('error', (error) => complete({ ok: false, error: error.message }))
  child.on('exit', (code) => complete({ ok: false, error: `浏览器提前退出 ${code}` }))
  const report = await result
  if (!report.ok) throw new Error(report.error || '浏览器存档回归失败')
  console.log('✅ Chrome 真实 IndexedDB 存档恢复、多标签页冲突、动态镜像与 MMC5 回归通过')
} finally {
  clearTimeout(timer)
  if (child?.pid && child.exitCode === null) {
    const exited = new Promise((done) => child.once('exit', done))
    try { process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGTERM') } catch { child.kill() }
    let closeTimer
    await Promise.race([exited, new Promise((done) => { closeTimer = setTimeout(done, 3000) })])
    clearTimeout(closeTimer)
    if (child.exitCode === null && child.signalCode === null) {
      try { process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
      await exited
    }
  }
  await server?.close()
  try { rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch { /* 浏览器退出时可能仍在收尾 */ }
}
