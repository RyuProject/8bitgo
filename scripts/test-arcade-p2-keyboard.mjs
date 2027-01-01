import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { EJS_ARCADE_DEFAULT_CONTROLS } from '../src/lib/keymapData.ts'
import {
  ARCADE_P2_IDS, ARCADE_P2_PRESETS, ARCADE_PAIRED_KEYS, arcadeCodeForCombo, arcadeControlCode, arcadeKeyLabel,
  checkArcadeP2Keys, checkArcadePairedKeys, engineKeyLookup, isArcadeP2Key, loadArcadeP2Preference, readArcadeP2Keys,
  sameArcadeP2Keys, saveArcadeP2Preference, validArcadeP2Keys, hasArcadeP2GameOverride, setArcadeP2GameOverride,
  loadArcadeP2ManagedKeys, setArcadeP2ManagedKeys,
} from '../src/emulator/arcadeP2Keyboard.ts'

// 用仓库里的引擎默认值验证预设，避免升级引擎后悄悄撞上 1P 或快进键。
const source = readFileSync(new URL('../public/emulatorjs/emulator.min.js', import.meta.url), 'utf8')
const defaultsStart = source.indexOf('this.defaultControllers=')
const defaultsEnd = source.indexOf(',this.analogAxes=', defaultsStart)
const mapStart = source.indexOf('this.keyMap=')
const mapEnd = source.indexOf('}setupKeys()', mapStart)
assert.ok(defaultsStart > 0 && defaultsEnd > defaultsStart && mapStart > 0 && mapEnd > mapStart)
const stock = runInNewContext('(' + source.slice(defaultsStart + 'this.defaultControllers='.length, defaultsEnd) + ')')
const keyMap = runInNewContext('(' + source.slice(mapStart + 'this.keyMap='.length, mapEnd) + ')')
const lookup = value => typeof value === 'number' ? value : Number(Object.keys(keyMap).find(k => keyMap[k] === value) ?? -1)
const seats = structuredClone(stock)
for (const [seat, controls] of Object.entries(EJS_ARCADE_DEFAULT_CONTROLS)) {
  seats[seat] ??= {}
  for (const [id, control] of Object.entries(controls)) seats[seat][id] = { ...seats[seat][id], ...control }
}
const stockP2 = readArcadeP2Keys(seats, lookup)
assert.ok(sameArcadeP2Keys(stockP2, ARCADE_P2_PRESETS.numpad))
// 2026-12-31 线上事故：把引擎的 keyLookup 方法直接当回调传，丢了 this，所有街机开局收尾都中断。
// 用引擎里真实的方法验证，别用上面那个不依赖 this 的替身。
const lookupStart = source.indexOf('keyLookup(t){')
const lookupEnd = source.indexOf('}getAutofireInterval(', lookupStart)
assert.ok(lookupStart > 0 && lookupEnd > lookupStart)
const realEngine = { keyMap, ...runInNewContext('({' + source.slice(lookupStart, lookupEnd) + '}})') }
assert.throws(() => readArcadeP2Keys(seats, realEngine.keyLookup))
assert.ok(sameArcadeP2Keys(readArcadeP2Keys(seats, engineKeyLookup(realEngine)), ARCADE_P2_PRESETS.numpad))
assert.equal(engineKeyLookup(undefined), undefined)
const adapterSource = readFileSync(new URL('../src/emulator/adapters/emulatorjs.ts', import.meta.url), 'utf8')
assert.doesNotMatch(adapterSource, /\??\.keyLookup\b/, '适配器取查表函数一律走 engineKeyLookup')
for (const preset of Object.values(ARCADE_P2_PRESETS)) {
  assert.ok(validArcadeP2Keys(preset))
  for (const id of ARCADE_P2_IDS) {
    assert.ok(keyMap[preset[id]], `引擎不认识 ${preset[id]}`)
    assert.notEqual(arcadeKeyLabel(preset[id]), '—')
  }
  assert.equal(checkArcadeP2Keys(preset, seats, lookup, new Set()).ok, true)
}
assert.equal(isArcadeP2Key(229), false)
assert.equal(isArcadeP2Key(0), false)
assert.equal(arcadeCodeForCombo('Numpad8'), 104)
assert.equal(arcadeCodeForCombo('Digit8'), 56)
assert.equal(arcadeCodeForCombo('Shift+KeyB'), 0)
assert.equal(arcadeCodeForCombo('KeyB'), 66)
assert.equal(arcadeCodeForCombo('ArrowUp'), 38)
assert.equal(arcadeCodeForCombo('NumpadDivide'), 111)
assert.equal(arcadeControlCode('numpad 8', lookup), 104)
assert.equal(arcadeControlCode('unknown', lookup), 0)
assert.equal(checkArcadeP2Keys(ARCADE_P2_PRESETS.letters, seats, lookup, new Set([66])).reason, 'shortcut')
assert.equal(checkArcadeP2Keys({ ...ARCADE_P2_PRESETS.letters, 4: 66 }, seats, lookup, new Set()).reason, 'invalid')
assert.equal(checkArcadeP2Keys({ ...ARCADE_P2_PRESETS.letters, 4: 87 }, seats, lookup, new Set()).reason, 'conflict')
assert.equal(checkArcadeP2Keys(ARCADE_P2_PRESETS.letters, undefined, lookup, new Set()).reason, 'unavailable')
assert.equal(checkArcadePairedKeys(seats, lookup, new Set()).ok, true)
assert.equal(checkArcadePairedKeys(seats, lookup, new Set([73])).reason, 'shortcut')
assert.equal(checkArcadePairedKeys(seats, lookup, new Set(), { ...ARCADE_PAIRED_KEYS.p2, 4: 87 }).reason, 'invalid')
const pairedConflict = structuredClone(seats)
pairedConflict[0][12] = { value: 73 }
assert.deepEqual(checkArcadePairedKeys(pairedConflict, lookup, new Set()), { ok: false, reason: 'conflict', seat: 0, id: 12 })

