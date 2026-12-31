import type { Hono } from 'hono'
import { z } from 'zod'
import { Conflict } from '../i18n/index.ts'
import { limitBody } from './http.ts'
import { input, key, type Services } from './input.ts'

// Keep reads available during cleanup. Reject overlapping writes, including
// handlers still waiting on a body or a plugin, before entering SQLite.
export function storageRoutes(app: Hono, { store, jobs, t }: Services, backgroundBusy: () => boolean) {
  let writes = 0
  const idle = () => !writes && !jobs.pendingRuns().length && !store.files.busy && !backgroundBusy()
  app.get('/api/storage', async (c) => {
    c.header('Cache-Control', 'no-store')
    return c.json(await store.storage.preview())
  })
  app.delete('/api/storage', limitBody('account', t), async (c) => {
    const { ticket } = await input(c, z.strictObject({ ticket: key }))
    if (!idle()) throw new Conflict('STORAGE_BUSY')
    const { signal } = c.req.raw
    signal.throwIfAborted()
    // Allow unrelated work during the scan. Recheck all writers before granting the short delete window.
    return c.json(await store.storage.cleanup(ticket, () => !signal.aborted && idle()))
  })
  app.use('/api/*', async (c, next) => {
    if (c.req.method === 'GET' || c.req.method === 'HEAD') return next()
    if (store.storage.writing) throw new Conflict('STORAGE_BUSY')
    writes++
    try {
      await next()
    } finally {
      writes--
    }
  })
}
