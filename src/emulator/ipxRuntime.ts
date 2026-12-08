/** js-dos 的别名查询 / 注册 / 对端握手由远端事件完成；弱网或信令中断时必须有界结束。 */
export class IpxOperationTimeout extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'IpxOperationTimeout'
  }
}

export function withIpxTimeout<T>(operation: Promise<T>, message: string, timeoutMs = 20_000): Promise<T> {
  let timer = 0
  const timeout = new Promise<never>((_, reject) => {
    timer = window.setTimeout(() => reject(new IpxOperationTimeout(message)), timeoutMs)
  })
  return Promise.race([operation, timeout]).finally(() => window.clearTimeout(timer))
}

/** 别名注册可能同步抛错，也可能超时后才成功；两种失败都要撤销，迟到成功还需再撤一次。 */
export async function registerIpxAliasWithTimeout(
  network: { registerAlias: (alias: string) => Promise<void>; unregisterAlias: (alias: string) => void },
  alias: string,
  timeoutMs = 20_000,
): Promise<void> {
  let registration: Promise<void> | null = null
  try {
    // Promise.resolve 也接住意外的 then getter 异常，避免留下一半初始化状态。
    registration = Promise.resolve(network.registerAlias(alias))
    await withIpxTimeout(registration, 'IPX 房间注册超时，请检查网络后重试', timeoutMs)
  } catch (error) {
    try { network.unregisterAlias(alias) } catch { /* 底层网络已关闭时仍需保留原始失败原因 */ }
    if (error instanceof IpxOperationTimeout && registration) {
      void registration.then(() => {
        try { network.unregisterAlias(alias) } catch { /* 迟到回包时网络可能已关闭 */ }
      }, () => {})
    }
    throw error
  }
}
