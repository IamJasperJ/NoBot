import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { exportCard } from '../src/characters/cards.ts'
import type { Character } from '../src/characters/character.ts'
import { ChatStore } from '../src/chats/store.ts'
import { createWorkspace } from '../src/server/workspace.ts'

test('Duplicate cards share immutable image bytes but keep independent definitions and bindings', (t) => {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  const player = store.characters.create({ name: 'Player' })
  const avatar = store.images.add(store.images.exportPng(player))
  const source = store.characters.create({
    name: 'A',
    avatar,
    description: 'Original',
    publicDescription: 'Public',
    alternateGreetings: ['Welcome'],
    characterBook: { entries: [{ keys: ['door'], content: 'Open', extensions: { custom: ['nested'] } }] },
    extensions: { vendor: { metadata: [1, 2] } },
    creator: 'Author',
    tags: ['one'],
  })
  const world = store.worlds.create('World')
  store.cast.add(world.id, source.id)
  store.cast.update(world.id, source.id, { name: 'World override' })
  store.personas.bind(1, source.id, player.id, 0)
  const chat = store.start(1, { actors: [source.id], muted: [] })
  const original = store.participants.list(chat).find((p) => p.characterId === source.id)!
  const active = store.changeParticipant(chat, 1, {
    type: 'edit',
    participantId: original.id,
    patch: { name: 'Chat override' },
  })
  const copy = store.characters.duplicate(source.id, { updatedAt: source.updatedAt })
  assert.notEqual(copy.id, source.id)
  assert.equal(copy.avatar, source.avatar)
  assert.equal(db.prepare('SELECT count(*) AS n FROM images').get()?.n, 1)
  assert.deepEqual(exportCard(copy), exportCard(source))
  assert.equal(
    store.cast.list(world.id).some((card) => card.id === copy.id),
    false,
  )
  assert.equal(store.personas.get(1, copy.id).player, null)
  assert.equal(
    store.participants.list(active).some((member) => member.characterId === copy.id),
    false,
  )
  assert.equal(store.selectedChatId(1), chat.id)
  store.characters.update(copy.id, {
    name: 'New',
    characterBook: null,
    avatar: null,
    extensions: { vendor: { metadata: [] } },
  })
  assert.deepEqual(store.characters.get(source.id), source)
  store.characters.setArchived(source.id, true)
  assert.equal(store.characters.get(copy.id).archivedAt, null)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('A duplicate emits exactly one creation event after commit and none for a failed copy', (t) => {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  const source = store.characters.create({ name: 'Source' })
  const events: unknown[] = []
  store.hooks.on('character.changed', (event) => events.push({ event, inTransaction: db.isTransaction }))
  assert.throws(
    () =>
      store.transaction(() => {
        store.characters.duplicate(source.id)
        throw new Error('Rollback')
      }),
    /Rollback/,
  )
  assert.throws(() => store.characters.duplicate(source.id, { name: ' ' }), { code: 'EMPTY_CHARACTER_NAME' })
  assert.throws(() => store.characters.duplicate(randomUUID()), { code: 'CHARACTER_NOT_FOUND' })
  assert.equal(store.characters.list().length, 1)
  const copy = store.transaction(() => {
    const card = store.characters.duplicate(source.id, { name: 'Copy' })
    assert.equal(events.length, 0)
    return card
  })
  assert.deepEqual(events, [
    { event: { worldId: null, characterId: copy.id, change: 'created' }, inTransaction: false },
  ])
})

test('The duplicate endpoint accepts only a name and source timestamp and rejects stale writes', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  const service = createWorkspace(store)
  t.after(() => service.close())
  const source = store.characters.create({ name: 'Source' })
  const post = (body: unknown) =>
    service.app.request(`http://localhost/api/characters/${source.id}/duplicate`, {
      method: 'POST',
      headers: { 'x-nobot': '1', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  const current = store.characters.update(source.id, { description: 'Latest' })
  assert.equal((await post({ updatedAt: source.updatedAt })).status, 409)
  for (const invalid of [
    { name: '' },
    { name: 'a\nb' },
    { name: 'x'.repeat(121) },
    { name: null },
    { updatedAt: -1 },
    { worldId: 1 },
    { id: randomUUID() },
    { description: 'No override' },
    { archived: true },
    { avatar: null },
    { extensions: {} },
  ]) {
    assert.equal((await post(invalid)).status, 400)
  }
  assert.equal(store.characters.list().length, 1)
  const named = await post({ name: ' New name ', updatedAt: current.updatedAt })
  assert.equal(named.status, 201)
  const result = (await named.json()) as Character
  assert.equal(result.name, 'New name')
  assert.equal(result.description, current.description)
  const plain = await post({})
  assert.equal(plain.status, 201)
  const sameName = (await plain.json()) as Character
  assert.equal(sameName.name, source.name)
  assert.equal(new Set([source.id, sameName.id, result.id]).size, 3)
})
