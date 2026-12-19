/* 每局使用独立的存档基线，避免旧标签页定时写回时覆盖新进度。 */
(function () {
  'use strict'

  var CHANNEL = '8bitgo-awayfl-v1'
  var parentOrigin = location.origin
  var session = new URLSearchParams(location.search).get('session')
  var player = null
  var started = false
  var frozen = false
  var prefix = ''
  var baseline = new Map()
  var pending = new Map()
  var native
  var local
  var persistent = true
  var lastWarning = 0
  var deferredFlushes = new Map()
  var retryTimer = 0
  var retryDelay = 5000
  var retrying = false

  // 固定版本的 AVM1 将 SharedObject.flush 延后 100ms。离页或导出时先执行这些回调，
  // 否则浏览器销毁 iframe 会同时丢掉尚未落盘的进度。
  function trackDeferredFlushes() {
    var schedule = window.setTimeout.bind(window)
    var cancel = window.clearTimeout.bind(window)
    window.setTimeout = function (callback, delay) {
      var args = Array.prototype.slice.call(arguments, 2)
      // 该版本的压缩器会丢失 flush 的函数名；调用栈中的 requestFlush 仍保留方法名。
      var isFlush = typeof callback === 'function' && delay === 100 &&
        (callback.name === 'bound flush' || /requestFlush/.test(String(new Error().stack || '')))
      if (!isFlush) {
        return schedule.apply(window, [callback, delay].concat(args))
      }
      var id = schedule(function () {
        deferredFlushes.delete(id)
        callback.apply(window, args)
      }, delay)
      deferredFlushes.set(id, callback)
      return id
    }
    window.clearTimeout = function (id) {
      deferredFlushes.delete(id)
      cancel(id)
    }
  }

  function flush() {
    window.__8bitgoAwayflPrepare.flush()
    Array.from(deferredFlushes).forEach(function (entry) {
      window.clearTimeout(entry[0])
      try { entry[1]() } catch { warning(false) }
    })
  }
  window.__8bitgoAwayflPrepare.finish()

  function send(type, detail) {
    try { parent.postMessage(Object.assign({ channel: CHANNEL, type: type, session: session }, detail || {}), parentOrigin) } catch {}
  }

  function errorText(error) {
    if (error && typeof error === 'object' && 'message' in error) return String(error.message)
    return String(error || 'AwayFL failed to load this SWF')
  }

  function warning(conflict) {
    var now = Date.now()
    if (now - lastWarning < 30000) return
    lastWarning = now
    send('save-warning', { conflict: conflict })
  }

  function scopeStorage(key, seed, memoryOnly) {
    trackDeferredFlushes()
    prefix = '8bitgo.awayfl-v2.' + encodeURIComponent(String(key || 'unknown')) + ':'
    var proto = Storage.prototype
    try {
      if (memoryOnly) throw new Error('memory')
      local = window.localStorage
      // 部分隐私模式允许读取属性，却拒绝实际访问。
      proto.getItem.call(local, prefix)
    } catch {
      // 存储被禁用时仍让游戏游玩，进度只保留在本局并允许导出。
      persistent = false
      local = Object.create(proto)
      try { Object.defineProperty(window, 'localStorage', { configurable: true, value: local }) } catch {}
    }
    native = {
      get: proto.getItem, set: proto.setItem, remove: proto.removeItem,
      clear: proto.clear, key: proto.key,
      length: Object.getOwnPropertyDescriptor(proto, 'length').get,
    }
    try {
      for (var i = 0; persistent && i < native.length.call(local); i++) {
        var keyName = native.key.call(local, i)
        if (keyName && keyName.indexOf(prefix) === 0) baseline.set(keyName.slice(prefix.length), native.get.call(local, keyName))
      }
    } catch {
      // 某些环境允许 getItem，却禁止枚举或读取实际槽。保留已读部分并转为本局内存。
      persistent = false
    }
    if (!persistent && seed) {
      // 枚举可能在读到一半时失败，完整快照覆盖部分读取的结果。
      baseline.clear()
      Object.keys(seed).forEach(function (name) { baseline.set(name, seed[name]) })
    }
    // 空间临时不足时游戏未必再次提交；退避补写可避免退出后丢掉本局最新进度。
    function scheduleRetry() {
      if (!persistent || frozen || retrying || retryTimer || !pending.size) return
      retryTimer = window.setTimeout(function () {
        retryTimer = 0
        retrying = true
        try { commit() } finally {
          retrying = false
          retryDelay = Math.min(120000, retryDelay * 2)
          scheduleRetry()
        }
      }, retryDelay)
    }
    function stopRetry() {
      if (retryTimer) window.clearTimeout(retryTimer)
      retryTimer = 0
    }
    function read(name) {
      name = String(name)
      return pending.has(name) ? pending.get(name) : baseline.has(name) ? baseline.get(name) : null
    }
    function write(name, value) {
      name = String(name)
      if (frozen) return
      var full = prefix + name
      try {
        var previous = baseline.has(name) ? baseline.get(name) : null
        // 运行时会反复刷出未变化的对象。跳过它们，避免每次都遍历浏览器存储。
        if (value === previous) {
          // 新槽写入失败后又被游戏删除时，不能在空间恢复后把它重新写回来。
          if (value === null) pending.delete(name)
          return
        }
        if (!persistent) {
          if (value === null) baseline.delete(name)
          else baseline.set(name, value)
          return
        }
        if (!matches()) {
          if (value !== previous) { pending.set(name, value); warning(true); scheduleRetry() }
          else pending.delete(name)
          return
        }
        if (value === null) native.remove.call(local, full)
        else native.set.call(local, full, value)
        if (value === null) baseline.delete(name)
        else baseline.set(name, value)
        pending.delete(name)
      } catch {
        // 配额不足时保留本局最新值，导出仍可以带走它。
        pending.set(name, value)
        warning(false)
        scheduleRetry()
      }
    }
    proto.getItem = function (name) { return this === local ? read(name) : native.get.call(this, name) }
    proto.setItem = function (name, value) {
      return this === local ? write(name, String(value)) : native.set.call(this, name, value)
    }
    proto.removeItem = function (name) {
      return this === local ? write(name, null) : native.remove.call(this, name)
    }
    function names() {
      var keys = new Set(baseline.keys())
      pending.forEach(function (value, keyName) { if (value === null) keys.delete(keyName); else keys.add(keyName) })
      return Array.from(keys)
    }
    function matches() {
      if (!persistent) return true
      var count = 0
      for (var i = 0; i < native.length.call(local); i++) {
        var name = native.key.call(local, i)
        if (!name || name.indexOf(prefix) !== 0) continue
        var slot = name.slice(prefix.length)
        if (!baseline.has(slot) || baseline.get(slot) !== native.get.call(local, name)) return false
        count++
      }
      return count === baseline.size
    }
    function commit() {
      if (!persistent) return false
      // 浏览器可能暂时禁止读取存储；保留缓冲并等待下一次补写。
      try { if (!matches()) return false } catch { return false }
      // 回到旧播放器时，导入已回滚；将本局未落盘的值重新写回。
      Array.from(pending).forEach(function (entry) { write(entry[0], entry[1]) })
      if (!pending.size) { stopRetry(); retryDelay = 5000 }
      return pending.size === 0
    }
    window.addEventListener('focus', function () { if (!frozen && pending.size) commit() })
    proto.clear = function () {
      if (this !== local) return native.clear.call(this)
      names().forEach(function (name) { write(name, null) })
    }
    Object.defineProperty(proto, 'key', { configurable: true, value: function (index) {
      if (this !== local) return native.key.call(this, index)
      var name = names()[index]
      return name === undefined ? null : name
    } })
    Object.defineProperty(proto, 'length', { configurable: true, get: function () {
      return this === local ? names().length : native.length.call(this)
    } })
    // 当前固定版本的 AVM2 在 blur 时刷出对象，AVM1 将自动刷盘延后约 100ms。
    window.__8bitgoAwayflSaves = {
      flush: flush,
      persistent: function () { return persistent },
      snapshot: function () {
        var entries = Object.create(null)
        names().forEach(function (name) { var value = read(name); if (value !== null) entries[name] = value })
        return entries
      },
      matches: matches,
      basedOn: function (entries) {
        var keys = Object.keys(entries)
        return keys.length === baseline.size && keys.every(function (key) { return baseline.get(key) === entries[key] })
      },
      commit: commit,
      freeze: function () { frozen = true; stopRetry() },
      resume: function () { frozen = false; scheduleRetry() },
    }
    if (!persistent) warning(false)
  }

  function dispatchKey(data) {
    var event = new KeyboardEvent(data.type, {
      key: data.key, code: data.code, keyCode: data.keyCode, which: data.keyCode,
      bubbles: true, cancelable: true, view: window,
    })
    document.dispatchEvent(event)
  }

  function start(data) {
    if (started || !window.AWAYFL || !window.AWAYFL.Player) {
      send('error', { message: 'AwayFL runtime is unavailable' })
      return
    }
    started = true
    try {
      scopeStorage(data.storageKey, data.seed, data.memoryOnly)
      var config = {
        x: '0%', y: '0%', w: '100%', h: '100%',
        width: data.width, height: data.height, stageScaleMode: 'showAll', maxStageScale: 1,
        backgroundColor: '#000000', baseUrl: '/awayfl/v0.1.4',
        runtimeFlags: { defaultSmoothBitmap: false, enableBlends: false, enableFilters: false },
        files: [{ data: data.bytes, path: data.gameUrl, resourceType: 'GAME' }],
      }
      player = new window.AWAYFL.Player(document, config)
      Promise.resolve(player.loadAndPlay()).then(function () { send('started') }, function (error) {
        send('error', { message: errorText(error) })
      })
    } catch (error) { send('error', { message: errorText(error) }) }
  }

  window.addEventListener('message', function (event) {
    if (event.source !== parent || event.origin !== parentOrigin) return
    var data = event.data
    if (!data || data.channel !== CHANNEL || data.session !== session) return
    if (data.type === 'start') start(data)
    else if (data.type === 'keydown' || data.type === 'keyup') dispatchKey(data)
    else if (data.type === 'destroy') {
      flush()
      frozen = true
      try { if (player && player.stop) player.stop() } catch {}
      player = null
      started = false
    }
  })
  window.addEventListener('error', function (event) {
    if (started) send('error', { message: errorText(event.error || event.message) })
  })
  window.addEventListener('unhandledrejection', function (event) {
    if (started) send('error', { message: errorText(event.reason) })
  })
  window.addEventListener('pagehide', function () { if (started && !frozen) flush() })
  send('ready')
})()
