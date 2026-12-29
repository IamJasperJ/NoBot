import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setImmediate as nextTick } from 'node:timers/promises'
import { contentText, fauxProvider, fauxToolCall, fauxAssistantMessage as say } from '@earendil-works/pi-ai'
import { ChatStore } from '../src/chats/store.ts'
import { translator } from '../src/i18n/index.ts'
import { models } from '../src/providers/models.ts'
import { Generations } from '../src/runtime/generations.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { model, setup } from './hook-fixture.ts'
import { installFixture } from './tool-fixture.ts'

test('Store notifications wait for the outer commit and disappear on rollback', (t) => {
  const { store, db, roster, world } = setup(t)
  const observed: string[] = []
  store.hooks.on('chat.selected', (e) => observed.push(`select ${e.chatId}`))
  store.hooks.on('chat.changed', (e) => observed.push(`${e.change} ${e.revision} ${db.isTransaction}`))
  store.hooks.on('message.saved', (e) => observed.push(`${e.kind} ${e.text} ${db.isTransaction}`))
  store.hooks.on('world.changed', (e) => observed.push(e.change))
  store.hooks.on('character.changed', (e) => observed.push(e.change))
  assert.throws(
    () =>
      store.transaction(() => {
        const chat = store.start(world.id, roster, {}, 'discard me')
        store.play.append(chat, { kind: 'narrator', text: 'rejected' })
        store.characters.create({ name: 'rolled back' })
        store.worlds.create('rolled back')
        throw new Error('Rollback')
      }),
    /Rollback/,
  )
  assert.deepEqual(observed, [])
  const chat = store.transaction(() => {
    const value = store.start(world.id, roster, {}, 'greeting')
    assert.equal(observed.length, 0)
    return value
  })
  assert.deepEqual(observed, [`select ${chat.id}`, 'dialogue greeting false', 'created 1 false'])
  observed.length = 0
  const next = store.play.append(chat, { kind: 'comment', text: 'private note' }).cursor
  const last = store.play.append(next, { kind: 'narrator', text: 'rain' }).cursor
  assert.deepEqual(observed, ['appended 2 false', 'narrator rain false', 'appended 3 false'])
  assert.throws(() => store.play.append(next, { kind: 'player', text: 'stale' }), { code: 'STALE_CHAT' })
  assert.equal(observed.length, 3)
  store.edit(last, last.leaf!, 'snow', false)
  assert.equal(observed.at(-1), 'edited 4 false')
})

test('Input filters precede speaker selection and preview has no lifecycle side effects', async (t) => {
  const { store, mock, roster, world, b } = setup(t)
  const chat = store.start(world.id, roster)
  const session = new ChatSession(store, chat)
  const phases: string[] = []
  const texts: string[] = []
  const input = store.hooks.transformInput(({ text }) => `@B ${text}`, { worldId: world.id })
  const suffix = store.hooks.transformInput(({ text }) => `${text}!`, { chatId: chat.id })
  store.hooks.transformInput(() => 'wrong world', { worldId: 1 })
  store.hooks.on('generation.started', (e) => phases.push(e.operation))
  store.hooks.on('speaker.started', (e) => phases.push(e.characterId!))
  store.hooks.on('generation.finished', (e) => phases.push(e.outcome))
  store.hooks.on('message.saved', (e) => texts.push(e.text))
  const preview = session.preview(model, { type: 'ask', text: 'go' })
  assert.equal(preview.speakers[0], session.participants.find((p) => p.characterId === b.id)?.id)
  assert.ok(JSON.stringify(preview.messages).includes('@B go!'))
  assert.deepEqual(phases, [])
  assert.deepEqual(texts, [])
  assert.equal(mock.state.callCount, 0)
  mock.setResponses([say('done')])
  await session.ask(model, 'go')
  assert.deepEqual(texts, ['@B go!', 'done'])
  assert.deepEqual(phases, ['ask', b.id, 'completed'])
  input()
  suffix()
  assert.doesNotMatch(JSON.stringify(session.preview(model, { type: 'ask', text: 'next' }).messages), /next!|@B next/)
})

