/**
 * 光枪街机（shared/lightgun-sets.js）的瞄准：鼠标指哪打哪，手指点哪打哪。
 *
 * ── 为什么要单独一套 ─────────────────────────────────────────
 * mame-current 出厂把鼠标当**相对位移**喂给准星，准星和指针对不上；手机上更是只能用
 * 十字键慢慢挪。核心的 `mame_lightgun_mode = touchscreen` 读 RETRO_DEVICE_POINTER，
 * 也就是指针在画面上的绝对位置，实测和系统指针完全重合。（`lightgun` 那一档没用：
 * RetroArch 的浏览器输入驱动 rwebinput 没有实现 RETRO_DEVICE_LIGHTGUN。）
 *
 * 但 rwebinput 只听画布的 mousemove，也不报触点数，所以：
 *   瞄准 —— 由这里往画布补 mousemove（鼠标也是，坐标要先折算，见 aim）
 *   扳机 —— 由这里按 RetroPad 的 B（= 按键 1）
 *   换弹 —— 把准星挪到画面角上开一枪（实机就是朝屏幕外开枪），再挪回来
 */
import { isLightgunRomset } from '../../shared/lightgun-sets.js'

/** 开局前给引擎的核心选项。鼠标档必须关掉：否则相对位移会和绝对坐标抢同一个准星 */
export const LIGHTGUN_CORE_OPTIONS: Readonly<Record<string, string>> = {
  mame_lightgun_mode: 'touchscreen',
  mame_mouse_enable: 'disabled',
}

/**
 * 核心的按键绑定目录。街机存档目录按每份 ROM 隔离（prepareArcadeBatteryStorage 改 retroarch.cfg），
 * RetroArch 再按核心名分一层，核心自己接 mame/cfg —— 所以只能从 cfg 里读，不能写死。
 */
function mameCfgDir(retroarchCfg: string): string {
  const root = /^\s*savefile_directory\s*=\s*"([^"]+)"/m.exec(retroarchCfg)?.[1] ?? ''
  return `${root.startsWith('/') ? root.replace(/\/+$/, '') : '/data/saves'}/MAME/mame/cfg`
}

/**
 * 让扳机只认 RetroPad 的 B。
 *
 * touchscreen 档里核心拿「触点数」当扳机，而浏览器驱动**恒报 1 个触点**：两位玩家的扳机从开机起
 * 就一直按着（机台测试菜单里 TRIGGER1 / 2 常亮 ON），游戏等不到「按下」那一下，准星再准也开不出枪。
 * MAME 的每游戏 cfg 能把这个端口改绑，核心不用重编。这六款的扳机端口相同（IN1，低电平有效）。
 */
export function lightgunTriggerCfg(romset: string, retroarchCfg: string): { path: string; text: string } {
  const port = (player: 1 | 2) =>
    `<port tag=":IN1" type="P${player}_BUTTON1" mask="${player}" defvalue="${player}">` +
    `<newseq type="standard">JOYCODE_${player}_BUTTON1</newseq></port>`
  return {
    path: `${mameCfgDir(retroarchCfg)}/${romset}.cfg`,
    text: `<?xml version="1.0"?>\n<mameconfig version="10"><system name="${romset}"><input>${port(1)}${port(2)}</input></system></mameconfig>\n`,
  }
}

/** 触屏上「换弹」键的 id，引擎会给它加 `b_` 前缀的 class */
export const LIGHTGUN_RELOAD_ID = 'lg_reload'

const TRIGGER = 0
/** 准星先到位、再扣扳机：核心一帧只读一次指针，同一帧里又挪又打会打在上一个位置 */
const LATCH_MS = 40
/** 短按也要让核心至少看到这么久，连点之间也要留出松开的那一帧 */
const MIN_HOLD_MS = 60
const GAP_MS = 35
const NATIVE_MOUSE = ['mousemove', 'mousedown', 'mouseup'] as const
/** 连点再快也只排这么多枪，免得停手之后还在自己开火 */
const MAX_QUEUED = 2

/** 这款游戏要不要按光枪来。只认 mame-current */
export function isLightgunGame(platform: string | undefined, core: string | null | undefined, romKeys: readonly (string | null | undefined)[]): boolean {
  return platform === 'arcade' && core === 'mame-current' && romKeys.some((key) => isLightgunRomset(key))
}

