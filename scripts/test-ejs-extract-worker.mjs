#!/usr/bin/env node
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../public/emulatorjs/emulator.min.js', import.meta.url), 'utf8')
const marker = 'decompressFile(t,e,i,n){'
const start = source.indexOf(marker)
const end = source.indexOf('}}const n=52428800;', start)
assert.ok(start >= 0 && end > start, 'must find the patched EmulatorJS decompression method')
const method = source.slice(start, end + 1)

function harness(WorkerImpl, { neverLoad = false } = {}) {
  let timerId = 0
  const timers = new Map()
  const revoked = []
  const context = {
    Worker: WorkerImpl,
    URL: {
      createObjectURL: () => 'blob:extract-worker-test',
      revokeObjectURL: (url) => revoked.push(url),
    },
    setTimeout(callback) {
      const id = ++timerId
      timers.set(id, callback)
      return id
    },
    clearTimeout(id) { timers.delete(id) },
    Error,
    Promise,
  }
  const Harness = vm.runInNewContext(`class Harness { ${method} }; Harness`, context)
  const instance = new Harness()
  instance.getWorkerFile = () => neverLoad ? new Promise(() => {}) : Promise.resolve({ script: true })
  return { instance, timers, revoked }
}

// 解压脚本下载失败必须拒绝 Promise，否则外层只能等看门狗，异常还会变成未处理拒绝。
const fileStart = source.indexOf('async getWorkerFile(t){')
const fileEnd = source.indexOf('decompressFile(', fileStart)
assert.ok(fileStart >= 0 && fileEnd > fileStart, 'must find the bounded extractor script loader')
const fileMethod = source.slice(fileStart, fileEnd)
function fileHarness(downloadFile) {
  const FileHarness = vm.runInNewContext('class Harness { ' + fileMethod + ' }; Harness', { Blob, URL, Error })
  const instance = new FileHarness()
  instance.EJS = {
    downloadFile,
    downloadType: { support: { name: 'support', dontCache: false } },
    localization: (message) => message,
  }
  return instance
}

for (const [format, path] of [['7z', 'compression/extract7z.js'], ['zip', 'compression/extractzip.js']]) {
  const requests = []
  const loader = fileHarness(async (...args) => {
    requests.push(args)
    return { data: { files: [{ bytes: new TextEncoder().encode('extractor') }] } }
  })
  const blob = await loader.getWorkerFile(format)
  assert.equal(await blob.text(), 'extractor', 'successful script downloads remain usable')
  assert.equal(requests[0][0], path)
}
const failedFile = fileHarness(async () => -1)
await assert.rejects(failedFile.getWorkerFile('7z'), /Network Error/, 'a failed script download must settle')
await assert.rejects(fileHarness(async () => { throw new Error('fetch failed') }).getWorkerFile('zip'), /fetch failed/)
await assert.rejects(fileHarness(async () => ({ data: {} })).getWorkerFile('7z'), /./, 'malformed responses must settle')
let rarRequests = 0
await assert.rejects(fileHarness(async () => ++rarRequests === 1 ? { data: 'rar script' } : -1).getWorkerFile('rar'), /Network Error/)
assert.equal(rarRequests, 2, 'RAR also propagates failures from its second dependency')

let successWorker
class SuccessWorker {
  constructor(url) { this.url = url; successWorker = this }
  postMessage(input) {
    this.input = input
    this.onmessage({ data: { t: 4, current: 1, total: 2 } })
    this.onmessage({ data: { t: 2, file: 'core.wasm', data: new Uint8Array([1, 2, 3]) } })
    this.onmessage({ data: { t: 1 } })
  }
  terminate() { this.terminated = true }
}
const success = harness(SuccessWorker)
const progress = []
const files = await success.instance.decompressFile(new Uint8Array([0]), 0, (value, isProgress) => progress.push([value, isProgress]), null)
assert.equal(files['core.wasm'].byteLength, 3, 'completion returns extracted member bytes')
assert.deepEqual(progress, [[' 50%', true]], 'worker progress refreshes the caller without changing its API')
assert.equal(successWorker.terminated, true, 'successful decompression terminates the worker')
assert.deepEqual(success.revoked, ['blob:extract-worker-test'], 'temporary worker URL is released after construction')
assert.equal(success.timers.size, 0, 'successful completion clears the stall timer')

class ErrorWorker {
  postMessage() { this.onerror({ message: 'decoder failed', preventDefault() {} }) }
  terminate() { this.terminated = true }
}
let errorWorker
class CapturedErrorWorker extends ErrorWorker { constructor() { super(); errorWorker = this } }
const errored = harness(CapturedErrorWorker)
await assert.rejects(errored.instance.decompressFile(new Uint8Array([0]), 0, () => {}, null), /解压 Worker 失败：decoder failed/)
assert.equal(errorWorker.terminated, true, 'worker errors reject and terminate instead of leaving the Promise pending')
assert.equal(errored.timers.size, 0, 'worker errors clear the stall timer')

class StalledWorker {
  postMessage() {}
  terminate() { this.terminated = true }
}
let stalledWorker
class CapturedStalledWorker extends StalledWorker { constructor() { super(); stalledWorker = this } }
const stalled = harness(CapturedStalledWorker)
const stalledPromise = stalled.instance.decompressFile(new Uint8Array([0]), 0, () => {}, null)
await new Promise(setImmediate)
const timeout = [...stalled.timers.values()].at(-1)
assert.equal(typeof timeout, 'function', 'worker activity has a bounded watchdog')
timeout()
await assert.rejects(stalledPromise, /解压 Worker 连续 60 秒无进度/)
assert.equal(stalledWorker.terminated, true, 'stalled worker is stopped')

const failedExtractor = harness(class {})
failedExtractor.instance.getWorkerFile = failedFile.getWorkerFile.bind(failedFile)
await assert.rejects(failedExtractor.instance.decompressFile(new Uint8Array([0]), 0, () => {}, null), /Network Error/)
assert.equal(failedExtractor.timers.size, 0, 'script failure clears the decompression watchdog immediately')

const missingExtractor = harness(class {}, { neverLoad: true })
const missingPromise = missingExtractor.instance.decompressFile(new Uint8Array([0]), 0, () => {}, null)
await new Promise(setImmediate)
const missingTimer = [...missingExtractor.timers.values()].at(-1)
missingTimer()
await assert.rejects(missingPromise, /解压 Worker 连续 60 秒无进度/)

console.log('✔ 解压 Worker 成功、报错、解压停滞和解压脚本停滞均能在 60 秒内 settle 并清理 Worker')
