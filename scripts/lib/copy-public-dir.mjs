/** 构建时复制 public/，但跳过只需软链的大目录；全程只读，不移动任何正在对外服务的文件。 */
import { copyFileSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'

/**
 * @param {string} srcDir
 * @param {string} destDir
 * @param {readonly string[]} skip 相对 srcDir 的目录，用 / 分隔
 */
export function copyPublicDir(srcDir, destDir, skip, rel = '') {
  const here = path.join(srcDir, rel)
  mkdirSync(path.join(destDir, rel), { recursive: true })
  for (const name of readdirSync(here)) {
    const child = rel ? `${rel}/${name}` : name
    if (skip.includes(child)) continue
    if (statSync(path.join(srcDir, child)).isDirectory()) copyPublicDir(srcDir, destDir, skip, child)
    else copyFileSync(path.join(srcDir, child), path.join(destDir, child))
  }
}
