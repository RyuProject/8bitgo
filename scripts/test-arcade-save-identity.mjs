/** 街机存档必须同时区分游戏、核心与 ROM，旧档仍要能定位。 */
import assert from 'node:assert/strict'
import { arcadeBiosFingerprint, arcadeCoreAssetFromLog, arcadeCoreBuild, arcadeRomFingerprint, arcadeSaveBuildPrefix, arcadeSaveContextFingerprint, arcadeSaveKeyForCore, isArcadeSaveFamilyKey, legacyArcadeBuildPrefix, legacyArcadeSaveKey, legacyArcadeSaveKeys, parseArcadeSaveKey } from '../src/emulator/arcadeSaveKey.ts'
import { arcadeStateShape, copyEjsManagerState, createArcadeLoadPlayback, createArcadeStateLoader, hasEjsManagerState, loadEjsState, matchesArcadeStateSize, snapshotEjsManagerState } from '../src/emulator/ejsState.ts'
import { createSaveOperationGate } from '../src/emulator/saveOperationGate.ts'
import { arcadeSaveCompatibility } from '../src/emulator/arcadeSaveCompatibility.ts'
import { placeMameContent } from '../src/emulator/mameContentPath.ts'
import { createSaveBytesFingerprint, saveBytesFingerprint } from '../src/emulator/saveBytesFingerprint.ts'
import { arcadeBatteryDirectory, prepareArcadeBatteryStorage } from '../src/emulator/arcadeBatteryStorage.ts'
import { finalizeMameNativeSave } from '../src/emulator/mameNativeSave.ts'
import { createArcadeSavePersistFilter } from '../src/emulator/arcadeSavePersist.ts'

// MAME 退出时会重写时间戳，内容未变不能盖掉另一页已保存的进度。
{
  const directory = arcadeBatteryDirectory('mame-current', 'conflict-test')
  const path = `${directory}/MAME/mame/nvram/game/nvram`
  const files = new Map([[path, { bytes: new Uint8Array([1]), time: 10 }]])
  const fs = {
    readdir(dir) {
      const prefix = `${dir}/`
      return [...new Set([...files.keys()].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length).split('/')[0]))]
    },
    stat(key) { const file = files.get(key); return file ? { mode: 0x8000, size: file.bytes.length, mtime: new Date(file.time) } : { mode: 0x4000, size: 0, mtime: new Date(0) } },
    isDir: (mode) => mode === 0x4000,
    readFile: (key) => files.get(key).bytes,
    writeFile: (key, bytes) => files.set(key, { bytes: bytes.slice(), time: 30 }),
    utime: (key, _atime, time) => { files.get(key).time = time },
  }
  const entry = (time, bytes) => ({ timestamp: new Date(time), ...(bytes ? { contents: new Uint8Array(bytes) } : {}) })
  let warnings = 0
  const filter = createArcadeSavePersistFilter(fs, directory, () => warnings++)
  const src = () => ({ type: 'local', entries: Object.fromEntries([...files].map(([key, file]) => [key, entry(file.time)])) })
  const remote = (time, bytes) => ({ type: 'remote', entries: { [path]: entry(time, bytes) } })
  files.get(path).time = 20
  assert.equal(filter.prepare(src(), remote(10, [1])).src.entries[path], undefined)
  files.get(path).bytes = new Uint8Array([2])
  assert.deepEqual(filter.remotePathsToVerify(src(), remote(10)), [path])
  const conflict = filter.prepare(src(), remote(10, [9]))
  assert.ok(conflict.error)
  assert.equal(conflict.src.entries[path], undefined)
  const backup = [...files.keys()].find((key) => key.endsWith('.bak'))
  assert.deepEqual(files.get(backup).bytes, new Uint8Array([2]))
  conflict.commit(null)
  files.get(path).bytes = new Uint8Array([3])
  const again = filter.prepare(src(), remote(50, [9]))
  assert.equal(again.src.entries[path], undefined)
  assert.deepEqual(files.get(backup).bytes, new Uint8Array([3]))
  assert.equal(warnings, 1)
  // 没有冲突的更新须等事务成功才推进基线。
  const fresh = createArcadeSavePersistFilter(fs, directory, () => assert.fail('不应冲突'))
  files.get(path).bytes = new Uint8Array([4])
  const pending = fresh.prepare(src(), remote(20, [3]))
  assert.ok(pending.src.entries[path])
  pending.commit(new Error('写盘失败'))
  assert.ok(fresh.prepare(src(), remote(20, [3])).src.entries[path])
  pending.commit(null)
}

