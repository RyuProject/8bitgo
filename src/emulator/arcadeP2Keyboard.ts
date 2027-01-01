/**
 * 街机 2P 的键盘按键使用 EmulatorJS 实际比较的 keyCode。
 * 小键盘和主键盘数字的码不同，不能只保存显示出来的字符。
 */
export const ARCADE_P2_IDS = [4, 5, 6, 7, 0, 8, 1, 9, 11, 10, 2, 3] as const
export type ArcadeP2Id = (typeof ARCADE_P2_IDS)[number]
export type ArcadeP2Keys = Record<ArcadeP2Id, number>
export type ArcadeP2Preset = 'numpad' | 'letters'

export const ARCADE_P2_PRESETS: Readonly<Record<ArcadeP2Preset, Readonly<ArcadeP2Keys>>> = {
  numpad: { 4: 104, 5: 98, 6: 100, 7: 102, 0: 105, 8: 103, 1: 111, 9: 106, 11: 107, 10: 109, 2: 99, 3: 97 },
  letters: { 4: 80, 5: 186, 6: 76, 7: 222, 0: 66, 8: 78, 1: 77, 9: 188, 11: 190, 10: 191, 2: 54, 3: 55 },
}

/** IJKL 和 1P 原来的 UIJK 重叠，必须明确选择同时调整两人的布局。 */
export const ARCADE_PAIRED_KEYS: Readonly<{ p1: ArcadeP2Keys; p2: ArcadeP2Keys }> = {
  p1: { 4: 87, 5: 83, 6: 65, 7: 68, 0: 90, 8: 88, 1: 67, 9: 86, 11: 66, 10: 78, 2: 52, 3: 53 },
  p2: { 4: 73, 5: 75, 6: 74, 7: 76, 0: 85, 8: 79, 1: 89, 9: 80, 11: 77, 10: 188, 2: 54, 3: 55 },
}

/** 引擎不能区分左右修饰键，浏览器还会抢走许多组合键，因此只录普通游戏键。 */
export function isArcadeP2Key(code: number): boolean {
  return Number.isInteger(code) && (
    (code >= 48 && code <= 57) || (code >= 65 && code <= 90) ||
    (code >= 37 && code <= 40) || (code >= 96 && code <= 107) ||
    [109, 110, 111, 186, 187, 188, 189, 190, 191, 192, 219, 220, 221, 222].includes(code)
  )
}

export function arcadeKeyLabel(code: number): string {
  if (code >= 48 && code <= 57 || code >= 65 && code <= 90) return String.fromCharCode(code)
  if (code >= 96 && code <= 105) return `Num ${code - 96}`
  const labels: Record<number, string> = {
    37: '←', 38: '↑', 39: '→', 40: '↓', 106: 'Num *', 107: 'Num +',
    109: 'Num -', 110: 'Num .', 111: 'Num /', 186: ';', 187: '=', 188: ',',
    189: '-', 190: '.', 191: '/', 192: '`', 219: '[', 220: '\\', 221: ']', 222: "'",
  }
  return labels[code] ?? '—'
}

/** 将站内快捷键的物理键码换成引擎使用的码，只检查无修饰键的绑定。 */
export function arcadeCodeForCombo(combo: string): number {
  if (combo.includes('+')) return 0
  if (/^Key[A-Z]$/.test(combo)) return combo.charCodeAt(3)
  if (/^Digit[0-9]$/.test(combo)) return 48 + Number(combo.slice(5))
  if (/^Numpad[0-9]$/.test(combo)) return 96 + Number(combo.slice(6))
  const codes: Record<string, number> = {
    ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
    NumpadMultiply: 106, NumpadAdd: 107, NumpadSubtract: 109, NumpadDecimal: 110, NumpadDivide: 111,
    Semicolon: 186, Equal: 187, Comma: 188, Minus: 189, Period: 190, Slash: 191,
    Backquote: 192, BracketLeft: 219, Backslash: 220, BracketRight: 221, Quote: 222,
  }
  return codes[combo] ?? 0
}

