/**
 * GBA 低能力浏览器的运行时选择。
 *
 * 正常设备继续走 EmulatorJS / mGBA。浏览器缺少 WebGL、WebAssembly 或新版语法时，统一改用 gbajs2-fix。
 */
export type GbaFallbackRuntime = 'gbajs2'

/**
 * 常规 mGBA 与 gbajs2-fix 都带 HLE BIOS，不应把平台 BIOS 的远端可用性变成开局前置条件。
 */
export function usesBuiltInGbaHleBios(platform: string, core: string): boolean {
  return platform === 'gba' && (core === 'mgba' || core === 'gbajs2')
}

export function gbaFallbackRuntime({
  webglUnavailable,
  wasmUnavailable,
  modernSyntaxUnavailable,
}: {
  webglUnavailable?: boolean
  wasmUnavailable?: boolean
  modernSyntaxUnavailable?: boolean
}): GbaFallbackRuntime | null {
  // 同一套 Canvas 2D 纯 JS 核心覆盖低能力浏览器，避免把单机游戏送到需要 BIOS 的旧运行时。
  if (webglUnavailable || wasmUnavailable || modernSyntaxUnavailable) return 'gbajs2'
  // 能力完整时始终使用 EmulatorJS，避免后台旧覆盖值把常规用户切回兼容核心。
  return null
}
