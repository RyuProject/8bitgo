/*
 * 8BitGo ↔ PPSSPP 桥。
 *
 * 远程游戏只把 URL 作为 argv 交给打过补丁的核心。这里故意没有“整盘请求后转内存”逻辑：
 * 一旦有人把整盘下载逻辑加回来，scripts/test-ppsspp-range.mjs 会直接失败。
 */
(() => {
  'use strict'

// PPSSPP 的文件系统与核心操作分开处理，避免旧标签页回写整张过期记忆棒。
const entryTime = (entry) => entry == null ? null : Number(entry.timestamp instanceof Date ? entry.timestamp.getTime() : entry.timestamp)
const sameEntry = (a, b) => Boolean(a) === Boolean(b) && entryTime(a) === entryTime(b)

// 只遍历一次状态字节，读取时可发现长度未变化的文件损坏。
const pspCrcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  let value = n
  for (let i = 0; i < 8; i++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
  return value >>> 0
})
function pspStateChecksum(bytes) {
  let crc = 0xffffffff
  for (const byte of bytes) crc = pspCrcTable[(crc ^ byte) & 255] ^ (crc >>> 8)
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0')
}

function planPspPersist(local, remote, previousLocal, previousRemote) {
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

function installPspIdbfsGuard(idbfs, warn) {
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

function waitPspDeadline(promise, milliseconds, fallback) {
  let timer
  const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), milliseconds) })
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer))
}

