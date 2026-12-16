/**
 * Pages 子域上的网页游戏无法再由主站读取 DOM，因此用一条只报告生命周期的窄桥。
 * 它不接收命令、不读取存档；消息只发往由 document.referrer 确认的 8BitGo 父页，
 * 宿主再核对消息来自当前游戏 iframe，因此第三方不能借这条桥控制播放器。
 */
(() => {
  'use strict'

  if (window.parent === window) return
  const source = '8bitgo-runtime-bridge'
  const installKey = '__8bitgoRuntimeBridgeV1'
  if (window[installKey]) return

  let parentOrigin = ''
  try {
    const parent = new URL(document.referrer)
    const siteHost = ['8bitgo.com', 'www.8bitgo.com', 'cn.8bitgo.com', 'tv.8bitgo.com'].includes(parent.hostname)
    const localHost = ['localhost', '127.0.0.1', '[::1]'].includes(parent.hostname)
    // 生产只认本站实际入口；开发联调仅放行回环地址，不能让普通 HTTP 网站安装可通信的桥。
    if ((parent.protocol === 'https:' && siteHost) || (parent.protocol === 'http:' && localHost)) {
      parentOrigin = parent.origin
    }
  } catch {
    return
  }
  if (!parentOrigin) return

  const bridgeScript = document.currentScript || document.querySelector('script[src*="8bitgo-runtime-bridge.js"]')
  const selector = bridgeScript?.dataset?.readySelector ||
    (typeof bridgeScript?.getAttribute === 'function' ? bridgeScript.getAttribute('data-ready-selector') : '') || ''
  const state = {
    firstFrame: false,
    playable: false,
    firstInteraction: false,
    failed: false,
  }
  /*
    预算是「连续多久没有任何进展」，不是从安装起的总时长：游戏调 reportProgress 就重新给满。
    2026-11-18 植物大战僵尸（日本，6.8Mbps / RTT 300ms）首次要下约 93MB，旧的固定 120 秒在下载途中就判死，
    播放器重试后又从头等 120 秒，两局都死在半路（诊断包 #1220）。没接进度的游戏行为不变。
  */
  const READY_TIMEOUT_MS = 120_000
  const PROGRESS_FORWARD_MS = 1_000
  let ready = false
  let observer = null
  let timeout = 0
  let timeoutStartedAt = 0
  let remainingTimeout = READY_TIMEOUT_MS
  let inspectOnLoad = null
  let inspectTimer = 0
  let readyPollTimer = 0
  let readyConfirmTimer = 0
  let visibilityListener = null
  let firstInteractionListener = null
  let inspectScheduled = false
  let lastProgressForwardAt = -Infinity
  let readyConfirmGeneration = 0

  const send = (type, detail) => {
    try {
      window.parent.postMessage({ source, version: 1, type, detail }, parentOrigin)
      return true
    } catch {
      // iframe 正在销毁或父页已经导航时，不能让收尾消息抛错干扰游戏。
      return false
    }
  }

  const isDocumentHidden = () => typeof document.visibilityState === 'string'
    ? document.visibilityState !== 'visible'
    : document.hidden === true

  const now = () => window.performance && typeof window.performance.now === 'function'
    ? window.performance.now()
    : Date.now()

  const stopDomWatch = () => {
    observer?.disconnect()
    observer = null
    if (inspectTimer) window.clearTimeout(inspectTimer)
    inspectTimer = 0
    if (readyPollTimer) window.clearTimeout(readyPollTimer)
    readyPollTimer = 0
    if (readyConfirmTimer) window.clearTimeout(readyConfirmTimer)
    readyConfirmTimer = 0
    if (inspectOnLoad) window.removeEventListener('load', inspectOnLoad)
    inspectOnLoad = null
  }

  const pauseTimeout = () => {
    if (!timeout) return
    window.clearTimeout(timeout)
    timeout = 0
    remainingTimeout = Math.max(0, remainingTimeout - (now() - timeoutStartedAt))
  }

  const armTimeout = () => {
    if (timeout || state.playable || state.failed || isDocumentHidden()) return
    if (remainingTimeout <= 0) {
      reportFailure('网页游戏在 120 秒内没有报告可玩状态')
      return
    }
    timeoutStartedAt = now()
    timeout = window.setTimeout(() => {
      timeout = 0
      remainingTimeout = 0
      reportFailure('网页游戏在 120 秒内没有报告可玩状态')
    }, remainingTimeout)
  }

  const stopReadinessWatch = () => {
    stopDomWatch()
    pauseTimeout()
    if (visibilityListener) document.removeEventListener('visibilitychange', visibilityListener)
    visibilityListener = null
  }

  const stopInteractionWatch = () => {
    if (!firstInteractionListener) return
    window.removeEventListener('pointerdown', firstInteractionListener, true)
    window.removeEventListener('keydown', firstInteractionListener, true)
    firstInteractionListener = null
  }

  const reportFirstFrame = () => {
    if (state.firstFrame || state.failed) return
    state.firstFrame = true
    send('first-frame')
  }

  const reportPlayable = () => {
    if (state.playable || state.failed) return
    ready = true
    stopReadinessWatch()
    state.playable = true
    reportFirstFrame()
    send('game-playable')
  }

  const reportFirstInteraction = () => {
    if (!state.playable || state.firstInteraction || state.failed) return
    state.firstInteraction = true
    stopInteractionWatch()
    send('first-interaction')
  }

  /** 加载器还在推进（下载 / 解包 / 写盘）：重新给满就绪预算，并节流转告父页的启动看门狗 */
  const reportProgress = (ratio) => {
    if (state.playable || state.failed) return
    pauseTimeout()
    remainingTimeout = READY_TIMEOUT_MS
    armTimeout()
    const t = now()
    if (t - lastProgressForwardAt < PROGRESS_FORWARD_MS) return
    lastProgressForwardAt = t
    const value = typeof ratio === 'number' && Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : undefined
    send('progress', value)
  }

  const reportFailure = (detail) => {
    if (state.playable || state.failed) return
    ready = true
    stopReadinessWatch()
    stopInteractionWatch()
    state.failed = true
    const message = typeof detail === 'string' ? detail.trim().slice(0, 160) : ''
    send('failed', message || '网页游戏启动失败')
  }

  /**
   * 给游戏自身的加载器一个稳定入口，避免每个项目都手写 postMessage 协议。
   * 这只上报当前 iframe 的生命周期，不开放截图、直播、登录令牌或父页控制能力。
   */
  const api = Object.freeze({
    source,
    version: 1,
    getState: () => ({ ...state }),
    reportFirstFrame,
    reportPlayable,
    reportFirstInteraction,
    reportProgress,
    reportFailure,
  })
  window[installKey] = api
  window.EightBitGoBridge = api

  const reportReady = () => {
    if (ready) return
    ready = true
    const generation = ++readyConfirmGeneration
    let confirmed = false
    const confirm = () => {
      if (confirmed || generation !== readyConfirmGeneration) return
      confirmed = true
      if (readyConfirmTimer) window.clearTimeout(readyConfirmTimer)
      readyConfirmTimer = 0
      if (state.failed || state.playable) return
      if (isDocumentHidden()) {
        ready = false
        return
      }
      try {
        if (!document.querySelector(selector)) {
          ready = false
          scheduleInspect()
          scheduleReadyPoll()
          return
        }
      } catch {
        reportFailure('网页游戏就绪选择器无效')
        return
      }
      reportPlayable()
    }
    // 两帧后复查选择器，避免短暂加载节点被误认成可玩；确认前保留观察器与超时预算。
    const requestFrame = window.requestAnimationFrame || ((callback) => window.setTimeout(callback, 16))
    requestFrame(() => requestFrame(confirm))
    // 个别游戏会占住动画帧队列；明确的就绪节点仍需在有界时间内完成确认，不能一直卡在 ready=true。
    if (!confirmed) readyConfirmTimer = window.setTimeout(confirm, 500)
  }

  const inspect = () => {
    if (ready || !selector) return
    try {
      if (document.querySelector(selector)) reportReady()
    } catch {
      reportFailure('网页游戏就绪选择器无效')
    }
  }

  const scheduleInspect = () => {
    if (ready || !selector || inspectScheduled || isDocumentHidden()) return
    inspectScheduled = true
    inspectTimer = window.setTimeout(() => {
      inspectTimer = 0
      inspectScheduled = false
      inspect()
    }, 100)
  }

  const scheduleReadyPoll = () => {
    if (ready || readyPollTimer || !selector || state.playable || state.failed || isDocumentHidden()) return
    // 有些渲染器会替换 body / canvas，使短暂的 MutationObserver 观察窗口漏掉就绪变化；
    // 只对显式登记的窄选择器低频复查，确认后立即停，避免持续扫描游戏 DOM。
    readyPollTimer = window.setTimeout(() => {
      readyPollTimer = 0
      inspect()
      scheduleReadyPoll()
    }, 500)
  }

  observer = selector && typeof MutationObserver !== 'undefined'
    ? new MutationObserver(scheduleInspect)
    : null
  if (observer && document.documentElement) {
    try {
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true })
    } catch {
      observer.disconnect()
      observer = null
    }
  }
  visibilityListener = () => {
    if (isDocumentHidden()) {
      pauseTimeout()
      if (inspectTimer) window.clearTimeout(inspectTimer)
      inspectTimer = 0
      if (readyPollTimer) window.clearTimeout(readyPollTimer)
      readyPollTimer = 0
      if (readyConfirmTimer) window.clearTimeout(readyConfirmTimer)
      readyConfirmTimer = 0
      readyConfirmGeneration++
      ready = false
      inspectScheduled = false
    }
    else {
      armTimeout()
      scheduleInspect()
      scheduleReadyPoll()
    }
  }
  document.addEventListener('visibilitychange', visibilityListener)
  armTimeout()

  inspectOnLoad = inspect
  window.addEventListener('load', inspectOnLoad, { once: true })
  inspect()
  scheduleReadyPoll()

  if (!state.failed) {
    firstInteractionListener = () => reportFirstInteraction()
    window.addEventListener('pointerdown', firstInteractionListener, true)
    window.addEventListener('keydown', firstInteractionListener, true)
  }
})()