export interface ArcadeControl { value?: string | number; [key: string]: unknown }
export type ArcadeSeats = Record<number, Record<number, ArcadeControl | undefined> | undefined>
export type ArcadeKeyLookup = (key: string | number) => string | number

/**
 * 引擎的 keyLookup 是类方法，里面读 this.keyMap。把 `emu.keyLookup` 直接当回调传出去会丢掉 this，
 * 一遇到字符串键名（defaultControllers 里全是）就抛 TypeError。2026-12-31 起所有街机开局都因此
 * 中断了 finishStart，后面的麻将面板、键盘焦点、电池存档定时器全没装上。取引擎的查表函数一律走这里。
 */
export function engineKeyLookup(emu: { keyLookup?: ArcadeKeyLookup } | undefined): ArcadeKeyLookup | undefined {
  return emu?.keyLookup ? (key) => emu.keyLookup!(key) : undefined
}

export function arcadeControlCode(value: string | number | undefined, lookup?: ArcadeKeyLookup): number {
  if (value === undefined || value === '') return 0
  const code = Number(typeof value === 'number' ? value : lookup?.(value))
  return Number.isInteger(code) && code > 0 ? code : 0
}

export function readArcadeSeatKeys(seats: ArcadeSeats | undefined, lookup: ArcadeKeyLookup | undefined, seat: number): ArcadeP2Keys | null {
  if (!seats?.[seat]) return null
  return Object.fromEntries(ARCADE_P2_IDS.map(id => [id, arcadeControlCode(seats[seat]?.[id]?.value, lookup)])) as ArcadeP2Keys
}
export const readArcadeP2Keys = (seats: ArcadeSeats | undefined, lookup?: ArcadeKeyLookup) => readArcadeSeatKeys(seats, lookup, 1)

export function validArcadeP2Keys(value: unknown): value is ArcadeP2Keys {
  if (!value || typeof value !== 'object') return false
  const keys = ARCADE_P2_IDS.map(id => (value as ArcadeP2Keys)[id])
  return keys.every(isArcadeP2Key) && new Set(keys).size === keys.length
}

export function sameArcadeP2Keys(a: ArcadeP2Keys | null, b: Readonly<ArcadeP2Keys>): boolean {
  return !!a && ARCADE_P2_IDS.every(id => a[id] === b[id])
}

export type ArcadeKeyResult =
  | { ok: true; saved: boolean }
  | { ok: false; reason: 'invalid' | 'conflict' | 'shortcut' | 'unavailable'; seat?: number; id?: number }

/** 引擎会把同一个键发给所有匹配的输入，连模拟轴和快进等动作也要检查。 */
export function checkArcadeP2Keys(
  keys: ArcadeP2Keys, seats: ArcadeSeats | undefined,
  lookup: ArcadeKeyLookup | undefined, shortcutCodes: ReadonlySet<number>,
): ArcadeKeyResult {
  if (!seats?.[1]) return { ok: false, reason: 'unavailable' }
  if (!validArcadeP2Keys(keys)) return { ok: false, reason: 'invalid' }
  const wanted = new Set(Object.values(keys))
  for (const code of wanted) if (shortcutCodes.has(code)) return { ok: false, reason: 'shortcut' }
  for (const seat of [0, 1, 2, 3]) {
    for (const [rawId, control] of Object.entries(seats[seat] ?? {})) {
      const id = Number(rawId)
      if (seat === 1 && (ARCADE_P2_IDS as readonly number[]).includes(id)) continue
      const code = arcadeControlCode(control?.value, lookup)
      if (!wanted.has(code)) continue
      return { ok: false, reason: 'conflict', seat, id }
    }
  }
  return { ok: true, saved: false }
}

