/** Ruffle 存档路径与恢复测试：防止不同 Flash 游戏串档，或写到一半留下坏进度。 */
import assert from 'node:assert/strict'
import {
  flashLegacySavePrefixes, flashMovieUrl, flashSavePrefix, flashSaveSwfName, isSolBase64, readFlashEntries,
  readLegacyFlashEntries, restoreFlashEntries, validFlashEntries,
} from '../src/emulator/ruffleSaves.ts'
import {
  FLASH_SAVE_TOMBSTONE, createScopedFlashStorage, moveFlashEntries, readFlashRecoveryEntries,
  readFlashSessionEntries, refreshFlashStorageSession, retryFlashStorageWrites, scopedFlashKey,
} from '../src/emulator/ruffleStorageScope.ts'
import { FLASH_REPLACED_MARKER } from '../src/emulator/ruffleSaves.ts'
import { flashLocalSaveIdentity } from '../src/emulator/flashSaveIdentity.ts'
import { saveBytesFingerprint } from '../src/emulator/saveBytesFingerprint.ts'
import { FlashMemoryStorage } from '../src/emulator/flashMemoryStorage.ts'
import { FLASH_SAVE_MAX_BYTES, flashEntriesChecksum, flashEntriesChecksumAsync, flashSaveBlob, isFlashBase64, matchesFlashEntriesChecksum, matchesFlashEntriesChecksumAsync } from '../src/emulator/flashSaveIntegrity.ts'
import { webcrypto } from 'node:crypto'

class FakeStorage {
  data = new Map()
  failOn = null
  failRemoveOn = null
  get length() { return this.data.size }
  key(index) { return [...this.data.keys()][index] ?? null }
  getItem(key) { return this.data.get(key) ?? null }
  setItem(key, value) {
    if (key === this.failOn) {
      this.failOn = null
      throw new Error('quota exceeded')
    }
    this.data.set(key, value)
  }
  removeItem(key) {
    if (key === this.failRemoveOn) {
      this.failRemoveOn = null
      throw new Error('storage unavailable')
    }
    this.data.delete(key)
  }
}

