import type { Hono } from 'hono'
import { z } from 'zod'
import { detailSchema, locationSchema } from '../worlds/atlas.ts'
import { cursor, id, input, rev, type Services, worldId } from './input.ts'

export function atlasRoutes(app: Hono, services: Services) {
  const { store } = services
  const { atlas } = store
  const base = '/api/worlds/:world/atlas'
  const place = '/api/worlds/:world/chats/:chat/location'
  app.get(base, (c) => c.json(atlas.view(worldId(c))))
  app.put(base, async (c) => {
    const { image } = await input(
      c,
      z.strictObject({
        image: z
          .string()
          .regex(/^\/api\/images\/[a-f0-9]{64}$/)
          .nullable(),
      }),
    )
    atlas.setImage(worldId(c), image)
    return c.json({ ok: true })
  })
  app.get(place, (c) => {
    const chat = cursor(c, services)
    return c.json({ location: atlas.get(chat.worldId, chat.id), points: atlas.points(chat) })
  })
  app.put(place, async (c) => {
    const { location, revision } = await input(c, z.strictObject({ location: locationSchema, revision: rev }))
    return c.json(atlas.edit(cursor(c, services), location, revision))
  })
  app.post(`${place}/observe`, async (c) => {
    const data = await input(c, z.strictObject({ id }))
    return c.json(atlas.observe(cursor(c, services), data.id))
  })
  app.post(`${place}/objects`, async (c) => {
    const data = await input(
      c,
      z.strictObject({ point: detailSchema, previous: z.strictObject({ id, revision: rev }).optional() }),
    )
    return c.json({ id: atlas.writePoint(cursor(c, services), data.point, data.previous) })
  })
  app.delete(`${place}/objects`, async (c) => {
    const data = await input(c, z.strictObject({ id, revision: rev }))
    atlas.removePoint(cursor(c, services), data.id, data.revision)
    return c.json({ ok: true })
  })
}
