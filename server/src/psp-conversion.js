/**
 * PSP ISO -> CHD 后台转换队列。
 *
 * 浏览器仍负责把大 ISO 通过现有 R2 分片接口上传到随机临时 key；服务器只接收 key，
 * 不接收几 GB 的请求体。这样刷新页面不会中断 R2 续传，Cloudflare 的单请求上限也不会
 * 卡住源文件。真正的压缩必须在有本地磁盘的源站做：chdman 需要随机读取输入和输出，
 * 放进 Worker 既超 CPU / 内存预算，也没法可靠地从中断位置恢复。
 *
 * 任务状态落 MySQL。进程中途退出时，下一次启动会把 running 状态改回 queued；R2 上未
 * complete 的旧 multipart 会先中止，再从头发布。最终对象只在 complete 那一刻可见，
 * 玩家永远不会读到半份 CHD。
 */
import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { constants as fsConstants, createWriteStream } from 'node:fs'
import { access, mkdir, open, rm, stat, statfs, writeFile } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import { join, resolve } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { query, queryOne, withTransaction } from './db.js'
import { invalidateContent } from './content.js'
import { assertOptionalResponseLength, parseResponseContentLength } from './bounded-response.js'

const ACTIVE = new Set(['queued', 'downloading', 'converting', 'verifying', 'uploading'])
const INTERRUPTED = ['downloading', 'converting', 'verifying', 'uploading']
const ROM_LANGS = new Set(['zh-Hans', 'zh-Hant', 'en', 'ja'])
const PART_BYTES = 8 * 1024 * 1024
export const ROM_INTEGRITY_BLOCK_BYTES = 2 * 1024 * 1024
const STREAM_BUFFER_BYTES = 4 * 1024 * 1024
const ISO_SECTOR_BYTES = 2048
const MAX_ISO_DIRECTORY_BYTES = 1024 * 1024
const FETCH_ATTEMPTS = 4
const SOURCE_IDLE_MS = 60_000
const WORKER_REQUEST_TIMEOUT_MS = 60_000
const COMMAND_PROBE_TIMEOUT_MS = 5_000
const MAX_ERROR_CHARS = 900

let started = false
let starting = false
let activeWorkers = 0
let pumping = false
let pumpTimer
let claimRetryMs = 5_000
let startupRetryTimer
let lastCapabilityWarning = ''
let sweepTimer
const capabilityCache = new Map()

/** 历史 PSP 队列已上线；共用它的磁盘、R2 幂等发布和清理机制，但按平台选择光盘格式。 */
function discPlatform(value) {
  const platform = String(value || 'psp').trim()
  if (platform !== 'psp' && platform !== 'psx') {
    throw Object.assign(new Error('只支持 PSP 或 PS1 光盘转换'), { status: 400 })
  }
  return platform
}

function positiveInt(raw, fallback, max = Number.MAX_SAFE_INTEGER) {
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  return Number.isSafeInteger(value) && value > 0 && value <= max ? value : fallback
}

export function pspConversionConfig(env = process.env) {
  const workerUrl = String(env.PSP_CONVERT_WORKER_URL || '').trim().replace(/\/+$/, '')
  const workerToken = String(env.PSP_CONVERT_WORKER_TOKEN || env.ADMIN_TOKEN || '').trim()
  const tempDir = resolve(String(env.PSP_CONVERT_TMP_DIR || new URL('../tmp/psp-conversions', import.meta.url).pathname))
  const availableCpus = Math.max(1, availableParallelism())
  const concurrency = Math.min(positiveInt(env.PSP_CONVERT_CONCURRENCY, 1, 2), availableCpus)
  // 多任务时按队列并发均分可用 CPU，避免 2 个任务各自按 8 线程运行、反而互相抢占。
  const processorsPerJob = Math.max(1, Math.min(8, Math.floor(availableCpus / concurrency)))
  return {
    workerUrl,
    workerToken,
    chdman: String(env.PSP_CHDMAN_BIN || 'chdman').trim() || 'chdman',
    tempDir,
    maxIsoBytes: positiveInt(env.PSP_CONVERT_MAX_ISO_MB, 2560, 16 * 1024) * 1024 * 1024,
    concurrency,
    uploadConcurrency: positiveInt(env.PSP_CONVERT_UPLOAD_CONCURRENCY, 4, 8),
    // 转码会和游戏请求共用生产机 CPU；显式值也不能突破按任务并发分配的安全上限。
    chdmanProcessors: Math.min(positiveInt(env.PSP_CHDMAN_PROCESSORS, processorsPerJob, 8), processorsPerJob),
    timeoutMs: positiveInt(env.PSP_CONVERT_TIMEOUT_MINUTES, 180, 24 * 60) * 60 * 1000,
  }
}

/** key 只允许普通对象路径；拒绝控制字符、反斜杠和目录穿越。 */
export function validObjectKey(value) {
  const key = String(value || '')
  // eslint-disable-next-line no-control-regex -- 对象 key 的边界必须明确拒绝 C0 / DEL。
  const hasControlCharacter = /[\x00-\x1f\x7f]/.test(key)
  return key.length > 0 && key.length <= 500 && !key.startsWith('/') && !key.endsWith('/') &&
    !key.includes('..') && !key.includes('\\') && !key.includes('//') && !hasControlCharacter
}

export function validatePspConversionRequest(body, env = process.env) {
  const platform = discPlatform(body?.platform)
  const sourceKey = String(body?.sourceKey || '').trim()
  const targetKey = String(body?.targetKey || '').trim()
  const sourceSize = Number(body?.sourceSize)
  const gameSlug = String(body?.gameSlug || '').trim()
  const lang = String(body?.lang || '').trim()
  const expectedCurrentKey = String(body?.expectedCurrentKey || '').trim()
  const romPrefix = String(env.ROM_PREFIX === undefined ? 'roms' : env.ROM_PREFIX).replace(/^\/+|\/+$/g, '')
  const targetDir = `${romPrefix ? `${romPrefix}/` : ''}${platform}/`

  // PS1 也落到旧 Worker 已设为私有读的 psp-staging；换新前缀会在 Worker 未先发布时泄露源 ISO。
  if (!validObjectKey(sourceKey) || !/^psp-staging\/[a-f0-9-]{16,}\.iso$/i.test(sourceKey)) {
    throw Object.assign(new Error('临时 ISO key 无效'), { status: 400 })
  }
  if (!validObjectKey(targetKey) || !targetKey.startsWith(targetDir) ||
      !/^[^/]+\.chd$/i.test(targetKey.slice(targetDir.length))) {
    throw Object.assign(new Error(`最终 ${platform === 'psx' ? 'PS1' : 'PSP'} 对象必须是 ${targetDir.slice(0, -1)} 目录下的 .chd`), { status: 400 })
  }
  if (sourceKey === targetKey) throw Object.assign(new Error('临时源文件和最终文件不能使用同一个 key'), { status: 400 })
  const max = pspConversionConfig(env).maxIsoBytes
  if (!Number.isSafeInteger(sourceSize) || sourceSize < 32 * 1024 || sourceSize > max) {
    throw Object.assign(new Error(`ISO 大小必须在 32KB 到 ${Math.round(max / 1024 / 1024)}MB 之间`), { status: 400 })
  }
  if (gameSlug && !/^[a-z0-9][a-z0-9-]{0,119}$/.test(gameSlug)) {
    throw Object.assign(new Error('游戏 slug 无效'), { status: 400 })
  }
  if (lang && !ROM_LANGS.has(lang)) throw Object.assign(new Error('ROM 语言无效'), { status: 400 })
  if ((gameSlug && !lang) || (!gameSlug && lang)) {
    throw Object.assign(new Error('自动绑定需要同时提供游戏 slug 和语言'), { status: 400 })
  }
  if (expectedCurrentKey.length > 500 || (expectedCurrentKey && !validObjectKey(expectedCurrentKey) && !/^https?:\/\//i.test(expectedCurrentKey))) {
    throw Object.assign(new Error('当前 ROM key 无效'), { status: 400 })
  }
  return {
    ...(platform === 'psx' ? { platform } : {}),
    sourceKey,
    targetKey,
    sourceSize,
    gameSlug: gameSlug || null,
    lang: lang || null,
    expectedCurrentKey,
    overwrite: body?.overwrite === true,
  }
}

export function chdmanCreateArgs(input, output, processors) {
  // PSP 官方建议：createdvd + 2048-byte hunk。createcd 虽能打开，但旧核心上随机读性能很差。
  const args = ['createdvd', '-hs', '2048', '-c', 'zstd']
  if (Number.isSafeInteger(processors) && processors > 0) args.push('-np', String(processors))
  return [...args, '-i', input, '-o', output]
}

export function chdmanCreateCdArgs(cue, output, processors) {
  // PS1 是 CD 而非 PSP 的 UMD/DVD；MODE1/2048 CUE 转成 CD CHD 才能由 Beetle 按轨道读取。
  const args = ['createcd', '-c', 'cdzl']
  if (Number.isSafeInteger(processors) && processors > 0) args.push('-np', String(processors))
  return [...args, '-i', cue, '-o', output]
}

export function chdmanProgress(text) {
  const hits = [...String(text || '').matchAll(/(?:^|\s)(\d{1,3}(?:\.\d+)?)%/g)]
  if (!hits.length) return null
  const value = Number(hits.at(-1)[1])
  return Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : null
}

/** 检查 ISO9660 主卷描述符；卷标是自由文本，不能拿它冒充 PSP 游戏标识。 */
export function isIso9660Pvd(bytes) {
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || [])
  const pvd = 16 * ISO_SECTOR_BYTES
  if (data.length < pvd + ISO_SECTOR_BYTES) return false
  return data[pvd] === 1 &&
    Buffer.from(data.subarray(pvd + 1, pvd + 6)).toString('ascii') === 'CD001' &&
    data[pvd + 6] === 1 &&
    data.readUInt16LE(pvd + 128) === ISO_SECTOR_BYTES &&
    data.readUInt16BE(pvd + 130) === ISO_SECTOR_BYTES
}

