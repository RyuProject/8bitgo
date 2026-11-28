/** 解析 HTTP 头里的存档序号；缺省 0 仅为旧客户端保留兼容。 */
export function parseNetplayStateRevision(value) {
  if (value === undefined || value === null) return { valid: true, provided: false, revision: 0 }
  if (typeof value !== 'string' || !/^[1-9]\d{0,15}$/.test(value)) return { valid: false, provided: true, revision: 0 }
  const revision = Number(value)
  return { valid: Number.isSafeInteger(revision), provided: true, revision }
}

/** 同一房主令牌只接受严格递增序号；换房主后允许新队列从 1 开始。 */
export function isStaleNetplayStateRevision(room, writerDigest, incoming) {
  if (room.stateWriterDigest !== writerDigest) return false
  const saved = Number.isSafeInteger(room.stateRevision) && room.stateRevision >= 0 ? room.stateRevision : 0
  return incoming.provided ? incoming.revision <= saved : saved > 0
}
