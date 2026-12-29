import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import type { DataPermission } from '../shared/plugins.ts'
import { localReply } from '../src/chats/message.ts'
import { ChatStore } from '../src/chats/store.ts'
import { messageData } from '../src/plugins/message-data.ts'
import { messageApi as apiFor } from '../src/plugins/sdk/messages.js'

const denied = { code: 'PLUGIN_ACCESS_DENIED' }

function setup(t: TestContext) {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const actor = store.characters.create({ name: 'Guide', greeting: 'welcome' })
  const first = store.start(1, { actors: [actor.id], muted: [] }, {}, 0)
  const second = store.play.append(first, { kind: 'comment', text: 'private' }).cursor
  const permissions = new Set<DataPermission>(['messages.read', 'messages.write'])
  const current = () => store.cursor(first.id, 1)
  const read = (args: unknown = {}) => messageData(store, current(), 'messages.read', args, permissions)
  const write = (args: unknown) => messageData(store, current(), 'messages.write', args, permissions)
  const api = apiFor({
    draft: () => undefined,
    can: (p: DataPermission) => permissions.has(p),
    read: (key: string) =>
      key === 'messages'
        ? read({ swipes: permissions.has('messages.swipes') })
        : { messages: store.variables.documents.publicMessages(current(), 256) },
    write: (_key: string, value: unknown) => write(value),
  })
  return { store, current, privateId: second.leaf!, read, write, permissions, api }
}

test('Native SDK maps public floors to stable message IDs and keeps documents and text in the same transaction', async (t) => {
  const { read, write, permissions, api, privateId } = setup(t)
  permissions.add('documents.read')
  await api.createChatMessages([
    { role: 'system', message: 'scene' },
    { role: 'user', message: 'request' },
    { role: 'assistant', name: 'Guide', message: 'reply' },
  ])
  assert.equal(api.getLastMessageId(), 3)
  assert.deepEqual(
    api.getChatMessages('0-{{lastMessageId}}').map((row) => row.role),
    ['assistant', 'system', 'user', 'assistant'],
  )
  assert.equal(api.getChatMessages('-1-0', { role: 'system' })[0]?.message_id, 1)
  assert.deepEqual(api.getChatMessages('5-10'), [])
  assert.deepEqual(api.getChatMessages('-2--1', { hide_state: 'hidden' }), [])
  await assert.rejects(api.setChatMessages([{ message_id: -1, message: 'wrong', data: { score: 5 } }]), denied)
  assert.equal(api.getChatMessages(-1)[0]?.message, 'reply')
  permissions.add('documents.write')
  await api.setChatMessages([
    { message_id: -1, message: 'revised' },
    { message_id: 3, data: { score: 5 } },
  ])
  const row = api.getChatMessages(-1)[0]!
  assert.equal(row.message, 'revised')
  assert.deepEqual(row.data, { score: 5 })
  await api.setChatMessages([{ message_id: 1, is_hidden: true }])
  assert.equal(api.getLastMessageId(), 3)
  assert.deepEqual(api.getChatMessages('0--1', { hide_state: 'hidden' }), [
    { message_id: 1, role: 'system', name: '', is_hidden: true, message: '', data: {}, extra: {} },
  ])
  assert.deepEqual(
    api.getChatMessages('0--1', { hide_state: 'unhidden' }).map((row) => row.message_id),
    [0, 2, 3],
  )
  await assert.rejects(api.setChatMessage('bad', 1), /Hidden floors/)
  assert.doesNotMatch(JSON.stringify(read()), /private|scene/)
  assert.throws(() => write({ delete: [privateId] }), denied)
  permissions.add('messages.delete')
  assert.throws(() => write({ delete: [privateId] }), { code: 'MESSAGE_NOT_FOUND' })
  await assert.rejects(api.deleteChatMessages([-2, 1]), /Hidden floors/)
  assert.equal(api.getChatMessages(-2)[0]!.message, 'request')
  await api.deleteChatMessages([-2])
  assert.deepEqual(
    api.getChatMessages('0--1', { hide_state: 'unhidden' }).map((row) => row.message),
    ['welcome', 'revised'],
  )
})

test('Alternatives require a separate grant and never include other timelines or excluded siblings', async (t) => {
  const { current, store, api, read, write, permissions } = setup(t)
  const reply = (text: string) => [{ steps: [localReply(text)] }]
  const a = store.saveRound(current(), { role: 'user', content: 'ask', timestamp: 1 }, reply('one'), 1)
  const question = store.questionFor(a, a.leaf!)
  const extended = store.play.append(a, { kind: 'player', text: 'elsewhere' }).cursor
  const hidden = store.saveRound(extended, undefined, reply('hidden'), 1, undefined, question)
  const b = store.saveRound(
    store.play.visibility(hidden, hidden.leaf!, true),
    undefined,
    reply('two'),
    1,
    undefined,
    question,
  )
  assert.throws(() => read({ swipes: true }), denied)
  assert.throws(() => write({ select: b.leaf, index: 0 }), denied)
  assert.throws(() => api.getChatMessages(-1, { include_swipes: true }), /permission/)
  permissions.add('messages.swipes')
  const row = api.getChatMessages(-1, { include_swipes: true })[0]!
  assert.deepEqual(row.swipes, ['one', 'two'])
  assert.equal(row.swipe_id, 1)
  assert.doesNotMatch(JSON.stringify(read({ swipes: true })), /elsewhere|hidden|private/)
  await api.setChatMessages([{ message_id: -1, swipe_id: 0 }])
  assert.equal(current().leaf, a.leaf)
  assert.equal(api.getChatMessages(-1)[0]?.message, 'one')
  assert.throws(() => write({ select: b.leaf, index: 0 }), { code: 'MESSAGE_NOT_FOUND' })
  assert.throws(() => read({ before: b.leaf }), { code: 'MESSAGE_NOT_FOUND' })
})

