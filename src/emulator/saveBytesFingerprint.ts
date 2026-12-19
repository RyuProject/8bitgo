/** 两组滚动值加长度，分块计算时也保持与整段计算一致。 */
export function createSaveBytesFingerprint() {
  let first = 0x811c9dc5
  let second = 0x9e3779b9
  let length = 0
  return {
    update(bytes: Uint8Array) {
      for (let i = 0; i < bytes.length; i++) {
        first = Math.imul(first ^ bytes[i], 0x01000193)
        second = Math.imul(second ^ bytes[i], 0x85ebca6b)
        second = (second << 13) | (second >>> 19)
      }
      length += bytes.length
    },
    digest() { return `${(first >>> 0).toString(16)}-${length}-${(second >>> 0).toString(16)}` },
  }
}

/** 两组滚动值加长度，供本地存档内容比较使用。 */
export function saveBytesFingerprint(bytes: Uint8Array): string {
  const fingerprint = createSaveBytesFingerprint()
  fingerprint.update(bytes)
  return fingerprint.digest()
}
