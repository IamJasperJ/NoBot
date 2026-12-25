import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fauxText, fauxToolCall, fauxAssistantMessage as say } from '@earendil-works/pi-ai'
import { translator } from '../src/i18n/index.ts'
import { parseCommand } from '../src/play/commands.ts'
import { Generations } from '../src/runtime/generations.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { model, setup } from './hook-fixture.ts'
import { installFixture } from './tool-fixture.ts'

test('Manual messages, greeting choices and edits share scoped filters but private notes remain private', (t) => {
  const { store } = setup(t)
  const hooks = store.hooks.api
  const actor = store.characters.create({
    name: 'Kai',
    greeting: '{{demo.greet::{{char}}}}',
    alternateGreetings: ['Hello'],
  })
  const scope = { worldId: 1, characterId: actor.id }
  const seen: string[] = []
  hooks.registerMacro('demo.greet', ({ args }) => `Hi ${args[0]}`, scope)
  hooks.use(
    'message',
    ({ kind, text, preview }) => {
      seen.push(`${kind} ${preview}`)
      return `${text}!`
    },
    scope,
  )
  hooks.transformInput(({ text }) => `${text}2`)
  hooks.use('input', ({ text }) => `${text}1`, { priority: 10 })
  const chat = store.start(1, { actors: [actor.id], muted: [] })
  assert.equal(store.history(chat)[0]?.content, 'Hi Kai!')
  const { speakerId, lines } = store.greetings(chat)
  assert.deepEqual(
    lines.map((e) => e.text),
    ['Hi Kai!', 'Hello!'],
  )
  let cur = store.chooseGreeting(chat, 1)
  cur = store.play.append(cur, { kind: 'character', target: speakerId, text: 'next' }).cursor
  assert.equal(store.history(cur).at(-1)?.content, 'next!')
  cur = store.edit(cur, cur.leaf!, 'rewrite').cursor
  assert.equal(store.history(cur).at(-1)?.content, 'rewrite!')
  cur = store.play.append(cur, { kind: 'player', text: 'test' }).cursor
  assert.equal(store.history(cur).at(-1)?.content, 'test12')
  assert.deepEqual(seen.slice(0, -2), ['greeting false', 'greeting true', 'greeting true', 'greeting false'])
  assert.deepEqual(seen.slice(-2), ['character false', 'edit false'])
  hooks.use('message', () => {
    throw new Error('Private text escaped.')
  })
  cur = store.play.append(cur, { kind: 'comment', text: 'private' }).cursor
  store.edit(cur, cur.leaf!, 'updated private')
})

test('Only explicit custom commands dispatch and returned actions pass through normal validation', (t) => {
  const { store, roster } = setup(t)
  const a = store.start(1, roster)
  const b = store.start(1, roster)
  const hooks = store.hooks.api
  assert.throws(() => hooks.registerCommand('ASK', () => undefined), { code: 'INVALID_HOOK_NAME' })
  const off = hooks.registerCommand('note.add', ({ text }) => ({ type: 'line', line: { kind: 'narrator', text } }), {
    chatId: a.id,
  })
  assert.deepEqual(parseCommand(store, a, '/Note.add {{input}}', '/ask nope'), {
    type: 'line',
    line: { kind: 'narrator', text: '/ask nope' },
  })
  assert.throws(() => parseCommand(store, a, '/note.add'), { code: 'INVALID_HOOK_RESULT' })
  assert.throws(() => parseCommand(store, b, '/note.add hello'), { code: 'UNSUPPORTED_COMMAND' })
  off()
  assert.throws(() => parseCommand(store, a, '/note.add hello'), { code: 'UNSUPPORTED_COMMAND' })
  hooks.registerCommand('demo', ({ text }) => ({ type: 'run', operation: { type: 'ask', text } }))
  assert.deepEqual(parseCommand(store, a, '/demo hello'), { type: 'run', operation: { type: 'ask', text: 'hello' } })
})

