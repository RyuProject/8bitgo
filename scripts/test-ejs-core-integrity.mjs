#!/usr/bin/env node
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { webcrypto } from 'node:crypto'
import vm from 'node:vm'
import { EJS_CORE_VERSIONS } from '../src/emulator/ejsCoreVersionsData.ts'
import { renderEjsCoreResumeHelper } from './lib/ejs-core-resume-helper.mjs'

const asset = 'cores/prosystem-legacy-wasm.data'
const url = `https://8bitgo.test/emulatorjs/${asset}?v=${EJS_CORE_VERSIONS[asset]}`
const file = readFileSync(new URL(`../public/emulatorjs/${asset}`, import.meta.url))
let activeDigests = 0
let maxConcurrentDigests = 0
const crypto = { subtle: { async digest(...args) {
  activeDigests++
  maxConcurrentDigests = Math.max(maxConcurrentDigests, activeDigests)
  try {
    // 留一个事件循环机会，让回归能观测到真实并发，而不是仅检查 Promise.all 字符串。
    await new Promise((resolve) => setTimeout(resolve, 0))
    return await webcrypto.subtle.digest(...args)
  } finally { activeDigests-- }
} } }
const context = {
  URL,
  Headers,
  Uint8Array,
  ArrayBuffer,
  crypto,
  setTimeout,
  clearTimeout,
  console,
  location: { href: 'https://8bitgo.test/', origin: 'https://8bitgo.test' },
  document: {
    visibilityState: 'visible',
    addEventListener() {},
    removeEventListener() {},
  },
}
context.globalThis = context
vm.runInNewContext(`${renderEjsCoreResumeHelper()};globalThis.__testCoreIntegrity=__8bgCoreResume`, context)
const helper = context.__testCoreIntegrity

assert.equal(helper.expectedCoreBytes(url), file.byteLength)
assert.equal(await helper.verifyCore(url, new Uint8Array(file)), true, '构建清单对应的真实 EmulatorJS 核心应通过 SHA-256')
assert.equal(await helper.verifyCachedCore(url, { files: [{ bytes: new Uint8Array(file) }] }), true,
  '核心 IndexedDB 缓存命中应核验内容')

const damaged = new Uint8Array(file)
damaged[Math.floor(damaged.byteLength / 2)] ^= 0xff
await assert.rejects(helper.verifyCore(url, damaged), /SHA-256 mismatch/)
await assert.rejects(helper.verifyCachedCore(url, { files: [{ bytes: damaged }] }), /SHA-256 mismatch/)
await assert.rejects(helper.verifyCore(url, damaged.subarray(1)), /length mismatch/)
await assert.rejects(helper.verifyCore(url.replace(EJS_CORE_VERSIONS[asset], '0000000000000000'), new Uint8Array(file)), /version mismatch/)

const largeAsset = 'cores/mame-current-wasm.data'
const largeUrl = `https://8bitgo.test/emulatorjs/${largeAsset}?v=${EJS_CORE_VERSIONS[largeAsset]}`
const largeFile = readFileSync(new URL(`../public/emulatorjs/${largeAsset}`, import.meta.url))
maxConcurrentDigests = 0
assert.equal(await helper.verifyCore(largeUrl, new Uint8Array(largeFile)), true,
  '大核心并发校验仍须与真实 SHA-256 分块清单完全一致')
assert.equal(maxConcurrentDigests, 4, '核心校验最多四块并行，避免逐块串行拖长开局')

// 真实现场是本站核心 URL 连续返回 HTTP 200 / 0 字节。XHR 必须只换一次缓存键重取，且保留内容版本号。
const xhrRequests = []
class MockXHR {
  status = 0
  response = null
  headers = {}
  open(method, url) { this.method = method; this.url = url }
  setRequestHeader() {}
  getResponseHeader(name) { return this.headers[name.toLowerCase()] || '' }
  send() {
    xhrRequests.push(this)
    queueMicrotask(() => {
      this.status = 200
      if (xhrRequests.length === 1) {
        this.response = new ArrayBuffer(0)
        this.headers = { 'content-length': '0', 'content-type': 'application/octet-stream' }
      } else {
        this.response = Uint8Array.from(file).buffer
        this.headers = { 'content-length': String(file.byteLength), 'content-type': 'application/octet-stream' }
      }
      this.onload?.()
    })
  }
  abort() { this.onabort?.() }
}
context.XMLHttpRequest = MockXHR
const recovered = await helper.xhrFallback({
  url,
  originalHeaders: {},
  state: null,
  offset: 0,
  progress: null,
  readError: 'stream stalled',
  expectedBytes: file.byteLength,
})
assert.equal(recovered.resumed, false)
assert.equal(recovered.body.byteLength, file.byteLength)
assert.deepEqual([...new Uint8Array(recovered.body)], [...file])
assert.equal(await helper.verifyCore(url, recovered.body), true, '绕缓存重取的核心仍须通过原 SHA-256 清单')
assert.equal(xhrRequests.length, 2, '空 200 只允许一次缓存绕过重取')
assert.equal(xhrRequests[0].url, url, '首次 XHR 使用原始内容 URL')
const retryUrl = new URL(xhrRequests[1].url)
assert.equal(retryUrl.searchParams.get('v'), EJS_CORE_VERSIONS[asset], '缓存绕过不能改内容版本哈希')
assert.ok(retryUrl.searchParams.has('__8bg_retry'), '第二次 XHR 必须使用独立缓存键')

const externalRequests = []
class EmptyExternalXHR extends MockXHR {
  send() {
    externalRequests.push(this)
    queueMicrotask(() => {
      this.status = 200
      this.response = new ArrayBuffer(0)
      this.headers = { 'content-length': '0', 'content-type': 'application/octet-stream' }
      this.onload?.()
    })
  }
}
context.XMLHttpRequest = EmptyExternalXHR
await assert.rejects(helper.xhrFallback({
  url: url.replace('https://8bitgo.test', 'https://cdn.example.test'),
  originalHeaders: {},
  state: null,
  offset: 0,
  progress: null,
  readError: 'stream stalled',
  expectedBytes: file.byteLength,
}), /XHR fallback incomplete response/)
assert.equal(externalRequests.length, 1, '跨域核心地址不做缓存绕过重试')

const repeatedEmptyRequests = []
class AlwaysEmptyXHR extends MockXHR {
  send() {
    repeatedEmptyRequests.push(this)
    queueMicrotask(() => {
      this.status = 200
      this.response = new ArrayBuffer(0)
      this.headers = { 'content-length': '0', 'content-type': 'application/octet-stream' }
      this.onload?.()
    })
  }
}
context.XMLHttpRequest = AlwaysEmptyXHR
await assert.rejects(helper.xhrFallback({
  url,
  originalHeaders: {},
  state: null,
  offset: 0,
  progress: null,
  readError: 'stream stalled',
  expectedBytes: file.byteLength,
}), /XHR fallback incomplete response/)
assert.equal(repeatedEmptyRequests.length, 2, '绕缓存仍返回空响应时失败关闭，不进入重试循环')
assert.ok(new URL(repeatedEmptyRequests[1].url).searchParams.has('__8bg_retry'))

console.log('✔ EmulatorJS 核心下载与缓存命中按 SHA-256 校验，最多四块并行')
