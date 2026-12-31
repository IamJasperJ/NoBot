import type { Context, Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { z } from 'zod'
import { type TavernEvent, type TavernProgress, type TavernReport, tavernKinds } from '../../shared/tavern-import.ts'
import { Conflict, DomainError, type Translator } from '../i18n/index.ts'
import { tavernImports } from '../imports/tavern/service.ts'
import { DEFAULT_WORLD_ID } from '../worlds/world.ts'
import { errorStatus, limitBody } from './http.ts'
import { input, key, type Services, uuid } from './input.ts'

const root = '/api/imports/tavern'
const selection = z.strictObject({
  ticket: key,
  kinds: z
    .array(z.enum(tavernKinds))
    .min(1)
    .max(tavernKinds.length)
    .refine(
      (kinds) => new Set(kinds).size === kinds.length && (!kinds.includes('attachments') || kinds.includes('chats')),
    ),
})

type Task = (signal: AbortSignal, progress?: (item: TavernProgress) => void) => Promise<TavernReport>

// Keep proxy connections live during validation and the final transaction.
async function respond(c: Context, t: Translator, task: Task) {
  if (c.req.query('stream') !== '1') return c.json(await task(c.req.raw.signal))
  c.header('X-Accel-Buffering', 'no')
  return streamSSE(c, async (stream) => {
    const controller = new AbortController()
    stream.onAbort(() => controller.abort())
    const signal = AbortSignal.any([controller.signal, c.req.raw.signal])
    let queued = Promise.resolve()
    const send = (data: TavernEvent | null) => {
      queued = queued.then(() => stream.writeSSE({ data: JSON.stringify(data) })).catch(() => controller.abort())
    }
    send(null)
    const heartbeat = setInterval(() => send(null), 10000)
    try {
      const report = await task(signal, (progress) => send({ progress }))
      send({ report })
    } catch (error) {
      const reason = error instanceof DomainError ? error : new DomainError('BACKUP_FAILED')
      send({ error: t(reason), status: errorStatus(reason) })
    } finally {
      clearInterval(heartbeat)
      await queued
    }
  })
}

export function tavernImportRoutes(app: Hono, { store, t, jobs }: Services) {
  const service = tavernImports(store.databaseFile)
  function checkIdle() {
    if (jobs.pendingRuns().length) throw new Conflict('BACKUP_BUSY')
  }
  app.post(`${root}/uploads`, limitBody('account', t), async (c) => {
    const { size, copyConflicts } = await input(
      c,
      z.strictObject({ size: z.number().int().positive(), copyConflicts: z.boolean().optional() }),
    )
    return c.json(await service.begin(size, copyConflicts), 201)
  })
  app.put(`${root}/uploads/:id`, async (c) => {
    const offset = z.coerce.number().int().nonnegative().parse(c.req.query('offset'))
    return c.json(await service.append(uuid(c), offset, c.req.raw))
  })
  app.post(`${root}/uploads/:id/preview`, async (c) => {
    checkIdle()
    const id = uuid(c)
    return respond(c, t, (signal, progress) => service.scan(id, signal, progress))
  })
  app.post(`${root}/preview`, async (c) => {
    checkIdle()
    return c.json(await service.preview(c.req.raw, c.req.query('conflicts') === 'copy'))
  })
  app.post(`${root}/commit`, limitBody('account', t), async (c) => {
    const { ticket, kinds } = await input(c, selection)
    checkIdle()
    return respond(c, t, async (signal, progress) => {
      const result = await service.commit(ticket, kinds, signal, progress)
      if (store.hooks.has('chat.changed')) {
        for (const row of result.items) {
          if (row.status !== 'imported' || !row.chatId) continue
          const { worldId, id: chatId, revision, leaf } = store.cursor(row.chatId, DEFAULT_WORLD_ID)
          store.hooks.emit('chat.changed', { worldId, chatId, revision, leaf, change: 'imported' })
        }
      }
      return result
    })
  })
  app.delete(`${root}/:id`, async (c) => {
    await service.cancel(uuid(c))
    return c.body(null, 204)
  })
  return service.close
}
