/**
 * gbajs2-fix：仅供浏览器无法创建 WebGL 时使用的 GBA Canvas 2D 备用核心。
 *
 * 核心由仓库锁定的 RyuProject/gbajs2-fix 源码构建，运行时不依赖 WebAssembly。
 * 本适配器接入本站 ROM 下载、键盘 / 手柄、音量、截图与电池存档，不让上游页面接管全局输入。
 */
import { batterySaveGameName } from '../ejsSaveFs'
import { canvasToBlob } from '../recorder'
import { loadGameBytes } from '../romLoader'
import { startGamepadInput } from '../gamepadInput'
import { installPadKeyboard } from '../padKeyboard'
import { createInputSourceRouter } from '../inputSourceRouter'
import type { Capability, CaptureSources, MountOptions, PadButton, RuntimeHandle } from '../types'
import type { PadAction } from '@/services/padKeys'
import { isZip, extractRomFromZip } from '@/lib/unzip'
import { diagLog } from '@/services/startupDiagnostics'
import { applyPinnedScriptIntegrity } from '../coreAssetIntegrity'
import { GBAJS2_BUILD, GBAJS2_SHA256 } from '../gbajs2Version'
import { decodeGbaJs2StateFile, encodeGbaJs2StateFile } from '../gbajs2State'

const BASE = '/gbajs2'
const MAX_ROM_BYTES = 64 * 1024 * 1024
const SAVE_KEY_PREFIX = '8bitgo.gbajs2-fix.battery.v1:'
const SAVE_STATE_TAG = '8bitgo-gbajs2-fix-battery-v1'
const LEGACY_SAVE_KEY_PREFIX = '8bitgo.iodinegba.battery.v1:'
const LEGACY_SAVE_STATE_TAG = '8bitgo-iodinegba-battery-v1'

type GbaButton = PadButton | 'l' | 'r'

interface GbaJs2Core {
  keypad: {
    currentDown: number
    keyboardDown: number
    updateCurrentDown(previousDown: number): void
  }
  audio: {
    context: AudioContext | null
    jsAudio?: AudioNode | null
    masterVolume: number
  }
  video: {
    renderPath?: { worker?: Worker | null }
    finishDraw(pixels: ImageData): void
  }
  mmu: {
    save?: { buffer: ArrayBuffer }
    cart?: { code?: string | null }
    flushSave?: () => void
  }
  setCanvas(canvas: HTMLCanvasElement): void
  setBios(bios: ArrayBuffer, real?: boolean): void
  setRom(rom: ArrayBuffer): boolean
  runStable(): void
  pause(): void
  freeze(): unknown
  defrost(snapshot: unknown): void
  setSavedata(data: ArrayBuffer | Uint8Array): void
  getSavedataView(): DataView | null
  setLogger?(logger: (level: number, message: unknown) => void): void
  logLevel: number
  onRuntimeError?: (error: unknown) => void
  LOG_ERROR?: number
  LOG_WARN?: number
  retrieveSavedata?: () => boolean
  storeSavedata?: () => void
}

declare global {
  interface Window {
    GbaJs2Fix?: new () => GbaJs2Core
    GbaJs2FixBios?: ArrayBuffer
  }
}

const KEY_MASK: Record<GbaButton, number> = {
  a: 1 << 0,
  b: 1 << 1,
  select: 1 << 2,
  start: 1 << 3,
  right: 1 << 4,
  left: 1 << 5,
  up: 1 << 6,
  down: 1 << 7,
  r: 1 << 8,
  l: 1 << 9,
}

let scriptPromise: Promise<void> | null = null

function loadGbaJs2Script(): Promise<void> {
  if (window.GbaJs2Fix && window.GbaJs2FixBios) return Promise.resolve()
  if (!scriptPromise) {
    scriptPromise = new Promise<void>((resolve, reject) => {
      const script = document.createElement('script')
      script.async = true
      script.src = `${BASE}/gbajs2.js?v=${GBAJS2_BUILD}`
      applyPinnedScriptIntegrity(script, GBAJS2_SHA256)
      script.onload = () => window.GbaJs2Fix && window.GbaJs2FixBios
        ? resolve()
        : reject(new Error('gbajs2-fix 核心没有导出模拟器或 HLE BIOS'))
      script.onerror = () => reject(new Error('无法加载自托管的 gbajs2-fix 核心'))
      document.head.appendChild(script)
    }).catch((error: unknown) => {
      scriptPromise = null
      throw error
    })
  }
  return scriptPromise
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x4000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x4000))
  return btoa(binary)
}

