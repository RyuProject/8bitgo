/** 后台资源包：占位大小、线程阻塞等待、按需触发、失败按缺失处理；并核对 v42 各包拼回来与 v41 整包逐文件一致。 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Worker } from 'node:worker_threads'

const source = readFileSync(new URL('../vendor/ppsspp/late-assets.js', import.meta.url), 'utf8')
const createLateAssets = new Function(`${source}\nreturn createLateAssets`)()
const dir = new URL('../public/ppsspp/v0dbfaca/v42/', import.meta.url)
const host = readFileSync(new URL('host.js', dir), 'utf8')
const script = readFileSync(new URL('PPSSPPSDL.js', dir), 'utf8')
assert.ok(host.includes(source.trimEnd().replace(/^(?=.)/gm, '  ')), '发布的 host.js 必须带当前这份后台资源代码')

function fakeFs() {
  const files = new Map()
  return { files, createDataFile(path, _, contents) { files.set(path, { contents, usedBytes: contents.length }) },
    lookupPath: path => ({ node: files.get(path) }), unlink(path) { if (!files.delete(path)) throw new Error('ENOENT') } }
}
const manifest = { root: '/r/assets/', packs: [
  { id: 'vfpu', name: 'v.data', bytes: 5, files: [['vfpu/a', 0, 2], ['vfpu/b', 2, 5]] },
  { id: 'fonts', name: 'f.data', bytes: 3, files: [['font/j', 0, 3]] },
] }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
// 用胶水里真正发布的那个函数，在真线程上等。
const awaitSource = /function pspAwaitLateAsset\(path\)\{.*?return true\}(?=function ___syscall_openat)/.exec(script)[0]
const openInThread = (shared, path) => new Promise((resolve, reject) => {
  const worker = new Worker(`const { parentPort, workerData } = require('node:worker_threads');globalThis.__8bitgoPspLateAssets=workerData.shared;${awaitSource}
    const t=Date.now();const ok=pspAwaitLateAsset(workerData.path);parentPort.postMessage({ok,ms:Date.now()-t})`, { eval: true, workerData: { shared, path } })
  worker.once('message', resolve); worker.once('error', reject)
})
{
  const fs = fakeFs(), loads = []
  const late = createLateAssets({ manifest, pollMs: 5, load: async pack => { loads.push(pack.id); await sleep(150); return new Uint8Array([1, 2, 3, 4, 5]).slice(0, pack.bytes).buffer } })
  late.install(fs)
  assert.equal(fs.files.get('/r/assets/font/j').usedBytes, 3, '占位文件的大小必须正确，核心靠 stat 判断资源目录')
  assert.deepEqual(loads, [], '没人要就不下')
  const waited = await openInThread(late.shared, '/r//assets/font/j')
  assert.equal(waited.ok, true); assert.ok(waited.ms >= 100, '内容没到之前打开必须等')
  assert.deepEqual(loads, ['fonts'], '线程在等时立即触发下载')
  assert.deepEqual([...fs.files.get('/r/assets/font/j').contents], [1, 2, 3])
  await Promise.all([late.start('vfpu'), late.start('vfpu')])
  assert.deepEqual(loads, ['fonts', 'vfpu'], '同一包只下一次')
  assert.deepEqual([...fs.files.get('/r/assets/vfpu/b').contents], [3, 4, 5])
  assert.ok((await openInThread(late.shared, '/r/assets/vfpu/a')).ms < 50)
  assert.equal((await openInThread(late.shared, '/home/save')).ok, true, '其它文件不受影响')
  late.dispose()
}
{
  const fs = fakeFs()
  const late = createLateAssets({ manifest, pollMs: 5, load: async () => { throw new Error('断网') } })
  late.install(fs)
  assert.equal((await openInThread(late.shared, '/r/assets/font/j')).ok, true, '失败也要放行线程')
  assert.ok(!fs.files.has('/r/assets/font/j'), '下载失败删掉占位，核心按文件缺失处理')
  late.dispose()
}
{
  const parse = (url, name) => { const text = readFileSync(new URL(url + 'PPSSPPSDL.js', import.meta.url), 'utf8'); const data = readFileSync(new URL(url + name, import.meta.url))
    return new Map([.../files:(\[\{filename:[^\]]+\]),remote/.exec(text)[1].matchAll(/filename:"([^"]+)",start:([\de]+),end:([\de]+)/g)].map(m => [m[1], data.subarray(+m[2], +m[3])])) }
  const whole = parse('../public/ppsspp/v0dbfaca/v41/', 'PPSSPPSDL.data')
  const split = parse('../public/ppsspp/v0dbfaca/v42/', 'PPSSPPSDL.data')
  const late = JSON.parse(/const LATE_ASSETS = (.*)\n/.exec(host)[1])
  for (const pack of late.packs) { const data = readFileSync(new URL(pack.name, dir)); for (const [path, from, to] of pack.files) split.set(late.root + path, data.subarray(from, to)) }
  assert.equal(split.size, whole.size)
  for (const [path, bytes] of whole) assert.ok(split.get(path)?.equals(bytes), `${path} 拆包后内容变了`)
}
console.log('✓ PSP 后台资源包：占位、等待、按需触发、失败放行和拆包逐文件一致')