// 只有本局 MAME 的实际写入才能提前结束等待，卸载失败也必须恢复文件系统接口。
{
  const directory = arcadeBatteryDirectory('mame-current', 'test-rom')
  let time = 0
  let frame = 10
  const commands = []
  const open = () => ({})
  const fs = { open }
  const manager = { FS: fs, Module: { EmscriptenSendCommand: (command) => commands.push(command) }, getFrameNum: () => frame }
  const timing = {
    now: () => time,
    wait: async (ms) => {
      time += ms
      if (time === 50) fs.open('/another/mame/nvram/game/nvram', 'w')
      if (time === 100) { fs.open(`${directory}/MAME/mame/nvram/game/nvram`, 577); frame++ }
    },
  }
  assert.equal(await finalizeMameNativeSave(manager, directory, timing), true)
  assert.deepEqual(commands, ['LOAD_CORE /__8bitgo_mame_session_ended__.missing'])
  assert.equal(fs.open, open)
  time = 0
  assert.equal(await finalizeMameNativeSave(manager, directory, { now: () => time, wait: async (ms) => { time += ms } }), false)
  assert.equal(fs.open, open)
  assert.equal(await finalizeMameNativeSave({ FS: fs, Module: { EmscriptenSendCommand() { throw new Error('closed') } } }, directory, timing), false)
  assert.equal(fs.open, open)
  assert.equal(await finalizeMameNativeSave(manager, '/data/saves', timing), false)
}

// 即使档位名相同，缺少版本或来自旧构建也需要玩家确认。
const saveIdentity = { core: 'fbneo', romFingerprint: 'rom-a', build: 'build-a' }
assert.equal(arcadeSaveCompatibility(saveIdentity, saveIdentity), 'same')
assert.equal(arcadeSaveCompatibility(saveIdentity, { ...saveIdentity, core: 'mame2003' }), 'core')
assert.equal(arcadeSaveCompatibility(saveIdentity, { ...saveIdentity, romFingerprint: 'rom-b' }), 'rom')
assert.equal(arcadeSaveCompatibility(saveIdentity, { ...saveIdentity, build: 'build-b' }), 'build')
assert.equal(arcadeSaveCompatibility(saveIdentity, { core: 'fbneo' }), 'unknown')
assert.equal(arcadeSaveCompatibility(undefined, saveIdentity), 'unknown')

// 通用读档兼容返回 void 的旧引擎，同时不能把明确拒绝当成成功。
let submittedBytes
const legacyManager = { loadState: (bytes) => { submittedBytes = bytes } }
const source = new Uint8Array([1, 2, 3]).buffer
assert.equal(loadEjsState(legacyManager, source), true)
assert.equal(submittedBytes.buffer, source)
assert.equal(loadEjsState({ loadState: () => false }, source), false)
assert.equal(loadEjsState(legacyManager, new ArrayBuffer(0)), false)
assert.throws(() => loadEjsState({ loadState() { throw new Error('core') } }, source), /core/)

// MAME 的实际启动参数来自引擎实例，改 gameManager 上的字段不足以改变它。
const mameFiles = new Map([['/gridlee.zip', new Uint8Array([1, 2])]])
const mame = { fileName: 'gridlee.zip', gameManager: { fileName: 'gridlee.zip', FS: {
  mkdir() {},
  readFile: (path) => { if (!mameFiles.has(path)) throw new Error('missing'); return mameFiles.get(path) },
  writeFile: (path, bytes) => mameFiles.set(path, bytes),
} } }
assert.equal(placeMameContent(mame), 'roms/gridlee.zip')
assert.equal(mame.fileName, 'roms/gridlee.zip')
assert.equal(mame.gameManager.fileName, mame.fileName)
assert.deepEqual(mameFiles.get('/roms/gridlee.zip'), new Uint8Array([1, 2]))
assert.equal(placeMameContent(mame), 'roms/gridlee.zip', '重复准备不再复制')
mame.fileName = 'missing.zip'
assert.equal(placeMameContent(mame), null)
assert.equal(mame.fileName, 'missing.zip', '复制失败时保留原启动参数')

// MEMFS 支持移动时不读写整包，避免大 ROM 在启动时产生额外副本。
const largeFiles = new Map([['/large.zip', new Uint8Array(1024 * 1024)]])
const originalBytes = largeFiles.get('/large.zip')
const moved = { fileName: 'large.zip', gameManager: { FS: {
  mkdir() {},
  rename(from, to) { largeFiles.set(to, largeFiles.get(from)); largeFiles.delete(from) },
  readFile() { assert.fail('支持移动时不应复制 ROM') },
  writeFile() { assert.fail('支持移动时不应复制 ROM') },
} } }
assert.equal(placeMameContent(moved), 'roms/large.zip')
assert.equal(largeFiles.get('/roms/large.zip'), originalBytes)
assert.equal(largeFiles.has('/large.zip'), false)
const fallback = { fileName: 'gridlee.zip', gameManager: { FS: {
  mkdir() {},
  rename() { throw new Error('unsupported') },
  readFile: (path) => mameFiles.get(path),
  writeFile: (path, bytes, options) => { assert.equal(options.canOwn, true); mameFiles.set(path, bytes) },
} } }
assert.equal(placeMameContent(fallback), 'roms/gridlee.zip', '无法移动时保留复制兼容路径')

