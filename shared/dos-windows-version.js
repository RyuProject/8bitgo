/**
 * 系统盘是哪一代 Windows，以镜像文件名为准，后台下拉框只在文件名看不出来时才算数。
 *
 * 为什么不能只信下拉框：它默认是 9x，管理员选了 Win3.11 系统盘却忘了改它时，播放器会在
 * Program Manager 里找「开始菜单」。Win3.x 桌面的非背景像素约 53%，超过 9x 判据的上限，
 * 桌面永远「没画好」，一个键都不敲，玩家对着加载遮罩干等几分钟（2027-01-02《Zeek The Geek
 * Part Two》：5 秒下完，之后 55 秒没有任何进展）。
 *
 * 前后端共用：播放器、后台表单和服务端的读写映射必须得出同一个结论。
 */
export function dosWindowsVersionForSystem(system, configured) {
  const fallback = configured === '3x' || configured === '9x' ? configured : undefined
  const file = String(system ?? '').split(/[?#]/)[0].split('/').pop() ?? ''
  // 要求 win 前面不是字母，免得 darwin3 之类的名字误中
  const match = /(?:^|[^a-z])win(?:dows)?[-_ .]?(3(?:\.?1{1,2}|x)?|95|98(?:se)?|me)(?![0-9a-z])/i.exec(file)
  if (!match) return fallback
  return match[1].startsWith('3') ? '3x' : '9x'
}
