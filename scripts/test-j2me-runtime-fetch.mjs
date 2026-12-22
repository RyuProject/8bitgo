import assert from 'node:assert/strict'
import { fetchJ2meRuntime, j2meRuntimeMirrorUrl } from '../shared/j2me-runtime-fetch.js'

const origin = 'https://8bitgo.com'
const url = origin + '/j2me/libmidi/libmidi.wasm'
assert.equal(j2meRuntimeMirrorUrl(url, origin), 'https://cn.8bitgo.com/_cn/j2me/libmidi/libmidi.wasm')
assert.equal(j2meRuntimeMirrorUrl(origin + '/j2me/freej2me-web.jar?v=1', origin),
  'https://cn.8bitgo.com/_cn/j2me/freej2me-web.jar?v=1')
for (const other of ['https://evil.example/j2me/freej2me-web.jar', origin + '/j2me/jar/game.jar', '/other']) {
  assert.equal(j2meRuntimeMirrorUrl(other, origin), '')
}
assert.equal(j2meRuntimeMirrorUrl(url, 'https://cn.8bitgo.com'), '')

const calls = []
const fetchImpl = async (target, init) => {
  calls.push({ target: String(target), signal: init.signal })
  if (String(target).includes('cn.8bitgo.com')) throw new Error('镜像不可用')
  return new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'application/wasm' } })
}
const response = await fetchJ2meRuntime(url, {}, { origin, fetchImpl, hedgeMs: 5 })
assert.equal(response.headers.get('content-type'), 'application/wasm')
assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [1, 2, 3])
assert.equal(calls.length, 2)
assert.equal(calls[0].signal.aborted, true)

const controller = new AbortController()
const pending = fetchJ2meRuntime(url, { signal: controller.signal }, {
  origin, hedgeMs: 5,
  fetchImpl: (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason))),
})
controller.abort()
await assert.rejects(pending, { name: 'AbortError' })
console.log('J2ME 运行时镜像回退测试通过 ✅')
