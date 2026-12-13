#!/usr/bin/env node
/**
 * 给 R2 上的存量封面补生成预生成缩略图（96 / 160 / 240 WebP，规则见 shared/cover-variants.js）。
 * 新封面在后台上传时已由浏览器生成；这个脚本只负责补旧图，可重复运行，已存在的变体默认跳过。
 *
 *   node scripts/generate-cover-variants.mjs --dry-run
 *   node scripts/generate-cover-variants.mjs                    # 只补缺的
 *   node scripts/generate-cover-variants.mjs --force            # 全部重新生成（换了尺寸 / 质量后用）
 *   node scripts/generate-cover-variants.mjs --sharp /tmp/cv/node_modules/sharp
 *
 * 依赖 sharp（本仓库不把它列为依赖，生产机临时装到别处用 --sharp 指过去即可）。
 * 走 Worker 的管理接口：GET /list 列对象、PUT /<key> 写入；Worker 按 covers/ 前缀写进封面桶。
 * 口令只从环境变量 ADMIN_TOKEN 或 server/.env 读，不收命令行参数（会进 shell 历史）。
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import {
  COVER_VARIANT_QUALITY,
  COVER_VARIANT_WIDTHS,
  coverKeyHasVariants,
  coverVariantKey,
} from '../shared/cover-variants.js'

const args = process.argv.slice(2)
const flag = (name) => args.includes(name)
const option = (name, fallback = '') => {
  const index = args.indexOf(name)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}
const DRY_RUN = flag('--dry-run')
const FORCE = flag('--force')
const CONCURRENCY = Math.max(1, Math.min(8, Number(option('--concurrency', '4')) || 4))
const API = option('--api', process.env.ROM_API_URL || 'https://roms.8bitgo.com').replace(/\/+$/, '')

function readToken() {
  if (process.env.ADMIN_TOKEN) return process.env.ADMIN_TOKEN.trim()
  try {
    const env = readFileSync(resolve('server/.env'), 'utf8')
    const line = env.split(/\r?\n/).find((row) => row.startsWith('ADMIN_TOKEN='))
    return line ? line.slice('ADMIN_TOKEN='.length).trim().replace(/^['"]|['"]$/g, '') : ''
  } catch {
    return ''
  }
}

const TOKEN = readToken()
if (!TOKEN) {
  console.error('缺少 Worker 口令：设置环境变量 ADMIN_TOKEN，或在仓库根目录运行（读 server/.env）')
  process.exit(2)
}
const auth = { Authorization: `Bearer ${TOKEN}` }

const require = createRequire(import.meta.url)
let sharp
try {
  sharp = require(option('--sharp', 'sharp'))
} catch {
  console.error('找不到 sharp：npm i --prefix /tmp/cover-variants sharp，然后加 --sharp /tmp/cover-variants/node_modules/sharp')
  process.exit(2)
}

const encodeKey = (key) => key.split('/').map(encodeURIComponent).join('/')

async function listCovers() {
  const out = []
  let cursor = ''
  for (let page = 0; page < 200; page++) {
    const url = new URL(`${API}/list`)
    url.searchParams.set('prefix', 'covers/')
    if (cursor) url.searchParams.set('cursor', cursor)
    const res = await fetch(url, { headers: auth })
    if (!res.ok) throw new Error(`列对象失败：HTTP ${res.status}`)
    const data = await res.json()
    out.push(...(data.objects || []).map((object) => object.key))
    if (!data.truncated) return out
    if (!data.cursor) throw new Error('列表缺少下一页位置')
    cursor = data.cursor
  }
  throw new Error('封面对象过多，超过分页护栏')
}

async function download(key) {
  const res = await fetch(`${API}/${encodeKey(key)}`, { headers: auth })
  if (!res.ok) throw new Error(`下载失败 HTTP ${res.status}`)
  return Buffer.from(await res.arrayBuffer())
}

async function upload(key, body) {
  const res = await fetch(`${API}/${encodeKey(key)}`, {
    method: 'PUT',
    headers: { ...auth, 'Content-Type': 'image/webp', 'Content-Length': String(body.length) },
    body,
  })
  if (!res.ok) throw new Error(`上传 ${key} 失败：HTTP ${res.status} ${(await res.text()).slice(0, 160)}`)
}

const keys = await listCovers()
const existing = new Set(keys)
const masters = keys.filter(coverKeyHasVariants)
const jobs = masters
  .map((key) => ({ key, widths: COVER_VARIANT_WIDTHS.filter((w) => FORCE || !existing.has(coverVariantKey(key, w))) }))
  .filter((job) => job.widths.length)
console.log(`封面主图 ${masters.length} 张，需要补变体 ${jobs.length} 张${DRY_RUN ? '（dry-run，不写入）' : ''}`)
if (DRY_RUN) {
  for (const job of jobs.slice(0, 20)) console.log(`  ${job.key} → ${job.widths.join('/')}`)
  if (jobs.length > 20) console.log(`  …另有 ${jobs.length - 20} 张`)
  process.exit(0)
}

let done = 0
let failed = 0
let bytes = 0
let next = 0
async function worker() {
  while (next < jobs.length) {
    const job = jobs[next++]
    try {
      const source = await download(job.key)
      for (const width of job.widths) {
        // 不放大；rotate() 按 EXIF 摆正，和后台浏览器端解码（imageOrientation: from-image）一致。
        const out = await sharp(source, { animated: false })
          .rotate()
          .resize({ width, withoutEnlargement: true })
          .webp({ quality: COVER_VARIANT_QUALITY })
          .toBuffer()
        await upload(coverVariantKey(job.key, width), out)
        bytes += out.length
      }
      done++
    } catch (error) {
      failed++
      console.error(`✖ ${job.key}：${error instanceof Error ? error.message : error}`)
    }
    if ((done + failed) % 25 === 0) console.log(`  进度 ${done + failed}/${jobs.length}`)
  }
}
await Promise.all(Array.from({ length: CONCURRENCY }, worker))
console.log(`完成：${done} 张成功、${failed} 张失败，共写入 ${(bytes / 1024 / 1024).toFixed(1)} MiB`)
process.exit(failed ? 1 : 0)
