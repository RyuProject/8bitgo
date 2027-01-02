/** PSP 播放框架打不开（部署期 404、被拦）时：马上识别、收尾不抛错，不能让整页崩掉。 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { isBrokenPspFrame } from '../src/emulator/pspFrame.ts'

const frame = (URL, hasStatus) => ({ contentDocument: { URL, getElementById: (id) => (hasStatus && id === 'status' ? {} : null) } })
assert.equal(isBrokenPspFrame(frame('https://8bitgo.com/ppsspp/index.html', true)), false)
assert.equal(isBrokenPspFrame(frame('about:blank', false)), false, '插入时的空白页 load 不算失败')
assert.equal(isBrokenPspFrame(frame('https://8bitgo.com/ppsspp/index.html', false)), true, '返回了别的页面')
assert.equal(isBrokenPspFrame({ contentDocument: null }), true, '跨源错误页')
assert.equal(isBrokenPspFrame({ get contentDocument() { throw new Error('SecurityError') } }), true)

const paths = readFileSync(new URL('../src/emulator/paths.ts', import.meta.url), 'utf8')
const generation = /PPSSPP_RUNTIME_GENERATION = '(v\d+)'/.exec(paths)[1]
const page = readFileSync(new URL(`../public/ppsspp/v0dbfaca/${generation}/index.html`, import.meta.url), 'utf8')
assert.match(page, /id="status"/, '桥页面必须自带 #status，否则正常加载也会被当成失败')

const adapter = readFileSync(new URL('../src/emulator/adapters/ppsspp.ts', import.meta.url), 'utf8')
assert.match(adapter, /try \{\s*shutdown = \(iframe\.contentWindow[^\n]*__8bitgoPspShutdown\s*\} catch/)
const player = readFileSync(new URL('../src/emulator/EmulatorPlayer.tsx', import.meta.url), 'utf8')
assert.match(player, /try \{\s*handle\?\.destroy\(\)\s*\} catch/, '卸载阶段的收尾错误不能冒泡到 React')
console.log('✅ PSP 播放框架失败识别与安全收尾')
