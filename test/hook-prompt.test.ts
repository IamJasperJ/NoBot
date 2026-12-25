import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import {
  contentText,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
  fauxAssistantMessage as say,
} from '@earendil-works/pi-ai'
import { ChatStore } from '../src/chats/store.ts'
import { models } from '../src/providers/models.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { installFixture } from './tool-fixture.ts'

const model = 'deepseek/hook-prompt'
const ask = { type: 'ask' as const, text: 'current question' }
const invalid = { code: 'INVALID_HOOK_RESULT' }

function setup(t: TestContext) {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  const old = models.getProvider('deepseek')
  const key = process.env.DEEPSEEK_API_KEY
  const mock = fauxProvider({ provider: 'deepseek', models: [{ id: 'hook-prompt' }] })
  process.env.DEEPSEEK_API_KEY = 'test-provider-key'
  models.setProvider(mock.provider)
  t.after(() => {
    if (old) models.setProvider(old)
    if (key === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = key
    store.close()
  })
  const world = store.worlds.create('Local')
  const a = store.characters.create({ name: 'Alice', description: 'private-alice' })
  const b = store.characters.create({ name: 'Bob', description: 'private-bob' })
  const player = store.characters.create({ name: 'Player' })
  for (const card of [a, b, player]) store.cast.add(world.id, card.id)
  const roster = { player: player.id, actors: [a.id, b.id], muted: [] }
  return { store, mock, world, roster, a, b }
}

test('Speaker selection and per-actor generation options match the preview and every provider call', async (t) => {
  const { store, mock, world, roster, a, b } = setup(t)
  const chat = store.start(world.id, roster, { mode: 'all' })
  const session = new ChatSession(store, chat)
  installFixture(session)
  const alice = session.participants.find((p) => p.characterId === a.id)!.id
  const bob = session.participants.find((p) => p.characterId === b.id)!.id
  const calls: boolean[] = []
  const followUpHistory: string[][] = []
  store.hooks.use(
    'history',
    ({ messages }) => {
      followUpHistory.push(messages.map((m) => m.text))
    },
    { characterId: a.id },
  )
  store.hooks.use(
    'speakers',
    ({ selected, preview }) => {
      calls.push(preview)
      return [...selected].reverse()
    },
    { chatId: chat.id },
  )
  store.hooks.use('generation', () => ({ contextWindow: 8192, maxTokens: 128, temperature: 0.6 }))
  store.hooks.use('generation', () => ({ maxTokens: 256, temperature: 0 }), { characterId: b.id })
  store.hooks.use('generation', () => ({ maxTokens: 1 }), { worldId: 1 })
  const view = session.preview(model, ask)
  assert.deepEqual(view.speakers, [bob, alice])
  assert.equal(view.budget.window, 8192)
  assert.equal(view.budget.output, 256)
  assert.equal(mock.state.callCount, 0)
  const requests: { messages: string[]; temperature?: number; maxTokens?: number }[] = []
  mock.setResponses(
    [
      say([fauxText('private-step'), fauxToolCall('fixture', {})], { stopReason: 'toolUse' }),
      say([fauxThinking('private-thought'), fauxText('first answer')]),
      say('second answer'),
    ].map((answer) => (ctx, opts) => {
      requests.push({
        messages: ctx.messages.map((m) => contentText(m.content)),
        temperature: opts?.temperature,
        maxTokens: opts?.maxTokens,
      })
      return answer
    }),
  )
  await session.ask(model, ask.text)
  assert.deepEqual(calls, [true, false])
  assert.deepEqual(
    requests.map((r) => [r.maxTokens, r.temperature]),
    [
      [256, 0],
      [256, 0],
      [128, 0.6],
    ],
  )
  assert.deepEqual(
    requests[0]!.messages,
    view.messages.map((m) => m.content),
  )
  assert.doesNotMatch(requests[0]!.messages.join(' '), /private-alice/)
  assert.match(requests[1]!.messages.join(' '), /fixture response/)
  assert.deepEqual(followUpHistory, [[ask.text, 'first answer']])
  assert.match(requests[2]!.messages.join(' '), /first answer/)
  assert.doesNotMatch(requests[2]!.messages.join(' '), /private-bob|private-step|private-thought|fixture response/)
})

test('Speaker hooks cannot select players, muted or foreign participants or override an explicit target', async (t) => {
  const { store, mock, world, roster, a, b } = setup(t)
  const foreign = new ChatSession(store, store.start(1, roster)).participants.find((p) => p.characterId === a.id)!.id
  const session = new ChatSession(store, store.start(world.id, { ...roster, muted: [b.id] }))
  const id = (characterId: string) => session.participants.find((p) => p.characterId === characterId)!.id
  const observed: string[][] = []
  for (const selection of [[id(roster.player)], [id(b.id)], [foreign], [id(a.id), id(a.id)]]) {
    const remove = store.hooks.use('speakers', ({ actors }) => {
      observed.push(actors.map((p) => p.id))
      return selection
    })
    assert.throws(() => session.preview(model, ask), invalid)
    remove()
  }
  assert.deepEqual(
    observed,
    Array.from({ length: 4 }, () => [id(a.id)]),
  )
  store.hooks.use('speakers', () => [])
  await assert.rejects(session.ask(model, ask.text), { code: 'HOOK_BLOCKED' })
  assert.equal(mock.state.callCount, 0)
  assert.deepEqual(session.preview(model, { ...ask, target: id(b.id) }).speakers, [id(b.id)])
  mock.setResponses([say('named reply')])
  await session.ask(model, ask.text, id(b.id))
  assert.equal(mock.state.callCount, 1)
})

test('History and lore filters narrow the active speaker’s visible context before activation and rendering', async (t) => {
  const { store, mock, world, roster, a, b } = setup(t)
  let chat = store.start(world.id, roster)
  chat = store.play.append(chat, { kind: 'player', text: 'discarded-trigger' }).cursor
  chat = store.play.append(chat, { kind: 'comment', text: 'private-note' }).cursor
  chat = store.play.append(chat, { kind: 'player', text: 'hidden-text' }).cursor
  chat = store.play.visibility(chat, chat.leaf!, true)
  chat = store.play.append(chat, { kind: 'player', text: 'kept-line' }).cursor
  store.lore.add(store.worlds.create('Remote').id, [{ constant: true, content: 'foreign-world' }])
  store.lore.add(world.id, [
    { constant: true, characterIds: [a.id], content: 'alice-lore' },
    { constant: true, characterIds: [b.id], content: 'bob-lore' },
    { constant: true, content: 'discarded-lore' },
    { keys: ['discarded-trigger'], content: 'triggered-lore', scanDepth: 8 },
  ])
  const session = new ChatSession(store, chat, 2)
  const scope = { chatId: chat.id, worldId: world.id, characterId: a.id }
  const original = JSON.stringify(session.preview(model, ask).messages)
  assert.match(original, /triggered-lore/)
  assert.match(original, /discarded-lore/)
  const histories: string[][] = []
  const candidates: string[][] = []
  const snapshots: string[] = []
  store.hooks.use(
    'history',
    ({ messages }) => {
      histories.push(messages.map((m) => m.text))
      return messages.flatMap((m, i) => (m.text.includes('kept-line') ? [i] : []))
    },
    scope,
  )
  store.hooks.use(
    'lore',
    ({ entries }) => {
      candidates.push(entries.map((e) => e.content).sort())
      return entries.filter((e) => e.content !== 'discarded-lore').map((e) => e.key)
    },
    scope,
  )
  store.hooks.use(
    'blocks',
    ({ blocks }) => {
      snapshots.push(JSON.stringify(blocks))
      return blocks.filter((b) => b.id === 'lore').map((b) => ({ index: b.index, text: 'patched-lore' }))
    },
    scope,
  )
  const view = session.preview(model, ask)
  let request: string[] = []
  mock.setResponses([
    (ctx) => {
      request = ctx.messages.map((m) => contentText(m.content))
      return say('answer')
    },
  ])
  await session.ask(model, ask.text)
  assert.deepEqual(
    request,
    view.messages.map((m) => m.content),
  )
  assert.equal(histories.length, 2)
  assert.equal(candidates.length, 2)
  assert.equal(snapshots.length, 2)
  for (const lines of histories) {
    assert.equal(lines.length, 2)
    assert.match(lines[0]!, /discarded-trigger/)
    assert.match(lines[1]!, /kept-line/)
  }
  for (const entries of candidates) assert.deepEqual(entries, ['alice-lore', 'discarded-lore', 'triggered-lore'])
  for (const content of snapshots) assert.match(content, /alice-lore/)
  assert.doesNotMatch(
    JSON.stringify([snapshots, request]),
    /private-note|hidden-text|private-bob|bob-lore|foreign-world|discarded-|triggered-lore/,
  )
  assert.match(request.join(' '), /kept-line/)
  assert.match(request.join(' '), /patched-lore/)
  assert.match(request.join(' '), /current question/)
  assert.match(JSON.stringify(store.timeline.page(session.currentChat!)), /discarded-trigger/)
})

test('Invalid history, lore, generation and block edits fail before inference or persistence', async (t) => {
  const { store, mock, world, roster } = setup(t)
  const preset = store.prompts.get('world').preset
  for (const slot of ['main', 'chatHistory', 'worldInfoBefore'])
    preset.prompts.find((p) => p.identifier === slot)!.forbidOverrides = true
  const chat = store.start(world.id, roster, { promptPreset: store.prompts.create(preset).id })
  store.lore.add(world.id, [{ constant: true, position: 'before', content: 'visible lore' }])
  const session = new ChatSession(store, chat)
  const patch = (id: string, change: { text: string } | { omit: true }) => () =>
    store.hooks.use('blocks', ({ blocks }) => [{ index: blocks.find((b) => b.id === id)!.index, ...change }])
  const removePatch = patch('worldDefinition', { text: 'custom world' })()
  assert.match(JSON.stringify(session.preview(model, ask).messages), /custom world/)
  removePatch()
  for (const register of [
    () => store.hooks.use('history', () => [0]),
    () => store.hooks.use('lore', () => ['unknown']),
    () => store.hooks.use('generation', () => ({ temperature: 3 })),
    () => store.hooks.use('generation', () => ({ temperature: 1, apiKey: 'invalid' })),
    patch('main', { text: 'replace' }),
    patch('worldDefinition', { omit: true }),
    patch('lore', { text: 'replace' }),
    patch('newGroupChat', { text: 'replace' }),
  ]) {
    const remove = register()
    assert.throws(() => session.preview(model, ask), invalid)
    await assert.rejects(session.ask(model, ask.text), invalid)
    remove()
  }
  assert.equal(mock.state.callCount, 0)
  assert.equal(store.timeline.page(chat).length, 0)
})

test('Extra lore scan depth cannot expose earlier dialogue through history macros', (t) => {
  const { store, world, roster } = setup(t)
  const preset = store.prompts.get('world').preset
  preset.prompts.find((p) => p.identifier === 'main')!.content = 'Current: {{lastUserMessage}}'
  let chat = store.start(world.id, roster, { promptPreset: store.prompts.create(preset).id })
  chat = store.play.append(chat, { kind: 'player', text: 'past-trigger' }).cursor
  chat = store.play.append(chat, { kind: 'narrator', text: 'visible' }).cursor
  store.lore.add(world.id, [{ keys: ['past-trigger'], content: 'deep match', scanDepth: 9 }])
  const session = new ChatSession(store, chat, 1)
  const view = () => JSON.stringify(session.preview(model, { type: 'follow' }).messages)
  assert.match(view(), /deep match/)
  assert.doesNotMatch(view(), /past-trigger/)
  store.hooks.use('history', ({ messages }) => messages.map((_, i) => i))
  assert.doesNotMatch(view(), /deep match|past-trigger/)
})
