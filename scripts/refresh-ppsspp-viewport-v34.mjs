#!/usr/bin/env node
/** 从已校验的 v33 生成 v34：Safari 丢失 WebGL context 时保护空 viewport 返回值。 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { guardPspViewportQuery } from './helpers/ppsspp-runtime-patch.mjs'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const base = resolve(root, 'public/ppsspp/v0dbfaca')
const sourceDir = resolve(base, 'v33')
const targetDir = resolve(base, 'v34')
const temporary = resolve(base, '.v34-viewport-build')
const working = resolve(temporary, 'v34')
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const sri = (bytes) => `sha256-${createHash('sha256').update(bytes).digest('base64')}`
const fail = (message) => { console.error(`✖ PPSSPP v34 生成失败：${message}`); process.exit(1) }

function copyDir(from, to) {
  mkdirSync(to, { recursive: true })
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = resolve(from, entry.name)
    const target = resolve(to, entry.name)
    if (entry.isDirectory()) copyDir(source, target)
    else if (entry.isFile()) writeFileSync(target, readFileSync(source))
    else fail(`运行时目录含不支持的文件类型：${source}`)
  }
}

if (!existsSync(sourceDir)) fail('缺少经过发布检查的 v33 PPSSPP 基线')
if (existsSync(targetDir)) fail('v34 已存在；不可覆盖不可变运行时')
if (existsSync(temporary)) fail('发现未完成的 v34 暂存目录；请先检查它，脚本不会清理开发者文件')

const baseline = JSON.parse(readFileSync(resolve(sourceDir, 'runtime.json'), 'utf8'))
if (baseline.runtimeGeneration !== 'v33' || baseline.coreAssetGeneration !== 'v33') fail('v33 清单的运行时代次不匹配')
for (const [name, expected] of Object.entries(baseline.artifacts || {})) {
  const path = resolve(sourceDir, name)
  // 历史清单残留一条已不再发布的 wasm.br 记录；WASM 实际一直以明文传输。
  if (name === 'PPSSPPSDL.wasm.br' && !existsSync(path)) continue
  if (!existsSync(path) || hash(readFileSync(path)) !== expected.sha256) fail(`v33 ${name} 与 runtime.json 哈希不符`)
}

mkdirSync(temporary)
copyDir(sourceDir, working)
try {
  const scriptPath = resolve(working, 'PPSSPPSDL.js')
  const patched = guardPspViewportQuery(readFileSync(scriptPath, 'utf8'))
  writeFileSync(scriptPath, patched)

  const hostPath = resolve(working, 'host.js')
  const hostPattern = /script\.integrity = 'sha256-[^']+'/g
  let host = readFileSync(hostPath, 'utf8')
  if ((host.match(hostPattern) || []).length !== 1) fail('v33 host.js 的 PPSSPP 核心 SRI 锚点不唯一')
  host = host.replace(hostPattern, `script.integrity = '${sri(Buffer.from(patched))}'`)
  writeFileSync(hostPath, host)

  const indexPath = resolve(working, 'index.html')
  let indexHtml = readFileSync(indexPath, 'utf8')
  const hostTag = /<script src="host\.js" integrity="sha256-[^"]+" crossorigin="anonymous"><\/script>/g
  if ((indexHtml.match(hostTag) || []).length !== 1) fail('v33 index.html 的 host.js SRI 锚点不唯一')
  indexHtml = indexHtml.replace(hostTag, `<script src="host.js" integrity="${sri(Buffer.from(host))}" crossorigin="anonymous"></script>`)
  writeFileSync(indexPath, indexHtml)

  const manifestPath = resolve(working, 'runtime.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  manifest.runtimeGeneration = 'v34'
  manifest.coreAssetGeneration = 'v34'
  manifest.webglViewportNullGuard = 'null-safe-view-query-v1'
  for (const [name, artifact] of Object.entries(manifest.artifacts || {})) {
    if (name === 'PPSSPPSDL.wasm.br' && !existsSync(resolve(working, name))) {
      delete manifest.artifacts[name]
      continue
    }
    const bytes = readFileSync(resolve(working, name))
    artifact.bytes = bytes.byteLength
    artifact.sha256 = hash(bytes)
  }
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)

  const sourcePath = resolve(working, 'SOURCE.txt')
  const sourceText = readFileSync(sourcePath, 'utf8').trimEnd()
  writeFileSync(sourcePath, `${sourceText}\nv34 adds a null-safe WebGL VIEWPORT query. A lost/restored context may return null from getParameter(VIEWPORT); the canvas resize check now skips that optional comparison instead of aborting the runtime.\n`)
  renameSync(working, targetDir)
  rmdirSync(temporary)
} catch (error) {
  fail(`无法生成 v34：${error instanceof Error ? error.message : String(error)}`)
}

console.log(`✓ PPSSPP v34 已生成：${targetDir}`)