const rom = [
  { name: 'p1.bin', crc32: 0x12345678, uncompressedSize: 4096 },
  { name: 's1.bin', crc32: 0x87654321, uncompressedSize: 2048 },
]
const disk = { name: 'disk.chd', chdSha1: 'abc', dataSha1: 'def' }
const fingerprint = arcadeRomFingerprint(rom, [disk])
assert.ok(fingerprint)
assert.equal(arcadeRomFingerprint([...rom].reverse(), [disk]), fingerprint, '目录顺序不改变身份')
assert.equal(arcadeRomFingerprint(rom.map((entry) => ({ ...entry, name: entry.name.toUpperCase() })), [disk]), fingerprint)
assert.notEqual(arcadeRomFingerprint([{ ...rom[0], crc32: 0 }, rom[1]], [disk]), fingerprint, '换 ROM 必须分档')
assert.notEqual(arcadeRomFingerprint(rom, [{ ...disk, chdSha1: 'different' }]), fingerprint, '换光盘必须分档')
assert.equal(arcadeRomFingerprint([]), undefined)
const context = arcadeSaveContextFingerprint(fingerprint, 'roms/game.zip', 'ZipName game')
assert.equal(context, arcadeSaveContextFingerprint(fingerprint, 'GAME.zip', '  ZipName game  '))
assert.notEqual(context, arcadeSaveContextFingerprint(fingerprint, 'other.zip', 'ZipName game'), '驱动改变需分档')
assert.notEqual(context, arcadeSaveContextFingerprint(fingerprint, 'game.zip', 'ZipName other'), 'RomData 改变需分档')
assert.equal(arcadeSaveContextFingerprint(undefined, 'game.zip'), undefined, '未知 ROM 不能伪装成已识别')

// BIOS 可能在同一路径换版，按实际字节分档；读不到时必须报告身份未知。
const biosFiles = new Map([['/roms/neogeo.zip', new Uint8Array([1, 2])], ['/roms/extra.zip', new Uint8Array([3])]])
const biosFs = { readFile: (path) => { if (!biosFiles.has(path)) throw new Error('missing'); return biosFiles.get(path) } }
const biosPaths = ['/roms/neogeo.zip', '/roms/extra.zip']
const bios = arcadeBiosFingerprint(biosFs, biosPaths)
assert.ok(bios)
assert.equal(arcadeBiosFingerprint(biosFs, [...biosPaths].reverse()), bios)
assert.equal(arcadeBiosFingerprint(biosFs, [...biosPaths, biosPaths[0]]), bios)
assert.equal(arcadeBiosFingerprint(biosFs, []), undefined)
assert.equal(arcadeBiosFingerprint(biosFs, ['/missing.zip']), null)
assert.equal(arcadeBiosFingerprint(undefined, biosPaths), null)
biosFiles.set('/roms/neogeo.zip', new Uint8Array([1, 9]))
const changedBios = arcadeBiosFingerprint(biosFs, biosPaths)
assert.notEqual(changedBios, bios)
assert.notEqual(arcadeSaveContextFingerprint(fingerprint, 'game.zip', '', bios),
  arcadeSaveContextFingerprint(fingerprint, 'game.zip', '', changedBios), '换 BIOS 必须分档')
// 分块读取与整份读取的指纹必须一致，失败时也要关闭虚拟文件。
const bytes = Uint8Array.from({ length: 150_000 }, (_, i) => i % 251)
const hash = createSaveBytesFingerprint()
hash.update(bytes.subarray(0, 32_000)); hash.update(bytes.subarray(32_000))
assert.equal(hash.digest(), saveBytesFingerprint(bytes))
let closed = 0
const streamFs = {
  open: () => ({ offset: 0 }),
  read: (stream, buffer) => {
    const size = Math.min(12345, bytes.length - stream.offset)
    buffer.set(bytes.subarray(stream.offset, stream.offset + size)); stream.offset += size
    return size
  },
  close: () => { closed++ },
  readFile: () => assert.fail('可分块时不复制整份 BIOS'),
}
assert.equal(arcadeBiosFingerprint(streamFs, ['/bios.zip']),
  arcadeBiosFingerprint({ readFile: () => bytes }, ['/bios.zip']))