// 直接调用仓库内引擎的键盘分发方法，确认按下和松开都只送到预期座位。
const changeStart = source.indexOf('keyChange(t){')
const changeEnd = source.indexOf('gamepadEvent(t){', changeStart)
assert.ok(changeStart > 0 && changeEnd > changeStart)
const engineMethod = runInNewContext('({' + source.slice(changeStart, changeEnd) + '})').keyChange
for (const [p1, p2] of [
  [null, ARCADE_P2_PRESETS.numpad], [null, ARCADE_P2_PRESETS.letters],
  [ARCADE_PAIRED_KEYS.p1, ARCADE_PAIRED_KEYS.p2],
]) {
  const controls = structuredClone(seats)
  if (p1) for (const id of ARCADE_P2_IDS) controls[0][id] = { ...controls[0][id], value: p1[id] }
  for (const id of ARCADE_P2_IDS) controls[1][id] = { ...controls[1][id], value: p2[id] }
  for (const seat of Object.values(controls)) for (const c of Object.values(seat)) c.value = lookup(c.value)
  const sent = []
  const engine = {
    controls, started: true, analogAxes: [16, 17, 18, 19, 20, 21, 22, 23],
    controlPopup: { parentElement: { parentElement: { getAttribute: () => '' } } },
    settingsMenu: { style: { display: 'none' } }, isPopupOpen: () => false,
    getSettingValue: () => 'disabled', isAutofireEnabled: () => false,
    gameManager: { simulateInput: (...args) => sent.push(args) },
  }
  for (const id of ARCADE_P2_IDS) {
    sent.length = 0
    for (const type of ['keydown', 'keyup']) engineMethod.call(engine, {
      type, keyCode: p2[id], repeat: false, preventDefault() {},
    })
    assert.deepEqual(sent, [[1, id, 1], [1, id, 0]])
  }
  if (p1) for (const id of ARCADE_P2_IDS) {
    sent.length = 0
    for (const type of ['keydown', 'keyup']) engineMethod.call(engine, {
      type, keyCode: p1[id], repeat: false, preventDefault() {},
    })
    assert.deepEqual(sent, [[0, id, 1], [0, id, 0]])
  }
}
for (const [seat, id] of [[0, 20], [1, 24], [2, 4], [3, 8]]) {
  const changed = structuredClone(seats)
  changed[seat] ??= {}
  changed[seat][id] = { value: 80 }
  const result = checkArcadeP2Keys(ARCADE_P2_PRESETS.letters, changed, lookup, new Set())
  assert.deepEqual(result, { ok: false, reason: 'conflict', seat, id })
}
const memory = new Map()
globalThis.localStorage = {
  getItem: k => memory.get(k) ?? null,
  setItem: (k, v) => memory.set(k, v),
  removeItem: k => memory.delete(k),
}
assert.equal(loadArcadeP2Preference(), null)
assert.equal(saveArcadeP2Preference(ARCADE_P2_PRESETS.letters), true)
assert.deepEqual(loadArcadeP2Preference(), { keys: ARCADE_P2_PRESETS.letters, paired: false })
assert.equal(saveArcadeP2Preference(ARCADE_PAIRED_KEYS.p2, true), true)
assert.deepEqual(loadArcadeP2Preference(), { keys: ARCADE_PAIRED_KEYS.p2, paired: true })
setArcadeP2GameOverride('game-a', true)
assert.equal(hasArcadeP2GameOverride('game-a'), true)
assert.equal(hasArcadeP2GameOverride('game-b'), false)
setArcadeP2GameOverride('game-a', false)
assert.equal(hasArcadeP2GameOverride('game-a'), false)
setArcadeP2ManagedKeys('game-a', ARCADE_P2_PRESETS.letters)
assert.deepEqual(loadArcadeP2ManagedKeys('game-a'), ARCADE_P2_PRESETS.letters)
assert.equal(loadArcadeP2ManagedKeys('game-b'), null)
setArcadeP2ManagedKeys('game-a', null)
assert.equal(loadArcadeP2ManagedKeys('game-a'), null)
memory.set('8bitgo.arcade.p2-keyboard.v1', '{bad json')
assert.equal(loadArcadeP2Preference(), null)
memory.set('8bitgo.arcade.p2-keyboard.v1', '{"4":999}')
assert.equal(loadArcadeP2Preference(), null)
globalThis.localStorage = { getItem() { throw Error('disabled') }, setItem() { throw Error('disabled') } }
assert.equal(loadArcadeP2Preference(), null)
assert.equal(saveArcadeP2Preference(ARCADE_P2_PRESETS.letters), false)

