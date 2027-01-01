#!/usr/bin/env node
// 从已校验的 v39 生成独立目录，避免浏览器混用新旧读盘桥。
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { replacePspRangeReadAhead } from './helpers/ppsspp-runtime-patch.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const base = join(root, 'public/ppsspp/v0dbfaca')
const source = join(base, 'v39')
const target = join(base, 'v40')
const read = path => readFileSync(path, 'utf8')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const sri = text => 'sha256-' + createHash('sha256').update(text).digest('base64')
const once = (text, from, to) => {
  if (text.split(from).length !== 2) throw new Error('补丁锚点不唯一：' + from.slice(0, 60))
  return text.replace(from, () => to)
}
if (existsSync(target)) throw new Error('不能覆盖已发布目录')
const manifest = JSON.parse(read(join(source, 'runtime.json')))
if (manifest.runtimeGeneration !== 'v39' || manifest.coreAssetGeneration !== 'v39') throw new Error('基线版本不匹配')
for (const [name, expected] of Object.entries(manifest.artifacts)) {
  const bytes = readFileSync(join(source, name))
  if (bytes.length !== expected.bytes || hash(bytes) !== expected.sha256) throw new Error('基线校验失败 ' + name)
}
const temp = mkdtempSync(join(base, '.v40-stream-'))
const out = join(temp, 'v40')
try {
  cpSync(source, out, { recursive: true })
  // 读盘代理、Wasm / data 与 v39 逐字节相同；核心胶水只更新读盘层（blob: 启动时不再误弃代理），桥换脚本加载方式。
  const oldScript = read(join(out, 'PPSSPPSDL.js'))
  const script = replacePspRangeReadAhead(oldScript, read(join(root, 'vendor/ppsspp/range-read-ahead.js')))
  writeFileSync(join(out, 'PPSSPPSDL.js'), script)
  const oldHost = read(join(out, 'host.js'))
  const loader = read(join(root, 'vendor/ppsspp/core-script-loader.js')).trimEnd().replace(/^(?=.)/gm, '  ')
  const sha = name => hash(readFileSync(join(out, name)))
  let host = once(oldHost, "  const coreFetchCounts = new Map()\n", `${loader}
  const CORE_SCRIPT_SHA256 = Object.freeze({ 'PPSSPPSDL.js': '${sha('PPSSPPSDL.js')}', 'range-prefetch-worker.js': '${sha('range-prefetch-worker.js')}' })
  // 脚本平时走同源；只有 4 秒没取完才动用加速入口，所以不看 edge=cn，海外访客也能换线。
  const scriptEdgeBase = (() => {
    const host = location.hostname.replace(/^www\\./, '')
    if (!host.includes('.') || /^[\\d.]+$/.test(host) || host.startsWith('cn.')) return ''
    return \`\${location.protocol}//cn.\${host}/_cn\${new URL(CORE_ASSET_PATH, location.href).pathname}\`
  })()
  const coreScriptBlobUrls = new Set()
  /** 取到可执行地址：同源赢了就用原地址（已在 HTTP 缓存里），否则转 blob —— pthread Worker 必须同源。 */
  const coreScriptUrl = async (name) => {
    const sameOrigin = new URL(CORE_ASSET_PATH + name, location.href).href
    const edge = scriptEdgeBase && scriptEdgeBase + name
    const plan = [{ url: sameOrigin, cache: 'default' }]
    if (edge) plan.push({ url: edge, cache: 'default' })
    plan.push({ url: sameOrigin, cache: 'reload' })
    if (edge) plan.push({ url: edge, cache: 'reload' })
    const { url, bytes } = await loadCoreScript({
      name, sha256: CORE_SCRIPT_SHA256[name], plan, fetchImpl: nativeFetch, digest: sha256Hex,
      onRetry(next, error) { console.warn('[ppsspp] 核心脚本取得太慢或失败，换线重试', next, error?.message || '') },
    })
    if (url === sameOrigin) return sameOrigin
    const blobUrl = URL.createObjectURL(new Blob([bytes], { type: 'text/javascript' }))
    coreScriptBlobUrls.add(blobUrl)
    return blobUrl
  }
  const coreFetchCounts = new Map()
`)
  host = once(host, "    try {\n      const url = new URL(String(source).replace(/:\\d+:\\d+$/, ''), location.href)\n",
    "    try {\n      if (coreScriptBlobUrls.has(String(source).replace(/:\\d+:\\d+$/, ''))) return true\n      const url = new URL(String(source).replace(/:\\d+:\\d+$/, ''), location.href)\n")
  host = once(host, "stack.match(/https?:\\/\\/[^\\s)]+/)", "stack.match(/(?:blob:)?https?:\\/\\/[^\\s)]+/)")
  host = once(host, "    try {\n      // 专用 Worker 通过", `    // 两份脚本并行取。代理取不到仍能用核心原生读盘；核心取不到才算失败。
    const workerUrlReady = coreScriptUrl('range-prefetch-worker.js')
    workerUrlReady.catch(() => {})
    let runtimeUrl
    try {
      runtimeUrl = await coreScriptUrl(RUNTIME_SCRIPT)
    } catch (error) {
      fail('PPSSPP 核心脚本下载失败，请检查网络后重试。（' + (error?.message || error) + '）')
      return
    }
    if (fatal) return

    try {
      // 专用 Worker 通过`)
  host = once(host, "new Worker(new URL('range-prefetch-worker.js', location.href))", "new Worker(await workerUrlReady)")
  host = once(host, sri(oldScript), sri(script))
  host = once(host, 'script.src = RUNTIME_SCRIPT', 'script.src = runtimeUrl')
  writeFileSync(join(out, 'host.js'), host)
  const indexPath = join(out, 'index.html')
  writeFileSync(indexPath, once(read(indexPath), sri(oldHost), sri(host)))
  const sourcePath = join(out, 'SOURCE.txt')
  writeFileSync(sourcePath, read(sourcePath).trimEnd() + '\n\nv40 loads the core scripts with a stall timeout, route hedging and SHA-256 checks.\n')
  manifest.runtimeGeneration = 'v40'
  manifest.coreAssetGeneration = 'v40'
  manifest.coreScriptLoadProfile = 'stall-timeout-route-hedge-v1'
  delete manifest.artifacts['PPSSPPSDL.wasm.br']
  for (const name of readdirSync(out)) {
    const path = join(out, name)
    if (!statSync(path).isFile() || name === 'runtime.json' || name === 'PPSSPPSDL.wasm.br' || name.endsWith('.br.json')) continue
    const bytes = readFileSync(path)
    manifest.artifacts[name] = { bytes: bytes.length, sha256: hash(bytes) }
  }
  writeFileSync(join(out, 'runtime.json'), JSON.stringify(manifest, null, 2) + '\n')
  renameSync(out, target)
} finally { rmSync(temp, { recursive: true, force: true }) }
