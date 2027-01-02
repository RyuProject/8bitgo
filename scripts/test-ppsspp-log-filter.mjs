// 《青空下的约定》每秒约 30 行「duplicate handler」：既不许刷控制台，也不许占诊断缓冲；其它错误照旧。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'

const source = readFileSync(new URL('../src/emulator/adapters/ppsspp.ts', import.meta.url), 'utf8')
const from = source.indexOf('  const NOISY_CORE_LINE')
const to = source.indexOf("  iframe.addEventListener('load'", from)
assert.ok(from > 0 && to > from, '找不到核心日志过滤代码')
const kept = []
const tap = new Function('diagLog', `${stripTypeScriptTypes(source.slice(from, to))}\nreturn tapFrameConsole`)((...args) => kept.push(args.slice(2).join(' ')))

const printed = []
const console_ = Object.fromEntries(['error', 'warn', 'log', 'info'].map((level) => [level, (...args) => printed.push(args.join(' '))]))
tap({ console: console_ })

const noise = (ms) => `\u001b[0m\u001b[91m58:06:${ms} user_main    E[SCEINTC]: HLE/sceKernelInterrupt.cpp:515 SCE_KERNEL_ERROR_FOUND_HANDLER=sceKernelRegisterSubIntrHandler(0000001e, 00000001, 08903dc4, 00000000): duplicate handler`
for (let i = 0; i < 200; i++) console_.error('[ppsspp]', noise(i))
assert.deepEqual([printed.length, kept.length], [0, 0])

const real = 'E[SCEINTC]: HLE/sceKernelInterrupt.cpp:499 sceKernelRegisterSubIntrHandler(000000ff, 0, 0, 0): invalid interrupt'
console_.error('[ppsspp]', real)
console_.error('[ppsspp]', 'Range request failed: HTTP 0')
assert.equal(printed.length, 2, '同一函数的其它错误、读盘错误都要照常显示')
assert.equal(kept.length, 2)
console.log('✓ PSP 核心日志：重复登记回调的刷屏行已拦下，其它错误照常保留')
