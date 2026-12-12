import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { versionedCardVideoKey } from '../src/admin/cardVideoKey.ts'
import { saveGameWithVideoReadback } from '../src/services/gameVideoPersistence.ts'

const base = 'videos/knights-of-valour-plus.mp4'
const first = versionedCardVideoKey(base, '.mp4', 'm2ab-v1a2b3c4')
const second = versionedCardVideoKey(first, '.mp4', 'm2ac-d5e6f7a8')
assert.equal(first, 'videos/knights-of-valour-plus-8bg-m2ab-v1a2b3c4.mp4')
assert.equal(second, 'videos/knights-of-valour-plus-8bg-m2ac-d5e6f7a8.mp4', '重复上传应替换版本尾段，不能让 key 逐次变长')
assert.equal(versionedCardVideoKey('videos/old-name.mov', '.webm', 'm2ad-a1b2c3d4'), 'videos/old-name-8bg-m2ad-a1b2c3d4.webm')
assert.equal(versionedCardVideoKey(`videos/${'a'.repeat(600)}.mp4`, '.mp4', 'm2ae-a1b2c3d4').length, 500)
assert.throws(() => versionedCardVideoKey(base, '.exe', 'm2af-a1b2c3d4'), /扩展名无效/)

const requested = 'videos/knights-of-valour-plus-8bg-m2ab-v1a2b3c4.mp4'
const saved = await saveGameWithVideoReadback(requested, async () => ({ slug: 'knights-of-valour-plus', video: ` ${requested} ` }))
assert.equal(saved.video.trim(), requested, '数据库回读允许前后空格差异')
await saveGameWithVideoReadback(undefined, async () => ({ slug: 'new-game', video: null }))
await assert.rejects(
  saveGameWithVideoReadback(requested, async () => ({ slug: 'knights-of-valour-plus', video: null })),
  (error) => error instanceof Error && /未确认保存卡片视频地址/.test(error.message) && !error.message.includes(requested),
  '服务端漏存视频时必须拒绝报成功，错误信息不能暴露对象 key',
)
await assert.rejects(
  saveGameWithVideoReadback(undefined, async () => ({ slug: 'knights-of-valour-plus', video: 'videos/old.mp4' })),
  /未确认保存卡片视频地址/,
  '清空视频地址但回读仍有旧值时也不能报成功',
)

const gameForm = readFileSync(new URL('../src/admin/GameForm.tsx', import.meta.url), 'utf8')
const store = readFileSync(new URL('../src/services/store.ts', import.meta.url), 'utf8')
assert.match(gameForm, /versionedCardVideoKey\(baseKey, optimizedVideo\.extension\)/)
assert.match(gameForm, /点击“保存修改”后才会绑定到游戏资料/)
assert.match(store, /saveGameWithVideoReadback\(game\.video/)

console.log('卡片视频：重传生成新 key、限制长度、上传与数据库绑定提示、保存回读校验通过')
