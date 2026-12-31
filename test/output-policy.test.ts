import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { ChatStore } from '../src/chats/store.ts'
import { importPreset } from '../src/prompt/import.ts'
import { outputPolicy } from '../src/runtime/output-policy.ts'
import { ChatSession } from '../src/runtime/session.ts'

test('Output boundaries agree at every split and never expose partial speaker or stop markers', () => {
  const policy = outputPolicy(
    { allowActorName: false, allowUserName: false, disableGroupTrimming: false },
    ['<END>', '🚪'],
    'Reader',
    'Guide',
    ['Guide', 'Li'],
  )!
  for (const [text, expected] of [
    ['Guide: Hey\nGuide: next\nReader: no', 'Hey\nnext'],
    ['Words Li: valid\nLi: no', 'Words Li: valid'],
    ['A<EN', 'A'],
    ['A<END>bad', 'A'],
    ['A🚪after', 'A'],
    ['Guide: H\nGu', 'H\nGu'],
    ['Reader: oops', ''],
    ['Guide: \nReader: oops', ''],
    ['A\nLiam: not Li', 'A\nLiam: not Li'],
  ] as const) {
    assert.equal(policy.clean(text), expected)
    for (let i = 0; i <= text.length; i++) {
      const read = policy.stream()
      const a = read(text.slice(0, i))
      assert.ok(expected.startsWith(a))
      assert.equal(a + read(text.slice(i)) + read('', true), expected)
    }
  }
  assert.equal(outputPolicy({}, [], 'Reader', 'Guide', []), undefined)
})

test('Imported stops expand once per speaker and preserve the provider output separately from visible history', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  await store.catalog.saveKey('compatible', { apiKey: 'test', baseUrl: 'http://127.0.0.1:1/v1' })
  const profile = store.characters.create({ name: 'Guide' })
  const { preset } = importPreset({
    main_prompt: 'Story',
    custom_stopping_strings: '["<{{char}}>"]',
    allow_name2_display: false,
  })
  const selected = store.prompts.create(preset)
  const model = 'compatible/test'
  const chat = store.start(1, { actors: [profile.id], muted: [] }, { model, promptPreset: selected.id })
  const session = new ChatSession(store, chat)
  const deltas: string[] = []
  session.onText((t) => deltas.push(t))
  const parts = ['Gu', 'ide: Hi', '<Gui', 'de>ignored']
  const sent: unknown[] = []
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)).stop)
    const body = parts
      .map(
        (content, i) =>
          'data: ' +
          JSON.stringify({
            choices: [{ index: 0, delta: { content }, finish_reason: i === parts.length - 1 ? 'stop' : null }],
          }) +
          '\n\n',
      )
      .join('')
    return new Response(`${body}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
  })
  assert.deepEqual(session.preview(model, { type: 'ask', text: 'Hello' }).requestParams?.stop, ['<Guide>'])
  await session.ask(model, 'Hello')
  assert.deepEqual(sent, [['<Guide>']])
  assert.equal(deltas.join(''), 'Hi')
  const line = store.timeline.page(session.currentChat!).at(-1)!
  assert.equal(line.content, parts.join(''))
  assert.equal(line.displayContent, 'Hi')
  assert.deepEqual(store.prompts.get(selected.id).preset.generation?.stop, ['<{{char}}>'])
  assert.throws(() => importPreset({ main_prompt: 'x', custom_stopping_strings: 'bad' }))
  const scripted = new ChatSession(store, session.currentChat!, null, 'visible', {
    isMobile: false,
    promptFilter: async (stage) =>
      stage.stage === 'context' ? { stage: 'context' } : { stage: 'prompt', edits: [], controls: { stop: ['<Next>'] } },
  })
  parts.splice(0, parts.length, 'Guide: Second', '<Ne', 'xt>ignored')
  const stream: string[] = []
  scripted.onText((value) => stream.push(value))
  await scripted.ask(model, 'Next')
  assert.deepEqual(sent[1], ['<Next>'])
  assert.equal(stream.join(''), 'Second')
  assert.equal(store.timeline.page(scripted.currentChat!).at(-1)?.displayContent, 'Second')
})
