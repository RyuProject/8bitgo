/**
 * 用独立浏览器和自制 SWF 验证真实 Ruffle 的存档往返。需要 Chrome，设置 CHROME_BIN 可指定路径。
 * 所有数据只写到临时浏览器配置目录，测试结束后清理。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { build } from 'esbuild'
import { flashSaveBridgeOf } from '../shared/flash-save-games.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const chrome = process.env.CHROME_BIN || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome', '/usr/bin/chromium',
].find(existsSync)
if (!chrome) throw new Error('请通过 CHROME_BIN 指定 Chrome 路径')
const temp = mkdtempSync(join(tmpdir(), '8bitgo-flash-browser-'))
// 测试必须使用当前播放器固定的版本，升级后不能继续悄悄测旧核心。
const pathsSource = readFileSync(join(root, 'src/emulator/paths.ts'), 'utf8')
const ruffleVersion = pathsSource.match(/export const RUFFLE_VERSION = '([^']+)'/)?.[1]
if (!ruffleVersion) throw new Error('无法读取当前 Ruffle 版本')
const runtime = `/ruffle/v${ruffleVersion}/`
let server, browser, socket, otherSocket

try {
  const bundle = await build({
    entryPoints: [join(root, 'scripts/fixtures/flash-save/entry.ts')],
    bundle: true, platform: 'browser', format: 'esm', write: false,
    alias: { '@': join(root, 'src') },
    define: { 'import.meta.env': JSON.stringify({ DEV: true, PROD: false }) },
  })
  const routes = new Map([
    ['/', ['<!doctype html><meta charset="utf-8"><div id="stage" style="width:800px;height:600px"></div><script type="module" src="/test.js"></script>', 'text/html']],
    ['/test.js', [bundle.outputFiles[0].contents, 'text/javascript']],
    ['/awayfl-avm1.swf', [readFileSync(join(root, 'scripts/fixtures/flash-save/awayfl-avm1.swf')), 'application/x-shockwave-flash']],
    ['/awayfl-fixture.swf', [readFileSync(join(root, 'scripts/fixtures/flash-save/awayfl.swf')), 'application/x-shockwave-flash']],
    ['/fixture.swf', [readFileSync(join(root, 'scripts/fixtures/flash-save/fixture.swf')), 'application/x-shockwave-flash']],
    ['/fixture-alt.swf', [readFileSync(join(root, 'scripts/fixtures/flash-save/fixture.swf')), 'application/x-shockwave-flash']],
    ['/bridge-host.swf', [readFileSync(join(root, 'scripts/fixtures/flash-save/bridge-host.swf')), 'application/x-shockwave-flash']],
    ['/bridge/agi1.swf', [readFileSync(join(root, 'public', flashSaveBridgeOf('infectonator-2'))), 'application/x-shockwave-flash']],
    ['/bridge/agi2.swf', [readFileSync(join(root, 'public', flashSaveBridgeOf('kingdom-rushfrontiers'))), 'application/x-shockwave-flash']],
    ['/bridge/banana.swf', [readFileSync(join(root, 'public', flashSaveBridgeOf('sas-zombie-assault-3'))), 'application/x-shockwave-flash']],
    ['/bridge-test', [`<!doctype html><meta charset="utf-8"><div id="stage"></div>
      <script src="${runtime}ruffle.js"></script><script>
      const player = window.RufflePlayer.newest().createPlayer();
      document.getElementById('stage').append(player);
      window.bridgePlayer = player;
      window.bridgeSession = { eightbitgo_save_token: '', eightbitgo_save_mode: 'guest' };
      window.__eightbitgoFlashSession = () => window.bridgeSession;
      window.__testFlashLogin = () => { window.loginPrompts = (window.loginPrompts || 0) + 1 };
      fetch('/bridge-host.swf').then(r => r.arrayBuffer()).then(data => player.ruffle().load({
        data, swfFileName: 'host.swf', autoplay: 'on', allowScriptAccess: true,
        parameters: { bridge_kind: new URL(location.href).searchParams.get('kind') || 'agi1',
          eightbitgo_save_endpoint: location.origin + '/mock', eightbitgo_save_mode: 'guest',
          eightbitgo_agi_game_key: 'infect-2' }
      }));
      </script>`, 'text/html']],
  ])
  const requests = []
  let holdNext = '', releaseHeld, failNextAwayHost = false, hangNextAwayHost = false
  server = createServer((req, res) => {
    const path = new URL(req.url || '/', 'http://localhost').pathname
    if (hangNextAwayHost && path === '/awayfl/host-v2/host.html') {
      hangNextAwayHost = false
      res.writeHead(200, { 'Content-Type': 'text/html' })
      res.end('<!doctype html><title>等待测试</title>')
      return
    }
    if (path === '/awayfl/host-v2/prepare.js') {
      // 在播放器保存原生写入方法之前模拟配额失败，父页的真实存储仍可独立检查。
      res.writeHead(200, { 'Content-Type': 'text/javascript' })
      res.end(`(() => { const length = Object.getOwnPropertyDescriptor(Storage.prototype, 'length');
        Object.defineProperty(Storage.prototype, 'length', { ...length, get() {
          if (parent.__testAwayChildEnumerationFailure) throw new DOMException('无法枚举', 'SecurityError');
          return length.get.call(this);
        }});
        const get = Storage.prototype.getItem; Storage.prototype.getItem = function (key) {
        if (String(key).startsWith('8bitgo.awayfl-v2.') && parent.__testAwayReadFailure) throw new DOMException('暂不可读', 'SecurityError');
        return get.call(this, key);
      }; const set = Storage.prototype.setItem; Storage.prototype.setItem = function (key, value) {
        if (String(key).startsWith('8bitgo.awayfl-v2.') && parent.__testAwayQuota) throw new DOMException('配额不足', 'QuotaExceededError');
        return set.call(this, key, value);
      }; })();\n` + readFileSync(join(root, 'public', path.slice(1)), 'utf8'))
      return
    }
    if (failNextAwayHost && path === '/awayfl/host-v2/host.html') {
      failNextAwayHost = false
      const session = new URL(req.url, 'http://localhost').searchParams.get('session')
      res.writeHead(200, { 'Content-Type': 'text/html' })
      res.end(`<script>parent.postMessage({channel:'8bitgo-awayfl-v1',session:${JSON.stringify(session)},type:'error',message:'测试重载失败'},location.origin)</script>`)
      return
    }
    if (path.startsWith('/mock/')) {
      let body = ''
      req.on('data', (chunk) => { body += chunk })
      req.on('end', () => {
        const request = { path, body: JSON.parse(body) }
        requests.push(request)
        const reply = (result) => {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(result || (path.endsWith('/read')
            ? { success: true, data: null, keys: {}, revisions: {} }
            : { success: true, data: { revision: 1 } })))
        }
        if (path === holdNext) {
          holdNext = ''
          releaseHeld = reply
        } else reply()
      })
      return
    }
    let route = routes.get(path)
    if (!route && /^\/awayfl\/v0\.1\.4\/assets\/(?:builtins\/)?[\w.-]+$/.test(path)) {
      const file = resolve(root, 'public', path.slice(1))
      if (existsSync(file)) route = [readFileSync(file), 'application/octet-stream']
    }
    if (!route && /^\/awayfl\/(?:host-v[12]\/(?:host\.html|host\.js|prepare\.js)|v0\.1\.4\/runtime\.js)$/.test(path)) {
      const file = resolve(root, 'public', path.slice(1))
      if (existsSync(file)) route = [readFileSync(file), path.endsWith('.html') ? 'text/html' : 'text/javascript']
    }
    if (!route && path.startsWith(runtime)) {
      const name = path.slice(runtime.length)
      if (/^[\w.-]+\.(js|wasm|json)$/.test(name)) {
        const file = resolve(root, 'public', runtime.slice(1), name)
        if (existsSync(file)) route = [readFileSync(file), name.endsWith('.wasm') ? 'application/wasm' : 'text/javascript']
      }
    }
    if (!route) { res.writeHead(404); res.end(); return }
    res.writeHead(200, { 'Content-Type': route[1] })
    res.end(route[0])
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  browser = spawn(chrome, [
    '--headless=new', '--no-first-run', '--disable-background-networking', '--disable-component-update',
    `--user-data-dir=${join(temp, 'profile')}`, '--remote-debugging-port=0', 'about:blank',
  ], { detached: true, stdio: ['ignore', 'ignore', 'pipe'] })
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
  const pending = new Map()
  socket.addEventListener('message', ({ data }) => {
    const msg = JSON.parse(data)
    const request = pending.get(msg.id)
    if (!request) return
    pending.delete(msg.id)
    clearTimeout(request.timer)
    if (msg.error) request.reject(new Error(msg.error.message))
    else request.resolve(msg.result)
  })
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++serial
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} 超时`)) }, 35_000)
    pending.set(id, { resolve, reject, timer })
    socket.send(JSON.stringify({ id, method, params }))
  })
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text)
    return result.result.value
  }
  const check = (condition, label) => {
    if (!condition) throw new Error(label)
    console.log(`✓ ${label}`)
  }
  const sortedEntriesLater = (value) => JSON.stringify(Object.entries(JSON.parse(value).entries).sort(([a], [b]) => a.localeCompare(b)))
  const until = async (condition, label) => {
    for (let i = 0; i < 150; i++) {
      try { if (await condition()) return } catch { /* 页面导航期间重试 */ }
      await delay(100)
    }
    throw new Error(label)
  }
  await send('Page.enable')
  await send('Runtime.enable')
  const navigate = async (slug) => {
    const url = `http://127.0.0.1:${server.address().port}/?slug=${slug}`
    await send('Page.navigate', { url })
    for (let i = 0; i < 250; i++) {
      try {
        const state = await evaluate(`location.href === ${JSON.stringify(url)} && window.flashTest && ({ready:flashTest.ready,errors:flashTest.errors})`)
        if (state?.errors?.length) throw new Error(state.errors.join(', '))
        // 普通 Flash 不开放 ExternalInterface；本地影片只检查播放就绪。
        if (state?.ready && (slug.startsWith('local-') || slug.startsWith('awayfl') || await evaluate("flashTest.call('readProgress')") !== null)) return
      } catch (error) {
        if (!/context was destroyed|Cannot find context|Inspected target navigated/i.test(error.message)) throw error
      }
      await delay(100)
    }
    const detail = await evaluate(`({url:location.href, test:!!window.flashTest, ready:window.flashTest?.ready,
      errors:window.flashTest?.errors, frame:document.querySelector('iframe')?.contentWindow?.location.href,
      frameHtml:document.querySelector('iframe')?.contentDocument?.body?.innerHTML?.slice(0,300)})`)
    throw new Error(`Flash 影片未就绪 ${JSON.stringify(detail)}`)
  }
  await send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/?slug=awayfl` })
  await until(async () => await evaluate('window.flashTest?.ready || window.flashTest?.errors.length > 0'), 'AwayFL 未启动')
  const awayState = await evaluate('({ready:flashTest.ready, errors:flashTest.errors})')
  if (!awayState.ready) throw new Error('AwayFL 启动失败 ' + JSON.stringify(awayState))
  check(true, 'AwayFL 真实影片启动')
  const awayExport = await evaluate('flashTest.export()')
  check(Object.keys(JSON.parse(awayExport).entries).length === 2, 'AwayFL 导出包含两个真实共享对象')
  await evaluate('flashTest.awayKey()')
  await delay(30)
  const awayChanged = await evaluate('flashTest.export()')
  check(JSON.stringify(JSON.parse(awayChanged).entries) !== JSON.stringify(JSON.parse(awayExport).entries),
    'AwayFL 游戏内更新会进入导出')
  await evaluate(`flashTest.import(${JSON.stringify(awayExport)})`)
  const awayRestored = await evaluate('flashTest.export()')
  const sortedEntries = sortedEntriesLater
  check(sortedEntries(awayRestored) === sortedEntries(awayExport),
    'AwayFL 重载后恢复原进度')
  // 数据仍能正常解码，但校验值对应的是另一份进度，不能覆盖当前存档。
  const damagedAway = JSON.parse(awayExport)
  damagedAway.entries = JSON.parse(awayChanged).entries
  check(await evaluate(`flashTest.import(${JSON.stringify(JSON.stringify(damagedAway))}).then(()=>false,()=>true)`) &&
    sortedEntries(await evaluate('flashTest.export()')) === sortedEntries(awayExport),
  'AwayFL 拒绝内容损坏且保留原进度')
  const oldAway = JSON.parse(awayExport)
  delete oldAway.checksum
  await evaluate(`flashTest.import(${JSON.stringify(JSON.stringify(oldAway))})`)
  check(sortedEntries(await evaluate('flashTest.export()')) === sortedEntries(awayExport), 'AwayFL 仍可恢复旧版无校验文件')
  await evaluate('flashTest.awayFailWrites(); flashTest.awayKey()')
  await delay(120)
  const awayQuota = JSON.parse(await evaluate('flashTest.export()'))
  check(sortedEntries(JSON.stringify(awayQuota)) !== sortedEntries(awayExport), 'AwayFL 配额失败仍可导出最新进度')
  await evaluate('flashTest.awayResumeWrites()')
  const awayDisk = await evaluate('flashTest.storageValues()')
  check(Object.values(awayQuota.entries).every((value) => awayDisk.some(([, stored]) => stored === value)),
    'AwayFL 恢复存储后自动补写所有槽')
  await evaluate(`flashTest.import(${JSON.stringify(awayExport)})`)
  await evaluate('flashTest.awayFailReads(); flashTest.awayKey()')
  try {
    await delay(120)
    const awayUnreadable = await evaluate('flashTest.export()')
    check(sortedEntries(awayUnreadable) !== sortedEntries(awayExport), 'AwayFL 存储暂不可读时仍能导出本局进度')
  } finally { await evaluate('flashTest.awayResumeReads()') }
  await evaluate(`flashTest.import(${JSON.stringify(awayExport)})`)
  await evaluate('flashTest.awayKey()')
  const beforeFailedRestore = await evaluate('flashTest.export()')
  failNextAwayHost = true
  check(await evaluate(`flashTest.import(${JSON.stringify(awayExport)}).then(()=>false,()=>true)`) &&
    sortedEntries(await evaluate('flashTest.export()')) === sortedEntries(beforeFailedRestore),
    'AwayFL 重载失败后仍可导出原进度')
  check(await evaluate("flashTest.import('{}').then(()=>false,()=>true)"), 'AwayFL 拒绝无效存档')
  await evaluate('flashTest.awayKey()')
  await delay(120)
  const awayBeforeCancel = await evaluate('flashTest.export()')
  hangNextAwayHost = true
  await evaluate('void flashTest.import(' + JSON.stringify(awayExport) + ').catch(()=>{})')
  await until(async () => await evaluate('document.querySelectorAll("iframe").length === 2'), 'AwayFL 读档未开始')
  await evaluate("window.dispatchEvent(new PageTransitionEvent('pagehide', {persisted:true}))")
  await until(async () => await evaluate('document.querySelectorAll("iframe").length === 1'), 'AwayFL 未取消读档')
  check(sortedEntries(await evaluate('flashTest.export()')) === sortedEntries(awayBeforeCancel),
    'AwayFL 读档中页面离开仍保留原进度')
  await send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/?slug=awayfl-other` })
  await until(async () => await evaluate('window.flashTest?.ready'), '第二款 AwayFL 未启动')
  check(await evaluate(`flashTest.import(${JSON.stringify(awayExport)}).then(()=>false,()=>true)`),
    'AwayFL 拒绝另一款游戏的进度')
  await send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/?slug=awayfl-avm1` })
  await until(async () => await evaluate('window.flashTest?.ready || window.flashTest?.errors.length > 0'), 'AwayFL AVM1 未启动')
  const avm1 = JSON.parse(await evaluate('flashTest.export()'))
  check(Object.values(avm1.entries).some((value) => JSON.parse(value).progress === 42), 'AwayFL AVM1 自动刷盘可以导出')
  await send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/?slug=awayfl-memory` })
  await until(async () => await evaluate('window.flashTest?.ready'), 'AwayFL 内存模式未启动')
  const memoryAway = await evaluate('flashTest.export()')
  await evaluate('flashTest.awayKey()')
  check(sortedEntriesLater(await evaluate('flashTest.export()')) !== sortedEntriesLater(memoryAway) &&
    await evaluate('flashTest.warnings.length > 0'), 'AwayFL 禁用存储时仍可导出最新进度')
  await evaluate(`flashTest.import(${JSON.stringify(memoryAway)})`)
  check(sortedEntriesLater(await evaluate('flashTest.export()')) === sortedEntriesLater(memoryAway),
    'AwayFL 内存模式仍可恢复存档')
  await navigate('awayfl-child-enumeration')
  await evaluate('flashTest.awayKey()')
  await delay(120)
  const childSeed = await evaluate('flashTest.export()')
  await send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/?slug=awayfl-child-enumeration&childEnumerationFailure=1` })
  await until(async () => await evaluate('window.flashTest?.ready'), 'AwayFL 子页存储故障时未启动')
  check(sortedEntriesLater(await evaluate('flashTest.export()')) === sortedEntriesLater(childSeed) &&
    await evaluate('flashTest.warnings.length > 0'), 'AwayFL 子页无法枚举时仍读取原进度')
  await evaluate('flashTest.awayKey()')
  await delay(120)
  check(sortedEntriesLater(await evaluate('flashTest.export()')) !== sortedEntriesLater(childSeed),
    'AwayFL 子页存储故障时仍可导出新进度')
  await navigate('a')
  check(await evaluate("flashTest.call('readProgress')") === 0, '初始存档为空')
  await evaluate("flashTest.call('writeProgress',42); flashTest.call('writeRoot',7)")
  const exported = await evaluate('flashTest.export()')
  const sampleSol = Buffer.from(JSON.parse(exported).entries.slot1, 'base64')
  check(sampleSol.readUInt32BE(2) === sampleSol.length - 6, 'Ruffle SOL 文件长度与头部一致')
  check(Object.keys(JSON.parse(exported).entries).length === 2, '导出包含默认路径和根路径的存档')
  await navigate('a')
  check(await evaluate("flashTest.call('readProgress')") === 42 && await evaluate("flashTest.call('readRoot')") === 7, '刷新后两个存档均保留')
  await evaluate("flashTest.call('writeProgress',77)")
  await evaluate(`flashTest.import(${JSON.stringify(exported)})`)
  check(await evaluate("flashTest.call('readProgress')") === 42, '导入返回时影片已恢复进度')
  await evaluate("flashTest.call('writeDeferred',56)")
  const deferred = await evaluate('flashTest.export()')
  check(JSON.parse(deferred).entries.slot1 !== JSON.parse(exported).entries.slot1, '导出会刷新尚未手动提交的影片进度')
  await evaluate(`flashTest.import(${JSON.stringify(exported)})`)
  await evaluate('flashTest.failWrites()')
  let quotaExport
  try {
    await evaluate("flashTest.call('writeProgress',88)")
    quotaExport = JSON.parse(await evaluate('flashTest.export()'))
    check(quotaExport.entries.slot1 !== JSON.parse(exported).entries.slot1, '浏览器配额失败时仍能导出最新进度')
    check(await evaluate('flashTest.warnings.length > 0'), '浏览器写入失败时提示玩家')
  } finally { await evaluate('flashTest.resumeWrites()') }
  await evaluate("window.dispatchEvent(new Event('focus'))")
  const persistedAfterRecovery = await evaluate('flashTest.storageValues()')
  check(persistedAfterRecovery.some(([key, value]) => key.endsWith('/slot1') && value === quotaExport.entries.slot1),
    '恢复存储后无需游戏再次提交即可补写')
  await evaluate(`flashTest.import(${JSON.stringify(exported)})`)
  await evaluate('flashTest.failReads()')
  try {
    await evaluate("flashTest.call('writeProgress',89)")
    const readFailureExport = JSON.parse(await evaluate('flashTest.export()'))
    check(readFailureExport.entries.slot1 !== JSON.parse(exported).entries.slot1,
      '游戏运行中存储读取失败时仍能导出最新进度')
  } finally { await evaluate('flashTest.resumeReads()') }
  await evaluate("window.dispatchEvent(new Event('focus'))")
  await evaluate(`flashTest.import(${JSON.stringify(exported)})`)
  const invalid = await evaluate("flashTest.import('{}').then(()=>false,()=>true)")
  check(invalid && await evaluate("flashTest.call('readProgress')") === 42, '无效导入保留原进度')
  await evaluate("flashTest.call('writeProgress',81); flashTest.call('writeRoot',82)")
  const alternate = await evaluate('flashTest.export()')
  await evaluate(`flashTest.import(${JSON.stringify(exported)})`)
  const damaged = JSON.parse(exported)
  damaged.entries.slot1 = JSON.parse(alternate).entries.slot1
  check(await evaluate(`flashTest.import(${JSON.stringify(JSON.stringify(damaged))}).then(()=>false,()=>true)`) &&
    await evaluate("flashTest.call('readProgress')") === 42, 'Ruffle 拒绝结构有效但内容损坏的存档')
  const oldRuffle = JSON.parse(exported)
  delete oldRuffle.checksum
  await evaluate(`flashTest.import(${JSON.stringify(JSON.stringify(oldRuffle))})`)
  check(await evaluate("flashTest.call('readProgress')") === 42, 'Ruffle 仍可恢复旧版无校验文件')
  await evaluate(`flashTest.failImportOnce(${JSON.stringify(JSON.parse(alternate).entries.slot1)})`)
  const importFailed = await evaluate(`flashTest.import(${JSON.stringify(alternate)}).then(()=>false,()=>true)`)
  const importState = await evaluate("({progress:flashTest.call('readProgress'),root:flashTest.call('readRoot')})")
  check(importFailed && importState.progress === 42 && importState.root === 7,
    'Ruffle 导入中途写入失败后恢复原进度 ' + JSON.stringify({ importFailed, importState }))

  // 配额不足时最新进度只在本局内存中，后续导入失败也必须保住这份进度。
  await evaluate('flashTest.failWrites()')
  let pendingExport
  try {
    await evaluate("flashTest.call('writeProgress',88)")
    pendingExport = JSON.parse(await evaluate('flashTest.export()'))
  } finally { await evaluate('flashTest.resumeWrites()') }
  await evaluate(`flashTest.failImportOnce(${JSON.stringify(JSON.parse(alternate).entries.slot1)})`)
  const pendingImportFailed = await evaluate(`flashTest.import(${JSON.stringify(alternate)}).then(()=>false,()=>true)`)
  const pendingAfter = JSON.parse(await evaluate('flashTest.export()'))
  check(pendingImportFailed && pendingAfter.entries.slot1 === pendingExport.entries.slot1 &&
    await evaluate("flashTest.call('readProgress')") === 88,
    '导入失败后保留尚未落盘的本局进度')
  await evaluate(`flashTest.import(${JSON.stringify(exported)})`)
  await evaluate('flashTest.rememberPlayer(); flashTest.failRuffleReloadOnce()')
  const reloadFailed = await evaluate(`flashTest.import(${JSON.stringify(alternate)}).then(()=>false,()=>true)`)
  check(reloadFailed && await evaluate('flashTest.samePlayer()') && await evaluate("flashTest.call('readProgress')") === 42,
    'Ruffle 重载失败时保留原播放器和现场')
  await evaluate('flashTest.failRuffleReloadOnce(true)')
  const lateFailure = await evaluate(`flashTest.import(${JSON.stringify(alternate)}).then(()=>false,()=>true)`)
  check(lateFailure && await evaluate('flashTest.reloadWrote() && flashTest.samePlayer()') && await evaluate("flashTest.call('readProgress')") === 42 &&
    sortedEntries(await evaluate('flashTest.export()')) === sortedEntries(exported),
    'Ruffle 新实例写入后失败仍回滚整组进度')
  await evaluate("flashTest.call('writeProgress',99)")
  const otherProgress = JSON.parse(await evaluate('flashTest.export()')).entries.slot1
  await evaluate(`flashTest.import(${JSON.stringify(exported)})`)
  await evaluate(`flashTest.failRuffleReloadOnce(true, ${JSON.stringify(otherProgress)})`)
  const concurrentFailure = await evaluate(`flashTest.import(${JSON.stringify(alternate)}).then(()=>false,()=>true)`)
  const concurrentDisk = await evaluate('flashTest.storageValues()')
  check(concurrentFailure && await evaluate('flashTest.reloadWrote()') && concurrentDisk.some(([key, value]) => key.endsWith('/slot1') &&
    value === otherProgress), '读档失败不会覆盖重载期间其它标签页的新进度')
  await evaluate(`flashTest.setDiskSlot('slot1', ${JSON.stringify(JSON.parse(exported).entries.slot1)})`)

  // 两个真正的标签页共享 localStorage，旧页的定时写入不能抹掉另一页的新进度。
  const otherUrl = `http://127.0.0.1:${server.address().port}/?slug=a`
  const { targetId } = await send('Target.createTarget', { url: otherUrl })
  try {
    const target = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
    const address = target.find((item) => item.id === targetId)?.webSocketDebuggerUrl
    if (!address) throw new Error('第二个标签页未就绪')
    otherSocket = new WebSocket(address)
    await new Promise((resolve, reject) => {
      otherSocket.addEventListener('open', resolve, { once: true })
      otherSocket.addEventListener('error', reject, { once: true })
    })
    let otherSerial = 0
    const otherPending = new Map()
    otherSocket.addEventListener('message', ({ data }) => {
      const msg = JSON.parse(data)
      const request = otherPending.get(msg.id)
      if (!request) return
      otherPending.delete(msg.id)
      clearTimeout(request.timer)
      if (msg.error) request.reject(new Error(msg.error.message))
      else request.resolve(msg.result)
    })
    const otherEvaluate = (expression) => new Promise((resolve, reject) => {
      const id = ++otherSerial
      const timer = setTimeout(() => { otherPending.delete(id); reject(new Error('第二个标签页请求超时')) }, 35_000)
      otherPending.set(id, {
        timer, reject,
        resolve: (result) => result.exceptionDetails
          ? reject(new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text))
          : resolve(result.result.value),
      })
      otherSocket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }))
    })
    await until(async () => await otherEvaluate("window.flashTest?.ready && flashTest.call('readProgress') === 42"),
      '第二个标签页的影片未就绪')
    await otherEvaluate("flashTest.call('writeProgress',100); flashTest.export()")
    await evaluate("flashTest.call('writeProgress',101)")
    const olderSession = JSON.parse(await evaluate('flashTest.export()'))
    check(olderSession.entries.slot1 !== JSON.parse(exported).entries.slot1 &&
      await evaluate('flashTest.warnings.length > 0'), '旧标签页冲突后提示并保留本局进度')
    const otherExport = JSON.parse(await otherEvaluate('flashTest.export()'))
    check(otherExport.entries.slot1 !== olderSession.entries.slot1, '两个标签页可分别导出各自的进度')
    await send('Page.bringToFront')
    await navigate('a')
    check(await evaluate("flashTest.call('readProgress')") === 100, '刷新后保留另一标签页的已保存进度')
    await evaluate(`flashTest.import(${JSON.stringify(exported)})`)

    const awayUrl = `http://127.0.0.1:${server.address().port}/?slug=awayfl`
    await send('Page.navigate', { url: awayUrl })
    await until(async () => await evaluate('window.flashTest?.ready'), 'AwayFL 主标签页未就绪')
    // AwayFL 的主循环需要前台帧；两个标签页轮流置前，模拟玩家切换窗口。
    await otherEvaluate(`location.href = ${JSON.stringify(awayUrl)}; true`)
    let otherMessageId = 1000000
    const otherFront = () => new Promise((resolve, reject) => {
      const id = ++otherMessageId
      otherPending.set(id, { resolve, reject, timer: setTimeout(() => reject(new Error('切换标签页超时')), 10000) })
      otherSocket.send(JSON.stringify({ id, method: 'Page.bringToFront' }))
    })
    await otherFront()
    try {
      await until(async () => await otherEvaluate('window.flashTest?.ready'), 'AwayFL 第二个标签页未就绪')
    } catch (error) {
      throw new Error(error.message + ' ' + JSON.stringify(await otherEvaluate(
        '({url:location.href, state:window.flashTest, hidden:document.hidden, frame:document.querySelector("iframe")?.contentWindow?.location.href})',
      )))
    }
    await send('Page.bringToFront')
    await otherEvaluate('flashTest.awayKey(); flashTest.export()')
    const newerAway = await otherEvaluate('flashTest.export()')
    await evaluate('flashTest.awayKey(); flashTest.awayKey()')
    const olderAway = await evaluate('flashTest.export()')
    check(sortedEntries(olderAway) !== sortedEntries(newerAway) &&
      await evaluate('flashTest.warnings.length > 0'), 'AwayFL 旧标签页冲突后保留本局并提示')
    check(sortedEntries(await otherEvaluate('flashTest.export()')) === sortedEntries(newerAway),
      'AwayFL 不会覆盖另一标签页的新进度')
    check(await evaluate(`flashTest.import(${JSON.stringify(newerAway)}).then(()=>false,()=>true)`),
      'AwayFL 冲突时拒绝覆盖持久存档')
  } finally {
    otherSocket?.close()
    otherSocket = undefined
    await send('Target.closeTarget', { targetId })
  }
  // 读档尚未结束就离开游戏，持久存储应保留导入前的进度。
  await navigate('a')
  await evaluate('flashTest.failRuffleReloadOnce(false, undefined, true); void flashTest.import(' + JSON.stringify(alternate) + ').catch(()=>{})')
  await until(async () => await evaluate('flashTest.reloadWrote()'), '挂起的读档未开始')
  await evaluate('flashTest.destroy()')
  const afterDestroy = await evaluate('flashTest.storageValues()')
  check(afterDestroy.some(([key, value]) => key.endsWith('/slot1') && value === JSON.parse(exported).entries.slot1),
    '读档中关闭播放器会恢复导入前的进度')
  await navigate('a')
  await evaluate('flashTest.rememberPlayer(); flashTest.failRuffleReloadOnce(false, undefined, true); void flashTest.import(' + JSON.stringify(alternate) + ').catch(()=>{})')
  await until(async () => await evaluate('flashTest.reloadWrote()'), '挂起的读档未开始')
  await evaluate("window.dispatchEvent(new PageTransitionEvent('pagehide', {persisted:true}))")
  const afterPageHide = await evaluate('flashTest.storageValues()')
  check(afterPageHide.some(([key, value]) => key.endsWith('/slot1') && value === JSON.parse(exported).entries.slot1),
    '读档中页面离开会同步恢复原存档')
  await until(async () => await evaluate('flashTest.samePlayer()'), '离页取消后未恢复原播放器')
  await navigate('b')
  check(await evaluate("flashTest.call('readProgress')") === 0 && await evaluate("flashTest.call('readRoot')") === 0, '不同游戏的同名存档互相隔离')
  await evaluate("flashTest.call('writeProgress',99)")
  await navigate('a')
  check(await evaluate("flashTest.call('readProgress')") === 42, '另一游戏的写入不影响原进度')
  await navigate('alias-a')
  check(await evaluate("flashTest.call('readProgress')") === 42, '官方影片下载地址改名后继续读取原档')
  await navigate('a')
  await evaluate("flashTest.call('removeProgress')")
  await navigate('a')
  check(await evaluate("flashTest.call('readProgress')") === 0, '删除后刷新不会恢复旧槽')
  await navigate('b')
  check(await evaluate("flashTest.call('readProgress')") === 99, '删除不会影响其它游戏')
  await navigate('memory')
  await evaluate("flashTest.call('writeProgress',35)")
  check(Boolean(JSON.parse(await evaluate('flashTest.export()')).entries.slot1) &&
    await evaluate('flashTest.warnings.length > 0'), '禁用浏览器存储时仍能导出本局进度并收到提示')
  await navigate('enumeration-failure')
  await evaluate("flashTest.call('writeProgress',36)")
  check(Boolean(JSON.parse(await evaluate('flashTest.export()')).entries.slot1) &&
    await evaluate('flashTest.warnings.length > 0'), 'Ruffle 存储枚举失败仍可启动并导出')
  await navigate('awayfl-enumeration-failure')
  await evaluate('flashTest.awayKey()')
  check(Object.keys(JSON.parse(await evaluate('flashTest.export()')).entries).length > 0 &&
    await evaluate('flashTest.warnings.length > 0'), 'AwayFL 存储枚举失败仍可启动并导出')
  await navigate('memory')
  await evaluate("flashTest.call('writeProgress',64)")
  await navigate('b')
  await evaluate("flashTest.call('writeProgress',64)")
  await navigate('variant')
  check(await evaluate("flashTest.call('readProgress')") === 0 && await evaluate('flashTest.hasLegacy()'),
    '不同语言独立存档，旧共用档保留供确认恢复')
  await evaluate('flashTest.recover()')
  check(await evaluate("flashTest.call('readProgress')") === 64, '语言变体可手动恢复旧共用档')

  await navigate('local-first')
  const firstIdentity = await evaluate('flashTest.identity()')
  await evaluate(`flashTest.seedLocal('slot1', ${JSON.stringify(JSON.parse(exported).entries.slot1)})`)
  // 模拟游戏上次退出后留下的存档，重新开局才会读取新的持久快照。
  await navigate('local-first')
  const localFirst = JSON.parse(await evaluate('flashTest.export()'))
  await navigate('local-other')
  check(await evaluate('flashTest.identity()') !== firstIdentity &&
    await evaluate("flashTest.export().then(()=>false,()=>true)"), '同名但内容不同的本地影片使用独立存档')
  await navigate('local-renamed')
  check(await evaluate('flashTest.identity()') === firstIdentity &&
    JSON.parse(await evaluate('flashTest.export()')).entries.slot1 === localFirst.entries.slot1, '本地影片改名后仍能读取原存档')
  const oldKey = '127.0.0.1/flash-frames/local%3Ashared.swf/shared.swf/slot1'
  const oldValue = JSON.parse(await evaluate("flashTest.export()")).entries.slot1
  const previousValue = JSON.parse(deferred).entries.slot1
  await evaluate(`localStorage.setItem(${JSON.stringify(oldKey)}, ${JSON.stringify(previousValue)})`)
  await navigate('local-first')
  if (!await evaluate('flashTest.hasLegacy()')) {
    throw new Error(`旧档未找到 ${JSON.stringify(await evaluate('flashTest.storageKeys()'))}`)
  }
  check(true, '旧版按文件名保存的本地档可手动恢复')
  await evaluate('flashTest.recover()')
  check(JSON.parse(await evaluate('flashTest.export()')).entries.slot1 === previousValue && previousValue !== oldValue,
    '确认恢复本地旧档后重新加载成功')

  // 通过真正的 Loader 加载已编译桥，覆盖登录与网络请求交错的情况。
  await send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/bridge-test` })
  const bridgeCall = (name, ...args) => evaluate(
    `window.bridgePlayer?.ruffle().callExternalInterface(${[name, ...args].map((arg) => JSON.stringify(arg)).join(',')})`,
  )
  await until(async () => await bridgeCall('bridgeReady') === true, '子影片未就绪')
  await evaluate("window.bridgeSession = {eightbitgo_save_token:'late-account', eightbitgo_username:'Late', eightbitgo_save_mode:'authenticated'}")
  await bridgeCall('bridgeInit')
  check(await bridgeCall('bridgeLoginState') === true, '桥晚于登录初始化时读取最新会话')
  await bridgeCall('eightbitgoSetSession', '', '', '', 'guest')
  check(await bridgeCall('bridgeLoginState') === false, '第一代桥初始为游客')
  await bridgeCall('bridgeShowLogin')
  check(await evaluate('window.loginPrompts') === 1 && JSON.parse(await bridgeCall('bridgeResults')).length === 0,
    '登录回调等待玩家完成登录')
  check(await bridgeCall('eightbitgoSetSession', 'account-a', 'A', '', 'authenticated') === true &&
    await bridgeCall('bridgeLoginState') === true, '登录后当前局启用在线存档')
  check(JSON.parse(await bridgeCall('bridgeResults'))[0].loggedIn === true, '登录完成后回调当前登录状态')
  holdNext = '/mock/write-slot'
  await bridgeCall('bridgeWrite', 10)
  await until(() => Boolean(releaseHeld), '写入请求未到达')
  await bridgeCall('bridgeWrite', 20)
  await bridgeCall('eightbitgoSetSession', 'account-b', 'B', '', 'authenticated')
  releaseHeld({ success: false, error: { code: 'invalid_session' } })
  releaseHeld = undefined
  await until(async () => JSON.parse(await bridgeCall('bridgeResults')).length === 5, '旧请求未结束')
  const results = JSON.parse(await bridgeCall('bridgeResults')).slice(1)
  check(results.every((item) => item.success === false && item.error === 'session_changed'),
    '换号后旧写入和排队写入均失败')
  check(await bridgeCall('bridgeLoginState') === true && requests.length === 1,
    '旧请求失败不会退出新账号，也不会以新账号重发旧档')
  holdNext = '/mock/read'
  await bridgeCall('bridgeRead')
  await until(() => Boolean(releaseHeld), '读档请求未到达')
  await bridgeCall('eightbitgoSetSession', '', '', '', 'guest')
  releaseHeld({ success: true, data: { value: 10 }, revisions: { '0': 9 } })
  releaseHeld = undefined
  await until(async () => JSON.parse(await bridgeCall('bridgeResults')).length === 6, '旧读档未结束')
  check(JSON.parse(await bridgeCall('bridgeResults'))[5].error === 'session_changed' &&
    await bridgeCall('bridgeLoginState') === false, '登出后丢弃迟到的读档结果')

  for (const kind of ['agi2', 'banana']) {
    const url = `http://127.0.0.1:${server.address().port}/bridge-test?kind=${kind}`
    await send('Page.navigate', { url })
    await until(async () => await evaluate('location.href') === url && await bridgeCall('bridgeReady') === true, '子影片未就绪')
    await bridgeCall('bridgeInit')
    await bridgeCall('eightbitgoSetSession', 'account-c', 'C', '', 'authenticated')
    check(await bridgeCall('bridgeLoginState') === true, `${kind} 登录后启用在线存档`)
    holdNext = '/mock/read'
    await bridgeCall('bridgeRead')
    await until(() => Boolean(releaseHeld), '读档请求未到达')
    releaseHeld({ success: false, error: { code: 'network_error' } })
    releaseHeld = undefined
    await until(async () => JSON.parse(await bridgeCall('bridgeResults')).length > 0, '失败读档未结束')
    const before = requests.length
    await bridgeCall('bridgeWrite', 25)
    await delay(500)
    check(requests.length === before, `${kind} 读档失败后不会覆盖云端`)
  }
} finally {
  otherSocket?.close()
  socket?.close()
  if (browser?.pid) {
    const kill = (signal) => { try { process.kill(-browser.pid, signal) } catch { /* 已退出 */ } }
    const exited = browser.exitCode !== null || browser.signalCode !== null
      ? Promise.resolve() : new Promise((resolve) => browser.once('exit', resolve))
    kill('SIGTERM')
    await Promise.race([exited, delay(1500)])
    kill('SIGKILL')
    await Promise.race([exited, delay(1000)])
    await delay(300)
  }
  if (server) {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
  try { rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) } catch (error) {
    console.warn(`临时目录清理失败：${error.message}`)
  }
}
