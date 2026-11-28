import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { ndsWfcByteBudgetAllows } from '../src/nds-wfc.js'

const budget = { second: -1, bytes: 0 }
const limit = 4 * 1024 * 1024

assert.equal(ndsWfcByteBudgetAllows(budget, 3 * 1024 * 1024, 1_000, limit), true)
assert.equal(ndsWfcByteBudgetAllows(budget, 1 * 1024 * 1024, 1_999, limit), true,
  '拆在多条 socket 上的流量仍共用本秒预算，且恰好到上限可通过')
assert.equal(budget.bytes, limit)
assert.equal(ndsWfcByteBudgetAllows(budget, 1, 1_999, limit), false,
  '多连接合计超出会话预算后必须拒收')
assert.equal(ndsWfcByteBudgetAllows(budget, 1, 2_000, limit), true,
  '新的一秒应释放旧预算，持续游戏不会永久限流')
assert.equal(budget.bytes, 1)
assert.equal(ndsWfcByteBudgetAllows({ second: 2, bytes: 0 }, 1, 2_000, limit), true,
  '每局各自计量，不互相影响')
assert.equal(ndsWfcByteBudgetAllows(budget, -1, 2_000, limit), false)
assert.equal(ndsWfcByteBudgetAllows(budget, Number.NaN, 2_000, limit), false)

const source = readFileSync(new URL('../src/nds-wfc.js', import.meta.url), 'utf8')
assert.match(source, /ndsWfcByteBudgetAllows\(session\.clientByteBudget, message\.length, now\)/,
  '浏览器发往中继的多 socket 流量必须共用会话预算')
assert.match(source, /ndsWfcByteBudgetAllows\(session\.serverByteBudget, data\.length\)/,
  '上游发往浏览器的多 socket 流量也必须共用会话预算')

console.log('NDS WFC 会话级双向带宽预算回归通过')
