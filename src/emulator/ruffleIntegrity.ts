/** Ruffle 自托管运行时的浏览器端可信摘要；scripts/check-ruffle.mjs 与 runtime.json 逐项对照。 */
export const RUFFLE_RUNTIME_SHA256: Readonly<Record<string, string>> = Object.freeze({
  'ruffle.js': '8418ac50bd25f7dce8b81b84c02fdbab9de3a355f7ee730fe0b19e3f0455d8d2',
  'core.ruffle.1e8ba0ba354ac1c1caa1.js': '43117660943fbca9853e1f9a0aa6f42f5b30f2ad9e4c0a3c7c67d59d1ceb6cb0',
  'core.ruffle.d9827e036807622b5ae9.js': 'f8ccb4a1afb7568a7519e5ca14c19b8e3e2b6a773882f49d83faff3ab03eee64',
  'fc897fa050f6083d84aa.wasm': '0dd2507bd021e3a625910f8043dcd34cfe1759827c7fe31762aae3d0d1751205',
  '73c962b987ad7c7f7ee8.wasm': 'cd926a83b736146ec9f8786ecfd4c4db3ec6a843ea54caa1ddcb6a9f15601ec3',
})

function sri(hex: string): string {
  if (!/^[a-f0-9]{64}$/.test(hex)) throw new Error('Ruffle 运行时 SHA-256 配置无效')
  const binary = hex.match(/.{2}/g)!.map((part) => String.fromCharCode(Number.parseInt(part, 16))).join('')
  return `sha256-${btoa(binary)}`
}

function runtimeFile(rawUrl: string | URL, root: string, base: string): string | null {
  try {
    const rootUrl = new URL(root, base)
    const assetUrl = new URL(rawUrl, rootUrl)
    if (assetUrl.origin !== rootUrl.origin || !assetUrl.pathname.startsWith(rootUrl.pathname)) return null
    const name = assetUrl.pathname.slice(rootUrl.pathname.length)
    return name && !name.includes('/') ? name : null
  } catch { return null }
}

/** EdgeOne 的 Ruffle 核心失败时，用固定清单里的同名文件切回主站；返回地址仍会经过 SRI / SHA-256。 */
export function ruffleAssetFallbackUrl(
  rawUrl: string | URL,
  name: string,
  root: string,
  fallbackRoot: string,
  base: string,
): string | null {
  if (!RUFFLE_RUNTIME_SHA256[name] || !/^(?:core\.ruffle\.[\w.-]+\.js|[\w.-]+\.wasm)$/i.test(name)) return null
  try {
    const primaryRoot = new URL(root, base)
    const fallbackBase = new URL(fallbackRoot, base)
    const requested = new URL(rawUrl, primaryRoot)
    if (primaryRoot.origin === fallbackBase.origin && primaryRoot.pathname === fallbackBase.pathname) return null
    const fallback = new URL(name, fallbackBase)
    fallback.search = requested.search
    fallback.hash = ''
    return fallback.href === requested.href ? null : fallback.href
  } catch { return null }
}

/** 给 Ruffle 按需插入的核心 JS 预先挂 SRI，必须在设置 src 前完成。 */
export function applyRuffleScriptIntegrity(script: HTMLScriptElement, rawUrl: string, root: string, base: string): void {
  const name = runtimeFile(rawUrl, root, base)
  const expected = name ? RUFFLE_RUNTIME_SHA256[name] : undefined
  if (!expected || !name?.endsWith('.js')) return
  script.integrity = sri(expected)
  script.crossOrigin = 'anonymous'
}

/** 核心 WASM 在交给 WebAssembly 编译器前完整核验；失败不返回原响应供 Ruffle 兜底使用。 */
export async function verifyRuffleWasmResponse(
  response: Response,
  name: string,
  ResponseCtor: typeof Response = Response,
): Promise<Response> {
  const expected = RUFFLE_RUNTIME_SHA256[name]
  if (!expected || !name.endsWith('.wasm')) throw new Error(`未知的 Ruffle WASM 核心：${name}`)
  if (!response.ok || response.status !== 200 || !response.body) {
    void response.body?.cancel().catch(() => {})
    throw new Error(`Ruffle WASM 下载失败（HTTP ${response.status}）`)
  }
  if (!globalThis.crypto?.subtle) {
    void response.body.cancel().catch(() => {})
    throw new Error('当前浏览器不支持 SHA-256，无法安全加载 Ruffle 核心')
  }

  let bytes: ArrayBuffer
  try { bytes = await response.arrayBuffer() }
  catch (error) { throw new Error(`Ruffle WASM 正文不可读：${error instanceof Error ? error.message : String(error)}`) }
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes))
  const actual = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')
  if (actual !== expected) throw new Error(`Ruffle WASM SHA-256 不匹配，已阻止启动：${name}`)

  // fetch 会解开 br/gzip；不能把压缩长度头复制给解码后的字节。
  const headers = new Headers(response.headers)
  headers.delete('content-encoding')
  headers.delete('content-length')
  // Ruffle 的 wasm-bindgen 加载器用 iframe 自己的 `Response` 做 instanceof；主页面构造的同源响应跨 realm 也会判 false。
  return new ResponseCtor(bytes, { status: 200, statusText: response.statusText, headers })
}

