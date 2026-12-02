/**
 * 从构建出的 index.html 推出 Early Hints 用的 `Link` 响应头。
 *
 * Cloudflare 的 Early Hints 只做一件事：把源站 200 HTML 上的 `Link: rel=preload / preconnect`
 * 记下来，下次有人请求同一个 URL 时，在等源站（或边缘缓存）的空档先回一个 103。
 * 中国大陆访客被分到 LAX，首字节动辄 1.5 秒以上；这段时间浏览器本来只能干等，
 * 有了 103 就能先把入口 JS、CSS 和首屏字体拉下来。
 *
 * 为什么从模板里解析、而不是写死：资源文件名带内容哈希，每次构建都变。
 * 写死的 Link 在下一次构建后就指向已删除的文件 —— 103 照发，浏览器白下一个 404。
 *
 * 只挑关键路径上的几项，不照搬模板里的整串 modulepreload：
 *   - 103 里的每一项都和 HTML 抢同一条连接，挑多了反而拖慢 HTML 本身；
 *   - Cloudflare 只认 preload / preconnect，modulepreload 会被丢掉，
 *     所以模块脚本改用 `rel=preload; as=script; crossorigin`，凭证模式与
 *     `<script type="module" crossorigin>` 一致，浏览器能命中同一份预载。
 */

/** 模板里体积最大、又在首屏关键路径上的那个 vendor 块；其余小块交给 HTML 里的 modulepreload */
const VENDOR_CHUNK = /\/assets\/react-vendor-[^/]+\.js$/
const SSR_CRITICAL_CSS_MARKER = '<!-- 8bitgo-ssr-critical-css -->'
const SSR_CRITICAL_CSS_PRELOAD_MARKER = '<!-- 8bitgo-ssr-critical-css-preload -->'

function attr(tag, name) {
  const match = new RegExp(`\\s${name}\\s*=\\s*"([^"]*)"`, 'i').exec(tag)
  return match ? match[1] : ''
}