test('Asynchronous contributions run once per speaker and only real model calls pass through guards', async (t) => {
  const { store, roster, mock, db } = setup(t)
  const chat = store.start(1, roster)
  const session = new ChatSession(store, chat)
  installFixture(session)
  const hooks = store.hooks.api
  const trace: string[] = []
  const operation = { type: 'ask', text: 'test' } as const
  hooks.addAsyncPrompt('demo', async ({ preview }, signal) => {
    assert.equal(signal.aborted || db.isTransaction, false)
    trace.push(preview ? 'preview' : 'real')
    return { text: 'async context' }
  })
  hooks.use('request', async ({ request }) => {
    trace.push(`allow${request}`)
    return true
  })
  hooks.use('tool', ({ name }) => {
    trace.push(name)
    return true
  })
  hooks.use('commit', ({ text }) => {
    trace.push(`commit ${text}`)
    return true
  })
  hooks.on('request.started', (e) => trace.push(`start${e.request}`))
  hooks.on('request.finished', (e) => trace.push(`end${e.request}`))
  hooks.on('generation.text', (e) => trace.push(`text ${e.text}`))
  hooks.on('speaker.finished', (e) => trace.push(`done${e.requests}`))
  assert.throws(() => session.preview(model, operation), { code: 'ASYNC_PREVIEW_REQUIRED' })
  const view = await session.previewAsync(model, operation)
  assert.deepEqual(trace, ['preview'])
  assert.match(JSON.stringify(view.messages), /async context/)
  const wire: string[] = []
  mock.setResponses([
    (ctx) => {
      wire.push(JSON.stringify(ctx.messages))
      return say(fauxToolCall('fixture', {}), { stopReason: 'toolUse' })
    },
    (ctx) => {
      wire.push(JSON.stringify(ctx.messages))
      return say('answer')
    },
  ])
  await session.ask(model, 'test')
  assert.ok(wire.length === 2 && wire.every((s) => s.includes('async context')))
  assert.deepEqual(trace, [
    'preview',
    'real',
    'allow1',
    'start1',
    'end1',
    'fixture',
    'allow2',
    'start2',
    'end2',
    'commit answer',
    'text answer',
    'done2',
  ])
})

test('Request and tool rejection prevent provider or tool side effects and reset the shared agent', async (t) => {
  const { store, mock, roster } = setup(t)
  const chat = store.start(1, roster)
  const session = new ChatSession(store, chat)
  installFixture(session)
  const tool = session.agent.state.tools[0]!
  const execute = t.mock.method(tool, 'execute')
  const deny = store.hooks.use('request', () => false)
  await assert.rejects(session.ask(model, 'deny'), { code: 'HOOK_BLOCKED' })
  assert.equal(mock.state.callCount, 0)
  deny()
  const block = store.hooks.use('tool', async () => false)
  mock.setResponses([say(fauxToolCall('fixture', {}), { stopReason: 'toolUse' })])
  await assert.rejects(session.ask(model, 'tool'), { code: 'HOOK_BLOCKED' })
  assert.equal(mock.state.callCount, 1)
  assert.equal(execute.mock.callCount(), 0)
  assert.equal(store.cursor(chat.id, 1).revision, chat.revision)
  block()
  mock.setResponses([say('ok')])
  await session.ask(model, 'allow')
  assert.equal(session.history().length, 2)
})

