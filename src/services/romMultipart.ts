/**
 * 大文件分片上传 + 断点续传（后台专用）。
 *
 * ## 为什么存在
 *
 * 后台传 100MB 的游戏时，报的错是「网络错误：无法连接 Worker（检查地址与 CORS）」——
 * 但 Worker 是好的。真实原因是 **Cloudflare 的请求体上限由边缘节点执行**
 * （Free / Pro 100 MB，Business 200 MB，Enterprise 500 MB），超了直接 reset 连接，
 * 浏览器拿不到 413，XHR 只会触发 onerror。Worker 代码一行都没运行 ——
 * 失败时 `npx wrangler tail` 里连一条日志都没有，正是这个原因的指纹。
 *
 * 另一半原因是单发 PUT 本身太脆：国内上行几百 KB/s ~ 几 MB/s，100MB 要占用一条连接好几分钟，
 * 中间任何一次 TCP reset / Wi-Fi 切换 / 代理超时，整个 100MB 从 0 重来。这解释了「有的时候」。
 *
 * 分片把这两件事一起解决：上限按**单个请求**算，8MB 一片离上限很远；断了只重传那一片。
 *
 * ## 账本记在哪
 *
 * R2 的 Workers binding 没有 listParts，complete 时必须由调用方把每一片的
 * {partNumber, etag} 全部报回来。所以「传到哪了」这份账只能记在这边（localStorage）：
 *   - uploadId 和已传分片本身活在 R2 里，跨刷新、跨 Worker 冷启动都在
 *   - 但换浏览器 / 清了站点数据就续不上了，只能重开一次（残留分片由「ROM 存储」页清理）
 *
 * ## 续传的前提：文件身份必须对得上
 *
 * 恢复前校验 文件名 + 字节数 + lastModified + 分片大小 + 内容指纹，五个全中才接着传。
 * 少了这道校验，换了个文件接着传会拼出一个**损坏但看起来正常**的对象 ——
 * 大小对、etag 有、下载下来解压报错，而且完全静默。
 *
 * ## 快慢取决于什么（2026-11-19 取证，详见 AGENTS §2.12）
 *
 * 浏览器对同一个域名只有一条 HTTP/2 连接，几路分片是同一条 TCP 上的几个流：并发不加带宽，
 * 只盖住每片的空档（预检、正文发完后等 R2 提交、新流从 64KB 流控窗口爬坡）。所以要紧的是
 * 「别让链路空着」：分片号走请求头让整次上传只预检一次、开局就两片在途、不被 effectiveType=3g 锁单路、
 * 断连后快速恢复。改这里的调度前后用 `npm run bench:rom-upload -- --baseline-ref <旧提交>` 对比。
 */
import { encodeKey, explainRomStatus, getRomApi, getRomToken, guessUploadType, romUrlForKey } from './roms'
import type { UploadProgress, UploadResult } from './roms'

/**
 * 一片 8MB。R2 的约束是「除最后一片外所有片必须等大，且不小于 5MB，最多 10000 片」，
 * 所以这个值一旦改了，**旧的续传记录就作废**（下面的身份校验会带上 partSize，自动作废）。
 */
export const PART_SIZE = 8 * 1024 * 1024
/**
 * 分片号放在这个请求头里、分片 URL 固定为 `?uploadId=`（Worker 在创建会话时声明支持才用）。
 *
 * 浏览器的 CORS 预检缓存按完整 URL 记。旧写法 `&partNumber=N` 让每一片都是新 URL，每片 PUT 前
 * 都要多等一次 OPTIONS：大陆直连 Cloudflare LAX 实测同一条热连接上预检中位 0.49 秒、平均 1.28 秒、
 * p90 2.6 秒（2026-11-19）。URL 固定后整次上传只预检一次，合并分片的 POST 也复用这条缓存。
 */
export const PART_NUMBER_HEADER = 'X-8BitGo-Part-Number'
/**
 * 一开始就让两片同时在途，不再「首片单路测速」。
 *
 * 浏览器对同一个域名只开一条 HTTP/2 连接，几路 PUT 是同一条 TCP 上的几个流，并发不会多出带宽；
 * 它真正的用处是把每片的空档盖住 —— 正文发完后要等 Worker 把这片写进 R2 再回响应（实测热连接上
 * 一个空请求的往返中位就要 2.9 秒），单路时这段时间链路完全闲着。Cloudflare 给每个新流的初始
 * 流控窗口只有 64KB（实测 SETTINGS_INITIAL_WINDOW_SIZE=65536），新开的流要爬几个 RTT 才跑满，
 * 两路交错能让一路爬坡时另一路在满速。单路测速那一片恰恰同时吃满这两种空档，测出来偏低。
 */
const INITIAL_CONCURRENCY = 2
const MAX_CONCURRENCY = 4
/** 单片重试次数（含首次）。连接级重置需要给浏览器足够时间重建 HTTP/2 会话。 */
const ATTEMPTS = 5
/**
 * 连接断开（status 0）后的恢复节奏：新连接先只放一片，确认能用后回到故障前并发的一半，
 * 此后每成功两片升一档。以前是降到单路、每四片才升一档 —— 从 1 爬回 4 要 12 片（96MB），
 * 而这条线路上连接隔几十 MB 就可能被判死一次（ERR_HTTP2_PING_FAILED），结果几乎整程都在单路。
 */
