#!/usr/bin/env node
// 从已校验的 v44 生成 v45：桥接收父页面给的 PSP 系统语言。核心、资源包与读盘代理逐字节不变。
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const base = join(fileURLToPath(new URL('..', import.meta.url)), 'public/ppsspp/v0dbfaca')
const source = join(base, 'v44')
const target = join(base, 'v45')
const read = path => readFileSync(path, 'utf8')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const sri = text => 'sha256-' + createHash('sha256').update(text).digest('base64')
const once = (text, from, to) => {
  if (text.split(from).length !== 2) throw new Error('补丁锚点不唯一：' + from.slice(0, 60))
  return text.replace(from, () => to)
}
if (existsSync(target)) throw new Error('不能覆盖已发布目录')
const manifest = JSON.parse(read(join(source, 'runtime.json')))
if (manifest.runtimeGeneration !== 'v44' || manifest.coreAssetGeneration !== 'v44') throw new Error('基线版本不匹配')
for (const [name, expected] of Object.entries(manifest.artifacts)) {
  const bytes = readFileSync(join(source, name))
  if (bytes.length !== expected.bytes || hash(bytes) !== expected.sha256) throw new Error('基线校验失败 ' + name)
}
const temp = mkdtempSync(join(base, '.v45-build-'))
const out = join(temp, 'v45')
try {
  cpSync(source, out, { recursive: true })
  const oldHost = read(join(out, 'host.js'))
  let host = once(oldHost, '  const performanceConfig = (profile, streaming) => `', `  /** PSP 固件语言编号 0～11；其它值一律交回 PPSSPP 按浏览器语言自动选（-1） */
  const systemLanguage = (value) => Number.isInteger(value) && value >= 0 && value <= 11 ? value : -1

  const performanceConfig = (profile, streaming, language) => \``)
  // 每局都写：PPSSPP 会把合并后的值存进全局配置，不写的话上一款游戏的语言会留给下一款
  host = once(host, '\n[Graphics]\n# PSP 原生分辨率', '\n[SystemParam]\nGameLanguage = ${systemLanguage(language)}\n\n[Graphics]\n# PSP 原生分辨率')
  host = once(host, 'const start = async ({ requestId, file, remote, stateId }) => {', 'const start = async ({ requestId, file, remote, stateId, language }) => {')
  host = once(host, 'performanceConfig(profile, !isLocal)', 'performanceConfig(profile, !isLocal, language)')
  host = once(host, 'file: message.file, stateId: message.stateId })', 'file: message.file, stateId: message.stateId, language: message.language })')
  host = once(host, 'remote: message.remote, stateId: message.stateId })', 'remote: message.remote, stateId: message.stateId, language: message.language })')
  writeFileSync(join(out, 'host.js'), host)
  const indexPath = join(out, 'index.html')
  writeFileSync(indexPath, once(read(indexPath), sri(oldHost), sri(host)))
  const sourcePath = join(out, 'SOURCE.txt')
  writeFileSync(sourcePath, read(sourcePath).trimEnd() + '\n\nv45 lets the page choose the PSP system language; core files are identical to v44.\n')
  manifest.runtimeGeneration = 'v45'
  manifest.coreAssetGeneration = 'v45'
  manifest.systemLanguageProfile = 'rom-language-v1'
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
