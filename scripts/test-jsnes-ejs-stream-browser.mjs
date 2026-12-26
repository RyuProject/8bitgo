#!/usr/bin/env node
/**
 * 两个真实浏览器页面分别运行 jsnes 和 EmulatorJS，验证双向串流与手柄。
 * 测试卡带在内存中生成，只包含画面变色和手柄读取程序。
 * 需要 Chrome、Node 22、前后端依赖。可用 CHROME_BIN 指定浏览器。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { attachNetplay } from '../server/src/netplay.js'
import { attachJsnesNetplay } from '../server/src/jsnes-netplay.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const require = createRequire(join(root, 'server/package.json'))
const express = require('express')
const app = express()
const ice = process.env.TURN_URL ? [{ urls: process.env.TURN_URL,
  username: process.env.TURN_USER || '', credential: process.env.TURN_PASSWORD || '' }] : []
app.get('/api/netplay/ice', (_, res) => res.json({ iceServers: ice.length ? ice : [], hasTurn: !!ice.length, expiry: 0 }))
const corePaths = Object.fromEntries(['fceumm-wasm.data','fceumm-legacy-wasm.data'].map(name => {
  const hash = createHash('sha256').update(readFileSync(join(root, 'public/emulatorjs/cores', name))).digest('hex').slice(0, 16)
  return [name, '/emulatorjs/cores/' + name + '?v=' + hash + '.range1']
}))
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(fn, label, ms = 60000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const value = await fn()
    if (value) return value
    await sleep(200)
  }
  throw new Error(label + ' 超时')
}

// NROM 卡带：每次垂直消隐读取一号、二号手柄，按 A 时改变背景色。
const prg = Buffer.alloc(16384, 0xea)
const code = [
  0x78, 0xd8, 0xa2, 0xff, 0x9a, 0xa9, 0x00, 0x8d, 0x00, 0x20, 0x8d, 0x01, 0x20,
  // 开启方波音频，便于确认收到的音轨确实含有声音。
  0xa9, 0x01, 0x8d, 0x15, 0x40, 0xa9, 0xbf, 0x8d, 0x00, 0x40,
  0xa9, 0xfd, 0x8d, 0x02, 0x40, 0xa9, 0x08, 0x8d, 0x03, 0x40,
  // 等待 vblank，然后读取手柄
  0xea, 0xea, 0xea,
  0x2c, 0x02, 0x20, 0x10, 0xfb,
  0xa9, 0x01, 0x8d, 0x16, 0x40, 0xa9, 0x00, 0x8d, 0x16, 0x40,
  0xad, 0x16, 0x40, 0x29, 0x01, 0x85, 0x00,
  0xad, 0x17, 0x40, 0x29, 0x01, 0x05, 0x00, 0x85, 0x00,
  0xa9, 0x3f, 0x8d, 0x06, 0x20, 0xa9, 0x00, 0x8d, 0x06, 0x20,
  0xa5, 0x00, 0xf0, 0x04, 0xa9, 0x16, 0xd0, 0x02, 0xa9, 0x0f,
  0x8d, 0x07, 0x20, 0xa9, 0x08, 0x8d, 0x01, 0x20, 0x4c, 0x23, 0x80,
]
Buffer.from(code).copy(prg)
prg.writeUInt16LE(0x8023, 0x3ffa)
prg.writeUInt16LE(0x8000, 0x3ffc)
prg.writeUInt16LE(0x8023, 0x3ffe)
const rom = Buffer.concat([Buffer.from([0x4e,0x45,0x53,0x1a,1,1,0,0,0,0,0,0,0,0,0,0]), prg, Buffer.alloc(8192)])
app.get('/test.nes', (_, res) => res.type('application/octet-stream').send(rom))
app.use('/emulatorjs', express.static(join(root, 'public/emulatorjs')))
const bundle = buildSync({
  stdin: {
    contents: `
      import { mount } from './src/emulator/adapters/jsnes'
      import { Controller } from 'jsnes'
      import { loadLocale } from './src/locales'
      import { getLang } from './src/services/lang'
      const NativePeer = window.RTCPeerConnection
      window.peers = []
      window.RTCPeerConnection = class extends NativePeer {
        constructor(...args) {
          super(...args)
          const entry = { pc:this, channels:[] }
          window.peers.push(entry)
          this.addEventListener('datachannel', e => entry.channels.push(e.channel))
        }
        createDataChannel(...args) {
          const channel = super.createDataChannel(...args)
          window.peers.find(p=>p.pc===this).channels.push(channel)
          return channel
        }
      }
      window.received = []
      for (const method of ['buttonDown','buttonUp']) {
        const original = Controller.prototype[method]
        Controller.prototype[method] = function(...args) {
          window.received.push([method,...args])
          return original.apply(this,args)
        }
      }
      window.mountJsnes = async () => {
        await loadLocale(getLang())
        window.handle = mount(document.querySelector('#game'), {
          platform:'nes', game:'/test.nes', gameName:'test',
          onReady(){window.started=true}, onError(...args){window.error=String(args)},
          onUnsupported(...args){window.error=String(args)}
        })
      }
    `,
    resolveDir: root, loader: 'ts',
  },
  bundle: true, write: false, format: 'iife', platform: 'browser',
  alias: { '@': join(root, 'src') },
  logOverride: { 'empty-import-meta': 'silent' },
  define: { 'import.meta.env': JSON.stringify({ VITE_NETPLAY_URL: '/netplay', VITE_NETPLAY_ICE: JSON.stringify(ice) }) },
}).outputFiles[0].text
app.get('/jsnes.js', (_, res) => res.type('js').send(bundle))
const audioBundle = buildSync({
  stdin: { contents: `
    import { installAudioTap } from './src/emulator/audioTap'
    import { installEjsStreamAudio } from './src/emulator/ejsStreamAudio'
    const tap = installAudioTap(window)
    window.installStreamAudio = () => installEjsStreamAudio(EJS_emulator.netplay, tap)
  `, resolveDir: root, loader: 'ts' },
  bundle: true, write: false, format: 'iife', platform: 'browser',
}).outputFiles[0].text
app.get('/audio.js', (_, res) => res.type('js').send(audioBundle))
app.get('/test', (req, res) => {
  const jsnes = req.query.core === 'jsnes'
  res.type('html').send(`<!doctype html><html><head><style>
    html,body,#game{width:100%;height:100%;margin:0;background:#000}
    </style></head><body><div id="game"></div>` + (jsnes
    ? '<script>window.WebAssembly=undefined;window.WebGLRenderingContext=undefined;window.WebGL2RenderingContext=undefined</script><script src="/jsnes.js"></script><script>mountJsnes()</script>'
    : `<script>
      window.peers=[];
      const NativePeer=window.RTCPeerConnection;
      window.RTCPeerConnection=class extends NativePeer {
        constructor(...a){super(...a);let p={pc:this,channels:[]};peers.push(p);
          this.addEventListener('datachannel',e=>p.channels.push(e.channel))}
        setRemoteDescription(...a){return super.setRemoteDescription(...a).catch(e=>{console.error('remote SDP',String(e));throw e})}
        setLocalDescription(...a){return super.setLocalDescription(...a).catch(e=>{console.error('local SDP',String(e));throw e})}
        createDataChannel(...a){let c=super.createDataChannel(...a);peers.find(p=>p.pc===this).channels.push(c);return c}
      };
      </script><script src="/audio.js"></script><script src="/socket.io/socket.io.js"></script><script>
      Object.assign(window,{EJS_player:'#game',EJS_core:'fceumm',EJS_gameUrl:'/test.nes',
      EJS_gameName:'test',EJS_pathtodata:'/emulatorjs/',EJS_gameID:123,
      EJS_netplayServer:location.origin+'/netplay',EJS_netplayICEServers:${JSON.stringify(ice)},
      EJS_language:'en-US',EJS_paths:${JSON.stringify(corePaths)},
      EJS_startOnLoaded:true,EJS_threads:false,EJS_cacheConfig:{enabled:false},
      EJS_onGameStart(){window.installStreamAudio();window.started=true}});
      </script><script src="/emulatorjs/loader.js"></script>`) + '</body></html>')
})
const server = createServer(app)
const io = attachNetplay(server, app, ['*'], {
  resolveGamePolicy: async () => ({ gameId: 123, gameSlug: 'test', maxPlayers: 2, adult: false }),
})
attachJsnesNetplay(server, ['*'])
if (process.env.TEST_SIGNAL_LOG) io.of('/netplay').on('connection', s => {
  s.on('webrtc-signal', d => console.log('信令', Object.keys(d).filter(k=>k!=='target').join(',')))
})
const profile = mkdtempSync(join(tmpdir(), '8bg-jsnes-stream-'))
let chrome
try {
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const origin = 'http://127.0.0.1:' + server.address().port
  chrome = spawn(process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
    '--headless=new','--no-first-run','--no-default-browser-check','--remote-debugging-port=0',
    '--user-data-dir='+profile,'--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling','--disable-renderer-backgrounding',
    '--allow-loopback-in-peer-connection','--force-webrtc-ip-handling-policy=default',
    '--disable-features=WebRtcHideLocalIpsWithMdns',
    '--disable-backgrounding-occluded-windows','about:blank',
  ])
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
      const m = JSON.parse(data)
      if (m.id) {
        const p = pending.get(m.id)
        if (!p) return
        pending.delete(m.id)
        if (m.error) p.reject(m.error)
        else p.resolve(m.result)
      } else if (m.method === 'Runtime.consoleAPICalled') {
        logs.push(m.params.args.map(a => a.value ?? a.description).join(' '))
      } else if (m.method === 'Runtime.exceptionThrown') {
        logs.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text)
      }
    }
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++seq
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
    const evaluate = async expression => {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || '页面执行失败')
      return r.result.value
    }
    await send('Runtime.enable')
    await send('Page.enable')
    await send('Emulation.setFocusEmulationEnabled', { enabled: true })
    await send('Page.navigate', { url: origin+'/test?core='+core })
    try { await until(() => evaluate('!!window.started'), core+' 启动', 90000) }
    catch (error) { throw new Error(core+' 启动失败 '+JSON.stringify(await evaluate('({error:window.error, mounted:typeof window.mountJsnes})').catch(()=>null))+' '+logs.slice(-12).join('\n'), { cause: error }) }
    return { evaluate, logs, close: async () => {
      ws.close()
      await fetch(devtools+'/json/close/'+target.id).catch(() => {})
    } }
  }
  const session = (mode, roomId) => JSON.stringify({
    gameId:123, gameSlug:'test', roomName:'test', playerName: mode, maxPlayers:2, mode, roomId,
  })
  for (const [hostCore, guestCore] of process.env.TEST_HYBRID_ONLY ? [] : [['jsnes','ejs'],['ejs','jsnes']]) {
    const host = await page(hostCore), guest = await page(guestCore)
    try {
      let room
      if (hostCore === 'jsnes') {
        await host.evaluate(`window.handle.openNetplay({... ${session('host')},onRoom(id){window.room=id},onConnectionFailed(e){window.error=e}})`)
        room = await until(() => host.evaluate('window.room'), 'jsnes 开房')
      } else {
        await host.evaluate(`(()=>{let n=EJS_emulator.netplay;n.name='Host';n.openRoom('test',2,'')})()`)
        room = await until(() => host.evaluate('EJS_emulator.isNetplay && EJS_emulator.netplay.extra.sessionid'), 'EJS 开房')
        await host.evaluate(`(()=>{let g=EJS_emulator.gameManager,f=g.functions.simulateInput;window.received=[];g.functions.simulateInput=(...a)=>{received.push(a);return f(...a)}})()`)
      }
      if (guestCore === 'jsnes') {
        await guest.evaluate(`window.handle.openNetplay({... ${session('join', room)},onConnectionFailed(e){window.error=e}})`)
        await until(() => guest.evaluate('document.querySelector("video")?.readyState >= 2'), 'jsnes 接收视频')
      } else {
        await guest.evaluate(`(()=>{let n=EJS_emulator.netplay;n.name='Guest';n.joinRoom(${JSON.stringify(room)},'test',2,null)})()`)
        await until(() => guest.evaluate('EJS_emulator.netplay.video?.readyState >= 2'), 'EJS 接收视频')
        await until(() => guest.evaluate("Object.values(EJS_emulator.netplay.peerConnections).some(p=>p.dataChannel?.readyState==='open')"), 'EJS 手柄通道', 20000)
      }
      const media = guestCore === 'jsnes'
        ? '(()=>{let v=document.querySelector("video");return [v?.currentTime,v?.srcObject?.getVideoTracks().length,v?.srcObject?.getAudioTracks().length]})()'
        : '(()=>{let n=EJS_emulator.netplay,p=Object.values(n.peerConnections)[0];return [n.video?.currentTime,n.video?.srcObject?.getVideoTracks().length,p?.pc.getReceivers().filter(r=>r.track?.kind==="audio").length]})()'
      const first = await guest.evaluate(media)
      if (guestCore === 'jsnes') {
        await until(() => guest.evaluate("window.peers.some(p=>p.channels.some(c=>c.readyState==='open'))"), '访客手柄通道')
      }
      const pixel = `(()=>{
        const v=${guestCore === 'jsnes' ? 'document.querySelector("video")' : 'EJS_emulator.netplay.video'};
        if(!v || v.readyState<2) return null;
        const c=document.createElement('canvas');c.width=c.height=1;
        const ctx=c.getContext('2d');ctx.drawImage(v,0,0,1,1);
        return [...ctx.getImageData(0,0,1,1).data].slice(0,3).join(',');
      })()`
      const baseline = await guest.evaluate(pixel)
      if (guestCore === 'jsnes') {
        await guest.evaluate("handle.sendButton('a',true)")
      } else {
        await guest.evaluate('EJS_emulator.gameManager.simulateInput(0,8,1)')
      }
      await until(async () => {
        const color = await guest.evaluate(pixel)
        return color && color !== baseline
      }, '按键引起画面变化', 15000)
      if (guestCore === 'jsnes') await guest.evaluate("handle.sendButton('a',false)")
      else await guest.evaluate('EJS_emulator.gameManager.simulateInput(0,8,0)')
      if (hostCore === 'jsnes') {
        await until(() => host.evaluate("received.some(a=>a[0]==='buttonUp'&&a[1]===0)"), 'jsnes 收到松键', 12000)
        assert.ok(await host.evaluate("received.some(a=>a[0]==='buttonDown'&&a[1]===0)"))
      } else {
        await until(() => host.evaluate('received.some(a=>a[0]===1&&a[1]===8&&a[2]===0)'), 'EJS 收到松键')
        assert.ok(await host.evaluate('received.some(a=>a[0]===1&&a[1]===8&&a[2]===1)'))
      }
      await sleep(1500)
      const later = await guest.evaluate(media)
      assert.ok(later[0] > first[0], '视频时间没有前进')
      assert.ok(later[1] > 0, '没有视频轨道')
      assert.ok(later[2] > 0, '没有音频轨道')
      const energy = await guest.evaluate(`(async()=>{
        const stream = ${guestCore === 'jsnes' ? 'document.querySelector("video").srcObject' : 'EJS_emulator.netplay.video.srcObject'};
        const ctx = new AudioContext(); await ctx.resume();
        const source = ctx.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
        const analyser = ctx.createAnalyser(); source.connect(analyser);
        const samples = new Float32Array(analyser.fftSize);
        let peak = 0;
        for(let i=0;i<15;i++){
          await new Promise(r=>setTimeout(r,100)); analyser.getFloatTimeDomainData(samples);
          peak = Math.max(peak, ...samples.map(Math.abs));
        }
        source.disconnect(); await ctx.close(); return peak;
      })()`)
      assert.ok(energy > 0.001, '收到的音轨没有测试声音')
      console.log(`通过 ${hostCore} 房主 / ${guestCore} 访客，视频 ${first[0]} → ${later[0]}，按键按下与松开到达，音频轨道 ${later[2]}`)
    } catch (error) {
      console.error('房主状态', JSON.stringify(await host.evaluate("({received:window.received?.slice(-12), peers:window.peers?.slice(-2).map(p=>[p.pc.connectionState,p.channels.map(c=>c.readyState),p.pc.localDescription?.sdp.match(/^m=.*$/gm),p.pc.remoteDescription?.sdp.match(/^m=.*$/gm)])})").catch(()=>null)),
        '访客状态', JSON.stringify(await guest.evaluate("({peers:window.peers?.slice(-2).map(p=>[p.pc.connectionState,p.channels.map(c=>c.readyState),p.pc.localDescription?.sdp.match(/^m=.*$/gm),p.pc.remoteDescription?.sdp.match(/^m=.*$/gm)]),error:window.error})").catch(()=>null)),
        '房主日志', host.logs.slice(-12), '访客日志', guest.logs.slice(-12))
      throw error
    } finally {
      await host.evaluate(hostCore === 'jsnes' ? 'handle.closeNetplay()' : 'EJS_emulator.netplay.leaveRoom()').catch(() => {})
      await guest.evaluate(guestCore === 'jsnes' ? 'handle.closeNetplay()' : 'EJS_emulator.netplay.leaveRoom()').catch(() => {})
      await host.close()
      await guest.close()
    }
  }
  // 同一共用房间中，双方都是 jsnes 时应自动切到逐帧同步。
  const host = await page('jsnes'), guest = await page('jsnes')
  try {
    await host.evaluate(`handle.openNetplay({... ${session('host')},onRoom(id){window.room=id},onConnectionFailed(e){window.error=e}})`)
    const room = await until(() => host.evaluate('window.room'), '混合房开房')
    await guest.evaluate(`handle.openNetplay({... ${session('join', room)},onConnectionFailed(e){window.error=e}})`)
    const lockstep = "window.peers.some(p=>p.pc.connectionState==='connected'&&p.channels.some(c=>c.label==='input'&&c.readyState==='open'))"
    await until(() => host.evaluate(lockstep), '房主锁步通道', 60000)
    await until(() => guest.evaluate(lockstep), '访客锁步通道', 60000)
    await until(() => guest.evaluate("!document.querySelector('video') && window.peers.some(p=>p.channels.some(c=>c.label==='input'&&c.readyState==='open'))"), '访客切换锁步')
    await sleep(1500)
    const pixel = "(()=>{const c=document.querySelector('canvas');if(!c)return null;return [...c.getContext('2d').getImageData(c.width>>1,c.height>>1,1,1).data].slice(0,3).join(',')})()"
    const before = await guest.evaluate(pixel)
    await guest.evaluate("handle.sendButton('a',true)")
    await until(async () => { const p = await guest.evaluate(pixel); return p && p !== before }, '锁步按键改变画面')
    await guest.evaluate("handle.sendButton('a',false)")
    await until(async () => (await guest.evaluate(pixel)) === before, '锁步松键恢复画面')
    // 锁步通道中断时，共用房间仍保留，应恢复串流供访客继续操作。
    await guest.evaluate("window.peers.flatMap(p=>p.channels).find(c=>c.label==='input'&&c.readyState==='open').close()")
    await until(() => guest.evaluate('document.querySelector("video")?.readyState >= 2'), '锁步中断后恢复串流', 40000)
    const videoPixel = "(()=>{const v=document.querySelector('video');if(!v||v.readyState<2)return null;const c=document.createElement('canvas');c.width=c.height=1;const x=c.getContext('2d');x.drawImage(v,0,0,1,1);return [...x.getImageData(0,0,1,1).data].slice(0,3).join(',')})()"
    const videoBefore = await guest.evaluate(videoPixel)
    await guest.evaluate("handle.sendButton('a',true)")
    await until(async () => { const p = await guest.evaluate(videoPixel); return p && p !== videoBefore }, '恢复串流后按键改变画面', 15000)
    await guest.evaluate("handle.sendButton('a',false)")
    console.log('通过 jsnes / jsnes 自动锁步，按键与松键生效，通道中断后恢复串流')
  } catch (error) {
    console.error('锁步房主', JSON.stringify(await host.evaluate("({error:window.error,peers:window.peers.map(p=>[p.pc.connectionState,p.channels.map(c=>[c.label,c.readyState])])})").catch(()=>null)), host.logs.slice(-15))
    console.error('锁步访客', JSON.stringify(await guest.evaluate("({error:window.error,video:!!document.querySelector('video'),peers:window.peers.map(p=>[p.pc.connectionState,p.channels.map(c=>[c.label,c.readyState])])})").catch(()=>null)), guest.logs.slice(-15))
    throw error
  } finally {
    await host.evaluate('handle.closeNetplay()').catch(() => {})
    await guest.evaluate('handle.closeNetplay()').catch(() => {})
    await host.close()
    await guest.close()
  }
} finally {
  chrome?.kill()
  io.close()
  server.close()
  if (chrome && chrome.exitCode === null && chrome.signalCode === null) {
    await Promise.race([new Promise(r => chrome.once('exit', r)), sleep(5000)])
  }
  try { rmSync(profile, { recursive:true, force:true, maxRetries:5, retryDelay:200 }) } catch {}
}
