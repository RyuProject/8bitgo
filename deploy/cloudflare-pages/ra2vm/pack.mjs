#!/usr/bin/env node
/**
 * 把红警 2 的游戏文件重排成「按需分块」：node pack.mjs --src <游戏目录> --out <输出目录>
 *
 * 旧包是一个 282MB 的固实 7z：必须整份下完才能解，而且一半是这个页面用不到的《尤里的复仇》。
 * 现在只取红警 2 会读的文件，排成三段，按顺序下载：
 *   1. 开局段：程序、小文件，加上进主菜单前真正读到的那些页（hot-pages.json 的 menu）——到齐就进游戏；
 *   2. 开战段：接着会读到的页（battle），玩家点菜单的时候下；
 *   3. 全量段：所有大文件的完整内容，后台补齐并写入本地缓存。
 * 首尾相接后按 4MB 切块，每块单独 Brotli。R2 对象带 Content-Encoding: br，由浏览器网络层解压，
 * 所以下载、解压、校验同时进行。所有文件按 64KB 对齐，一页不会跨两块。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cpus } from 'node:os'
import { constants as z, brotliCompress, brotliDecompressSync } from 'node:zlib'
import { promisify } from 'node:util'

const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? '' : process.argv[i + 1] }
const src = resolve(arg('src')), out = resolve(arg('out'))
const hot = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'hot-pages.json'), 'utf8'))
const CHUNK = 4 * 1024 * 1024, PAGE = hot.page
const SMALL = ['game.exe', 'ra2.exe', 'binkw32.dll', 'blowfish.dll', 'ra2.lcf', 'conquer.dat', 'ra2.ini', 'ra2.csf',
  'expand01.mix', 'ecache01.mix', 'movies01.mix', 'movies02.mix']
/** 这四个由游戏按页读取（prepare.mjs 的 sparseFilePrefixes 要和这里一致）。 */
const SPARSE = ['ra2.mix', 'multi.mix', 'language.mix', 'theme.mix']
const LARGE = ['ra2.mix', 'language.mix', 'multi.mix', 'maps01.mix', 'maps02.mix', 'theme.mix']

const all = new Map()
const walk = (dir) => { for (const name of readdirSync(dir)) { const p = join(dir, name); statSync(p).isDirectory() ? walk(p) : all.set(relative(src, p).toLowerCase(), p) } }
walk(src)
const taunts = [...all.keys()].filter((n) => /^taunts\/tau[a-z]{2}\d{2}\.wav$/.test(n)).sort()
for (const name of [...SMALL, ...LARGE]) if (!all.has(name)) throw new Error(`游戏目录里缺少 ${name}`)
const data = new Map([...SMALL, ...LARGE, ...taunts].map((name) => [name, readFileSync(all.get(name))]))

const files = [], runs = [], chunks = []
let parts = [], at = 0
const add = (bytes) => { parts.push(bytes); at += bytes.length; const pad = (PAGE - at % PAGE) % PAGE; if (pad) { parts.push(Buffer.alloc(pad)); at += pad } }
const addFile = (name) => { files.push([name, at, data.get(name).length]); add(data.get(name)) }
const addPages = (list) => { for (const [name, first, count] of list) { if (!SPARSE.includes(name)) throw new Error(`${name} 不是按页读取的文件`); runs.push([name, first, count, at]); for (let i = first; i < first + count; i++) add(data.get(name).subarray(i * PAGE, (i + 1) * PAGE)) } }
/** 每段从新的一块开始，前一段不会被后一段拖住。 */
const flush = () => {
  const body = Buffer.concat(parts)
  for (let i = 0; i < body.length; i += CHUNK) chunks.push(body.subarray(i, i + CHUNK))
  parts = []; at = chunks.length * CHUNK
  return chunks.length
}
SMALL.forEach(addFile); addPages(hot.menu)
const startup = flush()
addPages(hot.battle)
const battle = flush()
LARGE.forEach(addFile); taunts.forEach(addFile)
flush()

const sha = (b) => createHash('sha256').update(b).digest('hex')
const compress = promisify(brotliCompress)
mkdirSync(join(out, 'chunks'), { recursive: true })
const table = new Array(chunks.length)
let next = 0
await Promise.all(Array.from({ length: Math.max(2, Math.min(8, cpus().length - 3)) }, async () => {
  for (let i; (i = next++) < chunks.length;) {
    const raw = chunks[i], digest = sha(raw), path = join(out, 'chunks', `${digest.slice(0, 24)}.bin`)
    let packed = existsSync(path) ? readFileSync(path) : null // 中断后重跑只补缺的块
    if (!packed) {
      packed = await compress(raw, { params: { [z.BROTLI_PARAM_QUALITY]: 11, [z.BROTLI_PARAM_LGWIN]: 22, [z.BROTLI_PARAM_SIZE_HINT]: raw.length } })
      writeFileSync(path, packed)
    }
    if (sha(brotliDecompressSync(packed)) !== digest) throw new Error(`第 ${i} 块解压后对不上`)
    table[i] = [digest, raw.length, packed.length]
  }
}))
const manifest = { chunk: CHUNK, page: PAGE, startup, files, runs, chunks: table }
const version = sha(JSON.stringify(manifest)).slice(0, 12)
writeFileSync(join(out, 'manifest.json'), JSON.stringify({ version, ...manifest }))
const mb = (a, b) => `${b - a} 块 ${(table.slice(a, b).reduce((s, c) => s + c[2], 0) / 1048576).toFixed(1)} MB`
console.log(`版本 ${version}：${files.length} 个文件；开局 ${mb(0, startup)}，开战 ${mb(startup, battle)}，全量 ${mb(battle, table.length)}`)