test('A prompt provider sees scoped visible text once per speaker, even across tool calls', async (t) => {
  const { store, mock, world, roster, a, b } = setup(t)
  const initial = store.start(world.id, roster, { mode: 'all' })
  const chat = store.play.append(initial, { kind: 'comment', text: 'private note' }).cursor
  const session = new ChatSession(store, chat)
  installFixture(session)
  const inspections: string[] = []
  const phases: string[] = []
  const payloads: string[] = []
  const frozen: boolean[] = []
  const controller = new AbortController()
  const scope = { worldId: world.id, chatId: chat.id, characterId: a.id, signal: controller.signal }
  store.hooks.addPrompt(
    'test.actor',
    (ctx) => {
      inspections.push(JSON.stringify(ctx))
      frozen.push(Object.isFrozen(ctx) && Object.isFrozen(ctx.messages) && ctx.messages.every(Object.isFrozen))
      return { text: 'first-only', placement: 0 }
    },
    scope,
  )
  store.hooks.addPrompt(
    'test.other',
    (ctx) => {
      inspections.push(JSON.stringify(ctx))
      return { text: 'second-only' }
    },
    { characterId: b.id },
  )
  store.hooks.addPrompt('test.skipped', () => ({ text: 'never' }), { worldId: 1 })
  store.hooks.on('tool.started', (event) => {
    phases.push('start')
    payloads.push(JSON.stringify(event))
  })
  store.hooks.on('tool.finished', (event) => {
    phases.push('end')
    payloads.push(JSON.stringify(event))
  })
  const view = session.preview(model, { type: 'ask', text: 'visit' })
  assert.ok(view.placements.some((p) => p.id === 'hook/test.actor' && p.placement === 0))
  assert.equal(inspections.length, 1)
  assert.equal(JSON.parse(inspections[0]!).preview, true)
  const requests: string[] = []
  mock.setResponses([
    (ctx) => {
      requests.push(JSON.stringify(ctx.messages))
      assert.deepEqual(
        ctx.messages.map((m) => contentText(m.content)),
        view.messages.map((m) => m.content),
      )
      return say(fauxToolCall('fixture', {}), { stopReason: 'toolUse' })
    },
    (ctx) => {
      requests.push(JSON.stringify(ctx.messages))
      return say('first answer')
    },
    (ctx) => {
      requests.push(JSON.stringify(ctx.messages))
      return say('second answer')
    },
  ])
  await session.ask(model, 'visit')
  assert.deepEqual(phases, ['start', 'end'])
  assert.equal(inspections.length, 3)
  assert.deepEqual(frozen, [true, true])
  assert.match(inspections[2]!, /first answer/)
  assert.doesNotMatch(
    inspections.join('') + payloads.join(''),
    /private note|secret-a|secret-b|fixture response|test-provider-key|first-only|second-only/,
  )
  for (const request of requests.slice(0, 2)) assert.equal(request.match(/first-only/g)?.length, 1)
  assert.match(requests[2]!, /second-only/)
  assert.doesNotMatch(requests[2]!, /first-only|never|fixture response|secret-a/)
  assert.doesNotMatch(JSON.stringify(store.history(session.currentChat!)), /first-only|second-only/)
  controller.abort()
  assert.doesNotMatch(JSON.stringify(session.preview(model, { type: 'ask', text: 'next' })), /first-only/)
})

test('Rejected input and failed group turns never publish partial messages', async (t) => {
  const { store, mock, world, roster } = setup(t)
  const chat = store.start(world.id, roster, { mode: 'all' })
  const session = new ChatSession(store, chat)
  const saved: number[] = []
  const outcomes: string[] = []
  store.hooks.on('message.saved', (e) => saved.push(e.messageId))
  store.hooks.on('generation.finished', (e) => outcomes.push(e.outcome))
  const clear = store.hooks.transformInput(() => '   ')
  await assert.rejects(session.ask(model, 'question'), { code: 'INVALID_HOOK_RESULT' })
  clear()
  const remove = store.hooks.addPrompt('test.bad', () => ({ text: 'x'.repeat(12001) }))
  await assert.rejects(session.ask(model, 'question'), { code: 'INVALID_HOOK_RESULT' })
  assert.equal(mock.state.callCount, 0)
  remove()
  mock.setResponses([say('first answer'), say('')])
  await assert.rejects(session.ask(model, 'question'), { code: 'EMPTY_MODEL_REPLY' })
  session.onSpeaker(() => session.stop())
  await assert.rejects(session.ask(model, 'question'), { code: 'GENERATION_CANCELLED' })
  assert.deepEqual(saved, [])
  assert.equal(store.history(chat).length, 0)
  assert.deepEqual(outcomes, ['failed', 'failed', 'failed', 'cancelled'])
})

