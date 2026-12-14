import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { extractTarOptimized } from './terraria-web/extract-tar.js'

class FakeParser extends EventEmitter {}

function makeArchive(entries) {
  const parser = new FakeParser()
  const source = {
    pipe(target) {
      let index = 0
      const next = () => {
        if (index >= entries.length) {
          target.emit('finish')
          return
        }
        const entry = entries[index++]
        const bytes = new TextEncoder().encode(entry.content ?? '')
        const stream = new ReadableStream({
          start(controller) {
            if (bytes.byteLength) controller.enqueue(bytes)
            controller.close()
          },
        })
        target.emit('entry', {
          name: entry.name,
          type: entry.type ?? 'file',
          size: bytes.byteLength,
        }, stream, (error) => {
          if (error) {
            target.emit('error', error)
            return
          }
          setTimeout(next, 0)
        })
      }
      setTimeout(next, 0)
      return target
    },
  }
  return { parser, source }
}

function makeOpfs({ failName = '' } = {}) {
  const files = new Map()
  const directories = new Map([['', { name: 'pack' }]])
  let directoryLookups = 0
  let activeWrites = 0
  let maxActiveWrites = 0
  const root = {
    name: 'pack',
    async getDirectoryHandle(name) {
      directoryLookups++
      const key = name
      if (!directories.has(key)) directories.set(key, makeDirectory(key))
      return directories.get(key)
    },
    async getFileHandle(name) {
      return makeFileHandle(name)
    },
  }

  function makeDirectory(path) {
    return {
      name: path.split('/').at(-1),
      async getDirectoryHandle(name) {
        const key = `${path}/${name}`
        directoryLookups++
        if (!directories.has(key)) directories.set(key, makeDirectory(key))
        return directories.get(key)
      },
      async getFileHandle(name) {
        return makeFileHandle(`${path}/${name}`)
      },
    }
  }

  function makeFileHandle(path) {
    return {
      async createWritable() {
        if (failName && path.endsWith(failName)) throw new Error(`write failed: ${path}`)
        const chunks = []
        return new WritableStream({
          async write(chunk) {
            activeWrites++
            maxActiveWrites = Math.max(maxActiveWrites, activeWrites)
            await new Promise((resolve) => setTimeout(resolve, 12))
            chunks.push(new Uint8Array(chunk))
            activeWrites--
          },
          close() {
            files.set(path, Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))))
          },
        })
      },
    }
  }

  return {
    root,
    files,
    get directoryLookups() { return directoryLookups },
    get maxActiveWrites() { return maxActiveWrites },
  }
}

async function run(entries, opfs) {
  const { parser, source } = makeArchive(entries)
  return extractTarOptimized(
    {},
    opfs.root,
    () => {},
    { tar: { extract: () => parser }, fromWeb: () => source, toWeb: (stream) => stream },
  )
}

const opfs = makeOpfs()
await run([
  { name: 'pack/Content/Images/a.bin', content: 'alpha' },
  { name: 'pack/Content/Images/b.bin', content: 'bravo' },
  { name: 'pack/Content/Images/c.bin', content: 'charlie' },
  { name: 'pack/Content/Sounds/', type: 'directory' },
  { name: 'pack/Content/Sounds/music.bin', content: 'music' },
], opfs)
assert.equal(opfs.files.get('Content/Images/a.bin')?.toString(), 'alpha')
assert.equal(opfs.files.get('Content/Images/b.bin')?.toString(), 'bravo')
assert.equal(opfs.files.get('Content/Sounds/music.bin')?.toString(), 'music')
assert.ok(opfs.maxActiveWrites > 1, 'separate small files should write concurrently')
assert.ok(opfs.maxActiveWrites <= 8, 'parallel write count must stay bounded')
assert.equal(opfs.directoryLookups, 3, 'each nested directory should be looked up only once')

const failingOpfs = makeOpfs({ failName: 'broken.bin' })
await assert.rejects(
  run([{ name: 'pack/Content/broken.bin', content: 'broken' }], failingOpfs),
  /write failed/,
)

console.log('✔ Terraria TAR extraction overlaps small-file writes, caches directories, and reports write failures')
