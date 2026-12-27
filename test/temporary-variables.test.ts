import assert from 'node:assert/strict'
import { test } from 'node:test'
import { contentText, fauxToolCall, fauxAssistantMessage as say } from '@earendil-works/pi-ai'
import { importPreset } from '../src/prompt/import.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { VariableTurn } from '../src/variables/runtime.ts'
import { model, setup } from './hook-fixture.ts'

const ask = { type: 'ask', text: 'Start' } as const

test('Temporary macros compute across imported prompt blocks without granting chat, card or private writes', async (t) => {
  const { store, a, mock } = setup(t)
  const { preset } = importPreset({
    prompts: [
      { identifier: 'set', content: '{{setvar::weather::sun}}Forecast.' },
      { identifier: 'use', content: 'Read={{getvar::weather}} {{setprivate::secret::denied}}' },
    ],
  })
  assert.equal(preset.temporaryVariables, false)
  const id = store.prompts.create({ ...preset, temporaryVariables: true }).id
  store.characters.update(a.id, { description: 'Card={{getvar::weather}} {{setvar::card::forbidden}}' })
  let chat = store.start(1, { actors: [a.id], muted: [] }, { promptPreset: id })
  chat = store.variables.update(chat, { characterId: null, name: 'weather', value: 'rain' })
  const before = store.variables.read(chat)
  const session = new ChatSession(store, chat)
  const preview = session.preview(model, ask)
  const wire = () => JSON.stringify(preview.messages)
  assert.match(wire(), /Read=sun/)
  assert.match(wire(), /Card=rain/)
  assert.match(wire(), /\{\{setvar::card::forbidden\}\}/)
  assert.match(wire(), /\{\{setprivate::secret::denied\}\}/)
  assert.deepEqual(preview.tools, [])
  assert.deepEqual(store.variables.read(chat), before)
  mock.setResponses([
    (ctx) => {
      assert.match(JSON.stringify(ctx.messages), /Read=sun/)
      return say('Answer={{getvar::weather}}')
    },
    say('Alternative'),
  ])
  assert.equal(contentText((await session.ask(model, ask.text)).content), 'Answer=rain')
  const initial = session.currentChat!
  await session.retry(model, initial.leaf!)
  assert.deepEqual(store.variables.read(session.currentChat!), before)
  session.switchTo(initial.leaf!)
  assert.deepEqual(store.variables.read(session.currentChat!), before)
})

test('Temporary evaluation does not capture explicitly authorized tool writes or leak to later speakers', async (t) => {
  const { store, world, roster, mock } = setup(t)
  const { preset } = importPreset({
    main_prompt: 'Previous={{getvar::weather}} {{setvar::weather::local}} Local={{getvar::weather}}',
  })
  const id = store.prompts.create({ ...preset, temporaryVariables: true }).id
  let chat = store.start(world.id, roster, { mode: 'all', promptPreset: id })
  chat = store.variables.update(chat, { macros: true, tools: true })
  const session = new ChatSession(store, chat)
  const wires: string[] = []
  const replies = [
    say(fauxToolCall('set_variable', { scope: 'chat', name: 'weather', value: 'tool' }), { stopReason: 'toolUse' }),
    say('One'),
    say('Two'),
  ]
  mock.setResponses(
    replies.map((reply) => (ctx) => {
      wires.push(JSON.stringify(ctx.messages))
      return reply
    }),
  )
  await session.ask(model, ask.text)
  assert.equal(wires.length, 3)
  assert.match(wires[0]!, /Previous=\s+Local=local/)
  assert.match(wires[2]!, /Previous=tool\s+Local=local/)
  assert.deepEqual(store.variables.read(session.currentChat!).entries, [
    { characterId: null, name: 'weather', value: 'tool' },
  ])
})

test('A temporary overlay is bounded, can hide saved values, and is discarded when compilation ends', () => {
  const turn = new VariableTurn({
    macros: false,
    tools: false,
    entries: [{ characterId: null, name: 'x', value: 'saved' }],
  })
  const a = turn.speaker(null, true)
  assert.equal(a.resolve('deletevar', ['x'], 'remove', true), '')
  assert.equal(a.resolve('getvar', ['x'], 'read', false), '')
  assert.equal(a.resolve('getvar', ['x'], undefined, false), 'saved')
  for (let i = 0; i < 16; i++) a.resolve('setvar', [`k${i}`, 'a'.repeat(4000)], 'one', true)
  assert.throws(() => a.resolve('setvar', ['extra', 'b'], 'two', true), { code: 'VARIABLE_LIMIT' })
  a.accept([], [])
  assert.equal(a.resolve('getvar', ['x'], 'read', false), 'saved')
  assert.deepEqual(a.writes, [])
  assert.equal(turn.speaker(null).resolve('getvar', ['k0'], 'check', false), '')
})
