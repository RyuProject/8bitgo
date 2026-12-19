// 只限制连续无数据时间，慢速但持续传输的大文件可以正常完成。
export async function withDistributionIdleTimeout(operation, parentSignal, idleMs = 45_000) {
  parentSignal?.throwIfAborted()
  const controller = new AbortController()
  let timer
  let timedOut = false
  const interrupted = new Promise((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true })
  })
  const abortFromParent = () => controller.abort(parentSignal.reason)
  parentSignal?.addEventListener('abort', abortFromParent, { once: true })
  const touch = () => {
    clearTimeout(timer)
    if (controller.signal.aborted) return
    timer = setTimeout(() => {
      timedOut = true
      controller.abort(new Error('授权资源连接长时间没有数据，请重试。'))
    }, idleMs)
  }
  touch()
  const task = Promise.resolve().then(() => operation(controller.signal, touch))
  try {
    return await Promise.race([task, interrupted])
  } catch (error) {
    if (controller.signal.aborted) {
      // 重试前等旧的写入关闭，避免两个请求同时写同一个续传文件。
      let cleanupTimer
      const finished = await Promise.race([
        task.then(() => true, () => true),
        new Promise((resolve) => { cleanupTimer = setTimeout(() => resolve(false), 5_000) }),
      ])
      clearTimeout(cleanupTimer)
      if (timedOut) {
        const failure = new Error('授权资源连接长时间没有数据，请重试。', { cause: error })
        if (!finished) failure.retryable = false
        throw failure
      }
    }
    parentSignal?.throwIfAborted()
    throw error
  } finally {
    clearTimeout(timer)
    parentSignal?.removeEventListener('abort', abortFromParent)
  }
}
