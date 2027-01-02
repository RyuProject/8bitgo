/**
 * 8BitGo ROM Worker: public GET/HEAD; Bearer-protected PUT/DELETE/list/bulk/multipart.
 * Bucket names, endpoints, JSON success fields and thumbnail fallback are preserved.
 * Full audit / changed semantics are in AUDIT.md. Public ROM / BIOS responses with a published
 * ETag-bound SHA-256 manifest are marked for verification; newly marked objects fail closed.
 */
import {
  HttpError, json, encoder, positiveInt, declaredLength, readJson, writeBody,
  corsHeaders, authorizedAsync, userSubmissionCredential, aiGameImportPartCredential, createUploadPartTicket, verifyUploadPartTicket,
  listAcross, storageFailure, isMissingMultipartUpload,
} from './common.js'
import { parseRange, r2BodyResponseInit, serveObject } from './http.js'
import { handleHtml5, html5Cors, html5Host } from './html5.js'

const RESERVED = new Set(['', 'ping', 'list', 'multipart', 'bulk', 'integrity', 'ai-import-promote'])
const MULTIPART_PREFIX = '_uploads/'
const INTEGRITY_PREFIX = '_integrity/'
const INTEGRITY_BLOCK_BYTES = 2 * 1024 * 1024
const INTEGRITY_MAX_BLOCKS = 2560
const INTEGRITY_BACKFILL_BLOCK_BYTES = INTEGRITY_BLOCK_BYTES
const INTEGRITY_MANIFEST_MISS_TTL_MS = 30_000
const INTEGRITY_MANIFEST_PRESENCE_MAX_ENTRIES = 512
const INTEGRITY_HASH = /^[a-f0-9]{64}$/
const INTEGRITY_OBJECT_VERSION_HEADER = 'X-8BitGo-Integrity-Object-Version'
const MAX_PART_BYTES = 32 * 1024 * 1024
const MAX_JSON_BYTES = 2 * 1024 * 1024
const PART_NUMBER_HEADER = 'X-8BG-Part-Number'
/*
 * 缓存策略分两档，判据是**请求 URL 有没有版本戳** —— 这两类素材在本站的行为完全不同：
 *
 *   带 `?romv=<etag>` / `?v=<…>`：内容寻址。站点拼播放地址时会把对象 ETag 拼进去
 *     （src/services/roms.ts 的 probeRomUrl → src/emulator/romCache.ts 的 romCacheKey），
 *     覆盖 R2 上同一个 key 之后 etag 变、URL 跟着变 —— 所以长缓存是**安全**的。
 *
 *   不带版本戳：可变 key。封面 / 视频 / logo 走的就是这条路（romUrlForKey 只拼
 *     `covers/xxx.webp`），而且后台替换封面时**故意复用同一个 key**（GameForm 里
 *     baseKey 的注释）。这种 URL 给长 max-age 的后果是「管理员换了封面，
 *     玩家半个月看到的还是旧图」，所以只能短缓存 + 重验证。
 *
 * 为什么不是 max-age=0：首页一屏十几张封面（有的还是自动播的视频），每次导航都重验证
 * 会把这些小图拖成一串串行往返，正好抵消掉封面预加载那套优化。300s/600s 这个窗口
 * 能把一次浏览会话里的重复请求全吃掉，同时把「换了封面多久生效」压在 10 分钟以内
 * （浏览器 5 分钟、边缘 10 分钟）。
 *
 * 两档都能用环境变量覆盖（OBJECT_CACHE_CONTROL / VERSIONED_CACHE_CONTROL），
 * 改策略不必改代码重新部署。
 */
const DEFAULT_CACHE_CONTROL = 'public, max-age=300, s-maxage=600, must-revalidate'
const VERSIONED_CACHE_CONTROL = 'public, max-age=86400, s-maxage=2592000, stale-while-revalidate=86400'
const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, s-maxage=31536000, immutable'
const SOCKDRIVE_VERSION_SUFFIX = /(?:^|[-_.])(?:v\d+(?:[-_.][a-z0-9]+)*|[a-f0-9]{8,64})$/i
const ROM_DOWNLOAD_RANGE_BYTES = 8 * 1024 * 1024
const PSP_RANGE_BYTES = 2 * 1024 * 1024
const MIR2_MAP_RANGE_BYTES = 1024 * 1024
const MIR2_DATA_RANGE_BYTES = 256 * 1024
const MIR2_RANGE_CACHE_TTL_SECONDS = 60
const RANGE_CACHE_PARAM = '__8bg_edge_range'
const RANGE_CACHE_HEADER = 'X-8BitGo-Stored-Range'
const RANGE_CACHE_CLIENT_CONTROL_HEADER = 'X-8BitGo-Client-Cache-Control'
// Worker 只缓存清单对象的存在状态，不解析大清单；浏览器或 Node 端读取并验证 JSON 与 ROM 摘要。
const integrityManifestPresence = new Map()
const integrityManifestPresenceLoads = new Map()

/*
 * 下载域名（download.8bitgo.com，DNS 不走代理、CNAME 到优选域名）上的明文 ROM 转发。
 *
 * 客户端拿开放平台凭据走 /api/open/v1/rom-plain/{grant}，把主机名换成下载域名，
 * 就能借优选线路取明文。凭据校验、按应用 / 按票 / 按 IP 限流、8BG 解密全部留在源站做，
 * Worker 只原样转发 —— 访问控制不因为换了域名而变弱，Worker 也不持有 ROM 密钥。
 *
 * 只放行这三类路径：其它 /api/* 一律 404。下载域名是给客户端取文件用的，
 * 不能变成绕开主站 Cloudflare 规则的整站后门（登录、后台、写接口都不该从这里进）。
 * /api/diag 是主站上本来就公开的只读诊断，留着用来核对源站看到的客户端 IP。
 *
 * 不转发 Cookie / Authorization：凭据在 URL 里，带上登录态只会扩大泄露面。
 * 响应一律不进 Worker 边缘缓存（源站本身回 private, no-store）。
 */
const PLAIN_PROXY_PATH = /^\/api\/open\/v1\/(?:rom-plain\/[^/]+|bundle-plain\/[^/]+\/.+)$|^\/api\/diag$/
const PLAIN_PROXY_HEADER_TIMEOUT_MS = 30_000
const PLAIN_PROXY_FORWARD_HEADERS = [
  'Range', 'If-Range', 'Origin', 'User-Agent', 'Accept',
  'Access-Control-Request-Method', 'Access-Control-Request-Headers',
]

function plainProxyHost(url, env) {
  if (!env.PLAIN_PROXY_ORIGIN) return false
  const configured = String(env.PLAIN_PROXY_HOSTS || '').trim().toLowerCase()
  const hostname = url.hostname.toLowerCase()
  if (!configured) return false
  if (!configured.includes(',')) return configured === hostname
  return configured.split(',').some((host) => host.trim() === hostname)
}

async function proxyPlainDownload(request, env, url, cors) {
  if (!PLAIN_PROXY_PATH.test(url.pathname)) return json({ error: 'not found' }, cors, 404)
  if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return methodNotAllowed(cors, 'GET, HEAD, OPTIONS')
  const origin = new URL(env.PLAIN_PROXY_ORIGIN)
  const target = new URL(url.pathname + url.search, origin)
  const headers = new Headers({ 'Accept-Encoding': 'identity' })
  for (const name of PLAIN_PROXY_FORWARD_HEADERS) {
    const value = request.headers.get(name)
    if (value) headers.set(name, value)
  }
  // Worker 子请求到源站时 CF-Connecting-IP 会变成 Worker 出口（2026-11-16 实测），
  // 源站按 IP 的限流就成了全员共用一个额度。带上真实客户端 IP 和共享密钥，源站只在
  // 密钥对上时才采信（server/src/download-proxy.js）。没配密钥就不带，源站照旧按出口算。
  const clientIp = request.headers.get('CF-Connecting-IP')
  if (env.PLAIN_PROXY_SECRET && clientIp) {
    headers.set('X-8BitGo-Proxy-Key', env.PLAIN_PROXY_SECRET)
    headers.set('X-8BitGo-Client-IP', clientIp)
  }
  // redirect: manual —— 源站若回 302（例如未来改成预签名直链），交给客户端自己跟，
  // 不在 Worker 里替它跟到别的主机。
  // 只限「等响应头」的时长：源站挂住时以前要等到平台 100 秒上限才断，客户端一直转圈。
  // 响应头到了就清掉定时器，大文件正文不受这个时限影响。
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('upstream header timeout')), PLAIN_PROXY_HEADER_TIMEOUT_MS)
  let upstream
  try {
    upstream = await fetch(target, { method: request.method, headers, redirect: 'manual', signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
  const out = new Headers(upstream.headers)
  // 下载域名上不给源站种 Cookie：凭据在 URL 里，这条路本来就不该带任何登录态
  out.delete('Set-Cookie')
  out.set('Cache-Control', 'private, no-store')
  out.set('X-8BitGo-Plain-Proxy', '1')
  return new Response(request.method === 'HEAD' ? null : upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: out,
  })
}

/**
 * Sockdrive 的版本在路径里而不在查询串里。只把严格版本目录下的固定产物视为不可变，
 * 避免把同目录的说明文件或误上传内容也永久钉进边缘缓存。
 */
function immutableSockdrivePath(pathname) {
  const parts = String(pathname || '').split('/').filter(Boolean)
  if (parts.length < 3 || parts[0] !== 'sockdrives') return false
  const file = parts.at(-1)
  const directory = parts.at(-2)
  return SOCKDRIVE_VERSION_SUFFIX.test(directory) &&
    /^(?:sockdrive|preload_ranges)\.metaj$|^(?:preload|\d+)\.raw$/i.test(file)
}
function cacheValue(env, name, fallback) {
  const value = env[name] || fallback
  if (/[\r\n]/.test(value)) throw new HttpError(500, '缓存配置无效', 'invalid_configuration')
  return value
}

/**
 * 只有内容寻址的公开 GET 才进 Worker Cache API。
 *
 * Worker 从 R2 binding 直接返回 Response 时，Cloudflare 不会因为响应里写了
 * `s-maxage` 就自动把它放进边缘缓存；线上一直显示 `CF-Cache-Status: DYNAMIC`
 * 就是这个原因。这里补的是 Worker 自己的 Cache API，而不是再堆一层响应头。
 *
 * 未版本化 URL 原则上不能进来：后台替换同一个 key 后，旧对象会在边缘活到 TTL 结束。
 * `romv` / `v` 是对象 ETag 或内容哈希，内容变了 URL 必然变化，所以可以安全长缓存。
 * CORS 不是 `*` 时也先跳过，避免把某个被允许 Origin 的反射响应给另一个 Origin。
 *
 * 唯一例外是 `covers/` 下的图片。它们没有版本戳，但响应本来就声明了
 * `s-maxage=600`，文件头注释也承诺「换封面 10 分钟内生效」；Cache API 按这条 s-maxage
 * 过期，不会比承诺活得更久。不放进来的代价是线上每张封面每次都回 APAC 的 R2
 * （2026-10-25 单日 1.4 万次，image.8bitgo.com 全部 `CF-Cache-Status: none`），
 * 中国大陆访客还要先绕到 LAX，再跨一次太平洋。视频虽然也在可变 key 上，但它走 Range，
 * 本来就进不了这条整份 200 的缓存路径。
 */
const COVER_IMAGE_PATH = /^\/covers\/.+\.(?:png|jpe?g|webp|avif|gif)$/i
/*
 * 卡片预览视频（videos/<slug>.mp4）没有版本号，播放器又只发 Range 请求：既不满足上面的「带版本」
 * 条件，也不在 /roms/ 分片缓存里，于是每次播放都穿透到 R2（大陆实测首字节 16 秒）。
 * 它们和封面一样是可替换的小文件，按同一条 s-maxage=600 短策略缓存整份 200：
 * 完整 GET 走普通边缘缓存；Range 请求命中整份副本就在 Worker 里切片，未命中照常回 R2，
 * 同时在后台把整份写进缓存。超过上限的大视频不缓存，避免把几十 MB 读进 Worker 内存。
 */
/** 整份 200 进边缘缓存的上限（见 fetch 里「写边缘缓存」那段）。 */
const EDGE_FULL_PUT_MAX_BYTES = 64 * 1024 * 1024
/** 缺失封面的负缓存时长：管理员补传后最多晚这么久生效。 */
const MISSING_COVER_TTL_SECONDS = 60
function missingCoverResponse(response) {
  const headers = new Headers(response.headers)
  headers.set('Cache-Control', `public, max-age=0, s-maxage=${MISSING_COVER_TTL_SECONDS}`)
  return new Response('{"error":"not found"}', { status: 404, headers })
}
/**
 * romv 只有长得像 R2 ETag（md5 hex，分片上传带 `-N`）时才算内容版本：这种 URL 由
 * versionedRomUrl 按对象 ETag 拼出，Worker 能逐字核对；别的值核对不了，不给长缓存。
 */
const ROMV_ETAG = /^[a-f0-9]{32}(?:-\d+)?$/i
export function romvVersion(url) {
  const romv = url?.searchParams?.get('romv') || ''
  return ROMV_ETAG.test(romv) ? romv : ''
}
function responseMatchesRomv(response, url) {
  const romv = url.searchParams.get('romv')
  if (!romv) return true
  // 清单正文由 ROM 的不可变 ETag 唯一绑定；单独的版本头允许缓存 JSON，而不伪造正文 ETag。
  if (url.pathname === '/integrity' && romvVersion(url)) {
    return response.headers.get(INTEGRITY_OBJECT_VERSION_HEADER) === romvVersion(url)
  }
  const etag = String(response.headers.get('ETag') || '').replace(/^W\//, '').replaceAll('"', '').trim()
  return Boolean(romvVersion(url)) && etag === romv
}
// 管理端允许把素材放进子目录；所有封面视频都必须走同一套 Range 流与缓存预算。
const PREVIEW_VIDEO_PATH = /^\/videos\/.+\.(?:mp4|webm)$/i
const PREVIEW_VIDEO_CACHE_MAX_BYTES = 32 * 1024 * 1024
const previewVideoFills = new Set()
export function edgeCacheEligible(request, url, cors) {
  if (request.method !== 'GET' || cors['Access-Control-Allow-Origin'] !== '*') return false
  // J2ME 服务端会把整份 JAR 缓冲后交给 CheerpJ；这条专用路径必须直读 R2 并逐块验清单，不能命中旧边缘缓存。
  if (request.headers.get('X-8BG-Verify-Full') === 'sha256-v1') return false
  // Cache API 的普通 URL 键只存整份 200；分片必须走下面独立的、带范围的私有键。
  if (request.headers.has('Range')) return false
  if (url.searchParams.has(RANGE_CACHE_PARAM) || url.searchParams.has('__8bg_integrity_retry')) return false
  if (request.headers.has('Authorization')) return false
  if (request.headers.has('If-Match') || request.headers.has('If-Unmodified-Since') || request.headers.has('If-Range')) return false
  if (/\b(?:no-cache|no-store)\b/i.test(request.headers.get('Cache-Control') || '')) return false
  // romv 只在形如 ETag 时算版本（且 fetch 写缓存前还要核对响应 ETag 与它一致）。
  const versioned = Boolean(romvVersion(url) || url.searchParams.get('v'))
  /*
   * Sockdrive 不能进 Cache API。线上实测 Cloudflare 在 cache.put/cache.match 后会丢掉 R2 的
   * Content-Encoding，却保留原始 Brotli 字节：MISS 能解码，HIT 则把压缩字节当 JSON / 磁盘块，
   * 新玩家直接黑屏。浏览器自己的 immutable HTTP 缓存仍然生效；Worker Cache API 只缓存按内容寻址、
   * 且播放器把响应字节当作原始数据处理的 CS16 Zstd 与宝可梦暮光游戏分块。
   */
  const immutablePath = /^\/web\/cs16\/zstd-v1\/chunks\/[a-f0-9]{64}\.zst$/.test(url.pathname) ||
    /^\/web\/pokemon-twilight\/[a-f0-9]{64}\/(?:gzip-16m\/part-\d{2}\.bin\.gz|chunks\/part-\d{2}\.bin)$/.test(url.pathname)
  return versioned || immutablePath || COVER_IMAGE_PATH.test(url.pathname) || PREVIEW_VIDEO_PATH.test(url.pathname)
}

/**
 * 完整下载型 ROM 固定请求 8 MiB；PSP / PS2 / Dolphin 这类按需读盘固定请求 2 MiB。
 * Cloudflare Cache API 不能 put(206)，
 * 因此用仅内部访问的 URL 键把验证过的分片存成 200，命中时还原成 206。
 * 没有 ROM 的 R2 ETag 锁、范围不对齐或带条件头时继续直达 R2，避免混合两代 ROM。
 *
 * PSP 必须允许“与 romv 完全相同”的 If-Match：核心每次读盘都会带它。缓存键本身已含同一 ETag，
 * 所以命中仍是同一代不可变字节；若旧版本只有部分块留在 PoP，未命中的块会从 R2 得到 412，
 * 而不是悄悄拼进新镜像。
 */
/**
 * 已核验的 MAME 媒体盘（shared/mame-arcade-media.js 的 mameArcadeDiskObjectKey）：路径里就是 CHD 头的
 * SHA-1，内容寻址、后台禁止原地覆盖。以前它没有 romv，于是既不进分片边缘缓存、也只拿 5 分钟短缓存 ——
 * 每位新玩家都要从 R2 源站拉约 20 片 8MB（160MB），国内访客还要绕洛杉矶。
 */
const MAME_MEDIA_PATH = /^\/roms\/arcade-media\/mame\/([a-f0-9]{40})\/[a-z0-9][a-z0-9_-]{0,63}\.chd$/
export function contentAddressedMediaVersion(pathname) {
  return MAME_MEDIA_PATH.exec(pathname || '')?.[1] || ''
}

function romRangeCachePlan(request, url, cors) {
  if (request.method !== 'GET' || cors['Access-Control-Allow-Origin'] !== '*') return null
  if (request.headers.get('X-8BG-Integrity-Forward-Aligned') === 'sha256-v1') return null
  const mir2Path = /^\/mir2\/(Map|Data)\/([^/]+)$/.exec(url.pathname)
  if (mir2Path) {
    // Mir2 的素材 URL 没有内容版本号；只缓存固定目录下、客户端确实会请求的整块，且短暂缓存，
    // 避免把可替换素材当成不可变 ROM 长期保存，也避免任意 Range 制造大量缓存键。
    if (url.search || request.headers.has('Authorization') ||
        ['If-Match', 'If-Range', 'If-None-Match', 'If-Modified-Since', 'If-Unmodified-Since'].some(name => request.headers.has(name)) ||
        /\b(?:no-cache|no-store)\b/i.test(request.headers.get('Cache-Control') || '')) return null
    let filename
    try { filename = decodeURIComponent(mir2Path[2]) } catch { return null }
    if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..') || /[\x00-\x1f\x7f]/.test(filename)) return null
    const blockBytes = mir2Path[1] === 'Map' ? MIR2_MAP_RANGE_BYTES : MIR2_DATA_RANGE_BYTES
    const match = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get('Range') || '')
    if (!match) return null
    const start = Number(match[1]); const end = Number(match[2])
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start % blockBytes !== 0 || end - start + 1 !== blockBytes) return null
    const cacheUrl = new URL(url)
    cacheUrl.searchParams.set(RANGE_CACHE_PARAM, `${start}-${end}`)
    return {
      key: new Request(cacheUrl, { method: 'GET' }), start, end, blockBytes,
      mutable: true, edgeTtlSeconds: MIR2_RANGE_CACHE_TTL_SECONDS,
    }
  }
  /*
   * 过去只缓存街机 .zip.8bg 与 PSP，导致 NDS / DOS 的 8MB 分片、PS1 / PS2 / Dolphin 的 2MB
   * 光盘块每位玩家都重新穿透到 R2。romv 已把 URL 锁到对象 ETag，范围又必须严格对齐，
   * 所以同一规则可以安全覆盖整个公开 ROM 命名空间；小卡带走普通 200 缓存，不会进这里。
   */
  const blockBytes = /^\/roms\/(?:psx|psp|ps2|gamecube|wii)\//i.test(url.pathname)
    ? PSP_RANGE_BYTES
    : /^\/roms\/[^/]+\/.+/i.test(url.pathname)
      ? ROM_DOWNLOAD_RANGE_BYTES
      : 0
  if (!blockBytes || url.searchParams.has(RANGE_CACHE_PARAM) || url.searchParams.has('__8bg_integrity_retry')) return null
  if (request.headers.has('Authorization') || ['If-Range', 'If-None-Match', 'If-Modified-Since', 'If-Unmodified-Since'].some(name => request.headers.has(name))) return null
  if (/\b(?:no-cache|no-store)\b/i.test(request.headers.get('Cache-Control') || '')) return null
  const contentVersion = contentAddressedMediaVersion(url.pathname)
  const version = url.searchParams.get('romv') || contentVersion
  const contentAddressed = Boolean(contentVersion) && !url.searchParams.get('romv')
  if (!contentAddressed && !/^[a-f0-9]{32}(?:-\d+)?$/i.test(version)) return null
  const ifMatch = request.headers.get('If-Match')
  if (ifMatch && !contentAddressed && ifMatch !== `"${version}"`) return null
  const match = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get('Range') || '')
  if (!match) return null
  const start = Number(match[1]); const end = Number(match[2])
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start % blockBytes !== 0 || end < start || end - start + 1 > blockBytes) return null
  const cacheUrl = new URL(url)
  cacheUrl.searchParams.set(RANGE_CACHE_PARAM, `${start}-${end}`)
  return { key: new Request(cacheUrl, { method: 'GET' }), version, start, end, blockBytes, contentAddressed }
}