test('Earlier public windows preserve absolute offsets across private rows and reject foreign anchors', (t) => {
  const { store, current, privateId, read } = setup(t)
  const next = store.play.append(current(), { kind: 'player', text: 'question' }).cursor
  const newest = store.play.append(next, { kind: 'narrator', text: 'next scene' }).cursor
  assert.partialDeepStrictEqual(read({ before: newest.leaf, limit: 1 }), {
    total: 2,
    messages: [{ index: 1, text: 'question' }],
  })
  assert.partialDeepStrictEqual(read({ before: next.leaf, limit: 1 }), {
    total: 1,
    messages: [{ index: 0, text: 'welcome' }],
  })
  assert.throws(() => read({ before: privateId }), { code: 'MESSAGE_NOT_FOUND' })
  assert.throws(() => read({ before: next.leaf, through: next.leaf }), { code: 'PLUGIN_DATA_INVALID' })
  const foreign = store.saveRound(
    undefined,
    { role: 'user', content: 'other', timestamp: 1 },
    [{ steps: [localReply('private')] }],
    1,
  )
  assert.throws(() => read({ before: foreign.leaf }), { code: 'MESSAGE_NOT_FOUND' })
})

test('Combined document, append, edit and visibility changes roll back on missing grants and invalid targets', (t) => {
  const { current, store, write, privateId, permissions } = setup(t)
  const next = store.play.append(current(), { kind: 'player', text: 'untouched' }).cursor
  const id = next.leaf!
  assert.throws(() => write({ append: [{ role: 'user', text: 'not saved', data: { n: 1 } }] }), denied)
  assert.throws(
    () =>
      write([
        { id, hide: true },
        { id: privateId, text: 'forbidden' },
      ]),
    {
      code: 'MESSAGE_NOT_FOUND',
    },
  )
  permissions.add('documents.write')
  const document = { token: `message/${id}/0`, values: { n: 2 } }
  assert.throws(() => write([{ id, hide: true, document }]), denied)
  permissions.add('documents.read')
  assert.throws(() => write([{ id, text: ' ', document }]), { code: 'MISSING_MESSAGE_TEXT' })
  assert.deepEqual(current(), next)
  assert.deepEqual(store.variables.documents.read(next, 'message', id).values, {})
  assert.equal(store.timeline.actionMessage(next, id).content, 'untouched')
})

test('Draft edits are atomic and cannot turn a missing history row into a persistent write', async () => {
  const rows = [
    { mes: 'opaque', reference: true, is_user: false },
    { mes: 'draft', is_user: true },
  ]
  const api = apiFor({
    draft: () => rows,
    read: () => ({ messages: [], total: 0, members: [] }),
    write: () => assert.fail('draft wrote to the store'),
  })
  assert.equal(api.getChatMessages(0)[0]?.message, 'opaque')
  await assert.rejects(
    api.setChatMessages([
      { message_id: 1, message: 'bad' },
      { message_id: 0, message: 'bad' },
    ]),
  )
  assert.equal(rows[1]!.mes, 'draft')
  await api.setChatMessage('new', -1)
  assert.equal(rows[1]!.mes, 'new')
  await assert.rejects(api.createChatMessages([{ role: 'user', message: 'new' }]))
})

test('An entirely hidden chat still has addressable floors and no readable message bodies or documents', async (t) => {
  const { store, current, read, api } = setup(t)
  const first = store.timeline.page(current())[0]!.id
  const second = store.play.append(current(), { kind: 'player', text: 'second' }).cursor
  store.play.visibility(second, { start: 0, end: 1 }, true)
  assert.partialDeepStrictEqual(read({ outline: true, limit: 256 }), { start: 0, total: 2, messages: [] })
  assert.deepEqual(api.getChatMessages('0--1', { hide_state: 'unhidden' }), [])
  assert.equal(api.getLastMessageId(), 1)
  assert.deepEqual(
    api.getChatMessages('0--1', { hide_state: 'hidden' }).map((row) => row.message_id),
    [0, 1],
  )
  assert.throws(() => read({ through: first }), { code: 'MESSAGE_NOT_FOUND' })
  const text = store.macros(current()).message('{{lastMessage}}/{{allChatRange}}', 'user')
  assert.equal(text, '/0-1')
})
