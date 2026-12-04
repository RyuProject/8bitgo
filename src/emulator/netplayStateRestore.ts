/** 房间接管读档必须确认核心成功；否则后续状态上传可能用旧画面覆盖房主进度。 */
export function restoreNetplayState(
  manager: { loadState?: (state: Uint8Array) => unknown } | null | undefined,
  state: Uint8Array,
): string | null {
  if (!state?.byteLength) return '接管存档为空'
  if (typeof manager?.loadState !== 'function') return '接管存档加载器不可用'

  try {
    // EmulatorJS 的 libretro load_state 以布尔值回报 retro_unserialize；undefined / false 都须失败关闭。
    if (manager.loadState(state) !== true) return '模拟器核心未确认载入接管存档'
  } catch (error) {
    const reason = error instanceof Error ? error.message.slice(0, 240) : String(error).slice(0, 240)
    return `接管存档载入失败：${reason}`
  }

  return null
}
