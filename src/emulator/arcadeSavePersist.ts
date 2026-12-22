import type { IdbfsPersistFilter, IdbfsSet } from './ejsSaveFs'
import { saveBytesFingerprint } from './saveBytesFingerprint'

interface ArcadeSaveFs {
  readdir(path: string): string[]
  stat(path: string): { mode: number; size: number; mtime?: Date | number }
  isDir(mode: number): boolean
  readFile(path: string): Uint8Array
  writeFile(path: string, data: Uint8Array): void
  utime?(path: string, atime: number, mtime: number): void
}

const MAX_FILE_BYTES = 128 * 1024 * 1024
const timeOf = (time: Date | number | undefined) => time instanceof Date ? time.getTime() : Number(time)

/**
 * 街机核心退出时会重写未变化的 NVRAM。只看时间会让旧标签页盖掉新进度，
 * 因此在同一笔 IndexedDB 事务里核对开局基线；冲突时保留本局副本。
 */
export function createArcadeSavePersistFilter(
  fs: ArcadeSaveFs,
  directory: string,
  onConflict: () => void,
): IdbfsPersistFilter {
  const known = new Map<string, { hash: string; time: number }>()
  const backups = new Map<string, { path: string; hash: string; persistedHash?: string }>()
  const blocked = new Set<string>()
  const session = `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`
  let warned = false
  const warn = () => { if (!warned) { warned = true; onConflict() } }
  const matches = (path: string) => path.startsWith(`${directory}/`) &&
    !path.endsWith('.bak') && !path.endsWith('/.legacy-migration-skipped')
  const read = (path: string) => {
    const size = fs.stat(path).size
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_FILE_BYTES) throw new Error('街机存档大小超出限制')
    const bytes = fs.readFile(path)
    if (bytes.length !== size) throw new Error('街机存档读取不完整')
    return bytes
  }
  // 只扫描本局隔离目录。缺少基线的文件在写入时按未知版本处理。
  let scanned = 0
  const scan = (dir: string, depth: number) => {
    let names: string[]
    try { names = fs.readdir(dir) } catch { return }
    for (const name of names) {
      if (name === '.' || name === '..' || ++scanned > 4096) continue
      const path = `${dir}/${name}`
      try {
        const stat = fs.stat(path)
        if (fs.isDir(stat.mode)) { if (depth < 10) scan(path, depth + 1) }
        else if (matches(path)) known.set(path, { hash: saveBytesFingerprint(read(path)), time: timeOf(stat.mtime) })
      } catch { /* 无法读取的文件不建立基线，后续不能覆盖主档。 */ }
    }
  }
  scan(directory, 0)

  return {
    remotePathsToVerify(src: IdbfsSet, dst: IdbfsSet) {
      const paths: string[] = []
      for (const path of Object.keys(src.entries)) {
        const previous = known.get(path)
        const remote = dst.entries[path]
        if (!matches(path) || !previous || !remote || blocked.has(path) || timeOf(remote.timestamp) !== previous.time) continue
        try { if (saveBytesFingerprint(read(path)) !== previous.hash) paths.push(path) } catch { /* prepare 会处理失败。 */ }
      }
      return paths
    },
    prepare(src: IdbfsSet, dst: IdbfsSet) {
      const entries = { ...src.entries }
      const written: Array<[string, { hash: string; time: number }]> = []
      const savedBackups: Array<[string, string]> = []
      let failed = false
      for (const [path, local] of Object.entries(src.entries)) {
        if (!matches(path)) continue
        try {
          // IDBFS 也会列出目录；保留目录项才能在下一次启动时恢复其子文件。
          if (fs.isDir(fs.stat(path).mode)) continue
          const bytes = read(path)
          if (!bytes.length) { delete entries[path]; continue }
          const hash = saveBytesFingerprint(bytes)
          const previous = known.get(path)
          const remote = dst.entries[path]
          const remoteTime = remote ? timeOf(remote.timestamp) : undefined
          // 核心即使没有改变内容也会刷新 mtime，不能把这种写入当作新进度。
          if (remote && previous?.hash === hash && !blocked.has(path)) { delete entries[path]; continue }
          const contents = remote?.contents
          const sameContent = ArrayBuffer.isView(contents) &&
            saveBytesFingerprint(new Uint8Array(contents.buffer, contents.byteOffset, contents.byteLength)) === previous?.hash
          if (blocked.has(path) || (remote && (!previous || !Number.isFinite(previous.time) ||
              remoteTime !== previous.time || !sameContent))) {
            delete entries[path]
            blocked.add(path)
            failed = true
            const backup = backups.get(path) ?? { path: `${path}.local-${session}.bak`, hash: '' }
            if (backup.hash !== hash) {
              fs.writeFile(backup.path, bytes)
              backups.set(path, { ...backup, hash })
            }
            let time = timeOf(fs.stat(backup.path).mtime)
            const oldTime = dst.entries[backup.path] ? timeOf(dst.entries[backup.path].timestamp) : undefined
            if (!Number.isFinite(time)) throw new Error('副本时间无效')
            if (oldTime !== undefined && time <= oldTime && backup.persistedHash !== hash) {
              if (!fs.utime) throw new Error('无法更新副本时间')
              time = oldTime + 1
              fs.utime(backup.path, time, time)
            }
            entries[backup.path] = { timestamp: new Date(time) }
            savedBackups.push([path, hash])
            warn()
            continue
          }
          let time = timeOf(fs.stat(path).mtime ?? local.timestamp)
          if (!Number.isFinite(time)) throw new Error('存档时间无效')
          if (remoteTime !== undefined && time <= remoteTime) {
            if (!fs.utime) throw new Error('无法更新存档时间')
            time = remoteTime + 1
            fs.utime(path, time, time)
          }
          entries[path] = { ...local, timestamp: new Date(time) }
          written.push([path, { hash, time }])
        } catch {
          delete entries[path]
          blocked.add(path)
          failed = true
          warn()
        }
      }
      return {
        src: { ...src, entries },
        error: failed ? new Error('街机存档主档未覆盖') : undefined,
        commit(error: unknown) {
          if (error) return
          for (const [path, value] of written) known.set(path, value)
          for (const [path, hash] of savedBackups) {
            const backup = backups.get(path)
            if (backup?.hash === hash) backups.set(path, { ...backup, persistedHash: hash })
          }
        },
      }
    },
  }
}
