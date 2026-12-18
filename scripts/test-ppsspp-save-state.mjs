import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import {
  createPspPersistence,
  createPspSaveOperations,
  installPspIdbfsGuard,
  planPspPersist,
  pspStateChecksum,
  trackPspNativeSlot,
  waitPspDeadline,
} from '../vendor/ppsspp/web-save-bridge.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const paths = readFileSync(join(root, 'src/emulator/paths.ts'), 'utf8')
const version = /PPSSPP_VERSION\s*=\s*'([^']+)'/.exec(paths)?.[1]
const generation = /PPSSPP_RUNTIME_GENERATION\s*=\s*'(v\d+)'/.exec(paths)?.[1]
assert.ok(version && generation)
const host = readFileSync(join(root, 'public/ppsspp', 'v' + version, generation, 'host.js'), 'utf8')
const start = host.indexOf('  const nativeCommand =')
const end = host.indexOf('  const start = async', start)
assert.ok(start >= 0 && end > start, '必须测试发布目录中的实际存档桥')
const bridge = host.slice(start, end)
const SAVE_ROOT = '/home/web_user/.config/ppsspp'
const dir = SAVE_ROOT + '/PSP/PPSSPP_STATE/'
const slot = dir + 'GAMEA_1.00_0.ppst'
const other = dir + 'GAMEB_1.00_0.ppst'
const undo = slot.replace('.ppst', '.undo.ppst')
const shot = slot.replace('.ppst', '.jpg')
const bytes = (values) => Uint8Array.from(values)
const missing = () => Object.assign(new Error('missing'), { code: 'ENOENT' })

function harness({ initial = [1, 2, 3], delay = 0, timeout = 1000 } = {}) {
  const files = new Map([[other, bytes([90, 91])]])
  if (initial) files.set(slot, bytes(initial))
  files.set(undo, bytes([20, 21]))
  files.set(shot, bytes([30, 31]))
  const FS = {
    stat(path) {
      if (!files.has(path)) throw missing()
      return { size: files.get(path).length }
    },
    readFile(path) {
      if (!files.has(path)) throw missing()
      return files.get(path).slice()
    },
    writeFile(path, data) {
      const stream = this.open(path, 'w')
      if (stream.path !== '/dev/null') files.set(stream.path, bytes(data))
    },
    open(path, flags) {
      if (flags === 'w' && path !== '/dev/null') files.set(path, bytes([]))
      return { path }
    },
    rename(from, to) {
      if (!files.has(from)) throw missing()
      files.set(to, files.get(from))
      files.delete(from)
    },
    unlink(path) {
      if (!files.delete(path)) throw missing()
    },
  }
  let api
  let failLoad = false
  let loaded
  let syncs = 0
  const warnings = []
  const commands = []
  const window = {
    setTimeout,
    clearTimeout,
    clearInterval,
    Module: {
      __ppssppBridgeSetCommand(command) {
        commands.push(command)
        setTimeout(() => {
          if (command === 1) {
            const tmp = slot + '.tmp'
            FS.writeFile(tmp, bytes([7, 8, 9]))
            if (files.has(undo)) FS.unlink(undo)
            if (files.has(slot)) FS.rename(slot, undo)
            FS.writeFile(shot, bytes([40, 41]))
            FS.rename(tmp, slot)
            api.completeNative(1)
          } else {
            if (failLoad) api.completeNative(-1)
            else {
              loaded = FS.readFile(slot)
              api.completeNative(1)
            }
          }
        }, delay)
        return true
      },
    },
  }
  const context = {
    window, FS, SAVE_ROOT, STATE_MAGIC: '8BGPSP1\n', STATE_FORMAT: '8bitgo-ppsspp-state',
    MAX_STATE_BYTES: 96 * 1024 * 1024, NATIVE_TIMEOUT_MS: timeout, saveIdentity: 'game-a',
    TextEncoder, TextDecoder, ArrayBuffer, DataView, Uint8Array, Uint32Array, Date, Promise, Error,
    createPspSaveOperations, pspStateChecksum, waitPspDeadline,
    persistence: { idle: () => Promise.resolve(true) }, saveSyncEnabled: true,
    syncSaves: () => { if (!context.saveSyncEnabled) return Promise.resolve(false); syncs++; return Promise.resolve(true) },
    saveWarning: (message) => warnings.push(message), syncTimer: 0,
  }
  api = vm.runInNewContext(
    'let nativePending = null; let saveOperations = null;\n' + bridge +
      '\n;({ exportState, importState, encodeState, decodeState, saveOperations, completeNative: (status) => nativePending?.finish(status) })',
    context,
    { filename: 'ppsspp-v35-save-bridge.js' },
  )
  return { ...api, FS, files, commands, warnings, get loaded() { return loaded }, get syncs() { return syncs },
    get syncEnabled() { return context.saveSyncEnabled }, failLoad() { failLoad = true } }
}