function isoDirectoryEntries(bytes) {
  const entries = []
  for (let at = 0; at < bytes.length;) {
    const recordBytes = bytes[at]
    if (recordBytes === 0) {
      at = (Math.floor(at / ISO_SECTOR_BYTES) + 1) * ISO_SECTOR_BYTES
      continue
    }
    if (recordBytes < 34 || at + recordBytes > bytes.length) return null
    const nameBytes = bytes[at + 32]
    if (nameBytes < 1 || 33 + nameBytes > recordBytes) return null
    const extent = bytes.readUInt32LE(at + 2)
    const extentBe = bytes.readUInt32BE(at + 6)
    const size = bytes.readUInt32LE(at + 10)
    const sizeBe = bytes.readUInt32BE(at + 14)
    if (extent !== extentBe || size !== sizeBe) return null
    const rawName = bytes.toString('ascii', at + 33, at + 33 + nameBytes)
    const name = rawName === '\u0000' ? '.' : rawName === '\u0001' ? '..' : rawName
      .replace(/;\d+$/, '')
      .replace(/\.$/, '')
      .toUpperCase()
    entries.push({
      name,
      extent,
      size,
      directory: (bytes[at + 25] & 0x02) !== 0,
    })
    at += recordBytes
  }
  return entries
}

function isoDirectoryRecord(bytes, offset, totalSize) {
  if (offset + 2048 > bytes.length) return null
  const record = offset + 156
  if (bytes[record] < 34 || bytes[record + 32] !== 1 || bytes[record + 33] !== 0 ||
      (bytes[record + 25] & 0x02) === 0) return null
  const extent = bytes.readUInt32LE(record + 2)
  const extentBe = bytes.readUInt32BE(record + 6)
  const size = bytes.readUInt32LE(record + 10)
  const sizeBe = bytes.readUInt32BE(record + 14)
  const byteOffset = extent * ISO_SECTOR_BYTES
  if (extent !== extentBe || size !== sizeBe || !extent || !size ||
      size > MAX_ISO_DIRECTORY_BYTES || byteOffset + size > totalSize) return null
  return { extent, size, byteOffset, directory: true }
}

function findIsoEntry(entries, name, directory) {
  return entries?.find((entry) => entry.name === name && entry.directory === directory) || null
}

function isInIsoBounds(entry, totalSize) {
  const offset = entry.extent * ISO_SECTOR_BYTES
  return Number.isSafeInteger(offset) && entry.extent > 0 && entry.size > 0 && offset + entry.size <= totalSize
}

/** 读取 ISO9660 目录树，只接受含真实 PSP_GAME 启动目录的 UMD 镜像。 */
export async function isPspIsoFile(path, expectedSize) {
  if (!Number.isSafeInteger(Number(expectedSize)) || expectedSize % ISO_SECTOR_BYTES !== 0 || expectedSize < 0x9000) return false
  const pvd = await readFilePrefix(path, 0x9000)
  if (!isIso9660Pvd(pvd)) return false
  const root = isoDirectoryRecord(pvd, 16 * ISO_SECTOR_BYTES, expectedSize)
  if (!root) return false

  const readDirectory = async (entry) => {
    if (!entry?.directory || !isInIsoBounds(entry, expectedSize) || entry.size > MAX_ISO_DIRECTORY_BYTES) return null
    const bytes = await readFilePrefix(path, entry.size, entry.extent * ISO_SECTOR_BYTES)
    return bytes.length === entry.size ? isoDirectoryEntries(bytes) : null
  }

  const rootEntries = await readDirectory(root)
  const gameDir = findIsoEntry(rootEntries, 'PSP_GAME', true)
  if (!gameDir) return false
  const gameEntries = await readDirectory(gameDir)
  const param = findIsoEntry(gameEntries, 'PARAM.SFO', false)
  const sysDir = findIsoEntry(gameEntries, 'SYSDIR', true)
  if (!param || param.size < 4 || !isInIsoBounds(param, expectedSize) || !sysDir) return false

  const paramHeader = await readFilePrefix(path, 4, param.extent * ISO_SECTOR_BYTES)
  if (paramHeader.length !== 4 || !paramHeader.equals(Buffer.from([0x00, 0x50, 0x53, 0x46]))) return false
  const systemEntries = await readDirectory(sysDir)
  const eboot = findIsoEntry(systemEntries, 'EBOOT.BIN', false)
  if (!eboot || eboot.size < 4 || !isInIsoBounds(eboot, expectedSize)) return false
  const executableHeader = await readFilePrefix(path, 4, eboot.extent * ISO_SECTOR_BYTES)
  return executableHeader.equals(Buffer.from('~PSP')) || executableHeader.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))
}

export function isPsxIsoHeader(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0)
  return data.length >= 0x9000 && data[0x8000] === 1 && data[0x8006] === 1 &&
    Buffer.from(data.subarray(0x8001, 0x8006)).toString('ascii') === 'CD001'
}

function encodeKey(key) {
  return key.split('/').map((part) => encodeURIComponent(part)).join('/')
}

function workerHeaders(config, extra = {}) {
  return { Authorization: `Bearer ${config.workerToken}`, ...extra }
}

async function workerRequest(config, key, options = {}) {
  const { query: search = '', ...init } = options
  return fetch(`${config.workerUrl}/${encodeKey(key)}${search}`, {
    ...init,
    // 队列并发默认只有 1；一次失联如果永久挂起，后面所有 ISO 都会永远排队。
    signal: init.signal || AbortSignal.timeout(WORKER_REQUEST_TIMEOUT_MS),
    headers: workerHeaders(config, init.headers),
  })
}

async function remoteHead(config, key) {
  const response = await workerRequest(config, key, { method: 'HEAD' })
  if (response.status === 404) return null
  if (!response.ok) throw new Error(`对象存储 HEAD ${key} 失败：HTTP ${response.status}`)
  const size = parseResponseContentLength(response)
  const etag = response.headers.get('etag') || ''
  if (!Number.isSafeInteger(size) || size <= 0 || !etag) throw new Error(`对象存储没有返回 ${key} 的完整大小或 ETag`)
  return { size, etag }
}

