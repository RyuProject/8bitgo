type MameContent = {
  fileName?: string
  gameManager?: {
    fileName?: string
    FS?: {
      mkdir?: (path: string) => void
      rename?: (oldPath: string, newPath: string) => void
      readFile?: (path: string) => Uint8Array
      writeFile: (path: string, data: string | Uint8Array, options?: { canOwn?: boolean }) => void
    }
  }
}

/** MAME 从内容的父目录找 ROM 与 BIOS，callMain 使用引擎实例上的文件名。 */
export function placeMameContent(emu: MameContent): string | null {
  const gm = emu.gameManager
  const fs = gm?.FS
  const name = emu.fileName || gm?.fileName
  const base = name?.split('/').filter(Boolean).pop()
  if (!gm || !fs || !name || !base) return null
  const target = `roms/${base}`
  if (name !== target) {
    try { fs.mkdir?.('/roms') } catch { /* 目录可能已存在。 */ }
    const source = '/' + name.replace(/^\/+/, '')
    let moved = false
    try {
      // 大型街机包只需改变目录，复制会在开局时额外占用一整份 ROM 的内存。
      if (fs.rename) { fs.rename(source, '/' + target); moved = true }
    } catch { /* 旧版文件系统不支持移动时，继续走复制兼容路径。 */ }
    if (!moved) {
      try {
        const bytes = fs.readFile?.(source)
        if (!bytes) return null
        // readFile 返回独立缓冲区，交给 MEMFS 持有可避免再复制一次。
        fs.writeFile('/' + target, bytes, { canOwn: true })
      } catch { return null }
    }
  }
  // 旧包装层可能读取 gameManager 的同名字段，保持两处一致。
  emu.fileName = target
  gm.fileName = target
  return target
}