const RECOVERY_SUCCESS_PARTS = 2
/** 429 / 网关 5xx 是边缘或 R2 在说「慢一点」，比连接断开更该保守：每四片才升一档。 */
const SERVER_RECOVERY_SUCCESS_PARTS = 4
/**
 * 吞吐按最近几片的「聚合」速率算：并发时单片耗时里包含别的流分走的带宽，不能单独拿来算速度。
 */
const RATE_WINDOW_PARTS = 4
const MAX_PARTS = 10000

const STORE_KEY = '8bitgo.rom.multipart'
/** 一周没动过的记录直接丢：那个 uploadId 大概率早就被 R2 清了，留着只会误导 */
const STORE_TTL = 7 * 24 * 60 * 60 * 1000
const STORE_MAX = 20

export interface PendingUpload {
  /** 最终对象 key */
  key: string
  uploadId: string
  /** Worker 那边的标记对象，用来在「ROM 存储」页列出残留 */
  marker: string
  partSize: number
  fileName: string
  fileSize: number
  lastModified: number
  /** 取头、中、尾各 64 KiB 的 SHA-256；旧账本没指纹时不允许续传。 */
  fileFingerprint: string
  /**
   * Worker 创建会话时声明了 PART_NUMBER_HEADER 才有值：分片号走请求头、URL 固定。
   * 旧账本没有这个字段，续传时照旧用查询串 —— 新旧 Worker 都收，不会因为升级断掉续传。
   */
  partNumberHeader?: string
  parts: { partNumber: number; etag: string }[]
  updatedAt: number
}

/** 上传过程里 HTTP 层面的失败。fatal 表示重试没有意义（uploadId 作废、分片对不上） */
class UploadHttpError extends Error {
  status: number
  fatal: boolean
  code: string
  payload: Record<string, unknown> | null
  constructor(message: string, status: number, fatal = false, code = '', payload: Record<string, unknown> | null = null) {
    super(message)
    this.status = status
    this.fatal = fatal
    this.code = code
    this.payload = payload
  }
}

/** complete 的 200 响应无法确认结果；这时不能盲目重试已经可能完成的合并。 */
class CompletionUncertainError extends Error {}

/** 这个 Worker 还没部署分片接口（老版本）。roms.ts 收到它会退回单发 PUT */
export class MultipartUnsupportedError extends Error {}

/**
 * 所有分片和重试共用一个并发闸。一次 HTTP/2 连接级错误会同时打掉多个 XHR；如果每个 XHR
 * 各自立刻重试，就会再次挤进同一条刚重建的连接，形成失败风暴。所以故障后新连接上先只放
 * 一片；它成功了，说明连接已经可用，再回到故障前并发的一半（同一次断连打掉的几片只算一次故障），
 * 之后逐档恢复。闸门只影响正在传输的请求，不改变 R2 uploadId 或已保存的续传账本。
 */
export class MultipartUploadGate {
  private active = 0
  private limit: number
  private readonly preferred: number
  private successStreak = 0
  private calibrated = false
  /** 按最近几片聚合吞吐算出来的合适并发；没有故障时 limit 直接跟着它走。 */
  private target: number
  private measuredMbps = 0
  /** 故障恢复中：before 是出故障那一刻的并发，proven 表示新连接上已经成功过一片。 */
  private recovering: { kind: 'network' | 'server'; before: number; proven: boolean } | null = null
  private readonly recent: Array<{ start: number; end: number; bytes: number }> = []
  private readonly waiters: Array<() => void> = []
  private readonly now: () => number
  private readonly hints: UploadNetworkHints

  constructor(
    preferred = MAX_CONCURRENCY,
    initial = Math.min(INITIAL_CONCURRENCY, preferred),
    now: () => number = monotonicNow,
    hints: UploadNetworkHints = browserUploadNetworkHints(),
  ) {
    this.preferred = Math.max(1, Math.min(MAX_CONCURRENCY, Math.floor(preferred)))
    this.limit = Math.max(1, Math.min(this.preferred, Math.floor(initial)))
    this.target = this.limit
    this.now = now
    this.hints = hints
  }

