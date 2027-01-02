/**
 * Minecraft（EaglercraftX 1.8）Pages 入口的加载器，由 scripts/build-web-game-pages.mjs 打进 Pages 包。
 *
 * 2027-01-02「一直卡 99%」：classes.js（24MB，压缩后 4.3MB）以前是同步 <script>，走 download.8bitgo.com，
 * 大陆 40 秒只下得完四分之一；没下完之前 iframe 不 load，播放器按时间走的进度条就停在 99%。旧兜底是给同一个
 * <script> 换 src —— 浏览器对已经开始取的脚本不会再取第二次，所以从来没生效过。
 * 现在：两个大文件都用 fetch 下载，慢了 / 断了就另开一条线路从头下（压缩传输没法按字节续接），先完且 SHA-256
 * 对得上的那份生效；进度按真实字节画在本页上，并报给主站的启动看门狗。
 */
(function () {
  'use strict'

  var script = document.currentScript
  var config = JSON.parse(script.getAttribute('data-config'))

  /** 线路不看版本差异：内容都用 SHA-256 核对，镜像没同步到新版本时自动落到 Pages 自己那份 */
  var ROUTES = {
    cn: 'https://cn-assets.8bitgo.com/web/Minecraft/eaglercraft/',
    pages: new URL('.', window.location.href).href,
    download: 'https://download.8bitgo.com/web/Minecraft/eaglercraft/',
  }
  var HEADERS_MS = 4000 // 这么久没有响应头就并行再开一条
  var JUDGE_MS = 5000 // 下载满这么久才按速度判断
  var SLOW_REMAINING_MS = 12000 // 按当前速度还要这么久以上才值得再开一条
  var RELAUNCH_MS = 3000 // 两次另开线路至少隔这么久
  var STALL_MS = 20000 // 这么久没有新字节就放弃这条
  var ROUNDS = 3

  var TEXT = {
    en: ['Downloading game', 'Starting game…', 'Download failed. Check your connection and try again.', 'Retry'],
    'zh-Hans': ['正在下载游戏', '正在启动游戏…', '下载失败，请检查网络后重试。', '重试'],
    'zh-Hant': ['正在下載遊戲', '正在啟動遊戲…', '下載失敗，請檢查網路後重試。', '重試'],
    ja: ['ゲームをダウンロード中', 'ゲームを起動しています…', 'ダウンロードに失敗しました。接続を確認して再試行してください。', '再試行'],
    de: ['Spiel wird heruntergeladen', 'Spiel wird gestartet…', 'Download fehlgeschlagen. Prüfe deine Verbindung und versuche es erneut.', 'Erneut versuchen'],
    es: ['Descargando el juego', 'Iniciando el juego…', 'Error de descarga. Comprueba tu conexión e inténtalo de nuevo.', 'Reintentar'],
    fr: ['Téléchargement du jeu', 'Démarrage du jeu…', 'Échec du téléchargement. Vérifiez votre connexion et réessayez.', 'Réessayer'],
    it: ['Download del gioco', 'Avvio del gioco…', 'Download non riuscito. Controlla la connessione e riprova.', 'Riprova'],
  }

  function language() {
    var tag = String(navigator.language || 'en').toLowerCase()
    if (tag.indexOf('zh') === 0) return /hant|tw|hk|mo/.test(tag) ? 'zh-Hant' : 'zh-Hans'
    return TEXT[tag.slice(0, 2)] ? tag.slice(0, 2) : 'en'
  }

  function inMainlandChina() {
    try {
      return /^(Asia\/(Shanghai|Urumqi|Chongqing|Harbin|Kashgar)|PRC)$/.test(Intl.DateTimeFormat().resolvedOptions().timeZone)
    } catch (_) { return false }
  }

  // 只决定先试哪条；判断错了，慢线路规则也会把另一条拉起来
  var order = inMainlandChina() ? ['cn', 'pages', 'download'] : ['pages', 'cn', 'download']
  var text = TEXT[language()]
  var ui = null

  function bridge() { return window.EightBitGoBridge }

  function buildUi() {
    var root = document.createElement('div')
    root.id = '8bg-loader'
    root.style.cssText = 'position:fixed;inset:0;z-index:2147483000;display:flex;flex-direction:column;align-items:center;' +
      'justify-content:center;gap:14px;padding:24px;box-sizing:border-box;background:#0d0d12;color:#e8e8ee;text-align:center;' +
      'font:15px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif'
    var label = document.createElement('div')
    label.setAttribute('role', 'status')
    var track = document.createElement('div')
    track.style.cssText = 'width:min(320px,80%);height:8px;border-radius:4px;overflow:hidden;background:#2a2a33'
    var bar = document.createElement('div')
    bar.style.cssText = 'width:0;height:100%;border-radius:4px;background:#4ea1ff'
    track.appendChild(bar)
    var detail = document.createElement('div')
    detail.style.cssText = 'font-size:13px;opacity:.75;font-variant-numeric:tabular-nums'
    var retry = document.createElement('button')
    retry.type = 'button'
    retry.textContent = text[3]
    retry.hidden = true
    retry.style.cssText = 'padding:8px 20px;border:0;border-radius:8px;background:#4ea1ff;color:#08131f;font:inherit;cursor:pointer'
    retry.addEventListener('click', function () { window.location.reload() })
    root.appendChild(label)
    root.appendChild(track)
    root.appendChild(detail)
    root.appendChild(retry)
    document.body.appendChild(root)
    ui = { root: root, label: label, track: track, bar: bar, detail: detail, retry: retry }
  }

  var shown = 0
  function paint() {
    var done = 0
    var total = 0
    config.files.forEach(function (file) {
      total += file.transfer
      done += file.transfer * (file.ratio || 0)
    })
    // 换线路是从头下，取各线路里最靠前的那条，进度条不倒退
    shown = Math.max(shown, done / total)
    ui.label.textContent = text[0] + ' ' + Math.floor(shown * 100) + '%'
    ui.bar.style.width = (shown * 100).toFixed(1) + '%'
    ui.detail.textContent = (shown * total / 1048576).toFixed(1) + ' / ' + (total / 1048576).toFixed(1) + ' MB'
  }

  function hex(buffer) {
    return Array.prototype.map.call(new Uint8Array(buffer), function (byte) { return ('0' + byte.toString(16)).slice(-2) }).join('')
  }

  async function verify(file, bytes) {
    if (bytes.byteLength !== file.size) throw new Error('size ' + bytes.byteLength + ' != ' + file.size)
    if (!window.crypto || !crypto.subtle) return
    if (hex(await crypto.subtle.digest('SHA-256', bytes)) !== file.sha256) throw new Error('sha256 mismatch')
  }

  /** 一条线路下一份完整文件。onState 每次收到字节都报「已收比例、开始收正文的时刻」 */
  async function fetchRoute(file, route, state) {
    var controller = state.controller
    var timer = 0
    var rearm = function () {
      clearTimeout(timer)
      timer = setTimeout(function () { controller.abort() }, STALL_MS)
    }
    rearm()
    try {
      var response = await fetch(ROUTES[route] + file.name + '?v=' + file.sha256, { signal: controller.signal, credentials: 'omit' })
      if (!response.ok) throw new Error('HTTP ' + response.status)
      state.headersAt = performance.now()
      var bytes = new Uint8Array(file.size)
      var received = 0
      if (response.body && response.body.getReader) {
        var reader = response.body.getReader()
        for (;;) {
          var part = await reader.read()
          if (part.done) break
          if (received + part.value.length > file.size) { controller.abort(); throw new Error('response too large') }
          bytes.set(part.value, received)
          received += part.value.length
          rearm()
          state.ratio = received / file.size
          state.report()
        }
        if (received !== file.size) throw new Error('truncated at ' + received)
      } else {
        bytes = new Uint8Array(await response.arrayBuffer())
      }
      await verify(file, bytes)
      return bytes
    } finally {
      clearTimeout(timer)
    }
  }

  /** 首选线路先下；没响应头、太慢或失败就并行开下一条，第一份核对通过的生效，其余中止 */
  function download(file) {
    return new Promise(function (resolve, reject) {
      var queue = []
      for (var i = 0; i < ROUNDS; i++) queue = queue.concat(order)
      var live = []
      var finished = false
      var lastError = null
      var ticker = 0
      var launchedAt = 0
      var retryTimer = 0

      var next = function (reason) {
        if (finished || !queue.length) return
        var route = queue.shift()
        if (reason) console.warn('[8BitGo] ' + file.name + ': ' + reason + ', trying ' + route)
        var state = { route: route, controller: new AbortController(), startedAt: performance.now(), headersAt: 0, ratio: 0 }
        state.report = function () {
          var best = live.reduce(function (max, item) { return Math.max(max, item.ratio) }, 0)
          if (best <= (file.ratio || 0)) return
          file.ratio = best
          paint()
          if (bridge()) bridge().reportProgress(shown)
        }
        live.push(state)
        launchedAt = state.startedAt
        fetchRoute(file, route, state).then(function (bytes) {
          if (finished) return
          finished = true
          clearInterval(ticker)
          clearTimeout(retryTimer)
          live.forEach(function (item) { if (item !== state) item.controller.abort() })
          file.ratio = 1
          paint()
          console.info('[8BitGo] ' + file.name + ' ready via ' + route + ' in ' + Math.round(performance.now() - state.startedAt) + 'ms')
          resolve(bytes)
        }, function (error) {
          live.splice(live.indexOf(state), 1)
          if (finished) return
          lastError = error
          console.warn('[8BitGo] ' + file.name + ' via ' + route + ' failed', error)
          if (live.length) return
          if (!queue.length) {
            finished = true
            clearInterval(ticker)
            reject(lastError)
            return
          }
          // 断网时三条会一起秒失败，第二轮起隔一会儿再试
          var wait = queue.length % order.length === 0 ? 2000 : 0
          retryTimer = setTimeout(function () { next('previous route failed') }, wait)
        })
      }

      ticker = setInterval(function () {
        // 同时最多两条：再多就是自己跟自己抢带宽
        if (document.hidden || live.length !== 1 || !queue.length) return
        var state = live[0]
        var now = performance.now()
        if (now - launchedAt < RELAUNCH_MS) return
        if (!state.headersAt) {
          if (now - state.startedAt >= HEADERS_MS) next('no response headers')
          return
        }
        var elapsed = now - state.headersAt
        if (elapsed < JUDGE_MS) return
        var remaining = state.ratio > 0 ? elapsed * (1 - state.ratio) / state.ratio : Infinity
        if (remaining > SLOW_REMAINING_MS) next('slow route')
      }, 500)

      next('')
    })
  }

  function fail(error) {
    console.error('[8BitGo] Minecraft failed to start', error)
    ui.label.textContent = text[2]
    ui.track.style.display = 'none'
    ui.detail.textContent = ''
    ui.retry.hidden = false
    if (bridge()) bridge().reportFailure('Minecraft 资源下载失败：' + String(error && error.message || error).slice(0, 100))
  }

  function runClient(bytes) {
    return new Promise(function (resolve, reject) {
      var client = document.createElement('script')
      // 单人世界的内置服务端会按这个脚本的 src 再取一遍 classes.js 去开 Worker，所以 blob 地址不能撤销
      client.src = URL.createObjectURL(new Blob([bytes], { type: 'text/javascript' }))
      client.onload = resolve
      client.onerror = function () { reject(new Error('classes.js did not run')) }
      document.head.appendChild(client)
    })
  }

  function removeUiOnCanvas() {
    var done = function () {
      if (!document.querySelector('body#game_frame canvas')) return false
      ui.root.remove()
      return true
    }
    if (done()) return
    var observer = new MutationObserver(function () { if (done()) observer.disconnect() })
    observer.observe(document.body, { childList: true, subtree: true })
  }

  async function start() {
    buildUi()
    paint()
    var bytes
    try {
      bytes = await Promise.all(config.files.map(download))
    } catch (error) { fail(error); return }
    ui.label.textContent = text[1]
    // 让「正在启动」先画出来：解析 24MB 脚本会占住主线程
    await new Promise(function (resolve) { setTimeout(resolve, 50) })
    try {
      window.eaglercraftXOpts = window.__8bgEaglerOptions(
        URL.createObjectURL(new Blob([bytes[1]], { type: 'application/octet-stream' })),
      )
      await runClient(bytes[0])
      bytes = null
      removeUiOnCanvas()
      window.main()
    } catch (error) { fail(error) }
  }

  // 生命周期桥的标签在 body 末尾，等文档解析完再开始，进度才报得出去
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true })
  else start()
})()
