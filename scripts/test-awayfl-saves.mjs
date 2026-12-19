/** AwayFL 存档的格式、归属与写入回滚。真实播放器另由浏览器回归覆盖。 */
import assert from 'node:assert/strict'
import {
  awayflStoragePrefix, oldAwayflStoragePrefix, readAwayflEntries, replaceAwayflEntries, validAwayflEntries,
} from '../src/emulator/awayflSaves.ts'

class Storage {
  data = new Map()
  failOn = ''
  get length() { return this.data.size }
  key(i) { return [...this.data.keys()][i] ?? null }
  getItem(key) { return this.data.get(key) ?? null }
  setItem(key, value) {
    if (key === this.failOn) { this.failOn = ''; throw new Error('quota') }
    this.data.set(key, value)
  }
  removeItem(key) { this.data.delete(key) }
}

assert.notEqual(awayflStoragePrefix('a:b'), awayflStoragePrefix('a_b'))
assert.notEqual(awayflStoragePrefix('x'.repeat(120) + 'a'), awayflStoragePrefix('x'.repeat(120) + 'b'))
assert.equal(oldAwayflStoragePrefix('game'), '8bitgo.awayfl.game:')
assert.equal(validAwayflEntries({ '/slot': 'AWAY3,CgsBEXByb2dyZXNzBAcB', '/old': '{"progress":42}' }), true)
for (const value of [{}, { '/slot': 'AWAY3,abcde' }, { '/slot': 'AWAY3,%%%%' }, { '/slot': 'null' }, { '': '{}' }]) {
  assert.equal(validAwayflEntries(value), false)
}
// 单个合法槽可以超过旧的 8 MiB 限制，只要整份文件仍可在统一上限内读回。
assert.equal(validAwayflEntries({ '/large': 'AWAY3,Cg' + 'A'.repeat(8 * 1024 * 1024 + 2) }), true)
assert.equal(validAwayflEntries({ '/slot': 'AWAY3,AAAA=AAA' }), false)
assert.equal(validAwayflEntries({ '/slot': 'AWAY3,AAAA' }), false, '可解码的非对象根不能替换原档')
const store = new Storage()
const a = awayflStoragePrefix('a')
const b = awayflStoragePrefix('b')
replaceAwayflEntries(store, a, { one: '{"v":1}', two: '{"v":2}' })
replaceAwayflEntries(store, b, { one: '{"v":3}' })
store.failOn = a + 'three'
assert.throws(() => replaceAwayflEntries(store, a, { one: '{"v":4}', three: '{"v":5}' }), /quota/)
assert.deepEqual({ ...readAwayflEntries(store, a) }, { one: '{"v":1}', two: '{"v":2}' })
assert.deepEqual({ ...readAwayflEntries(store, b) }, { one: '{"v":3}' })
replaceAwayflEntries(store, a, { one: '{"v":6}' })
assert.deepEqual({ ...readAwayflEntries(store, a) }, { one: '{"v":6}' })
console.log('✓ AwayFL 存档格式、独立归档与失败回滚通过')
