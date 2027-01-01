/**
 * Firefox 给三颗符号键的 keyCode 和 Chrome / Safari 不同：`;` 是 59（别家 186）、`=` 是 61（187）、`-` 是 173（189）。
 *
 * EmulatorJS 只拿 keyCode 和绑定值比，它的键名表也只认 Chrome 那套。街机 2P「右侧键区」把「下」绑在 `;`（186）上，
 * Firefox 里按了就没有任何反应。这里在事件进引擎之前换成 Chrome 的码，全站只存一套。
 *
 * ⚠️ 改了事件就必须同时改存档：Firefox 玩家以前在引擎面板里自己绑过的 `;`，存的是 59，
 * 不换的话原来能用的键反而失灵（normalizeStoredKeyCodes）。
 */
const FIREFOX_KEY_CODES: Readonly<Record<number, number>> = { 59: 186, 61: 187, 173: 189 }

export function normalizeKeyCode(keyCode: number, code?: string): number {
  // Chrome 的 173 是静音键，不是减号
  if (keyCode === 173 && code === 'AudioVolumeMute') return keyCode
  return FIREFOX_KEY_CODES[keyCode] ?? keyCode
}

/** 装在引擎 iframe 的 window 捕获阶段：早于引擎 parent 上的监听。iframe 销毁时随文档一起没了，不用卸 */
export function installKeyCodeNormalizer(win: Pick<Window, 'addEventListener'>): void {
  const fix = (e: KeyboardEvent) => {
    const next = normalizeKeyCode(e.keyCode, e.code)
    if (next === e.keyCode) return
    // keyCode 是原型上的只读访问器，在事件对象自己身上盖一个同名属性即可
    Object.defineProperty(e, 'keyCode', { configurable: true, value: next })
    Object.defineProperty(e, 'which', { configurable: true, value: next })
  }
  win.addEventListener('keydown', fix, true)
  win.addEventListener('keyup', fix, true)
}

type Seats = Record<number, Record<number, { value?: string | number } | undefined> | undefined>

/** 把已存的 Firefox 键码换成统一的那套。返回改了几颗 */
export function normalizeStoredKeyCodes(seats: Seats | undefined): number {
  let changed = 0
  for (const seat of Object.values(seats ?? {})) {
    for (const control of Object.values(seat ?? {})) {
      if (!control || typeof control.value !== 'number') continue
      const next = normalizeKeyCode(control.value)
      if (next === control.value) continue
      control.value = next
      changed++
    }
  }
  return changed
}
