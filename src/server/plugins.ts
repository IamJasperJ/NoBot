import type { Hono } from 'hono'
import { z } from 'zod'
import { imageTrigger } from '../../shared/image-input.ts'
import { profileWrite } from '../../shared/plugin-form.ts'
import {
  actionInput,
  actionOptions,
  hostCapabilities,
  inputSource,
  pluginId,
  pluginUpdate,
  resourceRequest,
} from '../../shared/plugins.ts'
import type { PluginHost } from '../plugins/host.ts'
import { cursor, id, input, rev, type Services } from './input.ts'

import { pluginDataRoutes } from './plugin-data.ts'
import { pluginPanelRoute } from './plugin-panel.ts'

export function pluginRoutes(app: Hono, host: PluginHost, services: Services) {
  pluginPanelRoute(app, host)
  pluginDataRoutes(app, services)
  const profiles = '/api/plugins/:id/profiles'
  app.get(profiles, (c) => c.json(host.profiles(pluginId.parse(c.req.param('id'))).list()))
  app.get(`${profiles}/:profileId`, (c) => {
    c.header('Cache-Control', 'no-store')
    return c.json(host.profiles(pluginId.parse(c.req.param('id'))).detail('id', c.req.param('profileId')))
  })
  app.post(profiles, async (c) =>
    c.json(host.profiles(pluginId.parse(c.req.param('id'))).write(await input(c, profileWrite))),
  )
  app.get('/api/plugins/:id/diagnostics', (c) => c.json(host.timings(pluginId.parse(c.req.param('id')))))
  app.get('/api/plugins/capabilities', (c) => c.json({ apiVersion: 1, capabilities: hostCapabilities }))
  app.get('/api/plugins/issues', (c) => c.json(host.issues))
  app.post('/api/plugins/:pluginId/resources', async (c) =>
    c.json(
      await host.resource(pluginId.parse(c.req.param('pluginId')), await input(c, resourceRequest), c.req.raw.signal),
    ),
  )
  const path = '/api/worlds/:world/chats/:chat/plugin-actions/:pluginId/:actionId'
  const base = z.strictObject({ revision: rev, messageId: id.optional(), actor: z.string().uuid().optional() })
  app.post(`${path}/trigger`, async (c) => {
    const data = await input(c, base.extend({ trigger: imageTrigger }))
    cursor(c, services, data.revision)
    return c.json(
      await host.trigger(
        pluginId.parse(c.req.param('pluginId')),
        pluginId.parse(c.req.param('actionId')),
        data.trigger,
        c.req.raw.signal,
      ),
    )
  })
  app.post(`${path}/prepare`, async (c) => {
    const data = await input(
      c,
      base.extend({
        task: z.union([
          z.strictObject({ source: inputSource }),
          z.strictObject({ rewrite: actionInput, mode: inputSource.optional() }),
        ]),
      }),
    )
    const chat = cursor(c, services, data.revision)
    const plugin = pluginId.parse(c.req.param('pluginId'))
    const action = pluginId.parse(c.req.param('actionId'))
    const text = await services.jobs.activity.action(chat, plugin, c.req.raw.signal, (signal) =>
      host.prepare(plugin, action, chat, data.messageId, signal, data.actor, data.task),
    )
    return c.json({ text })
  })
  app.post(path, async (c) => {
    const {
      revision,
      messageId,
      input: value,
      ...options
    } = await input(c, base.extend({ input: actionInput.optional(), ...actionOptions.shape }))
    const chat = cursor(c, services, revision)
    const plugin = pluginId.parse(c.req.param('pluginId'))
    const action = pluginId.parse(c.req.param('actionId'))
    return c.json(
      await services.jobs.activity.action(chat, plugin, c.req.raw.signal, (signal) =>
        host.execute(plugin, action, chat, messageId, signal, value, options),
      ),
    )
  })
  app.get('/api/plugins', (c) => c.json(host.list()))
  app.put('/api/plugins/:id', async (c) => {
    const saved = await host.update(pluginId.parse(c.req.param('id')), await input(c, pluginUpdate))
    services.jobs.activity.notify('plugins')
    return c.json(saved)
  })
}