// Firefox 的 ; = - 键码和 Chrome 不同：事件与旧存档都要换成同一套，再喂给引擎真实的键盘分发。
const { installKeyCodeNormalizer, normalizeKeyCode, normalizeStoredKeyCodes } = await import('../src/emulator/firefoxKeyCodes.ts')
assert.deepEqual([59, 61, 173, 186, 80].map(c => normalizeKeyCode(c)), [186, 187, 189, 186, 80])
assert.equal(normalizeKeyCode(173, 'AudioVolumeMute'), 173, 'Chrome 的静音键不是减号')
{
  const handlers = {}
  installKeyCodeNormalizer({ addEventListener: (type, fn, capture) => { assert.equal(capture, true); handlers[type] = fn } })
  // keyCode 在真实事件里是原型上的只读访问器，照样模拟
  class FirefoxKey {
    constructor(type, keyCode, code) { this.type = type; this.raw = keyCode; this.code = code; this.repeat = false }
    get keyCode() { return this.raw }
    get which() { return this.raw }
    preventDefault() {}
  }
  const controls = structuredClone(seats)
  for (const seat of Object.values(controls)) for (const c of Object.values(seat)) c.value = lookup(c.value)
  for (const id of ARCADE_P2_IDS) controls[1][id].value = ARCADE_P2_PRESETS.letters[id]
  controls[2] = { 8: { value: 61 } } // Firefox 玩家以前在引擎面板里绑过的 =
  controls[3] ??= {}
  assert.equal(normalizeStoredKeyCodes(controls), 1)
  assert.equal(normalizeStoredKeyCodes(controls), 0, '重复执行不再改动')
  const sent = []
  const engine = {
    controls, started: true, analogAxes: [16, 17, 18, 19, 20, 21, 22, 23],
    controlPopup: { parentElement: { parentElement: { getAttribute: () => '' } } },
    settingsMenu: { style: { display: 'none' } }, isPopupOpen: () => false,
    getSettingValue: () => 'disabled', isAutofireEnabled: () => false,
    gameManager: { simulateInput: (...args) => sent.push(args) },
  }
  for (const [keyCode, code] of [[59, 'Semicolon'], [61, 'Equal']]) for (const type of ['keydown', 'keyup']) {
    const e = new FirefoxKey(type, keyCode, code)
    handlers[type](e)
    engineMethod.call(engine, e)
  }
  assert.deepEqual(sent, [[1, 5, 1], [1, 5, 0], [2, 8, 1], [2, 8, 0]], '2P 下键与旧自定义键都能用')
}
assert.match(adapterSource, /installKeyCodeNormalizer\(win\)/)
assert.match(adapterSource, /normalizeStoredKeyCodes\(emu\.controls\)/)
console.log('街机 2P 预设、冲突、键码与存储回归通过')
