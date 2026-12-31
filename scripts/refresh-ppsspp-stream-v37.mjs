#!/usr/bin/env node
// 从已校验的 v36 生成独立目录，避免浏览器混用新旧读盘桥。
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { replacePspRangeReadAhead } from './helpers/ppsspp-runtime-patch.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const base = join(root, 'public/ppsspp/v0dbfaca')
const source = join(base, 'v36')
const target = join(base, 'v37')
const read = path => readFileSync(path, 'utf8')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const sri = bytes => 'sha256-' + createHash('sha256').update(bytes).digest('base64')
const once = (text, old, replacement) => {
  if (text.split(old).length !== 2) throw new Error('无法唯一定位 ' + old.slice(0, 80))
  return text.replace(old, () => replacement)
}
if (existsSync(target)) throw new Error('不能覆盖已发布目录')
const manifest = JSON.parse(read(join(source, 'runtime.json')))
if (manifest.runtimeGeneration !== 'v36' || manifest.coreAssetGeneration !== 'v36') throw new Error('基线版本不匹配')
for (const [name, expected] of Object.entries(manifest.artifacts)) {
  const bytes = readFileSync(join(source, name))
  if (bytes.length !== expected.bytes || hash(bytes) !== expected.sha256) throw new Error('基线校验失败 ' + name)
}
const temp = mkdtempSync(join(base, '.v37-stream-'))
const out = join(temp, 'v37')
try {
  cpSync(source, out, { recursive: true })
  const scriptPath = join(out, 'PPSSPPSDL.js')
  const oldScript = read(scriptPath)
  const script = replacePspRangeReadAhead(oldScript, read(join(root, 'vendor/ppsspp/range-read-ahead.js')))
  writeFileSync(scriptPath, script)
  writeFileSync(join(out, 'range-prefetch-worker.js'), readFileSync(join(root, 'vendor/ppsspp/range-prefetch-worker.js')))
  const hostPath = join(out, 'host.js')
  const oldHost = read(hostPath)
  const host = once(oldHost, "script.integrity = '" + sri(Buffer.from(oldScript)) + "'", "script.integrity = '" + sri(Buffer.from(script)) + "'")
  writeFileSync(hostPath, host)
  const indexPath = join(out, 'index.html')
  writeFileSync(indexPath, once(read(indexPath), 'integrity="' + sri(Buffer.from(oldHost)) + '"', 'integrity="' + sri(Buffer.from(host)) + '"'))
  const sourcePath = join(out, 'SOURCE.txt')
  writeFileSync(sourcePath, read(sourcePath).trimEnd() + '\n\nv37 prioritizes demand over speculative reads and retains nearby interleaved read windows.\n')
  manifest.runtimeGeneration = 'v37'
  manifest.coreAssetGeneration = 'v37'
  manifest.rangeReadAheadProfile = 'shared-bounded-demand-preemption-v2'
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
