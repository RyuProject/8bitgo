/* 固定版本 AwayFL 用 blur 监听器刷出 AVM2 对象。单独调用该监听器，避免导出时给游戏发送失焦事件。 */
(function () {
  'use strict'
  var add = window.addEventListener
  var flush = []
  window.addEventListener = function (type, listener, options) {
    if (type === 'blur' && typeof listener === 'function' && /\.flushAll\(\)/.test(String(listener))) {
      flush.push(listener)
    }
    return add.call(this, type, listener, options)
  }
  window.__8bitgoAwayflPrepare = {
    finish: function () { window.addEventListener = add },
    flush: function () { flush.forEach(function (callback) { callback.call(window) }) },
  }
})()
