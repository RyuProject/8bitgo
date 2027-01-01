#!/usr/bin/env node
/**
 * 由线上那次 Pages 部署生成「外壳版」石器时代页面（只写本地，不发布）。
 *
 * 客户端源码不在本仓库，所以和 terraria / celeste 一样对构建产物打补丁：输入是固定的部署地址，
 * 每个文件核对 SHA-256，每处替换必须恰好命中一次。上游出新构建时更新 release.json 再跑。
 * 外壳不再带 packs/、pck 和 wasm：它们从 R2 镜像取，兜底取 release.json 里那次旧部署（别删掉那次部署）。
 *
 *   node deploy/cloudflare-pages/stone-age/prepare.mjs [--src <已下载的部署目录>] [--out <目录>]
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? '' : process.argv[i + 1] }
const release = JSON.parse(readFileSync(join(here, 'release.json'), 'utf8'))
const src = arg('src') && resolve(arg('src'))
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')

async function fetchBytes(name) {
  // Pages 把 *.html 308 到不带后缀的地址。
  const path = name === 'index.html' ? '' : name.replace(/\.html$/, '')
  const response = await fetch(release.fallback + path, { signal: AbortSignal.timeout(120_000) })
  if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`)
  return Buffer.from(await response.arrayBuffer())
}
async function load(name, expected) {
  const local = src && join(src, name)
  const bytes = local && existsSync(local) ? readFileSync(local) : await fetchBytes(name)
  if (sha(bytes) !== expected) throw new Error(`${name} 的 SHA-256 与 release.json 不符：上游换过构建，先核对再更新`)
  return bytes
}
function replaceOnce(text, from, to, label) {
  if (text.split(from).length !== 2) throw new Error(`补丁点「${label}」应恰好命中一次`)
  return text.replace(from, () => to)
}

const files = Object.fromEntries(await Promise.all(
  Object.entries(release.shell).map(async ([name, hash]) => [name, await load(name, hash)]),
))

const mirror = replaceOnce(readFileSync(join(here, 'asset_mirror.js'), 'utf8'), '/*__MANIFEST__*/null/*__END__*/',
  JSON.stringify({ hosts: release.hosts, mirrors: release.mirrors, fallback: release.fallback, files: release.assets }), '清单')
new Function(mirror) // 语法错误会让整页起不来，写盘前先解析一遍

let html = files['index.html'].toString('utf8')
// 必须排在 pack_store.js 和 gzip 包装之前；带内容哈希，避免旧缓存。
html = replaceOnce(html, '<script src="server_address.js"></script>',
  `<script src="asset_mirror.js?v=${sha(mirror).slice(0, 12)}"></script><script src="server_address.js"></script>`, '线路脚本')
// 放在 <head> 最前面，赶在下载引擎之前换域名。
const redirect = readFileSync(join(here, 'host_redirect.js'), 'utf8').trim()
new Function(redirect)
html = replaceOnce(html, '<head>', `<head>\n<script>${redirect}</script>`, '域名跳转')
// 按流规范，clone 出来的分支要等另一支也结束才算取消完成；await 它可能让页面卡在下载引擎这一步。
html = replaceOnce(html, 'await probe.cancel();', 'probe.cancel().catch(() => {});', 'gzip 探测')
files['index.html'] = Buffer.from(html)
files['asset_mirror.js'] = Buffer.from(mirror)

const out = resolve(arg('out') || join(here, '../../../.cloudflare-pages/stone-age', sha(Object.values(files).map(sha).join()).slice(0, 12)))
for (const [name, bytes] of Object.entries(files)) {
  mkdirSync(dirname(join(out, name)), { recursive: true })
  writeFileSync(join(out, name), bytes)
}
const size = Object.values(files).reduce((total, bytes) => total + bytes.length, 0)
console.log(`外壳已生成：${out}（${Object.keys(files).length} 个文件，${(size / 1024).toFixed(0)} KB）。尚未发布。`)
