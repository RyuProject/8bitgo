/**
 * 只把真实加载器回调转成看门狗进展；定时心跳会掩盖卡死，不能使用。
 */
export function createStartupProgressReporter({
  report,
  shouldReport,
  now = () => performance.now(),
  intervalMs = 1000,
}) {
  let lastReportAt = -Infinity
  return () => {
    try {
      if (!shouldReport()) return false
      const current = now()
      if (!Number.isFinite(current) || current - lastReportAt < intervalMs) return false
      lastReportAt = current
      report()
      return true
    } catch {
      // 父页可能正卸载；启动进度通知失败不能中断游戏资源读取。
      return false
    }
  }
}
