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
import type { Capability, CaptureSources, GbaLinkNetplaySession, MountOptions, PadButton, RuntimeHandle } from '../types'
import type { PadAction } from '@/services/padKeys'
import { isZip, extractRomFromZip } from '@/lib/unzip'
import { diagLog } from '@/services/startupDiagnostics'
import { applyPinnedScriptIntegrity } from '../coreAssetIntegrity'
import { GBAJS2_BUILD, GBAJS2_SHA256 } from '../gbajs2Version'
import { decodeGbaJs2StateFile, encodeGbaJs2StateFile } from '../gbajs2State'
import { readGbaJs2StorageValue } from '../gbajs2Storage'
import { attachGbaJs2Cable, type GbaJs2LinkCore } from '../gbaJs2Cable'
import { advanceGbaLinkFrameClock, createGbaLinkFrameClock, gbaLinkRemoteWaitExpired } from '../gbaLinkClock'
import { JsnesNetplay } from '../jsnesNetplay'

const BASE = '/gbajs2'
const MAX_ROM_BYTES = 64 * 1024 * 1024
const SAVE_KEY_PREFIX = '8bitgo.gbajs2-fix.battery.v1:'
const SAVE_STATE_TAG = '8bitgo-gbajs2-fix-battery-v1'
const LEGACY_SAVE_KEY_PREFIX = '8bitgo.iodinegba.battery.v1:'
const LEGACY_SAVE_STATE_TAG = '8bitgo-iodinegba-battery-v1'

type GbaButton = PadButton | 'l' | 'r'
type LinkGbaButton = GbaButton

interface GbaBatterySnapshot {
  data: Uint8Array | null
}

const GBA_NETPLAY_ACTIONS: readonly LinkGbaButton[] = ['a', 'b', 'select', 'start', 'up', 'down', 'left', 'right', 'l', 'r']
const GBA_LINK_PROTOCOL_VERSION = 'gba-js2-link-v1'

