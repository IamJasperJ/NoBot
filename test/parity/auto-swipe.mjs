import assert from 'node:assert/strict'
import { test } from 'node:test'
import { autoSwipe, filtersReply } from '../../shared/auto-swipe.ts'
import { fixture } from '../../web/test/fixture.mjs'
import { reference } from './reference.mjs'

test('Auto-swipe agrees on trimming, minimum length, whole words, case, repeated matches and disabled rules', {
  timeout: 150000,
}, async (t) => {
  const host = await fixture(t)
  const page = await reference(t, host)
  const inputs = [
    '',
    '   ',
    'a',
    ' 文本 ',
    'abc',
    '  okay  ',
    'stopstop stop',
    'Stop! Stop.',
    'red flag and STOP',
    '值',
  ]
  for (const [minimum, threshold] of [
    [3, 2],
    [0, 0],
    [0, 1],
    [0, 2],
  ]) {
    const settings = autoSwipe.parse({ enabled: true, minimum, threshold, blacklist: 'stop, red flag' })
    const expected = await page.evaluate(
      async ({ inputs, minimum, threshold }) => {
        const { power_user, generatedTextFiltered } = await import('/scripts/power-user.js')
        power_user.auto_swipe_minimum_length = minimum
        power_user.auto_swipe_blacklist = ['stop', 'red flag']
        power_user.auto_swipe_blacklist_threshold = threshold
        return inputs.map((value) => generatedTextFiltered(value))
      },
      { inputs, minimum, threshold },
    )
    assert.deepEqual(
      inputs.map((value) => filtersReply(value, settings)),
      expected,
    )
  }
})
