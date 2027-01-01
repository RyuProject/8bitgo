#!/usr/bin/env node
/**
 * 把石器时代的素材包从固定的 Pages 部署同步到 R2。**在香港生产机上跑**（大陆下载 Pages 只有几 KB/s），
 * 只依赖 Node 和那台机器上已有的 rclone remote；不需要新凭据。
 *
 * 默认只下载并核对；加 --upload 才写 R2。可重复运行：已核对过的文件直接跳过。
 * 先传全部素材包，最后传 packs.json。--immutable：桶里已有的对象若内容不同就报错，绝不覆盖；脚本也从不删除。
 *
 *   node sync-r2.mjs --dir /var/lib/8bitgo-data/stoneage-sync [--upload]
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? '' : process.argv[i + 1] }
const release = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'release.json'), 'utf8'))
const dir = arg('dir') && resolve(arg('dir'))
const remote = arg('remote') || 'r2-8bitgo:8bitgo/web/stoneage'
if (!dir) { console.error('用法：node sync-r2.mjs --dir <临时目录> [--upload]'); process.exit(2) }

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const matches = (bytes, item) => bytes.length === item.bytes && sha(bytes).startsWith(item.sha256)

async function download(path, item) {
  const file = join(dir, item.key)
  if (existsSync(file) && matches(readFileSync(file), item)) return
  let last
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      // 没缓存过的文件首字节要等约 50 秒，不能用短超时。
      const response = await fetch(release.fallback + path, { signal: AbortSignal.timeout(240_000) })
      const bytes = Buffer.from(await response.arrayBuffer())
      if (!response.ok || !matches(bytes, item)) throw new Error(`HTTP ${response.status}，${bytes.length}/${item.bytes} 字节或摘要不符`)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(`${file}.part`, bytes)
      renameSync(`${file}.part`, file)
      return
    } catch (error) {
      last = error
      await new Promise((done) => setTimeout(done, 2000 * (attempt + 1)))
    }
  }
  throw new Error(`${path}: ${last?.message}`)
}

const index = release.assets['packs/packs.json']
const indexDir = `${index.sha256.slice(0, 16)}/packs`
await download('packs/packs.json', { ...index, key: `${indexDir}/packs.json` })
const packs = Object.values(JSON.parse(readFileSync(join(dir, indexDir, 'packs.json'), 'utf8')).packs)
for (const pack of packs) {
  if (!new RegExp(`^[A-Za-z0-9._-]+-${pack.sha256}\\.pck$`).test(pack.file)) throw new Error(`清单里的文件名不合规：${pack.file}`)
}

const queue = [...packs]
const failed = []
let finished = 0
await Promise.all(Array.from({ length: 12 }, async () => {
  for (let pack; (pack = queue.shift());) {
    try { await download(`packs/${pack.file}`, { ...pack, key: `packs/${pack.file}` }) } catch (error) { failed.push(error.message) }
    if (++finished % 200 === 0) console.log(`${finished}/${packs.length}，失败 ${failed.length}`)
  }
}))
if (failed.length) {
  console.error(`${failed.length} 个文件没下全，重跑会续传：\n${failed.slice(0, 20).join('\n')}`)
  process.exit(1)
}
console.log(`${packs.length} 个素材包已全部核对（${(packs.reduce((total, pack) => total + pack.bytes, 0) / 1e6).toFixed(0)} MB）`)
if (!process.argv.includes('--upload')) {
  console.log('没有加 --upload，未写 R2。')
  process.exit(0)
}

const rclone = (...args) => execFileSync('rclone', args, { stdio: 'inherit' })
const copy = (sub, type) => rclone('copy', join(dir, sub), `${remote}/${sub}`, '--immutable', '--checksum', '--transfers', '12', '--exclude', '*.part',
  '--header-upload', `Content-Type: ${type}`, '--header-upload', 'Cache-Control: public, max-age=31536000, immutable')
copy('packs', 'application/octet-stream')
rclone('check', join(dir, 'packs'), `${remote}/packs`, '--one-way', '--exclude', '*.part')
copy(indexDir, 'application/json')
console.log('R2 已写入并核对。')
