import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { bookFormat, mappings } from '../../shared/lorebook.ts'
import { DomainError } from '../i18n/index.ts'
import { bookDescription, bookDetails, bookName } from '../lore/books.ts'
import { checkedMappings, readBookFile } from '../lore/import.ts'
import { entrySchema } from '../lore/store.ts'
import { id, importSource, input, key, pageSize, type Services, uuid, worldId } from './input.ts'

const create = bookDetails
  .extend({
    description: bookDescription.optional(),
    book: z.unknown().optional(),
    characterId: key.optional(),
    bindings: mappings.optional(),
  })
  .refine(({ book, characterId }) => book === undefined || characterId === undefined)
const version = z.strictObject({ revision: id })
const bookRef = version.extend({ id: key }).nullable()
const personaLink = z
  .strictObject({ previous: bookRef, next: bookRef })
  .refine(({ previous, next }) => !!(previous || next))
const page = z.object({
  q: z.string().trim().max(500).default(''),
  limit: pageSize,
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
})
const save = version.extend({ entry: entrySchema })

export function bookRoutes(app: Hono, { store, bookImports }: Services) {
  const { books } = store
  const base = '/api/worlds/:world/books'
  const path = `${base}/:id`
  const entries = `${path}/entries`
  const item = `${entries}/:entry`
  function scope(c: Context) {
    const chat = c.req.query('chat')
    return chat === undefined ? undefined : store.cursor(id.parse(Number(chat)), worldId(c)).id
  }
  app.get(base, (c) => {
    const world = worldId(c)
    store.worlds.get(world)
    return c.json(books.list(world, scope(c)))
  })
  app.get(`${base}/active`, (c) => {
    const world = worldId(c)
    store.worlds.get(world)
    return c.json(books.active(world, scope(c)))
  })
  app.post(`${base}/read`, async (c) => {
    store.worlds.get(worldId(c))
    return c.json(readBookFile(Buffer.from(await c.req.arrayBuffer())))
  })
  app.get(`${base}/cards/:card`, (c) => {
    const world = worldId(c),
      actor = uuid(c, 'card')
    return c.json({ ...bookImports.card(world, actor), filters: store.lore.cardFilters(world, actor) })
  })
  app.put(`${base}/cards/:card/filters`, async (c) => {
    const world = worldId(c),
      actor = uuid(c, 'card')
    const { revision, bindings } = await input(
      c,
      z.strictObject({ revision: z.number().int().nonnegative(), bindings: mappings }),
    )
    const book = store.cast.get(world, actor).data.characterBook
    if (!book) throw new DomainError('NO_EMBEDDED_BOOK')
    return c.json(store.cardBooks.setFilters(world, actor, revision, checkedMappings(store, world, book, bindings)))
  })
  app.post(`${base}/remote`, async (c) => {
    const { source } = await input(c, z.strictObject({ source: importSource }))
    return c.json(await bookImports.remote(worldId(c), source, c.req.raw.signal), 201)
  })
  app.put(`${path}/characters/:card`, async (c) => {
    const { revision, enabled } = await input(c, version.extend({ enabled: z.boolean() }))
    return c.json(books.linkCharacter(worldId(c), uuid(c), revision, uuid(c, 'card'), enabled))
  })
  app.get(`${base}/personas`, (c) => {
    const world = worldId(c)
    store.worlds.get(world)
    return c.json(books.personaChoices(world))
  })
  app.put(`${base}/personas/:card`, async (c) => {
    const { previous, next } = await input(c, personaLink)
    books.linkPersona(worldId(c), uuid(c, 'card'), previous, next)
    return c.json({ ok: true })
  })
  app.post(`${base}/cards/:card/related`, async (c) => {
    const { key, enabled } = await input(c, z.strictObject({ key: z.string().length(64), enabled: z.boolean() }))
    return c.json(await bookImports.relate(worldId(c), uuid(c, 'card'), key, enabled, c.req.raw.signal))
  })
  app.post(base, async (c) => {
    const world = worldId(c)
    const { name, description, book, characterId, bindings } = await input(c, create)
    store.worlds.get(world)
    const source = characterId ? store.cast.get(world, characterId).data.characterBook : book
    if (source === null) throw new DomainError('NO_EMBEDDED_BOOK')
    return c.json(
      books.create(world, { name, description }, source, checkedMappings(store, world, source, bindings)),
      201,
    )
  })
  app.patch(path, async (c) => {
    const { revision, ...next } = await input(c, bookDetails.extend({ revision: id }))
    return c.json(books.rename(worldId(c), uuid(c), revision, next, scope(c)))
  })
  app.put(`${path}/budget`, async (c) => {
    const { revision, budget } = await input(c, version.extend({ budget: z.number().int().nonnegative().nullable() }))
    return c.json(books.setCardBudget(worldId(c), uuid(c), revision, budget, scope(c)))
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
  app.get(`${path}/export`, async (c) => {
    const format = bookFormat.default('v3').parse(c.req.query('format'))
    const world = worldId(c)
    const book = uuid(c)
    const payload = await books.download(world, book, scope(c), format, c.req.raw.signal)
    return c.body(payload, 200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  })
  app.post(`${path}/export/check`, async (c) => {
    const { stamp } = await input(c, z.strictObject({ stamp: z.string().length(64) }))
    books.checkExport(worldId(c), uuid(c), scope(c), stamp)
    return c.json({ ok: true })
  })
  app.get(entries, (c) => {
    const { q, offset, limit } = page.parse(c.req.query())
    return c.json(books.page(worldId(c), uuid(c), q, offset, limit, scope(c)))
  })
  app.get(item, (c) => c.json(books.entry(worldId(c), uuid(c), uuid(c, 'entry'), scope(c))))
  app.post(entries, async (c) => {
    const { revision, entry } = await input(c, save)
    return c.json(books.change(worldId(c), uuid(c), revision, undefined, entry, scope(c)), 201)
  })
  app.patch(item, async (c) => {
    const { revision, enabled } = await input(c, version.extend({ enabled: z.boolean() }))
    const world = worldId(c),
      book = uuid(c),
      entryId = uuid(c, 'entry'),
      chat = scope(c)
    return c.json(
      store.transaction(() => {
        const { entry } = books.entry(world, book, entryId, chat)
        return books.change(world, book, revision, entryId, { ...entry, enabled }, chat)
      }),
    )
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