/** 双人布局一次校验两席，避免先写 1P 后才发现 2P 撞键。 */
export function checkArcadePairedKeys(seats: ArcadeSeats | undefined, lookup: ArcadeKeyLookup | undefined,
  shortcutCodes: ReadonlySet<number>, p2: Readonly<ArcadeP2Keys> = ARCADE_PAIRED_KEYS.p2): ArcadeKeyResult {
  if (!seats?.[0] || !seats[1]) return { ok: false, reason: 'unavailable' }
  const { p1 } = ARCADE_PAIRED_KEYS
  if (!validArcadeP2Keys(p2)) return { ok: false, reason: 'invalid' }
  const wanted = new Set([...Object.values(p1), ...Object.values(p2)])
  if (wanted.size !== ARCADE_P2_IDS.length * 2) return { ok: false, reason: 'invalid' }
  for (const code of wanted) if (shortcutCodes.has(code)) return { ok: false, reason: 'shortcut' }
  for (const seat of [0, 1, 2, 3]) {
    for (const [rawId, control] of Object.entries(seats[seat] ?? {})) {
      const id = Number(rawId)
      if (seat < 2 && (ARCADE_P2_IDS as readonly number[]).includes(id)) continue
      if (wanted.has(arcadeControlCode(control?.value, lookup))) return { ok: false, reason: 'conflict', seat, id }
    }
  }
  return { ok: true, saved: false }
}

const STORE_KEY = '8bitgo.arcade.p2-keyboard.v1'
const GAME_OVERRIDE_PREFIX = '8bitgo.arcade.p2-game-override.v1:'
const GAME_MANAGED_PREFIX = '8bitgo.arcade.p2-game-managed.v1:'
/** 只更新本站曾套用且玩家后来没有改过的键位。 */
export function loadArcadeP2ManagedKeys(game: string | undefined): ArcadeP2Keys | null {
  if (!game) return null
  try {
    const keys: unknown = JSON.parse(localStorage.getItem(GAME_MANAGED_PREFIX + game) ?? 'null')
    return validArcadeP2Keys(keys) ? keys : null
  } catch { return null }
}
export function setArcadeP2ManagedKeys(game: string | undefined, keys: ArcadeP2Keys | null): void {
  if (!game) return
  try {
    if (keys && validArcadeP2Keys(keys)) localStorage.setItem(GAME_MANAGED_PREFIX + game, JSON.stringify(keys))
    else localStorage.removeItem(GAME_MANAGED_PREFIX + game)
  } catch { /* 存储失败时保留游戏当前设置 */ }
}
/** 显式恢复某一游戏的默认键位后，不在下次开局重新套用全局偏好。 */
export function hasArcadeP2GameOverride(game: string | undefined): boolean {
  if (!game) return false
  try { return localStorage.getItem(GAME_OVERRIDE_PREFIX + game) === '1' } catch { return false }
}
export function setArcadeP2GameOverride(game: string | undefined, enabled: boolean): void {
  if (!game) return
  try {
    if (enabled) localStorage.setItem(GAME_OVERRIDE_PREFIX + game, '1')
    else localStorage.removeItem(GAME_OVERRIDE_PREFIX + game)
  } catch { /* 存储不可用时，本局改键仍可使用 */ }
}
export interface ArcadeP2Preference { keys: ArcadeP2Keys; paired: boolean }
export function loadArcadeP2Preference(): ArcadeP2Preference | null {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(STORE_KEY) ?? 'null')
    if (validArcadeP2Keys(value)) return { keys: value, paired: false }
    if (!value || typeof value !== 'object') return null
    const pref = value as Partial<ArcadeP2Preference>
    return validArcadeP2Keys(pref.keys) ? { keys: pref.keys, paired: pref.paired === true } : null
  } catch { return null }
}

export function saveArcadeP2Preference(keys: ArcadeP2Keys, paired = false): boolean {
  if (!validArcadeP2Keys(keys)) return false
  try { localStorage.setItem(STORE_KEY, JSON.stringify({ keys, paired })); return true }
  catch { return false }
}

export interface ArcadeP2KeyboardHandle {
  read: () => ArcadeP2Keys | null
  subscribe: (listener: () => void) => () => void
  update: (keys: ArcadeP2Keys, keepPaired?: boolean) => ArcadeKeyResult
  applyPaired: () => ArcadeKeyResult
  buttonIds: readonly number[]
}
