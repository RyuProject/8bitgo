/**
 * PSP 播放框架的 load 事件不代表加载成功：404 页没有跨源隔离头，在隔离页面里会被浏览器换成跨源错误页，
 * 同样触发 load，之后不会有任何桥消息。能读到桥页面自带的 #status 才算真的加载到了。
 */
export function isBrokenPspFrame(iframe: Pick<HTMLIFrameElement, 'contentDocument'>): boolean {
  try {
    const doc = iframe.contentDocument
    if (!doc) return true
    // 插入 iframe 时浏览器会先为空白页触发一次 load，那时还没开始加载
    if (doc.URL === 'about:blank') return false
    return !doc.getElementById('status')
  } catch {
    return true
  }
}
