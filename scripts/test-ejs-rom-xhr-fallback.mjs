#!/usr/bin/env node
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { downloadEjsRomWithXhrFallback } from '../src/emulator/ejsRomXhrFallback.ts'

const adapterSource = readFileSync(new URL('../src/emulator/adapters/emulatorjs.ts', import.meta.url), 'utf8')
assert.match(adapterSource, /Object\.defineProperty\(win, '__8bgRomXhrFallback'/, '适配器必须向引擎 iframe 安装受控 XHR 恢复入口')
assert.match(adapterSource, /Object\.defineProperty\(response, '__8bgFallbackUrls'/, 'ROM 响应必须携带同对象的可信备用域')
assert.match(adapterSource, /signal: prepareAbort\.signal/, '切换游戏或销毁播放器时必须取消备用 XHR')
assert.match(adapterSource, /ctx\.live\(\) && critical\(url\) && isHttpRequest\(url\)[\s\S]{0,700}ctx\.onFailed\(0, url, phase, detail, 'network'\)/,
  '关键核心 fetch 的网络拒绝也必须立即通知播放器切线路，不能等 120 秒看门狗')

class FakeXhr {
  constructor(routes) {
    this.routes = routes
    this.headers = new Map()
    this.requestHeaders = new Map()
    this.aborted = false
  }
  open(method, url) { this.method = method; this.url = url }
  setRequestHeader(name, value) { this.requestHeaders.set(name.toLowerCase(), value) }
  getResponseHeader(name) { return this.headers.get(name.toLowerCase()) ?? null }
  send() {
    const route = this.routes.get(this.url)
    if (route) route(this)
    else this.onerror?.()
  }
  abort() { this.aborted = true; this.onabort?.() }
  respond({ status = 200, bytes = [1, 2, 3, 4], headers = {} } = {}) {
    this.status = status
    this.response = Uint8Array.from(bytes).buffer
    this.headers = new Map(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), String(value)]))
    this.onload?.()
  }
}

const original = 'https://cn-assets.8bitgo.com/roms/gba/pokemon-sapphire.gba?romv=v1'
const backupA = 'https://rom.8bitgo.com/roms/gba/pokemon-sapphire.gba?romv=v1'
const backupB = 'https://download.8bitgo.com/roms/gba/pokemon-sapphire.gba?romv=v1'
const bytes = [7, 8, 9, 10]

{
  const attempts = []
  const failures = []
  const transfers = []
  const routes = new Map([
    [backupA, (xhr) => { attempts.push(xhr.url); xhr.onerror?.() }],
    [backupB, (xhr) => {
      attempts.push(xhr.url)
      xhr.respond({ bytes, headers: { 'content-type': 'application/octet-stream', 'content-length': bytes.length } })
    }],
    [original, (xhr) => { attempts.push(xhr.url); xhr.onerror?.() }],
  ])
  const result = await downloadEjsRomWithXhrFallback({
    url: original,
    alternateUrls: [backupA, backupB],
    headers: { 'X-Game-Test': 'yes' },
    minBytes: 2,
    expectedBytes: bytes.length,
    preferAlternate: true,
    signal: new AbortController().signal,
    isLive: () => true,
    xhrFactory: () => new FakeXhr(routes),
    onRouteFailure: (url, reason) => failures.push([url, reason]),
    onRouteTransfer: (...transfer) => transfers.push(transfer),
  })
  assert.deepEqual([...new Uint8Array(result)], bytes, '备用线路响应完整后返回原始 ROM 字节')
  assert.deepEqual(attempts, [backupA, backupB], '失速恢复优先走另一可信域，不再重下慢主线路')
  assert.deepEqual(failures, [[backupA, 'network']], '失败线路必须进入线路健康记录')
  assert.equal(transfers.length, 1, '成功线路记录一次实际传输')
}

