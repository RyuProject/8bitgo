/**
 * 当前版 MAME 在退出机器时才写 NVRAM。RetroArch 的 savefiles 只处理 libretro
 * 电池内存，无法替代这一步，因此只在播放器确定销毁时请求卸载核心。
 */
type OpenFile = (path: string, flags: string | number, ...args: unknown[]) => unknown

export interface MameNativeSaveManager {
  Module?: { EmscriptenSendCommand?: (command: string) => void }
  FS?: { open?: OpenFile }
  getFrameNum?: () => number
}

/**
 * MAME 的卸载通过 RetroArch 主循环排队执行。观察本局 NVRAM / 配置写入后，
 * 等写入与帧计数稳定再同步 IndexedDB。没有可观察写入时仍有界等待，交给调用方尽力同步。
 */
export async function finalizeMameNativeSave(
  manager: MameNativeSaveManager | undefined,
  directory: string,
  timing: { now: () => number; wait: (ms: number) => Promise<void> } = {
    now: () => performance.now(),
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  },
): Promise<boolean> {
  const send = manager?.Module?.EmscriptenSendCommand
  const fs = manager?.FS
  if (!send || !fs || !directory.startsWith('/data/saves/8bg-arcade-v1-')) return false
  const original = fs.open
  let lastWrite: number | undefined
  let lastFrame: number | undefined
  let frameChanged = timing.now()
  let wrapped: OpenFile | undefined
  if (original) {
    wrapped = function (this: unknown, path, flags, ...args) {
      const stream = original.call(this, path, flags, ...args)
      const writing = typeof flags === 'number' ? Boolean(flags & 3) : /[wa+]/.test(flags)
      if (writing && typeof path === 'string' && path.startsWith(`${directory}/`) && /\/mame\/(?:nvram|cfg)\//i.test(path)) {
        lastWrite = timing.now()
      }
      return stream
    }
    try { fs.open = wrapped } catch { wrapped = undefined }
  }
  try {
    // 此命令让 RetroArch 先卸载旧核心，再尝试加载不存在的本地占位路径。
    // 当前引擎未导出 retro_deinit，直接暂停或发送 SAVE_FILES 都不会触发 MAME 的 NVRAM 写入。
    send.call(manager?.Module, 'LOAD_CORE /__8bitgo_mame_session_ended__.missing')
    const start = timing.now()
    while (timing.now() - start < 2500) {
      await timing.wait(50)
      let frame: number | undefined
      try { frame = manager?.getFrameNum?.() } catch { /* 卸载后的核心可能已不可调用。 */ }
      if (frame !== lastFrame) {
        lastFrame = frame
        frameChanged = timing.now()
      }
      if (lastWrite !== undefined && timing.now() - Math.max(lastWrite, frameChanged) >= 150) return true
    }
    return false
  } catch {
    return false
  } finally {
    if (wrapped && fs.open === wrapped) {
      try { fs.open = original } catch { /* 引擎可能已经销毁文件系统。 */ }
    }
  }
}

/** 退出时等待本地写盘，浏览器存储卡住也不能无限阻止离开。 */
export function persistMameNativeSave(fs: {
  syncfs?: (populate: boolean, callback: (error?: unknown) => void) => void
}): Promise<boolean> {
  if (!fs.syncfs) return Promise.resolve(false)
  return new Promise((resolve) => {
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(ok)
    }
    const timer = setTimeout(() => finish(false), 1500)
    try { fs.syncfs!(false, (error) => finish(!error)) } catch { finish(false) }
  })
}
