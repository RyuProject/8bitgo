import { createHash } from 'node:crypto'
import { closeSync, createReadStream, openSync, readSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const [language, sourcePath] = process.argv.slice(2)
if (!['zh-Hans', 'es', 'fr', 'de'].includes(language) || !sourcePath) {
  throw new Error('用法：node scripts/create-undertale-language-manifest.mjs <zh-Hans|es|fr|de> <data.win>')
}

const source = resolve(sourcePath)
const sourceBytes = statSync(source).size
const manifestPath = resolve(repo, 'public/web/undertale/distribution-manifest.v2.json')
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
if (manifest.format !== '8bitgo.undertale.distribution.v2' || !manifest.variants?.en || !Array.isArray(manifest.sharedFiles)) {
  throw new Error('现有多语言授权资源清单无效，拒绝覆盖。')
}

const headerFd = openSync(source, 'r')
const header = Buffer.alloc(8)
try {
  if (readSync(headerFd, header, 0, header.length, 0) !== header.length ||
      header.toString('ascii', 0, 4) !== 'FORM' || header.readUInt32LE(4) !== sourceBytes - 8) {
    throw new Error(`${language} data.win 不是完整有效的 GameMaker FORM 文件`)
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
if (bytes !== sourceBytes) throw new Error(`${language} data.win 在扫描期间大小发生变化`)
if (bytes < 1024 * 1024) throw new Error(`${language} data.win 文件过小`)

const sha256 = hash.digest('hex')
manifest.variants[language] = {
  path: `data.${language}-${sha256.slice(0, 16)}.win`,
  remotePath: `variants/${language}/${sha256}/data.win`,
  bytes,
  crc32: ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0'),
  sha256,
}
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
console.log(`已更新 ${manifestPath}`)
console.log(`${language} data.win：${bytes} 字节，CRC-32 ${manifest.variants[language].crc32}，SHA-256 ${sha256}`)
console.log(`R2 对象键：undertale/${manifest.variants[language].remotePath}`)
