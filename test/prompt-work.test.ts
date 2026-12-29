import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { ChatStore } from '../src/chats/store.ts'
import { completionCounter } from '../src/prompt/encoding.ts'
import { TokenMeter } from '../src/prompt/token-counter.ts'
import { tokenize } from '../src/prompt/tokenize.ts'
import { finish, runSteps } from '../src/prompt/work.ts'
import { ChatSession } from '../src/runtime/session.ts'

const model = 'compatible/test'
const ask = { type: 'ask' as const, text: 'Hello' }

test('A cached whole fragment skips tokenization while preserving segmentation and encoding', async () => {
  const text = `${'长'.repeat(511)}𠮷${'句'.repeat(2048)}`
  for (const name of ['test', 'gpt-4o']) {
    const encoder = completionCounter(name)
    const meter = new TokenMeter(encoder, true)
    const actual = await runSteps(meter.count(text), new AbortController().signal)
    assert.equal(actual, tokenize({ encoding: encoder.encoding, text }).tokens)
    assert.equal(meter.source, 'mixed')
    const cached = new TokenMeter(encoder, true)
    assert.deepEqual(cached.count(text).next(), { done: true, value: actual })
    assert.equal(cached.source, 'mixed')
    const plain = new TokenMeter(encoder, true)
    const paragraph = 'Hello, World! 早上好。'.repeat(200)
    assert.equal(plain.measure(paragraph), tokenize({ encoding: encoder.encoding, text: paragraph, ids: true }).tokens)
    assert.equal(plain.source, 'local')
  }
})

test('Cancellation of running and queued token jobs cannot deliver one user’s result to another', async () => {
  const counter = completionCounter('test')
  const signals = Array.from({ length: 3 }, () => new AbortController())
  const values = [`First ${'abc'.repeat(4096)}`, 'second pending job', 'another user has a different text']
  const tasks = values.map((value, i) => runSteps(counter.measure(value), signals[i]!.signal))
  signals[1]!.abort()
  signals[0]!.abort()
  await Promise.all([
    assert.rejects(tasks[0]!, { name: 'AbortError' }),
    assert.rejects(tasks[1]!, { name: 'AbortError' }),
  ])
  assert.deepEqual(await tasks[2], tokenize({ encoding: counter.encoding, text: values[2]! }))
  assert.equal(counter.measure(values[0]!).next().done, false)
  assert.equal(counter.measure(values[1]!).next().done, false)
})

test('Sync and concurrent async previews agree on presets, bias, lore, and history across separate accounts', async (t) => {
  const users = ['First', 'Second'].map((name) => {
    const store = new ChatStore(new DatabaseSync(':memory:'))
    t.after(() => store.close())
    const preset = store.prompts.create({
      ...store.prompts.get('tavern').preset,
      completion: { biasTerms: [{ text: '故事', value: 5 }], logitBias: { '5': -1 } },
    })
    const actor = store.characters.create({ name, greeting: `Hello ${name}` })
    const chat = store.start(1, { actors: [actor.id], muted: [] }, { promptPreset: preset.id })
    store.lore.add(1, [{ keys: ['Hello'], content: `${name} only` }], chat)
    return new ChatSession(store, chat, null, 'visible')
  })
  const previews = await Promise.all(users.map((session) => session.previewAsync(model, ask)))
  for (const [i, session] of users.entries()) {
    const view = previews[i]!
    assert.deepEqual(view, session.preview(model, ask))
    assert.ok(view.activated.length)
    assert.doesNotMatch(JSON.stringify(view.messages), i === 0 ? /Second/ : /First/)
  }
})

test('A suspended worldbook read releases SQLite and a branch change invalidates the preview', async (t) => {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  const chat = store.start(1, { actors: [], muted: [] })
  store.lore.add(
    1,
    Array.from({ length: 80 }, (_, i) => ({ content: `old ${i}`, constant: true })),
    chat,
  )
  const pending = store.lore.promptSteps(1, chat)
  assert.equal(pending.next().done, false)
  assert.equal(db.isTransaction, false)
  store.lore.add(1, [{ content: 'new', constant: true }], chat)
  assert.equal(finish(pending).length, 80)
  assert.equal(store.lore.forPrompt(1, chat).length, 81)
  const session = new ChatSession(store, chat, null, 'visible')
  let clock = 0
  t.mock.method(performance, 'now', () => (clock += 5))
  const stale = session.previewAsync(model, ask)
  store.play.append(chat, { kind: 'player', text: 'new branch' })
  await assert.rejects(stale, { code: 'CHAT_REOPEN_REQUIRED' })
})

test('While a large book is scanned, another workspace can read and cancellation stops before rendering', async (t) => {
  const first = new ChatStore(new DatabaseSync(':memory:'))
  const second = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => first.close())
  t.after(() => second.close())
  const a = first.start(1, { actors: [], muted: [] })
  second.start(1, { actors: [], muted: [] })
  first.lore.add(
    1,
    Array.from({ length: 512 }, (_, i) => ({ keys: [`key-${i}`], content: 'unused' })),
    a,
  )
  // Only the scan is pending. No worker, encoder initialization or history paging can cause this yield.
  first.hooks.registerTokenCounter(model, () => 1)
  first.lore.forPrompt(1, a)
  const session = new ChatSession(first, a, null, 'visible')
  const controller = new AbortController()
  let observed = false
  let rendered = false
  first.hooks.use('lore', () => {
    setImmediate(() => {
      observed = second.timeline.list(1).length === 1
      controller.abort()
    })
  })
  first.hooks.use('blocks', () => {
    rendered = true
  })
  let clock = 0
  t.mock.method(performance, 'now', () => (clock += 5))
  await assert.rejects(session.previewAsync(model, ask, controller.signal), { name: 'AbortError' })
  assert.ok(observed)
  assert.equal(rendered, false)
  assert.deepEqual(first.cursor(a.id, 1), a)
})

test('A changed worldbook after a yield invalidates the prepared prompt', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const chat = store.start(1, { actors: [], muted: [] })
  store.lore.add(1, [{ constant: true, content: 'old' }], chat)
  const session = new ChatSession(store, chat, null, 'visible')
  let clock = 0
  t.mock.method(performance, 'now', () => (clock += 5))
  const remove = store.hooks.use('lore', () => {
    setImmediate(() => store.lore.add(1, [{ constant: true, content: 'new' }], chat))
  })
  await assert.rejects(session.previewAsync(model, ask), { code: 'PROMPT_CONTEXT_CONFLICT' })
  remove()
  const fresh = await session.previewAsync(model, ask)
  assert.equal(fresh.activated.length, 2)
})
