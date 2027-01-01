import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { classifyLiveNetwork, observeLiveNetwork } from '../src/emulator/liveNetwork.ts'

assert.equal(classifyLiveNetwork({}), 'good', '浏览器没给数据时不能报网络差')
assert.equal(classifyLiveNetwork({ rttMs: 299, loss: 0.029 }), 'good')
assert.equal(classifyLiveNetwork({ rttMs: 300 }), 'fair')
assert.equal(classifyLiveNetwork({ bandwidthLimited: true }), 'fair')
assert.equal(classifyLiveNetwork({ loss: 0.1 }), 'poor')
assert.equal(classifyLiveNetwork({ rttMs: 600 }), 'poor')

let state = { level: 'good' }
state = observeLiveNetwork(state, { loss: 0.2 })
assert.equal(state.level, 'good', '单次抖动不换图标')
assert.equal(observeLiveNetwork(state, {}).level, 'good')
state = observeLiveNetwork(state, { loss: 0.2 })
assert.equal(state.level, 'poor', '连续两次才降档')
assert.equal(observeLiveNetwork(state, { loss: 0.2 }), state, '没变化时保留引用，不触发重渲染')

const controls = readFileSync(new URL('../src/emulator/LiveControls.tsx', import.meta.url), 'utf8')
assert.match(controls, /if \(phase === 'off'\) \{\s+setRetryNonce/, '「重试直播」必须真的重试，不能变成不公开')
assert.match(controls, /viewers, networkLevel, btnLabel/, '信号格变化要交给播放器')
const chat = readFileSync(new URL('../src/emulator/LiveChat.tsx', import.meta.url), 'utf8')
assert.match(chat, /match && !\(live && isOnAir\(live\)\)/, '在播时联机开关已拼进直播按钮，不能再画一颗')
console.log('✓ 直播按钮：网络分级、两次确认、重试与联机接线')
