#!/usr/bin/env node
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { createStartupProgressReporter } from '../public/web/cs16/startup-progress.js'

const bridgeSource = readFileSync(new URL('../public/html5-api/8bitgo-runtime-bridge.js', import.meta.url), 'utf8')

function bootBridge() {
  let clock = 0
  let nextId = 1
  const timers = new Map()
  const messages = []
  const parent = { postMessage: (data, origin) => messages.push({ ...data, origin }) }
  const doc = {
    referrer: 'https://8bitgo.com/games/counter-strike-16',
    visibilityState: 'visible',
    currentScript: { dataset: {}, getAttribute: () => '' },
    documentElement: {},
    querySelector: () => null,
    addEventListener() {},
    removeEventListener() {},
  }
  const win = {
    parent,
    document: doc,
    performance: { now: () => clock },
    setTimeout: (fn, ms) => { const id = nextId++; timers.set(id, { at: clock + ms, fn }); return id },
    clearTimeout: (id) => timers.delete(id),
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: (fn) => win.setTimeout(fn, 16),
  }
  vm.runInContext(bridgeSource, vm.createContext({ window: win, document: doc, URL, Math, Number, Object, Date, Infinity }))
  const advance = (ms) => {
    const end = clock + ms
    for (;;) {
      let due = null
      for (const [id, timer] of timers) if (timer.at <= end && (!due || timer.at < due[1].at)) due = [id, timer]
      if (!due) break
      timers.delete(due[0])
      clock = due[1].at
      due[1].fn()
    }
    clock = end
  }
  return { api: win.EightBitGoBridge, advance, messages, now: () => clock }
}

let clock = 0
let active = true
let reports = 0
const reportProgress = createStartupProgressReporter({
  report: () => { reports++ },
  shouldReport: () => active,
  now: () => clock,
})

assert.equal(reportProgress(), true, '第一批真实下载字节应续上层启动预算')
assert.equal(reports, 1)
clock = 999
assert.equal(reportProgress(), false, '高频流块应节流，避免逐块 postMessage')
clock = 1000
assert.equal(reportProgress(), true, '持续收包每秒最多续报一次')
assert.equal(reports, 2)
active = false
clock = 2000
assert.equal(reportProgress(), false, '首帧就绪或终态后不再伪造启动进度')
assert.equal(reports, 2)

const source = readFileSync(new URL('../public/web/cs16/cs16.js', import.meta.url), 'utf8')
assert.match(source, /window\.__probe\.net\.byUrl\[key\].*?scheduleProgressRender\(\)\s*reportStartupProgress\(\)/s,
  '真实网络字节必须续报 HTML5 生命周期桥')
assert.match(source, /\(\{ files, bytes \}\) => \{\s*reportStartupProgress\(\)/,
  '流式 TAR 解包写入进展也必须续报，覆盖下载后的真实处理进展')
assert.match(source, /shouldReport:\s*\(\) => started && !firstFrameReady && !failureReported/,
  '进度续报必须局限在开局到可玩/失败之前')

const bridge = bootBridge()
let loading = true
const reportToBridge = createStartupProgressReporter({
  report: () => bridge.api.reportProgress(),
  shouldReport: () => loading,
  now: bridge.now,
})
for (let second = 0; second < 230; second++) {
  reportToBridge() // 模拟真实流按秒到达资源字节
  bridge.advance(1000)
}
assert.equal(bridge.messages.some(({ type }) => type === 'failed'), false,
  '超过 120 秒仍持续收到真实资源时，不得被启动看门狗误判超时')
bridge.api.reportPlayable()
loading = false
reportToBridge()
bridge.advance(121_000)
assert.equal(bridge.messages.some(({ type }) => type === 'failed'), false,
  '进入可玩状态后，停止续报且不得再出现开局超时')

console.log('CS16 启动进度回归通过：只按真实下载/解包进度续报并节流，首帧/失败后停止')
