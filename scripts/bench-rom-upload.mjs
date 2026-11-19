/**
 * 后台 ROM 分片上传的「可复现」耗时对比：把真实的 src/services/romMultipart.ts（和一个基线版本）
 * 放进虚拟时钟 + 网络模型里跑，同一组随机种子下比较整次上传的总耗时。
 *
 * 为什么不是直接对生产 Worker 计时：那要拿管理员口令往生产 R2 写测试数据，而且线路每分钟都在变，
 * 改前改后不是同一条线，比不出差别。这里的模型参数来自同一台机器上对 roms.8bitgo.com 的**只读实测**
 * （2026-11-19，大陆直连 Cloudflare LAX，见 AGENTS §2.12）：
 *   - 同一条热 HTTP/2 连接上的小请求往返（OPTIONS 预检）：p50 0.49s / p75 1.47s / p90 2.63s / max 8.8s
 *   - Cloudflare 的 SETTINGS_INITIAL_WINDOW_SIZE = 65536：每个新流的流控窗口从 64KB 爬起
 *   - 浏览器对同一域名只有一条 HTTP/2 连接；连接被判死（ERR_HTTP2_PING_FAILED）时在途的所有分片一起失败
 * 上行带宽本机无法只读实测，所以按 8 / 20 / 40 Mbps 三档给出。
 *
 * 用法：
 *   node --experimental-strip-types --import ./scripts/helpers/ts-register.mjs scripts/bench-rom-upload.mjs \
 *        [--baseline-ref <git-ref>] [--sizes 64,256,512] [--seeds 5] [--quick]
 * 不传 --baseline-ref 时只跑当前代码。
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const args = process.argv.slice(2)
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}
const QUICK = args.includes('--quick')
const SIZES_MB = arg('sizes', QUICK ? '64,256' : '64,256,512').split(',').map(Number)
const SEEDS = Number(arg('seeds', QUICK ? 3 : 5))
const BASELINE_REF = arg('baseline-ref', '')
/** 额外对比的模块文件（探索参数用），可重复：--extra path/to/romMultipart.variant.ts */
const EXTRA = args.flatMap((value, i) => (args[i - 1] === '--extra' ? [value] : []))
const ONLY = arg('only', '')

/* ---------------- 虚拟时钟：只有在没有可运行的微任务时才推进时间 ---------------- */
const realSetImmediate = setImmediate
const clock = {
  now: 0,
  seq: 0,
  timers: new Map(),
  add(fn, ms, repeat) {
    const id = ++this.seq
    this.timers.set(id, { at: this.now + Math.max(0, Number(ms) || 0), fn, repeat: repeat ? Math.max(1, Number(ms) || 1) : 0, order: id })
    return id
  },
  clear(id) { this.timers.delete(id) },
  next() {
    let best = null
    for (const [id, t] of this.timers) if (!best || t.at < best[1].at || (t.at === best[1].at && t.order < best[1].order)) best = [id, t]
    return best
  },
}
const vSetTimeout = (fn, ms, ...rest) => clock.add(() => fn(...rest), ms, false)
const vSetInterval = (fn, ms, ...rest) => clock.add(() => fn(...rest), ms, true)
const vClear = (id) => clock.clear(id)
globalThis.setTimeout = vSetTimeout
globalThis.clearTimeout = vClear
globalThis.setInterval = vSetInterval
globalThis.clearInterval = vClear
globalThis.window = { setTimeout: vSetTimeout, clearTimeout: vClear, setInterval: vSetInterval, clearInterval: vClear }
Object.defineProperty(globalThis, 'performance', { value: { now: () => clock.now }, configurable: true, writable: true })
const DATE_BASE = Date.UTC(2026, 10, 19)
Date.now = () => DATE_BASE + Math.round(clock.now)

async function runUntil(promise) {
  let settled = false
  promise.then(() => { settled = true }, () => { settled = true })
  for (;;) {
    await new Promise((r) => realSetImmediate(r))
    await new Promise((r) => realSetImmediate(r))
    if (settled) return promise
    const next = clock.next()
    if (!next) throw new Error('虚拟时钟死锁：没有计时器也没有完成')
    const [id, timer] = next
    clock.now = Math.max(clock.now, timer.at)
    if (timer.repeat) timer.at = clock.now + timer.repeat
    else clock.timers.delete(id)
    timer.fn()
  }
}