/** 清单必须绑定到最终 CHD 的 R2 ETag，不能只凭上传响应或同尺寸 HEAD 把对象当作可验证。 */
async function verifyRomIntegrityManifest(config, key, etag, size, expected) {
  const url = new URL('/integrity', `${config.workerUrl}/`)
  url.searchParams.set('key', key)
  const response = await retryFetch(
    () => fetch(url, {
      headers: workerHeaders(config),
      signal: AbortSignal.timeout(WORKER_REQUEST_TIMEOUT_MS),
    }),
    '读取 CHD SHA-256 清单',
  )
  if (!response.ok) throw new Error(`Worker 读取 CHD SHA-256 清单失败：HTTP ${response.status}`)
  const body = await response.json().catch(() => null)
  const manifest = body?.manifest ?? body
  const bodyEtag = body?.etag ?? manifest?.etag
  const bodySize = body?.size ?? manifest?.size
  if (bodyEtag !== etag || bodySize !== size || manifest?.etag !== etag ||
      manifest?.key !== key || manifest?.size !== size || manifest?.blockBytes !== ROM_INTEGRITY_BLOCK_BYTES ||
      manifest?.alg !== 'sha256' || manifest?.v !== 1 || !Array.isArray(manifest.blocks) ||
      manifest.blocks.length !== expected.blocks.length ||
      manifest.blocks.some((hash, index) => hash !== expected.blocks[index])) {
    throw new Error('Worker 没有发布与当前 CHD ETag 绑定且内容相同的 SHA-256 清单')
  }
  return true
}

/** 空串明确表示“创建任务时目标不存在”，不是“不知道”；这一区分决定能不能安全覆盖。 */
export function objectVersionMatches(head, expectedEtag) {
  return (head?.etag || '') === String(expectedEtag || '')
}

async function commandExists(bin) {
  if (bin.includes('/')) {
    try {
      await access(bin, fsConstants.X_OK)
      return true
    } catch {
      return false
    }
  }
  return new Promise((resolveAvailable) => {
    const child = spawn(bin, ['help'], { stdio: 'ignore' })
    let done = false
    const finish = (available) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolveAvailable(available)
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(false)
    }, COMMAND_PROBE_TIMEOUT_MS)
    timer.unref?.()
    child.once('error', (error) => finish(error?.code !== 'ENOENT'))
    child.once('exit', () => finish(true))
  })
}

export async function pspConversionCapability(env = process.env, fresh = false, requestedPlatform = 'psp') {
  const platform = discPlatform(requestedPlatform)
  const cached = capabilityCache.get(platform)
  if (!fresh && cached && Date.now() - cached.at < 30_000) return cached.value
  const config = pspConversionConfig(env)
  let reason = ''
  if (!config.workerUrl) reason = '服务器未配置 PSP_CONVERT_WORKER_URL'
  else if (!config.workerToken) reason = '服务器未配置 PSP_CONVERT_WORKER_TOKEN（可与 Worker 的 ADMIN_TOKEN 相同）'
  else if (!(await commandExists(config.chdman))) reason = `找不到 chdman：${config.chdman}`
  else {
    try {
      const row = await queryOne(
        "SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE table_schema = DATABASE() AND table_name = 'psp_conversion_jobs'",
      )
      if (!Number(row?.n)) reason = '数据库缺少 psp_conversion_jobs；请在 server 目录执行 npm run migrate'
      else {
        const columns = await queryOne(
          `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
            WHERE table_schema = DATABASE() AND table_name = 'psp_conversion_jobs'
              AND column_name IN ('target_etag_before', 'output_etag', 'game_id', 'disc_platform')`,
        )
        if (Number(columns?.n) !== 4) reason = 'psp_conversion_jobs 结构过旧；请在 server 目录重新执行 npm run migrate'
      }
    } catch {
      reason = '暂时无法检查 PSP 转换任务表'
    }
  }
  const value = { available: !reason, reason, maxIsoBytes: config.maxIsoBytes,
    format: platform === 'psx' ? 'CD CHD (MODE1/2048，单数据轨)' : 'CHD (zstd, 2048-byte hunk)' }
  capabilityCache.set(platform, { at: Date.now(), value })
  return value
}

function publicJob(row) {
  if (!row) return null
  return {
    id: row.id,
    platform: row.disc_platform || 'psp',
    sourceKey: row.source_key,
    targetKey: row.target_key,
    status: row.status,
    progress: Number(row.progress) || 0,
    sourceSize: Number(row.source_size) || 0,
    outputSize: row.output_size == null ? null : Number(row.output_size),
    gameSlug: row.game_slug || null,
    lang: row.lang || null,
    bound: Boolean(row.bound),
    message: row.message || '',
    error: row.error || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  }
}

export async function inspectPspSource(request, env = process.env) {
  const config = pspConversionConfig(env)
  const head = await remoteHead(config, request.sourceKey)
  if (!head) throw Object.assign(new Error('临时 ISO 不存在；请重新上传'), { status: 404 })
  if (head.size !== request.sourceSize) {
    throw Object.assign(new Error(`临时 ISO 大小不符：R2 是 ${head.size} 字节，浏览器上报 ${request.sourceSize} 字节`), { status: 409 })
  }
  const target = await remoteHead(config, request.targetKey)
  if (target && !request.overwrite) {
    throw Object.assign(new Error('最终 CHD 已存在；需要明确确认覆盖'), { status: 409 })
  }
  return { ...head, targetExists: Boolean(target), targetEtag: target?.etag || '' }
}

function sameCreateRequest(row, request) {
  return (row.disc_platform || 'psp') === (request.platform || 'psp') &&
    row.source_key === request.sourceKey &&
    row.target_key === request.targetKey &&
    Number(row.source_size) === request.sourceSize &&
    (row.game_slug || '') === (request.gameSlug || '') &&
    (row.lang || '') === (request.lang || '') &&
    (row.expected_current_key || '') === request.expectedCurrentKey &&
    Boolean(row.allow_overwrite) === request.overwrite
}

async function existingJobForSource(request) {
  const row = await queryOne('SELECT * FROM psp_conversion_jobs WHERE source_key = ?', [request.sourceKey])
  if (!row) return null
  if (!sameCreateRequest(row, request)) {
    throw Object.assign(new Error('这个临时 ISO 已属于另一项转换任务，拒绝复用到不同目标'), {
      status: 409,
      code: 'conversion_source_conflict',
    })
  }
  return publicJob(row)
}

export async function createPspConversion(raw, actorId = null, env = process.env) {
  const request = validatePspConversionRequest(raw, env)
  const platform = request.platform || 'psp'
  // POST 必须幂等：服务端已建任务但响应途中断线时，浏览器重试只能拿回原任务，不能再压一份。
  let existing
  try {
    existing = await existingJobForSource(request)
  } catch (error) {
    const capability = await pspConversionCapability(env, true, platform)
    if (!capability.available) throw Object.assign(new Error(capability.reason), { status: 503 })
    throw error
  }
  if (existing) return existing
  const capability = await pspConversionCapability(env, false, platform)
  if (!capability.available) throw Object.assign(new Error(capability.reason), { status: 503 })
  let gameId = null
  if (request.gameSlug) {
    const game = await queryOne('SELECT id, platform FROM games WHERE slug = ?', [request.gameSlug])
    if (!game) throw Object.assign(new Error('要自动绑定的游戏不存在；请刷新后台后重试'), { status: 409 })
    if (game.platform !== platform) throw Object.assign(new Error('要自动绑定的游戏平台与转换任务不一致'), { status: 409 })
    gameId = game.id
  }
  const source = await inspectPspSource(request, env)
  const id = randomUUID()
  try {
    await query(
      `INSERT INTO psp_conversion_jobs
       (id, disc_platform, source_key, target_key, source_size, source_etag, target_etag_before, game_id, game_slug, lang,
        expected_current_key, allow_overwrite, actor_id, status, progress)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0)`,
      [id, platform, request.sourceKey, request.targetKey, request.sourceSize, source.etag, source.targetEtag,
        gameId, request.gameSlug, request.lang, request.expectedCurrentKey, request.overwrite ? 1 : 0, actorId],
    )
  } catch (error) {
    // 两个相同的重试可能同时越过上面的 SELECT；唯一键决定赢家，输家返回同一个任务。
    if (error?.code !== 'ER_DUP_ENTRY') throw error
    const raced = await existingJobForSource(request)
    if (raced) return raced
    throw error
  }
  schedulePump()
  return getPspConversion(id)
}

export async function getPspConversion(id) {
  return publicJob(await queryOne('SELECT * FROM psp_conversion_jobs WHERE id = ?', [id]))
}