assert.equal(closed, 1)
assert.equal(arcadeBiosFingerprint({ ...streamFs, read: () => { throw new Error('read failed') } }, ['/bios.zip']), null)
assert.equal(closed, 2)

// 游戏内存档也要分档。旧档只能在确认后复制，原文件和已存在的新档都不能覆盖。
function batteryFs() {
  const dirs = new Set(['/', '/data', '/data/saves', '/data/saves/FinalBurn Neo', '/tmp'])
  const entries = new Map([
    ['/cfg', new TextEncoder().encode('savefile_directory = "/data/saves"\n')],
    ['/data/saves/FinalBurn Neo/game.srm', new Uint8Array([1, 2, 3])],
  ])
  const parent = (path) => path.slice(0, path.lastIndexOf('/')) || '/'
  const fs = {
    mkdir(path) { if (dirs.has(path) || !dirs.has(parent(path))) throw new Error('mkdir'); dirs.add(path) },
    readdir(path) {
      if (!dirs.has(path)) throw new Error('directory')
      return ['.', '..', ...[...dirs, ...entries.keys()].filter((part) => part !== path && parent(part) === path).map((part) => part.split('/').pop())]
    },
    stat(path) {
      if (entries.has(path)) return { size: entries.get(path).length }
      if (dirs.has(path)) return { size: 0 }
      throw new Error('missing')
    },
    readFile(path) { if (!entries.has(path)) throw new Error('missing'); return entries.get(path) },
    writeFile(path, data) {
      if (!dirs.has(parent(path))) throw new Error('parent')
      entries.set(path, typeof data === 'string' ? new TextEncoder().encode(data) : data.slice())
    },
  }
  return { fs, entries }
}
const battery = batteryFs()
const batteryOptions = { fs: battery.fs, configPath: '/cfg', core: 'fbneo', fingerprint: 'rom-a', contentName: 'roms/game.zip' }
let confirmations = 0
assert.equal(prepareArcadeBatteryStorage({ ...batteryOptions, confirm: () => { confirmations++; return true } }), true)
const batteryDir = arcadeBatteryDirectory('fbneo', 'rom-a')
const migrated = `${batteryDir}/FinalBurn Neo/game.srm`
assert.deepEqual(battery.entries.get(migrated), new Uint8Array([1, 2, 3]))
assert.deepEqual(battery.entries.get('/data/saves/FinalBurn Neo/game.srm'), new Uint8Array([1, 2, 3]))
assert.ok(new TextDecoder().decode(battery.entries.get('/cfg')).includes(`savefile_directory = "${batteryDir}"`))
battery.entries.set(migrated, new Uint8Array([9]))
assert.equal(prepareArcadeBatteryStorage({ ...batteryOptions, confirm: () => { confirmations++; return true } }), true)
assert.deepEqual(battery.entries.get(migrated), new Uint8Array([9]))
assert.equal(confirmations, 1)
assert.notEqual(batteryDir, arcadeBatteryDirectory('fbneo', 'rom-b'))
assert.notEqual(batteryDir, arcadeBatteryDirectory('mame-current', 'rom-a'))
const declined = batteryFs()
const declinedOptions = { ...batteryOptions, fs: declined.fs, confirm: () => { confirmations++; return false } }
assert.equal(prepareArcadeBatteryStorage(declinedOptions), true)
assert.equal(declined.entries.has(migrated), false)
assert.equal(prepareArcadeBatteryStorage(declinedOptions), true)
assert.equal(confirmations, 2, '拒绝迁移后不再反复询问')
const joined = batteryFs()
assert.equal(prepareArcadeBatteryStorage({ ...batteryOptions, fs: joined.fs, ephemeral: true, confirm: () => assert.fail('联机加入方不迁移') }), true)
assert.ok(new TextDecoder().decode(joined.entries.get('/cfg')).includes('/tmp/8bg-arcade-session'))
assert.equal(prepareArcadeBatteryStorage({ ...batteryOptions, fs: joined.fs, contentName: '', ephemeral: true,
  confirm: () => assert.fail('身份不明时不迁移') }), true, '临时档不依赖 ROM 文件名')
assert.equal(joined.entries.has(migrated), false)
assert.equal(prepareArcadeBatteryStorage({ ...batteryOptions, fs: joined.fs, contentName: '', confirm: () => true }), false,
  '持久档仍需有效文件名')
