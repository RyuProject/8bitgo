import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createAiGameImportJobApi } from '../src/services/aiGameImportJobApi.ts'

const calls = []
const job = { id: 'job-1', slug: 'soap-panic-nes', platform: 'nes', status: 'imported', assets: [] }
const client = {
  async get(...args) {
    calls.push(args)
    return args[0].includes('?') ? { items: [], nextCursor: 'next/one' } : { job }
  },
}
const service = createAiGameImportJobApi(client)

assert.deepEqual(await service.list({ status: 'needs_review', cursor: 'cursor/one', limit: 500 }), {
  items: [], nextCursor: 'next/one',
})
assert.deepEqual(await service.get('job/one'), job)
assert.deepEqual(calls, [
  ['/api/admin/ai-game-import/jobs?limit=100&status=needs_review&cursor=cursor%2Fone', true],
  ['/api/admin/ai-game-import/jobs/job%2Fone', true],
], '任务查看必须使用后台审核接口，游标与任务编号须编码')
await assert.rejects(service.get('   '), /任务编号不能为空/)

const invalidClient = { async get() { return { items: null } } }
await assert.rejects(createAiGameImportJobApi(invalidClient).list(), /列表格式无效/)

const [page, layout, routes, server, docs] = await Promise.all([
  readFile(new URL('../src/admin/AdminAiGameImportJobs.tsx', import.meta.url), 'utf8'),
  readFile(new URL('../src/admin/AdminLayout.tsx', import.meta.url), 'utf8'),
  readFile(new URL('../src/AppRoutes.tsx', import.meta.url), 'utf8'),
  readFile(new URL('../server/src/ai-game-import.js', import.meta.url), 'utf8'),
  readFile(new URL('../docs/ai-game-import.md', import.meta.url), 'utf8'),
])
assert.ok(layout.includes("to: '/admin/ai-import-jobs', label: 'AI 入库任务', need: 'games:review'"), '任务详情只给有审核权限的后台用户')
assert.ok(routes.includes('path="ai-import-jobs"'), '任务页必须注册后台路由')
assert.ok(page.includes('已传到私有暂存区'), '界面要区分私有暂存和正式 R2')
assert.ok(page.includes('已写入正式 R2'), '界面要明确显示正式对象是否存在')
assert.ok(page.includes('自动开机验证'), '界面要揭示摘要校验不能代替模拟器开局')
assert.ok(server.includes('NES ROM 缺少 iNES/NES 2.0 文件头'), '无 iNES 头必须提供可操作的失败原因')
assert.ok(docs.includes('前四个字节应为十六进制 `4E 45 53 1A`'), '上传规范需明确要求完整 iNES 头')

console.log('AI 入库任务：审核权限、列表/详情请求、分页编码、R2 状态、NES 头部诊断通过')
