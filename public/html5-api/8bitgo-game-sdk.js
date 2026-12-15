/**
 * 8BitGo 网页游戏 SDK v1。
 *
 * 这是游戏页主动接入的轻量桥：不改 WebGL 上下文。
 * 媒体桥只通过精确来源的消息请求截图、本地录制和直播画帧；账号登录走明确授权的 OAuth + PKCE，云存档只使用调用方显式传入的开放平台令牌。
 */
(() => {
  'use strict'

  if (window.EightBitGoGameSDK?.source === '8bitgo-game-sdk' && window.EightBitGoGameSDK.version === 1) return

  const SOURCE = '8bitgo-game-sdk'
  const VERSION = 1
  const MAX_RECORD_MS = 60_000
  const OPEN_API_BASE = 'https://8bitgo.com/api/open/v1'
  const OPEN_SITE_ORIGIN = new URL(OPEN_API_BASE).origin
  const SAVE_RUNTIMES = new Set(['emulatorjs', 'jsdos', 'cloudgame', 'jsnes', 'ruffle', 'webretro', 'j2me', 'html5', 'ppsspp', 'dolphin'])
  const config = window.GAME_CONFIG?.eightBitGo || {}
  const state = {
    ready: false,
    recording: false,
    streaming: false,
    canvas: null,
    error: '',
  }
  const listeners = new Map()
  let parentOrigin = ''
  let hostToken = ''
  let parentOAuthBridgeEnabled = false
  let oauthRequestId = 0
  const pendingOAuthLogins = new Map()
  let recording = null
  let lastRecordingBlob = null
  let registeredCanvas = null
  let captureStreamProvider = null
  let liveCapture = null
  let announcedCanvas = null
  let announcedWidth = 0
  let announcedHeight = 0
  let announcedToken = ''
  let observer = null
  let script = document.currentScript
  const activeSilentLoginCleanups = new Set()

  const report = (name, detail) => {
    const callbacks = listeners.get(name)
    if (!callbacks) return
    // 先复制监听器快照，回调里退订或新增监听不能改变本次派发范围。
    for (const callback of Array.from(callbacks)) {
      try { callback(detail) } catch (error) { console.error('[8BitGo SDK] 事件处理失败', error) }
    }
  }

  const sendParent = (message, transfer) => {
    if (!parentOrigin || window.parent === window) return false
    try {
      const payload = { source: SOURCE, version: VERSION, ...message }
      if (transfer?.length) window.parent.postMessage(payload, parentOrigin, transfer)
      else window.parent.postMessage(payload, parentOrigin)
      return true
    } catch (error) {
      console.warn('[8BitGo SDK] 无法向播放器发送消息', error)
      return false
    }
  }

  const allowedParentOrigin = () => {
    try {
      const referrer = new URL(document.referrer)
      const host = referrer.hostname.toLowerCase()
      const site = ['8bitgo.com', 'www.8bitgo.com', 'cn.8bitgo.com', 'tv.8bitgo.com'].includes(host)
      const local = ['localhost', '127.0.0.1', '[::1]'].includes(host)
      if ((referrer.protocol === 'https:' && site) || (referrer.protocol === 'http:' && local)) return referrer.origin
    } catch {
      // 顶层打开或 referrer 被浏览器策略隐藏时，只提供本页 API，不建立父页通信。
    }
    return ''
  }

  const bridgeScript = () => script || document.querySelector('script[src*="8bitgo-game-sdk.js"]')

  const canvasArea = (canvas) => (Number(canvas?.width) || 0) * (Number(canvas?.height) || 0)

  const findCanvas = () => {
    if (registeredCanvas && registeredCanvas.width > 1 && registeredCanvas.height > 1) return registeredCanvas
    const selector = config.canvasSelector || bridgeScript()?.dataset?.canvasSelector
    if (selector) {
      try {
        const selected = document.querySelector(selector)
        // 调用方给了选择器就严格遵守：PvZ 的隐藏启动画布尺寸虽完整，但开始实际游玩前不能开播黑屏。
        return selected instanceof HTMLCanvasElement && selected.width > 1 && selected.height > 1 ? selected : null
      } catch {
        console.warn('[8BitGo SDK] canvasSelector 无效，改用画布自动发现')
      }
    }
    const canvases = document.querySelectorAll('canvas')
    let best = null
    let area = 0
    for (const canvas of canvases) {
      if (canvas.width > 1 && canvas.height > 1 && canvasArea(canvas) > area) {
        best = canvas
        area = canvasArea(canvas)
      }
    }
    return best
  }

  const mediaBridge = () => window.__8bitgoMediaBridge || null

  const canvasCapabilities = (canvas) => {
    const screenshot = Boolean(canvas && typeof canvas.toBlob === 'function')
    const record = Boolean(canvas && (captureStreamProvider || typeof canvas.captureStream === 'function') && typeof MediaRecorder !== 'undefined' && typeof MediaStream !== 'undefined')
    const live = Boolean(canvas && typeof createImageBitmap === 'function' && typeof requestAnimationFrame === 'function')
    return { screenshot, record, live }
  }

  const reportReady = () => {
    const canvas = findCanvas()
    if (!canvas) {
      if (state.ready) {
        state.canvas = null
        state.ready = false
        announcedCanvas = null
        announcedWidth = 0
        announcedHeight = 0
        announcedToken = ''
        if (hostToken) sendParent({ type: 'unready', token: hostToken })
        report('unready', getState())
      }
      return false
    }
    const width = Math.min(8192, Math.max(2, canvas.width))
    const height = Math.min(8192, Math.max(2, canvas.height))
    const changed = !state.ready || announcedCanvas !== canvas || announcedWidth !== width || announcedHeight !== height
    state.canvas = canvas
    state.ready = true
    announcedCanvas = canvas
    announcedWidth = width
    announcedHeight = height
    if (changed) {
      announcedToken = ''
      report('ready', getState())
    }
    if (hostToken && announcedToken !== hostToken) {
      const capabilities = canvasCapabilities(canvas)
      sendParent({ type: 'ready', token: hostToken, detail: { capabilities, width, height } })
      announcedToken = hostToken
      console.info('[8BitGo SDK] 已向播放器报告游戏能力', { width, height, live: capabilities.live })
    }
    return true
  }

  const reportPlayable = () => {
    reportReady()
    const lifecycle = window.EightBitGoBridge
    if (lifecycle && typeof lifecycle.reportPlayable === 'function') lifecycle.reportPlayable()
    else sendParent({ source: '8bitgo-runtime-bridge', version: 1, type: 'game-playable' })
    return true
  }

  const getCanvas = () => {
    const current = findCanvas()
    if (current) state.canvas = current
    return current || state.canvas
  }

  const screenshot = (options = {}) => new Promise((resolve, reject) => {
    const canvas = getCanvas()
    if (!canvas || typeof canvas.toBlob !== 'function') {
      reject(new Error('当前游戏没有可截图的画布'))
      return
    }
    const mimeType = typeof options.type === 'string' && options.type.startsWith('image/') ? options.type : 'image/png'
    const quality = Number.isFinite(options.quality) ? Math.max(0, Math.min(1, options.quality)) : undefined
    try {
      canvas.toBlob((blob) => {
        if (!blob || blob.size === 0) reject(new Error('浏览器无法读取游戏画面'))
        else if (blob.size > 24 * 1024 * 1024) reject(new Error('截图超过 24 MiB，已取消回传'))
        else resolve(blob)
      }, mimeType, quality)
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })

  const supportedMimeTypes = () => {
    if (typeof MediaRecorder === 'undefined') return []
    return [
      'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
      'video/webm;codecs=vp8,opus',
      'video/webm;codecs=vp9,opus',
      'video/mp4;codecs=avc1.42E01E',
      'video/mp4',
      'video/webm',
    ].filter((type) => {
      try { return typeof MediaRecorder.isTypeSupported === 'function' && MediaRecorder.isTypeSupported(type) } catch { return false }
    })
  }

  class CloudSaveError extends Error {
    constructor(message, { status = 0, code = 'network_error', detail = null, retryAfter = 0, currentRevision = '' } = {}) {
      super(message)
      this.name = 'CloudSaveError'
      this.status = status
      this.code = code
      this.detail = detail
      this.retryAfter = retryAfter
      this.currentRevision = currentRevision
    }
  }

  const cloudSaveApiBase = (raw) => {
    let url
    try { url = new URL(raw || OPEN_API_BASE) } catch { throw new TypeError('apiBaseUrl 必须是有效的 HTTPS 地址') }
    const host = url.hostname.toLowerCase()
    const siteHost = ['8bitgo.com', 'www.8bitgo.com', 'cn.8bitgo.com', 'tv.8bitgo.com'].includes(host)
    const localHost = ['localhost', '127.0.0.1', '[::1]'].includes(host)
    if ((!siteHost && !localHost) || (url.protocol !== 'https:' && !(localHost && url.protocol === 'http:')) || (siteHost && url.port) || url.username || url.password || url.search || url.hash) {
      throw new TypeError('云存档令牌只能发送到 8BitGo 官方 API 或本机开发服务器')
    }
    const path = url.pathname.replace(/\/+$/, '')
    if (path && path !== '/api/open/v1') throw new TypeError('apiBaseUrl 路径必须是 /api/open/v1')
    return `${url.origin}/api/open/v1`
  }

  const cloudSaveCoord = ({ runtime, slug, gameSlug, slot = 0 } = {}) => {
    const id = String(slug ?? gameSlug ?? '')
    const rt = String(runtime || '')
    const n = Number(slot)
    if (!SAVE_RUNTIMES.has(rt)) throw new TypeError('runtime 不是 8BitGo 支持的存档引擎')
    if (!id || id !== id.trim() || id.length > 160 || /[\\/\u0000-\u001f\u007f]/u.test(id)) throw new TypeError('slug 必须是 1 到 160 个字符，且不能含斜杠或控制字符')
    if (!Number.isInteger(n) || n < 0 || n > 9) throw new TypeError('slot 必须是 0 到 9 的整数')
    return { runtime: rt, slug: id, slot: n }
  }

  const cloudSaveRevision = (value, field, allowSentinel = false) => {
    const revision = String(value ?? '')
    if (allowSentinel && (revision === 'none' || revision === 'legacy')) return revision
    if (!/^[A-Za-z0-9._:-]{1,80}$/.test(revision) || revision === 'none' || revision === 'legacy') {
      throw new TypeError(`${field} 必须是 1 到 80 位字母、数字或 . _ : -`)
    }
    return revision
  }

  const newCloudSaveRevision = () => {
    if (window.crypto?.randomUUID) return window.crypto.randomUUID()
    if (window.crypto?.getRandomValues) {
      const bytes = new Uint8Array(16)
      window.crypto.getRandomValues(bytes)
      return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
    }
    throw new Error('浏览器没有可用的安全随机数，无法生成存档版本')
  }

  /**
   * 创建开放平台云存档客户端。只接受显式传入的用户级 access token，
   * 不读取父页面、localStorage 或 8BitGo 站内登录态，也不把令牌写进 URL。
   */
  const createCloudSaveClient = ({ accessToken, apiBaseUrl } = {}) => {
    const token = String(accessToken || '').trim()
    if (!token || token.length > 16_384) throw new TypeError('请传入用户授权流程签发的 accessToken')
    const base = cloudSaveApiBase(apiBaseUrl)

    const request = async (path, options = {}) => {
      let response
      try {
        response = await fetch(`${base}${path}`, {
          ...options,
          cache: 'no-store',
          credentials: 'omit',
          headers: { Authorization: `Bearer ${token}`, ...(options.headers || {}) },
        })
      } catch (error) {
        if (error?.name === 'AbortError') throw error
        throw new CloudSaveError(error?.message || '无法连接 8BitGo 云存档 API')
      }
      if (response.ok || response.status === 204) return response
      let detail = null
      try { detail = await response.json() } catch { /* 网关或代理可能没有 JSON 错误体 */ }
      const code = String(detail?.error || 'http_error')
      const message = String(detail?.error_description || detail?.error || `云存档 API 返回 HTTP ${response.status}`)
      throw new CloudSaveError(message, {
        status: response.status,
        code,
        detail,
        retryAfter: Number(response.headers.get('Retry-After') || detail?.retry_after || 0),
        currentRevision: String(response.headers.get('X-Save-Revision') || detail?.current_revision || ''),
      })
    }

    const savePath = (coordinate) => {
      const c = cloudSaveCoord(coordinate)
      const slot = `?slot=${c.slot}`
      const item = `/me/saves/${encodeURIComponent(c.runtime)}/${encodeURIComponent(c.slug)}`
      return { c, path: `${item}${slot}`, metaPath: `${item}/meta${slot}` }
    }

    return Object.freeze({
      /** 元信息列表；不下载存档内容。 */
      async list({ signal } = {}) {
        const response = await request('/me/saves', { signal })
        return response.json()
      },
      /** 用户总容量与当前应用的每日写入额度。 */
      async usage({ signal } = {}) {
        const response = await request('/me/saves/usage', { signal })
        return response.json()
      },
      /** 读取一份存档的版本、大小与时间；没有存档时返回 null。 */
      async getMetadata(coordinate, { signal } = {}) {
        const { metaPath } = savePath(coordinate)
        const response = await request(metaPath, { signal })
        return response.status === 204 ? null : response.json()
      },
      /** 下载二进制内容，返回 { data: ArrayBuffer, revision, parentRevision, updatedAt }。 */
      async get(coordinate, { signal } = {}) {
        const { path } = savePath(coordinate)
        const response = await request(path, { signal })
        return {
          data: await response.arrayBuffer(),
          revision: response.headers.get('X-Save-Revision') || 'legacy',
          parentRevision: response.headers.get('X-Save-Parent-Revision') || null,
          updatedAt: Number(response.headers.get('X-Save-Updated-At') || 0) || null,
        }
      },
      /**
       * 条件写入。首次创建 parentRevision 传 `none`；更新传最近读到的 revision。
       * 返回新 revision；409 时 CloudSaveError.currentRevision 给出服务端当前版本。
       */
      async put(coordinate, { data, parentRevision, revision = newCloudSaveRevision(), signal } = {}) {
        const { path } = savePath(coordinate)
        const parent = cloudSaveRevision(parentRevision, 'parentRevision', true)
        const next = cloudSaveRevision(revision, 'revision')
        const validBody = data instanceof Blob || data instanceof ArrayBuffer || ArrayBuffer.isView(data)
        if (!validBody) throw new TypeError('data 必须是 Blob、ArrayBuffer 或 TypedArray')
        const size = data instanceof Blob ? data.size : data.byteLength
        if (!size) throw new TypeError('云存档内容不能为空')
        const response = await request(path, {
          method: 'PUT',
          signal,
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Save-Revision': next,
            'X-Save-Parent-Revision': parent,
          },
          body: data,
        })
        return { ...await response.json(), rateLimit: {
          limit: Number(response.headers.get('X-RateLimit-Limit') || 0),
          remaining: Number(response.headers.get('X-RateLimit-Remaining') || 0),
          resetAt: Number(response.headers.get('X-RateLimit-Reset') || 0),
        } }
      },
      /** 删除时必须传当前版本，避免陈旧页面删除其它设备的新进度。 */
      async delete(coordinate, { revision, signal } = {}) {
        const { path } = savePath(coordinate)
        const expected = cloudSaveRevision(revision, 'revision', true)
        if (expected === 'none') throw new TypeError('没有存档时无需调用 delete')
        const response = await request(path, { method: 'DELETE', signal, headers: { 'X-Save-Delete-Revision': expected } })
        return { ...await response.json(), rateLimit: {
          limit: Number(response.headers.get('X-RateLimit-Limit') || 0),
          remaining: Number(response.headers.get('X-RateLimit-Remaining') || 0),
          resetAt: Number(response.headers.get('X-RateLimit-Reset') || 0),
        } }
      },
    })
  }

  /**
   * 创建 8BitGo 账号登录客户端。嵌入本站播放器时由父页打开第一方授权页；独立运行时用标准弹窗。
   * 两种路径都只返回授权码 + PKCE，由调用方的服务器兑换授权码，
   * 这样机密客户端的 AppKey 不会进入浏览器，也不读取站内 Cookie 或申请云存档权限。
   */
  const createLoginClient = ({ clientId, redirectUri } = {}) => {
    const appId = String(clientId || '').trim()
    const callback = String(redirectUri || '').trim()
    if (!appId) throw new TypeError('请传入开放平台 AppID')
    let callbackUrl
    try { callbackUrl = new URL(callback) } catch { throw new TypeError('redirectUri 必须是有效的 HTTPS 地址') }
    const localCallback = ['localhost', '127.0.0.1', '[::1]'].includes(callbackUrl.hostname)
    if (callbackUrl.protocol !== 'https:' && !(localCallback && callbackUrl.protocol === 'http:')) {
      throw new TypeError('redirectUri 必须使用 HTTPS')
    }
    if (callbackUrl.username || callbackUrl.password || callbackUrl.hash || callbackUrl.search) {
      throw new TypeError('redirectUri 不得包含账号、密码、查询参数或片段')
    }
    if (callbackUrl.origin !== window.location.origin) {
      throw new TypeError('redirectUri 必须与游戏页面同源，才能安全接收登录回调')
    }

    const randomBase64Url = (size = 32) => {
      const bytes = new Uint8Array(size)
      if (!window.crypto?.getRandomValues) throw new Error('当前浏览器无法生成安全随机数')
      window.crypto.getRandomValues(bytes)
      let binary = ''
      for (const byte of bytes) binary += String.fromCharCode(byte)
      return window.btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
    }

    const sha256Base64Url = async (value) => {
      if (!window.crypto?.subtle) throw new Error('当前浏览器不支持安全的 PKCE 登录')
      const digest = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
      let binary = ''
      for (const byte of new Uint8Array(digest)) binary += String.fromCharCode(byte)
      return window.btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
    }

    const waitForHost = async () => {
      if (!parentOrigin || window.parent === window) return false
      for (let attempt = 0; attempt < 30 && (!hostToken || !parentOAuthBridgeEnabled); attempt += 1) {
        await new Promise((resolve) => window.setTimeout(resolve, 50))
      }
      return Boolean(hostToken && parentOAuthBridgeEnabled)
    }

    const trySilentLogin = async () => {
      // 只有播放器明确启用并完成 origin 校验的第一方桥，才能借用站内登录态。
      if (!await waitForHost()) return null
      const state = randomBase64Url()
      const verifier = randomBase64Url(48)
      const codeChallenge = await sha256Base64Url(verifier)
      const requestId = ++oauthRequestId

      return new Promise((resolve) => {
        let settled = false
        let deadline = 0
        let cleanup = () => {}
        const finish = (result) => {
          if (settled) return
          settled = true
          if (deadline) window.clearTimeout(deadline)
          window.removeEventListener('message', onMessage)
          activeSilentLoginCleanups.delete(cleanup)
          resolve(result)
        }
        const onMessage = (event) => {
          if (event.source !== window.parent || event.origin !== parentOrigin) return
          const message = event.data
          if (!message || message.source !== '8bitgo-host' || message.version !== VERSION ||
            message.type !== 'silent-login-response' || message.token !== hostToken || message.requestId !== requestId) return
          // 错误 state 不得结束本次请求；只接收匹配的 PKCE challenge 对应授权码。
          if (message.state !== state) return
          if (!message.ok || typeof message.code !== 'string' || message.code.length < 16 || message.code.length > 512) {
            return finish(null)
          }
          finish({ code: message.code, codeVerifier: verifier, state })
        }
        cleanup = () => finish(null)
        activeSilentLoginCleanups.add(cleanup)
        window.addEventListener('message', onMessage)
        deadline = window.setTimeout(() => finish(null), 16_000)
        const sent = sendParent({
          type: 'silent-login-request',
          token: hostToken,
          requestId,
          clientId: appId,
          redirectUri: callback,
          responseType: 'code',
          scope: 'profile',
          state,
          codeChallenge,
          codeChallengeMethod: 'S256',
        })
        if (!sent) finish(null)
      })
    }

    return Object.freeze({
      /**
       * 在本站嵌入且用户已同意 profile 权限时静默取得一次性授权码；用户令牌只留在本站。
       * 独立打开、未登录或首次同意时返回 null，调用方再显示明确的手动登录入口。
       */
      trySilentLogin,
      async login() {
        if (window.location.protocol !== 'https:' && !localCallback) throw new Error('8BitGo 账号登录需要 HTTPS 游戏页面')
        const state = randomBase64Url()
        const verifier = randomBase64Url(48)
        if (parentOAuthBridgeEnabled && hostToken) {
          const codeChallenge = await sha256Base64Url(verifier)
          const requestId = ++oauthRequestId
          return new Promise((resolve, reject) => {
            const timer = window.setTimeout(() => {
              pendingOAuthLogins.delete(requestId)
              reject(new Error('8BitGo 登录超时，请重试'))
            }, 15 * 60 * 1000)
            pendingOAuthLogins.set(requestId, { state, verifier, resolve, reject, timer })
            if (!sendParent({
              type: 'oauth-login-start',
              token: hostToken,
              requestId,
              clientId: appId,
              redirectUri: callback,
              state,
              codeChallenge,
            })) {
              window.clearTimeout(timer)
              pendingOAuthLogins.delete(requestId)
              reject(new Error('无法连接 8BitGo 授权窗口，请刷新游戏后重试'))
            }
          })
        }
        // 独立打开游戏时保留标准 OAuth 弹窗流程；嵌入 8BitGo 播放器时优先用站内授权桥。
        const popup = window.open('about:blank', `8bitgo-login-${Date.now()}`, 'popup,width=520,height=720,resizable=yes,scrollbars=yes')
        if (!popup) throw new Error('登录窗口被浏览器拦截，请允许此站点打开弹窗后重试')
        // Chromium 会把第三方 iframe 与顶层弹窗分到不同存储分区；保留窗口引用，
        // 授权页用精确来源 postMessage 回传一次性 code，BroadcastChannel 仅作旧回调兼容。
        let channel = null
        try {
          if (typeof BroadcastChannel === 'function') channel = new BroadcastChannel(`8bitgo-oauth-${state}`)
        } catch {
          // BroadcastChannel 只作为兼容旧回调页的备用通道，主通道是 opener 的定向消息。
        }

        return new Promise((resolve, reject) => {
          let settled = false
          let poll = 0
          let deadline = 0
          let closeGrace = 0
          let onWindowMessage = null
          const finish = (error, value) => {
            if (settled) return
            settled = true
            if (poll) window.clearInterval(poll)
            if (deadline) window.clearTimeout(deadline)
            if (closeGrace) window.clearTimeout(closeGrace)
            channel?.removeEventListener('message', onMessage)
            channel?.close()
            if (onWindowMessage) window.removeEventListener('message', onWindowMessage)
            try { if (!popup.closed) popup.close() } catch { /* 窗口可能已由浏览器关闭 */ }
            if (error) reject(error)
            else resolve(value)
          }
          const onMessage = (event) => {
            const message = event.data
            if (!message || message.source !== '8bitgo-oauth-callback' || message.state !== state) return
            if (message.error) return finish(new Error(String(message.error_description || message.error || '8BitGo 登录未完成').slice(0, 240)))
            if (typeof message.code !== 'string' || message.code.length < 16 || message.code.length > 512) {
              return finish(new Error('8BitGo 返回的授权码无效'))
            }
            finish(null, { code: message.code, codeVerifier: verifier, state })
          }
          onWindowMessage = (event) => {
            // 首选授权页在 8BitGo 源站回传；如果浏览器切断 opener，则同源回调页会接手回传。
            if (event.source !== popup || (event.origin !== OPEN_SITE_ORIGIN && event.origin !== callbackUrl.origin)) return
            onMessage(event)
          }

          channel?.addEventListener('message', onMessage)
          window.addEventListener('message', onWindowMessage)
          poll = window.setInterval(() => {
            if (!popup.closed || closeGrace) return
            // 回调页会先向 BroadcastChannel 发消息，再关闭弹窗；浏览器可能先让父页观察到关闭状态。
            // 留出短暂窗口让跨进程的消息任务送达，避免把成功回调误判成用户关闭。
            window.clearInterval(poll)
            poll = 0
            closeGrace = window.setTimeout(() => finish(new Error('8BitGo 登录窗口已关闭')), 2000)
          }, 300)
          // 登录授权需要用户阅读权限说明；弹窗等待窗口拉长，避免确认页尚未操作就让游戏端提前超时。
          deadline = window.setTimeout(() => finish(new Error('8BitGo 登录超时，请重试')), 15 * 60 * 1000)
          sha256Base64Url(verifier).then((challenge) => {
            const authorize = new URL('https://8bitgo.com/open/authorize')
            authorize.searchParams.set('client_id', appId)
            authorize.searchParams.set('redirect_uri', callback)
            authorize.searchParams.set('response_type', 'code')
            authorize.searchParams.set('scope', 'profile')
            authorize.searchParams.set('state', state)
            authorize.searchParams.set('code_challenge', challenge)
            authorize.searchParams.set('code_challenge_method', 'S256')
            popup.location.replace(authorize.toString())
          }).catch((error) => finish(error instanceof Error ? error : new Error(String(error))))
        })
      },
    })
  }

  const startRecording = (options = {}) => {
    if (recording) return Promise.resolve(false)
    lastRecordingBlob = null
    const canvas = getCanvas()
    if (!canvas || (!captureStreamProvider && typeof canvas.captureStream !== 'function') || typeof MediaRecorder === 'undefined') {
      return Promise.reject(new Error('当前浏览器不支持网页游戏录制'))
    }
    let videoStream
    let media = null
    let audioDestination = null
    let mixedStream = null
    const ownsVideoStream = typeof captureStreamProvider !== 'function'
    const ownedTracks = []
    try {
      const fps = Math.max(10, Math.min(60, Number(options.fps) || Number(config.captureFps) || 30))
      videoStream = typeof captureStreamProvider === 'function'
        ? captureStreamProvider(canvas, fps)
        : canvas.captureStream(fps)
      if (!videoStream || typeof videoStream.getVideoTracks !== 'function' || !videoStream.getVideoTracks().some((track) => track.readyState !== 'ended')) {
        throw new Error('游戏画布没有可录制的视频轨')
      }

      media = mediaBridge()?.captureSources?.()
      const sourceTracks = videoStream.getTracks()
      let tracks = sourceTracks.filter((track) => track.readyState !== 'ended')
      if (!ownsVideoStream) {
        tracks = tracks.map((track) => {
          if (typeof track.clone !== 'function') return track
          const clone = track.clone()
          ownedTracks.push(clone)
          return clone
        })
      } else {
        ownedTracks.push(...tracks)
      }
      if (!tracks.some((track) => track.kind === 'video')) throw new Error('游戏画面采集轨道已结束，请重新开始录制')
      if (!tracks.some((track) => track.kind === 'audio') && media?.audioNode && media?.audioContext?.createMediaStreamDestination) {
        let candidate = null
        try {
          candidate = media.audioContext.createMediaStreamDestination()
          media.audioNode.connect(candidate)
          audioDestination = candidate
          const audioTracks = candidate.stream.getAudioTracks()
          tracks = [...tracks, ...audioTracks]
          ownedTracks.push(...audioTracks)
        } catch {
          for (const track of candidate?.stream?.getTracks?.() || []) {
            try { track.stop() } catch { /* 音频支路初始化失败时继续录画面 */ }
          }
          if (candidate) {
            try { media.audioNode.disconnect(candidate) } catch { /* connect 失败时也断开可能已建立的边 */ }
            try { candidate.disconnect?.() } catch { /* 释放部分初始化的目的地 */ }
          }
          audioDestination = null
        }
      }
      mixedStream = new MediaStream(tracks)

      let recorderInstance = null
      const candidates = [...supportedMimeTypes(), undefined]
      for (const mimeType of candidates) {
        let candidate
        try {
          candidate = new MediaRecorder(mixedStream, mimeType ? { mimeType, videoBitsPerSecond: 2_500_000 } : undefined)
        } catch {
          // 部分浏览器的 MIME 探测结果和实际构造结果不一致，继续试下一种格式。
          continue
        }
        try {
          // Safari / 系统编码器可能在构造成功后才拒绝 start；继续试 WebM，别把误报变成整项功能不可用。
          // 不传 timeslice，避免短间隔 MP4 分段在部分编码器上拼出损坏时间轴。
          candidate.start()
          if (candidate.state !== 'recording') throw new Error('录制器没有进入 recording 状态')
          recorderInstance = candidate
          break
        } catch {
          if (candidate.state !== 'inactive') {
            try { candidate.stop() } catch { /* 部分启动后的轨道会在外层清理时停止 */ }
            break
          }
        }
      }
      if (!recorderInstance) throw new Error('浏览器无法创建录制器')

      const chunks = []
      const startedAt = performance.now()
      let hardStop = 0
      let recordedBytes = 0
      let exceededLimit = false
      let cleaned = false
      let outputMimeType = recorderInstance.mimeType || ''
      let resolveStop
      let rejectStop
      const stopped = new Promise((resolve, reject) => { resolveStop = resolve; rejectStop = reject })
      // 录制可能先于父页点停止就遇到编码器错误；预先挂拒绝处理，避免留下未处理 Promise。
      stopped.catch(() => {})
      const cleanup = () => {
        if (cleaned) return
        cleaned = true
        window.clearTimeout(hardStop)
        if (audioDestination && media?.audioNode) {
          try { media.audioNode.disconnect(audioDestination) } catch { /* 游戏引擎已先行断开 */ }
        }
        try { audioDestination?.disconnect?.() } catch { /* 释放音频目的地持有的内部资源 */ }
        for (const track of ownedTracks) {
          try { track.stop() } catch { /* 浏览器已结束该轨 */ }
        }
        recorderInstance.ondataavailable = null
        recorderInstance.onerror = null
        recorderInstance.onstop = null
        state.recording = false
        recording = null
      }
      recorderInstance.ondataavailable = (event) => {
        const size = Number(event.data?.size) || 0
        if (!size || exceededLimit) return
        if (typeof event.data.type === 'string' && event.data.type.startsWith('video/')) {
          outputMimeType = event.data.type
        }
        if (recordedBytes + size > 96 * 1024 * 1024) {
          exceededLimit = true
          chunks.length = 0
          report('error', new Error('录像超过 96 MiB，已取消回传'))
          if (recorderInstance.state !== 'inactive') stopActiveRecording()
          return
        }
        recordedBytes += size
        chunks.push(event.data)
      }
      recorderInstance.onerror = (event) => {
        chunks.length = 0
        lastRecordingBlob = null
        cleanup()
        const error = event.error || new Error('游戏录制失败')
        rejectStop(error)
        sendParent({ type: 'recording-error', token: hostToken, error: String(error?.message || error).slice(0, 160) })
        report('error', error)
      }
      recorderInstance.onstop = () => {
        let blob = null
        try {
          if (!exceededLimit) blob = new Blob(chunks, { type: outputMimeType || 'video/webm' })
        } catch (error) {
          cleanup()
          const failure = error instanceof Error ? error : new Error(String(error))
          rejectStop(failure)
          sendParent({ type: 'recording-error', token: hostToken, error: String(failure.message).slice(0, 160) })
          report('error', error)
          return
        }
        lastRecordingBlob = blob?.size > 0 ? blob : null
        cleanup()
        resolveStop(lastRecordingBlob)
        sendParent({ type: 'recording-ended', token: hostToken })
        report('recording-stopped', { durationMs: Math.max(0, performance.now() - startedAt), blob })
      }
      const maxMs = Math.max(1_000, Math.min(MAX_RECORD_MS, Number(options.maxMs) || MAX_RECORD_MS))
      hardStop = window.setTimeout(() => stopActiveRecording(), maxMs)
      recording = { recorder: recorderInstance, stopped, reject: rejectStop, cleanup, getBlob: () => null }
      state.recording = true
      report('recording-started', { startedAt })
      return Promise.resolve(true)
    } catch (error) {
      if (audioDestination && media?.audioNode) {
        try { media.audioNode.disconnect(audioDestination) } catch { /* ignore */ }
      }
      try { audioDestination?.disconnect?.() } catch { /* 释放部分初始化的音频目的地 */ }
      for (const track of ownedTracks.length ? ownedTracks : ownsVideoStream ? videoStream?.getTracks?.() || [] : []) {
        try { track.stop() } catch { /* ignore */ }
      }
      return Promise.reject(error instanceof Error ? error : new Error(String(error)))
    }
  }

  const stopRecording = () => {
    const active = recording
    if (!active) {
      const blob = lastRecordingBlob
      lastRecordingBlob = null
      return Promise.resolve(blob)
    }
    return stopActiveRecording().then((blob) => {
      if (lastRecordingBlob === blob) lastRecordingBlob = null
      return blob
    })
  }

  const stopActiveRecording = () => {
    const active = recording
    if (!active) return Promise.resolve(null)
    if (active.recorder.state !== 'inactive') {
      try {
        active.recorder.stop()
      } catch (error) {
        active.cleanup()
        const failure = error instanceof Error ? error : new Error(String(error))
        active.reject(failure)
        sendParent({ type: 'recording-error', token: hostToken, error: String(failure.message).slice(0, 160) })
      }
    }
    return active.stopped
  }

  const releaseLiveAudio = (active) => {
    if (active.audioNode && active.audioDestination) {
      try { active.audioNode.disconnect(active.audioDestination) } catch { /* 游戏音频图已先行释放 */ }
    }
    if (!active.audioTransferred) {
      try { active.audioTrack?.stop() } catch { /* 浏览器已结束这条轨 */ }
    }
    try { active.audioDestination?.disconnect?.() } catch { /* destination 已释放 */ }
    active.audioNode = null
    active.audioDestination = null
    active.audioTrack = null
  }

  const attachLiveAudio = (active) => {
    try {
      const media = mediaBridge()?.captureSources?.()
      if (!media?.audioNode || !media?.audioContext || media.audioContext.state === 'closed' || typeof media.audioContext.createMediaStreamDestination !== 'function') return
      const destination = media.audioContext.createMediaStreamDestination()
      media.audioNode.connect(destination)
      const track = destination.stream?.getAudioTracks?.().find((item) => item.readyState !== 'ended')
      if (!track) {
        media.audioNode.disconnect(destination)
        destination.disconnect?.()
        return
      }
      active.audioNode = media.audioNode
      active.audioDestination = destination
      active.audioTrack = track
    } catch {
      // 某些游戏没有 WebAudio 或浏览器禁止旁路；直播画面仍可单独工作。
    }
  }

  const stopLiveCapture = (sessionId) => {
    const active = liveCapture
    if (!active || (sessionId && active.sessionId !== sessionId)) return false
    liveCapture = null
    active.cancelled = true
    if (active.raf) cancelAnimationFrame(active.raf)
    if (active.ackTimer) window.clearTimeout(active.ackTimer)
    active.ackTimer = 0
    active.awaitingFrame = 0
    releaseLiveAudio(active)
    state.streaming = false
    if (!active.settled) {
      active.settled = true
      active.resolve(false)
    }
    report('live-stopped', { sessionId: active.sessionId })
    return true
  }

  /**
   * 跨域 iframe 的 Canvas 不能交给父页 captureStream；按需把 ImageBitmap 转移给播放器，
   * 由播放器自己的小画布接入既有直播管线。播放器确认已消费上一帧后才取下一帧，避免主线程繁忙时
   * postMessage 队列囤积 ImageBitmap、把浏览器内存随直播时长持续吃满。
   */
  const startLiveCapture = (options = {}) => {
    const canvas = getCanvas()
    const sessionId = typeof options.sessionId === 'string' ? options.sessionId : ''
    if (!sessionId || !canvas || typeof createImageBitmap !== 'function' || typeof requestAnimationFrame !== 'function') return Promise.resolve(false)
    if (liveCapture) return Promise.resolve(liveCapture.sessionId === sessionId && state.streaming)
    const width = Number(canvas.width) || 0
    const height = Number(canvas.height) || 0
    if (width < 16 || height < 16 || width > 8192 || height > 8192 || width * height > 16_777_216) return Promise.resolve(false)

    const fps = Math.max(10, Math.min(30, Number(options.fps) || 30))
    const active = {
      sessionId, fps, raf: 0, lastFrameAt: 0, frameId: 0, busy: false, cancelled: false, settled: false, resolve: null,
      audioNode: null, audioDestination: null, audioTrack: null, audioTransferred: false,
      awaitingFrame: 0, ackTimer: 0, tick: null,
    }
    attachLiveAudio(active)
    liveCapture = active
    return new Promise((resolve) => {
      active.resolve = resolve
      const tick = async (now) => {
        active.raf = 0
        if (liveCapture !== active || active.cancelled) return
        if (!active.busy && now - active.lastFrameAt >= 1000 / active.fps) {
          active.busy = true
          active.lastFrameAt = now
          let bitmap = null
          try {
            const current = getCanvas()
            const frameWidth = Number(current?.width) || 0
            const frameHeight = Number(current?.height) || 0
            if (!current || frameWidth < 16 || frameHeight < 16 || frameWidth > 8192 || frameHeight > 8192 || frameWidth * frameHeight > 16_777_216) {
              throw new Error('游戏画布尺寸不可直播')
            }
            bitmap = await createImageBitmap(current)
            if (liveCapture !== active || active.cancelled) {
              bitmap.close?.()
              return
            }
            const frameId = ++active.frameId
            const frame = { type: 'live-frame', token: hostToken, sessionId, frameId, bitmap }
            let sent = false
            if (active.audioTrack && !active.audioTransferred) {
              sent = sendParent({ ...frame, audioTrack: active.audioTrack }, [bitmap, active.audioTrack])
              if (sent) active.audioTransferred = true
              else {
                // MediaStreamTrack 的跨页转移不是所有浏览器都支持；转移失败后退回纯画面帧。
                releaseLiveAudio(active)
                sent = sendParent(frame, [bitmap])
              }
            } else {
              sent = sendParent(frame, [bitmap])
            }
            if (!sent) throw new Error('游戏画面无法发送给播放器')
            bitmap = null
            active.awaitingFrame = frameId
            active.ackTimer = window.setTimeout(() => {
              if (liveCapture !== active || active.awaitingFrame !== frameId) return
              stopLiveCapture(sessionId)
              report('error', new Error('播放器没有及时确认直播画面，已停止跨域采集'))
            }, 2_000)
            state.streaming = true
            if (!active.settled) {
              active.settled = true
              active.resolve(true)
              report('live-started', { sessionId, fps })
            }
          } catch (error) {
            bitmap?.close?.()
            stopLiveCapture(sessionId)
            report('error', error)
          } finally {
            // 成功发送后保持 busy，直到父页明确确认画布已消费该帧；异常路径可立即释放重试状态。
            if (!active.awaitingFrame) {
              active.busy = false
              if (liveCapture === active && !active.cancelled && !active.raf) active.raf = requestAnimationFrame(tick)
            }
          }
        }
      }
      active.tick = tick
      active.raf = requestAnimationFrame(tick)
    })
  }

  const getState = () => ({ ...state })
  const api = {
    source: SOURCE,
    version: VERSION,
    init: () => Promise.resolve(api),
    getState,
    on(name, callback) {
      if (typeof callback !== 'function') return () => {}
      const set = listeners.get(name) || new Set()
      set.add(callback)
      listeners.set(name, set)
      if (name === 'ready' && state.ready) {
        try { callback(getState()) } catch (error) { console.error('[8BitGo SDK] 事件处理失败', error) }
      }
      return () => set.delete(callback)
    },
    off(name, callback) { listeners.get(name)?.delete(callback) },
    registerCanvas(canvas) {
      if (!canvas || String(canvas.tagName).toLowerCase() !== 'canvas' || (typeof canvas.toBlob !== 'function' && typeof canvas.captureStream !== 'function')) return false
      registeredCanvas = canvas
      state.canvas = canvas
      reportReady()
      return true
    },
    registerCaptureStream(provider) {
      if (typeof provider !== 'function') return false
      captureStreamProvider = provider
      return true
    },
    setReady(detail) {
      if (detail && typeof detail === 'string') state.error = detail.slice(0, 160)
      return reportPlayable()
    },
    setInputHandler(handler) {
      if (typeof handler !== 'function') return false
      api.inputHandler = handler
      return true
    },
    reportFirstFrame() {
      const bridge = window.EightBitGoBridge
      if (bridge?.reportFirstFrame) bridge.reportFirstFrame()
      else sendParent({ source: '8bitgo-runtime-bridge', version: 1, type: 'first-frame' })
    },
    reportPlayable,
    reportFailure(message) {
      const bridge = window.EightBitGoBridge
      if (bridge?.reportFailure) bridge.reportFailure(message)
      else sendParent({ source: '8bitgo-runtime-bridge', version: 1, type: 'failed', detail: String(message || '').slice(0, 160) })
    },
    captureScreenshot: screenshot,
    CloudSaveError,
    createCloudSaveClient,
    createLoginClient,
    startRecording,
    stopRecording,
    startLiveCapture,
    stopLiveCapture: () => stopLiveCapture(),
  }

  const respond = (id, operation, ok, result) => sendParent({ type: 'response', token: hostToken, requestId: id, operation, ok, result })
  const onHostMessage = (event) => {
    if (event.source !== window.parent || event.origin !== parentOrigin) return
    const message = event.data
    if (!message || message.source !== '8bitgo-host' || message.version !== VERSION) return
    if (message.type === 'init' && typeof message.token === 'string' && message.token.length > 0 && message.token.length <= 128) {
      hostToken = message.token
      parentOAuthBridgeEnabled = message.oauthBridge === true
      console.info('[8BitGo SDK] 已收到播放器握手')
      if (state.ready) reportReady()
      return
    }
    if (!hostToken || message.token !== hostToken) return
    if (message.type === 'live-frame-ack') {
      const active = liveCapture
      if (!active || message.sessionId !== active.sessionId || !Number.isInteger(message.frameId) || message.frameId !== active.awaitingFrame) return
      if (active.ackTimer) window.clearTimeout(active.ackTimer)
      active.ackTimer = 0
      active.awaitingFrame = 0
      active.busy = false
      if (!active.cancelled && !active.raf) active.raf = requestAnimationFrame(active.tick)
      return
    }
    if (!Number.isInteger(message.requestId)) return
    const id = message.requestId
    if (message.type === 'oauth-login-result') {
      const pending = pendingOAuthLogins.get(id)
      if (!pending || message.state !== pending.state) return
      pendingOAuthLogins.delete(id)
      window.clearTimeout(pending.timer)
      if (message.error) {
        pending.reject(new Error(String(message.errorDescription || message.error || '8BitGo 登录未完成').slice(0, 240)))
      } else if (typeof message.code !== 'string' || message.code.length < 16 || message.code.length > 512) {
        pending.reject(new Error('8BitGo 返回的授权码无效'))
      } else {
        pending.resolve({ code: message.code, codeVerifier: pending.verifier, state: pending.state })
      }
    } else if (message.type === 'request-screenshot') {
      screenshot(message.options).then((blob) => respond(id, 'screenshot', true, blob), (error) => respond(id, 'screenshot', false, String(error?.message || error)))
    } else if (message.type === 'record-start') {
      startRecording(message.options).then((ok) => respond(id, 'record-start', true, ok), (error) => respond(id, 'record-start', false, String(error?.message || error)))
    } else if (message.type === 'record-stop') {
      stopRecording().then((blob) => respond(id, 'record-stop', true, blob), (error) => respond(id, 'record-stop', false, String(error?.message || error)))
    } else if (message.type === 'live-start') {
      startLiveCapture(message.options).then((ok) => respond(id, 'live-start', true, ok), (error) => respond(id, 'live-start', false, String(error?.message || error)))
    } else if (message.type === 'live-stop') {
      const stopped = stopLiveCapture(typeof message.options?.sessionId === 'string' ? message.options.sessionId : '')
      respond(id, 'live-stop', true, stopped)
    }
  }

  parentOrigin = allowedParentOrigin()
  window.addEventListener('message', onHostMessage)
  sendParent({ type: 'hello' })
  window.EightBitGoGameSDK = api
  window.__8bitgoGameSdkDestroy = () => {
    void stopRecording()
    stopLiveCapture()
    for (const cleanup of Array.from(activeSilentLoginCleanups)) cleanup()
    for (const pending of pendingOAuthLogins.values()) {
      window.clearTimeout(pending.timer)
      pending.reject(new Error('游戏页面已关闭'))
    }
    pendingOAuthLogins.clear()
    observer?.disconnect()
    observer = null
    window.removeEventListener('message', onHostMessage)
  }

  const scan = () => {
    if (state.ready && announcedCanvas && document.documentElement?.contains?.(announcedCanvas) &&
      announcedWidth === Math.min(8192, Math.max(2, announcedCanvas.width)) &&
      announcedHeight === Math.min(8192, Math.max(2, announcedCanvas.height))) return
    reportReady()
  }
  if (typeof MutationObserver === 'function' && document.documentElement) {
    observer = new MutationObserver(scan)
    observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['width', 'height', 'class'] })
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', scan, { once: true })
  else scan()
})()
