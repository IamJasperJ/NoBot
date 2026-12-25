import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { entrySchema, readBook } from '../lore/store.ts'
import { id, input, type Services, uuid, worldId } from './input.ts'

export function loreRoutes(app: Hono, { store }: Services) {
  const { lore } = store
  const base = '/api/worlds/:world'
  function scope(c: Context, chat?: number) {
    const wid = worldId(c)
    store.worlds.get(wid)
    return chat ? store.cursor(chat, wid) : undefined
  }
  function selected(c: Context) {
    const value = c.req.query('chat')
    return scope(c, value === undefined ? undefined : id.parse(Number(value)))
  }
  app.get(`${base}/lore`, (c) => c.json(lore.list(worldId(c), selected(c))))
  app.post(`${base}/lore`, async (c) => {
    const data = await input(
      c,
      z.union([
        z.strictObject({ chat: id.optional(), entry: entrySchema }),
        z.strictObject({ chat: id.optional(), book: z.unknown() }),
      ]),
    )
    const entries = 'entry' in data ? [data.entry] : readBook(data.book)
    return c.json({ count: lore.add(worldId(c), entries, scope(c, data.chat)) }, 201)
  })
  app.patch(`${base}/lore/:id`, async (c) => {
    const data = await input(c, z.strictObject({ updatedAt: id, entry: entrySchema }))
    lore.change(worldId(c), uuid(c), data.updatedAt, data.entry)
    return c.json({ ok: true })
  })
  app.delete(`${base}/lore/:id`, async (c) => {
    const data = await input(c, z.strictObject({ updatedAt: id }))
    lore.change(worldId(c), uuid(c), data.updatedAt)
    return c.json({ ok: true })
  })
}
