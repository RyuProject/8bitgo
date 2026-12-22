/** 街机整机状态可能远大于普通主机快照，低内存设备仍需限制同时驻留的副本。 */
export const MAX_ARCADE_EXPANDED_SAVE_BYTES = 256 * 1024 * 1024

export function deviceSaveByteLimit(base: number, constrained: number): number {
  if (typeof navigator === 'undefined') return base
  const nav = navigator as Navigator & { deviceMemory?: number; userAgentData?: { mobile?: boolean } }
  const mobile = nav.userAgentData?.mobile === true
    || /Android|iPhone|iPad|iPod|Mobile/i.test(nav.userAgent || '')
    || (nav.platform === 'MacIntel' && nav.maxTouchPoints > 1)
  const lowMemory = Number.isFinite(nav.deviceMemory) && Number(nav.deviceMemory) <= 4
  return mobile || lowMemory ? Math.min(base, constrained) : base
}

/** 浏览器端压缩档展开后也占用完整内存，读档和写档使用相同预算。 */
export function arcadeSaveByteLimit(): number {
  return deviceSaveByteLimit(MAX_ARCADE_EXPANDED_SAVE_BYTES, 64 * 1024 * 1024)
}
