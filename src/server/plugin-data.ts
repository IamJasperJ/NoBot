import type { Hono } from 'hono'
import { z } from 'zod'
import { panelAccess, panelCall, pluginId } from '../../shared/plugins.ts'
import { chatId, cursor, input, rev, type Services, worldId } from './input.ts'

const grant = z.strictObject({ revision: rev, permissions: panelAccess, preset: z.string().uuid().optional() })
const access = z.strictObject({ token: z.string().uuid() })
const call = panelCall
  .extend({ ...access.shape, history: z.string().uuid().nullable().optional() })
  .refine((data) => data.history === undefined || data.op === 'messages.read')

export function pluginDataRoutes(app: Hono, services: Services) {
  const { panels } = services
  const base = '/api/worlds/:world/chats/:chat/plugins/:pluginId'
  app.post(`${base}/grants`, async (c) => {
    const options = await input(c, grant)
    return c.json(
      panels.open(
        cursor(c, services),
        pluginId.parse(c.req.param('pluginId')),
        options.revision,
        options.permissions,
        options.preset,
      ),
    )
  })
  app.delete(`${base}/grants`, async (c) => {
    const { token } = await input(c, access)
    panels.revoke(token, worldId(c), chatId(c), pluginId.parse(c.req.param('pluginId')))
    return c.json({ ok: true })
  })
  app.post(`${base}/dialogue`, async (c) => {
    const { token, revision } = await input(c, access.extend({ revision: rev }))
    panels.checkDialogue(cursor(c, services, revision), token, pluginId.parse(c.req.param('pluginId')))
    return c.json({ ok: true })
  })
  app.post(`${base}/data`, async (c) => {
    const data = await input(c, call)
    return c.json(panels.execute(cursor(c, services), pluginId.parse(c.req.param('pluginId')), data))
  })
}