const makeSol = (body) => {
  const tail = 'TCSO\0\x04\0\0\0\0' + body
  const size = tail.length
  return btoa('\0\xBF' + String.fromCharCode(0, 0, size >>> 8, size & 255) + tail)
}
const sol = makeSol('data')
{
  const checksum = flashEntriesChecksum({ a: sol, b: 'other' })
  assert.equal(flashEntriesChecksum({ b: 'other', a: sol }), checksum, '槽顺序不影响校验')
  assert.equal(matchesFlashEntriesChecksum({ a: sol, b: 'changed' }, checksum), false, '内容损坏不能通过校验')
  assert.notEqual(flashEntriesChecksum({ a: 'bc' }), flashEntriesChecksum({ ab: 'c' }), '槽边界参与校验')
  assert.equal(matchesFlashEntriesChecksum({ a: sol }, undefined), true, '兼容没有校验值的旧文件')
  assert.equal(matchesFlashEntriesChecksum({ a: sol }, null), false)
  const blob = await flashSaveBlob({ entries: { a: sol } }, 'too large')
  assert.ok(blob.size > 0)
  assert.equal(JSON.parse(await blob.text()).checksum, flashEntriesChecksum({ a: sol }), '导出文件自带校验')
  await assert.rejects(flashSaveBlob({ entries: { ['x'.repeat(2049)]: sol } }, 'too large'), /too large/)
  await assert.rejects(flashSaveBlob({ entries: Object.fromEntries(Array.from({ length: 4097 }, (_, i) => [String(i), sol])) }, 'too large'), /too large/)
  await assert.rejects(flashSaveBlob({ entries: { a: 'A'.repeat(FLASH_SAVE_MAX_BYTES + 1) } }, 'too large'), /too large/)
  for (const value of ['AA', 'AAA', 'AAAA', 'AA==', 'AAA=']) assert.equal(isFlashBase64(value), true)
  for (const value of ['', 'A', '==', 'A===', 'AA=A', 'AA=', '!!!!']) assert.equal(isFlashBase64(value), false)
  // 大文件走分段编码；引号、换行及跨段代理对仍须原样读回。
  const text = 'x'.repeat(65535) + '😀"\n\\' + 'z'.repeat(1024 * 1024)
  const large = await flashSaveBlob({ entries: { ['槽"名']: text } }, 'too large')
  const decoded = JSON.parse(await large.text())
  assert.equal(decoded.entries['槽"名'], text)
  assert.equal(decoded.checksum, flashEntriesChecksum(decoded.entries))
  assert.equal(await flashEntriesChecksumAsync(decoded.entries), decoded.checksum)
  assert.equal(await matchesFlashEntriesChecksumAsync(decoded.entries, decoded.checksum), true)
  assert.equal(await matchesFlashEntriesChecksumAsync(decoded.entries, 'wrong'), false)
}
{
  const memory = new FlashMemoryStorage()
  const scope = { hostPrefix: '8bitgo.com/', gameDir: 'flash-frames/a/', savePrefix: '8bitgo.com/flash-frames/a/a.swf/' }
  const scoped = createScopedFlashStorage(memory, () => scope)
  const raw = scope.savePrefix + 'slot'
  scoped[raw] = sol
  assert.equal(scoped[raw], sol, '禁用浏览器存储时仍能在本局读取进度')
  assert.equal(readFlashEntries(memory, scope.savePrefix).slot, sol, '内存进度可导出')
}
assert.equal(isSolBase64(sol), true)
assert.equal(isSolBase64(btoa('not a save')), false)
for (const tail of ['ab', 'abc', 'abcd', 'abcde']) {
  const encoded = makeSol(tail)
  assert.equal(isSolBase64(encoded), true, '有效的填充长度应被接受')
  assert.equal(isSolBase64(encoded.replace(/=+$/, '')), true, '无填充的旧档也应可读')
  assert.equal(isSolBase64(encoded + '!'), false, '损坏的尾部应被拒绝')
}
assert.equal(isSolBase64(sol.slice(0, 20) + '=AAA'), false, '填充符不能出现在数据中间')
assert.equal(isSolBase64(sol.slice(0, 20) + 'A==='), false, '不能接受多余的填充符')
assert.equal(isSolBase64(btoa(atob(sol).slice(0, -1))), false, '截断的 SOL 不得覆盖原档')

// 内容身份跨分块边界稳定；摘要不可用时仍可玩，取消后不继续占用内存。
{
  const bytes = new Uint8Array(2 * 1024 * 1024 + 17)
  const first = await flashLocalSaveIdentity(bytes.buffer, webcrypto.subtle)
  const same = await flashLocalSaveIdentity(bytes.buffer, webcrypto.subtle)
  bytes[1024 * 1024 + 1] = 1
  const changed = await flashLocalSaveIdentity(bytes.buffer, webcrypto.subtle)
  assert.equal(first.id, same.id)
  assert.notEqual(first.id, changed.id)
  assert.equal(first.uncertain, false)
  const unavailable = await flashLocalSaveIdentity(bytes.buffer, { digest: async () => { throw new Error('unavailable') } })
  assert.equal(unavailable.uncertain, true)
  assert.match(unavailable.id, /^local:flash-fallback:/)
  assert.equal(unavailable.fingerprint, 'flash-fallback:' + saveBytesFingerprint(bytes))
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(flashLocalSaveIdentity(bytes.buffer, webcrypto.subtle, controller.signal), { name: 'AbortError' })
  const during = new AbortController()
  const large = new Uint8Array(5 * 1024 * 1024)
  const pending = flashLocalSaveIdentity(large.buffer, { digest: async () => { throw new Error('unavailable') } }, during.signal)
  setTimeout(() => during.abort(), 0)
  await assert.rejects(pending, { name: 'AbortError' }, '切换游戏后停止旧影片的分段计算')
}

