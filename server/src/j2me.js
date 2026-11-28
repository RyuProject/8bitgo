/**
 * J2ME 的 .jar 供给：三个来源，按优先级
 *
 *   1. public/j2me/jar/ 里的本地文件   —— 由 express.static 优先命中，不走这里
 *   2. 玩家临时上传的 jar             —— 存在临时目录，TTL 到期或页面关闭即删
 *   3. 对象存储（R2）上的正式 ROM      —— 转发
 *
 * 为什么要这层：freej2me-web 的加载路径是 cheerpjWebRoot + "/jar/" + 文件名 硬拼出来的，
 * 不能直接给完整 URL 或 blob: 地址，所以 jar 必须能从 <J2ME_PATH>jar/<名字> 取到。
 *
 * ⚠️ 上传接口不需要登录（玩家本来就不一定有账号），所以按「公开攻击面」来防：
 *    体积上限、魔数校验、随机文件名、总量上限、定时清扫、**限流**。
 *
 * ⚠️ 限流是 2026-09-07 补的，之前**一条都没有** —— 这是全站唯一一个
 *    「不需要登录、还往磁盘写文件」的公开端点，而 comments / ratings / collections /
 *    验证码全都既要登录又有限流。没有它的话，一台机器就能把 500MB 的临时空间刷满
 *    （JAR 结构校验挡不住「构造一个合法的空壳 jar」），之后所有玩家上传都是 507；
 *    每次上传还是一次 20MB 的同步写 + 两遍全目录 readdir/stat，等于顺带的事件循环放大器。
 *    release / keepalive 刻意**不**限流：它们要求名字命中 `tmp-<32位十六进制>.jar`
 *    才做任何 IO，猜不到就是一句 204 空转，没有可放大的成本（那个随机名本身就是凭据）。
 */
import { createReadStream } from 'node:fs'
import { stat as statFile } from 'node:fs/promises'
import { TemporaryJarStore } from './temporary-jar-store.js'
import { readResponseBuffer } from './bounded-response.js'
import { envNumber } from './resource-limits.js'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertJarBuffer } from './jar-validation.js'
import { take, clientKey, isMeaningfulIp } from './rateLimit.js'
import { assetBaseUrl } from './site-urls.js'
import { ByteReader, decryptRomPackChunk, deriveRomPackKey, readRomPackHead } from './rom-pack-transcode.js'
import { isRomPackConfigured } from './rom-pack-key.js'

// 公开 R2 域名不是机密，给线上同源 JAR 代理一个可用默认值（默认值和读取逻辑都在
// site-urls.js —— 动态 sitemap 的 <image:loc> 也要用同一个根地址，抄两份就会出现
// 「JAR 代理能取到、sitemap 里的封面地址是空的」这种一边好一边坏的情况）。
const ROM_BASE = assetBaseUrl()
const ROM_PREFIX = (process.env.ROM_PREFIX || 'roms').replace(/^\/+|\/+$/g, '')

/** 临时上传目录。默认在 server/tmp/j2me，可用 J2ME_TMP_DIR 覆盖。 */
export const TMP_DIR = process.env.J2ME_TMP_DIR
  ? path.resolve(process.env.J2ME_TMP_DIR)
  : path.resolve(fileURLToPath(new URL('../tmp/j2me', import.meta.url)))

const MAX_MB = envNumber('J2ME_MAX_UPLOAD_MB', 20, { integer: false, min: 0.001, max: 256 })
const MAX_BYTES = Math.floor(MAX_MB * 1024 * 1024)
/** 兜底清扫：超过这个时间的临时文件一律删除，哪怕浏览器没来得及通知 */
const TTL_MS = envNumber('J2ME_TMP_TTL_MS', 30 * 60_000, { max: 7 * 86400000 })
/** 临时目录总量上限，防止被人当免费网盘刷爆磁盘 */
const MAX_TOTAL_MB = envNumber('J2ME_TMP_TOTAL_MB', 500, { integer: false, min: 0.001, max: 102400 })

/*
  限流额度。数字按「正常玩家玩得舒服、脚本刷不动」定：
  一个人挑 jar 试玩，一分钟内传三五个很正常（换游戏、传错了重传），10 次足够宽；
  一小时 60 次已经远超任何真人。全站那道是**真正的兜底**：反代没透传真实 IP 时
  （Cloudflare 在前面而 nginx 只写了 $remote_addr）所有人会塌缩成同一个 key，
  这时候按 IP 限流会误伤真实用户，所以那一档直接跳过、只留全站闸 ——
  和 codes.js 里发验证码那条路的取舍完全一致。
*/
const UPLOAD_PER_IP_PER_MIN = envNumber('J2ME_UPLOAD_PER_IP_MIN', 10, { max: 100000 })
const UPLOAD_PER_IP_PER_HOUR = envNumber('J2ME_UPLOAD_PER_IP_HOUR', 60, { max: 100000 })
const UPLOAD_GLOBAL_PER_MIN = envNumber('J2ME_UPLOAD_GLOBAL_MIN', 120, { max: 100000 })
const MINUTE = 60_000
const HOUR = 3_600_000
/** 反代没透传真实 IP 时只警告一次，别每次上传刷一行日志 */
let warnedNoRealIp = false

