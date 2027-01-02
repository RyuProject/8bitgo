#!/usr/bin/env node
/**
 * Pages 网页游戏的生命周期桥（public/html5-api/8bitgo-runtime-bridge.js）的就绪预算。
 *
 *   npm run test:html5-runtime-bridge
 *
 * 2026-11-18 植物大战僵尸（日本 6.8Mbps，诊断包 #1220）：首次要下约 93MB，桥从安装起固定 120 秒，
 * 下载途中就报失败，播放器重试后又死一次。现在预算是「连续 120 秒没有进展」：游戏报进度就重新给满。
 * 这里用假时钟真跑一遍桥的源码。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { isWebglContextLostText } from '../src/emulator/webglSupport.ts'
import { dispatchHtml5RuntimeSignal, html5RuntimeSignal } from '../src/emulator/html5Lifecycle.ts'

const source = readFileSync(new URL('../public/html5-api/8bitgo-runtime-bridge.js', import.meta.url), 'utf8')

function boot() {
  let clock = 0
  let nextId = 1
  const timers = new Map()
  const messages = []
  const parent = { postMessage: (data, origin) => messages.push({ ...data, origin }) }
  const doc = {
    referrer: 'https://8bitgo.com/games/plants-vs-zombies-web',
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
  const ctx = vm.createContext({ window: win, document: doc, URL, Math, Number, Object, Date, Infinity })
  vm.runInContext(source, ctx, { filename: '8bitgo-runtime-bridge.js' })
  const advance = (ms) => {
    const end = clock + ms
    for (;;) {
      let due = null
      for (const [id, t] of timers) if (t.at <= end && (!due || t.at < due[1].at)) due = [id, t]
      if (!due) break
      timers.delete(due[0])
      clock = due[1].at
      due[1].fn()
    }
    clock = end
  }
  const failures = () => messages.filter((m) => m.type === 'failed')
  return { api: win.EightBitGoBridge, advance, messages, failures }
}

function bootReadySelector({ initiallyReady = false, stallFrames = false } = {}) {
  let clock = 0
  let nextId = 1
  let selectorMatches = initiallyReady
  const timers = new Map()
  const messages = []
  const parent = { postMessage: (data, origin) => messages.push({ ...data, origin }) }
  const doc = {
    referrer: 'https://8bitgo.com/games/plants-vs-zombies-web',
    visibilityState: 'visible',
    currentScript: { dataset: { readySelector: 'body.game-mode canvas#canvas' }, getAttribute: () => '' },
    documentElement: {},
    querySelector: (selector) => selector === 'body.game-mode canvas#canvas' && selectorMatches ? {} : null,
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
    requestAnimationFrame: stallFrames ? () => nextId++ : (fn) => win.setTimeout(fn, 16),
  }
  const ctx = vm.createContext({ window: win, document: doc, URL, Math, Number, Object, Date, Infinity })
  vm.runInContext(source, ctx, { filename: '8bitgo-runtime-bridge.js' })
  const advance = (ms) => {
    const end = clock + ms
    for (;;) {
      let due = null
      for (const [id, t] of timers) if (t.at <= end && (!due || t.at < due[1].at)) due = [id, t]
      if (!due) break
      timers.delete(due[0])
      clock = due[1].at
      due[1].fn()
    }
    clock = end
  }
  return {
    api: win.EightBitGoBridge,
    advance,
    messages,
    setSelectorMatches: (value) => { selectorMatches = value },
  }
}

let passed = 0
function test(name, fn) {
  try {
    fn()
    passed++
    console.log(`  ✓ ${name}`)
  } catch (err) {
    console.error(`  ✖ ${name}`)
    throw err
  }
}

console.log('网页游戏生命周期桥：就绪预算')

test('不报进度的游戏照旧：120 秒没有可玩信号就报失败', () => {
  const b = boot()
  b.advance(119_000)
  assert.equal(b.failures().length, 0)
  b.advance(2_000)
  assert.equal(b.failures().length, 1)
  assert.match(b.failures()[0].detail, /120 秒/)
})

test('慢网一直在下载：每次报进度都重新给满，230 秒也不判死', () => {
  const b = boot()
  for (let t = 0; t < 230; t += 10) {
    b.api.reportProgress(t / 230)
    b.advance(10_000)
  }
  assert.equal(b.failures().length, 0)
  b.api.reportPlayable()
  assert.ok(b.messages.some((m) => m.type === 'game-playable'))
  b.advance(300_000)
  assert.equal(b.failures().length, 0, '可玩之后不能再报超时')
})

test('显式就绪选择器即使错过 DOM 变化，也会被低频兜底探测到', () => {
  const b = bootReadySelector()
  b.advance(1_000)
  b.setSelectorMatches(true)
  b.advance(1_000)
  assert.ok(b.messages.some((m) => m.type === 'game-playable'))
  assert.equal(b.api.getState().playable, true)
})

test('游戏动画帧停滞时，有界计时器仍能确认持续存在的就绪节点', () => {
  const b = bootReadySelector({ initiallyReady: true, stallFrames: true })
  b.advance(499)
  assert.equal(b.api.getState().playable, false)
  b.advance(2)
  assert.equal(b.api.getState().playable, true)
  assert.ok(b.messages.some((m) => m.type === 'game-playable'))
})

test('进度停了：从最后一次进展算 120 秒才报失败', () => {
  const b = boot()
  b.advance(100_000)
  b.api.reportProgress(0.4)
  b.advance(119_000)
  assert.equal(b.failures().length, 0)
  b.advance(2_000)
  assert.equal(b.failures().length, 1)
})

test('进度转告父页按秒节流，并钳到 0~1；只发给已确认的本站父页', () => {
  const b = boot()
  b.api.reportProgress(0.1)
  b.api.reportProgress(0.2)
  b.api.reportProgress(0.3)
  b.advance(1_000)
  b.api.reportProgress(7)
  const progress = b.messages.filter((m) => m.type === 'progress')
  assert.deepEqual(progress.map((m) => m.detail), [0.1, 1])
  assert.ok(progress.every((m) => m.origin === 'https://8bitgo.com'))
})

test('父页协议：progress 带比例，非数字的比例丢掉，其它类型不受影响', () => {
  const base = { source: '8bitgo-runtime-bridge', version: 1 }
  assert.deepEqual(html5RuntimeSignal({ ...base, type: 'progress', detail: 0.42 }), { type: 'progress', ratio: 0.42 })
  assert.deepEqual(html5RuntimeSignal({ ...base, type: 'progress', detail: 'x' }), { type: 'progress' })
  assert.deepEqual(html5RuntimeSignal({ ...base, type: 'progress', detail: 3 }), { type: 'progress', ratio: 1 })
  assert.deepEqual(html5RuntimeSignal({ ...base, type: 'failed', detail: 'boom' }), { type: 'failed', detail: 'boom' })
  assert.equal(html5RuntimeSignal({ ...base, type: 'eval' }), null)
})

test('PvZ 自动加载器在更新进度条时报给桥', () => {
  for (const file of ['scripts/pvz-web/autoplay-snippet.html', 'public/web/PvZ/cn/index.html', 'public/web/PvZ/en/index.html', 'public/web/PvZ/de/index.html', 'public/web/PvZ/fr/index.html', 'public/web/PvZ/es/index.html', 'public/web/PvZ/it/index.html']) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
    assert.ok(text.includes('bridge.reportProgress(p)'), `${file} 没有把下载进度报给生命周期桥`)
  }
})

test('父页分派：progress 只喂看门狗，绝不当失败；只有 failed 才报错（#1590 合并回归）', () => {
  const base = { source: '8bitgo-runtime-bridge', version: 1 }
  const calls = []
  let playableState = false
  const handlers = {
    hasPlayableState: () => playableState,
    progress: (ratio) => calls.push(['progress', ratio]),
    firstFrame: () => calls.push(['firstFrame']),
    playable: () => { playableState = true; calls.push(['playable']) },
    firstInteraction: () => calls.push(['firstInteraction']),
    failed: (detail) => calls.push(['failed', detail]),
  }
  for (const type of ['progress', 'first-frame', 'game-playable', 'first-interaction']) {
    dispatchHtml5RuntimeSignal(html5RuntimeSignal({ ...base, type, detail: 0.5 }), handlers)
  }
  assert.equal(calls.filter(([k]) => k === 'failed').length, 0, '非 failed 信号不能落进失败分支')
  assert.deepEqual(calls[0], ['progress', 0.5])
  dispatchHtml5RuntimeSignal(html5RuntimeSignal({ ...base, type: 'failed' }), handlers)
  assert.equal(calls.filter(([k]) => k === 'failed').length, 0, '桥超时不能推翻适配器已经确认的可玩状态')
  assert.ok(calls.some(([k]) => k === 'playable'))
  const waitingHandlers = { ...handlers, hasPlayableState: () => false }
  dispatchHtml5RuntimeSignal(html5RuntimeSignal({ ...base, type: 'failed' }), waitingHandlers)
  assert.deepEqual(calls.at(-1), ['failed', 'HTML5 游戏报告启动失败'], '尚未可玩时仍需报告真实启动失败')
  const adapter = readFileSync(new URL('../src/emulator/adapters/html5.ts', import.meta.url), 'utf8')
  assert.ok(adapter.includes('dispatchHtml5RuntimeSignal(signal'), 'HTML5 适配器必须经显式分派处理桥消息')
  assert.ok(adapter.includes('hasPlayableState: () => playable'), 'HTML5 适配器必须把自身的可玩状态交给桥消息分派器')
  assert.ok(!/else options\.onError\?\.\(signal\.detail/.test(adapter), '不能再用 else 把未知信号当失败')
})

test('WebGL 上下文创建后已丢失：三家浏览器都认得，换干净页面而不是原地重试', () => {
  for (const text of [
    "null is not an object (evaluating 'gl.getContextAttributes().antialias')",
    "Cannot read properties of null (reading 'antialias')",
    'gl.getContextAttributes() is null',
  ]) assert.equal(isWebglContextLostText(text), true, text)
  for (const text of [
    'null function or function signature mismatch',
    "null is not an object (evaluating 'window.parent.postMessage')",
    "Cannot read properties of null (reading 'postMessage')",
    'WebGL not available',
  ]) assert.equal(isWebglContextLostText(text), false, text)
  const adapter = readFileSync(new URL('../src/emulator/adapters/html5.ts', import.meta.url), 'utf8')
  assert.match(adapter, /onError\?\.\(getT\(\)\.runtime\.webglContextLost, 'config'\)/)
  const player = readFileSync(new URL('../src/emulator/EmulatorPlayer.tsx', import.meta.url), 'utf8')
  assert.match(player, /\(webglContextLost \|\| isMemoryPressureMessage\(failureReason\)\)[\s\S]{0,200}cleanPageRetryUrl/)
})

console.log(`✓ 网页游戏生命周期桥 ${passed} 项通过`)
