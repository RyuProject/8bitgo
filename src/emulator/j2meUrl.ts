/**
 * J2ME（freej2me-web）那几条 URL 规则，单独成文件是为了能被单测直接 import ——
 * adapters/j2me.ts 里全是 DOM 和 iframe，测试没法碰。
 *
 * 回归：`npm run test:j2me`。
 */

/**
 * 从播放地址里取出文件名。
 *
 * freej2me-web 的加载路径是 `cheerpjWebRoot + "/jar/" + 名字` **硬拼**出来的
 * （web/src/main.js:328-334），所以我们只能给它一个纯文件名，不能给完整 URL、
 * 不能给 blob:、也不能带查询串 —— 带上 `?romv=…` 的话拼出来是
 * `/jar/snake.jar%3Fromv%3D…`，永远 404。
 *
 * ⚠️ 代价要知道：正式 ROM 地址上那个 `?romv=<etag>` 缓存戳**在这里被丢掉了**。
 * 所以「重传了 ROM 但玩家还拿到旧包」这件事在 J2ME 上不能靠 URL 解决，
 * 只能靠代理那一层做条件请求（见 server/src/j2me.js 的 j2meJarProxy）。
 */
export function j2meFileName(url: string): string {
  const clean = String(url).split(/[?#]/)[0]
  const segment = clean.slice(clean.lastIndexOf('/') + 1)
  // 地址里已经编码的中文名只解码一层，后续拼地址时再统一编码。
  try { return decodeURIComponent(segment) } catch { return '' }
}

/**
 * 拼出 run.html 的地址。`.zip` 走 app 模式（预打包存档包），其余按 jar 模式。
 *
 * 两个模式的取法不一样（同上那段源码）：
 *   ?jar=<文件名>   → <J2ME_PATH>jar/<文件名>
 *   ?app=<app_id>   → <J2ME_PATH>apps/<app_id>.zip     ← 所以要把 .zip 后缀去掉
 */
export function buildJ2meUrl(
  base: string,
  name: string,
  options: { mobile?: boolean; fractionScale?: boolean; edge?: boolean; memory?: boolean } = {},
): string {
  const runHtml = `${base}run.html`
  const app = name.toLowerCase().endsWith('.zip')
  const key = app ? 'app' : 'jar'
  const value = app ? name.replace(/\.zip$/i, '') : name
  const query = [`${key}=${encodeURIComponent(value)}`]
  if (options.fractionScale) query.push('fractionScale=1')
  if (options.mobile) query.push('mobile=1')
  if (!app && options.memory) query.push('memory=1')
  // 让 /j2me/edge-sw.js 把这一局的大文件转给大陆加速入口（只是开关，目标域名 SW 自己推，不能由参数指定）
  if (options.edge) query.push('edge=cn')
  return `${runHtml}?${query.join('&')}`
}

/** 本站明文 JAR 可以直接通过下载线路读取，避免 CheerpJ 为每个 Range 重走服务端代理。 */
export function isJ2meMemoryJarUrl(url: string, bases: readonly string[]): boolean {
  try {
    const source = new URL(url)
    if (!/^https?:$/.test(source.protocol)) return false
    const validName = (encoded: string) => {
      try {
        const name = decodeURIComponent(encoded)
        return name.length <= 240 && /^[\p{L}\p{N}_-][\p{L}\p{N}._ -]*\.jar$/iu.test(name) && !name.includes('..')
      } catch { return false }
    }
    return bases.some((base) => {
      if (!base) return false
      const root = new URL(base.replace(/\/+$/, ''))
      const prefix = `${root.pathname.replace(/\/+$/, '')}/roms/java/`
      return source.origin === root.origin && source.pathname.startsWith(prefix) &&
        validName(source.pathname.slice(prefix.length))
    })
  } catch {
    return false
  }
}

/**
 * J2ME 资源是不是**跨源**。挂载时算一次。
 *
 * ── 为什么必须这么算，不能靠「读 contentDocument 会不会抛」──────────
 * 原来的就绪判定是这样的：试着读 `iframe.contentDocument`，读到了就轮询
 * `#display` 有没有从 `display:none` 变可见；`catch` 到异常就认为「跨源、读不到」，
 * 退回「iframe load 即就绪」的老行为。
 *
 * **那个 catch 永远不会命中。** 跨源时 `iframe.contentDocument` 按规范
 * **返回 null，不抛异常**。于是那一支走的是「doc 还没建好，下一轮再看」——
 * 判定函数永远返回 false，轮询永远等不到画面，**120 秒后一律报「起不来」**。
 * 也就是说：把 `VITE_J2ME_PATH` 指到别的域名，J2ME 就是必然超时失败，
 * 而代码里那条「跨源就退回老行为」的退路是彻底的死代码（2026-09-07 查出）。
 *
 * 现在改成从**地址**上判断，确定、可测、不依赖异常：
 * 把 base 按当前页面地址解析出来，比 origin。
 *
 * @param base       VITE_J2ME_PATH 的值（可能是 `/j2me/`、`//cdn/j2me/`、
 *                   或 `https://cdn.example.com/j2me/`）
 * @param pageOrigin 当前页面的 origin（`location.origin`）
 */
export function isCrossOriginBase(base: string, pageOrigin: string): boolean {
  try {
    return new URL(String(base), pageOrigin).origin !== pageOrigin
  } catch {
    /*
      解析不出来（pageOrigin 是 'null' 的沙箱文档、base 是畸形地址）一律当**跨源**。
      往这边偏是刻意的：跨源那一支只是「早一点撤遮罩」，最坏是玩家多看几秒
      CheerpJ 自己的加载框；判成同源则会一路轮询到 120 秒然后报错，
      把一个本来能玩的局判死。宁可放宽。
    */
    return true
  }
}

/* ---------------- 预热清单 ---------------- */

/**
 * CheerpJ 运行时所在的 CDN。
 *
 * ⚠️ 这里**只写源，不写版本路径**。真实地址是
 * `https://cjrtnc.leaningtech.com/<版本>/loader.js`，写在 `public/j2me/run.html` 里；
 * 版本号跟着上游升级走（当前是 20260317_2978）。把它抄一份到这儿，
 * 上游一升级就静默过期 —— 预连接连到一个不再使用的地址，什么都不会报。
 * 只连源就能拿到绝大部分收益（DNS + TCP + TLS），而那几跳正好是最贵的。
 */
export const CHEERPJ_ORIGIN = 'https://cjrtnc.leaningtech.com'

/**
 * 值得在开玩之前先拉下来的引擎文件（**不含游戏 jar**）。
 *
 * 为什么是这三个：freej2me-web 的启动是**严格串行**的，中间那几十秒谁也躲不掉 ——
 *   run.html（本站）
 *   → src/main.js：`await window.libmidi.init()`   ← libmidi.wasm 3.4 MB **卡在这里**
 *   → cheerpjInit()                               ← CheerpJ 从 CDN 起 JVM（几十秒）
 *   → cheerpjRunLibrary(freej2me-web.jar)          ← 952 KB **卡在这里**
 *   → FreeJ2ME.main(['jar', …])                    ← 这时才去取游戏
 *
 * 也就是说 3.4 MB 的 wasm 和 952 KB 的 jar 各自**独占**一段时间，而 CheerpJ 那几十秒里
 * 连接是闲着的。提前把它们放进 HTTP 缓存，冷启动就少这两段等待。
 *
 * worklet.js 只有 12 KB，但它和 wasm 是一起被 `audioWorklet.addModule` 取的，
 * 排在同一条关键路径上，顺手带上。
 *
 * ⚠️ 路径是死的：
 *   · `libmidi.js` 里是 `fetch(new URL('libmidi.wasm', import.meta.url))`，
 *     所以它相对 `/j2me/libmidi/libmidi.js` 解析；
 *   · jar 是 `cheerpjRunLibrary(cheerpjWebRoot + "/freej2me-web.jar")`，
 *     而 CheerpJ 的 `/app/` 前缀映射回站点根目录，最终就是我们这个 URL。
 *   上游改目录结构时这里会静默失效（预热失败不影响开玩），不用当故障处理。
 */
export function j2meWarmTargets(base: string): string[] {
  const dir = base.endsWith('/') ? base : `${base}/`
  return [`${dir}freej2me-web.jar`, `${dir}libmidi/libmidi.wasm`, `${dir}libmidi/worklet.js`]
}

/**
 * 本站对象存储里的 8BG JAR（`<ROM 根>/roms/java/X.jar.8bg`）交给服务端解包时用的名字：`X.8bg.jar`。
 *
 * 以前 8BG 要在玩家浏览器里下载、解密，再 POST 回本站临时目录（2026-11-10 大陆实测光上传就 23 秒，
 * 慢线路两分钟传不完）。现在 `/j2me/jar/X.8bg.jar` 由 server/src/j2me.js 从 R2 取回并解包。
 * 只认本站主域、镜像和下载优选域下 `roms/java/` 里的对象：外链 8BG 服务端无从代理，返回空串，仍走上传那条路。
 *
 * @param url       播放地址（可能是主域或大陆镜像，带 `?romv=`）
 * @param romBases  本站 ROM 根地址（主域、镜像、下载优选域），不带结尾斜杠
 */
export function packedJarProxyName(url: string, romBases: readonly string[]): string {
  const clean = String(url).split(/[?#]/)[0]
  for (const base of romBases) {
    if (!base) continue
    const prefix = `${base.replace(/\/+$/, '')}/roms/java/`
    if (!clean.startsWith(prefix)) continue
    const file = decodeURIComponent(clean.slice(prefix.length))
    const match = /^([A-Za-z0-9._-]+)\.jar\.8bg$/i.exec(file)
    return match ? `${match[1]}.8bg.jar` : ''
  }
  return ''
}


/**
 * run.html 已触发 load、却没有 CheerpJ 的全局入口：leaningtech 的 loader.js 被拦或取不到。
 * 只认 run.html 本身（初始 about:blank 的 load 不算），读不到时按「没缺」处理，交给进展看门狗。
 *
 * ⚠️ 只有 loader.js 是**普通同步脚本**时，「load 时还没有 cheerpjInit」才说明它失败了。
 * Cloudflare Rocket Loader 会把它改成 `type="<前缀>-text/javascript"`，load 之后才补执行
 * （2026-11-14 线上实测，所有 J2ME 开局都被误判成 loader 缺失）。脚本类型被改过、或找不到这个
 * <script>，一律不下结论，交给进展看门狗。
 */
export function cheerpjLoaderMissing(frame: object | null): boolean {
  try {
    const win = frame as {
      location?: { pathname?: string }
      cheerpjInit?: unknown
      document?: { querySelector?: (selector: string) => { getAttribute?: (name: string) => string | null } | null }
    } | null
    if (!win || !(win.location?.pathname ?? '').endsWith('/run.html')) return false
    if (typeof win.cheerpjInit === 'function') return false
    const script = win.document?.querySelector?.(`script[src^="${CHEERPJ_ORIGIN}/"]`)
    if (!script) return false
    const type = (script.getAttribute?.('type') ?? '').trim().toLowerCase()
    return type === '' || type === 'text/javascript' || type === 'application/javascript'
  } catch {
    return false
  }
}

/* ---------------- CheerpJ CDN 连通性（诊断用） ---------------- */

/** 诊断只需要 PerformanceResourceTiming 的这几项；单测可以直接造 */
export interface CheerpjTimingEntry {
  name: string
  startTime: number
  duration: number
  transferSize?: number
  encodedBodySize?: number
  responseStatus?: number
}

const kb = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)}MB` : `${Math.round(bytes / 1024)}KB`)
const sec = (ms: number) => `${(ms / 1000).toFixed(1)}s`

/**
 * 把 iframe 里发往 CheerpJ CDN 的请求归纳成一行，进诊断包。
 *
 * 2026-11-13 三份「Java 执行环境起不来」的现场里一条 cjrtnc 请求都看不到，「多半是 CDN 连不上」只是猜测；
 * 有了这一行才能分清：loader.js 根本没完成 / 完成了但很慢 / CDN 很快、卡在 FreeJ2ME 或游戏 JAR。
 *
 * ⚠️ 跨源又没有 Timing-Allow-Origin：传输量、状态码读出来都是 0（loader.js 还是不带 crossorigin 的 <script>）。
 * 这时**耗时仍然可信**，字节数只在确实读到时才写，0 不能写成「下了 0 字节」。
 *
 * @param entries     iframe 的 resource timing
 * @param loaderSrc   run.html 里 loader.js 的完整地址（从页面读，不在代码里抄版本号），读不到传空串
 * @param iframeAgeMs 距 iframe 文档开始已经过了多久（iframe 的 performance.now()），用来写「最后一个完成后又等了多久」
 */
export function summarizeCheerpjCdn(
  entries: readonly CheerpjTimingEntry[],
  loaderSrc: string,
  iframeAgeMs: number,
): string {
  const cdn = entries.filter((e) => {
    try {
      return new URL(e.name).origin === CHEERPJ_ORIGIN
    } catch {
      return false
    }
  })
  const loaderPath = loaderSrc ? loaderSrc.split(/[?#]/)[0] : ''
  const loader = loaderPath ? cdn.find((e) => e.name.split(/[?#]/)[0] === loaderPath) : undefined
  const parts: string[] = []
  if (!loaderPath) parts.push('loader.js 地址未知')
  else if (!loader) parts.push('loader.js 未完成（请求没回来或被拦截）')
  else {
    const failed = loader.responseStatus !== undefined && loader.responseStatus >= 400
    const bytes = loader.encodedBodySize || loader.transferSize || 0
    parts.push(`loader.js ${failed ? `HTTP ${loader.responseStatus} ` : ''}耗时 ${sec(loader.duration)}${bytes ? ` ${kb(bytes)}` : ''}`)
  }
  const rest = cdn.filter((e) => e !== loader)
  if (!rest.length) {
    parts.push('之后没有任何 CDN 请求完成')
  } else {
    const bytes = rest.reduce((sum, e) => sum + (e.encodedBodySize || e.transferSize || 0), 0)
    const slowest = rest.reduce((a, b) => (b.duration > a.duration ? b : a))
    const lastEnd = Math.max(...rest.map((e) => e.startTime + e.duration))
    const failed = rest.filter((e) => e.responseStatus !== undefined && e.responseStatus >= 400).length
    parts.push(
      `其余 ${rest.length} 个完成${bytes ? `，共 ${kb(bytes)}` : ''}` +
        `，最慢 ${slowest.name.slice(CHEERPJ_ORIGIN.length).split(/[?#]/)[0]} ${sec(slowest.duration)}` +
        `，最后一个完成后又过了 ${sec(Math.max(0, iframeAgeMs - lastEnd))}` +
        (failed ? `，${failed} 个 HTTP 错误` : ''),
    )
  }
  return `CheerpJ CDN：${parts.join('；')}`
}

/** run.html 里 CheerpJ loader.js 的地址；读不到返回空串 */
export function cheerpjLoaderSrc(doc: Document | null | undefined): string {
  try {
    const script = doc?.querySelector<HTMLScriptElement>(`script[src^="${CHEERPJ_ORIGIN}/"]`)
    return script?.src ?? ''
  } catch {
    return ''
  }
}

/* ---------------- CheerpJ CDN 探测（兜底用） ---------------- */

/**
 * 从 run.html 的文本里取 loader.js 地址（版本号以 run.html 为准，不在代码里抄）。取不到返回空串。
 */
export function cheerpjLoaderFromHtml(html: string): string {
  const escaped = CHEERPJ_ORIGIN.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
  const match = new RegExp(`<script[^>]+src=["'](${escaped}/[^"'\\s>]+)["']`, 'i').exec(String(html))
  return match ? match[1] : ''
}

/**
 * 探测结论：
 * - `ok`：loader.js 拿到了响应（no-cors 读不到状态码，只能证明连得上）；
 * - `down`：两次都是网络层失败（DNS / TCP / TLS 不通、被拦截插件或防火墙挡掉）；
 * - `slow`：超时还没回来 —— 慢不等于死，只记日志，不据此报错；
 * - `unknown`：读不到 run.html 或里面没有 loader 地址，无法判断。
 */
export type CheerpjProbeResult = 'ok' | 'down' | 'slow' | 'unknown'

export interface CheerpjProbeOptions {
  /** run.html 的地址（同源） */
  runHtmlUrl: string
  fetchImpl?: typeof fetch
  /** 单次 loader.js 请求的时限 */
  timeoutMs?: number
  /** 第一次网络失败后隔多久再试 */
  retryDelayMs?: number
  /** 中止整个探测（销毁播放器时） */
  signal?: AbortSignal
}

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  const timer = setTimeout(resolve, ms)
  signal?.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
})