/** 只允许简单文件名，挡掉 ../ 之类的路径穿越 */
const SAFE_NAME = /^[A-Za-z0-9._-]+\.(jar|jad)$/i
/** 临时文件用固定格式的随机名，便于和正式 ROM 区分 */
const TMP_NAME = /^tmp-[a-f0-9]{32}\.jar$/i

/** 解析单段 HTTP 字节范围；CheerpJ 通过 Range 分段读取 JAR，整包 200 会让它直接拒绝启动。 */
function parseJarRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(String(header || '').trim())
  if (!match || (!match[1] && !match[2])) return null

  let start
  let end
  if (!match[1]) {
    const suffix = Number(match[2])
    if (!Number.isSafeInteger(suffix) || suffix <= 0 || size <= 0) return null
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(match[1])
    end = match[2] ? Number(match[2]) : size - 1
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= size) return null
    end = Math.min(end, size - 1)
  }
  return { start, end }
}

/** Worker 的完整 SHA-256 流式响应没有可靠的 HTTP 长度头，只认随校验结果返回的对象长度。 */
function verifiedFullJarLength(response) {
  const raw = response.headers.get('x-8bg-verified-content-length')
  if (raw === null || !/^\d+$/.test(raw)) return null
  const length = Number(raw)
  return Number.isSafeInteger(length) && length > 0 && length <= PROXY_BYTES ? length : null
}

const store = new TemporaryJarStore({ directory: TMP_DIR, maxBytes: MAX_TOTAL_MB * 1024 * 1024, ttlMs: TTL_MS })
const MAX_UPLOADS = envNumber('J2ME_UPLOAD_CONCURRENCY', 4, { max: 64 })
const MAX_PROXIES = envNumber('J2ME_PROXY_CONCURRENCY', 4, { max: 64 })
// CheerpJ 冷启动会并发发出多条 Range；给短暂的回源拥挤留有界等待空间，避免单局的第五条请求被瞬时 503 打断。
const MAX_PROXY_WAITERS = Math.min(Math.max(MAX_PROXIES * 4, 8), 128)
const PROXY_BYTES = Math.floor(envNumber('J2ME_PROXY_MAX_MB', 64, { integer: false, min: 0.001, max: 512 }) * 1024 * 1024)
const PROXY_TIMEOUT = envNumber('J2ME_PROXY_TIMEOUT_MS', 30000, { max: 300000 })
const UPLOAD_LEASE = Symbol('j2meUploadLease')
let activeUploads = 0
let activeProxies = 0
const proxyWaiters = []

function proxySlotRelease() {
  let released = false
  return () => {
    if (released) return
    released = true
    while (proxyWaiters.length) {
      const waiter = proxyWaiters.shift()
      waiter.signal.removeEventListener('abort', waiter.onAbort)
      if (waiter.signal.aborted) {
        waiter.reject(waiter.signal.reason ?? new Error('aborted'))
        continue
      }
      // 名额直接移交给等待者，避免释放与重新占用之间插入无界的新请求。
      waiter.resolve(proxySlotRelease())
      return
    }
    activeProxies--
  }
}

/** 代理满载时短暂排队；客户端断开或达到本请求时限后会立即从队列移除。 */
function acquireProxySlot(signal) {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
  if (activeProxies < MAX_PROXIES) {
    activeProxies++
    return Promise.resolve(proxySlotRelease())
  }
  if (proxyWaiters.length >= MAX_PROXY_WAITERS) return Promise.resolve(null)
  return new Promise((resolve, reject) => {
    const waiter = { signal, resolve, reject, onAbort: null }
    waiter.onAbort = () => {
      const index = proxyWaiters.indexOf(waiter)
      if (index >= 0) proxyWaiters.splice(index, 1)
      signal.removeEventListener('abort', waiter.onAbort)
      reject(signal.reason ?? new Error('aborted'))
    }
    proxyWaiters.push(waiter)
    signal.addEventListener('abort', waiter.onAbort, { once: true })
    // 防止刚检查完 signal 就被同步取消的请求留在队列里。
    if (signal.aborted) waiter.onAbort()
  })
}

