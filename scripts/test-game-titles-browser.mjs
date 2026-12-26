// 可选的真实浏览器回归，使用 CHROME_PATH 指定 Chrome 可执行文件。
import { createServer } from 'vite'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'

const temp = mkdtempSync(join(tmpdir(), '8bitgo-title-browser-'))
const chromePath = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
let stage = 1
let finish
const result = new Promise((resolve) => { finish = resolve })
const vite = await createServer({
  configFile: false,
  cacheDir: join(temp, 'vite'),
  resolve: { alias: { '@': resolve('src') } },
  oxc: { jsx: { runtime: 'automatic' } },
  define: { 'import.meta.env.VITE_API_URL': JSON.stringify('same-origin') },
  server: { host: '127.0.0.1', port: 0, strictPort: true, hmr: false },
  plugins: [{
    name: 'game-title-browser-fixture',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = new URL(req.url || '/', 'http://localhost').pathname
        if (path === '/__titles_test') {
          res.setHeader('Content-Type', 'text/html')
          res.end('<!doctype html><html><body><div id="root"></div><script type="module" src="/scripts/fixtures/game-title-browser.tsx"></script></body></html>')
        } else if (path === '/api/me/titles') {
          res.setHeader('Content-Type', 'application/json')
          const titles = stage <= 3 ? [{ gameSlug: 'mario', title: 'Mario', titleZh: '超级玛丽', place: stage }] : []
          res.end(JSON.stringify({ titles }))
        } else if (path === '/api/scores/titles/batch') {
          res.setHeader('Content-Type', 'application/json')
          const titles = stage <= 3 ? { u_test: [{ gameSlug: 'mario', title: 'Mario', titleZh: '超级玛丽', place: stage }] } : {}
          res.end(JSON.stringify({ titles }))
        } else if (path === '/__titles_step' && req.method === 'POST') {
          stage++
          res.end('ok')
        } else if (path === '/__titles_result' && req.method === 'POST') {
          let body = ''
          req.on('data', (part) => { body += part })
          req.on('end', () => { res.end('ok'); finish(JSON.parse(body)) })
        } else next()
      })
    },
  }],
})
let chrome
let timer
let stderr = ''
try {
  await vite.listen()
  const address = vite.httpServer.address()
  chrome = spawn(chromePath, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--disable-background-networking',
    '--user-data-dir=' + join(temp, 'chrome'), 'http://127.0.0.1:' + address.port + '/__titles_test',
  ], { stdio: ['ignore', 'ignore', 'pipe'] })
  chrome.stderr.on('data', (part) => { stderr = (stderr + part).slice(-3000) })
  const outcome = await Promise.race([
    result,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('浏览器测试超时：' + stderr)), 30_000)
      chrome.once('error', reject)
      chrome.once('exit', (code) => reject(new Error('浏览器提前退出 ' + code + '：' + stderr)))
    }),
  ])
  assert.equal(outcome.ok, true, outcome.error)
  console.log('✓ 真实浏览器中称号从第一、第二、第三名更新至撤销通过')
} finally {
  clearTimeout(timer)
  if (chrome && chrome.exitCode === null) {
    chrome.kill()
    await new Promise((resolve) => {
      const deadline = setTimeout(() => { chrome.kill('SIGKILL'); resolve() }, 3000)
      chrome.once('exit', () => { clearTimeout(deadline); resolve() })
    })
  }
  await vite.close()
  rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
