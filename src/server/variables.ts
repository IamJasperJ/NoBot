import type { Hono } from 'hono'
import { z } from 'zod'
import { documentPatch, publicScopes } from '../../shared/variables.ts'
import { variableChange, variableSettings } from '../variables/schema.ts'
import { cursor, input, rev, type Services } from './input.ts'

export function variableRoutes(app: Hono, services: Services) {
  const path = '/api/worlds/:world/chats/:chat/variables'
  const { variables } = services.store
  const message = z.coerce.number().int().positive().optional()
  const document = `${path}/:scope`
  app.get(document, (c) => {
    const chat = cursor(c, services)
    return c.json({
      revision: chat.revision,
      ...variables.documents.read(
        chat,
        z.enum(publicScopes).parse(c.req.param('scope')),
        message.parse(c.req.query('message')),
      ),
    })
  })
  app.put(document, async (c) => {
    const body = await input(c, z.strictObject({ revision: rev, token: z.string().max(256), patch: documentPatch }))
    const chat = cursor(c, services, body.revision)
    return c.json(
      variables.documents.update(
        chat,
        z.enum(publicScopes).parse(c.req.param('scope')),
        body.token,
        body.patch,
        message.parse(c.req.query('message')),
      ),
    )
  })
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
