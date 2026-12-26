#!/usr/bin/env node
/**
 * 用两份真实浏览器核心验证画面、手柄和跨核心读档。
 * 运行 node scripts/test-fbneo-netplay-browser.mjs /path/to/合法街机包.zip
 * 需要 Chrome、Node 22 和已安装的前后端依赖。可选 TURN_URL / TURN_USER / TURN_PASSWORD。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const root = fileURLToPath(new URL('..', import.meta.url))
const coreVersion = asset => createHash('sha256')
  .update(readFileSync(join(root, 'public/emulatorjs/cores', asset))).digest('hex').slice(0, 16)
const rom = process.argv[2] && resolve(process.argv[2])
if (!rom) throw new Error('请提供用于测试的街机 ZIP 文件路径')
const require = createRequire(join(root, 'server/package.json'))
const express = require('express')
const { attachNetplay } = await import('../server/src/netplay.js')
const software = buildSync({
  entryPoints: [join(root, 'src/emulator/softwareWebgl.ts')],
  bundle: true, write: false, format: 'iife', globalName: 'SoftwareWebgl', platform: 'browser',
}).outputFiles[0].text
const app = express()
app.use('/emulatorjs', express.static(join(root, 'public/emulatorjs')))
app.get('/software.js', (_, res) => res.type('js').send(software))
const romName = basename(rom)
app.get('/game/:name', (_, res) => res.sendFile(rom))
const ice = process.env.TURN_URL ? [{ urls: process.env.TURN_URL,
  username: process.env.TURN_USER || '', credential: process.env.TURN_PASSWORD || '' }] : []
app.get('/test', (req, res) => {
  const js = req.query.core === 'js'
  const legacy = js || process.env.WASM_LEGACY === '1'
  const asset = js ? 'fbneo-js-legacy-wasm.data' : legacy ? 'fbneo-legacy-wasm.data' : 'fbneo-wasm.data'
  const version = coreVersion(asset)
  // 两端共用真实引擎和站点的软件画面适配，只有核心与 WebGL 能力不同。
  res.type('html').send(`<!doctype html><html><head>
<style>html,body,#game{width:100%;height:100%;margin:0;background:#000}</style>
<script>
const softwareCore=${js};
if(softwareCore){
  window.WebAssembly=undefined;window.WebGLRenderingContext=undefined;window.WebGL2RenderingContext=undefined;
  const native=HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext=function(type,...args){
    return /^(webgl|experimental-webgl)/.test(type)?null:native.call(this,type,...args)
  };
}
let emulator;
Object.defineProperty(window,'EJS_emulator',{configurable:true,get(){return emulator},set(e){
  emulator=e;
  const start=e.startGame;
  e.startGame=function(...args){
    const mod=e.Module, call=mod?.callMain;
    if(call) mod.callMain=function(a){return call.call(mod,['-v',...a])};
    return start.apply(this,args)
  }
}});
</script><script src="/software.js"></script>
<script>
if(softwareCore) SoftwareWebgl.installSoftwareWebgl(window,undefined,true,true);
Object.assign(window,{EJS_player:'#game',EJS_core:'fbneo',EJS_gameUrl:${JSON.stringify('/game/' + encodeURIComponent(romName))},
EJS_gameName:${JSON.stringify(romName)},EJS_pathtodata:'/emulatorjs/',EJS_gameID:123,
EJS_netplayServer:location.origin+'/netplay',EJS_netplayICEServers:${JSON.stringify(ice)},
EJS_startOnLoaded:true,EJS_forceLegacyCores:${legacy},EJS_threads:false,EJS_dontExtractRom:true,
EJS_defaultOptions:${legacy ? '{}' : '{webgl2Enabled:"enabled"}'},
EJS_cacheConfig:{enabled:false},EJS_FORCE_DEBUG_LOG:false,
EJS_paths:{'${legacy ? 'fbneo-legacy-wasm.data' : 'fbneo-wasm.data'}':'/emulatorjs/cores/${asset}?v=${version}.range1',
'fbneo.json':'/emulatorjs/cores/metadata/fbneo.json'},EJS_onGameStart(){window.started=true}});
</script></head><body><div id="game"></div><script src="/socket.io/socket.io.js"></script>
<script src="/emulatorjs/loader.js"></script></body></html>`)
})
const server = createServer(app)
const io = attachNetplay(server, app, ['*'], {
  resolveGamePolicy: async () => ({ gameId: 123, gameSlug: 'test', maxPlayers: 2, adult: false }),
})
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(fn, label, ms = 60000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const value = await fn()
    if (value) return value
    await sleep(250)
  }
  throw new Error(`${label} 超时`)
}
let chrome
const profile = mkdtempSync(join(tmpdir(), '8bg-fbneo-netplay-'))
try {
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const origin = 'http://127.0.0.1:' + server.address().port
  const binary = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  chrome = spawn(binary, ['--headless=new','--no-first-run','--no-default-browser-check',
    '--remote-debugging-port=0','--user-data-dir='+profile,'--enable-unsafe-swiftshader',
    '--use-angle=swiftshader','--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling','--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows','about:blank'])
  const devtools = await new Promise((resolve, reject) => {
    let output = ''
    chrome.on('error', reject)
    chrome.on('exit', code => reject(new Error('Chrome 已退出 ' + code)))
    chrome.stderr.on('data', data => {
      output += data
      const match = output.match(/DevTools listening on ws:\/\/([^/]+)\//)
      if (match) resolve('http://' + match[1])
    })
  })
  async function page(core) {
    const target = await (await fetch(devtools+'/json/new?about:blank', { method: 'PUT' })).json()
    const ws = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j })
    let seq = 0
    const pending = new Map(), logs = []
    ws.onmessage = ({ data }) => {
      const message = JSON.parse(data)
      if (message.id) {
        const p = pending.get(message.id)
        if (!p) return
        pending.delete(message.id)
        if (message.error) p.reject(message.error)
        else p.resolve(message.result)
      } else if (message.method === 'Runtime.consoleAPICalled') {
        logs.push(message.params.args.map(a => a.value ?? a.description).join(' '))
      }
    }
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++seq
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
    const evaluate = async expression => {
      const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || '页面执行失败')
      return result.result.value
    }
    await send('Runtime.enable')
    await send('Page.enable')
    await send('Emulation.setFocusEmulationEnabled', { enabled: true })
    await send('Page.navigate', { url: origin+'/test?core='+core })
    try {
      await until(() => evaluate('!!window.started'), core+' 启动', Number(process.env.BOOT_TIMEOUT_MS || 120000))
      const expected = core === 'js' || process.env.WASM_LEGACY === '1' ? 'fbneo-legacy-wasm.data' : 'fbneo-wasm.data'
      assert.ok(logs.some(line => line.includes('[EJS Core] Downloading core: '+expected)),
        '引擎选择的核心变体与测试预期不同')
    } catch (error) {
      throw new Error(core+' 启动失败：'+logs.slice(-12).join('\n'), { cause: error })
    }
    return { evaluate, logs, send, close: async () => {
      ws.close()
      await fetch(devtools+'/json/close/'+target.id).catch(() => {})
    } }
  }
  for (const [hostCore, guestCore] of [['js','wasm'],['wasm','js'],['js','js']]) {
    const host = await page(hostCore), guest = await page(guestCore)
    try {
      await host.evaluate(`(()=>{
        const g=EJS_emulator.gameManager, original=g.functions.simulateInput;
        window.received=[];
        g.functions.simulateInput=(...args)=>{received.push(args);return original(...args)};
        const n=EJS_emulator.netplay;n.name='Host';n.openRoom('test',2,'')
      })()`)
      const room = await until(() => host.evaluate('EJS_emulator.isNetplay && EJS_emulator.netplay.extra.sessionid'), '开房')
      await guest.evaluate(`(()=>{let n=EJS_emulator.netplay;n.name='Guest';n.joinRoom(${JSON.stringify(room)},'test',2,null)})()`)
      const media = () => guest.evaluate(`(async()=>{
        let n=EJS_emulator.netplay,p=Object.values(n.peerConnections)[0];
        if(!p?.pc || p.dataChannel?.readyState!=='open' || !n.video || n.video.readyState<2) return null;
        let stats=[...(await p.pc.getStats()).values()];
        return stats.find(s=>s.type==='inbound-rtp' && s.kind==='video' && s.framesDecoded>0)?.framesDecoded || null
      })()`)
      const first = await until(media, '视频和手柄通道', 90000)
      await guest.evaluate(`(()=>{let g=EJS_emulator.gameManager;g.simulateInput(0,3,1);setTimeout(()=>g.simulateInput(0,3,0),250)})()`)
      await until(() => host.evaluate('received.some(a=>a[0]===1&&a[1]===3&&a[2]===0)'), '松开手柄')
      assert.ok(await host.evaluate('received.some(a=>a[0]===1&&a[1]===3&&a[2]===1)'), '按下手柄未到达')
      await sleep(Number(process.env.SOAK_MS || 3000))
      const previous = await host.evaluate('received.length')
      await guest.evaluate(`(()=>{let g=EJS_emulator.gameManager;g.simulateInput(0,7,1);setTimeout(()=>g.simulateInput(0,7,0),250)})()`)
      await until(() => host.evaluate(`received.slice(${previous}).some(a=>a[0]===1&&a[1]===7&&a[2]===0)`), '持续联机后的手柄')
      assert.ok(await host.evaluate(`received.slice(${previous}).some(a=>a[0]===1&&a[1]===7&&a[2]===1)`), '持续联机后的按下未到达')
      const later = await media()
      assert.ok(later > first, '视频帧没有继续增加')
      console.log(`通过 ${hostCore} 房主 / ${guestCore} 访客，解码帧 ${first} → ${later}，手柄按下与松开已到达`)
    } finally {
      await host.evaluate('EJS_emulator.netplay.leaveRoom()').catch(() => {})
      await guest.evaluate('EJS_emulator.netplay.leaveRoom()').catch(() => {})
      await host.close()
      await guest.close()
    }
  }
  const js = await page('js'), wasm = await page('wasm')
  try {
    // 两边先各自运行，再交叉读取。提交任务返回值只代表排队成功，必须等核心读档日志。
    for (const [source, target, label] of [[js, wasm, 'js-to-wasm'], [wasm, js, 'wasm-to-js']]) {
      const encoded = await source.evaluate(`(()=>{
        const state=EJS_emulator.gameManager.getState();
        let s='';for(let i=0;i<state.length;i+=8192) s+=String.fromCharCode(...state.subarray(i,i+8192));
        return btoa(s)
      })()`)
      assert.ok(encoded.length > 100, '核心没有生成存档')
      await target.evaluate(`(()=>{
        const g=EJS_emulator.gameManager, s=atob(${JSON.stringify(encoded)});
        g.FS.writeFile('/${label}.state',Uint8Array.from(s,c=>c.charCodeAt(0)));
        if(g.functions.loadState('/${label}.state',1)!==1) throw Error('读档任务未提交')
      })()`)
      await until(() => target.logs.some(line => line.includes('[State]') && line.includes('Loading state') && line.includes(label)),
        label+' 核心读取')
      await sleep(500)
      assert.ok(!target.logs.some(line => line.includes('Failed to load state') && line.includes(label)), '核心拒绝存档')
      console.log(`通过 ${label} 双核心存档读取`)
    }
  } finally {
    await js.close()
    await wasm.close()
  }
} finally {
  chrome?.kill()
  io.close()
  server.close()
  // Chrome 退出后再删除其临时目录，避免渲染进程仍在写入。
  if (chrome && chrome.exitCode === null && chrome.signalCode === null) {
    await Promise.race([new Promise(r => chrome.once('exit', r)), sleep(5000)])
  }
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch {}
}
