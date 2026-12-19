/**
 * AwayFL 运行时：无 WebAssembly 浏览器中的 Flash 后备。
 *
 * AwayFL 是近期仍维护的 JavaScript / TypeScript Flash 播放器。这里把每局装进独立同源 iframe，
 * 避免运行时的全局状态和 SharedObject 存档串到站点或其它游戏；兼容性仍按 AwayFL 自己的逐款验证名单放行。
 */
import type { CaptureSources, Capability, MountOptions, PadButton, RuntimeHandle } from '../types'
import { flashKeysFor, keyDesc } from '../flashKeys'
import { loadGameBytes } from '../romLoader'
import { assertSwf, assertSwfBlob, MAX_SWF_BYTES } from '@/lib/romValidation'
import { captureCanvasScreenshot } from '../recorder'
import { installAudioTap, type AudioTap } from '../audioTap'
import { startGamepadInput, type GamepadInput } from '../gamepadInput'
import { swfStageSize } from '../swfHeader'
import { AWAYFL_HOST_PATH, AWAYFL_VERSION } from '../paths'
import { getT, fmt } from '@/services/i18n'
import { diagLog, registerDiagnosticSnapshot } from '@/services/startupDiagnostics'
import { flashLocalSaveIdentity } from '../flashSaveIdentity'
import {
  AWAYFL_SAVE_FORMAT, AWAYFL_SAVE_MAX_BYTES, awayflStoragePrefix, readAwayflEntries, readOldAwayflEntries,
  replaceAwayflEntries, validAwayflEntries, type AwayflHostSaves, type AwayflSaveFile,
} from '../awayflSaves'
import { matchesFlashStorageSnapshot, snapshotFlashStorage } from '../ruffleSaves'
import { FlashMemoryStorage } from '../flashMemoryStorage'
import { flashSaveBlob, matchesFlashEntriesChecksumAsync } from '../flashSaveIntegrity'

const FRAME_READY_TIMEOUT_MS = 45_000
const START_TIMEOUT_MS = 90_000
const DEFAULT_STAGE = { width: 550, height: 400 }
const CHANNEL = '8bitgo-awayfl-v1'

interface AwayflMessage {
  channel: string
  type: 'ready' | 'started' | 'error' | 'save-warning'
  session?: string
  message?: string
  conflict?: boolean
}

function gameUrlFor(game: File | string, remoteUrl?: string): string {
  const value = remoteUrl || (typeof game === 'string' ? game : '')
  try {
    return value ? new URL(value, location.href).href : location.href
  } catch {
    return location.href
  }
}

function waitForeground(check: () => boolean, timeoutMs: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    let spent = 0
    let last = performance.now()
    const tick = () => {
      if (signal.aborted) return resolve(false)
      if (check()) return resolve(true)
      const now = performance.now()
      if (!document.hidden) spent += Math.min(now - last, 1000)
      last = now
      if (spent >= timeoutMs) return resolve(false)
      window.setTimeout(tick, 100)
    }
    tick()
  })
}

