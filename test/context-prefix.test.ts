import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { contentText, fauxAssistantMessage as say } from '@earendil-works/pi-ai'
import type { DataPermission } from '../shared/plugins.ts'
import { ChatStore } from '../src/chats/store.ts'
import { pluginData } from '../src/plugins/data.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { modelFixture } from './model-fixture.ts'

const install = modelFixture([{ id: 'prefix' }])
const model = 'deepseek/prefix'
const ask = { type: 'ask' as const, text: 'next question' }
const owner = { pluginId: 'example' }

function fixture(t: TestContext, n = 8) {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const history = Array.from({ length: n }, (_, i) => ({
    text: `turn_${i}_`,
    role: i % 2 ? ('assistant' as const) : ('user' as const),
    timestamp: 100 + i,
  }))
  const chat = store.start(1, { actors: [], muted: [] }, {}, null, history)
  const ids = store.timeline.pluginHistory(chat, n).messages.map((m) => m.id)
  return { store, chat, ids }
}

test('The replacement is atomic, budgeted and identical in preview and generation', async (t) => {
  const { store, chat, ids } = fixture(t, 312)
  const mock = install(t)
  const current = store.contextRecords.write(chat, 'example', ids[303]!, 'compressed')
  const off = store.hooks.use(
    'historyPrefix',
    ({ data, messages }) => {
      assert.deepEqual(
        messages.map((m) => m.text),
        ['turn_310_', 'turn_311_', ask.text],
      )
      return String(data)
    },
    owner,
  )
  const session = new ChatSession(store, current, null, 'visible')
  const preview = session.preview(model, ask)
  const text = preview.messages.map((m) => m.content)
  assert.equal(text.filter((line) => line.includes('compressed')).length, 1)
  assert.doesNotMatch(text.join(' '), /turn_0_|turn_303_/)
  assert.match(text.join(' '), /turn_304_/)
  const sent: string[][] = []
  mock.setResponses([
    (ctx) => {
      sent.push(ctx.messages.map((m) => contentText(m.content)))
      return say('answer')
    },
  ])
  await session.ask(model, ask.text)
  assert.deepEqual(sent, [text])
  off()
  const restored = JSON.stringify(session.preview(model, ask).messages)
  assert.match(restored, /turn_303_/)
  assert.doesNotMatch(restored, /compressed/)
})

test('Retry sees only its ancestors, continuation keeps the target and raw drafts remain isolated', (t) => {
  const { store, chat, ids } = fixture(t)
  const earlier = store.contextRecords.write(chat, 'example', ids[1]!, 'first chapter')
  const latest = store.contextRecords.write(earlier, 'example', ids[5]!, 'later spoiler')
  store.hooks.use('historyPrefix', ({ data }) => String(data), owner)
  const session = new ChatSession(store, latest)
  const retry = JSON.stringify(session.preview('compatible/test', { type: 'retry', id: ids[3]! }).messages)
  assert.match(retry, /first chapter/)
  assert.match(retry, /turn_2_/)
  assert.doesNotMatch(retry, /later spoiler|turn_0_|turn_3_/)
  const more = JSON.stringify(session.preview('compatible/test', { type: 'continue' }).messages)
  assert.match(more, /later spoiler/)
  assert.match(more, /turn_7_/)
  const raw = session.preview('compatible/test', {
    type: 'quiet',
    request: { mode: 'raw', messages: [{ role: 'user', content: 'standalone' }] },
  })
  assert.doesNotMatch(JSON.stringify(raw.messages), /chapter|spoiler|turn_/)
})

test('Invalid and oversized prefixes never drop history silently', (t) => {
  const { store, chat, ids } = fixture(t)
  const current = store.contextRecords.write(chat, 'example', ids[3]!, 'checkpoint')
  const preview = () => new ChatSession(store, current).preview('compatible/test', ask)
  const off = store.hooks.use('historyPrefix', () => ' ', owner)
  assert.throws(preview, { code: 'INVALID_HOOK_RESULT' })
  off()
  store.hooks.use('generation', () => ({ contextWindow: 512, maxTokens: 100 }))
  store.hooks.use('historyPrefix', () => 'summary '.repeat(1300), owner)
  assert.throws(preview, { code: 'CONTEXT_BUDGET_EXCEEDED' })
})

test('Panel data requires public read and separate owner-bound grants, and pages from the first uncovered line', (t) => {
  const { store, chat, ids } = fixture(t)
  const cur = store.play.visibility(chat, ids[1]!, true)
  const query = (op: DataPermission, args: unknown, ...permissions: DataPermission[]) =>
    pluginData(store, cur, 'example', new AbortController().signal, op, args, undefined, new Set(permissions))
  const edit = { through: ids[2], data: 'checkpoint' }
  const denied = { code: 'PLUGIN_ACCESS_DENIED' }
  assert.throws(() => query('context.read', { limit: 2 }, 'context.read'), denied)
  assert.throws(() => query('context.write', edit, 'context.read', 'messages.read'), denied)
  assert.throws(() => query('context.read', { limit: 2, plugin: 'other' }, 'context.read', 'messages.read'))
  assert.throws(() =>
    query('context.write', { ...edit, data: 'x'.repeat(128001) }, 'context.read', 'context.write', 'messages.read'),
  )
  const before = store.contextRecords.page(cur, 'example', 2)
  assert.deepEqual(
    before.rows.map((r) => r.id),
    [ids[0], ids[2]],
  )
  assert.equal(before.total, 7)
  query('context.write', edit, 'context.read', 'context.write', 'messages.read')
  const after = store.contextRecords.page(store.cursor(chat.id, 1), 'example', 2)
  assert.deepEqual(
    after.rows.map((r) => r.id),
    [ids[3], ids[4]],
  )
  assert.equal(after.current?.remaining, 5)
})

test('Removed browser dialogue is not a recall cue and earlier changes cannot revive the replaced prefix', (t) => {
  const { store, chat, ids } = fixture(t)
  const current = store.contextRecords.write(chat, 'example', ids[3]!, 'saved')
  const cues: string[] = []
  store.hooks.use(
    'historyPrefix',
    ({ messages }) => {
      cues.push(...messages.map((m) => m.text))
      return 'saved'
    },
    owner,
  )
  const history = new Map<number, string | null>([
    [ids[1]!, 'revived'],
    [ids[7]!, null],
  ])
  const prompt = new ChatSession(store, current, null, 'visible', { isMobile: false, history }).preview(
    'compatible/test',
    ask,
  )
  assert.deepEqual(cues, ['turn_5_', 'turn_6_', ask.text])
  assert.doesNotMatch(JSON.stringify(prompt.messages), /revived|turn_7_/)
})
