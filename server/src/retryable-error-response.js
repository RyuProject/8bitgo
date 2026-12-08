/** 把可恢复故障安全地告诉 API 客户端；内部存储错误正文只留在服务端日志。 */
export function retryableErrorResponse(error) {
  if (error?.retryable !== true) return null
  const upstreamStatus = Number(error.status)
  const status = [408, 425, 429].includes(upstreamStatus) ? upstreamStatus : 503
  const rawCode = String(error.code || '')
  const code = /^[a-z0-9_-]{1,64}$/i.test(rawCode) ? rawCode : 'temporarily_unavailable'
  return {
    status,
    retryAfterSeconds: 2,
    body: { error: '服务暂时不可用，请保留上传信息后重试', code, retryable: true },
  }
}
