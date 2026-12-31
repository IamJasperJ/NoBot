import type { Hono } from 'hono'
import { z } from 'zod'
import { candidateIds } from '../characters/persona-candidates.ts'
import { currentView } from '../chats/views.ts'
import { Conflict } from '../i18n/index.ts'
import { worldRules } from '../worlds/world.ts'
import { id, input, key, override, rev, type Services, uuid, world, worldId } from './input.ts'

export function worldView({ store }: Services, id: number) {
  const rules = worldRules(id)
  const atlas = rules.isDefault ? null : store.atlas.view(id)
  const target = currentView()?.target
  const selectedChatId = target?.worldId === id ? target.chatId : store.selectedChatId(id)
  if (atlas) atlas.current = selectedChatId
  return {
    atlas,
    world: store.worlds.get(id),
    rules,
    cast: store.cast.list(id),
    selectedChatId,
    promptPreset: store.prompts.worldPreset(id),
  }
}

export function worldRoutes(app: Hono, services: Services) {
  const { store } = services
  const { worlds, cast } = store
  app.get('/api/worlds', (c) => c.json(worlds.list()))
  app.post('/api/worlds', async (c) => {
    const data = await input(c, world.extend({ actors: z.array(key).max(500).optional() }))
    const result = store.transaction(() => {
      const entry = worlds.create(data.name, data.description, data.worldTime)
      for (const actor of data.actors ?? []) cast.add(entry.id, actor)
      store.activate(entry.id)
      return entry
    })
    currentView()?.select({ worldId: result.id, chatId: null })
    return c.json(result, 201)
  })
  app.get('/api/worlds/:world', (c) => c.json(worldView(services, worldId(c))))
  app.post('/api/worlds/:world/select', async (c) => {
    const body = await input(c, z.strictObject({ chat: id.nullable().optional() }))
    const world = worldId(c)
    store.activate(world, body.chat)
    // Selection is a tab action even if another tab has already set the account default.
    currentView()?.select({ worldId: world, chatId: store.selectedChatId(world) })
    return c.json({ ok: true })
  })
  app.patch('/api/worlds/:world', async (c) => {
    const { settings, updatedAt } = await input(c, z.strictObject({ settings: world, updatedAt: id }))
    if (worlds.get(worldId(c)).updatedAt !== updatedAt) throw new Conflict('WORLD_CONFLICT')
    return c.json(worlds.update(worldId(c), settings))
  })
  app.delete('/api/worlds/:world', async (c) => {
    const data = await input(c, z.strictObject({ updatedAt: id }))
    worlds.remove(worldId(c), data.updatedAt)
    return c.json({ ok: true })
  })
  const path = '/api/worlds/:world/cast/:id'
  app.get(`${path}/greetings`, (c) => {
    const player = c.req.query('player')
    return c.json(store.previewGreetings(worldId(c), uuid(c), player === 'none' ? null : key.optional().parse(player)))
  })
  app.get(`${path}/persona`, (c) => c.json(store.personas.get(worldId(c), uuid(c))))
  app.put(`${path}/persona`, async (c) => {
    const body = await input(
      c,
      z.strictObject({ player: key.nullable(), revision: rev, candidates: candidateIds.optional() }),
    )
    return c.json(store.personas.bind(worldId(c), uuid(c), body.player, body.revision, body.candidates))
  })
  app.get(path, (c) => c.json(cast.get(worldId(c), uuid(c))))
  app.post(path, (c) => c.json(cast.add(worldId(c), uuid(c)), 201))
  app.patch(path, async (c) => {
    const { patch, revision } = await input(c, z.strictObject({ patch: override, revision: rev }))
    return c.json(cast.update(worldId(c), uuid(c), patch, revision))
  })
  app.post(`${path}/reset`, async (c) => {
    const { revision } = await input(c, z.strictObject({ revision: rev }))
    cast.reset(worldId(c), uuid(c), revision)
    return c.json({ ok: true })
  })
  app.delete(path, (c) => {
    cast.remove(worldId(c), uuid(c))
    return c.json({ ok: true })
  })
}