function verifiedRangeHeaders(response, plan, stored = false) {
  if (response.status !== (stored ? 200 : 206) || response.headers.get('Content-Encoding')) return null
  // 内容寻址的媒体盘：身份是路径里的 SHA-1，不靠 R2 ETag（它们没有 romv 可比）
  if (!plan.mutable && !plan.contentAddressed && response.headers.get('ETag') !== `"${plan.version}"`) return null
  const value = response.headers.get(stored ? RANGE_CACHE_HEADER : 'Content-Range') || ''
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(value)
  if (!match) return null
  const start = Number(match[1]); const end = Number(match[2]); const total = Number(match[3])
  const length = end - start + 1
  // 非末片只收满平台约定块，防止任意短 Range 为同一 ROM 制造海量边缘缓存键。
  if (plan.end - plan.start + 1 < plan.blockBytes && plan.end !== total - 1) return null
  if (!Number.isSafeInteger(total) || !Number.isSafeInteger(end) || start !== plan.start || end !== Math.min(plan.end, total - 1) || length <= 0 || length > plan.blockBytes || response.headers.get('Content-Length') !== String(length)) return null
  return value
}

function restoredRangeResponse(hit, contentRange) {
  const headers = new Headers(hit.headers)
  headers.delete(RANGE_CACHE_HEADER)
  const clientCacheControl = headers.get(RANGE_CACHE_CLIENT_CONTROL_HEADER)
  headers.delete(RANGE_CACHE_CLIENT_CONTROL_HEADER)
  if (clientCacheControl) headers.set('Cache-Control', clientCacheControl)
  headers.set('Content-Range', contentRange)
  return edgeCacheHeader(new Response(hit.body, r2BodyResponseInit(headers, 206)), 'HIT')
}

function rangeCacheResponse(response, contentRange, plan) {
  const headers = new Headers(response.headers)
  headers.delete('Content-Range')
  headers.set(RANGE_CACHE_HEADER, contentRange)
  if (plan?.edgeTtlSeconds) {
    const clientCacheControl = headers.get('Cache-Control')
    if (clientCacheControl) headers.set(RANGE_CACHE_CLIENT_CONTROL_HEADER, clientCacheControl)
    // Cache API 遵循存入响应的 Cache-Control；此 TTL 只作用于 Worker 内部的整块副本。
    headers.set('Cache-Control', `public, max-age=${plan.edgeTtlSeconds}`)
  }
  return new Response(response.clone().body, r2BodyResponseInit(headers))
}

/** 预览视频的 Range 请求：只收简单单段 Range，带条件头 / 认证 / no-cache 的一律直达 R2 */
function previewVideoRangeKey(request, url, cors) {
  if (request.method !== 'GET' || cors['Access-Control-Allow-Origin'] !== '*') return null
  if (!PREVIEW_VIDEO_PATH.test(url.pathname) || !request.headers.has('Range')) return null
  if (!/^bytes=\d*-\d*$/.test((request.headers.get('Range') || '').trim())) return null
  if (request.headers.has('Authorization') || ['If-Range', 'If-Match', 'If-None-Match', 'If-Modified-Since', 'If-Unmodified-Since'].some(name => request.headers.has(name))) return null
  if (/\b(?:no-cache|no-store)\b/i.test(request.headers.get('Cache-Control') || '')) return null
  return new Request(url.toString(), { method: 'GET' })
}

function cacheablePreviewVideo(response) {
  if (response.status !== 200 || !response.body || response.headers.get('Content-Encoding') || response.headers.has('Content-Range')) return false
  const length = Number(response.headers.get('Content-Length'))
  const etag = response.headers.get('ETag')
  return Number.isSafeInteger(length) && length > 0 && length <= PREVIEW_VIDEO_CACHE_MAX_BYTES && /^"[^"\r\n]+"$/.test(etag || '')
}

/**
 * 用缓存里的整份视频回答 Range；副本不可用时返回 null，调用方回 R2。
 *
 * 以前是 `await hit.arrayBuffer()` 再切片：每个 Range 请求都把最大 32MB 的整份视频读进
 * Worker 内存，首页一屏几个预览视频同时播放就可能撞上 128MB 的隔离内存上限，
 * 把同一隔离里的其它请求一起带崩。现在边读边丢弃前缀、只转发需要的那段，内存只占一个块。
 */
async function slicedPreviewVideo(hit, rangeHeader, rangeRecovery) {
  if (!cacheablePreviewVideo(hit)) {
    // Cache API 命中可能是 tee 的一支；await cancel 会等另一支（缓存副本）结束，令请求永久挂住。
    // 缺少强 ETag 时无法安全续取短读区间，直接回 R2，避免把不同代视频拼在一起。
    hit.body?.cancel().catch(() => {})
    return null
  }
  const size = Number(hit.headers.get('Content-Length'))
  const range = parseRange(rangeHeader, size)
  const headers = new Headers(hit.headers)
  headers.set('Accept-Ranges', 'bytes')
  if (!range || range.unsatisfiable) {
    // 不能 await：缓存命中的正文可能是 tee 出来的一支，取消要等另一支也结束才落定，会把请求挂住
    hit.body.cancel().catch(() => {})
    headers.set('Content-Range', `bytes */${size}`)
    headers.set('Content-Length', '0')
    return edgeCacheHeader(new Response(null, r2BodyResponseInit(headers, 416)), 'HIT')
  }
  const end = range.offset + range.length - 1
  headers.set('Content-Range', `bytes ${range.offset}-${end}/${size}`)
  headers.set('Content-Length', String(range.length))
  return edgeCacheHeader(new Response(knownLength(sliceStream(hit.body, range.offset, range.length, rangeRecovery), range.length), r2BodyResponseInit(headers, 206)), 'HIT')
}

/** 从流里跳过 offset 字节、只放出 length 字节；边缘副本短读时续读同一 ETag 的 R2 区间。 */
export function sliceStream(body, offset, length, rangeRecovery) {
  let reader = body.getReader()
  let skipped = 0
  let sent = 0
  let readingRecoveredRange = false
  let recoveryUsed = false
  const finish = (controller) => {
    controller.close()
    reader.cancel().catch(() => {})
  }
  const recover = async () => {
    if (recoveryUsed || typeof rangeRecovery !== 'function') throw new Error('cached preview video range is incomplete')
    recoveryUsed = true
    await reader.cancel().catch(() => {})
    const remainder = await rangeRecovery(offset + sent, length - sent)
    reader = remainder.getReader()
    readingRecoveredRange = true
  }
  return new ReadableStream({
    async pull(controller) {
      while (true) {
        if (sent >= length) return finish(controller)
        let part
        try { part = await reader.read() }
        catch (error) {
          if (!recoveryUsed && rangeRecovery) { await recover(); continue }
          return controller.error(error)
        }
        const { done, value } = part
        if (done) {
          if (!recoveryUsed && rangeRecovery) { await recover(); continue }
          return controller.error(new Error('cached preview video is shorter than declared'))
        }
        let chunk = value
        if (!readingRecoveredRange && skipped < offset) {
          const need = offset - skipped
          if (chunk.byteLength <= need) { skipped += chunk.byteLength; continue }
          chunk = chunk.subarray(need)
          skipped = offset
        }
        const take = Math.min(chunk.byteLength, length - sent)
        controller.enqueue(chunk.subarray(0, take))
        sent += take
        if (sent >= length) finish(controller)
        return
      }
    },
    cancel(reason) { return reader.cancel(reason) },
  })
}

/** 让运行时知道正文长度（发 Content-Length 而不是分块编码）；Node 测试环境没有 FixedLengthStream */
function knownLength(stream, length) {
  if (typeof FixedLengthStream === 'undefined') return stream
  const fixed = new FixedLengthStream(length)
  stream.pipeTo(fixed.writable).catch(() => {})
  return fixed.readable
}

