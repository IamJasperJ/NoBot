import assert from 'node:assert/strict'
import { test } from 'node:test'
import { outputPolicy } from '../../src/runtime/output-policy.ts'
import { fixture } from '../../web/test/fixture.mjs'
import { configure, guideCard, reference } from './reference.mjs'

test('Chat completion cleanup respects speaker roles and split stop suffixes', { timeout: 150000 }, async (t) => {
  const host = await fixture(t)
  const page = await reference(t, host)
  await configure(page, host.modelURL, guideCard())
  const cases = [
    'Guide: Hello',
    'Guide: Hello\nUser: Stop',
    'Guide: Hello\nGuide: Next',
    'Hello<EN',
    'Hello<END>',
    'User: Wrong',
    'Hello User: in prose',
  ]
  const expected = await page.evaluate(async (cases) => {
    const s = await import('/script.js')
    const { power_user: p } = await import('/scripts/power-user.js')
    Object.assign(p, {
      allow_name1_display: false,
      allow_name2_display: false,
      custom_stopping_strings: JSON.stringify(['<END>']),
      trim_sentences: false,
    })
    return cases.map((getMessage) => s.cleanUpMessage({ getMessage, isImpersonate: false, isContinue: false }))
  }, cases)
  const policy = outputPolicy({ allowActorName: false, allowUserName: false }, ['<END>'], 'User', 'Guide', [])
  assert.deepEqual(cases.map(policy.clean), expected)
})