export function mount(container: HTMLElement, options: MountOptions): RuntimeHandle {
  const rt = getT().runtime
  const caps = new Set<Capability>()
  const aborter = new AbortController()
  const mountedAt = Date.now()
  let destroyed = false
  let ready = false
  let failed = false
  let hostReady = false
  let started = false
  let failureMessage = ''
  let stage = '挂载'
  let swfInfo = ''
  let stageSize: { width: number; height: number } | null = null
  let audioTap: AudioTap | null = null
  let volume = 1
  let memoryStorage: FlashMemoryStorage | null = null
  let backingStorage: Storage | null = null
  const storage = (): Storage => {
    // 只在开局前选择一次。运行中临时读失败时，切换到空内存会让读档和正在运行的宿主分属两处。
    if (backingStorage) return backingStorage
    try {
      const store = localStorage
      store.getItem('8bitgo.flash.storage-check')
      backingStorage = store
    } catch {
      memoryStorage = new FlashMemoryStorage()
      backingStorage = memoryStorage
      options.onSaveWarning?.(rt.flashSaveStorageFailed)
    }
    return backingStorage
  }
  let saveId = options.gameSlug || (typeof options.game === 'string' ? options.game : `local:${options.game.name}`)
  const legacySaveId = typeof options.game === 'string'
    ? options.catalogSlug && options.catalogSlug !== options.gameSlug ? options.catalogSlug : undefined
    : saveId
  const legacyEntries = (): Record<string, string> => {
    if (!legacySaveId) return {}
    if (typeof options.game !== 'string') return readOldAwayflEntries(storage(), legacySaveId)
    const current = readAwayflEntries(storage(), awayflStoragePrefix(legacySaveId))
    return validAwayflEntries(current) ? current : readOldAwayflEntries(storage(), legacySaveId)
  }
  let fingerprint: string | undefined
  let identityUncertain = false
  let loadedGame: { data: ArrayBuffer; remoteUrl?: string } | null = null
  let restoring = false
  let cancelRestore: ((destroying?: boolean) => void) | null = null
  let hostSession = 1
  let gamepad: GamepadInput | null = null
  const downKeys = new Set<string>()
  const removeListeners: Array<() => void> = []

  const markStage = (name: string, detail = '') => {
    stage = name
    diagLog('stage', 'info', `AwayFL · ${name}${detail ? ` · ${detail}` : ''} (+${Date.now() - mountedAt}ms)`)
  }
  const stopSnapshot = registerDiagnosticSnapshot(() =>
    `AwayFL 现场：${ready ? '已启动' : `卡在「${stage}」`}，挂载后 ${Math.round((Date.now() - mountedAt) / 100) / 10}s，SWF ${swfInfo || '未到'}，页面${document.hidden ? '在后台' : '在前台'}`,
  )

  const fail = (message: string, scope: 'runtime' | 'content' = 'runtime') => {
    if (destroyed || failed) return
    failed = true
    failureMessage = message
    diagLog('adapter', 'error', `AwayFL 失败（${stage}）：${message}`)
    options.onError?.(message, scope)
  }

  let iframe = document.createElement('iframe')
  iframe.title = options.gameName || 'Flash'
  iframe.setAttribute('allow', 'autoplay; fullscreen; gamepad')
  iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-pointer-lock')
  iframe.style.cssText = 'width:100%;height:100%;border:0;display:block;background:#000'
  iframe.src = `${AWAYFL_HOST_PATH}host.html?session=${hostSession}`
  container.appendChild(iframe)

  const childWindow = (): (Window & typeof globalThis) | null => iframe.contentWindow as (Window & typeof globalThis) | null
  const hostSaves = (): AwayflHostSaves | undefined =>
    (childWindow() as (Window & { __8bitgoAwayflSaves?: AwayflHostSaves }) | null)?.__8bitgoAwayflSaves
  const stageCanvas = (): HTMLCanvasElement | null => {
    try {
      const canvas = iframe.contentDocument?.querySelector('canvas') ?? null
      return canvas && canvas.width > 2 && canvas.height > 2 ? canvas : null
    } catch {
      return null
    }
  }
  const post = (type: string, detail: Record<string, unknown> = {}, transfer?: Transferable[]) => {
    try {
      childWindow()?.postMessage({ channel: CHANNEL, session: String(hostSession), type, ...detail }, location.origin, transfer ?? [])
    } catch {
      /* 会话已销毁或 iframe 尚未导航完成 */
    }
  }

  let manuallyInteracted = false
  const resumeAudio = () => {
    const ctx = audioTap?.ctx
    if (ctx?.state === 'suspended') void ctx.resume().catch(() => {})
  }
  const applyVolume = () => {
    try {
      if (audioTap?.node) audioTap.node.gain.value = volume
    } catch {
      /* 音频探针不可用时不影响游戏 */
    }
  }
  const onInteraction = () => {
    if (manuallyInteracted) return
    manuallyInteracted = true
    resumeAudio()
    options.onFirstInteraction?.()
  }
  for (const type of ['pointerdown', 'keydown', 'touchend'] as const) {
    window.addEventListener(type, onInteraction, { capture: true, once: true })
    removeListeners.push(() => window.removeEventListener(type, onInteraction, { capture: true }))
  }

  const focusGame = () => {
    try {
      iframe.focus({ preventScroll: true })
      childWindow()?.focus()
    } catch {
      /* iframe 已拆除 */
    }
  }

  const keys = flashKeysFor(options.catalogSlug ?? options.gameSlug, options.flashControls)
  const dispatchKey = (name: string, down: boolean) => {
    const desc = keyDesc(name)
    if (!desc) return
    post(down ? 'keydown' : 'keyup', { key: desc.key, code: desc.code, keyCode: desc.keyCode })
  }

  markStage('下载 SWF')
  const gameBytes = loadGameBytes(options.game, options.onProgress, aborter.signal, {
    maxBytes: MAX_SWF_BYTES + 16 * 1024 * 1024,
    maxUnpackedBytes: MAX_SWF_BYTES,
    validate: assertSwf,
    validateBlob: assertSwfBlob,
  }, options.onRomLoadStart, options.onRomNetworkStage)
  void gameBytes.catch(() => {})

  const onMessage = (event: MessageEvent) => {
    if (event.source !== iframe.contentWindow || event.origin !== location.origin) return
    const data = event.data as AwayflMessage | null
    if (!data || data.channel !== CHANNEL || data.session !== String(hostSession)) return
    if (data.type === 'ready') {
      hostReady = true
      // AwayFL 建 Player 时会创建音频上下文；在 start 消息之前先装探针。
      const win = childWindow()
      if (win) audioTap = installAudioTap(win as unknown as Window & Record<string, unknown>, 'shared-output')
      applyVolume()
    } else if (data.type === 'started') {
      started = true
    } else if (data.type === 'error') {
      failureMessage = data.message || 'AwayFL failed to load this SWF'
      if (started && ready && !restoring) fail(fmt(rt.flashLoadFailed, { msg: failureMessage }), 'runtime')
    } else if (data.type === 'save-warning') {
      options.onSaveWarning?.(data.conflict ? rt.flashSaveConflict : rt.flashSaveStorageFailed)
    }
  }
  window.addEventListener('message', onMessage)
  removeListeners.push(() => window.removeEventListener('message', onMessage))

  const launch = () => {
    if (!loadedGame) throw new Error(rt.flashReloadFailed)
    const bytes = loadedGame.data.slice(0)
    const size = stageSize ?? DEFAULT_STAGE
    // 子页面可能单独失去存储读取能力。带上本局已有槽，让它仍能从正确进度启动。
    let seed: Record<string, string> | undefined
    try { seed = readAwayflEntries(storage(), awayflStoragePrefix(saveId)) }
    catch { options.onSaveWarning?.(rt.flashSaveStorageFailed) }
    post('start', {
      bytes,
      gameUrl: gameUrlFor(options.game, loadedGame.remoteUrl),
      storageKey: saveId,
      memoryOnly: Boolean(memoryStorage),
      seed,
      width: size.width,
      height: size.height,
    }, [bytes])
  }

  const start = async () => {
    markStage('加载 AwayFL')
    const frameReady = await waitForeground(() => hostReady || Boolean(failureMessage), FRAME_READY_TIMEOUT_MS, aborter.signal)
    if (destroyed) return
    if (failureMessage) {
      fail(fmt(rt.flashLoadFailed, { msg: failureMessage }))
      return
    }
    if (!frameReady || !hostReady) {
      fail(fmt(rt.flashInitFailed, { msg: 'AwayFL player did not initialize' }))
      return
    }

    let loaded: Awaited<typeof gameBytes>
    try {
      markStage('等 SWF')
      loaded = await gameBytes
    } catch (error) {
      if (destroyed || aborter.signal.aborted) return
      fail(fmt(rt.flashLoadFailed, { msg: error instanceof Error ? error.message : String(error) }), 'content')
      return
    }
    if (destroyed) return

    if (typeof options.game !== 'string') {
      const identity = await flashLocalSaveIdentity(loaded.data, globalThis.crypto?.subtle, aborter.signal)
      if (destroyed) return
      saveId = identity.id
      fingerprint = identity.fingerprint
      identityUncertain = identity.uncertain
    }
    loadedGame = loaded
    // 在启动前确认父页能否访问存储，让子页在禁用时也使用本局内存。
    try {
      readAwayflEntries(storage(), awayflStoragePrefix(saveId))
    } catch {
      // 存储对象存在时，枚举或读取实际槽仍可能失败。不要让宿主启动中断。
      memoryStorage = new FlashMemoryStorage()
      backingStorage = memoryStorage
      options.onSaveWarning?.(rt.flashSaveStorageFailed)
    }
    // 旧版标准站内游戏的 slug 可以直接对应；本地同名文件无法确认归属，只提供手动恢复。
    if (typeof options.game === 'string' && /^[a-z0-9][a-z0-9~.-]*$/.test(saveId) && saveId.length < 120) {
      try {
        const store = storage()
        const prefix = awayflStoragePrefix(saveId)
        if (!Object.keys(readAwayflEntries(store, prefix)).length) {
          const previous = readOldAwayflEntries(store, saveId)
          if (validAwayflEntries(previous)) replaceAwayflEntries(store, prefix, previous)
        }
      } catch { options.onSaveWarning?.(rt.flashSaveStorageFailed) }
    }
    swfInfo = `${Math.round(loaded.data.byteLength / 1024)}KB${loaded.fromCache ? '（本地缓存）' : ''}`
    const size = swfStageSize(loaded.data) ?? DEFAULT_STAGE
    stageSize = size
    options.onProgress?.({ phase: 'starting', ratio: 0.2 })
    markStage('启动虚拟机', `${size.width}×${size.height}`)
    launch()

    markStage('等主循环')
    const didStart = await waitForeground(() => started || Boolean(failureMessage), START_TIMEOUT_MS, aborter.signal)
    if (destroyed) return
    if (failureMessage) {
      fail(fmt(rt.flashLoadFailed, { msg: failureMessage }), 'content')
      return
    }
    if (!didStart || !started) {
      fail(fmt(rt.flashLoadFailed, { msg: 'AwayFL did not start this SWF' }), 'content')
      return
    }

    ready = true
    markStage('可以玩了')
    options.onProgress?.({ phase: 'starting', ratio: 1 })
    options.onReady?.()
    options.onStart?.()
    caps.add('volume')
    caps.add('screenshot')
    caps.add('record')
    caps.add('saveState')
    if (keys) {
      caps.add('touchpad')
      caps.add('gamepad')
      gamepad = startGamepadInput((button, down) => handle.sendButton?.(button, down, 0))
    }
    options.onCaps?.(caps)
    applyVolume()
    focusGame()
  }

  // 固定版本的宿主会同步刷出 AVM1 和 AVM2 的共享对象。
  const flushSaves = async () => {
    const saves = hostSaves()
    if (!saves) throw new Error(rt.flashStorageUnavailable)
    saves.flush()
    // 空间可能刚恢复；导出或读档前尽量把缓冲写回，冲突时仍由 snapshot 保留本局。
    saves.commit()
    if (destroyed) throw new Error(rt.flashReloadFailed)
    return saves
  }

  const reloadHost = async (signal: AbortSignal) => {
    const available = await waitForeground(() => hostReady || Boolean(failureMessage), FRAME_READY_TIMEOUT_MS, signal)
    if (!available || !hostReady || failureMessage || destroyed) throw new Error(rt.flashReloadFailed)
    launch()
    const complete = await waitForeground(() => started || Boolean(failureMessage), START_TIMEOUT_MS, signal)
    if (!complete || !started || failureMessage || destroyed) throw new Error(rt.flashReloadFailed)
    applyVolume()
    focusGame()
  }

  const restoreSaves = async (entries: Record<string, string>) => {
    if (!ready || destroyed || restoring) throw new Error(rt.flashReloadFailed)
    restoring = true
    let before: Map<string, string> | undefined
    let imported: Map<string, string> | undefined
    const previousFrame = iframe
    const previousAudio = audioTap
    const previousSession = hostSession
    let replacement: HTMLIFrameElement | undefined
    const prefix = awayflStoragePrefix(saveId)
    const restoreController = new AbortController()
    let cancelled = false
    const rollback = () => {
      if (!before || !imported) return
      const nextSaves = replacement ? hostSaves() : undefined
      nextSaves?.freeze()
      const importedEntries = Object.fromEntries([...imported].map(([key, value]) => [key.slice(prefix.length), value]))
      const store = storage()
      if (matchesFlashStorageSnapshot(store, prefix, imported) ||
        (nextSaves?.basedOn(importedEntries) && nextSaves.matches())) {
        replaceAwayflEntries(store, prefix, Object.fromEntries(
          [...before].map(([key, value]) => [key.slice(prefix.length), value]),
        ))
      }
    }
    cancelRestore = (destroying = false) => {
      cancelled = true
      restoreController.abort()
      rollback()
      if (destroying && replacement) {
        previousFrame.remove()
        if (previousAudio?.ctx && previousAudio.ctx.state !== 'closed') void previousAudio.ctx.close().catch(() => {})
      }
    }
    try {
      const saves = await flushSaves()
      if (cancelled || destroyed) throw new Error(rt.flashReloadFailed)
      if (!saves.matches()) throw new Error(rt.flashSaveConflict)
      // 旧实例的 unload 也会刷盘，冻结后才能安全地替换整组槽。
      saves.freeze()
      if (!saves.persistent()) {
        memoryStorage ??= new FlashMemoryStorage()
        backingStorage = memoryStorage
        replaceAwayflEntries(memoryStorage, prefix, saves.snapshot())
      }
      const store = storage()
      before = snapshotFlashStorage(store, prefix)
      replaceAwayflEntries(store, prefix, entries)
      imported = snapshotFlashStorage(store, prefix)
      // 新播放器就绪前保留旧实例，启动失败时还能回到刚才的游戏画面和内存进度。
      replacement = previousFrame.cloneNode(false) as HTMLIFrameElement
      previousFrame.style.display = 'none'
      iframe = replacement
      hostSession++
      audioTap = null
      hostReady = false
      started = false
      failureMessage = ''
      replacement.src = `${AWAYFL_HOST_PATH}host.html?session=${hostSession}`
      container.appendChild(replacement)
      await reloadHost(restoreController.signal)
      if (cancelled) throw new Error(rt.flashReloadFailed)
      previousFrame.remove()
      if (previousAudio?.ctx && previousAudio.ctx.state !== 'closed') void previousAudio.ctx.close().catch(() => {})
    } catch (error) {
      if (destroyed) throw error
      try {
        // 重载期间别的标签页可能已保存，回滚只能作用于本次导入的内容。
        rollback()
      } catch (rollbackError) {
        // 即使浏览器拒绝回滚，也必须恢复旧播放器，让玩家可以导出内存中的进度。
        options.onSaveWarning?.(rt.flashSaveStorageFailed)
        diagLog('adapter', 'error', `AwayFL 存档回滚失败：${String(rollbackError)}`)
      }
      if (replacement) {
        try {
          const ctx = audioTap?.ctx
          if (ctx && ctx !== previousAudio?.ctx && ctx.state !== 'closed') void ctx.close().catch(() => {})
        } catch { /* 新播放器可能尚未创建音频 */ }
        replacement.remove()
        iframe = previousFrame
        iframe.style.display = 'block'
        hostSession = previousSession
        audioTap = previousAudio
        hostReady = true
        started = true
        failureMessage = ''
        applyVolume()
        focusGame()
      }
      const oldSaves = hostSaves()
      oldSaves?.resume()
      oldSaves?.commit()
      throw error
    } finally {
      cancelRestore = null
      restoring = false
    }
  }

  const onPageHide = () => {
    try {
      if (restoring) cancelRestore?.()
      else {
        const saves = hostSaves()
        saves?.flush()
        saves?.commit()
      }
    } catch { options.onSaveWarning?.(rt.flashSaveStorageFailed) }
  }
  window.addEventListener('pagehide', onPageHide)
  removeListeners.push(() => window.removeEventListener('pagehide', onPageHide))

  const handle: RuntimeHandle = {
    caps,
    volume,
    nativeVideoSize() {
      return swfStageSizeFromInfo()
    },
    get saveMetadata() {
      return { core: 'awayfl', build: AWAYFL_VERSION, format: 'awayfl-shared-object', romFingerprint: fingerprint }
    },
    get saveArchiveKey() { return saveId },
    get legacySaveArchiveKey() { return legacySaveId },
    get saveIdentityUncertain() { return identityUncertain },
    saveExt: 'awayfl-save.json',
    async saveState() {
      const saves = await flushSaves()
      const entries = saves.snapshot()
      if (!validAwayflEntries(entries)) throw new Error(rt.flashNoSave)
      const file: AwayflSaveFile = {
        format: AWAYFL_SAVE_FORMAT, version: 1, slug: saveId, savedAt: new Date().toISOString(), entries,
      }
      return flashSaveBlob(file, fmt(rt.flashSaveTooLarge, { max: '64' }))
    },
    async loadState(data) {
      if (!data.byteLength || data.byteLength > AWAYFL_SAVE_MAX_BYTES) throw new Error(rt.flashSaveBad)
      let file: AwayflSaveFile
      try { file = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)) as AwayflSaveFile }
      catch { throw new Error(rt.flashSaveBad) }
      if (file?.format !== AWAYFL_SAVE_FORMAT || file.version !== 1 || !validAwayflEntries(file.entries) ||
        !await matchesFlashEntriesChecksumAsync(file.entries, file.checksum)) {
        throw new Error(rt.flashSaveBad)
      }
      if (file.slug !== saveId && (!legacySaveId || file.slug !== legacySaveId)) throw new Error(rt.flashSaveForeign)
      await restoreSaves(file.entries)
      return rt.flashSaveImported
    },
    hasLegacyFlashSave() {
      if (!legacySaveId) return false
      try { return validAwayflEntries(legacyEntries()) }
      catch { return false }
    },
    async recoverLegacyFlashSave() {
      if (!legacySaveId) throw new Error(rt.flashNoSave)
      const entries = legacyEntries()
      if (!validAwayflEntries(entries)) throw new Error(rt.flashNoSave)
      await restoreSaves(entries)
      return rt.flashSaveImported
    },
    focus: focusGame,
    setVolume(next: number) {
      volume = Math.max(0, Math.min(1, next))
      applyVolume()
    },
    padButtons: keys ? (Object.keys(keys.p1) as PadButton[]) : [],
    coopButtons: keys?.p2 ? (Object.keys(keys.p2) as PadButton[]) : [],
    gamepads: () => {
      try {
        return Array.from(navigator.getGamepads?.() ?? []).filter(Boolean).map((pad) => pad!.id)
      } catch {
        return []
      }
    },
    sendButton(button, down, seat = 0) {
      if (!keys) return
      const name = (seat === 1 ? keys.p2 : keys.p1)?.[button]
      if (!name) return
      const id = `${seat}:${name}`
      if (down === downKeys.has(id)) return
      if (down) {
        downKeys.add(id)
        focusGame()
        resumeAudio()
      } else downKeys.delete(id)
      dispatchKey(name, down)
    },
    captureSources(): CaptureSources | null {
      const canvas = stageCanvas()
      if (!canvas) return null
      return { canvas, audioNode: audioTap?.node ?? null, audioContext: audioTap?.ctx ?? null }
    },
    async screenshot() {
      const canvas = stageCanvas()
      return canvas ? captureCanvasScreenshot(canvas, { directFallback: false }) : null
    },
    destroy() {
      // 移除 iframe 不保证触发 unload；先同步刷出游戏尚未写盘的共享对象。
      try {
        if (restoring) cancelRestore?.(true)
        const saves = hostSaves()
        saves?.flush()
        saves?.commit()
        saves?.freeze()
      } catch { /* 播放框可能已经离开 */ }
      destroyed = true
      aborter.abort()
      stopSnapshot()
      gamepad?.stop()
      gamepad = null
      for (const remove of removeListeners.splice(0)) remove()
      for (const id of downKeys) dispatchKey(id.slice(id.indexOf(':') + 1), false)
      downKeys.clear()
      post('destroy')
      const ctx = audioTap?.ctx
      if (ctx && ctx.state !== 'closed') void ctx.close().catch(() => {})
      audioTap = null
      try { iframe.src = 'about:blank' } catch { /* ignore */ }
      iframe.remove()
    },
  }

  function swfStageSizeFromInfo() {
    return stageSize
  }
  void start().catch((error) => fail(fmt(rt.flashLoadFailed, { msg: error instanceof Error ? error.message : String(error) })))
  return handle
}
