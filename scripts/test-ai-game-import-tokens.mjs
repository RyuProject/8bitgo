import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createAiGameImportTokenApi } from '../src/services/aiGameImportTokenApi.ts'
import { aiGameImportTokenState, formatAiImportTokenDate } from '../src/admin/aiGameImportTokenModel.ts'

const calls = []
const minted = {
  id: 'token-1', name: 'catalog-agent', token: `8bgai1_${'a'.repeat(64)}`,
  scopes: ['jobs:write', 'assets:upload'], expiresInDays: 7,
}
const client = {
  async get(...args) {
    calls.push(['GET', ...args])
    return { items: [{ id: 'token-1', name: 'catalog-agent' }] }
  },
  async post(...args) {
    calls.push(['POST', ...args])
    return { token: minted }
  },
  async del(...args) {
    calls.push(['DELETE', ...args])
    return { id: 'token-1', revoked: true }
  },
}

const service = createAiGameImportTokenApi(client)
assert.equal((await service.list()).length, 1)
assert.deepEqual(await service.create({ name: 'catalog-agent', expiresInDays: 7 }), { token: minted })
assert.deepEqual(await service.revoke('token/one'), { id: 'token-1', revoked: true })
assert.deepEqual(calls, [
  ['GET', '/api/admin/ai-game-import/tokens', true],
  ['POST', '/api/admin/ai-game-import/tokens', { name: 'catalog-agent', expiresInDays: 7 }, true],
  ['DELETE', '/api/admin/ai-game-import/tokens/token%2Fone', true],
], '所有操作都应走正确的后台受保护接口，撤销 ID 必须编码')

const now = Date.parse('2026-12-07T00:00:00.000Z')
assert.equal(aiGameImportTokenState({ expiresAt: '2026-12-08T00:00:00.000Z', revokedAt: null }, now), 'active')
assert.equal(aiGameImportTokenState({ expiresAt: '2026-12-07T00:00:00.000Z', revokedAt: null }, now), 'expired', '到期边界不能继续显示有效')
assert.equal(aiGameImportTokenState({ expiresAt: '2026-12-08T00:00:00.000Z', revokedAt: '2026-12-06T00:00:00.000Z' }, now), 'revoked', '撤销状态优先于到期状态')
assert.equal(aiGameImportTokenState({ expiresAt: 'bad date', revokedAt: null }, now), 'expired', '无效到期时间失败关闭')
assert.equal(formatAiImportTokenDate(null), '从未使用')
assert.equal(formatAiImportTokenDate('bad date'), '时间未知')

const [page, layout, routes, tokenApi] = await Promise.all([
  readFile(new URL('../src/admin/AdminAiGameImportTokens.tsx', import.meta.url), 'utf8'),
  readFile(new URL('../src/admin/AdminLayout.tsx', import.meta.url), 'utf8'),
  readFile(new URL('../src/AppRoutes.tsx', import.meta.url), 'utf8'),
  readFile(new URL('../src/services/aiGameImportTokenApi.ts', import.meta.url), 'utf8'),
])
assert.match(layout, /\/admin\/ai-import-tokens'[^\n]*need: 'site:manage'/, '后台导航必须与服务端凭据管理权限一致')
assert.match(routes, /path="ai-import-tokens"/, '新页面必须在后台路由注册')
assert.doesNotMatch(page, /localStorage|sessionStorage/, '完整 AI token 不得写入浏览器持久存储')
assert.match(page, /setIssued\(result\.token\)/, '创建响应中的完整 token 只进入一次性提示状态')
assert.match(page, /我已保存，隐藏 token/, '用户保存后必须能立即从页面清除明文 token')
assert.match(page, /window\.confirm/, '撤销前必须明确二次确认')
assert.match(page, /navigator\.clipboard\?\.writeText/, '页面提供一键复制，并对不支持剪贴板的环境降级')
const listedTokenType = tokenApi.slice(tokenApi.indexOf('export interface AiGameImportToken {'), tokenApi.indexOf('export interface MintedAiGameImportToken {'))
assert.doesNotMatch(listedTokenType, /\btoken\s*:/, '列表凭据类型不得包含可恢复的明文 token')

console.log('AI 入库凭据管理：API 合同、状态判断、权限导航、一次性显示与撤销确认通过')