/* ---------------- 可复现的随机数 ---------------- */
function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const fromQuantiles = (table, u) => {
  for (let i = 1; i < table.length; i++) {
    const [p0, v0] = table[i - 1]
    const [p1, v1] = table[i]
    if (u <= p1) return v0 + ((u - p0) / Math.max(1e-9, p1 - p0)) * (v1 - v0)
  }
  return table[table.length - 1][1]
}

/* ---------------- 网络模型：一条 HTTP/2 连接，多流共享带宽，各流流控从 64KB 爬坡 ---------------- */
class Net {
  constructor(p, rng) {
    this.p = p
    this.rng = rng
    this.gen = 0
    this.readyAt = 0
    this.stalledUntil = -1
    this.streams = new Set()
    this.ops = new Set()
    this.ticking = false
    this.stats = { requests: 0, preflights: 0, deaths: 0, wastedBytes: 0 }
    if (p.deathMeanS) this.scheduleDeath()
  }
  latency() { return fromQuantiles(this.p.latency, this.rng()) }
  scheduleDeath() {
    const gap = -Math.log(1 - this.rng()) * this.p.deathMeanS * 1000
    clock.add(() => this.die(), gap, false)
  }
  die() {
    // 连接被判死前先「卡住」一段（浏览器靠 PING 超时才发现），然后在途请求一起失败
    this.stats.deaths++
    const gen = this.gen
    this.stalledUntil = clock.now + this.p.detectMs
    clock.add(() => {
      for (const op of this.ops) if (op.gen === gen) op.fail({ status: 0 })
      this.gen++
      this.stalledUntil = -1
      this.readyAt = clock.now + this.p.reconnectMs
    }, this.p.detectMs, false)
    this.scheduleDeath()
  }
  async connected() {
    while (clock.now < this.readyAt || this.stalledUntil >= 0) {
      await new Promise((r) => vSetTimeout(r, Math.max(10, this.readyAt - clock.now)))
    }
  }
  /** 一个只占往返时间的操作（预检、小请求、响应等待）；连接死掉时失败。 */
  delay(ms, label) {
    return new Promise((resolve, reject) => {
      const op = { gen: this.gen, label, fail: (e) => { this.ops.delete(op); vClear(op.timer); reject(e) } }
      const finish = () => {
        // 卡住期间到点的响应也拿不到
        if (this.stalledUntil >= 0) { op.timer = vSetTimeout(finish, Math.max(10, this.stalledUntil - clock.now + 1)); return }
        this.ops.delete(op)
        resolve()
      }
      op.timer = vSetTimeout(finish, ms)
      this.ops.add(op)
    })
  }
  /** 上传一段正文；返回可 abort 的句柄。 */
  body(bytes, onProgress) {
    let op
    const promise = new Promise((resolve, reject) => {
      op = {
        gen: this.gen, remaining: bytes, sent: 0, window: this.p.initialWindow, grewAt: clock.now,
        fail: (e) => { this.ops.delete(op); this.streams.delete(op); this.stats.wastedBytes += op.sent; reject(e) },
        done: () => { this.ops.delete(op); this.streams.delete(op); resolve() },
        onProgress,
      }
      this.ops.add(op)
      this.streams.add(op)
      this.tick()
    })
    return { promise, abort: () => op.fail({ aborted: true }) }
  }
  tick() {
    if (this.ticking) return
    this.ticking = true
    const step = () => {
      if (!this.streams.size) { this.ticking = false; return }
      const dt = 20
      if (this.stalledUntil < 0) {
        let budget = (this.p.mbps * 1e6 / 8) * (dt / 1000)
        const live = [...this.streams]
        for (const s of live) {
          if (clock.now - s.grewAt >= this.p.rttMs) { s.window = Math.min(this.p.maxWindow, s.window * 2); s.grewAt = clock.now }
          s.cap = Math.min(s.remaining, (s.window / this.p.rttMs) * dt)
        }
        // 注水分配：流控窗口小的流用不满平均份额，剩下的分给其它流
        let pending = live.filter((s) => s.cap > 0).sort((a, b) => a.cap - b.cap)
        while (pending.length && budget > 1e-6) {
          const share = budget / pending.length
          const s = pending.shift()
          const give = Math.min(s.cap, share)
          s.sent += give
          s.remaining -= give
          budget -= give
        }
        for (const s of live) {
          s.onProgress?.(s.sent)
          if (s.remaining <= 0.5) s.done()
        }
      }
      vSetTimeout(step, dt)
    }
    vSetTimeout(step, 0)
  }
}

