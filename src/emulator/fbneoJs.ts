import type { PlatformId } from '@/types'

/** 纯 JS 包来自默认 FBNeo 的 legacy 构建，专用驱动不能混用。 */
export const FBNEO_JS_ASSET = 'fbneo-js-legacy-wasm.data'

export function canUseFbneoJs(platform: PlatformId, core?: string | null): boolean {
  return platform === 'arcade' && (!core || core === 'arcade' || core === 'fbneo')
}