  private acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active++
      return Promise.resolve()
    }
    return new Promise((resolve) => this.waiters.push(() => {
      this.active++
      resolve()
    }))
  }

  private drain() {
    while (this.active < this.limit && this.waiters.length) this.waiters.shift()?.()
  }

  /** 连接断开 = network；429 / 网关 5xx 说明当前并发压住了边缘或上游 = server。其余错误不动并发。 */
  private failureKind(error: unknown): 'network' | 'server' | null {
    if (typeof error !== 'object' || error === null || !('status' in error)) return null
    const status = Number(error.status)
    if (status === 0) return 'network'
    return status === 429 || status === 502 || status === 503 || status === 504 ? 'server' : null
  }

  private recordSample(startedAt: number, endedAt: number, bytes: number) {
    if (bytes <= 0) return
    this.recent.push({ start: startedAt, end: endedAt, bytes })
    if (this.recent.length > RATE_WINDOW_PARTS) this.recent.shift()
    // 几片重叠传输时，窗口内字节除以「最早开始到最晚结束」才是链路真正交付的速度。
    const windowStart = Math.min(...this.recent.map((sample) => sample.start))
    const windowBytes = this.recent.reduce((sum, sample) => sum + sample.bytes, 0)
    const elapsedMs = Math.max(1, endedAt - windowStart)
    this.measuredMbps = uploadMbps(windowBytes, elapsedMs)
    this.target = Math.min(this.preferred, adaptiveUploadConcurrency(windowBytes, elapsedMs, this.hints))
    this.calibrated = true
  }

  private succeeded() {
    const recovering = this.recovering
    if (!recovering) {
      this.limit = this.target
      return
    }
    if (!recovering.proven) {
      // 新连接上第一片成功：连接确认可用，回到故障前的一半，而不是从单路一档档爬。
      recovering.proven = true
      this.successStreak = 0
      this.limit = Math.max(1, Math.min(this.target, Math.floor(recovering.before / 2)))
    } else if (++this.successStreak >= (recovering.kind === 'server' ? SERVER_RECOVERY_SUCCESS_PARTS : RECOVERY_SUCCESS_PARTS)) {
      this.successStreak = 0
      this.limit++
    }
    if (this.limit >= this.target) {
      this.limit = this.target
      this.recovering = null
    }
  }

  private failed(kind: 'network' | 'server') {
    const recovering = this.recovering
    if (recovering && !recovering.proven) {
      // 同一次断连会把在途的几片一起打掉；新连接还没验证前再来的失败都算这一次，别重复降档。
      if (kind === 'server') recovering.kind = 'server'
      return
    }
    this.recovering = { kind, before: this.limit, proven: false }
    this.limit = 1
    this.successStreak = 0
  }

  async run<T>(task: () => Promise<T>, sampleBytes = 0): Promise<T> {
    await this.acquire()
    const startedAt = this.now()
    try {
      const value = await task()
      this.recordSample(startedAt, this.now(), sampleBytes)
      this.succeeded()
      return value
    } catch (error) {
      const kind = this.failureKind(error)
      if (kind) this.failed(kind)
      throw error
    } finally {
      this.active--
      this.drain()
    }
  }

  snapshot() {
    return {
      active: this.active,
      limit: this.limit,
      target: this.target,
      waiting: this.waiters.length,
      successStreak: this.successStreak,
      calibrated: this.calibrated,
      recovering: this.recovering ? this.recovering.kind : null,
      measuredMbps: this.measuredMbps,
    }
  }
}

export interface UploadNetworkHints {
  saveData?: boolean
  effectiveType?: string
  downlinkMbps?: number
  rttMs?: number
  deviceMemoryGb?: number
  hardwareConcurrency?: number
}

const monotonicNow = () => typeof performance !== 'undefined' ? performance.now() : Date.now()
const uploadMbps = (bytes: number, elapsedMs: number) => bytes > 0 && elapsedMs > 0
  ? (bytes * 8) / (elapsedMs * 1000)
  : 0

function browserUploadNetworkHints(): UploadNetworkHints {
  const navigator = globalThis.navigator as {
    hardwareConcurrency?: number
    deviceMemory?: number
    connection?: { effectiveType?: string; saveData?: boolean; downlink?: number; rtt?: number }
  } | undefined
  return {
    saveData: navigator?.connection?.saveData,
    effectiveType: navigator?.connection?.effectiveType,
    downlinkMbps: navigator?.connection?.downlink,
    rttMs: navigator?.connection?.rtt,
    deviceMemoryGb: navigator?.deviceMemory,
    hardwareConcurrency: navigator?.hardwareConcurrency,
  }
}

/**
 * 用真实分片的聚合吞吐（不额外制造测速对象）选择并发，最多四路，慢网和省流量模式收缩。
 *
 * 并发在 HTTP/2 下不加带宽（同一条 TCP），只负责盖住每片的响应等待和新流的流控爬坡；
 * 高带宽、高 RTT 时爬坡损失最大，所以高带宽不再因为 RTT 高而少开一路。
 *
 * effectiveType 只在**没有真实样本**时参考。Chrome 按 HTTP RTT 估它：大陆直连 Cloudflare LAX
 * 的 RTT 约 300ms，就会被报成 3g，而同一条线实测下载 30 Mbps。以前见 3g 就锁单路，
 * 等于整次上传每片都在空等预检和 R2 提交（下载侧 2026-11-18 踩过同一个坑，见 AGENTS §2.12）。
 */
export function adaptiveUploadConcurrency(
  sampleBytes: number,
  elapsedMs: number,
  hints: UploadNetworkHints = {},
): number {
  const effectiveType = String(hints.effectiveType ?? '').toLowerCase()
  if (hints.saveData || effectiveType === 'slow-2g' || effectiveType === '2g') return 1

  const sampledMbps = uploadMbps(sampleBytes, elapsedMs)
  const hintedMbps = Number.isFinite(hints.downlinkMbps) ? Math.max(0, hints.downlinkMbps ?? 0) : 0
  const mbps = sampledMbps || hintedMbps
  const rtt = Number.isFinite(hints.rttMs) ? Math.max(0, hints.rttMs ?? 0) : 0
  let concurrency = 2
  // 3 Mbps 以下一片 8MB 要二十多秒，响应空档占比已经很小；多一路在途只会让一次断连多丢 8MB。
  if (mbps > 0 && mbps < 3) concurrency = 1
  else if (!sampledMbps && effectiveType === '3g') concurrency = 2
  // 第四路从 12 Mbps 起开（以前 24 Mbps）：scripts/bench-rom-upload.mjs 在 300ms RTT 的模型里，
  // 40 Mbps 时三路只用到 72% 带宽、四路 80%；20 Mbps 两者持平。
  else if (mbps >= 12) concurrency = 4
  else if (mbps >= 8 || rtt >= 180) concurrency = 3

  // 每路 XHR 都可能短暂持有一片请求体；低内存或双核设备不能为了跑满网卡把后台标签页挤死。
  if ((hints.deviceMemoryGb ?? Infinity) <= 2 || (hints.hardwareConcurrency ?? Infinity) <= 2) {
    concurrency = Math.min(concurrency, 2)
  }
  return Math.max(1, Math.min(MAX_CONCURRENCY, concurrency))
}

