import assert from 'node:assert/strict'
import test from 'node:test'
import { orderGameSubmissionFiles, submissionFileNameOf } from '../../shared/game-submission.js'

test('orders reselected files by stored names even when the mobile picker changes selection order', () => {
  const first = { name: '  cart  a.nes ', size: 4 }
  const second = { name: 'cart-b.nes', size: 8 }
  const expected = [
    { originalName: 'cart a.nes', size: 4, position: 0 },
    { originalName: 'cart-b.nes', size: 8, position: 1 },
  ]
  assert.deepEqual(orderGameSubmissionFiles(expected, [second, first]), [first, second])
})

test('refuses duplicate or mismatched filenames instead of guessing which ROM belongs to a file slot', () => {
  assert.equal(orderGameSubmissionFiles([
    { originalName: 'Game.nes', size: 4, position: 0 },
    { originalName: 'game.NES', size: 4, position: 1 },
  ], [{ name: 'Game.nes', size: 4 }, { name: 'game.NES', size: 4 }]), null)
  assert.equal(orderGameSubmissionFiles([
    { originalName: 'Game.nes', size: 4, position: 0 },
  ], [{ name: 'Other.nes', size: 4 }]), null)
  assert.equal(submissionFileNameOf(' folder\\game.nes '), 'folder_game.nes')
})