// 改完整性策略时换这一代代理 ETag，让更新前可能缓存了坏字节的浏览器先完整重取一次。
function verifiedJarEtag(sourceEtag) {
  const value = String(sourceEtag || '')
  return /^"[^"\r\n]*"$/.test(value)
    ? `"8bg-sha256-v1-${Buffer.from(value).toString('base64url')}"`
    : ''
}
function sourceEtagsForVerifiedJar(value) {
  const tags = String(value || '').match(/(?:W\/)?"8bg-sha256-v1-[A-Za-z0-9_-]+"/g) || []
  return [...new Set(tags.map((tag) => {
    const encoded = tag.replace(/^W\//, '').slice('"8bg-sha256-v1-'.length, -1)
    const decoded = Buffer.from(encoded, 'base64url').toString()
    return verifiedJarEtag(decoded) === `"8bg-sha256-v1-${encoded}"` ? decoded : ''
  }).filter(Boolean))]
}
function clientHasVerifiedJarEtag(value, expected) {
  if (!expected) return false
  const tags = String(value || '').match(/(?:W\/)?"8bg-sha256-v1-[A-Za-z0-9_-]+"/g) || []
  return tags.some((tag) => tag.replace(/^W\//, '') === expected)
}

/** Async cleanup; return value is now a Promise. All internal callers await/catch it. */
export function sweepTmp() { return store.sweep() }
export function startSweeper() {
  const sweep = () => { void sweepTmp().catch(e => console.error('[j2me] 清理失败：', e.message)) }
  sweep()
  const timer = setInterval(sweep, Math.max(60_000, Math.floor(TTL_MS / 3)))
  timer.unref?.()
  return timer
}
function requestName(req) {
  try { return (typeof req.body === 'string' ? JSON.parse(req.body) : req.body)?.name || '' }
  catch { return '' }
}
export async function keepaliveJar(req, res) {
  try { await store.touch(requestName(req)) }
  catch (e) { console.error('[j2me] 续期失败：', e.message) }
  if (!res.destroyed) res.status(204).end()
}

/* ---------------- 上传 ---------------- */

/**
 * POST /api/j2me/upload
 * 请求体就是 jar 的原始字节（Content-Type: application/java-archive）。
 * 用原始 body 而不是 multipart，省掉一个依赖。
 * 返回 { name }，前端拿去拼 run.html?jar=<name>。
 */
/**
 * 上传的闸。**必须挂在 express.raw 之前**（见 index.js 的挂载点）。
 *
 * ## 为什么是一个独立的中间件，而不是 uploadJar 里的头几行
 *
 * 它原来就写在 uploadJar 开头，注释还写着「限流放在最前面 —— 挡掉的请求不该再花
 * 任何 CPU 或磁盘」。但那句话在实际的中间件顺序下**不成立**：
 *
 *     app.post('/api/j2me/upload', express.raw({ limit: 20MB }), uploadJar)
 *                                  └─ 这一步跑完，20MB 已经整个进内存了 ─┘
 *
 * 也就是说被拒的第 121 次请求，和被放行的前 120 次一样，各自先吃掉 20MB。
 * 未认证的内存放大器。拆成独立中间件之后，429 是在读 body 之前发出去的。
 *
 * 顺带补一道 Content-Length 预检：超了直接断连接，不给它机会把字节送完。
 * 这个头可以缺（chunked 传输），缺的时候 express.raw 的 limit 仍然兜着。
 */
export function uploadGate(req, res, next) {
  // 预检：声明了就信，超了当场拒。省掉 20MB 的内存和一次完整的接收
  const len = Number(req.headers['content-length'])
  if (Number.isFinite(len) && len > MAX_BYTES) {
    res.on('finish', () => {
      try {
        req.destroy()
      } catch {
        /* 连接已经没了，无所谓 */
      }
    })
    return res.status(413).json({ error: `jar 不能超过 ${Math.round(MAX_BYTES / 1024 / 1024)}MB` })
  }

  const ip = clientKey(req)
  if (isMeaningfulIp(ip)) {
    const perMin = take(`j2me:up:ip:${ip}`, UPLOAD_PER_IP_PER_MIN, MINUTE)
    if (!perMin.ok) return res.status(429).json({ error: '上传太频繁了，请稍后再试', retryAfter: perMin.retryAfter })
    const perHour = take(`j2me:up:ip:h:${ip}`, UPLOAD_PER_IP_PER_HOUR, HOUR)
    if (!perHour.ok) return res.status(429).json({ error: '上传次数过多，请稍后再试', retryAfter: perHour.retryAfter })
  } else if (!warnedNoRealIp) {
    warnedNoRealIp = true
    console.warn(
      '[j2me] 拿不到真实客户端 IP，按 IP 的上传限流已跳过，只剩全站兜底。' +
        ' 让 nginx 透传真实 IP 即可恢复：proxy_set_header X-Forwarded-For $http_cf_connecting_ip;',
    )
  }
  const global = take('j2me:up:global', UPLOAD_GLOBAL_PER_MIN, MINUTE)
  if (!global.ok) {
    console.warn('[j2me] 全站上传配额已用尽 —— 可能正在被刷，检查 nginx 是否透传了真实 IP')
    return res.status(429).json({ error: '当前上传请求过多，请稍后再试', retryAfter: global.retryAfter })
  }
  if (activeUploads >= MAX_UPLOADS) {
    res.setHeader('Retry-After', '1')
    return res.status(503).json({ error: '上传繁忙，请稍后重试' })
  }
  activeUploads++
  let released = false
  const lease = { processing: false, release: null }
  req[UPLOAD_LEASE] = lease
  const onResponseDone = () => { if (!lease.processing) release() }
  const release = () => {
    if (released) return
    released = true
    activeUploads--
    res.off('finish', onResponseDone)
    res.off('close', onResponseDone)
  }
  lease.release = release
  res.once('finish', onResponseDone)
  res.once('close', onResponseDone)
  next()
}

export async function uploadJar(req, res) {
  if (req[UPLOAD_LEASE]) req[UPLOAD_LEASE].processing = true
  try {
    // ⚠️ 限流和大小预检在 uploadGate 里，它挂在 express.raw **之前**（见 index.js）。
    // 别把那几行搬回来 —— 搬回来就等于「先收 20MB 再说拒绝」。
    const buf = req.body
    if (!Buffer.isBuffer(buf) || buf.length === 0) {
      return res.status(400).json({ error: '请求体为空' })
    }
    if (buf.length > MAX_BYTES) {
      return res.status(413).json({ error: `文件超过 ${MAX_MB} MB` })
    }
    try {
      assertJarBuffer(buf)
    } catch (e) {
      return res.status(400).json({ error: `不是有效的 J2ME JAR：${e.message}` })
    }

    const name = await store.put(buf)
    if (res.destroyed) {
      await store.remove(name)
      return
    }
    res.json({ name, expiresInMs: TTL_MS })
  } catch (e) {
    console.error('[j2me] 上传失败：', e.message)
    if (!res.destroyed && !res.headersSent) {
      res.status(e.code === 'J2ME_QUOTA' ? 507 : 500).json({ error: e.code === 'J2ME_QUOTA' ? '服务器临时空间已满，请稍后再试' : '上传失败' })
    }
  } finally {
    req[UPLOAD_LEASE]?.release()
  }
}

/**
 * POST /api/j2me/release
 * 玩家关闭页面 / 切换游戏时调用。body: { name }
 * 用 POST 而不是 DELETE —— navigator.sendBeacon 只能发 POST。
 * 这是「尽力而为」：真没收到也没关系，上面的定时清扫会兜底。
 */
export async function releaseJar(req, res) {
  try { await store.remove(requestName(req)) }
  catch (e) { console.error('[j2me] 释放失败：', e.message) }
  if (!res.destroyed) res.status(204).end()
}

/* ---------------- 8BG 正式 ROM：服务端解包 ---------------- */

/**
 * `X.8bg.jar` ↔ R2 上的 `roms/java/X.jar.8bg`。
 *
 * 2026-11-10《寂静岭2》大陆玩家两分钟起不来：8BG 的 JAR 以前要在**玩家浏览器**里下载、解密，
 * 再 POST 回本站临时目录（/api/j2me/upload）才能交给 CheerpJ —— 同一份游戏在玩家的上行链路上
 * 又走一遍。大陆宽带实测这一步 23 秒，慢的线路两分钟都传不完。现在由服务端从 R2 取回、解密、
 * 校验后缓存在内存里，玩家只剩 CheerpJ 自己那几次 Range 读取。
 *
 * 名字必须带 `.8bg` 标记：同目录可能还留着迁移前的明文旧包（AGENTS §2.20），按名字猜「先明文、
 * 再 8BG」会把旧版本交给玩家。结尾保持 `.jar`，SAFE_NAME 和 FreeJ2ME 都按扩展名认文件。
 */
export function packedJarKeyName(name) {
  const match = /^([A-Za-z0-9._-]+)\.8bg\.jar$/i.exec(String(name || ''))
  return match ? `${match[1]}.jar.8bg` : ''
}

/** 解好的 JAR 留在内存：CheerpJ 一次开局会对同一份文件发 3～5 个 Range，不能每个都解一遍 */
const PACKED_CACHE_BYTES = Math.floor(envNumber('J2ME_PACKED_CACHE_MB', 64, { integer: false, min: 1, max: 1024 }) * 1024 * 1024)
/** 这么久之内的重复请求直接用缓存；过了就带 If-None-Match 回 R2 问一句，没变就是 304 */
const PACKED_FRESH_MS = 60_000
const packedCache = new Map()
const packedInflight = new Map()
let packedCacheBytes = 0

/** 返回仍可立即复用的已校验字节；一次性读时间，避免缓存刚过期时误绕过回源名额。 */
function freshPackedJar(keyName, now = Date.now()) {
  const entry = packedCache.get(keyName)
  return entry && now - entry.checkedAt < PACKED_FRESH_MS ? entry : null
}

function packedCacheSet(keyName, entry) {
  const old = packedCache.get(keyName)
  if (old) packedCacheBytes -= old.bytes.length
  packedCache.delete(keyName)
  packedCache.set(keyName, entry)
  packedCacheBytes += entry.bytes.length
  for (const [k, v] of packedCache) {
    if (packedCacheBytes <= PACKED_CACHE_BYTES || k === keyName) break
    packedCache.delete(k)
    packedCacheBytes -= v.bytes.length
  }
}

async function decryptPackedJar(buffer) {
  const reader = new ByteReader([buffer][Symbol.iterator]())
  const { header } = await readRomPackHead(reader)
  if (header.originalSize > MAX_BYTES * 4) throw new Error('JAR 过大')
  const key = deriveRomPackKey(header.packageId, header.keyId)
  const parts = []
  for (let index = 0; index < header.chunks.length; index++) {
    const encrypted = await reader.readExactly(header.chunks[index].cipherSize)
    parts.push(await decryptRomPackChunk({ header, key, index, encrypted }))
  }
  const jar = Buffer.concat(parts)
  if (jar.length !== header.originalSize) throw new Error('解包后的 JAR 长度不符')
  assertJarBuffer(jar)
  return jar
}

/** 取（必要时解包）一份 8BG JAR；同一份并发请求只解一次 */
async function loadPackedJar(keyName, signal) {
  const cached = packedCache.get(keyName)
  if (cached && Date.now() - cached.checkedAt < PACKED_FRESH_MS) return cached
  let task = packedInflight.get(keyName)
  if (!task) {
    task = startPackedJarTask(keyName, cached)
    packedInflight.set(keyName, task)
    task.finally(() => {
      if (packedInflight.get(keyName) === task) packedInflight.delete(keyName)
    }).catch(() => {})
  }
  // 共享任务用自己的超时，不吃第一个请求的 signal：以前第一个客户端断开 / 超时会把上游取数中止，
  // 同时在等这一份的其它 Range 请求（CheerpJ 冷启动会并发好几条）全部跟着 502。
  // 每个等待者只拿自己的 signal 跟任务赛跑。
  return raceSignal(task, signal)
}

function raceSignal(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v) },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e) },
    )
  })
}

