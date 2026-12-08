/** 接管状态必须先交给引擎；EmulatorJS 的底层数字返回值不能可靠表示恢复是否完成。 */
export function restoreNetplayState(
  manager: { loadState?: (state: Uint8Array) => unknown } | null | undefined,
  state: Uint8Array,
): string | null {
  if (!state?.byteLength) return '接管存档为空'
  if (typeof manager?.loadState !== 'function') return '接管存档加载器不可用'

  try {
    // melonDS 同核心状态实测返回 0 后仍恢复了保存画面；只把同步异常视为提交失败。
    manager.loadState(state)
  } catch (error) {
    const reason = error instanceof Error ? error.message.slice(0, 240) : String(error).slice(0, 240)
    return `接管存档载入失败：${reason}`
  }

  return null
}
