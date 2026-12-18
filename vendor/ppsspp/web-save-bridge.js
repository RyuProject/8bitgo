// PPSSPP 的文件系统与核心操作分开处理，避免旧标签页回写整张过期记忆棒。
const entryTime = (entry) => entry == null ? null : Number(entry.timestamp instanceof Date ? entry.timestamp.getTime() : entry.timestamp)
const sameEntry = (a, b) => Boolean(a) === Boolean(b) && entryTime(a) === entryTime(b)

// 只遍历一次状态字节，读取时可发现长度未变化的文件损坏。
const pspCrcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  let value = n
  for (let i = 0; i < 8; i++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
  return value >>> 0
})
export function pspStateChecksum(bytes) {
  let crc = 0xffffffff
  for (const byte of bytes) crc = pspCrcTable[(crc ^ byte) & 255] ^ (crc >>> 8)
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0')
}

export function planPspPersist(local, remote, previousLocal, previousRemote) {
  const writes = {}
  const destinations = {}
  const nextRemote = { ...remote }
  const deletes = new Set()
  let conflicts = 0
  for (const [path, entry] of Object.entries(local)) {
    if (sameEntry(entry, previousLocal[path])) continue
    // 本标签页见过较新的远端版本后，内存里的旧文件仍然不能覆盖它。
    const latestRemote = remote[path]
    // 只有本地和远端都仍基于同一个版本时才允许更新，避免旧标签页抢回已变更的文件。
    if (!sameEntry(latestRemote, previousRemote[path]) ||
        !sameEntry(previousLocal[path], previousRemote[path]) ||
        (latestRemote && entryTime(entry) <= entryTime(latestRemote))) {
      conflicts++
      continue
    }
    writes[path] = entry
    if (remote[path]) destinations[path] = remote[path]
    nextRemote[path] = entry
  }
  // 其它标签页删除目录后，旧副本不能在远端创建没有父目录的文件。
  for (const path of Object.keys(writes).sort((a, b) => a.length - b.length)) {
    let end = path.lastIndexOf('/')
    while (end > 0) {
      const parent = path.slice(0, end)
      if (local[parent] && !remote[parent] && !writes[parent]) {
        delete writes[path]
        delete destinations[path]
        if (remote[path]) nextRemote[path] = remote[path]
        else delete nextRemote[path]
        conflicts++
        break
      }
      end = path.lastIndexOf('/', end - 1)
    }
  }
  for (const path of Object.keys(previousLocal)) {
    if (!local[path] && remote[path] && sameEntry(remote[path], previousRemote[path])) {
      if (sameEntry(previousLocal[path], previousRemote[path])) deletes.add(path)
      else conflicts++
    }
  }
  // 其它标签页可能刚在目录里创建文件。保留仍有子项的目录，避免删除失败。
  const protectedParents = new Set()
  for (const path of Object.keys(remote)) {
    if (deletes.has(path)) continue
    let end = path.lastIndexOf('/')
    while (end > 0) {
      protectedParents.add(path.slice(0, end))
      end = path.lastIndexOf('/', end - 1)
    }
  }
  for (const path of deletes) if (protectedParents.has(path)) deletes.delete(path)
  for (const path of deletes) {
    destinations[path] = remote[path]
    delete nextRemote[path]
  }
  return { writes, destinations, nextRemote, conflicts }
}

