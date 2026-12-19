import { createSaveBytesFingerprint } from './saveBytesFingerprint'

/**
 * 本地影片可能同名，也可能改名后再次打开。按完整内容分档，分块计算摘要避免大 SWF 再分配整份副本。
 * 老浏览器无法计算摘要时仍允许游玩，但存读档界面需要提示玩家核对。
 */
export async function flashLocalSaveIdentity(
  data: ArrayBuffer,
  subtle: SubtleCrypto | undefined = globalThis.crypto?.subtle,
  signal?: AbortSignal,
): Promise<{ id: string; fingerprint: string; uncertain: boolean }> {
  const checkAbort = () => {
    if (signal?.aborted) throw new DOMException('已取消', 'AbortError')
  }
  checkAbort()
  const bytes = new Uint8Array(data)
  if (subtle) {
    try {
      const chunkBytes = 1024 * 1024
      const count = Math.ceil(bytes.length / chunkBytes)
      const prefix = new TextEncoder().encode(`8bitgo-flash-v2:${bytes.length}:${chunkBytes}:`)
      const material = new Uint8Array(prefix.length + count * 32)
      material.set(prefix)
      // 最多四块并行，减少大影片等待时间，同时限制 Web Crypto 的临时副本。
      let next = 0
      await Promise.all(Array.from({ length: Math.min(4, count) }, async () => {
        while (next < count) {
          checkAbort()
          const i = next++
          const digest = await subtle.digest('SHA-256', bytes.subarray(i * chunkBytes, (i + 1) * chunkBytes))
          checkAbort()
          material.set(new Uint8Array(digest), prefix.length + i * 32)
        }
      }))
      checkAbort()
      const digest = new Uint8Array(await subtle.digest('SHA-256', material))
      checkAbort()
      const fingerprint = [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('')
      return { id: `local:flash-v2:${fingerprint}`, fingerprint: `flash-v2:${fingerprint}`, uncertain: false }
    } catch {
      checkAbort()
      // 部分 WebView 暴露了摘要接口却在调用时拒绝，仍可用本地指纹继续游玩。
    }
  }
  // 摘要接口不可用的旧浏览器也可能打开大影片。分段计算并允许取消，避免开局时长时间卡住页面。
  const fallback = createSaveBytesFingerprint()
  const sliceBytes = 2 * 1024 * 1024
  for (let offset = 0; offset < bytes.length; offset += sliceBytes) {
    checkAbort()
    fallback.update(bytes.subarray(offset, offset + sliceBytes))
    if (offset + sliceBytes < bytes.length) await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }
  checkAbort()
  const fingerprint = fallback.digest()
  return { id: `local:flash-fallback:${fingerprint}`, fingerprint: `flash-fallback:${fingerprint}`, uncertain: true }
}