function startPackedJarTask(keyName, cached) {
  const signal = AbortSignal.timeout(PROXY_TIMEOUT)
  return (async () => {
    const target = `${ROM_BASE}/${ROM_PREFIX}/java/${encodeURIComponent(keyName)}`
    // Node fetch 会自动解压 gzip / br；要求 identity，避免额外编码改变服务端拿到的传输形态。
    const headers = {
      'X-8BG-Verify-Full': 'sha256-v1',
      'accept-encoding': 'identity',
      ...(cached?.etag ? { 'if-none-match': cached.etag } : {}),
    }
    const upstream = await fetch(target, { headers, signal })
    if (upstream.status === 304) {
      if (cached) {
        // 304 不带正文或自定义完整性头；它只续用本进程此前已验过且 ETag 相同的字节。
        cached.checkedAt = Date.now()
        return cached
      }
      await upstream.body?.cancel().catch(() => {})
      throw new Error('上游对没有已校验缓存的请求返回 304')
    }
    if (!upstream.ok) {
      await upstream.body?.cancel().catch(() => {})
      const error = new Error(`上游返回 ${upstream.status}`)
      error.status = upstream.status === 404 ? 404 : 502
      throw error
    }
    if (upstream.headers.get('x-8bg-integrity-verified') !== 'sha256-v1') {
      await upstream.body?.cancel().catch(() => {})
      throw new Error('上游 8BG JAR 缺少完整 SHA-256 校验标记')
    }
    // Worker 的校验流会被边缘层改成 chunked 并移除标准 Content-Length；它在同一份响应里
    // 返回已绑定 R2 ETag 的原始对象长度，避免拿压缩长度或缺失头误判完整包。
    const verifiedLength = verifiedFullJarLength(upstream)
    if (verifiedLength === null) {
      await upstream.body?.cancel().catch(() => {})
      throw new Error('上游 8BG JAR 缺少有效的完整长度校验结果')
    }
    const packed = await readResponseBuffer(upstream, PROXY_BYTES, signal)
    if (packed.length !== verifiedLength) {
      throw new Error('上游 8BG JAR 下载长度不完整')
    }
    const bytes = await decryptPackedJar(packed)
    const entry = {
      bytes,
      etag: upstream.headers.get('etag') || '',
      lastModified: upstream.headers.get('last-modified') || '',
      checkedAt: Date.now(),
    }
    packedCacheSet(keyName, entry)
    return entry
  })()
}

