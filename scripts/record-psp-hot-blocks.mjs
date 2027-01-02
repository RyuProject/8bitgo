#!/usr/bin/env node
/*
  录制 PSP 开局读盘顺序，写进 src/data/pspHotBlocks.ts。要本机 Chrome；镜像按需从线上读，不整盘下载。

    node scripts/record-psp-hot-blocks.mjs --key roms/psp/patapon.en.chd [--secs 60] [--cache <盘块缓存目录>]

  上架新 PSP 游戏或替换镜像后跑一次。录的是核心真正要的盘块（读盘代理收到的正式请求），不含投机预读。
  按键只会反复按确认 / 取消 / 开始，走到哪算哪；玩家走别的路线时代理会自己放弃剩下的清单。
*/
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = Object.fromEntries(process.argv.slice(2).join(' ').split('--').filter(Boolean).map(item => { const [key, ...rest] = item.trim().split(' '); return [key, rest.join(' ')] }))
if (!args.key) throw new Error('缺少 --key roms/psp/<镜像>')
const root = fileURLToPath(new URL('..', import.meta.url))
const generation = /PPSSPP_RUNTIME_GENERATION = '(v\d+)'/.exec(readFileSync(join(root, 'src/emulator/paths.ts'), 'utf8'))[1]
const runtime = join(root, 'public/ppsspp/v0dbfaca', generation)
const origin = args.origin || 'https://cn-assets.8bitgo.com'
const BLOCK = 2 * 1024 * 1024
const MAX_BLOCKS = 48
const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

// 与线上一样按 ROM 语言设系统语言，否则只支持英文的游戏会在录制途中卡住
const language = { ja: 0, en: 1, fr: 2, es: 3, de: 4, it: 5, 'zh-Hant': 10, 'zh-Hans': 11 }[args.key.split('.').at(-2)] ?? -1

const probe = await fetch(`${origin}/${args.key}`, { headers: { Range: 'bytes=0-0' } })
await probe.arrayBuffer()
if (probe.status !== 206) throw new Error(`镜像探测 HTTP ${probe.status}`)
const total = Number(probe.headers.get('content-range').split('/')[1])
const etag = probe.headers.get('etag')
const romv = etag.replace(/^W\//, '').replaceAll('"', '')
const source = `${origin}/${args.key}?romv=${encodeURIComponent(romv)}`

const cacheDir = args.cache && join(args.cache, romv)
if (cacheDir) mkdirSync(cacheDir, { recursive: true })
const blocks = new Map()
const fetchBlock = index => {
  if (!blocks.has(index)) blocks.set(index, (async () => {
    const file = cacheDir && join(cacheDir, String(index))
    if (file && existsSync(file)) return readFileSync(file)
    const start = index * BLOCK, end = Math.min(total, start + BLOCK) - 1
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const response = await fetch(source, { headers: { Range: `bytes=${start}-${end}` }, signal: AbortSignal.timeout(40_000) })
        const bytes = Buffer.from(await response.arrayBuffer())
        if (response.status === 206 && bytes.length === end - start + 1) {
          if (file) { writeFileSync(`${file}.${process.pid}`, bytes); renameSync(`${file}.${process.pid}`, file) }
          return bytes
        }
      } catch { /* 下面重试 */ }
    }
    throw new Error(`盘块 ${index} 下载失败`)
  })())
  return blocks.get(index)
}

// 让代理把每个正式请求报回来；脚本变了，桥里的 SHA-256 也要跟着换。
const original = readFileSync(join(runtime, 'range-prefetch-worker.js'), 'utf8')
const traced = original.replace('function noteHotDemand(job, network) {\n', "function noteHotDemand(job, network) {\n  void fetch(location.origin + '/trace/' + job.start)\n")
if (traced === original) throw new Error('读盘代理结构变了，找不到录制锚点')
// 核心线程自己顺序预读到的块不会再向代理要，会漏录；录制时关掉预读。
const core = readFileSync(join(runtime, 'PPSSPPSDL.js'), 'utf8')
const quiet = core.replace('const readAheadPolicy = () => {\n', 'const readAheadPolicy = () => {\n    return { depth: 0, concurrency: 0, cacheBytes: 0 }\n')
if (quiet === core) throw new Error('核心预读层结构变了，找不到关闭锚点')
const host = readFileSync(join(runtime, 'host.js'), 'utf8').replace(sha256(original), sha256(traced)).replace(sha256(core), sha256(quiet))
  .replace(/script\.integrity = '[^']*'/, "script.integrity = ''")
const page = `<!doctype html><body style="margin:0"><iframe id=f allow="cross-origin-isolated; autoplay" style="border:0;width:960px;height:544px" src="/runtime/index.html?embed=1"></iframe><script>
window.R={boot:0,error:null,fonts:0};const f=document.getElementById('f');
setInterval(()=>{const F=f.contentWindow?.FS;if(!F?.open||F.__traced)return;const open=F.open;F.__traced=1;F.open=function(p,...a){if(typeof p==='string'&&p.includes('/flash0/font/'))R.fonts=1;return open.call(this,p,...a)}},5);
addEventListener('message',({data:m})=>{if(m?.source!=='8bitgo-ppsspp-bridge')return;
 if(m.type==='host-ready')f.contentWindow.postMessage({source:'8bitgo-ppsspp-bridge',version:1,type:'mount-remote',requestId:1,stateId:'record',language:${JSON.stringify(language)},remote:{url:location.origin+'/disc?romv=${encodeURIComponent(romv)}',name:${JSON.stringify(args.key.split('/').pop())},size:${total}}},location.origin);
 if(m.type==='response'){if(m.ok){R.boot=1;fetch('/trace/boot')}else R.error=m.error}
 if(m.type==='runtime-error')R.error=m.error})</script>`