export function preferredUploadConcurrency(hints: UploadNetworkHints = browserUploadNetworkHints()): number {
  const type = String(hints.effectiveType || '').toLowerCase()
  if (hints.saveData || type === 'slow-2g' || type === '2g') return 1
  if (Number(hints.deviceMemoryGb || Infinity) <= 2 || Number(hints.hardwareConcurrency || 2) <= 2) return 2
  // 这里只给真实测速设硬上限，不拿 3g / downlink 这些下载方向的估计猜上行速度（见 adaptiveUploadConcurrency）。
  return 4
}

/* ---------------- 本地账本 ---------------- */

function readStore(): Record<string, PendingUpload> {
  try {
    const raw = localStorage.getItem(STORE_KEY)
    const data = raw ? (JSON.parse(raw) as Record<string, PendingUpload>) : {}
    return data && typeof data === 'object' ? data : {}
  } catch {
    return {}
  }
}

function writeStore(store: Record<string, PendingUpload>) {
  try {
    // 过期的先丢，再按时间留最近 STORE_MAX 条 —— localStorage 是有配额的，
    // 而这些记录只在「刚失败、马上重传」的窗口里有用
    const now = Date.now()
    const kept = Object.values(store)
      .filter((p) => now - p.updatedAt < STORE_TTL)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, STORE_MAX)
    localStorage.setItem(STORE_KEY, JSON.stringify(Object.fromEntries(kept.map((p) => [p.key, p]))))
  } catch {
    /* 存不下就退化成「不能续传」，不影响这次上传本身 */
  }
}

function saveState(state: PendingUpload) {
  const store = readStore()
  store[state.key] = { ...state, updatedAt: Date.now() }
  writeStore(store)
}

function clearState(key: string) {
  const store = readStore()
  delete store[key]
  writeStore(store)
}

/** 本浏览器记着的未完成上传，新的在前 */
export function listPendingUploads(): PendingUpload[] {
  return Object.values(readStore()).filter((p) => Boolean(p.fileFingerprint)).sort((a, b) => b.updatedAt - a.updatedAt)
}

/** File 才有身份可校验；从 zip 里解出来的 Blob 没有名字和时间，只能不续传 */
function identityOf(file: Blob): { fileName: string; lastModified: number } | null {
  const f = file as File
  if (typeof f.name !== 'string' || !f.name) return null
  if (typeof f.lastModified !== 'number' || !Number.isFinite(f.lastModified)) return null
  return { fileName: f.name, lastModified: f.lastModified }
}

/** 大 ISO 不适合先读完整文件；三处小样本能挡住常见的同名同大小同时间戳误续传。 */
async function fingerprintOf(file: Blob): Promise<string | null> {
  if (!globalThis.crypto?.subtle) return null
  const sample = 64 * 1024
  const offsets = [0, Math.max(0, Math.floor(file.size / 2) - sample / 2), Math.max(0, file.size - sample)]
  try {
    const chunks = await Promise.all(offsets.map((at) => file.slice(at, at + sample).arrayBuffer()))
    const bytes = new Uint8Array(chunks.reduce((n, chunk) => n + chunk.byteLength, 0))
    let at = 0
    for (const chunk of chunks) {
      bytes.set(new Uint8Array(chunk), at)
      at += chunk.byteLength
    }
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
    return [...hash].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  } catch {
    // 设备不支持读取 / 摘要时只禁用续传，正常上传仍可进行。
    return null
  }
}

/**
 * 找出可以接着传的记录。元数据和小样本指纹全中才认。
 */
function resumableFor(key: string, file: Blob, ident: { fileName: string; lastModified: number }, partSize: number, fingerprint: string): PendingUpload | null {
  const found = readStore()[key]
  if (!found || !found.uploadId) return null
  if (found.fileSize !== file.size || found.partSize !== partSize) return null
  if (found.fileName !== ident.fileName || found.lastModified !== ident.lastModified) return null
  if (!found.fileFingerprint || found.fileFingerprint !== fingerprint) return null
  if (!Array.isArray(found.parts)) return null
  const total = Math.max(1, Math.ceil(file.size / partSize))
  // 记录里出现越界的片号说明这份账本已经不可信了，宁可重传
  if (found.parts.some((p) => !p.etag || !Number.isInteger(p.partNumber) || p.partNumber < 1 || p.partNumber > total)) return null
  if (new Set(found.parts.map((p) => p.partNumber)).size !== found.parts.length) return null
  return found
}

/* ---------------- 与 Worker 的四次对话 ---------------- */