/* ---------------- 浏览器外壳：CORS 预检缓存、XHR、fetch ---------------- */
function installBrowser(net, rng, opts) {
  const preflightCache = new Map()
  const PREFLIGHT_TTL = 2 * 60 * 60 * 1000 // Chrome 把 Access-Control-Max-Age 封顶到 2 小时
  const preflight = async (url) => {
    if ((preflightCache.get(url) ?? -1) > clock.now) return
    await net.connected()
    net.stats.preflights++
    await net.delay(net.latency(), 'preflight')
    preflightCache.set(url, clock.now + PREFLIGHT_TTL)
  }
  const commit = () => opts.commitMs[0] + rng() * (opts.commitMs[1] - opts.commitMs[0])
  let uploads = 0

  globalThis.XMLHttpRequest = class {
    upload = {}
    status = 0
    responseText = ''
    headers = {}
    open(method, url) { this.method = method; this.url = url }
    setRequestHeader(name, value) { this.headers[name.toLowerCase()] = value }
    send(blob) {
      const part = Number(new URL(this.url).searchParams.get('partNumber') || this.headers['x-8bitgo-part-number'])
      let handle = null
      this.aborted = false
      const run = async () => {
        await preflight(this.url)
        await net.connected()
        if (this.aborted) throw { aborted: true }
        net.stats.requests++
        handle = net.body(blob.size, (loaded) => this.upload.onprogress?.({ lengthComputable: true, loaded, total: blob.size }))
        await handle.promise
        await net.delay(net.latency() + commit(), 'part-response')
      }
      this._abort = () => { this.aborted = true; handle?.abort() }
      run().then(() => {
        this.status = 200
        this.responseText = JSON.stringify({ ok: true, partNumber: part, etag: `etag-${part}` })
        this.onload?.()
      }, (e) => {
        if (e?.aborted) this.onabort?.()
        else this.onerror?.()
      })
    }
    abort() { this._abort?.() }
  }

  globalThis.fetch = async (input, init = {}) => {
    const url = String(input)
    const method = init.method || 'GET'
    await preflight(url)
    await net.connected()
    net.stats.requests++
    const u = new URL(url)
    if (method === 'POST' && u.searchParams.has('uploads')) {
      await net.delay(net.latency() + 150, 'create')
      uploads++
      return Response.json({
        ok: true, uploadId: `up-${uploads}`, marker: `_uploads/v2-${uploads}.marker`, maxPartBytes: 32 * 1024 * 1024,
        ...(opts.workerPartHeader ? { partNumberHeader: 'X-8BitGo-Part-Number' } : {}),
      })
    }
    if (method === 'POST' && u.searchParams.has('uploadId')) {
      const body = JSON.parse(init.body)
      await net.delay(net.latency() + 300 + body.parts.length * 2, 'complete')
      return Response.json({ ok: true, key: decodeURIComponent(u.pathname.slice(1)), size: opts.fileSize })
    }
    if (method === 'DELETE') {
      await net.delay(net.latency(), 'abort')
      return Response.json({ ok: true, aborted: true, markerRemoved: true })
    }
    throw new Error(`unexpected ${method} ${url}`)
  }
}

