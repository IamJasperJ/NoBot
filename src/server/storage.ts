import type { Hono } from 'hono'
import { z } from 'zod'
import { Conflict } from '../i18n/index.ts'
import { limitBody } from './http.ts'
import { input, key, type Services } from './input.ts'

// Keep reads available during cleanup. Reject overlapping writes, including
// handlers still waiting on a body or a plugin, before entering SQLite.
export function storageRoutes(app: Hono, { store, jobs, t }: Services, backgroundBusy: () => boolean) {
  let writes = 0
  let cleaning = false
  app.get('/api/storage', async (c) => {
    c.header('Cache-Control', 'no-store')
    return c.json(await store.storage.preview())
  })
  app.delete('/api/storage', limitBody('account', t), async (c) => {
    const { ticket } = await input(c, z.strictObject({ ticket: key }))
    if (cleaning || writes || jobs.pendingRuns().length || store.files.busy || backgroundBusy())
      throw new Conflict('STORAGE_BUSY')
    c.req.raw.signal.throwIfAborted()
    cleaning = true
    try {
      return c.json(await store.storage.cleanup(ticket))
    } finally {
      cleaning = false
    }
  })
  app.use('/api/*', async (c, next) => {
    if (c.req.method === 'GET' || c.req.method === 'HEAD') return next()
    if (cleaning) throw new Conflict('STORAGE_BUSY')
    writes++
    try {
      await next()
    } finally {
      writes--
    }
  })
}
