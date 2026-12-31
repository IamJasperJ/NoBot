import assert from 'node:assert/strict'
import { test } from 'node:test'
import { selectStops } from '../../src/providers/stops.ts'
import { outputPolicy } from '../../src/runtime/output-policy.ts'
import { fixture } from '../../web/test/fixture.mjs'
import { configure, guideCard, reference } from './reference.mjs'

test('Chat completion cleanup respects speaker roles and split stop suffixes', { timeout: 150000 }, async (t) => {
  const sent = []
  const host = await fixture(t, async (req, res) => {
    if (req.method === 'GET')
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'test' }] }))
    let raw = ''
    for await (const part of req) raw += part
    sent.push(JSON.parse(raw).stop)
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const [content, finish_reason] of [
      ['Visible<FI', null],
      ['FTH>ignored', 'stop'],
    ]) {
      const choices = [{ index: 0, delta: { role: 'assistant', content }, finish_reason }]
      res.write(`data: ${JSON.stringify({ model: 'test', choices })}\n\n`)
    }
    res.end('data: [DONE]\n\n')
  })
  const page = await reference(t, host)
  const base = await configure(page, host.modelURL, guideCard())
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

  const strings = JSON.stringify(['<{{char}}>', '', null, '12345678901234567', '\nX:', '<FOUR>', '<FIFTH>', '<SIX>'])
  const referenceStops = await page.evaluate(async (value) => {
    const { power_user, getCustomStoppingStrings } = await import('/scripts/power-user.js')
    const { oai_settings, createGenerationParameters } = await import('/scripts/openai.js')
    power_user.custom_stopping_strings = value
    power_user.custom_stopping_strings_macro = true
    const out = { local: getCustomStoppingStrings() }
    for (const chat_completion_source of ['custom', 'claude', 'makersuite']) {
      const { generate_data } = await createGenerationParameters(
        { ...oai_settings, chat_completion_source },
        'test',
        'normal',
        [{ role: 'user', content: 'Test' }],
      )
      out[chat_completion_source] = generate_data.stop
    }
    return out
  }, strings)
  assert.deepEqual(referenceStops.local, ['<Guide>', '12345678901234567', '\nX:', '<FOUR>', '<FIFTH>', '<SIX>'])
  assert.deepEqual(selectStops('anthropic-messages', referenceStops.local), referenceStops.claude)
  assert.deepEqual(selectStops('google-generative-ai', referenceStops.local), referenceStops.makersuite)
  const { post } = host
  const preset = await post('/prompt-presets/import', {
    source: { ...base, custom_stopping_strings: strings, custom_stopping_strings_macro: true },
  })
  const actor = await post('/characters', { name: 'Guide' })
  const chat = await post('/worlds/1/chats', {
    roster: { actors: [actor.id], muted: [] },
    options: { model: 'compatible/test', promptPreset: preset.id },
  })
  const path = `/worlds/1/chats/${chat.id}`
  const request = { revision: chat.revision, operation: { type: 'ask', text: 'Test' } }
  const preview = await post(`${path}/prompt-preview`, request)
  assert.deepEqual(preview.requestParams.stop, referenceStops.custom)
  assert.deepEqual(preview.stopUsage, { local: 6, sent: 4 })
  await host.page.goto(host.base)
  await host.page.locator('.draft').fill('Test')
  await host.page.getByRole('button', { name: '发送', exact: true }).click()
  await host.page.getByText('Visible', { exact: true }).first().waitFor()
  await host.page.getByRole('button', { name: '让角色接话', exact: true }).waitFor()
  const stored = (await post(path, undefined, 'GET')).messages.at(-1)
  assert.deepEqual(sent, [referenceStops.custom])
  assert.equal(stored.displayContent, 'Visible')
  assert.equal(stored.content, 'Visible<FIFTH>ignored')
})