assert.equal(prepareArcadeBatteryStorage({ ...batteryOptions, fs: undefined, confirm: () => true }), false)
// 配置写到一半失败时恢复原内容，避免下次启动写入错误目录。
const interrupted = batteryFs()
const originalConfig = interrupted.entries.get('/cfg').slice()
const writeFile = interrupted.fs.writeFile.bind(interrupted.fs)
let failConfigWrite = true
interrupted.fs.writeFile = (path, data) => {
  if (path === '/cfg' && failConfigWrite) {
    failConfigWrite = false
    writeFile(path, 'partial')
    throw new Error('write failed')
  }
  writeFile(path, data)
}
assert.equal(prepareArcadeBatteryStorage({ ...batteryOptions, fs: interrupted.fs, confirm: () => false }), false)
assert.deepEqual(interrupted.entries.get('/cfg'), originalConfig)
assert.deepEqual(interrupted.entries.get('/data/saves/FinalBurn Neo/game.srm'), new Uint8Array([1, 2, 3]))

// 引擎可能因浏览器设置选择不同变体，同名核心更新后也不能覆盖旧档。
const builds = { 'cores/fbneo-wasm.data': 'aaaa', 'cores/fbneo-legacy-wasm.data': 'bbbb' }
assert.equal(arcadeCoreAssetFromLog('[EJS Core] Downloading core: fbneo-legacy-wasm.data'), 'fbneo-legacy-wasm.data')
assert.equal(arcadeCoreAssetFromLog('unrelated fbneo-wasm.data'), undefined)
const modern = arcadeCoreBuild('fbneo-wasm.data', builds)
const legacy = arcadeCoreBuild('fbneo-legacy-wasm.data', builds)
assert.ok(modern && legacy && modern !== legacy)
assert.equal(arcadeCoreBuild('missing-wasm.data', builds), undefined)
const builtKey = arcadeSaveKeyForCore('game', 'fbneo', fingerprint, modern)
assert.ok(builtKey.startsWith(arcadeSaveBuildPrefix('game', 'fbneo', fingerprint)))
assert.ok(arcadeSaveKeyForCore('game', 'fbneo', fingerprint, legacy).startsWith(arcadeSaveBuildPrefix('game', 'fbneo', fingerprint)))
assert.notEqual(arcadeSaveBuildPrefix('game', 'fbneo', fingerprint), arcadeSaveBuildPrefix('game', 'mame-current', fingerprint))
assert.equal(parseArcadeSaveKey(builtKey), 'game')
assert.notEqual(builtKey, arcadeSaveKeyForCore('game', 'fbneo', fingerprint, legacy))
assert.notEqual(builtKey, arcadeSaveKeyForCore('game', 'fbneo', fingerprint, arcadeCoreBuild('fbneo-wasm.data', { ...builds, 'cores/fbneo-wasm.data': 'cccc' })))
assert.deepEqual(legacyArcadeSaveKeys('game', 'fbneo', fingerprint), [arcadeSaveKeyForCore('game', 'fbneo', fingerprint), 'game'])
assert.ok(arcadeSaveKeyForCore('x'.repeat(250), 'fbneo', fingerprint, modern).length <= 160)

const base = 'king-of-fighters~rom-ja'
const cores = ['fbneo', 'fbneo-lowmem', 'fbneo-wofcn', 'mame-current', 'mame2003_plus']
const keys = cores.map((core) => arcadeSaveKeyForCore(base, core, fingerprint))
assert.equal(new Set(keys).size, cores.length, '不同核心不能覆盖彼此')
for (const [index, core] of cores.entries()) {
  const key = keys[index]
  assert.equal(parseArcadeSaveKey(key), base, '个人页可以还原游戏身份')
  assert.notEqual(key, arcadeSaveKeyForCore(base, core, arcadeRomFingerprint([{ ...rom[0], crc32: 9 }], [disk])))
  const old = core === 'fbneo-lowmem' || core === 'fbneo-wofcn' ? `${base}:${core}` : base
  assert.equal(legacyArcadeSaveKey(base, core, fingerprint), old, '旧档保留可读位置')
  const unknown = arcadeSaveKeyForCore(base, core)
  assert.notEqual(unknown, old, '无法识别版本时也不能覆盖旧档')
  assert.equal(parseArcadeSaveKey(unknown), base)
  assert.equal(legacyArcadeSaveKey(base, core), old)
}