function decodeBase64(value: string): Uint8Array | null {
  try {
    const binary = atob(value)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return bytes
  } catch {
    return null
  }
}

function identityFor(options: MountOptions): string {
  const originalName = typeof options.game === 'string' ? options.gameName : options.game.name
  return batterySaveGameName(options.gameSlug, originalName) ?? options.gameSlug ?? `local:${originalName}`
}

function arrayBufferOf(value: ArrayBuffer | Uint8Array): ArrayBuffer {
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value)
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

function readSaveRecord(raw: string | null, tag: string): Uint8Array | null {
  if (!raw) return null
  try {
    const record = JSON.parse(raw) as { tag?: unknown; data?: unknown }
    if (record.tag !== tag || typeof record.data !== 'string' || record.data.length > 180_000) return null
    const data = record.data ? decodeBase64(record.data) : null
    return data && data.length > 0 && data.length <= 131_072 ? data : null
  } catch {
    return null
  }
}

function saveViewBytes(core: GbaJs2Core | null): Uint8Array | null {
  const view = core?.getSavedataView()
  if (!view || view.byteLength <= 0 || view.byteLength > 131_072) return null
  return new Uint8Array(view.buffer, view.byteOffset, view.byteLength).slice()
}

export function mount(container: HTMLElement, options: MountOptions): RuntimeHandle {
  const aborter = new AbortController()
  const caps = new Set<Capability>(['pause', 'screenshot', 'record', 'gamepad', 'touchpad'])
  const surface = document.createElement('div')
  surface.style.cssText = 'position:relative;width:100%;height:100%;display:flex;align-items:center;justify-content:center;background:#000;overflow:hidden'
  const canvas = document.createElement('canvas')
  canvas.width = 240
  canvas.height = 160
  canvas.style.cssText = 'display:block;width:100%;height:100%;max-width:100%;max-height:100%;object-fit:contain;image-rendering:pixelated;touch-action:none'
  surface.appendChild(canvas)
  container.appendChild(surface)

  const context2d = canvas.getContext('2d', { alpha: false })
  const inputSources = createInputSourceRouter<GbaButton>((button, down) => {
    const core = engine
    if (!core || destroyed) return
    const previousDown = core.keypad.currentDown
    const bit = KEY_MASK[button]
    core.keypad.keyboardDown = down
      ? core.keypad.keyboardDown & ~bit
      : core.keypad.keyboardDown | bit
    core.keypad.updateCurrentDown(previousDown)
  })

  let destroyed = false
  let paused = false
  let engine: GbaJs2Core | null = null
  let gamepad: ReturnType<typeof startGamepadInput> | null = null
  let uninstallKeyboard: (() => void) | null = null
  let saveTimer = 0
  let unlockAudio: (() => void) | null = null
  let firstFrame = false
  let batteryKey = ''
  let legacyBatteryKey = ''
  let previousSaveData: string | null = null
  let legacySaveData: Uint8Array | null = null
  let lastReportedRuntimeError = false
  const extraKeysHeld = new Set<GbaButton>()

  const persistBattery = (data: Uint8Array | null) => {
    if (!data?.length || !batteryKey) return
    try {
      const encoded = encodeBase64(data)
      if (encoded === previousSaveData) return
      localStorage.setItem(batteryKey, JSON.stringify({ tag: SAVE_STATE_TAG, data: encoded }))
      previousSaveData = encoded
      if (legacySaveData) {
        localStorage.removeItem(legacyBatteryKey)
        legacySaveData = null
      }
    } catch (error) {
      diagLog('adapter', 'warn', `gbajs2-fix 保存电池存档失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const updateBattery = () => {
    if (!engine) return
    try {
      engine.mmu.flushSave?.()
      persistBattery(saveViewBytes(engine))
    } catch (error) {
      diagLog('adapter', 'warn', `gbajs2-fix 读取电池存档失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const releaseExtraKeys = () => {
    for (const button of extraKeysHeld) inputSources.set(button, false, 'keyboard-extra')
    extraKeysHeld.clear()
  }

  const onExtraKeyDown = (event: KeyboardEvent) => {
    const button: GbaButton | null = event.code === 'KeyQ' ? 'l' : event.code === 'KeyE' ? 'r' : null
    if (!button || event.repeat) return
    const target = event.target as HTMLElement | null
    if (target?.isContentEditable || (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return
    event.preventDefault()
    extraKeysHeld.add(button)
    inputSources.set(button, true, 'keyboard-extra')
  }

  const onExtraKeyUp = (event: KeyboardEvent) => {
    const button: GbaButton | null = event.code === 'KeyQ' ? 'l' : event.code === 'KeyE' ? 'r' : null
    if (!button || !extraKeysHeld.delete(button)) return
    event.preventDefault()
    inputSources.set(button, false, 'keyboard-extra')
  }

  const onVisibilityChange = () => {
    if (document.visibilityState !== 'hidden') return
    updateBattery()
    inputSources.releaseSource('gamepad')
    inputSources.releaseSource('touchpad')
    inputSources.releaseSource('keyboard-extra')
    extraKeysHeld.clear()
  }

  const destroy = () => {
    if (destroyed) return
    aborter.abort()
    if (saveTimer) window.clearInterval(saveTimer)
    saveTimer = 0
    window.removeEventListener('keydown', onExtraKeyDown, true)
    window.removeEventListener('keyup', onExtraKeyUp, true)
    window.removeEventListener('blur', releaseExtraKeys)
    document.removeEventListener('visibilitychange', onVisibilityChange)
    window.removeEventListener('pagehide', updateBattery)
    if (unlockAudio) {
      window.removeEventListener('pointerdown', unlockAudio, true)
      window.removeEventListener('keydown', unlockAudio, true)
      window.removeEventListener('touchend', unlockAudio, true)
      unlockAudio = null
    }
    uninstallKeyboard?.()
    uninstallKeyboard = null
    gamepad?.stop()
    gamepad = null
    inputSources.releaseSource('keyboard-extra')
    inputSources.releaseSource('touchpad')
    inputSources.releaseSource('gamepad')
    updateBattery()
    destroyed = true

    const oldEngine = engine
    engine = null
    if (oldEngine) {
      try { oldEngine.pause() } catch { /* 即使核心退出异常也继续释放 Worker 与音频 */ }
      try { oldEngine.video.renderPath?.worker?.terminate() } catch { /* Worker 可能已自行结束 */ }
      const audioContext = oldEngine.audio.context
      if (audioContext && audioContext.state !== 'closed') void audioContext.close().catch(() => {})
    }
    surface.remove()
  }

  const fail = (error: unknown, scope: 'runtime' | 'content' | 'config' = 'runtime') => {
    if (destroyed || aborter.signal.aborted) return
    const message = error instanceof Error ? error.message : String(error)
    options.onError?.(message, scope)
  }

  const setKey = (button: GbaButton, down: boolean, source: string) => inputSources.set(button, down, source)
  const buttonForAction = (action: PadAction): GbaButton | null => {
    if (action === 'turboA') return 'a'
    if (action === 'turboB') return 'b'
    return action in KEY_MASK ? action as GbaButton : null
  }

  if (typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches) {
    const shoulders = document.createElement('div')
    shoulders.style.cssText = 'position:absolute;z-index:5;left:8px;right:8px;top:8px;display:flex;justify-content:space-between;pointer-events:none'
    for (const button of ['l', 'r'] as const) {
      const control = document.createElement('button')
      control.type = 'button'
      control.textContent = button.toUpperCase()
      control.setAttribute('aria-label', `GBA ${button.toUpperCase()}`)
      control.style.cssText = 'pointer-events:auto;touch-action:none;width:52px;height:32px;border:1px solid rgba(255,255,255,.4);border-radius:8px;background:rgba(0,0,0,.55);color:#fff;font:600 13px sans-serif'
      control.addEventListener('pointerdown', (event) => {
        event.preventDefault()
        control.setPointerCapture(event.pointerId)
        setKey(button, true, 'touchpad')
      })
      const release = () => setKey(button, false, 'touchpad')
      control.addEventListener('pointerup', release)
      control.addEventListener('pointercancel', release)
      control.addEventListener('lostpointercapture', release)
      shoulders.appendChild(control)
    }
    surface.appendChild(shoulders)
  }

  options.onProgress?.({ phase: 'engine' })
  options.onCaps?.(caps)
  void (async () => {
    try {
      if (!context2d) throw new Error('这个浏览器无法创建 Canvas 2D 画布。')
      batteryKey = `${SAVE_KEY_PREFIX}${encodeURIComponent(identityFor(options))}`
      legacyBatteryKey = `${LEGACY_SAVE_KEY_PREFIX}${encodeURIComponent(identityFor(options))}`
      try {
        const stored = localStorage.getItem(batteryKey)
        const current = readSaveRecord(stored, SAVE_STATE_TAG)
        if (current) previousSaveData = (JSON.parse(stored!).data as string)
        if (!current) legacySaveData = readSaveRecord(localStorage.getItem(legacyBatteryKey), LEGACY_SAVE_STATE_TAG)
      } catch {
        // 隐私模式 / 存储配额错误不应阻止 ROM 启动。
      }

      const [loaded] = await Promise.all([
        loadGameBytes(options.game, options.onProgress, aborter.signal, {
          maxBytes: MAX_ROM_BYTES,
          maxUnpackedBytes: MAX_ROM_BYTES,
        }, options.onRomLoadStart, options.onRomNetworkStage),
        loadGbaJs2Script(),
      ])
      if (destroyed) return
      let rom: ArrayBuffer | Uint8Array = loaded.data
      if (isZip(rom)) {
        const extracted = await extractRomFromZip(rom, ['gba', 'agb', 'bin'])
        if (destroyed) return
        rom = extracted.data
      }
      const romBytes = rom instanceof Uint8Array ? rom : new Uint8Array(rom)
      if (romBytes.byteLength < 0xc0 || romBytes.byteLength > MAX_ROM_BYTES) {
        throw Object.assign(new Error('GBA ROM 长度不合法，或压缩包里没有可识别的 .gba 游戏文件。'), { scope: 'content' as const })
      }

      const Core = window.GbaJs2Fix
      const hleBios = window.GbaJs2FixBios
      if (!Core || !hleBios) throw new Error('gbajs2-fix 核心资源尚未完整加载')
      const core = new Core()
      engine = core
      core.logLevel = (core.LOG_ERROR ?? 1) | (core.LOG_WARN ?? 2)
      core.setLogger?.((level, message) => {
        const detail = message instanceof Error ? message.message : String(message)
        const isError = level === (core.LOG_ERROR ?? 1)
        diagLog('adapter', isError ? 'error' : 'warn', `gbajs2-fix：${detail}`)
      })
      core.onRuntimeError = (error) => {
        if (lastReportedRuntimeError || destroyed) return
        lastReportedRuntimeError = true
        try { core.pause() } catch { /* 核心错误回调中仍需尽快停止后续帧 */ }
        updateBattery()
        const detail = error instanceof Error ? error.message : String(error)
        fail(new Error(`gbajs2-fix 运行中断：${detail}`), 'runtime')
      }
      // 站点按游戏 slug 管理存档，覆盖上游以卡带代码作键的 localStorage，避免同代码 ROM 串档。
      core.retrieveSavedata = () => false
      core.storeSavedata = () => {}
      core.setCanvas(canvas)
      core.setBios(hleBios, false)
      const originalFinishDraw = core.video.finishDraw.bind(core.video)
      core.video.finishDraw = (pixels) => {
        originalFinishDraw(pixels)
        if (firstFrame || destroyed) return
        firstFrame = true
        options.onStart?.()
      }
      if (!core.setRom(arrayBufferOf(romBytes))) {
        throw Object.assign(new Error('gbajs2-fix 无法识别这份 GBA 卡带；请确认 ROM 内容完整。'), { scope: 'content' as const })
      }
      if (legacySaveData) {
        try {
          core.setSavedata(legacySaveData)
          persistBattery(legacySaveData)
        } catch (error) {
          diagLog('adapter', 'warn', `旧 IodineGBA 电池存档与 gbajs2-fix 格式不兼容，保留旧档：${error instanceof Error ? error.message : String(error)}`)
        }
      } else {
        const saved = readSaveRecord(localStorage.getItem(batteryKey), SAVE_STATE_TAG)
        if (saved) {
          try { core.setSavedata(saved) } catch (error) {
            diagLog('adapter', 'warn', `gbajs2-fix 存档尺寸与卡带不匹配，保留本地文件：${error instanceof Error ? error.message : String(error)}`)
          }
        }
      }
      options.onGeometry?.({ width: 240, height: 160 })
      options.onProgress?.({ phase: 'starting', ratio: 1 })
      caps.add('saveState')
      options.onCaps?.(caps)
      uninstallKeyboard = installPadKeyboard((action, down, _seat, code) => {
        const button = buttonForAction(action)
        if (button) setKey(button, down, `keyboard:${code}`)
      })
      gamepad = startGamepadInput((button, down) => setKey(button, down, 'gamepad'))
      window.addEventListener('keydown', onExtraKeyDown, true)
      window.addEventListener('keyup', onExtraKeyUp, true)
      window.addEventListener('blur', releaseExtraKeys)
      document.addEventListener('visibilitychange', onVisibilityChange)
      window.addEventListener('pagehide', updateBattery)
      saveTimer = window.setInterval(updateBattery, 30_000)
      unlockAudio = () => {
        const audioContext = engine?.audio.context
        if (audioContext?.state === 'suspended') void audioContext.resume().catch(() => {})
      }
      window.addEventListener('pointerdown', unlockAudio, { once: true, capture: true })
      window.addEventListener('keydown', unlockAudio, { once: true, capture: true })
      window.addEventListener('touchend', unlockAudio, { once: true, capture: true })
      core.runStable()
      options.onReady?.()
      diagLog('adapter', 'info', 'gbajs2-fix 已以 Canvas 2D 与内置 HLE BIOS 启动')
    } catch (error) {
      if (destroyed || aborter.signal.aborted) return
      const scoped = error as { scope?: 'runtime' | 'content' | 'config' }
      fail(error, scoped.scope ?? 'runtime')
      destroy()
    }
  })()

  return {
    caps,
    saveExt: 'gbajs2-state',
    saveMetadata: { core: 'gbajs2-fix', build: GBAJS2_BUILD, format: 'freeze-defrost-v1' },
    saveState: async () => {
      const core = engine
      if (!core || destroyed) return null
      const resumeAfter = !paused
      if (resumeAfter) core.pause()
      updateBattery()
      try {
        return await encodeGbaJs2StateFile(core.freeze(), saveViewBytes(core), identityFor(options), GBAJS2_BUILD)
      } finally {
        if (resumeAfter && engine === core && !destroyed) core.runStable()
      }
    },
    loadState: async (data) => {
      const core = engine
      if (!core || destroyed) throw new Error('GBA 模拟器尚未就绪')
      const imported = await decodeGbaJs2StateFile(data, identityFor(options), GBAJS2_BUILD)
      const snapshot = imported.snapshot as Record<string, unknown>
      if (!['cpu', 'mmu', 'irq', 'io', 'sio', 'audio', 'video'].every((key) => key in snapshot)) {
        throw new Error('GBA 即时存档缺少核心状态')
      }

      const resumeAfter = !paused
      if (resumeAfter) core.pause()
      const previousSnapshot = core.freeze()
      const previousBattery = saveViewBytes(core)
      try {
        core.defrost(imported.snapshot)
        if (imported.battery) core.setSavedata(imported.battery)
        updateBattery()
      } catch (error) {
        try {
          core.defrost(previousSnapshot)
          if (previousBattery) core.setSavedata(previousBattery)
          updateBattery()
        } catch (restoreError) {
          diagLog('adapter', 'error', `gbajs2-fix 读档失败后无法恢复当前状态：${restoreError instanceof Error ? restoreError.message : String(restoreError)}`)
        }
        throw new Error(`GBA 即时存档无法恢复：${error instanceof Error ? error.message : String(error)}`)
      } finally {
        if (resumeAfter && engine === core && !destroyed) core.runStable()
      }
    },
    setPaused: (next) => {
      if (!engine || destroyed || paused === next) return
      paused = next
      if (paused) {
        updateBattery()
        engine.pause()
        if (engine.audio.context?.state === 'running') void engine.audio.context.suspend().catch(() => {})
      } else {
        engine.runStable()
        if (engine.audio.context?.state === 'suspended') void engine.audio.context.resume().catch(() => {})
      }
    },
    setVolume: (volume) => {
      if (engine) engine.audio.masterVolume = Math.max(0, Math.min(1, volume))
    },
    sendButton: (button, down) => setKey(button, down, 'touchpad'),
    screenshot: async () => canvasToBlob(canvas),
    nativeVideoSize: () => ({ width: 240, height: 160 }),
    volume: 1,
    captureSources: (): CaptureSources => ({ canvas, audioNode: engine?.audio.jsAudio ?? null, audioContext: engine?.audio.context ?? null }),
    destroy,
  }
}
