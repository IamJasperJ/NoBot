import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fauxAssistantMessage as say } from '@earendil-works/pi-ai'
import { ChatStore } from '../src/chats/store.ts'
import { exportHistory, readChatFile } from '../src/play/exchange.ts'
import { pendingPrompts } from '../src/play/injection-exchange.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { modelFixture } from './model-fixture.ts'

const install = modelFixture([{ id: 'injected' }])
const model = 'deepseek/injected'
const note = {
  id: 'note',
  role: 'system',
  position: 'after',
  depth: 4,
  content: 'NOTE_MARK',
  should_scan: true,
  once: false,
} as const

test('Session prompts survive forks and rollbacks, skip raw drafts and consume one-shot prompts only on success', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const mock = install(t)
  const actor = store.characters.create({ name: 'Guide', greeting: 'Welcome' })
  const initial = store.start(1, { actors: [actor.id], muted: [] }, { model })
  const second = store.start(1, { actors: [actor.id], muted: [] }, { model })
  const items = [note, { ...note, id: 'once', content: 'ONCE_MARK', once: true }]
  const chat = store.metadata.replacePrompts(initial, items)
  assert.throws(() => store.metadata.replacePrompts(initial, []))
  assert.throws(() => store.metadata.replacePrompts(chat, [note, note]))
  assert.deepEqual(store.metadata.prompts(second), [])
  const version = store.saveVersion(chat)
  const fork = await store.files.fork(chat)
  assert.deepEqual(store.metadata.prompts(fork), items)
  const session = new ChatSession(store, chat)
  const ask = { type: 'ask', text: 'Hello' } as const
  const preview = JSON.stringify(session.preview(model, ask).messages)
  assert.match(preview, /NOTE_MARK/)
  assert.match(preview, /ONCE_MARK/)
  const raw = session.preview(model, {
    type: 'quiet',
    request: { mode: 'raw', messages: [{ role: 'user', content: 'test' }] },
  })
  assert.doesNotMatch(JSON.stringify(raw.messages), /NOTE_MARK|ONCE_MARK/)
  const quiet = session.preview(model, { type: 'quiet', request: { mode: 'context', role: 'user', prompt: 'test' } })
  assert.match(JSON.stringify(quiet.messages), /NOTE_MARK/)
  mock.setResponses([
    () => {
      throw Error('Model rejected')
    },
  ])
  await assert.rejects(session.generate(model, ask))
  assert.deepEqual(store.metadata.prompts(chat), items)
  mock.setResponses([say('Done')])
  await session.generate(model, ask)
  assert.deepEqual(store.metadata.prompts(session.currentChat!), [note])
  const restored = await store.files.restore({ world: 1, version, title: 'Earlier' })
  assert.deepEqual(store.metadata.prompts(restored), items)
  const json = await new Response(exportHistory(store, restored, 'jsonl', true, false, true)).text()
  const state = readChatFile(json).state
  assert.deepEqual(
    pendingPrompts(state.injections!).map((r) => r.item),
    items,
  )
})
test('Only supported declarative imports can be approved; filters and unknown fields stay inert', () => {
  const pending = pendingPrompts({
    one: { value: 'ok' },
    two: { value: 'unsafe', filter: 'unsafe' },
    three: { value: 'unknown', extra: 1 },
  })
  assert.equal(pending[0]!.item?.content, 'ok')
  assert.deepEqual(pending.slice(1), [{ id: 'two' }, { id: 'three' }])
})