interface Ctx {
  api: string
  token: string
}

async function askJson<T>(ctx: Ctx, url: string, init: RequestInit, what: string): Promise<T> {
  let res: Response
  try {
    res = await fetch(url, {
      ...init,
      headers: { Authorization: `Bearer ${ctx.token}`, ...(init.headers ?? {}) },
    })
  } catch {
    // fetch 抛出来的是 TypeError('Failed to fetch')，直接冒出去既难懂又会被当成
    // 「不可重试」。包成 status 0 的网络错误，上面才知道这次是可以续传的
    throw new UploadHttpError(`${what}失败：无法连接 Worker（网络中断或跨域被拒）`, 0)
  }
  const data = (await res.json().catch(() => null)) as (T & { error?: string; fatal?: boolean; code?: string }) | null
  if (!res.ok) {
    // 老版本 Worker 上，对着一个 key 发 POST 只会得到 405 / 404 —— 那是「没部署分片接口」，
    // 不是「上传失败」，要能和真失败区分开
    if (res.status === 404 || res.status === 405) throw new MultipartUnsupportedError(what)
    throw new UploadHttpError(
      data?.error || explainRomStatus(res.status, what).message,
      res.status,
      Boolean(data?.fatal),
      typeof data?.code === 'string' ? data.code : '',
      data && typeof data === 'object' ? data as Record<string, unknown> : null,
    )
  }
  // 地址填成了本站域名时会落到 SSR 兜底路由，回的是 200 + 一个 HTML 页面（roms.ts 里
  // 那个「200 + HTML」的坑）。这里拿不到 JSON 就必须报错，否则后面读 data.uploadId 才炸
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new UploadHttpError(`${what}失败：Worker 返回的不是有效 JSON（地址是不是填成了站点域名？）`, res.status)
  }
  return data
}

async function createUpload(ctx: Ctx, key: string, file: Blob, ident: { fileName: string; lastModified: number } | null, partSize: number, fingerprint: string): Promise<PendingUpload> {
  const data = await withRetry(
    async () => {
      try {
        return await askJson<{ uploadId: string; marker: string; partNumberHeader?: unknown }>(
          ctx,
          `${ctx.api}/${encodeKey(key)}?uploads`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            // contentType 只有开始时能设，complete() 不收 —— 漏了封面图会变成提示下载
            body: JSON.stringify({ contentType: file.type || guessUploadType(key), size: file.size, name: ident?.fileName ?? '' }),
          },
          '开始分片上传',
        )
      } catch (error) {
        // Worker 创建会话后若写续传标记失败且首次 abort 也失败，会把 uploadId 一并返回。
        // 先尝试清理并确认成功，才允许重试；否则再建一个会话会留下更多无法续传的残片。
        if (error instanceof UploadHttpError && error.code === 'multipart_marker_write_failed' && error.payload?.cleanupRequired === true) {
          const uploadId = error.payload.uploadId
          const marker = error.payload.marker
          if (typeof uploadId === 'string' && uploadId && typeof marker === 'string' && marker.startsWith('_uploads/')) {
            try {
              await abortUpload(ctx, key, uploadId, marker)
            } catch (cleanupError) {
              throw new Error(`${error.message}；自动清理仍未确认，请到「ROM 存储」检查残留分片（${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}）`)
            }
          } else {
            throw new Error(`${error.message}；Worker 返回的清理信息无效，请到「ROM 存储」检查残留分片`)
          }
        }
        throw error
      }
    },
    3,
    (error) => error instanceof UploadHttpError && !error.fatal && error.status === 503 &&
      (error.code === 'storage_unavailable' || error.code === 'multipart_marker_write_failed'),
  )
  if (typeof data.uploadId !== 'string' || !data.uploadId || typeof data.marker !== 'string' || !data.marker.startsWith('_uploads/')) {
    throw new Error('Worker 未返回有效的 uploadId 或残留标记；请核查 Worker 地址和版本')
  }
  return {
    key,
    uploadId: data.uploadId,
    marker: data.marker ?? '',
    partSize,
    fileName: ident?.fileName ?? '',
    fileSize: file.size,
    lastModified: ident?.lastModified ?? 0,
    fileFingerprint: fingerprint,
    // 只认这一个固定头名：响应里写别的值也不会让前端往请求里塞任意头。
    ...(data.partNumberHeader === PART_NUMBER_HEADER ? { partNumberHeader: PART_NUMBER_HEADER } : {}),
    parts: [],
    updatedAt: Date.now(),
  }
}

/**
 * 分片 PUT 的地址。支持请求头分片号的会话里，整次上传都是同一个 URL（与合并分片的 POST 相同），
 * 浏览器只预检一次；旧账本 / 旧 Worker 仍把分片号放在查询串里。
 */
export function partUploadUrl(api: string, state: Pick<PendingUpload, 'key' | 'uploadId' | 'partNumberHeader'>, partNumber: number): string {
  const base = `${api}/${encodeKey(state.key)}?uploadId=${encodeURIComponent(state.uploadId)}`
  return state.partNumberHeader === PART_NUMBER_HEADER ? base : `${base}&partNumber=${partNumber}`
}

