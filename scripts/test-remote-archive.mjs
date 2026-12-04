/** 外层 ZIP → 单个 ROM → 玩家缓存；测试只用自造的假 ROM，不访问外网。 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { build } from 'esbuild'

globalThis.__archiveCache = new Map()
const built = await build({
  stdin: {
    contents: "export { loadRemoteArchiveRom } from './src/emulator/remoteArchive.ts'; export { crc32, appendZipEntries } from './src/lib/unzip.ts'",
    resolveDir: process.cwd(), sourcefile: 'remote-archive-test-entry.ts', loader: 'ts',
  },
  bundle: true, write: false, platform: 'node', format: 'esm', logLevel: 'silent',
  // 依赖链里的 romHosts.ts 在模块顶层读 import.meta.env.VITE_*；node 里没有这个对象，
  // 不替换就在 import 时直接 TypeError。给空对象，地址走源码默认值，不随本机 .env 漂移。
  define: { 'import.meta.env': '{}' },
  plugins: [{
    name: 'memory-cache',
    setup(buildApi) {
      buildApi.onResolve({ filter: /^@\// }, (args) => ({ path: path.join(process.cwd(), 'src', `${args.path.slice(2)}.ts`) }))
      buildApi.onResolve({ filter: /^\.\/romCache$/ }, (args) =>
        args.importer.endsWith('/remoteArchive.ts') ? { path: 'fake', namespace: 'cache-test' } : undefined)
      buildApi.onLoad({ filter: /.*/, namespace: 'cache-test' }, () => ({
        contents: `export const romCacheKey = u => /[?&]romv=/.test(u.split('#')[0]) || /[&#](?:v|romv)=/.test(u) ? u : '';
          export const romCacheGetBlob = async k => globalThis.__archiveCache.get(k) ?? null;
          export const romCacheDelete = async k => { globalThis.__archiveCache.delete(k) };
          export const romCachePutBlob = async (k, b) => { globalThis.__archiveCache.set(k, b) };`,
        loader: 'js',
      }))
    },
  }],
})
const { loadRemoteArchiveRom, crc32, appendZipEntries } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].contents).toString('base64')}`)

function zip(name, body, method = 8, badCrc = false, declaredSize = body.length) {
  const label = Buffer.from(name)
  const payload = method === 8 ? deflateRawSync(body) : body
  const checksum = badCrc ? 1 : crc32(body)
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt16LE(method, 8)
  local.writeUInt32LE(checksum, 14)
  local.writeUInt32LE(payload.length, 18)
  local.writeUInt32LE(declaredSize, 22)
  local.writeUInt16LE(label.length, 26)
  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(20, 4)
  central.writeUInt16LE(20, 6)
  central.writeUInt16LE(method, 10)
  central.writeUInt32LE(checksum, 16)
  central.writeUInt32LE(payload.length, 20)
  central.writeUInt32LE(declaredSize, 24)
  central.writeUInt16LE(label.length, 28)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(1, 8)
  end.writeUInt16LE(1, 10)
  end.writeUInt32LE(central.length + label.length, 12)
  end.writeUInt32LE(local.length + label.length + payload.length, 16)
  return Buffer.concat([local, label, payload, central, label, end])
}

const rom = Buffer.from([0x4e, 0x45, 0x53, 0x1a, ...Array(12).fill(0)])
assert.equal(
  crc32(new Uint8Array([4, 5]), crc32(new Uint8Array([1, 2, 3]))),
  crc32(new Uint8Array([1, 2, 3, 4, 5])),
  'CRC-32 必须能按流分块延续',
)
let body = zip('folder/game.nes', rom)
const requests = []
globalThis.fetch = async (url, options) => {
  requests.push({ url, cache: options?.cache, range: options?.headers?.Range })
  return new Response(body, { headers: { 'content-type': 'application/zip', 'content-length': String(body.length) } })
}
const base = 'https://files.example.com/outer.zip?token=abc#rom=folder%2Fgame.nes'
const first = await loadRemoteArchiveRom(`${base}&v=1`)
assert.equal(first.name, 'game.nes')
assert.equal(first.fromCache, false)
assert.deepEqual(Buffer.from(await first.blob.arrayBuffer()), rom)
assert.deepEqual(requests, [{ url: 'https://files.example.com/outer.zip?token=abc', cache: 'no-store', range: 'bytes=0-8388607' }], '版本化 ZIP 要先探测 Range；fragment 不能发给外站，外层也不留 HTTP 缓存')
const second = await loadRemoteArchiveRom(`${base}&v=1`)
assert.equal(second.fromCache, true)
assert.equal(requests.length, 1, '命中玩家缓存不能再次下载外层 ZIP')
globalThis.__archiveCache.set(`${base}&v=1`, new Blob(['broken']))
const validateRom = async blob => assert.deepEqual(Buffer.from(await blob.arrayBuffer()), rom)
const oldWarn = console.warn
const warnings = []
console.warn = (...args) => { warnings.push(args) }
let repaired
try {
  repaired = await loadRemoteArchiveRom(`${base}&v=1`, undefined, undefined, validateRom)
} finally {
  console.warn = oldWarn
}
assert.equal(repaired.fromCache, false, '坏缓存必须回源，不能当作命中')
assert.equal(requests.length, 2, '坏缓存只回源一次')
assert.equal(warnings.length, 1, '清除坏缓存时应留下可诊断记录')
assert.equal((await loadRemoteArchiveRom(`${base}&v=1`, undefined, undefined, validateRom)).fromCache, true)
await loadRemoteArchiveRom(`${base}&v=2`)
assert.equal(requests.length, 3, '版本变更必须重新下载')
await loadRemoteArchiveRom(base)
await loadRemoteArchiveRom(base)
assert.equal(requests.length, 5, '无 ETag/手工版本时不能留下无法失效的缓存')
assert.equal(requests[3].range, undefined, '无版本的外站 ZIP 保持单次 GET，不能复用旧分片')
assert.equal(requests[4].range, undefined, '无版本地址反复打开也不能偷偷启用断点拼接')
await assert.rejects(loadRemoteArchiveRom(`${base.replace('game.nes', 'missing.nes')}&v=3`), /找不到 ROM/)
body = zip('folder/game.nes', rom, 8, true)
await assert.rejects(loadRemoteArchiveRom(`${base}&v=4`), /校验失败/)
body = zip('folder/game.nes', rom, 8, false, 513 * 1024 * 1024)
await assert.rejects(loadRemoteArchiveRom(`${base}&v=5`), /过大|超过/)
body = zip('folder/movie.swf', Buffer.from([1]), 8, false, 3 * 1024 * 1024)
await assert.rejects(
  loadRemoteArchiveRom('https://files.example.com/outer.zip#rom=folder%2Fmovie.swf', undefined, undefined, undefined, 2 * 1024 * 1024),
  /超过 2 MiB/,
  'Flash ZIP 成员的中央目录大小必须在 inflate 分配前按运行时预算拒绝',
)
await assert.rejects(loadRemoteArchiveRom('https://files.example.com/outer.zip#rom=../bad.nes'), /路径无效/)
body = zip('folder/actual.nds', rom)
const auto = 'https://files.example.com/hash.nds.zip#rom=auto&v=1'
const autoFirst = await loadRemoteArchiveRom(auto)
assert.equal(autoFirst.name, 'hash.nds', '自动模式的运行时文件名从外层双后缀稳定推导')
assert.equal((await loadRemoteArchiveRom(auto)).name, 'hash.nds', '缓存命中后文件名不能漂移')
const raw = body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
body = Buffer.from(appendZipEntries(raw, [{ name: 'other.nds', data: new Uint8Array(rom) }]))
await assert.rejects(loadRemoteArchiveRom('https://files.example.com/hash.nds.zip#rom=auto&v=2'), /多个 \.nds/)
await assert.rejects(loadRemoteArchiveRom('https://files.example.com/outer.zip#rom=auto&v=1'), /自动识别需要/)
body = zip('folder/stored.nes', rom, 0)
const storedUrl = 'https://files.example.com/outer.zip#rom=folder%2Fstored.nes&v=7'
assert.deepEqual(Buffer.from(await (await loadRemoteArchiveRom(storedUrl)).blob.arrayBuffer()), rom, 'stored ZIP 成员也要流式校验 CRC')
body = zip('folder/stored.nes', rom, 0, true)
await assert.rejects(loadRemoteArchiveRom(storedUrl.replace('v=7', 'v=8')), /校验失败/)
globalThis.fetch = async () => { throw new TypeError('Failed to fetch') }
await assert.rejects(loadRemoteArchiveRom(`${base}&v=6`), /跨域 GET/)
console.log('remote archive: 解包、CRC、坏缓存回源、缓存失效与大小限制通过')
