import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { isSafeJarName } from '../server/src/j2me-name.js'

assert.equal(isSafeJarName('仙剑奇侠传-2004.zh-Hans.jar'), true, '中文 JAR 文件名必须能到达 R2 代理')
assert.equal(isSafeJarName("L'Épée de feu (France).jar"), true, '带重音符号和空格的法文文件名必须可用')
assert.equal(isSafeJarName('Cafe\u0301.jar'), true, '组合字符形式的重音也必须保留')
assert.equal(isSafeJarName('tmp-0123456789abcdef0123456789abcdef.jar'), true, '临时上传文件名维持兼容')
assert.equal(isSafeJarName('../escape.jar'), false, '不能把路径穿越传给代理')
assert.equal(isSafeJarName('folder\\escape.jar'), false, '反斜线也不能成为路径分隔符')
assert.equal(isSafeJarName('unsafe\u0000.jar'), false, '控制字符不能进入请求路径')
assert.equal(isSafeJarName(`${'界'.repeat(240)}.jar`), false, '超长文件名应在发起上游请求前拒绝')
assert.equal(isSafeJarName('.jar'), false, '扩展名不能代替文件名主体')

const proxySource = readFileSync(new URL('../server/src/j2me.js', import.meta.url), 'utf8')
assert.match(proxySource, /import \{ isSafeJarName \} from '\.\/j2me-name\.js'/, 'JAR 代理必须导入同一套安全校验')
assert.match(proxySource, /if \(!isSafeJarName\(name\)\) return res\.status\(400\)/, '真实 JAR 路由必须使用 Unicode 安全校验')

console.log('✓ J2ME JAR 文件名允许 Unicode，同时阻止路径穿越与畸形输入')
