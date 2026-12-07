/**
 * GBA 低能力浏览器的运行时选择。
 *
 * 正常设备继续走 EmulatorJS / mGBA。只有浏览器无法创建 WebGL 时，改用 Canvas 2D 的 gbajs2-fix。
 * 缺少 WebAssembly 或无法解析 EmulatorJS 核心语法时仍保留 IodineGBA 兼容路径。
 */
export type GbaFallbackRuntime = 'gbajs2' | 'iodinegba'

/**
 * 常规 mGBA 与 gbajs2-fix 都带 HLE BIOS，不应把平台 BIOS 的远端可用性变成开局前置条件。
 * GBA 平台 BIOS 仅供保留的 IodineGBA 旧环境 / 电缆兼容核心使用。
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
  // IodineGBA 经过站点 legacy 构建且源码只要求 ES2015；旧浏览器即使有 WASM，也解析不了原样发布的 EJS 核心。
  // 这时改用纯 JS 路径可以免去必然的语法错误，BIOS 缺失则由适配器给出可操作的配置提示。
  if (webglUnavailable) return 'gbajs2'
  if (wasmUnavailable || modernSyntaxUnavailable) return 'iodinegba'
  // 能力完整时始终使用 EmulatorJS，避免后台旧覆盖值把常规用户切回兼容核心。
  return null
}
