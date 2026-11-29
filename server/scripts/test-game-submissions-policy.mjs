import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeGameSubmission, GAME_SUBMISSION_MAX_FILE_BYTES, GAME_SUBMISSION_MAX_TOTAL_BYTES } from '../src/game-submissions-policy.js'

test('accepts a valid multi-file ROM submission and normalizes untrusted metadata', () => {
  const result = normalizeGameSubmission({
    title: '  Metroid  ', platform: 'nes', year: '1986', description: 'A classic\u0000 game',
    sourceUrl: 'https://example.org/game', rightsConfirmed: true,
    files: [{ name: 'metroid.nes', size: 3 }, { name: 'metroid2.nes', size: 1 }],
  })
  assert.equal(result.error, undefined)
  assert.equal(result.value.title, 'Metroid')
  assert.equal(result.value.description, 'A classic game')
  assert.equal(result.value.files.length, 2)
})

test('rejects unverified platform values, unsafe source URLs, missing rights and oversized ROMs', () => {
  const base = { title: 'Game', platform: 'nes', rightsConfirmed: true, files: [{ name: 'game.nes', size: 1 }] }
  assert.ok(normalizeGameSubmission({ ...base, platform: 'not-a-platform' }).error)
  assert.ok(normalizeGameSubmission({ ...base, sourceUrl: 'javascript:alert(1)' }).error)
  assert.ok(normalizeGameSubmission({ ...base, rightsConfirmed: false }).error)
  assert.ok(normalizeGameSubmission({ ...base, files: [{ name: 'game.exe', size: 1 }] }).error)
  assert.ok(normalizeGameSubmission({ ...base, files: [{ name: 'big.nes', size: GAME_SUBMISSION_MAX_FILE_BYTES + 1 }] }).error)
  assert.ok(normalizeGameSubmission({ ...base, files: Array.from({ length: 3 }, (_, i) => ({ name: `g${i}.nes`, size: Math.ceil(GAME_SUBMISSION_MAX_TOTAL_BYTES / 2) })) }).error)
})

test('normalizes submitted names consistently and rejects ambiguous duplicate names', () => {
  const base = { title: 'Game', platform: 'nes', rightsConfirmed: true }
  const normalized = normalizeGameSubmission({ ...base, files: [{ name: '  mario   bros.nes  ', size: 1 }] })
  assert.equal(normalized.value.files[0].originalName, 'mario bros.nes')
  assert.match(normalizeGameSubmission({ ...base, files: [
    { name: 'Game.nes', size: 1 }, { name: 'game.NES', size: 2 },
  ] }).error, /文件名.*重复/)
})
