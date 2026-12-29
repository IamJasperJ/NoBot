import type { Hono } from 'hono'
import { z } from 'zod'
import { cursor, id, input, rev, type Services, worldId } from './input.ts'

export function versionRoutes(app: Hono, services: Services) {
  const { store } = services
  const path = '/api/worlds/:world/chat-versions'
  const version = `${path}/:version`
  app.get(path, (c) => {
    c.header('Cache-Control', 'no-store')
    return c.json(store.versions(worldId(c), z.coerce.number().int().positive().optional().parse(c.req.query('chat'))))
  })
  app.get(version, (c) => {
    c.header('Cache-Control', 'no-store')
    return c.json(store.previewVersion(worldId(c), id.parse(Number(c.req.param('version')))))
  })
  app.post('/api/worlds/:world/chats/:chat/versions', async (c) => {
    const { revision } = await input(c, z.strictObject({ revision: rev }))
    const chat = cursor(c, services, revision)
    return c.json({ id: store.saveVersion(chat) }, 201)
  })
  app.post(`${version}/restore`, async (c) => {
    const { title } = await input(c, z.strictObject({ title: z.string().trim().min(1).max(120) }))
    return c.json(
      await store.files.restore({ title, world: worldId(c), version: id.parse(Number(c.req.param('version'))) }),
      201,
    )
  })
  app.delete(version, async (c) => {
    const { chat } = await input(c, z.strictObject({ chat: id }))
    store.forgetVersions(worldId(c), chat, id.parse(Number(c.req.param('version'))))
    return c.json({ ok: true })
  })
}
