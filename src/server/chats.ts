import type { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { z } from 'zod'
import { browserContext, chatPageSize } from '../../shared/generation.ts'
import { imageUrl, messageImages } from '../../shared/images.ts'
import { removalRequest } from '../../shared/removal.ts'
import type { ChatCursor } from '../chats/store.ts'
import { Conflict } from '../i18n/index.ts'
import { exportHistory } from '../play/exchange.ts'
import { isBusy } from '../runtime/generations.ts'
import { modelSchema } from '../storage/preferences.ts'
import { locationSchema } from '../worlds/atlas.ts'
import {
  cursor,
  id,
  input,
  key,
  operation,
  options,
  override,
  pageSize,
  rev,
  roster,
  type Services,
  sendPage,
  uuid,
  worldId,
} from './input.ts'

export function chatView({ store, jobs }: Services, chat: ChatCursor, limit?: number) {
  return {
    location: chat.worldId === 1 ? null : store.atlas.get(chat.worldId, chat.id),
    objects: store.atlas.points(chat).map(({ detail: _, ...item }) => item),
    cursor: chat,
    options: store.options(chat),
    scriptPreset: store.prompts.scriptBinding(chat),
    bookRevision: store.lore.bookRevision(chat.worldId),
    group: store.groups.current(chat),
    members: store.participants.summary(chat),
    messages: store.timeline.page(chat, undefined, limit),
    run: jobs.current(chat) ?? null,
  }
}

export function resumeView(services: Services, runId?: string) {
  const { store, jobs } = services
  const worldId = store.worlds.selectedId()
  const selected = store.selectedChatId(worldId)
  if (selected === null) return { worldId, chat: null }
  const cursor = store.cursor(selected, worldId)
  const delta = runId && !jobs.current(cursor) ? jobs.find(cursor, runId)?.changes(cursor) : undefined
  if (delta && delta.count <= chatPageSize) {
    const chat = chatView(services, cursor, delta.count)
    // A depth-sensitive display rule can change older messages after an append.
    if (chat.messages.length === delta.count && !chat.messages.some((m) => m.displayRevision !== undefined))
      return { worldId, chat, delta }
  }
  return { worldId, chat: chatView(services, cursor) }
}

export function chatRoutes(app: Hono, services: Services) {
  const { store, jobs } = services
  const root = '/api/worlds/:world/chats'
  const path = '/api/worlds/:world/chats/:chat'
  const filters = z.object({
    limit: pageSize,
    after: z.coerce.number().int().positive().optional(),
    q: z.string().trim().max(120).optional(),
    character: key.optional(),
  })
  const search = filters.extend({ q: z.string().trim().min(1).max(120) })
  app.get('/api/worlds/:world/search', async (c) => {
    const query = search.parse(c.req.query())
    const matches = await store.timeline.searchWorld(worldId(c), { ...query, limit: query.limit + 1 }, c.req.raw.signal)
    return sendPage(c, matches, query.limit)
  })
  const catalog = filters.extend({ group: key.optional() })
  app.get(root, (c) => {
    const query = catalog.parse(c.req.query())
    return sendPage(c, store.timeline.list(worldId(c), { ...query, limit: query.limit + 1 }), query.limit)
  })
  app.post(root, async (c) => {
    const data = await input(
      c,
      z.strictObject({
        roster: roster.partial({ player: true }),
        options,
        greeting: rev.nullish(),
        location: locationSchema.optional(),
        history: z.string().max(10000000).optional(),
        swipes: z.boolean().optional(),
      }),
    )
    if (data.options.model) store.catalog.resolveModel(data.options.model)
    return c.json(await store.files.create(worldId(c), data), 201)
  })
  app.get(path, (c) => c.json(chatView(services, cursor(c, services))))
  app.get(`${path}/members/:id`, (c) => c.json(store.participants.get(cursor(c, services), uuid(c))))
  app.patch(path, async (c) => {
    const data = await input(c, z.strictObject({ revision: rev, options, roster: roster.optional() }))
    if (data.options.model) store.catalog.resolveModel(data.options.model)
    return c.json(store.configure(cursor(c, services, data.revision), data.options, data.roster))
  })
  app.on(['POST', 'DELETE'], `${path}/removal`, async (c) => {
    const target = await input(c, removalRequest)
    const chat = cursor(c, services, target.revision)
    if (c.req.method === 'POST') return c.json(store.removalPreview(chat, target))
    await store.files.remove(chat, target)
    jobs.forgetChat(chat)
    return c.json({ ok: true })
  })
  app.delete(path, async (c) => {
    const { revision } = await input(c, z.strictObject({ revision: rev }))
    const chat = cursor(c, services, revision)
    await store.files.remove(chat, { mode: 'chat' })
    jobs.forgetChat(chat)
    return c.json({ ok: true })
  })
  app.patch(`${path}/members/:id`, async (c) => {
    const { revision, patch } = await input(c, z.strictObject({ revision: rev, patch: override.nullable() }))
    const chat = cursor(c, services, revision)
    const participantId = uuid(c)
    return c.json(
      store.changeParticipant(
        chat,
        chat.worldId,
        patch === null ? { type: 'reset', participantId } : { type: 'edit', participantId, patch },
      ),
    )
  })
  app.get(`${path}/export`, (c) => {
    const chat = cursor(c, services)
    const format = c.req.query('format') === 'text' ? 'text' : 'jsonl'
    const title = encodeURIComponent(store.options(chat).title)
    c.header('Content-Disposition', `attachment; filename*=UTF-8''${title}${format === 'text' ? '.txt' : '.jsonl'}`)
    c.header('Content-Type', format === 'text' ? 'text/plain; charset=utf-8' : 'application/x-ndjson')
    return c.body(exportHistory(store, chat, format, c.req.query('swipes') === 'true'))
  })
  app.post(`${path}/fork`, async (c) => {
    const data = await input(
      c,
      z.strictObject({ revision: rev, messageId: id.optional(), title: z.string().trim().min(1).max(120).optional() }),
    )
    const chat = cursor(c, services, data.revision)
    return c.json(await store.files.fork(chat, data.messageId, data.title), 201)
  })
  app.get(`${path}/branches`, (c) => c.json(store.branches(cursor(c, services))))
  app.post(`${path}/branches`, async (c) => {
    const data = await input(c, z.strictObject({ revision: rev, id }))
    return c.json(store.switchTo(cursor(c, services, data.revision), data.id, false).cursor)
  })
  app.post(`${path}/messages/:id/illustrations`, async (c) => {
    const data = await input(
      c,
      z.union([
        z.strictObject({ revision: rev, images: messageImages }),
        z.strictObject({ revision: rev, select: imageUrl }),
        z.strictObject({ revision: rev, remove: imageUrl }),
      ]),
    )
    const chat = cursor(c, services, data.revision)
    const messageId = id.parse(Number(c.req.param('id')))
    if ('remove' in data) return c.json(store.timeline.removeIllustration(chat, messageId, data.remove))
    return c.json(
      store.timeline.illustration(chat, messageId, 'images' in data ? data.images : [data.select], 'images' in data),
    )
  })
  app.get(`${path}/messages/:id/passage`, (c) => {
    const chat = cursor(c, services)
    const revision = rev.parse(Number(c.req.query('revision')))
    if (chat.revision !== revision) throw new Conflict('CHAT_REVISION_CONFLICT')
    return c.json(store.timeline.passage(chat, id.parse(Number(c.req.param('id')))))
  })
  app.get(`${path}/messages/:id/alternatives`, (c) =>
    c.json(store.alternatives(cursor(c, services), id.parse(Number(c.req.param('id'))))),
  )
  app.get(`${path}/messages`, (c) => {
    const before = id.parse(Number(c.req.query('before')))
    return c.json(store.timeline.page(cursor(c, services), before))
  })
  app.get(`${path}/search`, async (c) => {
    const q = z
      .string()
      .max(500)
      .parse(c.req.query('q') ?? '')
    return c.json(
      await store.timeline.searchAsync(cursor(c, services), q, c.req.query('stars') === 'true', c.req.raw.signal),
    )
  })
  app.patch(`${path}/messages/:id`, async (c) => {
    const data = await input(
      c,
      z.union([
        z.strictObject({ starred: z.boolean() }),
        z.strictObject({ revision: rev, excluded: z.boolean() }),
        z.strictObject({ revision: rev, text: z.string().trim().max(80000) }),
      ]),
    )
    const mid = id.parse(Number(c.req.param('id')))
    if ('excluded' in data) return c.json(store.play.visibility(cursor(c, services, data.revision), mid, data.excluded))
    if ('starred' in data) {
      store.timeline.setStar(cursor(c, services), mid, data.starred)
      return c.json({ ok: true })
    }
    return c.json(store.edit(cursor(c, services, data.revision), mid, data.text, false).cursor)
  })
  app.delete(`${path}/messages/:id`, async (c) => {
    const { revision } = await input(c, z.strictObject({ revision: rev }))
    const chat = cursor(c, services, revision)
    const next = await store.files.remove(chat, { mode: 'turn', id: id.parse(Number(c.req.param('id'))) })
    jobs.forgetChat(chat)
    return c.json(next)
  })

  app.post(`${path}/runs`, async (c) => {
    const data = await input(
      c,
      z.strictObject({
        revision: rev,
        operation,
        browser: browserContext.optional(),
        expectedModel: modelSchema.optional(),
      }),
    )
    const chat = cursor(c, services, data.revision)
    const context = services.panels.context(chat, data.operation, data.browser)
    return c.json(jobs.start(chat, data.operation, context, data.expectedModel).state, 202)
  })

  app.delete(`${path}/runs/:id`, (c) => {
    const run = jobs.find(cursor(c, services), uuid(c))
    if (!run) return c.json({ error: services.t('任务已结束。') }, 404)
    run.stop()
    return c.json({ ok: true })
  })
  app.get(`${path}/runs/:id`, (c) => {
    const run = jobs.find(cursor(c, services), uuid(c))
    if (!run) return c.json({ error: services.t('任务已结束。') }, 404)
    return c.json(run.state)
  })
  app.get(`${path}/runs/:id/events`, (c) => {
    const run = jobs.find(cursor(c, services), uuid(c))
    if (!run) return c.body(null, 204)
    c.header('X-Accel-Buffering', 'no')
    return streamSSE(c, async (stream) => {
      let complete!: () => void
      const done = new Promise<void>((resolve) => {
        complete = resolve
      })
      let queued = Promise.resolve()
      stream.onAbort(complete)
      const send = (data: string) => {
        queued = queued.then(() => stream.writeSSE({ data })).catch(complete)
      }
      const off = run.subscribe((event) => {
        send(JSON.stringify(event))
        if (event.type === 'snapshot' && !isBusy(event.value)) complete()
      })
      const heartbeat = setInterval(() => send('null'), 15000)
      try {
        await done
      } finally {
        off()
        clearInterval(heartbeat)
      }
      await queued
    })
  })
}
