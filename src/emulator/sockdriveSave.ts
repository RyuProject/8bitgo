/**
 * 流式游戏的盘面差异由工作线程交回。超时后仍接收并保存迟到的结果，
 * 因为引擎可能已读走这次改动。连续保存共用读取，写入期间再补取一次。
 */
export function createSockdriveSaveRunner<T>(
  capture: () => Promise<Uint8Array | null>,
  store: (bytes: Uint8Array) => Promise<T>,
  timeoutMs = 60_000,
): () => Promise<T | null> {
  let inFlight: Promise<T | null> | null = null
  let capturing: Promise<Uint8Array | null> | null = null
  let visible: Promise<T | null> | null = null
  let trailing: Promise<T | null> | null = null
  let storing = false

  const observe = (task: Promise<T | null>, input: Promise<Uint8Array | null>) => {
    let timer: ReturnType<typeof setTimeout>
    const result = new Promise<T | null>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('读取游戏磁盘进度超时，恢复后会继续保存')), timeoutMs)
      void input.then(
        () => { clearTimeout(timer); void task.then(resolve, reject) },
        (error: unknown) => { clearTimeout(timer); reject(error) },
      )
    })
    visible = result
    const clear = () => { if (visible === result) visible = null }
    void result.then(clear, clear)
    return result
  }

  const run = (): Promise<T | null> => {
    if (inFlight) {
      if (!storing) return visible ?? observe(inFlight, capturing!)
      // 写入期间玩家可能又在游戏里存了新档，补做一次最新盘面快照。
      if (!trailing) {
        trailing = inFlight.catch(() => null).then(() => {
          trailing = null
          return run()
        })
      }
      return trailing
    }
    const input = Promise.resolve().then(capture)
    capturing = input
    const task = input.then(async (bytes) => {
      if (!bytes?.length) return null
      storing = true
      return store(bytes)
    }).finally(() => {
      inFlight = null
      capturing = null
      storing = false
    })
    // 超时后调用方可能已离开，后台保存失败仍须有人接收。
    void task.catch(() => {})
    inFlight = task
    return observe(task, input)
  }
  return run
}