const game = harness()
const exported = await game.exportState()
assert.deepEqual([...game.decodeState(exported)], [7, 8, 9])
assert.deepEqual([...game.files.get(other)], [90, 91], '其它游戏较新的槽位不能被选中')
assert.deepEqual([...game.files.get(slot)], [1, 2, 3], '导出不能覆盖原生槽位')
assert.deepEqual([...game.files.get(undo)], [20, 21], '导出不能覆盖原生撤销槽')
assert.deepEqual([...game.files.get(shot)], [30, 31], '导出恢复原生缩略图')
assert.equal(game.syncs, 1)
assert.equal(pspStateChecksum(bytes([1, 2, 3])), '55bc801d')
const corrupt = exported.slice()
corrupt[corrupt.length - 1] ^= 1
assert.throws(() => game.decodeState(corrupt), /内容损坏/)
const foreign = harness().encodeState(slot, bytes([1]))
const headerLength = new DataView(foreign.buffer).getUint32(8, true)
const legacyHeader = JSON.parse(new TextDecoder().decode(foreign.subarray(12, 12 + headerLength)))
legacyHeader.version = 1
delete legacyHeader.checksum
const header = new TextEncoder().encode(JSON.stringify(legacyHeader))
const legacy = new Uint8Array(12 + header.length + 1)
legacy.set(foreign.subarray(0, 8))
new DataView(legacy.buffer).setUint32(8, header.length, true)
legacy.set(header, 12)
legacy[legacy.length - 1] = 1
assert.deepEqual([...game.decodeState(legacy)], [1], '旧版即时存档仍可读')

const imported = harness()
await imported.importState(exported)
assert.deepEqual([...imported.loaded], [7, 8, 9])
assert.deepEqual([...imported.files.get(slot)], [1, 2, 3], '导入不能覆盖原生槽位')
assert.equal(imported.syncs, 1)
const thumbnail = harness()
await thumbnail.exportState()
thumbnail.FS.writeFile(shot, bytes([99]))
assert.deepEqual([...thumbnail.files.get(shot)], [30, 31], '迟到的截图不能覆盖原生缩略图')
thumbnail.FS.writeFile(slot, bytes([1, 2, 3, 4]))
thumbnail.FS.writeFile(shot, bytes([50]))
assert.deepEqual([...thumbnail.files.get(shot)], [50], '原生槽位更新后允许写入新缩略图')
const restoreFailure = harness()
const writeFile = restoreFailure.FS.writeFile
restoreFailure.FS.writeFile = function (path, data) {
  if (path === slot && data[0] === 1) throw new Error('无法恢复槽位')
  return writeFile.call(this, path, data)
}
assert.ok((await restoreFailure.exportState()).byteLength, '恢复失败时仍应允许导出已生成的进度')
assert.equal(restoreFailure.syncEnabled, false, '恢复失败后禁止覆盖持久化副本')
assert.equal(restoreFailure.syncs, 0)
assert.match(restoreFailure.warnings.join(' '), /停止写回/)
const failed = harness()
failed.failLoad()
await assert.rejects(failed.importState(exported), /操作失败/)
assert.deepEqual([...failed.files.get(slot)], [1, 2, 3], '读档失败恢复原来的槽位')
assert.equal(failed.syncs, 0)
const fresh = harness({ initial: null })
fresh.failLoad()
await assert.rejects(fresh.importState(exported), /操作失败/)
assert.equal(fresh.files.has(slot), false, '失败时清理探测新建的槽位')
const late = harness({ delay: 40, timeout: 5 })
await assert.rejects(late.importState(exported), /超时/)
assert.equal(late.saveOperations.busy, true)
await assert.rejects(late.exportState(), /另一个存档操作/)
await late.saveOperations.idle()
assert.deepEqual([...late.files.get(slot)], [1, 2, 3], '迟到的原生操作结束后恢复旧槽')
assert.equal(late.saveOperations.busy, false)