const movie = flashMovieUrl('https://8bitgo.com/flash-frames/game-a/frame.html?x=1#top', 'game-a.swf')
assert.equal(movie.href, 'https://8bitgo.com/flash-frames/game-a/game-a.swf')
const prefix = flashSavePrefix(movie)
assert.equal(prefix, '8bitgo.com/flash-frames/game-a/game-a.swf/')

const store = new FakeStorage()
store.setItem(prefix + 'slot1', sol)
store.setItem(prefix + 'slot2', sol)
store.setItem('8bitgo.com/flash-frames/game-b/game-b.swf/slot1', sol)
store.setItem(prefix + 'fake', 'not a save')
store.setItem('/srcdoc/old-slot', sol)
assert.deepEqual(Object.keys(readFlashEntries(store, prefix)).sort(), ['slot1', 'slot2'])
assert.deepEqual(Object.keys(readLegacyFlashEntries(store)), ['old-slot'])
assert.equal(validFlashEntries({ slot1: sol }), true)
assert.equal(validFlashEntries({ slot1: 'bad' }), false)
assert.equal(validFlashEntries({}), false)
assert.equal(validFlashEntries({ ['x'.repeat(2049)]: sol }), false)
assert.equal(validFlashEntries(Object.fromEntries(Array.from({ length: 4097 }, (_, i) => [String(i), sol]))), false)

restoreFlashEntries(store, prefix, { slot1: sol }, true)
assert.equal(store.getItem(prefix + 'slot2'), null, '整份恢复应删除旧版多余的槽')
assert.equal(store.getItem('8bitgo.com/flash-frames/game-b/game-b.swf/slot1'), sol, '不能改动另一款游戏')
assert.equal(store.getItem('/srcdoc/old-slot'), sol, '旧版数据要保留，供玩家手动恢复')

store.failOn = prefix + 'slot3'
assert.throws(() => restoreFlashEntries(store, prefix, { slot2: sol, slot3: sol }, true), /quota exceeded/)
assert.equal(store.getItem(prefix + 'slot1'), sol, '失败后原进度必须回滚')
assert.equal(store.getItem(prefix + 'slot2'), null, '失败后不能留半份新进度')

console.log('✅ Ruffle 存档路径、游戏隔离、旧版读取与失败回滚通过')

console.log('── 存档路径跟着游戏走，不跟着文件名走 ──')
assert.equal(flashSaveSwfName('https://r2.x/roms/flash/game-a.swf?romv=1', 'game-a.swf'), 'game-a.swf', '单 SWF 路径不变，存量存档无需迁移')
assert.equal(flashSaveSwfName('https://r2.x/roms/flash/game-a.swf.8bg?romv=2', 'My Game (final).swf'), 'game-a.swf', '重传成 8BG 不能换存档路径')
assert.equal(flashSaveSwfName('https://r2.x/roms/flash/game-a/root.swf', 'root.swf'), 'game-a.swf', '改成多 SWF 包不能换存档路径')
assert.equal(flashSaveSwfName('https://r2.x/roms/flash/game-a.zh-Hans.swf.8bg', 'x.swf'), 'game-a.zh-Hans.swf', '语言版本仍各自独立')
assert.equal(flashSaveSwfName('https://r2.x/roms/flash/game-a.zh-Hans/root.swf', 'root.swf'), 'game-a.zh-Hans.swf')
assert.equal(flashSaveSwfName(null, 'local.swf'), 'local.swf', '本地文件沿用文件名')
assert.equal(flashSaveSwfName('https://r2.x/pack.zip#inner.swf', 'inner.swf'), 'inner.swf', '认不出 SWF 名时退回下载名')
const frameHref = 'https://8bitgo.com/flash-frames/game-a/frame.html'
assert.deepEqual(flashLegacySavePrefixes(frameHref, 'game-a.swf'), ['8bitgo.com/flash-frames/game-a/game-a.swf/'])
assert.ok(flashLegacySavePrefixes(frameHref, 'Game [v2].swf').includes('8bitgo.com/flash-frames/game-a/Game%20[v2].swf/'),
  '必须覆盖 Ruffle 按 WHATWG URL 落盘的那种编码')

