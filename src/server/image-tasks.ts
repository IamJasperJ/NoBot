import type { Hono } from 'hono'
import { z } from 'zod'
import { pluginId } from '../../shared/plugins.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import type { PluginHost } from '../plugins/host.ts'
import { imageJobs, submission } from '../runtime/image-jobs.ts'
import { cursor, id, input, key, pageSize, rev, type Services, sendPage, uuid } from './input.ts'

export function imageRoutes(app: Hono, host: PluginHost, services: Services) {
  const images = services.store.generatedImages
  const jobs = imageJobs(services.store, host, services.jobs, services.t)
  const { store } = services
  const root = '/api/worlds/:world/chats/:chat'
  const feed = `${root}/generated-images`

  app.get(feed, (c) => {
    const chat = cursor(c, services)
    const from = c.req.query('from')
    const before = c.req.query('before')
    const tasks = before === undefined ? jobs.list(chat) : []
    // While all waiting jobs are still present, do not resend prompts and parameters for every historical image.
    const watching = c.req.query('watch')?.split(',')
    if (watching?.every((ticket) => tasks.some((task) => task.ticket === ticket))) return c.json({ tasks })
    if (from !== undefined)
      return c.json({
        images: images.page(chat, rev.parse(Number(from)), before === undefined ? undefined : id.parse(Number(before))),
        tasks,
      })
    return c.json({ images: images.list(chat), tasks })
  })

  app.get(`${feed}/gallery/:character`, (c) => {
    const chat = cursor(c, services)
    const character = key.parse(c.req.param('character'))
    if (
      !store.participants.summary(chat).some((member) => member.characterId === character && member.controller === 'ai')
    )
      throw new DomainError('INVALID_ACTOR')
    const plugin = pluginId.parse(c.req.query('plugin'))
    const limit = pageSize.parse(c.req.query('limit'))
    const after = z.coerce.number().int().positive().optional().parse(c.req.query('after'))
    return sendPage(c, images.gallery(chat, character, plugin, limit + 1, after), limit)
  })

  app.get(`${feed}/:id`, (c) => c.json(images.find(cursor(c, services), uuid(c))))
  app.delete(`${feed}/tasks/:id`, (c) => {
    const chat = cursor(c, services)
    jobs.cancel(chat, uuid(c))
    return c.json({ ok: true })
  })

  app.delete(`${feed}/:id`, (c) => {
    const chat = cursor(c, services)
    const target = uuid(c)
    if (jobs.list(chat).some((task) => task.id === target)) throw new Conflict('IMAGE_TASK_BUSY')
    const result = images.remove(chat, target)
    services.jobs.activity.notify('media')
    return c.json(result)
  })

  app.put(`${feed}/:id`, async (c) => {
    const { index } = await input(c, z.strictObject({ index: rev }))
    const result = images.select(cursor(c, services), uuid(c), index)
    services.jobs.activity.notify('media')
    return c.json(result)
  })

  app.post(`${root}/plugin-actions/:pluginId/:actionId/images`, async (c) => {
    const data = await input(c, submission)
    const chat = cursor(c, services, data.revision)
    const plugin = pluginId.parse(c.req.param('pluginId'))
    const action = pluginId.parse(c.req.param('actionId'))
    return c.json(jobs.submit(chat, plugin, action, data), 202)
  })

  return jobs
}