test('Observers are disposable, immutable and isolated from other hosts and write outcomes', async (t) => {
  const { store, roster } = setup(t)
  const other = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => other.close())
  const chat = store.start(1, roster)
  const errors: string[] = []
  t.mock.method(console, 'error', (line: string) => errors.push(line))
  const calls: string[] = []
  const abort = new AbortController()
  store.hooks.on('message.saved', () => {
    throw new Error('private data')
  })
  store.hooks.on('message.saved', async () => {
    throw new Error('private data')
  })
  store.hooks.on('message.saved', (e) => calls.push(`${Object.isFrozen(e)} ${e.text}`), { signal: abort.signal })
  const after = store.play.append(chat, { kind: 'player', text: 'first' }).cursor
  abort.abort()
  store.play.append(after, { kind: 'player', text: 'second' })
  other.start(1, { actors: [], muted: [] })
  await nextTick()
  assert.deepEqual(calls, ['true first'])
  assert.equal(errors.length, 4)
  assert.ok(errors.every((line) => JSON.parse(line).event === 'hook.failed' && !line.includes('private data')))
})

test('Generation observers see the active job and cannot bypass the per-chat lock', async (t) => {
  const { store, roster, mock } = setup(t)
  const chat = store.start(1, roster)
  const jobs = new Generations(
    store,
    translator(() => 'en'),
  )
  t.after(() => jobs.close())
  let active: string | undefined
  store.hooks.on('generation.started', () => {
    active = jobs.current(chat)?.id
  })
  mock.setResponses([say('yes')])
  const job = jobs.start(chat, { type: 'ask', text: 'next' })
  await job.finished
  assert.equal(active, job.state.id)
  assert.equal(job.state.phase, 'completed')
})

test('Only the final committed text and selection are visible to observers', (t) => {
  const { store, roster } = setup(t)
  const first = store.start(1, roster)
  const second = store.start(1, roster)
  const saved: string[] = []
  const selections: (number | null)[] = []
  store.hooks.api.on('message.saved', (e) => saved.push(e.text))
  store.hooks.api.on('chat.selected', (e) => selections.push(e.chatId))
  const end = store.transaction(() => {
    store.activate(1, first.id)
    store.activate(1, second.id)
    const hidden = store.play.append(second, { kind: 'player', text: 'private' }).cursor
    const after = store.play.visibility(hidden, hidden.leaf!, true)
    const edited = store.play.append(after, { kind: 'narrator', text: 'draft' }).cursor
    return store.edit(edited, edited.leaf!, 'final', false).cursor
  })
  assert.deepEqual(saved, ['final'])
  assert.deepEqual(selections, [end.id])
  assert.deepEqual(Object.keys(store.hooks.api).sort(), [
    'addAsyncPrompt',
    'addPrompt',
    'on',
    'registerCommand',
    'registerMacro',
    'registerProgram',
    'registerTokenCounter',
    'registerTool',
    'transformInput',
    'transformReply',
    'use',
  ])
  store.remove(end)
  assert.deepEqual(selections, [end.id, null])
})