console.log('── localPath="/" 的存档按游戏隔离，且能被导出 ──')
const scopeA = { hostPrefix: '8bitgo.com/', gameDir: 'flash-frames/game-a/', savePrefix: '8bitgo.com/flash-frames/game-a/game-a.swf/' }
const scopeB = { hostPrefix: '8bitgo.com/', gameDir: 'flash-frames/game-b/', savePrefix: '8bitgo.com/flash-frames/game-b/game-b.swf/' }
assert.equal(scopedFlashKey(scopeA, '8bitgo.com/flash-frames/game-a/game-a.swf/slot1'), scopeA.savePrefix + 'slot1')
assert.equal(scopedFlashKey(scopeA, '8bitgo.com/flash-frames/game-a/root.swf/slot1'), scopeA.savePrefix + 'slot1', '旧文件名路径归到规范前缀')
assert.equal(scopedFlashKey(scopeA, '8bitgo.com//save'), scopeA.savePrefix + '~shared//save')
assert.equal(scopedFlashKey(scopeA, '8bitgo.com/flash-frames/game-a/save'), scopeA.savePrefix + '~shared/flash-frames/game-a/save')
assert.equal(scopedFlashKey(scopeA, '8bitgo.com/flash-frames/game-a/#a/b'), scopeA.savePrefix + '~shared/flash-frames/game-a/#a/b', '含 / 的槽名不能被误认成 SWF 段')
assert.equal(scopedFlashKey(scopeA, 'ruffle-volume'), null, 'Ruffle 自己的偏好键原样透传')

const shared = new FakeStorage()
shared.setItem('8bitgo.com//save', sol) // 修复前写下的旧根路径存档
const emptyA = createScopedFlashStorage(shared, () => scopeA)
assert.equal(emptyA['8bitgo.com//save'], undefined, '无法辨认归属的根路径旧档不能自动读入任意游戏')
shared.setItem(scopeA.savePrefix + '~shared//save', sol)
const a = createScopedFlashStorage(shared, () => scopeA)
const b = createScopedFlashStorage(shared, () => scopeB)
assert.equal(readFlashRecoveryEntries(shared, scopeA)['~shared//save'], sol, '玩家仍可手动恢复旧根路径存档')
// 模拟玩家确认后已恢复到 A；B 的同名槽不能覆盖它。
const solB = makeSol('gameB')
b['8bitgo.com//save'] = solB
assert.equal(a['8bitgo.com//save'], sol, 'B 用同名存档不能再覆盖 A 的进度')
assert.equal(b.getItem('8bitgo.com//save'), solB)
assert.equal(shared.getItem('8bitgo.com//save'), sol, '旧键原样保留，不改动')
assert.deepEqual(Object.keys(readFlashEntries(shared, scopeA.savePrefix)), ['~shared//save'], '根路径存档要能被导出 / 云存档')
delete a['8bitgo.com//save']
assert.equal(a['8bitgo.com//save'], undefined, '删除后不能从旧键回退读回来')
assert.equal(shared.getItem(scopeA.savePrefix + '~shared//save'), FLASH_SAVE_TOMBSTONE)
assert.equal('8bitgo.com//save' in a, false)
assert.equal(a.length, shared.length)
assert.equal(typeof a.key, 'function')
const passthrough = createScopedFlashStorage(shared, () => null)
assert.equal(passthrough.getItem('8bitgo.com//save'), sol, 'scope 未就绪时完全透传')

console.log('── 空间不足时保留可读取的最新进度 ──')
{
  const store = new FakeStorage()
  const raw = scopeA.hostPrefix + 'flash-frames/game-a/game-a.swf/slot1'
  const key = scopeA.savePrefix + 'slot1'
  const failures = new Map()
  const scoped = createScopedFlashStorage(store, () => ({ ...scopeA, moviePrefixes: [scopeA.savePrefix] }), undefined, undefined, failures)
  scoped.setItem(raw, sol)
  store.failOn = key
  assert.throws(() => scoped.setItem(raw, solB))
  assert.equal(store.getItem(key), sol, '原持久档保持完整')
  assert.equal(scoped.getItem(raw), solB, '游戏再次读取时拿到尚未落盘的新进度')
  scoped.setItem(raw, sol)
  assert.equal(failures.get(key), solB, '重复刷出旧值时仍保留尚未落盘的新进度')
  assert.equal(failures.get(key), solB, '导出可获取尚未落盘的新进度')
  store.failOn = null
  scoped.setItem(raw, solB)
  assert.equal(store.getItem(key), solB, '空间恢复后正常落盘')
  assert.equal(failures.has(key), false, '成功写入后释放临时副本')
}

