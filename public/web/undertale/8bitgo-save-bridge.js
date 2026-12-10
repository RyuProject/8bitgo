/*
 * UNDERTALE 的本机存档保存在 OPFS 的专用 saves 目录；这里仅交换该目录的快照，
 * 登录、账号令牌和云端 API 都留在 8BitGo 父页面。
 */
(function () {
  'use strict'

  const SOURCE = '8bitgo-save-bridge'
  const VERSION = 1
  const APP_ROOT = '8bitgo-undertale'
  const SAVE_DIR = 'saves'
  const PENDING_RESTORE_FILE = 'cloud-restore-pending.json'
  const FORMAT = '8bitgo-undertale-opfs'
  const MAX_FILE_COUNT = 512
  const MAX_RAW_BYTES = 6 * 1024 * 1024
  const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024
  const REQUEST_TIMEOUT_MS = 15_000
  const AUTO_SAVE_POLL_MS = 15_000
  const AUTO_PAUSE_KEY = '8bitgo.undertale.cloud-save-paused'
  const SYNCED_KEY_PREFIX = '8bitgo.undertale.cloud-synced.v1:'

  let hostOrigin = ''
  let requestId = 0
  let initializePromise = null
  let gameStarted = false
  let autoSaveEnabled = false
  let autoSavePaused = readExplicitPause()
  let autoSaveTimer = 0
  let autoSavePollTimer = 0
  let autoSaveInFlight = null
  let autoSaveQueued = false
  let lastAutoSaveFingerprint = ''
  let account = ''
  const pending = new Map()

  function readExplicitPause() {
    try {
      return window.localStorage.getItem(AUTO_PAUSE_KEY) === '1'
    } catch (_) {
      return false
    }
  }

  function writeExplicitPause(paused) {
    try {
      if (paused) window.localStorage.setItem(AUTO_PAUSE_KEY, '1')
      else window.localStorage.removeItem(AUTO_PAUSE_KEY)
    } catch (_) {
      /* 隐私模式禁用存储时仍可在当前页面暂停同步。 */
    }
  }

  function allowedHostOrigin() {
    if (window.parent === window) return ''
    try {
      const origin = new URL(document.referrer).origin
      const host = new URL(origin).hostname.toLowerCase()
      if (origin === location.origin) return origin
      if (new URL(origin).protocol === 'https:' &&
        ['8bitgo.com', 'www.8bitgo.com', 'cn.8bitgo.com', 'tv.8bitgo.com'].includes(host)) return origin
    } catch (_) {
      /* 来源无法核对时只保留本机存档。 */
    }
    return ''
  }

  function post(message, transfer) {
    if (!hostOrigin) return false
    try {
      window.parent.postMessage(Object.assign({ source: SOURCE, version: VERSION }, message), hostOrigin, transfer || [])
      return true
    } catch (error) {
      console.warn('[UNDERTALE] 无法连接 8BitGo 存档桥', error)
      return false
    }
  }

  function request(type, fields, transfer) {
    if (!hostOrigin) return Promise.reject(new Error('8BitGo 存档桥未连接'))
    const id = ++requestId
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        pending.delete(id)
        reject(new Error('8BitGo 自动云存档响应超时'))
      }, REQUEST_TIMEOUT_MS)
      pending.set(id, { resolve, reject, timer })
      if (!post(Object.assign({ type, requestId: id }, fields || {}), transfer)) {
        pending.delete(id)
        window.clearTimeout(timer)
        reject(new Error('无法向 8BitGo 播放器发送存档请求'))
      }
    })
  }

  function safePath(path) {
    if (typeof path !== 'string' || !path || path.length > 800 ||
      path.startsWith('/') || path.includes('\\') || /[\u0000-\u001f\u007f]/.test(path)) {
      throw new Error('UNDERTALE 云存档路径无效')
    }
    const parts = path.split('/')
    if (parts.some((part) => !part || part === '.' || part === '..' || part.length > 180)) {
      throw new Error('UNDERTALE 云存档路径无效')
    }
    return parts.join('/')
  }

  function bytesToBase64(bytes) {
    let binary = ''
    const chunkSize = 0x8000
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + chunkSize))
    }
    return btoa(binary)
  }

  function base64ToBytes(value) {
    if (typeof value !== 'string' || value.length > MAX_RAW_BYTES * 2) {
      throw new Error('UNDERTALE 云存档文件内容无效')
    }
    const binary = atob(value)
    if (binary.length > MAX_RAW_BYTES) throw new Error('UNDERTALE 云存档文件过大')
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
    return bytes
  }

  async function appDirectory(create) {
    const root = await navigator.storage.getDirectory()
    return root.getDirectoryHandle(APP_ROOT, { create: Boolean(create) })
  }

  async function saveDirectory(create) {
    return (await appDirectory(create)).getDirectoryHandle(SAVE_DIR, { create: Boolean(create) })
  }

  async function collectFiles(directory, prefix, files, size) {
    for await (const [name, handle] of directory.entries()) {
      const path = safePath(prefix ? prefix + '/' + name : name)
      if (handle.kind === 'directory') {
        await collectFiles(handle, path, files, size)
        continue
      }
      const file = await handle.getFile()
      const contents = new Uint8Array(await file.arrayBuffer())
      size.value += contents.byteLength
      if (size.value > MAX_RAW_BYTES || files.length >= MAX_FILE_COUNT) {
        throw new Error('UNDERTALE 本机存档超过自动云存档限制')
      }
      files.push({ path, contents })
    }
  }

  async function readFiles() {
    const files = []
    try {
      await collectFiles(await saveDirectory(false), '', files, { value: 0 })
    } catch (error) {
      if (error && error.name === 'NotFoundError') return []
      throw error
    }
    return files.sort((left, right) => left.path.localeCompare(right.path))
  }

  function encodeFiles(files) {
    if (!files.length) return null
    const ordered = files.slice().sort((left, right) => left.path.localeCompare(right.path))
    let rawBytes = 0
    const rows = ordered.map((file) => {
      const path = safePath(file.path)
      const contents = file.contents instanceof Uint8Array ? file.contents : new Uint8Array(file.contents || 0)
      rawBytes += contents.byteLength
      if (rawBytes > MAX_RAW_BYTES || ordered.length > MAX_FILE_COUNT) {
        throw new Error('UNDERTALE 本机存档超过自动云存档限制')
      }
      return { path, contents: bytesToBase64(contents) }
    })
    const bytes = new TextEncoder().encode(JSON.stringify({ format: FORMAT, version: 1, files: rows }))
    if (bytes.byteLength > MAX_SNAPSHOT_BYTES) throw new Error('UNDERTALE 云存档超过单份上限')
    return bytes
  }

  function decodeSnapshot(buffer) {
    if (!(buffer instanceof ArrayBuffer) || !buffer.byteLength || buffer.byteLength > MAX_SNAPSHOT_BYTES) {
      throw new Error('UNDERTALE 云存档大小无效')
    }
    const snapshot = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer))
    if (!snapshot || snapshot.format !== FORMAT || snapshot.version !== 1 ||
      !Array.isArray(snapshot.files) || !snapshot.files.length || snapshot.files.length > MAX_FILE_COUNT) {
      throw new Error('UNDERTALE 云存档格式不兼容')
    }
    let rawBytes = 0
    const paths = new Set()
    const files = snapshot.files.map((item) => {
      const path = safePath(item && item.path)
      if (paths.has(path)) throw new Error('UNDERTALE 云存档含重复路径')
      paths.add(path)
      const contents = base64ToBytes(item && item.contents)
      rawBytes += contents.byteLength
      if (rawBytes > MAX_RAW_BYTES) throw new Error('UNDERTALE 云存档展开后过大')
      return { path, contents }
    })
    return files.sort((left, right) => left.path.localeCompare(right.path))
  }

  async function removeContents(directory) {
    const names = []
    for await (const [name] of directory.entries()) names.push(name)
    for (const name of names) await directory.removeEntry(name, { recursive: true })
  }

  async function writeFiles(files) {
    const directory = await saveDirectory(true)
    for (const item of files) {
      const parts = safePath(item.path).split('/')
      const name = parts.pop()
      let parent = directory
      for (const part of parts) parent = await parent.getDirectoryHandle(part, { create: true })
      const handle = await parent.getFileHandle(name, { create: true })
      const writable = await handle.createWritable({ keepExistingData: false })
      try {
        await writable.write(item.contents)
        await writable.close()
      } catch (error) {
        await writable.abort().catch(() => {})
        throw error
      }
    }
  }

  async function replaceFiles(files) {
    const previous = await readFiles()
    const directory = await saveDirectory(true)
    try {
      await removeContents(directory)
      await writeFiles(files)
    } catch (error) {
      /* OPFS 写入中断时尽量恢复原存档，避免把一份旧进度清成半份云档。 */
      try {
        await removeContents(directory)
        await writeFiles(previous)
      } catch (restoreError) {
        console.error('[UNDERTALE] 恢复旧本机存档失败', restoreError)
      }
      throw error
    }
  }

  async function storePendingRestore(buffer) {
    decodeSnapshot(buffer)
    const app = await appDirectory(true)
    const handle = await app.getFileHandle(PENDING_RESTORE_FILE, { create: true })
    const writable = await handle.createWritable({ keepExistingData: false })
    try {
      await writable.write(new Uint8Array(buffer))
      await writable.close()
    } catch (error) {
      await writable.abort().catch(() => {})
      throw error
    }
  }

  async function applyPendingRestore() {
    let app
    try {
      app = await appDirectory(false)
      const handle = await app.getFileHandle(PENDING_RESTORE_FILE)
      const buffer = await (await handle.getFile()).arrayBuffer()
      const files = decodeSnapshot(buffer)
      await replaceFiles(files)
      await app.removeEntry(PENDING_RESTORE_FILE)
      return true
    } catch (error) {
      if (error && error.name === 'NotFoundError') return false
      throw error
    }
  }

  async function snapshot() {
    return encodeFiles(await readFiles())
  }

  async function fingerprint(files) {
    const bytes = encodeFiles(files)
    if (!bytes) return ''
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
    return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')
  }

  function validAccount(value) {
    return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : ''
  }

  function readSyncedFingerprint() {
    if (!account) return ''
    try {
      return window.localStorage.getItem(SYNCED_KEY_PREFIX + account) || ''
    } catch (_) {
      return ''
    }
  }

  function writeSyncedFingerprint(value) {
    if (!account || !value) return
    try {
      window.localStorage.setItem(SYNCED_KEY_PREFIX + account, value)
    } catch (_) {
      /* 不记指纹只会让下次开局重新比较，不会丢掉任何一份存档。 */
    }
  }

  function decideSync(local, cloud, last, pendingCopy) {
    if (!cloud) return local ? 'keep-local' : 'none'
    if (!local) return 'use-cloud'
    if (local === cloud) return 'in-sync'
    if (pendingCopy) return 'keep-local'
    if (last && local === last) return 'use-cloud'
    if (last && cloud === last) return 'keep-local'
    return 'conflict'
  }

  function scheduleAutoSave(delay) {
    if (!gameStarted || !autoSaveEnabled || autoSavePaused) return
    window.clearTimeout(autoSaveTimer)
    autoSaveTimer = window.setTimeout(() => {
      autoSaveTimer = 0
      void checkAutoSave(false)
    }, Number.isFinite(delay) ? delay : 1_500)
  }

  function syncPolling() {
    const shouldPoll = gameStarted && autoSaveEnabled && !autoSavePaused
    if (shouldPoll && !autoSavePollTimer) {
      autoSavePollTimer = window.setInterval(() => scheduleAutoSave(0), AUTO_SAVE_POLL_MS)
    } else if (!shouldPoll && autoSavePollTimer) {
      window.clearInterval(autoSavePollTimer)
      autoSavePollTimer = 0
    }
  }

  async function checkAutoSave(force) {
    if ((!gameStarted && !force) || !autoSaveEnabled || autoSavePaused) return
    if (autoSaveInFlight) {
      if (force) return autoSaveInFlight.then(() => checkAutoSave(true))
      autoSaveQueued = true
      return autoSaveInFlight
    }
    autoSaveInFlight = (async () => {
      try {
        const files = await readFiles()
        const current = await fingerprint(files)
        if (!current || current === lastAutoSaveFingerprint) return
        const bytes = encodeFiles(files)
        const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
        const response = await request('auto-snapshot-request', { data: buffer }, [buffer])
        const status = response && response.status
        if (status === 'saved' || status === 'queued') {
          lastAutoSaveFingerprint = current
          if (status === 'saved') writeSyncedFingerprint(current)
        } else if (status === 'conflict' || status === 'blocked') {
          lastAutoSaveFingerprint = current
          autoSavePaused = true
          autoSaveEnabled = false
          syncPolling()
          console.warn('[UNDERTALE] 云存档自动同步已暂停：', status)
        } else if (status === 'disabled') {
          autoSaveEnabled = false
          syncPolling()
        }
      } catch (error) {
        console.warn('[UNDERTALE] 自动云存档失败，本机进度仍保留：', error)
      }
    })().finally(() => {
      autoSaveInFlight = null
      if (autoSaveQueued) {
        autoSaveQueued = false
        scheduleAutoSave(0)
      }
    })
    return autoSaveInFlight
  }

  async function initializeBeforeStart() {
    if (initializePromise) return initializePromise
    initializePromise = (async () => {
      hostOrigin = allowedHostOrigin()
      if (hostOrigin) post({ type: 'ready' })
      try {
        // 手动读档发生在运行中的游戏里：先写独立暂存文件，由播放器重载后在挂载 WASMFS 前应用。
        const manualRestorePending = await applyPendingRestore()
        if (!hostOrigin) return
        const localFiles = await readFiles()
        const local = encodeFiles(localFiles)
        const response = await request('auto-restore-request', {
          localSaveBytes: local ? local.byteLength : 0,
          pausedByUserChoice: autoSavePaused,
        })
        if (response && response.paused) {
          autoSavePaused = true
          autoSaveEnabled = false
          return
        }
        if (!response || response.enabled !== true) return
        account = validAccount(response.account)
        const pendingCopy = response.pending === true || manualRestorePending
        const cloud = response.data instanceof ArrayBuffer && response.data.byteLength
          ? decodeSnapshot(response.data)
          : []
        const localFp = await fingerprint(localFiles)
        const cloudFp = await fingerprint(cloud)
        const decision = decideSync(localFp, cloudFp, readSyncedFingerprint(), pendingCopy)
        if (decision === 'conflict') {
          autoSavePaused = true
          autoSaveEnabled = false
          console.warn('[UNDERTALE] 本地与云端存档都已更新，保留本机存档并暂停自动同步')
          try {
            const buffer = local.buffer.slice(local.byteOffset, local.byteOffset + local.byteLength)
            await request('auto-conflict', { data: buffer }, [buffer])
          } catch (error) {
            console.warn('[UNDERTALE] 无法向 8BitGo 报告存档冲突', error)
          }
          return
        }
        if (decision === 'use-cloud') {
          await replaceFiles(cloud)
          lastAutoSaveFingerprint = await fingerprint(await readFiles())
          if (!pendingCopy) writeSyncedFingerprint(lastAutoSaveFingerprint)
        } else if (decision === 'in-sync') {
          lastAutoSaveFingerprint = localFp
          if (!pendingCopy) writeSyncedFingerprint(localFp)
        } else {
          lastAutoSaveFingerprint = pendingCopy ? '' : cloudFp
        }
        autoSaveEnabled = true
        autoSavePaused = false
      } catch (error) {
        /* 读取云端状态不确定时继续本机进度，并暂停上传，避免覆盖另一台设备的新档。 */
        autoSavePaused = true
        autoSaveEnabled = false
        syncPolling()
        console.warn('[UNDERTALE] 云存档读取失败，继续使用本机进度：', error)
      }
    })()
    return initializePromise
  }

  window.addEventListener('message', (event) => {
    if (!hostOrigin || event.source !== window.parent || event.origin !== hostOrigin) return
    const message = event.data
    if (!message || message.source !== SOURCE || message.version !== VERSION) return
    if (message.type === 'auto-mode') {
      window.clearTimeout(autoSaveTimer)
      autoSaveTimer = 0
      if (message.clearPaused === true) writeExplicitPause(false)
      if (validAccount(message.account)) account = message.account
      autoSaveEnabled = message.enabled === true
      autoSavePaused = message.paused === true
      if (message.paused === true) writeExplicitPause(true)
      syncPolling()
      if (autoSaveEnabled && !autoSavePaused) scheduleAutoSave(0)
      return
    }
    if (message.type === 'auto-final-snapshot') {
      void (async () => {
        try {
          await checkAutoSave(true)
        } catch (_) {
          /* 交不出去也要回收播放器收尾等待。 */
        }
        post({ type: 'auto-final-done' })
      })()
      return
    }
    if (!Number.isInteger(message.requestId)) return
    if (message.type === 'auto-restore-response' || message.type === 'auto-snapshot-response') {
      const item = pending.get(message.requestId)
      if (!item) return
      pending.delete(message.requestId)
      window.clearTimeout(item.timer)
      item.resolve(message)
      return
    }
    if (message.type !== 'export' && message.type !== 'import') return
    void (async () => {
      try {
        if (message.type === 'export') {
          const bytes = await snapshot()
          if (!bytes) throw new Error('UNDERTALE 还没有可保存的游戏进度')
          const data = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
          post({ type: 'response', requestId: message.requestId, ok: true, data }, [data])
          return
        }
        if (!(message.data instanceof ArrayBuffer) || !message.data.byteLength) {
          throw new Error('UNDERTALE 收到的云存档为空')
        }
        const files = decodeSnapshot(message.data)
        if (gameStarted) {
          await storePendingRestore(message.data)
          autoSaveEnabled = false
          window.clearTimeout(autoSaveTimer)
          autoSaveTimer = 0
          syncPolling()
        } else {
          await replaceFiles(files)
        }
        post({ type: 'response', requestId: message.requestId, ok: true })
      } catch (error) {
        post({
          type: 'response',
          requestId: message.requestId,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    })()
  })

  window.UndertaleCloudSave = Object.freeze({
    initializeBeforeStart,
    markStarted() {
      gameStarted = true
      syncPolling()
      if (autoSaveEnabled && !autoSavePaused) scheduleAutoSave(1_500)
    },
  })

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void checkAutoSave(true)
    else if (autoSaveEnabled && !autoSavePaused) scheduleAutoSave(0)
  })
  window.addEventListener('pagehide', () => { void checkAutoSave(true) })
}())