test('Long SDK sessions bound visible history without separating tool calls from results', async (t) => {
  const { store, roster, mock } = setup(t)
  const chat = store.start(1, roster)
  const session = new ChatSession(store, chat, 3)
  installFixture(session)
  mock.setResponses([
    say('one'),
    say(fauxToolCall('fixture', {}), { stopReason: 'toolUse' }),
    say('two'),
    say('three'),
    say('four'),
  ])
  const visible: number[] = []
  store.hooks.addPrompt('example.count', (ctx) => {
    visible.push(ctx.messages.length)
    return undefined
  })
  await session.ask(model, 'first')
  await session.ask(model, 'second')
  await session.ask(model, 'third')
  assert.deepEqual(
    session.agent.state.messages.map((m) => m.role),
    ['system', 'assistant', 'toolResult', 'assistant', 'user', 'assistant'],
  )
  const restored = new ChatSession(store, session.currentChat!, 3)
  assert.deepEqual(
    restored.agent.state.messages.slice(1).map((m) => m.role),
    session.agent.state.messages.slice(1).map((m) => m.role),
  )
  await session.ask(model, 'fourth')
  assert.deepEqual(visible, [1, 3, 4, 4])
  assert.equal(session.agent.state.messages.length, 4)
  assert.equal(store.history(session.currentChat!).length, 8)
})

test('A throwing filter fails closed and an oversized prompt is omitted before the current input', async (t) => {
  const { store, roster, mock } = setup(t)
  const session = new ChatSession(store, store.start(1, roster))
  const logs: string[] = []
  t.mock.method(console, 'error', (line: string) => logs.push(line))
  const off = store.hooks.transformInput(() => {
    throw new Error('sensitive input')
  })
  await assert.rejects(session.ask(model, 'unchanged'), { code: 'HOOK_FAILED' })
  assert.equal(mock.state.callCount, 0)
  assert.ok(!logs.join('').includes('sensitive input'))
  off()
  store.hooks.addPrompt('first', () => ({ text: 'X'.repeat(12000) }))
  assert.throws(() => store.hooks.addPrompt('first', () => undefined), { code: 'INVALID_HOOK_NAME' })
  const limited = fauxProvider({
    provider: 'deepseek',
    models: [{ id: 'limited', contextWindow: 1024, maxTokens: 128 }],
  })
  models.setProvider(limited.provider)
  const view = session.preview('deepseek/limited', { type: 'ask', text: 'keep this' })
  assert.ok(view.excluded.some((entry) => entry.id === 'hook/first' && entry.reason === 'budget'))
  assert.ok(view.messages.some((m) => m.content.includes('keep this')))
})

test('Scoped reply filters publish only final text to subscribers, the next speaker, and storage', async (t) => {
  const { store, world, roster, a, mock } = setup(t)
  const chat = store.start(world.id, roster, { mode: 'all' })
  const session = new ChatSession(store, chat)
  installFixture(session)
  const streamed: string[] = []
  const saved: string[] = []
  const scope = { worldId: world.id, characterId: a.id }
  store.hooks.transformReply(({ text }) => text.replace('hidden', 'public'), scope)
  store.hooks.transformReply(({ text }) => `[${text}]`, scope)
  store.hooks.on('message.saved', (e) => saved.push(e.text))
  session.onText((delta) => streamed.push(delta))
  mock.setResponses([
    say(fauxToolCall('fixture', {}), { stopReason: 'toolUse' }),
    say('hidden text'),
    (ctx) => {
      assert.doesNotMatch(JSON.stringify(ctx.messages), /hidden text/)
      assert.match(JSON.stringify(ctx.messages), /\[public text\]/)
      return say('unfiltered')
    },
  ])
  await session.ask(model, 'question')
  assert.equal(streamed.join(''), '[public text]unfiltered')
  assert.deepEqual(saved, ['question', '[public text]', 'unfiltered'])
  assert.deepEqual(
    session.history().map((m) => m.content),
    saved,
  )
  assert.ok(store.transcript(session.currentChat!).some((m) => m.role === 'toolResult'))
  assert.doesNotMatch(JSON.stringify(session.agent.state.messages), /hidden text/)
})

test('Reply filter failures never publish unfiltered output or persist a partial turn', async (t) => {
  const { store, world, roster, mock } = setup(t)
  const chat = store.start(world.id, roster)
  const session = new ChatSession(store, chat)
  const text: string[] = []
  session.onText((delta) => text.push(delta))
  const off = store.hooks.transformReply(() => '')
  mock.setResponses([say('raw'), say('next')])
  await assert.rejects(session.ask(model, 'first'), { code: 'INVALID_HOOK_RESULT' })
  assert.deepEqual(session.history(), [])
  assert.deepEqual(text, [])
  off()
  await session.ask(model, 'again')
  assert.equal(text.join(''), 'next')
})
