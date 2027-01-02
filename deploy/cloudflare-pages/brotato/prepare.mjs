/**
 * 从固定的旧部署重建《土豆兄弟》Pages 目录：取文件 → 按 Pages 记录的哈希逐个核对 → 打补丁 → 放入 Worker。
 * 用法：node deploy/cloudflare-pages/brotato/prepare.mjs <输出目录> [--keep-bridges]（目录里已有且哈希正确的文件不重下）
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '../../..')
const { hash } = createRequire(join(repo, 'package.json'))('blake3-wasm')
const { base, files, pckBytes } = JSON.parse(readFileSync(join(here, 'upstream.json'), 'utf8'))
if (!process.argv[2]) {
  console.error('用法：node deploy/cloudflare-pages/brotato/prepare.mjs <输出目录> [--keep-bridges]')
  process.exit(2)
}
const out = resolve(process.argv[2])
const source = join(out, 'upstream')
const site = join(out, 'site')

// 与 wrangler pages deploy 相同的算法：blake3(base64(内容) + 扩展名) 前 32 位。
const pagesHash = (bytes, name) => hash(bytes.toString('base64') + extname(name).slice(1)).toString('hex').slice(0, 32)

async function obtain(name) {
  const path = join(source, name)
  if (!existsSync(path) || pagesHash(readFileSync(path), name) !== files[name]) {
    const response = await fetch(base + (name === '/index.html' ? '/' : name), { signal: AbortSignal.timeout(300_000) })
    const bytes = Buffer.from(await response.arrayBuffer())
    if (!response.ok || pagesHash(bytes, name) !== files[name]) throw new Error(`${name} 与原部署的哈希不一致`)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, bytes)
  }
  mkdirSync(dirname(join(site, name)), { recursive: true })
  copyFileSync(path, join(site, name))
}

const queue = Object.keys(files)
await Promise.all(Array.from({ length: 6 }, async () => {
  while (queue.length) await obtain(queue.shift())
}))
const total = Object.keys(files).filter((name) => name.startsWith('/pck-chunks/'))
  .reduce((sum, name) => sum + readFileSync(join(site, name)).length, 0)
if (total !== pckBytes) throw new Error(`资源包切片合计 ${total} 字节，应为 ${pckBytes}`)

const patched = spawnSync(process.execPath, [join(repo, 'scripts/patch-brotato-pages.mjs'), site, ...process.argv.slice(3)], { stdio: 'inherit' })
if (patched.status !== 0) process.exit(patched.status ?? 1)
for (const name of ['_worker.js', '_routes.json']) copyFileSync(join(here, name), join(site, name))
console.log(`Brotato Pages 目录已就绪：${site}`)