export function installPspIdbfsGuard(idbfs, warn) {
  if (!idbfs || !['reconcile', 'syncfs', 'getLocalSet', 'getDB', 'loadLocalEntry'].every((name) => typeof idbfs[name] === 'function')) return false
  if (idbfs.reconcile.__8bitgoPspGuard) return true
  const original = idbfs.reconcile
  const originalSync = idbfs.syncfs
  let previousLocal = null
  let previousRemote = null
  const guarded = function (src, dst, callback) {
    if (src.type === 'remote' && dst.type === 'local') {
      return original.call(this, src, dst, (error) => {
        if (!error) {
          previousLocal = { ...src.entries }
          previousRemote = { ...src.entries }
        }
        callback(error)
      })
    }
    if (src.type !== 'local' || dst.type !== 'remote') return original.call(this, src, dst, callback)
    if (!previousLocal || !previousRemote) return callback(new Error('尚未读取记忆棒，不能回写'))
    if (!dst.db?.transaction || typeof idbfs.loadLocalEntry !== 'function') {
      return callback(new Error('无法在事务中安全写入 PSP 记忆棒'))
    }
    let transaction, plan, failure
    const abort = (error) => {
      failure ||= error || new Error('PSP 记忆棒事务失败')
      try { transaction.abort() } catch { /* 事务可能已结束 */ }
    }
    try {
      transaction = dst.db.transaction([idbfs.DB_STORE_NAME], 'readwrite')
      transaction.onabort = () => callback(failure || transaction.error || new Error('PSP 记忆棒事务已中止'))
      transaction.onerror = (event) => { failure ||= event.target.error }
      transaction.oncomplete = () => {
        if (failure || !plan) return callback(failure || new Error('PSP 记忆棒事务未完成'))
        previousLocal = { ...src.entries }
        previousRemote = plan.nextRemote
        if (plan.conflicts) warn('另一个标签页有更新的 PSP 存档，本局较旧的副本未覆盖它。')
        callback(null)
      }
      const store = transaction.objectStore(idbfs.DB_STORE_NAME)
      const cursor = store.index('timestamp').openKeyCursor()
      const remote = {}
      cursor.onsuccess = (event) => {
        const row = event.target.result
        if (row) {
          remote[row.primaryKey] = { timestamp: row.key }
          row.continue()
          return
        }
        // 上一次只读快照之后其它标签页可能已提交。必须在当前写事务内重新比较。
        plan = planPspPersist(src.entries, remote, previousLocal, previousRemote)
        for (const path of Object.keys(plan.writes)) {
          let loaded = false
          idbfs.loadLocalEntry(path, (error, entry) => {
            loaded = true
            if (error) return abort(error)
            if (!sameEntry(entry, src.entries[path])) return abort(new Error('PSP 本地文件在同步期间发生变化'))
            try { store.put(entry, path) } catch (writeError) { abort(writeError) }
          })
          if (!loaded) return abort(new Error('PSP 本地文件读取未同步完成'))
        }
        for (const path of Object.keys(plan.destinations)) {
          if (!plan.nextRemote[path]) {
            try { store.delete(path) } catch (error) { abort(error) }
          }
        }
      }
    } catch (error) {
      if (transaction) abort(error)
      else callback(error)
    }
  }
  guarded.__8bitgoPspGuard = true
  idbfs.reconcile = guarded
  idbfs.syncfs = function (mount, populate, callback) {
    if (populate) return originalSync.call(this, mount, true, callback)
    // 写事务内会读取最新远端，无须先做一次完整的只读目录扫描。
    idbfs.getLocalSet(mount, (error, local) => {
      if (error) return callback(error)
      idbfs.getDB(mount.mountpoint, (dbError, db) => {
        if (dbError) return callback(dbError)
        guarded.call(idbfs, local, { type: 'remote', db }, callback)
      })
    })
  }
  return true
}

export function waitPspDeadline(promise, milliseconds, fallback) {
  let timer
  const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), milliseconds) })
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer))
}

export function createPspPersistence({ getFs, enabled, warn }) {
  let active = null
  let queued = false
  const once = () => new Promise((resolve) => {
    try {
      getFs().syncfs(false, (error) => {
        if (error) warn('PSP 存档写入浏览器失败，请先导出即时存档。', error)
        resolve(!error)
      })
    } catch (error) {
      warn('PSP 存档写入浏览器失败，请先导出即时存档。', error)
      resolve(false)
    }
  })
  const sync = () => {
    if (!enabled()) return Promise.resolve(false)
    if (active) queued = true
    else {
      // 超时只结束等待。底层写入仍在运行时不启动第二次同步。
      active = Promise.resolve().then(async () => {
        let ok
        do {
          queued = false
          ok = await once()
        } while (queued && enabled())
        return ok
      }).then((ok) => {
        active = null
        // 循环结束到 Promise 结算之间也可能收到一次冲刷请求。
        return queued && enabled() ? sync() : ok
      }, (error) => { active = null; throw error })
    }
    return waitPspDeadline(active, 15_000, null).then((result) => {
      if (result === null) warn('PSP 存档写入等待超时，请先导出即时存档。')
      return result === true
    })
  }
  const idle = () => active ? waitPspDeadline(active.then(() => true), 15_000, false) : Promise.resolve(true)
  return { sync, idle }
}