const longCatalog = 'a'.repeat(120)
const compact = arcadeSaveKeyForCore(longCatalog, 'mame-current', fingerprint)
assert.ok(compact.length <= 160)
assert.equal(parseArcadeSaveKey(compact), longCatalog, '长目录名保留完整游戏链接')
// 目录名 120 字符再加最长语言槽时，带构建版本的档位也必须能还原游戏链接。
const longVariant = `${longCatalog}~rom-zh-Hans-CN`
const longBuilt = arcadeSaveKeyForCore(longVariant, 'mame-current', fingerprint, modern)
assert.ok(longBuilt.length <= 160)
assert.equal(parseArcadeSaveKey(longBuilt), longVariant)
assert.equal(parseArcadeSaveKey(longBuilt).split('~rom-')[0], longCatalog)
const longPrefix = arcadeSaveBuildPrefix(longVariant, 'mame-current', fingerprint)
assert.ok(longBuilt.startsWith(longPrefix))
assert.equal(isArcadeSaveFamilyKey(longBuilt, longPrefix), true)
assert.equal(isArcadeSaveFamilyKey(longPrefix + '0'.repeat(16), longPrefix), false, '不同格式的指纹不能混用')
assert.ok(arcadeSaveKeyForCore(longVariant, 'mame-current', fingerprint, legacy).startsWith(longPrefix))
assert.notEqual(longBuilt, arcadeSaveKeyForCore(longVariant, 'mame-current', fingerprint, legacy))
const oldPrefix = legacyArcadeBuildPrefix(longVariant, 'mame-current', fingerprint)
assert.notEqual(oldPrefix, longPrefix)
const oldBuild = legacyArcadeSaveKeys(longVariant, 'mame-current', fingerprint, modern).find((key) => key.startsWith(oldPrefix))
assert.ok(oldBuild && isArcadeSaveFamilyKey(oldBuild, oldPrefix))
assert.equal(isArcadeSaveFamilyKey(oldPrefix + 'a'.repeat(13), oldPrefix), false)
for (const length of [120, 121, 122, 130, 131]) {
  const value = 'x'.repeat(length)
  const key = arcadeSaveKeyForCore(value, 'fbneo', fingerprint, modern)
  assert.ok(key.length <= 160)
  assert.equal(parseArcadeSaveKey(key), value, '边界长度保留原始标识')
}
const longFile = `local:${'x'.repeat(220)}`
const longKey = arcadeSaveKeyForCore(longFile, 'mame-current', fingerprint)
assert.ok(longKey.length <= 160)
assert.notEqual(longKey, arcadeSaveKeyForCore(`${longFile}y`, 'mame-current', fingerprint), '长文件名截断后仍需区分')

// 旧街机核心的快照直接从有效内存范围复制，核心随后复用缓冲区也不能改变已保存的内容。
const heap = new Uint8Array([9, 1, 2, 3, 8])
let fullCopies = 0
const freed = []
const manager = {
  Module: { HEAPU8: heap, _free: (pointer) => { freed.push(pointer); heap.fill(0) } },
  functions: { saveStateInfo: () => '3|1|1' },
  getState: () => { fullCopies++; return new Uint8Array([7]) },
}
const snapshot = snapshotEjsManagerState(manager, true)
heap.fill(0)
assert.deepEqual([...new Uint8Array(await snapshot.arrayBuffer())], [1, 2, 3])
assert.equal(fullCopies, 0, '旧 ABI 不再创建整份中间副本')
assert.deepEqual(freed, [1], '旧 ABI 的核心堆快照复制后必须释放')
heap.set([9, 1, 2, 3, 8])
assert.equal(hasEjsManagerState(manager, true), true)
assert.deepEqual(freed, [1, 1], '探测结束也释放核心堆')
heap.set([9, 1, 2, 3, 8])
const uploaded = copyEjsManagerState(manager, true)
assert.deepEqual([...uploaded], [1, 2, 3], '联机副本不随核心内存释放而改变')
assert.deepEqual(freed, [1, 1, 1], '联机每次取档都释放核心堆')
for (const status of ['0|1|1', '4|3|1', '1|0|1', '0|0|0']) {
  manager.functions.saveStateInfo = () => status
  assert.throws(() => snapshotEjsManagerState(manager, true), '核心返回的范围和状态必须有效')
}
manager.Module.EmulatorJSGetState = () => new Uint8Array([7])
assert.deepEqual([...new Uint8Array(await snapshotEjsManagerState(manager, true).arrayBuffer())], [7])
assert.equal(fullCopies, 1, '新版 ABI 仍使用核心自己的导出逻辑')

