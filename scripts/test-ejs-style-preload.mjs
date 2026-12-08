/** 确保引擎把并行预热的 CSS preload 升级为实际样式表，避免空转预加载和重复请求。 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const loader = readFileSync(new URL('../public/emulatorjs/loader.js', import.meta.url), 'utf8')
const start = loader.indexOf('function loadStyle(file) {')
const end = loader.indexOf('\nasync function filesMissing(file)', start)
assert.ok(start >= 0 && end > start, '必须能定位 loader 的样式加载函数')

function createDocument(links = []) {
  const appended = []
  return {
    baseURI: 'https://8bitgo.com/player/',
    head: { appendChild: (link) => appended.push(link) },
    querySelectorAll: () => links.filter((link) => link.rel === 'preload' && link.as === 'style'),
    createElement: () => ({ removeAttribute(name) { delete this[name] } }),
    appended,
  }
}

function getLoadStyle(document) {
  const context = {
    document,
    URL,
    resolvePath: () => 'https://8bitgo.com/emulatorjs/emulator.min.css?v=abc123.e1',
    filesMissing: async () => {},
  }
  runInNewContext(`${loader.slice(start, end)}\nthis.loadStyle = loadStyle`, context)
  return context.loadStyle
}

let settled = false
const preloaded = {
  rel: 'preload',
  as: 'style',
  href: 'https://8bitgo.com/emulatorjs/emulator.min.css?v=abc123.e1',
  sheet: null,
  removeAttribute(name) { delete this[name] },
}
const preloadDoc = createDocument([preloaded])
const preloadPromise = getLoadStyle(preloadDoc)('emulator.min.css').then(() => { settled = true })
assert.equal(preloaded.rel, 'stylesheet', '应将预加载链接升级成实际样式表')
assert.equal(preloaded.as, undefined, '样式表不应保留 preload 的 as 属性')
assert.equal(preloadDoc.appended.length, 0, '应复用原链接，避免第二次请求')
assert.equal(settled, false, '样式尚未加载时应等待 load 事件')
preloaded.onload()
await preloadPromise
assert.equal(settled, true, '样式加载完成后应继续启动')

const loadedPreload = {
  rel: 'preload', as: 'style',
  href: 'https://8bitgo.com/emulatorjs/emulator.min.css?v=abc123.e1',
  sheet: {}, removeAttribute(name) { delete this[name] },
}
await getLoadStyle(createDocument([loadedPreload]))('emulator.min.css')

const ordinaryDoc = createDocument()
const ordinaryPromise = getLoadStyle(ordinaryDoc)('emulator.min.css')
assert.equal(ordinaryDoc.appended.length, 1, '没有 preload 时仍应创建样式表链接')
assert.equal(ordinaryDoc.appended[0].rel, 'stylesheet')
assert.equal(ordinaryDoc.appended[0].href, 'https://8bitgo.com/emulatorjs/emulator.min.css?v=abc123.e1')
ordinaryDoc.appended[0].onload()
await ordinaryPromise

const minimalDomDoc = createDocument()
delete minimalDomDoc.querySelectorAll
const minimalDomPromise = getLoadStyle(minimalDomDoc)('emulator.min.css')
assert.equal(minimalDomDoc.appended.length, 1, '没有查询接口的精简 DOM 环境仍可加载样式')
minimalDomDoc.appended[0].onload()
await minimalDomPromise

console.log('EmulatorJS CSS preload 复用检查通过')