/** 传一片。用 XHR 而不是 fetch：只有 XHR 能报上传进度 */
function putPart(ctx: Ctx, state: PendingUpload, partNumber: number, blob: Blob, onLoaded: (bytes: number) => void): Promise<string> {
  const url = partUploadUrl(ctx.api, state, partNumber)
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('PUT', url)
    xhr.setRequestHeader('Authorization', `Bearer ${ctx.token}`)
    xhr.setRequestHeader('Content-Type', 'application/octet-stream')
    if (state.partNumberHeader === PART_NUMBER_HEADER) xhr.setRequestHeader(PART_NUMBER_HEADER, String(partNumber))

    /**
     * 卡死检测。XHR 自带的 timeout 是「整片的总时长」，上行慢的时候会把正常的传输也判死；
     * 这里改成盯**有没有进展**：45 秒一个字节都没动就主动 abort，交给外面重试这一片。
     * 没有它的话，一条半死的连接能把整次上传永远挂在那儿（正是「传一半没反应」那种现象）。
     */
    let lastAt = Date.now()
    const watchdog = window.setInterval(() => {
      if (Date.now() - lastAt > 45_000) {
        window.clearInterval(watchdog)
        xhr.abort()
      }
    }, 5_000)
    const done = () => window.clearInterval(watchdog)

    xhr.upload.onprogress = (e) => {
      lastAt = Date.now()
      if (e.lengthComputable) onLoaded(e.loaded)
    }
    xhr.onerror = () => {
      done()
      reject(new UploadHttpError('上传连接被浏览器或边缘网络重置', 0))
    }
    xhr.onabort = () => {
      done()
      reject(new UploadHttpError('这一片 45 秒没有任何进展，已中断重试', 0))
    }
    xhr.onload = () => {
      done()
      const data = (() => {
        try {
          return JSON.parse(xhr.responseText) as { etag?: string; error?: string; fatal?: boolean }
        } catch {
          return null
        }
      })()
      if (xhr.status >= 200 && xhr.status < 300 && data?.etag) {
        onLoaded(blob.size)
        resolve(data.etag)
        return
      }
      if (xhr.status === 404 || xhr.status === 405) {
        reject(new MultipartUnsupportedError('传分片'))
        return
      }
      reject(new UploadHttpError(data?.error || explainRomStatus(xhr.status, '传分片').message, xhr.status, Boolean(data?.fatal)))
    }
    xhr.send(blob)
  })
}

/** 这些状态码重试多少次都一样：口令不对、片太大、uploadId 作废 */
function retryable(err: unknown): boolean {
  if (err instanceof MultipartUnsupportedError) return false
  if (!(err instanceof UploadHttpError)) return false
  if (err.fatal) return false
  return !(err.status === 400 || err.status === 401 || err.status === 403 || err.status === 409 || err.status === 413)
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** 可重试的错误就退避重试，其余立刻抛 */
async function withRetry<T>(run: () => Promise<T>, attempts: number, shouldRetry: (error: unknown) => boolean = retryable): Promise<T> {
  let last: unknown
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await sleep(600 * 2 ** (i - 1) + Math.random() * 400)
    try {
      return await run()
    } catch (err) {
      last = err
      if (!shouldRetry(err)) throw err
    }
  }
  throw last
}

async function putPartWithRetry(ctx: Ctx, state: PendingUpload, partNumber: number, blob: Blob, onLoaded: (bytes: number) => void, gate: MultipartUploadGate): Promise<string> {
  let last: unknown
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    // 连接级错误后不能在几百毫秒内把多条 PUT 一起塞回刚重建的 HTTP/2 会话。
    if (attempt > 0) await sleep(Math.min(12_000, 1_500 * 2 ** (attempt - 1)) + Math.random() * 1_000)
    try {
      return await gate.run(() => putPart(ctx, state, partNumber, blob, onLoaded), blob.size)
    } catch (err) {
      last = err
      // 重试要从 0 字节重新算这一片的进度，否则进度条会往前虚报
      onLoaded(0)
      if (!retryable(err)) throw err
    }
  }
  throw last
}