test('A queued job retains its filters and a denied reply never reaches subscribers or the database', async (t) => {
  const { store, mock, roster } = setup(t)
  const chat = store.start(1, roster)
  const jobs = new Generations(
    store,
    translator(() => 'en'),
  )
  t.after(() => jobs.close())
  const stream: string[] = []
  t.mock.method(console, 'error', (line: string) => stream.push(line))
  const commits: string[] = []
  const hooks = store.hooks.api
  const stop = new AbortController()
  const scope = { signal: stop.signal }
  hooks.transformReply(() => 'filtered output', scope)
  hooks.use(
    'commit',
    async ({ text }) => {
      commits.push(text)
      return false
    },
    scope,
  )
  hooks.on('generation.text', (e) => stream.push(e.text))
  hooks.on('message.saved', (e) => stream.push(e.text))
  mock.setResponses([say('private reply')])
  const job = jobs.start(chat, { type: 'ask', text: 'private input' })
  stop.abort()
  job.subscribe((e) => stream.push(JSON.stringify(e)))
  await job.finished
  assert.deepEqual(commits, ['filtered output'])
  assert.equal(job.state.phase, 'failed')
  assert.doesNotMatch(stream.join(''), /private|filtered output/)
  assert.equal(store.history(chat).length, 0)
  mock.setResponses([say('allowed')])
  const second = jobs.start(chat, { type: 'ask', text: 'next' })
  await second.finished
  assert.equal(second.state.phase, 'completed')
  assert.ok(stream.join('').includes('allowed'))
})

test('Deadlines and cancellation interrupt uncooperative providers and reject stale async previews', async (t) => {
  const { store, mock, roster } = setup(t)
  const chat = store.start(1, roster)
  const session = new ChatSession(store, chat)
  const hooks = store.hooks.api
  const off = hooks.addAsyncPrompt('slow', () => new Promise(() => {}), { timeoutMs: 15 })
  await assert.rejects(session.ask(model, 'slow'), { code: 'HOOK_TIMEOUT' })
  off()
  const started = Promise.withResolvers<void>()
  let signal: AbortSignal | undefined
  const stop = hooks.use('request', (_, s) => {
    signal = s
    started.resolve()
    return new Promise(() => {})
  })
  const pending = session.ask(model, 'cancel')
  await started.promise
  session.stop()
  await assert.rejects(pending, { code: 'GENERATION_CANCELLED' })
  assert.equal(signal?.aborted, true)
  stop()
  assert.equal(mock.state.callCount, 0)
  hooks.addAsyncPrompt('stale', async () => {
    store.play.append(chat, { kind: 'narrator', text: 'changed elsewhere' })
    return { text: 'obsolete' }
  })
  await assert.rejects(session.previewAsync(model, { type: 'ask', text: 'preview' }), { code: 'CHAT_REOPEN_REQUIRED' })
})

test('A scoped tool is executable only for its speaker, and intermediate text never reaches the visible stream', async (t) => {
  const { store, mock, world, a, b, roster } = setup(t)
  const chat = store.start(world.id, roster, { mode: 'all' })
  const session = new ChatSession(store, chat)
  const hooks = store.hooks.api
  const calls: string[] = []
  const tool = {
    name: 'lookup',
    description: 'Look up the supplied key.',
    parameters: {
      type: 'object',
      properties: { key: { type: 'string' } },
      required: ['key'],
      additionalProperties: false,
    },
    execute({ characterId, args }: { characterId: string | null; args: unknown }, signal: AbortSignal) {
      assert.equal(signal.aborted, false)
      assert.deepEqual(args, { key: 'secret' })
      calls.push(characterId!)
      return 'private result'
    },
  }
  const off = hooks.registerTool(tool, { worldId: world.id, chatId: chat.id, characterId: a.id })
  const ask = { type: 'ask', text: 'go' } as const
  assert.deepEqual(session.preview(model, ask).tools, ['lookup'])
  const target = session.participants.find((p) => p.characterId === b.id)!.id
  assert.deepEqual(session.preview(model, { ...ask, target }).tools, [])
  assert.deepEqual(session.preview(model, { type: 'impersonate' }).tools, [])
  assert.deepEqual(calls, [])
  const payloads: string[] = []
  const stream: string[] = []
  const events: string[] = []
  session.onText((text) => stream.push(text))
  hooks.on('generation.text', (e) => events.push(e.text))
  mock.setResponses(
    [
      say([fauxText('private step'), fauxToolCall('lookup', { key: 'secret' })], { stopReason: 'toolUse' }),
      say('A answer'),
      say('B answer'),
    ].map((reply) => (ctx) => {
      payloads.push(JSON.stringify(ctx.messages))
      return reply
    }),
  )
  await session.ask(model, 'go')
  assert.deepEqual(calls, [a.id])
  assert.match(payloads[0]!, /lookup/)
  assert.match(payloads[1]!, /private result/)
  assert.doesNotMatch(payloads[2]!, /lookup|private result|private step/)
  assert.equal(stream.join(''), 'A answerB answer')
  assert.equal(events.join(''), stream.join(''))
  assert.deepEqual(session.agent.state.tools, [])
  assert.equal(session.history().length, 3)
  assert.ok(store.transcript(session.currentChat!).some((m) => m.role === 'toolResult' && m.toolName === 'lookup'))
  off()
  assert.deepEqual(session.preview(model, ask).tools, [])
})

