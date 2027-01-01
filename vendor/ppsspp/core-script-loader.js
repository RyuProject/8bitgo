/*
  PSP 核心脚本的下载器（由 refresh-ppsspp-script-retry-v40.mjs 注入 host.js）。

  2027-01-02 线上：8bitgo.com 上 95KB 的 PPSSPPSDL.js 挂了 200 多秒，既不 load 也不 error；
  <script> 没有时限，父页面要等 300 秒。改为先用 fetch 取：
    - hedgeMs 内没取完就同时走下一条线路，先到的赢，慢但在推进的那条不中止；
    - 单条线路 idleMs 没有新字节才中止；报错立即换下一条；
    - 每份都核对 SHA-256，不对就当这条线路失败。
  返回 { url, bytes }；url 是取到它的地址，由调用方决定直接执行还是转 blob。
*/
const loadCoreScript = ({ name, sha256, plan, fetchImpl, digest, hedgeMs = 4000, idleMs = 20000, onRetry }) =>
  new Promise((resolve, reject) => {
    const legs = new Set()
    let next = 0
    let settled = false
    let hedgeTimer = 0
    let lastError = null
    const finish = (error, result) => {
      if (settled) return
      settled = true
      clearTimeout(hedgeTimer)
      for (const leg of legs) { clearTimeout(leg.timer); leg.controller.abort() }
      legs.clear()
      if (error) reject(error)
      else resolve(result)
    }
    // 同一条线路的重试要等前一次失败；只有换了域名才值得并行再开一路。
    const canLaunch = () => next < plan.length && ![...legs].some((leg) => leg.url === plan[next].url)
    const armHedge = () => {
      clearTimeout(hedgeTimer)
      if (canLaunch()) hedgeTimer = setTimeout(launch, hedgeMs)
    }
    const launch = () => {
      if (settled || next >= plan.length) return
      const { url, cache } = plan[next++]
      const leg = { url, controller: new AbortController(), timer: 0 }
      if (next > 1) onRetry?.(url, lastError)
      legs.add(leg)
      const touch = () => {
        clearTimeout(leg.timer)
        leg.timer = setTimeout(() => lose(new Error(name + ' 连续 ' + Math.round(idleMs / 1000) + ' 秒没有收到数据')), idleMs)
      }
      const lose = (error) => {
        if (settled || !legs.delete(leg)) return
        clearTimeout(leg.timer)
        leg.controller.abort()
        lastError = error
        if (canLaunch()) launch()
        else if (!legs.size) finish(lastError)
      }
      touch()
      armHedge()
      void (async () => {
        const response = await fetchImpl(url, { credentials: 'same-origin', cache, signal: leg.controller.signal })
        if (!response.ok) throw new Error(name + ' HTTP ' + response.status)
        touch()
        const chunks = []
        let size = 0
        if (response.body?.getReader) {
          const reader = response.body.getReader()
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            chunks.push(value)
            size += value.byteLength
            touch()
          }
        } else {
          const value = new Uint8Array(await response.arrayBuffer())
          chunks.push(value)
          size = value.byteLength
        }
        const bytes = new Uint8Array(size)
        let offset = 0
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
        if (await digest(bytes) !== sha256) throw new Error(name + ' SHA-256 校验失败')
        if (legs.has(leg)) finish(null, { url, bytes })
      })().catch(lose)
    }
    launch()
  })