function ruffleWasmErrorSummary(error: unknown): string {
  const text = error instanceof Error ? `${error.name || 'Error'}: ${error.message || '(无错误详情)'}` : String(error)
  return text
    .replace(/\b(?:https?|blob):\/\/[^\s"'<>)}\]]+/gi, '[URL]')
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, 240)
}

/**
 * 在 Ruffle 加载器运行前拦住其核心 fetch 与动态 script。只匹配版本目录内的固定清单文件，
 * 不改 SWF、字体和其它外部请求；核心字节只请求一次，SHA-256 和下载并行完成。
 */
export function installRuffleRuntimeIntegrity(
  win: Window & typeof globalThis,
  doc: Document,
  getRoot: () => string,
  getFallbackRoot?: () => string,
  onFallback?: (name: string, primaryUrl: string, fallbackUrl: string) => void,
  onWasmStreamingFallback?: (streamError: string, byteError: string | null) => void,
  options?: {
    preferByteCompilation?: boolean
    onWasmFailure?: (stage: 'fetch' | 'compile', error: unknown) => void
  },
): () => void {
  const reportWasmFailure = (stage: 'fetch' | 'compile', error: unknown) => {
    try { options?.onWasmFailure?.(stage, error) }
    catch { /* 诊断不能阻断核心加载。 */ }
  }
  const originalFetch = win.fetch
  const wasm = win.WebAssembly
  const originalInstantiateStreaming = wasm?.instantiateStreaming
  let wrappedInstantiateStreaming: typeof originalInstantiateStreaming | null = null
  const failedFallbacks = new Set<string>()
  // Ruffle 会把 ruffle.js 的初始地址记作后续 chunk 的 publicPath；适配器切线后，旧地址仍可能继续发请求。
  const initialRoot = getRoot()
  const rootsFor = (rawUrl: string | URL): string[] => {
    const roots = [getRoot(), initialRoot, getFallbackRoot?.() ?? '']
    return [...new Set(roots.filter(Boolean))].filter((root) => runtimeFile(rawUrl, root, doc.baseURI) !== null)
  }
  const wrappedFetch: typeof fetch = async (input, init) => {
    // iframe 与父页面属于不同 JS realm；用结构判断，避免跨 realm 的 Request instanceof 失败后漏验 WASM。
    const requested = input && typeof input === 'object' && 'url' in input
      ? String((input as Request).url)
      : String(input)
    const root = rootsFor(requested)[0]
    const name = root ? runtimeFile(requested, root, doc.baseURI) : null
    if (!root || !name?.endsWith('.wasm')) return originalFetch.call(win, input, init)
    const requestSignal = init?.signal ?? (
      input && typeof input === 'object' && 'signal' in input
        ? (input as Request).signal
        : undefined
    )
    const fallbackRoot = getFallbackRoot?.()
    const fallbackUrl = fallbackRoot
      ? ruffleAssetFallbackUrl(requested, name, root, fallbackRoot, doc.baseURI)
      : null
    try {
      const response = await originalFetch.call(win, input, init)
      // 保持响应对象属于 Ruffle iframe 的 realm，否则它会把 Response 当成 wasm 字节数组而启动失败。
      return await verifyRuffleWasmResponse(response, name, win.Response)
    } catch (primaryError) {
      // 用户取消 / 玩家销毁时不再开启第二条请求；网络、边缘 4xx/5xx 和坏缓存都可改走主站校验同版文件。
      if (!fallbackUrl || failedFallbacks.has(fallbackUrl) || requestSignal?.aborted || (primaryError as { name?: unknown } | null)?.name === 'AbortError') {
        if (!requestSignal?.aborted && (primaryError as { name?: unknown } | null)?.name !== 'AbortError') reportWasmFailure('fetch', primaryError)
        throw primaryError
      }
      try {
        onFallback?.(name, requested, fallbackUrl)
        const fallbackInput = typeof input === 'object' && input !== null && 'url' in input
          ? new win.Request(fallbackUrl, input as Request)
          : fallbackUrl
        const response = await originalFetch.call(win, fallbackInput, init)
        // 备用响应仍走同一份清单与 realm 校验，禁止把未验字节交给 WebAssembly。
        return await verifyRuffleWasmResponse(response, name, win.Response)
      } catch (fallbackError) {
        // 成功过的备用地址仍可用于后续独立加载；只有备用本身也失败时才抑制重复请求。
        failedFallbacks.add(fallbackUrl)
        const failure = new Error(`Ruffle 核心主站回退失败：${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`, { cause: fallbackError })
        ;(failure as Error & { primaryError?: unknown }).primaryError = primaryError
        if (!requestSignal?.aborted) reportWasmFailure('fetch', failure)
        throw failure
      }
    }
  }
  win.fetch = wrappedFetch

  if (wasm && typeof originalInstantiateStreaming === 'function') {
    wrappedInstantiateStreaming = async function(source, imports) {
      if (options?.preferByteCompilation) {
        // WebView 的流式编译可能在正确 MIME 下失败，兼容重试直接使用已校验的完整字节。
        try {
          const resolved = await source
          if (resolved instanceof win.Response) return await wasm.instantiate(await resolved.arrayBuffer(), imports)
          return await originalInstantiateStreaming.call(wasm, resolved, imports)
        } catch (error) {
          reportWasmFailure('compile', error)
          throw error
        }
      }
      // Ruffle 0.7.1 只在 MIME 不正确时会走 arrayBuffer；部分 WebView 对正确 MIME 的流式编译仍会 TypeError。
      // 完整性守卫已核对 WASM 字节，因此只对拿得到同 realm Response 的 TypeError 做一次普通编译回退。
      let response: Response | null = null
      try {
        if (source instanceof win.Response) response = source.clone()
      } catch {
        // 克隆不可用时保留浏览器原生流程，不因诊断守卫改变 Ruffle 的加载结果。
      }
      const reportFallback = (streamError: string, byteError: string | null) => {
        try { onWasmStreamingFallback?.(streamError, byteError) }
        catch { /* 诊断回调不能影响播放器的 WASM 初始化。 */ }
      }
      try {
        return await originalInstantiateStreaming.call(wasm, source, imports)
      } catch (streamError) {
        if (!response || (streamError as { name?: unknown } | null)?.name !== 'TypeError') {
          reportWasmFailure('compile', streamError)
          throw streamError
        }
        try {
          const result = await wasm.instantiate(await response.arrayBuffer(), imports)
          reportFallback(ruffleWasmErrorSummary(streamError), null)
          return result
        } catch (byteError) {
          reportWasmFailure('compile', byteError)
          reportFallback(ruffleWasmErrorSummary(streamError), ruffleWasmErrorSummary(byteError))
          const failure = new Error('Ruffle WASM 流式编译与字节编译均失败', { cause: byteError })
          ;(failure as Error & { streamError?: unknown }).streamError = streamError
          throw failure
        }
      }
    }
    try { wasm.instantiateStreaming = wrappedInstantiateStreaming }
    catch { wrappedInstantiateStreaming = null }
  }

  const scriptPrototype = win.HTMLScriptElement.prototype
  const srcDescriptor = Object.getOwnPropertyDescriptor(scriptPrototype, 'src')
  const originalSetAttribute = scriptPrototype.setAttribute
  const addCoreScriptFallback = (script: HTMLScriptElement, rawUrl: string): void => {
    if (!getFallbackRoot) return
    const root = rootsFor(rawUrl).find((candidate) => candidate !== getFallbackRoot())
    const name = root ? runtimeFile(rawUrl, root, doc.baseURI) : null
    if (!root || !name || !name.startsWith('core.ruffle.') || !name.endsWith('.js')) return
    const fallbackUrl = ruffleAssetFallbackUrl(rawUrl, name, root, getFallbackRoot(), doc.baseURI)
    if (!fallbackUrl) return
    let retried = false
    const retryOnEdgeFailure = (event: Event) => {
      if (retried) return
      retried = true
      // 先截住 Ruffle 自己的 load rejection；只有主站也失败时才把 error 交回引擎。
      event.stopImmediatePropagation()
      onFallback?.(name, rawUrl, fallbackUrl)
      applyRuffleScriptIntegrity(script, fallbackUrl, getFallbackRoot(), doc.baseURI)
      if (srcDescriptor?.set) srcDescriptor.set.call(script, fallbackUrl)
      else originalSetAttribute.call(script, 'src', fallbackUrl)
    }
    script.addEventListener('error', retryOnEdgeFailure, { capture: true, once: true })
  }
  if (srcDescriptor?.set && srcDescriptor.get) {
    Object.defineProperty(scriptPrototype, 'src', {
      configurable: srcDescriptor.configurable,
      enumerable: srcDescriptor.enumerable,
      get() { return srcDescriptor.get!.call(this) },
      set(value: string) {
        const integrityRoot = rootsFor(value)[0]
        if (integrityRoot) applyRuffleScriptIntegrity(this, value, integrityRoot, doc.baseURI)
        addCoreScriptFallback(this, value)
        srcDescriptor.set!.call(this, value)
      },
    })
  }
  scriptPrototype.setAttribute = function(name: string, value: string): void {
    if (name.toLowerCase() === 'src') {
      const integrityRoot = rootsFor(value)[0]
      if (integrityRoot) applyRuffleScriptIntegrity(this, value, integrityRoot, doc.baseURI)
      addCoreScriptFallback(this, value)
    }
    originalSetAttribute.call(this, name, value)
  }

  return () => {
    if (win.fetch === wrappedFetch) win.fetch = originalFetch
    if (wasm && originalInstantiateStreaming && wrappedInstantiateStreaming && wasm.instantiateStreaming === wrappedInstantiateStreaming) {
      wasm.instantiateStreaming = originalInstantiateStreaming
    }
    if (srcDescriptor) Object.defineProperty(scriptPrototype, 'src', srcDescriptor)
    scriptPrototype.setAttribute = originalSetAttribute
  }
}
