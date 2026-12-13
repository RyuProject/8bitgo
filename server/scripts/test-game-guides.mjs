import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { can } from '../../shared/roles.js'
import { cleanGuideContent, cleanGuideTitle, guideCursorFrom, guideCursorTo, guideRow } from '../src/guide-utils.js'

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8')

test('guide title and body normalize control characters without losing useful line breaks', () => {
  assert.equal(cleanGuideTitle('  Stage\n  route\u0000 '), 'Stage route')
  assert.equal(cleanGuideContent('  first\r\nsecond\u0000\u0001\n\n\n\nlast  '), 'first\nsecond\n\n\nlast')
})

test('guide cursor preserves timestamp precision and a stable id tie-breaker', () => {
  const cursor = guideCursorTo('2026-12-14 10:20:30.123000', '18446744073709550000')
  assert.deepEqual(guideCursorFrom(cursor), { time: '2026-12-14 10:20:30.123000', id: '18446744073709550000' })
  assert.equal(guideCursorFrom('not-a-cursor'), null)
  assert.equal(guideCursorFrom('a'.repeat(241)), null)
})

test('public guide serialization does not leak moderation data, deletion state, or email', () => {
  const row = {
    id: 42, title: 'A guide', content: 'Step one', status: 'published',
    created_at: new Date('2026-12-14T02:00:00Z'), updated_at: new Date('2026-12-14T02:00:00Z'),
    review_note: 'private note', deleted_at: null, author_nickname: 'Player', author_avatar: '🎮', author_email: 'player@example.test',
  }
  const visible = guideRow(row)
  assert.equal(visible.author.nickname, 'Player')
  assert.equal('reviewNote' in visible, false)
  assert.equal('deletedAt' in visible, false)
  assert.equal('submitter' in visible, false)

  const mine = guideRow(row, { mine: true })
  assert.equal(mine.reviewNote, 'private note')
  assert.equal('submitter' in mine, false)
  const admin = guideRow(row, { admin: true })
  assert.equal(admin.submitter.email, 'player@example.test')
})

test('only admins have the guide review capability', () => {
  assert.equal(can('admin', 'guides:review'), true)
  assert.equal(can('volunteer', 'guides:review'), false)
  assert.equal(can('user', 'guides:review'), false)
})

test('public list, author writes, and review routes keep their server-side gates', () => {
  const publicRoute = read('../src/routes/game-guides.js')
  const adminRoute = read('../src/routes/admin-game-guides.js')
  assert.match(publicRoute, /gameGuidesRouter\.use\(noStore\)/)
  assert.match(publicRoute, /g\.status = 'published' AND g\.deleted_at IS NULL/)
  assert.match(publicRoute, /gameGuidesRouter\.post\('\/', requireUser/)
  assert.match(publicRoute, /FOR UPDATE/)
  assert.match(publicRoute, /client_request_id[\s\S]*request_hash/)
  assert.match(publicRoute, /WHERE id = \? AND user_id = \?/)
  assert.match(adminRoute, /requireAbility\('guides:review'\)/)
  assert.match(adminRoute, /INSERT INTO game_guide_reviews/)
})

test('MySQL install, migration, and startup schema checks include both guide tables', () => {
  const schema = read('../schema-v2.sql')
  const install = read('../8bitgo-v2-install.sql')
  const migration = read('../scripts/migrate.mjs')
  const check = read('../src/schema-check.js')
  for (const table of ['game_guides', 'game_guide_reviews']) {
    assert.match(schema, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}`))
    assert.match(install, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}`))
    assert.match(migration, new RegExp(`'${table}'`))
    assert.match(check, new RegExp(`table: '${table}'`))
  }
})
