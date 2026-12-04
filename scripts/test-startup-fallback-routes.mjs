import assert from 'node:assert/strict'
import { shouldReportFallbackRoute, splitStartupEventBatches, startupEventDedupeKey, startupRomSizeBucket } from '../src/services/startupFunnel.ts'

const base = {
  visitId: '12345678-abcd-4321-abcd-123456789012',
  attemptId: 'abcdef12-abcd-4321-abcd-123456789012',
  event: 'fallback_started',
}

const firstHop = startupEventDedupeKey('contra', {
  ...base,
  detail: 'runtime:jsnes>emulatorjs:unsupported-rom',
})
const fullRoute = startupEventDedupeKey('contra', {
  ...base,
  detail: 'runtime:jsnes>emulatorjs:unsupported-rom;core:fbneo>fbneo-lowmem:out-of-memory',
})

assert.equal(shouldReportFallbackRoute('', 'core:mgba>iodinegba:unsupported-rom'), true,
  '首次兜底跳转必须上报')
assert.equal(shouldReportFallbackRoute('core:mgba>iodinegba:unsupported-rom', 'core:mgba>iodinegba:unsupported-rom'), false,
  '相同路线重复回调仍应去重')
assert.equal(shouldReportFallbackRoute('runtime:jsnes>emulatorjs:unsupported-rom', 'runtime:jsnes>emulatorjs:unsupported-rom;core:fbneo>fbneo-lowmem:out-of-memory'), true,
  '同一次会话原地追加新兜底跳转后必须上报新路线')

assert.notEqual(firstHop, fullRoute, '兜底链每增加一跳，都必须允许客户端上报更新后的路线')
assert.equal(
  startupEventDedupeKey('contra', { ...base, detail: 'runtime:jsnes>emulatorjs:unsupported-rom' }),
  firstHop,
  '同一路线的重复回调仍应在客户端去重',
)
assert.equal(
  startupEventDedupeKey('contra', { ...base, event: 'fallback_failed', detail: '同一条说明' }),
  startupEventDedupeKey('contra', { ...base, event: 'fallback_failed', detail: '另一条说明' }),
  '结果事件继续按事件类型去重，只有路线事件带版本内容',
)

assert.equal(startupRomSizeBucket(0), 'unknown', '无大小不能伪装成 ROM 下载样本')
assert.equal(startupRomSizeBucket(8 * 1024 * 1024), 'le8MiB', '8 MiB 边界归入小对象档')
assert.equal(startupRomSizeBucket(8 * 1024 * 1024 + 1), '8to64MiB', '超过 8 MiB 后进入中对象档')
assert.equal(startupRomSizeBucket(64 * 1024 * 1024), '8to64MiB', '64 MiB 边界保留在中对象档')
assert.equal(startupRomSizeBucket(64 * 1024 * 1024 + 1), 'gt64MiB', '大于 64 MiB 才进入大对象档')
assert.equal(startupRomSizeBucket(Number.POSITIVE_INFINITY), 'unknown', '非法大小不得生成额外分桶')

const oversizedBatch = Array.from({ length: 35 }, (_, index) => ({
  ...base,
  event: `phase_${index}`,
}))
assert.deepEqual(splitStartupEventBatches(oversizedBatch).map((batch) => batch.length), [16, 16, 3],
  '预热与播放器阶段超过服务端上限时必须拆成不超过 16 条的批次')
assert.deepEqual(splitStartupEventBatches([
  ...oversizedBatch.slice(0, 2),
  { ...oversizedBatch[2], attemptId: 'other-attempt-123456' },
  ...oversizedBatch.slice(3, 5),
]).map((batch) => batch.length), [2, 1, 2],
  '不同启动 attempt 不能合并到同一批次')

console.log('✅ 启动兜底路线增量上报测试通过')