// RetroArch 文件头中的块长度不含对齐填充，截断或重复内存块不能交给核心。
function rastate(blocks) {
  const bytes = new Uint8Array(8 + blocks.reduce((n, [, size]) => n + 8 + Math.ceil(size / 8) * 8, 0))
  bytes.set(new TextEncoder().encode('RASTATE'))
  bytes[7] = 1
  const view = new DataView(bytes.buffer)
  let offset = 8
  for (const [tag, size] of blocks) {
    bytes.set(new TextEncoder().encode(tag), offset)
    view.setUint32(offset + 4, size, true)
    offset += 8 + Math.ceil(size / 8) * 8
  }
  return bytes
}
const state = rastate([['RPLY', 9], ['MEM ', 16], ['END ', 0]])
assert.deepEqual(arcadeStateShape(state), { kind: 'rastate', coreBytes: 16 })
const damagedMagic = state.slice()
damagedMagic[6] = 0
assert.deepEqual(arcadeStateShape(damagedMagic), { kind: 'invalid' }, '损坏的文件头不能回落为裸档')
assert.deepEqual(arcadeStateShape(state.subarray(0, state.length - 1)), { kind: 'invalid' }, '截断的结束块不能加载')
assert.deepEqual(arcadeStateShape(rastate([['MEM ', 1], ['MEM ', 1], ['END ', 0]])), { kind: 'invalid' })
assert.deepEqual(arcadeStateShape(rastate([['END ', 0]])), { kind: 'invalid' })
assert.deepEqual(arcadeStateShape(new Uint8Array(3)), { kind: 'invalid' })
const raw = new Uint8Array(16)
const current = { getState: () => state }
assert.equal(matchesArcadeStateSize(raw, current), true, '旧裸档匹配核心内存块尺寸')
assert.equal(matchesArcadeStateSize(state, current), true)
assert.equal(matchesArcadeStateSize(new Uint8Array(17), current), false)
assert.equal(matchesArcadeStateSize(rastate([['MEM ', 24], ['END ', 0]]), current), false)

// 原生读档异步执行，多次提交各自保留文件，只响应对应文件的失败日志。
const files = new Map(), timers = new Map(), submitted = []
let timerId = 0, failures = 0
const loader = createArcadeStateLoader({
  write: (path, data) => files.set(path, data), remove: (path) => files.delete(path),
  submit: (path) => submitted.push(path), onFailure: () => failures++,
  schedule: (fn) => { timers.set(++timerId, fn); return timerId }, cancel: (id) => timers.delete(id),
})
loader.load(state)
assert.throws(() => loader.load(state), /仍在处理/, '阻塞期间不能重复提交')
loader.observe(`[ERROR] [State] Failed to load state "${submitted[0]}".`)
assert.equal(failures, 1)
loader.load(state)
assert.notEqual(submitted[0], submitted[1])
loader.observe('[State] Failed to load state "game.state".')
assert.equal(failures, 1)
loader.observe(`[ERROR] [State] Failed to load state "${submitted[0]}".`)
assert.equal(failures, 1)
assert.equal(files.has(`/${submitted[1]}`), true)
loader.observe(`[State] Failed to load state "${submitted[0]}".`)
assert.equal(failures, 1, '同一次失败只提示一次')
loader.observe(`[INFO] [State] Loading state "${submitted[1]}".`)
assert.equal(files.size, 0, '核心读完文件后立即释放大快照')
assert.equal(loader.busy(), false)
loader.load(state)
loader.observe(`[ERROR] [State] Failed to load state "${submitted[1]}".`)
assert.equal(failures, 2, '读完文件后仍能关联反序列化失败')
assert.equal(files.has(`/${submitted[2]}`), true)
loader.dispose()
assert.equal(files.size, 0)
assert.equal(timers.size, 0)
const failingLoader = createArcadeStateLoader({
  write: (path, data) => files.set(path, data), remove: (path) => files.delete(path),
  submit: () => { throw new Error('submit failed') }, onFailure: () => failures++,
  schedule: (fn) => { timers.set(++timerId, fn); return timerId }, cancel: (id) => timers.delete(id),
})
assert.throws(() => failingLoader.load(state), /submit failed/)
assert.equal(files.size + timers.size, 0, '提交失败时清理临时文件与计时器')
const partialWriteLoader = createArcadeStateLoader({
  write: (path, data) => { files.set(path, data.subarray(0, 16)); throw new Error('write failed') },
  remove: (path) => files.delete(path), submit: () => assert.fail('写入失败后不能提交'), onFailure: () => failures++,
  schedule: (fn) => { timers.set(++timerId, fn); return timerId }, cancel: (id) => timers.delete(id),
})
assert.throws(() => partialWriteLoader.load(state), /write failed/)
assert.equal(files.size + timers.size, 0, '部分写入失败时也要释放临时文件')

// 暂停时读档需要临时运行核心，期间的暂停 / 恢复以玩家最后一次选择为准。
const playbackEvents = []
const player = {
  paused: true,
  play() { this.paused = false; playbackEvents.push('play') },
  pause() { this.paused = true; playbackEvents.push('pause') },
}
const playback = createArcadeLoadPlayback(() => player)
playback.begin()
assert.equal(player.paused, false)
playback.settle()
assert.deepEqual(playbackEvents, ['play', 'pause'], '读取后恢复暂停')
playback.begin()
playback.setPaused(false, true)
playback.settle()
assert.equal(player.paused, false, '玩家选择继续时不能再次暂停')
playback.begin()
playback.setPaused(true, true)
assert.equal(player.paused, false, '读档排队期间保持主循环运行')
playback.settle()
assert.equal(player.paused, true)
playback.setPaused(false, false)
assert.equal(player.paused, false)

