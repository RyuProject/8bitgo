/**
 * 开发机把 Vite 接到线上 API（BACKEND_URL=https://8bitgo.com）时，热更新报错、断点卡住都会被当成
 * 玩家的启动故障写进「错误诊断」，还会触发飞书报警和 AI 分诊（2027-01-01 的「界面语言尚未加载」）。
 *
 * 判据是「页面在本机 / 内网地址、请求却发到了公网域名」：Vite 的 changeOrigin 只改 Host，Origin 仍是
 * 浏览器里的开发地址。两边都是本机说明接的是本地后端，那是在调诊断功能本身，照常写库。
 */
function isLocalHost(hostname) {
  const host = String(hostname || '').toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host === '[::1]') return true
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return false
  const [a, b] = host.split('.').map(Number)
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)
}

function hostnameOf(url) {
  try {
    return new URL(url).hostname
  } catch {
    return ''
  }
}

/** 本机开发页面发到线上的遥测：接口应当收下但不记录 */
export function isLocalDevTelemetry(headers = {}) {
  const page = hostnameOf(headers.origin) || hostnameOf(headers.referer)
  return isLocalHost(page) && !isLocalHost(hostnameOf(`http://${headers.host || 'localhost'}`))
}