export async function retryPspConversion(id) {
  const row = await queryOne('SELECT * FROM psp_conversion_jobs WHERE id = ?', [id])
  if (!row) return null
  if (ACTIVE.has(row.status)) return publicJob(row)
  if (row.status === 'completed') return publicJob(row)
  if (Number(row.source_deleted) !== 0) {
    throw Object.assign(new Error('临时 ISO 正在清理或已经删除，不能重试；请重新上传'), { status: 409 })
  }
  const config = pspConversionConfig()
  const source = await remoteHead(config, row.source_key)
  if (!source || source.size !== Number(row.source_size) || source.etag !== row.source_etag) {
    throw Object.assign(new Error('临时 ISO 已不存在或已改变，不能重试；请重新上传'), { status: 409 })
  }
  /*
   * 已发布过（output_etag 有值）的任务：processJob 一开头就核对 R2 最终对象的 ETag / 大小，
   * 对不上直接抛「已停止自动覆盖」。以前重试照样排队，输出字段原样保留，于是每次重试都是
   * 同一个必然失败 —— 管理员只能看着它一遍遍失败。最终对象被换掉说明发布之后有人传了别的版本，
   * 而重新压缩发布又会被「创建任务时的 ETag」那道守卫拦下（不能覆盖别人的新版），
   * 所以这里不清字段重来，而是当场拒绝并说明原因。对象仍是本任务发布的那份（只差数据库绑定）才放行。
   */
  if (row.output_etag && row.output_size) {
    const published = await remoteHead(config, row.target_key)
    if (!published || published.etag !== row.output_etag || published.size !== Number(row.output_size)) {
      throw Object.assign(new Error('本任务发布的 CHD 已在 R2 上被替换或删除，重试只会再次失败；请确认当前绑定后重新上传 ISO'), { status: 409 })
    }
  }
  const claimed = await query(
    "UPDATE psp_conversion_jobs SET status = 'queued', progress = 0, error = NULL, message = '手动重试', completed_at = NULL WHERE id = ? AND status = 'failed' AND source_deleted = 0",
    [id],
  )
  if (claimed.affectedRows !== 1) {
    throw Object.assign(new Error('任务状态刚刚发生变化，请刷新后再试'), { status: 409 })
  }
  schedulePump()
  return getPspConversion(id)
}

async function updateJob(id, fields) {
  const allowed = new Set([
    'status', 'progress', 'output_size', 'output_etag', 'bound', 'message', 'error',
    'upload_id', 'upload_marker', 'upload_parts', 'completed_at', 'source_deleted',
  ])
  const entries = Object.entries(fields).filter(([key]) => allowed.has(key))
  if (!entries.length) return
  const sql = entries.map(([key]) => `\`${key}\` = ?`).join(', ')
  await query(`UPDATE psp_conversion_jobs SET ${sql} WHERE id = ?`, [...entries.map(([, value]) => value), id])
}

async function fileSize(path) {
  try {
    const info = await stat(path)
    return info.isFile() ? info.size : 0
  } catch (error) {
    if (error?.code === 'ENOENT') return 0
    throw error
  }
}

export function conversionScratchBytes(sourceSize, inputBytes = 0, outputBytes = 0, platform = 'psp') {
  const source = Math.max(0, Number(sourceSize) || 0)
  const input = Math.max(0, Math.min(source, Number(inputBytes) || 0))
  // CD CHD 带 2352-byte 扇区、纠错和轨道元数据，不能套 PSP DVD 的“源大小+16MB”预算。
  const worstOutput = platform === 'psx' ? Math.ceil(source * 1.25) + 16 * 1024 * 1024 : source + 16 * 1024 * 1024
  const output = Math.max(0, Math.min(worstOutput, Number(outputBytes) || 0))
  return (source - input) + (worstOutput - output) + 256 * 1024 * 1024
}

async function ensureDiskSpace(config, sourceSize, inputBytes = 0, outputBytes = 0, platform = 'psp') {
  await mkdir(config.tempDir, { recursive: true })
  const fs = await statfs(config.tempDir)
  const free = Number(fs.bavail) * Number(fs.bsize)
  // 失败重试会保留已经落盘的输入或已校验输出；空间预检只计算还没写入的部分，
  // 否则磁盘明明够续跑，却会因为把现有文件再算一遍而被错误拒绝。
  const need = conversionScratchBytes(sourceSize, inputBytes, outputBytes, platform)
  if (!Number.isFinite(free) || free < need) {
    throw new Error(`临时磁盘空间不足：至少需要 ${Math.ceil(need / 1024 / 1024)}MB 可用空间`)
  }
}

/**
 * FileHandle 的 read / write 都允许短操作；大文件在磁盘压力下不能假定一次就写完。
 * 显式位置还能避免一次短写后把下一块接到错误偏移，最终让 chdman 读到缺口。
 */
export async function writeAllAt(file, bytes, position) {
  let offset = 0
  while (offset < bytes.byteLength) {
    const { bytesWritten } = await file.write(bytes, offset, bytes.byteLength - offset, position + offset)
    if (!Number.isSafeInteger(bytesWritten) || bytesWritten <= 0) throw new Error('写入临时 ISO 时磁盘没有继续前进')
    offset += bytesWritten
  }
  return offset
}

/** 到 EOF 为止尽量填满 buffer；调用方再决定短读是正常文件尾还是损坏。 */
export async function readExactlyAt(file, buffer, position) {
  let offset = 0
  while (offset < buffer.byteLength) {
    const { bytesRead } = await file.read(buffer, offset, buffer.byteLength - offset, position + offset)
    if (!Number.isSafeInteger(bytesRead) || bytesRead < 0) throw new Error('读取 CHD 时返回了无效字节数')
    if (bytesRead === 0) break
    offset += bytesRead
  }
  return offset
}

/**
 * Worker 的 ROM 清单按 2 MiB 分块；CHD 上传本来就把 8 MiB 分片读进内存，
 * 在同一份缓冲区里算四个 SHA-256，避免再把数 GB 的已校验 CHD 从磁盘扫描一遍。
 */
export function hashRomIntegrityBlocks(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) throw new Error('CHD 完整性分块不能为空')
  const blocks = []
  for (let offset = 0; offset < bytes.byteLength; offset += ROM_INTEGRITY_BLOCK_BYTES) {
    blocks.push(createHash('sha256')
      .update(bytes.subarray(offset, Math.min(bytes.byteLength, offset + ROM_INTEGRITY_BLOCK_BYTES)))
      .digest('hex'))
  }
  return blocks
}

async function readFilePrefix(path, length, position = 0) {
  return open(path, 'r').then(async (file) => {
    try {
      const bytes = Buffer.alloc(length)
      const bytesRead = await readExactlyAt(file, bytes, position)
      return bytes.subarray(0, bytesRead)
    } finally {
      await file.close()
    }
  })
}

export async function isPsxIsoFile(path, expectedSize) {
  if (!Number.isSafeInteger(Number(expectedSize)) || expectedSize % ISO_SECTOR_BYTES !== 0 || expectedSize < 0x9000) return false
  const pvd = await readFilePrefix(path, 0x9000)
  if (!isPsxIsoHeader(pvd) || !isIso9660Pvd(pvd)) return false
  const root = isoDirectoryRecord(pvd, 16 * ISO_SECTOR_BYTES, expectedSize)
  if (!root) return false
  const directory = await readFilePrefix(path, root.size, root.byteOffset)
  const entries = directory.length === root.size ? isoDirectoryEntries(directory) : null
  const system = findIsoEntry(entries, 'SYSTEM.CNF', false)
  return Boolean(system && isInIsoBounds(system, expectedSize))
}

async function reusableIso(path, expectedSize, platform = 'psp') {
  if (await fileSize(path) !== Number(expectedSize)) return false
  return platform === 'psx' ? isPsxIsoFile(path, expectedSize) : isPspIsoFile(path, expectedSize)
}

async function reusableVerifiedChd(path, expectedSize) {
  if (!Number.isSafeInteger(Number(expectedSize)) || Number(expectedSize) < 4096) return false
  if (await fileSize(path) !== Number(expectedSize)) return false
  return (await readFilePrefix(path, 8)).toString('ascii') === 'MComprHD'
}

