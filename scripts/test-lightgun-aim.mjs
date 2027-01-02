/**
 * 光枪街机（《死亡之屋》《VR 特警》）的鼠标 / 触屏瞄准：npm run test:lightgun-aim
 *
 * 守住实测踩过的四件事：
 *   · 核心的触屏档里扳机恒为按下，必须改绑，而且要写进这份 ROM 自己的存档目录
 *   · rwebinput 会再乘一次像素比，高分屏上准星会成倍偏出去
 *   · 鼠标按下 / 松开也带坐标，漏拦的话右键换弹会被拉回原位白打一枪
 *   · 先瞄准、隔一会儿再扣扳机，短按也要按住几帧
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const { MAME_LIGHTGUN_SETS, isLightgunRomset } = await import('../shared/lightgun-sets.js')
const { installLightgunAim, isLightgunGame, lightgunTriggerCfg, lightgunVirtualPad, LIGHTGUN_CORE_OPTIONS, LIGHTGUN_RELOAD_ID } =
  await import('../src/emulator/lightgunAim.ts')
const { inferNetplayPlayers } = await import('../server/src/netplay-auto.js')

let passed = 0
const check = async (name, fn) => { await fn(); passed++; console.log(`  ✓ ${name}`) }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

class FakeEvent {
  constructor(type, init = {}) { Object.assign(this, { type, cancelable: true, prevented: false, stopped: false }, init) }
  preventDefault() { this.prevented = true }
  stopImmediatePropagation() { this.stopped = true }
}
class Node {
  constructor(cls = '', parentElement = null) { this.cls = cls; this.parentElement = parentElement; this.style = {}; this.on = new Map() }
  addEventListener(type, fn) { this.on.set(type, [...(this.on.get(type) ?? []), fn]) }
  removeEventListener(type, fn) { this.on.set(type, (this.on.get(type) ?? []).filter((f) => f !== fn)) }
  closest(selector) {
    const names = selector.split(',').map((s) => s.trim().replace(/^\./, ''))
    for (let node = this; node; node = node.parentElement) if (names.some((n) => node.cls.split(' ').includes(n))) return node
    return null
  }
  emit(type, init) { const e = new FakeEvent(type, init); for (const fn of this.on.get(type) ?? []) fn(e); return e }
  count() { return [...this.on.values()].reduce((n, list) => n + list.length, 0) }
}

function setup({ dpr = 1, width = 800, cssWidth = 800, busy } = {}) {
  const win = Object.assign(new Node(), { devicePixelRatio: dpr, MouseEvent: FakeEvent, setTimeout })
  const parent = new Node('ejs_parent')
  const wrap = new Node('ejs_canvas_parent', parent)
  const canvas = new Node('ejs_canvas', wrap)
  const ratio = width / cssWidth
  Object.assign(canvas, { width, height: 600 * ratio, getBoundingClientRect: () => ({ left: 10, top: 20, width: cssWidth, height: 600 }) })
  const log = []
  // 与 rwebinput 一致：坐标相对画布、乘像素比后当成画布像素
  canvas.dispatchEvent = (e) => log.push(['aim', Math.round((e.clientX - 10) * dpr), Math.round((e.clientY - 20) * dpr)])
  const aim = installLightgunAim({ canvas, parent, win, busy, input: (p, i, v) => log.push(['b', p, i, v]) })
  return { win, parent, wrap, canvas, log, aim }
}
const press = (env, target, init) => env.parent.emit('pointerdown', { target, button: 0, pointerId: 1, pointerType: 'mouse', ...init })

await check('名单只认光枪 set，且只对 mame-current 生效', () => {
  assert.deepEqual([...MAME_LIGHTGUN_SETS], ['hotd', 'hotdo', 'hotdp', 'vcop', 'vcopa', 'vcop2'])
  assert.equal(isLightgunRomset('roms/arcade/hotd.zip?romv=x'), true)
  assert.equal(isLightgunRomset('doa.zip'), false)
  assert.equal(isLightgunGame('arcade', 'mame-current', ['roms/arcade/vcop2.zip']), true)
  assert.equal(isLightgunGame('arcade', 'fbneo', ['roms/arcade/vcop2.zip']), false)
  assert.equal(isLightgunGame('nes', 'mame-current', ['hotd.zip']), false)
  assert.equal(inferNetplayPlayers({ platform: 'arcade', romKeys: ['roms/arcade/hotd.zip'] }, () => 2), 1)
})

await check('扳机改绑写进这份 ROM 隔离出来的存档目录', () => {
  const cfg = lightgunTriggerCfg('hotd', 'x = "1"\nsavefile_directory = "/data/saves/8bg-arcade-v1-abc"\n')
  assert.equal(cfg.path, '/data/saves/8bg-arcade-v1-abc/MAME/mame/cfg/hotd.cfg')
  assert.match(cfg.text, /system name="hotd"/)
  assert.match(cfg.text, /type="P1_BUTTON1" mask="1" defvalue="1"><newseq type="standard">JOYCODE_1_BUTTON1</)
  assert.match(cfg.text, /type="P2_BUTTON1" mask="2" defvalue="2"><newseq type="standard">JOYCODE_2_BUTTON1</)
  assert.doesNotMatch(cfg.text, /GUNCODE/)
  assert.equal(LIGHTGUN_CORE_OPTIONS.mame_lightgun_mode, 'touchscreen')
  assert.equal(LIGHTGUN_CORE_OPTIONS.mame_mouse_enable, 'disabled')
})

await check('鼠标左键：准星落在指针上，再扣扳机，短按也按住', async () => {
  const env = setup()
  press(env, env.canvas, { clientX: 410, clientY: 320 })
  env.win.emit('pointerup', { pointerId: 1, target: env.canvas })
  await sleep(150)
  assert.deepEqual(env.log, [['aim', 400, 300], ['b', 0, 0, 1], ['b', 0, 0, 0]])
  env.aim.dispose()
})

await check('像素比与画布实际像素不一致时按比例折算', async () => {
  for (const [dpr, width] of [[2, 800], [2, 1600], [2.6, 800], [1, 800]]) {
    const env = setup({ dpr, width })
    env.win.emit('pointermove', { pointerType: 'mouse', pointerId: 1, target: env.canvas, clientX: 210, clientY: 170 })
    assert.deepEqual(env.log, [['aim', width / 4, (width * 0.75) / 4]], `dpr ${dpr} / ${width}px`)
    env.aim.dispose()
  }
})

await check('触屏：触点落在画布外层容器也算，先瞄准后开枪', async () => {
  const env = setup()
  press(env, env.wrap, { pointerType: 'touch', clientX: 110, clientY: 120 })
  await sleep(10)
  assert.deepEqual(env.log, [['aim', 100, 100]], '扳机要等准星到位')
  await sleep(50)
  assert.deepEqual(env.log.at(-1), ['b', 0, 0, 1])
  env.win.emit('pointerup', { pointerId: 1 })
  await sleep(80)
  assert.deepEqual(env.log.at(-1), ['b', 0, 0, 0])
  assert.equal(env.parent.emit('touchstart', { target: env.wrap }).prevented, true)
  env.aim.dispose()
})

await check('右键换弹：挪到角上开一枪再挪回来，期间原生鼠标事件不许进核心', async () => {
  const env = setup()
  env.win.emit('pointermove', { pointerType: 'mouse', pointerId: 1, target: env.canvas, clientX: 410, clientY: 320 })
  env.log.length = 0
  press(env, env.canvas, { button: 2, clientX: 410, clientY: 320 })
  for (const type of ['mousedown', 'mouseup', 'mousemove']) assert.equal(env.parent.emit(type, { target: env.canvas }).stopped, true, type)
  assert.equal(env.parent.emit('contextmenu', { target: env.canvas }).prevented, true)
  await sleep(250)
  assert.deepEqual(env.log, [['aim', 1, 1], ['b', 0, 0, 1], ['b', 0, 0, 0], ['aim', 400, 300]])
  env.aim.dispose()
})

await check('换弹键与 R 键换弹；引擎按键、弹窗与暂停时不接管', async () => {
  let paused = false
  const env = setup({ busy: () => paused })
  const pad = new Node('ejs_virtualGamepad_parent', env.parent)
  const reload = new Node(`ejs_virtualGamepad_button b_${LIGHTGUN_RELOAD_ID}`, pad)
  press(env, reload, { pointerType: 'touch' })
  await sleep(200)
  assert.deepEqual(env.log.filter((x) => x[0] === 'b'), [['b', 0, 0, 1], ['b', 0, 0, 0]])
  env.log.length = 0
  assert.equal(env.parent.emit('keydown', { code: 'KeyR', target: env.parent }).prevented, true)
  await sleep(200)
  assert.equal(env.log.filter((x) => x[0] === 'b').length, 2)
  env.log.length = 0
  press(env, new Node('ejs_virtualGamepad_button b_arc_coin', pad), { pointerType: 'touch' })
  paused = true
  press(env, env.canvas, { clientX: 100, clientY: 100 })
  await sleep(80)
  assert.deepEqual(env.log, [])
  env.aim.dispose()
})

await check('销毁后松开扳机、监听清空', () => {
  const env = setup()
  env.aim.dispose()
  assert.deepEqual(env.log.at(-1), ['b', 0, 0, 0])
  assert.equal(env.parent.count() + env.win.count(), 0)
})

await check('接线：核心选项、改绑时机、安装与清理、按键说明', () => {
  assert.equal(lightgunVirtualPad('换弹')[0].id, LIGHTGUN_RELOAD_ID)
  const adapter = readFileSync('src/emulator/adapters/emulatorjs.ts', 'utf8')
  assert.match(adapter, /lightgun \? LIGHTGUN_CORE_OPTIONS/)
  assert.match(adapter, /if \(lightgun\) installLightgunInput\(win\)/)
  assert.match(adapter, /lightgunAim\?\.dispose\(\)/)
  assert.ok(adapter.indexOf('if (lightgun) writeLightgunCfg(emu)') > adapter.indexOf('bindArcadeSaveIdentity?.(emu)'), '存档目录定下来之后才能写')
  for (const file of ['src/emulator/EmulatorPlayer.tsx', 'src/pages/GameDetailPage.tsx']) assert.match(readFileSync(file, 'utf8'), /lightgun=\{isLightgunGame\(/)
})

await check('《死亡之屋》读档会卡死：关掉即时存档，按键说明不摆 F2 / F4', async () => {
  const { isMameStateBroken } = await import('../src/lib/mameStateSupport.ts')
  for (const set of ['hotd', 'hotdo', 'hotdp']) assert.equal(isMameStateBroken('arcade', 'mame-current', [`roms/arcade/${set}.zip.8bg`]), true)
  for (const set of ['vcop', 'doa', 'tekken']) assert.equal(isMameStateBroken('arcade', 'mame-current', [`${set}.zip`]), false)
  assert.equal(isMameStateBroken('arcade', 'fbneo', ['hotd.zip']), false)
  const adapter = readFileSync('src/emulator/adapters/emulatorjs.ts', 'utf8')
  assert.match(adapter, /if \(isMameStateBroken\(options\.platform, core, \[mameRomset\]\)\) \{\s*caps\.delete\('saveState'\)/)
  assert.doesNotMatch(adapter, /caps\.add\('saveState'\)/, '摘掉之后不能再被加回来')
  assert.match(readFileSync('src/components/game/KeymapCards.tsx', 'utf8'), /runtimeId !== 'html5' && !noSaveState/)
  assert.match(readFileSync('src/pages/GameDetailPage.tsx', 'utf8'), /noSaveState=\{isMameStateBroken\(/)
})

console.log(`光枪瞄准回归：${passed} 项通过`)
