import type { Hono } from 'hono'
import { z } from 'zod'
import { groupInput } from '../chats/group-profiles.ts'
import { cursor, flag, id, input, key, pageSize, rev, type Services, sendPage, uuid, worldId } from './input.ts'

const filters = z.object({
  favorite: flag,
  q: z.string().trim().max(120).optional(),
  after: key.optional(),
  limit: pageSize,
})
const version = z.strictObject({ revision: id })

export function groupRoutes(app: Hono, services: Services) {
  const { store } = services
  const { groups } = store
  const root = '/api/worlds/:world/groups'
  const path = `${root}/:id`
  app.get(root, (c) => {
    const { limit, ...query } = filters.parse(c.req.query())
    return sendPage(c, groups.list(worldId(c), { ...query, limit: limit + 1 }), limit)
  })
  app.post(root, async (c) => c.json(groups.save(worldId(c), await input(c, groupInput)), 201))
  app.get(path, (c) => c.json(groups.get(worldId(c), uuid(c))))
  app.put(path, async (c) => {
    const { revision, profile } = await input(c, version.extend({ profile: groupInput }))
    return c.json(groups.save(worldId(c), profile, { id: uuid(c), revision }))
  })
  app.delete(path, async (c) => {
    const { revision } = await input(c, version)
    groups.remove(worldId(c), uuid(c), revision)
    return c.json({ ok: true })
  })
  app.post(`${path}/chats`, async (c) => {
    const { revision, title, player } = await input(
      c,
      version.extend({
        title: groupInput.shape.name.optional(),
        player: key.nullable().optional(),
      }),
    )
    return c.json(store.startGroup(worldId(c), uuid(c), revision, title, player), 201)
  })
  app.post('/api/worlds/:world/chats/:chat/group', async (c) => {
    const { revision } = await input(c, z.strictObject({ revision: rev }))
    return c.json(store.saveGroup(cursor(c, services, revision)), 201)
  })
}