async function downloadSource(job, config, destination) {
  const platform = job.disc_platform || 'psp'
  const controller = new AbortController()
  let idle
  const armIdle = () => {
    clearTimeout(idle)
    idle = setTimeout(() => controller.abort(new Error('下载连续 60 秒没有收到数据')), SOURCE_IDLE_MS)
    idle.unref?.()
  }
  armIdle()
  const sourceSize = Number(job.source_size)
  let received = await fileSize(destination)
  if (received > sourceSize) {
    await rm(destination, { force: true })
    received = 0
  }
  if (received === sourceSize) {
    if (await reusableIso(destination, sourceSize, platform)) return
    await rm(destination, { force: true })
    received = 0
  }
  let reported = -1
  let progressWrites = Promise.resolve()
  try {
    const response = await workerRequest(config, job.source_key, {
      method: 'GET',
      headers: {
        'If-Match': job.source_etag,
        ...(received > 0 ? { Range: `bytes=${received}-` } : {}),
      },
      signal: controller.signal,
    })
    if (response.status === 412) throw new Error('临时 ISO 在任务创建后被覆盖，已拒绝把两份内容混在一起')
    if (!response.ok || !response.body) throw new Error(`下载临时 ISO 失败：HTTP ${response.status}`)

    if (received > 0 && response.status === 206) {
      const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') || '')
      if (!match || Number(match[1]) !== received || Number(match[3]) !== sourceSize) {
        throw new Error('断点下载响应的 Content-Range 与任务记录不一致')
      }
    } else if (received > 0) {
      // 有些代理会忽略 Range 返回整份 200。此时必须从零覆盖，不能把整份 ISO 接到半份后面。
      await rm(destination, { force: true })
      received = 0
    }
    assertOptionalResponseLength(response, sourceSize - received, '下载响应的 ISO 大小与任务记录不一致')

    const start = received
    const meter = new Transform({
      readableHighWaterMark: STREAM_BUFFER_BYTES,
      writableHighWaterMark: STREAM_BUFFER_BYTES,
      transform(chunk, _encoding, callback) {
        armIdle()
        if (received + chunk.byteLength > sourceSize) {
          callback(new Error('下载数据超过 ISO 记录大小'))
          return
        }
        received += chunk.byteLength
        const pct = 5 + Math.floor((received / sourceSize) * 24)
        if (pct !== reported) {
          reported = pct
          // 进度写库不能阻塞每个 16～64KB 网络块；保持顺序即可，传输继续由 4MB 背压窗口推进。
          progressWrites = progressWrites.then(() => updateJob(job.id, { progress: pct })).catch(() => {})
        }
        callback(null, chunk)
      }
    })
    const sink = createWriteStream(destination, {
      flags: start > 0 ? 'r+' : 'wx',
      start,
      highWaterMark: STREAM_BUFFER_BYTES,
    })
    await pipeline(Readable.fromWeb(response.body), meter, sink, { signal: controller.signal })
  } finally {
    clearTimeout(idle)
    // 失败路径也等进度链收口，避免任务已标 failed 后旧 UPDATE 又把进度向前推。
    await progressWrites
  }
  if (received !== sourceSize) throw new Error(`ISO 下载不完整：收到 ${received}/${job.source_size} 字节`)
  // 这里只读 36KB 文件头。把 readFile 用在 1.8GB ISO 上会平白制造一份同大的内存副本，
  // 转换还没开始就可能把 Node 进程顶掉。
  if (!(await reusableIso(destination, sourceSize, platform))) {
    throw new Error(platform === 'psx'
      ? '不是可直接启动的 PS1 单数据轨 2048-byte ISO（需要 ISO9660 与根目录 SYSTEM.CNF）；多音轨请提供 BIN/CUE 原盘，单独 ISO 无法还原 CD 音乐'
      : '上传内容不是有效的 PSP UMD ISO（需要 ISO9660 主卷描述符、PSP_GAME/PARAM.SFO 和 SYSDIR/EBOOT.BIN）')
  }
}

function runChdman(bin, args, onProgress, timeoutMs) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let tail = ''
    let last = -1
    let timedOut = false
    let hardKill
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
      hardKill = setTimeout(() => child.kill('SIGKILL'), 10_000)
      hardKill.unref?.()
    }, timeoutMs)
    timer.unref?.()
    const clearTimers = () => {
      clearTimeout(timer)
      clearTimeout(hardKill)
    }
    const collect = (chunk) => {
      const text = chunk.toString('utf8')
      tail = (tail + text).slice(-64 * 1024)
      const value = chdmanProgress(text)
      if (value != null && value !== last) {
        last = value
        onProgress?.(value)
      }
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    child.once('error', (error) => {
      clearTimers()
      rejectRun(error)
    })
    child.once('exit', (code, signal) => {
      clearTimers()
      if (timedOut) rejectRun(new Error(`chdman ${args[0]} 超过 ${Math.round(timeoutMs / 60_000)} 分钟，已终止`))
      else if (code === 0) resolveRun(tail)
      else rejectRun(new Error(`chdman ${args[0]} 失败（${signal || `exit ${code}`}）：${tail.trim().slice(-2000)}`))
    })
  })
}

async function validateChd(path, config, platform = 'psp') {
  const info = await stat(path)
  if (!info.isFile() || info.size < 4096) throw new Error('chdman 没有生成有效输出文件')
  const magic = (await readFilePrefix(path, 8)).toString('ascii')
  if (magic !== 'MComprHD') throw new Error('输出文件缺少 CHD 魔数，拒绝发布')
  await runChdman(config.chdman, ['verify', '-i', path], undefined, config.timeoutMs)
  if (platform === 'psx') {
    const info = await runChdman(config.chdman, ['info', '-i', path], undefined, COMMAND_PROBE_TIMEOUT_MS)
    if (!/TRACK:1 TYPE:MODE1\b/.test(info)) throw new Error('输出 CHD 不是 PS1 所需的 MODE1 CD 光盘，拒绝发布')
  }
  return info.size
}

async function retryFetch(task, what, signal) {
  let last
  for (let attempt = 0; attempt < FETCH_ATTEMPTS; attempt++) {
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error(`${what}已取消`)
    try {
      const response = await task()
      if (response.ok) return response
      const text = await response.text().catch(() => '')
      const error = new Error(`${what}失败：HTTP ${response.status}${text ? ` ${text.slice(0, 300)}` : ''}`)
      if (response.status >= 400 && response.status < 500 && ![408, 409, 429].includes(response.status)) throw Object.assign(error, { fatal: true })
      last = error
    } catch (error) {
      last = error
      if (error?.fatal) throw error
    }
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error(`${what}已取消`)
    if (attempt + 1 < FETCH_ATTEMPTS) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 500 * 2 ** attempt))
    }
  }
  throw last
}

/**
 * 创建分片会话有副作用：网络超时不代表 Worker 没建成功，不能像上传分片那样盲目重发。
 * 只重试 Worker 明确报告“建会话前存储不可用”或“标记失败且已确认中止”的响应；
 * 模糊响应交给任务级重试，并用稳定 requestId 找回同一会话。
 */
async function createMultipartSession(task, what) {
  let last
  for (let attempt = 0; attempt < FETCH_ATTEMPTS; attempt++) {
    let response
    try {
      response = await task()
    } catch (error) {
      throw new Error(`${what}响应不确定，已停止自动重发以避免重复创建会话：${error instanceof Error ? error.message : String(error)}`)
    }
    if (response.ok) return response
    const text = await response.text().catch(() => '')
    let payload = null
    try { payload = text ? JSON.parse(text) : null } catch { /* 非 JSON 响应不能证明创建失败 */ }
    const error = new Error(`${what}失败：HTTP ${response.status}${text ? ` ${text.slice(0, 300)}` : ''}`)
    if (response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status)) {
      throw Object.assign(error, { fatal: true })
    }
    const safeToRetry = response.status === 503 && (
      payload?.code === 'storage_unavailable' ||
      (payload?.code === 'multipart_marker_write_failed' && payload.cleanupRequired !== true) ||
      payload?.code === 'multipart_marker_race_lost'
    )
    if (!safeToRetry) throw error
    last = error
    if (attempt + 1 < FETCH_ATTEMPTS) await new Promise((resolveWait) => setTimeout(resolveWait, 500 * 2 ** attempt))
  }
  throw last
}

