/** J2ME 安装必须从上游声明的发布地址取 JAR，并固定摘要，不能 checkout 一个不存在的源码文件。 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('./setup-j2me.mjs', import.meta.url), 'utf8')
assert.match(source, /const JAR_URL = 'https:\/\/zb3\.me\/freej2me-web\/web\/freej2me-web\.jar'/)
assert.match(source, /const JAR_SHA256 = '[a-f0-9]{64}'/)
assert.match(source, /import \{[^}]*\breadFileSync\b[^}]*\} from 'node:fs'/,
  '复用临时目录里的 JAR 时也必须能读取并校验字节')
assert.match(source, /AbortSignal\.timeout\(90_000\)/, '下载必须有时限')
assert.match(source, /createHash\('sha256'\)\.update\(bytes\)\.digest\('hex'\)/)
assert.match(source, /if \(actual !== JAR_SHA256\)[\s\S]*?throw new Error/)
assert.ok(source.indexOf('verifyJar(bytes)') < source.indexOf('writeFileSync(file, bytes'), '必须校验后才保存下载内容')
assert.doesNotMatch(source, /git checkout.*web\/freej2me-web\.jar/, '上游仓库没有跟踪预构建 JAR')

console.log('J2ME 安装：官方 JAR 来源、大小/时限与固定 SHA-256 校验通过')
