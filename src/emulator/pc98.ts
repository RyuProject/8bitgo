/**
 * PC-98 在站内仍归属 DOS 分类；这里仅识别其软盘和硬盘启动镜像。
 *
 * 这个小模块刻意不依赖 js-dos 打包器。播放器在选择本地文件时也要判断扩展名，
 * 若从主播放器入口引入 ZIP 读写实现，会让所有平台都多下载一份无关代码。
 */
const PC98_FDI_EXT = /\.fdi$/i
const PC98_HDI_EXT = /\.hdi$/i

export type Pc98DiskKind = 'fdi' | 'hdi'

export function pc98DiskKind(name: string): Pc98DiskKind | undefined {
  const leaf = String(name ?? '').split(/[\\/]/).pop() ?? ''
  if (PC98_FDI_EXT.test(leaf)) return 'fdi'
  if (PC98_HDI_EXT.test(leaf)) return 'hdi'
  return undefined
}

export function isPc98FdiFileName(name: string): boolean {
  return pc98DiskKind(name) === 'fdi'
}

export function isPc98DiskFileName(name: string): boolean {
  return pc98DiskKind(name) !== undefined
}
