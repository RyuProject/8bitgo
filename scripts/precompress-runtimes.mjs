#!/usr/bin/env node
/**
 * 给各平台模拟器的大文件和 Vite 哈希 JS/CSS 预先生成 Brotli 压缩版（`<原名>.br` + `<原名>.br.json`）。
 *
 * ── 为什么（2026-11-09 在生产机上实测 Cloudflare 实际下发的字节数）──────────────
 * Cloudflare / EdgeOne 对 wasm 是现场压缩，压缩级别不高；Brotli 11 + 16MB 窗口还能再省 25~30%：
 *
 *   Ruffle wasm        4.68MB → 3.26MB      Dolphin wasm   4.59MB → 3.22MB
 *   DOSBox-X wasm      2.69MB → 2.02MB      Play! wasm     0.96MB → 0.69MB
 *
 * EmulatorJS 的核心（cores/*.data）本身就是 7z（LZMA2）包，最强档重压也只省约 2%，而且一换字节
 * 所有玩家都要重下核心，所以不在名单里。源站的 server/src/precompressed-static.js 对接受 br 的浏览器
 * 直接吐这里生成的 .br；Cloudflare 与 EdgeOne 都会原样转发源站的 br（已实测，也会按 Vary 分开缓存）。
 *
 * ── 怎么保证不会吐出过期的压缩版 ────────────────────────────────────────────
 * 旁边的 `.br.json` 记下原文件的字节数、sha256 与压缩档位。脚本每次都按 sha 判断要不要重压（没变就跳过，
 * 部署时只有第一次真正花时间）；中间件只在原文件字节数与旁注一致时才吐 .br；
 * `--check <目录>`（postbuild 对 dist/client 跑）逐个核对 sha，对不上直接让构建失败。
 * 压完立刻解开比对，省不到 5% 的不落盘。
 *
 * 用法：
 *   node scripts/precompress-runtimes.mjs            # 对 public/ 生成（prebuild）
 *   node scripts/precompress-runtimes.mjs --check dist/client
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { promisify } from 'node:util'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliCompress, brotliDecompressSync, constants } from 'node:zlib'

const brotli = promisify(brotliCompress)
const root = resolve(fileURLToPath(new URL('..', import.meta.url)))

/**
 * 要预压的文件（相对静态根目录）。和 server/src/precompressed-static.js 的
 * PRECOMPRESSED_STATIC_PATTERNS 一一对应：这里漏了只是不预压，那边漏了就白生成。
 */
export const RUNTIME_PRECOMPRESS_PATTERNS = Object.freeze([
  /^assets\/[^/]+-[A-Za-z0-9_-]{8,}\.(?:css|js)$/,
  /^ruffle\/v[^/]+\/[^/]+\.wasm$/,
  /^jsdos\/v[^/]+\/emulators\/(?:wdosbox|wdosbox-x|wdosbox-x-jspi|wlibzip)\.wasm$/,
  /^dolphin\/v[^/]+\/cores\/dolphin\/[^/]+\.wasm$/,
  /^play\/(?:[^/]+\/)?Play\.wasm$/,
  /^ppsspp\/v[0-9a-f]+\/v\d+\/PPSSPPSDL\.wasm$/,
  /^emulatorjs\/emulator\.min\.js$/,
  /^eka2l1\/v[0-9a-f]{12}\/eka2l1\.(?:wasm|data)$/,
])

const SCAN_DIRS = ['assets', 'ruffle', 'jsdos', 'dolphin', 'play', 'ppsspp', 'emulatorjs', 'eka2l1']
const MIN_SAVING = 0.05
const MIN_APP_ASSET_BYTES = 1024
const APP_ASSET_PATTERN = /^assets\/[^/]+-[A-Za-z0-9_-]{8,}\.(?:css|js)$/
const CRITICAL_APP_ASSET_PATTERN = /^assets\/(?:index-[A-Za-z0-9_-]{8,}\.(?:css|js)|react-vendor-[A-Za-z0-9_-]{8,}\.js)$/
const APP_ASSET_BROTLI_QUALITY = 6
const CRITICAL_APP_ASSET_BROTLI_QUALITY = 11
// 2026-12-03 实测 7.9MB js-dos WASM：q11 用时 877s、压到 2.08MB；q8 用时 83s、压到 2.36MB。
// q8 多 276KB，但把这类单文件构建时间缩短约 10 倍；旧 q11 旁注仍可复用，不强制重压。
const WASM_BROTLI_QUALITY = 8
const OTHER_RUNTIME_BROTLI_QUALITY = 11

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
// 同字节的历史版本共用压缩与反解校验结果，避免重复做高质量 Brotli 解压。
const encodedByHashAndQuality = new Map()