const trace = []
let boot = 0
const types = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm' }
const server = createServer(async (request, response) => {
  response.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
  response.setHeader('Cross-Origin-Embedder-Policy', 'require-corp')
  const path = new URL(request.url, 'http://x').pathname
  try {
    if (path === '/') return response.setHeader('Content-Type', 'text/html').end(page)
    if (path.startsWith('/trace/')) {
      const value = path.slice(7)
      if (value === 'boot') boot ||= trace.length
      else if (!trace.includes(Number(value) / BLOCK)) trace.push(Number(value) / BLOCK)
      return response.end()
    }
    if (path === '/disc') {
      const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range || '') || []
      if (!from) return response.writeHead(416).end()
      const start = Number(from), end = Math.min(Number(to), total - 1)
      const parts = []
      for (let index = Math.floor(start / BLOCK); index <= Math.floor(end / BLOCK); index++) {
        parts.push((await fetchBlock(index)).subarray(Math.max(0, start - index * BLOCK), end + 1 - index * BLOCK))
      }
      response.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${total}`, 'Content-Length': end - start + 1, ETag: etag, 'Cache-Control': 'no-store' })
      return response.end(Buffer.concat(parts))
    }
    const name = path.replace('/runtime/', '')
    if (!/^[\w.-]+$/.test(name)) return response.writeHead(404).end()
    response.setHeader('Content-Type', types[extname(name)] || 'application/octet-stream')
    if (name === 'host.js') return response.end(host)
    if (name === 'range-prefetch-worker.js') return response.end(traced)
    if (name === 'PPSSPPSDL.js') return response.end(quiet)
    if (name === 'index.html') return response.end(readFileSync(join(runtime, name), 'utf8').replace(/ integrity="[^"]*"/g, ''))
    response.end(readFileSync(join(runtime, name)))
  } catch { if (!response.headersSent) response.writeHead(404); response.end() }
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const profile = mkdtempSync(join(tmpdir(), 'psp-record-'))
const child = spawn(chrome, ['--headless=new', '--use-angle=metal', '--enable-gpu', '--autoplay-policy=no-user-gesture-required', '--mute-audio', '--no-first-run',
  '--disable-background-networking', '--disable-extensions', '--disable-sync', '--window-size=980,640', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
  `http://127.0.0.1:${server.address().port}/`], { stdio: ['ignore', 'ignore', 'pipe'] })
try {
  let log = ''
  const browserUrl = await new Promise((resolve, reject) => {
    child.stderr.on('data', chunk => { log += chunk; const hit = /ws:\/\/\S+/.exec(log); if (hit) resolve(hit[0]) })
    setTimeout(() => reject(new Error('Chrome 没有启动')), 15_000)
  })
  let target
  for (let i = 0; i < 40 && !target; i++) { await sleep(150); target = (await (await fetch(`http://${new URL(browserUrl).host}/json`)).json()).find(item => item.type === 'page') }
  const socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise(resolve => { socket.onopen = resolve })
  const pending = new Map()
  let id = 0
  socket.onmessage = ({ data }) => { const message = JSON.parse(data); pending.get(message.id)?.(message.result); pending.delete(message.id) }
  const send = (method, params = {}) => new Promise(resolve => { pending.set(++id, resolve); socket.send(JSON.stringify({ id, method, params })) })
  const evaluate = async expression => (await send('Runtime.evaluate', { expression, returnByValue: true }))?.result?.value
  const deadline = Date.now() + 120_000
  while (!(await evaluate('R.boot||R.error||0')) && Date.now() < deadline) await sleep(200)
  const error = await evaluate('R.error')
  if (error || !(await evaluate('R.boot'))) throw new Error(`没有开机：${error || '超时'}`)
  await evaluate("f.contentDocument.getElementById('canvas').focus()")
  const keys = [[' ', 'Space', 32], ['x', 'KeyX', 88], ['z', 'KeyZ', 90], ['x', 'KeyX', 88]]
  const end = Date.now() + Number(args.secs || 60) * 1000
  for (let turn = 0; Date.now() < end && trace.length < MAX_BLOCKS; turn++) {
    const [key, code, windowsVirtualKeyCode] = keys[turn % keys.length]
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode }); await sleep(120)
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode }); await sleep(880)
  }
  const list = trace.slice(0, MAX_BLOCKS)
  const shot = args.shot && await send('Page.captureScreenshot', { format: 'jpeg', quality: 50 })
  if (shot) writeFileSync(args.shot, Buffer.from(shot.data, 'base64'))
  const line = `  '${romv}': [${Math.max(1, boot)}, [${list.join(', ')}]${await evaluate('R.fonts') ? ", 'fonts'" : ''}], // ${args.key.split('/').pop()}\n`
  const file = join(root, 'src/data/pspHotBlocks.ts')
  const text = readFileSync(file, 'utf8')
  const kept = text.split('\n').filter(item => !item.includes(`'${romv}'`) && !item.endsWith(`// ${args.key.split('/').pop()}`)).join('\n')
  writeFileSync(file, kept.replace('  // END RECORDED\n', `${line}  // END RECORDED\n`))
  console.log(args.key, 'boot', boot, 'blocks', list.length, list.join(','))
} finally {
  child.kill()
  server.close()
  server.closeAllConnections()
  await sleep(400)
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
process.exit(0)
