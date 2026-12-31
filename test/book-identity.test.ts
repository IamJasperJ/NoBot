import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import type { BookActivation } from '../shared/prompt-channel.ts'
import { ChatStore } from '../src/chats/store.ts'
import { initializeBookIds } from '../src/lore/book-identity.ts'
import { entrySchema } from '../src/lore/store.ts'
import { ChatSession } from '../src/runtime/session.ts'

test('A visible entry keeps its original UID across sparse activation, overrides, copy and export', async (t) => {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  const chat = store.start(1, { actors: [], muted: [] })
  const book = store.books.create(
    1,
    { name: 'Guide' },
    {
      entries: [
        { keys: ['unused'], content: 'A' },
        { keys: ['original'], content: 'B', uid: '0' },
        { keys: ['original'], content: 'C', uid: 7 },
        { keys: ['unused'], content: 'D', uid: 7 },
        { keys: ['unused'], content: 'E', id: 44 },
      ],
    },
  )
  let view = store.books.link(1, book.id, 1, chat.id, true)
  const read = () => store.books.publicPage(1, book.id, chat.id, 0).entries
  const preview = await new ChatSession(store, chat).previewAsync('compatible/test', { type: 'ask', text: 'original' })
  assert.ok(preview.loreScan?.passes)
  assert.ok(preview.loreScan.budget > 0)
  const first = read()
  assert.deepEqual(
    first.map((e) => e.uid),
    [1, 0, 7, 2, 44],
  )
  const ids = first.map((e) => e.id)
  view = store.books.change(1, book.id, view.revision, ids[0], undefined, chat.id)
  view = store.books.change(
    1,
    book.id,
    view.revision,
    ids[2],
    entrySchema.parse({ constant: true, content: 'C2' }),
    chat.id,
  )
  view = store.books.change(
    1,
    book.id,
    view.revision,
    undefined,
    entrySchema.parse({ constant: true, content: 'F' }),
    chat.id,
  )
  assert.deepEqual(
    read().map((e) => e.uid),
    [0, 7, 2, 44, 45],
  )
  const next = store.books.copy(1, book.id, view.revision, 'Duplicate', chat.id)
  store.books.link(1, next.id, 1, chat.id, true)
  assert.deepEqual(
    store.books.publicPage(1, next.id, chat.id, 0).entries.map((e) => e.uid),
    [0, 7, 2, 44, 45],
  )
  assert.equal(store.books.exportWorldInfo(1, book.id, chat.id).book.entries[7]?.content, 'C2')
  const fork = await store.files.fork(store.play.append(chat, { kind: 'player', text: 'Test' }).cursor)
  assert.deepEqual(
    store.books.publicPage(1, book.id, fork.id, 0).entries.map((e) => e.uid),
    [0, 7, 2, 44, 45],
  )
  db.exec('DELETE FROM book_entry_ids')
  initializeBookIds(db)
  const rebuilt = read()
  assert.deepEqual(
    rebuilt.slice(0, 4).map((e) => e.uid),
    [0, 7, 2, 44],
  )
  assert.equal(rebuilt[2]?.id, ids[3])
  assert.equal(rebuilt[4]?.uid, store.books.publicPage(1, book.id, fork.id, 0).entries[4]?.uid)
  const before = db.prepare('SELECT total_changes() AS count').get()
  initializeBookIds(db)
  assert.deepEqual(db.prepare('SELECT total_changes() AS count').get(), before)
})

test('Worldbook callbacks share stable public identities without leaking actor, persona or restricted entries', async (t) => {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  const actor = store.characters.create({ name: 'Guide' })
  const player = store.characters.create({ name: 'Reader' })
  const chat = store.start(1, { actors: [actor.id], player: player.id, muted: [] })
  const access = store.books.create(1, { name: 'Hidden' }, { entries: [{ content: 'Actor secret', constant: true }] })
  store.books.linkCharacter(1, access.id, 1, actor.id, true)
  const privateBook = store.books.create(
    1,
    { name: 'Private' },
    { entries: [{ content: 'Persona secret', constant: true }] },
  )
  store.books.linkPersona(1, player.id, null, { id: privateBook.id, revision: 1 })
  const publicRefs = []
  for (let i = 0; i < 2; i++) {
    const book = store.books.create(
      1,
      { name: 'Duplicate' },
      {
        entries: [
          { content: 'Never', keys: ['missing'], uid: 2 },
          { content: 'Public', constant: true, uid: 90, position: 0 },
        ],
      },
    )
    const view = store.books.link(1, book.id, 1, chat.id, true)
    store.books.change(
      1,
      book.id,
      view.revision,
      undefined,
      entrySchema.parse({ content: 'Audience secret', constant: true, characterIds: [actor.id] }),
      chat.id,
    )
    const entry = store.books.publicPage(1, book.id, chat.id, 0).entries[1]!
    publicRefs.push({ bookId: book.id, bookName: 'Duplicate', uid: 90, entryId: entry.id, position: 'before' })
  }
  store.lore.add(1, [{ constant: true, title: 'Hidden title', content: 'Local scene', position: 'after' }], chat)
  let captured: BookActivation[] = []
  const session = new ChatSession(store, chat, null, 'visible', {
    isMobile: false,
    promptFilter: async (stage) => {
      if (stage.stage === 'context') {
        captured = stage.activated
        return { stage: 'context' }
      }
      return { stage: 'prompt', edits: [] }
    },
  })
  const view = await session.previewAsync('compatible/test', { type: 'ask', text: 'Hi' })
  for (const text of ['Actor secret', 'Persona secret', 'Audience secret', 'Local scene'])
    assert.ok(JSON.stringify(view.messages).includes(text), text)
  assert.equal(view.loreScan, undefined)
  assert.equal(captured.length, 3)
  for (const ref of publicRefs)
    assert.deepEqual(
      captured.find((e) => 'bookId' in e && e.bookId === ref.bookId),
      ref,
    )
  assert.deepEqual(
    captured.filter((e) => !('bookId' in e)),
    [{ position: 'after' }],
  )
  assert.doesNotMatch(JSON.stringify(captured), /Private|Hidden|secret/)
})
