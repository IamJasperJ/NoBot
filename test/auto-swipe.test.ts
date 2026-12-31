import assert from 'node:assert/strict'
import { test } from 'node:test'
import { autoSwipe, filtersReply } from '../shared/auto-swipe.ts'

test('Auto-swipe requires explicit opt-in, a bounded count and literal words', () => {
  const settings = autoSwipe.parse({ minimum: 4, blacklist: 'a.b，(abc)+\nother', threshold: 2 })
  assert.equal(filtersReply('x', settings), false)
  settings.enabled = true
  assert.equal(filtersReply('   ', settings), false)
  assert.equal(filtersReply(' abc ', settings), true)
  assert.equal(filtersReply(' abcd ', settings), false)
  assert.equal(filtersReply('axb other', settings), false)
  assert.equal(filtersReply('A.B other', settings), true)
  assert.equal(filtersReply('others OTHER', settings), false)
  assert.equal(filtersReply('Other OTHER', settings), true)
  assert.equal(filtersReply('Other OTHER', { ...settings, threshold: 0 }), false)
  for (const limit of [-1, 0, 6, 1.5]) assert.equal(autoSwipe.safeParse({ ...settings, limit }).success, false)
})
