#!/usr/bin/env node
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createPlayMemoryCardBatteryFs, createPlayMemoryCardPersistence, decodePlayMemoryCards, encodePlayMemoryCards, PLAY_MEMORY_CARD_SAVE_PATH } from '../src/emulator/playMemoryCards.ts'

class FakeFs {
  constructor() { this.nodes = new Map([['/', { dir: true }]]) }
  mkdir(path) {
    const parent = path.slice(0, path.lastIndexOf('/')) || '/'
    if (!this.nodes.get(parent)?.dir) throw new Error(`ENOENT ${parent}`)
    if (this.nodes.has(path)) throw new Error(`EEXIST ${path}`)
    this.nodes.set(path, { dir: true })
  }
  readdir(path) {
    if (!this.nodes.get(path)?.dir) throw new Error(`ENOTDIR ${path}`)
    const prefix = path === '/' ? '/' : `${path}/`
    return ['.', '..', ...new Set([...this.nodes.keys()]
      .filter((name) => name !== path && name.startsWith(prefix))
      .map((name) => name.slice(prefix.length).split('/')[0]))]
  }
  stat(path) {
    const node = this.nodes.get(path)
    if (!node) throw new Error(`ENOENT ${path}`)
    return { mode: node.dir ? 0o40000 : 0o100000 }
  }
  isDir(mode) { return (mode & 0o170000) === 0o40000 }
  readFile(path) {
    const node = this.nodes.get(path)
    if (!node || node.dir) throw new Error(`ENOENT ${path}`)
    return node.data.slice()
  }
  writeFile(path, data) {
    const parent = path.slice(0, path.lastIndexOf('/')) || '/'
    if (!this.nodes.get(parent)?.dir) throw new Error(`ENOENT ${parent}`)
    this.nodes.set(path, { dir: false, data: Uint8Array.from(data) })
  }
  remove(path) { this.nodes.delete(path) }
}

function makeStorage(initial = null) {
  const values = new Map()
  let seed = initial
  let puts = 0
  let deletes = 0
  return {
    values,
    get: async (key) => {
      if (seed) { values.set(key, seed); seed = null }
      return values.get(key) ?? null
    },
    put: async (key, data) => { puts++; values.set(key, data.slice()); return true },
    delete: async (key) => { deletes++; values.delete(key); return true },
    get puts() { return puts },
    get deletes() { return deletes },
  }
}

const original = encodePlayMemoryCards([
  { path: 'mc0/BASLUS-12345/CONFIG.DAT', data: Uint8Array.from([1, 2, 3, 4]) },
  { path: 'mc1/empty-slot/file', data: Uint8Array.from([8]) },
])
assert.deepEqual(decodePlayMemoryCards(original).map((file) => file.path), [
  'mc0/BASLUS-12345/CONFIG.DAT', 'mc1/empty-slot/file',
])
assert.throws(() => decodePlayMemoryCards(original.subarray(0, original.length - 1)), /长度|校验/)
const corrupt = original.slice()
corrupt[corrupt.length - 5] ^= 0xff
assert.throws(() => decodePlayMemoryCards(corrupt), /校验/)
assert.throws(() => encodePlayMemoryCards([{ path: 'mc0/../../escape', data: new Uint8Array([1]) }]), /路径/)

const storage = makeStorage(original)
const fs = new FakeFs()
const persistence = createPlayMemoryCardPersistence('game', fs, storage)
assert.equal(await persistence.restore(), 'restored')
assert.deepEqual([...fs.readFile('/vfs/mc0/BASLUS-12345/CONFIG.DAT')], [1, 2, 3, 4])
assert.deepEqual([...fs.readFile('/vfs/mc1/empty-slot/file')], [8])
assert.equal(await persistence.flush(), 'unchanged', '未改动的记忆卡不重复写 IndexedDB')
assert.equal(storage.puts, 0)

fs.writeFile('/vfs/mc0/BASLUS-12345/CONFIG.DAT', Uint8Array.from([9, 8, 7]))
assert.equal(await persistence.flush(), 'saved')
assert.equal(storage.puts, 1)
assert.deepEqual([...decodePlayMemoryCards(storage.values.get(persistence.key))[0].data], [9, 8, 7])