/** 后台把整份预览视频写进边缘缓存；同一隔离环境里同一地址只填一次 */
function fillPreviewVideo(edgeCache, key, env, cors, context, expectedSize, expectedEtag) {
  // Range 响应已经告诉我们对象总长；大视频直接走流式 R2 Range，不能为判断缓存资格再拉整份文件。
  if (!Number.isSafeInteger(expectedSize) || expectedSize <= 0 || expectedSize > PREVIEW_VIDEO_CACHE_MAX_BYTES) return
  if (previewVideoFills.has(key.url)) return
  previewVideoFills.add(key.url)
  context.waitUntil((async () => {
    try {
      // If-Match 把 Range 响应和整段回填锁到同一对象版本；并发替换时在读正文前返回 412。
      const fillRequest = new Request(key.url, { method: 'GET', ...(expectedEtag ? { headers: { 'If-Match': expectedEtag } } : {}) })
      const full = await handle(fillRequest, env, new URL(key.url), cors)
      const sameObject = Number(full.headers.get('Content-Length')) === expectedSize &&
        (!expectedEtag || full.headers.get('ETag') === expectedEtag)
      if (cacheablePreviewVideo(full) && sameObject) await edgeCache.put(key, full)
      else await full.body?.cancel().catch(() => {})
    } catch (error) {
      console.warn('[video-cache] fill failed', error instanceof Error ? error.message : String(error))
    } finally {
      previewVideoFills.delete(key.url)
    }
  })())
}

function edgeCacheHeader(response, value) {
  const headers = new Headers(response.headers)
  headers.set('X-8BitGo-Edge-Cache', value)
  // Zstd 分片的媒体类型本身就声明压缩格式；重新包装响应时保留 manual，避免出口二次压缩。
  return new Response(response.body, r2BodyResponseInit(headers, response.status, response.statusText))
}

/**
 * 给浏览器 Resource Timing 加一段低开销的服务端耗时，供慢启动诊断区分网络与 Worker 等待。
 * GET 只计到响应头就绪（不含流式正文）；上传 PUT 会等 R2 确认分片，所以包含整段上行与写入等待。
 * 边缘命中信息与现有响应头一致；不记录路径、对象 key、账号或请求体。
 */
function responseTiming(response, startedAt) {
  const headers = new Headers(response.headers)
  const duration = Math.max(0, performance.now() - startedAt)
  const metrics = [`worker;dur=${duration.toFixed(1)}`]
  const cacheStatus = headers.get('X-8BitGo-Edge-Cache')
  if (cacheStatus === 'HIT' || cacheStatus === 'MISS') metrics.push(`edge;desc="${cacheStatus}"`)
  const existing = headers.get('Server-Timing')
  headers.set('Server-Timing', [existing, ...metrics].filter(Boolean).join(', '))
  // 保留 R2 预压缩资源的 manual 编码语义，不复制或缓冲响应体。
  return new Response(response.body, r2BodyResponseInit(headers, response.status, response.statusText))
}
/** 写对象元数据时用的策略；读的时候还会按请求 URL 再判一次（见 cachePolicy） */
function writeCacheControl(env) { return cacheValue(env, 'OBJECT_CACHE_CONTROL', DEFAULT_CACHE_CONTROL) }
/**
 * 响应用的策略。
 * ⚠️ 只能从**请求 URL** 上判版本戳，不能只看 key —— romv 是客户端按 ETag 自己拼上去的，
 * 服务端在不 HEAD 一次的前提下无法从 key 推断内容版本。
 */
export function cachePolicy(env, url) {
  // 这些静态资源按内容寻址且不原地替换；它们不走 ROM 的版本查询参数，可以安全缓存一年。
  if (
    /^\/web\/cs16\/zstd-v1\/chunks\/[a-f0-9]{64}\.zst$/.test(url?.pathname || '') ||
    /^\/web\/pokemon-twilight\/[a-f0-9]{64}\/(?:gzip-16m\/part-\d{2}\.bin\.gz|chunks\/part-\d{2}\.bin)$/.test(url?.pathname || '') ||
    immutableSockdrivePath(url?.pathname || '') ||
    contentAddressedMediaVersion(url?.pathname || '')
  ) {
    return cacheValue(env, 'IMMUTABLE_CACHE_CONTROL', IMMUTABLE_CACHE_CONTROL)
  }
  const versioned = Boolean(romvVersion(url) || url?.searchParams?.get('v'))
  return versioned
    ? cacheValue(env, 'VERSIONED_CACHE_CONTROL', VERSIONED_CACHE_CONTROL)
    : cacheValue(env, 'OBJECT_CACHE_CONTROL', DEFAULT_CACHE_CONTROL)
}
const MIME = {
  zip: 'application/zip', '7z': 'application/x-7z-compressed', '8bg': 'application/x-8bitgo-rom',
  swf: 'application/x-shockwave-flash', json: 'application/json', txt: 'text/plain; charset=utf-8',
  webp: 'image/webp', avif: 'image/avif', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
  gif: 'image/gif', mp4: 'video/mp4', webm: 'video/webm', wasm: 'application/wasm',
  zst: 'application/zstd',
}
function guessType(key) {
  const extensionStart = key.lastIndexOf('.')
  const extension = extensionStart >= 0 ? key.slice(extensionStart + 1).toLowerCase() : ''
  return MIME[extension] || 'application/octet-stream'
}
function maxUploadBytes(env) { return positiveInt(env.MAX_UPLOAD_MB, 512, 5 * 1024 * 1024) * 1024 * 1024 }
// 分片上传有独立总量上限：单次 PUT 的限制不能误伤断点续传的大型游戏包。
// 8 MiB × R2 的 10,000 片上限是当前前端可实际上传的最大文件尺寸。
function maxMultipartUploadBytes(env) { return positiveInt(env.MAX_MULTIPART_UPLOAD_MB, 80 * 1024, 5 * 1024 * 1024) * 1024 * 1024 }
function isCoverKey(key) { return key.startsWith('covers/') }
function bucketForWrite(env, key) { return isCoverKey(key) && env.COVERS ? env.COVERS : env.ROMS }
function allBuckets(env) {
  return [{ name: 'ROMS', bucket: env.ROMS }, ...(env.COVERS && env.COVERS !== env.ROMS ? [{ name: 'COVERS', bucket: env.COVERS }] : [])]
}
function validKey(key) {
  return typeof key === 'string' && key.length > 0 && key.length <= 1024 && encoder.encode(key).length <= 1024 &&
    !key.includes('..') && !key.includes('\\') && !key.startsWith('/') && !key.endsWith('/') &&
    !key.startsWith(MULTIPART_PREFIX) && !key.startsWith(INTEGRITY_PREFIX) && !/[\x00-\x1f\x7f]/.test(key)
}
function integrityKeyValid(key) {
  return validKey(key) && key.startsWith('roms/') && !key.startsWith('roms/covers/')
}
async function integrityObjectKey(key, etag) {
  const bytes = encoder.encode(`${key}\n${etag}`)
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return `${INTEGRITY_PREFIX}${Array.from(hash, b => b.toString(16).padStart(2, '0')).join('')}.json`
}
function cacheIntegrityManifestPresence(key, etag, size, present) {
  const cacheKey = `${key}\n${etag}`
  integrityManifestPresence.delete(cacheKey)
  integrityManifestPresence.set(cacheKey, {
    key, etag, size, present,
    expiresAt: present ? Infinity : Date.now() + INTEGRITY_MANIFEST_MISS_TTL_MS,
  })
  while (integrityManifestPresence.size > INTEGRITY_MANIFEST_PRESENCE_MAX_ENTRIES) {
    integrityManifestPresence.delete(integrityManifestPresence.keys().next().value)
  }
}
async function hasIntegrityManifest(env, key, etag, size) {
  const cacheKey = `${key}\n${etag}`
  const cached = integrityManifestPresence.get(cacheKey)
  if (cached) {
    integrityManifestPresence.delete(cacheKey)
    integrityManifestPresence.set(cacheKey, cached)
    if (cached.key === key && cached.etag === etag && cached.size === size &&
        (cached.present || cached.expiresAt > Date.now())) return cached.present
    integrityManifestPresence.delete(cacheKey)
  }
  const pending = integrityManifestPresenceLoads.get(cacheKey)
  if (pending) return pending
  const loading = (async () => {
    const sidecar = await bucketForWrite(env, key).head(await integrityObjectKey(key, etag))
    if (sidecar && (!Number.isSafeInteger(sidecar.size) || sidecar.size <= 0 || sidecar.size > MAX_JSON_BYTES)) {
      throw new HttpError(503, '完整性清单超过安全大小上限，请重新生成', 'invalid_integrity_manifest')
    }
    const present = Boolean(sidecar)
    cacheIntegrityManifestPresence(key, etag, size, present)
    return present
  })()
  integrityManifestPresenceLoads.set(cacheKey, loading)
  try {
    return await loading
  }
  finally { if (integrityManifestPresenceLoads.get(cacheKey) === loading) integrityManifestPresenceLoads.delete(cacheKey) }
}
async function integrityGateFor(env, key, object, cors, forceRequired = false) {
  const required = forceRequired || romIntegrityRequired(env, key, object)
  if (!integrityKeyValid(key)) {
    if (!required) return false
    return json({ error: '完整性标记只允许用于 roms/ 下的 ROM / BIOS', code: 'invalid_integrity_key' },
      { ...cors, 'Cache-Control': 'no-store' }, 503, { 'Retry-After': '2' })
  }
  let present
  try {
    // 清单按 ETag 寻址且禁止覆盖；Worker 只看 sidecar 元数据，避免读取并解析 ROM 分块 JSON。
    present = await hasIntegrityManifest(env, key, object.httpEtag, object.size)
  } catch (error) {
    if (!required && error?.code !== 'invalid_integrity_manifest') return false
    return json({ error: 'ROM / BIOS SHA-256 清单不可用', code: 'invalid_integrity_manifest' },
      { ...cors, 'Cache-Control': 'no-store' }, 503, { 'Retry-After': '2' })
  }
  if (present) return true
  if (!required) return false
  return json({ error: 'ROM / BIOS 缺少与当前对象版本匹配的 SHA-256 清单', code: 'integrity_manifest_missing' },
    { ...cors, 'Cache-Control': 'no-store' }, 503, { 'Retry-After': '2' })
}
async function markCachedIntegrityResponse(env, key, response, cors) {
  if (!integrityKeyValid(key) || response.status !== 200) return response
  const alreadyMarkedRequired = response.headers.get('X-8BitGo-Integrity-Required') === 'sha256-v1'
  const required = romIntegrityRequired(env, key, {
    customMetadata: alreadyMarkedRequired
      ? { '8bitgo-integrity-required': 'sha256-v1' }
      : {},
  })
  const etag = response.headers.get('ETag') || ''
  const size = Number(response.headers.get('Content-Length'))
  if (!etag || !Number.isSafeInteger(size) || size <= 0) {
    if (!required) return response
    await response.body?.cancel().catch(() => {})
    return json({ error: '缓存 ROM / BIOS 缺少可核对的 ETag 或长度', code: 'integrity_cache_invalid' },
      { ...cors, 'Cache-Control': 'no-store' }, 503, { 'Retry-After': '2' })
  }
  const result = await integrityGateFor(env, key, {
    httpEtag: etag,
    size,
    customMetadata: required ? { '8bitgo-integrity-required': 'sha256-v1' } : {},
  }, cors)
  if (result instanceof Response) {
    await response.body?.cancel().catch(() => {})
    return result
  }
  if (result !== true || alreadyMarkedRequired) return response
  const headers = new Headers(response.headers)
  headers.set('X-8BitGo-Integrity-Required', 'sha256-v1')
  return new Response(response.body, r2BodyResponseInit(headers, response.status, response.statusText))
}
function integrityEtagVersion(etag) {
  return String(etag || '').replace(/^W\//, '').replace(/\"/g, '').trim()
}
function validIntegrityManifest(value, key, size) {
  if (!value || typeof value !== 'object') return false
  const count = Math.ceil(size / INTEGRITY_BLOCK_BYTES)
  if (value.v !== 1 || value.alg !== 'sha256' || value.key !== key || value.size !== size ||
      value.blockBytes !== INTEGRITY_BLOCK_BYTES || count <= 0 || count > INTEGRITY_MAX_BLOCKS ||
      !Array.isArray(value.blocks) || value.blocks.length !== count) return false
  // 清单最多有 2560 个摘要；单次线性校验且复用正则，避免回调与循环内重复创建正则对象。
  for (const hash of value.blocks) {
    if (typeof hash !== 'string' || !INTEGRITY_HASH.test(hash)) return false
  }
  return true
}
function romIntegrityRequired(env, key, object) {
  return object?.customMetadata?.['8bitgo-integrity-required'] === 'sha256-v1' ||
    (env.REQUIRE_ALL_ROM_INTEGRITY === 'true' && integrityKeyValid(key))
}
async function handleIntegrity(request, env, url, cors) {
  const key = url.searchParams.get('key') || ''
  if (!integrityKeyValid(key)) throw new HttpError(400, '完整性清单只支持 roms/ 下的 ROM 与 BIOS', 'invalid_integrity_key')
  const bucket = bucketForWrite(env, key)
  if (request.method === 'GET') {
    const object = await bucket.head(key)
    if (!object) return json({ error: 'not found' }, { ...cors, 'Cache-Control': 'no-store' }, 404)
    const version = url.searchParams.get('romv') || ''
    if (version && integrityEtagVersion(object.httpEtag) !== version) {
      return json({ error: 'object version changed' }, { ...cors, 'Cache-Control': 'no-store' }, 412)
    }
    const sidecarKey = await integrityObjectKey(key, object.httpEtag)
    const sidecar = await bucket.get(sidecarKey)
    if (!sidecar) {
      const required = romIntegrityRequired(env, key, object)
      // 管理端回填要用这次 R2 head 的同一份 ETag / size；不能用边缘 HEAD 或早先列表的长度拼版本。
      return json({ error: 'integrity manifest missing', etag: object.httpEtag, size: object.size,
        ...(required ? { code: 'integrity_manifest_missing' } : {}) },
        { ...cors, 'Cache-Control': 'no-store' }, required ? 503 : 404)
    }
    if (!Number.isSafeInteger(sidecar.size) || sidecar.size <= 0 || sidecar.size > MAX_JSON_BYTES || !sidecar.body) {
      await sidecar.body?.cancel().catch(() => {})
      return json({ error: 'integrity manifest exceeds the safe size limit', code: 'invalid_integrity_manifest' },
        { ...cors, 'Cache-Control': 'no-store' }, 503)
    }
    cacheIntegrityManifestPresence(key, object.httpEtag, object.size, true)
    const cacheControl = version
      ? 'public, max-age=300, s-maxage=300, must-revalidate'
      : 'no-store'
    const headers = new Headers(cors)
    headers.set('Content-Type', 'application/json; charset=utf-8')
    headers.set('Content-Length', String(sidecar.size))
    headers.set('Cache-Control', cacheControl)
    if (romvVersion(url)) headers.set(INTEGRITY_OBJECT_VERSION_HEADER, integrityEtagVersion(object.httpEtag))
    return new Response(sidecar.body, r2BodyResponseInit(headers))
  }
  if (request.method !== 'POST') return methodNotAllowed(cors, 'GET, POST, OPTIONS')
  const body = await readJson(request, 2 * 1024 * 1024)
  const etag = typeof body.etag === 'string' ? body.etag : ''
  if (body.action === 'read-block') {
    if (body.key !== key || !etag || etag.length > 256 || /[\x00-\x1f\x7f]/.test(etag) ||
        !Number.isSafeInteger(body.size) || body.size <= 0 || !Number.isSafeInteger(body.startIndex) || body.startIndex < 0 ||
        body.startIndex >= Math.ceil(body.size / INTEGRITY_BACKFILL_BLOCK_BYTES)) {
      throw new HttpError(400, 'ROM 完整性回填参数无效', 'invalid_integrity_backfill')
    }
    const count = Math.ceil(body.size / INTEGRITY_BACKFILL_BLOCK_BYTES)
    if (count <= 0 || count > INTEGRITY_MAX_BLOCKS || body.startIndex >= count) {
      throw new HttpError(400, 'ROM 完整性回填分块超出支持范围', 'invalid_integrity_backfill')
    }
    const bucket = bucketForWrite(env, key)
    const object = await bucket.head(key)
    if (!object || object.httpEtag !== etag || object.size !== body.size) {
      throw new HttpError(412, 'ROM 在完整性回填期间已变化，拒绝生成摘要', 'integrity_object_changed')
    }
    const offset = body.startIndex * INTEGRITY_BACKFILL_BLOCK_BYTES
    const length = Math.min(INTEGRITY_BACKFILL_BLOCK_BYTES, body.size - offset)
    const part = await bucket.get(key, {
      range: { offset, length },
      onlyIf: { etagMatches: integrityEtagVersion(etag) },
    })
    if (!part?.body || part.httpEtag !== etag) {
      await part?.body?.cancel().catch(() => {})
      throw new HttpError(412, 'ROM 在完整性回填读取期间已变化', 'integrity_object_changed')
    }
    const headers = new Headers(cors)
    headers.set('Accept-Ranges', 'bytes')
    headers.set('Cache-Control', 'no-store')
    headers.set('Content-Length', String(length))
    headers.set('Content-Range', `bytes ${offset}-${offset + length - 1}/${body.size}`)
    headers.set('Content-Type', 'application/octet-stream')
    headers.set('ETag', etag)
    return new Response(part.body, r2BodyResponseInit(headers, 206))
  }
  const manifest = body.manifest
  if (!etag || etag.length > 256 || /[\x00-\x1f\x7f]/.test(etag) || !Number.isSafeInteger(body.size) || body.size <= 0 ||
      !validIntegrityManifest(manifest, key, body.size) || body.size !== manifest.size) {
    throw new HttpError(400, '完整性清单格式无效', 'invalid_integrity_manifest')
  }
  const object = await bucket.head(key)
  if (!object || object.httpEtag !== etag || object.size !== body.size) {
    throw new HttpError(412, '上传对象已变化，拒绝绑定过期摘要', 'integrity_object_changed')
  }
  await publishIntegrityManifest(env, key, etag, body.size, manifest)
  return json({ ok: true, key, size: object.size, etag }, { ...cors, 'Cache-Control': 'no-store' })
}
async function publishIntegrityManifest(env, key, etag, size, manifest) {
  if (!integrityKeyValid(key) || !etag || !validIntegrityManifest(manifest, key, size) || manifest.size !== size) {
    throw new HttpError(400, '完整性清单格式无效', 'invalid_integrity_manifest')
  }
  const sidecarKey = await integrityObjectKey(key, etag)
  const record = JSON.stringify({ ...manifest, etag })
  const bucket = bucketForWrite(env, key)
  let lastError
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const saved = await bucket.put(sidecarKey, record, {
        httpMetadata: { contentType: 'application/json', cacheControl: 'no-store' },
        onlyIf: { etagDoesNotMatch: '*' },
      })
      if (saved) {
        cacheIntegrityManifestPresence(key, etag, size, true)
        return true
      }
      const current = await bucket.get(sidecarKey)
      if (!current) throw new Error('conditional ROM integrity manifest write did not produce a readable sidecar')
      const prior = current ? await new Response(current.body).text() : ''
      if (prior === record) {
        cacheIntegrityManifestPresence(key, etag, size, true)
        return true
      }
      throw new HttpError(409, '同一对象版本已有不同完整性清单，拒绝覆盖', 'integrity_manifest_conflict')
    } catch (error) {
      if (error instanceof HttpError) throw error
      lastError = error
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)))
    }
  }
  throw lastError
}
function integrityManifestHeader(request) {
  const encoded = request.headers.get('X-8BG-Integrity-Manifest') || ''
  if (!encoded) return null
  if (encoded.length > 16 * 1024 || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
    throw new HttpError(400, '上传的 ROM 完整性清单头格式无效', 'invalid_integrity_manifest')
  }
  try {
    const base64 = encoded.replace(/-/g, '+').replace(/_/g, '/')
    const binary = atob(base64 + '='.repeat((4 - base64.length % 4) % 4))
    const bytes = Uint8Array.from(binary, character => character.charCodeAt(0))
    return JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    throw new HttpError(400, '上传的 ROM 完整性清单无法解析', 'invalid_integrity_manifest')
  }
}

