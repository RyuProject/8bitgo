// 用内存数据库执行实际排名 SQL，覆盖同分、版本隔离、降名次和评论作者。
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { addCommentGameTitles, gameTitlesForUsers } from '../src/game-titles.js'
import { commentRowToApi } from '../src/mappers.js'

const db = new DatabaseSync(':memory:')
db.exec(`
  CREATE TABLE games (id INTEGER PRIMARY KEY, slug TEXT, title TEXT, title_zh TEXT,
                      title_i18n TEXT, title_localized TEXT, hidden INTEGER);
  CREATE TABLE nes_score_entries (id INTEGER PRIMARY KEY, game_id INTEGER, rom_sha256 TEXT,
                                  user_id TEXT, score INTEGER);
  CREATE TABLE users (id TEXT PRIMARY KEY, title_slug TEXT);
  INSERT INTO users VALUES ('u_a', 'mario'), ('u_b', NULL);
  INSERT INTO games VALUES
    (1, 'mario', 'Mario', '超级玛丽', '{"zh-Hant":"超級瑪麗"}', NULL, 0),
    (2, 'contra', 'Contra', '魂斗罗', NULL, NULL, 0),
    (3, 'hidden', 'Hidden', NULL, NULL, NULL, 1);
  INSERT INTO nes_score_entries VALUES
    (1, 1, 'a', 'u_a', 100), (2, 1, 'a', 'u_b', 90),
    (3, 1, 'a', 'u_c', 80), (4, 1, 'a', 'u_d', 70),
    (5, 1, 'b', 'u_b', 120), (6, 1, 'b', 'u_a', 100),
    (7, 2, 'a', 'u_a', 50), (8, 2, 'a', 'u_b', 50),
    (9, 3, 'a', 'u_a', 1000);
`)
let calls = 0
const run = async (sql, params) => {
  calls++
  return db.prepare(sql).all(...params)
}
const places = (map, id) => (map.get(id) ?? []).map(({ gameSlug, place }) => [gameSlug, place])
let titles = await gameTitlesForUsers(run, ['u_a', 'u_b', 'u_c', 'u_d', 'u_a'])
assert.equal(calls, 2, '排名一次、选中称号一次')
assert.deepEqual(places(titles, 'u_a'), [['contra', 1], ['mario', 1]])
assert.deepEqual(places(titles, 'u_b'), [['mario', 1], ['contra', 2]], '同游戏只取最好版本名次')
assert.deepEqual(places(titles, 'u_c'), [['mario', 3]])
assert.deepEqual(places(titles, 'u_d'), [])
assert.deepEqual(titles.get('u_a').map((a) => Boolean(a.selected)), [false, true], '标出个人中心选中的称号')
assert.equal(titles.get('u_b').some((a) => a.selected), false)
assert.equal(titles.get('u_a')[1].titleZh, '超级玛丽')
assert.equal(titles.get('u_a')[1].titleI18n['zh-Hant'], '超級瑪麗')
assert.deepEqual(await gameTitlesForUsers(run, []), new Map())
assert.equal(calls, 2, '游客无需查询')

db.exec("UPDATE nes_score_entries SET score = 110 WHERE id = 4")
titles = await gameTitlesForUsers(run, ['u_a', 'u_b', 'u_c', 'u_d'])
assert.deepEqual(places(titles, 'u_c'), [], '跌出前三立即失去称号')
assert.deepEqual(places(titles, 'u_d'), [['mario', 1]])
assert.deepEqual(places(titles, 'u_a'), [['contra', 1], ['mario', 2]])
db.exec("UPDATE nes_score_entries SET score = 100 WHERE id = 4")
titles = await gameTitlesForUsers(run, ['u_a', 'u_d'])
assert.deepEqual(places(titles, 'u_d'), [['mario', 2]], '同分按榜单记录 id 排序')

// 同一玩家随着其他玩家超过分数依次降至第二、第三并失去称号。
db.exec(`
  INSERT INTO games VALUES (4, 'zelda', 'Zelda', '塞尔达', NULL, NULL, 0);
  INSERT INTO nes_score_entries VALUES (10, 4, 'a', 'u_test', 100);
`)
const myPlace = async () => (await gameTitlesForUsers(run, ['u_test'])).get('u_test')?.[0]?.place ?? null
assert.equal(await myPlace(), 1)
db.exec("INSERT INTO nes_score_entries VALUES (11, 4, 'a', 'u_other1', 110)")
assert.equal(await myPlace(), 2)
db.exec("INSERT INTO nes_score_entries VALUES (12, 4, 'a', 'u_other2', 120)")
assert.equal(await myPlace(), 3)
db.exec("INSERT INTO nes_score_entries VALUES (13, 4, 'a', 'u_other3', 130)")
assert.equal(await myPlace(), null)
db.exec("DELETE FROM nes_score_entries WHERE id = 13")
assert.equal(await myPlace(), 3, '对手记录移除后重新获得称号')

const rows = await addCommentGameTitles(run, [
  { id: 10, user_id: 'u_a', parent_id: 9, parent_user_id: 'u_b' },
  { id: 11, user_id: null },
])
const comment = commentRowToApi(rows[0])
assert.equal(comment.author.titles.length, 2)
assert.equal(comment.quote.authorId, 'u_b')
assert.equal(comment.quote.titles[0].place, 1)
assert.deepEqual(commentRowToApi(rows[1]).author.titles, [])
assert.deepEqual(await gameTitlesForUsers(async () => { throw Object.assign(new Error('missing'), { code: 'ER_NO_SUCH_TABLE' }) }, ['u_a']), new Map())
await assert.rejects(gameTitlesForUsers(async () => { throw new Error('database unavailable') }, ['u_a']), /database unavailable/)
const missingColumn = async (sql, params) => {
  if (/title_slug/.test(sql)) throw Object.assign(new Error('missing column'), { code: 'ER_BAD_FIELD_ERROR' })
  return run(sql, params)
}
assert.equal((await gameTitlesForUsers(missingColumn, ['u_a'])).get('u_a').length, 2, '未迁移时评论称号照常显示')
db.close()
console.log('✓ 游戏称号排名、撤销、同分、版本、隐藏游戏和评论映射均通过')