export function brotliQualityFor(rel) {
  // 首屏入口 JS 和唯一的全站样式表每次访问都会下载；提高压缩档位能直接减轻首屏传输。
  // 其余按需分块数量多，仍用 q6，避免把每次发版的压缩时间花在访客首屏不会取的文件上。
  if (CRITICAL_APP_ASSET_PATTERN.test(rel)) return CRITICAL_APP_ASSET_BROTLI_QUALITY
  // 2026-11-28 用真实播放器分块测量：252KB JS 的 q11 约 1.2–2 秒、69.5KB；q6 约 11–31 毫秒、76KB。
  // 页面脚本数量远多于模拟器大文件；只有实际首屏入口使用 q11，其余应用分块保持 q6。
  if (APP_ASSET_PATTERN.test(rel)) return APP_ASSET_BROTLI_QUALITY
  if (/\.wasm$/i.test(rel)) return WASM_BROTLI_QUALITY
  return OTHER_RUNTIME_BROTLI_QUALITY
}

function appAssetTargetsFromManifest(base, required) {
  const manifestPath = join(base, '.vite', 'manifest.json')
  if (!existsSync(manifestPath)) {
    if (required) throw new Error(`${manifestPath} 缺失；客户端构建必须生成 Vite manifest，避免扫描全部历史 chunk`)
    return null
  }

  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const targets = new Set()
  for (const entry of Object.values(manifest)) {
    if (!entry || typeof entry !== 'object') continue
    for (const filename of [entry.file, ...(entry.css || []), ...(entry.assets || [])]) {
      if (typeof filename !== 'string') continue
      const rel = filename.split('\\').join('/')
      if (!APP_ASSET_PATTERN.test(rel)) continue
      targets.add(join(base, ...rel.split('/')))
    }
  }
  return targets
}

function* walk(dir) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const path = join(dir, entry.name)
    // ppsspp / dolphin 在 dist 里是软链（vite-static-exclusions），要跟进去
    if (entry.isDirectory() || (entry.isSymbolicLink() && statSync(path).isDirectory())) yield* walk(path)
    else if (entry.isFile() || entry.isSymbolicLink()) yield path
  }
}

export function runtimeTargets(base, { requireManifest = false } = {}) {
  const out = []
  const builtAppAssets = appAssetTargetsFromManifest(base, requireManifest)
  for (const top of SCAN_DIRS) {
    // dist/client 会永久保留旧哈希文件，供已打开的旧页面继续加载懒分块；这些文件字节不变，
    // 由发布前 public 的压缩校验负责。只按本次 Vite manifest 处理当前构建，避免逐次重读数万份历史资源。
    if (top === 'assets' && builtAppAssets) {
      out.push(...builtAppAssets)
      continue
    }
    for (const path of walk(join(base, top))) {
      const rel = relative(base, path).split('\\').join('/')
      if (RUNTIME_PRECOMPRESS_PATTERNS.some((pattern) => pattern.test(rel))) out.push(path)
    }
  }
  return [...new Set(out)].sort()
}

function readSidecar(path) {
  try {
    return JSON.parse(readFileSync(`${path}.br.json`, 'utf8'))
  } catch {
    return null
  }
}