const pspThumbnailGuards = new WeakMap()
const isPspWrite = (flags) => typeof flags === 'string' ? /[wa+]/.test(flags) :
  typeof flags === 'number' && ((flags & 3) !== 0 || (flags & 512) !== 0)

function guardPspThumbnails(fs) {
  if (pspThumbnailGuards.has(fs)) return pspThumbnailGuards.get(fs)
  const originalOpen = fs.open
  const pending = new Map()
  let bypass = false
  fs.open = function (path, flags, ...args) {
    const entry = pending.get(path)
    if (!bypass && entry && isPspWrite(flags)) {
      // 玩家在原生菜单主动更新了槽位时，允许它写入自己的新缩略图。
      let changed = false
      if (entry.restored) {
        try {
          const stat = fs.stat(entry.slot)
          changed = stat.size !== entry.size || (stat.mtime != null && Number(stat.mtime) !== entry.mtime)
        } catch { changed = true }
      }
      if (changed) {
        clearTimeout(entry.timer)
        pending.delete(path)
      } else {
        // 核心可能多次打开截图，且截图晚于存档回调，期间都丢弃网页操作的截图。
        return originalOpen.call(this, '/dev/null', flags, ...args)
      }
    }
    return originalOpen.call(this, path, flags, ...args)
  }
  const guard = {
    protect(path, slot) {
      const old = pending.get(path)
      if (old) clearTimeout(old.timer)
      const timer = setTimeout(() => pending.delete(path), 30_000)
      timer.unref?.()
      pending.set(path, { slot, timer, restored: false })
    },
    restored(path) {
      const entry = pending.get(path)
      if (!entry) return
      const stat = fs.stat(entry.slot)
      entry.size = stat.size
      entry.mtime = stat.mtime == null ? null : Number(stat.mtime)
      entry.restored = true
    },
    withoutProtection(action) {
      bypass = true
      try { return action() } finally { bypass = false }
    },
  }
  pspThumbnailGuards.set(fs, guard)
  return guard
}

// 原生槽位文件名由运行中的游戏决定。只记录这次原生写入实际碰到的 0 号槽。
export function trackPspNativeSlot(fs, root, maxBytes) {
  const thumbnails = guardPspThumbnails(fs)
  const directory = `${root}/PSP/PPSSPP_STATE/`
  const isSlot = (path) => typeof path === 'string' && path.startsWith(directory) && /^[^/]+_0\.ppst$/i.test(path.slice(directory.length))
  const isRelated = (path) => typeof path === 'string' && path.startsWith(directory) &&
    /^[^/]+_0\.(?:ppst|undo\.ppst|jpg|undo\.jpg|png|undo\.png|txt)$/i.test(path.slice(directory.length))
  const previous = new Map()
  const written = new Set()
  const originals = new Map()
  const prepared = new Set()
  const missing = (error) => error?.code === 'ENOENT' || error?.errno === 44
  const remember = (path) => {
    if (!isRelated(path) || previous.has(path)) return
    let stat
    try { stat = fs.stat(path) } catch (error) {
      if (!missing(error)) throw error
      previous.set(path, null)
      return
    }
    if (!Number.isSafeInteger(stat.size) || stat.size < 0 || stat.size > maxBytes) throw new Error('原有 PSP 槽位大小异常，已停止操作')
    // Emscripten 的 readFile 已返回独立缓冲，避免再复制一份大存档。
    previous.set(path, { data: fs.readFile(path), atime: stat.atime, mtime: stat.mtime })
  }
  const prepare = (path) => {
    if (!isRelated(path)) return
    const stem = path.replace(/\.(?:undo\.)?(?:ppst|jpg|png|txt)$/i, '')
    if (!prepared.has(stem)) {
      prepared.add(stem)
      remember(stem + '.ppst')
      remember(stem + '.jpg')
      if (previous.get(stem + '.ppst')) thumbnails.protect(stem + '.jpg', stem + '.ppst')
    }
    remember(path)
  }
  const wrap = (name, handler) => {
    const original = fs[name]
    if (typeof original !== 'function') return
    originals.set(name, original)
    fs[name] = function (...args) { return handler.call(this, original, args) }
  }
  wrap('rename', function (original, args) {
    const [from, to] = args
    prepare(from)
    prepare(to)
    const result = original.apply(this, args)
    if (isSlot(to)) written.add(to)
    return result
  })
  wrap('unlink', function (original, args) {
    prepare(args[0])
    return original.apply(this, args)
  })
  wrap('open', function (original, args) {
    const [path, flags] = args
    const writing = isPspWrite(flags)
    if (writing) prepare(path)
    const result = original.apply(this, args)
    if (writing && isSlot(path)) written.add(path)
    return result
  })
  const stop = () => { for (const [name, original] of originals) fs[name] = original }
  const restore = () => {
    stop()
    let failure
    for (const [path, entry] of previous) {
      try {
        if (entry) {
          thumbnails.withoutProtection(() => fs.writeFile(path, entry.data))
          if (entry.atime && entry.mtime && typeof fs.utime === 'function') fs.utime(path, entry.atime, entry.mtime)
        } else {
          try { fs.unlink(path) } catch (error) { if (!missing(error)) throw error }
        }
      } catch (error) { failure ||= error }
    }
    if (!failure) {
      for (const stem of prepared) {
        if (previous.get(stem + '.ppst')) thumbnails.restored(stem + '.jpg')
      }
    }
    if (failure) throw failure
  }
  return {
    stop,
    restore,
    hasOriginal: (path) => Boolean(previous.get(path)),
    path() {
      if (written.size !== 1) throw new Error('无法唯一确定当前 PSP 游戏的即时存档槽')
      return written.values().next().value
    },
  }
}

