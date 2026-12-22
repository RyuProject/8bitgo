/** 部分街机整机状态较大，桌面文件导入允许更高上限，低内存设备仍会收紧。 */
export const MAX_ARCADE_SAVE_FILE_BYTES = 256 * 1024 * 1024

/**
 * RASTATE 的块长度按 8 字节对齐。先检查结构，避免截断文件进入核心；
 * 老版裸核心状态由调用方另行核对尺寸。
 */
export function arcadeStateShape(bytes: Uint8Array): { kind: 'rastate'; coreBytes: number } | { kind: 'legacy' | 'invalid' } {
  if (bytes.length < 16) return { kind: 'invalid' }
  const magic = [82, 65, 83, 84, 65, 84, 69]
  if (!magic.every((byte, i) => bytes[i] === byte)) {
    // 损坏的 RASTATE 文件头不能作为旧版裸档交给核心。
    return magic.slice(0, -1).every((byte, i) => bytes[i] === byte) ? { kind: 'invalid' } : { kind: 'legacy' }
  }
  if (bytes[7] !== 1) return { kind: 'invalid' }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 8
  let coreBytes = 0
  for (let blocks = 0; blocks < 64 && offset <= bytes.length - 8; blocks++) {
    const tag = String.fromCharCode(...bytes.subarray(offset, offset + 4))
    const size = view.getUint32(offset + 4, true)
    offset += 8
    if (tag === 'END ') return size === 0 && coreBytes > 0 ? { kind: 'rastate', coreBytes } : { kind: 'invalid' }
    if (tag === 'MEM ') {
      if (coreBytes || !size) return { kind: 'invalid' }
      coreBytes = size
    }
    const padded = Math.ceil(size / 8) * 8
    if (padded > bytes.length - offset) return { kind: 'invalid' }
    offset += padded
  }
  return { kind: 'invalid' }
}

/**
 * RetroArch 的 load_state 把任务放进队列并原样返回第二个参数，无法确认反序列化结果。
 * 每次使用独立文件，避免连续读档时上一轮的清理计时器删掉下一轮的文件。
 */
export function createArcadeStateLoader(options: {
  write: (path: string, data: Uint8Array) => void
  remove: (path: string) => void
  submit: (path: string) => void
  onFailure: () => void
  onRead?: () => void
  onTimeout?: () => void
  schedule: (fn: () => void) => number
  cancel: (timer: number) => void
}) {
  type Result = 'read' | 'failed' | 'timeout' | 'disposed'
  let sequence = 0
  const pending = new Map<string, { timer: number; read: boolean; complete: (result: Result) => void }>()
  const busy = () => [...pending.values()].some((entry) => !entry.read)
  const releaseFile = (name: string) => {
    try { options.remove(`/${name}`) } catch { /* 核心可能已清理该文件。 */ }
  }
  const remove = (name: string, result?: Result) => {
    const entry = pending.get(name)
    if (!entry) return
    pending.delete(name)
    options.cancel(entry.timer)
    if (!entry.read) releaseFile(name)
    if (result) entry.complete(result)
  }
  return {
    busy,
    load(bytes: Uint8Array) {
      // 阻塞读档任务一次只能有一份；重复提交可能被核心静默丢弃并堆积大文件。
      if (busy()) throw new Error('街机读档仍在处理')
      const name = `8bg-arcade-${++sequence}.state`
      try {
        options.write(`/${name}`, bytes)
      } catch (error) {
        // 写入大文件时可能只写了一部分，失败后也要释放核心文件系统里的空间。
        releaseFile(name)
        throw error
      }
      let complete!: (result: Result) => void
      const done = new Promise<Result>((resolve) => { complete = resolve })
      const timer = options.schedule(() => {
        const entry = pending.get(name)
        if (!entry) return
        remove(name, entry.read ? undefined : 'timeout')
        // 已读完的文件只保留日志关联；尚未读到时才需要提示，避免把正常读档报成失败。
        if (!entry.read) options.onTimeout?.()
      })
      pending.set(name, { timer, read: false, complete })
      try { options.submit(name) } catch (error) { remove(name, 'disposed'); throw error }
      return done
    },
    observe(line: string) {
      // 只关联本次提交的文件，避免把游戏自己的报错误报为玩家读档失败。
      const failed = /\[State\]:?\s+.*failed to load state/i.test(line)
      const read = /\[State\]:?\s+.*loading state/i.test(line)
      if (!failed && !read) return
      for (const [name, entry] of pending) {
        if (!line.includes(`"${name}"`)) continue
        if (failed) {
          remove(name, 'failed')
          options.onFailure()
        } else if (!entry.read) {
          // 此日志由核心读完文件后输出，内存中的副本已经可以释放。
          entry.read = true
          releaseFile(name)
          try { options.onRead?.() } finally {
            // 反序列化失败可能紧接着在同一调用栈输出，先让失败结果有机会完成。
            queueMicrotask(() => entry.complete('read'))
          }
        }
        break
      }
    },
    dispose() { for (const name of pending.keys()) remove(name, 'disposed') },
  }
}

