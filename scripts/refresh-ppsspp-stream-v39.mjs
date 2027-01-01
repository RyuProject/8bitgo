#!/usr/bin/env node
// 从已校验的 v38 生成独立目录，避免浏览器混用新旧读盘桥。
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const base = join(root, 'public/ppsspp/v0dbfaca')
const source = join(base, 'v38')
const target = join(base, 'v39')
const read = path => readFileSync(path, 'utf8')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
if (existsSync(target)) throw new Error('不能覆盖已发布目录')
const manifest = JSON.parse(read(join(source, 'runtime.json')))
if (manifest.runtimeGeneration !== 'v38' || manifest.coreAssetGeneration !== 'v38') throw new Error('基线版本不匹配')
for (const [name, expected] of Object.entries(manifest.artifacts)) {
  const bytes = readFileSync(join(source, name))
  if (bytes.length !== expected.bytes || hash(bytes) !== expected.sha256) throw new Error('基线校验失败 ' + name)
}
const temp = mkdtempSync(join(base, '.v39-stream-'))
const out = join(temp, 'v39')
try {
  cpSync(source, out, { recursive: true })
  // 只换读盘代理；核心胶水、桥与它们的 SRI 保持 v38 原样。
  writeFileSync(join(out, 'range-prefetch-worker.js'), readFileSync(join(root, 'vendor/ppsspp/range-prefetch-worker.js')))
  const sourcePath = join(out, 'SOURCE.txt')
  writeFileSync(sourcePath, read(sourcePath).trimEnd() + '\n\nv39 lets the broker hedge across every route and remember routes that lost.\n')
  manifest.runtimeGeneration = 'v39'
  manifest.coreAssetGeneration = 'v39'
  manifest.rangeReadAheadProfile = 'shared-bounded-multi-route-hedged-v4'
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
