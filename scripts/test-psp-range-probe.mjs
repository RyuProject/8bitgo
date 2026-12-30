import assert from 'node:assert/strict'
import { selectPspRangeRoute } from '../src/emulator/pspRangeProbe.ts'

const good = { rangeSupported: true, size: 123456 }
const pause = (ms, signal, value, onAbort = () => {}) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(value) }, ms)
  function abort() { clearTimeout(timer); onAbort(); reject(new Error('aborted')) }
  if (signal.aborted) abort()
  else signal.addEventListener('abort', abort, { once: true })
})
{
  const calls = []
  const result = await selectPspRangeRoute(['fast', 'other'], new AbortController().signal, (url, signal) => {
    calls.push(url); return pause(2, signal, good)
  }, 30)
  assert.equal(result.url, 'fast')
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.deepEqual(calls, ['fast'])
}
{
  const aborted = []
  const result = await selectPspRangeRoute(['slow', 'working'], new AbortController().signal,
    (url, signal) => pause(url === 'slow' ? 1000 : 2, signal, good, () => aborted.push(url)), 10)
  assert.equal(result.url, 'working')
  assert.deepEqual(aborted, ['slow'])
}
{
  const result = await selectPspRangeRoute(['missing', 'offline'], new AbortController().signal,
    (url, signal) => pause(1, signal, url === 'missing' ? { rangeSupported: false, size: 0, missingResource: true } : { rangeSupported: false, size: 0, networkFailure: true }), 1000)
  assert.equal(result.result.rangeSupported, false)
  assert.equal(result.result.missingResource, true)
  assert.equal(result.result.networkFailure, true)
}
{
  const controller = new AbortController()
  const pending = selectPspRangeRoute(['slow', 'other'], controller.signal, (_url, signal) => pause(1000, signal, good), 20)
  controller.abort()
  assert.equal((await pending).result.rangeSupported, false)
}
console.log('PSP Range 对冲探测回归通过')
