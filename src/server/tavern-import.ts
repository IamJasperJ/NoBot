import type { Hono } from 'hono'
import { z } from 'zod'
import { tavernKinds } from '../../shared/tavern-import.ts'
import { Conflict } from '../i18n/index.ts'
import { tavernImports } from '../imports/tavern/service.ts'
import { DEFAULT_WORLD_ID } from '../worlds/world.ts'
import { limitBody } from './http.ts'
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

export function tavernImportRoutes(app: Hono, { store, t, jobs }: Services) {
  const service = tavernImports(store.databaseFile)
  function checkIdle() {
    if (jobs.pendingRuns().length) throw new Conflict('BACKUP_BUSY')
  }
  app.post(`${root}/preview`, async (c) => {
    checkIdle()
    return c.json(await service.preview(c.req.raw))
  })
  app.post(`${root}/commit`, limitBody('account', t), async (c) => {
    const { ticket, kinds } = await input(c, selection)
    checkIdle()
    const result = await service.commit(ticket, kinds, c.req.raw.signal)
    if (store.hooks.has('chat.changed')) {
      for (const row of result.items) {
        if (row.status !== 'imported' || !row.chatId) continue
        const { worldId, id: chatId, revision, leaf } = store.cursor(row.chatId, DEFAULT_WORLD_ID)
        store.hooks.emit('chat.changed', { worldId, chatId, revision, leaf, change: 'imported' })
      }
    }
    return c.json(result)
  })
  app.delete(`${root}/:id`, (c) => {
    service.cancel(uuid(c))
    return c.body(null, 204)
  })
  return service.close
}
