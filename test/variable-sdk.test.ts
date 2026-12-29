import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { DataPermission } from '../shared/plugins.ts'
import { pluginData } from '../src/plugins/data.ts'
import { variableApi } from '../src/plugins/sdk/variables.js'
import { setup } from './hook-fixture.ts'

test('Typed branch values survive copies, preserve plain strings and follow the active actor', async (t) => {
  const { store, a } = setup(t)
  const roster = { actors: [a.id], muted: [] }
  let chat = store.start(1, roster)
  const values = { text: '42', count: 42, enabled: false, nullable: null, hero: { hp: 3, items: ['water'] } }
  chat = store.variables.replace(chat, null, values)
  chat = store.play.append(chat, { kind: 'player', text: 'hello' }).cursor
  chat = store.variables.replace(chat, a.id, { secret: true })
  const tip = chat
  const read = () => store.variables.values(chat, null)
  assert.deepEqual(read(), values)
  assert.deepEqual(store.variables.values(chat, a.id), { secret: true })
  const cursor = await store.files.fork(chat)
  assert.deepEqual(store.variables.values(cursor, null), values)
  assert.deepEqual(store.variables.values(cursor, a.id), { secret: true })
  chat = store.variables.replace(chat, null, { count: 11, text: 5 })
  assert.deepEqual(read(), { count: 11, text: 5 })
  chat = store.variables.update(chat, { characterId: null, name: 'count', value: '11' })
  assert.deepEqual(read(), { count: '11', text: 5 })
  assert.throws(() => store.variables.replace(tip, null, {}))
  chat = store.truncate(chat, chat.leaf!)
  assert.deepEqual(read(), values)
  assert.deepEqual(store.variables.values(chat, a.id), {})
})

test('Panel documents are limited to public messages, guarded by grants and checked on replacement', (t) => {
  const { store, roster } = setup(t)
  const chat = store.start(1, roster)
  const one = store.play.append(chat, { kind: 'player', text: 'hello' }).cursor
  const two = store.play.append(one, { kind: 'comment', text: 'private' }).cursor
  const permissions = new Set<DataPermission>(['documents.read', 'documents.write'])
  const call = (op: DataPermission, args: unknown = {}) =>
    pluginData(store, two, 'test', new AbortController().signal, op, args, undefined, permissions)
  const docs = store.variables.documents
  const hidden = docs.read(two, 'message')
  docs.replace(two, 'message', hidden.token, { hidden: true })
  const change = { scope: 'message', id: one.leaf, values: { hp: 3 }, token: docs.read(one, 'message').token }
  assert.throws(() => call('documents.write', change), { code: 'PLUGIN_ACCESS_DENIED' })
  const restricted = call('documents.read')
  assert.ok(restricted && typeof restricted === 'object' && !('messages' in restricted))
  permissions.add('messages.read')
  call('documents.write', change)
  assert.throws(() => call('documents.write', change), { code: 'CHAT_REVISION_CONFLICT' })
  assert.throws(() => call('documents.write', { ...change, id: two.leaf }), { code: 'MESSAGE_NOT_FOUND' })
  assert.partialDeepStrictEqual(call('documents.read'), { messages: { [one.leaf!]: { values: { hp: 3 } } } })
  assert.doesNotMatch(JSON.stringify(call('documents.read')), /hidden/)
  assert.throws(() => call('characterVariables.write', { values: {} }), { code: 'AMBIGUOUS_PARTICIPANT' })
  assert.throws(() => call('storage.write', { scope: 'extension', token: '', values: {}, pluginId: 'other' }))
})

test('Variable SDK returns immediately, merges nested objects, serializes writes and rejects stale async updaters', async (t) => {
  const { store, a } = setup(t)
  let chat = store.start(1, { actors: [a.id], muted: [] })
  chat = store.play.append(chat, { kind: 'player', text: 'start' }).cursor
  const permissions = new Set<DataPermission>(['messages.read'])
  const data = (op: DataPermission, args: unknown) =>
    pluginData(store, chat, 'test', new AbortController().signal, op, args, undefined, permissions)
  let writes = Promise.resolve()
  const api = variableApi({
    can: () => true,
    pluginId: 'test',
    draft: () => undefined,
    get revision() {
      return chat.revision
    },
    read: (key: string) =>
      data(`${key}.read` as DataPermission, ['variables', 'storage'].includes(key) ? { sdk: true } : {}),
    write: (key: string, args: () => unknown) => {
      writes = writes.then(() => {
        data(`${key}.write` as DataPermission, args())
        chat = store.cursor(chat.id, 1)
      })
      return writes
    },
  })
  for (const type of ['chat', 'character', 'global', 'world', 'preset', 'message', 'script'] as const) {
    assert.equal(api.replaceVariables({ z: 2, a: { hp: 5, bag: [1, 2] } }, { type }), undefined)
    assert.deepEqual(api.insertVariables({ a: { hp: 9, xp: 1 } }, { type }).a, { hp: 5, xp: 1, bag: [1, 2] })
    assert.deepEqual(api.insertOrAssignVariables({ a: { bag: [3] } }, { type }).a.bag, [3])
    assert.equal(api.deleteVariable('a.xp', { type }).delete_occurred, true)
    assert.equal(api.updateVariablesWith((v) => ({ ...v, n: 1 }), { type }).n, 1)
    await writes
    assert.deepEqual(api.getVariables({ type }), { z: 2, a: { hp: 5, bag: [3] }, n: 1 })
  }
  assert.throws(() => api.getVariables({ type: 'extension', extension_id: 'other' }))
  assert.throws(() => api.getVariables({ type: 'message', message_id: 200 }))
  assert.throws(() => api.deleteVariable('a[0'))
  assert.throws(() => api.deleteVariable('a.bag.length'))
  assert.throws(() => api.replaceVariables({ ' padded ': 3 }))
  assert.deepEqual(api.deleteVariable('a["bag"][0]').variables.a.bag, [null])
  await writes
  assert.throws(() => api.insertVariables(JSON.parse('{"nested":{"__proto__":{}}}')))
  const stale = api.updateVariablesWith(async () => ({ stale: true }))
  api.replaceVariables({ now: true })
  await assert.rejects(stale, /revision conflict/)
  await writes
  assert.deepEqual(api.getVariables(), { now: true })
})
