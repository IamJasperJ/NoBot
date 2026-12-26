import type { Hono } from 'hono'
import { z } from 'zod'
import { pluginChange, pluginId } from '../../shared/plugins.ts'
import type { PluginHost } from '../plugins/host.ts'
import { cursor, id, input, rev, type Services } from './input.ts'

export function pluginRoutes(app: Hono, host: PluginHost, services: Services) {
  app.get('/api/plugins/issues', (c) => c.json(host.issues))
  app.post('/api/worlds/:world/chats/:chat/plugin-actions/:pluginId/:actionId', async (c) => {
    const { revision, messageId } = await input(c, z.strictObject({ revision: rev, messageId: id.optional() }))
    const chat = cursor(c, services, revision)
    return c.json(
      await host.execute(
        pluginId.parse(c.req.param('pluginId')),
        pluginId.parse(c.req.param('actionId')),
        chat,
        messageId,
        c.req.raw.signal,
      ),
    )
  })
  app.get('/api/plugins', (c) => c.json(host.list()))
  app.put('/api/plugins/:id', async (c) =>
    c.json(await host.update(pluginId.parse(c.req.param('id')), await input(c, pluginChange))),
  )
}