/* ---------------- 场景 ---------------- */
const CN_LATENCY = [[0, 300], [0.5, 491], [0.75, 1474], [0.9, 2627], [1, 8846]]
// 同一条线晚些时候再测（GET /ping、OPTIONS、未授权 /list 交错 24 次）：中位约 2 秒，3 次超过 20 秒没回
const CN_BUSY_LATENCY = [[0, 360], [0.25, 1100], [0.5, 1950], [0.75, 2600], [0.88, 4500], [0.95, 9900], [1, 20000]]
const OFFICE_LATENCY = [[0, 40], [0.5, 50], [0.9, 90], [1, 250]]
const base = { initialWindow: 64 * 1024, maxWindow: 16 * 1024 * 1024, detectMs: 5000, reconnectMs: 800, commitMs: [150, 600] }
const SCENARIOS = [
  { name: '大陆直连 LAX · 8 Mbps · ECT 3g', mbps: 8, rttMs: 300, latency: CN_LATENCY, ect: '3g' },
  { name: '大陆直连 LAX · 20 Mbps · ECT 3g', mbps: 20, rttMs: 300, latency: CN_LATENCY, ect: '3g' },
  { name: '大陆直连 LAX · 40 Mbps · ECT 3g', mbps: 40, rttMs: 300, latency: CN_LATENCY, ect: '3g' },
  { name: '大陆直连 LAX · 20 Mbps · ECT 4g', mbps: 20, rttMs: 300, latency: CN_LATENCY, ect: '4g' },
  { name: '大陆直连 LAX · 20 Mbps · 3g · 平均 60s 断一次连接', mbps: 20, rttMs: 300, latency: CN_LATENCY, ect: '3g', deathMeanS: 60 },
  { name: '大陆直连 LAX · 20 Mbps · 4g · 平均 60s 断一次连接', mbps: 20, rttMs: 300, latency: CN_LATENCY, ect: '4g', deathMeanS: 60 },
  { name: '大陆直连 LAX · 40 Mbps · ECT 4g', mbps: 40, rttMs: 300, latency: CN_LATENCY, ect: '4g' },
  { name: '大陆直连 LAX 繁忙时段 · 20 Mbps · ECT 3g', mbps: 20, rttMs: 300, latency: CN_BUSY_LATENCY, ect: '3g' },
  { name: '大陆直连 LAX 繁忙时段 · 20 Mbps · ECT 4g', mbps: 20, rttMs: 300, latency: CN_BUSY_LATENCY, ect: '4g' },
  { name: '大陆直连 LAX 繁忙时段 · 20 Mbps · 4g · 平均 60s 断一次连接', mbps: 20, rttMs: 300, latency: CN_BUSY_LATENCY, ect: '4g', deathMeanS: 60 },
  { name: '办公室宽带 · 100 Mbps · 4g', mbps: 100, rttMs: 40, latency: OFFICE_LATENCY, ect: '4g', commitMs: [100, 300] },
]

async function loadModule(path) {
  return import(`${pathToFileURL(path).href}?bench=${Math.random()}`)
}

function setupStorage() {
  const storage = () => {
    const values = new Map()
    return { getItem: (k) => values.get(k) ?? null, setItem: (k, v) => values.set(k, String(v)), removeItem: (k) => values.delete(k) }
  }
  globalThis.localStorage = storage()
  globalThis.sessionStorage = storage()
  globalThis.__viteEnv = { VITE_API_URL: 'same-origin' }
  localStorage.setItem('8bitgo.rom.api', 'https://w.test')
  localStorage.setItem('8bitgo.rom.base', 'https://assets.test')
  sessionStorage.setItem('8bitgo.rom.token', 'bench-token')
}