/** 缓存正文中途断开后只续取缺失尾段，且以缓存 ETag 锁定版本，防止拼接新旧视频。 */
async function recoverPreviewVideoRange(url, env, cors, etag, total, offset, length) {
  if (!etag || !Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || length <= 0) {
    throw new Error('cached preview video cannot be safely resumed')
  }
  const end = offset + length - 1
  const headers = new Headers({ Range: `bytes=${offset}-${end}`, 'If-Match': etag })
  const response = await handle(new Request(url.toString(), { method: 'GET', headers }), env, url, cors)
  const contentRange = response.headers.get('Content-Range') || ''
  const expectedRange = `bytes ${offset}-${end}/${total}`
  const valid = response.status === 206 && contentRange === expectedRange &&
    response.headers.get('Content-Length') === String(length) && response.headers.get('ETag') === etag &&
    !response.headers.has('Content-Encoding') && Boolean(response.body)
  if (!valid) {
    await response.body?.cancel().catch(() => {})
    throw new Error('R2 preview video range did not match cached object')
  }
  return response.body
}
/**
 * ROM / BIOS 字节由客户端或 Node 服务端按清单校验。Worker 只核对 ETag 绑定的清单存在；
 * J2ME 需要整块时，把 Range 对齐后转发并附上摘要元数据，不在边缘读取或解析 ROM 正文。
 */
async function verifyIntegrityRangeResponse(request, env, response) {
  if (response.status !== 206) return response
  const required = response.headers.get('X-8BitGo-Integrity-Required') === 'sha256-v1' ||
    request.headers.get('X-8BG-Require-Integrity') === 'sha256-v1'
  const forwardAligned = request.headers.get('X-8BG-Integrity-Forward-Aligned') === 'sha256-v1'
  let key
  try { key = decodeURIComponent(new URL(request.url).pathname.replace(/^\/+/, '')) }
  catch {
    if (!required) return response
    await response.body?.cancel().catch(() => {})
    throw new HttpError(502, '带完整性标记的 ROM Range 路径无效', 'integrity_range_invalid')
  }
  if (!integrityKeyValid(key)) {
    if (!required) return response
    await response.body?.cancel().catch(() => {})
    throw new HttpError(502, '带完整性标记的 Range 不属于 ROM / BIOS key', 'integrity_range_invalid')
  }
  if (!request.headers.has('Range') && !required && !forwardAligned) return response
  const range = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(response.headers.get('Content-Range') || '')
  if (!range || response.headers.get('Content-Encoding')) {
    await response.body?.cancel().catch(() => {})
    throw new HttpError(502, '带完整性标记的 ROM Range 响应头无效', 'integrity_range_invalid')
  }
  const [start, end, total] = range.slice(1).map(Number)
  const requested = parseRange(request.headers.get('Range'), total)
  if (![start, end, total].every(Number.isSafeInteger) || !requested || requested.unsatisfiable ||
      end < start || total <= end || end - start + 1 > 8 * 1024 * 1024 ||
      requested.offset >= total || requested.offset + requested.length > total) {
    await response.body?.cancel().catch(() => {})
    throw new HttpError(502, 'ROM Range 超出 SHA-256 校验支持范围', 'integrity_range_invalid')
  }
  const requestStart = requested.offset
  const requestEnd = requested.offset + requested.length - 1
  if (!forwardAligned && (start !== requestStart || end !== requestEnd)) {
    await response.body?.cancel().catch(() => {})
    throw new HttpError(502, 'ROM Range 响应范围与请求不一致', 'integrity_range_invalid')
  }
  const etag = response.headers.get('ETag') || ''
  let present
  try { present = await hasIntegrityManifest(env, key, etag, total) }
  catch (error) {
    if (!required) return response
    await response.body?.cancel().catch(() => {})
    throw error
  }
  if (!present) {
    if (!required) return response
    await response.body?.cancel().catch(() => {})
    throw new HttpError(503, 'ROM Range 缺少当前版本 SHA-256 清单', 'integrity_manifest_missing')
  }

  const headers = new Headers(response.headers)
  headers.set('X-8BitGo-Integrity-Required', 'sha256-v1')
  if (!forwardAligned) return new Response(response.body, r2BodyResponseInit(headers, 206, response.statusText))

  // J2ME 服务端会从清单接口取得摘要并在 Node 校验；Worker 只确认 R2 已按固定块边界返回。
  const blockBytes = INTEGRITY_BLOCK_BYTES
  const alignedStart = Math.floor(start / blockBytes) * blockBytes
  const alignedEnd = Math.min(total - 1, Math.ceil((end + 1) / blockBytes) * blockBytes - 1)
  if (start !== alignedStart || end !== alignedEnd) {
    await response.body?.cancel().catch(() => {})
    throw new HttpError(502, 'J2ME ROM Range 未由 R2 按完整性块对齐读取', 'integrity_range_invalid')
  }
  headers.set('X-8BG-Integrity-Requested-Range', `${requestStart}-${requestEnd}`)
  headers.set('X-8BG-Integrity-Forward-Aligned', 'sha256-v1')
  return new Response(response.body, r2BodyResponseInit(headers, 206, response.statusText))
}
/**
 * J2ME 的 CheerpJ 通过同源代理读取完整 JAR，响应不会经过浏览器的 ROM loader。
 * Worker 只检查当前 ETag 是否有清单并标记响应；Node 服务端缓冲有界 JAR 后再做 SHA-256，
 * 避免在每次边缘请求里解析并逐块计算完整 ROM。
 */
async function verifyIntegrityFullResponse(request, env, response, cors) {
  if (request.method !== 'GET' || request.headers.get('X-8BG-Verify-Full') !== 'sha256-v1' ||
      response.status !== 200) return response
  let key
  try { key = decodeURIComponent(new URL(request.url).pathname.replace(/^\/+/, '')) }
  catch { key = '' }
  const etag = response.headers.get('ETag') || ''
  const size = Number(response.headers.get('Content-Length'))
  if (!integrityKeyValid(key) || !etag || !Number.isSafeInteger(size) || size <= 0 || !response.body ||
      response.headers.has('Content-Encoding')) {
    await response.body?.cancel().catch(() => {})
    return json({ error: 'J2ME 完整 JAR 缺少可验证的版本、长度或正文', code: 'integrity_full_invalid' },
      { ...cors, 'Cache-Control': 'no-store' }, 502)
  }
  let present
  try { present = await hasIntegrityManifest(env, key, etag, size) }
  catch (error) {
    await response.body.cancel().catch(() => {})
    console.warn('[rom-integrity] full JAR manifest unavailable', error instanceof Error ? error.message : String(error))
    return json({ error: 'J2ME 完整 JAR SHA-256 清单不可用', code: 'integrity_manifest_unavailable' },
      { ...cors, 'Cache-Control': 'no-store' }, 503, { 'Retry-After': '2' })
  }
  if (!present) {
    await response.body.cancel().catch(() => {})
    return json({ error: 'J2ME 完整 JAR 缺少当前版本 SHA-256 清单', code: 'integrity_manifest_missing' },
      { ...cors, 'Cache-Control': 'no-store' }, 503)
  }
  const headers = new Headers(response.headers)
  headers.set('X-8BitGo-Integrity-Required', 'sha256-v1')
  headers.set('X-8BG-Manifest-Content-Length', String(size))
  return new Response(response.body, r2BodyResponseInit(headers, response.status, response.statusText))
}
function markerKeyValid(key) {
  return typeof key === 'string' && key.startsWith(MULTIPART_PREFIX) && encoder.encode(key).length <= 1024 &&
    !/[\x00-\x1f\x7f\\]/.test(key) && !key.includes('..') && !key.endsWith('/')
}
function validUploadId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 2048 && !/[\x00-\x20\x7f]/.test(id)
}
function safeContentEncoding(value) {
  const encoding = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (!encoding || encoding === 'identity') return undefined
  if (encoding === 'br' || encoding === 'gzip') return encoding
  throw new HttpError(400, 'contentEncoding 只能是 br、gzip 或 identity')
}
function methodNotAllowed(cors, allow) {
  return json({ error: 'method not allowed' }, cors, 405, { Allow: allow })
}
async function objectList(env, url, cors) {
  const prefix = url.searchParams.get('prefix') || ''
  if (encoder.encode(prefix).length > 1024 || /[\x00-\x1f\x7f]/.test(prefix)) throw new HttpError(400, '无效 prefix')
  const page = await listAcross(allBuckets(env), { prefix: prefix || undefined, limit: 1000 }, url.searchParams.get('cursor'), `objects:${prefix}`)
  // Each physical object has a bucket identity. Same key in two buckets is not one object.
  const objects = page.entries.filter(({ object }) => !object.key.startsWith(MULTIPART_PREFIX) && !object.key.startsWith(INTEGRITY_PREFIX))
    .map(({ object: o, bucket }) => ({ key: o.key, size: o.size, uploaded: o.uploaded, bucket }))
  return json({ objects, truncated: page.truncated, cursor: page.cursor }, cors)
}
/** Delete the logical cover from both read buckets, so a legacy copy cannot reappear. */
async function deleteKeys(env, keys) {
  const jobs = []
  const romKeys = [...keys] // all ROMs plus legacy cover copies
  if (romKeys.length) jobs.push({ bucket: env.ROMS, keys: romKeys })
  const coverKeys = keys.filter(isCoverKey)
  if (env.COVERS && env.COVERS !== env.ROMS && coverKeys.length) jobs.push({ bucket: env.COVERS, keys: coverKeys })
  const results = await Promise.allSettled(jobs.map(j => j.bucket.delete(j.keys)))
  const failed = new Set()
  results.forEach((r, i) => { if (r.status === 'rejected') jobs[i].keys.forEach(key => failed.add(key)) })
  return { deleted: keys.filter(key => !failed.has(key)), failed: [...failed] }
}
async function deleteResponse(env, keys, cors, bulk) {
  const result = await deleteKeys(env, keys)
  if (result.failed.length) {
    return json({ ok: false, ...result, retryable: true, error: '部分桶删除失败；仅重试 failed 中的 key。跨桶删除不是事务。' }, cors, 503, { 'Retry-After': '2' })
  }
  return json(bulk ? { ok: true, deleted: result.deleted } : { ok: true, key: keys[0] }, cors)
}
/**
 * 把审核通过的私有暂存对象流式复制到正式 ROM / 封面桶。
 * Worker 只核对任务票据、ETag 和长度并转发字节，不解析 ROM 或图片内容。
 */
