import './setup.ts'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { ChatStore } from '../src/chats/store.ts'
import { completionCounter } from '../src/prompt/encoding.ts'
import { importPreset } from '../src/prompt/import.ts'
import { TokenMeter } from '../src/prompt/token-counter.ts'
import { readProviderKey, setProviderKey } from '../src/providers/credentials.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { installFixture } from './tool-fixture.ts'

function fixture(t: TestContext) {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const actor = store.characters.create({
    name: 'Mira',
    description: 'Station master',
    scenario: 'The lobby',
    greeting: 'Last train.',
  })
  const player = store.characters.create({ name: 'Lin', description: 'A passenger' })
  return { store, actor, player, roster: { actors: [actor.id], muted: [], player: player.id } }
}
const model = 'compatible/test'
const ask = { type: 'ask' as const, text: 'Which train?' }

test('Ordinary chat uses distinct system blocks, a protected greeting marker and a separate trailing instruction', (t) => {
  const { store, roster } = fixture(t)
  const start = (squash_system_messages: boolean) => {
    const { preset } = importPreset({
      main_prompt: 'You are {{char}}.\n',
      jailbreak_prompt: 'Answer briefly.\n',
      squash_system_messages,
    })
    const chat = store.start(1, roster, { promptPreset: store.prompts.create(preset).id })
    return new ChatSession(store, chat).preview(model, ask)
  }
  const plain = start(false)
  const blocks = ['You are Mira.\n', 'A passenger', 'Station master', 'The lobby', '[Start a new Chat]']
  const tail = [
    { role: 'assistant', content: 'Last train.' },
    { role: 'user', content: 'Which train?' },
    { role: 'system', content: 'Answer briefly.\n' },
  ]
  assert.deepEqual(plain.messages, [...blocks.map((content) => ({ role: 'system', content })), ...tail])
  const compact = start(true)
  assert.deepEqual(compact.messages, [
    { role: 'system', content: blocks.slice(0, 4).join('\n') },
    { role: 'system', content: blocks.at(-1) },
    ...tail,
  ])
  assert.equal(compact.placements.find((p) => p.id === 'jailbreak')?.message, 4)
  assert.equal(plain.encoding, 'cl100k_base')
  assert.equal(plain.tokenSource, 'local')
})

test('Depth injections are ordered by depth, order, then role and map every source to the correct message', (t) => {
  const { store, roster, actor } = fixture(t)
  store.characters.update(actor.id, { extensions: { depth_prompt: { role: 'system', depth: 1, prompt: 'From card' } } })
  const fields = ['system', 'user', 'assistant', 'system', 'user']
  const prompts = fields.map((role, i) => ({
    identifier: `p${i}`,
    role,
    content: `v${i}`,
    injection_position: 1,
    injection_depth: 1,
    injection_order: i === 4 ? 50 : 100,
  }))
  const { preset } = importPreset({ prompts })
  const chat = store.start(1, roster, { promptPreset: store.prompts.create(preset).id })
  const preview = new ChatSession(store, chat).preview(model, ask)
  assert.deepEqual(preview.messages.slice(-5), [
    { role: 'user', content: 'v4' },
    { role: 'assistant', content: 'v2' },
    { role: 'user', content: 'v1' },
    { role: 'system', content: 'v0\nv3\nFrom card' },
    { role: 'user', content: 'Which train?' },
  ])
  for (const id of ['p0', 'p3', 'charDepth'])
    assert.equal(preview.placements.find((p) => p.id === id)?.message, preview.messages.length - 2)
})