/**
 * 本地 CHD 已经完成，发布阶段可以安全并发读取互不重叠的片。结果仍按 partNumber 排序，
 * 避免 R2 complete 因网络完成顺序不同而拿到乱序清单。
 */
export async function concurrentMapOrdered(count, concurrency, mapper, onCompleted, onError) {
  const total = Math.max(0, Math.floor(Number(count) || 0))
  const width = Math.max(1, Math.min(total || 1, Number(concurrency) || 1))
  const results = Array.from({ length: total })
  let cursor = 0
  let completed = 0
  let stopped = false
  const runner = async () => {
    while (!stopped) {
      const index = cursor++
      if (index >= total) return
      try {
        results[index] = await mapper(index)
      } catch (error) {
        stopped = true
        onError?.(error)
        throw error
      }
      completed += 1
      onCompleted?.(completed, results)
    }
  }
  const settled = await Promise.allSettled(Array.from({ length: width }, () => runner()))
  const failure = settled.find((item) => item.status === 'rejected')
  if (failure) throw failure.reason
  return results
}

async function abortMultipartSession(config, key, uploadId, marker) {
  const qs = new URLSearchParams({ uploadId })
  if (marker) qs.set('marker', marker)
  const response = await workerRequest(config, key, { method: 'DELETE', query: `?${qs}` })
  // 中止未被 Worker 确认时必须保留 uploadId / marker；清掉数据库账本只会把收费分片变成孤儿。
  if (!response.ok && response.status !== 404) {
    const detail = await response.text().catch(() => '')
    throw new Error(`清理上次 CHD 分片会话失败：HTTP ${response.status}${detail ? ` ${detail.slice(0, 300)}` : ''}`)
  }
}

async function abortOldMultipart(job, config) {
  if (!job.upload_id) return
  await abortMultipartSession(config, job.target_key, job.upload_id, job.upload_marker)
  await updateJob(job.id, { upload_id: null, upload_marker: null, upload_parts: null })
}

async function uploadChd(job, config, path, outputSize) {
  await abortOldMultipart(job, config)
  // complete 请求可能在 R2 已提交之后才断线。先记住旧对象身份，后面就能凭 ETag 变化
  // 区分“这次其实成功了”和“这里只是看到了原来那份同尺寸 CHD”。
  const previousTarget = await remoteHead(config, job.target_key)
  if (!objectVersionMatches(previousTarget, job.target_etag_before)) {
    throw new Error('最终 CHD 在任务排队期间被其他上传修改，已停止发布，避免覆盖新文件')
  }
  if (previousTarget && !job.allow_overwrite) throw new Error('最终 CHD 在排队期间已经出现，未获授权覆盖')
  const create = await createMultipartSession(
    () => workerRequest(config, job.target_key, {
      method: 'POST',
      query: '?uploads',
      headers: { 'Content-Type': 'application/json' },
      // job.id 跨任务重试保持不变；Worker 用它找回响应丢失时已经创建的同一会话。
      // 全局严格模式打开后，PSP / PS1 转换产物也必须在 R2 合并时原子发布清单。
      body: JSON.stringify({ contentType: 'application/x-mame-chd', size: outputSize, partSize: PART_BYTES, name: job.target_key.split('/').pop(), requestId: job.id, integrityRequired: true }),
    }),
    '创建 CHD 分片会话',
  )
  const session = await create.json()
  if (!session?.uploadId || !session?.marker) throw new Error('Worker 没有返回有效的 CHD 分片会话')
  try {
    await updateJob(job.id, { upload_id: session.uploadId, upload_marker: session.marker, upload_parts: '[]' })
  } catch (error) {
    // 数据库确认失败时先收掉已知会话；若中止失败，幂等标记仍可供任务重试找回。
    try {
      await abortMultipartSession(config, job.target_key, session.uploadId, session.marker)
    } catch (cleanupError) {
      throw new Error(`保存 CHD 分片会话状态失败；自动中止未确认，任务重试会尝试找回该会话：${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`)
    }
    throw error
  }

  const file = await open(path, 'r')
  const total = Math.max(1, Math.ceil(outputSize / PART_BYTES))
  const controller = new AbortController()
  let reported = -1
  let progressWrites = Promise.resolve()
  let uploadedParts
  try {
    uploadedParts = await concurrentMapOrdered(total, config.uploadConcurrency, async (index) => {
      const partNumber = index + 1
      const length = Math.min(PART_BYTES, outputSize - (partNumber - 1) * PART_BYTES)
      const buffer = Buffer.allocUnsafe(length)
      const bytesRead = await readExactlyAt(file, buffer, (partNumber - 1) * PART_BYTES)
      if (bytesRead !== length) throw new Error(`读取 CHD 第 ${partNumber} 片不完整`)
      // 与本次上行共用同一份 8 MiB 缓冲区，避免哈希第二次读数 GB 磁盘文件。
      const blockHashes = hashRomIntegrityBlocks(buffer)
      const response = await retryFetch(
        () => workerRequest(config, job.target_key, {
          method: 'PUT',
          query: `?uploadId=${encodeURIComponent(session.uploadId)}&partNumber=${partNumber}${session.partSizeEnforced === true ? `&marker=${encodeURIComponent(session.marker)}` : ''}`,
          headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(length) },
          body: buffer,
          signal: controller.signal,
        }),
        `上传 CHD 第 ${partNumber}/${total} 片`,
        controller.signal,
      )
      const part = await response.json()
      if (!part?.etag) throw new Error(`Worker 没有确认 CHD 第 ${partNumber} 片`)
      return { part: { partNumber, etag: part.etag }, blockHashes }
    }, (completed, results) => {
      const progress = 76 + Math.floor((completed / total) * 22)
      if (progress === reported && completed !== total) return
      reported = progress
      const checkpoint = results.filter(Boolean).map(({ part }) => part)
      // upload_parts 只负责崩溃后定位并中止旧会话，不用于续传；按可见进度批量落库，
      // 避免 1～2GB 文件每 8MB 都制造一次串行 MySQL 往返。
      progressWrites = progressWrites.then(() => updateJob(job.id, {
        progress,
        upload_parts: JSON.stringify(checkpoint),
      })).catch(() => {})
    }, (error) => controller.abort(error))
    await progressWrites
  } catch (error) {
    controller.abort(error)
    await progressWrites
    throw error
  } finally {
    await file.close()
  }

  const parts = uploadedParts.map(({ part }) => part)
  const blocks = uploadedParts.flatMap(({ blockHashes }) => blockHashes)
  if (blocks.length !== Math.ceil(outputSize / ROM_INTEGRITY_BLOCK_BYTES) ||
      blocks.some((hash) => !/^[a-f0-9]{64}$/.test(hash))) {
    throw new Error('CHD 上传分片没有形成完整的 SHA-256 清单；已停止合并')
  }
  const integrityManifest = {
    v: 1,
    alg: 'sha256',
    key: job.target_key,
    size: outputSize,
    blockBytes: ROM_INTEGRITY_BLOCK_BYTES,
    blocks,
  }

  let result
  try {
    // multipart complete 本身不支持 If-Match；在最靠近提交的位置再核对一次，把覆盖竞态压到最小。
    const beforeComplete = await remoteHead(config, job.target_key)
    if (!objectVersionMatches(beforeComplete, previousTarget?.etag)) {
      await abortMultipartSession(config, job.target_key, session.uploadId, session.marker)
      await updateJob(job.id, { upload_id: null, upload_marker: null, upload_parts: null })
      throw Object.assign(new Error('上传 CHD 分片期间目标对象被修改，已中止合并，未覆盖对方文件'), { fatal: true })
    }
    const complete = await retryFetch(
      () => workerRequest(config, job.target_key, {
        method: 'POST',
        query: `?uploadId=${encodeURIComponent(session.uploadId)}`,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          parts,
          marker: session.marker,
          requestId: job.id,
          requestSignature: session.requestSignature,
          size: outputSize,
          integrityRequired: true,
          integrityManifest,
        }),
      }),
      '合并 CHD 分片',
    )
    result = await complete.json()
  } catch (error) {
    if (error?.fatal) throw error
    const after = await remoteHead(config, job.target_key).catch(() => null)
    if (!after || after.size !== outputSize || after.etag === previousTarget?.etag) throw error
    // 网络断在 complete 的响应途中，但新一代对象已经可见；不要把真成功重跑成失败。
    await verifyRomIntegrityManifest(config, job.target_key, after.etag, outputSize, integrityManifest)
    result = { ok: true, key: job.target_key, size: after.size, etag: after.etag, integrityPublished: true }
  }
  if (result?.ok !== true || result.key !== job.target_key || Number(result.size) !== outputSize || !result.etag || result.integrityPublished !== true) {
    throw new Error('Worker 没有完整确认最终 CHD；请到 ROM 存储核查对象')
  }
  const final = await remoteHead(config, job.target_key)
  if (!final || final.size !== outputSize || final.etag !== result.etag) throw new Error('最终 CHD 的大小或 ETag 校验失败')
  await verifyRomIntegrityManifest(config, job.target_key, final.etag, outputSize, integrityManifest)
  await updateJob(job.id, { upload_id: null, upload_marker: null, upload_parts: null, output_etag: final.etag })
  return result
}

