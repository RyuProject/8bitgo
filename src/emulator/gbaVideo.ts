/**
 * GBA 固定使用清晰像素画面。
 *
 * 核心输出已经是 240×160 的最终像素帧；整数缩放避免非整数倍率让源像素宽度不一，
 * video_smooth 必须关闭，防止字体、血条和像素边缘被双线性过滤抹糊。
 */

/** 幂等写入 RetroArch 配置，去重是因为不同版本对重复键的优先级不一致。 */
function setCfgValue(config: string, key: string, value: string): string {
  const newline = config.endsWith('\n') ? '\n' : ''
  const lines = config.split(/\r?\n/)
  let found = false
  const next: string[] = []
  for (const line of lines) {
    if (new RegExp(`^\\s*${key}\\s*=`).test(line)) {
      if (!found) next.push(`${key} = ${value}`)
      found = true
      continue
    }
    // split 会把末尾换行变成一个空项，最后统一补回，避免每次应用配置都增加空行。
    if (line || next.length < lines.length - 1) next.push(line)
  }
  if (!found) next.push(`${key} = ${value}`)
  return next.join('\n').replace(/\n+$/, '') + newline
}

export function configureGbaVideo(config: string): string {
  let next = setCfgValue(config, 'video_smooth', 'false')
  next = setCfgValue(next, 'video_scale_integer', 'true')
  return next
}