test('Timed out custom tools abort without retrying the model or keeping declarations', async (t) => {
  const { store, mock, roster } = setup(t)
  const chat = store.start(1, roster)
  const session = new ChatSession(store, chat)
  const unregister = store.hooks.registerTool(
    {
      name: 'slow',
      description: 'Wait for an external response.',
      parameters: { type: 'object', properties: {} },
      execute: () => new Promise(() => {}),
    },
    { timeoutMs: 15 },
  )
  mock.setResponses([say(fauxToolCall('slow', {}), { stopReason: 'toolUse' })])
  await assert.rejects(session.ask(model, 'go'), { code: 'HOOK_TIMEOUT' })
  assert.equal(mock.state.callCount, 1)
  assert.equal(session.history().length, 0)
  unregister()
  assert.deepEqual(session.agent.state.tools, [])
  assert.deepEqual(session.preview(model, { type: 'ask', text: 'go' }).tools, [])
})

test('Disjoint scopes may reuse a name and manual selection keeps explicit mentions', (t) => {
  const { store, world, roster, b } = setup(t)
  const hooks = store.hooks.api
  const chat = store.start(world.id, roster, { mode: 'manual' })
  const session = new ChatSession(store, chat)
  const id = session.participants.find((p) => p.characterId === b.id)!.id
  hooks.addPrompt('scoped', () => ({ text: 'other world' }), { worldId: 1 })
  hooks.addPrompt('scoped', () => ({ text: 'local block' }), { worldId: world.id })
  assert.throws(() => hooks.addAsyncPrompt('scoped', async () => undefined), { code: 'INVALID_HOOK_NAME' })
  hooks.use('speakers', ({ selected }) => (selected.length ? undefined : [id]))
  const view = session.preview(model, { type: 'ask', text: '@A hello' })
  assert.notEqual(view.speakers[0], id)
  assert.match(JSON.stringify(view.messages), /local block/)
  assert.doesNotMatch(JSON.stringify(view.messages), /other world/)
  assert.deepEqual(session.preview(model, { type: 'ask', text: 'hello' }).speakers, [id])
})

test('Speaker lifecycle events remain paired on failed requests and cancellation', async (t) => {
  const { store, roster } = setup(t)
  const session = new ChatSession(store, store.start(1, roster))
  const events: string[] = []
  store.hooks.on('speaker.started', () => events.push('start'))
  store.hooks.on('speaker.finished', (e) => events.push(e.outcome))
  const remove = store.hooks.use('request', () => false)
  await assert.rejects(session.ask(model, 'stop'), { code: 'HOOK_BLOCKED' })
  remove()
  session.onSpeaker(() => session.stop())
  await assert.rejects(session.ask(model, 'cancel'), { code: 'GENERATION_CANCELLED' })
  assert.deepEqual(events, ['start', 'failed', 'start', 'cancelled'])
})