/** 触屏布局：瞄准和开枪都直接点画面，按键只剩投币、开始、换弹 */
export function lightgunVirtualPad(reloadText: string): readonly Record<string, unknown>[] {
  return [
    { type: 'button', text: reloadText, id: LIGHTGUN_RELOAD_ID, location: 'right', right: 20, top: 35, fontSize: 18, bold: true, input_value: TRIGGER },
    { type: 'button', text: 'INSERT COIN', id: 'arc_coin', location: 'center', left: -5, fontSize: 13, block: true, input_value: 2 },
    { type: 'button', text: 'Start', id: 'arc_start', location: 'center', left: 60, fontSize: 15, block: true, input_value: 3 },
  ]
}

interface LightgunOptions {
  canvas: HTMLCanvasElement
  /** 引擎的 parent：画布和虚拟按键都在里面。在它的捕获阶段听，早于引擎和 RetroArch */
  parent: HTMLElement
  win: Window
  input: (player: number, index: number, value: number) => void
  /** 返回 true 时不接管（引擎弹窗开着、已暂停） */
  busy?: () => boolean
}

export interface LightgunAim {
  reload: () => void
  dispose: () => void
}

export function installLightgunAim({ canvas, parent, win, input, busy = () => false }: LightgunOptions): LightgunAim {
  const ME = (win as Window & typeof globalThis).MouseEvent ?? MouseEvent
  const synthetic = new WeakSet<Event>()
  const wait = (ms: number) => new Promise<void>((resolve) => { win.setTimeout(resolve, ms) })
  let last: { x: number; y: number } | null = null
  /** 正按着画面开枪的那根手指 / 鼠标 */
  let active: { id: number; released: Promise<void>; release: () => void } | null = null
  let reloading = false
  let dead = false
  let queued = 0
  let chain = Promise.resolve()

  /**
   * 往画布补一条移动事件。rwebinput 会把坐标乘上 devicePixelRatio，再当成画布像素用；
   * 画布实际像素和「CSS 尺寸 × 像素比」不相等时（高分屏上播放器会压低画布），准星就会成倍偏出去，
   * 所以先按两者的真实比例折算。也因此浏览器原生的 mousemove 一律拦下、由这里代发。
   */
  const aim = (x: number, y: number) => {
    const box = canvas.getBoundingClientRect()
    const dpr = win.devicePixelRatio || 1
    const kx = box.width ? canvas.width / (box.width * dpr) : 1
    const ky = box.height ? canvas.height / (box.height * dpr) : 1
    const event = new ME('mousemove', {
      clientX: box.left + (x - box.left) * kx,
      clientY: box.top + (y - box.top) * ky,
      view: win,
      bubbles: false,
    })
    synthetic.add(event)
    canvas.dispatchEvent(event)
  }
  const enqueue = (job: () => Promise<void>) => {
    if (queued >= MAX_QUEUED) return
    queued++
    chain = chain.then(() => (dead ? undefined : job())).catch(() => {}).finally(() => { queued-- })
  }

  const shoot = (x: number, y: number, settle: boolean, released: Promise<void>) => enqueue(async () => {
    aim(x, y)
    if (settle) await wait(LATCH_MS)
    if (dead) return
    input(0, TRIGGER, 1)
    await wait(MIN_HOLD_MS)
    await released
    input(0, TRIGGER, 0)
    await wait(GAP_MS)
  })

  const reload = () => {
    if (dead || reloading || busy()) return
    enqueue(async () => {
      reloading = true
      try {
        const box = canvas.getBoundingClientRect()
        aim(box.left + 1, box.top + 1)
        await wait(LATCH_MS)
        if (dead) return
        input(0, TRIGGER, 1)
        await wait(MIN_HOLD_MS)
        input(0, TRIGGER, 0)
        await wait(GAP_MS)
      } finally {
        reloading = false
        if (last && !dead) aim(last.x, last.y)
      }
    })
  }

  const isReloadKey = (target: EventTarget | null) => Boolean((target as Element | null)?.closest?.(`.b_${LIGHTGUN_RELOAD_ID}`))
  /** 只有画面本身（含虚拟手柄的空白处）算瞄准；引擎工具栏、菜单、其它按键照常归引擎 */
  const isScreen = (target: EventTarget | null) => {
    const el = target as Element | null
    if (!el?.closest) return false
    // 触屏设备上画布不收指针事件（引擎的 ejs-canvas-no-pointer），触点落在它外面那层容器上
    if (el === canvas || el === parent || el === canvas.parentElement) return true
    return Boolean(el.closest('.ejs_virtualGamepad_parent')) && !el.closest('.ejs_virtualGamepad_button')
  }
  const swallow = (event: Event) => {
    event.stopImmediatePropagation()
    if (event.cancelable) event.preventDefault()
  }

  const onDown = (event: PointerEvent) => {
    if (isReloadKey(event.target)) { reload(); return }
    if (!isScreen(event.target) || busy()) return
    if (event.pointerType === 'mouse') {
      if (event.button === 2) { reload(); return }
      if (event.button !== 0) return
    }
    if (active) return
    last = { x: event.clientX, y: event.clientY }
    let release = () => {}
    const released = new Promise<void>((resolve) => { release = resolve })
    active = { id: event.pointerId, released, release }
    shoot(event.clientX, event.clientY, event.pointerType !== 'mouse', released)
  }
  const onMove = (event: PointerEvent) => {
    if (event.pointerType !== 'mouse' && active?.id !== event.pointerId) return
    if (event.pointerType === 'mouse' && !isScreen(event.target) && !active) return
    last = { x: event.clientX, y: event.clientY }
    // 换弹那零点几秒里准星归我们，先记着，换完再挪回来
    if (!reloading) aim(event.clientX, event.clientY)
  }
  const onUp = (event: PointerEvent) => {
    if (active?.id !== event.pointerId) return
    active.release()
    active = null
  }
  /** 原生事件的坐标没折算过，不能让核心看见（见 aim）。按下 / 松开也带坐标：漏掉的话右键换弹会被拉回原位白打一枪 */
  const onNativeMouse = (event: MouseEvent) => {
    if (!synthetic.has(event) && isScreen(event.target)) event.stopImmediatePropagation()
  }
  /** 手指点画面不该滚页面、也不该在松手后再补一串模拟鼠标事件；换弹键也别再触发引擎那颗 */
  const onTouch = (event: TouchEvent) => {
    if (isReloadKey(event.target) || (isScreen(event.target) && !busy())) swallow(event)
  }
  /** 右键是换弹，别弹引擎 / 浏览器的右键菜单 */
  const onMenu = (event: MouseEvent) => {
    if (isScreen(event.target)) swallow(event)
  }
  const onKey = (event: KeyboardEvent) => {
    if (event.code !== 'KeyR' || event.repeat || event.ctrlKey || event.metaKey || event.altKey || busy()) return
    if ((event.target as Element | null)?.closest?.('input, textarea, select')) return
    reload()
    swallow(event)
  }
  const onBlur = () => { active?.release(); active = null }

  const opts = { capture: true, passive: false } as const
  const touchAction = parent.style.touchAction
  const cursor = canvas.style.cursor
  parent.style.touchAction = 'none'
  canvas.style.cursor = 'crosshair'
  parent.addEventListener('pointerdown', onDown, opts)
  // 拖出画面再松手也要收到
  win.addEventListener('pointermove', onMove, opts)
  win.addEventListener('pointerup', onUp, opts)
  win.addEventListener('pointercancel', onUp, opts)
  win.addEventListener('blur', onBlur)
  for (const type of NATIVE_MOUSE) parent.addEventListener(type, onNativeMouse, opts)
  parent.addEventListener('touchstart', onTouch, opts)
  parent.addEventListener('touchend', onTouch, opts)
  parent.addEventListener('contextmenu', onMenu, opts)
  parent.addEventListener('keydown', onKey, opts)

  return {
    reload,
    dispose() {
      if (dead) return
      dead = true
      onBlur()
      try { input(0, TRIGGER, 0) } catch { /* 核心可能已经卸载 */ }
      parent.style.touchAction = touchAction
      canvas.style.cursor = cursor
      parent.removeEventListener('pointerdown', onDown, opts)
      win.removeEventListener('pointermove', onMove, opts)
      win.removeEventListener('pointerup', onUp, opts)
      win.removeEventListener('pointercancel', onUp, opts)
      win.removeEventListener('blur', onBlur)
      for (const type of NATIVE_MOUSE) parent.removeEventListener(type, onNativeMouse, opts)
      parent.removeEventListener('touchstart', onTouch, opts)
      parent.removeEventListener('touchend', onTouch, opts)
      parent.removeEventListener('contextmenu', onMenu, opts)
      parent.removeEventListener('keydown', onKey, opts)
    },
  }
}
