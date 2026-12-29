import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { ChatStore } from '../src/chats/store.ts'
import { DEFAULT_WORLD_ID } from '../src/worlds/world.ts'

function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  const card = store.characters.create({ name: 'Alice', personality: '好奇', avatar: 'alice.png', tags: ['旅行'] })
  const city = store.worlds.create('都市').id
  const fantasy = store.worlds.create('魔法大陆').id
  return { db, store, cast: store.cast, card, city, fantasy }
}

test('World overrides remain independent and reset to the latest base card', (t) => {
  const { db, store, cast, card, city, fantasy } = setup(t)
  cast.add(city, card.id)
  cast.add(fantasy, card.id)
  cast.update(city, card.id, { description: '摄影师', avatar: null })
  cast.update(fantasy, card.id, { description: '法师', name: '艾莉丝' })
  cast.update(fantasy, card.id, { tags: [] })
  assert.deepEqual(store.characters.get(card.id), card)
  store.characters.update(card.id, { description: '旅行者', personality: '冷静', avatar: 'new.png' })
  assert.equal(cast.get(city, card.id).data.description, '摄影师')
  assert.equal(cast.get(city, card.id).data.personality, '冷静')
  assert.equal(cast.get(city, card.id).data.avatar, null)
  assert.deepEqual(cast.list(city), [{ id: card.id, name: 'Alice', avatar: null }])
  assert.deepEqual(cast.list(fantasy), [{ id: card.id, name: '艾莉丝', avatar: 'new.png' }])
  assert.deepEqual(cast.get(fantasy, card.id).overrides, { description: '法师', name: '艾莉丝', tags: [] })
  cast.reset(city, card.id)
  assert.equal(cast.get(city, card.id).data.description, '旅行者')
  assert.equal(cast.get(fantasy, card.id).data.description, '法师')
  assert.equal(db.prepare('SELECT count(*) AS n FROM characters').get()?.n, 1)
})

test('The default world uses base cards directly', (t) => {
  const { db, cast, card } = setup(t)
  assert.equal(cast.get(DEFAULT_WORLD_ID, card.id).data.name, 'Alice')
  assert.throws(() => cast.add(DEFAULT_WORLD_ID, card.id))
  assert.throws(() => cast.update(DEFAULT_WORLD_ID, card.id, { name: '替换' }))
  assert.equal(db.prepare('SELECT count(*) AS n FROM world_characters').get()?.n, 0)
})

test('World membership rejects duplicate, invalid, or cross-world edits and retains archived cards', (t) => {
  const { store, cast, card, city, fantasy } = setup(t)
  const original = cast.add(city, card.id)
  assert.throws(() => cast.add(city, card.id))
  assert.throws(() => cast.add(999, card.id))
  assert.throws(() => cast.update(fantasy, card.id, { name: 'Alice' }))
  assert.throws(() => cast.get(fantasy, card.id))
  for (const patch of [
    { characterId: 'other' },
    { controller: 'ai' },
    { extensions: {} },
    { tags: ['a', 1] },
    { name: '' },
  ]) {
    assert.throws(() => cast.update(city, card.id, patch))
  }
  store.characters.setArchived(card.id, true)
  assert.throws(() => cast.add(fantasy, card.id))
  assert.deepEqual(cast.get(city, card.id), original)
})

test('Characters with identical names maintain distinct world settings by ID', (t) => {
  const { store, cast, card, city } = setup(t)
  cast.add(city, card.id)
  cast.update(city, card.id, { name: 'Alice Chen' })
  cast.update(city, card.id, { personality: '温柔' })
  const second = store.characters.create({ name: 'Alice Chen' })
  cast.add(city, second.id)
  assert.equal(cast.list(city).filter((person) => person.name === 'Alice Chen').length, 2)
  assert.equal(cast.get(city, card.id).data.personality, '温柔')
  cast.reset(city, card.id)
  assert.equal(cast.get(city, card.id).data.name, 'Alice')
  assert.equal(cast.get(city, second.id).data.name, 'Alice Chen')
})