async function bindConvertedRom(job) {
  if (!job.game_id || !job.lang) return { bound: false, message: '游戏尚未保存；CHD 已生成，请在表单中保存绑定' }
  const result = await withTransaction(async (run) => {
    // slug 可在后台改名；数字主键是创建任务时解析并钉住的，不能在收尾时重新按名字猜游戏。
    const games = await run('SELECT id, platform FROM games WHERE id = ? FOR UPDATE', [job.game_id])
    const game = games[0]
    if (!game) return { bound: false, message: '游戏尚未入库；CHD 已生成，请保存当前游戏表单' }
    if (game.platform !== (job.disc_platform || 'psp')) return { bound: false, message: '游戏平台已改变，未自动改动 ROM 绑定' }
    const rows = await run('SELECT object_key FROM game_roms WHERE game_id = ? AND lang = ? FOR UPDATE', [game.id, job.lang])
    const current = rows[0]?.object_key || ''
    if (current === job.target_key) return { bound: true, message: '最终 CHD 已经绑定' }
    if (current !== (job.expected_current_key || '')) {
      return { bound: false, message: 'ROM 绑定在转换期间被别人修改，已保留新值；CHD 没有强行覆盖它' }
    }
    if (rows.length) {
      await run('UPDATE game_roms SET object_key = ? WHERE game_id = ? AND lang = ?', [job.target_key, game.id, job.lang])
    } else {
      await run('INSERT INTO game_roms (game_id, lang, object_key) VALUES (?, ?, ?)', [game.id, job.lang, job.target_key])
    }
    return { bound: true, message: 'CHD 已原子绑定到游戏' }
  })
  if (result.bound) invalidateContent()
  return result
}

async function deleteSource(job, config) {
  const response = await workerRequest(config, job.source_key, { method: 'DELETE' })
  if (!response.ok && response.status !== 404) throw new Error(`临时 ISO 清理失败：HTTP ${response.status}`)
}

async function sweepStaleSources() {
  const config = pspConversionConfig()
  const rows = await query(
    `SELECT id, source_key, status, message, source_deleted
       FROM psp_conversion_jobs
      WHERE source_deleted IN (0, 2)
        AND (source_deleted = 2 OR status = 'completed' OR (status = 'failed' AND updated_at < NOW() - INTERVAL 24 HOUR))
      ORDER BY updated_at ASC
      LIMIT 20`,
  )
  for (const row of rows) {
    let sourceDeleted = false
    try {
      if (Number(row.source_deleted) === 0) {
        const claim = await query(
          `UPDATE psp_conversion_jobs
              SET source_deleted = 2
            WHERE id = ? AND source_deleted = 0
              AND (status = 'completed' OR (status = 'failed' AND updated_at < NOW() - INTERVAL 24 HOUR))`,
          [row.id],
        )
        if (claim.affectedRows !== 1) continue
      } else if (Number(row.source_deleted) !== 2) continue
      await deleteSource(row, config)
      sourceDeleted = true
      const note = row.status === 'failed' ? '临时 ISO 已在失败 24 小时后自动清理' : row.message
      await updateJob(row.id, { source_deleted: 1, ...(note ? { message: String(note).slice(0, 500) } : {}) })
    } catch (error) {
      // 远端删除没确认才退回 0；若 R2 已删而数据库暂时写不进去，留在 2，下一轮按幂等 DELETE 收尾。
      if (!sourceDeleted) await updateJob(row.id, { source_deleted: 0 }).catch(() => {})
      console.warn(`[psp-convert] 清理临时 ISO ${row.source_key} 失败：${error.message}`)
      continue
    }
    // 本地磁盘回收与 R2 / 数据库状态分开；本地 I/O 故障不能把已删的远端源误报成可重试。
    await rm(join(config.tempDir, row.id), { recursive: true, force: true }).catch(async (error) => {
      // source_deleted=2 保持清理中状态，下一轮可继续回收本地输入与已校验产物。
      await updateJob(row.id, { source_deleted: 2 }).catch(() => {})
      console.warn(`[psp-convert] 本地任务目录 ${row.id} 清理失败：${error.message}`)
    })
  }
}

async function finishPublishedJob(job, config) {
  const final = await remoteHead(config, job.target_key)
  if (!final || final.etag !== job.output_etag || final.size !== Number(job.output_size)) {
    throw new Error('最终 CHD 在数据库绑定前发生变化，已停止自动绑定')
  }
  let binding
  try {
    binding = await bindConvertedRom(job)
  } catch (error) {
    // 最终对象已经通过大小 + ETag 校验，数据库绑定失败不能把它说成“转换失败”并重做上传。
    binding = { bound: false, message: `CHD 已发布，但自动绑定失败：${error.message}` }
  }
  await updateJob(job.id, {
    status: 'completed', progress: 100, bound: binding.bound ? 1 : 0,
    message: binding.message, error: null, completed_at: new Date(), source_deleted: 0,
  })
  // 先把“最终对象可用”落库，再清临时源。若进程恰好在这里退出，清扫器会补删。
  try {
    await deleteSource(job, config)
    await updateJob(job.id, { source_deleted: 1 })
  } catch (error) {
    await updateJob(job.id, { message: `${binding.message}；${error.message}`.slice(0, 500) }).catch(() => {})
  }
}

