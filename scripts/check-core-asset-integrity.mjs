#!/usr/bin/env node
/** 构建期核对轻量模拟器核心的浏览器端可信摘要，防止换产物却漏改运行时校验值。 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const distMode = process.argv.includes('--dist')
const assetRoot = distMode ? join(root, 'dist/client') : join(root, 'public')
const fail = (message) => {
  console.error(`✖ 轻量核心完整性检查失败：${message}`)
  process.exit(1)
}
const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')
const source = readFileSync(join(root, 'src/emulator/coreAssetIntegrity.ts'), 'utf8')
const iodine = readFileSync(join(root, 'src/emulator/iodinegbaVersion.ts'), 'utf8')
const gbajs2 = readFileSync(join(root, 'src/emulator/gbajs2Version.ts'), 'utf8')

for (const name of ['binjgb.js', 'binjgb.wasm', 'binjgb-js.js']) {
  const expected = new RegExp(`name: '${name.replaceAll('.', '\\.')}',\\s*bytes: ([\\d_]+),\\s*sha256: '([a-f0-9]{64})'`).exec(source)
  if (!expected) fail(`浏览器端缺少 ${name} 的固定长度与 SHA-256`)
  const path = join(assetRoot, 'binjgb', name)
  const bytes = readFileSync(path)
  if (bytes.byteLength !== Number(expected[1].replaceAll('_', '')) || sha256(path) !== expected[2]) {
    fail(`${name} 与浏览器运行时完整性常量不一致`)
  }
}

const iodineSha = iodine.match(/export const IODINEGBA_SHA256 = '([a-f0-9]{64})'/)?.[1]
const iodineBuild = iodine.match(/export const IODINEGBA_BUILD = '([a-f0-9]{16})'/)?.[1]
const iodineFile = join(assetRoot, 'iodinegba/iodinegba.js')
if (!iodineSha || sha256(iodineFile) !== iodineSha || iodineSha.slice(0, 16) !== iodineBuild) {
  fail('IodineGBA 当前脚本与完整摘要 / 内容代次不一致')
}

const versionOf = (name) => gbajs2.match(new RegExp(`export const ${name} = '([a-f0-9]{16,64})'`))?.[1]
const coreSha = versionOf('GBAJS2_SHA256')
const coreBuild = versionOf('GBAJS2_BUILD')
const workerSha = versionOf('GBAJS2_WORKER_SHA256')
const workerBuild = versionOf('GBAJS2_WORKER_BUILD')
const softwareSha = versionOf('GBAJS2_SOFTWARE_SHA256')
const softwareBuild = versionOf('GBAJS2_SOFTWARE_BUILD')
const coreFile = join(assetRoot, 'gbajs2/gbajs2.js')
const workerFile = join(assetRoot, 'gbajs2/worker.js')
const softwareFile = join(assetRoot, 'gbajs2/software.js')
if (!coreSha || !workerSha || !softwareSha || coreSha.slice(0, 16) !== coreBuild ||
  workerSha.slice(0, 16) !== workerBuild || softwareSha.slice(0, 16) !== softwareBuild ||
  sha256(coreFile) !== coreSha || sha256(workerFile) !== workerSha || sha256(softwareFile) !== softwareSha) {
  fail('gbajs2-fix 核心或渲染 Worker 与完整摘要 / 内容代次不一致')
}
const coreText = readFileSync(coreFile, 'utf8')
const workerText = readFileSync(workerFile, 'utf8')
if (!coreText.includes(`/gbajs2/worker.js?v=${workerBuild}`) ||
  !workerText.includes(`software.js?v=${softwareBuild}`) ||
  !readFileSync(join(assetRoot, 'gbajs2/LICENSE.txt'), 'utf8').includes('Copyright © 2012')) {
  fail('gbajs2-fix Worker 版本链接或公开目录许可证缺失')
}

console.log(`✔ Binjgb、IodineGBA 与 gbajs2-fix 核心 / Worker SHA-256 常量和${distMode ? '部署产物' : '公开目录'}一致`)
