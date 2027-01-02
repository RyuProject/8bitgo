// 从 PSP / PS1 / 塞班页站内跳到别的游戏时，必须先换掉跨源隔离的文档。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { claimLeaveReload, shouldLeaveIsolatedDocument } from '../src/services/leaveIsolatedDocument.ts'

for (const platform of ['html5', 'java', 'nes', 'flash', 'arcade']) {
  assert.equal(shouldLeaveIsolatedDocument(platform, true), true, `${platform} 不能留在隔离文档里`)
  assert.equal(shouldLeaveIsolatedDocument(platform, false), false, `${platform} 在正常文档里不该多刷一次`)
}
for (const platform of ['psp', 'psx', 'symbian']) assert.equal(shouldLeaveIsolatedDocument(platform, true), false)
assert.equal(shouldLeaveIsolatedDocument(undefined, true), false, '游戏数据没到之前不能刷新')

// 每个地址只刷一次，别的游戏不受影响
const map = new Map()
const store = () => ({ getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v) })
assert.equal(claimLeaveReload('/games/a', store, () => 'navigate'), true)
assert.equal(claimLeaveReload('/games/a', store, () => 'reload'), false, '响应头配错时不能无限刷新')
assert.equal(claimLeaveReload('/games/b', store, () => 'reload'), true)
const blocked = () => { throw new Error('storage blocked') }
assert.equal(claimLeaveReload('/games/a', blocked, () => 'navigate'), true)
assert.equal(claimLeaveReload('/games/a', blocked, () => 'reload'), false)

const page = readFileSync(new URL('../src/pages/GameDetailPage.tsx', import.meta.url), 'utf8')
assert.match(page, /const leavingIsolatedPage = useLeaveIsolatedDocument\(game\?\.platform\)/)
assert.match(page, /\{leavingIsolatedPage \? \([\s\S]{0,400}\) : needsIsolationPage \? \(/, '换文档之前不能挂播放器')
console.log('✔ 离开跨源隔离文档：网页游戏与 Java 游戏不会被 COEP 拦下，且不会循环刷新')
