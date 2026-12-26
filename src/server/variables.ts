import type { Hono } from 'hono'
import { z } from 'zod'
import { variableChange, variableSettings } from '../variables/schema.ts'
import { cursor, input, rev, type Services } from './input.ts'

export function variableRoutes(app: Hono, services: Services) {
  const path = '/api/worlds/:world/chats/:chat/variables'
  const { variables } = services.store
  app.get(path, (c) => {
    c.header('Cache-Control', 'no-store')
    const chat = cursor(c, services)
    return c.json({ revision: chat.revision, ...variables.read(chat) })
  })
  app.put(path, async (c) => {
    const { revision, change } = await input(
      c,
      z.strictObject({
        revision: rev,
        change: z.union([variableChange, variableSettings]),
      }),
    )
    return c.json(variables.update(cursor(c, services, revision), change))
  })
}