export function createPspSaveOperations({ getFs, root, maxBytes, nativeCommand, nativeIdle, beforeOperation, encode, decode, sync, disableSync, warn }) {
  let busy = false
  let deferred = null
  let idle = Promise.resolve(true)
  const recover = (tracker, error) => {
    const restore = () => {
      try { tracker.restore() } catch (restoreError) {
        // 槽位可能只恢复了一部分，禁止后续定时写入污染浏览器里的副本。
        disableSync()
        warn('PSP 原有槽位恢复失败，本局已停止写回。请保留页面并导出进度。', restoreError)
      }
    }
    if (error?.uncertain) deferred = Promise.resolve(nativeIdle()).then(restore)
    else restore()
  }
  const findSlot = async () => {
    const tracker = trackPspNativeSlot(getFs(), root, maxBytes)
    try {
      await nativeCommand(1)
      tracker.stop()
      return { tracker, path: tracker.path() }
    } catch (error) {
      recover(tracker, error)
      throw error
    }
  }
  const run = async (operation) => {
    if (busy) throw new Error('PPSSPP 正在处理另一个存档操作')
    busy = true
    let release
    idle = new Promise((resolve) => { release = resolve })
    try {
      if (!await beforeOperation()) throw new Error('PSP 记忆棒仍在同步，请稍后重试')
      return await operation()
    } finally {
      const finish = () => { busy = false; release(true) }
      if (deferred) {
        const pending = deferred
        void pending.then(() => { deferred = null; finish() }, () => { deferred = null; finish() })
      } else finish()
    }
  }
  return {
    get busy() { return busy },
    idle: () => idle,
    exportState: () => run(async () => {
      const { tracker, path } = await findSlot()
      try {
        const state = getFs().readFile(path)
        if (!(state instanceof Uint8Array) || !state.byteLength || state.byteLength > maxBytes) throw new Error('PPSSPP 生成的即时存档无效或过大')
        const result = encode(path, state)
        // 导出只借用原生槽位，已有玩家槽位及其撤销文件必须保留。
        if (tracker.hasOriginal(path)) recover(tracker)
        void sync()
        return result
      } catch (error) {
        recover(tracker, error)
        throw error
      }
    }),
    importState: (data) => run(async () => {
      const state = decode(data)
      const { tracker, path } = await findSlot()
      try {
        getFs().writeFile(path, state)
        await nativeCommand(2)
      } catch (error) {
        recover(tracker, error)
        throw error
      }
      if (tracker.hasOriginal(path)) recover(tracker)
      await sync()
    }),
  }
}
