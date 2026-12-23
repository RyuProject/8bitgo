import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { recordCommentScore } from '../src/services/commentScoreSession.ts'
import { parseCommentScore, saveCommentScore, upsertScoreEntry } from '../server/src/score-entries.js'

const rom = 'a'.repeat(64)
const otherRom = 'b'.repeat(64)
const memory = {}
const session = { slug: 'mario', memory, romSha256: rom }
const first = recordCommentScore(null, { ...session, value: '0' })
assert.equal(first.value, '0', '零分是有效分数')
const high = recordCommentScore(first, { ...session, value: '123456789012345678901234567890123456789' })
assert.equal(recordCommentScore(high, { ...session, value: '10' }), high, '重开关卡不能抹掉本局最高分')
assert.equal(recordCommentScore(high, { ...session, memory: {}, value: '3' }).value, '3', '新会话不继承旧分')
assert.equal(recordCommentScore(high, { ...session, slug: 'other', value: '4' }).value, '4', '切换游戏不串分')
assert.equal(recordCommentScore(high, { ...session, romSha256: otherRom, value: '5' }).value, '5', '不同 ROM 分开记录')
assert.throws(() => recordCommentScore(null, { ...session, value: 'NaN' }), RangeError)
assert.deepEqual(parseCommentScore({ romSha256: rom.toUpperCase(), value: '000123' }), {
  romSha256: rom, score: { value: '123', display: '000123' },
})
for (const value of [null, {}, { romSha256: rom, value: 123 }, { romSha256: rom, value: '-1' },
  { romSha256: rom, value: '9'.repeat(40) }, { romSha256: 'bad', value: '0' }]) {
  assert.equal(parseCommentScore(value), null)
}
const calls = []
const run = async (sql, args) => { calls.push({ sql, args }) }
const score = { value: '123', display: '123' }
await saveCommentScore(run, { commentId: 7, gameId: 3, userId: 'player', romSha256: rom, score })
assert.match(calls[0].sql, /UPDATE game_comments SET game_score/)
assert.deepEqual(calls[0].args, ['123', rom, 7])
assert.match(calls[1].sql, /ON DUPLICATE KEY UPDATE/)
assert.match(calls[1].sql, /GREATEST\(score, VALUES\(score\)\)/)
assert.deepEqual(calls[1].args, [3, rom, 'player', '123', '123'])
calls.length = 0
await saveCommentScore(run, { commentId: 8, gameId: 3, userId: null, romSha256: rom, score })
assert.equal(calls.length, 1, '游客评论保留快照，个人榜需要登录')
await upsertScoreEntry(run, { gameId: 3, userId: null, romSha256: rom, score })
assert.equal(calls.length, 1)
await assert.rejects(saveCommentScore(async () => { throw new Error('write failed') },
  { commentId: 9, gameId: 3, userId: 'player', romSha256: rom, score }), /write failed/)
const route = readFileSync(new URL('../server/src/routes/comments.js', import.meta.url), 'utf8')
assert.match(route, /withTransaction\(async \(run\) => \{[\s\S]*?await saveCommentScore\(run,/,
  '评论和分数必须在同一事务内')
assert.match(route, /existing\.score_rom_sha256[\s\S]*?playedScore\?\.romSha256/,
  '重复提交必须对应同一份分数')
console.log('[ok] 实时分数会话、版本隔离、评论快照与个人榜事务')
