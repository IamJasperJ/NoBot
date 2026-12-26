import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { DomainError } from '../i18n/index.ts'
import { bookDescription, bookDetails, bookName } from '../lore/books.ts'
import { entrySchema } from '../lore/store.ts'
import { id, input, key, pageSize, type Services, uuid, worldId } from './input.ts'

const create = bookDetails
  .extend({ description: bookDescription.optional(), book: z.unknown().optional(), characterId: key.optional() })
  .refine(({ book, characterId }) => book === undefined || characterId === undefined)
const version = z.strictObject({ revision: id })
const page = z.object({
  q: z.string().trim().max(500).default(''),
  limit: pageSize,
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
})
const save = version.extend({ entry: entrySchema })

export function bookRoutes(app: Hono, { store }: Services) {
  const { books } = store
  const base = '/api/worlds/:world/books'
  const path = `${base}/:id`
  const entries = `${path}/entries`
  const item = `${entries}/:entry`
  function card(world: number, character: string) {
    const { data } = store.cast.get(world, character)
    return { name: data.name, book: data.characterBook ?? null }
  }
  function scope(c: Context) {
    const chat = c.req.query('chat')
    return chat === undefined ? undefined : store.cursor(id.parse(Number(chat)), worldId(c)).id
  }
  app.get(base, (c) => {
    const world = worldId(c)
    store.worlds.get(world)
    return c.json(books.list(world, scope(c)))
  })
  app.get(`${base}/cards/:card`, (c) => c.json(card(worldId(c), key.parse(c.req.param('card')))))
  app.post(base, async (c) => {
    const world = worldId(c)
    const { name, description, book, characterId } = await input(c, create)
    store.worlds.get(world)
    const source = characterId ? card(world, characterId).book : book
    if (source === null) throw new DomainError('NO_EMBEDDED_BOOK')
    return c.json(books.create(world, { name, description }, source), 201)
  })
  app.patch(path, async (c) => {
    const { revision, ...next } = await input(c, bookDetails.extend({ revision: id }))
    return c.json(books.rename(worldId(c), uuid(c), revision, next, scope(c)))
  })
  app.delete(path, async (c) => {
    const { revision } = await input(c, version)
    books.remove(worldId(c), uuid(c), revision)
    return c.json({ ok: true })
  })
  app.post(`${path}/copy`, async (c) => {
    const { revision, name } = await input(c, version.extend({ name: bookName }))
    return c.json(books.copy(worldId(c), uuid(c), revision, name, scope(c)), 201)
  })
  app.put(`${path}/link`, async (c) => {
    const { revision, chat, enabled } = await input(c, version.extend({ chat: id.nullable(), enabled: z.boolean() }))
    return c.json(books.link(worldId(c), uuid(c), revision, chat, enabled))
  })
  app.delete(`${path}/overrides`, async (c) => {
    const { revision } = await input(c, version)
    return c.json(books.reset(worldId(c), uuid(c), revision, scope(c)))
  })
  app.get(`${path}/export`, (c) => c.json(books.export(worldId(c), uuid(c), scope(c))))
  app.get(entries, (c) => {
    const { q, offset, limit } = page.parse(c.req.query())
    return c.json(books.page(worldId(c), uuid(c), q, offset, limit, scope(c)))
  })
  app.get(item, (c) => c.json(books.entry(worldId(c), uuid(c), uuid(c, 'entry'), scope(c))))
  app.post(entries, async (c) => {
    const { revision, entry } = await input(c, save)
    return c.json(books.change(worldId(c), uuid(c), revision, undefined, entry, scope(c)), 201)
  })
  app.put(item, async (c) => {
    const { revision, entry } = await input(c, save)
    return c.json(books.change(worldId(c), uuid(c), revision, uuid(c, 'entry'), entry, scope(c)))
  })
  app.delete(item, async (c) => {
    const { revision } = await input(c, version)
    return c.json(books.change(worldId(c), uuid(c), revision, uuid(c, 'entry'), undefined, scope(c)))
  })
}