async function promoteAiImportObject(request, env, cors) {
  const body = await readJson(request, 8192)
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
  const slug = String(body.slug || '')
  const role = body.role === 'cover' ? 'cover' : body.role === 'rom' ? 'rom' : ''
  const jobId = String(body.jobId || '')
  const assetId = String(body.assetId || '')
  const sourceKey = String(body.sourceKey || '')
  const destinationKey = String(body.destinationKey || '')
  const sourceEtag = String(body.sourceEtag || '')
  const sourceSize = Number(body.size)
  const language = String(body.language || '')
  const sourceName = sourceKey.split('/').at(-1) || ''
  const extension = /\.([a-z0-9]{1,8})$/i.exec(sourceName)?.[1]?.toLowerCase() || ''
  const safeName = (value) => typeof value === 'string' && value.length <= 180 &&
    /^[\p{L}\p{N}][\p{L}\p{N}._() -]*$/u.test(value) && !value.includes('..')
  if (!uuid.test(jobId) || !uuid.test(assetId) || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || !role ||
      sourceKey !== `user-submissions/${jobId}/${assetId}.${extension}` || !/^[a-z0-9]{1,8}$/.test(extension) ||
      !/^"[^"\r\n]{1,250}"$/.test(sourceEtag) || !Number.isSafeInteger(sourceSize) || sourceSize <= 0 ||
      !env.ROMS || !validKey(destinationKey)) {
    throw new HttpError(400, 'AI 入库暂存提升参数无效', 'invalid_ai_import_promotion')
  }
  const destinationParts = destinationKey.split('/')
  if (role === 'cover') {
    if (destinationParts.length !== 2 || destinationParts[0] !== 'covers' ||
        !new RegExp(`^${slug}-${assetId}\\.${extension}$`, 'i').test(destinationParts[1])) {
      throw new HttpError(400, '封面目标 key 与任务不匹配', 'invalid_ai_import_promotion')
    }
    if (!['webp', 'jpg'].includes(extension)) throw new HttpError(400, '封面暂存必须为 WebP 或 JPEG', 'invalid_ai_import_promotion')
  } else {
    const langPart = language === '*' ? 'shared' : language
    if (!/^[a-zA-Z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(langPart) && langPart !== 'shared') {
      throw new HttpError(400, 'ROM 语言槽无效', 'invalid_ai_import_promotion')
    }
    const expectedPrefix = `roms/${slug}/${langPart}/${assetId}/`
    const fileName = destinationKey.startsWith(expectedPrefix) ? destinationKey.slice(expectedPrefix.length) : ''
    if (destinationParts.length !== 5 || !fileName || !safeName(fileName) ||
        fileName.toLowerCase().split('.').at(-1) !== extension) {
      throw new HttpError(400, 'ROM 目标 key 与任务不匹配', 'invalid_ai_import_promotion')
    }
  }

  const targetBucket = bucketForWrite(env, destinationKey)
  const currentTarget = await targetBucket.head(destinationKey)
  const targetMeta = currentTarget?.customMetadata || {}
  if (currentTarget) {
    if (currentTarget.size === sourceSize && targetMeta.aiImportJob === jobId && targetMeta.aiImportAsset === assetId &&
        targetMeta.aiImportSourceKey === sourceKey && targetMeta.aiImportSourceEtag === sourceEtag) {
      return json({ ok: true, key: destinationKey, size: currentTarget.size, etag: currentTarget.httpEtag, reused: true }, cors)
    }
    throw new HttpError(409, '正式对象 key 已被占用，未覆盖已有文件', 'ai_import_destination_exists')
  }

  const source = await env.ROMS.get(sourceKey, {
    onlyIf: { etagMatches: integrityEtagVersion(sourceEtag) },
  })
  if (!source?.body || source.httpEtag !== sourceEtag || source.size !== sourceSize) {
    await source?.body?.cancel().catch(() => {})
    throw new HttpError(412, '私有暂存文件已变化或长度不匹配', 'ai_import_source_changed')
  }
  const contentType = role === 'cover' ? (extension === 'webp' ? 'image/webp' : 'image/jpeg') : guessType(destinationKey)
  const options = {
    httpMetadata: { contentType, cacheControl: writeCacheControl(env) },
    customMetadata: {
      aiImportJob: jobId,
      aiImportAsset: assetId,
      aiImportSourceKey: sourceKey,
      aiImportSourceEtag: sourceEtag,
    },
    onlyIf: { etagDoesNotMatch: '*' },
  }
  let copied
  if (typeof FixedLengthStream === 'undefined') {
    copied = await targetBucket.put(destinationKey, source.body, options)
  } else {
    const fixed = new FixedLengthStream(sourceSize)
    const cancel = new AbortController()
    let pumpError
    const pumping = source.body.pipeTo(fixed.writable, { signal: cancel.signal })
      .catch((error) => { pumpError = error })
    try {
      copied = await targetBucket.put(destinationKey, fixed.readable, options)
      await pumping
      if (pumpError) throw pumpError
    } catch (error) {
      cancel.abort(error)
      if (!fixed.readable.locked) await fixed.readable.cancel(error).catch(() => {})
      await pumping
      throw error
    }
  }
  if (!copied) {
    const raced = await targetBucket.head(destinationKey)
    const meta = raced?.customMetadata || {}
    if (raced?.size === sourceSize && meta.aiImportJob === jobId && meta.aiImportAsset === assetId &&
        meta.aiImportSourceKey === sourceKey && meta.aiImportSourceEtag === sourceEtag) {
      return json({ ok: true, key: destinationKey, size: raced.size, etag: raced.httpEtag, reused: true }, cors)
    }
    throw new HttpError(409, '正式对象被并发请求占用', 'ai_import_destination_exists')
  }
  if (copied.size !== sourceSize) {
    await targetBucket.delete(destinationKey)
    throw new HttpError(503, '暂存文件提升后的长度不匹配', 'ai_import_promotion_size_mismatch')
  }
  return json({ ok: true, key: destinationKey, size: copied.size, etag: copied.httpEtag, reused: false }, cors)
}
async function deterministicMarker(key, uploadId) {
  const bytes = encoder.encode(JSON.stringify([key, uploadId]))
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return `${MULTIPART_PREFIX}v2-${Array.from(hash, b => b.toString(16).padStart(2, '0')).join('')}.marker`
}
async function idempotentRequestMarker(key, requestId) {
  const bytes = encoder.encode(JSON.stringify([key, requestId]))
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return `${MULTIPART_PREFIX}v3-${Array.from(hash, b => b.toString(16).padStart(2, '0')).join('')}.marker`
}
async function submissionUploadMarker(key) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(key)))
  return `${MULTIPART_PREFIX}submission-${Array.from(hash, b => b.toString(16).padStart(2, '0')).join('')}.marker`
}
async function multipartRequestSignature(contentType, contentEncoding, size, name, integrityRequired) {
  const bytes = encoder.encode(JSON.stringify([contentType, contentEncoding || 'identity', size, name, integrityRequired]))
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return Array.from(hash, b => b.toString(16).padStart(2, '0')).join('')
}
async function partTicketResponse(env, key, uploadId, marker, size, partSize) {
  if (!Number.isSafeInteger(partSize) || partSize <= 0) return {}
  try {
    const partTicket = await createUploadPartTicket(env, { key, uploadId, marker, size, partSize })
    return partTicket ? { partTicket, partTicketInHeader: true } : {}
  } catch (error) {
    // 凭据只优化上传耗时；签名服务暂时不可用时继续用 marker HEAD，不能丢掉已创建的会话。
    console.warn('[multipart-ticket] issue failed; marker validation remains enabled', error instanceof Error ? error.message : String(error))
    return {}
  }
}
async function createMultipart(request, env, key, cors, scopedCredential = null) {
  const meta = await readJson(request, 16 * 1024, true)
  const contentType = typeof meta.contentType === 'string' && meta.contentType ? meta.contentType : guessType(key)
  const contentEncoding = safeContentEncoding(meta.contentEncoding)
  const requestId = meta.requestId === undefined ? '' : String(meta.requestId)
  if (contentType.length > 256 || /[\r\n]/.test(contentType)) throw new HttpError(400, '无效 contentType')
  if (!Number.isSafeInteger(meta.size) || meta.size <= 0) throw new HttpError(400, 'size 必须是正整数')
  const size = meta.size
  if (scopedCredential && size !== scopedCredential.size) throw new HttpError(413, '文件大小与提交配额不符', 'submission_size_mismatch')
  if (size > maxMultipartUploadBytes(env)) throw new HttpError(413, '文件超过当前 Worker 的分片上传大小上限', 'upload_too_large')
  const partSize = meta.partSize === undefined ? 0 : meta.partSize
  if (partSize !== 0 && (!Number.isSafeInteger(partSize) || partSize < 5 * 1024 * 1024 || partSize > MAX_PART_BYTES || Math.ceil(size / partSize) > 10000)) {
    throw new HttpError(400, '无效 partSize 或分片数超过 R2 上限', 'invalid_part_size')
  }
  if (requestId && !/^[a-z0-9_-]{16,128}$/i.test(requestId)) throw new HttpError(400, '无效 requestId')
  const name = typeof meta.name === 'string' ? meta.name.slice(0, 200) : ''
  // 全量强校验打开后，旧后台客户端也必须在创建会话时进入带摘要协议；否则它会先写出
  // 一个没有完整性标记的分片会话，直到玩家读取时才发现这份对象永远无法通过门禁。
  const integrityRequired = meta.integrityRequired === true ||
    (env.REQUIRE_ALL_ROM_INTEGRITY === 'true' && integrityKeyValid(key))
  if (integrityRequired && !integrityKeyValid(key)) throw new HttpError(400, '完整性校验只支持 roms/ 下的 ROM 与 BIOS', 'invalid_integrity_key')
  if (scopedCredential && !/^[a-z0-9_-]{16,128}$/i.test(requestId)) {
    throw new HttpError(400, '用户投稿分片上传必须使用幂等请求编号', 'submission_request_id_required')
  }
  const requestSignature = requestId ? await multipartRequestSignature(contentType, contentEncoding, size, name, integrityRequired) : ''
  const bucket = bucketForWrite(env, key)
  let marker = ''
  if (requestId) {
    marker = scopedCredential ? await submissionUploadMarker(key) : await idempotentRequestMarker(key, requestId)
    const existing = await bucket.head(marker)
    if (existing) {
      const record = existing.customMetadata || {}
      // 用户投稿按 key 固定唯一分片会话：避免短期凭据被反复用新 requestId 制造孤儿 R2 会话。
      // 普通管理员上传继续按 requestId 找回原会话，处理创建请求回包丢失的弱网场景。
      if (record.key !== key || record.requestId !== requestId || record.requestSignature !== requestSignature || !record.uploadId) {
        throw new HttpError(409, scopedCredential ? '这个投稿文件已有上传任务；请使用原文件继续或先撤回投稿' : '分片创建幂等标记与请求不匹配，请到 ROM 存储检查残留会话',
          scopedCredential ? 'submission_upload_in_progress' : 'multipart_idempotency_conflict')
      }
      const partSize = Number(record.partSize) || 0
      const partTicket = await partTicketResponse(env, key, record.uploadId, marker, Number(record.size), partSize)
      return json({ ok: true, key, uploadId: record.uploadId, marker, requestSignature, maxPartBytes: MAX_PART_BYTES,
        partNumberInHeader: true, partSizeEnforced: partSize > 0, ...partTicket, reused: true }, cors)
    }
  }
  if (scopedCredential && await bucket.head(key)) throw new HttpError(409, '这个提交文件已经上传完成，不能覆盖', 'submission_file_exists')
  let upload
  try {
    upload = await bucket.createMultipartUpload(key, {
      httpMetadata: { contentType, ...(contentEncoding ? { contentEncoding } : {}), cacheControl: writeCacheControl(env) },
      ...((requestId || integrityRequired) ? { customMetadata: {
        ...(requestId ? { '8bitgo-request-id': requestId, '8bitgo-request-signature': requestSignature } : {}),
        ...(integrityRequired ? { '8bitgo-integrity-required': 'sha256-v1' } : {}),
      } } : {}),
    })
  } catch (error) {
    // 让管理员端能区分“创建会话时的临时 R2 故障”和后续分片失败；只有这个明确的
    // Worker 可重试响应才允许客户端重试 POST，避免把未知网关响应当成幂等操作。
    return storageFailure(error, cors, '开始分片上传')
  }
  if (!marker) marker = await deterministicMarker(key, upload.uploadId)
  try {
    // Preserve the original list-with-metadata interface without per-marker GETs.
    const record = { key, uploadId: upload.uploadId,
      ...(requestId ? { requestId, requestSignature } : {}), size,
      ...(partSize ? { partSize } : {}),
      name, integrityRequired: integrityRequired ? 'true' : 'false', at: new Date().toISOString() }
    // Local 7,000-byte metadata guard leaves headroom below the documented
    // 8,192-byte object metadata budget. Count UTF-8 bytes, not JS characters.
    const customMetadata = Object.fromEntries(Object.entries(record).map(([k,v]) => [k, String(v)]))
    const metadataBytes = Object.entries(customMetadata).reduce((n, [k,v]) => n + encoder.encode(k).length + encoder.encode(v).length, 0)
    if (metadataBytes > 7000) {
      // Legacy frontends rely on list metadata. Reject before committing an unlistable session.
      throw new HttpError(400, 'key、文件名与分片标识合计过长，请缩短文件名', 'metadata_too_large')
    }
    const storedMarker = await bucket.put(marker, new Uint8Array(0), {
      customMetadata,
      // 同标签页刷新或多个后台窗口可能同时恢复同一账本；先查再写不是原子操作。
      // R2 条件写入保证同一个 requestId 最多只有一个会话成为恢复目标。
      ...(requestId ? { onlyIf: { etagDoesNotMatch: '*' } } : {}),
    })
    if (!storedMarker && requestId) {
      let cleanupFailed = false
      try { await upload.abort() } catch { cleanupFailed = true }
      if (cleanupFailed) {
        return json({ ok: false, error: '并发创建会话时未能中止多余会话，请保留 uploadId 进行清理', code: 'multipart_marker_write_failed', key, uploadId: upload.uploadId, marker, retryable: true, cleanupRequired: true }, cors, 503)
      }
      const winner = await bucket.head(marker).catch(() => null)
      const winnerRecord = winner?.customMetadata || {}
      if (winner && winnerRecord.key === key && winnerRecord.requestId === requestId &&
          winnerRecord.requestSignature === requestSignature && winnerRecord.uploadId) {
        const partSize = Number(winnerRecord.partSize) || 0
        const partTicket = await partTicketResponse(env, key, winnerRecord.uploadId, marker, Number(winnerRecord.size), partSize)
        return json({ ok: true, key, uploadId: winnerRecord.uploadId, marker, requestSignature, maxPartBytes: MAX_PART_BYTES,
          partNumberInHeader: true, partSizeEnforced: partSize > 0, ...partTicket, reused: true }, cors)
      }
      if (winner) return json({ ok: false, error: '分片创建幂等标记与请求不匹配，请到 ROM 存储检查残留会话', code: 'multipart_idempotency_conflict' }, cors, 409)
      return json({ ok: false, error: '并发创建会话的恢复标记暂时不可读；多余会话已中止，请用同一请求 ID 重试', code: 'multipart_marker_race_lost', retryable: true }, cors, 503)
    }
  } catch (error) {
    let cleanupFailed = false
    try { await upload.abort() } catch { cleanupFailed = true }
    if (!cleanupFailed) {
      try {
        const storedMarker = await bucket.head(marker)
        // 只删回读后仍指向本次 uploadId 的标记，避免并发的同 requestId 请求互删账本。
        if (storedMarker?.customMetadata?.key === key && storedMarker.customMetadata.uploadId === upload.uploadId) {
          await bucket.delete(marker)
        }
      } catch { cleanupFailed = true }
    }
    if (cleanupFailed) {
      return json({ ok: false, error: '标记写入失败且会话或标记清理未确认，请保留返回的 uploadId 进行清理', code: 'multipart_marker_write_failed', key, uploadId: upload.uploadId, marker, retryable: true, cleanupRequired: true }, cors, 503)
    }
    if (error instanceof HttpError) throw error
    return json({ error: '标记写入失败，已中止新建的分片会话', code: 'multipart_marker_write_failed', retryable: true }, cors, 503)
  }
  const partTicket = await partTicketResponse(env, key, upload.uploadId, marker, size, partSize)
  return json({ ok: true, key, uploadId: upload.uploadId, marker, ...(requestId ? { requestSignature } : {}),
    maxPartBytes: MAX_PART_BYTES, partNumberInHeader: true, partSizeEnforced: partSize > 0, ...partTicket }, cors)
}
async function uploadPart(request, env, key, uploadId, partNumber, markerKey, partTicket, cors) {
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) throw new HttpError(400, 'partNumber 必须是 1..10000 的整数')
  if (!request.body) throw new HttpError(400, 'empty part')
  try {
    let partLimit = MAX_PART_BYTES
    let expectedLength = null
    if (markerKey) {
      if (!markerKeyValid(markerKey)) throw new HttpError(400, '无效分片标记')
      const ticket = await verifyUploadPartTicket(partTicket, env, { key, uploadId, marker: markerKey }, partNumber)
      if (ticket) {
        if (ticket.size > maxMultipartUploadBytes(env)) throw new HttpError(409, '分片标记中的文件大小无效', 'multipart_marker_mismatch')
        expectedLength = ticket.expectedLength
        partLimit = expectedLength
      } else {
        const marker = await bucketForWrite(env, key).head(markerKey)
        const metadata = marker?.customMetadata || {}
        if (metadata.key !== key || metadata.uploadId !== uploadId) throw new HttpError(409, '分片标记与上传会话不匹配', 'multipart_marker_mismatch')
        const partSize = Number(metadata.partSize) || 0
        if (partSize > 0) {
          const size = Number(metadata.size)
          if (!Number.isSafeInteger(size) || size <= 0 || size > maxMultipartUploadBytes(env) || partSize > MAX_PART_BYTES) {
            throw new HttpError(409, '分片标记中的文件大小无效', 'multipart_marker_mismatch')
          }
          const partCount = Math.ceil(size / partSize)
          if (partNumber > partCount) throw new HttpError(400, 'partNumber 超出文件分片数')
          expectedLength = Math.min(partSize, size - (partNumber - 1) * partSize)
          partLimit = expectedLength
        }
      }
    }
    const declared = declaredLength(request, partLimit)
    if (declared === 0) throw new HttpError(400, 'empty part')
    if (expectedLength !== null && declared !== null && declared !== expectedLength) {
      throw new HttpError(400, '分片长度与创建会话时声明的计划不符', 'multipart_part_size_mismatch')
    }
    const upload = bucketForWrite(env, key).resumeMultipartUpload(key, uploadId)
    const part = await writeBody(request, partLimit, async body => {
      // 带 Content-Length 的生产请求会由 writeBody 包进 FixedLengthStream；此时只能让流
      // 自己核对帧长度，byteLength 仅适用于无长度头时已受限读取出来的内存缓冲区。
      const bodyLength = body instanceof ArrayBuffer ? body.byteLength : ArrayBuffer.isView(body) ? body.byteLength : null
      if (bodyLength === 0) throw new HttpError(400, 'empty part')
      if (expectedLength !== null && bodyLength !== null && bodyLength !== expectedLength) {
        throw new HttpError(400, '分片长度与创建会话时声明的计划不符', 'multipart_part_size_mismatch')
      }
      return upload.uploadPart(partNumber, body)
    }, partLimit)
    // 分片响应也回报当前 Worker 的协议能力：若请求头因一次普通断线而临时退回查询参数，
    // 客户端可据此继续用稳定 URL 上传剩余分片；真正回滚到旧 Worker 时则保持旧协议。
    return json({ ok: true, partNumber: part.partNumber, etag: part.etag, partNumberInHeader: true }, cors)
  } catch (error) { return storageFailure(error, cors, 'uploadPart') }
}
async function completeMultipart(request, env, key, uploadId, cors, scopedCredential = null) {
  const body = await readJson(request, MAX_JSON_BYTES)
  const parts = body.parts
  if (!Array.isArray(parts) || !parts.length || parts.length > 10000) throw new HttpError(400, 'body 需要 1..10000 个 parts')
  const requestId = body.requestId === undefined ? '' : String(body.requestId)
  const requestSignature = typeof body.requestSignature === 'string' ? body.requestSignature : ''
  const expectedSize = body.size
  if (scopedCredential && expectedSize !== scopedCredential.size) throw new HttpError(413, '完成大小与提交配额不符', 'submission_size_mismatch')
  const bucket = bucketForWrite(env, key)
  const markerKey = typeof body.marker === 'string' && markerKeyValid(body.marker) ? body.marker : ''
  const strictIntegrityRequired = env.REQUIRE_ALL_ROM_INTEGRITY === 'true' && integrityKeyValid(key)
  if (!Number.isSafeInteger(expectedSize) || expectedSize <= 0 || expectedSize > maxMultipartUploadBytes(env)) {
    throw new HttpError(expectedSize > maxMultipartUploadBytes(env) ? 413 : 400,
      expectedSize > maxMultipartUploadBytes(env) ? '文件超过当前 Worker 的分片上传大小上限' : '分片完成请求缺少有效 size',
      expectedSize > maxMultipartUploadBytes(env) ? 'upload_too_large' : 'invalid_multipart_size')
  }
  let marker = null
  if (markerKey) {
    try { marker = await bucket.head(markerKey) }
    catch (error) { return storageFailure(error, cors, '读取分片标记') }
    const storedSize = Number(marker?.customMetadata?.size) || 0
    if (marker && (marker.customMetadata?.key !== key || marker.customMetadata?.uploadId !== uploadId ||
        (storedSize > 0 && storedSize !== expectedSize))) {
      throw new HttpError(409, '分片标记与完成请求不匹配', 'multipart_marker_mismatch')
    }
  }
  const markerMetadata = marker?.customMetadata || {}
  const integrityRequired = strictIntegrityRequired || body.integrityRequired === true ||
    (markerMetadata.key === key && markerMetadata.uploadId === uploadId && markerMetadata.integrityRequired === 'true')
  const integrityManifest = body.integrityManifest || null
  if (requestId && (!/^[a-z0-9_-]{16,128}$/i.test(requestId) ||
      (requestSignature && !/^[a-f0-9]{64}$/i.test(requestSignature)))) {
    throw new HttpError(400, '分片完成请求的幂等 ID 或大小无效')
  }
  if (scopedCredential && !requestId) throw new HttpError(400, '用户投稿分片完成必须使用幂等请求编号', 'submission_request_id_required')
  if (scopedCredential) {
    const current = await bucket.head(key)
    if (current) {
      if (current.size === expectedSize && current.customMetadata?.['8bitgo-request-id'] === requestId &&
          current.customMetadata?.['8bitgo-request-signature'] === requestSignature && requestSignature) {
        return json({ ok: true, key, size: current.size, etag: current.httpEtag, reused: true,
          markerRemoved: true, integrityPublished: false }, cors)
      }
      throw new HttpError(409, '这个提交文件已经上传完成，不能覆盖', 'submission_file_exists')
    }
  }
  if (integrityManifest && (!integrityRequired || !Number.isSafeInteger(expectedSize) || expectedSize <= 0 ||
      !validIntegrityManifest(integrityManifest, key, expectedSize))) {
    throw new HttpError(400, 'ROM 分片完成缺少有效 SHA-256 清单；R2 对象尚未合并', 'invalid_integrity_manifest')
  }
  if (integrityRequired && !integrityManifest) {
    // 旧页面无法补算上传分片的 SHA-256；确认中止并清掉 marker，免得严格模式切换前的半成品
    // 永久占着 R2 multipart 空间。若清理没有确认，保留明确的重试状态，不声称已经回收。
    const cleanup = await abortMultipart(env, key, uploadId, body.marker, cors)
    if (!cleanup.ok) {
      const details = await cleanup.json().catch(() => null)
      return json({ error: 'ROM 缺少 SHA-256 清单且分片会话清理未确认；最终对象尚未合并',
        code: 'integrity_manifest_required', cleanupRequired: true, retryable: true,
        aborted: details?.aborted === true, markerRemoved: details?.markerRemoved === true }, cors, 503, { 'Retry-After': '2' })
    }
    throw new HttpError(428, 'ROM 分片缺少 SHA-256 清单，未合并且已中止；请从头重新上传', 'integrity_manifest_required')
  }
  // 客户端恢复上传时可能乱序提交 parts；按编号放回固定槽位，保持兼容但把 O(n log n) 排序改成 O(n)。
  const normalized = []
  normalized.length = parts.length
  let normalizedCount = 0
  for (const part of parts) {
    const partNumber = Number(part?.partNumber)
    const etag = typeof part?.etag === 'string' ? part.etag : ''
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > parts.length ||
        !etag || etag.length > 256 || /[\x00-\x1f\x7f]/.test(etag) || normalized[partNumber - 1]) {
      throw new HttpError(400, 'parts 必须含连续 partNumber 和有效 etag')
    }
    normalized[partNumber - 1] = { partNumber, etag }
    normalizedCount += 1
  }
  if (normalizedCount !== parts.length) throw new HttpError(400, 'parts 必须含连续 partNumber 和有效 etag')
  const plannedPartSize = Number(markerMetadata.partSize) || 0
  if (plannedPartSize > 0 && normalized.length !== Math.ceil(expectedSize / plannedPartSize)) {
    throw new HttpError(400, '完成分片数与创建会话时的计划不符', 'multipart_part_count_mismatch')
  }
  try {
    const object = await bucket.resumeMultipartUpload(key, uploadId).complete(normalized)
    if (object.size !== expectedSize || object.size > maxMultipartUploadBytes(env)) {
      // R2 在 complete 前没有 listParts；按会话账本先校验计划，合并后再核对总字节数，避免错误对象被确认成功。
      return json({ error: '合并后的文件大小与创建会话时声明不符；对象未被确认，请核查目标 key',
        code: 'multipart_size_mismatch', expectedSize, actualSize: object.size }, cors, 409)
    }
    const integrityPublished = integrityRequired && Boolean(integrityManifest)
    if (integrityPublished) {
      // R2 的 complete() 返回值不带 customMetadata（2027-01-02 线上实测）。直接拿它判断，每次合并成功
      // 都会先回一个 503，要靠客户端重试才算上传完成。标记以回读的同一版本对象为准。
      const stored = object.customMetadata?.['8bitgo-integrity-required'] ? object : await bucket.head(key)
      if (stored?.httpEtag !== object.httpEtag || stored.size !== expectedSize ||
          stored.customMetadata?.['8bitgo-integrity-required'] !== 'sha256-v1') {
        throw new HttpError(503, '合并后的 ROM 对象缺少预期大小或完整性标记', 'integrity_object_changed')
      }
      await publishIntegrityManifest(env, key, object.httpEtag, object.size, integrityManifest)
    }
    const markerRemoved = await dropMarker(env, key, uploadId, body.marker)
    return json({ ok: true, key, size: object.size, etag: object.httpEtag, uploaded: object.uploaded, markerRemoved,
      integrityPublished }, cors)
  } catch (error) {
    // 同一上传可能由两个恢复中的标签页同时提交；R2 只允许一个 complete 消耗会话，
    // 输家只在最终对象仍带同一请求 ID 且大小匹配时复用成功，绝不把同名新对象误认成本次结果。
    if (requestId && isMissingMultipartUpload(error)) {
      try {
        let object
        try { object = await bucket.head(key) } catch { /* 保留原始 complete 错误 */ }
        if (object?.size === expectedSize && object.size <= maxMultipartUploadBytes(env) && object.customMetadata?.['8bitgo-request-id'] === requestId &&
            requestSignature && object.customMetadata?.['8bitgo-request-signature'] === requestSignature) {
          const integrityPublished = integrityRequired && Boolean(integrityManifest)
          if (integrityPublished) {
            if (object.customMetadata?.['8bitgo-integrity-required'] !== 'sha256-v1') {
              return json({ error: '已合并对象缺少完整性标记，拒绝作为成功复用', code: 'integrity_object_changed' }, cors, 503)
            }
            try { await publishIntegrityManifest(env, key, object.httpEtag, object.size, integrityManifest) }
            catch (publishError) { return storageFailure(publishError, cors, 'integrity manifest') }
          }
          const markerRemoved = await dropMarker(env, key, uploadId, body.marker)
          return json({ ok: true, key, size: object.size, etag: object.httpEtag, uploaded: object.uploaded,
            markerRemoved, reused: true, integrityPublished }, cors)
        }
      } catch { /* 保留原始 complete 错误，不能把 HEAD 故障说成上传成功。 */ }
    }
    return storageFailure(error, cors, 'complete')
  }
}
async function abortMultipart(env, key, uploadId, marker, cors) {
  try {
    await bucketForWrite(env, key).resumeMultipartUpload(key, uploadId).abort()
  } catch (error) {
    // 只有 R2 明确表示 uploadId 不存在时才继续清标记；其它错误可能仍有分片可续。
    if (!isMissingMultipartUpload(error)) {
      return json({ ok: false, key, aborted: false, markerRemoved: false, fatal: false, retryable: true, error: '中止未确认成功，续传标记已保留，请重试' }, cors, 503, { 'Retry-After': '2' })
    }
  }
  const markerRemoved = await dropMarker(env, key, uploadId, marker)
  return json({ ok: markerRemoved, key, aborted: true, markerRemoved, ...(markerRemoved ? {} : { retryable: true, error: '分片已中止，但标记清理未完成' }) }, cors, markerRemoved ? 200 : 503)
}
async function handleMultipartIndex(request, env, url, cors) {
  if (request.method === 'DELETE') {
    const marker = url.searchParams.get('marker') || ''
    if (!markerKeyValid(marker)) throw new HttpError(400, 'bad marker')
    // Explicit administrator operation: remove marker ONLY, do not claim to abort parts.
    await Promise.all(allBuckets(env).map(b => b.bucket.delete(marker)))
    return json({ ok: true, marker, markerOnly: true }, cors)
  }
  if (request.method !== 'GET') return methodNotAllowed(cors, 'GET, DELETE, OPTIONS')
  const page = await listAcross(allBuckets(env), { prefix: MULTIPART_PREFIX, limit: 1000, include: ['customMetadata'] }, url.searchParams.get('cursor'), 'multipart')
  const uploads = page.entries.map(({ object: o, bucket }) => {
    const m = o.customMetadata || {}
    return { marker: o.key, key: m.key || '', uploadId: m.uploadId || '', size: Number(m.size) || 0, name: m.name || '', at: m.at || o.uploaded, bucket }
  }).sort((a,b) => String(b.at).localeCompare(String(a.at)))
  return json({ uploads, truncated: page.truncated, cursor: page.cursor }, cors)
}
/** Fast v2 cleanup, validated supplied legacy marker, then bounded paginated legacy scan. */
async function dropMarker(env, key, uploadId, supplied) {
  try {
    const bucket = bucketForWrite(env, key)
    const deterministic = await deterministicMarker(key, uploadId)
    const candidates = [...new Set([deterministic, ...(markerKeyValid(supplied) ? [supplied] : [])])]
    for (const candidate of candidates) {
      const object = await bucket.head(candidate)
      if (!object) continue
      if (object.customMetadata?.key !== key || object.customMetadata?.uploadId !== uploadId) continue
      await bucket.delete(candidate)
      return true
    }
    // Old random-marker clients may not send the marker. Follow all pages up to a
    // request budget; NEVER pretend a capped scan proved no marker exists.
    let pages = 0
    for (const { bucket: b } of allBuckets(env)) {
      let cursor
      do {
        if (++pages > 24) return false
        const page = await b.list({ prefix: MULTIPART_PREFIX, cursor, limit: 1000, include: ['customMetadata'] })
        const hit = page.objects.find(o => o.customMetadata?.key === key && o.customMetadata?.uploadId === uploadId)
        if (hit) { await b.delete(hit.key); return true }
        if (page.truncated && (!page.cursor || page.cursor === cursor)) return false
        cursor = page.truncated ? page.cursor : undefined
      } while (cursor)
    }
    return true
  } catch { return false }
}