test('Named examples and ordered tool calls survive both HTTP requests without leaking into the next turn', async (t) => {
  const { store, roster, actor } = fixture(t)
  const calls: { messages: { role: string; name?: string; content: string; tool_call_id?: string }[] }[] = []
  const backend = createServer((req, res) => {
    let body = ''
    req.on('data', (s) => (body += s))
    req.on('end', () => {
      calls.push(JSON.parse(body))
      const useTool = calls.length === 1
      const delta = useTool
        ? {
            role: 'assistant',
            tool_calls: [{ index: 0, type: 'function', id: 'call_1', function: { name: 'fixture', arguments: '{}' } }],
          }
        : { role: 'assistant', content: 'Track 2' }
      const event = {
        id: 'demo',
        object: 'chat.completion.chunk',
        model: 'test',
        created: 1,
        choices: [{ index: 0, delta, finish_reason: useTool ? 'tool_calls' : 'stop' }],
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`)
    })
  })
  backend.listen(0, '127.0.0.1')
  await once(backend, 'listening')
  const address = backend.address()
  assert.ok(address && typeof address !== 'string')
  const saved = readProviderKey('compatible')
  t.after(() => {
    backend.close()
    backend.closeAllConnections()
    return setProviderKey('compatible', saved)
  })
  await setProviderKey('compatible', { apiKey: 'local-test', baseUrl: `http://127.0.0.1:${address.port}/v1` })
  store.characters.update(actor.id, {
    exampleDialogue: '<START>\nLin: one\nLin: two\nMira: three\nmore\n<START>\nLin: four\nMira: five',
  })
  const { preset } = importPreset({ main_prompt: 'Main', jailbreak_prompt: 'After', names_behavior: 1 })
  const chat = store.start(1, roster, { promptPreset: store.prompts.create(preset).id })
  const session = new ChatSession(store, chat)
  installFixture(session)
  const preview = session.preview(model, ask)
  await session.ask(model, ask.text)
  assert.equal(calls.length, 2)
  const first = calls[0]!.messages
  assert.deepEqual({ ...preview.requestParams, messages: preview.messages }, calls[0])
  assert.deepEqual(
    first.filter((m) => m.name?.startsWith('example_')).map((m) => [m.name, m.content]),
    [
      ['example_user', 'one\nLin: two'],
      ['example_assistant', 'three\nmore'],
      ['example_user', 'four'],
      ['example_assistant', 'five'],
    ],
  )
  assert.deepEqual(first.slice(-3), [
    { role: 'assistant', content: 'Last train.', name: 'Mira' },
    { role: 'user', content: ask.text, name: 'Lin' },
    { role: 'system', content: 'After' },
  ])
  const second = calls[1]!.messages
  assert.deepEqual(second.slice(0, first.length), first)
  assert.deepEqual(
    second.slice(-2).map((m) => m.role),
    ['assistant', 'tool'],
  )
  assert.equal(second.at(-1)?.tool_call_id, 'call_1')
  assert.ok(!JSON.stringify(session.preview(model, ask).messages).includes('fixture response'))
})

test('Local token counts respect data-only special strings and bound pathological unsplit text', () => {
  const a = completionCounter('test')
  assert.equal(a, completionCounter('other'))
  const meter = new TokenMeter(a, true)
  assert.ok(meter.measure('<|endoftext|>')! > 0)
  assert.equal(meter.source, 'local')
  const count = meter.measure('甲'.repeat(20000))
  assert.ok(count! > 10000)
  assert.equal(meter.source, 'mixed')
  assert.equal(meter.measure('甲'.repeat(20000)), count)
})

test('A continuation reserves the target once and measures in-chat positions against the correct origin', (t) => {
  const { store, roster } = fixture(t)
  const prompts = [0, 1, 2].map((depth) => ({
    identifier: `depth-${depth}`,
    content: `D${depth}`,
    injection_position: 1,
    injection_depth: depth,
    injection_trigger: ['continue'],
  }))
  for (const prefill of [false, true]) {
    const { preset } = importPreset({ prompts, continue_nudge_prompt: 'Resume', continue_prefill: prefill })
    const chat = store.start(1, roster, { promptPreset: store.prompts.create(preset).id }, null, [
      { role: 'assistant', name: 'Mira', text: 'Opening', timestamp: 1 },
      { role: 'user', name: 'Lin', text: 'Question', timestamp: 2 },
      { role: 'assistant', name: 'Mira', text: 'Answer', timestamp: 3 },
    ])
    const session = new ChatSession(store, chat)
    const view = session.preview(model, { type: 'continue' })
    const lines = view.messages.map((m) => m.content)
    const expected = prefill
      ? ['D2', 'Opening', 'D1', 'Question', 'D0', 'Answer']
      : ['Opening', 'D2', 'Question', 'D1', 'D0', 'Answer', 'Resume']
    assert.deepEqual(lines.slice(-expected.length), expected)
    for (const mode of ['swipe', 'regenerate'] as const) {
      const retry = session.preview(model, { type: 'retry', mode, id: chat.leaf! })
      assert.deepEqual(
        retry.messages.slice(-2).map((m) => m.content),
        ['Opening', 'Question'],
      )
    }
  }
})

test('Shared depth preserves note wrappers and orders the independent card, persona and lore', (t) => {
  const { store, roster, actor, player } = fixture(t)
  store.characters.update(actor.id, { extensions: { depth_prompt: { depth: 1, role: 'system', prompt: 'Card' } } })
  store.characters.update(player.id, { personaInjection: { position: 'depth', depth: 1, role: 'system' } })
  const chat = store.start(1, roster, {
    authorNote: { text: 'Note', depth: 1, role: 'system', interval: 1, order: 100 },
  })
  store.lore.add(1, [{ constant: true, position: 'depth', content: 'Lore', depth: 1, role: 'system' }], chat)
  const view = new ChatSession(store, chat).preview(model, ask)
  assert.equal(view.messages.at(-2)?.content, 'Note\nCard\nA passenger\nLore')
})