async function servePackedJar(req, res, keyName) {
  if (!ROM_BASE) return res.status(404).send('ROM_BASE_URL 未配置')
  if (!isRomPackConfigured()) return res.status(503).send('服务端没有配置 ROM_PACK_SECRET，无法解包')
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(PROXY_TIMEOUT)])
  const onClose = () => { if (!res.writableEnded) controller.abort(new Error('Client disconnected')) }
  res.once('close', onClose)
  let releaseProxy
  try {
    let entry
    if (activeProxies >= MAX_PROXIES) entry = freshPackedJar(keyName)
    if (!entry) {
      // 只有新鲜缓存可不占回源名额立即返回；过期缓存排入有界队列，避免冷启动 Range 被瞬时 503 截断。
      releaseProxy = await acquireProxySlot(signal)
      if (!releaseProxy) {
        res.setHeader('Retry-After', '1')
        return res.status(503).send('jar 代理繁忙')
      }
      entry = await loadPackedJar(keyName, signal)
    }
    const size = entry.bytes.length
    // 解包后的明文 ETag 跟着 8BG 对象走：重传 ROM 后 R2 的 ETag 变了，这里也跟着变
    const etag = verifiedJarEtag(entry.etag)
    res.setHeader('Content-Type', 'application/java-archive')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Accept-Ranges', 'bytes')
    res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate')
    if (etag) res.setHeader('ETag', etag)
    if (entry.lastModified) res.setHeader('Last-Modified', entry.lastModified)
    if (etag && clientHasVerifiedJarEtag(req.headers['if-none-match'], etag)) return res.status(304).end()
    let start = 0
    let end = size - 1
    let status = 200
    if (req.headers.range) {
      const range = parseJarRange(req.headers.range, size)
      if (!range) {
        res.setHeader('Content-Range', `bytes */${size}`)
        res.setHeader('Content-Length', '0')
        return res.status(416).end()
      }
      ;({ start, end } = range)
      status = 206
      res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`)
    }
    const length = size === 0 ? 0 : end - start + 1
    res.setHeader('Content-Length', String(length))
    if (req.method === 'HEAD' || length === 0) return res.status(status).end()
    return res.status(status).end(entry.bytes.subarray(start, end + 1))
  } catch (e) {
    if (!controller.signal.aborted) console.error(`[j2me] 8BG JAR 解包失败 ${keyName}:`, e.message)
    if (!res.destroyed && !res.headersSent) {
      const status = e.status || (signal.aborted && !controller.signal.aborted ? 504 : 502)
      res.status(status).send(status === 404 ? 'jar 不存在' : 'jar 获取失败')
    }
  } finally {
    res.off('close', onClose)
    releaseProxy?.()
  }
}

/* ---------------- 取 jar ---------------- */

/**
 * GET /j2me/jar/:name
 * 注册在 express.static 之后，所以 public/j2me/jar/ 里已有的文件优先。
 * 这里依次尝试：临时上传目录 -> 对象存储。
 */
export async function j2meJarProxy(req, res) {
  const name = req.params.name || ''
  if (!SAFE_NAME.test(name)) return res.status(400).send('bad name')

  // 1. 玩家临时上传的
  if (TMP_NAME.test(name)) {
    const p = path.join(TMP_DIR, name)
    let exists = false
    try { exists = await store.touch(name) } catch { /* Handled as missing below. */ }
    if (exists) {
      res.setHeader('Content-Type', 'application/java-archive')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('Cache-Control', 'no-store')
      // CheerpJ 的文件系统只用 HTTP Range 取 JAR 的局部字节；不给 206 会让 JVM 判定
      // 「服务器不支持 Range」并终止启动。临时文件也要遵守和 R2 正式 ROM 一样的协议。
      let info
      try { info = await statFile(p) }
      catch (e) {
        if (e.code === 'ENOENT') return res.status(404).send('临时文件已过期')
        // Express 4 不接异步处理器的拒绝：直接 throw 会让请求挂到客户端超时
        console.error('[j2me] 读取临时 JAR 失败：', e)
        return res.status(500).send('临时文件读取失败')
      }
      const size = info.size
      res.setHeader('Accept-Ranges', 'bytes')
      res.setHeader('Last-Modified', info.mtime.toUTCString())

      let start = 0
      let end = size - 1
      let status = 200
      if (req.headers.range) {
        const range = parseJarRange(req.headers.range, size)
        if (!range) {
          res.setHeader('Content-Range', `bytes */${size}`)
          res.setHeader('Content-Length', '0')
          return res.status(416).end()
        }
        ;({ start, end } = range)
        status = 206
        res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`)
      }
      const length = size === 0 ? 0 : end - start + 1
      res.setHeader('Content-Length', String(length))
      if (req.method === 'HEAD' || length === 0) return res.status(status).end()

      const stream = createReadStream(p, { start, end })
      const onClose = () => stream.destroy()
      res.once('close', onClose)
      stream.once('close', () => res.off('close', onClose))
      // pipe 不转发错误。existsSync 与真正 open 之间有窗口，文件可能刚好被
      // release / TTL 清扫删掉 —— 没有这个监听，ENOENT 会变成未捕获异常直接杀掉进程。
      stream.on('error', (err) => {
        console.error('[j2me] 读取临时 jar 失败：', err.message)
        if (!res.headersSent) {
          res.removeHeader('Content-Length')
          res.removeHeader('Content-Range')
          res.status(404).send('临时文件已过期')
        }
        else res.destroy()
      })
      res.status(status)
      return stream.pipe(res)
    }
    return res.status(404).send('临时文件已过期')
  }

  // 2. 对象存储里的 8BG 正式 ROM：服务端解包
  const packedKey = packedJarKeyName(name)
  if (packedKey) return servePackedJar(req, res, packedKey)

  // 3. 对象存储里的明文 JAR
  if (!ROM_BASE) return res.status(404).send('ROM_BASE_URL 未配置')
  const target = `${ROM_BASE}/${ROM_PREFIX}/java/${encodeURIComponent(name)}`
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(PROXY_TIMEOUT)])
  const onClose = () => { if (!res.writableEnded) controller.abort(new Error('Client disconnected')) }
  res.once('close', onClose)
  let releaseProxy
  try {
    releaseProxy = await acquireProxySlot(signal)
    if (!releaseProxy) {
      res.setHeader('Retry-After', '1')
      return res.status(503).send('jar 代理繁忙')
    }
    /*
      J2ME 适配器会丢掉播放地址上的 `?romv=<etag>`（freej2me-web 只接受纯文件名），
      因此代理响应必须每次重验证，避免管理员替换 ROM 后玩家还拿到旧缓存。
      JAR 请求绕过浏览器 ROM loader，代理要求 Worker 对整包逐块校验、对 Range 校验覆盖块，
      然后才交给 CheerpJ；整包响应使用带校验代次的代理 ETag，旧版原始 ETag 只能触发完整重取。
      HEAD 没有正文，不做字节校验。
    */
    const verifyJar = req.method !== 'HEAD' && name.toLowerCase().endsWith('.jar')
    const verifyFullJar = verifyJar && !req.headers.range
    const headers = {}
    if (req.headers.range) headers.range = req.headers.range
    // JAR 由服务端代理给 CheerpJ，不经过浏览器 ROM loader；分段与整包都强制 Worker 要求当前版本清单。
    // Worker 按 Range 覆盖块验证，完整 200 响应则逐块流式验证后才会交给本进程。
    if (verifyJar) {
      headers['X-8BG-Require-Integrity'] = 'sha256-v1'
      headers['X-8BG-Verify-Full'] = 'sha256-v1'
    }
    if (verifyFullJar) {
      const sourceEtags = sourceEtagsForVerifiedJar(req.headers['if-none-match'])
      if (sourceEtags.length) headers['if-none-match'] = sourceEtags.join(', ')
    } else if (!verifyJar && req.headers['if-none-match']) headers['if-none-match'] = req.headers['if-none-match']
    // 旧客户端可能只带日期或原始 ETag；不能据此给未经过新校验流程的缓存回 304。
    if (!verifyJar && req.headers['if-modified-since']) headers['if-modified-since'] = req.headers['if-modified-since']
    if (req.headers['if-range']) headers['if-range'] = req.headers['if-range']
    let upstream = await fetch(target, { headers, signal, method: req.method === 'HEAD' ? 'HEAD' : 'GET' })

    /*
      304 必须在 `upstream.ok` 那道判断**之前**处理：304 不在 2xx 里，
      掉到下面就会变成 `res.status(304).send('上游返回 304')` —— 给 304 带 body
      是不合法的响应，浏览器那边表现成「文件坏了」。
      而且 304 本来就没有 body，不能去 arrayBuffer()、更不能拿去验 JAR。
    */
    if (upstream.status === 304) {
      if (verifyJar && !verifyFullJar) {
        await upstream.body?.cancel().catch(() => {})
        return res.status(502).send('JAR Range 上游意外返回 304')
      }
      const verifiedEtag = verifyFullJar ? verifiedJarEtag(upstream.headers.get('etag')) : ''
      if (verifyFullJar && !clientHasVerifiedJarEtag(req.headers['if-none-match'], verifiedEtag)) {
        // 旧版缓存可能携带了正确 ETag 却保存了损坏正文；不把 Worker 的 304 直接转给它。
        await upstream.body?.cancel().catch(() => {})
        const retryHeaders = { ...headers }
        delete retryHeaders['if-none-match']
        upstream = await fetch(target, { headers: retryHeaders, signal, method: 'GET' })
      } else {
        for (const h of ['last-modified', 'cache-control']) {
          const v = upstream.headers.get(h)
          if (v) res.setHeader(h, v)
        }
        if (verifyFullJar) res.setHeader('ETag', verifiedEtag)
        else {
          const v = upstream.headers.get('etag')
          if (v) res.setHeader('etag', v)
        }
        res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate')
        return res.status(304).end()
      }
    }
    if (upstream.status === 304) {
      for (const h of ['etag', 'last-modified', 'cache-control']) {
        const v = upstream.headers.get(h)
        if (v) res.setHeader(h, v)
      }
      res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate')
      return res.status(502).send('上游重复返回未校验的 304')
    }

    if (!upstream.ok && upstream.status !== 206) {
      await upstream.body?.cancel().catch(() => {})
      return res.status(upstream.status).send(`上游返回 ${upstream.status}`)
    }
    if (req.method === 'HEAD') {
      for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
        const value = upstream.headers.get(h)
        if (value) res.setHeader(h, value)
      }
      res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate')
      await upstream.body?.cancel().catch(() => {})
      return res.status(upstream.status).end()
    }
    if (verifyFullJar && upstream.status !== 200) {
      await upstream.body?.cancel().catch(() => {})
      return res.status(502).send('上游未返回完整 JAR')
    }
    const verifiedFullJarResponse = verifyJar && upstream.status === 200
    if (verifiedFullJarResponse && upstream.headers.get('x-8bg-integrity-verified') !== 'sha256-v1') {
      await upstream.body?.cancel().catch(() => {})
      console.error(`[j2me] 上游 JAR 缺少完整 SHA-256 校验标记 ${name}`)
      return res.status(502).send('上游 JAR 未通过 SHA-256 完整性校验')
    }
    if (verifyJar && upstream.status === 206 && upstream.headers.get('x-8bitgo-integrity-required') !== 'sha256-v1') {
      await upstream.body?.cancel().catch(() => {})
      console.error(`[j2me] 上游 JAR Range 缺少完整性校验标记 ${name}`)
      return res.status(502).send('上游 JAR Range 未通过 SHA-256 完整性校验')
    }
    const verifiedLength = verifiedFullJarResponse ? verifiedFullJarLength(upstream) : null
    if (verifiedFullJarResponse && verifiedLength === null) {
      await upstream.body?.cancel().catch(() => {})
      return res.status(502).send('上游 JAR 缺少有效的完整长度校验结果')
    }
    const body = await readResponseBuffer(upstream, PROXY_BYTES, signal)
    if (verifiedFullJarResponse && body.length !== verifiedLength) {
      // Worker 的完整校验响应由流式边缘代理返回，只接受与清单绑定且和实收字节相等的原始长度。
      return res.status(502).send('上游 JAR 下载长度不完整')
    }
    // 普通完整响应在转给 FreeJ2ME 前先验一次；Range 响应只有局部字节，不能冒充完整 JAR 去验。
    if (upstream.status === 200 && name.toLowerCase().endsWith('.jar')) {
      try {
        assertJarBuffer(body)
      } catch (e) {
        console.error(`[j2me] 上游 JAR 无效 ${name}:`, e.message)
        return res.status(502).send('上游 JAR 已损坏或格式不正确')
      }
    }
    res.status(upstream.status)
    for (const h of ['content-type', 'content-range', 'accept-ranges', 'last-modified']) {
      const v = upstream.headers.get(h)
      if (v) res.setHeader(h, v)
    }
    const proxyEtag = verifiedFullJarResponse ? verifiedJarEtag(upstream.headers.get('etag')) : upstream.headers.get('etag')
    if (proxyEtag) res.setHeader('ETag', proxyEtag)
    // Node fetch 可能已经把 gzip/br 响应解压；沿用上游 Content-Length 会让浏览器只读到半截。
    res.setHeader('Content-Length', String(body.length))
    // 见上面那段：不能强缓存一天，否则重传 ROM 之后玩家还在玩旧包。
    // 每次回来问一句，没变就是一个 304（上面那一支），成本可以忽略。
    res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate')
    res.end(body)
  } catch (e) {
    if (!controller.signal.aborted) console.error('[j2me] jar 代理失败：', e.message)
    if (!res.destroyed && !res.headersSent) res.status(signal.aborted && !controller.signal.aborted ? 504 : 502).send('jar 获取失败')
  } finally {
    res.off('close', onClose)
    releaseProxy?.()
  }
}

export { MAX_BYTES, TTL_MS }
