import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { ndsWfcByteBudgetAllows } from '../src/nds-wfc.js'

const limit = 4 * 1024 * 1024
const budget = { updatedAt: 0, tokens: limit }

assert.equal(ndsWfcByteBudgetAllows(budget, limit, 0, limit), true,
  '单局初始突发额度应能通过')
assert.equal(ndsWfcByteBudgetAllows(budget, limit, 999, limit), false,
  '整秒边界前只按实际经过时间补充令牌，不能整秒重置')
assert.equal(ndsWfcByteBudgetAllows(budget, limit, 1_000, limit), true,
  '经过一秒后应按真实速率恢复一份预算，而不是永久关闭')
assert.equal(budget.tokens, 0)

const shared = { updatedAt: 10_000, tokens: limit }
assert.equal(ndsWfcByteBudgetAllows(shared, limit / 2, 10_000, limit), true)
assert.equal(ndsWfcByteBudgetAllows(shared, limit / 2, 10_000, limit), true,
  '多条 socket 必须共用同一方向的会话预算')
assert.equal(ndsWfcByteBudgetAllows(shared, 1, 10_000, limit), false,
  '跨 socket 合计超过突发额度必须被拦下')
assert.equal(ndsWfcByteBudgetAllows({ updatedAt: 10_000, tokens: limit }, 1, 10_000, limit), true,
  '不同会话彼此独立')

const backwards = { updatedAt: 20_000, tokens: 0 }
assert.equal(ndsWfcByteBudgetAllows(backwards, 1, 10_000, limit), false,
  '系统时钟回拨不能额外发放令牌')
assert.equal(ndsWfcByteBudgetAllows({ updatedAt: 0, tokens: limit }, -1, 1, limit), false)
assert.equal(ndsWfcByteBudgetAllows({ updatedAt: 0, tokens: limit }, Number.NaN, 1, limit), false)

const source = readFileSync(new URL('../src/nds-wfc.js', import.meta.url), 'utf8')
assert.match(source, /ndsWfcByteBudgetAllows\(session\.clientByteBudget, message\.length, now, sessionByteLimit\)/,
  '浏览器发往中继的多 socket 流量必须共用会话预算')
assert.match(source, /ndsWfcByteBudgetAllows\(session\.serverByteBudget, data\.length, Date\.now\(\), sessionByteLimit\)/,
  'UDP 上游发往浏览器的多 socket 流量必须共用会话预算')
assert.match(source, /upstream\.on\('data',[\s\S]{0,220}if \(!admitDownstream\(data\)\) return/,
  'TCP 上游回包必须经过同一个会话级下行预算，不能绕过 UDP 使用的闸门')

console.log('NDS WFC 会话级双向平滑带宽预算回归通过')