async function runOnce(mod, scenario, sizeMb, seed, workerPartHeader) {
  const rng = mulberry32(seed * 7919 + sizeMb)
  Math.random = mulberry32(seed * 104729 + sizeMb)
  clock.now = 0
  clock.timers.clear()
  const p = { ...base, ...scenario }
  const net = new Net(p, rng)
  const fileSize = sizeMb * 1024 * 1024
  installBrowser(net, rng, { commitMs: p.commitMs, workerPartHeader, fileSize })
  Object.defineProperty(globalThis, 'navigator', {
    value: { hardwareConcurrency: 8, deviceMemory: 8, connection: { effectiveType: scenario.ect, rtt: scenario.rttMs, downlink: scenario.ect === '3g' ? 1.4 : 10 } },
    configurable: true, writable: true,
  })
  // 不带 name / lastModified 的 Blob 不走续传账本（与多 SWF 包里解出的 Blob 一致），省掉真实的摘要 I/O
  const file = { size: fileSize, type: 'application/octet-stream', slice: (a, b) => ({ size: Math.max(0, Math.min(fileSize, b) - a) }) }
  let maxConcurrency = 0
  const t0 = clock.now
  await runUntil(mod.uploadRomMultipart(file, `roms/bench/${sizeMb}.bin`, (_pct, stage) => {
    if (stage?.concurrency) maxConcurrency = Math.max(maxConcurrency, stage.concurrency)
  }))
  return { ms: clock.now - t0, ...net.stats, maxConcurrency }
}

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]

async function main() {
  setupStorage()
  const variants = []
  if (BASELINE_REF) {
    const source = execFileSync('git', ['show', `${BASELINE_REF}:src/services/romMultipart.ts`], { cwd: ROOT, encoding: 'utf8' })
      .replaceAll("from './roms'", `from '${pathToFileURL(join(ROOT, 'src/services/roms.ts')).href}'`)
    const dir = mkdtempSync(join(tmpdir(), 'rom-upload-bench-'))
    const file = join(dir, 'romMultipart.baseline.ts')
    writeFileSync(file, source)
    // 基线是旧 Worker：创建会话不声明分片号请求头
    variants.push({ label: `基线 ${BASELINE_REF}`, mod: await loadModule(file), workerPartHeader: false })
  }
  variants.push({ label: '当前代码 + 新 Worker', mod: await loadModule(join(ROOT, 'src/services/romMultipart.ts')), workerPartHeader: true })
  if (BASELINE_REF) variants.push({ label: '当前代码 + 旧 Worker', mod: variants[variants.length - 1].mod, workerPartHeader: false })
  for (const file of EXTRA) variants.push({ label: file.split('/').pop(), mod: await loadModule(resolve(file)), workerPartHeader: true })

  const rows = []
  for (const scenario of SCENARIOS.filter((s) => !ONLY || s.name.includes(ONLY))) {
    for (const sizeMb of SIZES_MB) {
      const row = { scenario: scenario.name, sizeMb }
      for (const v of variants) {
        const runs = []
        for (let seed = 1; seed <= SEEDS; seed++) runs.push(await runOnce(v.mod, scenario, sizeMb, seed, v.workerPartHeader))
        row[v.label] = {
          medianS: +(median(runs.map((r) => r.ms)) / 1000).toFixed(1),
          mbps: +((sizeMb * 8 * 1.048576) / (median(runs.map((r) => r.ms)) / 1000)).toFixed(1),
          preflights: median(runs.map((r) => r.preflights)),
          maxConcurrency: median(runs.map((r) => r.maxConcurrency)),
          wastedMB: +(median(runs.map((r) => r.wastedBytes)) / 1048576).toFixed(1),
          deaths: median(runs.map((r) => r.deaths)),
        }
      }
      rows.push(row)
      const cells = variants.map((v) => `${v.label}: ${row[v.label].medianS}s (${row[v.label].mbps} Mbps, 预检 ${row[v.label].preflights}, 并发≤${row[v.label].maxConcurrency}${row[v.label].deaths ? `, 断连 ${row[v.label].deaths} 次` : ''}${row[v.label].wastedMB ? `, 白传 ${row[v.label].wastedMB}MB` : ''})`)
      const speedup = BASELINE_REF ? `  ⇒ ×${(row[variants[0].label].medianS / row[variants[1].label].medianS).toFixed(2)}` : ''
      console.log(`${scenario.name} · ${sizeMb}MB\n  ${cells.join('\n  ')}${speedup}`)
    }
  }
  if (args.includes('--json')) console.log(JSON.stringify(rows))
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
