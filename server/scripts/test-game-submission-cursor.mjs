import assert from 'node:assert/strict'
import test from 'node:test'
import { decodeGameSubmissionCursor, encodeGameSubmissionCursor } from '../src/game-submission-cursor.js'

const id = '550e8400-e29b-41d4-a716-446655440000'

test('submission cursor round-trips the exact database timestamp and stable tie-break ID', () => {
  const createdAt = '2026-11-29 11:22:33'
  assert.deepEqual(decodeGameSubmissionCursor(encodeGameSubmissionCursor(createdAt, id)), { createdAt, id })
})

test('malformed or oversized cursors fail closed before reaching SQL parameters', () => {
  assert.equal(decodeGameSubmissionCursor(''), null)
  assert.equal(decodeGameSubmissionCursor('not-base64'), undefined)
  assert.equal(decodeGameSubmissionCursor(Buffer.from(JSON.stringify({ createdAt: '2026-99-99 00:00:00', id })).toString('base64url')), undefined)
  assert.equal(decodeGameSubmissionCursor(Buffer.from(JSON.stringify({ createdAt: '2026-11-29 11:22:33', id: 'bad' })).toString('base64url')), undefined)
  assert.equal(decodeGameSubmissionCursor('a'.repeat(257)), undefined)
  assert.throws(() => encodeGameSubmissionCursor('2026-11-29 11:22:33', 'bad'))
})
