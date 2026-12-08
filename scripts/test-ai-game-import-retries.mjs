import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { retryableErrorResponse } from '../server/src/retryable-error-response.js'
import {
  importRetryDelayMinutes,
  isRetryableImportError,
  isTransientStorageStatus,
  isTransientValidationReport,
  retryImportOperation,
  retryableImportError,
} from '../server/src/ai-game-import-retry.js'

for (const status of [408, 425, 429, 500, 503, 599]) assert.equal(isTransientStorageStatus(status), true)
for (const status of [200, 400, 401, 403, 404, 499, 600]) assert.equal(isTransientStorageStatus(status), false)
assert.equal(isRetryableImportError(retryableImportError('暂时不可用', { status: 503, code: 'worker_unavailable' })), true)
assert.equal(isRetryableImportError(new Error('ROM 摘要不匹配')), false)
assert.deepEqual([1, 2, 3, 4, 5, 8].map(importRetryDelayMinutes), [2, 4, 8, 16, 30, 30])

let calls = 0
const waits = []
assert.equal(await retryImportOperation(async () => {
  calls++
  if (calls < 3) throw retryableImportError('R2 暂时不可用')
  return 'merged'
}, { wait: async (ms) => waits.push(ms) }), 'merged')
assert.equal(calls, 3, '完成 multipart 时必须重试暂时性存储错误')
assert.deepEqual(waits, [500, 1000], '自动重试使用有限递增退避')
let permanentCalls = 0
const permanentError = new Error('ROM 摘要不匹配')
await assert.rejects(() => retryImportOperation(async () => { permanentCalls++; throw permanentError }, {
  wait: async () => assert.fail('永久校验错误不能重试'),
}), (error) => error === permanentError)
assert.equal(permanentCalls, 1, '永久校验错误不得被重试')
assert.deepEqual(retryableErrorResponse({ retryable: true, status: 503, code: 'storage_unavailable' }), {
  status: 503, retryAfterSeconds: 2,
  body: { error: '服务暂时不可用，请保留上传信息后重试', code: 'storage_unavailable', retryable: true },
}, 'API 必须把安全的可重试状态告诉 AI 客户端')
assert.equal(retryableErrorResponse({ retryable: true, status: 429, code: 'quota_wait' }).status, 429,
  '上游限流要保留 429，而不是变成普通 500')
assert.equal(retryableErrorResponse({ retryable: true, status: 500, code: 'bad\ncode' }).body.code, 'temporarily_unavailable',
  '错误码必须过滤控制字符')
assert.equal(retryableErrorResponse(new Error('permanent validation failure')), null,
  '永久错误继续走现有的通用处理')

const old503 = { errors: [{ assetId: 'a', message: '私有暂存文件读取失败（503）' }] }
assert.equal(isTransientValidationReport(old503), true)
assert.equal(isTransientValidationReport(JSON.stringify(old503)), true)
assert.equal(isTransientValidationReport({ errors: [
  { message: '私有暂存文件读取失败（503）' },
  { message: '文件 SHA-256 与 AI 提供的摘要不一致' },
] }), false, '混有永久校验错误的任务不能被自动重试')
assert.equal(isTransientValidationReport({ errors: [] }), false)
assert.equal(isTransientValidationReport('broken-json'), false)

const source = readFileSync(new URL('../server/src/ai-game-import.js', import.meta.url), 'utf8')
const serverSource = readFileSync(new URL('../server/src/index.js', import.meta.url), 'utf8')
assert.match(source, /if \(isRetryableImportError\(error\)\) throw error/, '单文件校验必须把暂时性 R2 错误交给队列退避重试')
assert.match(source, /const terminal = !retryable && Number\(row\?\.validation_attempts\) >= 4/, '暂时性存储错误不能触发失败清理')
assert.match(source, /requeueTransientValidationFailures\(\)/, '重启时必须恢复此前被误标成待审核的纯暂时性失败')
assert.match(source, /isRetryableImportError\(error\) \|\| \['worker_capability_missing'/, '队列启动时的临时 Worker 故障也必须安排能力重试')
assert.match(source, /retryImportOperation\(\(\) => workerRequest\(worker, completePath, completeOptions\)\)/, 'R2 完成 multipart 的幂等请求必须有限重试')
assert.match(serverSource, /const retryable = retryableErrorResponse\(err\)[\s\S]*res\.setHeader\('Retry-After'/,
  '全局错误处理中间件不能把可重试存储错误降成 500')
assert.match(source, /expires_at > NOW\(\)/, '已过期的验证任务不能再次被队列认领')
assert.match(source, /status IN \('validating','publishing'\).*lease_until/s, '租约失效的验证或发布任务必须能按期清理')
assert.match(source, /const TIMER_MS = 5000/, '空队列继续低频探测，避免空转查询数据库')
assert.match(source, /let shouldDrain = false[\s\S]*await validateJob\(claim\)\s+shouldDrain = true/, '队列必须区分无任务返回与任务已结算')
assert.match(source, /function scheduleQueueRun\(\)[\s\S]*?\}, 0\)/, '队列连续领取不能再等待轮询周期')
assert.match(source, /if \(shouldDrain\) scheduleQueueRun\(\)/, '任务结算后要立即排入下一项')
assert.match(source, /const QUEUE_CONCURRENCY = 2/, 'R2 发布队列最多并行两项，避免无界放大存储压力')
assert.match(source, /if \(queueActive >= QUEUE_CONCURRENCY\) return/, '队列必须硬性遵守并行上限')
assert.match(source, /if \(queueActive < QUEUE_CONCURRENCY\) scheduleQueueRun\(\)/, '有余量时应立即补满第二个工作槽')

console.log('✅ AI 入库对 R2 临时故障退避重试；永久文件错误仍停在待审核')
