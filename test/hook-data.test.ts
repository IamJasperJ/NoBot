import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { ChatStore } from '../src/chats/store.ts'
import type { DataEvents } from '../src/hooks/data-events.ts'
import { entrySchema } from '../src/lore/store.ts'

function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  const world = store.worlds.create('Private world')
  const actor = store.characters.create({ name: 'Private actor' })
  const player = store.characters.create({ name: 'Private player' })
  return { db, store, world, worldId: world.id, actor, player }
}

test('World membership and persona notifications respect world and character filters and wait for commit', (t) => {
  const { db, store, worldId, actor, player } = setup(t)
  const changes: DataEvents['cast.changed'][] = []
  const links: DataEvents['persona.changed'][] = []
  const scope = { worldId, characterId: actor.id }
  const states: boolean[] = []
  store.hooks.on(
    'cast.changed',
    (e) => {
      changes.push(e)
      states.push(db.isTransaction)
    },
    scope,
  )
  store.hooks.on('persona.changed', (e) => links.push(e), scope)
  store.cast.add(store.worlds.create('Another world').id, actor.id)
  store.transaction(() => {
    store.cast.add(worldId, actor.id)
    store.cast.add(worldId, player.id)
    store.cast.update(worldId, actor.id, { description: 'Private description' })
    store.personas.bind(worldId, actor.id, player.id, 0)
    assert.equal(changes.length + links.length, 0)
  })
  assert.throws(() => store.cast.update(worldId, actor.id, { name: 'Private name' }, 0), {
    code: 'WORLD_CHARACTER_CONFLICT',
  })
  assert.throws(() => store.personas.bind(worldId, actor.id, null, 0), { code: 'PERSONA_BINDING_CONFLICT' })
  store.cast.reset(worldId, actor.id, 1)
  store.personas.bind(worldId, actor.id, null, 1)
  store.cast.remove(worldId, actor.id)
  assert.deepEqual(
    changes.map((e) => e.change),
    ['added', 'updated', 'reset', 'removed'],
  )
  assert.deepEqual(links, [
    { ...scope, personaId: player.id },
    { ...scope, personaId: null },
  ])
  assert.ok(states.every((state) => !state))
  assert.doesNotMatch(JSON.stringify(changes), /Private/)
})

test('Map and star observers receive scoped metadata without replaying repeated writes', (t) => {
  const { store, worldId, actor } = setup(t)
  store.cast.add(worldId, actor.id)
  const chat = store.start(worldId, { actors: [actor.id], muted: [] }, {}, 'Private opening')
  const map: DataEvents['atlas.changed'][] = []
  const stars: DataEvents['message.starred'][] = []
  const scope = { worldId, chatId: chat.id }
  store.hooks.on('atlas.changed', (e) => map.push(e), { worldId })
  store.hooks.on('message.starred', (e) => stars.push(e), scope)
  const image = store.images.add(store.images.exportPng(actor))
  store.atlas.setImage(worldId, image)
  store.atlas.setImage(worldId, image)
  store.atlas.edit(chat, { x: 1, y: 2, name: 'Private location', description: 'Private description' }, 0)
  const detail = { x: 3, y: 4, name: 'Private item', detail: 'Private hint', required: 0 }
  const id = store.atlas.writePoint(chat, detail)
  store.atlas.writePoint(chat, detail, { id, revision: 0 })
  store.atlas.observe(chat, id)
  store.atlas.observe(chat, id)
  assert.throws(() => store.atlas.removePoint(chat, id, 0), { code: 'LANDMARK_CONFLICT' })
  store.atlas.removePoint(chat, id, 1)
  store.timeline.setStar(chat, chat.leaf!, true)
  store.timeline.setStar(chat, chat.leaf!, true)
  store.timeline.setStar(chat, chat.leaf!, false)
  assert.throws(() => store.timeline.setStar({ ...chat, worldId: 1 }, chat.leaf!, false), { code: 'MESSAGE_NOT_FOUND' })
  assert.deepEqual(
    map.map((e) => e.change),
    ['image', 'location', 'created', 'updated', 'discovered', 'deleted'],
  )
  assert.deepEqual(map[4], { ...scope, change: 'discovered', landmarkId: id })
  assert.deepEqual(
    stars,
    [true, false].map((starred) => ({ ...scope, messageId: chat.leaf, starred })),
  )
  assert.doesNotMatch(JSON.stringify([map, stars]), /Private|images/)
})

test('Lore emits one event per import and preserves the source chat on update and delete', (t) => {
  const { store, worldId } = setup(t)
  const chat = store.start(worldId, { actors: [], muted: [] })
  const scope = { worldId, chatId: chat.id }
  const changes: DataEvents['lore.changed'][] = []
  const batch: DataEvents['lore.changed'][] = []
  store.hooks.on('lore.changed', (e) => changes.push(e), scope)
  store.hooks.on('lore.changed', (e) => batch.push(e), { worldId })
  store.lore.add(worldId, [{ content: 'Private entry' }], chat)
  const original = store.lore.list(worldId, chat)[0]!
  const entryId = original.id
  store.lore.change(worldId, entryId, original.updatedAt, entrySchema.parse({ content: 'Private replacement' }))
  assert.throws(() => store.lore.change(worldId, entryId, original.updatedAt), { code: 'LORE_ENTRY_CONFLICT' })
  store.lore.change(worldId, entryId, store.lore.list(worldId, chat)[0]!.updatedAt)
  store.lore.add(
    worldId,
    Array.from({ length: 50 }, () => ({ content: 'Private batch' })),
  )
  assert.deepEqual(changes, [
    { ...scope, entryId, change: 'created', count: 1 },
    { ...scope, entryId, change: 'updated' },
    { ...scope, entryId, change: 'deleted' },
  ])
  assert.deepEqual(batch, [...changes, { worldId, chatId: null, change: 'created', count: 50, entryId: null }])
})

test('Preset and preference changes are atomic and omit configuration values', (t) => {
  const { store, world } = setup(t)
  const events: unknown[] = []
  for (const name of ['preset.changed', 'preset.bound', 'preferences.changed'] as const)
    store.hooks.on(name, (e) => events.push(e))
  const preset = store.prompts.get('tavern').preset
  preset.name = 'Private preset'
  const settings = { model: 'compatible/private-model' }
  assert.throws(
    () =>
      store.transaction(() => {
        const saved = store.prompts.create(preset)
        store.prompts.setWorldPreset(world.id, saved.id, world.updatedAt)
        store.preferences.update(settings)
        throw new Error('Rollback')
      }),
    /Rollback/,
  )
  assert.deepEqual(events, [])
  const { id, revision } = store.prompts.create(preset)
  const updated = store.prompts.update(id, revision, preset)
  const bound = store.prompts.setWorldPreset(world.id, id, world.updatedAt)
  assert.throws(() => store.prompts.remove(id, updated.revision), { code: 'PROMPT_PRESET_IN_USE' })
  store.prompts.setWorldPreset(world.id, null, bound.updatedAt)
  store.prompts.remove(id, updated.revision)
  store.preferences.update(settings)
  store.preferences.update(settings)
  assert.deepEqual(events, [
    { worldId: null, presetId: id, change: 'created' },
    { worldId: null, presetId: id, change: 'updated' },
    { worldId: world.id, chatId: null, presetId: id },
    { worldId: world.id, chatId: null, presetId: null },
    { worldId: null, presetId: id, change: 'deleted' },
    { worldId: null, change: 'updated' },
  ])
})
