import type { Context, Hono } from 'hono'
import { z } from 'zod'
import type { CardReceipt } from '../../shared/imports.ts'
import { exportCard } from '../characters/cards.ts'
import { editableV3 } from '../characters/character.ts'
import { inactiveImage } from '../characters/media.ts'
import { Conflict } from '../i18n/index.ts'
import { limitBody } from './http.ts'
import { card, flag, id, importSource, input, key, pageSize, rev, type Services, sendPage, uuid } from './input.ts'

// Expose only V3 roleplay fields for editing. Preserve the card's original provenance and asset metadata.
const editableCard = card.extend({ v3: editableV3.optional() })
const version = z.enum(['2', '3']).optional()
const variant = z
  .string()
  .regex(/^(0|[1-9]\d*)$/)
  .transform(Number)
  .pipe(rev)
  .optional()
const download = z.object({ version, format: z.enum(['json', 'png']).default('json') })

export function cardImportRoutes(app: Hono, { store, cardImports, t }: Services) {
  const remoteInput = z.union([z.strictObject({ source: importSource }), z.strictObject({ ticket: key })])
  async function importCard(c: Context, online: boolean) {
    const summary = flag.parse(c.req.query('summary'))
    const index = variant.parse(c.req.query('variant'))
    const target = c.req.param('id')
      ? { id: uuid(c), updatedAt: id.parse(Number(c.req.query('updatedAt'))) }
      : undefined
    const file = online ? await input(c, remoteInput) : { bytes: Buffer.from(await c.req.arrayBuffer()) }
    const result = await cardImports.importCard(file, c.req.raw.signal, target, index)
    if ('variants' in result) return c.json(result)
    const status = target ? 200 : 201
    if (!summary) return c.json(result, status)
    const { id: characterId, name, avatar, extensions } = result
    const inactiveImages = result.v3?.assets?.filter(inactiveImage).length
    return c.json(
      {
        id: characterId,
        ...(inactiveImages && { inactiveImages }),
        name,
        avatar,
        rules: Array.isArray(extensions.regex_scripts) ? extensions.regex_scripts.length : 0,
        book: store.cardBooks.importCounts(result),
      } satisfies CardReceipt,
      status,
    )
  }
  for (const base of ['/api/characters', '/api/characters/:id']) {
    app.post(`${base}/import`, limitBody('card', t), (c) => importCard(c, false))
    app.post(`${base}/remote`, limitBody('workspace', t), (c) => importCard(c, true))
  }
}

export function characterRoutes(app: Hono, { store, jobs }: Services) {
  const { characters, images } = store
  const filters = z.object({
    limit: pageSize,
    after: key.optional(),
    q: z.string().trim().max(120).optional(),
    tag: z.string().trim().max(120).optional(),
    archived: flag,
  })
  app.get('/api/characters', (c) => {
    const query = filters.parse(c.req.query())
    return sendPage(c, characters.catalog({ ...query, limit: query.limit + 1 }), query.limit)
  })
  app.get('/api/characters/tags', (c) => {
    const world = id.parse(Number(c.req.query('world')))
    store.worlds.get(world)
    return c.json(characters.tags(world))
  })
  app.post('/api/characters', async (c) => c.json(characters.create(await input(c, editableCard)), 201))
  const duplicate = z.strictObject({ name: card.shape.name.optional(), updatedAt: id.optional() })
  app.post('/api/characters/:id/duplicate', async (c) => {
    const options = await input(c, duplicate)
    return c.json(characters.duplicate(uuid(c), options), 201)
  })
  app.get('/api/characters/:id', (c) => {
    const id = uuid(c)
    const tag = c.req.header('if-none-match')
    if (tag && tag === `"${characters.version(id)}"`) {
      c.header('ETag', tag)
      return c.body(null, 304)
    }
    const card = characters.get(id)
    c.header('ETag', `"${card.updatedAt}"`)
    return c.json(card)
  })
  app.get('/api/characters/:id/removal', (c) => c.json(characters.removal(uuid(c)).preview))
  app.delete('/api/characters/:id', async (c) => {
    const character = uuid(c)
    const options = await input(
      c,
      z.strictObject({
        updatedAt: id,
        token: z.string().length(64),
        deleteDirect: z.boolean().default(false),
      }),
    )
    const { chats } = characters.removal(character)
    for (const { cursor } of chats) jobs.assertIdle(cursor)
    const result = await store.files.removeCard(
      { id: character, ...options },
      chats.map(({ cursor }) => cursor.id),
    )
    for (const { cursor } of result.deleted) jobs.forgetChat(cursor)
    return c.json({ ok: true, deletedChats: result.deleted.map(({ cursor }) => cursor.id) })
  })
  app.patch('/api/characters/:id', async (c) => {
    const data = await input(
      c,
      z.strictObject({ patch: editableCard.partial().optional(), archived: z.boolean().optional(), updatedAt: id }),
    )
    const character = uuid(c)
    return c.json(
      store.transaction(() => {
        if (characters.get(character).updatedAt !== data.updatedAt) throw new Conflict('CHARACTER_CONFLICT')
        if (data.patch) characters.update(character, data.patch)
        if (data.archived !== undefined) {
          characters.setArchived(character, data.archived)
          if (data.archived && store.preferences.read().defaultPersona === character)
            store.preferences.update({ defaultPersona: null })
        }
        return characters.get(character)
      }),
    )
  })
  app.get('/api/characters/:id/export', (c) => {
    const character = characters.get(uuid(c))
    const options = download.parse(c.req.query())
    c.header(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(character.name)}.${options.format}`,
    )
    if (options.format === 'png') {
      const image = images.exportPng(character, undefined, options.version)
      return c.body(new Uint8Array(image), 200, { 'Content-Type': 'image/png' })
    }
    return c.json(exportCard(character, options.version))
  })
  app.post('/api/characters/:id/png', async (c) => {
    const raw = Buffer.from(await c.req.arrayBuffer())
    const image = images.exportPng(
      characters.get(uuid(c)),
      raw.length ? raw : undefined,
      version.parse(c.req.query('version')),
    )
    return c.body(new Uint8Array(image), 200, {
      'Content-Type': 'image/png',
      'Content-Disposition': 'attachment; filename="card.png"',
    })
  })
}
