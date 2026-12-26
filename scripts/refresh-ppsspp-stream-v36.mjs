#!/usr/bin/env node
/** 由已校验的 v35 生成新的读盘桥，保持核心 Wasm/data 原样复用。 */
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { replacePspRangeReadAhead } from './helpers/ppsspp-runtime-patch.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const base = join(root, 'public/ppsspp/v0dbfaca')
const source = join(base, 'v35')
const target = join(base, 'v36')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const sri = bytes => 'sha256-' + createHash('sha256').update(bytes).digest('base64')
const read = path => readFileSync(path, 'utf8')
const requireOnce = (text, pattern, replacement) => {
  if (text.split(pattern).length !== 2) throw new Error('无法唯一定位 ' + pattern.slice(0, 80))
  return text.replace(pattern, () => replacement)
}
if (existsSync(target)) throw new Error('v36 已存在，不能覆盖已发布的实体目录')
const manifest = JSON.parse(read(join(source, 'runtime.json')))
if (manifest.runtimeGeneration !== 'v35' || manifest.coreAssetGeneration !== 'v35') throw new Error('v35 基线不匹配')
for (const [name, expected] of Object.entries(manifest.artifacts)) {
  const bytes = readFileSync(join(source, name))
  if (bytes.length !== expected.bytes || hash(bytes) !== expected.sha256) throw new Error('基线校验失败 ' + name)
}
const temp = mkdtempSync(join(base, '.v36-stream-'))
const out = join(temp, 'v36')
try {
  cpSync(source, out, { recursive: true })
  const scriptPath = join(out, 'PPSSPPSDL.js')
  const script = replacePspRangeReadAhead(read(scriptPath), read(join(root, 'vendor/ppsspp/range-read-ahead.js')))
  writeFileSync(scriptPath, script)
  writeFileSync(join(out, 'range-prefetch-worker.js'), readFileSync(join(root, 'vendor/ppsspp/range-prefetch-worker.js')))
  const hostPath = join(out, 'host.js')
  const oldHost = read(hostPath)
  const oldScriptSri = "script.integrity = '" + sri(readFileSync(join(source, 'PPSSPPSDL.js'))) + "'"
  let host = requireOnce(oldHost, oldScriptSri, "script.integrity = '" + sri(Buffer.from(script)) + "'")
  host = requireOnce(host,
    "window.__8bitgoPspRangeBrokerWorker = new Worker(new URL('range-prefetch-worker.js', location.href))",
    `window.__8bitgoPspRangeBrokerWorker = new Worker(new URL('range-prefetch-worker.js', location.href))
        window.__8bitgoPspRangeBrokerWorker.onmessage = ({ data }) => {
          if (data?.type === 'stats') window.__8bitgoPspRangeBrokerStats = data.stats
        }`)
  host = requireOnce(host, "window.__ppssppPerformance = (sample) => {",
    `window.__ppssppPerformance = (sample) => {
      // 代理在独立线程统计跨 pthread 的读取，采样请求不会阻塞游戏。
      window.__8bitgoPspRangeBrokerWorker?.postMessage({ type: 'stats' })`)
  host = requireOnce(host, 'sample: { ...sample, range, profile:',
    'sample: { ...sample, range, broker: window.__8bitgoPspRangeBrokerStats || null, profile:')
  writeFileSync(hostPath, host)
  const indexPath = join(out, 'index.html')
  const index = requireOnce(read(indexPath), 'integrity="' + sri(Buffer.from(oldHost)) + '"',
    'integrity="' + sri(Buffer.from(host)) + '"')
  writeFileSync(indexPath, index)
  const sourcePath = join(out, 'SOURCE.txt')
  writeFileSync(sourcePath, read(sourcePath).trimEnd() + '\n\nv36 adds a bounded shared Range cache, demand priority and validated partial-response continuation.\n')
  manifest.runtimeGeneration = 'v36'
  manifest.coreAssetGeneration = 'v36'
  manifest.rangeReadAheadProfile = 'shared-bounded-cache-demand-priority-resume-v1'
  manifest.rangeBrokerCacheBytes = 32 * 1024 * 1024
  manifest.rangeBrokerMaxActive = 4
  // Wasm 的预压缩副本由构建时按内容生成，不作为运行时必需的已提交产物。
  delete manifest.artifacts['PPSSPPSDL.wasm.br']
  for (const name of readdirSync(out)) {
    const path = join(out, name)
    if (!statSync(path).isFile() || name === 'runtime.json' || name === 'PPSSPPSDL.wasm.br' || name.endsWith('.br.json')) continue
    const bytes = readFileSync(path)
    manifest.artifacts[name] = { bytes: bytes.length, sha256: hash(bytes) }
  }
  writeFileSync(join(out, 'runtime.json'), JSON.stringify(manifest, null, 2) + '\n')
  renameSync(out, target)
} finally {
  rmSync(temp, { recursive: true, force: true })
}
console.log('✓ PPSSPP v36 已生成')