// 不依赖游戏再次提交，存储恢复后也能补写；其它标签页更新时不能覆盖。
{
  const disk = new FakeStorage()
  const scope = { ...scopeA, moviePrefixes: [scopeA.savePrefix] }
  const session = { scope: null, values: new Map() }
  const pending = new Map()
  const scoped = createScopedFlashStorage(disk, () => scope, undefined, undefined, pending, session)
  const key = scope.savePrefix + 'slot1'
  scoped.setItem(key, sol)
  disk.failOn = key
  assert.throws(() => scoped.setItem(key, solB))
  retryFlashStorageWrites(disk, session, pending)
  assert.equal(disk.getItem(key), solB, '空间恢复后无需游戏再提交即可补写')
  assert.equal(pending.size, 0)
  assert.equal(scoped.getItem(key), solB)
  disk.failRemoveOn = key
  assert.throws(() => scoped.removeItem(key))
  retryFlashStorageWrites(disk, session, pending)
  assert.equal(scoped.getItem(key), null, '删除失败后补写墓碑，避免旧档复活')
  assert.equal(pending.size, 0)
  disk.failOn = key
  assert.throws(() => scoped.setItem(key, sol))
  disk.setItem(scope.savePrefix + 'slot2', solB)
  retryFlashStorageWrites(disk, session, pending)
  assert.equal(disk.getItem(key), FLASH_SAVE_TOMBSTONE, '其它槽已更新时不覆盖整局进度')
  assert.equal(pending.get(key), sol, '冲突进度继续留在本局供导出')
}

// 存储在运行中变得不可读时，失败写入也要留在本局，恢复访问后再补写。
{
  const disk = new FakeStorage()
  const scope = { ...scopeA, moviePrefixes: [scopeA.savePrefix] }
  const session = { scope: null, values: new Map() }
  const pending = new Map()
  const scoped = createScopedFlashStorage(disk, () => scope, undefined, undefined, pending, session)
  const key = scope.savePrefix + 'slot1'
  scoped.setItem(key, sol)
  const originalGet = disk.getItem
  disk.getItem = () => { throw new Error('storage unavailable') }
  assert.throws(() => scoped.setItem(key, solB), /storage unavailable/)
  assert.equal(scoped.getItem(key), solB, '存储不可读时仍可访问本局最新值')
  retryFlashStorageWrites(disk, session, pending)
  assert.equal(pending.get(key), solB)
  disk.getItem = originalGet
  retryFlashStorageWrites(disk, session, pending)
  assert.equal(disk.getItem(key), solB)
  assert.equal(pending.size, 0)
}

// 整局删除写不下标记时，本局也必须立即看到空档，恢复后再完成持久化。
{
  const disk = new FakeStorage()
  const scope = { ...scopeA, moviePrefixes: [scopeA.savePrefix] }
  const session = { scope: null, values: new Map() }
  const pending = new Map()
  const scoped = createScopedFlashStorage(disk, () => scope, undefined, undefined, pending, session)
  const key = scope.savePrefix + 'slot1'
  scoped.setItem(key, sol)
  disk.failOn = scope.savePrefix + FLASH_REPLACED_MARKER
  assert.throws(() => scoped.clear(), /quota/)
  assert.equal(scoped.getItem(key), null, '清空失败后本局不能继续读到已删除的旧槽')
  assert.equal(disk.getItem(key), sol, '持久档仍完整保留')
  retryFlashStorageWrites(disk, session, pending)
  assert.equal(disk.getItem(key), FLASH_SAVE_TOMBSTONE)
  assert.equal(disk.getItem(scope.savePrefix + FLASH_REPLACED_MARKER), '1')
  assert.equal(scoped.getItem(key), null)
  assert.equal(pending.size, 0)
}

