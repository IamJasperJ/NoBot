import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { fauxAssistantMessage as say } from '@earendil-works/pi-ai'
import type { DataPermission } from '../shared/plugins.ts'
import { type ChatCursor, ChatStore } from '../src/chats/store.ts'
import { exportHistory, readChatFile } from '../src/play/exchange.ts'
import { messageData } from '../src/plugins/message-data.ts'
import { messageApi } from '../src/plugins/sdk/messages.js'

const header = {
  chat_metadata: {
    title: 'Saved',
    variables: { hp: 7, place: 'Cafe', bag: { items: ['a'] } },
    script_injects: { note: { value: 'inert injection', filter: '{: /send never :}', depth: 2, role: 0 } },
  },
}
const lines = [
  { name: 'Player', is_user: true, mes: 'Hello', extra: { a: 2 } },
  {
    name: 'Reader',
    is_user: false,
    mes: 'Two',
    extra: { reasoning: 'Imported reasoning', tone: 'new' },
    reasoning: 'Top level',
    swipes: ['One', 'Two'],
    swipe_id: 1,
    swipe_info: [
      { extra: { color: 'red' }, send_date: 10 },
      { extra: { tone: 'old' }, send_date: 12 },
    ],
  },
]
const file = [header, ...lines].map((m) => JSON.stringify(m)).join('\n')
async function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  const roster = { actors: [], muted: [] }
  const chat = await store.files.create(1, { roster, options: {}, history: file, swipes: true })
  const current = () => store.cursor(chat.id, 1)
  const permissions = new Set<DataPermission>(['messages.read', 'messages.write', 'messages.swipes'])
  const api = messageApi({
    draft: () => undefined,
    can: (p: DataPermission) => permissions.has(p),
    read: () =>
      messageData(store, current(), 'messages.read', { swipes: permissions.has('messages.swipes') }, permissions),
    write: (_key: string, body: unknown) => messageData(store, current(), 'messages.write', body, permissions),
  })
  const json = async (cursor: ChatCursor, extras = true) =>
    (await new Response(exportHistory(store, cursor, 'jsonl', true, false, extras)).text())
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
  return { store, db, chat, current, api, permissions, json }
}

