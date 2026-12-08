import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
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
assert.match(source, /if \(isRetryableImportError\(error\)\) throw error/, '单文件校验必须把暂时性 R2 错误交给队列退避重试')
assert.match(source, /const terminal = !retryable && Number\(row\?\.validation_attempts\) >= 4/, '暂时性存储错误不能触发失败清理')
assert.match(source, /requeueTransientValidationFailures\(\)/, '重启时必须恢复此前被误标成待审核的纯暂时性失败')
assert.match(source, /isRetryableImportError\(error\) \|\| \['worker_capability_missing'/, '队列启动时的临时 Worker 故障也必须安排能力重试')
assert.match(source, /retryImportOperation\(\(\) => workerRequest\(worker, completePath, completeOptions\)\)/, 'R2 完成 multipart 的幂等请求必须有限重试')
assert.match(source, /expires_at > NOW\(\)/, '已过期的验证任务不能再次被队列认领')
assert.match(source, /status IN \('validating','publishing'\).*lease_until/s, '租约失效的验证或发布任务必须能按期清理')

console.log('✅ AI 入库对 R2 临时故障退避重试；永久文件错误仍停在待审核')
