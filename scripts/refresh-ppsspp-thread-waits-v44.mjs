#!/usr/bin/env node
/**
 * 用重新编译的核心（scripts/build-ppsspp.mjs --output <目录>）生成 v44：加载模块和字体只让发起的线程等，
 * 后台下载卡住时不再堵住正式读盘。资源包与 v43 逐字节相同；站内多年积累的胶水补丁经三方合并搬到新胶水上，有冲突就失败。
 */
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mergePpssppGlue } from './helpers/merge-ppsspp-glue.mjs'
import { installSimdTrampolines, removeSimdTrampolines } from './helpers/ppsspp-simd-trampoline.mjs'
import { installPspRangeReadAhead } from './helpers/ppsspp-runtime-patch.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const base = join(root, 'public/ppsspp/v0dbfaca')
const source = join(base, 'v43')
const target = join(base, 'v44')
const buildAt = process.argv.indexOf('--build')
const build = resolve(buildAt > 0 ? process.argv[buildAt + 1] : join(root, '.ppsspp-build'))
const read = path => readFileSync(path, 'utf8')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const sri = text => 'sha256-' + createHash('sha256').update(text).digest('base64')
const once = (text, from, to) => {
  if (text.split(from).length !== 2) throw new Error('补丁锚点不唯一：' + from.slice(0, 60))
  return text.replace(from, () => to)
}
if (existsSync(target)) throw new Error('不能覆盖已发布目录')
const manifest = JSON.parse(read(join(source, 'runtime.json')))
if (manifest.runtimeGeneration !== 'v43' || manifest.coreAssetGeneration !== 'v43') throw new Error('基线版本不匹配')
for (const [name, expected] of Object.entries(manifest.artifacts)) {
  const bytes = readFileSync(join(source, name))
  if (bytes.length !== expected.bytes || hash(bytes) !== expected.sha256) throw new Error('基线校验失败 ' + name)
}
// 资源没变才能沿用 v43 的拆包；v41 是拆包前的整包。
if (hash(readFileSync(join(build, 'PPSSPPSDL.data'))) !== hash(readFileSync(join(base, 'v41/PPSSPPSDL.data')))) throw new Error('重编后的资源包与线上不同，需要重新拆包')

const temp = mkdtempSync(join(base, '.v44-build-'))
const out = join(temp, 'v44')
try {
  cpSync(source, out, { recursive: true })
  const oldScript = read(join(out, 'PPSSPPSDL.js'))
  // v42 是最后一版用 v12 核心的胶水，站内补丁都在里面；v43 的胶水里嵌着 v43 核心的地址，不能当基线。
  const merged = mergePpssppGlue({ base: read(join(base, 'v12/PPSSPPSDL.js')), ours: removeSimdTrampolines(read(join(base, 'v42/PPSSPPSDL.js'))), theirs: read(join(build, 'PPSSPPSDL.unpatched.js')) })
  // 合并时剥掉了读盘层，这里按正式流程重新注入。
  const wasm = readFileSync(join(build, 'PPSSPPSDL.wasm'))
  const { glue, entries } = installSimdTrampolines(merged, wasm)
  console.log('v128 跳板', entries.map(entry => entry.field + ':' + entry.glueName).join(' '))
  const script = installPspRangeReadAhead(glue,
    read(join(root, 'vendor/ppsspp/range-read-ahead.js')))
  writeFileSync(join(out, 'PPSSPPSDL.js'), script)

  await WebAssembly.compile(wasm)
  writeFileSync(join(out, 'PPSSPPSDL.wasm'), wasm)
  console.log('PPSSPPSDL.wasm', wasm.length)
  const blocks = []
  for (let at = 0; at < wasm.length; at += manifest.blockBytes) blocks.push(hash(wasm.subarray(at, at + manifest.blockBytes)))
  const integrity = { ...manifest.integrityBlocks, 'PPSSPPSDL.wasm': { bytes: wasm.length, blockBytes: manifest.blockBytes, blocks } }
  manifest.integrityBlocks = integrity

  const oldWorker = read(join(out, 'range-prefetch-worker.js'))
  const worker = read(join(root, 'vendor/ppsspp/range-prefetch-worker.js'))
  writeFileSync(join(out, 'range-prefetch-worker.js'), worker)

  const oldHost = read(join(out, 'host.js'))
  let host = once(oldHost, /const CORE_INTEGRITY = Object\.freeze\((.*)\)\n/.exec(oldHost)[1], JSON.stringify(integrity))
  host = once(host, hash(oldScript), hash(script))
  host = once(host, sri(oldScript), sri(script))
  host = once(host, hash(oldWorker), hash(worker))
  writeFileSync(join(out, 'host.js'), host)
  const indexPath = join(out, 'index.html')
  writeFileSync(indexPath, once(read(indexPath), sri(oldHost), sri(host)))
  const sourcePath = join(out, 'SOURCE.txt')
  writeFileSync(sourcePath, read(sourcePath).trimEnd() + '\n\nv44 updates patch 0011: loading modules and fonts only puts the calling thread to sleep.\n')
  manifest.runtimeGeneration = 'v44'
  manifest.coreAssetGeneration = 'v44'
  manifest.rangeLoaderRevision = 6
  manifest.discReadProfile = 'small-pieces-prefetch-outside-lock-v2'
  manifest.artifacts = {}
  for (const name of readdirSync(out)) {
    const path = join(out, name)
    if (!statSync(path).isFile() || name === 'runtime.json' || name === 'PPSSPPSDL.wasm.br' || name.endsWith('.br.json')) continue
    const bytes = readFileSync(path)
    manifest.artifacts[name] = { bytes: bytes.length, sha256: hash(bytes) }
  }
  writeFileSync(join(out, 'runtime.json'), JSON.stringify(manifest, null, 2) + '\n')
  renameSync(out, target)
} finally { rmSync(temp, { recursive: true, force: true }) }
