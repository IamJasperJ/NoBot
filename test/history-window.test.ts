import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { contentText, fauxProvider, type Message, fauxAssistantMessage as say } from '@earendil-works/pi-ai'
import { ChatStore } from '../src/chats/store.ts'
import { finish } from '../src/chats/transcript.ts'
import { models } from '../src/providers/models.ts'
import { ChatSession } from '../src/runtime/session.ts'

const ask = { type: 'ask' as const, text: 'continue' }
const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i}`)
function setup(t: TestContext, n = 121) {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  const chat = store.start(
    1,
    { actors: [], muted: [] },
    {},
    null,
    lines(n).map((text, i) => ({ role: i % 2 ? ('user' as const) : ('assistant' as const), text, timestamp: i })),
  )
  const history = (messages: readonly { content: string }[]) =>
    messages.map((m) => m.content).filter((text) => text.startsWith('line '))
  return { db, store, chat, history }
}

test('Automatic history covers more than 96 messages and explicit settings still bound the selected branch', async (t) => {
  const { store, chat, history } = setup(t)
  const preview = () =>
    new ChatSession(store, chat, store.preferences.read().historyLimit, 'visible').preview('compatible/test', ask)
  assert.equal(store.preferences.read().historyLimit, null)
  const auto = preview()
  assert.deepEqual(history(auto.messages), lines(121))
  assert.ok(!auto.historyTruncated)
  store.preferences.update({ historyLimit: 96 })
  const capped = preview()
  assert.deepEqual(history(capped.messages), lines(121).slice(-96))
  assert.ok(capped.historyTruncated)
  store.preferences.update({ historyLimit: null })
  const session = new ChatSession(store, chat)
  const prior = session.agent.state.messages.slice()
  assert.deepEqual(history((await session.previewAsync('compatible/test', ask)).messages), lines(121))
  assert.deepEqual(session.agent.state.messages, prior)
})

test('A bounded window visits only recent ancestors and separates the deeper lore scan from the model history', (t) => {
  const { db, store, chat } = setup(t, 2048)
  let reads = 0
  db.function('read_parent', (id) => {
    reads++
    return id
  })
  db.exec(`CREATE TEMP VIEW messages AS SELECT id,chat_id,read_parent(parent_id) AS parent_id,
    role,content,created_at,speaker_id,speaker_name,excluded,kind FROM main.messages`)
  const result = finish(store.promptHistory(chat, null, 'visible', { available: 256, scanDepth: 110 }))
  assert.ok(result.truncated)
  assert.ok(result.messages.length < 110)
  assert.equal(result.scan?.length, 110)
  assert.equal(contentText(result.scan![0]!.content), 'line 1938')
  assert.equal(contentText(result.messages.at(-1)!.content), 'line 2047')
  assert.ok(reads > 0 && reads <= 3 * 110)
  const crossed = finish(
    store.promptHistory({ ...chat, worldId: 2 }, null, 'visible', { available: 300, scanDepth: 0 }),
  )
  assert.deepEqual(crossed.messages, [])
})

test('Preview, actual generation, retry and continuation load their own complete branch without private lines', async (t) => {
  const { store, chat, history } = setup(t)
  const provider = models.getProvider('deepseek')
  const mock = fauxProvider({ provider: 'deepseek', models: [{ id: 'test', contextWindow: 32000 }] })
  models.setProvider(mock.provider)
  process.env.DEEPSEEK_API_KEY = 'test'
  t.after(() => {
    if (provider) models.setProvider(provider)
    delete process.env.DEEPSEEK_API_KEY
  })
  const current = store.play.append(chat, { kind: 'comment', text: 'hidden' }).cursor
  const session = new ChatSession(store, current, undefined, 'visible')
  const sent: Message[][] = []
  mock.setResponses(
    ['first', 'alternative', ' continuation'].map((text) => (ctx) => {
      sent.push(ctx.messages)
      return say(text)
    }),
  )
  const check = (message: Message) => ({ content: contentText(message.content) })
  const model = 'deepseek/test'
  const preview = session.preview(model, ask)
  await session.ask(model, ask.text)
  const prior = session.currentChat!.leaf!
  await session.retry(model, prior)
  await session.generate(model, { type: 'continue' })
  assert.equal(sent.length, 3)
  for (const request of sent) {
    assert.deepEqual(history(request.map(check)), history(preview.messages))
    assert.equal(history(request.map(check)).length, 121)
    assert.ok(!request.some((m) => contentText(m.content) === 'hidden'))
  }
  assert.ok(!sent[1]!.some((m) => contentText(m.content) === 'first'))
  assert.ok(sent[2]!.some((m) => contentText(m.content) === 'alternative'))
  session.switchTo(prior)
  const restored = session.preview(model, ask)
  assert.match(JSON.stringify(restored.messages), /first/)
  assert.doesNotMatch(JSON.stringify(restored.messages), /alternative/)
})

test('Asynchronous history loading stops on cancellation or a concurrent branch edit', async (t) => {
  const { store, chat } = setup(t)
  const session = new ChatSession(store, chat, undefined, 'visible')
  // Force a yield before the next page without sleeping or depending on local CPU speed.
  let clock = 0
  t.mock.method(performance, 'now', () => (clock += 5))
  const signal = new AbortController()
  const aborted = session.previewAsync('compatible/test', ask, signal.signal)
  signal.abort()
  await assert.rejects(aborted, { name: 'AbortError' })
  const stale = session.previewAsync('compatible/test', ask)
  store.play.append(chat, { kind: 'player', text: 'a new revision' })
  await assert.rejects(stale, { code: 'CHAT_REOPEN_REQUIRED' })
})

test('Raw text filtered by hooks never reaches an external token counter during prefetch', (t) => {
  const { store, chat } = setup(t)
  const observed: string[] = []
  store.hooks.api.registerTokenCounter('compatible/test', (s) => {
    observed.push(s)
    return 4
  })
  store.hooks.use('history', () => [])
  const session = new ChatSession(store, chat, undefined, 'visible')
  const preview = session.preview('compatible/test', ask)
  assert.ok(observed.includes(ask.text))
  assert.doesNotMatch(observed.join(' '), /line \d+/)
  assert.doesNotMatch(JSON.stringify(preview.messages), /line \d+/)
})