{
  const attempts = []
  const routes = new Map([
    [backupA, (xhr) => {
      attempts.push(xhr.url)
      xhr.respond({ bytes: [60, 60, 60, 60], headers: { 'content-type': 'text/html', 'content-length': 4 } })
    }],
    [backupB, (xhr) => {
      attempts.push(xhr.url)
      xhr.respond({ bytes: [1, 2], headers: { 'content-type': 'application/octet-stream', 'content-length': 2 } })
    }],
    [original, (xhr) => {
      attempts.push(xhr.url)
      xhr.respond({ bytes, headers: { 'content-type': 'application/octet-stream', 'content-length': 4 } })
    }],
  ])
  const result = await downloadEjsRomWithXhrFallback({
    url: original,
    alternateUrls: [backupA, backupB],
    minBytes: 3,
    expectedBytes: 4,
    preferAlternate: true,
    signal: new AbortController().signal,
    isLive: () => true,
    xhrFactory: () => new FakeXhr(routes),
  })
  assert.deepEqual(attempts, [backupA, backupB, original], '错误页和短响应都必须拒绝并继续换线')
  assert.deepEqual([...new Uint8Array(result)], bytes)
}

{
  const attempts = []
  const failures = []
  const routes = new Map([
    [backupA, (xhr) => {
      attempts.push(xhr.url)
      xhr.respond({ status: 404, bytes: [], headers: { 'content-type': 'text/plain' } })
    }],
    [backupB, (xhr) => { attempts.push(xhr.url); xhr.respond({ bytes }) }],
  ])
  await assert.rejects(downloadEjsRomWithXhrFallback({
    url: original,
    alternateUrls: [backupA, backupB],
    minBytes: 0,
    preferAlternate: true,
    signal: new AbortController().signal,
    isLive: () => true,
    xhrFactory: () => new FakeXhr(routes),
    onRouteFailure: (...failure) => failures.push(failure),
  }), /HTTP 404/, '对象不存在时应直接暴露内容错误，不要把所有镜像都重试一遍')
  assert.deepEqual(attempts, [backupA], '确定性 404 不应重试同一存储对象的其他域名')
  assert.deepEqual(failures, [], '404 不应把存储线路误记成网络故障')
}

{
  const attempts = []
  const routes = new Map([
    [backupA, (xhr) => {
      attempts.push(xhr.url)
      xhr.respond({ bytes, headers: { 'content-type': 'application/octet-stream', 'content-encoding': 'gzip', 'content-length': 3 } })
    }],
  ])
  const result = await downloadEjsRomWithXhrFallback({
    url: original,
    alternateUrls: [backupA],
    minBytes: 4,
    expectedBytes: 99,
    encoded: true,
    preferAlternate: true,
    signal: new AbortController().signal,
    isLive: () => true,
    xhrFactory: () => new FakeXhr(routes),
  })
  assert.deepEqual([...new Uint8Array(result)], bytes, '压缩响应不得拿压缩 Content-Length 与解码后字节数比较')
}

{
  const attempts = []
  const failures = []
  const routes = new Map([
    [backupA, (xhr) => { attempts.push(xhr.url) }],
    [backupB, (xhr) => {
      attempts.push(xhr.url)
      xhr.respond({ bytes, headers: { 'content-length': 4 } })
    }],
  ])
  const started = performance.now()
  const result = await downloadEjsRomWithXhrFallback({
    url: original,
    alternateUrls: [backupA, backupB],
    minBytes: 0,
    expectedBytes: 4,
    preferAlternate: true,
    timeoutMs: 1_000,
    signal: new AbortController().signal,
    isLive: () => true,
    xhrFactory: () => new FakeXhr(routes),
    onRouteFailure: (url, reason) => failures.push([url, reason]),
  })
  assert.deepEqual([...new Uint8Array(result)], bytes, '失速线路超时后必须继续尝试下一条')
  assert.deepEqual(attempts, [backupA, backupB])
  assert.deepEqual(failures, [[backupA, 'timeout']])
  assert.ok(performance.now() - started < 3_000, '失速测试应在短时限内结束')
}

{
  const controller = new AbortController()
  const attempts = []
  let active
  const routes = new Map([[backupA, (xhr) => { attempts.push(xhr.url); active = xhr }]])
  const pending = downloadEjsRomWithXhrFallback({
    url: original,
    alternateUrls: [backupA, backupB],
    minBytes: 0,
    preferAlternate: true,
    signal: controller.signal,
    isLive: () => true,
    xhrFactory: () => new FakeXhr(routes),
  })
  await new Promise((resolve) => setTimeout(resolve, 0))
  controller.abort(new DOMException('game closed', 'AbortError'))
  await assert.rejects(pending, /game closed/)
  assert.equal(active.aborted, true, '离开游戏时要中止活跃的 XHR')
  assert.deepEqual(attempts, [backupA], '用户主动取消不能再尝试其他线路')
}

console.log('✓ EmulatorJS ROM XHR 备用线路回归通过')