let timeouts = 0, reads = 0
const delayed = createArcadeStateLoader({
  write: (path, data) => files.set(path, data), remove: (path) => files.delete(path),
  submit: (path) => submitted.push(path), onFailure: () => failures++,
  onRead: () => reads++, onTimeout: () => timeouts++,
  schedule: (fn) => { timers.set(++timerId, fn); return timerId }, cancel: (id) => timers.delete(id),
})
const timedResult = delayed.load(state)
;[...timers.values()][0]()
assert.equal(timeouts, 1, '未读取时超时必须反馈')
assert.equal(await timedResult, 'timeout')
assert.equal(files.size + timers.size, 0)
const readResult = delayed.load(state)
delayed.observe(`[State] Loading state "${submitted.at(-1)}".`)
assert.equal(reads, 1)
assert.equal(await readResult, 'read')
;[...timers.values()][0]()
assert.equal(timeouts, 1, '已读取后的清理不应误报超时')
assert.equal(files.size + timers.size, 0)
const disposedResult = delayed.load(state)
delayed.dispose()
assert.equal(await disposedResult, 'disposed', '退出游戏时结束等待')
const failedResult = delayed.load(state)
delayed.observe(`[State] Loading state "${submitted.at(-1)}".`)
delayed.observe(`[State] Failed to load state "${submitted.at(-1)}".`)
assert.equal(await failedResult, 'failed', '同一轮反序列化失败优先于读取日志')

// 旧游戏的云请求晚于新游戏返回时，不能解除新游戏的存读档锁。
const gate = createSaveOperationGate()
const oldGame = {}
const newGame = {}
const oldOperation = gate.begin(oldGame)
assert.equal(gate.begin(oldGame), null, '同一局防连点')
assert.equal(gate.resetFor(newGame), true)
const newOperation = gate.begin(newGame)
assert.equal(gate.end(oldOperation), false, '旧请求不能解除新请求的锁')
assert.equal(gate.busy(newGame), true)
assert.equal(gate.end(newOperation), true)
assert.equal(gate.busy(newGame), false)
console.log('✅ 街机存档身份、旧档与长名称检查通过')


// 大型街机状态压缩后仍须能从字节和文件恢复，并拒绝截断与串档。
{
  const { encodeSaveArchive, decodeSaveArchive, decodeSaveArchiveBlob, SaveArchiveSizeError } =
    await import('../src/emulator/saveEnvelope.ts')
  const payload = new Uint8Array(2 * 1024 * 1024 + 17)
  for (let i = 0; i < payload.length; i += 257) payload[i] = i % 251
  const coordinate = { runtime: 'emulatorjs', gameSlug: 'arcade-test', slot: 0 }
  const details = { core: 'mame-current', format: 'emulatorjs-state', romFingerprint: 'rom-a' }
  const encoded = await encodeSaveArchive(payload, coordinate, details, 123, { compressArcade: true, maxBytes: 1024 * 1024 })
  assert.ok(encoded.length < payload.length / 4, '街机快照应压缩')
  const decoded = await decodeSaveArchive(encoded, coordinate, details)
  assert.equal(decoded.header.encoding, 'gzip')
  assert.deepEqual(decoded.payload, payload)
  assert.deepEqual((await decodeSaveArchiveBlob(new Blob([encoded]), coordinate, details)).payload, payload)
  await assert.rejects(decodeSaveArchive(encoded.subarray(0, encoded.length - 5), coordinate, details))
  await assert.rejects(decodeSaveArchive(encoded, coordinate, { ...details, romFingerprint: 'rom-b' }))
  await assert.rejects(encodeSaveArchive(payload, coordinate, details, 123, { compressArcade: true, maxBytes: 20 }), SaveArchiveSizeError)
  const compress = globalThis.CompressionStream
  const decompress = globalThis.DecompressionStream
  try {
    globalThis.CompressionStream = undefined
    globalThis.DecompressionStream = undefined
    const fallback = await encodeSaveArchive(payload, coordinate, details, 123, { compressArcade: true })
    assert.deepEqual((await decodeSaveArchive(fallback, coordinate, details)).payload, payload)
  } finally {
    globalThis.CompressionStream = compress
    globalThis.DecompressionStream = decompress
  }
}
console.log('✅ 街机压缩存档与兼容解码检查通过')
