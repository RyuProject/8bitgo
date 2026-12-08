/** EmulatorJS 的 loadState 会回报核心是否真正接受存档，不能把调用完成当成读档成功。 */
export function restoreEjsState(
  manager: { loadState?: (state: Uint8Array) => unknown } | null | undefined,
  state: Uint8Array,
): boolean {
  if (!state?.byteLength || typeof manager?.loadState !== 'function') return false
  return manager.loadState(state) === true
}