function rawAttr(tag, name) {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s>]+)`, 'i').exec(tag)
  return match ? match[0].trim() : ''
}

/**
 * 在同步选路脚本之前预载 SSR 阻塞样式。
 *
 * 只有 SSR 已经能确定本次文档不会跨主机跳转时才启用：否则预载可能随旧页面被丢弃，
 * 新主机又会从自己的路径取同一份 CSS。样式 URL 必须从完成地区改写后的 link 读取，
 * 这样大陆 EdgeOne 路径和主站兜底路径都能与后面的 stylesheet 精确复用请求。
 *
 * @param {string} html 已完成静态资源地区改写的页面
 * @param {boolean} enabled 这次 SSR 是否可确定页面会留在当前主机
 */
export function preloadSsrStylesheet(html, enabled = true) {
  const source = String(html || '')
  const markerAt = source.indexOf(SSR_CRITICAL_CSS_PRELOAD_MARKER)
  if (markerAt < 0 || source.indexOf(SSR_CRITICAL_CSS_PRELOAD_MARKER, markerAt + SSR_CRITICAL_CSS_PRELOAD_MARKER.length) >= 0) return source
  if (!enabled) return source.replace(SSR_CRITICAL_CSS_PRELOAD_MARKER, '')

  const stylesheets = [...source.matchAll(/<link\b[^>]*>/gi)]
    .filter((match) => attr(match[0], 'rel').trim().toLowerCase() === 'stylesheet')
  if (!stylesheets.length) return source.replace(SSR_CRITICAL_CSS_PRELOAD_MARKER, '')

  const preloads = stylesheets.map((match) => {
    const tag = match[0]
    const href = rawAttr(tag, 'href')
    if (!href) return ''
    const crossorigin = /\scrossorigin(?:\s|=|\/|>)/i.test(tag) ? ' crossorigin' : ''
    const integrity = rawAttr(tag, 'integrity')
    const referrerpolicy = rawAttr(tag, 'referrerpolicy')
    const media = rawAttr(tag, 'media')
    return `<link rel="preload" as="style" ${href}${crossorigin}${integrity ? ` ${integrity}` : ''}${referrerpolicy ? ` ${referrerpolicy}` : ''}${media ? ` ${media}` : ''}>`
  }).filter(Boolean)

  return source.replace(SSR_CRITICAL_CSS_PRELOAD_MARKER, preloads.join('\n'))
}

/**
 * 把 Vite 生成的阻塞样式表移到同步选路脚本之后。
 *
 * 大陆主域会把 CSS 改写到 EdgeOne，Cloudflare 的 Early Hints 又不能按地区缓存两套 URL；
 * 旧模板要先消费约 38 KB 的 head 内容才发现 stylesheet。专用槽位放在语言 / 边缘跳转之后，
 * 让 CSS 尽早开始下载，同时不会为即将跳走的文档提前请求样式。
 *
 * @param {string} html Vite 构建后的 HTML 模板，或已按地区改写的 SSR 页面
 * @returns {string} 保留原 link 标签和属性、仅调整其在 head 中的位置
 */
export function promoteSsrStylesheet(html) {
  const source = String(html || '')
  const markerAt = source.indexOf(SSR_CRITICAL_CSS_MARKER)
  if (markerAt < 0 || source.indexOf(SSR_CRITICAL_CSS_MARKER, markerAt + SSR_CRITICAL_CSS_MARKER.length) >= 0) return source

  const stylesheets = [...source.matchAll(/<link\b[^>]*>/gi)]
    .filter((match) => attr(match[0], 'rel').trim().toLowerCase() === 'stylesheet')
  if (!stylesheets.length) return source.replace(SSR_CRITICAL_CSS_MARKER, '')
  // 模板结构变化时不猜插入位置，避免把样式挪到选路脚本之前。
  if (stylesheets.some((match) => match.index < markerAt)) return source.replace(SSR_CRITICAL_CSS_MARKER, '')

  let page = source
  for (const match of [...stylesheets].reverse()) {
    page = page.slice(0, match.index) + page.slice(match.index + match[0].length)
  }
  return page.replace(SSR_CRITICAL_CSS_MARKER, stylesheets.map((match) => match[0]).join('\n'))
}

/**
 * @param {string} html 构建后的 index.html
 * @returns {string} 逗号分隔的 Link 头；模板里没有构建产物（开发态）时返回空串
 */
export function earlyHintLinks(html) {
  const links = []
  const tags = String(html || '').match(/<(?:link|script)\b[^>]*>/gi) ?? []

  for (const tag of tags) {
    if (/\brel\s*=\s*"preconnect"/i.test(tag)) {
      const href = attr(tag, 'href')
      if (/^https:\/\//i.test(href)) links.push(`<${href}>; rel=preconnect`)
    }
  }
  for (const tag of tags) {
    const href = attr(tag, 'href')
    if (/\brel\s*=\s*"stylesheet"/i.test(tag) && href.startsWith('/assets/')) {
      links.push(`<${href}>; rel=preload; as=style; crossorigin`)
    }
  }
  for (const tag of tags) {
    // nomodule 的 legacy 入口只给老浏览器，现代浏览器预载它就是白下
    if (!/^<script\b/i.test(tag) || !/\btype\s*=\s*"module"/i.test(tag)) continue
    const src = attr(tag, 'src')
    if (src.startsWith('/assets/')) links.push(`<${src}>; rel=preload; as=script; crossorigin`)
  }
  for (const tag of tags) {
    const href = attr(tag, 'href')
    const localeChunk = attr(tag, 'data-8bitgo-locale-preload') === 'true'
    if (/\brel\s*=\s*"modulepreload"/i.test(tag) && (VENDOR_CHUNK.test(href) || localeChunk)) {
      links.push(`<${href}>; rel=preload; as=script; crossorigin`)
    }
  }
  for (const tag of tags) {
    const href = attr(tag, 'href')
    if (/\brel\s*=\s*"preload"/i.test(tag) && attr(tag, 'as') === 'font' && href.startsWith('/fonts/')) {
      const type = attr(tag, 'type')
      links.push(`<${href}>; rel=preload; as=font${type ? `; type="${type}"` : ''}; crossorigin`)
    }
  }

  // 只有 preconnect 说明模板里没有任何构建产物，这时整条头都不发
  return links.some((link) => link.includes('rel=preload')) ? links.join(', ') : ''
}

/**
 * 把模板里封面域的 preconnect / dns-prefetch 换成这次渲染真正用的封面域。
 *
 * 模板由 vite 的 cover-preconnect 插件按构建期的 VITE_COVER_URL 写死；大陆入口
 * cn.8bitgo.com 的封面走另一个域（见 shared/cn-host.js），不换的话浏览器会白连一次
 * 根本不会用的 image.8bitgo.com，真正要用的封面域反而没提前握手。
 * 只改这两种 rel 的 `<link>`，正文里同名字符串不碰。
 *
 * @param {string} html 模板
 * @param {string} from 模板里的封面 origin
 * @param {string} to 这次渲染用的封面 origin
 */
export function retargetCoverHints(html, from, to) {
  if (!from || !to || from === to) return html
  return String(html).replace(/<link\b[^>]*>/gi, (tag) =>
    /\brel\s*=\s*"(?:preconnect|dns-prefetch)"/i.test(tag) && attr(tag, 'href') === from
      ? tag.replace(`"${from}"`, `"${to}"`)
      : tag,
  )
}