fs.remove('/vfs/mc0/BASLUS-12345/CONFIG.DAT')
fs.remove('/vfs/mc1/empty-slot/file')
assert.equal(await persistence.flush(), 'cleared', '玩家清空记忆卡后删除旧快照，避免旧进度复活')
assert.equal(storage.deletes, 1)

const cloudFs = new FakeFs()
const cloudStorage = makeStorage()
const cloudPersistence = createPlayMemoryCardPersistence('cloud-game', cloudFs, cloudStorage)
await cloudPersistence.restore()
const batteryFs = createPlayMemoryCardBatteryFs(cloudPersistence)
const cloudArchive = encodePlayMemoryCards([{ path: 'mc0/BASLUS-99999/PROGRESS', data: Uint8Array.from([4, 5, 6]) }])
assert.equal(batteryFs.analyzePath(PLAY_MEMORY_CARD_SAVE_PATH).exists, false)
batteryFs.writeFile(PLAY_MEMORY_CARD_SAVE_PATH, cloudArchive)
assert.equal(batteryFs.analyzePath(PLAY_MEMORY_CARD_SAVE_PATH).exists, true)
assert.deepEqual([...batteryFs.readFile(PLAY_MEMORY_CARD_SAVE_PATH)], [...cloudArchive])
assert.equal(await cloudPersistence.flush(), 'saved', '云端恢复后先固化到本机 IndexedDB')
const cloudConflictPath = `${PLAY_MEMORY_CARD_SAVE_PATH}.cloud-123.bak`
batteryFs.writeFile(cloudConflictPath, cloudArchive)
await new Promise((resolve) => setTimeout(resolve, 0))
assert.ok([...cloudStorage.values.keys()].some((key) => key.startsWith(`${cloudPersistence.key}:conflict:`)),
  '云端冲突副本必须另存到本机，不能被当前进度覆盖')

const noSlug = createPlayMemoryCardPersistence(undefined, new FakeFs(), storage)
assert.equal(await noSlug.restore(), 'disabled')
assert.equal(await noSlug.flush(), 'unchanged')

const hangingStorage = {
  get: () => new Promise(() => {}),
  put: () => new Promise(() => {}),
  delete: () => new Promise(() => {}),
}
const bounded = createPlayMemoryCardPersistence('slow-idb', new FakeFs(), hangingStorage, { readMs: 5, writeMs: 5 })
assert.equal(await bounded.restore(), 'unavailable', 'IndexedDB 卡住时开局必须有界继续')
const boundedFs = new FakeFs()
const boundedWithFiles = createPlayMemoryCardPersistence('slow-write', boundedFs, hangingStorage, { readMs: 5, writeMs: 5 })
await boundedWithFiles.restore()
boundedFs.writeFile('/vfs/mc0/save.bin', Uint8Array.from([1]))
assert.equal(await boundedWithFiles.flush(), 'failed', 'IndexedDB 挂起不能永久卡住后续自动存档')

const adapter = readFileSync(new URL('../src/emulator/adapters/play.ts', import.meta.url), 'utf8')
assert.match(adapter, /createPlayMemoryCardPersistence\(options\.gameSlug/)
assert.ok(adapter.indexOf('await memoryCardPersistence.restore()') < adapter.indexOf("instance.ccall('initVm'"),
  '必须在 PS2 VM 读取记忆卡目录之前恢复本机快照')
assert.match(adapter, /setInterval\(\(\) => \{ void flushMemoryCards\(false\) \}, 10_000\)/)
assert.match(adapter, /setInterval\(\(\) => \{ void flushMemoryCards\(true\) \}, 30_000\)/)
assert.match(adapter, /addEventListener\('pagehide', onMemoryCardPageHide\)/)
assert.match(adapter, /module\?\.pauseMainLoop\?\.\(\)[\s\S]*?flushMemoryCards\(true\)[\s\S]*?module = null/)

console.log('✔ Play! PS2 记忆卡：浏览器恢复、目录往返、脏写去重、删除同步、损坏保护与生命周期冒烟通过')
