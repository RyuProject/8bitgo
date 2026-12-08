/** 临时存储故障只延迟入库，不应把仍可恢复的 ROM 当作坏文件丢给人工。 */
export function isTransientStorageStatus(status) {
  const code = Number(status)
  return code === 408 || code === 425 || code === 429 || (code >= 500 && code <= 599)
}

export function retryableImportError(message, { status = 503, code = 'storage_temporarily_unavailable', cause } = {}) {
  const error = new Error(message, cause ? { cause } : undefined)
  error.status = status
  error.code = code
  error.retryable = true
  return error
}

export function isRetryableImportError(error) {
  return error?.retryable === true
}

/** 已带 requestId / requestSignature 的 R2 完成请求可幂等重放；短退避能接住合并成功但响应丢失的情况。 */
export async function retryImportOperation(operation, { attempts = 3, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  const maxAttempts = Math.max(1, Math.min(5, Math.trunc(Number(attempts) || 1)))
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try { return await operation() }
    catch (error) {
      if (!isRetryableImportError(error) || attempt + 1 >= maxAttempts) throw error
      await wait(Math.min(4000, 500 * (2 ** attempt)))
    }
  }
}

/** 部署重启时只恢复整份报告都由临时 R2 读错误组成的旧任务，避免绕过真正的文件校验错误。 */
export function isTransientValidationReport(report) {
  let value = report
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { return false }
  }
  const errors = value?.errors
  return Array.isArray(errors) && errors.length > 0 && errors.every((item) =>
    typeof item?.message === 'string' && /^私有暂存文件读取失败（(?:408|425|429|5\d\d)）$/.test(item.message))
}

/** 连续故障最多等三十分钟重试一次；任务保留到自己的过期时间，不删除暂存文件。 */
export function importRetryDelayMinutes(attempts) {
  const count = Math.max(1, Math.min(5, Math.trunc(Number(attempts) || 1)))
  return Math.min(30, 2 ** count)
}
