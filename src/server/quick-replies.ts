import type { Hono } from 'hono'
import { z } from 'zod'
import { replySetInput } from '../play/quick-replies.ts'
import { id, input, type Services, uuid } from './input.ts'

export function quickReplyRoutes(app: Hono, { store }: Services) {
  const sets = store.quickReplies
  const root = '/api/quick-reply-sets'
  const path = `${root}/:id`
  app.get(root, (c) => c.json(sets.list()))
  app.get(path, (c) => {
    c.header('Cache-Control', 'no-store')
    return c.json(sets.get(uuid(c)))
  })
  app.post(root, async (c) => c.json(sets.save(await input(c, replySetInput)), 201))
  app.put(path, async (c) => {
    const { revision, ...value } = await input(c, replySetInput.extend({ revision: id }))
    return c.json(sets.save(value, { id: uuid(c), revision }))
  })
  app.delete(path, async (c) => {
    const { revision } = await input(c, z.strictObject({ revision: id }))
    sets.remove(uuid(c), revision)
    return c.json({ ok: true })
  })
}
