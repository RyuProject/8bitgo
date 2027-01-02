/** PSP 系统语言跟随 ROM 语言（src/emulator/pspLanguage.ts → 桥的 GameLanguage）。 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { pspSystemLanguage } from '../src/emulator/pspLanguage.ts'
import { PPSSPP_RUNTIME_GENERATION } from '../src/emulator/paths.ts'
import { ROM_LANGS } from '../src/config/languages.ts'

assert.equal(pspSystemLanguage('en', 'zh-CN'), 1, '中文浏览器开英文 ROM 必须用英文，否则《DJ Max Hot Tunes》跳过片头后卡死')
assert.equal(pspSystemLanguage('ja', 'zh-CN'), 0)
assert.equal(pspSystemLanguage('zh-Hans', 'en-US'), 11)
assert.equal(pspSystemLanguage('zh-Hant', 'en-US'), 10)
for (const browser of ['fr-FR', 'de', 'es-MX', 'it-IT']) {
  assert.equal(pspSystemLanguage('en', browser), undefined, `${browser}：欧版多语言光盘照旧显示本国文字`)
}
assert.equal(pspSystemLanguage('ja', 'fr-FR'), 0, '例外只给英文 ROM')
assert.equal(pspSystemLanguage(undefined, 'zh-CN'), undefined, '本地文件不知道语言，跟随浏览器')
assert.equal(pspSystemLanguage('toString', 'en'), undefined)
for (const lang of ROM_LANGS) assert.ok(Number.isInteger(pspSystemLanguage(lang, 'zh-CN')), `${lang} 没有对应的 PSP 语言`)

const host = readFileSync(new URL(`../public/ppsspp/v0dbfaca/${PPSSPP_RUNTIME_GENERATION}/host.js`, import.meta.url), 'utf8')
const systemLanguage = new Function(`${/const systemLanguage = .*\n/.exec(host)[0]}return systemLanguage`)()
assert.deepEqual([0, 1, 11].map(systemLanguage), [0, 1, 11])
assert.deepEqual([undefined, 12, -2, 1.5, '1', '1\n[CPU]'].map(systemLanguage), [-1, -1, -1, -1, -1, -1], '只接受固件语言编号')
assert.match(host, /\[SystemParam\]\nGameLanguage = \$\{systemLanguage\(language\)\}/)
for (const type of ['mount-local', 'mount-remote']) {
  assert.match(host, new RegExp(`=== '${type}'\\) void start\\(\\{.*language: message\\.language`))
}
const adapter = readFileSync(new URL('../src/emulator/adapters/ppsspp.ts', import.meta.url), 'utf8')
assert.equal(adapter.match(/stateId, language \}/g)?.length, 2, '流式和整包两条路都要带上语言')
console.log('✓ PSP 系统语言跟随 ROM 语言')