const e = (timestamp) => ({ timestamp })
const plan = planPspPersist(
  { a: e(2), old: e(1), fresh: e(3) },
  { a: e(5), old: e(4), removed: e(2), other: e(9) },
  { a: e(1), old: e(1), removed: e(2) },
  { a: e(1), old: e(1), removed: e(2) },
)
assert.equal(plan.conflicts, 1)
assert.deepEqual(Object.keys(plan.writes), ['fresh'])
assert.equal(plan.nextRemote.old.timestamp, 4, '旧标签页不能回滚其它标签页的文件')
assert.equal(plan.nextRemote.other.timestamp, 9)
assert.equal(plan.nextRemote.removed, undefined, '本标签页确实删除且远端未改变时才删除')
const stale = planPspPersist({ x: e(2) }, { x: e(5) }, { x: e(1) }, { x: e(5) })
assert.equal(stale.nextRemote.x.timestamp, 5, '见过的新远端不能被旧内存覆盖')
const staleDelete = planPspPersist({}, { x: e(5) }, { x: e(1) }, { x: e(5) })
assert.equal(staleDelete.nextRemote.x.timestamp, 5, '删除旧内存不能删掉另一标签页的新档')
const laterStale = planPspPersist({ x: e(10) }, { x: e(5) }, { x: e(1) }, { x: e(5) })
assert.equal(laterStale.conflicts, 1, '旧副本即使时间更晚也不能覆盖远端的新版本')
const deletedElsewhere = planPspPersist({ x: e(10) }, {}, { x: e(1) }, { x: e(1) })
assert.equal(deletedElsewhere.conflicts, 1, '其它标签页删除后不能恢复旧副本')
const tree = planPspPersist({}, { dir: e(1), 'dir/new': e(2) }, { dir: e(1) }, { dir: e(1) })
assert.equal(tree.nextRemote.dir.timestamp, 1, '保留其它标签页新增文件的父目录')
const missingParent = planPspPersist({ '/root/dir': e(1), '/root/dir/sub': e(2), '/root/dir/sub/file': e(3) }, {},
  { '/root/dir': e(1) }, { '/root/dir': e(1) })
assert.deepEqual(missingParent.writes, {}, '目录在其它标签页被删除时不能创建孤立文件')
assert.equal(missingParent.conflicts, 2)
let reconciled
const idbfs = {
  reconcile(src, dst, cb) { reconciled = { src, dst }; cb(null) },
  syncfs() {}, getLocalSet() {}, getDB() {}, loadLocalEntry() {},
}
assert.equal(installPspIdbfsGuard(idbfs, () => {}), true)
idbfs.reconcile({ type: 'remote', entries: { x: e(1) } }, { type: 'local', entries: {} }, (err) => assert.equal(err, null))
idbfs.reconcile({ type: 'local', entries: { x: e(1) } }, { type: 'remote', entries: { x: e(2), y: e(3) } }, (err) => assert.match(err.message, /事务/))
assert.equal(reconciled.src.type, 'remote', '缺少数据库事务时不能绕过保护回写')
assert.equal(installPspIdbfsGuard({}, () => {}), false)

const callbacks = []
const warnings = []
const persistence = createPspPersistence({
  getFs: () => ({ syncfs: (_direction, cb) => callbacks.push(cb) }),
  enabled: () => true,
  warn: (message) => warnings.push(message),
})
const first = persistence.sync()
await Promise.resolve()
const second = persistence.sync()
assert.equal(callbacks.length, 1, '同步期间不能并发启动第二次写入')
callbacks.shift()(null)
await new Promise((resolve) => setTimeout(resolve, 0))
assert.equal(callbacks.length, 1, '期间的新写入需要再次冲刷')
callbacks.shift()(new Error('disk full'))
assert.equal(await first, false)
assert.equal(await second, false)
assert.equal(warnings.length, 1)
const boundaryCallbacks = []
const boundary = createPspPersistence({
  getFs: () => ({ syncfs: (_direction, cb) => boundaryCallbacks.push(cb) }),
  enabled: () => true, warn: () => {},
})
const boundaryFirst = boundary.sync()
await Promise.resolve()
boundaryCallbacks.shift()(null)
let boundarySecond
queueMicrotask(() => { boundarySecond = boundary.sync() })
await new Promise((resolve) => setTimeout(resolve, 0))
assert.equal(boundaryCallbacks.length, 1, '同步结算边界的冲刷请求不能丢失')
boundaryCallbacks.shift()(null)
assert.equal(await boundaryFirst, true)
assert.equal(await boundarySecond, true)
assert.equal(await waitPspDeadline(new Promise(() => {}), 1, false), false)
console.log('✔ PPSSPP 即时存档、槽位回滚、迟到回调、跨标签页同步和写入失败回归通过')
