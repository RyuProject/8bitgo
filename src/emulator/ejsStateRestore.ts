/** EmulatorJS 的 loadState 按公开接口不返回成功位；底层数字状态即使为 0 也可能已提交恢复任务。 */
export function restoreEjsState(
  manager: { loadState?: (state: Uint8Array) => unknown } | null | undefined,
  state: Uint8Array,
): boolean {
  if (!state?.byteLength || typeof manager?.loadState !== 'function') return false
  manager.loadState(state)
  return true
}