test('JSONL imports inert extension fields and native variables, with explicit export independent of raw tool transcripts', async (t) => {
  const { store, chat, json } = await setup(t)
  assert.partialDeepStrictEqual(chat.importReport, { variables: 3, injections: 1, metadata: 3, reasoning: 1 })
  assert.deepEqual(store.variables.values(chat, null), header.chat_metadata.variables)
  assert.equal(store.macros(chat).message('{{getvar::hp}}', 'user'), '7')
  assert.deepEqual(store.metadata.injections(chat), header.chat_metadata.script_injects)
  assert.doesNotMatch(JSON.stringify(store.transcript(chat)), /inert injection|Imported reasoning|Top level|never/)
  const normal = await json(chat, false)
  assert.doesNotMatch(JSON.stringify(normal), /script_injects|variables|reasoning|tone|Top level|color/)
  const full = await json(chat)
  assert.deepEqual(full[0].chat_metadata, header.chat_metadata)
  assert.deepEqual(full[2].extra, lines[1]!.extra)
  assert.equal(full[2].reasoning, 'Top level')
  assert.deepEqual(
    full[2].swipe_info.map((r: { extra: unknown }) => r.extra),
    [{ color: 'red' }, { tone: 'old' }],
  )
  const next = store.saveRound(
    chat,
    { role: 'user', content: 'go', timestamp: 13 },
    [
      {
        steps: [
          say([
            { type: 'thinking', thinking: 'private-provider-trace' },
            { type: 'text', text: 'reply' },
          ]),
        ],
      },
    ],
    1,
  )
  assert.doesNotMatch(JSON.stringify(await json(next)), /private-provider-trace/)
})
test('SDK edits stay on the selected swipe, survive forks and recover independently from older versions', async (t) => {
  const { store, db, chat, current, api, json, permissions } = await setup(t)
  const first = store.alternatives(chat, chat.leaf!)[0]!.id
  assert.throws(() => store.metadata.replaceExtra(chat, first, { x: 1 }), { code: 'MESSAGE_NOT_FOUND' })
  assert.deepEqual(api.getChatMessages(-1, { include_swipes: true })[0]!.swipes_info, [
    { color: 'red' },
    lines[1]!.extra,
  ])
  const previous = store.saveVersion(chat)
  await api.setChatMessages([{ message_id: -1, swipe_id: 0, extra: { color: 'blue' } }])
  assert.equal(current().leaf, first)
  assert.equal(store.variables.values(current(), null).hp, 7)
  const branch = store.variables.update(current(), { name: 'hp', characterId: null, value: '20' })
  const saved = await store.files.fork(branch)
  assert.deepEqual((await json(saved))[1].extra, { a: 2 })
  assert.deepEqual((await json(saved))[2].extra, { color: 'blue' })
  assert.deepEqual(store.metadata.injections(saved), header.chat_metadata.script_injects)
  assert.equal(store.variables.values(saved, null).hp, '20')
  const next = store.switchTo(branch, chat.leaf!, false).cursor
  assert.equal(store.variables.values(next, null).hp, 7)
  await api.setChatMessages([{ message_id: -1, extra: { mood: 'free' } }])
  assert.deepEqual(api.getChatMessages(-1, { include_swipes: true })[0]!.swipes_info, [
    { color: 'blue' },
    { mood: 'free' },
  ])
  const restored = await store.files.restore({ world: 1, version: previous, title: 'copy' })
  assert.deepEqual((await json(restored))[2].extra, lines[1]!.extra)
  assert.deepEqual(store.metadata.injections(restored), header.chat_metadata.script_injects)
  permissions.delete('messages.swipes')
  await assert.rejects(api.setChatMessages([{ message_id: -1, swipe_id: 0, extra: { x: 1 } }]), /permission/)
  await api.createChatMessages([{ role: 'user', message: 'next', extra: { nested: [2] } }])
  assert.deepEqual(api.getChatMessages(-1)[0]!.extra, { nested: [2] })
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})
test('Unsafe object keys, oversized data and invalid scopes fail before any writes', async (t) => {
  const { store, current, api } = await setup(t)
  const original = current()
  for (const extra of [JSON.parse('{"__proto__":{"x":1}}'), { large: 'x'.repeat(131073) }]) {
    assert.throws(() => readChatFile(JSON.stringify({ is_user: true, mes: 'ok', extra })), {
      code: 'INVALID_CHAT_FORMAT',
    })
    await assert.rejects(
      api.setChatMessages([
        { message_id: 0, message: 'Changed' },
        { message_id: 1, extra },
      ]),
    )
  }
  assert.deepEqual(current(), original)
  assert.equal(store.history(original)[0]!.content, 'Hello')
  const other = store.worlds.create('World')
  assert.deepEqual(store.metadata.injections({ ...original, worldId: other.id }), {})
  assert.throws(() => store.metadata.replaceInjections({ ...original, worldId: other.id }, {}))
})

test('Versions retain only changed metadata, including a previously absent value', async (t) => {
  const { store, current, api, db, json } = await setup(t)
  await api.createChatMessages([{ role: 'user', message: 'plain' }])
  const first = store.saveVersion(current())
  const count = () => db.prepare('SELECT count(*) n FROM version_metadata').get()!.n
  assert.equal(count(), 0)
  await api.setChatMessages([{ message_id: -1, extra: { x: 1 } }])
  const second = store.saveVersion(current())
  assert.equal(count(), 1)
  await api.setChatMessages([{ message_id: -1, extra: { x: 2 } }])
  assert.equal(count(), 2)
  store.remove(current())
  const restore = async (version: number) => json(await store.files.restore({ world: 1, version, title: 'copy' }))
  assert.equal((await restore(first)).at(-1).extra, undefined)
  assert.deepEqual((await restore(second)).at(-1).extra, { x: 1 })
  assert.deepEqual((await restore(first))[2].extra, lines[1]!.extra)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('Public reasoning follows the selected swipe when its top-level extra has unrelated fields', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const history = JSON.stringify({
    is_user: false,
    mes: 'Two',
    extra: { tone: 'warm' },
    swipes: ['One', 'Two'],
    swipe_id: 1,
    swipe_info: [{ extra: { reasoning: 'Earlier' } }, { extra: { reasoning: 'Selected' } }],
  })
  const chat = await store.files.create(1, { roster: { actors: [], muted: [] }, options: {}, history, swipes: true })
  assert.equal(chat.importReport?.reasoning, 2)
  assert.equal(store.timeline.page(chat)[0]!.reasoning?.text, 'Selected')
  const next = store.edit(chat, chat.leaf!, { reasoning: '' }).cursor
  assert.equal(store.timeline.page(next)[0]!.reasoning, undefined)
  const first = store.timeline.publicSwipe(next, next.leaf!, 0)
  assert.equal(store.timeline.page(store.switchTo(next, first).cursor)[0]!.reasoning?.text, 'Earlier')
})
