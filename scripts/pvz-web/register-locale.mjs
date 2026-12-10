#!/usr/bin/env node

/*
  从德语入口派生法语、西语或意语页面，并为传入的 main.pak 生成对应清单。
  页面共用同一份运行时，只改 html lang、PVZ_LOCALE 与清单里的 main.pak 摘要。
*/
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'

const repo = resolve(import.meta.dirname, '../..')
const arg = (name) => {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : ''
}
const locale = arg('locale')
const file = resolve(arg('file') || '.')
if (!['fr', 'es', 'it'].includes(locale)) {
  throw new Error('用法：node scripts/pvz-web/register-locale.mjs --locale <fr|es|it> --file <main.pak>')
}
if (!arg('file') || !existsSync(file) || !statSync(file).isFile()) throw new Error('请用 --file 指定存在的 main.pak')

const publicRoot = join(repo, 'public/web/PvZ')
const templateHtml = readFileSync(join(publicRoot, 'de/index.html'), 'utf8')
const templateManifest = JSON.parse(readFileSync(join(publicRoot, 'de/pvz-manifest.json'), 'utf8'))
const oldConfig = "window.PVZ_LOCALE='de';window.PVZ_MANIFEST_URL='de/pvz-manifest.json?v=1';"
if ((templateHtml.match(/<html lang=de>/g) || []).length !== 1 || templateHtml.split(oldConfig).length !== 2) {
  throw new Error('德语模板标记变化，拒绝生成可能错误的语言页')
}

const digest = createHash('sha256')
for await (const chunk of createReadStream(file)) digest.update(chunk)
const localeMain = {
  ...templateManifest.files.find((entry) => entry.fs === 'main.pak'),
  r2: `${locale}-main.pak`,
  size: statSync(file).size,
  sha256: digest.digest('hex'),
}
if (!Number.isSafeInteger(localeMain.size) || localeMain.size <= 40 * 1024 * 1024) {
  throw new Error(`${locale} main.pak 大小异常：${localeMain.size}`)
}

const outputDir = join(publicRoot, locale)
mkdirSync(outputDir, { recursive: true })
const html = templateHtml
  .replace('<html lang=de>', `<html lang=${locale}>`)
  .replace(oldConfig, `window.PVZ_LOCALE='${locale}';window.PVZ_MANIFEST_URL='${locale}/pvz-manifest.json?v=1';`)
const manifest = {
  ...templateManifest,
  files: templateManifest.files.map((entry) => entry.fs === 'main.pak' ? localeMain : entry),
}
writeFileSync(join(outputDir, 'index.html'), html)
writeFileSync(join(outputDir, 'pvz-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
console.log(`PvZ ${locale} 页面与资源清单已生成：${localeMain.size} 字节，SHA-256 ${localeMain.sha256}`)