/**
 * 开局前探一次 CheerpJ CDN。
 *
 * 为什么要探：CheerpJ 免费版**不允许**自托管或镜像（见 AGENTS.md §2.24.1.1），备用方案必须是独立实现，
 * 不能把 CheerpJ 文件复制到本站或其他域名。只有确认网络层不可达才切到 j2me-web；慢或未知仍留给主运行时，
 * 避免把暂时拥塞误判成 CDN 故障。以前要等前台 120 秒没有进展才报，玩家白等两分钟，8BG 的 JAR 还照样解包下载一遍。
 *
 * 用 no-cors + credentials:'include'：和 run.html 里不带 crossorigin 的 <script> 是同一种请求，
 * 探测拿到的响应会进同一条 HTTP 缓存，iframe 稍后加载 loader.js 直接命中，不算白下。
 * 只有「两次都是网络层失败」才判 down：一次抖动不该把玩家挡在门外。
 */
export async function probeCheerpjCdn(options: CheerpjProbeOptions): Promise<CheerpjProbeResult> {
  const doFetch = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? 15_000
  const retryDelayMs = options.retryDelayMs ?? 1_500
  const { signal } = options
  let loaderUrl = ''
  try {
    const res = await doFetch(options.runHtmlUrl, { signal })
    if (!res.ok) return 'unknown'
    loaderUrl = cheerpjLoaderFromHtml(await res.text())
  } catch {
    return 'unknown'
  }
  if (!loaderUrl) return 'unknown'

  const once = async (): Promise<'ok' | 'down' | 'slow'> => {
    const controller = new AbortController()
    const onAbort = () => controller.abort()
    signal?.addEventListener('abort', onAbort, { once: true })
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; controller.abort() }, timeoutMs)
    try {
      await doFetch(loaderUrl, { mode: 'no-cors', credentials: 'include', signal: controller.signal })
      return 'ok'
    } catch {
      return timedOut ? 'slow' : 'down'
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  const first = await once()
  if (signal?.aborted) return 'unknown'
  if (first !== 'down') return first
  await sleep(retryDelayMs, signal)
  if (signal?.aborted) return 'unknown'
  return await once()
}
