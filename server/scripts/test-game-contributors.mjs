/**
 * 详情页「贡献者」：纯函数 + 接线断言（不连库）。跑：cd server && npm run test:game-contributors
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { changedRomLangs, mergePlayerLists, PLAYER_AVATARS } from '../src/game-contributors.js'

const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')
let n = 0
const check = (name, fn) => { n++; fn(); console.log('  ✓ ' + name) }

check('新增 / 换了对象的语言槽算维护，没变的不算', () => {
  const prev = [{ lang: 'en', object_key: 'roms/a.en.zip' }, { lang: 'ja', object_key: 'roms/a.ja.zip' }]
  const next = [{ lang: 'en', key: 'roms/a.en.zip' }, { lang: 'ja', key: 'roms/a.ja.v2.zip' }, { lang: 'fr', key: 'roms/a.fr.zip' }]
  assert.deepEqual(changedRomLangs(prev, next), ['ja', 'fr'])
  assert.deepEqual(changedRomLangs(prev, prev.map((r) => ({ lang: r.lang, key: r.object_key }))), [])
  assert.deepEqual(changedRomLangs([], [{ lang: 'de', key: '' }]), [], '空 key 不算')
})

check('排行优先、最近游玩补齐、去重、最多 5 个', () => {
  const ranked = [{ id: 'a' }, { id: 'b' }]
  const recent = [{ id: 'c' }, { id: 'a' }, { id: 'd' }, { id: 'e' }, { id: 'f' }]
  assert.deepEqual(mergePlayerLists(ranked, recent).map((r) => r.id), ['a', 'b', 'c', 'd', 'e'])
  assert.equal(PLAYER_AVATARS, 5)
  assert.deepEqual(mergePlayerLists([], recent.slice(0, 2)).map((r) => r.id), ['c', 'a'], '没有排行时按最近游玩')
})

check('只下发昵称和头像，不下发 id / 邮箱 / 分数', () => {
  const src = read('src/game-contributors.js')
  assert.match(src, /const person = \(row\) => \(\{ nickname: String\(row\.nickname \|\| ''\), avatar: avatarForShow\(row\.avatar\) \}\)/)
  assert.doesNotMatch(src, /SELECT[^;]*\bemail\b/i)
  assert.match(src, /status = 'active'/, '封禁账号不出现')
})

check('接线：详情页数据带上贡献者，游玩 / 后台保存 / 投稿导入都会记录', () => {
  assert.match(read('src/content.js'), /loadGameContributors\(slug, game\.plays\)/)
  assert.match(read('src/routes/games.js'), /recordGamePlayer\(req\.params\.slug, req\.user\.id\)/)
  assert.match(read('src/routes/games.js'), /createGame\(slug, req\.body, actorId\)/)
  assert.match(read('src/games-repo.js'), /recordMaintainers\(run, gameId, actorId, langs\)/)
  assert.match(read('src/games-repo.js'), /if \(createOnly && actorId\) await recordSubmitter/)
  assert.match(read('src/routes/admin-game-submissions.js'), /recordSubmitter\(run, target\.id, rows\[0\]\.user_id\)/)
})

console.log(`\n✅ 贡献者：${n} 项检查通过`)