async function processJob(job) {
  const config = pspConversionConfig()
  const platform = job.disc_platform || 'psp'
  const dir = join(config.tempDir, job.id)
  const input = join(dir, 'input.iso')
  const cue = join(dir, 'input.cue')
  const output = join(dir, 'output.chd')
  const sourceSize = Number(job.source_size)
  let completed = false
  let verifiedOutputSize = Number(job.output_size) || 0
  const reportPhase = (name, startedAt, bytes = 0) => {
    const seconds = Math.max(0.001, (Date.now() - startedAt) / 1000)
    const speed = bytes > 0 ? `，${(bytes / 1024 / 1024 / seconds).toFixed(1)} MB/s` : ''
    console.log(`[psp-convert] ${job.id} ${name}完成：${seconds.toFixed(1)} 秒${speed}`)
  }
  try {
    // R2 已发布、但服务在绑定数据库之前重启：凭完整 ETag/大小直接收尾，绝不能再压缩并覆盖一次。
    if (job.output_etag && job.output_size) {
      const published = await remoteHead(config, job.target_key)
      if (published && published.etag === job.output_etag && published.size === Number(job.output_size)) {
        await finishPublishedJob(job, config)
        completed = true
        return
      }
      throw new Error('任务记录显示 CHD 已发布，但 R2 最终对象身份已经变化；已停止自动覆盖')
    }
    await mkdir(dir, { recursive: true })
    await abortOldMultipart(job, config)

    if (verifiedOutputSize > 0 && await reusableVerifiedChd(output, verifiedOutputSize)) {
      await updateJob(job.id, {
        status: 'uploading', progress: Math.max(75, Number(job.progress) || 0), error: null,
        message: '复用上次已完整校验的 CHD，继续发布到 R2',
      })
      const uploadStarted = Date.now()
      const published = await uploadChd(job, config, output, verifiedOutputSize)
      reportPhase('CHD 发布', uploadStarted, verifiedOutputSize)
      await finishPublishedJob({ ...job, output_size: verifiedOutputSize, output_etag: published.etag }, config)
      completed = true
      return
    }
    if (verifiedOutputSize > 0) {
      // 数据库只在 verify 成功后记录 output_size；本地文件缺失或不完整时必须清掉旧标记再重压。
      verifiedOutputSize = 0
      await updateJob(job.id, { output_size: null })
    }

    await rm(output, { force: true })
    let existingInputBytes = await fileSize(input)
    if (existingInputBytes > sourceSize || (existingInputBytes === sourceSize && !(await reusableIso(input, sourceSize, platform)))) {
      await rm(input, { force: true })
      existingInputBytes = 0
    }
    await ensureDiskSpace(config, sourceSize, existingInputBytes, 0, platform)
    await updateJob(job.id, {
      status: 'downloading', progress: 4, error: null,
      message: existingInputBytes > 0 ? '正在从上次断点继续读取临时 ISO' : '正在从 R2 读取临时 ISO',
    })
    const downloadStarted = Date.now()
    await downloadSource(job, config, input)
    reportPhase('ISO 下载', downloadStarted, Math.max(0, sourceSize - existingInputBytes))

    await updateJob(job.id, {
      status: 'converting', progress: 30,
      message: platform === 'psx'
        ? `正在转换为 CD CHD（MODE1/2048 单数据轨 / ${config.chdmanProcessors} 线程）`
        : `正在转换为 CHD（zstd / 2048-byte hunk / ${config.chdmanProcessors} 线程）`,
    })
    let reported = -1
    let progressWrites = Promise.resolve()
    const conversionStarted = Date.now()
    if (platform === 'psx') {
      // 文件名固定为 input.iso，CUE 内容没有用户输入；createcd 才会生成带 CD 轨道的 PS1 CHD。
      await writeFile(cue, 'FILE "input.iso" BINARY\n  TRACK 01 MODE1/2048\n    INDEX 01 00:00:00\n', { flag: 'w' })
    }
    await runChdman(config.chdman, platform === 'psx'
      ? chdmanCreateCdArgs(cue, output, config.chdmanProcessors)
      : chdmanCreateArgs(input, output, config.chdmanProcessors), (pct) => {
      const mapped = 30 + Math.floor(pct * 0.4)
      if (mapped === reported) return
      reported = mapped
      // 保持写入顺序；不然较早的 UPDATE 可能在“正在校验”之后才落库，把进度倒退到 40%。
      progressWrites = progressWrites.then(() => updateJob(job.id, { progress: mapped })).catch(() => {})
    }, config.timeoutMs)
    await progressWrites
    reportPhase('CHD 压缩', conversionStarted, sourceSize)

    await updateJob(job.id, { status: 'verifying', progress: 71, message: '正在完整校验 CHD' })
    const verifyStarted = Date.now()
    const outputSize = await validateChd(output, config, platform)
    reportPhase('CHD 校验', verifyStarted, outputSize)
    const maxOutput = platform === 'psx' ? Math.ceil(sourceSize * 1.25) + 16 * 1024 * 1024 : sourceSize + 16 * 1024 * 1024
    if (outputSize > maxOutput) throw new Error('CHD 异常偏大，拒绝发布')
    verifiedOutputSize = outputSize
    await updateJob(job.id, { output_size: outputSize, status: 'uploading', progress: 75, message: '正在把最终 CHD 分片发布到 R2' })
    const uploadStarted = Date.now()
    const published = await uploadChd(job, config, output, outputSize)
    reportPhase('CHD 发布', uploadStarted, outputSize)
    await finishPublishedJob({ ...job, output_size: outputSize, output_etag: published.etag }, config)
    completed = true
  } catch (error) {
    const text = String(error?.message || error || '未知错误').slice(0, MAX_ERROR_CHARS)
    console.error(`[psp-convert] ${job.id} 失败：`, error)
    await updateJob(job.id, { status: 'failed', error: text, message: '临时 ISO 已保留，可在 24 小时内重试' }).catch(() => {})
  } finally {
    if (completed) {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    } else {
      // 未通过完整 verify 的 output.chd 不能复用；保留它只会吞掉下一次重试所需空间。
      if (!verifiedOutputSize) await rm(output, { force: true }).catch(() => {})
      const keptInput = await fileSize(input).catch(() => 0)
      const keptOutput = await fileSize(output).catch(() => 0)
      if (!keptInput && !keptOutput) await rm(dir, { recursive: true, force: true }).catch(() => {})
      else console.log(`[psp-convert] ${job.id} 保留本地断点：ISO ${keptInput} 字节，CHD ${keptOutput} 字节`)
    }
  }
}

async function claimNext() {
  const row = await queryOne("SELECT * FROM psp_conversion_jobs WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1")
  if (!row) return null
  const result = await query(
    "UPDATE psp_conversion_jobs SET status = 'downloading', progress = GREATEST(progress, 1), message = '任务已领取' WHERE id = ? AND status = 'queued'",
    [row.id],
  )
  return result.affectedRows === 1 ? { ...row, status: 'downloading' } : null
}

async function pump() {
  if (pumping) {
    // 队列查询是异步的；新任务可能在当前查询期间再安排一次 pump。
    // 只延后唤醒，不并行领取，否则会突破按 CPU 计算出的任务并发上限。
    schedulePump(50)
    return
  }
  pumping = true
  pumpTimer = undefined
  try {
    const config = pspConversionConfig()
    while (activeWorkers < config.concurrency) {
      let claimFailed = false
      const job = await claimNext().catch((error) => {
        claimFailed = true
        console.error('[psp-convert] 领取任务失败：', error.message)
        return null
      })
      if (!job) {
        // 队列空了就等新任务；数据库短暂抖动则延迟重试，不能让所有 queued 永久停住。
        if (claimFailed) {
          schedulePump(claimRetryMs)
          claimRetryMs = Math.min(claimRetryMs * 2, 60_000)
        } else claimRetryMs = 5_000
        break
      }
      claimRetryMs = 5_000
      activeWorkers++
      void processJob(job).finally(() => {
        activeWorkers--
        schedulePump(50)
      })
    }
  } finally {
    pumping = false
  }
}

function schedulePump(delay = 0) {
  if (!started || pumpTimer) return
  pumpTimer = setTimeout(() => {
    pumpTimer = undefined
    void pump()
  }, delay)
  pumpTimer.unref?.()
}

export async function startPspConversionQueue() {
  if (started || starting) return
  starting = true
  try {
    const capability = await pspConversionCapability(process.env, true)
    if (!capability.available) {
      if (lastCapabilityWarning !== capability.reason) {
        console.warn(`[psp-convert] 暂未启用：${capability.reason}；60 秒后重新检查`)
        lastCapabilityWarning = capability.reason
      }
      if (!startupRetryTimer) {
        startupRetryTimer = setTimeout(() => {
          startupRetryTimer = undefined
          void startPspConversionQueue().catch((error) => console.error('[psp-convert] 队列启动重试失败：', error))
        }, 60_000)
        startupRetryTimer.unref?.()
      }
      return
    }
    await mkdir(pspConversionConfig().tempDir, { recursive: true })
    await query(
      `UPDATE psp_conversion_jobs
          SET status = 'queued', progress = LEAST(progress, 75), message = '服务器重启，任务自动重新排队'
        WHERE status IN (${INTERRUPTED.map(() => '?').join(', ')})`,
      INTERRUPTED,
    )
    started = true
    lastCapabilityWarning = ''
    clearTimeout(startupRetryTimer)
    startupRetryTimer = undefined
    console.log('[psp-convert] PSP / PS1 ISO → CHD 后台队列已启用')
    schedulePump()
    void sweepStaleSources().catch((error) => console.warn('[psp-convert] 临时 ISO 清扫失败：', error.message))
    sweepTimer = setInterval(() => {
      void sweepStaleSources().catch((error) => console.warn('[psp-convert] 临时 ISO 清扫失败：', error.message))
    }, 6 * 60 * 60 * 1000)
    sweepTimer.unref?.()
  } catch (error) {
    if (!startupRetryTimer) {
      startupRetryTimer = setTimeout(() => {
        startupRetryTimer = undefined
        void startPspConversionQueue().catch((retryError) => console.error('[psp-convert] 队列启动重试失败：', retryError))
      }, 30_000)
      startupRetryTimer.unref?.()
    }
    throw error
  } finally {
    starting = false
  }
}
