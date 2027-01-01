#!/usr/bin/env node
// 从已校验的 v40 生成独立目录，避免浏览器混用新旧读盘桥。
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const base = join(root, 'public/ppsspp/v0dbfaca')
const source = join(base, 'v40')
const target = join(base, 'v41')
const read = path => readFileSync(path, 'utf8')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const sri = text => 'sha256-' + createHash('sha256').update(text).digest('base64')
const once = (text, from, to) => {
  if (text.split(from).length !== 2) throw new Error('补丁锚点不唯一：' + from.slice(0, 60))
  return text.replace(from, () => to)
}
if (existsSync(target)) throw new Error('不能覆盖已发布目录')
const manifest = JSON.parse(read(join(source, 'runtime.json')))
if (manifest.runtimeGeneration !== 'v40' || manifest.coreAssetGeneration !== 'v40') throw new Error('基线版本不匹配')
for (const [name, expected] of Object.entries(manifest.artifacts)) {
  const bytes = readFileSync(join(source, name))
  if (bytes.length !== expected.bytes || hash(bytes) !== expected.sha256) throw new Error('基线校验失败 ' + name)
}
const temp = mkdtempSync(join(base, '.v41-stream-'))
const out = join(temp, 'v41')
try {
  cpSync(source, out, { recursive: true })
  // 核心胶水、Wasm / data 与 v40 逐字节相同；只换读盘代理和桥里交给它的配置。
  const oldWorker = readFileSync(join(out, 'range-prefetch-worker.js'))
  const worker = readFileSync(join(root, 'vendor/ppsspp/range-prefetch-worker.js'))
  writeFileSync(join(out, 'range-prefetch-worker.js'), worker)
  const oldHost = read(join(out, 'host.js'))
  let host = once(oldHost, hash(oldWorker), hash(worker))
  host = once(host, "          cacheBytes: (profile.id === 'high-end' ? 96 : 32) * 1024 * 1024,\n", `          cacheBytes: (profile.id === 'high-end' ? 96 : 32) * 1024 * 1024,
          total: remote.size,
          // 读过的盘块留在本浏览器；代理另按剩余配额收紧，写不进去只是不缓存。
          localBytes: ({ 'high-end': 1024, balanced: 768 }[profile.id] || 256) * 1024 * 1024,
          hot: hotBlocksToSend(remote.hot, profile),
`)
  host = once(host, '  const MOBILE_TOUCH_CONFIG = ', `  /**
   * 热点块都是游戏马上要读的，慢网反而最需要提前取，所以看的是流量成本而不是网速：
   * 省流量 / 2G 不提前取；手机除非明确在 Wi-Fi 上，只取开局必读的几块；其余给完整清单。
   */
  const hotBlocksToSend = (hot, profile) => {
    const connection = navigator.connection
    if (!hot || connection?.saveData === true || /2g$/.test(String(connection?.effectiveType || ''))) return null
    const phone = profile.id === 'mobile' || (profile.id === 'qq-compat' && /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent))
    return phone && connection?.type !== 'wifi' ? { ...hot, blocks: hot.blocks.slice(0, hot.boot) } : hot
  }

  const MOBILE_TOUCH_CONFIG = `)
  writeFileSync(join(out, 'host.js'), host)
  const indexPath = join(out, 'index.html')
  writeFileSync(indexPath, once(read(indexPath), sri(oldHost), sri(host)))
  const sourcePath = join(out, 'SOURCE.txt')
  writeFileSync(sourcePath, read(sourcePath).trimEnd() + '\n\nv41 adds recorded hot blocks and a persistent local block cache to the range broker.\n')
  manifest.runtimeGeneration = 'v41'
  manifest.coreAssetGeneration = 'v41'
  manifest.rangeHotBlockProfile = 'recorded-pausable-v1'
  manifest.rangeLocalCacheProfile = 'cache-api-sha256-v1'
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