async function compressOne(path, base) {
  const data = readFileSync(path)
  const hash = sha256(data)
  const rel = relative(base, path).split('\\').join('/')
  const quality = brotliQualityFor(rel)
  const sidecar = readSidecar(path)
  // 旧压缩档高于目标档时可以复用；首屏入口从 q6 升到 q11 时必须重压，不能被旧旁注挡住。
  if (sidecar?.sha256 === hash && sidecar.bytes === data.byteLength &&
    sidecar.quality >= quality && existsSync(`${path}.br`)) {
    return { path, skipped: true }
  }
  const cacheKey = `${quality}:${hash}`
  // 历代 PPSSPP 目录里的 wasm 大多逐字节相同：同一份内容只压一次（Brotli 11 每 18MB 要半分钟）
  if (!encodedByHashAndQuality.has(cacheKey)) {
    const encoded = brotli(data, {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: quality,
        [constants.BROTLI_PARAM_LGWIN]: 24,
        [constants.BROTLI_PARAM_SIZE_HINT]: data.byteLength,
      },
    }).then((bytes) => {
      const notWorth = bytes.byteLength > data.byteLength * (1 - MIN_SAVING)
      if (!notWorth && sha256(brotliDecompressSync(bytes)) !== hash) {
        throw new Error(`${path} 压缩结果解不回原文件`)
      }
      return { bytes, notWorth }
    })
    encodedByHashAndQuality.set(cacheKey, encoded)
  }
  const { bytes: encoded, notWorth } = await encodedByHashAndQuality.get(cacheKey)
  // 旧的压缩版无论如何先拿掉：原文件已经变了，留着就是过期内容
  rmSync(`${path}.br`, { force: true })
  rmSync(`${path}.br.json`, { force: true })
  if (notWorth) return { path, notWorth: true }
  const temp = `${path}.br.tmp-${process.pid}`
  writeFileSync(temp, encoded)
  renameSync(temp, `${path}.br`)
  writeFileSync(`${path}.br.json`, `${JSON.stringify({ bytes: data.byteLength, sha256: hash, brBytes: encoded.byteLength, quality })}\n`)
  return { path, before: data.byteLength, after: encoded.byteLength, quality }
}

export async function generate(base, { requireManifest = false } = {}) {
  const targets = runtimeTargets(base, { requireManifest })
  const queue = [...targets]
  const results = []
  // zlib 的异步压缩跑在 libuv 线程池（默认 4 条），并发 4 正好占满
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (queue.length) {
      const path = queue.shift()
      const started = Date.now()
      const result = await compressOne(path, base)
      results.push(result)
      const rel = relative(base, path)
      if (result.skipped) continue
      if (result.notWorth) console.log(`· ${rel}：压不下 5%，不生成`)
      else console.log(`✔ ${rel}：${result.before} → ${result.after}（-${((1 - result.after / result.before) * 100).toFixed(1)}%，q${result.quality}，${Date.now() - started}ms）`)
    }
  }))
  const skipped = results.filter((r) => r.skipped).length
  console.log(`✔ 运行时预压缩：${targets.length} 个文件，${skipped} 个已是最新`)
}

function check(base, { requireManifest = false } = {}) {
  let failed = 0
  let present = 0
  for (const path of runtimeTargets(base, { requireManifest })) {
    const data = readFileSync(path)
    const rel = relative(base, path).split('\\').join('/')
    const compressedExists = existsSync(`${path}.br`)
    if (!compressedExists) {
      if (APP_ASSET_PATTERN.test(rel) && data.byteLength >= MIN_APP_ASSET_BYTES) {
        console.error(`✖ ${rel}.br 缺失；先运行 node scripts/precompress-runtimes.mjs dist/client`)
        failed += 1
      }
      continue
    }
    present += 1
    const sidecar = readSidecar(path)
    if (!sidecar || sidecar.bytes !== data.byteLength || sidecar.sha256 !== sha256(data) ||
      !Number.isInteger(sidecar.quality) || sidecar.quality < brotliQualityFor(rel) ||
      statSync(`${path}.br`).size !== sidecar.brBytes) {
      console.error(`✖ ${relative(base, path)}.br 与原文件不一致；先运行 node scripts/precompress-runtimes.mjs`)
      failed += 1
    }
  }
  if (failed) process.exit(1)
  console.log(`✔ 运行时预压缩文件与原文件一致（${present} 个）`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const requireManifest = args.includes('--require-manifest')
  if (args[0] === '--check') check(resolve(root, args[1] || 'dist/client'), { requireManifest })
  else await generate(resolve(root, args.find((arg) => !arg.startsWith('--')) || 'public'), { requireManifest })
}
