import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { ChatStore } from '../../src/chats/store.ts'
import { entrySchema } from '../../src/lore/store.ts'
import { pluginData } from '../../src/plugins/data.ts'
import { worldbookApi } from '../../src/plugins/sdk/worldbooks.js'

function setup(t) {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const actor = store.characters.create({ name: 'Guide', greeting: 'Start' })
  const chat = store.start(1, { actors: [actor.id], muted: [] })
  const request = (op, args, plugin = 'demo', permissions = ['books.read', 'books.write']) =>
    pluginData(
      store,
      store.cursor(chat.id, 1),
      plugin,
      new AbortController().signal,
      op,
      args,
      undefined,
      new Set(permissions),
    )
  const read = () => request('books.read', {})
  const write = (_, args) => request('books.write', args)
  const sdk = worldbookApi({ read, write }, { data: (op, args) => ({ result: request(op, args) }) })
  return { store, actor, chat, request, read, sdk }
}
test('Worldbook creation, batch editing, filtering and exclusive deletion use chat-scoped overrides', async (t) => {
  const { sdk, read, request } = setup(t)
  assert.equal(await sdk.getOrCreateChatWorldbook('current', 'Notes'), 'Notes')
  assert.equal(await sdk.createWorldbook('Notes'), false)
  const { new_entries: created } = await sdk.createWorldbookEntries('Notes', [
    { content: 'a', strategy: { keys: [/port/i], scan_depth: 3 } },
    { content: 'b' },
  ])
  assert.deepEqual(created[0].strategy.keys, ['/port/i'])
  const next = await sdk.updateWorldbookWith('Notes', ([a, b]) => [
    b,
    {
      uid: a.uid,
      enabled: false,
      strategy: { type: 'constant', keys_secondary: { logic: 'and_all', keys: ['day'] }, scan_depth: 'same_as_global' },
      position: { type: 'at_depth', order: 44, depth: 2, role: 'user' },
      effect: { sticky: 7 },
      recursion: { prevent_incoming: true },
      probability: 35,
    },
  ])
  const changed = next.find((i) => i.uid === created[0].uid)
  assert.deepEqual(changed.position, { type: 'at_depth', order: 44, depth: 2, role: 'user' })
  assert.equal(changed.strategy.type, 'constant')
  assert.equal(changed.strategy.scan_depth, 'same_as_global')
  assert.deepEqual(changed.strategy.keys_secondary, { logic: 'and_all', keys: ['day'] })
  assert.equal(changed.enabled, false)
  assert.equal(changed.effect.sticky, 7)
  assert.equal(changed.recursion.prevent_incoming, true)
  assert.equal(changed.probability, 35)
  const { deleted_entries, worldbook } = await sdk.deleteWorldbookEntries('Notes', (item) => item.content === 'a')
  assert.deepEqual(deleted_entries, [changed])
  assert.deepEqual(worldbook, [created[1]])
  assert.equal(await sdk.createOrReplaceWorldbook('Notes', [{ content: 'c' }]), false)
  assert.equal((await sdk.getWorldbook('Notes'))[0].content, 'c')
  const [{ id: book, revision }] = read()
  assert.throws(() => request('books.write', { book, revision, remove: true }, 'other'))
  assert.throws(() => request('books.write', { book, revision, remove: true }, 'demo', ['books.write']))
  assert.equal(await sdk.createWorldbook('Second'), true)
  assert.deepEqual(sdk.getChatWorldbookNames('current').sort(), ['Notes', 'Second'])
  assert.throws(() => sdk.getChatWorldbookName('current'))
  assert.equal(await sdk.deleteWorldbook('Notes'), true)
  assert.equal(await sdk.deleteWorldbook('Notes'), false)
})
test('Replacement is limited to public entries and rejects stale or invalid batches atomically', async (t) => {
  const { store, actor, chat, sdk, request, read } = setup(t)
  const { id: book } = store.books.create(1, { name: 'Book' }, { entries: [{ content: 'visible' }] })
  const hidden = store.books.change(
    1,
    book,
    1,
    undefined,
    entrySchema.parse({ content: 'private', characterIds: [actor.id] }),
  )
  const { revision } = store.books.link(1, book, hidden.revision, chat.id, true)
  const [{ entryId: entry }] = await sdk.getWorldbook('Book')
  const secret = store.books.page(1, book, '', 0, 10, chat.id).entries.find((e) => e.id !== entry)
  assert.throws(() =>
    request('books.write', {
      book,
      revision,
      changes: [
        { entry, content: 'new' },
        { entry: secret.id, remove: true },
      ],
    }),
  )
  assert.equal(read()[0].revision, revision)
  assert.equal(store.books.entry(1, book, entry, chat.id).entry.content, 'visible')
  await assert.rejects(sdk.deleteWorldbook('Book'))
  await sdk.replaceWorldbook('Book', [])
  assert.equal(store.books.entry(1, book, secret.id, chat.id).entry.content, 'private')
  assert.equal(store.books.entry(1, book, entry).entry.content, 'visible')
  assert.deepEqual(await sdk.getWorldbook('Book'), [])
  await assert.rejects(
    sdk.updateWorldbookWith('Book', async () => {
      store.books.change(1, book, read()[0].revision, undefined, entrySchema.parse({ content: 'concurrent' }), chat.id)
      return [{ content: 'overwrite' }]
    }),
    /current chat-linked/,
  )
  assert.equal((await sdk.getWorldbook('Book'))[0].content, 'concurrent')
})
