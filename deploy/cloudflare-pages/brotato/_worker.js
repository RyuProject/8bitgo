/**
 * 《土豆兄弟》Pages 项目的 Worker：把 pck-chunks/ 下的切片按顺序拼成 /index.pck。
 * Pages 单个文件上限 25MB，而引擎要一份完整的 90MB 资源包。其它路径由 _routes.json 直接走静态文件。
 */
const PCK_BYTES = 90_043_664
const PCK_CHUNKS = 18

async function chunk(request, env, index) {
  const name = `/pck-chunks/part-${String(index).padStart(3, '0')}.bin`
  const response = await env.ASSETS.fetch(new Request(new URL(name, request.url), { signal: request.signal }))
  // Pages 对不存在的路径会回 200 的 index.html，只看状态码会把网页拼进资源包。
  if (!response.ok || !response.body || /text\/html/i.test(response.headers.get('content-type') || '')) {
    await response.body?.cancel()
    throw new Error(`missing ${name}`)
  }
  return response.body.getReader()
}

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname !== '/index.pck') return env.ASSETS.fetch(request)
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405, headers: { allow: 'GET, HEAD' } })
    }
    const headers = {
      'content-type': 'application/octet-stream',
      'cache-control': 'public, max-age=3600, stale-while-revalidate=86400',
      'x-content-type-options': 'nosniff',
    }
    if (request.method === 'HEAD') {
      return new Response(null, { headers: { ...headers, 'content-length': String(PCK_BYTES) } })
    }

    let index = 0
    let reader
    try {
      reader = await chunk(request, env, index)
    } catch {
      return new Response('Game data is unavailable', { status: 502, headers: { 'cache-control': 'no-store' } })
    }
    // 逐块转发，不在内存里攒整片；读不到后续切片时让响应中断，引擎会当下载失败处理。
    const body = new ReadableStream({
      async pull(controller) {
        for (;;) {
          const { done, value } = await reader.read()
          if (!done) return controller.enqueue(value)
          if (++index >= PCK_CHUNKS) return controller.close()
          reader = await chunk(request, env, index)
        }
      },
      cancel(reason) { return reader.cancel(reason) },
    })
    return new Response(body, { headers })
  },
}