interface GbaJs2Core extends GbaJs2LinkCore {
  keypad: {
    currentDown: number
    keyboardDown: number
    updateCurrentDown(previousDown: number): void
  }
  audio: {
    context: AudioContext | null
    jsAudio?: AudioNode | null
    masterVolume: number
    pause(paused: boolean): void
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
  setCanvasDirect?(canvas: HTMLCanvasElement): void
  setBios(bios: ArrayBuffer, real?: boolean): void
  setRom(rom: ArrayBuffer): boolean
  runStable(): void
  advanceFrame(): void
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
  // 两个联机座位只读同一份卡带；共享底层缓冲区，避免移动设备为双核心多占几十 MiB。
  if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes.buffer
  }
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

function gbaInputBits(keys: ReadonlySet<LinkGbaButton>): number {
  let bits = 0
  for (let index = 0; index < GBA_NETPLAY_ACTIONS.length; index++) {
    if (keys.has(GBA_NETPLAY_ACTIONS[index])) bits |= 1 << index
  }
  return bits
}

function gbaRomFingerprint(bytes: Uint8Array): string {
  let a = 0x811c9dc5
  let b = 0x9e3779b9
  for (let i = 0; i < bytes.length; i++) {
    a = Math.imul(a ^ bytes[i], 0x01000193) >>> 0
    b = Math.imul(b ^ (bytes[i] + i), 0x85ebca6b) >>> 0
  }
  return `${bytes.length.toString(16)}-${a.toString(16).padStart(8, '0')}${b.toString(16).padStart(8, '0')}`
}

function serializeLinkBattery(snapshot: GbaBatterySnapshot): { tag: string; data: string } {
  return { tag: SAVE_STATE_TAG, data: snapshot.data ? encodeBase64(snapshot.data) : '' }
}

function parseLinkBattery(value: unknown): GbaBatterySnapshot {
  if (!value || typeof value !== 'object') throw new Error('对端卡带存档格式不合法')
  const record = value as { tag?: unknown; data?: unknown }
  if (record.tag !== SAVE_STATE_TAG || typeof record.data !== 'string' || record.data.length > 180_000) {
    throw new Error('对端卡带存档格式或大小不合法')
  }
  const data = record.data ? decodeBase64(record.data) : null
  if (record.data && (!data || data.length > 131_072)) throw new Error('对端卡带存档内容损坏')
  return { data }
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
  let destroyed = false
  let paused = false
  let startedReady = false
  let engine: GbaJs2Core | null = null
  let engines: GbaJs2Core[] = []
  let cable: ReturnType<typeof attachGbaJs2Cable> | null = null
  let netplay: JsnesNetplay | null = null
  let netplaySession: GbaLinkNetplaySession | null = null
  let netplayActive = false
  let netplayRaf = 0
  let netplayFrame = 0
  let netplayFrameClock = createGbaLinkFrameClock()
  let netplayLocalRing: number[] = []
  let netplayPendingFrame = -1
  let netplayPendingBits = 0
  let netplayPendingSent = false
  let netplayAppliedBits: [number, number] = [-1, -1]
  let netplayRemoteWaitStartedAt: number | null = null
  let netplaySeat: 0 | 1 = 0
  let romBytes: Uint8Array | null = null
  let hleBios: ArrayBuffer | null = null
  let coreConstructor: (new () => GbaJs2Core) | null = null
  const batteryBySeat: [GbaBatterySnapshot, GbaBatterySnapshot] = [{ data: null }, { data: null }]
  const localKeys = new Set<LinkGbaButton>()
  const inputSources = createInputSourceRouter<GbaButton>((button, down) => {
    if (down) localKeys.add(button)
    else localKeys.delete(button)
    if (netplayActive) return
    const core = engine
    if (!core || destroyed) return
    const previousDown = core.keypad.currentDown
    const bit = KEY_MASK[button]
    core.keypad.keyboardDown = down
      ? core.keypad.keyboardDown & ~bit
      : core.keypad.keyboardDown | bit
    core.keypad.updateCurrentDown(previousDown)
  })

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

  const updateBattery = (target: GbaJs2Core | null = engine) => {
    if (!target) return
    try {
      target.mmu.flushSave?.()
      const data = saveViewBytes(target)
      if (netplayActive && target === engine) batteryBySeat[netplaySeat] = { data: data?.slice() ?? null }
      persistBattery(data)
    } catch (error) {
      diagLog('adapter', 'warn', `gbajs2-fix 读取电池存档失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const resetLinkInput = () => {
    netplayFrame = 0
    netplayFrameClock = createGbaLinkFrameClock()
    netplayLocalRing = []
    netplayPendingFrame = -1
    netplayPendingBits = 0
    netplayPendingSent = false
    netplayAppliedBits = [-1, -1]
    netplayRemoteWaitStartedAt = null
  }

  const applyLinkInput = (seat: 0 | 1, bits: number) => {
    const core = engines[seat]
    if (!core) throw new Error('GBA 联机核心已经退出')
    const previous = netplayAppliedBits[seat]
    if (previous === bits) return
    const previousDown = core.keypad.currentDown
    for (let index = 0; index < GBA_NETPLAY_ACTIONS.length; index++) {
      const was = previous >= 0 && (previous & (1 << index)) !== 0
      const down = (bits & (1 << index)) !== 0
      if (was === down) continue
      const keyMask = KEY_MASK[GBA_NETPLAY_ACTIONS[index]]
      core.keypad.keyboardDown = down
        ? core.keypad.keyboardDown & ~keyMask
        : core.keypad.keyboardDown | keyMask
    }
    core.keypad.updateCurrentDown(previousDown)
    netplayAppliedBits[seat] = bits
  }

  const disposeCore = (core: GbaJs2Core) => {
    try { core.pause() } catch { /* 核心退出异常时继续释放资源 */ }
    try { core.video.renderPath?.worker?.terminate() } catch { /* Worker 可能已经自行结束 */ }
    const audioContext = core.audio.context
    if (audioContext && audioContext.state !== 'closed') void audioContext.close().catch(() => {})
  }

  const resumeSoloAfterLink = (target?: JsnesNetplay) => {
    if (netplayActive) updateBattery(engine)
    if (netplayActive && engines[netplaySeat]) {
      try { applyLinkInput(netplaySeat, gbaInputBits(localKeys)) } catch { /* 核心故障时仍要完成拆线 */ }
    }
    netplayActive = false
    if (netplayRaf) cancelAnimationFrame(netplayRaf)
    netplayRaf = 0
    cable?.destroy()
    cable = null
    const localEngine = engine
    for (const core of engines) if (core !== localEngine) disposeCore(core)
    engines = localEngine ? [localEngine] : []
    if (netplay === target || !target) netplay = null
    target?.close()
    netplaySession = null
    resetLinkInput()
    if (!caps.has('pause')) caps.add('pause')
    if (!caps.has('saveState')) caps.add('saveState')
    options.onCaps?.(caps)
    if (!destroyed && localEngine) {
      paused = false
      if (localEngine.audio.context?.state === 'suspended') void localEngine.audio.context.resume().catch(() => {})
      localEngine.runStable()
    }
  }

  const startLinkLoop = () => {
    const tick = (time: number) => {
      netplayRaf = 0
      const activeNetplay = netplay
      if (!netplayActive || !activeNetplay || destroyed) return
      try {
        advanceGbaLinkFrameClock(netplayFrameClock, time, () => {
          const frame = netplayFrame
          const delay = activeNetplay.bufferFrames
          if (netplayPendingFrame !== frame) {
            netplayPendingFrame = frame
            netplayPendingBits = gbaInputBits(localKeys)
            netplayPendingSent = false
          }
          if (!netplayPendingSent) netplayPendingSent = activeNetplay.sendLocal(frame, netplayPendingBits)
          if (!netplayPendingSent) return false
          const sourceFrame = frame - delay
          const remoteBits = sourceFrame < 0 ? 0 : activeNetplay.remoteBitsFor(sourceFrame)
          if (remoteBits === undefined) {
            const now = performance.now()
            if (netplayRemoteWaitStartedAt === null) netplayRemoteWaitStartedAt = now
            const focused = typeof document.hasFocus !== 'function' || document.hasFocus()
            const foreground = document.visibilityState !== 'hidden' && focused
            if (gbaLinkRemoteWaitExpired(netplayRemoteWaitStartedAt, now, foreground)) {
              throw new Error('对端输入长时间未到达，已停止联机以避免游戏无限卡住；请重新连接后继续')
            }
            return false
          }
          netplayRemoteWaitStartedAt = null
          netplayLocalRing.push(netplayPendingBits)
          while (netplayLocalRing.length > delay + 1) netplayLocalRing.shift()
          if (sourceFrame < 0) {
            applyLinkInput(netplaySeat, 0)
            applyLinkInput(netplaySeat === 0 ? 1 : 0, 0)
          } else {
            applyLinkInput(netplaySeat, netplayLocalRing[0] ?? 0)
            applyLinkInput(netplaySeat === 0 ? 1 : 0, remoteBits)
            activeNetplay.pruneRemote(sourceFrame - 1)
          }
          for (const core of engines) core.advanceFrame()
          const transfer = cable?.settleFrame() ?? 'idle'
          if (transfer === 'failed') throw new Error(cable?.failureReason ?? 'GBA 串口传输失败，已停止联机以避免游戏状态分叉')
          netplayFrame++
          netplayPendingFrame = -1
          netplayPendingSent = false
          return true
        })
      } catch (error) {
        const active = netplay
        const session = netplaySession
        const message = error instanceof Error ? error.message : String(error)
        resumeSoloAfterLink(active ?? undefined)
        session?.onError?.(message)
      }
      if (netplayActive && !destroyed) netplayRaf = requestAnimationFrame(tick)
    }
    netplayRaf = requestAnimationFrame(tick)
  }

  const makeLinkCore = (save: GbaBatterySnapshot, seat: 0 | 1): GbaJs2Core => {
    if (!coreConstructor || !romBytes || !hleBios) throw new Error('gbajs2-fix 联机核心资源尚未准备好')
    const core = new coreConstructor()
    core.logLevel = (core.LOG_ERROR ?? 1) | (core.LOG_WARN ?? 2)
    core.setLogger?.((level, message) => {
      const detail = message instanceof Error ? message.message : String(message)
      diagLog('adapter', level === (core.LOG_ERROR ?? 1) ? 'error' : 'warn', `gbajs2-fix 联机：${detail}`)
    })
    core.retrieveSavedata = () => false
    core.storeSavedata = () => {}
    const targetCanvas = seat === netplaySeat ? canvas : document.createElement('canvas')
    targetCanvas.width = 240
    targetCanvas.height = 160
    if (seat !== netplaySeat) targetCanvas.style.cssText = 'position:absolute;width:1px;height:1px;left:-10000px;top:-10000px'
    if (core.setCanvasDirect) core.setCanvasDirect(targetCanvas)
    else core.setCanvas(targetCanvas)
    core.setBios(hleBios, false)
    if (!core.setRom(arrayBufferOf(romBytes))) throw new Error('gbajs2-fix 无法重新初始化 GBA 联机 ROM')
    if (save.data) core.setSavedata(save.data)
    core.audio.masterVolume = seat === netplaySeat ? 1 : 0
    if (seat !== netplaySeat) core.audio.pause(true)
    if (seat === netplaySeat) {
      const originalFinishDraw = core.video.finishDraw.bind(core.video)
      core.video.finishDraw = (pixels) => originalFinishDraw(pixels)
    }
    core.onRuntimeError = (error) => {
      const detail = error instanceof Error ? error.message : String(error)
      if (netplayActive) throw new Error(`gbajs2-fix 联机核心运行中断：${detail}`)
      if (lastReportedRuntimeError || destroyed) return
      lastReportedRuntimeError = true
      try { core.pause() } catch { /* 尽快停止后续帧 */ }
      updateBattery(core)
      fail(new Error(`gbajs2-fix 运行中断：${detail}`), 'runtime')
    }
    return core
  }

  const makeLinkCores = () => {
    updateBattery(engine)
    batteryBySeat[netplaySeat] = { data: saveViewBytes(engine)?.slice() ?? null }
    const pair: GbaJs2Core[] = []
    try {
      pair[0] = makeLinkCore(batteryBySeat[0], 0)
      pair[1] = makeLinkCore(batteryBySeat[1], 1)
      const nextCable = attachGbaJs2Cable(pair[0], pair[1])
      const previousEngine = engine
      for (const core of pair) core.audio.pause(false)
      engines = pair
      cable = nextCable
      engine = pair[netplaySeat]
      batteryBySeat[netplaySeat] = { data: saveViewBytes(engine)?.slice() ?? null }
      previousSaveData = ''
      netplayActive = true
      paused = false
      resetLinkInput()
      caps.delete('pause')
      caps.delete('saveState')
      options.onCaps?.(caps)
      if (previousEngine && !pair.includes(previousEngine)) disposeCore(previousEngine)
      startLinkLoop()
    } catch (error) {
      for (const core of pair) disposeCore(core)
      throw error
    }
  }

  const startGbaNetplay = async () => {
    const session = netplaySession
    if (!session || netplay || !engine || !romBytes || !hleBios || destroyed || paused) return false
    netplaySeat = session.mode === 'host' ? 0 : 1
    const np = new JsnesNetplay({
      roomId: session.roomId,
      seat: netplaySeat,
      bufferFrames: session.bufferFrames ?? 2,
      gameId: `${GBA_LINK_PROTOCOL_VERSION}:${GBAJS2_SHA256}:${gbaRomFingerprint(romBytes)}:${gbaRomFingerprint(new Uint8Array(hleBios))}`,
      captureInitialState: () => null,
      applyInitialState: () => {},
      captureOwnState: () => {
        if (engine) engine.pause()
        paused = true
        caps.delete('pause')
        options.onCaps?.(caps)
        updateBattery(engine)
        batteryBySeat[netplaySeat] = { data: saveViewBytes(engine)?.slice() ?? null }
        return serializeLinkBattery(batteryBySeat[netplaySeat])
      },
      applyPeerState: (state) => {
        const peerSeat = netplaySeat === 0 ? 1 : 0
        batteryBySeat[peerSeat] = parseLinkBattery(state)
      },
      onReady: () => {
        if (destroyed || netplay !== np || netplaySession !== session) return
        try { makeLinkCores() }
        catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          resumeSoloAfterLink(np)
          session.onError?.(message)
        }
      },
      onError: (message) => {
        if (destroyed || netplay !== np || netplaySession !== session) return
        resumeSoloAfterLink(np)
        session.onError?.(message)
      },
      onState: (state) => { if (netplay === np && netplaySession === session) session.onLinkState?.(state) },
      onPeerCount: (count) => { if (netplay === np && netplaySession === session) session.onPlayers?.(count) },
      onRoom: (roomId, isHost) => { if (netplay === np && netplaySession === session) session.onRoom?.(roomId, isHost) },
      onHostLeft: () => {
        if (destroyed || netplay !== np || netplaySession !== session) return
        resumeSoloAfterLink(np)
        session.onHostLeft?.()
      },
    })
    netplay = np
    try {
      await np.connect()
      return true
    } catch (error) {
      if (destroyed || netplay !== np || netplaySession !== session) return false
      resumeSoloAfterLink(np)
      session.onError?.(error instanceof Error ? error.message : String(error))
      return false
    }
  }

  const releaseExtraKeys = () => {
    for (const button of extraKeysHeld) inputSources.set(button, false, 'keyboard-extra')
    extraKeysHeld.clear()
  }

  const resetRemoteWaitOnWindowFocusChange = () => {
    // macOS 等系统切换窗口时可能继续保持 visible，但会暂停或显著降低 RAF 频率；恢复后重新计时，避免误判断线。
    netplayRemoteWaitStartedAt = null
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
    netplayRemoteWaitStartedAt = null
    updateBattery()
    inputSources.releaseSource('gamepad')
    inputSources.releaseSource('touchpad')
    inputSources.releaseSource('keyboard-extra')
    extraKeysHeld.clear()
  }
  const onPageHide = () => updateBattery()

  const destroy = () => {
    if (destroyed) return
    aborter.abort()
    if (saveTimer) window.clearInterval(saveTimer)
    saveTimer = 0
    window.removeEventListener('keydown', onExtraKeyDown, true)
    window.removeEventListener('keyup', onExtraKeyUp, true)
    window.removeEventListener('blur', releaseExtraKeys)
    window.removeEventListener('blur', resetRemoteWaitOnWindowFocusChange)
    window.removeEventListener('focus', resetRemoteWaitOnWindowFocusChange)
    document.removeEventListener('visibilitychange', onVisibilityChange)
    window.removeEventListener('pagehide', onPageHide)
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
    startedReady = false
    netplayActive = false
    if (netplayRaf) cancelAnimationFrame(netplayRaf)
    netplayRaf = 0
    cable?.destroy()
    cable = null
    const oldNetplay = netplay
    netplay = null
    netplaySession = null
    oldNetplay?.close()
    const oldEngines = new Set([...engines, ...(engine ? [engine] : [])])
    engines = []
    engine = null
    for (const core of oldEngines) disposeCore(core)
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
        const stored = readGbaJs2StorageValue(batteryKey)
        const current = readSaveRecord(stored, SAVE_STATE_TAG)
        if (current) previousSaveData = (JSON.parse(stored!).data as string)
        if (!current) legacySaveData = readSaveRecord(readGbaJs2StorageValue(legacyBatteryKey), LEGACY_SAVE_STATE_TAG)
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
      romBytes = (rom instanceof Uint8Array ? rom : new Uint8Array(rom)).slice()
      if (romBytes.byteLength < 0xc0 || romBytes.byteLength > MAX_ROM_BYTES) {
        throw Object.assign(new Error('GBA ROM 长度不合法，或压缩包里没有可识别的 .gba 游戏文件。'), { scope: 'content' as const })
      }

      const Core = window.GbaJs2Fix
      hleBios = window.GbaJs2FixBios ?? null
      if (!Core || !hleBios) throw new Error('gbajs2-fix 核心资源尚未完整加载')
      coreConstructor = Core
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
        const saved = readSaveRecord(readGbaJs2StorageValue(batteryKey), SAVE_STATE_TAG)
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
      window.addEventListener('blur', resetRemoteWaitOnWindowFocusChange)
      window.addEventListener('focus', resetRemoteWaitOnWindowFocusChange)
      document.addEventListener('visibilitychange', onVisibilityChange)
      window.addEventListener('pagehide', onPageHide)
      saveTimer = window.setInterval(updateBattery, 30_000)
      unlockAudio = () => {
        const audioContext = engine?.audio.context
        if (audioContext?.state === 'suspended') void audioContext.resume().catch(() => {})
      }
      window.addEventListener('pointerdown', unlockAudio, { once: true, capture: true })
      window.addEventListener('keydown', unlockAudio, { once: true, capture: true })
      window.addEventListener('touchend', unlockAudio, { once: true, capture: true })
      core.runStable()
      startedReady = true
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
      if (!core || destroyed || netplayActive) return null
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
      if (netplayActive) throw new Error('GBA 电缆联机中不能读档')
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
      if (!engine || destroyed || netplayActive || paused === next) return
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
    openGbaLinkNetplay: (session) => {
      if (!startedReady || !engine || destroyed || netplay || paused || !romBytes || !hleBios) return false
      netplaySession = session
      void startGbaNetplay()
      return true
    },
    closeNetplay: () => resumeSoloAfterLink(netplay ?? undefined),
    sendButton: (button, down) => setKey(button, down, 'touchpad'),
    screenshot: async () => canvasToBlob(canvas),
    nativeVideoSize: () => ({ width: 240, height: 160 }),
    volume: 1,
    captureSources: (): CaptureSources => ({ canvas, audioNode: engine?.audio.jsAudio ?? null, audioContext: engine?.audio.context ?? null }),
    destroy,
  }
}
