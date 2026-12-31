import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fixture } from '../../web/test/fixture.mjs'
import { configure, guideCard, reference } from './reference.mjs'

test('Ordered local assignments and stacked preset and card regex agree without mutating preview state', {
  timeout: 150000,
}, async (t) => {
  const host = await fixture(t)
  const ref = await reference(t, host)
  const card = guideCard()
  card.data.first_mes = 'token **north**'
  await configure(ref, host.modelURL, card)
  const template = [
    '{{setvar::route::[]}}',
    '{{incvar::route}}/{{decvar::route}}',
    '{{setvar::visits::2}}{{addvar::visits::3}}',
    '{{if false}}{{setvar::visits::99}}{{else}}{{setvar::stop::{{char}}}}{{/if}}',
    '{{setvarkey::bag::key::{{getvar::stop}}}}',
    '{{getvarindex::bag::key}}/{{getvar::visits}}/{{hasvar::route}}',
  ].join('')
  const presetRules = [
    { findRegex: '/token/g', replaceString: 'stage' },
    { findRegex: '/way:/g', replaceString: 'route:', markdownOnly: true, promptOnly: true },
  ].map((rule, index) => ({
    id: `preset-${index}`,
    scriptName: `Preset ${index}`,
    placement: [2],
    trimStrings: [],
    substituteRegex: 0,
    ...rule,
  }))
  const scripts = [
    { findRegex: '/route:(.+)/g', replaceString: 'screen:$1', markdownOnly: true, maxDepth: 0 },
    { findRegex: '/route:(.+)/g', replaceString: 'prompt:$1', promptOnly: true, minDepth: 1 },
    { findRegex: '/stage (?<dir>.+)/g', replaceString: 'way:$<dir>', trimStrings: ['*'], minDepth: 4 },
  ].map((rule, index) => ({
    id: String(index),
    scriptName: `Step ${index}`,
    placement: [2],
    trimStrings: [],
    substituteRegex: 0,
    ...rule,
  }))
  const expected = await ref.evaluate(
    async ({ template, scripts, presetRules, text }) => {
      const ctx = window.SillyTavern.getContext()
      const { extension_settings } = await import('/scripts/extensions.js')
      const { getRegexedString, regex_placement } = await import('/scripts/extensions/regex/engine.js')
      const s = await import('/script.js')
      const engine = await import('/scripts/extensions/regex/engine.js')
      const { getPresetManager } = await import('/scripts/preset-manager.js')
      const character = s.characters[s.this_chid]
      character.data.extensions.regex_scripts = scripts
      extension_settings.character_allowed_regex = [character.avatar]
      extension_settings.preset_allowed_regex = { [engine.getCurrentPresetAPI()]: [engine.getCurrentPresetName()] }
      getPresetManager().getPresetList().settings.extensions = { regex_scripts: presetRules }
      extension_settings.regex = []
      const source = regex_placement.AI_OUTPUT
      const stored = getRegexedString(text, source)
      return {
        expanded: ctx.substituteParams(template),
        display: getRegexedString(stored, source, { isMarkdown: true, depth: 0 }),
        prompt: getRegexedString(stored, source, { isPrompt: true, depth: 1 }),
      }
    },
    { template, scripts, presetRules, text: card.data.first_mes },
  )
  assert.equal(expected.display, 'screen:north')
  assert.equal(expected.prompt, 'prompt:north')
  const { post } = host
  card.data.extensions.regex_scripts = scripts
  const actor = await post('/characters/import', card)
  const preset = await post('/prompt-presets/import', {
    source: { main_prompt: template, extensions: { regex_scripts: presetRules } },
  })
  const chat = await post('/worlds/1/chats', {
    roster: { actors: [actor.id], muted: [] },
    options: { model: 'compatible/test', promptPreset: preset.id },
  })
  const path = `/worlds/1/chats/${chat.id}`
  const get = (suffix = '') => post(path + suffix, undefined, 'GET')
  const state = await get('/regex')
  await post(
    `${path}/regex/cards/${actor.id}`,
    { revision: state.revision, fingerprint: state.cards[0].fingerprint, enabled: [0, 1, 2] },
    'PUT',
  )
  const { cursor, messages } = await get()
  assert.equal(messages[0].content, card.data.first_mes)
  assert.equal(messages[0].displayContent, expected.display)
  for (let i = 0; i < 2; i++) {
    const { messages } = await post(`${path}/prompt-preview`, {
      revision: cursor.revision,
      operation: { type: 'ask', text: 'Next' },
    })
    assert.ok(
      messages.some((m) => m.content.includes(expected.expanded)),
      JSON.stringify(expected),
    )
    assert.equal(messages.find((m) => m.role === 'assistant')?.content, expected.prompt)
    assert.deepEqual((await get('/variables')).entries, [])
  }
})
