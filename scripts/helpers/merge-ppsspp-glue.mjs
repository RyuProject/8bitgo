/**
 * 把已发布胶水里的全部站内补丁搬到重新编译出来的 PPSSPPSDL.js 上。
 *
 * 历次 refresh 脚本只改胶水，补丁散在十几个版本里；重编后逐个重放很容易漏。这里做三方合并：
 * base 是当年同一份源码编译出来的胶水，ours 是线上胶水，theirs 是新编译的胶水。
 * 压缩代码只有一行，先按语句边界拆行；任何冲突都直接失败，绝不猜。
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const START = '/* 8BITGO_PSP_RANGE_READ_AHEAD_START */'
const LEGACY_START = '/*\n * 8BitGo PPSSPP Range 顺序预读层。'
const ANCHOR = 'var Fetch={async openDatabase'
const BREAK = '\u0001\n'

/** 读盘层整段由 vendor 源码重新注入，不参与合并；早期版本没有边界标记，靠它后面的 Fetch 锚点收口。 */
const stripReadAhead = (text) => {
  let from = text.indexOf(START)
  if (from < 0) from = text.indexOf(LEGACY_START)
  if (from < 0) return text
  const to = text.indexOf(ANCHOR, from)
  if (to < 0 || text.indexOf(START, from + 1) >= 0) throw new Error('读盘层边界不完整')
  return text.slice(0, from) + text.slice(to)
}
const split = text => {
  if (text.includes('\u0001')) throw new Error('胶水里出现了保留字符')
  return text.replace(/[;{},]/g, mark => mark + BREAK)
}
const join_ = text => text.replaceAll(BREAK, '')

export function mergePpssppGlue({ base, ours, theirs }) {
  const dir = mkdtempSync(join(tmpdir(), 'ppsspp-glue-'))
  try {
    const paths = Object.entries({ ours, base, theirs }).map(([name, text]) => {
      const path = join(dir, name)
      const lines = split(stripReadAhead(text))
      if (join_(lines) !== stripReadAhead(text)) throw new Error('拆行不可逆')
      writeFileSync(path, lines)
      return path
    })
    let merged
    try {
      merged = execFileSync('git', ['merge-file', '-p', ...paths], { encoding: 'utf8', maxBuffer: 1 << 28 })
    } catch (error) {
      throw new Error(`胶水合并有 ${error.status} 处冲突：\n` + String(error.stdout).match(/<<<<<<<[\s\S]*?>>>>>>>[^\n]*/g)?.slice(0, 5).join('\n').slice(0, 4000))
    }
    return join_(merged)
  } finally { rmSync(dir, { recursive: true, force: true }) }
}
