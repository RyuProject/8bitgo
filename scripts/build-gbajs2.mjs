#!/usr/bin/env node
/**
 * 从锁定的 gbajs2-fix 源码生成本站可懒加载的 GBA 核心与渲染 Worker。
 *
 * 上游页面把核心类、键盘监听和帧调度器都放在窗口全局。本站只需要单实例运行时，
 * 因此构建时隔离核心，并把输入留给统一的按键路由，避免换游戏后残留全局监听。
 */
import { createHash } from 'node:crypto'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { transform } from 'esbuild'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const upstreamDir = path.join(root, 'vendor/gbajs2-fix')
const sourceDir = path.join(upstreamDir, 'js')
const publicDir = path.join(root, 'public/gbajs2')
const versionFile = path.join(root, 'src/emulator/gbajs2Version.ts')
const sources = [
  'util.js', 'core.js', 'arm.js', 'thumb.js', 'mmu.js', 'io.js', 'audio.js',
  'video.js', 'video/proxy.js', 'video/software.js', 'irq.js', 'keypad.js',
  'sio.js', 'savedata.js', 'gpio.js', 'gba.js',
]

const read = (file) => readFile(file, 'utf8')
const hash = (value) => createHash('sha256').update(value).digest('hex')
const requireReplace = (source, before, after, label) => {
  if (!source.includes(before)) throw new Error(`gbajs2-fix 补丁位置已变化：${label}`)
  return source.replace(before, after)
}

const coreParts = await Promise.all(sources.map((name) => read(path.join(sourceDir, name))))
let gbaSource = coreParts[sources.indexOf('gba.js')]
gbaSource = requireReplace(gbaSource, '\t\tthis.keypad.registerHandlers();', '\t\t// 8BitGo 统一接管输入，避免第三方核心留下全局事件监听。', '输入监听')
gbaSource = requireReplace(gbaSource, '\t\twindow.queueFrame = function (f) {', '\t\tthis.queueFrame = function (f) {', '实例帧调度器')
const queueCalls = gbaSource.match(/\bqueueFrame\(runFunc\);/g) ?? []
if (queueCalls.length !== 3) throw new Error(`gbajs2-fix 帧调度调用数异常：${queueCalls.length}`)
gbaSource = gbaSource.replace(/\bqueueFrame\(runFunc\);/g, 'self.queueFrame(runFunc);')
const runErrorCalls = gbaSource.match(/throw exception;/g) ?? []
if (runErrorCalls.length !== 2) throw new Error(`gbajs2-fix 帧错误处理位置异常：${runErrorCalls.length}`)
gbaSource = gbaSource.replace(/throw exception;/g, 'if (typeof self.onRuntimeError == "function") self.onRuntimeError(exception); return;')

const workerSource = await read(path.join(sourceDir, 'video/worker.js'))
const softwareSource = await read(path.join(sourceDir, 'video/software.js'))
const softwareBuildResult = await transform(softwareSource, {
  loader: 'js', target: 'es2015', minify: true, legalComments: 'none',
})
const softwareSha = hash(softwareBuildResult.code)
const workerSourceVersioned = requireReplace(
  workerSource,
  "importScripts('software.js');",
  `importScripts('software.js?v=${softwareSha.slice(0, 16)}');`,
  'Worker 的渲染器版本',
)
const workerBuildResult = await transform(workerSourceVersioned, {
  loader: 'js', target: 'es2015', minify: true, legalComments: 'none',
})
const workerSha = hash(workerBuildResult.code)
const proxyIndex = sources.indexOf('video/proxy.js')
coreParts[proxyIndex] = requireReplace(
  coreParts[proxyIndex],
  "new Worker('js/video/worker.js')",
  `new Worker('/gbajs2/worker.js?v=${workerSha.slice(0, 16)}')`,
  '自托管视频 Worker 地址',
)
coreParts[sources.indexOf('gba.js')] = gbaSource
const biosSource = await read(path.join(upstreamDir, 'resources/biosbin.js'))
const coreBuildResult = await transform(
  `(function(){\n${coreParts.join('\n;\n')}\n${biosSource}\nwindow.GbaJs2FixBios = biosBin;\nwindow.GbaJs2Fix = GameBoyAdvance;\n})();\n`,
  { loader: 'js', target: 'es2015', minify: true, legalComments: 'none' },
)
const coreSha = hash(coreBuildResult.code)

await mkdir(publicDir, { recursive: true })
await Promise.all([
  writeFile(path.join(publicDir, 'gbajs2.js'), coreBuildResult.code),
  writeFile(path.join(publicDir, 'software.js'), softwareBuildResult.code),
  writeFile(path.join(publicDir, 'worker.js'), workerBuildResult.code),
  copyFile(path.join(upstreamDir, 'COPYING'), path.join(publicDir, 'LICENSE.txt')),
  writeFile(versionFile, [
    `export const GBAJS2_BUILD = '${coreSha.slice(0, 16)}' as const`,
    `export const GBAJS2_SHA256 = '${coreSha}' as const`,
    `export const GBAJS2_WORKER_BUILD = '${workerSha.slice(0, 16)}' as const`,
    `export const GBAJS2_WORKER_SHA256 = '${workerSha}' as const`,
    `export const GBAJS2_SOFTWARE_BUILD = '${softwareSha.slice(0, 16)}' as const`,
    `export const GBAJS2_SOFTWARE_SHA256 = '${softwareSha}' as const`,
    '',
  ].join('\n')),
])

console.info(`gbajs2-fix ${coreSha.slice(0, 16)}: ${sources.length} 段源码 → public/gbajs2`)
