/**
 * Minecraft Pages 加载器：慢线路 / 断线 / 坏文件必须真的换一条线路重新下载，进度按真实字节走。
 * 旧实现给已开始的 <script> 换 src，浏览器不会再取，玩家一直卡在 99%（2027-01-02）。
 */
import assert from 'node:assert/strict'
import { createHash, webcrypto } from 'node:crypto'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const url = new URL('../deploy/cloudflare-pages/minecraft/loader.js', import.meta.url)
let source = readFileSync(url, 'utf8')
// 真实时限是秒级，测试按 1/50 缩短；常量改名时这里会直接失败
for (const name of ['HEADERS_MS', 'JUDGE_MS', 'SLOW_REMAINING_MS', 'RELAUNCH_MS', 'STALL_MS']) {
  const pattern = new RegExp(`var ${name} = (\\d+)`)
  assert.match(source, pattern)
  source = source.replace(pattern, (_, value) => `var ${name} = ${Number(value) / 50}`)
}
source = source.replace('? 2000 : 0', '? 20 : 0')

const payload = (size, seed) => Uint8Array.from({ length: size }, (_, i) => (i * seed + 7) % 251)
const contents = { 'classes.js': payload(4000, 3), 'assets.epk': payload(3000, 5) }
const files = Object.entries(contents).map(([name, bytes]) => ({
  name, size: bytes.length, transfer: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
}))

async function run(behaviour, { timeZone = 'Asia/Shanghai' } = {}) {
  const requests = []
  const aborted = []
  const progress = []
  const events = { main: 0, failed: '', clientBytes: null }
  const node = (tag) => ({
    tag, style: {}, hidden: false, children: [], listeners: {},
    setAttribute() {}, addEventListener(type, fn) { this.listeners[type] = fn },
    appendChild(child) {
      this.children.push(child)
      if (child.tag === 'script') { events.clientSrc = child.src; queueMicrotask(() => child.onload()) }
    },
    remove() { events.uiRemoved = true },
  })
  const body = node('body')
  const head = node('head')
  let finish
  const ended = new Promise((resolve) => { finish = resolve })
  const fetchImpl = (href, { signal }) => {
    const target = new URL(href)
    const name = target.pathname.split('/').pop()
    const route = target.hostname.split('.')[0]
    requests.push(`${route}:${name}`)
    const mode = behaviour(route, name, requests.filter((r) => r === `${route}:${name}`).length) || 'ok'
    const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError' })
    signal.addEventListener('abort', () => aborted.push(`${route}:${name}`))
    if (mode === 'silent') return new Promise((_, reject) => signal.addEventListener('abort', () => reject(abortError())))
    if (mode === 'offline') return Promise.reject(new TypeError('Failed to fetch'))
    if (mode === 'http500') return Promise.resolve({ ok: false, status: 500 })
    const bytes = mode === 'corrupt' ? contents[name].map((b) => b ^ 1) : mode === 'short' ? contents[name].slice(0, 900) : contents[name]
    const step = mode === 'slow' ? 20 : 500
    let offset = 0
    return Promise.resolve({
      ok: true, status: 200,
      body: { getReader: () => ({
        read: () => new Promise((resolve, reject) => {
          if (signal.aborted) return reject(abortError())
          signal.addEventListener('abort', () => reject(abortError()))
          if (mode === 'stall' && offset >= 1000) return
          setTimeout(() => {
            if (offset >= bytes.length) return resolve({ done: true })
            const value = bytes.slice(offset, offset + step)
            offset += value.length
            resolve({ done: false, value })
          }, 5)
        }),
      }) },
    })
  }
  const window = {
    location: { href: 'https://8bitgo-minecraft.pages.dev/web/Minecraft/eaglercraft/' },
    crypto: webcrypto,
    EightBitGoBridge: {
      reportProgress: (ratio) => progress.push(ratio),
      reportFailure: (detail) => { events.failed = detail; finish() },
    },
    __8bgEaglerOptions: (assetsURI) => ({ assetsURI }),
    main: () => { events.main++; finish() },
  }
  const blobs = []
  class TestURL extends URL {
    static createObjectURL(blob) { blobs.push(blob); return `blob:${blobs.length}` }
  }
  vm.runInNewContext(source, {
    window, crypto: webcrypto, URL: TestURL, Blob, AbortController, Uint8Array, Promise, JSON, Math, Array, String, Error, Infinity,
    setTimeout, clearTimeout, performance, fetch: fetchImpl, navigator: { language: 'zh-CN' },
    setInterval: (fn) => setInterval(fn, 10), clearInterval,
    Intl: { DateTimeFormat: () => ({ resolvedOptions: () => ({ timeZone }) }) },
    console: { info() {}, warn() {}, error() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    document: {
      readyState: 'complete', hidden: false, body, head,
      currentScript: { getAttribute: () => JSON.stringify({ files }) },
      createElement: node, querySelector: () => null,
    },
  }, { filename: 'loader.js' })
  const guard = setTimeout(() => { events.timedOut = true; finish() }, 5000)
  await ended
  clearTimeout(guard)
  assert.ok(!events.timedOut, '加载器必须给出结果，不能无限等待')
  for (let i = 1; i < progress.length; i++) assert.ok(progress[i] >= progress[i - 1], '进度不能倒退')
  if (events.main) {
    assert.deepEqual(new Uint8Array(await blobs.find((b) => b.type === 'text/javascript').arrayBuffer()), contents['classes.js'])
    assert.deepEqual(new Uint8Array(await blobs.find((b) => b.type !== 'text/javascript').arrayBuffer()), contents['assets.epk'])
    assert.equal(progress.at(-1), 1, '下完时进度应为 100%')
  }
  return { requests, aborted, progress, ...events, body }
}

const only = (name, mode) => (route, file) => (route === 'cn-assets' && file === name ? mode : 'ok')

let result = await run(() => 'ok')
assert.equal(result.main, 1)
assert.deepEqual(result.requests, ['cn-assets:classes.js', 'cn-assets:assets.epk'], '大陆先走 cn-assets，正常时不多开线路')
assert.ok(result.progress.length > 4 && result.progress[0] < 0.2, '进度来自真实字节')

result = await run(() => 'ok', { timeZone: 'Europe/Paris' })
assert.deepEqual(result.requests, ['8bitgo-minecraft:classes.js', '8bitgo-minecraft:assets.epk'], '其它地区先走 Pages')

for (const mode of ['silent', 'slow', 'stall', 'offline', 'http500', 'corrupt', 'short']) {
  for (const name of ['classes.js', 'assets.epk']) {
    result = await run(only(name, mode))
    assert.equal(result.main, 1, `${mode} 的 ${name} 必须靠换线路开局`)
    assert.ok(result.requests.includes(`8bitgo-minecraft:${name}`), `${mode} 时 ${name} 要真的向另一条线路重新请求`)
    if (mode === 'silent' || mode === 'slow') assert.ok(result.aborted.includes(`cn-assets:${name}`), '换线成功后要中止慢的那条')
  }
}

// 第一轮全断、之后恢复：能自己接上
result = await run((route, name, count) => (count === 1 ? 'offline' : 'ok'))
assert.equal(result.main, 1)

result = await run(() => 'offline')
assert.equal(result.main, 0)
assert.match(result.failed, /资源下载失败/)
assert.equal(result.requests.filter((r) => r.endsWith('classes.js')).length, 9, '三条线路各三次后停止，不无限重试')
const [, , , retry] = result.body.children[0].children
assert.equal(retry.hidden, false, '失败后要给重试按钮')

console.log('Minecraft 加载器：选线、换线、核对、进度与失败处理检查通过')
