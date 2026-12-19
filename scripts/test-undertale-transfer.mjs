import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { withDistributionIdleTimeout } from '../public/web/undertale/transfer.js'

let stalledSignal
await assert.rejects(withDistributionIdleTimeout(async (signal) => {
  stalledSignal = signal
  return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
}, undefined, 30), /长时间没有数据/)
assert.equal(stalledSignal.aborted, true, '无响应时必须中止真实请求')

let completedSignal
const value = await withDistributionIdleTimeout(async (signal, touch) => {
  completedSignal = signal
  for (let i = 0; i < 4; i++) {
    await sleep(30)
    touch()
  }
  return 42
}, undefined, 100)
assert.equal(value, 42, '持续有进度的下载不受总时长限制')
await sleep(120)
assert.equal(completedSignal.aborted, false, '完成后必须清理时限')

const parent = new AbortController()
const reason = new Error('玩家取消')
const canceled = withDistributionIdleTimeout((signal) => new Promise((_, reject) => {
  if (signal.aborted) reject(signal.reason)
  else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
}), parent.signal, 500)
parent.abort(reason)
await assert.rejects(canceled, (error) => error === reason, '取消应立即传给请求')
await assert.rejects(withDistributionIdleTimeout(() => 1, parent.signal, 500), (error) => error === reason)
console.log('UNDERTALE 下载空闲时限回归通过')
