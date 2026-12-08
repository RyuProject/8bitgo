import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { saveStateArrayBuffer } from '../src/emulator/saveBuffer.ts'

const owned = Uint8Array.from([1, 2, 3])
assert.equal(saveStateArrayBuffer(owned), owned.buffer, '精确独占的状态 buffer 应直接交接')

const source = Uint8Array.from([90, 1, 2, 3, 91])
const view = source.subarray(1, 4)
const exact = saveStateArrayBuffer(view)
assert.notEqual(exact, source.buffer, '非独占视图必须整理为独立 buffer')
assert.equal(exact.byteLength, 3, '整理后的 buffer 不得带上归档头或无关尾部')
assert.deepEqual([...new Uint8Array(exact)], [1, 2, 3], '整理后必须只保留状态正文')

const root = new URL('../', import.meta.url)
const tools = readFileSync(new URL('src/emulator/EmulatorTools.tsx', root), 'utf8')
const dolphin = readFileSync(new URL('src/emulator/adapters/dolphin.ts', root), 'utf8')
const ppsspp = readFileSync(new URL('src/emulator/adapters/ppsspp.ts', root), 'utf8')
const html5 = readFileSync(new URL('src/emulator/adapters/html5.ts', root), 'utf8')
assert.match(tools, /decodeSaveArchiveBlob\(\s*file/, '文件读档必须走先读头、后读正文的 Blob 路径')
assert.match(tools, /if \(r\.ok && r\.where\)[\s\S]*?encodeSaveArchiveBlob\(/, '存储失败后才创建下载归档')
assert.match(dolphin, /request\('load-state', \{ bytes: data \}, \[data\]\)/, 'Dolphin 必须转移而不是复制大型状态')
assert.match(ppsspp, /request\('load-state', \{ data \}, 0, \[data\]\)/, 'PPSSPP 必须转移而不是复制大型状态')
assert.match(html5, /requestSaveBridge\('import', data\)/, 'HTML5 存档桥必须直接转移独占状态 buffer')

console.log('✔ 存档状态 buffer 只在必要时复制，并在 Dolphin / PPSSPP / HTML5 桥之间零拷贝转移')
