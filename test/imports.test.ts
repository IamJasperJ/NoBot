import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { crc32 } from 'node:zlib'
import type { CardChoices, RelatedBook } from '../shared/imports.ts'
import type { Character } from '../src/characters/character.ts'
import { ChatStore } from '../src/chats/store.ts'
import type { Downloader } from '../src/imports/remote.ts'
import { createWorkspace } from '../src/server/workspace.ts'

function setup(t: TestContext, downloads: Partial<Downloader>) {
  const db = new DatabaseSync(':memory:')
  const unexpected = async (): Promise<never> => assert.fail('Unexpected download')
  const app = createWorkspace(new ChatStore(db), { character: unexpected, book: unexpected, ...downloads })
  t.after(() => app.close())
  function post(path: string, body: unknown) {
    return app.app.request(`http://localhost/api/${path}`, {
      method: 'POST',
      headers: { 'x-nobot': '1', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  }
  return { db, store: app.store, post, books: app.bookImports }
}

function twoCards(store: ChatStore, second: string) {
  const first = store.images.exportPng(store.characters.create({ name: 'First' }))
  const data = Buffer.from(`tEXtchara\0${Buffer.from(JSON.stringify({ name: second })).toString('base64')}`)
  const size = Buffer.alloc(4)
  size.writeUInt32BE(data.length - 4)
  const checksum = Buffer.alloc(4)
  checksum.writeUInt32BE(crc32(data))
  return Buffer.concat([first.subarray(0, -12), size, data, checksum, first.subarray(-12)])
}

test('Selecting a remote PNG variant commits the previewed bytes once, without a second request', async (t) => {
  let downloads = 0
  const { store, post, db } = setup(t, {
    character: async () => {
      assert.equal(db.isTransaction, false)
      downloads++
      return { kind: 'character', bytes }
    },
  })
  const bytes = twoCards(store, 'Original')
  const path = 'characters/remote'
  const preview = await post(path, { source: 'author/card' })
  assert.equal(preview.status, 200)
  const { ticket, variants } = (await preview.json()) as CardChoices
  assert.ok(ticket)
  assert.equal(variants.length, 2)
  assert.equal(store.characters.list().length, 1)
  const selected = `${path}?variant=1`
  assert.equal((await post(selected, { source: 'author/card' })).status, 400)
  assert.equal((await post(selected, { source: 'author/card', ticket })).status, 400)
  const created = await post(selected, { ticket })
  assert.equal(created.status, 201)
  assert.equal(((await created.json()) as Character).name, 'Original')
  assert.equal((await post(selected, { ticket })).status, 409)
  assert.equal(downloads, 1)
  assert.equal(store.characters.list().length, 2)
})

test('Remote choices are scoped to a target and its revision, expire, and do not leave orphan images', async (t) => {
  const { db, store, post } = setup(t, { character: async () => ({ kind: 'character', bytes }) })
  const bytes = twoCards(store, 'New')
  const target = store.characters.create({ name: 'Keep' })
  const endpoint = `characters/${target.id}/remote?updatedAt=${target.updatedAt}`
  const choose = `${endpoint}&variant=1`
  const preview = async () => ((await (await post(endpoint, { source: 'person/story' })).json()) as CardChoices).ticket
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const ticket = await preview()
  assert.equal((await post('characters/remote?variant=1', { ticket })).status, 409)
  t.mock.timers.tick(300_000)
  assert.equal((await post(choose, { ticket })).status, 409)
  const current = await preview()
  store.characters.update(target.id, { name: 'Edited' })
  assert.equal((await post(choose, { ticket: current })).status, 409)
  assert.equal(store.characters.get(target.id).name, 'Edited')
  assert.equal(db.prepare('SELECT count(*) n FROM images').get()?.n, 0)
})

test('Changing a reference during download cannot attach stale content or hold a write lock', async (t) => {
  const { store, db, post, books } = setup(t, {
    book: async () => {
      assert.equal(db.isTransaction, false)
      store.characters.update(actor.id, { extensions: { chub: { related_lorebooks: [] } } })
      return { kind: 'lorebook', name: 'Old', book: { entries: [{ content: 'Old', constant: true }] } }
    },
  })
  const actor = store.characters.create({
    name: 'Speaker',
    extensions: { chub: { related_lorebooks: ['lorebooks/writer/guide'] } },
  })
  const related: RelatedBook[] = books.card(1, actor.id).related
  const r = await post(`worlds/1/books/cards/${actor.id}/related`, { key: related[0]!.key, enabled: true })
  assert.equal(r.status, 409)
  assert.equal(store.books.list(1).length, 0)
})

test('Reference lookup rejects ambiguous local names without enumerating unrelated book contents', (t) => {
  const { store, books } = setup(t, {})
  const actor = store.characters.create({ name: 'Host', extensions: { world: 'Atlas' } })
  const first = store.books.create(1, { name: 'Atlas' })
  assert.equal(books.card(1, actor.id).related[0]?.bookId, first.id)
  store.books.create(1, { name: 'Atlas' })
  assert.equal(books.card(1, actor.id).related[0]?.bookId, undefined)
})