async function completeUpload(ctx: Ctx, state: PendingUpload): Promise<number> {
  const data = await askJson<{ ok: boolean; key: string; size: number }>(
    ctx,
    `${ctx.api}/${encodeKey(state.key)}?uploadId=${encodeURIComponent(state.uploadId)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        parts: [...state.parts].sort((a, b) => a.partNumber - b.partNumber),
        marker: state.marker,
      }),
    },
    '合并分片',
  )
  if (data.ok !== true || data.key !== state.key) {
    // 200 但缺少确认字段时，合并可能已发生；重复 complete 可能把真实成功说成失败。
    throw new CompletionUncertainError(`Worker 未确认 ${state.key} 的分片合并；请到「ROM 存储」核查对象`)
  }
  const size = Number(data?.size)
  if (!Number.isSafeInteger(size) || size !== state.fileSize) {
    // R2 已合并成功，不能再重试 complete；更不能把错误大小假装成原文件大小去绑定。
    throw new CompletionUncertainError(`R2 已完成上传，但对象大小是 ${data?.size ?? '未知'} 字节，原文件是 ${state.fileSize} 字节；请到「ROM 存储」核查这个 key`)
  }
  return size
}

async function abortUpload(ctx: Ctx, key: string, uploadId: string, marker: string): Promise<void> {
  const qs = new URLSearchParams({ uploadId })
  if (marker) qs.set('marker', marker)
  const data = await askJson<{ ok: boolean }>(ctx, `${ctx.api}/${encodeKey(key)}?${qs.toString()}`, { method: 'DELETE' }, '清理分片')
  if (data.ok !== true) throw new Error('Worker 未确认分片清理成功')
}

/* ---------------- 主流程 ---------------- */

/**
 * 分片上传一个文件；同一个 key + 同一个文件时自动从上次断掉的地方接着传。
 *
 * 失败时**故意保留**本地续传记录：管理员重新选同一个文件再点一次上传，
 * 就从下一片开始，不用把已经传上去的几十 MB 再传一遍。
 * 只有「这次上传已经作废」（uploadId 过期、分片对不上）才会清掉记录并 abort ——
 * 否则会卡在「续传 → 失败 → 续传」的死循环里。
 */
export async function uploadRomMultipart(file: Blob, key: string, onProgress?: UploadProgress): Promise<UploadResult> {
  const ctx: Ctx = { api: getRomApi(), token: getRomToken() }
  const partSize = PART_SIZE
  const total = Math.max(1, Math.ceil(file.size / partSize))
  if (total > MAX_PARTS) throw new Error(`文件太大：${total} 片超过 R2 的 10000 片上限`)

  const ident = identityOf(file)
  const fingerprint = ident ? await fingerprintOf(file) : null
  const resumable = Boolean(ident && fingerprint)
  const resumedState = ident && fingerprint ? resumableFor(key, file, ident, partSize, fingerprint) : null
  const state = resumedState ?? (await createUpload(ctx, key, file, ident, partSize, fingerprint ?? ''))
  const resumed = resumedState ? resumedState.parts.length : 0
  if (resumable) saveState(state)
  const preferredConcurrency = preferredUploadConcurrency()
  const uploadGate = new MultipartUploadGate(preferredConcurrency)

  /** 除最后一片外都是 partSize —— R2 要求「除末片外等大」，这也是身份校验要带上 partSize 的原因 */
  const sizeOfPart = (n: number) => Math.min(partSize, file.size - (n - 1) * partSize)
  const finished = new Set(state.parts.map((p) => p.partNumber))
  /** 每片当前已上传的字节数（含正在传的那几片），进度条按它们的和算 */
  const loaded = new Map<number, number>()
  let loadedBytes = 0
  for (const n of finished) {
    const bytes = sizeOfPart(n)
    loaded.set(n, bytes)
    loadedBytes += bytes
  }

  // XHR 在四路并发时一秒可触发数百次 progress。旧实现每次都遍历所有分片并触发 React 更新，
  // 大 ROM 会把主线程浪费在 O(分片数 × 事件数) 的求和与渲染上，反过来拖慢加密和网络回调。
  // 改为按差值维护总量，并把 UI 限到约 12fps；每片完成和最终完成仍强制即时上报。
  let lastReportedAt = 0
  let reportTimer: number | null = null
  const emitProgress = () => {
    reportTimer = null
    lastReportedAt = performance.now()
    // 封顶 99%：合并分片还要花一两秒，先跳到 100% 再卡住会让人以为卡死了
    const pct = Math.min(99, Math.round((loadedBytes / Math.max(1, file.size)) * 100))
    const network = uploadGate.snapshot()
    onProgress?.(pct, {
      parts: total,
      done: finished.size,
      resumed,
      concurrency: network.limit,
      measuredMbps: network.calibrated ? network.measuredMbps : undefined,
    })
  }
  const report = (force = false) => {
    const elapsed = performance.now() - lastReportedAt
    if (force || elapsed >= 80) {
      if (reportTimer !== null) window.clearTimeout(reportTimer)
      emitProgress()
      return
    }
    if (reportTimer === null) reportTimer = window.setTimeout(emitProgress, 80 - elapsed)
  }
  const setLoaded = (n: number, bytes: number) => {
    const previous = loaded.get(n) ?? 0
    const safe = Math.max(0, Math.min(sizeOfPart(n), bytes))
    if (safe === previous) return
    loaded.set(n, safe)
    loadedBytes += safe - previous
    report()
  }
  const stopScheduledReport = () => {
    if (reportTimer !== null) window.clearTimeout(reportTimer)
    reportTimer = null
  }
  report(true)

  const queue = Array.from({ length: total }, (_, i) => i + 1).filter((n) => !finished.has(n))
  let failure: unknown = null

  const runner = async () => {
    for (;;) {
      if (failure) return
      const n = queue.shift()
      if (n === undefined) return
      const start = (n - 1) * partSize
      const blob = file.slice(start, start + sizeOfPart(n))
      try {
        const etag = await putPartWithRetry(ctx, state, n, blob, (bytes) => {
          setLoaded(n, bytes)
        }, uploadGate)
        state.parts.push({ partNumber: n, etag })
        finished.add(n)
        setLoaded(n, sizeOfPart(n))
        // 每传完一片就落一次账：浏览器崩了 / 关了页面也只丢正在传的那几片
        if (resumable) saveState(state)
        report(true)
      } catch (err) {
        failure = err
        return
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(preferredConcurrency, Math.max(1, queue.length)) }, () => runner()))
  if (failure) {
    stopScheduledReport()
    throw await explainFailure(failure, ctx, state, total, resumable)
  }

  let size: number
  try {
    // 值得多试两次：分片全都已经在 R2 上了，只差这一个请求，
    // 因为一次网络抖动就把几十 MB 判成失败太可惜
    size = await withRetry(() => completeUpload(ctx, state), 3)
  } catch (err) {
    if (err instanceof CompletionUncertainError) {
      clearState(key)
      throw err
    }
    throw await explainFailure(err, ctx, state, total, resumable)
  }

  stopScheduledReport()
  clearState(key)
  const network = uploadGate.snapshot()
  onProgress?.(100, {
    parts: total,
    done: total,
    resumed,
    concurrency: network.limit,
    measuredMbps: network.calibrated ? network.measuredMbps : undefined,
  })
  return { key, url: romUrlForKey(key), size }
}

/**
 * 把失败翻译成人话，并决定「这次上传还能不能续」。
 *
 * 不能续的三种情况都要 abort，否则分片在 R2 默认 7 天中止前仍占用存储；
 * 自定义生命周期可能更长（binding 没有 listMultipartUploads，只能靠标记对象）：
 *   1. Worker 还没部署分片接口 —— 上层会退回单发 PUT，这个 uploadId 不会再被用到
 *   2. uploadId 作废 / 分片对不上（fatal）—— 再续也只会在 complete 那步失败
 *   3. 文件没有身份可校验（从 zip 解出来的 Blob）—— 本来就不支持续传
 */
async function explainFailure(err: unknown, ctx: Ctx, state: PendingUpload, total: number, resumable: boolean): Promise<unknown> {
  // 口令不对 / 过期是**可以修好**的，不能因此把已经传上去的分片扔掉 ——
  // 填对口令重新点一次就能接着传，abort 掉才是真的白传
  const authProblem = err instanceof UploadHttpError && (err.status === 401 || err.status === 403)
  const fatal =
    !authProblem &&
    (err instanceof MultipartUnsupportedError || (err instanceof UploadHttpError && (err.fatal || !retryable(err))))
  let cleanupConfirmed = true
  if (!resumable || fatal) {
    try {
      await abortUpload(ctx, state.key, state.uploadId, state.marker)
    } catch {
      cleanupConfirmed = false
    }
    clearState(state.key)
  } else {
    saveState(state)
  }

  if (err instanceof MultipartUnsupportedError && cleanupConfirmed) return err
  const base = err instanceof Error ? err.message : String(err)
  const at = `已传 ${state.parts.length}/${total} 片`
  if (!cleanupConfirmed) return new Error(`${base}（${at}；自动清理未确认，请到「ROM 存储」检查残留分片）`)
  if (!resumable) return new Error(`${base}（${at}，这次的分片已清理）`)
  if (fatal) return new Error(`${base}（本次分片上传已作废，续传记录已清理，请重新上传）`)
  return new Error(`${base}（${at}；重新选同一个文件再点上传，会从第 ${state.parts.length + 1} 片继续）`)
}

/* ---------------- 残留清理（「ROM 存储」页用） ---------------- */

export interface OrphanUpload {
  marker: string
  key: string
  uploadId: string
  size: number
  name: string
  at: string
}

/**
 * 列出桶里所有未完成的分片上传。
 *
 * 数据来自 Worker 写的标记对象，所以**跨浏览器可见** ——
 * 本地那份 localStorage 记录只够自己续传，别人机器上失败留下的残留得靠这个才看得见。
 */
export async function listOrphanUploads(): Promise<OrphanUpload[]> {
  const api = getRomApi()
  const token = getRomToken()
  if (!api || !token) return []
  const uploads: OrphanUpload[] = []
  const seen = new Set<string>()
  let cursor = ''
  for (;;) {
    const url = `${api}/multipart${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' })
    // 老版本 Worker 没这个接口，当成「没有残留」，不要在页面上报错。
    if ((res.status === 404 || res.status === 405) && !cursor) return []
    if (!res.ok) throw explainRomStatus(res.status, '读取未完成的分片上传')
    const data = (await res.json()) as { uploads?: OrphanUpload[]; truncated?: boolean; cursor?: string }
    uploads.push(...(data.uploads ?? []))
    if (!data.truncated) return uploads.sort((a, b) => String(b.at).localeCompare(String(a.at)))
    if (!data.cursor || seen.has(data.cursor)) throw new Error('R2 残留列表分页中断；请刷新后重试，当前列表不完整')
    seen.add(data.cursor)
    cursor = data.cursor
  }
}

/** 放弃一次残留的分片上传：R2 里的分片和标记一起清掉，本地记录也顺手删了 */
export async function abortOrphanUpload(item: OrphanUpload): Promise<void> {
  const ctx: Ctx = { api: getRomApi(), token: getRomToken() }
  if (item.key && item.uploadId) {
    await abortUpload(ctx, item.key, item.uploadId, item.marker)
  } else if (item.marker) {
    // 标记里连 key 都没有（不该出现，除非被手工改过）：至少把标记删掉，别让列表永远清不空
    const data = await askJson<{ ok: boolean }>(ctx, `${ctx.api}/multipart?marker=${encodeURIComponent(item.marker)}`, { method: 'DELETE' }, '清理残留标记')
    if (data.ok !== true) throw new Error('Worker 未确认残留标记清理成功')
  }
  const local = readStore()[item.key]
  if (local?.uploadId === item.uploadId) clearState(item.key)
}
