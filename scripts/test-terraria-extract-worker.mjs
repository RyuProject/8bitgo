#!/usr/bin/env node

/** Terraria 素材解包 Worker 的 OPFS 写入与失败清理回归。 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const source = readFileSync(join(root, 'public/web/terraria/assets/opfs-write-worker.js'), 'utf8')

function makeDirectory({ supported = true } = {}) {
  const dirs = new Map()
  const files = new Map()
  return {
    dirs,
    files,
    async getDirectoryHandle(name, options = {}) {
      let directory = dirs.get(name)
      if (!directory && options.create) {
        directory = makeDirectory({ supported })
        dirs.set(name, directory)
      }
      if (!directory) throw new DOMException('Missing directory', 'NotFoundError')
      return directory
    },
    async getFileHandle(name, options = {}) {
      let file = files.get(name)
      if (!file && options.create) {
        file = { bytes: new Uint8Array(), locked: false, flushCount: 0 }
        file.handle = {
          async createSyncAccessHandle() {
            if (!supported) throw new DOMException('Sync OPFS is unavailable', 'NotSupportedError')
            if (file.locked) throw new DOMException('File is already locked', 'NoModificationAllowedError')
            file.locked = true
            return {
              truncate(size) {
                const next = new Uint8Array(size)
                next.set(file.bytes.subarray(0, size))
                file.bytes = next
              },
              write(buffer, { at = 0 } = {}) {
                const end = at + buffer.byteLength
                if (end > file.bytes.byteLength) {
                  const next = new Uint8Array(end)
                  next.set(file.bytes)
                  file.bytes = next
                }
                file.bytes.set(buffer, at)
                return buffer.byteLength
              },
              flush() { file.flushCount++ },
              close() { file.locked = false },
            }
          },
        }
        files.set(name, file)
      }
      if (!file) throw new DOMException('Missing file', 'NotFoundError')
      return file.handle
    },
    async removeEntry(name) {
      if (!files.delete(name) && !dirs.delete(name)) throw new DOMException('Missing entry', 'NotFoundError')
    },
  }
}

const opfsRoot = makeDirectory()
function makeWorkerScope(directory) {
  const messages = []
  const scope = {
    self: { postMessage(message) { messages.push(message) } },
    navigator: { storage: { getDirectory: async () => directory } },
    Blob,
    DOMException,
    Uint8Array,
  }
  runInNewContext(source, scope, { filename: 'opfs-write-worker.js' })
  return { scope, latestMessage: () => JSON.parse(JSON.stringify(messages.at(-1))) }
}
const { scope, latestMessage } = makeWorkerScope(opfsRoot)
await scope.self.onmessage({ data: { type: 'probe', id: 1, name: '.terraria-probe' } })
assert.deepEqual(latestMessage(), { type: 'ready', id: 1, supported: true })
assert.equal(opfsRoot.files.has('.terraria-probe'), false, '能力探测不能残留探针文件')

const content = await opfsRoot.getDirectoryHandle('Content', { create: true })
const images = await content.getDirectoryHandle('Images', { create: true })
const existing = await images.getFileHandle('old.bin', { create: true })
const oldWriter = await existing.createSyncAccessHandle()
oldWriter.write(new Uint8Array([99, 99, 99, 99, 99]))
oldWriter.close()
const expected = new Uint8Array([1, 2, 3, 4, 5, 6, 7])
await scope.self.onmessage({ data: {
  type: 'write', id: 2, path: 'Content/Images/old.bin', body: new Blob([expected]),
} })
assert.deepEqual(latestMessage(), { type: 'written', id: 2, bytes: expected.byteLength })
assert.deepEqual([...images.files.get('old.bin').bytes], [...expected], '重写必须截断旧文件并保留精确字节')
assert.equal(images.files.get('old.bin').locked, false, '成功写入后必须释放独占句柄')
assert.equal(images.files.get('old.bin').flushCount, 1, '完成前必须显式刷盘一次')

const brokenBody = { size: 1, stream() { throw new Error('synthetic read failure') } }
await scope.self.onmessage({ data: {
  type: 'write', id: 3, path: 'Content/Images/broken.bin', body: brokenBody,
} })
assert.match(latestMessage().error, /synthetic read failure/)
assert.equal(images.files.get('broken.bin').locked, false, '读流失败后也必须释放独占句柄')

const unsupportedRoot = makeDirectory({ supported: false })
const unsupported = makeWorkerScope(unsupportedRoot)
await unsupported.scope.self.onmessage({ data: { type: 'probe', id: 4, name: '.terraria-probe' } })
assert.equal(unsupported.latestMessage().supported, false, '不支持同步句柄时要告诉页面退回可移植写入')
assert.equal(unsupportedRoot.files.has('.terraria-probe'), false, '失败的能力探测也不能残留探针文件')

console.log('✔ Terraria OPFS Worker：能力回退、覆盖写入和失败清理通过')
