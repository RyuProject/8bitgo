#!/usr/bin/env node
/** 逐款放宽 Ruffle 脚本时限：只给登记过的游戏，且确实进了 Ruffle 配置（见 ruffle.ts 的 ruffleExecutionLimitFor）。 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const src = readFileSync(new URL('../src/emulator/adapters/ruffle.ts', import.meta.url), 'utf8')
const table = /RUFFLE_EXECUTION_LIMIT_SECONDS[^=]*=\s*\{([\s\S]*?)\}/.exec(src)
assert.ok(table, '找不到逐款时限表')
const entries = [...table[1].matchAll(/'([a-z0-9-]+)':\s*(\d+)/g)].map((m) => [m[1], Number(m[2])])
assert.deepEqual(entries, [['the-binding-of-isaac-wrath-of-the-lamb', 120]], '时限表只放实测出问题的游戏')
for (const [, seconds] of entries) assert.ok(seconds > 15 && seconds <= 300, '放宽值要大于默认 15 秒且有上限')
assert.match(src, /\.\.\.ruffleExecutionLimitFor\(flashCatalogSlug\),\n\s*\}/, '时限必须进 Ruffle 的 base 配置')
assert.match(src, /const flashCatalogSlug = options\.catalogSlug \?\? options\.gameSlug/, '本地地址与存档标识不同时仍应按目录游戏应用时限')
assert.match(src, /split\('~'\)\[0\]/, '多语言存档 slug（~rom-xx）也要命中同一款游戏')
assert.doesNotMatch(src.replace(/RUFFLE_EXECUTION_LIMIT_SECONDS[\s\S]*?\n\}/, ''), /maxExecutionDuration:\s*\d/, '全站默认不改')
console.log('test-ruffle-execution-limit: ok')
