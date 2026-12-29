import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fauxAssistantMessage as say } from '@earendil-works/pi-ai'
import { ChatSession } from '../src/runtime/session.ts'
import { model, setup } from './hook-fixture.ts'

test('A model-only replacement can activate a worldbook assignment without mutating the original text', async (t) => {
  const { store, a, mock } = setup(t)
  let chat = store.start(1, { actors: [a.id], muted: [] })
  chat = store.variables.update(chat, { characterId: null, name: 'season', value: 'winter' })
  chat = store.variables.update(chat, { macros: true, tools: false })
  const common = { name: 'example', pattern: 'passcode', flags: 'g', priority: 5, role: 'user', enabled: true } as const
  store.regex.change(chat, 0, undefined, { ...common, scope: 'display', replacement: 'hidden' })
  store.regex.change(chat, 1, undefined, { ...common, scope: 'context', replacement: 'lighthouse' })
  store.lore.add(1, [{ keys: ['lighthouse'], content: 'Weather: {{getvar::season}} {{setvar::season::summer}}' }], chat)
  const session = new ChatSession(store, chat)
  const preview = session.preview(model, { type: 'ask', text: 'passcode' })
  const text = JSON.stringify(preview.messages)
  assert.match(text, /Weather: winter/)
  assert.match(text, /lighthouse/)
  assert.doesNotMatch(text, /passcode|hidden/)
  assert.doesNotMatch(text, /setvar/)
  assert.equal(store.variables.read(chat).entries[0]?.value, 'winter')
  mock.setResponses([say('The light fades.')])
  await session.ask(model, 'passcode')
  const next = session.currentChat!
  const [player] = store.timeline.page(next)
  assert.equal(player?.content, 'passcode')
  assert.equal(player?.displayContent, 'hidden')
  assert.deepEqual(store.variables.read(next).entries, [{ characterId: null, name: 'season', value: 'summer' }])
})