console.log('── 旧文件名路径的槽搬到规范前缀 ──')
const moveStore = new FakeStorage()
moveStore.setItem('8bitgo.com/flash-frames/game-a/root.swf/slot1', solB)
moveStore.setItem(scopeA.savePrefix + 'slot1', sol)
moveStore.setItem(scopeA.savePrefix + 'slot2', sol)
assert.equal(moveFlashEntries(moveStore, '8bitgo.com/flash-frames/game-a/root.swf/', scopeA.savePrefix), 0)
assert.equal(moveStore.getItem(scopeA.savePrefix + 'slot1'), sol, '已有规范槽不能被旧别名覆盖')
assert.equal(moveStore.getItem(scopeA.savePrefix + 'slot2'), sol, '规范前缀独有的槽保留')
assert.equal(moveStore.getItem('8bitgo.com/flash-frames/game-a/root.swf/slot1'), solB, '内容不同的旧别名保留供恢复')
moveStore.setItem('8bitgo.com/flash-frames/game-a/old.swf/slot9', sol)
moveStore.failOn = scopeA.savePrefix + 'slot9'
assert.equal(moveFlashEntries(moveStore, '8bitgo.com/flash-frames/game-a/old.swf/', scopeA.savePrefix), 0)
assert.equal(moveStore.getItem('8bitgo.com/flash-frames/game-a/old.swf/slot9'), sol, '配额满时旧键必须原样保留')

console.log('── 同一游戏的两个标签页不能互相覆盖 ──')
{
  const disk = new FakeStorage()
  const raw = scopeA.savePrefix + 'slot1'
  const scope = { ...scopeA, moviePrefixes: [scopeA.savePrefix] }
  const sessionA = { scope: null, values: new Map() }
  const sessionB = { scope: null, values: new Map() }
  const failedA = new Map()
  const conflicts = []
  const a = createScopedFlashStorage(disk, () => scope, (_key, _value, conflict) => conflicts.push(conflict),
    undefined, failedA, sessionA)
  a.setItem(raw, sol)
  const b = createScopedFlashStorage(disk, () => scope, undefined, undefined, undefined, sessionB)
  assert.equal(b.getItem(raw), sol)
  b.setItem(raw, solB)
  assert.equal(a.getItem(raw), sol, '旧实例保留本局看到的版本')
  a.setItem(raw, sol)
  assert.equal(disk.getItem(raw), solB, '周期性写回旧值不会覆盖新档')
  const solC = makeSol('gameC')
  assert.throws(() => a.setItem(raw, solC), /另一标签页/)
  assert.equal(conflicts.at(-1), true)
  assert.equal(disk.getItem(raw), solB)
  assert.equal(a.getItem(raw), solC, '冲突后仍能读取本局尚未落盘的进度')
  refreshFlashStorageSession(disk, scope, sessionA)
  assert.equal(readFlashSessionEntries(sessionA, scope.savePrefix).slot1, sol,
    '导出基线不能混入另一标签页的新值')
  assert.equal(failedA.get(raw), solC, '调用方导出时用本局新进度覆盖基线')
  assert.throws(() => a.removeItem(raw), /另一标签页/)
  assert.throws(() => a.clear(), /另一标签页/)
  assert.throws(() => a.setItem(raw.replace('slot1', 'slot2'), solC), /另一标签页/,
    '其它槽已被另一标签页改写时，也不能混入本局的旧进度')
  b.setItem(scope.savePrefix + 'slot2', sol)
  assert.throws(() => a.clear(), /另一标签页/, '整局清理不能删掉另一页新建的槽')
  const next = { ...scope }
  refreshFlashStorageSession(disk, next, sessionA)
  assert.equal(readFlashSessionEntries(sessionA, scope.savePrefix).slot1, solB, '重新载入建立新基线')
}

console.log('✅ 存档稳定路径、根路径隔离与迁移通过')
