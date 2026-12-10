import { createHash } from 'node:crypto'
import { closeSync, createReadStream, openSync, readFileSync, readSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const sourcePath = process.argv[2]
if (!sourcePath) throw new Error('用法：node scripts/create-undertale-language-manifest.mjs <简体中文 data.win>')
const source = resolve(sourcePath)
const legacy = JSON.parse(readFileSync(resolve(repo, 'public/web/undertale/distribution-manifest.json'), 'utf8'))
const englishWad = legacy.files.find((entry) => entry.path === legacy.wadPath)
if (!englishWad) throw new Error('旧版授权清单中找不到英文 data.win')
const headerFd = openSync(source, 'r')
const header = Buffer.alloc(4)
try {
  if (readSync(headerFd, header, 0, header.length, 0) !== header.length || header.toString('ascii') !== 'FORM') {
    throw new Error('中文 data.win 不是有效的 GameMaker FORM 文件')
  }
} finally {
  closeSync(headerFd)
}

const CRC32_TABLE = new Uint32Array(256)
for (let index = 0; index < CRC32_TABLE.length; index += 1) {
  let value = index
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
  CRC32_TABLE[index] = value >>> 0
}

let crc = 0xffffffff
let bytes = 0
const hash = createHash('sha256')
for await (const chunk of createReadStream(source)) {
  bytes += chunk.length
  hash.update(chunk)
  for (const byte of chunk) crc = CRC32_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
}
if (bytes < 1024 * 1024) throw new Error('中文 data.win 文件过小')
const chineseWad = {
  path: `data.zh-Hans-${hash.copy().digest('hex').slice(0, 16)}.win`,
  remotePath: `variants/zh-Hans/${hash.copy().digest('hex')}/data.win`,
  bytes,
  crc32: ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0'),
  sha256: hash.digest('hex'),
}
const sharedFiles = legacy.files
  .filter((entry) => entry.path !== legacy.wadPath)
  .map((entry) => ({ ...entry, remotePath: entry.path }))
const manifest = {
  format: '8bitgo.undertale.distribution.v2',
  packageVersion: legacy.packageVersion,
  sourceArchiveSha256: legacy.sourceArchiveSha256,
  resourceBase: legacy.resourceBase,
  allowedPageOrigins: legacy.allowedPageOrigins,
  sharedTotalBytes: sharedFiles.reduce((sum, entry) => sum + entry.bytes, 0),
  sharedFiles,
  variants: {
    en: {
      path: legacy.wadPath,
      remotePath: legacy.wadPath,
      bytes: englishWad.bytes,
      crc32: englishWad.crc32,
    },
    'zh-Hans': chineseWad,
  },
}
const output = resolve(repo, 'public/web/undertale/distribution-manifest.v2.json')
writeFileSync(output, `${JSON.stringify(manifest, null, 2)}\n`)
console.log(`已生成 ${output}`)
console.log(`简体中文 data.win：${bytes} 字节，CRC-32 ${chineseWad.crc32}，SHA-256 ${chineseWad.sha256}`)
console.log(`共享文件：${sharedFiles.length} 个，${manifest.sharedTotalBytes} 字节`)