/**
 * RetroArch 的读档任务需要主循环推进。暂停时暂借主循环，读完后恢复玩家选择的状态。
 * 期间玩家再次切换暂停时，以最后一次操作为准。
 */
export function createArcadeLoadPlayback(get: () => {
  paused?: boolean
  pause?: () => void
  play?: () => void
} | undefined) {
  let restorePause = false
  const play = (player: ReturnType<typeof get>) => {
    player?.play?.()
  }
  const pause = (player: ReturnType<typeof get>) => {
    player?.pause?.()
  }
  return {
    begin() {
      const player = get()
      if (player?.paused && player.play && player.pause) {
        play(player)
        restorePause = true
      }
    },
    setPaused(paused: boolean, loading: boolean) {
      const player = get()
      if (restorePause || (paused && loading && player?.play && player.pause)) {
        restorePause = paused
        // 任务还在排队时不能停主循环，恢复操作会在读完或超时后执行。
        if (player?.paused) play(player)
        return
      }
      if (paused) pause(player)
      else play(player)
    },
    settle() {
      if (!restorePause) return
      restorePause = false
      pause(get())
    },
  }
}

/** Blob 构造时会同步复制视图，普通 WASM 内存无需再 slice 一次。共享内存需先转成普通缓冲区。 */
export function snapshotEjsState(state: Uint8Array): Blob {
  const bytes = Object.prototype.toString.call(state.buffer) === '[object SharedArrayBuffer]' ? state.slice() : state
  return new Blob([bytes as BlobPart], { type: 'application/octet-stream' })
}

type EjsStateManager = {
  getState: () => Uint8Array
  functions?: { saveStateInfo?: () => string }
  Module?: { HEAPU8?: Uint8Array; EmulatorJSGetState?: unknown; _free?: (pointer: number) => void }
}

/** 核对核心内存块尺寸，避免旧核心或其它驱动的快照被强行反序列化。 */
export function matchesArcadeStateSize(bytes: Uint8Array, manager: EjsStateManager): boolean {
  const incoming = arcadeStateShape(bytes)
  if (incoming.kind === 'invalid') return false
  return withEjsStateView(manager, true, (current) => {
    if (!current?.length) return false
    const shape = arcadeStateShape(current)
    const incomingSize = incoming.kind === 'rastate' ? incoming.coreBytes : bytes.length
    return shape.kind === 'rastate' ? incomingSize === shape.coreBytes
      : shape.kind === 'legacy' && incomingSize === current.length
  })
}

/**
 * 旧 ABI 的 save_state_info 每次都分配一份序列化数据，调用方负责释放。
 * 在释放前直接读取有效范围，既避免泄漏，也省掉 getState() 的整份中间副本。
 * 带新版胶水的核心继续走引擎的释放逻辑。
 */
function withEjsStateView<T>(manager: EjsStateManager, directLegacy: boolean, read: (state: Uint8Array | null) => T): T {
  const info = manager.functions?.saveStateInfo
  if (directLegacy && typeof manager.Module?.EmulatorJSGetState !== 'function' && typeof info === 'function') {
    const [sizeText, pointerText, ok] = info.call(manager.functions).split('|')
    if (ok !== '1') throw new Error('核心暂时无法生成即时存档')
    const size = Number(sizeText)
    const pointer = Number(pointerText)
    // 核心可能在序列化时扩展内存，因此在调用之后再读取 HEAPU8。
    const heap = manager.Module?.HEAPU8
    if (!heap || !Number.isSafeInteger(size) || size <= 0 || !Number.isSafeInteger(pointer) ||
        pointer <= 0 || pointer > heap.length - size) throw new Error('核心返回的即时存档范围无效')
    try { return read(heap.subarray(pointer, pointer + size)) } finally {
      // 说明字符串位于核心栈上，只有返回的状态数据由核心堆分配。
      manager.Module?._free?.(pointer)
    }
  }
  const state = manager.getState()
  return read(state?.length ? state : null)
}

export function snapshotEjsManagerState(manager: EjsStateManager, directLegacy: boolean): Blob | null {
  return withEjsStateView(manager, directLegacy, (state) => state ? snapshotEjsState(state) : null)
}

/** 探测能力只需要长度，旧核心无需为此复制整份快照。 */
export function hasEjsManagerState(manager: EjsStateManager, directLegacy: boolean): boolean {
  return withEjsStateView(manager, directLegacy, (state) => Boolean(state?.length))
}

/** 联机托管需要独立字节数组；复制后立即释放旧核心分配的状态。 */
export function copyEjsManagerState(manager: EjsStateManager, directLegacy: boolean): Uint8Array | undefined {
  return withEjsStateView(manager, directLegacy, (state) => state?.slice())
}

/** 引擎的旧接口可能不返回值，只有明确返回 false 才表示提交失败。 */
export function loadEjsState(manager: { loadState: (state: Uint8Array) => unknown }, data: ArrayBuffer): boolean {
  if (!data.byteLength) return false
  return manager.loadState(new Uint8Array(data)) !== false
}