function createPspPersistence({ getFs, enabled, warn }) {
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
function trackPspNativeSlot(fs, root, maxBytes) {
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

function createPspSaveOperations({ getFs, root, maxBytes, nativeCommand, nativeIdle, beforeOperation, encode, decode, sync, disableSync, warn }) {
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


  const SOURCE = '8bitgo-ppsspp-bridge'
  const VERSION = 1
  // Cloudflare 对这组资源的缓存键忽略查询串，旧 data 曾在 `?r=17` 下继续返回 r16。
  // 因此 v22 实体目录才是原子换代边界；目录内所有文件必须来自同一次发布。
  const RUNTIME_SCRIPT = 'PPSSPPSDL.js'
  const AUDIO_WORKLET_SCRIPT = 'audio-worklet.js'
  const CORE_ASSET_PATH = './'
  const SAVE_ROOT = '/home/web_user/.config/ppsspp'
  const MEMSTICK_DIRS = ['PSP', 'PSP/SYSTEM', 'PSP/SAVEDATA', 'PSP/PPSSPP_STATE', 'PSP/GAME']
  const MEMSTICK_SEED_FILES = ['PSP/SYSTEM/controls.ini']
  const PERFORMANCE_CONFIG_PATH = '/8bitgo-performance.ini'
  const STATE_MAGIC = '8BGPSP1\n'
  const STATE_FORMAT = '8bitgo-ppsspp-state'
  const MAX_STATE_BYTES = 96 * 1024 * 1024
  const NATIVE_TIMEOUT_MS = 30_000
  const BOOTED_LOG_PATTERN = /\bBooted\s+.+\.\.\./
  const LOCAL_DISC_SOURCE = '8bitgo-psp-local-disc-v1'
  const LOCAL_DISC_MAX_READ_BYTES = 4 * 1024 * 1024

  /*
    大陆访客：父页面在 iframe 地址上带 edge=cn（src/emulator/paths.ts 的 runtimeBase 判定），两份大文件
    改从 EdgeOne 的 https://cn.<裸域>/_cn<本目录> 取。JS / Worker / Service Worker / AudioWorklet 必须同源，
    不在名单里。胶水没有覆盖 wasm 加载的钩子，所以只对这两个加速地址包一层 fetch：
    第一次走 EdgeOne；失败，或同一文件被第二次请求（上一次流式编译 / 下载中途断了），改走同源。
  */
  const CORE_EDGE_FILES = ['PPSSPPSDL.wasm', 'PPSSPPSDL.data', 'PPSSPPSDL.vfpu.data', 'PPSSPPSDL.fonts.data', 'PPSSPPSDL.extra.data']
  const coreEdgeBase = (() => {
    try {
      if (new URLSearchParams(location.search).get('edge') !== 'cn') return ''
      const host = location.hostname.replace(/^www\./, '')
      if (!host.includes('.') || /^[\d.]+$/.test(host) || host.startsWith('cn.')) return ''
      return `${location.protocol}//cn.${host}/_cn${new URL(CORE_ASSET_PATH, location.href).pathname}`
    } catch {
      return ''
    }
  })()
  const coreUrl = (path) => CORE_EDGE_FILES.includes(path)
    ? (coreEdgeBase ? coreEdgeBase + path : new URL(CORE_ASSET_PATH + path, location.href).href)
    : new URL(path, location.href).href
  const CORE_INTEGRITY = Object.freeze({"PPSSPPSDL.wasm":{"bytes":18185215,"blockBytes":2097152,"blocks":["22e2c70c868fe6645ebe186eca102237c1baf5ca63b0d929d6073046ffc21bcc","756f2d20c490899b3260c20d7ddac778b00d960543ea2e4f2338a39f561a1ad8","b0da284c2c67e73873f29bc6d18151e9e71f8ea5e9976e47ab3fdbc10821e07a","e25382fcb4b3b3cf642e34f3214f7d5d0767f52b1ec0541e62c443815a706d71","dc9e71a2ab634fe7a148042570ea6cd90421474cde0c66d5bb7a14361a7583cd","e750070d4aee2608ec9642f350de79e50ff516eb43e2521f499747997ce7a156","5e6af5c8da12a0eda0dbd6c5cade8668abb6250e1fc7b2c24777fa4f316b5ad5","4365fcffc5cbd49520bb226efdc901d993d310c96b36bc9ed0f58f0363673a34","8852759bd18910649af4dbef0ace4107ba91b6e215b78cbca550d38981e66aee"]},"PPSSPPSDL.data":{"bytes":4026598,"blockBytes":2097152,"blocks":["4a6b8b56af6f5559289477d413f3ba9b2cf8922fbb249750ff0c7db66da2c1c6","bae5c06a037ca73650241ebeeaee8cdbb0516648aff96561706c7b47e78f6285"]},"PPSSPPSDL.vfpu.data":{"bytes":4949424,"blockBytes":2097152,"blocks":["946a1ba20213d193cbafae338452a01d8510df6cd7dd6a093c84560a33b65ccd","01f8acd1a3ba526da666e9cb2d5b3d724b1efacb287750a01c5c64261cb4c3c8","08f42b4ae6bb1245dc3799ff8b8aab63167a8ed1b6b295b16faacb9b0630fd5f"]},"PPSSPPSDL.fonts.data":{"bytes":6516912,"blockBytes":2097152,"blocks":["1985a5b0dbeb9dbb373552e2911954c9b0123f5970ac427b5716b335373d4b0e","143d46dc1a997f7d9b5c6b6f9e9b28ef7ed45609e0ee2b764b2b0c88f9113269","4a8aa825ef14a0135c9188b1a5f2d3624e23a3ca86d5eceab161a6b1c1d18fb8","200d985505e8991a0fa0fa0575c8f149290dd8bb4fdb5e7b920c6916a6de785a"]},"PPSSPPSDL.extra.data":{"bytes":3941927,"blockBytes":2097152,"blocks":["305dcee4b6794ad60b1bb7752abfd6d74dad392c069c7537288c0ecd0500c6f0","4865e90251db8606961ffa283b0681b5a4d3ff4fb4c10e6e060819fded0d9004"]}})
  const CORE_INTEGRITY_BLOCK_BYTES = 2097152
  /*
    PSP 核心脚本的下载器（由 refresh-ppsspp-script-retry-v40.mjs 注入 host.js）。

    2027-01-02 线上：8bitgo.com 上 95KB 的 PPSSPPSDL.js 挂了 200 多秒，既不 load 也不 error；
    <script> 没有时限，父页面要等 300 秒。改为先用 fetch 取：
      - hedgeMs 内没取完就同时走下一条线路，先到的赢，慢但在推进的那条不中止；
      - 单条线路 idleMs 没有新字节才中止；报错立即换下一条；
      - 每份都核对 SHA-256，不对就当这条线路失败。
    返回 { url, bytes }；url 是取到它的地址，由调用方决定直接执行还是转 blob。
  */
  const loadCoreScript = ({ name, sha256, plan, fetchImpl, digest, hedgeMs = 4000, idleMs = 20000, onRetry }) =>
    new Promise((resolve, reject) => {
      const legs = new Set()
      let next = 0
      let settled = false
      let hedgeTimer = 0
      let lastError = null
      const finish = (error, result) => {
        if (settled) return
        settled = true
        clearTimeout(hedgeTimer)
        for (const leg of legs) { clearTimeout(leg.timer); leg.controller.abort() }
        legs.clear()
        if (error) reject(error)
        else resolve(result)
      }
      // 同一条线路的重试要等前一次失败；只有换了域名才值得并行再开一路。
      const canLaunch = () => next < plan.length && ![...legs].some((leg) => leg.url === plan[next].url)
      const armHedge = () => {
        clearTimeout(hedgeTimer)
        if (canLaunch()) hedgeTimer = setTimeout(launch, hedgeMs)
      }
      const launch = () => {
        if (settled || next >= plan.length) return
        const { url, cache } = plan[next++]
        const leg = { url, controller: new AbortController(), timer: 0 }
        if (next > 1) onRetry?.(url, lastError)
        legs.add(leg)
        const touch = () => {
          clearTimeout(leg.timer)
          leg.timer = setTimeout(() => lose(new Error(name + ' 连续 ' + Math.round(idleMs / 1000) + ' 秒没有收到数据')), idleMs)
        }
        const lose = (error) => {
          if (settled || !legs.delete(leg)) return
          clearTimeout(leg.timer)
          leg.controller.abort()
          lastError = error
          if (canLaunch()) launch()
          else if (!legs.size) finish(lastError)
        }
        touch()
        armHedge()
        void (async () => {
          const response = await fetchImpl(url, { credentials: 'same-origin', cache, signal: leg.controller.signal })
          if (!response.ok) throw new Error(name + ' HTTP ' + response.status)
          touch()
          const chunks = []
          let size = 0
          if (response.body?.getReader) {
            const reader = response.body.getReader()
            for (;;) {
              const { done, value } = await reader.read()
              if (done) break
              chunks.push(value)
              size += value.byteLength
              touch()
            }
          } else {
            const value = new Uint8Array(await response.arrayBuffer())
            chunks.push(value)
            size = value.byteLength
          }
          const bytes = new Uint8Array(size)
          let offset = 0
          for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
          if (await digest(bytes) !== sha256) throw new Error(name + ' SHA-256 校验失败')
          if (legs.has(leg)) finish(null, { url, bytes })
        })().catch(lose)
      }
      launch()
    })
  const CORE_SCRIPT_SHA256 = Object.freeze({ 'PPSSPPSDL.js': 'c7f07107cc0936c2441ac39e9b02d85e8addb29eebbd048cf1ee8c74dc0f750d', 'range-prefetch-worker.js': '4338996f86d55d219933b2a7e5aa772d5dc647c07b218183964038add36aa638' })
  // 脚本平时走同源；只有 4 秒没取完才动用加速入口，所以不看 edge=cn，海外访客也能换线。
  const scriptEdgeBase = (() => {
    const host = location.hostname.replace(/^www\./, '')
    if (!host.includes('.') || /^[\d.]+$/.test(host) || host.startsWith('cn.')) return ''
    return `${location.protocol}//cn.${host}/_cn${new URL(CORE_ASSET_PATH, location.href).pathname}`
  })()
  const coreScriptBlobUrls = new Set()
  /** 取到可执行地址：同源赢了就用原地址（已在 HTTP 缓存里），否则转 blob —— pthread Worker 必须同源。 */
  const coreScriptUrl = async (name) => {
    const sameOrigin = new URL(CORE_ASSET_PATH + name, location.href).href
    const edge = scriptEdgeBase && scriptEdgeBase + name
    const plan = [{ url: sameOrigin, cache: 'default' }]
    if (edge) plan.push({ url: edge, cache: 'default' })
    plan.push({ url: sameOrigin, cache: 'reload' })
    if (edge) plan.push({ url: edge, cache: 'reload' })
    const { url, bytes } = await loadCoreScript({
      name, sha256: CORE_SCRIPT_SHA256[name], plan, fetchImpl: nativeFetch, digest: sha256Hex,
      onRetry(next, error) { console.warn('[ppsspp] 核心脚本取得太慢或失败，换线重试', next, error?.message || '') },
    })
    if (url === sameOrigin) return sameOrigin
    const blobUrl = URL.createObjectURL(new Blob([bytes], { type: 'text/javascript' }))
    coreScriptBlobUrls.add(blobUrl)
    return blobUrl
  }
  const coreFetchCounts = new Map()
  const wasmIntegrityByResponse = new WeakMap()
  const nativeFetch = window.fetch.bind(window)
  const requestUrl = (input) => typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url || ''
  const isCoreWasmUrl = (rawUrl) => {
    try {
      const url = new URL(rawUrl, location.href)
      const sameOriginPath = new URL(CORE_ASSET_PATH + 'PPSSPPSDL.wasm', location.href)
      if (url.origin === sameOriginPath.origin && url.pathname === sameOriginPath.pathname) return true
      if (!coreEdgeBase) return false
      const edgePath = new URL('PPSSPPSDL.wasm', coreEdgeBase)
      return url.origin === edgePath.origin && url.pathname === edgePath.pathname
    } catch {
      return false
    }
  }
  const sha256Hex = async (bytes) => {
    const subtle = globalThis.crypto?.subtle
    if (!subtle) throw new Error('浏览器不支持 SHA-256，无法安全校验 PSP 核心')
    return Array.from(new Uint8Array(await subtle.digest('SHA-256', bytes)), (byte) => byte.toString(16).padStart(2, '0')).join('')
  }
  const verifyCoreBytes = async (source, name) => {
    const expected = CORE_INTEGRITY[name]
    const bytes = source instanceof Uint8Array ? source : new Uint8Array(source)
    if (!expected || bytes.byteLength !== expected.bytes) throw new Error(name + ' 长度与可信清单不符')
    for (let index = 0; index < expected.blocks.length; index++) {
      const start = index * CORE_INTEGRITY_BLOCK_BYTES
      const block = bytes.subarray(start, Math.min(bytes.byteLength, start + CORE_INTEGRITY_BLOCK_BYTES))
      if (await sha256Hex(block) !== expected.blocks[index]) throw new Error(name + ' SHA-256 校验失败（第 ' + (index + 1) + ' 块）')
    }
    return bytes
  }
  const verifyCoreResponse = async (response, name) => {
    const expected = CORE_INTEGRITY[name]
    if (!expected) throw new Error(name + ' 缺少可信 SHA-256 清单')
    if (!response.body?.getReader) return verifyCoreBytes(await response.arrayBuffer(), name)
    const reader = response.body.getReader()
    const block = new Uint8Array(CORE_INTEGRITY_BLOCK_BYTES)
    let used = 0
    let loaded = 0
    let index = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value?.byteLength) continue
        loaded += value.byteLength
        if (loaded > expected.bytes) throw new Error(name + ' 超过可信清单长度')
        let offset = 0
        while (offset < value.byteLength) {
          const count = Math.min(block.byteLength - used, value.byteLength - offset)
          block.set(value.subarray(offset, offset + count), used)
          used += count
          offset += count
          if (used === block.byteLength) {
            if (await sha256Hex(block) !== expected.blocks[index]) throw new Error(name + ' SHA-256 校验失败（第 ' + (index + 1) + ' 块）')
            index++
            used = 0
          }
        }
      }
      if (used > 0) {
        if (await sha256Hex(block.subarray(0, used)) !== expected.blocks[index]) throw new Error(name + ' SHA-256 校验失败（第 ' + (index + 1) + ' 块）')
        index++
      }
      if (loaded !== expected.bytes || index !== expected.blocks.length) throw new Error(name + ' 长度与可信清单不符（' + loaded + '/' + expected.bytes + '）')
      return true
    } catch (error) {
      void reader.cancel(error).catch(() => {})
      throw error
    }
  }
  Object.defineProperty(window, '__8bitgoPspCoreIntegrity', {
    configurable: false,
    value: Object.freeze({ verifyCoreBytes, verifyCoreResponse }),
  })
  const fetchCoreResponse = async (input, init, attempt) => {
    const url = requestUrl(input)
    if (!coreEdgeBase || !url.startsWith(coreEdgeBase)) {
      return nativeFetch(input, attempt > 1 ? { ...init, cache: 'reload' } : init)
    }
    const fallback = new URL(CORE_ASSET_PATH + url.slice(coreEdgeBase.length), location.href).href
    if (attempt > 1) return nativeFetch(fallback, { ...init, cache: 'reload' })
    try {
      const response = await nativeFetch(input, init)
      if (response.ok) return response
      throw new Error('HTTP ' + response.status)
    } catch (error) {
      if (init?.signal?.aborted) throw error
      console.warn('[ppsspp] 加速入口取核心失败，改走同源', url, error)
      return nativeFetch(fallback, init)
    }
  }
  window.fetch = async (input, init) => {
    const url = requestUrl(input)
    const isCoreFile = CORE_EDGE_FILES.some((name) => {
      try { return new URL(url, location.href).pathname.endsWith('/' + name) } catch { return false }
    })
    const attempt = isCoreFile ? (coreFetchCounts.get(url) || 0) + 1 : 1
    if (isCoreFile) coreFetchCounts.set(url, attempt)
    const response = await fetchCoreResponse(input, init, attempt)
    if (isCoreWasmUrl(url) && response.ok) {
      // clone 的分支只留一个 2 MiB 校验块；原始响应继续交给浏览器流式编译，SHA-256 与下载并行。
      const verification = verifyCoreResponse(response.clone(), 'PPSSPPSDL.wasm')
      wasmIntegrityByResponse.set(response, verification)
      verification.catch(() => {})
    }
    return response
  }
  if (typeof WebAssembly.instantiateStreaming === 'function') {
    const nativeInstantiateStreaming = WebAssembly.instantiateStreaming.bind(WebAssembly)
    WebAssembly.instantiateStreaming = async (source, imports) => {
      const response = await source
      const verification = wasmIntegrityByResponse.get(response)
      const result = await nativeInstantiateStreaming(response, imports)
      if (verification) await verification
      return result
    }
  }
  const nativeInstantiate = WebAssembly.instantiate.bind(WebAssembly)
  WebAssembly.instantiate = async (source, imports) => {
    if (source instanceof WebAssembly.Module) return nativeInstantiate(source, imports)
    await verifyCoreBytes(source, 'PPSSPPSDL.wasm')
    return nativeInstantiate(source, imports)
  }


  const canvas = document.getElementById('canvas')
  const status = document.getElementById('status')
  let started = false
  let syncTimer = 0
  let syncRunning = false
  let syncQueued = false
  let saveSyncEnabled = false
  let saveIdentity = ''
  let nativePending = null
  let saveOperations = null
  let lastSaveWarning = ''

  const isOwnRuntimeFailure = (source) => {
    if (!source) return false
    try {
      if (coreScriptBlobUrls.has(String(source).replace(/:\d+:\d+$/, ''))) return true
      const url = new URL(String(source).replace(/:\d+:\d+$/, ''), location.href)
      const runtimeRoot = new URL('.', location.href)
      const coreRoot = new URL(CORE_ASSET_PATH, location.href)
      const isShell = url.origin === runtimeRoot.origin && url.pathname.startsWith(runtimeRoot.pathname) && /\/host\.js$/i.test(url.pathname)
      const isCore = url.origin === coreRoot.origin && url.pathname.startsWith(coreRoot.pathname) && /\/PPSSPPSDL\.js$/i.test(url.pathname)
      return isShell || isCore
    } catch {
      return false
    }
  }

  const wait = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms))

  const showStatus = (...args) => setStatus(...args)
  const fetchCoreData = async (url, expectedSize, name = 'PPSSPPSDL.data', background = false) => {
    const setStatus = background ? () => {} : showStatus
    if (expectedSize > 0 && expectedSize !== CORE_INTEGRITY[name].bytes) throw new Error(name + ' 下载长度与可信清单不一致')
    const attempts = 3
    let lastError
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const controller = new AbortController()
      let stallTimer = 0
      const armStallTimer = () => {
        window.clearTimeout(stallTimer)
        stallTimer = window.setTimeout(() => controller.abort('30 秒没有收到核心资源数据'), 30_000)
      }
      try {
        armStallTimer()
        const response = await fetch(url, {
          signal: controller.signal,
          cache: attempt === 1 ? 'force-cache' : 'reload',
          credentials: 'same-origin',
          ...(background ? { priority: 'low' } : {}),
        })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const reader = response.body?.getReader()
        if (!reader) {
          const bytes = await response.arrayBuffer()
          window.clearTimeout(stallTimer)
          if (expectedSize > 0 && bytes.byteLength !== expectedSize) throw new Error('核心资源长度不正确')
          await verifyCoreBytes(bytes, name)
          return bytes
        }
        const output = expectedSize > 0 ? new Uint8Array(expectedSize) : null
        const chunks = output ? null : []
        let loaded = 0
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (!value?.byteLength) continue
          armStallTimer()
          if (output) {
            if (loaded + value.byteLength > output.byteLength) throw new Error('核心资源长度超过清单值')
            output.set(value, loaded)
          } else {
            chunks.push(value)
          }
          loaded += value.byteLength
          const total = expectedSize > 0 ? expectedSize : loaded
          setStatus(`正在下载 PSP 核心资源… ${Math.min(99, Math.round((loaded / total) * 100))}%`)
        }
        if (expectedSize > 0 && loaded !== expectedSize) {
          throw new Error(`核心资源长度不正确（${loaded}/${expectedSize}）`)
        }
        window.clearTimeout(stallTimer)
        setStatus('正在校验 PSP 核心资源…')
        if (output) {
          await verifyCoreBytes(output, name)
          return output.buffer
        }
        const joined = new Uint8Array(loaded)
        let offset = 0
        for (const chunk of chunks) {
          joined.set(chunk, offset)
          offset += chunk.byteLength
        }
        await verifyCoreBytes(joined, name)
        return joined.buffer
      } catch (error) {
        window.clearTimeout(stallTimer)
        // 长度越界等解析错误发生时 reader 仍可能占着 19MB data 的连接；不先中止就重试，
        // 慢网会同时留下多条大流，既抢 PSP Range 读盘，也把移动端内存峰值推高。
        controller.abort('核心资源本次下载失败，终止旧数据流')
        lastError = error
        if (attempt >= attempts) break
        console.warn(`[ppsspp] 核心资源下载失败，第 ${attempt + 1}/${attempts} 次重试`, error)
        setStatus(`PSP 核心资源下载中断，正在重试（${attempt + 1}/${attempts}）…`)
        await wait(500 * (2 ** (attempt - 1)))
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError || '核心资源下载失败'))
  }

  const performanceProfile = () => {
    const cores = Math.max(1, Number(navigator.hardwareConcurrency) || 4)
    const memory = Math.max(0, Number(navigator.deviceMemory) || 0)
    const connection = navigator.connection
    const type = String(connection?.effectiveType || '').toLowerCase()
    const downlink = Number(connection?.downlink) || 0
    const rtt = Number(connection?.rtt) || 0
    const saveData = connection?.saveData === true
    const userAgent = String(navigator.userAgent || '')
    const qqBrowser = /(?:QQBrowser|MQQBrowser\/|QQ\/)/i.test(userAgent)
    const mobileDevice = /Android|iPhone|iPad|iPod|Mobile/i.test(userAgent) ||
      (navigator.platform === 'MacIntel' && Number(navigator.maxTouchPoints) > 1)
    // 设备信息不完整时不猜高配；移动端和 QQ 浏览器优先压低每帧要处理的像素数。
    if (qqBrowser) return { id: 'qq-compat', width: 480, height: 272, separateSasThread: false }
    if (mobileDevice) return { id: 'mobile', width: 480, height: 272, separateSasThread: false }
    const slowNetwork = type === 'slow-2g' || type === '2g' ||
      (type === '3g' && ((downlink > 0 && downlink <= 3) || rtt >= 400)) ||
      (downlink > 0 && downlink <= 1.5) || rtt >= 800
    // 弱网、省流或低配设备保持 PSP 原生画布；SAS 线程也只留给明确识别的桌面高配设备。
    if (saveData || slowNetwork || cores <= 4 || (memory > 0 && memory <= 4)) {
      return { id: 'performance', width: 480, height: 272, separateSasThread: false }
    }
    const highEndDesktop = cores >= 8 && memory >= 8
    if (highEndDesktop) return { id: 'high-end', width: 720, height: 408, separateSasThread: true }
    return { id: 'balanced', width: 640, height: 360, separateSasThread: false }
  }

  /**
   * 热点块都是游戏马上要读的，慢网反而最需要提前取，所以看的是流量成本而不是网速：
   * 省流量 / 2G 不提前取；手机除非明确在 Wi-Fi 上，只取开局必读的几块；其余给完整清单。
   */
  const meteredPhone = (profile) => (profile.id === 'mobile' ||
    (profile.id === 'qq-compat' && /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent))) && navigator.connection?.type !== 'wifi'
  const eagerLateAssets = (profile) => navigator.connection?.saveData !== true && !meteredPhone(profile)
  const hotBlocksToSend = (hot, profile) => {
    const connection = navigator.connection
    if (!hot || connection?.saveData === true || /2g$/.test(String(connection?.effectiveType || ''))) return null
    return meteredPhone(profile) ? { ...hot, blocks: hot.blocks.slice(0, hot.boot) } : hot
  }

  /*
    PPSSPP 资源包的后台部分（由 refresh-ppsspp-split-assets-v42.mjs 注入 host.js）。

    19.4MB（br 9.2MB）的资源包里，开机只用得到约 2.6MB；字体（br 4.9MB）和 VFPU 查找表只有部分游戏用，且都在开机之后。
    开机包之外的文件先建成「大小正确、内容未到」的占位，内容到了再填进去：
      - 核心开机会 stat 字体文件来判断资源目录在不在，所以占位必须存在、大小正确；
      - 核心线程打开占位文件时，胶水里的 pspAwaitLateAsset 会停在共享状态上等，不会读到空内容，也不会当成缺失；
      - 下载彻底失败就删掉占位，核心按文件缺失处理（它自己有兜底），不让游戏一直等。
    共享状态每包两个 int32：[0 未到 / 1 已到 / 2 失败, 是否有线程在等]。
  */
  const createLateAssets = ({ manifest, load, warn = () => {}, pollMs = 100 }) => {
    const state = new Int32Array(new SharedArrayBuffer(manifest.packs.length * 8))
    const files = {}
    const started = new Set()
    const nodes = new Map()
    let fs = null
    let poll = 0
    manifest.packs.forEach((pack, index) => { for (const [path] of pack.files) files[path] = index })

    const settle = (index, value) => {
      Atomics.store(state, index * 2, value)
      Atomics.notify(state, index * 2)
    }
    const start = async (index) => {
      if (started.has(index)) return
      started.add(index)
      const pack = manifest.packs[index]
      try {
        const bytes = new Uint8Array(await load(pack))
        for (const [path, from, to] of pack.files) {
          const node = nodes.get(path)
          node.contents = bytes.subarray(from, to)
          node.usedBytes = to - from
        }
        settle(index, 1)
      } catch (error) {
        warn(pack.name, error)
        for (const [path] of pack.files) { try { fs.unlink(manifest.root + path) } catch { /* 已经不在 */ } }
        settle(index, 2)
      }
    }
    return {
      /** 随 pthread 启动消息下发给每个核心线程 */
      shared: { state: state.buffer, root: manifest.root, files },
      /** main 启动前建占位，并开始留意有没有线程在等 */
      install(target) {
        fs = target
        for (const pack of manifest.packs) for (const [path, from, to] of pack.files) {
          const full = manifest.root + path
          fs.createDataFile(full, null, new Uint8Array(0), true, true, true)
          const node = fs.lookupPath(full).node
          node.usedBytes = to - from
          nodes.set(path, node)
        }
        poll = setInterval(() => {
          manifest.packs.forEach((_, index) => { if (Atomics.load(state, index * 2 + 1)) void start(index) })
          if (started.size === manifest.packs.length) clearInterval(poll)
        }, pollMs)
      },
      start(name) {
        const index = manifest.packs.findIndex((pack) => pack.id === name)
        return index < 0 ? Promise.resolve() : start(index)
      },
      dispose() { clearInterval(poll) },
    }
  }
  const LATE_ASSETS = {"root":"/private/tmp/emsdk/upstream/emscripten/cache/sysroot/share/ppsspp/assets/","packs":[{"id":"vfpu","name":"PPSSPPSDL.vfpu.data","bytes":4949424,"files":[["vfpu/vfpu_asin_lut65536.dat",0,1536],["vfpu/vfpu_asin_lut_deltas.dat",1536,518984],["vfpu/vfpu_asin_lut_indices.dat",518984,1317900],["vfpu/vfpu_exp2_lut.dat",1317900,1580044],["vfpu/vfpu_exp2_lut65536.dat",1580044,1580556],["vfpu/vfpu_log2_lut.dat",1580556,3677708],["vfpu/vfpu_log2_lut65536.dat",3677708,3678224],["vfpu/vfpu_log2_lut65536_quadratic.dat",3678224,3678736],["vfpu/vfpu_rcp_lut.dat",3678736,3940880],["vfpu/vfpu_rsqrt_lut.dat",3940880,4203024],["vfpu/vfpu_sin_lut8192.dat",4203024,4207124],["vfpu/vfpu_sin_lut_delta.dat",4207124,4469268],["vfpu/vfpu_sin_lut_exceptions.dat",4469268,4556206],["vfpu/vfpu_sin_lut_interval_delta.dat",4556206,4687280],["vfpu/vfpu_sqrt_lut.dat",4687280,4949424]]},{"id":"fonts","name":"PPSSPPSDL.fonts.data","bytes":6516912,"files":[["flash0/font/jpn0.pgf",0,4316284],["flash0/font/kr0.pgf",4316284,5957908],["flash0/font/ltn0.pgf",5957908,5996144],["flash0/font/ltn1.pgf",5996144,6034268],["flash0/font/ltn10.pgf",6034268,6065584],["flash0/font/ltn11.pgf",6065584,6094656],["flash0/font/ltn12.pgf",6094656,6124412],["flash0/font/ltn13.pgf",6124412,6153484],["flash0/font/ltn14.pgf",6153484,6185000],["flash0/font/ltn15.pgf",6185000,6215232],["flash0/font/ltn2.pgf",6215232,6256176],["flash0/font/ltn3.pgf",6256176,6296936],["flash0/font/ltn4.pgf",6296936,6336420],["flash0/font/ltn5.pgf",6336420,6375656],["flash0/font/ltn6.pgf",6375656,6417576],["flash0/font/ltn7.pgf",6417576,6459272],["flash0/font/ltn8.pgf",6459272,6489248],["flash0/font/ltn9.pgf",6489248,6516912]]},{"id":"extra","name":"PPSSPPSDL.extra.data","bytes":3941927,"files":[["Inconsolata-Regular.ttf",0,101748],["Roboto_Condensed-Bold.ttf",101748,248328],["Roboto_Condensed-Italic.ttf",248328,400576],["Roboto_Condensed-Light.ttf",400576,546528],["Roboto_Condensed-Regular.ttf",546528,692436],["adhoc-servers.json",692436,698423],["cheats.json",698423,698630],["compatvr.ini",698630,723064],["infra-dns.json",723064,739322],["knownfuncs.ini",739322,750390],["lang/README.md",750390,751450],["lang/az_AZ.ini",751450,822910],["lang/be_BY.ini",822910,899635],["lang/bg_BG.ini",899635,976086],["lang/ca_ES.ini",976086,1041775],["lang/cz_CZ.ini",1041775,1107699],["lang/da_DK.ini",1107699,1171358],["lang/dr_ID.ini",1171358,1234429],["lang/fa_IR.ini",1234429,1310697],["lang/fi_FI.ini",1310697,1378477],["lang/gl_ES.ini",1378477,1443275],["lang/gr_EL.ini",1443275,1529625],["lang/he_IL.ini",1529625,1595115],["lang/he_IL_invert.ini",1595115,1660297],["lang/hr_HR.ini",1660297,1725375],["lang/hu_HU.ini",1725375,1796709],["lang/id_ID.ini",1796709,1863763],["lang/jv_ID.ini",1863763,1927603],["lang/ku_SO.ini",1927603,1996681],["lang/lo_LA.ini",1996681,2083446],["lang/lt-LT.ini",2083446,2150010],["lang/ms_MY.ini",2150010,2213828],["lang/nl_NL.ini",2213828,2279396],["lang/no_NO.ini",2279396,2342630],["lang/pl_PL.ini",2342630,2413582],["lang/pt_PT.ini",2413582,2486884],["lang/ro_RO.ini",2486884,2551392],["lang/sv_SE.ini",2551392,2616524],["lang/tg_PH.ini",2616524,2688176],["lang/th_TH.ini",2688176,2820111],["lang/tr_TR.ini",2820111,2888435],["lang/uk_UA.ini",2888435,2983307],["lang/vi_VN.ini",2983307,3052623],["mime/ppsspp.xml",3052623,3053170],["redump.csv",3053170,3619982],["shaders/4xhqglsl.fsh",3619982,3622104],["shaders/4xhqglsl.vsh",3622104,3623096],["shaders/5xBR-lv2.fsh",3623096,3632133],["shaders/5xBR.fsh",3632133,3637631],["shaders/5xBR.vsh",3637631,3638673],["shaders/GaussianDownscale.fsh",3638673,3641299],["shaders/aacolor.fsh",3641299,3643119],["shaders/aacolor.vsh",3643119,3643895],["shaders/bloom.fsh",3643895,3645033],["shaders/bloomnoblur.fsh",3645033,3646279],["shaders/cartoon.fsh",3646279,3647777],["shaders/cartoon.vsh",3647777,3648745],["shaders/colorcorrection.fsh",3648745,3649193],["shaders/crt.fsh",3649193,3650235],["shaders/defaultshaders.ini",3650235,3657176],["shaders/fakereflections.fsh",3657176,3658688],["shaders/fsr_easu.fsh",3658688,3665469],["shaders/fsr_rcas.fsh",3665469,3669117],["shaders/fxaa.fsh",3669117,3671653],["shaders/fxaa.vsh",3671653,3671876],["shaders/natural.fsh",3671876,3673607],["shaders/natural.vsh",3673607,3674218],["shaders/naturalA.fsh",3674218,3675130],["shaders/naturalA.vsh",3675130,3675351],["shaders/persistence.fsh",3675351,3675688],["shaders/psp_color.fsh",3675688,3676995],["shaders/scanlines.fsh",3676995,3677672],["shaders/sharpen.fsh",3677672,3678123],["shaders/smiley.py",3678123,3679509],["shaders/smiley_16x16_rgba.bin",3679509,3680533],["shaders/stereo_red_blue.fsh",3680533,3681445],["shaders/stereo_sbs.fsh",3681445,3681941],["shaders/tex_2xbrz.csh",3681941,3696946],["shaders/tex_4xbrz.csh",3696946,3712249],["shaders/tex_mmpx.csh",3712249,3717140],["shaders/tex_mmpx_adv.csh",3717140,3756342],["shaders/tex_nnedi3_2x_single.csh",3756342,3795673],["shaders/tex_nnedi3_4x_single.csh",3795673,3840895],["shaders/tex_nnedi3_mp_cshift_2x.csh",3840895,3844341],["shaders/tex_nnedi3_mp_cshift_4x.csh",3844341,3847787],["shaders/tex_nnedi3_mp_nns16_pass1_buffer.csh",3847787,3864457],["shaders/tex_nnedi3_mp_nns16_pass1_image.csh",3864457,3881034],["shaders/tex_nnedi3_mp_nns16_pass2.csh",3881034,3897612],["shaders/tex_smiley_2x.csh",3897612,3898514],["shaders/tex_spline36_2x.csh",3898514,3901794],["shaders/tex_spline36_4x.csh",3901794,3905074],["shaders/upscale_bicubic.fsh",3905074,3907569],["shaders/upscale_bicubic.vsh",3907569,3907741],["shaders/upscale_sharp_bilinear.fsh",3907741,3908557],["shaders/upscale_sharp_bilinear.vsh",3908557,3908709],["shaders/upscale_spline36.fsh",3908709,3911847],["shaders/upscale_spline36.vsh",3911847,3912077],["shaders/videoAA.fsh",3912077,3917756],["shaders/vignette.fsh",3917756,3918317],["ui_images/stick.png",3918317,3921534],["ui_images/stick_line.png",3921534,3930573],["ui_images/svg_sources.txt",3930573,3930969],["upload/index.html",3930969,3941927]]}]}

  const MOBILE_TOUCH_CONFIG = "\n[Control]\nShowTouchControls = True\nTouchButtonHideSeconds = 0\nTouchButtonOpacity = 65\n\n[TouchControls.Landscape]\nShowTouchCross = True\nShowTouchCircle = True\nShowTouchSquare = True\nShowTouchTriangle = True\nShowTouchDpad = True\nShowAnalogStick = True\nShowTouchStart = True\nShowTouchSelect = True\nShowTouchLTrigger = True\nShowTouchRTrigger = True\n\n[TouchControls.Portrait]\nShowTouchCross = True\nShowTouchCircle = True\nShowTouchSquare = True\nShowTouchTriangle = True\nShowTouchDpad = True\nShowAnalogStick = True\nShowTouchStart = True\nShowTouchSelect = True\nShowTouchLTrigger = True\nShowTouchRTrigger = True\nDPadX = 0.20\nDPadY = 0.80\nDPadScale = 0.80\nAnalogStickX = 0.15\nAnalogStickY = 0.60\nAnalogStickScale = 0.80\nActionButtonCenterX = 0.75\nActionButtonCenterY = 0.80\nActionButtonScale = 0.80\nSelectKeyX = 0.42\nSelectKeyY = 0.93\nSelectKeyScale = 0.80\nStartKeyX = 0.58\nStartKeyY = 0.93\nStartKeyScale = 0.80\nLKeyX = 0.12\nLKeyY = 0.68\nLKeyScale = 0.80\nRKeyX = 0.88\nRKeyY = 0.68\nRKeyScale = 0.80\n"

  /** PSP 固件语言编号 0～11；其它值一律交回 PPSSPP 按浏览器语言自动选（-1） */
  const systemLanguage = (value) => Number.isInteger(value) && value >= 0 && value <= 11 ? value : -1

  const performanceConfig = (profile, streaming, language) => `# 8BitGo browser compatibility profile: buffered-native-v1
[CPU]
FastMemoryAccess = True
SeparateSASThread = ${profile.separateSasThread ? 'True' : 'False'}
IOTimingMethod = ${streaming ? 1 : 0}

[SystemParam]
GameLanguage = ${systemLanguage(language)}

[Graphics]
# PSP 原生分辨率是最可靠的公共基线。部分游戏把 565/8888 framebuffer 交错复用，2x 会把
# 本应精确别名的缓冲区拆成不同渲染目标；这里统一 1x，最终画布尺寸仍由设备档位控制。
InternalResolution = 1
FrameSkip = 0
AutoFrameSkip = False
HardwareTransform = True
SoftwareSkinning = True
AnisotropyLevel = 0
MultiSampleLevel = 0
TexScalingLevel = 1
TexDeposterize = False
TexHardwareScaling = False
TextureShader = Off
VerticalSync = False
LowLatencyPresent = False
InflightFrames = 2
RenderDuplicateFrames = False
# 这些选项不允许被老访客的单游戏配置重新打开。它们是通用正确性基线，不是只给某一款游戏
# 的补丁：跳过缓冲效果、GPU 回读或深度精度会让依赖后处理/跨帧复制的游戏花屏、黑屏或丢特效。
SkipBufferEffects = False
SkipGPUReadbackMode = 0
HighQualityDepth = True
DisableRangeCulling = False
TextureBackoffCache = False
BloomHack = 0\n${['mobile', 'qq-compat'].includes(profile.id) ? MOBILE_TOUCH_CONFIG : ''}\n`

  const post = (type, payload = {}) => {
    if (window.parent === window) return
    window.parent.postMessage({ source: SOURCE, version: VERSION, type, ...payload }, location.origin)
  }

  const setStatus = (message, tone = 'info') => {
    status.hidden = !message
    status.textContent = message || ''
    status.dataset.tone = tone
  }

  const respond = (requestId, ok, payload = undefined, error = undefined, transfer = [], diagnostics = undefined) => {
    if (window.parent === window) return
    window.parent.postMessage(
      { source: SOURCE, version: VERSION, type: 'response', requestId, ok, payload, error, diagnostics },
      location.origin,
      transfer,
    )
  }

  const saveWarning = (message, error) => {
    if (error) console.warn('[ppsspp]', message, error)
    if (message === lastSaveWarning) return
    lastSaveWarning = message
    post('save-warning', { error: message })
  }
  const persistence = createPspPersistence({
    getFs: () => FS, enabled: () => saveSyncEnabled, warn: saveWarning,
  })
  const syncSaves = (force = false) => {
    if (saveOperations?.busy && !force) return Promise.resolve(false)
    return persistence.sync()
  }
  const safeName = (name) => {
    const tail = String(name || 'game.iso').split(/[\\/]/).pop() || 'game.iso'
    return tail.replace(/[\u0000-\u001f]/g, '_')
  }

  const openLocalDisc = async (file) => {
    if (!navigator.serviceWorker || typeof BroadcastChannel === 'undefined' || !crypto.randomUUID) {
      throw new Error('当前浏览器不支持本地 PSP 光盘按需读取；请使用新版 Chromium 浏览器')
    }
    // 核心的 HTTP Range 读取在 pthread 上同步等待；Service Worker 只转发当前 iframe 持有的
    // File 分片，不把 370MB～1.8GB 镜像写入 IndexedDB，也不会发往服务器。
    const scriptUrl = new URL('local-disc-sw.js', location.href).href
    await navigator.serviceWorker.register(scriptUrl, { scope: new URL('.', location.href).pathname })
    await navigator.serviceWorker.ready
    if (navigator.serviceWorker.controller?.scriptURL !== scriptUrl) {
      await new Promise((resolve, reject) => {
        const timer = window.setTimeout(() => {
          navigator.serviceWorker.removeEventListener('controllerchange', check)
          reject(new Error('本地光盘读取服务未能接管页面'))
        }, 15_000)
        const check = () => {
          if (navigator.serviceWorker.controller?.scriptURL !== scriptUrl) return
          window.clearTimeout(timer)
          navigator.serviceWorker.removeEventListener('controllerchange', check)
          resolve()
        }
        navigator.serviceWorker.addEventListener('controllerchange', check)
        check()
      })
    }
    const session = crypto.randomUUID()
    const channel = new BroadcastChannel(`${LOCAL_DISC_SOURCE}:${session}`)
    channel.onmessage = async (event) => {
      const message = event.data
      if (message?.source !== LOCAL_DISC_SOURCE || message.type !== 'read' || typeof message.id !== 'string') return
      const start = Number(message.start)
      const end = Number(message.end)
      try {
        if (!message.head && (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
          start < 0 || end < start || end >= file.size || end - start + 1 > LOCAL_DISC_MAX_READ_BYTES)) {
          throw new Error('本地光盘读取范围无效')
        }
        const bytes = message.head ? null : await file.slice(start, end + 1).arrayBuffer()
        channel.postMessage({ source: LOCAL_DISC_SOURCE, type: 'reply', id: message.id, size: file.size, bytes })
      } catch (error) {
        channel.postMessage({
          source: LOCAL_DISC_SOURCE,
          type: 'reply',
          id: message.id,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return { url: new URL(`local-disc/${session}/${encodeURIComponent(safeName(file.name))}`, location.href).href, channel }
  }

  const nativeCommand = (command) => new Promise((resolve, reject) => {
    if (nativePending) {
      reject(new Error('PPSSPP 正在处理另一个存档操作'))
      return
    }
    const enqueue = window.Module?.__ppssppBridgeSetCommand
    if (typeof enqueue !== 'function') {
      reject(new Error('PPSSPP 核心没有加载存档/改键桥'))
      return
    }
    let markIdle
    const idle = new Promise((done) => { markIdle = done })
    const timer = window.setTimeout(() => {
      // 超时后仍等待原生回调，不能让迟到的结果完成下一次操作。
      reject(Object.assign(new Error('PPSSPP 存档操作超时，正在等待核心结束'), { uncertain: true }))
    }, NATIVE_TIMEOUT_MS)
    nativePending = {
      idle,
      finish(status) {
        window.clearTimeout(timer)
        nativePending = null
        markIdle()
        if (status > 0) resolve()
        else reject(new Error(status === -2 ? 'PPSSPP 正在处理另一个存档操作' : 'PPSSPP 存档操作失败'))
      },
    }
    let accepted
    try { accepted = enqueue(command) } catch (error) {
      window.clearTimeout(timer)
      nativePending = null
      markIdle()
      reject(error)
      return
    }
    if (!accepted) {
      window.clearTimeout(timer)
      nativePending = null
      markIdle()
      reject(new Error('PPSSPP 命令队列正忙'))
    }
  })
  const encodeState = (path, bytes) => {
    const headerBytes = new TextEncoder().encode(JSON.stringify({
      format: STATE_FORMAT,
      version: 2,
      checksum: pspStateChecksum(bytes),
      game: saveIdentity,
      file: path.split('/').pop(),
      size: bytes.byteLength,
      savedAt: new Date().toISOString(),
    }))
    const magic = new TextEncoder().encode(STATE_MAGIC)
    const out = new Uint8Array(magic.byteLength + 4 + headerBytes.byteLength + bytes.byteLength)
    out.set(magic, 0)
    new DataView(out.buffer).setUint32(magic.byteLength, headerBytes.byteLength, true)
    out.set(headerBytes, magic.byteLength + 4)
    out.set(bytes, magic.byteLength + 4 + headerBytes.byteLength)
    return out
  }

  const decodeState = (value) => {
    const bytes = value instanceof ArrayBuffer
      ? new Uint8Array(value)
      : ArrayBuffer.isView(value)
        ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
        : null
    const magic = new TextEncoder().encode(STATE_MAGIC)
    if (!bytes || bytes.byteLength < magic.byteLength + 4 || bytes.byteLength > MAX_STATE_BYTES + 64 * 1024) {
      throw new Error('PSP 存档文件无效或过大')
    }
    for (let i = 0; i < magic.byteLength; i++) {
      if (bytes[i] !== magic[i]) throw new Error('这不是 8BitGo 的 PSP 即时存档')
    }
    const headerSize = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(magic.byteLength, true)
    if (headerSize <= 0 || headerSize > 64 * 1024 || magic.byteLength + 4 + headerSize > bytes.byteLength) {
      throw new Error('PSP 存档头损坏')
    }
    let header
    try {
      header = JSON.parse(new TextDecoder().decode(bytes.subarray(magic.byteLength + 4, magic.byteLength + 4 + headerSize)))
    } catch {
      throw new Error('PSP 存档头损坏')
    }
    const state = bytes.subarray(magic.byteLength + 4 + headerSize)
    if (
      header?.format !== STATE_FORMAT ||
      (header?.version !== 1 && header?.version !== 2) ||
      header?.game !== saveIdentity ||
      !/^[^/\\]+_0\.ppst$/i.test(String(header?.file || '')) ||
      Number(header?.size) !== state.byteLength ||
      (header.version === 2 && header.checksum !== pspStateChecksum(state)) ||
      state.byteLength <= 0 ||
      state.byteLength > MAX_STATE_BYTES
    ) {
      throw new Error(header?.game !== saveIdentity ? '这份 PSP 存档属于另一款游戏' : 'PSP 存档内容损坏')
    }
    return state
  }

  saveOperations = createPspSaveOperations({
    getFs: () => FS, root: SAVE_ROOT, maxBytes: MAX_STATE_BYTES,
    nativeCommand, nativeIdle: () => nativePending?.idle || Promise.resolve(),
    beforeOperation: persistence.idle,
    encode: encodeState, decode: decodeState, sync: () => syncSaves(true), warn: saveWarning,
    disableSync: () => { saveSyncEnabled = false },
  })
  const exportState = () => saveOperations.exportState()
  const importState = (data) => saveOperations.importState(data)
  window.__8bitgoPspShutdown = async () => {
    window.clearInterval(syncTimer)
    if (!await waitPspDeadline(saveOperations.idle(), 3500, false)) return false
    // 先让核心处理已排队的存档命令，再暂停主循环并冲刷记忆棒。
    try { window.Module?.pauseMainLoop?.() } catch { /* 核心可能尚未启动 */ }
    return syncSaves(true)
  }
  const start = async ({ requestId, file, remote, stateId, language }) => {
    if (started) {
      respond(requestId, false, undefined, '同一个 PPSSPP 页面只能启动一款游戏')
      return
    }
    started = true
    saveIdentity = String(stateId || safeName(file?.name || remote?.name || 'psp-game'))
    setStatus('正在启动 PPSSPP…')
    let runtimeInitialized = false
    let canvasStarted = false
    let gameBootConfirmed = false
    let requestSettled = false
    let fatal = false
    let canvasPoll = 0

    const isLocal = file instanceof File
    let localDisc = null
    let gamePath = String(remote?.url || '')
    if (!isLocal) {
      // 核心的同步 Range XHR 也使用同一组已验证线路；主站中途断流时可在核心线程里切到镜像。
      const rangeUrls = [gamePath, ...(Array.isArray(remote.alternateUrls) ? remote.alternateUrls : [])]
      window.__8bitgoPspRangeUrls = [...new Set(rangeUrls.filter((url) => /^https?:\/\//i.test(String(url))))]
      window.__8bitgoPspRangeTotal = Number(remote.size) || 0
    }
    const profile = performanceProfile()
    if (!isLocal && (!remote || !/^https?:\/\//i.test(gamePath) || !Number.isFinite(remote.size) || remote.size <= 0)) {
      started = false
      respond(requestId, false, undefined, '远程 PSP 镜像描述无效')
      return
    }

    const stopReadyChecks = () => {
      window.cancelAnimationFrame(canvasPoll)
    }

    const finishStart = () => {
      if (requestSettled || fatal || !runtimeInitialized || !canvasStarted) return
      // Range 回调从 PPSSPP 的 pthread 回到页面主线程，在部分浏览器里可能晚到或完全丢失；它适合
      // 报进度和错误，不适合作为唯一的启动闸门。本地盘与远程盘都必须等核心的 Booted 日志，
      // 否则本地盘只要 SDL 建出空画布就会被误报为可玩。
      if (!gameBootConfirmed) return
      requestSettled = true
      stopReadyChecks()
      setStatus('')
      syncTimer = window.setInterval(syncSaves, 30_000)
      respond(requestId, true, { mode: isLocal ? 'local' : 'range' })
      canvas.focus()
    }

    const fail = (message, diagnostics = '') => {
      if (fatal) return
      fatal = true
      localDisc?.channel.close()
      stopReadyChecks()
      window.clearInterval(syncTimer)
      setStatus(message, 'error')
      if (!requestSettled) {
        requestSettled = true
        respond(requestId, false, undefined, message, [], String(diagnostics || '').slice(0, 6000))
      } else {
        // 运行多分钟后核心可能突然崩溃。先让 IDBFS 冲刷当前 Memory Stick，最多等 1.5 秒再通知父页拆播放器。
        // 同步失败或 IndexedDB 卡住时仍要上报 RuntimeError，不能让界面永久留在错误页。
        let flushTimer = 0
        const flushDeadline = new Promise((resolve) => {
          flushTimer = window.setTimeout(resolve, 1500)
        })
        void Promise.race([syncSaves(), flushDeadline]).finally(() => {
          window.clearTimeout(flushTimer)
          post('runtime-error', { error: message, diagnostics: String(diagnostics || '').slice(0, 6000) })
        })
      }
    }
    // 只有本目录里的桥或核心脚本异常才应终止游戏。此前把页面上任意第三方脚本错误都伪装成
    // “Range 读盘失败”，统计脚本偶发报错也会把已经运行的游戏强制关掉。
    window.__8bitgoPspRuntimeError = (message, diagnostics) => fail(`PPSSPP 运行时异常：${String(message || '未知错误')}`, diagnostics)

    const observeCoreLog = (text) => {
      // PPSSPP 的普通日志在不同 Emscripten/浏览器组合中可能走 stdout，也可能走 stderr；两路都
      // 必须观察。核心固定写成 `Booted <path>...`，允许前面带时间戳或 ANSI 颜色前缀。
      if (BOOTED_LOG_PATTERN.test(String(text))) {
        gameBootConfirmed = true
        // 开机前带宽只给核心和必读盘块。手机流量 / 省流量模式等游戏真的打开时再取，多语言等杂项永远如此。
        if (eagerLateAssets(profile)) {
          const order = remote?.hot?.fonts ? ['fonts', 'vfpu'] : ['vfpu', 'fonts']
          void lateAssets.start(order[0]).then(() => wait(remote?.hot && !remote.hot.fonts ? 15_000 : 0)).then(() => lateAssets.start(order[1]))
        }
        finishStart()
      }
    }

    const watchCanvas = () => {
      // 没有 width/height 属性时画布固有尺寸是 300×150；SDL 真正建好窗口后会改成 PSP
      // 的渲染尺寸。连续两帧看到新尺寸，排除初始化过程中一闪而过的中间状态。
      let stableFrames = 0
      const check = () => {
        if (fatal || requestSettled) return
        if (canvas.width !== 300 || canvas.height !== 150) stableFrames++
        else stableFrames = 0
        if (stableFrames >= 2) {
          canvasStarted = true
          finishStart()
          return
        }
        canvasPoll = window.requestAnimationFrame(check)
      }
      canvasPoll = window.requestAnimationFrame(check)
    }

    // C++ Range loader 每完成一块会调用它；数值表示本局实际从网络取回的累计字节，
    // 不是光盘顺序位置，所以随机寻道时允许超过镜像总大小。
    window.__ppssppRangeProgress = (loaded, total) => {
      const safeLoaded = Number(loaded) || 0
      const safeTotal = Number(total) || Number(remote?.size) || 0
      if (!isLocal && safeTotal !== Number(remote.size)) {
        fail(`远程 PSP 镜像在启动期间发生变化：探测为 ${remote.size} 字节，读取为 ${safeTotal} 字节`)
        return
      }
      if (!requestSettled && safeLoaded > 0) {
        // loaded 是累计网络流量，随机寻道和重试会重复计入，不能除以整盘容量伪装成下载百分比。
        setStatus(`${isLocal ? '正在读取本地游戏' : '正在流式读取游戏'}… 已按需读取 ${(safeLoaded / 1024 / 1024).toFixed(1)} MB`)
      }
      post('stream-progress', { loaded: safeLoaded, total: safeTotal })
      finishStart()
    }
    window.__ppssppRangeError = (message) => {
      fail(`PPSSPP 流式读盘失败：${String(message || '未知错误')}`)
    }
    window.__ppssppAudioMode = (mode) => {
      console.info(`[ppsspp] 音频输出：${mode === 'worklet' ? 'AudioWorklet' : 'ScriptProcessor 兼容模式'}`)
    }
    window.__ppssppAudioStats = (stats) => {
      // 核心 Booted 前没有游戏 PCM，AudioWorklet 输出静音是正常启动过程，不应冒充游戏欠载。
      if (!gameBootConfirmed) return
      const underflows = Number(stats?.underflows) || 0
      const missingFrames = Number(stats?.missingFrames) || 0
      const rate = Math.max(1, Number(stats?.sampleRate) || 48_000)
      if (underflows > 0) {
        console.warn(`[ppsspp] 音频线程过去 5 秒欠载 ${underflows} 次（缺失约 ${Math.round(missingFrames * 1000 / rate)}ms）`)
      }
    }
    window.__ppssppPerformance = (sample) => {
      // 代理在独立线程统计跨 pthread 的读取，采样请求不会阻塞游戏。
      window.__8bitgoPspRangeBrokerWorker?.postMessage({ type: 'stats' })
      const range = typeof window.__8bitgoPspRangeWarmStats === 'function'
        ? window.__8bitgoPspRangeWarmStats()
        : null
      console.info('[ppsspp] 性能采样', { ...sample, range })
      post('performance', { sample: { ...sample, range, broker: window.__8bitgoPspRangeBrokerStats || null, directReads, profile: `${profile.id}+buffered-native-v1` } })
    }

    if (isLocal) {
      try {
        localDisc = await openLocalDisc(file)
        gamePath = localDisc.url
      } catch (error) {
        fail(`本地 PSP 镜像无法按需读取：${error instanceof Error ? error.message : String(error)}`)
        return
      }
    }

    window.Module = {
      canvas,
      // 浏览器里的“全屏”只应该由外层播放器控制。强制 windowed 并给出明确的后备缓冲
      // 尺寸，可阻止 PPSSPP 读取旧配置后把 iframe 误扩到整块 Retina 屏。
      // appendconfig 在 PPSSPP 读完全局配置和单游戏配置后再次合并；只改默认值不够，老访客
      // IDBFS 里的跳帧/跳缓冲设置仍会重新制造花屏。两帧队列比最低延迟的单帧模式多一点
      // 输入延迟，但会给浏览器代理呈现留出余量；完整缓冲和 0 跳帧优先保证所有游戏正确。
      arguments: [
        '--windowed',
        '--xres', String(profile.width),
        '--yres', String(profile.height),
        // 远程 URL 和本地虚拟 Range 地址必须永远待在记忆棒之外。显式参数既模拟实体 UMD 的布局，
        // 也防止以后 PPSSPP Web 默认路径变化后把光盘误暴露在 ms0:/ 的 PSP 目录旁边。
        // PPSSPP 的长参数必须用等号；拆成两个 argv 会把 SAVE_ROOT 当作第二个待启动文件，
        // 随后的远程 URL 就触发 `Can only boot one file`，页面只能等到外层超时。
        `--memstick=${SAVE_ROOT}`,
        `--appendconfig=${PERFORMANCE_CONFIG_PATH}`,
        gamePath,
      ],
      __ppssppAudioWorkletUrl: new URL(AUDIO_WORKLET_SCRIPT, location.href).href,
      locateFile(path) {
        return coreUrl(path)
      },
      // Emscripten 的默认 preload fetch 一次网络抖动就永久终止启动。返回 Promise 接管同一份
      // 数据下载，在 30 秒无进度时中止当前连接并自动重试；已知长度时直接写入单一缓冲区，
      // 避免“分片数组 + 合并数组”让移动端在解包前瞬间多占一整份 data。force-cache 会复用 v22 实体目录。
      getPreloadedPackage(packageName, packageSize) {
        return fetchCoreData(packageName, Number(packageSize) || 0)
      },
      print(text) {
        const message = String(text)
        console.log('[ppsspp]', message)
        observeCoreLog(message)
      },
      printErr(text) {
        const message = String(text)
        console.error('[ppsspp]', message)
        observeCoreLog(message)
        // 第一批已发布核心只能把 Range 致命错误写到 stderr，没有 JS 回调。先识别它，
        // 让玩家得到明确错误并让外层结束加载，而不是首帧后继续停在黑屏。
        if (/Range request failed|Remote disc changed size|Range block was shorter|HTTP Range read reached|Server did not provide a valid 206/i.test(message)) {
          fail(`PPSSPP 流式读盘失败：${message}`)
        }
      },
      setStatus(text) {
        if (text) setStatus(String(text))
      },
      preRun: [() => {
        // 文件只存在于本局的 Wasm 文件系统，不写进 IDBFS；每次启动都按当前硬件重新选档，
        // 但 PPSSPP 仍会把实际采用值保存进自己的配置，设置页显示和运行状态保持一致。
        FS.writeFile(PERFORMANCE_CONFIG_PATH, new TextEncoder().encode(performanceConfig(profile, !isLocal, language)))

        // PSP/SAVEDATA、即时存档与配置都放进 IDBFS。先把旧内容拉进来再放行 main，
        // 否则 PPSSPP 会在空目录上启动，稍后同步时反而把已有存档覆盖掉。
        // Emscripten 5 把可挂载后端收进 FS.filesystems，不再把 IDBFS 暴露成全局变量；
        // 直接引用全局名会在真正读盘前抛 ReferenceError。
        const idbfs = FS.filesystems?.IDBFS
        if (!idbfs) throw new Error('PPSSPP 核心缺少 IDBFS，无法加载和保存进度')
        const guardReady = installPspIdbfsGuard(idbfs, saveWarning)
        FS.mkdirTree(SAVE_ROOT)
        FS.mount(idbfs, {}, SAVE_ROOT)
        addRunDependency('8bitgo-ppsspp-idbfs')
        let populated = false
        const populateTimer = window.setTimeout(() => {
          if (populated) return
          populated = true
          // 迟到的读取仍可能改写内存文件系统，所以不放行核心启动。
          fail('读取 PSP 本地存档超时，请重新打开游戏。')
        }, 20000)
        const finishPopulate = (error) => {
          if (populated) return
          populated = true
          window.clearTimeout(populateTimer)
          try {
            saveSyncEnabled = !error && guardReady
            if (!saveSyncEnabled) saveWarning('PSP 本地存档读取失败，本局不会写回浏览器。请导出即时存档。', error)
            for (const directory of MEMSTICK_DIRS) FS.mkdirTree(SAVE_ROOT + '/' + directory)
            for (const relative of MEMSTICK_SEED_FILES) {
              const path = SAVE_ROOT + '/' + relative
              try { FS.stat(path) } catch { FS.writeFile(path, new Uint8Array()) }
            }
          } catch (directoryError) {
            saveSyncEnabled = false
            saveWarning('无法准备 PSP 记忆棒，本局不会写回浏览器。请导出即时存档。', directoryError)
          } finally {
            removeRunDependency('8bitgo-ppsspp-idbfs')
          }
        }
        try { FS.syncfs(true, finishPopulate) } catch (error) { finishPopulate(error) }
      }],
      onRuntimeInitialized() {
        // 这个回调发生在 callMain 之前，只代表 WASM 装载完成。旧实现此处直接报成功，
        // 后面的 ISO 读取即使失败，外层也已经丢掉请求。必须再等真实读盘和首帧。
        runtimeInitialized = true
        // callMain 紧跟在这个回调之后；占位必须先建好，核心一开机就会检查字体文件在不在。
        lateAssets.install(FS)
        setStatus(isLocal ? '正在按需读取本地游戏…' : '正在流式读取游戏…')
        watchCanvas()
        finishStart()
      },
      onAbort(reason) {
        fail(`PPSSPP 已中止：${String(reason || '未知原因')}`)
      },
    }
    const lateAssets = createLateAssets({
      manifest: LATE_ASSETS,
      load: (pack) => fetchCoreData(coreUrl(pack.name), pack.bytes, pack.name, true),
      warn: (name, error) => console.warn('[ppsspp] 后台资源包下载失败，按文件缺失处理', name, error),
    })
    window.__8bitgoPspLateAssets = lateAssets.shared
    const directReads = { count: 0, ms: 0, worstMs: 0 }
    window.__ppssppDirectRead = (_offset, ms, _t) => {
      if (!gameBootConfirmed) return
      directReads.count++
      directReads.ms += ms
      directReads.worstMs = Math.max(directReads.worstMs, ms)
    }
    window.__8bitgoPspDirectReads = directReads
    window.Module.__ppssppNativeResult = (status) => nativePending?.finish(Number(status) || -1)

    // 两份脚本并行取。代理取不到仍能用核心原生读盘；核心取不到才算失败。
    const workerUrlReady = coreScriptUrl('range-prefetch-worker.js')
    workerUrlReady.catch(() => {})
    let runtimeUrl
    try {
      runtimeUrl = await coreScriptUrl(RUNTIME_SCRIPT)
    } catch (error) {
      fail('PPSSPP 核心脚本下载失败，请检查网络后重试。（' + (error?.message || error) + '）')
      return
    }
    if (fatal) return

    try {
      // 专用 Worker 通过 Emscripten 的 pthread 初始化消息分发 MessagePort；浏览器事件队列不会阻塞 ROM 同步读盘。
      if (typeof Worker === 'function' && typeof MessageChannel === 'function') {
        window.__8bitgoPspRangeBrokerWorker = new Worker(await workerUrlReady)
        window.__8bitgoPspRangeBrokerWorker.onmessage = ({ data }) => {
          if (data?.type === 'stats') window.__8bitgoPspRangeBrokerStats = data.stats
        }
        // 线路表在第一次读盘前交给代理；空闲预取和大缓存只给明确识别的高配桌面设备。
        if (!isLocal) window.__8bitgoPspRangeBrokerWorker.postMessage({
          cmd: 'configure',
          urls: window.__8bitgoPspRangeUrls,
          idleFill: profile.id === 'high-end',
          cacheBytes: (profile.id === 'high-end' ? 96 : 32) * 1024 * 1024,
          total: remote.size,
          // 读过的盘块留在本浏览器；代理另按剩余配额收紧，写不进去只是不缓存。
          localBytes: ({ 'high-end': 1024, balanced: 768 }[profile.id] || 256) * 1024 * 1024,
          hot: hotBlocksToSend(remote.hot, profile),
        })
      }
    } catch (error) {
      console.warn('[ppsspp] Range Broker Worker 无法启动，改用核心原生读盘', error)
    }

    const script = document.createElement('script')
    script.src = runtimeUrl
    script.integrity = 'sha256-x/BxB8wJNsJEGsOemwLYXordsp7rvQSM8e6MdNwPdQ0='
    script.crossOrigin = 'anonymous'
    script.async = true
    script.onerror = () => {
      const message = 'PPSSPP 核心文件未部署或版本不完整。请运行 npm run ppsspp:build 后重新构建站点。'
      fail(message)
    }
    document.head.appendChild(script)
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window.parent || event.origin !== location.origin) return
    const message = event.data
    if (!message || message.source !== SOURCE || message.version !== VERSION) return
    if (message.type === 'mount-local') void start({ requestId: message.requestId, file: message.file, stateId: message.stateId, language: message.language })
    if (message.type === 'mount-remote') void start({ requestId: message.requestId, remote: message.remote, stateId: message.stateId, language: message.language })
    if (message.type === 'save-state') {
      void exportState()
        .then((bytes) => respond(message.requestId, true, { data: bytes.buffer }, undefined, [bytes.buffer]))
        .catch((error) => respond(message.requestId, false, undefined, error instanceof Error ? error.message : String(error)))
    }
    if (message.type === 'load-state') {
      void importState(message.data)
        .then(() => respond(message.requestId, true))
        .catch((error) => respond(message.requestId, false, undefined, error instanceof Error ? error.message : String(error)))
    }
    if (message.type === 'open-controls') {
      const enqueue = window.Module?.__ppssppBridgeSetCommand
      if (typeof enqueue !== 'function' || !enqueue(3)) console.warn('[ppsspp] 原生改键页暂时无法打开')
    }
  })

  document.addEventListener('visibilitychange', () => {
    // 手机浏览器进入后台后可能冻结页面，提前写出尚未落盘的记忆棒。
    if (document.visibilityState === 'hidden') void syncSaves()
  })

  window.addEventListener('pagehide', () => {
    window.clearInterval(syncTimer)
    syncSaves()
  })

  window.addEventListener('error', (event) => {
    if (!started || !isOwnRuntimeFailure(event.filename)) return
    const error = event.error
    const details = [error?.stack, error?.error?.stack, `${event.filename || 'unknown'}:${event.lineno || 0}:${event.colno || 0}`].filter(Boolean).join('\n')
    window.__8bitgoPspRuntimeError?.(error?.message || event.message || '运行时脚本异常', details)
  })
  window.addEventListener('unhandledrejection', (event) => {
    if (!started) return
    const stack = event.reason?.stack || ''
    if (!isOwnRuntimeFailure(stack.match(/(?:blob:)?https?:\/\/[^\s)]+/)?.[0])) return
    window.__8bitgoPspRuntimeError?.(event.reason?.message || event.reason || '运行时 Promise 异常', stack)
  })

  post('host-ready')
})()