/**
 * 复用已上传的公开 ZIP 生成私有转换源，避免浏览器把同一份 1GB ZIP 再上行一次。
 * R2 的 GET 与 PUT 都走流；FixedLengthStream 让 R2 知道长度，并在字节数变化时拒绝提交。
 */
async function copyRomToSockdriveStaging(request, env, destination, cors) {
  if (!/^sockdrive-staging\/[a-f0-9-]{16,}\.zip$/i.test(destination)) {
    throw new HttpError(400, '无效的 Sockdrive staging key')
  }
  const body = await readJson(request, 4096)
  const sourceKey = String(body.sourceKey || '').trim()
  const sourceSize = Number(body.sourceSize)
  const sourceEtag = String(body.sourceEtag || '').trim()
  if (!validKey(sourceKey) || !sourceKey.startsWith('roms/') || !/\.zip$/i.test(sourceKey)) {
    throw new HttpError(400, '只允许从公开 ROM ZIP 创建 Sockdrive staging')
  }
  if (!Number.isSafeInteger(sourceSize) || sourceSize < 32 * 1024 || sourceSize > 1900 * 1024 * 1024) {
    throw new HttpError(400, 'ROM ZIP 大小超出 Sockdrive 转换范围')
  }
  if (!/^"[^"\r\n]{1,250}"$/.test(sourceEtag)) throw new HttpError(400, '缺少公开 ROM 的强 ETag')

  const existing = await env.ROMS.head(destination)
  if (existing) {
    const metadata = existing.customMetadata || {}
    if (existing.size === sourceSize && metadata.sockdriveSourceKey === sourceKey && metadata.sockdriveSourceEtag === sourceEtag) {
      return json({ ok: true, key: destination, size: existing.size, etag: existing.httpEtag, reused: true }, cors)
    }
    throw new HttpError(409, '这个 staging key 已被另一份 ZIP 占用')
  }

  const source = await env.ROMS.get(sourceKey, { onlyIf: new Headers({ 'If-Match': sourceEtag }) })
  if (!source) throw new HttpError(404, '完整回退 ZIP 不存在')
  if (!('body' in source)) throw new HttpError(412, '完整回退 ZIP 已变化，请重新上传后再生成流式盘')
  if (source.httpEtag !== sourceEtag) throw new HttpError(412, '完整回退 ZIP 版本不匹配，请重新上传后再生成流式盘')
  if (source.size !== sourceSize) throw new HttpError(409, '完整回退 ZIP 大小与上传结果不一致')

  let copied
  if (typeof FixedLengthStream === 'undefined') {
    // Node 离线测试没有 Workerd 的定长流；生产 Worker 必须走下面的长度校验分支。
    copied = await env.ROMS.put(destination, source.body, {
      httpMetadata: { contentType: 'application/zip' },
      customMetadata: { sockdriveSourceKey: sourceKey, sockdriveSourceEtag: sourceEtag },
      onlyIf: { etagDoesNotMatch: '*' },
    })
  } else {
    const fixed = new FixedLengthStream(source.size)
    const cancel = new AbortController()
    let pumpError
    const pumping = source.body.pipeTo(fixed.writable, { signal: cancel.signal })
      .catch((error) => { pumpError = error })
    try {
      copied = await env.ROMS.put(destination, fixed.readable, {
        httpMetadata: { contentType: 'application/zip' },
        customMetadata: { sockdriveSourceKey: sourceKey, sockdriveSourceEtag: sourceEtag },
        onlyIf: { etagDoesNotMatch: '*' },
      })
      await pumping
      if (pumpError) throw pumpError
    } catch (error) {
      cancel.abort(error)
      if (!fixed.readable.locked) await fixed.readable.cancel(error).catch(() => {})
      await pumping
      throw error
    }
  }
  if (!copied) {
    const raced = await env.ROMS.head(destination)
    const metadata = raced?.customMetadata || {}
    if (raced?.size === sourceSize && metadata.sockdriveSourceKey === sourceKey && metadata.sockdriveSourceEtag === sourceEtag) {
      return json({ ok: true, key: destination, size: raced.size, etag: raced.httpEtag, reused: true }, cors)
    }
    throw new HttpError(409, 'Sockdrive staging 已被并发请求占用')
  }
  if (copied.size !== sourceSize) {
    await env.ROMS.delete(destination)
    throw new HttpError(503, 'Sockdrive staging 复制长度不完整')
  }
  return json({ ok: true, key: destination, size: copied.size, etag: copied.httpEtag, reused: false }, cors)
}
async function handle(request, env, url, cors) {
  if (request.method === 'OPTIONS') {
    if (request.headers.has('Origin') && !cors['Access-Control-Allow-Origin']) return json({ error: 'origin not allowed' }, cors, 403)
    return new Response(null, { status: 204, headers: cors })
  }
  let path
  try { path = decodeURIComponent(url.pathname.replace(/^\/+/, '')) }
  catch { throw new HttpError(400, 'URL 路径编码无效', 'invalid_path') }
  if (path === '' || path === 'ping') {
    if (!['GET', 'HEAD'].includes(request.method)) return methodNotAllowed(cors, 'GET, HEAD, OPTIONS')
    return json({
      ok: true,
      service: '8bitgo-roms',
      writable: Boolean(env.ADMIN_TOKEN),
      multipart: true,
      // 制作机在启用自动队列前会检查这两个能力；旧 Worker 不会误接收随后必坏的 Brotli 产物。
      features: { privateStagingRead: true, contentEncodingUpload: true, sockdriveSourceCopy: true,
        // 队列必须确认 Worker 和源站共用签名密钥，否则上传会在创建任务后才整批失败。
        aiImportPartCredential: typeof env.ROM_UPLOAD_SIGNING_SECRET === 'string' && env.ROM_UPLOAD_SIGNING_SECRET.trim().length >= 32,
        aiImportPromotion: true,
        integrityManifest: true, integrityAtomicUpload: true, integrityBackfill: true,
        requireAllRomIntegrity: env.REQUIRE_ALL_ROM_INTEGRITY === 'true' },
      time: new Date().toISOString(),
    }, cors)
  }
  /*
   * 转换源文件只有制作机需要读取。key 虽然带随机 UUID，但“猜不到”不是权限边界；
   * 若继续公开 GET，管理员上传的原始商业镜像会在转换完成前暴露在公开资源域名上。
   */
  const userSubmissionPath = path.startsWith('user-submissions/')
  const privateStagingRead = ['GET', 'HEAD'].includes(request.method) &&
    (/^(?:psp|sockdrive)-staging\//.test(path) || userSubmissionPath)
  const adminOperation = privateStagingRead || ['list', 'bulk', 'multipart'].includes(path) ||
    (path === 'integrity' && request.method === 'POST') || ['PUT', 'POST', 'DELETE'].includes(request.method)
  const adminAuthorized = adminOperation ? await authorizedAsync(request, env) : false
  const bearer = /^Bearer\s+(.+)$/i.exec(request.headers.get('Authorization') || '')?.[1]?.trim() || ''
  const scopedCredential = !adminAuthorized && bearer ? await userSubmissionCredential(bearer, env) : null
  const aiImportCredential = !adminAuthorized && !scopedCredential && bearer
    ? await aiGameImportPartCredential(bearer, env) : null
  if (userSubmissionPath && ['GET', 'HEAD'].includes(request.method) && !adminAuthorized) {
    // 私有提交对象不暴露是否存在；用户短期上传令牌也没有读取权限。
    return json({ error: 'not found' }, cors, 404)
  }
  if (adminOperation && !adminAuthorized && !scopedCredential && !aiImportCredential) return json({ error: 'unauthorized' }, cors, 401)
  if (aiImportCredential && (aiImportCredential.key !== path || !userSubmissionPath || request.method !== 'PUT' ||
      !url.searchParams.has('uploadId') || !markerKeyValid(url.searchParams.get('marker') || '') ||
      (!url.searchParams.has('partNumber') && !request.headers.has(PART_NUMBER_HEADER)))) {
    return json({ error: 'credential scope mismatch' }, cors, 403)
  }
  if (scopedCredential && (scopedCredential.key !== path || !userSubmissionPath ||
      !['PUT', 'POST', 'DELETE'].includes(request.method))) {
    return json({ error: 'credential scope mismatch' }, cors, 403)
  }
  if (!env.ROMS) throw new HttpError(503, 'ROMS 绑定缺失', 'missing_binding')
  if (path === 'list') {
    if (request.method !== 'GET') return methodNotAllowed(cors, 'GET, OPTIONS')
    return objectList(env, url, cors)
  }
  if (path === 'integrity') return handleIntegrity(request, env, url, cors)
  if (path === 'multipart') return handleMultipartIndex(request, env, url, cors)
  if (path === 'ai-import-promote') {
    if (request.method !== 'POST') return methodNotAllowed(cors, 'POST, OPTIONS')
    if (!adminAuthorized) return json({ error: 'unauthorized' }, cors, 401)
    return promoteAiImportObject(request, env, cors)
  }
  if (request.method === 'POST' && !url.search && /^sockdrive-staging\/[a-f0-9-]{16,}\.zip$/i.test(path)) {
    return copyRomToSockdriveStaging(request, env, path, cors)
  }
  if (path === 'bulk') {
    if (request.method !== 'POST') return methodNotAllowed(cors, 'POST, OPTIONS')
    const body = await readJson(request, MAX_JSON_BYTES)
    if (!Array.isArray(body.keys) || !body.keys.length || body.keys.length > 1000 || body.keys.some(k => !validKey(k))) {
      throw new HttpError(400, 'keys 必须是 1..1000 个合法对象 key')
    }
    return deleteResponse(env, [...new Set(body.keys)], cors, true)
  }
  if (RESERVED.has(path) || path.startsWith(INTEGRITY_PREFIX) || !validKey(path)) return json({ error: 'not found' }, cors, 404)
  const key = path
  const hasUploadId = url.searchParams.has('uploadId')
  const uploadId = url.searchParams.get('uploadId')
  const startsUpload = url.searchParams.has('uploads')
  const hasPart = url.searchParams.has('partNumber')
  const hasPartHeader = request.headers.has(PART_NUMBER_HEADER)
  const hasMarker = url.searchParams.has('marker')
  for (const parameter of ['uploadId', 'uploads', 'partNumber', 'marker']) {
    if (url.searchParams.getAll(parameter).length > 1) throw new HttpError(400, '分片参数不能重复')
  }
  if (hasUploadId && !validUploadId(uploadId)) throw new HttpError(400, '无效 uploadId')
  // A malformed multipart request must NEVER fall through to single PUT/DELETE:
  // missing uploadId could otherwise overwrite a final object with one part, or delete it.
  if (startsUpload && (request.method !== 'POST' || hasUploadId || hasPart || hasPartHeader || hasMarker)) throw new HttpError(400, 'uploads 仅可用于创建分片会话')
  if ((hasPart || hasPartHeader) && (!hasUploadId || request.method !== 'PUT')) throw new HttpError(400, 'partNumber 需要 PUT 与有效 uploadId')
  if (hasMarker && (!hasUploadId || !['PUT', 'DELETE'].includes(request.method))) throw new HttpError(400, 'marker 需要 PUT/DELETE 与有效 uploadId')
  if (hasUploadId && !['POST', 'PUT', 'DELETE'].includes(request.method)) throw new HttpError(400, 'uploadId 不适用于此请求方法')
  if (request.method === 'POST') {
    if (url.searchParams.has('uploads')) return createMultipart(request, env, key, cors, scopedCredential)
    if (uploadId) return completeMultipart(request, env, key, uploadId, cors, scopedCredential)
    throw new HttpError(400, 'POST 需要 ?uploads 或 ?uploadId=')
  }
  if (request.method === 'PUT' && uploadId) {
    const queryPartNumber = hasPart ? Number(url.searchParams.get('partNumber')) : null
    const headerText = request.headers.get(PART_NUMBER_HEADER)
    const headerPartNumber = hasPartHeader && /^\d+$/.test(headerText || '') ? Number(headerText) : null
    if ((hasPart && (!Number.isInteger(queryPartNumber) || queryPartNumber < 1 || queryPartNumber > 10000)) ||
        (hasPartHeader && (!Number.isInteger(headerPartNumber) || headerPartNumber < 1 || headerPartNumber > 10000))) {
      throw new HttpError(400, 'partNumber 必须是 1..10000 的整数')
    }
    if (queryPartNumber !== null && headerPartNumber !== null && queryPartNumber !== headerPartNumber) {
      throw new HttpError(400, '查询参数与请求头中的 partNumber 不一致')
    }
    return uploadPart(request, env, key, uploadId, headerPartNumber ?? queryPartNumber,
      url.searchParams.get('marker') || '', request.headers.get('X-8BG-Part-Ticket') || '', cors)
  }
  if (request.method === 'DELETE' && uploadId) return abortMultipart(env, key, uploadId, url.searchParams.get('marker'), cors)
  if (request.method === 'DELETE' && scopedCredential) throw new HttpError(403, '用户凭据只能中止未完成的分片上传', 'credential_scope_mismatch')
  if (request.method === 'PUT') {
    const limit = scopedCredential ? Math.min(maxUploadBytes(env), scopedCredential.size) : maxUploadBytes(env)
    if (scopedCredential) {
      const declared = declaredLength(request, scopedCredential.size)
      if (declared !== null && declared !== scopedCredential.size) throw new HttpError(400, '上传长度与提交文件大小不符', 'submission_size_mismatch')
      if (await bucketForWrite(env, key).head(key)) throw new HttpError(409, '这个提交文件已经上传完成，不能覆盖', 'submission_file_exists')
    }
    const contentType = request.headers.get('Content-Type') || guessType(key)
    const contentEncoding = safeContentEncoding(request.headers.get('Content-Encoding'))
    const integrityHeader = request.headers.get('X-8BG-Integrity-Required') || ''
    const manifest = integrityManifestHeader(request)
    const strictIntegrityRequired = env.REQUIRE_ALL_ROM_INTEGRITY === 'true' && integrityKeyValid(key)
    if (integrityHeader && (integrityHeader !== 'sha256-v1' || !integrityKeyValid(key))) {
      throw new HttpError(400, '完整性校验标记无效或 key 不属于 roms/ ROM / BIOS', 'invalid_integrity_key')
    }
    if (strictIntegrityRequired && integrityHeader !== 'sha256-v1') {
      throw new HttpError(428, '此 ROM / BIOS 上传必须提供 SHA-256 完整性清单', 'integrity_manifest_required')
    }
    if ((manifest && (!integrityHeader || !Number.isSafeInteger(manifest.size) || manifest.size <= 0 ||
        !validIntegrityManifest(manifest, key, manifest.size)))) {
      throw new HttpError(400, 'ROM 单发上传必须同时提供有效的 SHA-256 清单和必校验标记', 'invalid_integrity_manifest')
    }
    if (strictIntegrityRequired && !manifest) {
      throw new HttpError(428, 'ROM 单发上传必须提供 SHA-256 清单', 'integrity_manifest_required')
    }
    // 带 Content-Length 的正文会作为流交给 R2，没有 byteLength；先核对声明长度，实际流长度由 FixedLengthStream 约束。
    const declaredUploadLength = manifest ? declaredLength(request, limit) : null
    if (manifest && declaredUploadLength !== null && declaredUploadLength !== manifest.size) {
      throw new HttpError(400, 'ROM 上传长度与 SHA-256 清单不一致', 'invalid_integrity_manifest')
    }
    // Unknown-length single uploads are bounded to 32 MiB. Larger uploads should
    // supply Content-Length or use the existing multipart endpoint, not allocate 512 MiB.
    const object = await writeBody(request, limit, body => {
      if (scopedCredential && typeof body?.byteLength === 'number' && body.byteLength !== scopedCredential.size) throw new HttpError(400, '上传长度与提交文件大小不符', 'submission_size_mismatch')
      // 长度不符必须在 R2 写入前拒绝；提交后才发现会留下带完整性标记、却永远无有效清单的对象。
      // 未知长度的请求会在 writeBody 内缓冲成 Uint8Array；已知长度的 R2 流则以上面的声明长度核对。
      if (manifest && typeof body?.byteLength === 'number' && body.byteLength !== manifest.size) {
        throw new HttpError(400, 'ROM 上传长度与 SHA-256 清单不一致', 'invalid_integrity_manifest')
      }
      return bucketForWrite(env, key).put(key, body, {
        httpMetadata: { contentType, ...(contentEncoding ? { contentEncoding } : {}), cacheControl: writeCacheControl(env) },
        ...(integrityHeader ? { customMetadata: { '8bitgo-integrity-required': 'sha256-v1' } } : {}),
      })
    }, Math.min(limit, MAX_PART_BYTES))
    const integrityPublished = Boolean(integrityHeader && manifest)
    if (integrityPublished) {
      await publishIntegrityManifest(env, key, object.httpEtag, object.size, manifest)
    }
    return json({ ok: true, key, size: object.size, etag: object.httpEtag, uploaded: object.uploaded,
      integrityPublished }, cors)
  }
  if (request.method === 'DELETE') return deleteResponse(env, [key], cors, false)
  if (!['GET', 'HEAD'].includes(request.method)) return methodNotAllowed(cors, 'GET, HEAD, PUT, POST, DELETE, OPTIONS')
  /*
   * romv 是对象版本锁。Range 请求一向按 romv 核对；整份 GET / HEAD 只在 romv 形如 ETag 时核对
   * （v 可能是人工发布号或内容哈希，不核）。以前整份 GET 不核：对象替换后 ?romv=旧 拿到新字节，
   * 还按 30 天写进旧版本地址的边缘缓存。
   */
  const objectVersion = request.headers.has('Range') ? (url.searchParams.get('romv') || '') : romvVersion(url)
  const response = await serveObject(request, env, key, cors,
    privateStagingRead ? 'private, no-store' : cachePolicy(env, url), guessType, objectVersion, {
      rangeBlockBytes: request.headers.get('X-8BG-Integrity-Forward-Aligned') === 'sha256-v1'
        ? INTEGRITY_BLOCK_BYTES : 0,
      integrityGate: (object) => integrityGateFor(env, key, object, cors,
        request.headers.get('X-8BG-Require-Integrity') === 'sha256-v1'),
    })
  if (!privateStagingRead) return response
  const headers = new Headers(response.headers)
  headers.set('Cache-Control', 'private, no-store')
  headers.set('CDN-Cache-Control', 'no-store')
  headers.set('Cloudflare-CDN-Cache-Control', 'no-store')
  headers.set('Pragma', 'no-cache')
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}
export default {
  async fetch(request, env, context) {
    const startedAt = performance.now()
    const url = new URL(request.url)
    // 只读素材域名：独立 CORS、只读 WEBGAMES，绝不落进下面的管理接口（见 html5.js）。
    if (html5Host(url, env)) {
      try { return await handleHtml5(request, env, url, context) }
      catch (error) { return storageFailure(error, html5Cors(request, env), 'html5') }
    }
    const cors = corsHeaders(request, env)
    // 必须排在边缘缓存之前：明文是按凭据交付的，绝不能被 Cache API 存下来给下一个人。
    if (plainProxyHost(url, env) && url.pathname.startsWith('/api/')) {
      try { return await proxyPlainDownload(request, env, url, cors) }
      catch (error) {
        console.warn('[plain-proxy] upstream failed', error instanceof Error ? error.message : String(error))
        const timedOut = error?.name === 'AbortError' || /timeout/i.test(String(error?.message || ''))
        return json({ error: timedOut ? 'upstream timeout' : 'upstream unavailable' }, cors, timedOut ? 504 : 502, { 'Retry-After': '2' })
      }
    }
    const videoRangeKey = previewVideoRangeKey(request, url, cors)
    const videoCache = videoRangeKey && context?.waitUntil ? globalThis.caches?.default : null
    if (videoCache) {
      try {
        const hit = await videoCache.match(videoRangeKey)
        const sliced = hit && await slicedPreviewVideo(hit, request.headers.get('Range'), (offset, length) =>
          recoverPreviewVideoRange(url, env, cors, hit.headers.get('ETag'), Number(hit.headers.get('Content-Length')), offset, length))
        if (sliced) return ['GET', 'HEAD', 'PUT'].includes(request.method) ? responseTiming(sliced, startedAt) : sliced
      } catch (error) {
        console.warn('[video-cache] edge match failed', error instanceof Error ? error.message : String(error))
      }
    }
    const rangePlan = romRangeCachePlan(request, url, cors)
    let edgeCache = (edgeCacheEligible(request, url, cors) || rangePlan) && context?.waitUntil
      ? globalThis.caches?.default
      : null
    if (edgeCache) {
      try {
        const hit = await edgeCache.match(rangePlan?.key || request)
        if (hit && !rangePlan) {
          let checked = hit
          try {
            const key = decodeURIComponent(url.pathname.replace(/^\/+/, ''))
            checked = await markCachedIntegrityResponse(env, key, hit, cors)
          } catch (error) {
            console.warn('[rom-integrity] cached response check failed', error instanceof Error ? error.message : String(error))
            if (hit.headers.get('X-8BitGo-Integrity-Required') === 'sha256-v1') {
              await hit.body?.cancel().catch(() => {})
              checked = json({ error: '缓存 ROM / BIOS 完整性暂不可验证', code: 'integrity_cache_unavailable' },
                { ...cors, 'Cache-Control': 'no-store' }, 503, { 'Retry-After': '2' })
            }
          }
          const response = edgeCacheHeader(checked, 'HIT')
          return ['GET', 'HEAD', 'PUT'].includes(request.method) ? responseTiming(response, startedAt) : response
        }
        if (hit && rangePlan) {
          const contentRange = verifiedRangeHeaders(hit, rangePlan, true)
          if (contentRange) {
            const restored = restoredRangeResponse(hit, contentRange)
            // 带必校验标记的缓存只由 Worker 在找到 ETag 绑定清单后写入；版本 / 范围 / 长度已在上面核对。
            const verified = hit.headers.get('X-8BitGo-Integrity-Required') === 'sha256-v1'
            const response = verified ? restored : await verifyIntegrityRangeResponse(request, env, restored)
            return ['GET', 'HEAD', 'PUT'].includes(request.method) ? responseTiming(response, startedAt) : response
          }
          // 旧缓存或错误对象不能冒充 206；让 R2 重新校验版本并填充正确分片。
          await hit.body?.cancel().catch(() => {})
        }
      } catch (error) {
        // 边缘缓存是加速层，不是可用性依赖；某个 PoP 的 cache.match 故障时仍要回 R2。
        console.warn('[rom-cache] edge match failed', error instanceof Error ? error.message : String(error))
        edgeCache = null
      }
    }
    let response
    try { response = await handle(request, env, url, cors) }
    catch (error) { response = storageFailure(error, cors) }
    try { response = await verifyIntegrityFullResponse(request, env, response, cors) }
    catch (error) { response = storageFailure(error, cors) }
    try { response = await verifyIntegrityRangeResponse(request, env, response) }
    catch (error) { response = storageFailure(error, cors) }
    if (videoCache && videoRangeKey && response.status === 206) {
      const contentRange = /^bytes \d+-\d+\/(\d+)$/.exec(response.headers.get('Content-Range') || '')
      const total = contentRange ? Number(contentRange[1]) : 0
      fillPreviewVideo(videoCache, videoRangeKey, env, cors, context, total, response.headers.get('ETag') || '')
    }
    const rangeContent = rangePlan && verifiedRangeHeaders(response, rangePlan)
    if (edgeCache && rangePlan && rangeContent) {
      context.waitUntil(
        edgeCache.put(rangePlan.key, rangeCacheResponse(response, rangeContent, rangePlan)).catch((error) => {
          console.warn('[rom-cache] range put failed', error instanceof Error ? error.message : String(error))
        }),
      )
      const timed = edgeCacheHeader(response, 'MISS')
      return ['GET', 'HEAD', 'PUT'].includes(request.method) ? responseTiming(timed, startedAt) : timed
    }
    // 分片上传允许封面带 Content-Encoding；Cache API 会丢掉这个头却保留压缩字节（见上面
    // Sockdrive 那段），这种封面宁可每次回 R2，也不能让 HIT 吐出一张解不开的图。
    const encodedCover = COVER_IMAGE_PATH.test(url.pathname) && response.headers.has('Content-Encoding')
    const uncacheableVideo = PREVIEW_VIDEO_PATH.test(url.pathname) && !cacheablePreviewVideo(response)
    /*
     * 写边缘缓存靠 response.clone() 把流一分为二：缓存那一路按 R2 速度读，玩家那一路按网速读，
     * 两路的差额全攒在 Worker 内存里。8MB 的 ROM 分片有界；整份对象以前没有上限，
     * 几个慢速玩家同时拉大文件就能撑爆 128MB 的隔离内存。大文件本来就走 8MB Range 分片缓存，
     * 整份 200 只缓存不超过上限的对象；没有 Content-Length 的也不缓存。
     */
    const fullLength = Number(response.headers.get('Content-Length'))
    const tooLargeForFullPut = !Number.isSafeInteger(fullLength) || fullLength > EDGE_FULL_PUT_MAX_BYTES
    if (edgeCache && response.status === 404 && COVER_IMAGE_PATH.test(url.pathname)) {
      // 缺图会让同一页面的每次访问都穿透 R2（缩略图还要按 4 个位置依次找），短暂记住「没有」
      context.waitUntil(
        edgeCache.put(new Request(request.url, { method: 'GET' }), missingCoverResponse(response)).catch((error) => {
          console.warn('[rom-cache] negative put failed', error instanceof Error ? error.message : String(error))
        }),
      )
      return ['GET', 'HEAD', 'PUT'].includes(request.method) ? responseTiming(response, startedAt) : response
    }
    if (edgeCache && response.status === 200 && response.body && !response.headers.has('Content-Range') && !encodedCover && !uncacheableVideo && !tooLargeForFullPut &&
      responseMatchesRomv(response, url)) {
      // clone 后立刻回玩家；75 MB 的 NDS ROM 写边缘缓存不能挡住首包。
      const cacheKey = new Request(request.url, { method: 'GET' })
      context.waitUntil(
        edgeCache.put(cacheKey, response.clone()).catch((error) => {
          console.warn('[rom-cache] edge put failed', error instanceof Error ? error.message : String(error))
        }),
      )
      const timed = edgeCacheHeader(response, 'MISS')
      return ['GET', 'HEAD', 'PUT'].includes(request.method) ? responseTiming(timed, startedAt) : timed
    }
    // HEAD responses (including errors and /ping) MUST NOT contain a body.
    if (request.method === 'HEAD' && response.body) {
      try { await response.body.cancel() } catch { /* already closed */ }
      response = new Response(null, { status: response.status, headers: response.headers })
    }
    return ['GET', 'HEAD', 'PUT'].includes(request.method) ? responseTiming(response, startedAt) : response
  },
}
